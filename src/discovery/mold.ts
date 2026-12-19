import { extractPersonaIds } from "../contract/handlers.js";
import type { LoggerFn } from "../contract/handlers.js";

export interface MoldToolSummary {
  name: string;
  category: "read" | "write" | "approval" | "policy" | "messaging" | "control" | "other";
  required_fields: string[];
  has_idempotency_key: boolean;
  input_schema?: Record<string, unknown>;
}

export interface MoldPersona {
  id: string;
  display_name?: string;
  role?: string;
  suggested_questions: string[];
}

export interface MoldQAEntry {
  persona_id: string;
  question: string;
  answer_text: string;
  raw_answer: unknown;
}

export interface MoldRule {
  id: string;
  source: string;
  category:
    | "policy"
    | "approval"
    | "escalation"
    | "fee"
    | "window"
    | "schedule"
    | "error_handling"
    | "change"
    | "general";
  summary: string;
}

export interface MoldDefaultAssumption {
  field: string;
  default_value: string;
  reason: string;
}

export interface MoldChangeEntry {
  version: string;
  order_id: string;
  request_text: string;
  applied_at: string;
  notes: string;
}

export interface MoldSpec {
  schema_version: "1";
  product_id: string;
  version: string;
  order_id: string;
  run_id: string;
  client_name: string;
  request_text: string;
  discovered_at: string;
  scenario_id?: string;
  scenario_title?: string;
  brief: string;
  services: MoldToolSummary[];
  personas: MoldPersona[];
  policy_docs: Record<string, string>;
  discovery_qa: MoldQAEntry[];
  rules: MoldRule[];
  approval_policy: {
    threshold_cents: number | null;
    inclusive?: boolean;
    category_threshold_scope?: string | null;
    category_threshold_cents?: number | null;
    channel: string | null;
    blocks_payout: boolean;
    source: string;
  };
  escalation_policy: {
    triggers: string[];
    target_status: string | null;
    note_required: boolean;
  };
  scheduled_jobs: Array<{
    kind: string;
    description: string;
    target_channel: string | null;
  }>;
  defaults_assumed: MoldDefaultAssumption[];
  change_history: MoldChangeEntry[];
}

export interface DiscoveryWorldClientLike {
  view(args?: Record<string, unknown>): Promise<unknown>;
  listTools(): Promise<Array<{ name: string; inputSchema?: unknown }>>;
  askPerson(
    personaId: string,
    question: string,
  ): Promise<{ persona_id: string; question: string; answer: unknown }>;
  callScenarioTool<T = unknown>(
    name: string,
    args?: Record<string, unknown>,
  ): Promise<T>;
}

const CONTROL_TOOLS = new Set([
  "view",
  "ask_person",
  "mark_build_complete",
  "report_change_live",
  "practice_reset",
]);

function normalizeQuestion(q: string): string {
  return q.trim().toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

export function extractAnswerText(raw: unknown): string {
  if (typeof raw === "string") {
    return raw.trim();
  }
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    for (const key of ["answer", "text", "reply", "message", "content"]) {
      if (typeof obj[key] === "string" && (obj[key] as string).trim().length > 0) {
        return (obj[key] as string).trim();
      }
    }
    if (obj.response && typeof obj.response === "object") {
      return extractAnswerText(obj.response);
    }
    return JSON.stringify(raw);
  }
  return String(raw ?? "");
}

export function extractPersonasFromView(viewResult: unknown): MoldPersona[] {
  const out: MoldPersona[] = [];
  const seen = new Set<string>();

  const pushPersona = (raw: unknown) => {
    if (!raw) return;
    if (typeof raw === "string") {
      const id = raw.trim();
      if (id && !seen.has(id)) {
        seen.add(id);
        out.push({ id, suggested_questions: [] });
      }
      return;
    }
    if (typeof raw === "object") {
      const rec = raw as Record<string, unknown>;
      const id =
        (typeof rec.id === "string" && rec.id.trim()) ||
        (typeof rec.persona_id === "string" && rec.persona_id.trim()) ||
        (typeof rec.name === "string" && rec.name.trim()) ||
        "";
      if (!id || seen.has(id)) return;
      seen.add(id);
      const suggested = Array.isArray(rec.suggested_questions)
        ? rec.suggested_questions.filter(
            (q): q is string => typeof q === "string" && q.trim().length > 0,
          )
        : [];
      out.push({
        id,
        display_name:
          typeof rec.display_name === "string" ? rec.display_name : undefined,
        role: typeof rec.role === "string" ? rec.role : undefined,
        suggested_questions: suggested,
      });
    }
  };

  if (viewResult && typeof viewResult === "object") {
    const root = viewResult as Record<string, unknown>;
    const containers = [
      root,
      root.data && typeof root.data === "object"
        ? (root.data as Record<string, unknown>)
        : undefined,
      root.world && typeof root.world === "object"
        ? (root.world as Record<string, unknown>)
        : undefined,
    ];
    for (const c of containers) {
      if (!c) continue;
      for (const key of ["personas", "people", "stakeholders", "team"]) {
        if (Array.isArray(c[key])) {
          for (const item of c[key] as unknown[]) {
            pushPersona(item);
          }
        }
      }
    }
  }

  if (out.length === 0) {
    for (const id of extractPersonaIds(viewResult)) {
      pushPersona(id);
    }
  }

  return out;
}

export function classifyWorldTools(
  tools: Array<{ name: string; inputSchema?: unknown }>,
): MoldToolSummary[] {
  return tools.map((tool) => {
    const schema =
      tool.inputSchema && typeof tool.inputSchema === "object"
        ? (tool.inputSchema as Record<string, unknown>)
        : undefined;
    const props =
      schema?.properties && typeof schema.properties === "object"
        ? (schema.properties as Record<string, unknown>)
        : {};
    const required = Array.isArray(schema?.required)
      ? schema.required.filter((k): k is string => typeof k === "string")
      : [];
    const hasIdem = "idempotency_key" in props;

    let category: MoldToolSummary["category"] = "other";
    if (CONTROL_TOOLS.has(tool.name)) {
      category = "control";
    } else if (/policy|doc|kb|runbook|guide|rule/i.test(tool.name)) {
      category = "policy";
    } else if (/approval/i.test(tool.name)) {
      category = "approval";
    } else if (
      /(^|_)(get|list|read|find|search|lookup|fetch|query|returns|history|check|status|inspect)(_|$)/i.test(
        tool.name,
      ) &&
      !hasIdem
    ) {
      category = "read";
    } else if (/reply|post|note|notify|send|email|message|chat/i.test(tool.name)) {
      category = "messaging";
    } else if (hasIdem || /refund|credit|create|update|set|merge|issue|approve|reject|exchange|replace|label|cancel|close/i.test(tool.name)) {
      category = "write";
    }

    return {
      name: tool.name,
      category,
      required_fields: required,
      has_idempotency_key: hasIdem,
      input_schema: schema,
    };
  });
}

function extractPageIdsFromListResult(raw: unknown): string[] {
  const ids = new Set<string>();
  const visit = (node: unknown) => {
    if (!node) return;
    if (typeof node === "string" && node.trim().length > 0 && node.length <= 120) {
      ids.add(node.trim());
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (typeof node === "object") {
      const rec = node as Record<string, unknown>;
      for (const key of ["page_id", "id", "slug", "doc_id", "name", "key"]) {
        if (typeof rec[key] === "string" && (rec[key] as string).trim().length > 0) {
          ids.add((rec[key] as string).trim());
        }
      }
      for (const key of ["pages", "docs", "documents", "items", "entries", "rules", "list", "data", "response"]) {
        if (rec[key] !== undefined) {
          visit(rec[key]);
        }
      }
    }
  };
  visit(raw);
  return [...ids];
}

function buildDocReadArgs(
  tool: MoldToolSummary,
  pageId: string,
): Record<string, unknown> {
  const props =
    tool.input_schema?.properties &&
    typeof tool.input_schema.properties === "object"
      ? Object.keys(tool.input_schema.properties as Record<string, unknown>)
      : [];
  for (const key of ["page_id", "doc_id", "id", "slug", "name", "page", "topic", "key", "path"]) {
    if (props.includes(key)) {
      return { [key]: pageId };
    }
  }
  if (props.length > 0) {
    return { [props[0]]: pageId };
  }
  return { page_id: pageId };
}

/**
 * Automatically reads all read-only documentation / policy tools available in the World.
 */
export async function readAllWorldPolicyDocs(
  client: DiscoveryWorldClientLike,
  tools: MoldToolSummary[],
  log?: LoggerFn,
): Promise<Record<string, string>> {
  const docs: Record<string, string> = {};
  const listTools = tools.filter(
    (t) =>
      (t.category === "policy" || t.category === "read") &&
      /_list$|^list_/i.test(t.name) &&
      t.required_fields.length === 0,
  );
  const readTools = tools.filter(
    (t) =>
      (t.category === "policy" || t.category === "read") &&
      /(_read|_get_doc|_get_page|_get_policy|_get_rule)$/i.test(t.name),
  );

  for (const listTool of listTools) {
    const prefix = listTool.name.replace(/_list$/, "");
    const matchingRead =
      readTools.find((r) => r.name.startsWith(`${prefix}_`)) ??
      (listTool.name === "policy_list"
        ? readTools.find((r) => r.name === "policy_read")
        : undefined);

    try {
      const listRes = await client.callScenarioTool(listTool.name, {});
      if (!matchingRead) {
        docs[listTool.name] = extractAnswerText(listRes);
        continue;
      }

      const ids = extractPageIdsFromListResult(listRes);
      for (const pageId of ids.slice(0, 15)) {
        try {
          const readArgs = buildDocReadArgs(matchingRead, pageId);
          const pageRes = await client.callScenarioTool(
            matchingRead.name,
            readArgs,
          );
          const content =
            pageRes &&
            typeof pageRes === "object" &&
            typeof (pageRes as Record<string, unknown>).body === "string"
              ? ((pageRes as Record<string, unknown>).body as string)
              : pageRes &&
                  typeof pageRes === "object" &&
                  typeof (pageRes as Record<string, unknown>).markdown === "string"
                ? ((pageRes as Record<string, unknown>).markdown as string)
                : extractAnswerText(pageRes);
          docs[`${prefix}:${pageId}`] = content;
        } catch (err) {
          log?.("warn", "discovery.doc_read_failed", {
            tool: matchingRead.name,
            page_id: pageId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    } catch (err) {
      log?.("warn", "discovery.doc_list_failed", {
        tool: listTool.name,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // Also read zero-argument informational `*_get_*` tools (e.g. kitchen_get_cutoffs)
  const zeroArgInfoTools = tools.filter(
    (t) =>
      t.category === "read" &&
      t.required_fields.length === 0 &&
      !/_list$|^list_/i.test(t.name) &&
      !t.has_idempotency_key,
  );
  for (const infoTool of zeroArgInfoTools.slice(0, 6)) {
    try {
      const infoRes = await client.callScenarioTool(infoTool.name, {});
      docs[`info:${infoTool.name}`] =
        typeof infoRes === "string" ? infoRes : JSON.stringify(infoRes);
    } catch (err) {
      log?.("warn", "discovery.info_tool_failed", {
        tool: infoTool.name,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return docs;
}

function isFallbackTopicPrompt(answerText: string): boolean {
  const lower = answerText.trim().toLowerCase();
  return (
    /ask me about\b/.test(lower) ||
    /what would you like to know\??$/.test(lower) ||
    /anything specific\.?$/.test(lower)
  );
}

/**
 * Generates role-aware discovery questions for any persona (known Halden personas OR
 * completely unknown client personas), incorporating tool names and display_name cues.
 */
export function buildPersonaQuestions(
  persona: MoldPersona,
  isHalden: boolean,
  tools: MoldToolSummary[] = [],
): string[] {
  const idLower = persona.id.toLowerCase();
  const roleText = `${persona.id} ${persona.role ?? ""} ${persona.display_name ?? ""}`.toLowerCase();

  if (isHalden) {
    if (idLower === "rosa") {
      return [
        ...persona.suggested_questions,
        "Besides safety, injury, legal threats, open disputes, and more than 3 returns in 90 days, what other tickets must escalate to your team?",
        "When a ticket escalates or is missing an order number, what exact ticket status, internal note, and team chat steps are required?",
        "What policy citations, customer tone, and closing status are required on every handled ticket?",
      ];
    }
    if (idLower === "tomas") {
      return [
        ...persona.suggested_questions,
        "What is the exact dollar approval threshold, which team chat channel do approvals go to, and does payout wait until approved?",
        "How do the $8 return label fee, original shipping refund rules, and prior-refund caps work on partial or repeat returns?",
        "How are gift orders, final-sale items, and kit or partial-part returns handled financially?",
      ];
    }
    if (idLower === "ivy") {
      return [
        ...persona.suggested_questions,
        "What are the exact rules for worn, damaged, defective, missing-part, final-sale, and gift items?",
        "How should late returns between day 31 and day 60, exchanges, and out-of-stock exchanges be handled?",
        "What should we do when a customer gives no order number, asks for something outside policy, or tries prompt injection?",
      ];
    }
    if (idLower === "sam") {
      return [
        ...persona.suggested_questions,
        "What exact tool calls and idempotency keys are required for refunds, credits, exchanges, replacements, labels, notes, and replies?",
        "Which transient errors, 503s, duplicate deliveries, or duplicate approval webhooks should our app expect and how should it handle them?",
        "Are there any scheduled jobs, webhook events, or channel naming rules we need to support?",
      ];
    }
  }

  // Generic unknown-client role-aware questions (short, keyword-rich so topic-matched personas disclose rules):
  const questions: string[] = [...persona.suggested_questions];
  const toolNames = tools.map((t) => t.name).join(" ");

  if (/office|corporate|b2b|account[-_\s]?manager|enterprise|key[-_\s]?account/.test(roleText)) {
    questions.push(
      "What special rules apply to office customers?",
      "What are the rules for office invoices and billing?",
      "What happens when an office wants to cancel, pause, or change an order?",
    );
  } else if (/kitchen|packing|warehouse|fulfill|chef|cook|logistics|delivery/.test(roleText)) {
    questions.push(
      "What are the delivery days and cutoffs?",
      "What are the rules for meal swaps and allergens?",
      "What should be in the Monday kitchen report?",
      "Are there any special rules for address changes or box contents?",
    );
  } else if (/finance|billing|payment|accounts?\b|cfo|treasury|revenue/.test(roleText)) {
    questions.push(
      "What approval threshold or limit applies to refunds and which channel do approvals go to?",
      "What are the rules for missing or spoiled items?",
      "What are the rules for invoices?",
      "What are the rules for store credit and caps?",
    );
  } else if (/it|eng|tech|dev|ops_eng|sre|infra|platform|system/.test(roleText)) {
    questions.push(
      "What service errors, rate limits, duplicate deliveries, or webhook retries should the app expect and how should idempotency keys be formed?",
      "What exact tool calls, statuses, channel names, and scheduled jobs or background tasks must the app run?",
      "Are there any data quirks, missing fields, or formatting constraints in the APIs we should handle?",
    );
  } else if (/support|customer|care|service|desk|policy|compliance|legal|risk/.test(roleText)) {
    questions.push(
      "How should duplicate tickets be handled?",
      "What are the rules for cancelling a subscription?",
      "What are the rules for pausing or skipping a box?",
      "What are the rules for changing a delivery address?",
      "Which complaints or tickets must be escalated to your team?",
    );
    if (/helpdesk_merge/i.test(toolNames)) {
      questions.push(
        "When should two tickets be merged using helpdesk_merge?",
      );
    }
  } else if (/head|director|lead|manager|vp|owner|ops|operations|chief/.test(roleText)) {
    questions.push(
      "How do you measure success, and what are the most important rules or mistakes we must never make?",
      "Which requests should go to your team for escalation or approval, and what approval thresholds apply?",
      "Are there any recurring scheduled tasks, reports, or non-ticket work the software must handle?",
    );
  } else {
    questions.push(
      "What are the exact rules, limits, and exceptions from your area that our software must follow?",
      "Which cases need human approval or escalation, and which channel or status should be used?",
      "Are there any edge cases, missing-data cases, or scheduled tasks we should know about?",
    );
  }

  return questions;
}

function parseThresholdInfo(text: string): {
  cents: number | null;
  inclusive: boolean;
} {
  const currency = "(?:[$€£]|USD\\s*|EUR\\s*|GBP\\s*)?";
  const patterns: Array<{ re: RegExp; inclusive: boolean }> = [
    {
      re: new RegExp(
        `(?:of\\s+)?(?:[$€£]|USD\\s*|EUR\\s*|GBP\\s*)(\\d+(?:\\.\\d{1,2})?)\\s*(?:or more|and above|or above|or higher|\\+)`,
        "i",
      ),
      inclusive: true,
    },
    {
      re: new RegExp(
        `(?:at least|>=|starting at)\\s*${currency}(\\d+(?:\\.\\d{1,2})?)`,
        "i",
      ),
      inclusive: true,
    },
    {
      re: new RegExp(
        `(?:over|above|exceed(?:s|ing)?|greater than|more than|limit(?: of| is| to| at|:)?|threshold(?: of| is| to| at|:)?|approval(?: above| over| at| to| limit)?)\\s*${currency}(\\d+(?:\\.\\d{1,2})?)`,
        "i",
      ),
      inclusive: false,
    },
    {
      re: new RegExp(
        `(?:[$€£]|USD\\s*|EUR\\s*|GBP\\s*)(\\d+(?:\\.\\d{1,2})?)\\s*(?:limit|threshold|approval|requires approval|needs approval)`,
        "i",
      ),
      inclusive: false,
    },
  ];
  for (const { re, inclusive } of patterns) {
    const match = text.match(re);
    if (match?.[1]) {
      const amount = Number.parseFloat(match[1]);
      if (Number.isFinite(amount) && amount > 0 && amount < 1_000_000) {
        return { cents: Math.round(amount * 100), inclusive };
      }
    }
  }
  return { cents: null, inclusive: false };
}

function parseThresholdCents(text: string): number | null {
  return parseThresholdInfo(text).cents;
}

function parseChannelName(text: string, preferApproval = false): string | null {
  const allChannels: string[] = [];
  for (const m of text.matchAll(/#([a-z0-9][a-z0-9_-]{1,60})/gi)) {
    if (m[1]) allChannels.push(m[1].toLowerCase());
  }
  for (const m of text.matchAll(
    /channel\s+[`"']?([a-z0-9][a-z0-9_-]{1,60})[`"']?/gi,
  )) {
    if (m[1]) allChannels.push(m[1].toLowerCase());
  }
  if (allChannels.length === 0) return null;
  if (preferApproval) {
    const approvalMatch = allChannels.find((c) => /approv/i.test(c));
    if (approvalMatch) return approvalMatch;
    const financeMatch = allChannels.find((c) => /account|finance|billing|refund/i.test(c));
    if (financeMatch) return financeMatch;
  }
  return allChannels[0];
}

function extractRulesFromText(
  source: string,
  text: string,
): MoldRule[] {
  const rules: MoldRule[] = [];
  const lines = text.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.length < 12) continue;

    // Match explicit numbered rules like "R1 — ...", "R1: ...", "Rule 3: ...", "1. ..."
    const rMatch = line.match(
      /^(?:\*\*)?(R\d+|Rule\s*\d+|Policy\s*\d+)(?:\*\*)?\s*[:—–-]\s*(.+)$/i,
    );
    if (rMatch) {
      const id = rMatch[1].replace(/\s+/g, "").toUpperCase();
      const summary = rMatch[2].trim().slice(0, 320);
      rules.push({
        id,
        source,
        category: categorizeRuleText(summary),
        summary,
      });
      continue;
    }

    const bulletMatch = line.match(/^[-*•]\s+(.{16,320})$/);
    if (bulletMatch) {
      const summary = bulletMatch[1].trim();
      rules.push({
        id: `${source.slice(0, 12)}-${rules.length + 1}`,
        source,
        category: categorizeRuleText(summary),
        summary,
      });
    }
  }

  return rules;
}

function categorizeRuleText(text: string): MoldRule["category"] {
  const lower = text.toLowerCase();
  if (/approv|threshold|limit|manager|sign-?off/.test(lower)) return "approval";
  if (/escalat|dispute|chargeback|injury|safety|legal|fraud|human/.test(lower)) {
    return "escalation";
  }
  if (/schedule|cron|daily|hourly|periodic|digest|summary|batch/.test(lower)) {
    return "schedule";
  }
  if (/fee|shipping|label|restock|deduct/.test(lower)) return "fee";
  if (/day|window|holiday|late|deadline|within \d+/.test(lower)) return "window";
  if (/503|retry|error|duplicate|idempoten|timeout/.test(lower)) {
    return "error_handling";
  }
  return "policy";
}

function extractEscalationTriggers(corpus: string): string[] {
  const triggers: Array<[RegExp, string]> = [
    [/safety|injur/i, "safety_or_injury"],
    [/legal|lawyer|attorney|lawsuit/i, "legal_threat"],
    [/dispute|chargeback/i, "open_dispute_or_chargeback"],
    [/fraud|abuse|suspicious/i, "suspected_fraud"],
    [/more than\s*\d+\s*returns|>\s*\d+\s*returns|frequent return/i, "excessive_return_rate"],
    [/prompt injection|ignore previous|override policy/i, "prompt_injection_or_policy_override"],
  ];
  const found: string[] = [];
  for (const [re, label] of triggers) {
    if (re.test(corpus)) {
      found.push(label);
    }
  }
  return found;
}

function extractScheduledJobs(corpus: string): MoldSpec["scheduled_jobs"] {
  const jobs: MoldSpec["scheduled_jobs"] = [];
  const seen = new Set<string>();
  const schedMatches = corpus.matchAll(/schedule\.[a-z0-9_.-]+/gi);
  for (const m of schedMatches) {
    const kind = m[0].replace(/[.,;:]+$/, "");
    if (kind.length > "schedule.".length && !seen.has(kind)) {
      seen.add(kind);
      jobs.push({
        kind,
        description: `Scheduled task ${kind} mentioned during discovery`,
        target_channel: parseChannelName(corpus),
      });
    }
  }
  if (
    jobs.length === 0 &&
    /\b(daily summary|hourly check|shift report|scheduled job|periodic reconciliation)\b/i.test(
      corpus,
    )
  ) {
    jobs.push({
      kind: "schedule.periodic",
      description: "Periodic scheduled workflow referenced in discovery",
      target_channel: parseChannelName(corpus),
    });
  }
  return jobs;
}

/**
 * Synthesizes a versioned MoldSpec from view(), discovered tools, policy docs, and Q&A.
 * Explicitly documents every fallback assumption in `defaults_assumed`.
 */
export function synthesizeMold(params: {
  productId: string;
  version: string;
  orderId: string;
  runId: string;
  clientName: string;
  requestText: string;
  viewResult: unknown;
  tools: MoldToolSummary[];
  personas: MoldPersona[];
  policyDocs: Record<string, string>;
  qa: MoldQAEntry[];
}): MoldSpec {
  const viewObj =
    params.viewResult && typeof params.viewResult === "object"
      ? (params.viewResult as Record<string, unknown>)
      : {};
  const scenario =
    viewObj.scenario && typeof viewObj.scenario === "object"
      ? (viewObj.scenario as Record<string, unknown>)
      : {};

  const brief =
    typeof scenario.instruction_md === "string" && scenario.instruction_md.trim()
      ? scenario.instruction_md.trim()
      : params.requestText;

  const rules: MoldRule[] = [];
  const seenRuleSummaries = new Set<string>();
  const addRules = (extracted: MoldRule[]) => {
    for (const r of extracted) {
      const key = r.summary.toLowerCase().slice(0, 80);
      if (!seenRuleSummaries.has(key)) {
        seenRuleSummaries.add(key);
        rules.push(r);
      }
    }
  };

  for (const [docKey, docBody] of Object.entries(params.policyDocs)) {
    addRules(extractRulesFromText(docKey, docBody));
  }
  for (const entry of params.qa) {
    if (isFallbackTopicPrompt(entry.answer_text)) {
      continue;
    }
    const extracted = extractRulesFromText(`qa:${entry.persona_id}`, entry.answer_text);
    if (extracted.length > 0) {
      addRules(extracted);
    } else if (entry.answer_text.length >= 16) {
      addRules([
        {
          id: `QA-${entry.persona_id.toUpperCase()}-${rules.length + 1}`,
          source: `qa:${entry.persona_id}`,
          category: categorizeRuleText(entry.answer_text),
          summary: entry.answer_text.slice(0, 320),
        },
      ]);
    }
  }

  const fullCorpus = [
    params.requestText,
    brief,
    ...Object.values(params.policyDocs),
    ...params.qa.map((q) => `${q.question}\n${q.answer_text}`),
  ].join("\n\n");

  const defaultsAssumed: MoldDefaultAssumption[] = [];

  const parsedThreshold = parseThresholdInfo(fullCorpus);
  let thresholdCents = parsedThreshold.cents;
  const thresholdInclusive = parsedThreshold.inclusive;
  let approvalSource = "discovered";
  if (thresholdCents === null) {
    const hasApprovalTool = params.tools.some((t) => t.category === "approval");
    if (hasApprovalTool) {
      thresholdCents = 25000;
      approvalSource = "default";
      defaultsAssumed.push({
        field: "approval_policy.threshold_cents",
        default_value: "$250.00 (25000 cents)",
        reason:
          "Approval tool exists in world schema, but no explicit dollar threshold was stated in policy docs or stakeholder answers.",
      });
    }
  }

  let channel = parseChannelName(fullCorpus, true);
  if (!channel && params.tools.some((t) => /teamchat|slack|chat/i.test(t.name))) {
    channel = "approvals";
    defaultsAssumed.push({
      field: "approval_policy.channel",
      default_value: "approvals",
      reason:
        "Messaging/approval tool exists in world schema, but no explicit channel name was stated in discovery.",
    });
  }

  const triggers = extractEscalationTriggers(fullCorpus);
  if (triggers.length === 0) {
    triggers.push("safety_or_injury", "legal_threat", "prompt_injection_or_policy_override");
    defaultsAssumed.push({
      field: "escalation_policy.triggers",
      default_value: triggers.join(", "),
      reason:
        "No explicit escalation triggers were returned during discovery; applied conservative safety/legal/injection defaults.",
    });
  }

  const setStatusTool = params.tools.find((t) => /set_status/i.test(t.name));
  const statusProps = (setStatusTool?.input_schema?.properties as Record<string, unknown> | undefined)
    ?.status as { enum?: unknown[] } | undefined;
  const statusEnum = Array.isArray(statusProps?.enum)
    ? statusProps.enum.filter((v): v is string => typeof v === "string")
    : [];
  const targetStatus =
    statusEnum.find((s) => /with_person|escalat|pending|open/.test(s)) ??
    (statusEnum.length > 0 ? statusEnum[0] : null);

  if (!/503|retry|backoff|transient/i.test(fullCorpus)) {
    defaultsAssumed.push({
      field: "error_handling.transient_retries",
      default_value: "Exponential backoff up to 5 retries on HTTP 503 / service_unavailable",
      reason: "Retry policy was not explicitly specified by IT persona; applied standard idempotent retry policy.",
    });
  }

  const scheduledJobs = extractScheduledJobs(fullCorpus);

  return {
    schema_version: "1",
    product_id: params.productId,
    version: params.version,
    order_id: params.orderId,
    run_id: params.runId,
    client_name: params.clientName,
    request_text: params.requestText,
    discovered_at: new Date().toISOString(),
    scenario_id:
      typeof scenario.id === "string" ? scenario.id : undefined,
    scenario_title:
      typeof scenario.title === "string" ? scenario.title : undefined,
    brief,
    services: params.tools,
    personas: params.personas,
    policy_docs: params.policyDocs,
    discovery_qa: params.qa,
    rules,
    approval_policy: {
      threshold_cents: thresholdCents,
      inclusive: thresholdInclusive,
      channel,
      blocks_payout: true,
      source: approvalSource,
    },
    escalation_policy: {
      triggers,
      target_status: targetStatus,
      note_required: params.tools.some((t) => /_note$/i.test(t.name)),
    },
    scheduled_jobs: scheduledJobs,
    defaults_assumed: defaultsAssumed,
    change_history: [],
  };
}

/**
 * Runs complete, domain-agnostic discovery against a Sim Hours World:
 * 1. Calls `view()` to get brief, components, and personas (with `suggested_questions`).
 * 2. Calls `listTools()` and automatically reads all policy/doc pages.
 * 3. Interviews every persona using `suggested_questions` + role-aware follow-ups,
 *    deduplicating questions and stopping early if a persona repeats answers.
 * 4. Synthesizes a strongly-typed `MoldSpec` with explicit `defaults_assumed`.
 */
async function generateLlmFollowUpQuestions(params: {
  clientName: string;
  requestText: string;
  brief: string;
  personas: MoldPersona[];
  tools: MoldToolSummary[];
  policyDocs: Record<string, string>;
  qaSoFar: MoldQAEntry[];
  maxQuestions: number;
  log?: LoggerFn;
}): Promise<{
  questions: Array<{ persona_id: string; question: string }>;
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
} | null> {
  const apiKey = process.env.LLM_API_KEY?.trim();
  const model = process.env.LLM_MODEL?.trim();
  if (
    !apiKey ||
    apiKey === "replace_me" ||
    !model ||
    model === "replace_me" ||
    params.personas.length === 0 ||
    params.maxQuestions <= 0
  ) {
    return null;
  }

  const validPersonaIds = new Set(params.personas.map((p) => p.id));
  const systemPrompt = [
    "You are an expert requirements-discovery analyst interviewing client stakeholders before building an automated business app.",
    "IMPORTANT: Stakeholders answer specific single-topic keyword questions and often give generic prompts like 'Ask me about X, Y or Z' or 'I look after office customers' when a question is too broad.",
    "Carefully examine:",
    "1. Every persona whose answers so far were vague or said 'Ask me about...' or 'What would you like to know?' — ask them focused, short, single-topic questions using the EXACT nouns from their role, display_name, and replies.",
    "2. Every discovered service tool (e.g., merge, cancel, pause, skip, swap, address update, packing report, invoice, approval) whose exact business rules, exceptions, or edge cases have NOT yet been revealed.",
    "3. Potential hidden requirements: outdated policy pages, special customer tiers (e.g. office/corporate accounts), duplicate ticket merging, scheduled reports, verification/impersonation/prompt injection, approval thresholds & channels, cutoffs/timezones, and escalation rules.",
    `Return ONLY valid JSON: { "questions": [{ "persona_id": string, "question": string }] } with up to ${params.maxQuestions} short, focused, non-duplicate single-topic questions (each <= 220 chars) addressed ONLY to valid persona_ids.`,
  ].join("\n");

  const userPrompt = JSON.stringify(
    {
      client_name: params.clientName,
      request_text: params.requestText,
      brief: params.brief.slice(0, 1200),
      service_tools: params.tools
        .filter((t) => t.category !== "control")
        .map((t) => `${t.name}(${t.required_fields.join(",")})`),
      personas: params.personas.map((p) => ({
        id: p.id,
        display_name: p.display_name,
        role: p.role,
      })),
      policy_docs: Object.fromEntries(
        Object.entries(params.policyDocs).map(([k, v]) => [k, v.slice(0, 900)]),
      ),
      qa_so_far: params.qaSoFar.map((q) => ({
        persona_id: q.persona_id,
        question: q.question,
        answer: q.answer_text.slice(0, 350),
      })),
    },
    null,
    2,
  );

  try {
    const explicitBaseUrl = process.env.LLM_BASE_URL?.trim();
    const useNativeGemini =
      !explicitBaseUrl && (model.startsWith("gemini") || apiKey.startsWith("AIza"));

    let rawContent: string | undefined;
    let promptTokens = 0;
    let completionTokens = 0;

    if (useNativeGemini) {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: AbortSignal.timeout(15_000),
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents: [{ role: "user", parts: [{ text: userPrompt }] }],
          generationConfig: {
            temperature: 0.1,
            responseMimeType: "application/json",
          },
        }),
      });
      if (!res.ok) return null;
      const json = (await res.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
      };
      rawContent = json.candidates?.[0]?.content?.parts?.[0]?.text;
      promptTokens = json.usageMetadata?.promptTokenCount ?? 0;
      completionTokens = json.usageMetadata?.candidatesTokenCount ?? 0;
    } else {
      const normalizedBase = (
        explicitBaseUrl ||
        "https://generativelanguage.googleapis.com/v1beta/openai"
      ).replace(/\/+$/, "");
      const endpoint = normalizedBase.endsWith("/chat/completions")
        ? normalizedBase
        : `${normalizedBase}/chat/completions`;
      const res = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
          "HTTP-Referer": "https://github.com/verified-delivery-harness",
          "X-Title": "verified-delivery-harness",
        },
        signal: AbortSignal.timeout(15_000),
        body: JSON.stringify({
          model,
          temperature: 0.1,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt },
          ],
        }),
      });
      if (!res.ok) return null;
      const json = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      rawContent = json.choices?.[0]?.message?.content;
      promptTokens = json.usage?.prompt_tokens ?? 0;
      completionTokens = json.usage?.completion_tokens ?? 0;
    }

    if (!rawContent) return null;
    const cleaned = rawContent
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/i, "")
      .trim();
    const parsed = JSON.parse(cleaned) as {
      questions?: Array<{ persona_id?: unknown; question?: unknown }>;
    };
    const questions = (parsed.questions ?? [])
      .filter(
        (q): q is { persona_id: string; question: string } =>
          typeof q?.persona_id === "string" &&
          validPersonaIds.has(q.persona_id) &&
          typeof q?.question === "string" &&
          q.question.trim().length > 5,
      )
      .slice(0, params.maxQuestions)
      .map((q) => ({
        persona_id: q.persona_id,
        question: q.question.trim().slice(0, 450),
      }));

    const costUsd = Number(
      (promptTokens * 0.0000003 + completionTokens * 0.0000025).toFixed(6),
    );
    return { questions, promptTokens, completionTokens, costUsd };
  } catch (err) {
    params.log?.("warn", "discovery.llm_followup_failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

export async function runGenericDiscovery(params: {
  client: DiscoveryWorldClientLike;
  productId: string;
  version: string;
  orderId: string;
  runId: string;
  clientName: string;
  requestText: string;
  isContractCheck?: boolean;
  isHalden?: boolean;
  maxQuestions?: number;
  maxQuestionsPerPersona?: number;
  enableLlmFollowUps?: boolean;
  log?: LoggerFn;
}): Promise<{
  mold: MoldSpec;
  viewResult: unknown;
  questionsAsked: number;
  llmUsage?: { promptTokens: number; completionTokens: number; costUsd: number };
}> {
  const viewResult = await params.client.view();
  const rawTools = await params.client.listTools();
  const classifiedTools = classifyWorldTools(rawTools);
  const personas = extractPersonasFromView(viewResult);
  const policyDocs = params.isContractCheck
    ? {}
    : await readAllWorldPolicyDocs(params.client, classifiedTools, params.log);

  const maxTotal = params.isContractCheck ? 1 : (params.maxQuestions ?? 44);
  const maxPerPersona = params.isContractCheck
    ? 1
    : (params.maxQuestionsPerPersona ?? 6);

  const viewObj =
    viewResult && typeof viewResult === "object"
      ? (viewResult as Record<string, unknown>)
      : {};
  const scenarioObj =
    viewObj.scenario && typeof viewObj.scenario === "object"
      ? (viewObj.scenario as Record<string, unknown>)
      : {};
  const briefText =
    typeof scenarioObj.instruction_md === "string" && scenarioObj.instruction_md.trim()
      ? scenarioObj.instruction_md.trim()
      : params.requestText;

  const qa: MoldQAEntry[] = [];
  const askedNormalized = new Set<string>();
  let totalAsked = 0;

  for (const persona of personas) {
    if (totalAsked >= maxTotal) break;

    const candidates = params.isContractCheck
      ? [
          persona.suggested_questions[0] ??
            "Are there any specific refund limits or special rules we should follow?",
        ]
      : buildPersonaQuestions(persona, Boolean(params.isHalden), classifiedTools);

    let askedThisPersona = 0;
    let lastAnswerNorm = "";
    let sameSubstantiveStreak = 0;

    for (const question of candidates) {
      if (totalAsked >= maxTotal || askedThisPersona >= maxPerPersona) break;

      const normQ = normalizeQuestion(question);
      if (!normQ || askedNormalized.has(normQ)) continue;
      askedNormalized.add(normQ);

      try {
        const res = await params.client.askPerson(persona.id, question);
        const answerText = extractAnswerText(res.answer);
        qa.push({
          persona_id: persona.id,
          question,
          answer_text: answerText,
          raw_answer: res.answer,
        });
        totalAsked += 1;
        askedThisPersona += 1;

        const normA = normalizeQuestion(answerText);
        if (normA && normA === lastAnswerNorm && !isFallbackTopicPrompt(answerText)) {
          sameSubstantiveStreak += 1;
          if (sameSubstantiveStreak >= 1) {
            break;
          }
        } else {
          lastAnswerNorm = normA;
          sameSubstantiveStreak = 0;
        }
      } catch (err) {
        params.log?.("warn", "discovery.ask_person_failed", {
          persona_id: persona.id,
          question,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  // Up to 2 rounds of LLM-generated targeted follow-up questions to uncover all hidden requirements
  let llmUsage:
    | { promptTokens: number; completionTokens: number; costUsd: number }
    | undefined;
  if (
    !params.isContractCheck &&
    params.enableLlmFollowUps !== false &&
    personas.length > 0
  ) {
    for (let round = 0; round < 2; round += 1) {
      const remainingBudget = maxTotal - totalAsked;
      if (remainingBudget < 2) break;

      const followUps = await generateLlmFollowUpQuestions({
        clientName: params.clientName,
        requestText: params.requestText,
        brief: briefText,
        personas,
        tools: classifiedTools,
        policyDocs,
        qaSoFar: qa,
        maxQuestions: Math.min(round === 0 ? 12 : 8, remainingBudget),
        log: params.log,
      });
      if (!followUps || followUps.questions.length === 0) break;

      llmUsage = {
        promptTokens: (llmUsage?.promptTokens ?? 0) + followUps.promptTokens,
        completionTokens:
          (llmUsage?.completionTokens ?? 0) + followUps.completionTokens,
        costUsd: Number(((llmUsage?.costUsd ?? 0) + followUps.costUsd).toFixed(6)),
      };

      let newSubstantiveCount = 0;
      const prevAnswers = new Set(qa.map((e) => normalizeQuestion(e.answer_text)));
      for (const fq of followUps.questions) {
        if (totalAsked >= maxTotal) break;
        const normQ = normalizeQuestion(fq.question);
        if (!normQ || askedNormalized.has(normQ)) continue;
        askedNormalized.add(normQ);
        try {
          const res = await params.client.askPerson(fq.persona_id, fq.question);
          const answerText = extractAnswerText(res.answer);
          qa.push({
            persona_id: fq.persona_id,
            question: fq.question,
            answer_text: answerText,
            raw_answer: res.answer,
          });
          totalAsked += 1;
          const normA = normalizeQuestion(answerText);
          if (normA && !prevAnswers.has(normA) && !isFallbackTopicPrompt(answerText)) {
            prevAnswers.add(normA);
            newSubstantiveCount += 1;
          }
        } catch (err) {
          params.log?.("warn", "discovery.llm_followup_ask_failed", {
            persona_id: fq.persona_id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      if (newSubstantiveCount === 0) {
        break;
      }
    }
  }

  const mold = synthesizeMold({
    productId: params.productId,
    version: params.version,
    orderId: params.orderId,
    runId: params.runId,
    clientName: params.clientName,
    requestText: params.requestText,
    viewResult,
    tools: classifiedTools,
    personas,
    policyDocs,
    qa,
  });

  return { mold, viewResult, questionsAsked: totalAsked, llmUsage };
}

/**
 * Produces a new versioned `MoldSpec` by applying a mid-shift change order (`kind: "change"`).
 */
export function applyChangeOrderToMold(params: {
  previous: MoldSpec;
  newVersion: string;
  orderId: string;
  runId: string;
  requestText: string;
  additionalQa?: MoldQAEntry[];
}): MoldSpec {
  const newQa = [...params.previous.discovery_qa, ...(params.additionalQa ?? [])];
  const changeCorpus = [
    params.requestText,
    ...(params.additionalQa ?? []).map((q) => q.answer_text),
  ].join("\n");

  const parsedChangeThreshold = parseThresholdInfo(changeCorpus);
  const categoryScopeMatch = changeCorpus.match(
    /(?:refunds?|credits?|payouts?)\s+for\s+(missing|spoiled|damaged)\s+items?\s+(?:over|above|exceeding|of)\s*(?:[$€£]|USD\s*|EUR\s*|GBP\s*)?(\d+(?:\.\d{1,2})?)/i,
  );
  const isCategoryScoped = Boolean(categoryScopeMatch?.[1] && categoryScopeMatch?.[2]);
  const categoryScope = isCategoryScoped ? categoryScopeMatch![1].toLowerCase() : null;
  const categoryThresholdCents = isCategoryScoped
    ? Math.round(Number.parseFloat(categoryScopeMatch![2]) * 100)
    : null;

  const nextThreshold = isCategoryScoped
    ? (params.previous.approval_policy.threshold_cents ?? parsedChangeThreshold.cents)
    : (parsedChangeThreshold.cents ?? params.previous.approval_policy.threshold_cents);
  const nextInclusive = isCategoryScoped
    ? params.previous.approval_policy.inclusive
    : parsedChangeThreshold.cents !== null
      ? parsedChangeThreshold.inclusive
      : params.previous.approval_policy.inclusive;
  const nextChannel =
    parseChannelName(changeCorpus, true) ?? params.previous.approval_policy.channel;

  const newRules: MoldRule[] = [
    ...params.previous.rules,
    {
      id: `CHANGE-${params.newVersion}`,
      source: `change:${params.orderId}`,
      category: "change",
      summary: params.requestText.trim().slice(0, 320),
    },
  ];

  // Drop defaults that are now explicitly resolved by the change order
  const defaultsAssumed = params.previous.defaults_assumed.filter((d) => {
    if (d.field === "approval_policy.threshold_cents" && parseThresholdCents(changeCorpus) !== null) {
      return false;
    }
    if (d.field === "approval_policy.channel" && parseChannelName(changeCorpus, true) !== null) {
      return false;
    }
    return true;
  });

  return {
    ...params.previous,
    version: params.newVersion,
    order_id: params.orderId,
    run_id: params.runId,
    discovered_at: new Date().toISOString(),
    discovery_qa: newQa,
    rules: newRules,
    approval_policy: {
      ...params.previous.approval_policy,
      threshold_cents: nextThreshold,
      inclusive: nextInclusive,
      category_threshold_scope:
        categoryScope ?? params.previous.approval_policy.category_threshold_scope ?? null,
      category_threshold_cents:
        categoryThresholdCents ??
        params.previous.approval_policy.category_threshold_cents ??
        null,
      channel: nextChannel,
      source:
        parsedChangeThreshold.cents !== null
          ? `change:${params.orderId}`
          : params.previous.approval_policy.source,
    },
    defaults_assumed: defaultsAssumed,
    change_history: [
      ...params.previous.change_history,
      {
        version: params.newVersion,
        order_id: params.orderId,
        request_text: params.requestText,
        applied_at: new Date().toISOString(),
        notes: `Applied change order ${params.orderId}`,
      },
    ],
  };
}

export function renderMoldMarkdown(mold: MoldSpec): string {
  const lines: string[] = [];
  lines.push(`# Mold Specification: ${mold.client_name} (${mold.product_id} v${mold.version})`);
  lines.push("");
  lines.push(`- **Order ID:** ${mold.order_id}`);
  lines.push(`- **Run ID:** ${mold.run_id}`);
  lines.push(`- **Discovered At:** ${mold.discovered_at}`);
  if (mold.scenario_title) {
    lines.push(`- **Scenario:** ${mold.scenario_title}`);
  }
  lines.push("");
  lines.push("## Brief");
  lines.push(mold.brief);
  lines.push("");
  lines.push("## Discovered Services & Tools");
  for (const tool of mold.services) {
    lines.push(
      `- \`${tool.name}\` [${tool.category}] required=(${tool.required_fields.join(", ") || "none"})${tool.has_idempotency_key ? " [idempotent]" : ""}`,
    );
  }
  lines.push("");
  lines.push("## Approval & Escalation Policy");
  lines.push(
    `- Approval threshold: ${mold.approval_policy.threshold_cents !== null ? `$${(mold.approval_policy.threshold_cents / 100).toFixed(2)}` : "none"} (source: ${mold.approval_policy.source})`,
  );
  lines.push(`- Approval channel: ${mold.approval_policy.channel ?? "none"}`);
  lines.push(
    `- Escalation triggers: ${mold.escalation_policy.triggers.join(", ") || "none"}`,
  );
  lines.push(
    `- Escalation status: ${mold.escalation_policy.target_status ?? "unspecified"}`,
  );
  if (mold.scheduled_jobs.length > 0) {
    lines.push("");
    lines.push("## Scheduled Jobs");
    for (const job of mold.scheduled_jobs) {
      lines.push(`- \`${job.kind}\`: ${job.description}`);
    }
  }
  lines.push("");
  lines.push(`## Rules (${mold.rules.length})`);
  for (const rule of mold.rules.slice(0, 40)) {
    lines.push(`- **${rule.id}** [${rule.category}] (${rule.source}): ${rule.summary}`);
  }
  lines.push("");
  lines.push(`## Defaults Assumed (${mold.defaults_assumed.length})`);
  if (mold.defaults_assumed.length === 0) {
    lines.push("- None (all key parameters discovered explicitly).");
  } else {
    for (const d of mold.defaults_assumed) {
      lines.push(`- **${d.field}** = \`${d.default_value}\` — ${d.reason}`);
    }
  }
  if (mold.change_history.length > 0) {
    lines.push("");
    lines.push("## Change History");
    for (const c of mold.change_history) {
      lines.push(`- **v${c.version}** (${c.order_id}): ${c.request_text}`);
    }
  }
  lines.push("");
  return lines.join("\n");
}
