import "dotenv/config";
import { ContractHandlers, type LoggerFn } from "./contract/handlers.js";
import { RelayClient } from "./relay/client.js";
import { createStore } from "./storage/db.js";

const log: LoggerFn = (level, event, data) => {
  process.stderr.write(
    `${JSON.stringify({ ts: new Date().toISOString(), level, event, ...data })}\n`,
  );
};

async function main(): Promise<void> {
  const relayUrl = process.env.SIM_HOURS_RELAY_URL;
  const relayKey = process.env.SIM_HOURS_RELAY_KEY;
  const dbPath = process.env.DB_PATH ?? "./data/harness.db";

  if (!relayUrl || !relayKey) {
    log("error", "startup.missing_env", {
      has_relay_url: Boolean(relayUrl),
      has_relay_key: Boolean(relayKey),
    });
    process.exit(1);
  }

  const store = createStore(dbPath);
  const handlers = new ContractHandlers(store, log);
  const relay = new RelayClient({ relayUrl, relayKey, log }, handlers);

  const shutdown = (signal: string) => {
    log("info", "shutdown.signal", { signal });
    relay.stop();
    handlers.dispose();
    store.close();
  };

  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));

  log("info", "startup.ready", {
    db_path: dbPath,
    relay_url: relayUrl,
  });

  await relay.runLoop();
}

main().catch((err) => {
  log("error", "startup.fatal", {
    error: err instanceof Error ? err.message : String(err),
  });
  process.exit(1);
});

