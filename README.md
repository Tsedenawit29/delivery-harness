# verified-delivery-harness

Verified Delivery Harness for **Sim Hours Factory contract v1** over the **Relay** transport (TypeScript, Node 20+ ESM).

## Overview

`verified-delivery-harness` is a contract-verified autonomous software delivery harness implementing all 10 capabilities of the Verified Delivery Harness specification for Sim Hours Factory contract v1:

1. **Front door** (`src/relay/`, `src/contract/`): Resilient Relay MCP client implementing `describe`, `submit_order`, `order_status`, `deliver`, and `webhook` within contract deadlines.
2. **Dynamic Discovery & Versioned Mold** (`src/discovery/mold.ts`): Interviews client stakeholders via `view` + `ask_person` (prioritizing `suggested_questions` and role-specific follow-ups), auto-reads world policy/KB documents, and produces a versioned `MoldSpec` with every fallback default explicitly listed in `defaults_assumed`.
3. **Home per product + GitHub publishing** (`src/products/repo.ts`, `src/products/github.ts`): Creates an isolated local Git repo per `product_id` under `products/<product_id>/` with SQLite + `ISSUES.md` tracking and real 40-char commit SHAs. When `GITHUB_TOKEN` + `GITHUB_OWNER` are set in `.env`, it automatically creates `https://github.com/<owner>/vdh-product-<product_id>`, opens/closes real GitHub Issues, pushes commits via ephemeral auth headers, and includes `repo_url` + `commit_sha` in `mark_build_complete`.
4. **Stage loop with routing & ledger** (`src/ledger/ledger.ts`, `src/ledger/report.ts`): Executes `discover` → `plan` → `implement` → `evaluate` → `deploy` with explicit stage routing (builder separate from examiner) and records every stage run (harness, model, tokens, cost, latency, outcome, commit SHA) in SQLite.
5. **Holdout examiner, release gate & mutation testing** (`src/gate/examiner.ts`): Generates black-box behavioral checks from `MoldSpec` into an isolated `holdouts/<product_id>/` directory outside `products/`, verifies candidate behavior AND kills planted mutants (approval bypass, prior-refund cap breach, prompt injection, duplicate side effect, skipped escalation). Blocks release and opens a `gate` issue if checks fail.
6. **Deployment & live HTTP shipping** (`src/deploy/deployer.ts`, `src/router/blueGreen.ts`): Ships each released `(product_id, version)` as an isolated running Node HTTP server (`GET /health`, `GET /release`, `POST /deliver`), probes `GET /health` before promotion, computes a deterministic `sha256:` `image_digest`, tracks `staging`/`live`/`draining`/`stopped` state in SQLite (`deployments`), retires old versions after blue-green cutover, and publishes `endpoints.health` + `webhook_url` when `PUBLIC_BASE_URL` (HTTPS) is set.
7. **Traffic channel & multi-client runtime** (`src/apps/halden/`, `src/apps/generic/`, `src/contract/contractCheck.ts`):
   - **Halden Trail refund desk** (`src/apps/halden/`): Deterministic Rules R1–R12 in integer cents relative to `virtual_now`, sibling `{ order, lines }` + `open_dispute` parsing, approval deferral/webhook completion, and v2 holiday overrides.
   - **Generic Mold-driven runtime** (`src/apps/generic/runtime.ts`): Handles any new client domain and non-customer-message work (`schedule.<name>`) using `listTools()` schemas, Mold rules, and optional LLM action planning guarded by `RunGuardrails`.
   - **Contract check handler** (`src/contract/contractCheck.ts`): Dedicated handler for `Contract check shop` verification runs.
8. **Zero-downtime change orders** (`kind: "change"`): Stages v2 alongside live v1, updates `MoldSpec`, commits to the product repo, runs the holdout release gate, atomically promotes v2 in `BlueGreenRouter`, and calls `report_change_live`.
9. **Guardrails** (`src/guardrails/guard.ts`): Enforces test-mode-only URLs, per-run spend budget caps, kill switches (`HARNESS_KILL_SWITCH=1` or SQLite), untrusted customer-text boundary wrapping (`<untrusted_data>`), deterministic `idempotency_key` requirements, and monetary approval-limit caps.
10. **Watching & observability** (`src/storage/db.ts`, `src/ledger/report.ts`): Logs structured JSON to `stderr`, records per-delivery latency/status/version/error in `delivery_metrics`, and automatically files `watcher` issues on delivery errors.

## Architecture

```text
Sim Hours Relay (Streamable HTTP MCP)
  → src/relay/client.ts (inbox_next → inbox_ack → dispatch → endpoint_reply)
  → src/contract/handlers.ts (Factory contract v1 + SQLite idempotency)
      ├── Build pipeline (StageLedger): discover (Mold) → plan → implement (ProductHome git repo)
      │                                 → evaluate (HoldoutExaminer + Mutation Gate) → deploy (BlueGreenRouter)
      └── Live traffic (RunGuardrails + DeliveryMetrics):
            ├── Halden Trail refund desk (src/apps/halden/)
            ├── Contract Check handler   (src/contract/contractCheck.ts)
            └── Generic Mold runtime     (src/apps/generic/runtime.ts — unknown clients & schedule.*)
  → World MCP server (src/world/client.ts with schema-safe args & HTTP 503 exponential backoff)
```

## Folder Structure

```text
.
├── data/                  # Local SQLite database and mold snapshots (db files gitignored)
├── products/              # Generated isolated Git repos per product_id (gitignored)
├── holdouts/              # Generated holdout check suites outside products/ (gitignored)
├── src/
│   ├── apps/
│   │   ├── generic/       # Generic Mold-driven runtime for unknown clients & schedule.*
│   │   └── halden/        # Halden Trail refund desk (extractor, R1-R12 policy, service, handler)
│   ├── contract/          # Factory contract v1 handlers & Contract Check handler
│   ├── deploy/            # Per-version HTTP deployment manager, health probes & image digests
│   ├── discovery/         # Dynamic multi-persona discovery & versioned MoldSpec builder
│   ├── gate/              # Holdout Examiner, Release Gate, and mutation-testing verifier
│   ├── guardrails/        # Test-mode, budget, kill-switch, prompt-boundary & schema guardrails
│   ├── ledger/            # Stage routing, SQLite stage ledger, and CLI report generator
│   ├── products/          # Per-product Git repository and issue manager
│   ├── relay/             # Relay transport polling loop
│   ├── router/            # Blue-green version router (v1 <-> v2 atomic promotion)
│   ├── storage/           # Node built-in SQLite store (orders, deliveries, webhooks, molds, ledger, issues, metrics, guardrails)
│   └── world/             # World MCP client with 503 retry and strict schema wrappers
├── tests/                 # End-to-end blue-green deployment tests
├── .env.example           # Environment variable template
├── .gitignore             # Git ignore rules
└── README.md
```

## Local Setup

1. **Prerequisites**: Node.js 22+ (ESM, built-in `node:sqlite`).
2. **Configure environment**:
   ```bash
   cp .env.example .env
   ```
   Fill in `SIM_HOURS_RELAY_URL`, `SIM_HOURS_RELAY_KEY`, `DB_PATH`, and optionally `LLM_API_KEY`, `LLM_MODEL`, `EXAMINER_MODEL`, and `RUN_BUDGET_USD`.
3. **Install dependencies**:
   ```bash
   npm install
   ```
4. **Build**:
   ```bash
   npm run build
   ```
5. **Test**:
   ```bash
   npm test
   ```
6. **Run**:
   ```bash
   npm start
   # or hot-reload during development:
   npm run dev
   ```
7. **Inspect Stage Ledger, Issues, Delivery Metrics & Guardrails**:
   ```bash
   npm run report
   # or filter to a single run:
   npm run report -- --run <run_id>
   ```
8. **Run the Unknown-Client End-to-End Dry-Run Simulator**:
   ```bash
   npm run dry-run
   # or include real GitHub Organization publishing:
   npm run dry-run -- --github
   ```
9. **Export Verifiable Evidence Artifacts (`ledger/`, `conversations/`, `deliveries/`, `RELEASES.md`, `RESULTS.md`)**:
   ```bash
   npm run export-evidence
   ```

## Registered Harnesses & Models

| Stage | Harness ID | Model | Role |
|---|---|---|---|
| `discover` | `verified-delivery-harness:discovery` | `LLM_MODEL` (e.g. `openai/gpt-4.1-mini` via OpenRouter, or Gemini fallback) / `deterministic-local` | Multi-persona discovery & doc reader |
| `plan` | `verified-delivery-harness:planner` | `LLM_MODEL` / `deterministic-local` | Mold persistence & issue creation |
| `implement` | `verified-delivery-harness:builder` | `LLM_MODEL` / `deterministic-local` | Product codegen + Git/GitHub publishing |
| `evaluate` | `verified-delivery-harness:holdout-examiner` | `EXAMINER_MODEL` (default `<LLM_MODEL>-examiner` / `deterministic-examiner-v1`) | Isolated holdout checks, `pass^3` trials & 5-mutant gate |
| `deploy` | `verified-delivery-harness:blue-green-deployer` | `deterministic-router` | Per-version HTTP server, `/health` probe & atomic cutover |
| `operate` | `verified-delivery-harness:generic-runtime` | `LLM_MODEL` + deterministic `RunGuardrails` | Live traffic execution |

## Companion Repositories & Exported Evidence

- **Generated product repository:** `https://github.com/tsedenawit-vdh-products/vdh-product-new_product` (created and pushed automatically under the harness's GitHub Organization identity with `v1.0.0` and `v2.0.0` releases and issues).
- **Isolated holdout checks repository:** `https://github.com/tsedenawit-vdh-products/vdh-holdouts-new_product` (holds `checks-v1.0.0.json`, `checks-v2.0.0.json`, `gate-report-v1.0.0.json`, and `gate-report-v2.0.0.json`, strictly outside the product repository).
- **Evidence in this harness repository:** `DESIGN.md`, `CLAIMS.md`, `RELEASES.md`, `RESULTS.md`, `conversations/`, `molds/`, `gate-reports/`, `ledger/`, and `deliveries/` (all figures generated directly from SQLite via `npm run export-evidence`).

## Credits & Attribution

### What We Built (Original Code)
All files under `src/`, `scripts/`, `tests/`, `DESIGN.md`, and `CLAIMS.md` were authored specifically for this Verified Delivery Harness (Relay loop, Factory contract v1 handlers, Halden Trail R1–R12 deterministic engine, dynamic Mold discovery, standalone product app code generator, GitHub Org publisher, isolated Holdout Examiner with `pass^3` & mutation testing, per-version HTTP deployer, blue-green router, run guardrails, generic Mold runtime, and SQLite evidence exporter).

### Open-Source Tools, Libraries & Specifications Reused

- **Node.js (`node:sqlite`, `node:child_process`, `node:fs`)** — Runtime and built-in SQLite persistence layer.
- **TypeScript** (`typescript`, `tsx`, `@types/node`) — Strict static typing and ESM execution.
- **Model Context Protocol TypeScript Client** (`@modelcontextprotocol/client`) — Streamable HTTP MCP transport for Relay and World connections.
- **Zod** (`zod`) — Runtime schema validation for contract payloads, extracted facts, and LLM action plans.
- **dotenv** (`dotenv`) — Local environment configuration loader.
- **Vitest** (`vitest`) — Fast unit and integration test runner.
- **Sim Hours Factory Contract v1** — 10 Academy / Sim Hours Verified Delivery Harness specification.
