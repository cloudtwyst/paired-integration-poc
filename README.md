# Paired Environment Integration Replication — HTTP POC

Shows whether Azure API Management can mirror MuleSoft-originated HTTP traffic from a primary
environment to its paired environment (QA → QA2, UAT → UAT2). MuleSoft logic and the caller-facing
contract stay unchanged, and the primary does not depend on the paired environment.
The API is a neutral sample (`/integration/v1/orders/...`) with synthetic payloads. Swap in a real
API by changing `apim/api/openapi.yaml` and `apiPath` in `infra/main.bicep`.

> **Status: deployed through CI/CD to a test subscription. 9/9 acceptance tests passed on the
> two-APIM layout; the single non-prod APIM + Key Vault layout is validated by the latest pipeline run.**
> See [POC results](#poc-results).

## Architecture

```text
                   POST https://<prefix>-np.azure-api.net/integration/v1/orders/returns
MuleSoft QA  ── key mulesoft-qa  ──┐                       ┌─ product qa  ─► QA  (primary)  + one-way mirror ─► QA2
                                   ├─► APIM <prefix>-np ───┤
MuleSoft UAT ── key mulesoft-uat ──┘   one host, one path   └─ product uat ─► UAT (primary)  + one-way mirror ─► UAT2
any other key ───────────────────────► 403, no backend called (API policy, fail closed)

Product policy (qa.xml / uat.xml), inbound: correlation ID, buffer body
   ├─ send-one-way-request (mode=new) ─► paired   named value  qa2-base-url   (best effort, response discarded)
   └─ set-backend-service             ─► primary  backend      qa-primary     (authoritative, synchronous)
   ◄── primary response only

Secrets: Key Vault ─► APIM named value mock-func-key (KV reference, APIM managed identity)
                    ─► Function app settings *_SUBSCRIPTION_KEY (KV references, Function managed identity)
```

| Decision | Choice | Why |
|---|---|---|
| Environments | **One non-prod APIM.** Each environment is an APIM **product** with its own subscription (key). | The key MuleSoft already sends picks the environment, so host and path are identical for every environment. A key outside an environment product gets 403 (T09). Adding an environment means a product, a subscription and a policy file, not a new APIM. Prod is a separate deployment of the same template into a prod Azure subscription. |
| APIM SKU | Consumption by default (parameterised) | Cheap, created in minutes, can be destroyed cleanly. `send-one-way-request` and `trace` must be confirmed on the first deploy (gate T01). |
| Mirror mechanism | `send-one-way-request` in **inbound**, `mode="new"` | `new` uses an explicit header allow-list, so the caller's subscription key and `Authorization` header never reach the paired environment. `copy` would forward them. |
| Mirror on primary failure | Mirrored anyway (inbound, before primary) | Pure mirroring of what MuleSoft sent. T05 records it. To move the mirror to outbound and gate it on primary 2xx, make a one-block policy change. |
| Destinations | Backend entity (primary) + named value (paired) | No URLs in policy files. Each product policy names only its own backend and named value, with no shared variables, so `qa.xml` can only reach QA/QA2. |
| Mocks | One Function App, routes `/api/mock/{qa,qa2,uat,uat2}/…` | Four logical backends at the cost of one. Receipts in Table Storage give exact per-backend counts without waiting for App Insights ingestion. |
| Secrets | **Key Vault.** APIM's backend key is a KV-backed named value. The console's APIM keys are Function KV references. Both are read with managed identities. | No secret values in APIM config, app settings or the repo. Secrets are written through the Resource Manager API, so the pipeline needs only Contributor. |
| Vault access model | **Access policies** (`get` for the APIM and Function identities only) | Azure RBAC on the vault is Microsoft's preferred model, but the pipeline would need the right to create role assignments, which is a privilege escalation. To switch: set `enableRbacAuthorization: true` in `infra/modules/keyvault.bicep`, then have an Owner assign **Key Vault Secrets User** to the two identities. |

## Repository

```text
infra/            main.bicep, modules/{apim-service,apim-config,keyvault,function-app,monitoring}.bicep, parameters/test.bicepparam
apim/policies/    api.xml (fail closed), qa.xml / uat.xml (product policies; same logic, names substituted)
apim/api/         openapi.yaml (orders/returns, orders/status, orders/acknowledgements)
src/mock-backend/ Function App (mocks + test console) + local server + unit tests
tests/            acceptance.mjs (T01–T08) and the *.sh wrappers
scripts/          deploy.sh, configure.sh, destroy.sh, lib.sh
```

## Test console (web front end)

A single page served by the mock Function App. It plays the MuleSoft caller and shows where each
request went:

```text
https://<function-app>.azurewebsites.net/api/poc/console?code=<function key>
```

`scripts/configure.sh` prints the full link locally. In CI the link is masked because it contains the key.

- Pick an environment (QA → QA2 or UAT → UAT2), an operation and a scenario: normal, paired failing, paired slow (25 s), or primary failing. Then send. Both environments use the same gateway; the console sends that environment's subscription key, read from Key Vault.
- Four lanes (QA, QA2, UAT, UAT2) fill in live from the receipts: arrival time, outcome, delay, body hash.
- Checks are evaluated for each scenario: the caller got the primary's response, the primary received exactly once, the mirror arrived or failed as expected, the payload hash matched, and the other pair stayed untouched.
- **Run all scenarios** runs the four scenarios in a row and shows a pass/fail table. It takes about 1 minute, mostly waiting for the 25 s slow mirror.
- The browser never sees an APIM key. The page calls `/api/poc/send`, and the Function App calls APIM server-side with the subscription key. The target URL comes from a fixed allow-list (gateway + operation).

The "paired unreachable" case (DNS failure) changes APIM configuration, so it lives only in the automated suite (T03b), not the console.

Locally (no APIM): `cd src/mock-backend && npm run start:local` serves the page at
`http://localhost:7071/api/poc/console`. Set `QA_GATEWAY_URL` / `UAT_GATEWAY_URL` / `*_SUBSCRIPTION_KEY` / `API_PATH` to point it at real gateways.

## Prerequisites

- Azure CLI ≥ 2.60 with Bicep (`az bicep install`), Node ≥ 20, bash (Git Bash on Windows works).
- A **non-production** subscription where you can create resource groups.
- You select the subscription yourself. The scripts never switch it: `az account set --subscription <id>`.

## Deploy, test, destroy

```bash
cp .env.example .env              # fill in values (git-ignored)
scripts/deploy.sh                 # prints the target + what-if, asks to confirm, deploys, runs all tests
tests/smoke.sh                    # T01 T02
tests/paired-down-test.sh         # T03a T03b T04 T05  (architecture gate)
tests/wrong-pair-test.sh          # T06
tests/load-test.sh                # T07 (T07_COUNT=100 by default)
tests/run-all.sh                  # everything
tests/telemetry-check.sh          # a few minutes later: correlate the last run in App Insights
scripts/destroy.sh                # deletes the RG (only if tagged purpose=paired-integration-poc) and purges APIM
```

Guardrails in the scripts:
- deploy refuses if the active subscription ≠ `AZURE_SUBSCRIPTION_ID`, or the subscription or RG name contains "prod".
- deploy refuses to use an existing RG that isn't tagged `purpose=paired-integration-poc`.
- Re-running deploy is idempotent.
- `configure.sh` resets the paired named values, which repairs an interrupted T03b.

Local only (no Azure): `cd src/mock-backend && npm install && npm test`.

## CI/CD (GitHub Actions)

| Workflow | Trigger | Does |
|---|---|---|
| `ci-cd` / `validate` | every push and PR (not docs-only pushes) | unit tests, Bicep build, policy XML check, script syntax. Gets no Azure credentials. |
| `ci-cd` / `deploy` | push to `main`, or manual | `scripts/deploy.sh --yes --skip-tests`, then `tests/run-all.sh`. Results go to the job summary and an `acceptance-results` artifact. |
| `ci-cd` / `telemetry` | after deploy | waits 5 minutes for ingestion, then correlates the run's request IDs in App Insights |
| `destroy` | manual, type `DESTROY` | `scripts/destroy.sh --yes --keep-rg`: deletes everything except the RG and the (idle, free) Key Vault |

Azure access:
- OIDC federation, so no client secret exists anywhere.
- Entra app `gh-paired-integration-poc` has one federated credential, with subject `repo:cloudtwyst@285507581/paired-integration-poc@1479974584:environment:poc`. GitHub now issues tokens with the owner and repo IDs embedded in the subject, so the credential must use that exact form. The IDs survive renames, so a different repo reusing the name can't get a token.
- The `poc` GitHub environment only allows the `main` branch, so fork PRs and other branches can't get an Azure token.
- The identity has **Contributor on `rg-paired-integration-poc` only**. It can't create role assignments, which is why Key Vault uses access policies. It's also why the pipeline's destroy keeps the RG, and keeps the vault: the pipeline can't purge a soft-deleted vault, so deleting it would block the next deploy for 7 days. Locally, `scripts/destroy.sh` without `--keep-rg`, run as Owner, deletes the RG and purges the vault and APIM.

Configuration lives in the `poc` environment:
- Masked secrets: `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID`, `APIM_PUBLISHER_EMAIL`.
- Variables: `AZURE_LOCATION`, `AZURE_RESOURCE_GROUP`, `APIM_NAME`, `APIM_SKU`.
- Keys created at runtime (function key, APIM subscription keys) are masked with `::add-mask::` and never uploaded.

## Acceptance tests

| ID | What | Pass criteria |
|---|---|---|
| T01 / T02 | QA / UAT normal path | caller 200 from the primary. Primary receives exactly 1, paired receives 1. Body hashes equal. Correlation ID echoed. Other pair untouched. |
| T03a | QA2 returns 503 (`x-poc-fail: QA2`) | caller 200 from QA. QA2 attempt recorded. |
| T03b | QA2 **unreachable**: named value repointed to a `.invalid` host, then restored | caller 200 from QA. QA2 receives 0. Restore verified. |
| T04 | QA2 takes 25 s (`x-poc-delay`) | caller latency < baseline p50 + 5 s (observed value recorded) |
| T05 | QA returns 503 | caller gets 503 with `backend=QA`. QA2 never masquerades. |
| T06 | Pair isolation | QA traffic only at QA/QA2, UAT traffic only at UAT/UAT2 |
| T07 | 100 requests, concurrency 10 | 100/100 callers OK, QA exactly once each. Mirror missing/duplicates and latency p50/p95/p99/max **recorded**. |
| T08 | Same request twice | counts recorded (expected 2 + 2) |
| T09 | Key that belongs to no environment product | 403. No backend receives anything (fail closed). |

Each run writes `tests/results/run-<id>.{json,md}` with the deliverable table: request ID,
primary target and result, paired target and result, caller result, latency, failure isolation.

## Observability

- APIM → App Insights: requests at 100% sampling. Logs only the `x-correlation-id` header; no bodies, no auth or subscription-key headers, no client IP.
- `trace` (source `paired-replication`) on every call: correlationId, operation, primary/paired env, mirror and primary dispatch timestamps, primary status, gateway elapsed. Errors are traced from `on-error`.
- Mock backends write a `mock-receipt` trace and a receipt with the body **hash**, never the body.
- APIM can't observe the mirror's outcome: `send-one-way-request` doesn't return it. Mirror success can only be seen at the paired side (receipts and Function telemetry). A mirror lost in transit leaves no trace except its absence. That gap is the main argument for Outcome B.

## Limitations

1. `send-one-way-request` is **not durable**: no retry, no queue, no dead-letter. Nothing here claims guaranteed delivery.
2. Key Vault uses access policies rather than Azure RBAC (see Decisions). The vault and backends have public network access. Private endpoints are a pre-production item.
3. Backends and the console are public endpoints protected by a function key. Private networking is out of scope for the POC and belongs in the pre-production review.
4. `x-poc-fail` / `x-poc-delay` headers are test-only controls and are forwarded to the mirror. Remove them before any real use.
5. Only the HTTP path is covered. MFT/file and direct-DB replication bypass APIM and are blocked until their technologies are confirmed.

## POC results

Run `20261201T231528-c434` (GitHub Actions, APIM Consumption, northeurope): **9/9 passed**.
Run `20261201T233832-4394` repeated it on the neutral `/integration/v1` path: **9/9 passed**,
same pattern, T07 p95 72 s again. Both runs used the earlier two-APIM layout. The mirroring policy
is unchanged in the single-APIM layout; the pipeline re-runs everything, plus T09, on each push.

| Test | Primary | Paired | Caller | Latency (ms) | Isolation |
|---|---|---|---|---|---|
| T01 QA normal | QA: 1 | QA2: 1 (accepted, same hash) | 200 from QA | 9389 (cold start) | - |
| T02 UAT normal | UAT: 1 | UAT2: 1 (accepted, same hash) | 200 from UAT | 362 | - |
| **T03a QA2 failing** | QA: 1 | QA2: 503 (simulated) | **200 from QA** | 279 | PASS |
| **T03b QA2 unreachable** | QA: 1 | QA2: 0 (`.invalid` host) | **200 from QA** | 285 | PASS |
| T04 QA2 slow 25 s | QA | QA2 arrived after 25 s | 200 from QA | **99** (baseline p50 101) | not coupled |
| T05 QA failing | QA: 503 | QA2: 1 (mirrored anyway) | 503 from QA | 122 | PASS |
| T06 pair isolation | QA / UAT | QA2 / UAT2 | - | - | PASS |
| T07 100 requests | QA: 100/100 exactly once | QA2: 100/100, 0 missing, 0 dup | 100/100 OK | p50 106 / **p95 72638** / max 75834 | - |
| T08 duplicate | QA: 2 | QA2: 2 | 200, 200 | 316, 113 | no dedup |

- **Key demonstration:** with QA2 failing (T03a) or unreachable (T03b), the caller still gets QA's response.
- **Slow paired:** a 25 s QA2 doesn't hold up the caller (T04: 99 ms against a 101 ms baseline).
- **Mirror completeness:** 100/100 at this volume. It's still best effort; nothing here shows behaviour under a sustained paired outage.
- **Duplicates:** APIM forwards both copies to primary and paired. Idempotency has to live in each target application, keyed on the business ID.
- **Open item, T07 tail latency:** under a 10-way concurrent burst, p95 was about 73 s, while single requests take about 100 ms. T04 rules out the mirror as the cause of caller delay. The likely cause is Function App (Y1) scale-out cold starts on the mock backends, but that isn't confirmed. Next step: compare APIM backend duration with Function execution time in App Insights for the T07 IDs.

## Recommendation

**Provisional: Outcome A (APIM-only) is enough *if* best-effort paired delivery is acceptable.** The
failure-isolation gate (T03a, T03b, T04) passed. If every transaction must eventually reach
QA2/UAT2 despite outages, choose Outcome B: APIM cannot provide that, by design.

Decision rule:
- **A — APIM-only** if T03a/T03b/T04 pass and best-effort paired delivery is acceptable.
- **B — APIM + durable messaging (Service Bus)** if paired delivery must survive outages or be replayable. This POC can't prove that by design (limitation 1).
- **C — contract/app change**, only with evidence (for example, idempotency or ID remapping that can't be done downstream).
