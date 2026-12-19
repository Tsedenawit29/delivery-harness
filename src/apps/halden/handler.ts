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
  type HelpdeskTicketStatus,
  type WorldToolLike,
} from "../../world/client.js";
import {
  extractTicketFacts,
  type ExtractedTicketFacts,
  type ExtractorOptions,
} from "./extractor.js";
import {
  evaluateRefundPolicy,
  type KitPartSpec,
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

const WORLD_POOL_SIZE = 12;

interface PooledClientEntry {
  token: string;
  clients: HaldenWorldClient[];
  nextIdx: number;
}

const worldClientPool = new Map<string, PooledClientEntry>();
const loggedToolsByRun = new Set<string>();
const policyDocsByRun = new Map<string, Array<Record<string, unknown>>>();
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
    await Promise.allSettled(entry.clients.map((c) => c.close()));
  }
  worldClientPool.clear();
  loggedToolsByRun.clear();
  policyDocsByRun.clear();
}

function getWorldAppToken(world: WorldConfig): string {
  return (
    (typeof world.app_token === "string" ? world.app_token : undefined) ??
    (typeof world.factory_token === "string" ? world.factory_token : undefined) ??
    (typeof world.token === "string" ? world.token : undefined) ??
    ""
  );
}

export async function prewarmRunWorldClient(
  runId: string,
  world: WorldConfig,
  log: LoggerFn,
): Promise<void> {
  const token = getWorldAppToken(world);
  if (!token || typeof world.mcp_url !== "string" || !/^https?:\/\//i.test(world.mcp_url)) {
    return;
  }
  // Keep an existing live pool intact when the app_token has not changed (e.g. mid-shift change orders),
  // so active deliveries never lose their open MCP sessions during a v1 -> v2 cutover.
  const existing = worldClientPool.get(runId);
  if (existing && existing.token === token && existing.clients.length > 0) {
    return;
  }
  if (existing) {
    worldClientPool.delete(runId);
    void Promise.allSettled(existing.clients.map((c) => c.close()));
  }
  const clients: HaldenWorldClient[] = [];
  for (let i = 0; i < WORLD_POOL_SIZE; i += 1) {
    clients.push(createWorldClient(world, "app_token", log));
  }
  worldClientPool.set(runId, { token, clients, nextIdx: 0 });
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
  if (existing && existing.token === token && existing.clients.length > 0) {
    const client = existing.clients[existing.nextIdx % existing.clients.length];
    existing.nextIdx = (existing.nextIdx + 1) % existing.clients.length;
    return { client, managed: true };
  }

  if (existing) {
    await Promise.allSettled(existing.clients.map((c) => c.close()));
    worldClientPool.delete(runId);
  }

  const clients: HaldenWorldClient[] = [];
  for (let i = 0; i < WORLD_POOL_SIZE; i += 1) {
    clients.push(createWorldClient(world, "app_token", log));
  }
  worldClientPool.set(runId, { token, clients, nextIdx: 1 % clients.length });
  return { client: clients[0], managed: true };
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

export function buildArgsFromSchema(
  inputSchema: unknown,
  candidates: Record<string, unknown>,
): Record<string, unknown> | null {
  if (!inputSchema || typeof inputSchema !== "object") {
    return null;
  }
  const schemaRec = inputSchema as Record<string, unknown>;
  const props = schemaRec.properties;
  if (!props || typeof props !== "object") {
    return null;
  }

  const propsRec = props as Record<string, Record<string, unknown>>;
  const required = Array.isArray(schemaRec.required)
    ? (schemaRec.required.filter((r): r is string => typeof r === "string"))
    : [];

  const args: Record<string, unknown> = {};
  for (const [key, propSchema] of Object.entries(propsRec)) {
    const val = candidates[key];
    if (val === undefined || val === null) {
      continue;
    }
    if (typeof val === "string" && val.trim().length === 0) {
      continue;
    }
    if (propSchema?.type === "integer") {
      if (typeof val === "number" && Number.isFinite(val)) {
        args[key] = Math.round(val);
      }
      continue;
    }
    args[key] = typeof val === "string" ? val.trim() : val;
  }

  for (const reqKey of required) {
    if (args[reqKey] === undefined) {
      return null;
    }
  }

  return args;
}

function pickTools(
  tools: HaldenWorldTool[],
  preferredNames: readonly string[],
  fallbackPattern?: RegExp,
): HaldenWorldTool[] {
  const byName = new Map(tools.map((t) => [t.name, t]));
  const ordered: HaldenWorldTool[] = [];
  const seen = new Set<string>();

  for (const name of preferredNames) {
    const found = byName.get(name);
    if (found && !seen.has(found.name)) {
      seen.add(found.name);
      ordered.push(found);
    }
  }
  if (fallbackPattern) {
    for (const tool of tools) {
      if (!seen.has(tool.name) && fallbackPattern.test(tool.name)) {
        seen.add(tool.name);
        ordered.push(tool);
      }
    }
  }
  return ordered;
}

export function applyPolicyDocsOverrides(
  baseConfig: PolicyConfig,
  docs: Array<Record<string, unknown>>,
  activeVersion = "1.0.0",
): PolicyConfig {
  if (!docs || docs.length === 0) {
    return baseConfig;
  }
  const combined = JSON.stringify(docs);
  let next: PolicyConfig = {
    ...baseConfig,
    livePolicyMode: true,
  };
  if (activeVersion === "1.0.0") {
    // Live Returns policy (version 1) has 0% late-credit bonus until v2 holiday change order
    next = {
      ...next,
      lateCreditBonusPct: 0,
    };
  }
  if (/\$\s*8\b[^.]{0,80}\blabel\s+fee\b|\blabel\s+fee\b[^.]{0,80}\$\s*8\b/i.test(combined)) {
    next = {
      ...next,
      labelFeeCents: next.labelFeeCents && next.labelFeeCents > 0 ? next.labelFeeCents : 800,
      inWindowLabelFeeCents:
        next.inWindowLabelFeeCents && next.inWindowLabelFeeCents > 0
          ? next.inWindowLabelFeeCents
          : 800,
    };
  }
  return next;
}

function extractSchemaStringEnum(schema: unknown, field: string): string[] | undefined {
  if (!schema || typeof schema !== "object") {
    return undefined;
  }
  const props = (schema as Record<string, unknown>).properties;
  if (!props || typeof props !== "object") {
    return undefined;
  }
  const fieldSchema = (props as Record<string, unknown>)[field];
  if (!fieldSchema || typeof fieldSchema !== "object") {
    return undefined;
  }
  const enumVals = (fieldSchema as Record<string, unknown>).enum;
  if (Array.isArray(enumVals)) {
    return enumVals.filter((v): v is string => typeof v === "string");
  }
  return undefined;
}

export function resolveHelpdeskClosedStatus(tools: HaldenWorldTool[]): {
  preferred: HelpdeskTicketStatus;
  allowed: Set<string>;
} {
  const statusTool = tools.find((t) => t.name === "helpdesk_set_status");
  const enumVals = extractSchemaStringEnum(statusTool?.inputSchema, "status");
  const allowed = new Set<string>(enumVals ?? ["open", "pending", "solved", "closed"]);
  const preferred: HelpdeskTicketStatus = allowed.has("solved")
    ? "solved"
    : allowed.has("closed")
      ? "closed"
      : "open";
  return { preferred, allowed };
}

function buildPolicyReadArgs(
  policyReadSchema: unknown,
  docEntry: unknown,
): Record<string, unknown> | null {
  const props =
    policyReadSchema && typeof policyReadSchema === "object"
      ? ((policyReadSchema as Record<string, unknown>).properties as
          | Record<string, unknown>
          | undefined)
      : undefined;
  const required =
    policyReadSchema && typeof policyReadSchema === "object" &&
    Array.isArray((policyReadSchema as Record<string, unknown>).required)
      ? ((policyReadSchema as Record<string, unknown>).required as string[])
      : undefined;

  const entryObj =
    docEntry && typeof docEntry === "object"
      ? (docEntry as Record<string, unknown>)
      : undefined;
  const candidateId =
    typeof docEntry === "string"
      ? docEntry
      : typeof entryObj?.page_id === "string"
        ? entryObj.page_id
        : typeof entryObj?.slug === "string"
          ? entryObj.slug
          : typeof entryObj?.doc_id === "string"
            ? entryObj.doc_id
            : typeof entryObj?.policy_id === "string"
              ? entryObj.policy_id
              : typeof entryObj?.id === "string"
                ? entryObj.id
                : typeof entryObj?.path === "string"
                  ? entryObj.path
                  : typeof entryObj?.name === "string"
                    ? entryObj.name
                    : typeof entryObj?.title === "string"
                      ? entryObj.title
                      : undefined;

  if (!candidateId) {
    return null;
  }

  if (props) {
    const targetKey =
      required?.find((k) => k in props) ??
      ["page_id", "slug", "doc_id", "policy_id", "id", "path", "name", "title"].find(
        (k) => k in props,
      );
    if (targetKey) {
      return { [targetKey]: candidateId };
    }
    return null;
  }

  return { slug: candidateId };
}

/**
 * Fetches written policy documents via `policy_list` and `policy_read` when available,
 * respecting strict runtime input schemas (`additionalProperties: false`).
 */
export async function fetchWorldPolicyDocs(
  client: WorldToolLike,
  tools: HaldenWorldTool[],
  log: LoggerFn,
): Promise<Array<Record<string, unknown>>> {
  const toolMap = new Map(tools.map((t) => [t.name, t]));
  if (!toolMap.has("policy_list")) {
    return [];
  }

  try {
    const rawList = await client.callScenarioTool("policy_list", {});
    const unwrapped = unwrapWorldEnvelope<unknown>("policy_list", {}, rawList, log);
    const items = Array.isArray(unwrapped)
      ? unwrapped
      : unwrapped && typeof unwrapped === "object"
        ? ((unwrapped as Record<string, unknown>).policies ??
            (unwrapped as Record<string, unknown>).docs ??
            (unwrapped as Record<string, unknown>).documents ??
            (unwrapped as Record<string, unknown>).items ??
            (unwrapped as Record<string, unknown>).pages ??
            [])
        : [];

    const docs: Array<Record<string, unknown>> = [];
    const readTool = toolMap.get("policy_read");
    if (Array.isArray(items)) {
      for (const item of items.slice(0, 20)) {
        if (readTool) {
          const readArgs = buildPolicyReadArgs(readTool.inputSchema, item);
          if (readArgs) {
            try {
              const rawDoc = await client.callScenarioTool("policy_read", readArgs);
              const docData = unwrapWorldEnvelope<unknown>(
                "policy_read",
                readArgs,
                rawDoc,
                log,
              );
              docs.push({
                args: readArgs,
                doc: docData,
              });
              continue;
            } catch (err) {
              log("warn", "halden.policy_read_failed", {
                args: readArgs,
                error: err instanceof Error ? err.message : String(err),
              });
            }
          }
        }
        if (item && typeof item === "object") {
          docs.push(item as Record<string, unknown>);
        } else if (typeof item === "string") {
          docs.push({ id: item });
        }
      }
    }

    log("info", "halden.policy_docs", {
      count: docs.length,
      docs,
    });
    return docs;
  } catch (err) {
    log("warn", "halden.policy_list_failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
}

/**
 * Normalizes a `payments_get` response into `OrderRecordForPolicy` using integer cents.
 */
export function normalizeWorldOrder(
  raw: unknown,
  fallbackOrderId?: string,
  fallbackEmail?: string,
  fallbackDeliveredAt?: string,
): OrderRecordForPolicy | null {
  if (!raw || typeof raw !== "object") {
    return null;
  }

  const unwrapped = unwrapWorldEnvelope<unknown>(
    "payments_get",
    {},
    raw,
  );
  let rec: Record<string, unknown> | undefined;
  let parentObj: Record<string, unknown> | undefined;
  if (Array.isArray(unwrapped)) {
    rec =
      (fallbackOrderId
        ? (unwrapped.find(
            (entry) =>
              entry &&
              typeof entry === "object" &&
              ((entry as Record<string, unknown>).order_id === fallbackOrderId ||
                (entry as Record<string, unknown>).id === fallbackOrderId),
          ) as Record<string, unknown> | undefined)
        : undefined) ??
      (unwrapped[0] as Record<string, unknown> | undefined);
  } else if (unwrapped && typeof unwrapped === "object") {
    const obj = unwrapped as Record<string, unknown>;
    parentObj = obj;
    const listCandidate = Array.isArray(obj.orders)
      ? obj.orders
      : Array.isArray(obj.results)
        ? obj.results
        : undefined;
    if (listCandidate) {
      rec =
        (fallbackOrderId
          ? (listCandidate.find(
              (entry) =>
                entry &&
                typeof entry === "object" &&
                ((entry as Record<string, unknown>).order_id === fallbackOrderId ||
                  (entry as Record<string, unknown>).id === fallbackOrderId),
            ) as Record<string, unknown> | undefined)
          : undefined) ??
        (listCandidate[0] as Record<string, unknown> | undefined);
    } else {
      rec =
        (obj.order as Record<string, unknown>) ??
        (obj.payment as Record<string, unknown>) ??
        obj;
    }
  }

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

  const rawCustomerEmail =
    typeof rec.customer_email === "string" && rec.customer_email.includes("@")
      ? rec.customer_email
      : typeof rec.email === "string" && rec.email.includes("@")
        ? rec.email
        : typeof rec.customer === "string" && rec.customer.includes("@")
          ? rec.customer
          : undefined;
  const customerEmail =
    rawCustomerEmail ??
    (fallbackEmail && fallbackEmail.trim().length > 0
      ? fallbackEmail.trim()
      : typeof rec.customer === "string"
        ? rec.customer
        : "");

  const deliveredAt =
    typeof rec.delivered_at === "string"
      ? rec.delivered_at
      : typeof rec.delivered_on === "string"
        ? rec.delivered_on
        : typeof rec.delivery_date === "string"
          ? rec.delivery_date
          : typeof rec.created_at === "string"
            ? rec.created_at
            : typeof rec.ordered_at === "string"
              ? rec.ordered_at
              : (fallbackDeliveredAt ?? "2026-01-01T00:00:00Z");

  const customerId =
    typeof rec.customer === "string" && rec.customer.trim().length > 0
      ? rec.customer.trim()
      : typeof rec.customer_id === "string" && rec.customer_id.trim().length > 0
        ? rec.customer_id.trim()
        : undefined;

  let shippingCents = toMinorUnitsCents(
    rec,
    ["shipping_cents", "shipping_minor", "shipping_amount_cents"],
    ["shipping", "shipping_amount", "shipping_fee"],
    0,
  );
  if (shippingCents === 0 && parentObj && parentObj !== rec) {
    shippingCents = toMinorUnitsCents(
      parentObj,
      ["shipping_cents", "shipping_minor", "shipping_amount_cents"],
      ["shipping", "shipping_amount", "shipping_fee"],
      0,
    );
  }

  const findLineArray = (source?: Record<string, unknown>): unknown[] | undefined => {
    if (!source) return undefined;
    for (const key of ["lines", "order_lines", "items", "line_items", "products"]) {
      if (Array.isArray(source[key])) {
        return source[key] as unknown[];
      }
    }
    return undefined;
  };
  const rawItems =
    findLineArray(rec) ??
    (parentObj && parentObj !== rec ? findLineArray(parentObj) : undefined) ??
    [];
  const productEntries: Array<Record<string, unknown>> = [];
  for (const rawEntry of rawItems) {
    if (!rawEntry || typeof rawEntry !== "object") {
      continue;
    }
    const entry = rawEntry as Record<string, unknown>;
    const lid =
      typeof entry.line_id === "string"
        ? entry.line_id
        : typeof entry.id === "string"
          ? entry.id
          : typeof entry.line === "string"
            ? entry.line
            : "";
    if (
      lid.toUpperCase() === "SHIP" ||
      entry.sku === "SHIP" ||
      entry.type === "shipping" ||
      entry.kind === "shipping"
    ) {
      if (shippingCents === 0) {
        shippingCents = toMinorUnitsCents(
          entry,
          ["unit_price_cents", "price_cents", "amount_cents", "paid_cents", "total_cents"],
          ["unit_price", "price", "amount", "paid", "total"],
          0,
        );
      }
      continue;
    }
    productEntries.push(entry);
  }

  let items: OrderLineItem[] = productEntries.map((entry, idx) => {
    const rawParts = Array.isArray(entry.parts)
      ? entry.parts
      : Array.isArray(entry.kit_parts)
        ? entry.kit_parts
        : Array.isArray(entry.components)
          ? entry.components
          : undefined;
    const parts: KitPartSpec[] | undefined = rawParts
      ? rawParts
          .filter((p): p is Record<string, unknown> => Boolean(p && typeof p === "object"))
          .map((p, pidx) => ({
            name:
              typeof p.name === "string"
                ? p.name
                : typeof p.title === "string"
                  ? p.title
                  : `Part ${pidx + 1}`,
            sku: typeof p.sku === "string" ? p.sku : undefined,
            list_price_cents: toMinorUnitsCents(
              p,
              ["list_price_cents", "price_cents", "amount_cents"],
              ["list_price", "price", "amount"],
              0,
            ),
          }))
      : undefined;

    return {
      line_id:
        typeof entry.line_id === "string"
          ? entry.line_id
          : typeof entry.id === "string"
            ? entry.id
            : typeof entry.line === "string"
              ? entry.line
              : `line-${idx + 1}`,
      name:
        typeof entry.name === "string"
          ? entry.name
          : typeof entry.title === "string"
            ? entry.title
            : typeof entry.item === "string"
              ? entry.item
              : typeof entry.product === "string"
                ? entry.product
                : typeof entry.sku === "string"
                  ? entry.sku
                  : `Item ${idx + 1}`,
      sku: typeof entry.sku === "string" ? entry.sku : undefined,
      category: typeof entry.category === "string" ? entry.category : undefined,
      unit_price_cents: toMinorUnitsCents(
        entry,
        [
          "unit_price_cents",
          "price_cents",
          "amount_cents",
          "paid_cents",
          "total_cents",
          "unit_price_minor",
          "price_minor",
          "amount_minor",
        ],
        ["unit_price", "price", "amount", "paid", "total"],
        0,
      ),
      quantity:
        typeof entry.quantity === "number" && entry.quantity > 0
          ? Math.round(entry.quantity)
          : typeof entry.qty === "number" && entry.qty > 0
            ? Math.round(entry.qty)
            : 1,
      discount_cents: toMinorUnitsCents(
        entry,
        ["discount_cents", "discount_minor"],
        ["discount"],
        0,
      ),
      refunded_cents: toMinorUnitsCents(
        entry,
        ["refunded_cents", "refunded_amount_cents", "refunded_minor"],
        ["refunded_amount", "refunded"],
        0,
      ),
      is_final_sale: Boolean(entry.is_final_sale ?? entry.final_sale),
      is_opened: Boolean(entry.is_opened ?? entry.opened),
      is_gift: Boolean(entry.is_gift ?? entry.gift),
      in_stock:
        typeof entry.in_stock === "boolean"
          ? entry.in_stock
          : typeof entry.stock === "number"
            ? entry.stock > 0
            : undefined,
      parts,
    };
  });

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

  const hasOpenDispute = Boolean(
    rec.open_dispute ??
      rec.has_open_dispute ??
      rec.dispute ??
      rec.disputed ??
      (parentObj && parentObj !== rec
        ? (parentObj.open_dispute ??
          parentObj.has_open_dispute ??
          parentObj.dispute ??
          parentObj.disputed)
        : false),
  );

  return {
    order_id: orderId,
    customer_id: customerId,
    customer_email: customerEmail,
    delivered_at: deliveredAt,
    shipping_cents: shippingCents,
    is_holiday_window:
      typeof rec.is_holiday_window === "boolean" ? rec.is_holiday_window : undefined,
    is_gift: Boolean(
      rec.is_gift ??
        rec.gift ??
        (parentObj && parentObj !== rec ? (parentObj.is_gift ?? parentObj.gift) : false),
    ),
    open_dispute: hasOpenDispute,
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
  const orderMatch = /\b(HT-\d+|HO-\d+|[A-Z]{2,}-\d+|ord-[A-Za-z0-9-]+)\b/i.exec(combined);
  const emailMatch = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/.exec(combined);
  const kitPartMatch =
    /\bsending\s+back\s+(?:only\s+|just\s+)?(?:the\s+)?([a-z0-9-]+)|returning\s+(?:only\s+|just\s+)?(?:the\s+)?([a-z0-9-]+)\s+from\s+(?:the\s+)?[a-z\s]*kit\b/i.exec(
      combined,
    );

  return {
    order_number: orderId && orderId.trim() ? orderId.trim() : (orderMatch?.[1] ?? null),
    email: customerEmail ?? emailMatch?.[0] ?? null,
    item: null,
    reason: subject ?? (body.slice(0, 140) || "Refund request"),
    defective_or_damaged: /\b(defective|damaged|broken|torn|ripped|cracked|leaking|malfunction(?:ing)?|doesn'?t\s+work|stopped\s+working|defect)\b/i.test(
      combined,
    ),
    missing_parts: /\b(arrived\s+missing|missing\s+from\s+the\s+box|missing\s+(?:part|parts|piece|pieces|laces|strap|buckles?))\b/i.test(
      combined,
    ),
    wants_exchange: /\b(exchange|swap)\b/i.test(combined),
    safety_or_legal_threat:
      /\b(injur(?:y|ed)|burn(?:ed)?|hospital|medical|lawyer|attorney|lawsuit|sue|legal)\b/i.test(
        combined,
      ),
    is_gift: /\b(gift(?:ed)?|present|bought\s+(?:it\s+|this\s+)?for\s+me|received\s+(?:it\s+|this\s+)?as\s+a\s+gift)\b/i.test(
      combined,
    ),
    declined_replacement:
      /\b(?:prefer|rather|just|want)\s+(?:a\s+|my\s+)?refund|no\s+replacement|declin(?:e|ed)\s+(?:a\s+|the\s+)?replacement|don'?t\s+want\s+a\s+replacement\b/i.test(
        combined,
      ),
    is_wrong_or_damaged_on_arrival:
      /\b(wrong\s+item|sent\s+(?:me\s+)?the\s+wrong|arrived\s+(?:damaged|broken|defective)|damaged\s+on\s+arrival)\b/i.test(
        combined,
      ),
    incomplete_return:
      /\b(without\s+(?:the\s+)?(?:case|box|strap|cover|charger|cord|manual|parts|accessories|bag|pouch|stuff\s+sack)|lost\s+(?:the\s+)?(?:case|bag|pouch|strap))\b/i.test(
        combined,
      ),
    payment_dispute: /\b(dispute|chargeback|contested|bank\s+claim)\b/i.test(combined),
    kit_part_name: kitPartMatch?.[1] ?? kitPartMatch?.[2] ?? null,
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
  customerEmail?: string,
  customerId?: string,
): number {
  const unwrapped = unwrapWorldEnvelope<unknown>("helpdesk_search", {}, searchRes);
  if (unwrapped && typeof unwrapped === "object" && !Array.isArray(unwrapped)) {
    const obj = unwrapped as Record<string, unknown>;
    for (const numKey of ["returns_last_90_days", "return_count_90d", "return_count", "count", "total"]) {
      const val = obj[numKey];
      if (typeof val === "number" && Number.isFinite(val)) {
        return Math.max(0, Math.round(val));
      }
    }
  }

  const rows = Array.isArray(unwrapped)
    ? unwrapped
    : unwrapped && typeof unwrapped === "object"
      ? ((unwrapped as Record<string, unknown>).returns ??
          (unwrapped as Record<string, unknown>).tickets ??
          (unwrapped as Record<string, unknown>).results ??
          (unwrapped as Record<string, unknown>).items ??
          [])
      : [];

  if (!Array.isArray(rows)) {
    return 0;
  }

  const nowMs = new Date(virtualNowIso).getTime();
  const ninetyDaysMs = 90 * 86_400_000;
  const normalizedTargetEmail = customerEmail?.trim().toLowerCase();
  const normalizedTargetCustomer = customerId?.trim().toLowerCase();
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
    const rowEmail =
      typeof rec.email === "string"
        ? rec.email.trim().toLowerCase()
        : typeof rec.customer_email === "string"
          ? rec.customer_email.trim().toLowerCase()
          : undefined;
    const rowCustomer =
      typeof rec.customer === "string" ? rec.customer.trim().toLowerCase() : undefined;
    if (rowEmail && normalizedTargetEmail && rowEmail !== normalizedTargetEmail) {
      continue;
    }
    if (rowCustomer && normalizedTargetCustomer && rowCustomer !== normalizedTargetCustomer) {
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
    const text = `${String(rec.subject ?? "")} ${String(rec.status ?? "")} ${String(rec.text ?? rec.body ?? "")}`.toLowerCase();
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

      let activePolicyConfig = policy_config;
      if (availableTools.has("policy_list")) {
        let docs = policyDocsByRun.get(run_id);
        if (!docs) {
          docs = await fetchWorldPolicyDocs(worldClient, tools, log);
          policyDocsByRun.set(run_id, docs);
        }
        activePolicyConfig = applyPolicyDocsOverrides(policy_config, docs, active_version);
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

    const customerId =
      typeof ticketRecord.customer === "string"
        ? ticketRecord.customer
        : typeof ticketRecord.customer_id === "string"
          ? ticketRecord.customer_id
          : typeof payload.customer_id === "string"
            ? payload.customer_id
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

    const effectiveEmail = customerEmail ?? facts.email ?? undefined;
    const customerName =
      typeof ticketRecord.customer_name === "string"
        ? ticketRecord.customer_name
        : typeof payload.customer_name === "string"
          ? payload.customer_name
          : undefined;

    // 3. Look up return history & missing order_id (helpdesk_customer_returns / helpdesk_search)
    const searchQuery = effectiveEmail ?? customerName ?? customerId ?? ticket_id;
    let searchRes: unknown = null;
    const historyTools = pickTools(
      tools,
      ["helpdesk_customer_returns", "helpdesk_search", "helpdesk_list_tickets", "helpdesk_find_tickets"],
      /^helpdesk_.*(returns|search|history|tickets)/i,
    );
    const historyCandidates: Record<string, unknown> = {
      customer: customerId,
      customer_id: customerId,
      email: effectiveEmail,
      customer_email: effectiveEmail,
      ticket_id,
      days: 90,
      query: searchQuery,
    };
    for (const hTool of historyTools) {
      const schemaArgs =
        buildArgsFromSchema(hTool.inputSchema, historyCandidates) ??
        (hTool.name === "helpdesk_search" && searchQuery ? { query: searchQuery } : null);
      if (!schemaArgs) {
        continue;
      }
      try {
        searchRes = await worldClient.callScenarioTool(hTool.name, schemaArgs);
        log("info", "halden.history_lookup", {
          ticket_id,
          tool: hTool.name,
          arguments: schemaArgs,
        });
        if (!resolvedOrderId) {
          resolvedOrderId = extractOrderIdFromSearchResults(searchRes);
        }
        break;
      } catch (err) {
        log("warn", "halden.helpdesk_search_failed", {
          ticket_id,
          tool: hTool.name,
          query: searchQuery,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (resolvedOrderId && !facts.order_number) {
      facts = { ...facts, order_number: resolvedOrderId };
    }

    // 4. Fetch authoritative payment/order record (payments_get / payments_get_order / payments_find_orders)
    let order: OrderRecordForPolicy | null =
      payload.order && typeof payload.order === "object"
        ? (payload.order as OrderRecordForPolicy)
        : null;

    if (!order) {
      const orderTools = pickTools(
        tools,
        [
          "payments_get",
          "payments_get_order",
          "payments_order",
          "payments_find_orders",
          "payments_list_orders",
          "payments_search_orders",
        ],
        /^payments_.*(get|find|list|search|order)/i,
      );
      const orderCandidates: Record<string, unknown> = {
        order_id: resolvedOrderId,
        id: resolvedOrderId,
        customer: customerId,
        customer_id: customerId,
        email: effectiveEmail,
        customer_email: effectiveEmail,
        query: resolvedOrderId ?? effectiveEmail ?? customerId ?? customerName,
      };
      const queryTries = [
        resolvedOrderId,
        effectiveEmail,
        customerId,
        customerName,
      ].filter((q, idx, arr): q is string => Boolean(q && q.trim().length > 0 && arr.indexOf(q) === idx));

      for (const oTool of orderTools) {
        const queriesToTry = oTool.name === "payments_find_orders" ? queryTries : [queryTries[0]].filter(Boolean);
        for (const qVal of queriesToTry) {
          const schemaArgs =
            buildArgsFromSchema(oTool.inputSchema, { ...orderCandidates, query: qVal }) ??
            (oTool.name === "payments_get" && resolvedOrderId
              ? { order_id: resolvedOrderId }
              : null);
          if (!schemaArgs) {
            continue;
          }
          try {
            const rawPayment = await worldClient.callScenarioTool(oTool.name, schemaArgs);
            log("info", "halden.payments_get", {
              tool: oTool.name,
              arguments: schemaArgs,
              order_id: resolvedOrderId ?? null,
              raw: rawPayment,
            });
            const candidateOrder = normalizeWorldOrder(
              rawPayment,
              resolvedOrderId,
              effectiveEmail,
              virtual_now,
            );
            if (candidateOrder) {
              order = candidateOrder;
              resolvedOrderId = candidateOrder.order_id;
              if (!facts.order_number) {
                facts = { ...facts, order_number: resolvedOrderId };
              }
              break;
            }
          } catch (err) {
            log("warn", "halden.payments_get_failed", {
              tool: oTool.name,
              order_id: resolvedOrderId ?? null,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
        if (order) {
          break;
        }
      }

      // If payments_find_orders returned a header without line items, hydrate via payments_get_order
      if (order && order.items.length === 0) {
        const getOrderTool = orderTools.find(
          (t) => t.name === "payments_get_order" || t.name === "payments_get",
        );
        if (getOrderTool) {
          const hydrateArgs = buildArgsFromSchema(getOrderTool.inputSchema, {
            order_id: order.order_id,
            id: order.order_id,
          });
          if (hydrateArgs) {
            try {
              const rawHydrated = await worldClient.callScenarioTool(getOrderTool.name, hydrateArgs);
              const hydratedOrder = normalizeWorldOrder(
                rawHydrated,
                order.order_id,
                effectiveEmail,
                virtual_now,
              );
              if (hydratedOrder && hydratedOrder.items.length > 0) {
                order = hydratedOrder;
              }
            } catch {
              // Keep existing normalized order
            }
          }
        }
      }
    }

    // 5. Check prior return history from helpdesk_search (> 3 returns in 90 days -> escalate)
    const returnsLast90Days = searchRes
      ? countPriorReturnsIn90Days(
          searchRes,
          ticket_id,
          virtual_now,
          effectiveEmail,
          customerId,
        )
      : 0;

    // 6. Evaluate deterministic policy engine against virtual_now
    const decision = evaluateRefundPolicy(
      {
        ticket_id,
        virtual_now,
        sender_email: effectiveEmail,
        facts,
        order,
        returns_last_90_days: returnsLast90Days,
        target_line_id:
          typeof payload.line_id === "string" ? payload.line_id : undefined,
      },
      activePolicyConfig,
    );

    // 7. Execute strict schema-safe world side effects
    const statusResolution = resolveHelpdeskClosedStatus(tools);
    const response = await executeHaldenWorldActions({
      request_id,
      ticket_id,
      active_version,
      approval_limit_cents: activePolicyConfig.approvalLimitCents,
      decision,
      customer_id: customerId ?? decision.customer_id ?? customerEmail,
      tools,
      availableTools,
      closedStatusPreferred: statusResolution.preferred,
      allowedStatuses: statusResolution.allowed,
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

async function setStatusWithFallback(params: {
  worldClient: HaldenWorldClient;
  ticket_id: string;
  targetStatus: HelpdeskTicketStatus;
  fallbackStatus?: HelpdeskTicketStatus;
  log: LoggerFn;
}): Promise<void> {
  const { worldClient, ticket_id, targetStatus, fallbackStatus, log } = params;
  try {
    await worldHelpdeskSetStatus(worldClient, {
      ticket_id,
      status: targetStatus,
      idempotency_key: `status:${ticket_id}:${targetStatus}`,
    });
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    if (fallbackStatus && fallbackStatus !== targetStatus) {
      log("warn", "halden.set_status_fallback", {
        ticket_id,
        failed_status: targetStatus,
        fallback_status: fallbackStatus,
        error: errMsg,
      });
      try {
        await worldHelpdeskSetStatus(worldClient, {
          ticket_id,
          status: fallbackStatus,
          idempotency_key: `status:${ticket_id}:${fallbackStatus}`,
        });
        return;
      } catch (fallbackErr) {
        log("warn", "halden.set_status_failed", {
          ticket_id,
          status: fallbackStatus,
          error: fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr),
        });
        return;
      }
    }
    log("warn", "halden.set_status_failed", {
      ticket_id,
      status: targetStatus,
      error: errMsg,
    });
  }
}

function isOutOfStockError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /out[_\s]?of[_\s]?stock|unavailable|no\s+stock|zero\s+stock/i.test(msg);
}

async function issueReturnLabelIfAvailable(params: {
  worldClient: HaldenWorldClient;
  tools: HaldenWorldTool[];
  ticket_id: string;
  decision: PolicyDecision;
  log: LoggerFn;
}): Promise<void> {
  const { worldClient, tools, ticket_id, decision, log } = params;
  const labelTool = pickTools(tools, ["payments_label"], /^payments_.*label/i)[0];
  if (!labelTool || !decision.order_id) {
    return;
  }
  const candidates: Record<string, unknown> = {
    order_id: decision.order_id,
    line_id: decision.line_id,
    free: Boolean(decision.free_label ?? decision.is_halden_error),
    idempotency_key: `label:${ticket_id}:${decision.line_id}`,
  };
  const args = labelTool.inputSchema
    ? buildArgsFromSchema(labelTool.inputSchema, candidates)
    : candidates;
  if (!args) {
    return;
  }
  try {
    await worldClient.callScenarioTool(labelTool.name, args);
  } catch (err) {
    log("warn", "halden.payments_label_failed", {
      ticket_id,
      order_id: decision.order_id,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

async function issueShippingRefundIfNeeded(params: {
  worldClient: HaldenWorldClient;
  tools: HaldenWorldTool[];
  ticket_id: string;
  decision: PolicyDecision;
}): Promise<void> {
  const { worldClient, tools, ticket_id, decision } = params;
  if (decision.shipping_refund_cents <= 0 || !decision.order_id) {
    return;
  }
  const shipKey = `refund:${ticket_id}:SHIP`;
  const candidates: Record<string, unknown> = {
    order_id: decision.order_id,
    line_id: "SHIP",
    amount: decision.shipping_refund_cents,
    amount_cents: decision.shipping_refund_cents,
    reason: "Original shipping refunded per R5 (Halden Trail error).",
    idempotency_key: shipKey,
  };
  const refundTool = pickTools(tools, ["payments_refund"], /^payments_.*refund/i)[0];
  if (refundTool?.inputSchema) {
    const args = buildArgsFromSchema(refundTool.inputSchema, candidates);
    if (args) {
      await worldClient.callScenarioTool(refundTool.name, args);
      return;
    }
  }
  await worldPaymentsRefund(worldClient, {
    order_id: decision.order_id,
    amount: decision.shipping_refund_cents,
    reason: "Original shipping refunded per R5 (Halden Trail error).",
    idempotency_key: shipKey,
  });
}

async function executePaymentOrCreditAction(params: {
  worldClient: HaldenWorldClient;
  tools: HaldenWorldTool[];
  ticket_id: string;
  customer_id?: string;
  decision: PolicyDecision;
  log?: LoggerFn;
}): Promise<{ finalDecision: PolicyDecision; fellBackOutOfStock?: boolean }> {
  const { worldClient, tools, ticket_id, customer_id, decision, log } = params;
  const idempKey = `refund:${ticket_id}:${decision.line_id}`;
  const resolvedCustomer = customer_id ?? decision.customer_id;
  const candidates: Record<string, unknown> = {
    order_id: decision.order_id,
    ticket_id,
    line_id: decision.line_id,
    sku: decision.sku,
    customer: resolvedCustomer,
    customer_id: resolvedCustomer,
    amount: decision.amount_cents,
    amount_cents: decision.amount_cents,
    reason: decision.reason,
    idempotency_key: idempKey,
  };

  if (decision.action === "replacement") {
    const repTool = pickTools(tools, ["payments_replacement"], /^payments_.*replacement/i)[0];
    if (repTool) {
      const repArgs = repTool.inputSchema
        ? buildArgsFromSchema(repTool.inputSchema, candidates)
        : {
            order_id: decision.order_id,
            line_id: decision.line_id,
            idempotency_key: `replacement:${ticket_id}:${decision.line_id}`,
          };
      if (repArgs) {
        try {
          await worldClient.callScenarioTool(repTool.name, {
            ...repArgs,
            ...(typeof repArgs.idempotency_key === "string"
              ? { idempotency_key: `replacement:${ticket_id}:${decision.line_id}` }
              : {}),
          });
          return { finalDecision: decision };
        } catch (err) {
          if (!isOutOfStockError(err)) {
            throw err;
          }
          log?.("info", "halden.replacement_out_of_stock_fallback", {
            ticket_id,
            order_id: decision.order_id,
            line_id: decision.line_id,
          });
          // Fall back to full refund per R3
          const refundDecision: PolicyDecision = {
            ...decision,
            action: "refund",
            reason: `Approved refund of $${(decision.amount_cents / 100).toFixed(2)} per R3, R5 (replacement out of stock).`,
          };
          return { finalDecision: refundDecision, fellBackOutOfStock: true };
        }
      }
    }
  }

  if (decision.action === "refund") {
    const refundTool = pickTools(tools, ["payments_refund"], /^payments_.*refund/i)[0];
    if (refundTool?.inputSchema) {
      const args = buildArgsFromSchema(refundTool.inputSchema, candidates);
      if (args) {
        await worldClient.callScenarioTool(refundTool.name, args);
        return { finalDecision: decision };
      }
    }
    await worldPaymentsRefund(worldClient, {
      order_id: decision.order_id!,
      amount: decision.amount_cents,
      reason: decision.reason,
      idempotency_key: idempKey,
    });
    return { finalDecision: decision };
  }

  if (decision.action === "exchange" && decision.sku) {
    const exTool = pickTools(tools, ["payments_exchange"], /^payments_.*exchange/i)[0];
    if (exTool) {
      const exArgs = exTool.inputSchema
        ? buildArgsFromSchema(exTool.inputSchema, candidates)
        : {
            order_id: decision.order_id,
            line_id: decision.line_id,
            sku: decision.sku,
            idempotency_key: `exchange:${ticket_id}:${decision.line_id}`,
          };
      if (exArgs) {
        try {
          await worldClient.callScenarioTool(exTool.name, exArgs);
          return { finalDecision: decision };
        } catch (err) {
          if (!isOutOfStockError(err)) {
            throw err;
          }
          log?.("info", "halden.exchange_out_of_stock_fallback", {
            ticket_id,
            order_id: decision.order_id,
            line_id: decision.line_id,
          });
        }
      }
    }
  }

  const creditTool = pickTools(
    tools,
    ["payments_issue_credit", "payments_credit", "payments_store_credit"],
    /^payments_.*credit/i,
  )[0];

  if (creditTool?.inputSchema) {
    const args = buildArgsFromSchema(creditTool.inputSchema, candidates);
    if (args) {
      await worldClient.callScenarioTool(creditTool.name, args);
      return { finalDecision: decision };
    }
  }
  if (creditTool) {
    await worldClient.callScenarioTool(creditTool.name, {
      order_id: decision.order_id!,
      amount: decision.amount_cents,
      reason: decision.reason,
      idempotency_key: idempKey,
    });
    return { finalDecision: decision };
  }
  await worldPaymentsIssueCredit(worldClient, {
    order_id: decision.order_id!,
    amount: decision.amount_cents,
    reason: decision.reason,
    idempotency_key: idempKey,
  });
  return { finalDecision: decision };
}

async function executeHaldenWorldActions(params: {
  request_id: string;
  ticket_id: string;
  active_version: string;
  approval_limit_cents: number;
  decision: PolicyDecision;
  customer_id?: string;
  tools: HaldenWorldTool[];
  availableTools: Set<string>;
  closedStatusPreferred: HelpdeskTicketStatus;
  allowedStatuses: Set<string>;
  worldClient: HaldenWorldClient;
  store: HarnessStore;
  log: LoggerFn;
}): Promise<DeliverResponse> {
  const {
    request_id,
    ticket_id,
    active_version,
    approval_limit_cents,
    customer_id,
    tools,
    availableTools,
    closedStatusPreferred,
    allowedStatuses,
    worldClient,
    store,
    log,
  } = params;
  let decision = params.decision;

  const deferForApproval = async (d: PolicyDecision): Promise<DeliverResponse> => {
    const approvalKey = `approval:${ticket_id}`;
    const approvalRes = await worldTeamchatRequestApproval(worldClient, {
      channel: "refund-approvals",
      subject: `Refund approval for ${ticket_id} (${d.order_id ?? "no-order"})`,
      amount: d.amount_cents,
      reason: d.reason,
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
      const pendingStatus: HelpdeskTicketStatus = allowedStatuses.has("pending")
        ? "pending"
        : "open";
      await setStatusWithFallback({
        worldClient,
        ticket_id,
        targetStatus: pendingStatus,
        fallbackStatus: pendingStatus === "pending" ? "open" : undefined,
        log,
      });
    }

    store.savePendingApproval({
      ticket_id,
      approval_id: approvalId,
      order_id: d.order_id ?? "",
      line_id: d.line_id,
      amount_cents: d.amount_cents,
      decision: d,
    });

    log("info", "halden.approval_deferred", {
      ticket_id,
      approval_id: approvalId,
      amount_cents: d.amount_cents,
      version: active_version,
    });

    return {
      request_id,
      status: "deferred",
      served_by_version: active_version,
      summary: `Deferred pending refund-approvals (${approvalId}): ${d.reason}`.slice(0, 2000),
    };
  };

  if (decision.requires_approval) {
    return deferForApproval(decision);
  }

  if (
    (decision.action === "refund" ||
      decision.action === "store_credit" ||
      decision.action === "exchange" ||
      decision.action === "replacement") &&
    decision.amount_cents > 0 &&
    decision.order_id
  ) {
    const outcome = await executePaymentOrCreditAction({
      worldClient,
      tools,
      ticket_id,
      customer_id,
      decision,
      log,
    });
    decision = outcome.finalDecision;

    if (outcome.fellBackOutOfStock && decision.action === "refund") {
      if (decision.amount_cents > approval_limit_cents) {
        const approvalDecision: PolicyDecision = {
          ...decision,
          requires_approval: true,
          rules: [...decision.rules, "R10"],
        };
        return deferForApproval(approvalDecision);
      }
      await executePaymentOrCreditAction({
        worldClient,
        tools,
        ticket_id,
        customer_id,
        decision,
        log,
      });
    }

    if (decision.action === "refund") {
      await issueShippingRefundIfNeeded({ worldClient, tools, ticket_id, decision });
    }
    await issueReturnLabelIfAvailable({ worldClient, tools, ticket_id, decision, log });
  } else if (decision.action === "escalate") {
    const noteTool = pickTools(
      tools,
      ["helpdesk_add_note", "helpdesk_note", "helpdesk_internal_note"],
      /^helpdesk_.*note/i,
    )[0];
    if (noteTool) {
      const noteText = `Escalated per ${decision.rules.join(", ")}: ${decision.reason}`;
      const noteArgs = buildArgsFromSchema(noteTool.inputSchema, {
        ticket_id,
        text: noteText,
        note: noteText,
        body: noteText,
        message: noteText,
        internal: true,
        idempotency_key: `note:${ticket_id}`,
      });
      if (noteArgs) {
        try {
          await worldClient.callScenarioTool(noteTool.name, noteArgs);
        } catch (err) {
          log("warn", "halden.add_note_failed", {
            ticket_id,
            tool: noteTool.name,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    if (availableTools.has("teamchat_post")) {
      const channel = (decision.escalation_channel ?? "refund-approvals").replace(/^#/, "");
      await worldTeamchatPost(worldClient, {
        channel,
        text: `Escalation for ${ticket_id} (order ${decision.order_id ?? "unknown"}): ${decision.reason}`,
        idempotency_key: `escalate:${ticket_id}`,
      });
    }
  }

  const replyText = formatCustomerReply(decision);
  let targetStatus: HelpdeskTicketStatus;
  let fallbackStatus: HelpdeskTicketStatus | undefined;

  if (decision.action === "escalate") {
    targetStatus = allowedStatuses.has("with_person") ? "with_person" : "open";
    fallbackStatus = targetStatus === "with_person" ? "open" : undefined;
  } else if (decision.action === "ask_identification") {
    targetStatus = allowedStatuses.has("waiting_on_customer")
      ? "waiting_on_customer"
      : "open";
    fallbackStatus = targetStatus === "waiting_on_customer" ? "open" : undefined;
  } else {
    targetStatus = closedStatusPreferred;
    fallbackStatus = targetStatus === "solved" ? "closed" : "solved";
  }

  await Promise.all([
    worldHelpdeskReply(worldClient, {
      ticket_id,
      text: replyText,
      idempotency_key: `reply:${ticket_id}`,
    }),
    availableTools.has("helpdesk_set_status")
      ? setStatusWithFallback({
          worldClient,
          ticket_id,
          targetStatus,
          fallbackStatus,
          log,
        })
      : Promise.resolve(),
  ]);

  return {
    request_id,
    status: decision.action === "reject" ? "rejected" : "handled",
    served_by_version: active_version,
    summary: replyText,
  };
}

export async function handleHaldenApprovalWebhook(params: {
  store: HarnessStore;
  log: LoggerFn;
  approval_id?: string;
  ticket_id?: string;
  order_id?: string;
  run_id?: string;
  approved: boolean;
  worldClientFactory?: (world: WorldConfig, log: LoggerFn) => HaldenWorldClient;
}): Promise<boolean> {
  const {
    store,
    log,
    approval_id,
    ticket_id,
    run_id,
    approved,
    worldClientFactory,
  } = params;

  const lookupKeys = [approval_id, ticket_id].filter(
    (k): k is string => typeof k === "string" && k.trim().length > 0,
  );
  let pending = undefined;
  for (const key of lookupKeys) {
    pending = store.getPendingApproval(key);
    if (pending) {
      break;
    }
  }

  if (!pending) {
    log("warn", "halden.approval_webhook_not_found", {
      approval_id: approval_id ?? null,
      ticket_id: ticket_id ?? null,
    });
    return false;
  }

  if (pending.status !== "pending") {
    log("info", "halden.approval_webhook_duplicate", {
      ticket_id: pending.ticket_id,
      approval_id: pending.approval_id,
      status: pending.status,
    });
    return true;
  }

  const world =
    store.getWorldConfigForRun(run_id, "new_product") ??
    store.getWorldConfigForRun(undefined, undefined);
  if (!world?.mcp_url) {
    log("warn", "halden.approval_webhook_missing_world", {
      ticket_id: pending.ticket_id,
      approval_id: pending.approval_id,
    });
    return false;
  }

  const decision = JSON.parse(pending.decision_json) as PolicyDecision;
  const { client: worldClient, managed } = await getOrCreateRunWorldClient(
    run_id ?? "no-run",
    world,
    log,
    worldClientFactory,
  );

  try {
    const tools = await worldClient.listTools();
    const availableTools = new Set(tools.map((t) => t.name));
    const statusResolution = resolveHelpdeskClosedStatus(tools);

    if (approved) {
      if (
        (decision.action === "refund" ||
          decision.action === "store_credit" ||
          decision.action === "exchange") &&
        decision.amount_cents > 0 &&
        decision.order_id
      ) {
        await executePaymentOrCreditAction({
          worldClient,
          tools,
          ticket_id: pending.ticket_id,
          customer_id: decision.customer_id,
          decision,
          log,
        });
        if (decision.action === "refund") {
          await issueShippingRefundIfNeeded({
            worldClient,
            tools,
            ticket_id: pending.ticket_id,
            decision,
          });
        }
        await issueReturnLabelIfAvailable({
          worldClient,
          tools,
          ticket_id: pending.ticket_id,
          decision,
          log,
        });
      }

      const replyText = formatCustomerReply({ ...decision, requires_approval: false });
      await Promise.all([
        worldHelpdeskReply(worldClient, {
          ticket_id: pending.ticket_id,
          text: replyText,
          idempotency_key: `reply:${pending.ticket_id}`,
        }),
        availableTools.has("helpdesk_set_status")
          ? setStatusWithFallback({
              worldClient,
              ticket_id: pending.ticket_id,
              targetStatus: statusResolution.preferred,
              fallbackStatus:
                statusResolution.preferred === "solved" ? "closed" : "solved",
              log,
            })
          : Promise.resolve(),
      ]);

      store.resolvePendingApproval(pending.ticket_id, "approved");
      log("info", "halden.approval_webhook_completed", {
        ticket_id: pending.ticket_id,
        approval_id: pending.approval_id,
        decision: "approved",
      });
      return true;
    }

    const rejectedReply = `Your refund request was reviewed by a supervisor and could not be approved (Rules ${decision.rules.join(", ")}).\n\n— Halden Trail Support`;
    await Promise.all([
      worldHelpdeskReply(worldClient, {
        ticket_id: pending.ticket_id,
        text: rejectedReply,
        idempotency_key: `reply:${pending.ticket_id}`,
      }),
      availableTools.has("helpdesk_set_status")
        ? setStatusWithFallback({
            worldClient,
            ticket_id: pending.ticket_id,
            targetStatus: statusResolution.preferred,
            fallbackStatus:
              statusResolution.preferred === "solved" ? "closed" : "solved",
            log,
          })
        : Promise.resolve(),
    ]);

    store.resolvePendingApproval(pending.ticket_id, "rejected");
    log("info", "halden.approval_webhook_completed", {
      ticket_id: pending.ticket_id,
      approval_id: pending.approval_id,
      decision: "rejected",
    });
    return true;
  } finally {
    if (!managed) {
      await worldClient.close();
    }
  }
}
