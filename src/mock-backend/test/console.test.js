import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sendThroughGateway, consoleConfig } from '../src/lib/console.js';

const settings = {
  QA_GATEWAY_URL: 'https://gw-qa.example',
  UAT_GATEWAY_URL: 'https://gw-uat.example',
  QA_SUBSCRIPTION_KEY: 'k-qa',
  UAT_SUBSCRIPTION_KEY: 'k-uat',
  API_PATH: 'integration/v1',
};

function fakeFetch(calls) {
  return async (url, init) => {
    calls.push({ url, init });
    const body = JSON.parse(init.body);
    return new Response(JSON.stringify({ accepted: true, backend: 'QA', correlationId: body.correlationId }), {
      status: 200,
      headers: { 'x-correlation-id': body.correlationId },
    });
  };
}

test('sends to the selected gateway with key, correlation and scenario headers', async () => {
  const calls = [];
  const r = await sendThroughGateway({ input: { env: 'qa', operation: '/orders/status', scenario: 'paired-down' }, settings, fetchImpl: fakeFetch(calls) });
  assert.equal(r.status, 200);
  assert.equal(calls[0].url, 'https://gw-qa.example/integration/v1/orders/status');
  const h = calls[0].init.headers;
  assert.equal(h['Ocp-Apim-Subscription-Key'], 'k-qa');
  assert.equal(h['x-poc-fail'], 'QA2');
  assert.equal(h['x-correlation-id'], r.body.correlationId);
  assert.equal(JSON.parse(calls[0].init.body).correlationId, r.body.correlationId);
  assert.equal(r.body.caller.body.backend, 'QA');
  assert.ok(!JSON.stringify(r.body).includes('k-qa'), 'subscription key must not be returned to the browser');
});

test('scenario headers target the right backend per pair', async () => {
  const calls = [];
  await sendThroughGateway({ input: { env: 'UAT', scenario: 'paired-slow' }, settings, fetchImpl: fakeFetch(calls) });
  await sendThroughGateway({ input: { env: 'UAT', scenario: 'primary-down' }, settings, fetchImpl: fakeFetch(calls) });
  assert.equal(calls[0].init.headers['x-poc-delay'], 'UAT2:25000');
  assert.equal(calls[1].init.headers['x-poc-fail'], 'UAT');
});

test('custom payload keeps fields and gets the correlation ID', async () => {
  const calls = [];
  await sendThroughGateway({ input: { env: 'QA', payload: '{"orderNumber":"X-1","status":"NEW"}' }, settings, fetchImpl: fakeFetch(calls) });
  const sent = JSON.parse(calls[0].init.body);
  assert.equal(sent.orderNumber, 'X-1');
  assert.match(sent.correlationId, /^ui-/);
});

test('rejects bad input and never calls arbitrary URLs', async () => {
  const calls = [];
  const f = fakeFetch(calls);
  for (const input of [{ env: 'PROD' }, { env: 'QA', operation: '/../../evil' }, { env: 'QA', scenario: 'x' }, { env: 'QA', payload: '[1]' }, { env: 'QA', payload: 'nope' }]) {
    assert.equal((await sendThroughGateway({ input, settings, fetchImpl: f })).status, 400, JSON.stringify(input));
  }
  assert.equal((await sendThroughGateway({ input: { env: 'QA' }, settings: {}, fetchImpl: f })).status, 503);
  assert.equal(calls.length, 0);
});

test('config exposes no keys', () => {
  assert.ok(!JSON.stringify(consoleConfig(settings)).includes('k-'));
});
