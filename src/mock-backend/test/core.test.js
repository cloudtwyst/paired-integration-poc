import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveBackend,
  parseDelays,
  decideSimulation,
  extractCorrelationId,
  handleMockRequest,
  toPartitionKey,
  MAX_DELAY_MS,
} from '../src/lib/core.js';
import { createMemoryStore, queryReceipts } from '../src/lib/store.js';

const hdr = (h = {}) => (n) => h[n.toLowerCase()] ?? null;
const body = JSON.stringify({ orderNumber: 'POC-10001', status: 'RETURNED', correlationId: 'poc-correlation-10001' });
const req = (over = {}) => ({
  envSegment: 'qa',
  path: 'integration/v1/orders/returns',
  method: 'POST',
  getHeader: hdr(),
  bodyText: body,
  store: createMemoryStore(),
  sleep: async () => {},
  ...over,
});

test('resolves only the four known backends', () => {
  assert.equal(resolveBackend('QA2'), 'QA2');
  assert.equal(resolveBackend('uat'), 'UAT');
  assert.equal(resolveBackend('prod'), null);
  assert.equal(resolveBackend(undefined), null);
});

test('delay parsing ignores junk and caps', () => {
  const d = parseDelays('qa2:25000, bogus, uat2:abc, UAT:999999999');
  assert.equal(d.get('QA2'), 25000);
  assert.equal(d.has('UAT2'), false);
  assert.equal(d.get('UAT'), MAX_DELAY_MS);
});

test('simulation header targets only the named backend', () => {
  const h = hdr({ 'x-poc-fail': 'QA2', 'x-poc-delay': 'QA2:5000' });
  assert.deepEqual(decideSimulation('QA', h), { fail: false, delayMs: 0 });
  assert.deepEqual(decideSimulation('QA2', h), { fail: true, delayMs: 5000 });
  assert.deepEqual(decideSimulation('UAT', hdr(), { FAIL_BACKENDS: 'uat' }), { fail: true, delayMs: 0 });
});

test('correlation id: header wins, then body', () => {
  assert.equal(extractCorrelationId(hdr({ 'x-correlation-id': 'h-1' }), body), 'h-1');
  assert.equal(extractCorrelationId(hdr(), body), 'poc-correlation-10001');
  assert.equal(extractCorrelationId(hdr(), 'not json'), null);
});

test('primary returns its own identity and records a receipt', async () => {
  const r = await handleMockRequest(req());
  assert.equal(r.status, 200);
  assert.equal(r.body.backend, 'QA');
  assert.equal(r.body.correlationId, 'poc-correlation-10001');
  assert.equal(r.body.operation, '/integration/v1/orders/returns');
  assert.match(r.body.bodySha256, /^[0-9a-f]{64}$/);
});

test('same payload to primary and mirror yields matching body hashes', async () => {
  const store = createMemoryStore();
  await handleMockRequest(req({ store }));
  await handleMockRequest(req({ store, envSegment: 'qa2', getHeader: hdr({ 'x-poc-mirror-of': 'QA' }) }));
  const { body: q } = await queryReceipts(store, { correlationId: 'poc-correlation-10001' });
  assert.equal(q.count, 2);
  assert.deepEqual(q.receipts.map((r) => r.backend).sort(), ['QA', 'QA2']);
  assert.equal(q.receipts[0].bodySha256, q.receipts[1].bodySha256);
  assert.equal(q.receipts.find((r) => r.backend === 'QA2').mirrorOf, 'QA');
});

test('simulated failure returns 503 but still records the attempt', async () => {
  const store = createMemoryStore();
  const r = await handleMockRequest(req({ store, envSegment: 'qa2', getHeader: hdr({ 'x-poc-fail': 'QA2' }) }));
  assert.equal(r.status, 503);
  assert.equal(r.body.backend, 'QA2');
  const [rec] = await store.list({ correlationId: 'poc-correlation-10001' });
  assert.equal(rec.outcome, 'simulated-failure');
});

test('delay is applied after the receipt is recorded', async () => {
  const store = createMemoryStore();
  const seen = [];
  await handleMockRequest(
    req({
      store,
      envSegment: 'qa2',
      getHeader: hdr({ 'x-poc-delay': 'QA2:25000' }),
      sleep: async (ms) => seen.push({ ms, recorded: (await store.list({ correlationId: 'poc-correlation-10001' })).length }),
    }),
  );
  assert.deepEqual(seen, [{ ms: 25000, recorded: 1 }]);
});

test('unknown backend is rejected without a receipt', async () => {
  const store = createMemoryStore();
  const r = await handleMockRequest(req({ store, envSegment: 'prod' }));
  assert.equal(r.status, 404);
  assert.equal((await store.list({ correlationPrefix: 'poc' })).length, 0);
});

test('receipt query requires a specific id or a long-enough prefix', async () => {
  const store = createMemoryStore();
  assert.equal((await queryReceipts(store, {})).status, 400);
  assert.equal((await queryReceipts(store, { correlationPrefix: 'poc' })).status, 400);
  assert.equal((await queryReceipts(store, { correlationPrefix: 'poc-corr' })).status, 200);
});

test('partition key sanitising', () => {
  assert.equal(toPartitionKey('a/b\\c#d?e'), 'a_b_c_d_e');
});
