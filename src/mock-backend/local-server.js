// Local stand-in for the Function App (no Azure Functions Core Tools needed).
// Same routes and logic as src/functions/mock.js; in-memory receipts. No auth.
//   node local-server.js            -> http://localhost:7071
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { handleMockRequest } from './src/lib/core.js';
import { createMemoryStore, queryReceipts } from './src/lib/store.js';
import { sendThroughGateway, consoleConfig } from './src/lib/console.js';

const CONSOLE_HTML = readFileSync(new URL('./src/console/index.html', import.meta.url), 'utf8');

export function createServer({ store = createMemoryStore(), settings = process.env, sleep } = {}) {
  return http.createServer(async (req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    try {
      const url = new URL(req.url, 'http://localhost');
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const bodyText = Buffer.concat(chunks).toString('utf8');

      const m = url.pathname.match(/^\/api\/mock\/([^/]+)\/(.*)$/);
      if (m && ['POST', 'PUT'].includes(req.method)) {
        const r = await handleMockRequest({
          envSegment: m[1],
          path: m[2],
          method: req.method,
          getHeader: (n) => req.headers[n.toLowerCase()] ?? null,
          bodyText,
          settings,
          store,
          ...(sleep ? { sleep } : {}),
        });
        if (r.log) console.log(JSON.stringify({ event: 'mock-receipt', ...r.log }));
        return send(r.status, r.body);
      }
      if (url.pathname === '/api/poc/receipts' && req.method === 'GET') {
        const r = await queryReceipts(store, {
          correlationId: url.searchParams.get('correlationId'),
          correlationPrefix: url.searchParams.get('correlationPrefix'),
        });
        return send(r.status, r.body);
      }
      if (url.pathname === '/api/poc/console' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(CONSOLE_HTML);
      }
      if (url.pathname === '/api/poc/config' && req.method === 'GET') return send(200, consoleConfig(settings));
      if (url.pathname === '/api/poc/send' && req.method === 'POST') {
        let input;
        try { input = JSON.parse(bodyText); } catch { return send(400, { error: 'invalid JSON' }); }
        const r = await sendThroughGateway({ input, settings });
        return send(r.status, r.body);
      }
      send(404, { error: 'not found' });
    } catch (e) {
      send(500, { error: String(e?.message ?? e) });
    }
  });
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 7071);
  createServer().listen(port, () => console.log(`mock backends on http://localhost:${port}/api/mock/{qa|qa2|uat|uat2}/...`));
}
