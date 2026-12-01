// Server side of the test console: the browser asks us to send a request, and we call the APIM
// gateway with the subscription key (which never reaches the browser), exactly as MuleSoft would.
import { randomBytes } from 'node:crypto';

export const OPERATIONS = ['/orders/returns', '/orders/status', '/orders/acknowledgements'];
export const PAIRS = { QA: 'QA2', UAT: 'UAT2' };
export const SLOW_MS = 25_000;

/** Scenario -> test-control headers. Headers name their target backend (see core.js). */
export const SCENARIOS = {
  normal: { label: 'Normal: primary and paired healthy', headers: () => ({}) },
  'paired-down': { label: 'Paired backend failing (503)', headers: (p, m) => ({ 'x-poc-fail': m }) },
  'paired-slow': { label: `Paired backend slow (${SLOW_MS / 1000} s)`, headers: (p, m) => ({ 'x-poc-delay': `${m}:${SLOW_MS}` }) },
  'primary-down': { label: 'Primary backend failing (503)', headers: (p) => ({ 'x-poc-fail': p }) },
};

const MAX_PAYLOAD = 4096;

export async function sendThroughGateway({ input, settings = process.env, fetchImpl = fetch }) {
  const env = String(input?.env ?? '').toUpperCase();
  const operation = input?.operation ?? OPERATIONS[0];
  const scenario = input?.scenario ?? 'normal';
  if (!PAIRS[env]) return { status: 400, body: { error: 'env must be QA or UAT' } };
  if (!OPERATIONS.includes(operation)) return { status: 400, body: { error: 'unknown operation' } };
  if (!SCENARIOS[scenario]) return { status: 400, body: { error: 'unknown scenario' } };

  const gateway = settings[`${env}_GATEWAY_URL`];
  const key = settings[`${env}_SUBSCRIPTION_KEY`];
  const apiPath = settings.API_PATH;
  if (!gateway || !key || !apiPath) {
    return { status: 503, body: { error: `console not configured for ${env}; run scripts/configure.sh` } };
  }

  const correlationId = `ui-${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${randomBytes(3).toString('hex')}`;
  let payload = { orderNumber: `POC-${Math.floor(10000 + Math.random() * 89999)}`, status: 'RETURNED' };
  if (typeof input?.payload === 'string' && input.payload.trim()) {
    if (input.payload.length > MAX_PAYLOAD) return { status: 400, body: { error: `payload > ${MAX_PAYLOAD} bytes` } };
    try {
      payload = JSON.parse(input.payload);
    } catch {
      return { status: 400, body: { error: 'payload is not valid JSON' } };
    }
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
      return { status: 400, body: { error: 'payload must be a JSON object' } };
    }
  }
  payload = { ...payload, correlationId };

  const url = `${gateway.replace(/\/+$/, '')}/${apiPath}${operation}`;
  const headers = {
    'content-type': 'application/json',
    'Ocp-Apim-Subscription-Key': key,
    'x-correlation-id': correlationId,
    ...SCENARIOS[scenario].headers(env, PAIRS[env]),
  };
  const t0 = performance.now();
  let res, text;
  try {
    res = await fetchImpl(url, { method: 'POST', headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(60_000) });
    text = await res.text();
  } catch (e) {
    return { status: 200, body: { correlationId, env, paired: PAIRS[env], operation, scenario, caller: { status: 0, error: String(e?.message ?? e), latencyMs: Math.round(performance.now() - t0) } } };
  }
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  return {
    status: 200,
    body: {
      correlationId,
      env,
      paired: PAIRS[env],
      operation,
      scenario,
      // Shown in the UI so it's clear what was sent; no keys.
      request: { method: 'POST', url, controlHeaders: SCENARIOS[scenario].headers(env, PAIRS[env]), payload },
      caller: { status: res.status, latencyMs: Math.round(performance.now() - t0), body: json ?? text.slice(0, 500), correlationHeader: res.headers.get('x-correlation-id') },
    },
  };
}

export function consoleConfig(settings = process.env) {
  return {
    operations: OPERATIONS,
    scenarios: Object.fromEntries(Object.entries(SCENARIOS).map(([k, v]) => [k, v.label])),
    pairs: PAIRS,
    slowMs: SLOW_MS,
    gateways: { QA: settings.QA_GATEWAY_URL ?? null, UAT: settings.UAT_GATEWAY_URL ?? null },
    apiPath: settings.API_PATH ?? null,
  };
}
