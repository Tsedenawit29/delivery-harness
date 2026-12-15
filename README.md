# verified-delivery-harness

Verified Delivery Harness for **Sim Hours Factory contract v1** over the **Relay** transport (TypeScript, Node 20+ ESM).

## Overview

`verified-delivery-harness` implements a contract-verified delivery pipeline for Sim Hours Factory v1. It receives work over the Relay transport, enforces idempotent execution backed by SQLite, communicates with the simulation world via MCP, routes traffic across blue-green application versions, and runs the Halden Trail refund desk workload.

## Architecture

```text
Relay front door → SQLite idempotency store → World MCP client → Blue-green version router → Halden Trail refund desk
```

- **Relay front door** (`src/relay/`): Authenticates and receives incoming requests over the Sim Hours Relay transport (`SIM_HOURS_RELAY_URL`).
- **Contract layer** (`src/contract/`): Defines and validates Sim Hours Factory contract v1 schemas and invariants.
- **SQLite idempotency store** (`src/storage/`): Persists request idempotency keys and delivery state to `DB_PATH` so retries are safe and deterministic.
- **World MCP client** (`src/world/`): Connects to the simulation world MCP server to read state and apply verified actions.
- **Blue-green version router** (`src/router/`): Routes deliveries between active (blue/green) application versions.
- **Halden Trail refund desk** (`src/apps/halden/`): Application handler implementing the Halden Trail refund desk workflow.

## Folder Structure

```text
.
├── data/                # Local SQLite database files (gitignored except .gitkeep)
├── src/
│   ├── apps/
│   │   └── halden/      # Halden Trail refund desk application
│   ├── contract/        # Sim Hours Factory contract v1 types and validation
│   ├── relay/           # Relay transport front door
│   ├── router/          # Blue-green version router
│   ├── storage/         # SQLite idempotency and state store
│   └── world/           # World MCP client
├── .env.example         # Environment variable template
├── .gitignore           # Git ignore rules
└── README.md
```

## Local Setup

1. **Prerequisites**: Node.js 20+ (ESM).
2. **Configure environment**:
   ```bash
   cp .env.example .env
   ```
   Fill in `SIM_HOURS_RELAY_URL`, `SIM_HOURS_RELAY_KEY`, `LLM_API_KEY`, `LLM_MODEL`, and `DB_PATH` in `.env`.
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
   ```

## Credits

Placeholder for open-source tools, libraries, and SDKs used by this project:

- *(Add Node/TypeScript runtime, SQLite driver, MCP SDK, LLM SDK, and testing tools here as they are added.)*

