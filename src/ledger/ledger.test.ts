import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createStore } from "../storage/db.js";
import {
  formatLedgerReport,
  getStageRouting,
  StageLedger,
} from "./ledger.js";
import { ProductHomeManager } from "../products/repo.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("StageLedger, Issues, Guardrails & ProductHomeManager", () => {
  it("routes examiner separately from builder and records full stage runs in SQLite", async () => {
    const store = createStore(":memory:");
    const ledger = new StageLedger(store);
    const routing = getStageRouting();

    expect(routing.implement.harness).not.toBe(routing.evaluate.harness);
    expect(routing.implement.role).toBe("builder");
    expect(routing.evaluate.role).toBe("examiner");

    const val = await ledger.runStage(
      {
        run_id: "run-1",
        product_id: "acme-support",
        release_version: "1.0.0",
        stage: "discover",
      },
      async (setUsage) => {
        setUsage({
          prompt_tokens: 1200,
          completion_tokens: 300,
          cost_usd: 0.015,
          notes: "12 discovery questions",
        });
        return "mold-ready";
      },
    );

    expect(val).toBe("mold-ready");

    await expect(
      ledger.runStage(
        {
          run_id: "run-1",
          product_id: "acme-support",
          release_version: "1.0.0",
          stage: "evaluate",
        },
        async () => {
          throw new Error("Release gate failed: 2 holdout checks failed");
        },
      ),
    ).rejects.toThrow(/Release gate failed/);

    const summary = ledger.summarizeRun("run-1");
    expect(summary.total_stages).toBe(2);
    expect(summary.ok_stages).toBe(1);
    expect(summary.blocked_stages).toBe(1);
    expect(summary.total_prompt_tokens).toBe(1200);
    expect(summary.total_completion_tokens).toBe(300);
    expect(summary.total_cost_usd).toBeCloseTo(0.015, 6);

    const guard = store.getOrCreateRunGuardrails("run-1");
    expect(guard.test_mode_only).toBe(true);
    expect(guard.spent_usd).toBeCloseTo(0.015, 6);
    expect(guard.killed).toBe(false);

    store.tripRunKillSwitch("run-1", "Budget exceeded");
    const killedGuard = store.getOrCreateRunGuardrails("run-1");
    expect(killedGuard.killed).toBe(true);
    expect(killedGuard.kill_reason).toBe("Budget exceeded");

    store.close();
  });

  it("persists delivery metrics, versioned molds, and formats ledger reports", () => {
    const store = createStore(":memory:");
    store.saveMold("acme", "1.0.0", { product_id: "acme", version: "1.0.0" });
    store.saveMold("acme", "2.0.0", { product_id: "acme", version: "2.0.0" });

    expect(store.getMold<{ version: string }>("acme", "1.0.0")?.version).toBe(
      "1.0.0",
    );
    expect(store.getMold<{ version: string }>("acme", "2.0.0")?.version).toBe(
      "2.0.0",
    );

    store.recordDeliveryMetric({
      run_id: "run-2",
      product_id: "acme",
      request_id: "req-1",
      kind: "ticket.created",
      served_by_version: "1.0.0",
      status: "handled",
      latency_ms: 42,
      retries: 1,
    });

    const report = formatLedgerReport(store, "run-2");
    expect(report).toContain("Verified Delivery Harness Ledger Report");
    expect(report).toContain("req-1 (ticket.created) v1.0.0 -> handled");
    store.close();
  });

  it("creates an isolated git repository per product with issue-linked commits", () => {
    const store = createStore(":memory:");
    const baseDir = mkdtempSync(join(tmpdir(), "vdh-products-"));
    tempDirs.push(baseDir);

    const products = new ProductHomeManager(store, baseDir);
    const issue = products.createIssue({
      product_id: "Friday Client App",
      run_id: "run-friday-1",
      title: "Initial build v1.0.0",
      description: "Build domain workflow from Mold",
      source: "order",
      client_name: "Friday Client",
    });

    expect(issue.id).toBeGreaterThan(0);
    expect(issue.status).toBe("open");

    const commit = products.commitVersionArtifacts({
      productId: "Friday Client App",
      clientName: "Friday Client",
      runId: "run-friday-1",
      orderId: "friday-order-1",
      version: "1.0.0",
      kind: "new_product",
      summary: "Ship initial workflow from Mold",
      mold: { product_id: "Friday Client App", version: "1.0.0", rules: [] },
      specMarkdown: "# Friday Client App v1.0.0\n\nRules discovered.\n",
      issueId: issue.id,
    });

    expect(commit.commitSha).toMatch(/^[0-9a-f]{40}$/);
    expect(commit.commitMessage).toContain(`issue #${issue.id}`);
    expect(commit.commitMessage).toContain("run run-friday-1");
    expect(products.getLatestCommitSha("Friday Client App")).toBe(
      commit.commitSha,
    );

    const issues = store.listIssues({ product_id: "Friday Client App" });
    expect(issues[0]?.status).toBe("closed");
    expect(issues[0]?.commit_sha).toBe(commit.commitSha);

    const releaseJson = products.readRepoFile(
      "Friday Client App",
      "release.json",
    );
    expect(releaseJson).toContain('"version": "1.0.0"');

    store.close();
  });
});
