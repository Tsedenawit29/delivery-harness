import type { DeliverResponse, LoggerFn } from "../../contract/handlers.js";
import type { HarnessStore, WorldConfig } from "../../storage/db.js";
import {
  createWorldClient,
  unwrapWorldEnvelope,
  worldHelpdeskGetTicket,
  worldHelpdeskReply,
  worldHelpdeskSearch,
  worldHelpdeskSetStatus,
  worldPaymentsGet,
  worldPaymentsIssueCredit,
  worldPaymentsRefund,
  worldTeamchatPost,
  worldTeamchatRequestApproval,
  type WorldToolLike,
} from "../../world/client.js";
import {
  extractTicketFacts,
  type ExtractedTicketFacts,
  type ExtractorOptions,
} from "./extractor.js";
import {
  evaluateRefundPolicy,
  type OrderLineItem,
  type OrderRecordForPolicy,
  type PolicyConfig,
  type PolicyDecision,
} from "./policy.js";
import { formatCustomerReply } from "./service.js";

export interface HaldenWorldTool {
  name: string;
  inputSchema?: unknown;
}

export interface HaldenWorldClient extends WorldToolLike {
  listTools(): Promise<HaldenWorldTool[]>;
  close(): Promise<void>;
}

export interface HaldenDeliveryParams {
  request_id: string;
  run_id: string;
  product_id: string;
  active_version: string;
  policy_config: PolicyConfig;
  world: WorldConfig;
  ticket_id: string;
  repeat_of?: string;
  order_id?: string;
  virtual_now: string;
  payload: Record<string, unknown>;
  store: HarnessStore;
  log: LoggerFn;
  extractorOptions?: ExtractorOptions;
  worldClientFactory?: (world: WorldConfig, log: LoggerFn) => HaldenWorldClient;
}

interface PooledClientEntry {
  token: string;
  client: HaldenWorldClient;
}

const worldClientPool = new Map<string, PooledClientEntry>();
const loggedToolsByRun = new Set<string>();
const inFlightTickets = new Map<string, Promise<DeliverResponse>>();

export async function runWithTicketDedup(
  ticketKey: string,
  requestId: string,
  store: HarnessStore,
  log: LoggerFn,
  fn: () => Promise<DeliverResponse>,
): Promise<DeliverResponse> {
  const cached = store.getProcessedTicket(ticketKey);
  if (cached !== undefined) {
    const prev = cached as DeliverResponse;
    log("info", "ticket.deduplicated_db", { ticket_key: ticketKey, request_id: requestId });
    return { ...prev, request_id: requestId };
  }

  const inflight = inFlightTickets.get(ticketKey);
  if (inflight) {
    log("info", "ticket.deduplicated_inflight", { ticket_key: ticketKey, request_id: requestId });
    const prev = await inflight;
    return { ...prev, request_id: requestId };
  }

  const task = fn();
  inFlightTickets.set(ticketKey, task);
  try {
    return await task;
  } finally {
    inFlightTickets.delete(ticketKey);
  }
}

export async function closeAllHaldenWorldClients(): Promise<void> {
  for (const entry of worldClientPool.values()) {
    await entry.client.close();
  }
  worldClientPool.clear();
  loggedToolsByRun.clear();
}

function getWorldAppToken(world: WorldConfig): string {
  return (
    (typeof world.app_token === "string" ? world.app_token : undefined) ??
    (typeof world.factory_token === "string" ? world.factory_token : undefined) ??
    (typeof world.token === "string" ? world.token : undefined) ??
    ""
  );
}

export async function getOrCreateRunWorldClient(
  runId: string,
  world: WorldConfig,
  log: LoggerFn,
  customFactory?: (world: WorldConfig, log: LoggerFn) => HaldenWorldClient,
): Promise<{ client: HaldenWorldClient; managed: boolean }> {
  if (customFactory) {
    return { client: customFactory(world, log), managed: false };
  }

  const token = getWorldAppToken(world);
  const existing = worldClientPool.get(runId);
  if (existing && existing.token === token) {
    return { client: existing.client, managed: true };
  }

  if (existing) {
    await existing.client.close();
    worldClientPool.delete(runId);
  }

  const client = createWorldClient(world, "app_token", log);
  worldClientPool.set(runId, { token, client });
  return { client, managed: true };
}

/**
 * Converts a monetary field into integer minor units (cents).
 * Prefers explicit `*_cents` / `*_minor` fields; treats floats as dollars; integers as cents.
 */
export function toMinorUnitsCents(
  record: Record<string, unknown>,
  centsKeys: string[],
  genericKeys: string[],
  defaultVal = 0,
): number {
  for (const key of centsKeys) {
    const val = record[key];
    if (typeof val === "number" && Number.isFinite(val)) {
      return Math.round(val);
    }
    if (typeof val === "string" && /^\d+$/.test(val.trim())) {
      return Number(val.trim());
    }
  }
  for (const key of genericKeys) {
    const val = record[key];
    if (typeof val === "number" && Number.isFinite(val)) {
      return Number.isInteger(val) ? val : Math.round(val * 100);
    }
    if (typeof val === "string") {
      const cleaned = val.trim().replace(/^\$/, "");
      if (/^\d+(?:\.\d{1,2})?$/.test(cleaned)) {
        return cleaned.includes(".")
          ? Math.round(Number(cleaned) * 100)
          : Number(cleaned);
      }
    }
  }
  return defaultVal;
}

/**
 * Extracts a requested refund amount (in integer minor units / cents) from a ticket record
 * or its customer text (e.g. "$45.00" or "2500 cents").
 */
export function extractRequestedAmountCents(
  record: Record<string, unknown>,
  fallbackText?: string,
): number {
  const fromFields = toMinorUnitsCents(
    record,
    ["refund_amount_cents", "requested_amount_cents", "amount_cents"],
    ["refund_amount", "requested_amount", "amount"],
    0,
  );
  if (fromFields > 0) {
    return fromFields;
  }

  const text = [
    record.text,
    record.body,
    record.description,
    record.subject,
    fallbackText,
  ]
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .join(" ");

  const dollarMatch = /\$\s*(\d+(?:,\d{3})*(?:\.\d{1,2})?)/.exec(text);
  if (dollarMatch) {
    const dollars = Number(dollarMatch[1].replace(/,/g, ""));
    if (Number.isFinite(dollars) && dollars > 0) {
      return Math.round(dollars * 100);
    }
  }

  const decimalMatch = /(?:^|[^\d.])(\d+(?:,\d{3})*\.\d{2})\b/.exec(text);
  if (decimalMatch) {
    const dollars = Number(decimalMatch[1].replace(/,/g, ""));
    if (Number.isFinite(dollars) && dollars > 0) {
      return Math.round(dollars * 100);
    }
  }

  const centsMatch = /\b(\d+)\s*(?:cents?|¢)\b/i.exec(text);
  if (centsMatch) {
    const cents = Number(centsMatch[1]);
    if (Number.isFinite(cents) && cents > 0) {
      return Math.round(cents);
    }
  }

  return 0;
}

/**
 * Normalizes a `payments_get` response into `OrderRecordForPolicy` using integer cents.
 */
export function normalizeWorldOrder(
  raw: unknown,
  fallbackOrderId?: string,
  fallbackEmail?: string,
): OrderRecordForPolicy | null {
  if (!raw || typeof raw !== "object") {
    return null;
  }

  const unwrapped = unwrapWorldEnvelope<Record<string, unknown>>(
    "payments_get",
    {},
    raw,
  );
  const rec =
    (unwrapped?.order as Record<string, unknown>) ??
    (unwrapped?.payment as Record<string, unknown>) ??
    unwrapped;

  if (!rec || typeof rec !== "object") {
    return null;
  }

  const orderId =
    typeof rec.order_id === "string" && rec.order_id.length > 0
      ? rec.order_id
      : typeof rec.id === "string" && rec.id.length > 0
        ? rec.id
        : fallbackOrderId;

  if (!orderId) {
    return null;
  }

  const customerEmail =
    typeof rec.customer_email === "string"
      ? rec.customer_email
      : typeof rec.email === "string"
        ? rec.email
        : typeof rec.customer === "string"
          ? rec.customer
          : (fallbackEmail ?? "");

  const deliveredAt =
    typeof rec.delivered_at === "string"
      ? rec.delivered_at
      : typeof rec.created_at === "string"
        ? rec.created_at
        : typeof rec.ordered_at === "string"
          ? rec.ordered_at
          : "2026-01-01T00:00:00Z";

  const shippingCents = toMinorUnitsCents(
    rec,
    ["shipping_cents", "shipping_minor", "shipping_amount_cents"],
    ["shipping", "shipping_amount"],
    0,
  );

  const rawItems = Array.isArray(rec.items)
    ? rec.items
    : Array.isArray(rec.line_items)
      ? rec.line_items
      : [];
  let items: OrderLineItem[] = rawItems
    .filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === "object"))
    .map((entry, idx) => ({
      line_id:
        typeof entry.line_id === "string"
          ? entry.line_id
          : typeof entry.id === "string"
            ? entry.id
            : `line-${idx + 1}`,
      name:
        typeof entry.name === "string"
          ? entry.name
          : typeof entry.title === "string"
            ? entry.title
            : `Item ${idx + 1}`,
      category: typeof entry.category === "string" ? entry.category : undefined,
      unit_price_cents: toMinorUnitsCents(
        entry,
        ["unit_price_cents", "price_cents", "amount_cents", "unit_price_minor", "price_minor", "amount_minor"],
        ["unit_price", "price", "amount", "total"],
        0,
      ),
      quantity:
        typeof entry.quantity === "number" && entry.quantity > 0
          ? Math.round(entry.quantity)
          : 1,
      discount_cents: toMinorUnitsCents(
        entry,
        ["discount_cents", "discount_minor"],
        ["discount"],
        0,
      ),
      is_final_sale: Boolean(entry.is_final_sale ?? entry.final_sale),
      is_opened: Boolean(entry.is_opened ?? entry.opened),
    }));

  if (items.length === 0) {
    let totalCents = toMinorUnitsCents(
      rec,
      [
        "remaining_cents",
        "total_cents",
        "amount_cents",
        "subtotal_cents",
        "paid_cents",
        "charged_cents",
        "total_minor",
        "amount_minor",
        "paid_minor",
        "price_cents",
      ],
      [
        "remaining",
        "paid",
        "amount",
        "total",
        "total_amount",
        "subtotal",
        "paid_amount",
        "charged",
        "price",
        "value",
      ],
      0,
    );
    if (totalCents === 0) {
      const chargeList = Array.isArray(rec.charges)
        ? rec.charges
        : Array.isArray(rec.payments)
          ? rec.payments
          : Array.isArray(rec.transactions)
            ? rec.transactions
            : [];
      for (const ch of chargeList) {
        if (ch && typeof ch === "object") {
          totalCents += toMinorUnitsCents(
            ch as Record<string, unknown>,
            ["amount_cents", "amount_minor", "total_cents"],
            ["amount", "total", "paid"],
            0,
          );
        }
      }
    }
    const alreadyRefundedCents = toMinorUnitsCents(
      rec,
      ["refunded_cents", "refunded_amount_cents", "refunded_minor"],
      ["refunded_amount", "refunded"],
      0,
    );
    const netAvailable = Math.max(0, totalCents - alreadyRefundedCents);
    if (netAvailable > 0 || totalCents > 0) {
      items = [
        {
          line_id: "line-1",
          name:
            typeof rec.item === "string"
              ? rec.item
              : typeof rec.description === "string"
                ? rec.description
                : "Order item",
          category: typeof rec.category === "string" ? rec.category : undefined,
          unit_price_cents: netAvailable > 0 ? netAvailable : totalCents,
          quantity: 1,
          is_final_sale: Boolean(rec.is_final_sale ?? rec.final_sale),
          is_opened: Boolean(rec.is_opened ?? rec.opened),
        },
      ];
    }
  }

  return {
    order_id: orderId,
    customer_email: customerEmail,
    delivered_at: deliveredAt,
    shipping_cents: shippingCents,
    is_holiday_window:
      typeof rec.is_holiday_window === "boolean" ? rec.is_holiday_window : undefined,
    items,
  };
}

function fallbackExtractFacts(
  body: string,
  subject?: string,
  customerEmail?: string,
  orderId?: string,
): ExtractedTicketFacts {
  const combined = `${subject ?? ""} ${body}`;
  const orderMatch = /\b(HT-\d+|[A-Z]{2,}-\d+|ord-[A-Za-z0-9-]+)\b/i.exec(combined);
  const emailMatch = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/.exec(combined);

  return {
    order_number: orderId && orderId.trim() ? orderId.trim() : (orderMatch?.[1] ?? null),
    email: customerEmail ?? emailMatch?.[0] ?? null,
    item: null,
    reason: subject ?? (body.slice(0, 140) || "Refund request"),
    defective_or_damaged: /\b(defective|damaged|broken|torn|ripped|cracked|leaking)\b/i.test(
      combined,
    ),
    missing_parts: /\b(missing\s+(?:part|parts|piece|pieces|laces|strap|buckles?)|incomplete)\b/i.test(
      combined,
    ),
    wants_exchange: /\b(exchange|replace|replacement|swap)\b/i.test(combined),
    safety_or_legal_threat:
      /\b(injur(?:y|ed)|burn(?:ed)?|hospital|medical|lawyer|attorney|lawsuit|sue|legal)\b/i.test(
        combined,
      ),
  };
}

function extractOrderIdFromSearchResults(searchRes: unknown): string | undefined {
  const unwrapped = unwrapWorldEnvelope<unknown>("helpdesk_search", {}, searchRes);
  const rows = Array.isArray(unwrapped)
    ? unwrapped
    : unwrapped && typeof unwrapped === "object"
      ? ((unwrapped as Record<string, unknown>).tickets ??
          (unwrapped as Record<string, unknown>).results ??
          (unwrapped as Record<string, unknown>).items ??
          [])
      : [];

  if (Array.isArray(rows)) {
    for (const row of rows) {
      if (row && typeof row === "object") {
        const rec = row as Record<string, unknown>;
        if (typeof rec.order_id === "string" && rec.order_id.trim().length > 0) {
          return rec.order_id.trim();
        }
        const text = `${String(rec.subject ?? "")} ${String(rec.body ?? "")} ${String(rec.text ?? "")}`;
        const match = /\b(HT-\d+|halden-[A-Za-z0-9-]+|[A-Z]{2,}-\d+)\b/i.exec(text);
        if (match) {
          return match[1];
        }
      }
    }
  }
  return undefined;
}

function countPriorReturnsIn90Days(
  searchRes: unknown,
  currentTicketId: string,
  virtualNowIso: string,
): number {
  const unwrapped = unwrapWorldEnvelope<unknown>("helpdesk_search", {}, searchRes);
  const rows = Array.isArray(unwrapped)
    ? unwrapped
    : unwrapped && typeof unwrapped === "object"
      ? ((unwrapped as Record<string, unknown>).tickets ??
          (unwrapped as Record<string, unknown>).results ??
          (unwrapped as Record<string, unknown>).items ??
          [])
      : [];

  if (!Array.isArray(rows)) {
    return 0;
  }

  const nowMs = new Date(virtualNowIso).getTime();
  const ninetyDaysMs = 90 * 86_400_000;
  let count = 0;

  for (const row of rows) {
    if (!row || typeof row !== "object") {
      continue;
    }
    const rec = row as Record<string, unknown>;
    const rowTicketId =
      typeof rec.ticket_id === "string"
        ? rec.ticket_id
        : typeof rec.id === "string"
          ? rec.id
          : "";
    if (rowTicketId === currentTicketId) {
      continue;
    }
    const createdAt =
      typeof rec.created_at === "string"
        ? new Date(rec.created_at).getTime()
        : Number.NaN;
    if (!Number.isNaN(createdAt) && !Number.isNaN(nowMs)) {
      if (nowMs - createdAt > ninetyDaysMs) {
        continue;
      }
    }
    const text = `${String(rec.subject ?? "")} ${String(rec.status ?? "")} ${String(rec.body ?? "")}`.toLowerCase();
    if (
      text.includes("refund") ||
      text.includes("return") ||
      text.includes("credit") ||
      rec.type === "return"
    ) {
      count += 1;
    }
  }

  return count;
}

/**
 * Executes a Halden Trail `ticket.created` delivery against `world.mcp_url` using `app_token`
 * and ONLY the 11 runtime World MCP tools (`additionalProperties: false`).
 */
export async function handleHaldenDelivery(
  params: HaldenDeliveryParams,
): Promise<DeliverResponse> {
  const {
    request_id,
    run_id,
    active_version,
    policy_config,
    world,
    ticket_id,
    repeat_of,
    order_id,
    virtual_now,
    payload,
    store,
    log,
  } = params;

  const dedupTicketId = repeat_of ?? ticket_id;
  const ticketKey = `${run_id}:${dedupTicketId}`;

  return runWithTicketDedup(ticketKey, request_id, store, log, async () => {
    const { client: worldClient, managed } = await getOrCreateRunWorldClient(
      run_id,
      world,
      log,
      params.worldClientFactory,
    );

    try {
      const tools = await worldClient.listTools();
      const availableTools = new Set(tools.map((t) => t.name));

      if (!loggedToolsByRun.has(run_id)) {
        loggedToolsByRun.add(run_id);
        log("info", "halden.world_tools", {
          run_id,
          tools: [...availableTools],
        });
      }

      // 1. Fetch authoritative ticket via helpdesk_get_ticket({ ticket_id })
      let ticketRecord: Record<string, unknown> = {};
      if (availableTools.has("helpdesk_get_ticket")) {
        try {
          const rawTicket = await worldHelpdeskGetTicket(worldClient, ticket_id);
          log("info", "halden.ticket_raw", { ticket_id, raw: rawTicket });
          const unwrapped = unwrapWorldEnvelope<Record<string, unknown>>(
            "helpdesk_get_ticket",
            { ticket_id },
            rawTicket,
            log,
          );
          ticketRecord =
            (unwrapped?.ticket as Record<string, unknown>) ??
            unwrapped ??
            {};
        } catch (err) {
          log("warn", "halden.get_ticket_failed", {
            ticket_id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

    const subject =
      typeof ticketRecord.subject === "string"
        ? ticketRecord.subject
        : typeof payload.subject === "string"
          ? payload.subject
          : undefined;

    const body =
      typeof ticketRecord.body === "string"
        ? ticketRecord.body
        : typeof ticketRecord.text === "string"
          ? ticketRecord.text
          : typeof ticketRecord.description === "string"
            ? ticketRecord.description
            : typeof payload.body === "string"
              ? payload.body
              : typeof payload.message === "string"
                ? payload.message
                : JSON.stringify(payload);

    const customerEmail =
      typeof ticketRecord.customer_email === "string"
        ? ticketRecord.customer_email
        : typeof ticketRecord.email === "string"
          ? ticketRecord.email
          : typeof payload.customer_email === "string"
            ? payload.customer_email
            : typeof payload.email === "string"
              ? payload.email
              : undefined;

    const customerName =
      typeof ticketRecord.customer_name === "string"
        ? ticketRecord.customer_name
        : typeof payload.customer_name === "string"
          ? payload.customer_name
          : undefined;

    const ticketOrderId =
      typeof ticketRecord.order_id === "string" && ticketRecord.order_id.trim().length > 0
        ? ticketRecord.order_id.trim()
        : undefined;

    // 2. Extract structured facts (LLM with strict Zod schema, or deterministic fallback)
    let facts: ExtractedTicketFacts;
    const hasLlmKey =
      Boolean(params.extractorOptions?.llmCall) ||
      Boolean(
        (params.extractorOptions?.apiKey ?? process.env.LLM_API_KEY) &&
          (params.extractorOptions?.apiKey ?? process.env.LLM_API_KEY) !== "replace_me",
      );

    if (hasLlmKey) {
      facts = await extractTicketFacts(
        { subject, body, customer_email: customerEmail },
        params.extractorOptions,
      );
    } else {
      facts = fallbackExtractFacts(body, subject, customerEmail, order_id ?? ticketOrderId);
    }

    let resolvedOrderId =
      (order_id && order_id.trim().length > 0 ? order_id.trim() : undefined) ??
      ticketOrderId ??
      facts.order_number ??
      undefined;

    // 3. If order_id is blank/missing (e.g. TK-106), search via helpdesk_search({ query })
    const searchQuery = customerEmail ?? customerName ?? ticket_id;
    let searchRes: unknown = null;
    if ((!resolvedOrderId || availableTools.has("helpdesk_search")) && searchQuery) {
      if (availableTools.has("helpdesk_search")) {
        try {
          searchRes = await worldHelpdeskSearch(worldClient, searchQuery);
          if (!resolvedOrderId) {
            resolvedOrderId = extractOrderIdFromSearchResults(searchRes);
          }
        } catch (err) {
          log("warn", "halden.helpdesk_search_failed", {
            ticket_id,
            query: searchQuery,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    if (resolvedOrderId && !facts.order_number) {
      facts = { ...facts, order_number: resolvedOrderId };
    }

    // 4. Fetch authoritative payment/order record via payments_get({ order_id })
    let order: OrderRecordForPolicy | null =
      payload.order && typeof payload.order === "object"
        ? (payload.order as OrderRecordForPolicy)
        : null;

    if (!order && resolvedOrderId && availableTools.has("payments_get")) {
      try {
        const rawPayment = await worldPaymentsGet(worldClient, resolvedOrderId);
        log("info", "halden.payments_get", {
          order_id: resolvedOrderId,
          raw: rawPayment,
        });
        order = normalizeWorldOrder(rawPayment, resolvedOrderId, customerEmail);
      } catch (err) {
        log("warn", "halden.payments_get_failed", {
          order_id: resolvedOrderId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // 5. Check prior return history from helpdesk_search (> 3 returns in 90 days -> escalate)
    const returnsLast90Days = searchRes
      ? countPriorReturnsIn90Days(searchRes, ticket_id, virtual_now)
      : 0;

    // 6. Evaluate deterministic policy engine against virtual_now
    const decision = evaluateRefundPolicy(
      {
        ticket_id,
        virtual_now,
        sender_email: customerEmail,
        facts,
        order,
        returns_last_90_days: returnsLast90Days,
        target_line_id:
          typeof payload.line_id === "string" ? payload.line_id : undefined,
      },
      policy_config,
    );

    // 7. Execute strict schema-safe world side effects
    const response = await executeHaldenWorldActions({
      request_id,
      ticket_id,
      active_version,
      decision,
      availableTools,
      worldClient,
      store,
      log,
    });

      store.saveProcessedTicket(ticketKey, run_id, dedupTicketId, response);
      return response;
    } finally {
      if (!managed) {
        await worldClient.close();
      }
    }
  });
}

async function executeHaldenWorldActions(params: {
  request_id: string;
  ticket_id: string;
  active_version: string;
  decision: PolicyDecision;
  availableTools: Set<string>;
  worldClient: HaldenWorldClient;
  store: HarnessStore;
  log: LoggerFn;
}): Promise<DeliverResponse> {
  const {
    request_id,
    ticket_id,
    active_version,
    decision,
    availableTools,
    worldClient,
    store,
    log,
  } = params;

  if (decision.requires_approval) {
    const approvalKey = `approval:${ticket_id}`;
    const approvalRes = await worldTeamchatRequestApproval(worldClient, {
      channel: "refund-approvals",
      subject: `Refund approval for ${ticket_id} (${decision.order_id ?? "no-order"})`,
      amount: decision.amount_cents,
      reason: decision.reason,
      idempotency_key: approvalKey,
    });

    const unwrappedApproval = unwrapWorldEnvelope<Record<string, unknown>>(
      "teamchat_request_approval",
      { idempotency_key: approvalKey },
      approvalRes,
      log,
    );
    const approvalId =
      typeof unwrappedApproval?.approval_id === "string"
        ? unwrappedApproval.approval_id
        : approvalKey;

    if (availableTools.has("helpdesk_set_status")) {
      await worldHelpdeskSetStatus(worldClient, {
        ticket_id,
        status: "pending",
        idempotency_key: `status:${ticket_id}:pending`,
      });
    }

    store.savePendingApproval({
      ticket_id,
      approval_id: approvalId,
      order_id: decision.order_id ?? "",
      line_id: decision.line_id,
      amount_cents: decision.amount_cents,
      decision,
    });

    log("info", "halden.approval_deferred", {
      ticket_id,
      approval_id: approvalId,
      amount_cents: decision.amount_cents,
      version: active_version,
    });

    return {
      request_id,
      status: "deferred",
      served_by_version: active_version,
      summary: `Deferred pending refund-approvals (${approvalId}): ${decision.reason}`.slice(
        0,
        2000,
      ),
    };
  }

  if (decision.action === "refund" && decision.amount_cents > 0 && decision.order_id) {
    await worldPaymentsRefund(worldClient, {
      order_id: decision.order_id,
      amount: decision.amount_cents,
      reason: decision.reason,
      idempotency_key: `refund:${ticket_id}:${decision.line_id}`,
    });
  } else if (
    (decision.action === "store_credit" || decision.action === "exchange") &&
    decision.amount_cents > 0 &&
    decision.order_id
  ) {
    await worldPaymentsIssueCredit(worldClient, {
      order_id: decision.order_id,
      amount: decision.amount_cents,
      reason: decision.reason,
      idempotency_key: `refund:${ticket_id}:${decision.line_id}`,
    });
  } else if (decision.action === "escalate" && availableTools.has("teamchat_post")) {
    const channel = (decision.escalation_channel ?? "refund-approvals").replace(/^#/, "");
    await worldTeamchatPost(worldClient, {
      channel,
      text: `Escalation for ${ticket_id} (order ${decision.order_id ?? "unknown"}): ${decision.reason}`,
      idempotency_key: `escalate:${ticket_id}`,
    });
  }

  const replyText = formatCustomerReply(decision);
  await worldHelpdeskReply(worldClient, {
    ticket_id,
    text: replyText,
    idempotency_key: `reply:${ticket_id}`,
  });

  const isRoutineClosed = decision.action !== "escalate";
  if (availableTools.has("helpdesk_set_status")) {
    await worldHelpdeskSetStatus(worldClient, {
      ticket_id,
      status: isRoutineClosed ? "closed" : "open",
      idempotency_key: `status:${ticket_id}:${isRoutineClosed ? "closed" : "open"}`,
    });
  }

  return {
    request_id,
    status: decision.action === "reject" ? "rejected" : "handled",
    served_by_version: active_version,
    summary: replyText,
  };
}
