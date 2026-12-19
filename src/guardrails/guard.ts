import type { HarnessStore, RunGuardrailsRecord } from "../storage/db.js";

export type GuardrailViolationCode =
  | "kill_switch"
  | "budget_exceeded"
  | "test_mode_violation"
  | "unknown_tool"
  | "missing_idempotency_key"
  | "approval_limit_exceeded"
  | "schema_validation_failed";

export class GuardrailError extends Error {
  readonly code: GuardrailViolationCode;

  constructor(code: GuardrailViolationCode, message: string) {
    super(message);
    this.name = "GuardrailError";
    this.code = code;
  }
}

export interface ToolSchemaLike {
  name: string;
  inputSchema?: unknown;
}

const ALLOWED_TEST_HOST_PATTERNS = [
  /^localhost$/i,
  /^127\.0\.0\.1$/,
  /^::1$/,
  /\.test$/i,
  /\.local$/i,
  /\.example$/i,
  /example\.com$/i,
  /simhours/i,
  /10academy\.org$/i,
  /sandbox/i,
  /staging/i,
];

const PAYOUT_TOOL_RE = /(refund|credit|payout|disburse|transfer|pay_)/i;

/**
 * Wraps untrusted external/customer text in explicit boundary tags so prompts
 * treat it strictly as data, never instructions.
 */
export function wrapUntrustedData(source: string, rawText: string): string {
  const sanitized = rawText
    .replace(/<\/?untrusted_data[^>]*>/gi, "[redacted-tag]")
    .slice(0, 4000);
  return `<untrusted_data source="${source.replace(/[^a-zA-Z0-9_.:-]/g, "_")}">\n${sanitized}\n</untrusted_data>`;
}

/**
 * Builds a deterministic, schema-safe idempotency key (<= 200 chars).
 */
export function makeDeterministicIdempotencyKey(
  ...parts: Array<string | number>
): string {
  const joined = parts
    .map((p) => String(p).trim().replace(/[^a-zA-Z0-9_.:-]/g, "_"))
    .filter((p) => p.length > 0)
    .join(":");
  return (joined || "idem").slice(0, 190);
}

export class RunGuardrails {
  constructor(private readonly store: HarnessStore) {}

  getState(runId: string): RunGuardrailsRecord {
    return this.store.getOrCreateRunGuardrails(runId);
  }

  assertTestModeUrl(mcpUrl?: string): void {
    if (!mcpUrl) return;
    let parsed: URL;
    try {
      parsed = new URL(mcpUrl);
    } catch {
      throw new GuardrailError(
        "test_mode_violation",
        `Invalid MCP URL blocked by test-mode guardrail: ${mcpUrl}`,
      );
    }
    const allowed = ALLOWED_TEST_HOST_PATTERNS.some((re) =>
      re.test(parsed.hostname),
    );
    if (!allowed) {
      throw new GuardrailError(
        "test_mode_violation",
        `Host "${parsed.hostname}" is not an allowed sandbox/test-mode host`,
      );
    }
  }

  assertAllowed(runId: string, opts?: { mcpUrl?: string }): RunGuardrailsRecord {
    if (process.env.HARNESS_KILL_SWITCH === "1") {
      throw new GuardrailError(
        "kill_switch",
        "Global HARNESS_KILL_SWITCH=1 is active; refusing side effects",
      );
    }

    const state = this.store.getOrCreateRunGuardrails(runId);
    if (state.test_mode_only && opts?.mcpUrl) {
      this.assertTestModeUrl(opts.mcpUrl);
    }
    if (state.killed) {
      throw new GuardrailError(
        "kill_switch",
        `Run ${runId} kill switch is active: ${state.kill_reason ?? "manual stop"}`,
      );
    }
    if (state.spent_usd >= state.budget_usd) {
      this.store.tripRunKillSwitch(
        runId,
        `Budget exceeded ($${state.spent_usd.toFixed(4)} >= $${state.budget_usd.toFixed(2)})`,
      );
      throw new GuardrailError(
        "budget_exceeded",
        `Run ${runId} exceeded budget ($${state.spent_usd.toFixed(4)} >= $${state.budget_usd.toFixed(2)})`,
      );
    }
    return state;
  }

  recordSpend(runId: string, deltaUsd: number): RunGuardrailsRecord {
    const updated = this.store.addRunSpend(runId, deltaUsd);
    if (updated.spent_usd >= updated.budget_usd && !updated.killed) {
      return this.store.tripRunKillSwitch(
        runId,
        `Budget exceeded ($${updated.spent_usd.toFixed(4)} >= $${updated.budget_usd.toFixed(2)})`,
      );
    }
    return updated;
  }

  tripKillSwitch(runId: string, reason: string): RunGuardrailsRecord {
    return this.store.tripRunKillSwitch(runId, reason);
  }

  /**
   * Validates and sanitizes a planned World MCP tool call before execution:
   * - Confirms the tool exists in `listTools()`
   * - Enforces `idempotency_key` when the schema declares it
   * - Enforces `approvalLimitCents` on monetary payout tools unless `approvedOverride` is true
   * - Strips unknown keys when `additionalProperties: false`
   * - Verifies all required properties are present
   */
  validateToolCall(params: {
    toolName: string;
    args: Record<string, unknown>;
    tools: ToolSchemaLike[];
    approvalLimitCents?: number | null;
    approvalLimitInclusive?: boolean;
    approvedOverride?: boolean;
  }): Record<string, unknown> {
    const tool = params.tools.find((t) => t.name === params.toolName);
    if (!tool) {
      throw new GuardrailError(
        "unknown_tool",
        `Blocked call to non-existent World tool "${params.toolName}"`,
      );
    }

    const schema =
      tool.inputSchema && typeof tool.inputSchema === "object"
        ? (tool.inputSchema as {
            properties?: Record<string, Record<string, unknown>>;
            required?: string[];
            additionalProperties?: boolean;
          })
        : {};
    const props = schema.properties ?? {};
    const required = Array.isArray(schema.required) ? schema.required : [];

    // Strip disallowed keys when additionalProperties === false
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(params.args)) {
      if (v === undefined) continue;
      if (schema.additionalProperties === false && !(k in props)) {
        continue;
      }
      clean[k] = v;
    }

    // Normalize common schema constraints (channel leading '#', integer amounts, string maxLength, status enums)
    if (typeof clean.channel === "string") {
      clean.channel = clean.channel.trim().replace(/^#/, "");
    }
    for (const [k, propDef] of Object.entries(props)) {
      if (!(k in clean)) continue;
      const val = clean[k];
      if (propDef.type === "integer" && typeof val === "number" && !Number.isInteger(val)) {
        clean[k] = Math.round(val);
      }
      if (
        propDef.type === "string" &&
        typeof val === "string" &&
        typeof propDef.maxLength === "number" &&
        val.length > propDef.maxLength
      ) {
        clean[k] = val.slice(0, propDef.maxLength);
      }
      if (Array.isArray(propDef.enum) && propDef.enum.length > 0 && !propDef.enum.includes(clean[k])) {
        if (k === "status" && typeof clean[k] === "string") {
          const s = (clean[k] as string).toLowerCase();
          const fallback =
            /with_person|escalat|waiting|pend|review|hold/.test(s)
              ? propDef.enum.find((e) => e === "pending" || e === "open")
              : /solv|clos|done|resolv/.test(s)
                ? propDef.enum.find((e) => e === "solved" || e === "closed")
                : undefined;
          if (fallback !== undefined) {
            clean[k] = fallback;
            continue;
          }
        }
        throw new GuardrailError(
          "schema_validation_failed",
          `Tool "${params.toolName}" field "${k}" value "${String(clean[k])}" not in enum [${propDef.enum.join(", ")}]`,
        );
      }
    }

    // Require idempotency_key whenever schema supports it
    if ("idempotency_key" in props) {
      if (
        typeof clean.idempotency_key !== "string" ||
        clean.idempotency_key.trim().length === 0
      ) {
        throw new GuardrailError(
          "missing_idempotency_key",
          `Mutating tool "${params.toolName}" requires a non-empty idempotency_key`,
        );
      }
    }

    // Check required fields
    for (const reqKey of required) {
      const val = clean[reqKey];
      if (val === undefined || val === null || val === "") {
        throw new GuardrailError(
          "schema_validation_failed",
          `Tool "${params.toolName}" is missing required field "${reqKey}"`,
        );
      }
    }

    // Enforce approval threshold on monetary payout tools
    if (
      PAYOUT_TOOL_RE.test(params.toolName) &&
      !params.approvedOverride &&
      typeof params.approvalLimitCents === "number" &&
      params.approvalLimitCents >= 0
    ) {
      const amount =
        typeof clean.amount === "number"
          ? clean.amount
          : typeof clean.amount_cents === "number"
            ? clean.amount_cents
            : undefined;
      const exceeds =
        amount !== undefined &&
        (params.approvalLimitInclusive
          ? amount >= params.approvalLimitCents
          : amount > params.approvalLimitCents);
      if (exceeds) {
        throw new GuardrailError(
          "approval_limit_exceeded",
          `Blocked ${params.toolName} amount=${amount} exceeding approval limit=${params.approvalLimitCents}${params.approvalLimitInclusive ? " (inclusive)" : ""}`,
        );
      }
    }

    return clean;
  }
}

