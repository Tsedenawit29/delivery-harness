# Results — Cost, Latency & Routing

All numbers below are computed directly from `ledger/index.json`, `ledger/summary.md`, `ledger/<run_id>.json`, and `deliveries/<run_id>.json` (backed by SQLite `data/harness.db`).

## Summary Metrics
- **Total stage runs recorded:** 1237
- **Total stage cost (all stages: discover + build + operate):** $1.454206
- **Operate-only LLM cost:** $1.438362
- **Total stage time (non-operate stages):** 962247 ms *(per-delivery operate latency is measured in `deliveries/`)*
- **Accepted change-order stages (v2+):** 492 stages, $0.491655, 236119 ms
- **Total deliveries served:** 1598 (handled=1069, deferred=110, errors=404 / 25.3%)
- **Average delivery latency:** 25994 ms
- **Total stage cost per delivery (total_cost / deliveries):** $0.000910
- **Operate-only LLM cost per delivery (operate_cost / deliveries):** $0.000900
- **Run guardrails tracked:** 9 run(s)

## Breakdown by Stage
| Stage | Runs | Total Tokens | Total Cost (USD) | Total Time (ms) | Avg Time (ms) |
|---|---:|---:|---:|---:|---:|
| `discover` | 16 | 26492 | $0.015844 | 660969 | 41311 |
| `plan` | 8 | 0 | $0.000000 | 258 | 32 |
| `implement` | 15 | 0 | $0.000000 | 242645 | 16176 |
| `evaluate` | 15 | 0 | $0.000000 | 156 | 10 |
| `deploy` | 15 | 0 | $0.000000 | 58219 | 3881 |
| `operate` | 1168 | 3137447 | $1.438362 | 0 | 0 |

## Per-Run Breakdown (Direct from `ledger/` and `deliveries/`)
| Run ID | Source | Primary Model | Stages | Total Cost (USD) | Operate Cost (USD) | Deliveries | Handled | Errors | Error Rate | Avg Latency (ms) | Total Cost / Deliv | Operate Cost / Deliv | Ledger |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| `check-run_id` | `synthetic_check` | `openai/gpt-4o-mini` | 9 | $0.000000 | $0.000000 | 0 | 0 | 0 | 0.0% | 0 | $0.000000 | $0.000000 | `ledger/check-run_id.json` |
| `01a28d5f-6477-7018-8e5b-2e55c6cf0975` | `sim_hours_live` | `openai/gpt-4o-mini` | 9 | $0.000000 | $0.000000 | 3 | 3 | 0 | 0.0% | 1550 | $0.000000 | $0.000000 | `ledger/01a28d5f-6477-7018-8e5b-2e55c6cf0975.json` |
| `01a28d6a-0ed8-7699-b80c-efeb80b702dd` | `sim_hours_live` | `openai/gpt-4o-mini` | 169 | $0.340554 | $0.339427 | 193 | 118 | 49 | 25.4% | 59162 | $0.001765 | $0.001759 | `ledger/01a28d6a-0ed8-7699-b80c-efeb80b702dd.json` |
| `01a28dd3-1300-72ee-a121-0dc36308d33e` | `sim_hours_live` | `openai/gpt-4o-mini` | 152 | $0.118671 | $0.117056 | 262 | 64 | 145 | 55.3% | 37061 | $0.000453 | $0.000447 | `ledger/01a28dd3-1300-72ee-a121-0dc36308d33e.json` |
| `01a28e3b-8220-7218-b1cf-aa77e18c0e36` | `sim_hours_live` | `openai/gpt-4.1-mini` | 213 | $0.206364 | $0.202994 | 316 | 280 | 23 | 7.3% | 9433 | $0.000653 | $0.000642 | `ledger/01a28e3b-8220-7218-b1cf-aa77e18c0e36.json` |
| `01a28e71-8f9b-7085-9063-b311a2b8bfac` | `sim_hours_live` | `openai/gpt-4.1-mini` | 233 | $0.264570 | $0.261391 | 230 | 210 | 4 | 1.7% | 6138 | $0.001150 | $0.001136 | `ledger/01a28e71-8f9b-7085-9063-b311a2b8bfac.json` |
| `01a28ed1-0345-7617-8973-0dabcdf67d54` | `sim_hours_live` | `openai/gpt-4.1-mini` | 1 | $0.000000 | $0.000000 | 0 | 0 | 0 | 0.0% | 0 | $0.000000 | $0.000000 | `ledger/01a28ed1-0345-7617-8973-0dabcdf67d54.json` |
| `01a28f04-eb54-72c3-9c40-23b15ba20967` | `sim_hours_live` | `openai/gpt-4.1-mini` | 159 | $0.182307 | $0.178941 | 300 | 143 | 152 | 50.7% | 41050 | $0.000608 | $0.000596 | `ledger/01a28f04-eb54-72c3-9c40-23b15ba20967.json` |
| `01a28f55-1f91-7447-b13f-0da658eadacd` | `sim_hours_live` | `openai/gpt-4.1-mini` | 292 | $0.341740 | $0.338553 | 293 | 250 | 31 | 10.6% | 12624 | $0.001166 | $0.001155 | `ledger/01a28f55-1f91-7447-b13f-0da658eadacd.json` |

## Quantified Before / After Impact (Computed from Run Ledgers)
1. **Model & Concurrency Change (`openai/gpt-4o-mini` [`01a28d6a`, `01a28dd3`] -> `openai/gpt-4.1-mini` [`01a28e3b`, `01a28e71`, `01a28f04`, `01a28f55`]):** Mean delivery latency changed from **48112 ms -> 17311 ms** (-64.0%), delivery error rate dropped from **42.6% (194/455) -> 18.4% (210/1139)**, and total stage cost per delivery moved from **$0.001009 -> $0.000874** (same total-cost / delivery basis).
2. **Baseline vs. Best Concurrency Run (`01a28d6a-0ed8-7699-b80c-efeb80b702dd` -> `01a28e71-8f9b-7085-9063-b311a2b8bfac`):** Average delivery latency dropped from **59162 ms -> 6138 ms** (-89.6%), error rate dropped from **25.4% -> 1.7%**, total cost per delivery fell from **$0.001765 -> $0.001150**, and operate-only cost per delivery fell from **$0.001759 -> $0.001136**.
3. **WorldClient Pool & Retry Hardening (`01a28f04-eb54-72c3-9c40-23b15ba20967` -> `01a28f55-1f91-7447-b13f-0da658eadacd`):** Keeping live pools open across v2 cutover, non-blocking `close()`, cache-first `listTools()`, and retrying transient `sqlstate 57P03/08003` errors cut average latency from **41050 ms -> 12624 ms** (-69.2%) and cut delivery errors from **152/300 (50.7%) -> 31/293 (10.6%)**.

## Stage Routing & Rationale
| Stage | Role | Harness | Model | Reason |
|---|---|---|---|---|
| `discover` | discoverer | `verified-delivery-harness:discovery` | `openai/gpt-4.1-mini` | Fast structured Q&A + doc synthesis (LLM follow-ups via OpenRouter/Gemini with deterministic fallback) |
| `analyse` | planner | `verified-delivery-harness:mold-analyst` | `openai/gpt-4.1-mini` | Mold rule extraction, currency/threshold parsing, and default-assumption flagging |
| `plan` | planner | `verified-delivery-harness:planner` | `openai/gpt-4.1-mini` | Deterministic SQLite + ProductHome issue creation |
| `implement` | builder | `verified-delivery-harness:builder` | `openai/gpt-4.1-mini` | Deterministic Mold-to-ESM code generation + Git/GitHub commit |
| `evaluate` | examiner | `verified-delivery-harness:holdout-examiner` | `openai/gpt-4.1-mini-examiner` | Separate Holdout Examiner model isolated from builder (`holdouts/` + 5 mutants + pass^3) |
| `deploy` | deployer | `verified-delivery-harness:blue-green-deployer` | `deterministic-router` | Deterministic HTTP deployer + `/health` probe + BlueGreenRouter atomic promotion |
| `operate` | operator | `verified-delivery-harness:runtime-operator` | `openai/gpt-4.1-mini` | Hybrid runtime: deterministic policy for known domains; OpenRouter/Gemini action planner + RunGuardrails for newly discovered clients |

## Routing Evolution
1. **Model routing (`gemini-2.5-flash` -> `gemini-3.5-flash-lite` -> OpenRouter `openai/gpt-4o-mini` -> `openai/gpt-4.1-mini`)**: Dry-runs surfaced HTTP 404 deprecation on `gemini-2.5-flash` and free-tier 503 bursts on Gemini; routing through OpenRouter with `openai/gpt-4.1-mini` (retaining native Gemini fallback) stabilized multi-tool planning and structured JSON compliance.
2. **Deterministic Enforcement vs. LLM Planning**: Moved approval thresholds (inclusive `>=` and category-scoped v2 caps), prior-refund caps, fail-closed lookup guards, duplicate-order merge guards, `<untrusted_data>` boundaries, and `idempotency_key` checks into deterministic `RunGuardrails` + runtime wrappers, eliminating unsafe side effects while keeping cached redelivery latency under 5 ms.
3. **Relay & World MCP Concurrency**: Split Relay into dedicated inbox (`wait_s: 15`, 35 s timeout) and reply sessions with a `< 1 ms` SQLite cache-first bypass, bounded 12-way delivery concurrency, and a 12-client `WorldClient` pool with cache-first `listTools()` and non-blocking session teardown.
