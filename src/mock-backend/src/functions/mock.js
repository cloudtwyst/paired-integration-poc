// Azure Functions (Node v4 programming model) entry points.
//   POST /api/mock/{qa|qa2|uat|uat2}/{*path}   business mock (function key required)
//   GET  /api/poc/receipts?correlationId=... receipt query for tests (function key required)
//   GET  /api/poc/console?code=<key>         test console web page
//   GET  /api/poc/config, POST /api/poc/send  console API (server calls APIM with the subscription key)
import { readFileSync } from 'node:fs';
import { app } from '@azure/functions';
import { handleMockRequest } from '../lib/core.js';
import { getStore, queryReceipts } from '../lib/store.js';
import { sendThroughGateway, consoleConfig } from '../lib/console.js';

const CONSOLE_HTML = readFileSync(new URL('../console/index.html', import.meta.url), 'utf8');
const NO_STORE = { 'cache-control': 'no-store' };

app.http('console', {
  methods: ['GET'],
  authLevel: 'function',
  route: 'poc/console',
  handler: async () => ({
    status: 200,
    body: CONSOLE_HTML,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      ...NO_STORE,
      // The page holds the function key in its URL; don't leak it via Referer or framing.
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
      'content-security-policy': "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
    },
  }),
});

app.http('consoleConfig', {
  methods: ['GET'],
  authLevel: 'function',
  route: 'poc/config',
  handler: async () => ({ status: 200, jsonBody: consoleConfig(), headers: NO_STORE }),
});

app.http('consoleSend', {
  methods: ['POST'],
  authLevel: 'function',
  route: 'poc/send',
  handler: async (request, context) => {
    let input;
    try { input = await request.json(); } catch { return { status: 400, jsonBody: { error: 'invalid JSON' } }; }
    const r = await sendThroughGateway({ input });
    if (r.body?.correlationId) {
      context.log(JSON.stringify({ event: 'console-send', correlationId: r.body.correlationId, env: r.body.env, scenario: r.body.scenario, callerStatus: r.body.caller?.status, latencyMs: r.body.caller?.latencyMs }));
    }
    return { status: r.status, jsonBody: r.body, headers: NO_STORE };
  },
});

app.http('mockBackend', {
  methods: ['POST', 'PUT'],
  authLevel: 'function',
  route: 'mock/{env}/{*path}',
  handler: async (request, context) => {
    const store = await getStore();
    const result = await handleMockRequest({
      envSegment: request.params.env,
      path: request.params.path,
      method: request.method,
      getHeader: (n) => request.headers.get(n),
      bodyText: await request.text(),
      settings: process.env,
      store,
    });
    if (result.log) {
      // Structured line for App Insights traces. Body hash only; never the payload or auth headers.
      const { id, bodyBytes, ...safe } = result.log;
      context.log(JSON.stringify({ event: 'mock-receipt', ...safe }));
    }
    return { status: result.status, jsonBody: result.body };
  },
});

app.http('receipts', {
  methods: ['GET'],
  authLevel: 'function',
  route: 'poc/receipts',
  handler: async (request) => {
    const store = await getStore();
    const result = await queryReceipts(store, {
      correlationId: request.query.get('correlationId'),
      correlationPrefix: request.query.get('correlationPrefix'),
    });
    return { status: result.status, jsonBody: result.body };
  },
});
