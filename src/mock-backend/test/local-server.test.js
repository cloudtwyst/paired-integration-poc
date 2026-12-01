// HTTP-level test of the local server: the same mock logic exposed over real sockets.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../local-server.js';

let server, base;
before(async () => {
  server = createServer({ settings: {}, sleep: async () => {} });
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}/api`;
});
after(() => server.close());

const post = (env, headers = {}) =>
  fetch(`${base}/mock/${env}/integration/v1/orders/returns`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ orderNumber: 'POC-1', status: 'RETURNED', correlationId: 'local-http-0001' }),
  });

test('four backends answer with their identity; receipts are queryable', async () => {
  for (const env of ['qa', 'qa2', 'uat', 'uat2']) {
    const r = await post(env, { 'x-correlation-id': `local-http-${env}` });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).backend, env.toUpperCase());
  }
  const q = await (await fetch(`${base}/poc/receipts?correlationPrefix=local-http-`)).json();
  assert.equal(q.count, 4);
});

test('targeted failure over HTTP', async () => {
  const r = await post('qa2', { 'x-poc-fail': 'QA2', 'x-correlation-id': 'local-http-fail' });
  assert.equal(r.status, 503);
  const ok = await post('qa', { 'x-poc-fail': 'QA2', 'x-correlation-id': 'local-http-fail' });
  assert.equal(ok.status, 200);
});
