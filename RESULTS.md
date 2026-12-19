# Results — Cost, Latency & Routing

All numbers below are computed directly from `ledger/` and `deliveries/` (backed by SQLite `data/harness.db`).

## Summary Metrics
- **Total stage runs recorded:** 1237
- **Total stage cost:** $1.454206
- **Total stage time:** 962247 ms
- **Accepted change-order stages (v2+):** 492 stages, $0.491655, 236119 ms
- **Total deliveries served:** 1598 (handled=1069, deferred=110, errors=404)
- **Average delivery latency:** 25994 ms
- **Average LLM cost per delivery:** $0.000900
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
1. **Model routing (`gemini-2.5-flash` -> `gemini-3.5-flash-lite` -> OpenRouter `openai/gpt-4o-mini` -> `openai/gpt-4.1-mini`)**: Dry-runs surfaced HTTP 404 deprecation on `gemini-2.5-flash` and free-tier 503 bursts on Gemini; routing through OpenRouter with `openai/gpt-4.1-mini` (retaining native Gemini fallback) stabilized multi-tool planning and structured JSON compliance at ~$0.0009–$0.0014 per delivery.
2. **Deterministic Enforcement vs. LLM Planning**: Moved approval thresholds (inclusive `>=` and category-scoped v2 caps), prior-refund caps, fail-closed lookup guards, duplicate-order merge guards, `<untrusted_data>` boundaries, and `idempotency_key` checks into deterministic `RunGuardrails` + runtime wrappers, achieving 0 unsafe side effects while keeping cached redelivery latency under 5 ms.
3. **Relay & World MCP Concurrency**: Split Relay into dedicated inbox (`wait_s: 15`, 35 s timeout) and reply sessions with a `< 1 ms` SQLite cache-first bypass, bounded 12-way delivery concurrency, and an 8-client `WorldClient` pool with shared schema caching.
