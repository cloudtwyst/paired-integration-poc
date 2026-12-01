# Mock backends (QA / QA2 / UAT / UAT2)

One Azure Function App (Node 22, v4 programming model) serving all four mock environments.

| Route | Auth | Purpose |
|---|---|---|
| `POST /api/mock/{qa\|qa2\|uat\|uat2}/{*path}` | function key | Business mock. Returns `{accepted, backend, correlationId, operation, bodySha256}` |
| `GET /api/poc/receipts?correlationId=…` or `?correlationPrefix=…` (≥ 8 chars) | function key | What each backend received, for the acceptance tests |

Each request is recorded (Azure Table `receipts`, or memory locally) **before** any simulated delay:
time, backend, correlation ID, method, operation, SHA-256 of the body, `x-poc-mirror-of`, outcome.
The payload itself and auth headers are never logged.

## Failure / delay controls

| Control | Example | Effect |
|---|---|---|
| Header `x-poc-fail` | `QA2` | Named backend(s) return 503 |
| Header `x-poc-delay` | `QA2:25000` | Named backend waits N ms (max 120 s) before answering |
| App setting `FAIL_BACKENDS` | `QA2,UAT2` | Persistent failure until cleared |
| App setting `DELAY_BACKENDS` | `QA2:25000` | Persistent delay until cleared |

Headers name their target, so APIM can forward them to both primary and mirror and only the
named backend reacts. They are POC-only test controls.

## Local

```bash
npm install
npm test                 # unit + HTTP tests (node:test)
npm run start:local      # http://localhost:7071, same routes, no auth, in-memory receipts
```
