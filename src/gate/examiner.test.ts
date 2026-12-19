import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { MoldSpec } from "../discovery/mold.js";
import {
  evaluateGenericMoldCandidate,
  HoldoutExaminer,
  type CandidateEvaluator,
} from "./examiner.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function makeMold(overrides?: Partial<MoldSpec>): MoldSpec {
  return {
    schema_version: "1",
    product_id: "friday-client",
    version: "1.0.0",
    order_id: "ord-1",
    run_id: "run-1",
    client_name: "Friday Client",
    request_text: "Process requests with $250 approval limit.",
    discovered_at: "2026-12-18T00:00:00Z",
    brief: "Process requests with $250 approval limit.",
    services: [],
    personas: [],
    policy_docs: {},
    discovery_qa: [],
    rules: [],
    approval_policy: {
      threshold_cents: 25000,
      channel: "refund-approvals",
      blocks_payout: true,
      source: "discovered",
    },
    escalation_policy: {
      triggers: ["safety_or_injury", "legal_threat"],
      target_status: "with_person",
      note_required: true,
    },
    scheduled_jobs: [
      {
        kind: "schedule.daily_digest",
        description: "Post daily digest",
        target_channel: "ops-digest",
      },
    ],
    defaults_assumed: [],
    change_history: [],
    ...overrides,
  };
}

describe("HoldoutExaminer, ReleaseGate & Mutation Testing", () => {
  it("stores holdouts outside products/, passes valid candidate, and kills all planted mutants", () => {
    const root = mkdtempSync(join(tmpdir(), "vdh-gate-"));
    tempDirs.push(root);
    const holdoutsDir = join(root, "holdouts");
    const productsDir = join(root, "products");

    const examiner = new HoldoutExaminer({ holdoutsDir, productsDir });
    const mold = makeMold();
    const res = examiner.evaluateRelease({
      mold,
      evaluator: evaluateGenericMoldCandidate,
    });

    expect(res.passed).toBe(true);
    expect(res.failures).toEqual([]);
    expect(res.total_checks).toBeGreaterThanOrEqual(7);
    expect(res.mutation.total).toBe(5);
    expect(res.mutation.killed).toBe(5);
    expect(res.mutation.score).toBe(1);
    expect(existsSync(res.holdout_path)).toBe(true);
    expect(res.holdout_path.startsWith(holdoutsDir)).toBe(true);
    expect(res.holdout_path.startsWith(productsDir)).toBe(false);

    const saved = JSON.parse(readFileSync(res.holdout_path, "utf8")) as {
      checks: Array<{ id: string }>;
    };
    expect(saved.checks.some((c) => c.id === "CHK-APPROVAL-OVER")).toBe(true);
    expect(saved.checks.some((c) => c.id.startsWith("CHK-SCHEDULE-"))).toBe(true);
  });

  it("blocks release when a broken candidate bypasses the approval threshold", () => {
    const root = mkdtempSync(join(tmpdir(), "vdh-gate-fail-"));
    tempDirs.push(root);

    const examiner = new HoldoutExaminer({
      holdoutsDir: join(root, "holdouts"),
      productsDir: join(root, "products"),
    });

    const brokenCandidate: CandidateEvaluator = (input, mold) => {
      const base = evaluateGenericMoldCandidate(input, mold);
      // Bug: pays out without checking approval limit
      if (base.requires_approval) {
        return {
          ...base,
          action: "refund",
          requires_approval: false,
          payout_cents: input.requested_cents,
        };
      }
      return base;
    };

    const res = examiner.evaluateRelease({
      mold: makeMold({
        version: "2.0.0",
        approval_policy: {
          threshold_cents: 15000,
          channel: "refund-approvals",
          blocks_payout: true,
          source: "change:ord-2",
        },
      }),
      evaluator: brokenCandidate,
    });

    expect(res.passed).toBe(false);
    expect(res.failures.some((f) => f.check_id === "CHK-APPROVAL-OVER")).toBe(
      true,
    );
  });

  it("rejects holdout directory configured inside products directory", () => {
    const root = mkdtempSync(join(tmpdir(), "vdh-gate-iso-"));
    tempDirs.push(root);
    const productsDir = join(root, "products");
    const badExaminer = new HoldoutExaminer({
      holdoutsDir: join(productsDir, "holdouts"),
      productsDir,
    });

    expect(() => badExaminer.getHoldoutPath("demo", "1.0.0")).toThrow(
      /Holdout isolation violation/,
    );
  });
});

