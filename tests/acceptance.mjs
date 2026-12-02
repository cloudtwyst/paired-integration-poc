#!/usr/bin/env node
// Acceptance tests T01-T12 against the deployed POC (see README "Acceptance tests").
// T10-T12 test failure isolation under load: a 100-request burst while QA2 is slow, failing or
// dropping packets, compared with a healthy burst, using gateway timing headers from the policy.
//   node tests/acceptance.mjs T01 T02 ...        run selected tests (default: all)
//   node tests/acceptance.mjs --telemetry <results.json>   correlate a past run in App Insights
// Config comes from .env.test written by scripts/configure.sh. Results go to tests/results/.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const RESULTS_DIR = join(ROOT, 'tests', 'results');
const OP = '/orders/returns';

// ---------- config ----------
function loadEnv() {
  const file = process.env.POC_ENV_FILE ?? join(ROOT, '.env.test');
  if (!existsSync(file)) throw new Error('.env.test not found; run scripts/configure.sh first');
  const env = {};
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m) env[m[1]] = m[2].trim();
  }
  return env;
}
const E = loadEnv();
const RUN = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '') + '-' + randomBytes(2).toString('hex');
const PREFIX = `poc-${RUN}`;

// ---------- helpers ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ENVS = ['QA', 'QA2', 'UAT', 'UAT2'];
const PAIRS = { QA: 'QA2', UAT: 'UAT2' };

function az(args) {
  const win = process.platform === 'win32';
  const q = (a) => (win && /[\s"&|<>^]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);
  const r = spawnSync('az', win ? args.map(q) : args, { shell: win, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`az ${args.slice(0, 3).join(' ')} failed: ${r.stderr}`);
  return r.stdout.replace(/\r/g, '').trim();
}

let seq = 0;
async function callApi(env, { correlationId, headers = {}, body } = {}) {
  const payload =
    body ?? JSON.stringify({ orderNumber: `POC-${10000 + ++seq}`, status: 'RETURNED', correlationId });
  const url = `${E[`${env}_GATEWAY_URL`]}/${E.API_PATH}${OP}`;
  const t0 = performance.now();
  let res, text;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'Ocp-Apim-Subscription-Key': E[`${env}_SUBSCRIPTION_KEY`],
        ...(correlationId ? { 'x-correlation-id': correlationId } : {}),
        ...headers,
      },
      body: payload,
      signal: AbortSignal.timeout(120_000),
    });
    text = await res.text();
  } catch (e) {
    return { status: 0, json: null, ms: performance.now() - t0, error: String(e?.message ?? e) };
  }
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  // Gateway timing headers set by the environment policy (see apim/policies/qa.xml).
  const num = (h) => { const v = res.headers.get(h); return v == null ? undefined : Number(v); };
  const gw = res.headers.has('x-poc-pre-backend-ms')
    ? { mirrorMs: num('x-poc-mirror-dispatch-ms'), preBackendMs: num('x-poc-pre-backend-ms'), totalMs: num('x-poc-gateway-total-ms') }
    : null;
  return { status: res.status, json, ms: Math.round(performance.now() - t0), correlationHeader: res.headers.get('x-correlation-id'), gw };
}

async function receipts(query) {
  const qs = new URLSearchParams(query).toString();
  const res = await fetch(`${E.FUNC_BASE_URL}/poc/receipts?${qs}`, { headers: { 'x-functions-key': E.FUNC_KEY } });
  if (!res.ok) throw new Error(`receipts query failed: ${res.status} ${await res.text()}`);
  return (await res.json()).receipts;
}

const countBy = (rs) => Object.fromEntries(ENVS.map((b) => [b, rs.filter((r) => r.backend === b).length]));

/** Poll receipts for one correlation ID until predicate(counts) holds, then settle and re-read. */
async function observe(correlationId, predicate, { timeoutMs = 60_000, settleMs = 5_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let rs = [];
  while (Date.now() < deadline) {
    rs = await receipts({ correlationId });
    if (predicate(countBy(rs))) break;
    await sleep(2_000);
  }
  await sleep(settleMs);
  rs = await receipts({ correlationId });
  return { rs, c: countBy(rs) };
}

function pct(values, p) {
  const s = [...values].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)] : null;
}

class Checks {
  constructor() { this.items = []; }
  add(name, ok, detail = '') { this.items.push({ name, ok: !!ok, detail: String(detail) }); return ok; }
  get ok() { return this.items.every((i) => i.ok); }
}

const rows = []; // deliverable table rows
function row(r) { rows.push(r); }

// ---------- burst + paired-override helpers ----------
const BURST_N = Number(process.env.BURST_COUNT ?? process.env.T07_COUNT ?? 100);
const BURST_CONC = Number(process.env.BURST_CONCURRENCY ?? process.env.T07_CONCURRENCY ?? 10);
const id4 = (prefix, i) => `${prefix}${String(i).padStart(4, '0')}`;

function stats(values) {
  const v = values.filter((x) => Number.isFinite(x));
  return v.length ? { n: v.length, p50: pct(v, 50), p95: pct(v, 95), max: Math.max(...v) } : null;
}
const fmt = (s) => (s ? `p50 ${s.p50} / p95 ${s.p95} / max ${s.max}` : 'n/a');

/** N QA calls with CONC in flight. Returns caller latency and the gateway's own timing split. */
async function burst(prefix, { n = BURST_N, conc = BURST_CONC, headers = {} } = {}) {
  const results = new Array(n);
  let next = 0;
  await Promise.all(
    Array.from({ length: conc }, async () => {
      while (next < n) {
        const i = next++;
        results[i] = await callApi('QA', { correlationId: id4(prefix, i), headers });
      }
    }),
  );
  return {
    n, conc, results,
    ok: results.filter((r) => r.status === 200 && r.json?.backend === 'QA').length,
    caller: stats(results.map((r) => r.ms)),
    preBackend: stats(results.map((r) => r.gw?.preBackendMs)),
    mirrorDispatch: stats(results.map((r) => r.gw?.mirrorMs)),
    primaryLeg: stats(results.map((r) => (r.gw ? r.gw.totalMs - r.gw.preBackendMs : NaN))),
  };
}

/** Per-backend counts for a burst, waiting until the paired count stops changing. */
async function burstReceipts(prefix, n, { expectPaired = true, waitMs = 180_000 } = {}) {
  let rs = [], prev = -1, stable = 0;
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    rs = await receipts({ correlationPrefix: prefix });
    const q2 = rs.filter((r) => r.backend === 'QA2').length;
    if (q2 === prev && (q2 >= n || !expectPaired)) { if (++stable >= 2) break; } else stable = 0;
    prev = q2;
    await sleep(5_000);
  }
  const ids = Array.from({ length: n }, (_, i) => id4(prefix, i));
  const per = (b) => {
    const m = new Map();
    for (const r of rs.filter((x) => x.backend === b)) m.set(r.correlationId, (m.get(r.correlationId) ?? 0) + 1);
    return { total: [...m.values()].reduce((a, v) => a + v, 0), missing: ids.filter((id) => !m.has(id)).length, duplicates: [...m.values()].filter((v) => v > 1).length };
  };
  return { rs, qa: per('QA'), qa2: per('QA2'), otherEnvs: rs.filter((r) => r.backend !== 'QA' && r.backend !== 'QA2').length };
}

// Healthy-burst baseline, measured once per run after a warm-up so cold start is not counted.
let baselineCache = null;
async function baselineBurst() {
  if (baselineCache) return baselineCache;
  await burst(`${PREFIX}-warm-`, { n: 20 });
  baselineCache = await burst(`${PREFIX}-base-`);
  return baselineCache;
}

const GATEWAY_P95_LIMIT_MS = 1_000;
/** Shared assertions: every caller served by QA, gateway never waited on the mirror, latency near baseline. */
function burstChecks(ck, b, base) {
  ck.add(`caller successes ${b.ok}/${b.n} (200 from QA)`, b.ok === b.n, `failures: ${b.n - b.ok}`);
  ck.add('gateway timing headers present', b.preBackend?.n === b.n, `${b.preBackend?.n ?? 0}/${b.n}`);
  ck.add(`gateway started the primary call without waiting for the mirror (pre-backend p95 < ${GATEWAY_P95_LIMIT_MS} ms)`,
    b.preBackend && b.preBackend.p95 < GATEWAY_P95_LIMIT_MS, `pre-backend ${fmt(b.preBackend)}; mirror dispatch ${fmt(b.mirrorDispatch)}`);
  const limit = Math.max(2 * base.caller.p95, base.caller.p95 + 3_000);
  ck.add(`caller p95 within baseline tolerance (<= ${limit} ms)`, b.caller.p95 <= limit, `degraded ${fmt(b.caller)} vs healthy ${fmt(base.caller)}`);
}

function setPaired(value) {
  az(['apim', 'nv', 'update', '-g', E.AZURE_RESOURCE_GROUP, '--service-name', E.QA_APIM_NAME, '--named-value-id', 'qa2-base-url', '--value', value, '-o', 'none']);
}

/** Point QA2 at `value`, run fn, always restore, then prove mirroring to the real QA2 works again. */
async function withPairedOverride(value, ck, tag, fn) {
  const restore = () => { try { setPaired(E.QA2_BASE_URL); } catch (e) { console.error('RESTORE FAILED - run scripts/configure.sh', e.message); } };
  const onInt = () => { restore(); process.exit(130); };
  process.once('SIGINT', onInt);
  try {
    setPaired(value);
    await fn();
  } finally {
    restore();
    process.removeListener('SIGINT', onInt);
  }
  let restored = false;
  for (let i = 1; i <= 4 && !restored; i++) {
    await sleep(15_000);
    const rid = `${PREFIX}-${tag}-restore-${i}`;
    await callApi('QA', { correlationId: rid });
    restored = (await observe(rid, (c) => c.QA2 >= 1, { timeoutMs: 20_000, settleMs: 0 })).c.QA2 >= 1;
  }
  ck.add('QA2 mirroring restored afterwards', restored);
}

/** Named-value changes take a little while to reach the gateway; probe until QA2 stops receiving. */
async function waitPairedDark(tag) {
  let last;
  for (let attempt = 1; attempt <= 4; attempt++) {
    await sleep(attempt === 1 ? 20_000 : 15_000);
    const cid = `${PREFIX}-${tag}-${attempt}`;
    last = await callApi('QA', { correlationId: cid });
    last.cid = cid;
    last.counts = (await observe(cid, (c) => c.QA >= 1, { settleMs: 10_000 })).c;
    if (last.counts.QA2 === 0) break;
  }
  return last;
}

// ---------- tests ----------
async function normalPath(id, primary) {
  const paired = PAIRS[primary];
  const others = ENVS.filter((b) => b !== primary && b !== paired);
  const cid = `${PREFIX}-${id.toLowerCase()}`;
  const ck = new Checks();
  const r = await callApi(primary, { correlationId: cid });
  ck.add('caller HTTP 200', r.status === 200, r.status);
  ck.add(`caller receives ${primary} response`, r.json?.backend === primary, r.json?.backend);
  ck.add('correlation ID echoed', r.json?.correlationId === cid && r.correlationHeader === cid, r.correlationHeader);
  const { rs, c } = await observe(cid, (c) => c[primary] >= 1 && c[paired] >= 1);
  ck.add(`${primary} received exactly one`, c[primary] === 1, c[primary]);
  ck.add(`${paired} received mirror`, c[paired] === 1, c[paired]);
  const p = rs.find((x) => x.backend === primary), m = rs.find((x) => x.backend === paired);
  ck.add('body hash matches', p && m && p.bodySha256 === m.bodySha256, `${p?.bodySha256?.slice(0, 12)} / ${m?.bodySha256?.slice(0, 12)}`);
  ck.add(`mirror tagged x-poc-mirror-of=${primary}`, m?.mirrorOf === primary, m?.mirrorOf);
  ck.add(`${others.join('/')} untouched`, others.every((o) => c[o] === 0), JSON.stringify(c));
  row({ test: id, requestId: cid, primary: `${primary}: ${c[primary]} rcvd`, paired: `${paired}: ${c[paired]} rcvd (${m?.outcome ?? 'none'})`, caller: `${r.status} backend=${r.json?.backend}`, latencyMs: r.ms, isolation: '-' });
  return { ck, data: { latencyMs: r.ms, counts: c } };
}

const T = {};
T.T01 = { name: 'QA normal path', run: () => normalPath('T01', 'QA') };
T.T02 = { name: 'UAT normal path', run: () => normalPath('T02', 'UAT') };

T.T03a = {
  name: 'QA2 failing (503) - primary unaffected',
  async run() {
    const cid = `${PREFIX}-t03a`;
    const ck = new Checks();
    const r = await callApi('QA', { correlationId: cid, headers: { 'x-poc-fail': 'QA2' } });
    ck.add('caller HTTP 200', r.status === 200, r.status);
    ck.add('caller receives QA response', r.json?.backend === 'QA', r.json?.backend);
    const { rs, c } = await observe(cid, (c) => c.QA >= 1 && c.QA2 >= 1);
    ck.add('QA received exactly one', c.QA === 1, c.QA);
    const m = rs.find((x) => x.backend === 'QA2');
    ck.add('QA2 attempt visible (simulated-failure receipt)', m?.outcome === 'simulated-failure', m?.outcome ?? 'no receipt');
    row({ test: 'T03a', requestId: cid, primary: `QA: ${c.QA} rcvd`, paired: `QA2: ${m?.outcome ?? 'none'} (503)`, caller: `${r.status} backend=${r.json?.backend}`, latencyMs: r.ms, isolation: ck.ok ? 'PASS' : 'FAIL' });
    return { ck, data: { latencyMs: r.ms } };
  },
};

T.T03b = {
  name: 'QA2 unreachable (DNS failure) - primary unaffected',
  async run() {
    const ck = new Checks();
    const dead = `https://qa2-unavailable.invalid/${E.API_PATH}`;
    let last;
    await withPairedOverride(dead, ck, 't03b', async () => {
      last = await waitPairedDark('t03b');
      ck.add('QA2 actually unreachable (0 receipts)', last.counts.QA2 === 0, JSON.stringify(last.counts));
      ck.add('caller HTTP 200', last.status === 200, last.status);
      ck.add('caller receives QA response', last.json?.backend === 'QA', last.json?.backend);
      ck.add('QA received exactly one', last.counts.QA === 1, last.counts.QA);
    });
    const cid = last?.cid;
    row({ test: 'T03b', requestId: cid, primary: `QA: ${last?.counts?.QA} rcvd`, paired: 'QA2: unreachable (.invalid host)', caller: `${last?.status} backend=${last?.json?.backend}`, latencyMs: last?.ms, isolation: ck.ok ? 'PASS' : 'FAIL' });
    return { ck, data: { latencyMs: last?.ms, note: 'Mirror failure is not surfaced in the APIM pipeline; see telemetry check.' } };
  },
};

T.T04 = {
  name: 'QA2 slow (25 s) - measure caller coupling',
  async run() {
    const ck = new Checks();
    const base = [];
    for (let i = 0; i < 5; i++) base.push((await callApi('QA', { correlationId: `${PREFIX}-t04-base-${i}` })).ms);
    const baseline = pct(base, 50);
    const cid = `${PREFIX}-t04`;
    const r = await callApi('QA', { correlationId: cid, headers: { 'x-poc-delay': 'QA2:25000' } });
    ck.add('caller HTTP 200', r.status === 200, r.status);
    ck.add('caller receives QA response', r.json?.backend === 'QA', r.json?.backend);
    ck.add('caller latency not coupled to QA2 delay (< baseline + 5 s)', r.ms < baseline + 5_000, `${r.ms} ms vs baseline p50 ${baseline} ms`);
    const { rs } = await observe(cid, (c) => c.QA2 >= 1, { settleMs: 0 });
    const m = rs.find((x) => x.backend === 'QA2');
    ck.add('QA2 mirror arrived (with 25 s delay applied)', m?.delayMs === 25_000, m ? `arrived ${m.receivedAt}` : 'no receipt');
    row({ test: 'T04', requestId: cid, primary: 'QA', paired: `QA2: delayed 25 s (${m ? 'arrived' : 'not seen'})`, caller: `${r.status} backend=${r.json?.backend}`, latencyMs: r.ms, isolation: `baseline p50 ${baseline} ms` });
    return { ck, data: { baselineMs: base, delayedMs: r.ms } };
  },
};

T.T05 = {
  name: 'Primary QA failing - caller sees primary failure, QA2 does not masquerade',
  async run() {
    const cid = `${PREFIX}-t05`;
    const ck = new Checks();
    const r = await callApi('QA', { correlationId: cid, headers: { 'x-poc-fail': 'QA' } });
    ck.add('caller receives primary failure (503)', r.status === 503, r.status);
    ck.add('failure body is from QA, not QA2', r.json?.backend === 'QA', r.json?.backend ?? 'non-JSON');
    const { c } = await observe(cid, (c) => c.QA >= 1 && c.QA2 >= 1);
    ck.add('QA attempted exactly once', c.QA === 1, c.QA);
    row({ test: 'T05', requestId: cid, primary: 'QA: simulated 503', paired: `QA2: ${c.QA2} rcvd (mirrored regardless)`, caller: `${r.status} backend=${r.json?.backend}`, latencyMs: r.ms, isolation: ck.ok ? 'PASS' : 'FAIL' });
    return { ck, data: { qa2ReceivedMirrorOfFailedRequest: c.QA2 } };
  },
};

T.T06 = {
  name: 'Pair isolation',
  async run() {
    const ck = new Checks();
    const a = `${PREFIX}-t06-qa`, b = `${PREFIX}-t06-uat`;
    await Promise.all([callApi('QA', { correlationId: a }), callApi('UAT', { correlationId: b })]);
    const [ra, rb] = await Promise.all([
      observe(a, (c) => c.QA >= 1 && c.QA2 >= 1, { settleMs: 10_000 }),
      observe(b, (c) => c.UAT >= 1 && c.UAT2 >= 1, { settleMs: 10_000 }),
    ]);
    ck.add('QA traffic only at QA/QA2', ra.c.QA === 1 && ra.c.QA2 === 1 && ra.c.UAT === 0 && ra.c.UAT2 === 0, JSON.stringify(ra.c));
    ck.add('UAT traffic only at UAT/UAT2', rb.c.UAT === 1 && rb.c.UAT2 === 1 && rb.c.QA === 0 && rb.c.QA2 === 0, JSON.stringify(rb.c));
    row({ test: 'T06', requestId: `${a}, ${b}`, primary: 'QA / UAT', paired: 'QA2 / UAT2', caller: '-', latencyMs: '-', isolation: ck.ok ? 'PASS' : 'FAIL' });
    return { ck, data: { qa: ra.c, uat: rb.c } };
  },
};

T.T07 = {
  name: 'Repeated traffic (N requests)',
  async run() {
    const ck = new Checks();
    const prefix = `${PREFIX}-t07-`;
    // Cold: deliberately no warm-up, so this shows first-burst behaviour; the split shows where time goes.
    const b = await burst(prefix);
    const { qa, qa2, otherEnvs } = await burstReceipts(prefix, b.n);
    const N = b.n;
    ck.add(`caller successes ${b.ok}/${N}`, b.ok === N, `failures: ${N - b.ok}`);
    ck.add('QA received each request exactly once', qa.total === N && qa.missing === 0 && qa.duplicates === 0, JSON.stringify(qa));
    ck.add('UAT/UAT2 untouched', otherEnvs === 0);
    ck.add('latency split recorded (caller / gateway pre-backend / primary leg)', true, `caller ${fmt(b.caller)}; pre-backend ${fmt(b.preBackend)}; primary leg ${fmt(b.primaryLeg)}`);
    // Mirror completeness is an observation (best-effort mechanism), reported, not asserted.
    const mirror = { ...qa2, observation: qa2.missing === 0 && qa2.duplicates === 0 ? 'complete' : 'INCOMPLETE - evidence for durable messaging' };
    row({ test: 'T07', requestId: `${prefix}0000..${String(N - 1).padStart(4, '0')}`, primary: `QA: ${qa.total}/${N}`, paired: `QA2: ${qa2.total}/${N} (missing ${qa2.missing}, dup ${qa2.duplicates})`, caller: `${b.ok}/${N} OK`, latencyMs: `caller ${fmt(b.caller)}`, isolation: `gateway pre-backend p95 ${b.preBackend?.p95 ?? 'n/a'}; primary leg p95 ${b.primaryLeg?.p95 ?? 'n/a'}` });
    return { ck, data: { N, concurrency: b.conc, callerOk: b.ok, qa, qa2: mirror, latency: b.caller, preBackend: b.preBackend, mirrorDispatch: b.mirrorDispatch, primaryLeg: b.primaryLeg } };
  },
};

T.T08 = {
  name: 'Duplicate business request',
  async run() {
    const ck = new Checks();
    const cid = `${PREFIX}-t08`;
    const body = JSON.stringify({ orderNumber: 'POC-DUP-1', status: 'RETURNED', correlationId: cid });
    const r1 = await callApi('QA', { correlationId: cid, body });
    const r2 = await callApi('QA', { correlationId: cid, body });
    ck.add('both calls HTTP 200', r1.status === 200 && r2.status === 200, `${r1.status}, ${r2.status}`);
    const { c } = await observe(cid, (c) => c.QA >= 2 && c.QA2 >= 2);
    ck.add('observed counts recorded', true, JSON.stringify(c));
    row({ test: 'T08', requestId: cid, primary: `QA: ${c.QA} rcvd`, paired: `QA2: ${c.QA2} rcvd`, caller: `${r1.status}, ${r2.status}`, latencyMs: `${r1.ms}, ${r2.ms}`, isolation: 'no dedup in APIM' });
    return { ck, data: { counts: c, conclusion: c.QA === 2 && c.QA2 === 2 ? 'APIM forwards duplicates to both primary and paired; idempotency must live in each target application (keyed on business ID).' : 'Unexpected counts; investigate.' } };
  },
};

T.T09 = {
  name: 'Key without an environment is rejected (fail closed)',
  async run() {
    const ck = new Checks();
    if (!E.NOENV_SUBSCRIPTION_KEY) {
      ck.add('NOENV_SUBSCRIPTION_KEY configured', false, 'run scripts/configure.sh');
      return { ck };
    }
    const cid = `${PREFIX}-t09`;
    const r = await callApi('NOENV', { correlationId: cid });
    ck.add('caller rejected with 403', r.status === 403, r.status);
    ck.add('no backend answered', r.json?.backend === undefined, r.json?.backend ?? 'none');
    await sleep(10_000);
    const c = countBy(await receipts({ correlationId: cid }));
    ck.add('no backend received anything', ENVS.every((b) => c[b] === 0), JSON.stringify(c));
    row({ test: 'T09', requestId: cid, primary: 'none', paired: 'none', caller: `${r.status}`, latencyMs: r.ms, isolation: ck.ok ? 'PASS (fail closed)' : 'FAIL' });
    return { ck, data: { counts: c } };
  },
};

// ---------- isolation under load ----------
/** Burst while QA2 is degraded via test headers, compared with a healthy burst in the same run. */
async function degradedBurst(id, headers, pairedLabel) {
  const ck = new Checks();
  const base = await baselineBurst();
  const prefix = `${PREFIX}-${id.toLowerCase()}-`;
  const b = await burst(prefix, { headers });
  burstChecks(ck, b, base);
  const { qa, qa2, otherEnvs } = await burstReceipts(prefix, b.n, { waitMs: 240_000 });
  ck.add('QA received each request exactly once', qa.total === b.n && qa.missing === 0 && qa.duplicates === 0, JSON.stringify(qa));
  ck.add('UAT/UAT2 untouched', otherEnvs === 0);
  ck.add('QA2 degradation actually applied (mirror receipts observed)', qa2.total > 0, JSON.stringify(qa2));
  row({ test: id, requestId: `${prefix}0000..${String(b.n - 1).padStart(4, '0')}`, primary: `QA: ${qa.total}/${b.n}`, paired: `${pairedLabel}: ${qa2.total}/${b.n} rcvd`, caller: `${b.ok}/${b.n} OK`, latencyMs: `degraded ${fmt(b.caller)} / healthy ${fmt(base.caller)}`, isolation: `${ck.ok ? 'PASS' : 'FAIL'}; gateway pre-backend p95 ${b.preBackend?.p95 ?? 'n/a'}` });
  return { ck, data: { n: b.n, concurrency: b.conc, healthy: { caller: base.caller, preBackend: base.preBackend }, degraded: { caller: b.caller, preBackend: b.preBackend, mirrorDispatch: b.mirrorDispatch, primaryLeg: b.primaryLeg }, qa, qa2 } };
}

T.T10 = {
  name: 'Burst while QA2 is slow (25 s) - caller not held up',
  run: () => degradedBurst('T10', { 'x-poc-delay': 'QA2:25000' }, 'QA2 delayed 25 s'),
};

T.T11 = {
  name: 'Burst while QA2 is failing (503) - caller not affected',
  run: () => degradedBurst('T11', { 'x-poc-fail': 'QA2' }, 'QA2 returning 503'),
};

T.T12 = {
  name: 'Burst while QA2 drops packets (non-routable address) - caller not held up',
  async run() {
    const ck = new Checks();
    const base = await baselineBurst();
    const prefix = `${PREFIX}-t12-burst-`; // distinct from the t12-probe-*/t12-restore-* IDs
    let b, probe, rc;
    // 192.0.2.0/24 is TEST-NET-1 (RFC 5737): never routed, so connections hang instead of being refused.
    await withPairedOverride('https://192.0.2.1/blackhole', ck, 't12', async () => {
      probe = await waitPairedDark('t12-probe');
      ck.add('QA2 actually unreachable (0 receipts)', probe.counts.QA2 === 0, JSON.stringify(probe.counts));
      b = await burst(prefix);
      rc = await burstReceipts(prefix, b.n, { expectPaired: false, waitMs: 30_000 });
    });
    burstChecks(ck, b, base);
    ck.add('QA received each request exactly once', rc.qa.total === b.n && rc.qa.missing === 0, JSON.stringify(rc.qa));
    ck.add('nothing reached QA2 during the burst', rc.qa2.total === 0, JSON.stringify(rc.qa2));
    row({ test: 'T12', requestId: `${prefix}0000..${String(b.n - 1).padStart(4, '0')}`, primary: `QA: ${rc.qa.total}/${b.n}`, paired: 'QA2: non-routable (192.0.2.1)', caller: `${b.ok}/${b.n} OK`, latencyMs: `degraded ${fmt(b.caller)} / healthy ${fmt(base.caller)}`, isolation: `${ck.ok ? 'PASS' : 'FAIL'}; gateway pre-backend p95 ${b.preBackend?.p95 ?? 'n/a'}` });
    return { ck, data: { n: b.n, concurrency: b.conc, healthy: { caller: base.caller, preBackend: base.preBackend }, degraded: { caller: b.caller, preBackend: b.preBackend, mirrorDispatch: b.mirrorDispatch, primaryLeg: b.primaryLeg }, qa: rc.qa, qa2: rc.qa2 } };
  },
};

// ---------- telemetry correlation ----------
async function telemetry(resultsFile) {
  const run = JSON.parse(readFileSync(resultsFile, 'utf8'));
  const ids = run.tests.flatMap((t) => t.rows ?? []).map((r) => r.requestId).filter((x) => x && !x.includes('..') && !x.includes(','));
  if (!ids.length) throw new Error('no correlation IDs in results file');
  const where = ids.map((id) => `tostring(customDimensions) contains "${id}" or message contains "${id}"`).join(' or ');
  const query = `union requests, traces, dependencies | where timestamp > ago(2d) | extend message = tostring(column_ifexists("message", "")) | where ${where} | project timestamp, itemType, cloud_RoleName, name, resultCode = tostring(column_ifexists("resultCode", "")), message | order by timestamp asc`;
  const bodyFile = join(RESULTS_DIR, '.telemetry-query.json');
  writeFileSync(bodyFile, JSON.stringify({ query }));
  const out = JSON.parse(az(['rest', '--method', 'post', '--url', `https://api.applicationinsights.io/v1/apps/${E.APPINSIGHTS_APP_ID}/query`, '--resource', 'https://api.applicationinsights.io', '--body', `@${bodyFile}`]));
  const t = out.tables[0];
  const lines = ['| timestamp | itemType | role | name | result | message |', '|---|---|---|---|---|---|'];
  for (const r of t.rows) lines.push('| ' + r.map((v) => String(v ?? '').replace(/\|/g, '\\|').slice(0, 220)).join(' | ') + ' |');
  const md = `# Telemetry for run ${run.run}\n\nCorrelation IDs: ${ids.length}. Rows: ${t.rows.length}. (App Insights ingestion can lag several minutes.)\n\n${lines.join('\n')}\n`;
  const outFile = resultsFile.replace(/\.json$/, '-telemetry.md');
  writeFileSync(outFile, md);
  console.log(md.split('\n').slice(0, 40).join('\n'));
  console.log(`\nwritten: ${outFile}`);
}

// ---------- main ----------
async function main() {
  const args = process.argv.slice(2);
  mkdirSync(RESULTS_DIR, { recursive: true });
  if (args[0] === '--telemetry') return telemetry(args[1]);

  const selected = args.length ? args.map((a) => a.toUpperCase().replace('T03A', 'T03a').replace('T03B', 'T03b')) : Object.keys(T);
  for (const s of selected) if (!T[s]) throw new Error(`unknown test ${s}; known: ${Object.keys(T).join(', ')}`);

  console.log(`Run ${RUN} | QA ${E.QA_GATEWAY_URL} | UAT ${E.UAT_GATEWAY_URL}\n`);
  const tests = [];
  for (const id of selected) {
    process.stdout.write(`${id} ${T[id].name} ... `);
    const before = rows.length;
    let ck, data, error;
    try { ({ ck, data } = await T[id].run()); } catch (e) { error = String(e?.stack ?? e); ck = new Checks(); ck.add('ran without error', false, error); }
    console.log(ck.ok ? 'PASS' : 'FAIL');
    for (const i of ck.items) console.log(`    ${i.ok ? '✓' : '✗'} ${i.name}${i.detail ? `  [${i.detail}]` : ''}`);
    tests.push({ id, name: T[id].name, pass: ck.ok, checks: ck.items, data, error, rows: rows.slice(before) });
  }

  const passed = tests.filter((t) => t.pass).length;
  const summary = { run: RUN, at: new Date().toISOString(), qaGateway: E.QA_GATEWAY_URL, uatGateway: E.UAT_GATEWAY_URL, passed, total: tests.length, tests };
  const base = join(RESULTS_DIR, `run-${RUN}`);
  writeFileSync(`${base}.json`, JSON.stringify(summary, null, 2));
  const md = [
    `# POC results - run ${RUN}`,
    '',
    `${passed}/${tests.length} tests passed.`,
    '',
    '| Test | Request ID | Primary target/result | Paired target/result | Caller result | Observed latency (ms) | Failure isolation |',
    '|---|---|---|---|---|---|---|',
    ...rows.map((r) => `| ${r.test} | \`${r.requestId}\` | ${r.primary} | ${r.paired} | ${r.caller} | ${r.latencyMs} | ${r.isolation} |`),
    '',
    ...tests.map((t) => `- **${t.id} ${t.pass ? 'PASS' : 'FAIL'}** ${t.name}: ${t.checks.map((c) => `${c.ok ? '✓' : '✗'} ${c.name}${c.detail ? ` (${c.detail})` : ''}`).join('; ')}`),
    '',
  ].join('\n');
  writeFileSync(`${base}.md`, md);
  console.log(`\n${passed}/${tests.length} passed. Results: ${base}.md`);
  console.log(`Telemetry correlation (after a few minutes): node tests/acceptance.mjs --telemetry "${base}.json"`);
  process.exitCode = passed === tests.length ? 0 : 1;
}

main().catch((e) => { console.error(e); process.exitCode = 2; });
