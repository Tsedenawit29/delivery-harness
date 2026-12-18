import "dotenv/config";
import { createStore } from "../storage/db.js";
import { formatLedgerReport } from "./ledger.js";

function main(): void {
  const args = process.argv.slice(2);
  let runId: string | undefined;
  let dbPath: string | undefined;

  for (let i = 0; i < args.length; i += 1) {
    if ((args[i] === "--run" || args[i] === "-r") && args[i + 1]) {
      runId = args[i + 1];
      i += 1;
    } else if ((args[i] === "--db" || args[i] === "-d") && args[i + 1]) {
      dbPath = args[i + 1];
      i += 1;
    }
  }

  const store = createStore(dbPath);
  try {
    process.stdout.write(`${formatLedgerReport(store, runId)}\n`);
  } finally {
    store.close();
  }
}

main();

