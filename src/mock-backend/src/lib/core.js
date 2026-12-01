// Pure request-handling logic for the QA / QA2 / UAT / UAT2 mock backends.
// Kept free of Azure Functions types so it can be unit-tested and reused by local-server.js.
import { createHash, randomUUID } from 'node:crypto';

export const BACKENDS = Object.freeze({ qa: 'QA', qa2: 'QA2', uat: 'UAT', uat2: 'UAT2' });
export const MAX_DELAY_MS = 120_000;

export function resolveBackend(envSegment) {
  return BACKENDS[String(envSegment ?? '').toLowerCase()] ?? null;
}

export function sha256(text) {
  return createHash('sha256').update(text ?? '', 'utf8').digest('hex');
}

/** "QA2, uat2" -> Set{"QA2","UAT2"} */
export function parseList(value) {
  return new Set(
    String(value ?? '')
      .split(',')
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean),
  );
}

/** "QA2:25000,UAT2:1000" -> Map{"QA2"=>25000,"UAT2"=>1000} (invalid entries ignored, capped). */
export function parseDelays(value) {
  const out = new Map();
  for (const part of String(value ?? '').split(',')) {
    const [name, ms] = part.split(':').map((s) => s?.trim());
    const n = Number(ms);
    if (name && Number.isFinite(n) && n > 0) out.set(name.toUpperCase(), Math.min(n, MAX_DELAY_MS));
  }
  return out;
}

/**
 * Failure/delay simulation. Controlled by app settings (FAIL_BACKENDS, DELAY_BACKENDS) or by
 * per-request headers (x-poc-fail, x-poc-delay). Each control names the backend it targets, so a
 * header that APIM forwards to both primary and mirror only affects the named backend.
 */
export function decideSimulation(backend, getHeader, settings = {}) {
  const fail =
    parseList(settings.FAIL_BACKENDS).has(backend) || parseList(getHeader('x-poc-fail')).has(backend);
  const delayMs = Math.max(
    parseDelays(settings.DELAY_BACKENDS).get(backend) ?? 0,
    parseDelays(getHeader('x-poc-delay')).get(backend) ?? 0,
  );
  return { fail, delayMs };
}

export function extractCorrelationId(getHeader, bodyText) {
  const fromHeader = (getHeader('x-correlation-id') ?? '').trim();
  if (fromHeader) return fromHeader.slice(0, 128);
  try {
    const id = JSON.parse(bodyText)?.correlationId;
    if (typeof id === 'string' && id.trim()) return id.trim().slice(0, 128);
  } catch {
    /* non-JSON body */
  }
  return null;
}

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Handle one business request.
 * @returns {Promise<{status:number, body:object, log:object|null}>}
 */
export async function handleMockRequest({
  envSegment,
  path,
  method,
  getHeader,
  bodyText,
  settings = {},
  store,
  now = () => new Date(),
  sleep = defaultSleep,
}) {
  const backend = resolveBackend(envSegment);
  if (!backend) {
    return { status: 404, body: { error: `unknown backend '${envSegment}'` }, log: null };
  }

  const correlationId = extractCorrelationId(getHeader, bodyText) ?? 'missing-correlation-id';
  const operation = '/' + String(path ?? '').replace(/^\/+/, '');
  const { fail, delayMs } = decideSimulation(backend, getHeader, settings);
  const receipt = {
    id: randomUUID(),
    receivedAt: now().toISOString(),
    backend,
    correlationId,
    method: String(method ?? '').toUpperCase(),
    operation,
    bodySha256: sha256(bodyText),
    bodyBytes: Buffer.byteLength(bodyText ?? '', 'utf8'),
    mirrorOf: (getHeader('x-poc-mirror-of') ?? '').trim() || null,
    outcome: fail ? 'simulated-failure' : 'accepted',
    delayMs,
  };

  // Record arrival before any simulated delay, so mirror arrival time is observable.
  await store.add(receipt);
  if (delayMs > 0) await sleep(delayMs);

  if (fail) {
    return {
      status: 503,
      body: { accepted: false, backend, correlationId, error: 'simulated backend failure' },
      log: receipt,
    };
  }
  return {
    status: 200,
    body: { accepted: true, backend, correlationId, operation, bodySha256: receipt.bodySha256 },
    log: receipt,
  };
}

/** Table Storage keys may not contain / \ # ? or control chars. */
export function toPartitionKey(correlationId) {
  return String(correlationId).replace(/[\/\\#?\u0000-\u001f\u007f-\u009f]/g, '_');
}
