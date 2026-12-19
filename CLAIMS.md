# Claims, Evidence & Known Gaps

Every claim below is backed by a concrete file in this repository, followed by an honest disclosure of every known limitation and a client trust note.

## Verified Claims

| # | Claim | Backing Evidence |
|---|---|---|
| 1 | Implements **Sim Hours Factory contract v1** (`describe`, `submit_order`, `order_status`, `deliver`, `webhook`) over the Relay transport with `< 64 KiB` replies and lowercase error codes. | `src/relay/client.ts`, `src/relay/client.test.ts`, `src/contract/handlers.ts`, `src/contract/handlers.test.ts` |
| 2 | Enforces **exactly-once** execution across delivery retries, `again-*` ticket redeliveries, concurrent in-flight duplicates, and duplicate webhooks (`approval.decided`, `refund.settled`). | `src/storage/db.ts`, `src/apps/halden/handler.ts` (`runWithTicketDedup`), `src/contract/handlers.test.ts` |
| 3 | Performs **dynamic multi-persona discovery** (auto-reading policy/KB docs, interviewing personas via `suggested_questions` + role/LLM follow-ups) and produces a versioned `MoldSpec` that explicitly marks every fallback in `defaults_assumed`. | `src/discovery/mold.ts`, `src/discovery/mold.test.ts`, `conversations/` |
| 4 | Creates an **isolated Git repository per product** with generated runnable code (`package.json`, `src/policy.mjs`, `src/worker.mjs`, `src/server.mjs`, `tests/policy.test.mjs` in the product repo `https://github.com/tsedenawit-vdh-products/vdh-product-new_product`), tracked issues, issue+run commit messages, and automatic GitHub Organization publishing via ephemeral auth headers. | `src/products/repo.ts`, `src/products/codegen.ts`, `src/products/github.ts`, `src/deploy/deployer.test.ts`, `RELEASES.md` |
| 5 | Executes a **routed 5-stage pipeline** (`discover → plan → implement → evaluate → deploy`) and logs every stage run (harness, model, tokens, cost, latency, outcome, commit SHA) to SQLite, exportable to `ledger/` and `RESULTS.md`. | `src/ledger/ledger.ts`, `src/ledger/export.ts`, `src/ledger/ledger.test.ts`, `ledger/`, `RESULTS.md` |
| 6 | Runs an **isolated Holdout Examiner** (`holdouts/` outside `products/`) with 100% Mold rule coverage, `pass^3` trials on money-moving checks, and **5 planted mutants** (`gate-report-v<version>.json`), blocking broken releases before `mark_build_complete`. | `src/gate/examiner.ts`, `src/gate/examiner.test.ts`, `src/contract/handlers.test.ts` |
| 7 | Ships each version as a **live HTTP service** with real `/health` probes, `sha256:` `image_digest`, and **zero-downtime blue-green cutover** (`v1.0.0 → v2.0.0`) that drains in-flight requests before retiring `v1.0.0`. | `src/deploy/deployer.ts`, `src/deploy/deployer.test.ts`, `src/router/blueGreen.ts`, `tests/blue-green.test.ts` |
| 8 | Enforces **runtime guardrails**: test-mode-only URL allowlist, per-run USD budget cap + kill switch, `<untrusted_data>` prompt-injection boundary, mandatory `idempotency_key`, and pre-execution monetary approval-limit enforcement. | `src/guardrails/guard.ts`, `src/apps/generic/runtime.ts`, `src/apps/generic/runtime.test.ts` |
| 9 | Handles **Halden Trail R1–R12** in deterministic integer cents relative to `virtual_now` (all 10 worked examples E1–E10 verified) AND handles **arbitrary new clients + `schedule.<name>`** via the generic Mold-driven runtime. | `src/apps/halden/policy.ts`, `src/apps/halden/policy.test.ts`, `src/apps/generic/runtime.ts`, `scripts/friday-dry-run.ts` |
| 10 | Logs structured JSON observability to `stderr`, records per-delivery latency/status/version/errors in `delivery_metrics` (`deliveries/`), and automatically files `watcher` issues on delivery errors. | `src/storage/db.ts`, `src/contract/handlers.ts`, `src/ledger/report.ts`, `deliveries/` |

## Known Gaps & Honest Limitations

1. **Holdout checks are published to a separate repository manually rather than auto-pushed on every release:**
   `HoldoutExaminer` writes holdouts to `holdouts/<product_id>/` strictly outside `products/<product_id>/` (with a runtime path-isolation assertion), and the holdout checks and gate reports are published separately at `https://github.com/tsedenawit-vdh-products/vdh-holdouts-new_product`. Automating that push on every release with a separate credential-isolated token is a planned next step.
2. **Generated product code (`src/policy.mjs`, `src/worker.mjs`) vs. harness-hosted generic runtime (`src/apps/generic/runtime.ts`):**
   Every product repo receives runnable, tested Node ESM code (`src/policy.mjs`, `src/worker.mjs`, `src/server.mjs`, `tests/policy.test.mjs`) compiled from its `MoldSpec` and discovered World tools, and every deployed version runs its own HTTP health/delivery server (`src/deploy/deployer.ts`). During live Sim Hours shifts on unfamiliar client domains, the harness executes deliveries through `handleGenericMoldDelivery` (OpenRouter/Gemini action planner + deterministic `RunGuardrails`) rather than hot-loading dynamically compiled domain adapters mid-shift.
3. **Practice-copy live verification (`practice_reset`) is not automated inside `evaluate` yet:**
   `WorldClient.practiceReset()` is implemented (`src/world/client.ts`), and the offline Holdout Examiner + mutation tests gate every release, but `evaluate` does not yet replay synthetic tickets against Sim Hours' live practice copy and call `practice_reset()` before `mark_build_complete`.
4. **LLM-dependent nuance on novel client rules & upstream transient latency:**
   On unfamiliar client domains, multi-step domain reasoning uses OpenRouter (`openai/gpt-4.1-mini`, with Gemini fallback) behind `RunGuardrails`. Under heavy upstream burst load or server `502`/`503` spikes, individual deliveries can hit timeouts if retries exhaust their window, and if the planner is unavailable for an entire ticket the runtime fails closed to safe deferral/escalation rather than guessing a payout (preserving zero unsafe side effects).
5. **Watcher issues do not yet auto-trigger self-healing patch builds:**
   Delivery failures automatically open `watcher` issues in SQLite (`issues`), but promoting an automated patch release (`v2.0.1`) from a watcher issue still requires a human or `change` order trigger.
6. **Relay transport only (no public HTTPS Standard Webhooks endpoint active by default):**
   The harness connects out via the Sim Hours Relay transport (`SIM_HOURS_RELAY_URL`) and does not run a public TLS ingress server unless `PUBLIC_BASE_URL` is configured behind a reverse proxy/tunnel.

## Note to a Prospective Client: What You Would Need to Trust This Harness

Before running this harness against real production customers and real money, you would need four operational controls on top of what exists today:
1. **Credential-isolated Holdout Repository & Human Approval of Checks:** Move `holdouts/` into a separate repository or examiner service that builder credentials cannot read, and have your operations lead review the generated rule checks before first production release.
2. **Scoped Production Credentials & Read-Only Shadow Mode:** Start in shadow mode (logging decisions without calling payment tools) for one week, compare decisions against human agents, then grant least-privilege payment tokens with hard API-side caps matching your approval threshold.
3. **Dedicated SLA-Backed Model Endpoint & Alerting:** Pair OpenRouter/provider routing with dedicated rate-limited SLA quotas plus PagerDuty/Slack alerting on `watcher` issues and budget-guardrail trips.
4. **Automated Practice-Environment Replay:** Enable live staging replay (`practice_reset`) inside `evaluate` so every seasonal policy change is verified end-to-end against real staging APIs before atomic blue-green cutover.

