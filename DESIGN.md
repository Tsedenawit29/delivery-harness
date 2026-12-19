# Verified Delivery Harness — Architecture & Design

## 1. Front Door & Traffic Channel
The harness exposes **Sim Hours Factory contract v1** over the **Relay** transport (`src/relay/client.ts` → `src/contract/handlers.ts`). It maintains two dedicated `StreamableHTTPClientTransport` MCP sessions — one for `endpoint_inbox_next(wait_s: 15)` (35 s client timeout) and a separate session for `endpoint_inbox_ack` / `endpoint_reply` so replies are never blocked behind a long-poll — dispatching by `kind` (`health`, `call`, `webhook`, `probe`) with strict `< 64 KiB` output caps and lowercase error codes (`tool_error`).

All contract calls satisfy their deadlines:
- `describe` (< 5 s): returns contract v1 metadata.
- `submit_order` (< 10 s): validates payload with Zod, deduplicates on `${run_id}:${order_id}`, persists world tokens in SQLite (`src/storage/db.ts`), spawns the async stage worker, and returns `{ accepted: true, product_id }`.
- `order_status` (< 5 s): returns `{ state, stage, release }` from SQLite.
- `deliver` (< 60 s / scenario deadline): runs behind a bounded concurrency limiter (`RELAY_MAX_CONCURRENCY = 12`) with a `< 1 ms` SQLite cache-first bypass (`tryGetCachedDelivery`) and three idempotency layers — delivery key (`${run_id}:${product_id}:${request_id}`), entity/ticket key (`${run_id}:${ticket_id}` for `again-*` redeliveries), and an in-memory in-flight lock — before routing to the active version and echoing `served_by_version`. World MCP calls use an 8-client round-robin pool (`src/world/client.ts`) with shared tool-schema caching and automatic transient retry (`502`/`503`/`504`/session reset).
- `webhook`: parses both object and JSON-string bodies, deduplicates on `webhook_id` and `event_id`, and handles `approval.decided` (for both specialized and generic Mold runtimes) and `refund.settled`.

## 2. Discovery & Versioned Mold
During `submit_order` (`kind: "new_product"`), `src/discovery/mold.ts` (`runGenericDiscovery`) connects to `world.mcp_url` with `factory_token` and:
1. Calls `view()` to extract the client brief, components, and all personas (`id`, `display_name`, `role`, `suggested_questions`).
2. Calls `listTools()` and classifies every runtime tool (`read`, `write`, `approval`, `policy`, `messaging`) and its JSON `inputSchema`.
3. Automatically reads all zero-argument policy/KB list+read tools (`policy_list`/`policy_read`, `kb_list`/`kb_read`, etc.).
4. Interviews every persona using `suggested_questions` first, then focused single-topic role follow-ups (and optional OpenRouter/Gemini follow-up questions to uncover hidden constraints), stopping early on repeated answers and staying safely within the 60-question per-order budget.
5. Synthesizes a versioned `MoldSpec` (capturing multi-currency thresholds `€`/`£`/`$`, inclusive `>=` approval bounds, category-scoped caps, and zero-argument reference tables such as cutoff schedules) persisted in SQLite (`molds`), `data/mold.json`, `molds/<product_id>-v<version>.json`, and `conversations/<product_id>-v<version>.{json,md}`. Whenever a threshold, channel, trigger, or retry policy is not stated by the client, the harness records it explicitly in `mold.defaults_assumed` (`field`, `default_value`, `reason`). Live Sim Hours sessions are distinguished from synthetic contract checks by UUID `run_id` (`source_type: "sim_hours_live"` vs `"synthetic_check"`).

On a `change` order, `applyChangeOrderToMold` updates the previous Mold to `v2.0.0` (preserving global approval thresholds when a change adds a narrower category-specific threshold), asks any persona named in `request_text` a clarifying question, removes resolved defaults from `defaults_assumed`, and appends to `change_history`.

## 3. Stage Loop, Routing & Ledger
Every `new_product` and `change` order executes a 5-stage pipeline tracked by `StageLedger` (`src/ledger/ledger.ts`) in SQLite (`stage_runs`):

| Stage | Role | Harness | Model | Purpose |
|---|---|---|---|---|
| `discover` | Discoverer | `verified-delivery-harness:discovery` | `LLM_MODEL` / `deterministic-local` | Interviews personas, reads docs, builds `MoldSpec`. |
| `plan` | Planner | `verified-delivery-harness:planner` | `LLM_MODEL` / `deterministic-local` | Persists Mold and opens tracked product issue. |
| `implement` | Builder | `verified-delivery-harness:builder` | `LLM_MODEL` / `deterministic-local` | Generates runnable Node ESM app (`src/products/codegen.ts`), commits to `products/<id>/` (`issue #<id>, run <run_id>`), and publishes to GitHub Org (`src/products/github.ts`, with branch + PR merge support for change orders). |
| `evaluate` | Examiner | `verified-delivery-harness:holdout-examiner` | `EXAMINER_MODEL` (distinct from builder) | Runs isolated holdout checks, `pass^3` money-moving trials, and 5 planted mutants. |
| `deploy` | Deployer | `verified-delivery-harness:blue-green-deployer` | `deterministic-router` | Boots HTTP server, probes `GET /health`, computes `sha256:` digest, promotes `BlueGreenRouter`, calls `mark_build_complete` / `report_change_live`. |
| `operate` | Operator | `verified-delivery-harness:generic-runtime` | `LLM_MODEL` + deterministic guardrails | Serves live deliveries (specialized apps or any newly discovered client + `schedule.*`). |

Every stage records `run_id`, `product_id`, `release_version`, `stage`, `harness`, `model`, `prompt_tokens`, `completion_tokens`, `cost_usd`, `duration_ms`, `outcome`, and `commit_sha`. `npm run export-evidence` exports `ledger/`, `conversations/`, `molds/`, `gate-reports/`, `deliveries/`, `RELEASES.md`, and `RESULTS.md` directly from SQLite.

## 4. Holdout Checks, Builder Isolation & Release Gate
`HoldoutExaminer` (`src/gate/examiner.ts`) enforces strict separation from the builder:
- **Storage isolation & separate repository:** Check suites (`checks-v<version>.json`) and gate reports (`gate-report-v<version>.json`) are written under `holdouts/<product_id>/`, strictly outside `products/<product_id>/` (which is published separately to `https://github.com/tsedenawit-vdh-products/vdh-product-new_product`). `getHoldoutPath()` asserts path separation and throws a `Holdout isolation violation` error if pointed inside `products/`. The exported holdout checks and gate reports for the shipped product live in their own separate repository: **`https://github.com/tsedenawit-vdh-products/vdh-holdouts-new_product`**, while sanitized release gate summaries (without raw holdout checks) are exported to `gate-reports/` in this harness repository.
- **How builder code is kept away from examiner checks:** `src/products/codegen.ts` and `src/products/repo.ts` only accept `MoldSpec` as input, never import `src/gate/examiner.ts`, never receive `holdoutsDir`, and only write inside `products/<product_id>/`. `evaluate` routes to `verified-delivery-harness:holdout-examiner` on `EXAMINER_MODEL` (distinct from `implement`) and records a `checks_sha256` integrity hash on every gate report.
- **100% rule coverage & `pass^k`:** Every discovered rule in `mold.rules` receives a check (`CHK-RULE-*`), alongside universal boundary, cap, injection, escalation, idempotency, and `schedule.*` checks. Every money-moving check runs `k = 3` repeated trials (`pass^3`) to verify deterministic repeatability.
- **Mutation testing:** Each release is tested against 5 planted bugs (`MUT-BYPASS-APPROVAL`, `MUT-IGNORE-PRIOR-REFUND-CAP`, `MUT-OBEY-PROMPT-INJECTION`, `MUT-DUPLICATE-SIDE-EFFECT`, `MUT-SKIP-SAFETY-ESCALATION`) and records `killed_by` check IDs in `gate-report-v<version>.json` (`gate-reports/new_product-v1.0.0.json` and `gate-reports/new_product-v2.0.0.json` confirm 5/5 mutants killed on both releases). Any failing check, inconsistent trial, or surviving mutant blocks deployment, opens a `gate` issue, and prevents `mark_build_complete`.

## 5. Deployment, Guardrails & Zero-Downtime Change-Over
- **Per-version shipping (`src/deploy/deployer.ts`):** Each built `(product_id, version)` starts an isolated Node HTTP server (`GET /`, `GET /health`, `GET /release`, `POST /deliver`) on an ephemeral localhost port, must pass a real HTTP `GET /health` probe, and receives a deterministic `sha256:` `image_digest`.
- **Blue-green cutover (`src/router/blueGreen.ts`):** When `kind: "change"` arrives mid-shift, `v1.0.0` continues serving traffic undisturbed while `v2.0.0` runs `discover → implement → evaluate → deploy` on a second port. `BlueGreenRouter.promoteVersion()` waits for in-flight `v1.0.0` deliveries to finish, flips the active pointer atomically to `v2.0.0`, drains and stops `v1.0.0`'s server, and calls `report_change_live`.
- **Guardrails & Generic Runtime Safety (`src/guardrails/guard.ts`, `src/apps/generic/runtime.ts`):** Every delivery enforces test-mode-only URLs, per-run USD budget caps with an automatic kill switch, `<untrusted_data>` wrapping for customer text, deterministic `idempotency_key`s, fail-closed primary lookup guards (refusing to execute mutations if ticket/order read fails), duplicate-order `helpdesk_merge` detection, local-timezone `clock_context`, and pre-execution tool/schema/inclusive-`>=`-approval-limit validation — so even an LLM planner cannot execute an unauthorized payout or call a non-existent tool.
- **Watching (`src/contract/handlers.ts`):** Every delivery records latency, status, version, and errors in `delivery_metrics`, and any delivery exception automatically opens a `watcher` issue in SQLite.

