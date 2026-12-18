import type {
  HarnessStore,
  NewStageRunInput,
  StageRunRecord,
} from "../storage/db.js";

export type StageName =
  | "discover"
  | "analyse"
  | "plan"
  | "implement"
  | "evaluate"
  | "deploy"
  | "operate";

export interface StageRoute {
  stage: StageName;
  harness: string;
  model: string;
  role: "discoverer" | "planner" | "builder" | "examiner" | "deployer" | "operator";
}

export interface StageUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  cost_usd?: number;
  commit_sha?: string | null;
  notes?: string | null;
}

export interface RunLedgerSummary {
  run_id: string;
  total_stages: number;
  ok_stages: number;
  failed_stages: number;
  blocked_stages: number;
  total_prompt_tokens: number;
  total_completion_tokens: number;
  total_cost_usd: number;
  total_duration_ms: number;
  stages: StageRunRecord[];
}

function resolveConfiguredModel(envKey: string, fallback: string): string {
  const val = process.env[envKey]?.trim();
  if (!val || val === "replace_me") {
    return fallback;
  }
  return val;
}

/**
 * Returns the stage-to-harness/model routing table.
 * Examiner (`evaluate`) is intentionally routed separately from the builder (`implement`)
 * so holdout verification stays independent of implementation.
 */
export function getStageRouting(): Record<StageName, StageRoute> {
  const defaultModel = resolveConfiguredModel("LLM_MODEL", "deterministic-local");
  const examinerModel = resolveConfiguredModel(
    "EXAMINER_MODEL",
    defaultModel === "deterministic-local"
      ? "deterministic-examiner-v1"
      : `${defaultModel}-examiner`,
  );

  return {
    discover: {
      stage: "discover",
      harness: "verified-delivery-harness:discovery",
      model: defaultModel,
      role: "discoverer",
    },
    analyse: {
      stage: "analyse",
      harness: "verified-delivery-harness:mold-analyst",
      model: defaultModel,
      role: "planner",
    },
    plan: {
      stage: "plan",
      harness: "verified-delivery-harness:planner",
      model: defaultModel,
      role: "planner",
    },
    implement: {
      stage: "implement",
      harness: "verified-delivery-harness:builder",
      model: defaultModel,
      role: "builder",
    },
    evaluate: {
      stage: "evaluate",
      harness: "verified-delivery-harness:holdout-examiner",
      model: examinerModel,
      role: "examiner",
    },
    deploy: {
      stage: "deploy",
      harness: "verified-delivery-harness:blue-green-deployer",
      model: "deterministic-router",
      role: "deployer",
    },
    operate: {
      stage: "operate",
      harness: "verified-delivery-harness:runtime-operator",
      model: defaultModel,
      role: "operator",
    },
  };
}

export class StageLedger {
  constructor(private readonly store: HarnessStore) {}

  getRoute(stage: StageName): StageRoute {
    return getStageRouting()[stage];
  }

  record(input: NewStageRunInput): StageRunRecord {
    const rec = this.store.recordStageRun(input);
    if (input.cost_usd && input.cost_usd > 0) {
      this.store.addRunSpend(input.run_id, input.cost_usd);
    }
    return rec;
  }

  /**
   * Executes a pipeline stage, measuring wall-clock duration and recording the
   * outcome, harness, model, token usage, cost, and optional commit SHA in SQLite.
   */
  async runStage<T>(
    params: {
      run_id: string;
      product_id: string;
      release_version: string;
      stage: StageName;
      harness?: string;
      model?: string;
      notes?: string;
    },
    fn: (setUsage: (usage: StageUsage) => void) => Promise<T>,
  ): Promise<T> {
    const route = this.getRoute(params.stage);
    const started = Date.now();
    let usage: StageUsage = {
      notes: params.notes ?? null,
    };

    const setUsage = (next: StageUsage) => {
      usage = { ...usage, ...next };
    };

    try {
      const result = await fn(setUsage);
      this.record({
        run_id: params.run_id,
        product_id: params.product_id,
        release_version: params.release_version,
        stage: params.stage,
        harness: params.harness ?? route.harness,
        model: params.model ?? route.model,
        prompt_tokens: usage.prompt_tokens ?? 0,
        completion_tokens: usage.completion_tokens ?? 0,
        cost_usd: usage.cost_usd ?? 0,
        duration_ms: Date.now() - started,
        outcome: "ok",
        commit_sha: usage.commit_sha ?? null,
        notes: usage.notes ?? null,
      });
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const isGateBlocked = /gate blocked|release gate failed/i.test(message);
      this.record({
        run_id: params.run_id,
        product_id: params.product_id,
        release_version: params.release_version,
        stage: params.stage,
        harness: params.harness ?? route.harness,
        model: params.model ?? route.model,
        prompt_tokens: usage.prompt_tokens ?? 0,
        completion_tokens: usage.completion_tokens ?? 0,
        cost_usd: usage.cost_usd ?? 0,
        duration_ms: Date.now() - started,
        outcome: isGateBlocked ? "blocked" : "failed",
        commit_sha: usage.commit_sha ?? null,
        notes: (usage.notes ? `${usage.notes} | ` : "") + message.slice(0, 400),
      });
      throw err;
    }
  }

  summarizeRun(runId: string): RunLedgerSummary {
    const stages = this.store.listStageRuns({ run_id: runId });
    return {
      run_id: runId,
      total_stages: stages.length,
      ok_stages: stages.filter((s) => s.outcome === "ok").length,
      failed_stages: stages.filter((s) => s.outcome === "failed").length,
      blocked_stages: stages.filter((s) => s.outcome === "blocked").length,
      total_prompt_tokens: stages.reduce((sum, s) => sum + s.prompt_tokens, 0),
      total_completion_tokens: stages.reduce(
        (sum, s) => sum + s.completion_tokens,
        0,
      ),
      total_cost_usd: Number(
        stages.reduce((sum, s) => sum + s.cost_usd, 0).toFixed(6),
      ),
      total_duration_ms: stages.reduce((sum, s) => sum + s.duration_ms, 0),
      stages,
    };
  }
}

export function formatLedgerReport(
  store: HarnessStore,
  runId?: string,
): string {
  const stageRuns = store.listStageRuns(runId ? { run_id: runId } : undefined);
  const issues = store.listIssues(runId ? { run_id: runId } : undefined);
  const metrics = store.listDeliveryMetrics(
    runId ? { run_id: runId } : undefined,
  );
  const guardrails = store.listRunGuardrails();
  const deployments = store.listDeployments();

  const lines: string[] = [];
  lines.push("=== Verified Delivery Harness Ledger Report ===");
  if (runId) {
    lines.push(`Filter run_id: ${runId}`);
  }

  lines.push("");
  lines.push(`Stage Runs (${stageRuns.length}):`);
  if (stageRuns.length === 0) {
    lines.push("  (none)");
  } else {
    for (const s of stageRuns) {
      const sha = s.commit_sha ? ` sha=${s.commit_sha.slice(0, 10)}` : "";
      const notes = s.notes ? ` | ${s.notes}` : "";
      lines.push(
        `  [${s.run_id}] ${s.product_id}@${s.release_version} ${s.stage} -> ${s.outcome} ` +
          `(${s.harness} / ${s.model}, ${s.duration_ms}ms, tokens=${s.prompt_tokens}+${s.completion_tokens}, cost=$${s.cost_usd.toFixed(4)})${sha}${notes}`,
      );
    }
  }

  lines.push("");
  lines.push(`Issues (${issues.length}):`);
  if (issues.length === 0) {
    lines.push("  (none)");
  } else {
    for (const issue of issues) {
      const sha = issue.commit_sha ? ` sha=${issue.commit_sha.slice(0, 10)}` : "";
      lines.push(
        `  #${issue.id} [${issue.status}] (${issue.source}) ${issue.product_id}: ${issue.title}${sha}`,
      );
    }
  }

  lines.push("");
  const handled = metrics.filter((m) => m.status === "handled").length;
  const deferred = metrics.filter((m) => m.status === "deferred").length;
  const errors = metrics.filter((m) => m.error !== null).length;
  const avgLatency =
    metrics.length > 0
      ? Math.round(
          metrics.reduce((sum, m) => sum + m.latency_ms, 0) / metrics.length,
        )
      : 0;
  lines.push(
    `Delivery Metrics (${metrics.length} total: handled=${handled}, deferred=${deferred}, errors=${errors}, avg_latency=${avgLatency}ms):`,
  );
  for (const m of metrics.slice(-15)) {
    const errPart = m.error ? ` error=${m.error}` : "";
    lines.push(
      `  [${m.run_id}] ${m.request_id} (${m.kind}) v${m.served_by_version} -> ${m.status} (${m.latency_ms}ms, retries=${m.retries})${errPart}`,
    );
  }

  lines.push("");
  lines.push(`Run Guardrails (${guardrails.length}):`);
  for (const g of guardrails) {
    lines.push(
      `  [${g.run_id}] test_mode_only=${g.test_mode_only} spent=$${g.spent_usd.toFixed(4)}/$${g.budget_usd.toFixed(2)} killed=${g.killed}${g.kill_reason ? ` (${g.kill_reason})` : ""}`,
    );
  }

  lines.push("");
  lines.push(`Deployments (${deployments.length}):`);
  if (deployments.length === 0) {
    lines.push("  (none)");
  } else {
    for (const d of deployments) {
      const repoPart = d.repo_url ? ` repo=${d.repo_url}` : "";
      const shaPart = d.commit_sha ? ` sha=${d.commit_sha.slice(0, 10)}` : "";
      lines.push(
        `  ${d.product_id}@${d.version} [${d.status}] ${d.health_url}${repoPart}${shaPart} digest=${d.image_digest.slice(0, 19)}`,
      );
    }
  }

  return lines.join("\n");
}

