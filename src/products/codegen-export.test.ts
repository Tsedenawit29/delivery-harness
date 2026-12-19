import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { MoldSpec } from "../discovery/mold.js";
import { HoldoutExaminer } from "../gate/examiner.js";
import { exportEvidenceArtifacts } from "../ledger/export.js";
import { StageLedger } from "../ledger/ledger.js";
import { createStore } from "../storage/db.js";
import { ProductHomeManager } from "./repo.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function sampleMold(): MoldSpec {
  return {
    schema_version: "1",
    product_id: "aurora-desk",
    version: "1.0.0",
    order_id: "aur-1",
    run_id: "run-aur-1",
    client_name: "Aurora Gear",
    request_text: "Automate warranty claims.",
    discovered_at: "2026-12-19T06:05:00Z",
    brief: "Automate warranty claims and run schedule.daily_digest.",
    services: [],
    personas: [{ id: "maya", role: "finance", suggested_questions: ["Approval limit?"] }],
    policy_docs: { "kb:v1": "R1 — 90 day defects.\nR2 — Over $500 needs approval." },
    discovery_qa: [
      {
        persona_id: "maya",
        question: "Approval limit?",
        answer_text: "Over $500 needs approval in #claims-approvals.",
        raw_answer: "Over $500 needs approval in #claims-approvals.",
      },
    ],
    rules: [
      { id: "R1", source: "kb:v1", category: "window", summary: "90-day manufacturing defect coverage." },
      { id: "R2", source: "kb:v1", category: "approval", summary: "Over $500 needs approval in #claims-approvals." },
      { id: "R3", source: "qa:maya", category: "escalation", summary: "Escalate injury or legal threats." },
    ],
    approval_policy: {
      threshold_cents: 50000,
      channel: "claims-approvals",
      blocks_payout: true,
      source: "discovered",
    },
    escalation_policy: {
      triggers: ["safety_or_injury", "legal_threat"],
      target_status: "with_person",
      note_required: true,
    },
    scheduled_jobs: [
      { kind: "schedule.daily_digest", description: "Daily digest", target_channel: "ops-digest" },
    ],
    defaults_assumed: [],
    change_history: [],
  };
}

describe("Product Codegen, pass^k Holdout Gate & Evidence Exporter", () => {
  it("generates a real runnable Node ESM app in the product repo whose own node --test suite passes", () => {
    const root = mkdtempSync(join(tmpdir(), "vdh-codegen-"));
    tempDirs.push(root);
    const store = createStore(":memory:");
    const mgr = new ProductHomeManager(store, join(root, "products"));
    const mold = sampleMold();

    const commit = mgr.commitVersionArtifacts({
      productId: mold.product_id,
      clientName: mold.client_name,
      runId: mold.run_id,
      orderId: mold.order_id,
      version: mold.version,
      kind: "new_product",
      summary: "Generate runnable Aurora Desk app",
      mold,
      specMarkdown: "# Aurora Desk\n",
    });

    expect(existsSync(join(commit.repoPath, "package.json"))).toBe(true);
    expect(existsSync(join(commit.repoPath, "src/policy.mjs"))).toBe(true);
    expect(existsSync(join(commit.repoPath, "src/worker.mjs"))).toBe(true);
    expect(existsSync(join(commit.repoPath, "src/server.mjs"))).toBe(true);
    expect(existsSync(join(commit.repoPath, "tests/policy.test.mjs"))).toBe(true);

    // Actually execute `node --test tests/policy.test.mjs` inside the generated product repo!
    const testOut = execFileSync("node", ["--test", "tests/policy.test.mjs"], {
      cwd: commit.repoPath,
      encoding: "utf8",
    });
    expect(testOut).toContain("pass 3");

    store.close();
  });

  it("covers 100% of Mold rules, runs pass^3 money trials, and writes gate-report JSON", () => {
    const root = mkdtempSync(join(tmpdir(), "vdh-passk-"));
    tempDirs.push(root);
    const examiner = new HoldoutExaminer({
      holdoutsDir: join(root, "holdouts"),
      productsDir: join(root, "products"),
    });
    const mold = sampleMold();
    const res = examiner.evaluateRelease({ mold });

    expect(res.passed).toBe(true);
    expect(res.rules_covered).toEqual(["R1", "R2", "R3"]);
    expect(res.pass_k.trials_per_money_check).toBe(3);
    expect(res.pass_k.money_checks_count).toBeGreaterThanOrEqual(6);
    expect(res.pass_k.total_money_trials).toBe(res.pass_k.money_checks_count * 3);
    expect(res.pass_k.all_consistent).toBe(true);
    expect(res.mutation.details.every((d) => d.killed && d.killed_by.length > 0)).toBe(true);
    expect(existsSync(res.gate_report_path)).toBe(true);
  });

  it("exports ledger/, conversations/, deliveries/, RELEASES.md, and RESULTS.md with exact SQLite totals", () => {
    const root = mkdtempSync(join(tmpdir(), "vdh-export-"));
    tempDirs.push(root);
    const store = createStore(":memory:");
    const ledger = new StageLedger(store);
    const mold = sampleMold();

    store.saveMold(mold.product_id, mold.version, mold);
    ledger.record({
      run_id: mold.run_id,
      product_id: mold.product_id,
      release_version: "1.0.0",
      stage: "discover",
      harness: "verified-delivery-harness:discovery",
      model: "gemini-3.5-flash-lite",
      prompt_tokens: 1000,
      completion_tokens: 200,
      cost_usd: 0.002,
      duration_ms: 50,
      outcome: "ok",
    });
    ledger.record({
      run_id: mold.run_id,
      product_id: mold.product_id,
      release_version: "1.0.0",
      stage: "deploy",
      harness: "verified-delivery-harness:blue-green-deployer",
      model: "deterministic-router",
      duration_ms: 30,
      outcome: "ok",
      commit_sha: "a".repeat(40),
    });
    store.upsertDeployment({
      product_id: mold.product_id,
      version: "1.0.0",
      port: 41000,
      health_url: "http://127.0.0.1:41000/health",
      repo_url: "https://github.com/org/vdh-product-aurora-desk",
      commit_sha: "a".repeat(40),
      image_digest: `sha256:${"b".repeat(64)}`,
      status: "live",
    });
    store.recordDeliveryMetric({
      run_id: mold.run_id,
      product_id: mold.product_id,
      request_id: "req-1",
      kind: "claim.created",
      served_by_version: "1.0.0",
      status: "handled",
      latency_ms: 120,
    });

    const out = exportEvidenceArtifacts(store, root);
    expect(out.ledgerFiles).toHaveLength(1);
    expect(out.conversationFiles).toHaveLength(2);
    expect(out.moldFiles).toHaveLength(1);
    expect(out.deliveryFiles).toHaveLength(1);

    const releasesMd = readFileSync(out.releasesPath, "utf8");
    expect(releasesMd).toContain("a".repeat(40));
    expect(releasesMd).toContain("https://github.com/org/vdh-product-aurora-desk");

    const resultsMd = readFileSync(out.resultsPath, "utf8");
    expect(resultsMd).toContain("$0.002000");
    expect(resultsMd).toContain("120 ms");

    store.close();
  });
});

