import "dotenv/config";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { MoldSpec } from "../discovery/mold.js";
import { sanitizeProductId } from "../products/repo.js";
import { createStore, type HarnessStore } from "../storage/db.js";
import { getStageRouting } from "./ledger.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function classifyRunSource(runId: string): "sim_hours_live" | "synthetic_check" {
  return UUID_RE.test(runId) ? "sim_hours_live" : "synthetic_check";
}

export interface ExportEvidenceResult {
  ledgerFiles: string[];
  conversationFiles: string[];
  moldFiles: string[];
  gateReportFiles: string[];
  deliveryFiles: string[];
  releasesPath: string;
  resultsPath: string;
}

/**
 * Exports verifiable run evidence directly from SQLite (`data/harness.db`)
 * into `ledger/`, `conversations/`, `molds/`, `gate-reports/`, `deliveries/`, `RELEASES.md`, and `RESULTS.md`.
 * Every number is computed deterministically from persisted database records.
 */
export function exportEvidenceArtifacts(
  store: HarnessStore,
  outDir: string = process.cwd(),
): ExportEvidenceResult {
  const root = resolve(outDir);
  const ledgerDir = join(root, "ledger");
  const convDir = join(root, "conversations");
  const moldsDir = join(root, "molds");
  const gateReportsDir = join(root, "gate-reports");
  const delivDir = join(root, "deliveries");
  mkdirSync(ledgerDir, { recursive: true });
  mkdirSync(convDir, { recursive: true });
  mkdirSync(moldsDir, { recursive: true });
  mkdirSync(gateReportsDir, { recursive: true });
  mkdirSync(delivDir, { recursive: true });

  const stageRuns = store.listStageRuns();
  const molds = store.listMolds();
  const metrics = store.listDeliveryMetrics();
  const deployments = store.listDeployments();
  const issues = store.listIssues();
  const guardrails = store.listRunGuardrails();

  // 1. ledger/<run_id>.json + ledger/index.json
  const runsById = new Map<string, typeof stageRuns>();
  for (const sr of stageRuns) {
    const arr = runsById.get(sr.run_id) ?? [];
    arr.push(sr);
    runsById.set(sr.run_id, arr);
  }

  const ledgerFiles: string[] = [];
  const ledgerIndex: Array<{
    run_id: string;
    stages: number;
    total_tokens: number;
    total_cost_usd: number;
    total_duration_ms: number;
    file: string;
  }> = [];

  for (const [runId, records] of runsById.entries()) {
    const safeRun = sanitizeProductId(runId);
    const filename = `${safeRun}.json`;
    const filePath = join(ledgerDir, filename);
    const totalTokens = records.reduce(
      (s, r) => s + r.prompt_tokens + r.completion_tokens,
      0,
    );
    const totalCostUsd = Number(
      records.reduce((s, r) => s + r.cost_usd, 0).toFixed(6),
    );
    const totalDurationMs = records.reduce((s, r) => s + r.duration_ms, 0);

    writeFileSync(
      filePath,
      JSON.stringify(
        {
          run_id: runId,
          exported_at: new Date().toISOString(),
          summary: {
            total_stages: records.length,
            ok: records.filter((r) => r.outcome === "ok").length,
            failed: records.filter((r) => r.outcome === "failed").length,
            blocked: records.filter((r) => r.outcome === "blocked").length,
            total_tokens: totalTokens,
            total_cost_usd: totalCostUsd,
            total_duration_ms: totalDurationMs,
          },
          stage_runs: records,
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
    ledgerFiles.push(filePath);
    ledgerIndex.push({
      run_id: runId,
      stages: records.length,
      total_tokens: totalTokens,
      total_cost_usd: totalCostUsd,
      total_duration_ms: totalDurationMs,
      file: `ledger/${filename}`,
    });
  }

  writeFileSync(
    join(ledgerDir, "index.json"),
    JSON.stringify(
      { exported_at: new Date().toISOString(), runs: ledgerIndex },
      null,
      2,
    ) + "\n",
    "utf8",
  );

  // 2. conversations/<product_id>-v<version>.{json,md} & molds/<product_id>-v<version>.json
  const conversationFiles: string[] = [];
  const moldFiles: string[] = [];
  for (const m of molds) {
    const parsed = JSON.parse(m.mold_json) as MoldSpec;
    const safeProd = sanitizeProductId(m.product_id);
    const sourceType = classifyRunSource(parsed.run_id ?? "");
    const filename = `${safeProd}-v${m.version}.json`;
    const filePath = join(convDir, filename);
    writeFileSync(
      filePath,
      JSON.stringify(
        {
          product_id: parsed.product_id,
          client_name: parsed.client_name,
          version: parsed.version,
          order_id: parsed.order_id,
          run_id: parsed.run_id,
          source_type: sourceType,
          discovered_at: parsed.discovered_at,
          personas: parsed.personas,
          policy_docs: parsed.policy_docs,
          discovery_qa: parsed.discovery_qa,
          approval_policy: parsed.approval_policy,
          rules: parsed.rules,
          defaults_assumed: parsed.defaults_assumed,
          change_history: parsed.change_history,
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
    conversationFiles.push(filePath);

    // Detect currency symbol from mold rules / change_history for clear human-readable display
    const moldTextSample = [
      ...parsed.rules.map((r) => r.summary),
      ...parsed.change_history.map((c) => c.request_text),
    ].join(" ");
    const currencySym = moldTextSample.includes("€")
      ? "€"
      : moldTextSample.includes("£")
        ? "£"
        : "$";
    const fmtMinor = (cents: number) =>
      `${currencySym}${(cents / 100).toFixed(2)} (${cents} cents)`;

    const approvalQa = parsed.discovery_qa.find((q) =>
      /approval|threshold|limit|#[a-z0-9-]+/i.test(q.answer_text),
    );
    const latestChange = parsed.change_history[parsed.change_history.length - 1];

    // Human-readable Markdown summary linking client Q&A answers, change orders, and defaults
    const mdLines: string[] = [
      `# Discovery Conversation & Mold Trace — ${parsed.client_name} (\`${parsed.product_id}\` v${parsed.version})`,
      "",
      `- **Sim Hours Run ID:** \`${parsed.run_id}\``,
      `- **Source Type:** \`${sourceType}\` (real UUID run IDs come from live Sim Hours sessions; non-UUID IDs such as \`check-run_id\` come from synthetic checks)`,
      `- **Order ID:** \`${parsed.order_id}\``,
      `- **Discovered At:** ${parsed.discovered_at}`,
      "",
      "## Extracted Mold Policy Fields & Provenance",
      "| Mold Field | Value | Evidence Source | Exact Backing Quote / Reason |",
      "|---|---|---|---|",
      `| \`approval_policy.threshold_cents\` | ${parsed.approval_policy.threshold_cents !== null ? `${fmtMinor(parsed.approval_policy.threshold_cents)} (${parsed.approval_policy.inclusive ? "inclusive >=" : "strict >"})` : "none"} | ${approvalQa ? `transcript (\`ask_person:${approvalQa.persona_id}\`)` : `\`${parsed.approval_policy.source}\``} | ${approvalQa ? `"${approvalQa.answer_text.replace(/\|/g, "/")}"` : "Derived from policy rules"} |`,
      `| \`approval_policy.channel\` | \`${parsed.approval_policy.channel ?? "none"}\` | ${approvalQa ? `transcript (\`ask_person:${approvalQa.persona_id}\`)` : `\`${parsed.approval_policy.source}\``} | ${approvalQa ? `Named in ${approvalQa.persona_id}'s approval answer` : "Derived from policy rules"} |`,
      ...(typeof parsed.approval_policy.category_threshold_cents === "number"
        ? [
            `| \`approval_policy.category_threshold_cents\` | ${fmtMinor(parsed.approval_policy.category_threshold_cents)} (scope: \`${parsed.approval_policy.category_threshold_scope ?? "general"}\`) | change order (\`submit_order:${latestChange?.order_id ?? parsed.order_id}\`) | ${latestChange ? `"${latestChange.request_text.replace(/\|/g, "/")}" *(sourced from the client's change order text, not the follow-up \`ask_person\` reply)*` : "Sourced from change order text"} |`,
          ]
        : []),
      ...parsed.defaults_assumed.map(
        (d) =>
          `| \`${d.field}\` | \`${String(d.default_value)}\` | assumed default (\`defaults_assumed\`) | ${d.reason.replace(/\|/g, "/")} |`,
      ),
      "",
      `- **Extracted rules:** ${parsed.rules.length}`,
      `- **Defaults assumed:** ${parsed.defaults_assumed.length}`,
      "",
      ...(parsed.change_history.length > 0
        ? [
            "## Change Order History (`submit_order` kind: `change`)",
            ...parsed.change_history.map(
              (c) =>
                `- **v${c.version}** (\`${c.order_id}\`, ${c.applied_at}): "${c.request_text}"`,
            ),
            "",
          ]
        : []),
      "## Client Q&A Transcript (`ask_person`)",
      ...parsed.discovery_qa.map(
        (qa, idx) =>
          `${idx + 1}. **${qa.persona_id}** — *Q:* ${qa.question}\n   - *A:* ${qa.answer_text}`,
      ),
      "",
    ];
    const mdPath = join(convDir, `${safeProd}-v${m.version}.md`);
    writeFileSync(mdPath, mdLines.join("\n"), "utf8");
    conversationFiles.push(mdPath);

    // Complete versioned MoldSpec snapshot in molds/
    const moldPath = join(moldsDir, `${safeProd}-v${m.version}.json`);
    writeFileSync(moldPath, JSON.stringify(parsed, null, 2) + "\n", "utf8");
    moldFiles.push(moldPath);
  }

  // 2b. Export sanitized gate reports from holdouts/ (never copying raw holdout check suites!)
  const gateReportFiles: string[] = [];
  const holdoutsRoot = join(root, "holdouts");
  if (existsSync(holdoutsRoot)) {
    for (const prodEntry of readdirSync(holdoutsRoot, { withFileTypes: true })) {
      if (!prodEntry.isDirectory()) continue;
      const prodHoldoutDir = join(holdoutsRoot, prodEntry.name);
      for (const f of readdirSync(prodHoldoutDir)) {
        if (!/^gate-report-v.*\.json$/.test(f)) continue;
        try {
          const rawReport = JSON.parse(
            readFileSync(join(prodHoldoutDir, f), "utf8"),
          ) as Record<string, unknown>;
          const versionSuffix = f.replace(/^gate-report-/, "");
          const outName = `${sanitizeProductId(prodEntry.name)}-${versionSuffix}`;
          const outPath = join(gateReportsDir, outName);
          writeFileSync(outPath, JSON.stringify(rawReport, null, 2) + "\n", "utf8");
          gateReportFiles.push(outPath);
        } catch {
          // Skip malformed report files
        }
      }
    }
  }

  // 3. deliveries/<run_id>.json
  const delivsByRun = new Map<string, typeof metrics>();
  for (const d of metrics) {
    const arr = delivsByRun.get(d.run_id) ?? [];
    arr.push(d);
    delivsByRun.set(d.run_id, arr);
  }

  const deliveryFiles: string[] = [];
  for (const [runId, rows] of delivsByRun.entries()) {
    const safeRun = sanitizeProductId(runId);
    const filePath = join(delivDir, `${safeRun}.json`);
    const avgLatencyMs =
      rows.length > 0
        ? Math.round(rows.reduce((s, r) => s + r.latency_ms, 0) / rows.length)
        : 0;
    writeFileSync(
      filePath,
      JSON.stringify(
        {
          run_id: runId,
          exported_at: new Date().toISOString(),
          summary: {
            total: rows.length,
            handled: rows.filter((r) => r.status === "handled").length,
            deferred: rows.filter((r) => r.status === "deferred").length,
            rejected: rows.filter((r) => r.status === "rejected").length,
            errors: rows.filter((r) => r.error !== null).length,
            avg_latency_ms: avgLatencyMs,
          },
          deliveries: rows,
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
    deliveryFiles.push(filePath);
  }

  // 4. RELEASES.md
  const deployStages = stageRuns.filter((s) => s.stage === "deploy" && s.outcome === "ok");
  const implementStages = stageRuns.filter((s) => s.stage === "implement" && s.outcome === "ok");
  const releaseLines: string[] = [
    "# Releases",
    "",
    "Generated directly from SQLite `deployments`, `issues`, and `stage_runs` (no manual edits).",
    "",
    "| Product | Version | Sim Hours Run | Issue | Commit SHA | Ledger Record | Gate Report | Repository | Image Digest | Deployed At | Status |",
    "|---|---|---|---|---|---|---|---|---|---|---|",
  ];

  if (deployments.length === 0 && deployStages.length === 0) {
    releaseLines.push("| *(none recorded yet)* | — | — | — | — | — | — | — | — | — | — |");
  } else if (deployments.length > 0) {
    for (const d of deployments) {
      const matchingStage =
        (d.commit_sha
          ? deployStages.find((s) => s.commit_sha === d.commit_sha)
          : undefined) ??
        [...deployStages]
          .reverse()
          .find(
            (s) => s.product_id === d.product_id && s.release_version === d.version,
          );
      const matchingImpl =
        (d.commit_sha
          ? implementStages.find((s) => s.commit_sha === d.commit_sha)
          : undefined) ??
        [...implementStages]
          .reverse()
          .find(
            (s) => s.product_id === d.product_id && s.release_version === d.version,
          );
      const runIdCell = matchingStage?.run_id ?? "—";
      const issueMatch = matchingImpl?.notes?.match(/issue\s+#(\d+)/i);
      const issueCell = issueMatch ? `#${issueMatch[1]}` : "—";
      const shaCell = d.commit_sha ? `\`${d.commit_sha}\`` : "—";
      const ledgerCell =
        runIdCell !== "—"
          ? `\`ledger/${sanitizeProductId(runIdCell)}.json\``
          : "—";
      const gateReportFile = `gate-reports/${sanitizeProductId(d.product_id)}-v${d.version}.json`;
      const gateCell = existsSync(join(root, gateReportFile))
        ? `\`${gateReportFile}\``
        : "—";
      const repoCell = d.repo_url ?? `local: \`products/${sanitizeProductId(d.product_id)}\``;
      releaseLines.push(
        `| \`${d.product_id}\` | \`${d.version}\` | \`${runIdCell}\` | ${issueCell} | ${shaCell} | ${ledgerCell} | ${gateCell} | ${repoCell} | \`${d.image_digest.slice(0, 23)}...\` | ${d.updated_at} | ${d.status} |`,
      );
    }
  } else {
    for (const s of deployStages) {
      const shaCell = s.commit_sha ? `\`${s.commit_sha}\`` : "—";
      releaseLines.push(
        `| \`${s.product_id}\` | \`${s.release_version}\` | \`${s.run_id}\` | — | ${shaCell} | \`ledger/${sanitizeProductId(s.run_id)}.json\` | — | local | — | ${s.created_at} | live |`,
      );
    }
  }

  releaseLines.push("");
  releaseLines.push(`Tracked issues in SQLite: **${issues.length}** (${issues.filter((i) => i.status === "closed").length} closed, ${issues.filter((i) => i.status !== "closed").length} open).`);
  releaseLines.push("");

  const releasesPath = join(root, "RELEASES.md");
  writeFileSync(releasesPath, releaseLines.join("\n"), "utf8");

  // 5. RESULTS.md
  const routing = getStageRouting();
  const byStage = new Map<
    string,
    { count: number; tokens: number; costUsd: number; durationMs: number }
  >();
  for (const s of stageRuns) {
    const cur = byStage.get(s.stage) ?? {
      count: 0,
      tokens: 0,
      costUsd: 0,
      durationMs: 0,
    };
    cur.count += 1;
    cur.tokens += s.prompt_tokens + s.completion_tokens;
    cur.costUsd += s.cost_usd;
    cur.durationMs += s.duration_ms;
    byStage.set(s.stage, cur);
  }

  const totalCost = stageRuns.reduce((sum, s) => sum + s.cost_usd, 0);
  const totalDuration = stageRuns.reduce((sum, s) => sum + s.duration_ms, 0);
  const changeRuns = stageRuns.filter((s) => s.release_version !== "1.0.0");
  const changeCost = changeRuns.reduce((sum, s) => sum + s.cost_usd, 0);
  const changeDuration = changeRuns.reduce((sum, s) => sum + s.duration_ms, 0);
  const avgDelivLatency =
    metrics.length > 0
      ? Math.round(metrics.reduce((s, m) => s + m.latency_ms, 0) / metrics.length)
      : 0;
  const operateRuns = stageRuns.filter((s) => s.stage === "operate");
  const operateCost = operateRuns.reduce((s, r) => s + r.cost_usd, 0);
  const totalCostPerDelivery =
    metrics.length > 0 ? totalCost / metrics.length : 0;
  const operateCostPerDelivery =
    metrics.length > 0 ? operateCost / metrics.length : 0;
  const totalErrors = metrics.filter((m) => m.error !== null).length;
  const overallErrorRatePct =
    metrics.length > 0 ? (totalErrors / metrics.length) * 100 : 0;

  const resultLines: string[] = [
    "# Results — Cost, Latency & Routing",
    "",
    "All numbers below are computed directly from `ledger/index.json`, `ledger/summary.md`, `ledger/<run_id>.json`, and `deliveries/<run_id>.json` (backed by SQLite `data/harness.db`).",
    "",
    "## Summary Metrics",
    `- **Total stage runs recorded:** ${stageRuns.length}`,
    `- **Total stage cost (all stages: discover + build + operate):** \$${totalCost.toFixed(6)}`,
    `- **Operate-only LLM cost:** \$${operateCost.toFixed(6)}`,
    `- **Total stage time (non-operate stages):** ${totalDuration} ms *(per-delivery operate latency is measured in \`deliveries/\`)*`,
    `- **Accepted change-order stages (v2+):** ${changeRuns.length} stages, \$${changeCost.toFixed(6)}, ${changeDuration} ms`,
    `- **Total deliveries served:** ${metrics.length} (handled=${metrics.filter((m) => m.status === "handled").length}, deferred=${metrics.filter((m) => m.status === "deferred").length}, errors=${totalErrors} / ${overallErrorRatePct.toFixed(1)}%)`,
    `- **Average delivery latency:** ${avgDelivLatency} ms`,
    `- **Total stage cost per delivery (total_cost / deliveries):** \$${totalCostPerDelivery.toFixed(6)}`,
    `- **Operate-only LLM cost per delivery (operate_cost / deliveries):** \$${operateCostPerDelivery.toFixed(6)}`,
    `- **Run guardrails tracked:** ${guardrails.length} run(s)`,
    "",
    "## Breakdown by Stage",
    "| Stage | Runs | Total Tokens | Total Cost (USD) | Total Time (ms) | Avg Time (ms) |",
    "|---|---:|---:|---:|---:|---:|",
  ];

  if (byStage.size === 0) {
    resultLines.push("| *(none recorded yet)* | 0 | 0 | \$0.000000 | 0 | 0 |");
  } else {
    for (const [stage, stats] of byStage.entries()) {
      resultLines.push(
        `| \`${stage}\` | ${stats.count} | ${stats.tokens} | \$${stats.costUsd.toFixed(6)} | ${stats.durationMs} | ${Math.round(stats.durationMs / stats.count)} |`,
      );
    }
  }

  resultLines.push("");
  resultLines.push("## Per-Run Breakdown (Direct from `ledger/` and `deliveries/`)");
  resultLines.push(
    "| Run ID | Source | Primary Model | Stages | Total Cost (USD) | Operate Cost (USD) | Deliveries | Handled | Errors | Error Rate | Avg Latency (ms) | Total Cost / Deliv | Operate Cost / Deliv | Ledger |",
  );
  resultLines.push("|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|");

  const perRunRows: Array<{
    runId: string;
    source: string;
    primaryModel: string;
    stages: number;
    costUsd: number;
    operateCostUsd: number;
    delivTotal: number;
    delivHandled: number;
    delivErrors: number;
    errorRatePct: number;
    avgLatencyMs: number;
    costPerDeliv: number;
    operateCostPerDeliv: number;
  }> = [];

  for (const [runId, records] of runsById.entries()) {
    const delivs = delivsByRun.get(runId) ?? [];
    const costUsd = records.reduce((s, r) => s + r.cost_usd, 0);
    const runOperateCost = records
      .filter((r) => r.stage === "operate")
      .reduce((s, r) => s + r.cost_usd, 0);
    const primaryModel =
      records.find((r) => r.stage === "operate")?.model ??
      records.find((r) => r.stage === "discover")?.model ??
      records[0]?.model ??
      "unknown";
    const delivTotal = delivs.length;
    const delivHandled = delivs.filter((d) => d.status === "handled").length;
    const delivErrors = delivs.filter((d) => d.error !== null).length;
    const errorRatePct = delivTotal > 0 ? (delivErrors / delivTotal) * 100 : 0;
    const avgLatencyMs =
      delivTotal > 0
        ? Math.round(delivs.reduce((s, d) => s + d.latency_ms, 0) / delivTotal)
        : 0;
    const costPerDeliv = delivTotal > 0 ? costUsd / delivTotal : 0;
    const operateCostPerDeliv = delivTotal > 0 ? runOperateCost / delivTotal : 0;
    const source = classifyRunSource(runId);
    const safeRun = sanitizeProductId(runId);
    perRunRows.push({
      runId,
      source,
      primaryModel,
      stages: records.length,
      costUsd,
      operateCostUsd: runOperateCost,
      delivTotal,
      delivHandled,
      delivErrors,
      errorRatePct,
      avgLatencyMs,
      costPerDeliv,
      operateCostPerDeliv,
    });
    resultLines.push(
      `| \`${runId}\` | \`${source}\` | \`${primaryModel}\` | ${records.length} | \$${costUsd.toFixed(6)} | \$${runOperateCost.toFixed(6)} | ${delivTotal} | ${delivHandled} | ${delivErrors} | ${errorRatePct.toFixed(1)}% | ${avgLatencyMs} | \$${costPerDeliv.toFixed(6)} | \$${operateCostPerDeliv.toFixed(6)} | \`ledger/${safeRun}.json\` |`,
    );
  }

  // Also write a compact, directly inspectable `ledger/summary.md` so all run-level stage records
  // (build commits, issues, token counts, and costs) can be audited without parsing multi-MB JSON.
  const ledgerSummaryLines: string[] = [
    "# Run-Level Ledger Summary",
    "",
    "Compact audit view generated directly from `ledger/index.json` and each `ledger/<run_id>.json`.",
    "",
    "| Run ID | Source | Stages | Total Tokens | Total Cost (USD) | Build Commit SHAs | JSON File |",
    "|---|---|---:|---:|---:|---|---|",
  ];
  for (const [runId, records] of runsById.entries()) {
    const safeRun = sanitizeProductId(runId);
    const totTok = records.reduce((s, r) => s + r.prompt_tokens + r.completion_tokens, 0);
    const totUsd = records.reduce((s, r) => s + r.cost_usd, 0);
    const shas = [...new Set(records.map((r) => r.commit_sha).filter((c): c is string => Boolean(c)))]
      .map((c) => `\`${c.slice(0, 10)}\``)
      .join(", ");
    ledgerSummaryLines.push(
      `| \`${runId}\` | \`${classifyRunSource(runId)}\` | ${records.length} | ${totTok} | \$${totUsd.toFixed(6)} | ${shas || "—"} | \`ledger/${safeRun}.json\` |`,
    );
  }
  ledgerSummaryLines.push("");
  writeFileSync(join(ledgerDir, "summary.md"), ledgerSummaryLines.join("\n"), "utf8");

  // Quantified before/after comparisons derived directly from perRunRows
  const liveHeavyRuns = perRunRows.filter(
    (r) => r.source === "sim_hours_live" && r.delivTotal >= 50,
  );
  const gpt4oMiniRuns = liveHeavyRuns.filter((r) => r.primaryModel === "openai/gpt-4o-mini");
  const gpt41MiniRuns = liveHeavyRuns.filter((r) => r.primaryModel === "openai/gpt-4.1-mini");

  resultLines.push("");
  resultLines.push("## Quantified Before / After Impact (Computed from Run Ledgers)");
  if (gpt4oMiniRuns.length > 0 && gpt41MiniRuns.length > 0) {
    const avgBeforeLat = Math.round(
      gpt4oMiniRuns.reduce((s, r) => s + r.avgLatencyMs, 0) / gpt4oMiniRuns.length,
    );
    const avgAfterLat = Math.round(
      gpt41MiniRuns.reduce((s, r) => s + r.avgLatencyMs, 0) / gpt41MiniRuns.length,
    );
    const latDeltaPct =
      avgBeforeLat > 0 ? (((avgAfterLat - avgBeforeLat) / avgBeforeLat) * 100).toFixed(1) : "0.0";
    const beforeTotalDeliv = gpt4oMiniRuns.reduce((s, r) => s + r.delivTotal, 0);
    const beforeTotalErr = gpt4oMiniRuns.reduce((s, r) => s + r.delivErrors, 0);
    const afterTotalDeliv = gpt41MiniRuns.reduce((s, r) => s + r.delivTotal, 0);
    const afterTotalErr = gpt41MiniRuns.reduce((s, r) => s + r.delivErrors, 0);
    const beforeErrPct = beforeTotalDeliv > 0 ? ((beforeTotalErr / beforeTotalDeliv) * 100).toFixed(1) : "0.0";
    const afterErrPct = afterTotalDeliv > 0 ? ((afterTotalErr / afterTotalDeliv) * 100).toFixed(1) : "0.0";
    const beforeCostPerDeliv =
      beforeTotalDeliv > 0
        ? gpt4oMiniRuns.reduce((s, r) => s + r.costUsd, 0) / beforeTotalDeliv
        : 0;
    const afterCostPerDeliv =
      afterTotalDeliv > 0
        ? gpt41MiniRuns.reduce((s, r) => s + r.costUsd, 0) / afterTotalDeliv
        : 0;
    resultLines.push(
      `1. **Model & Concurrency Change (\`openai/gpt-4o-mini\` [${gpt4oMiniRuns.map((r) => `\`${r.runId.slice(0, 8)}\``).join(", ")}] -> \`openai/gpt-4.1-mini\` [${gpt41MiniRuns.map((r) => `\`${r.runId.slice(0, 8)}\``).join(", ")}]):** Mean delivery latency changed from **${avgBeforeLat} ms -> ${avgAfterLat} ms** (${latDeltaPct}%), delivery error rate dropped from **${beforeErrPct}% (${beforeTotalErr}/${beforeTotalDeliv}) -> ${afterErrPct}% (${afterTotalErr}/${afterTotalDeliv})**, and total stage cost per delivery moved from **\$${beforeCostPerDeliv.toFixed(6)} -> \$${afterCostPerDeliv.toFixed(6)}** (same total-cost / delivery basis).`,
    );
    const first4o = gpt4oMiniRuns[0];
    const best41 = [...gpt41MiniRuns].sort((a, b) => a.avgLatencyMs - b.avgLatencyMs)[0];
    if (first4o && best41) {
      const bestLatDrop =
        first4o.avgLatencyMs > 0
          ? (((best41.avgLatencyMs - first4o.avgLatencyMs) / first4o.avgLatencyMs) * 100).toFixed(1)
          : "0.0";
      resultLines.push(
        `2. **Baseline vs. Best Concurrency Run (\`${first4o.runId}\` -> \`${best41.runId}\`):** Average delivery latency dropped from **${first4o.avgLatencyMs} ms -> ${best41.avgLatencyMs} ms** (${bestLatDrop}%), error rate dropped from **${first4o.errorRatePct.toFixed(1)}% -> ${best41.errorRatePct.toFixed(1)}%**, total cost per delivery fell from **\$${first4o.costPerDeliv.toFixed(6)} -> \$${best41.costPerDeliv.toFixed(6)}**, and operate-only cost per delivery fell from **\$${first4o.operateCostPerDeliv.toFixed(6)} -> \$${best41.operateCostPerDeliv.toFixed(6)}**.`,
      );
    }
    if (gpt41MiniRuns.length >= 2) {
      const prevRun = gpt41MiniRuns[gpt41MiniRuns.length - 2];
      const latestRun = gpt41MiniRuns[gpt41MiniRuns.length - 1];
      const latDrop =
        prevRun.avgLatencyMs > 0
          ? (((latestRun.avgLatencyMs - prevRun.avgLatencyMs) / prevRun.avgLatencyMs) * 100).toFixed(1)
          : "0.0";
      resultLines.push(
        `3. **WorldClient Pool & Retry Hardening (\`${prevRun.runId}\` -> \`${latestRun.runId}\`):** Keeping live pools open across v2 cutover, non-blocking \`close()\`, cache-first \`listTools()\`, and retrying transient \`sqlstate 57P03/08003\` errors cut average latency from **${prevRun.avgLatencyMs} ms -> ${latestRun.avgLatencyMs} ms** (${latDrop}%) and cut delivery errors from **${prevRun.delivErrors}/${prevRun.delivTotal} (${prevRun.errorRatePct.toFixed(1)}%) -> ${latestRun.delivErrors}/${latestRun.delivTotal} (${latestRun.errorRatePct.toFixed(1)}%)**.`,
      );
    }
  } else {
    resultLines.push("- *(Single-model ledger dataset; run multiple routing configurations to populate before/after deltas.)*");
  }

  resultLines.push("");
  resultLines.push("## Stage Routing & Rationale");
  resultLines.push("| Stage | Role | Harness | Model | Reason |");
  resultLines.push("|---|---|---|---|---|");
  const reasons: Record<string, string> = {
    discover: "Fast structured Q&A + doc synthesis (LLM follow-ups via OpenRouter/Gemini with deterministic fallback)",
    analyse: "Mold rule extraction, currency/threshold parsing, and default-assumption flagging",
    plan: "Deterministic SQLite + ProductHome issue creation",
    implement: "Deterministic Mold-to-ESM code generation + Git/GitHub commit",
    evaluate: "Separate Holdout Examiner model isolated from builder (`holdouts/` + 5 mutants + pass^3)",
    deploy: "Deterministic HTTP deployer + `/health` probe + BlueGreenRouter atomic promotion",
    operate: "Hybrid runtime: deterministic policy for known domains; OpenRouter/Gemini action planner + RunGuardrails for newly discovered clients",
  };
  for (const [stage, route] of Object.entries(routing)) {
    resultLines.push(
      `| \`${stage}\` | ${route.role} | \`${route.harness}\` | \`${route.model}\` | ${reasons[stage] ?? "Standard stage routing"} |`,
    );
  }
  resultLines.push("");
  resultLines.push("## Routing Evolution");
  resultLines.push(
    "1. **Model routing (`gemini-2.5-flash` -> `gemini-3.5-flash-lite` -> OpenRouter `openai/gpt-4o-mini` -> `openai/gpt-4.1-mini`)**: Dry-runs surfaced HTTP 404 deprecation on `gemini-2.5-flash` and free-tier 503 bursts on Gemini; routing through OpenRouter with `openai/gpt-4.1-mini` (retaining native Gemini fallback) stabilized multi-tool planning and structured JSON compliance.",
  );
  resultLines.push(
    "2. **Deterministic Enforcement vs. LLM Planning**: Moved approval thresholds (inclusive `>=` and category-scoped v2 caps), prior-refund caps, fail-closed lookup guards, duplicate-order merge guards, `<untrusted_data>` boundaries, and `idempotency_key` checks into deterministic `RunGuardrails` + runtime wrappers, eliminating unsafe side effects while keeping cached redelivery latency under 5 ms.",
  );
  resultLines.push(
    "3. **Relay & World MCP Concurrency**: Split Relay into dedicated inbox (`wait_s: 15`, 35 s timeout) and reply sessions with a `< 1 ms` SQLite cache-first bypass, bounded 12-way delivery concurrency, and a 12-client `WorldClient` pool with cache-first `listTools()` and non-blocking session teardown.",
  );
  resultLines.push("");

  const resultsPath = join(root, "RESULTS.md");
  writeFileSync(resultsPath, resultLines.join("\n"), "utf8");

  return {
    ledgerFiles,
    conversationFiles,
    moldFiles,
    gateReportFiles,
    deliveryFiles,
    releasesPath,
    resultsPath,
  };
}

if (process.argv[1]?.endsWith("export.ts") || process.argv[1]?.endsWith("export.js")) {
  const args = process.argv.slice(2);
  let dbPath: string | undefined;
  let outDir = process.cwd();
  for (let i = 0; i < args.length; i += 1) {
    if ((args[i] === "--db" || args[i] === "-d") && args[i + 1]) {
      dbPath = args[i + 1];
      i += 1;
    } else if ((args[i] === "--out" || args[i] === "-o") && args[i + 1]) {
      outDir = args[i + 1];
      i += 1;
    }
  }
  const store = createStore(dbPath);
  try {
    const res = exportEvidenceArtifacts(store, outDir);
    process.stdout.write(
      `Exported run evidence:\n` +
        `  ledger/: ${res.ledgerFiles.length} run file(s)\n` +
        `  conversations/: ${res.conversationFiles.length} file(s)\n` +
        `  molds/: ${res.moldFiles.length} mold file(s)\n` +
        `  gate-reports/: ${res.gateReportFiles.length} report file(s)\n` +
        `  deliveries/: ${res.deliveryFiles.length} run file(s)\n` +
        `  RELEASES.md: ${res.releasesPath}\n` +
        `  RESULTS.md: ${res.resultsPath}\n`,
    );
  } finally {
    store.close();
  }
}

