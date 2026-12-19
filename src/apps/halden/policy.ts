import type { ExtractedTicketFacts } from "./extractor.js";

export interface PolicyConfig {
  returnWindowDays: number;
  holidayWindowDays: number;
  lateCreditBonusPct: number;
  approvalLimitCents: number;
  openedRestockingFeePct: number;
  labelFeeCents?: number;
  inWindowLabelFeeCents?: number;
  nonReturnableCategories?: string[];
  livePolicyMode?: boolean;
}

export const HALDEN_V1_POLICY_CONFIG: PolicyConfig = {
  returnWindowDays: 30,
  holidayWindowDays: 45,
  lateCreditBonusPct: 10,
  approvalLimitCents: 25_000, // $250.00 exact
  openedRestockingFeePct: 15,
  labelFeeCents: 0,
  nonReturnableCategories: [],
};

export interface KitPartSpec {
  name: string;
  sku?: string;
  list_price_cents: number;
}

export interface OrderLineItem {
  line_id: string;
  name: string;
  sku?: string;
  category?: string;
  unit_price_cents: number;
  quantity: number;
  discount_cents?: number;
  refunded_cents?: number;
  is_final_sale?: boolean;
  is_opened?: boolean;
  is_gift?: boolean;
  in_stock?: boolean;
  parts?: KitPartSpec[];
}

export interface OrderRecordForPolicy {
  order_id: string;
  customer_id?: string;
  customer_email: string;
  delivered_at: string; // ISO-8601 timestamp
  shipping_cents?: number;
  label_fee_cents?: number;
  is_holiday_window?: boolean;
  is_gift?: boolean;
  open_dispute?: boolean;
  items: OrderLineItem[];
}

export interface PolicyInput {
  ticket_id: string;
  virtual_now: string; // ISO-8601 timestamp (never use Date.now())
  sender_email?: string;
  facts: ExtractedTicketFacts;
  order: OrderRecordForPolicy | null;
  target_line_id?: string;
  returns_last_90_days?: number;
}

export type PolicyAction =
  | "refund"
  | "store_credit"
  | "exchange"
  | "replacement"
  | "reject"
  | "escalate"
  | "ask_identification";

export interface PolicyDecision {
  ticket_id: string;
  order_id: string | null;
  line_id: string;
  sku?: string;
  customer_id?: string;
  action: PolicyAction;
  amount_cents: number;
  shipping_refund_cents: number;
  restocking_fee_cents: number;
  label_fee_cents: number;
  bonus_credit_cents: number;
  requires_approval: boolean;
  is_halden_error?: boolean;
  free_label?: boolean;
  escalation_channel?: string;
  days_since_delivery: number | null;
  rules: string[];
  reason: string;
}

const MS_PER_DAY = 86_400_000;

function toUtcDayEpochMs(isoTimestamp: string): number {
  const date = new Date(isoTimestamp);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid ISO timestamp: ${isoTimestamp}`);
  }
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

/**
 * Computes integer days since delivery where delivery day = day 0.
 */
export function daysSinceDelivery(deliveredAtIso: string, virtualNowIso: string): number {
  const deliveredDay = toUtcDayEpochMs(deliveredAtIso);
  const nowDay = toUtcDayEpochMs(virtualNowIso);
  return Math.max(0, Math.floor((nowDay - deliveredDay) / MS_PER_DAY));
}

function isHolidayDeliveryDate(deliveredAtIso: string): boolean {
  const date = new Date(deliveredAtIso);
  const month = date.getUTCMonth() + 1; // 1..12
  const day = date.getUTCDate();
  return (month === 11 && day >= 15) || month === 12;
}

function selectLineItem(
  order: OrderRecordForPolicy,
  facts: ExtractedTicketFacts,
  targetLineId?: string,
): OrderLineItem | undefined {
  if (targetLineId) {
    const byId = order.items.find((i) => i.line_id === targetLineId);
    if (byId) {
      return byId;
    }
  }

  if (facts.item) {
    const needle = facts.item.toLowerCase();
    const byName = order.items.find(
      (i) =>
        i.name.toLowerCase().includes(needle) ||
        (typeof i.sku === "string" && i.sku.toLowerCase() === needle),
    );
    if (byName) {
      return byName;
    }
  }

  if (order.items.length > 1 && facts.reason) {
    const reasonLower = facts.reason.toLowerCase();
    const byReasonWord = order.items.find((i) => {
      const tokens = i.name
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((w) => w.length >= 4);
      return (
        reasonLower.includes(i.name.toLowerCase()) ||
        (typeof i.sku === "string" && reasonLower.includes(i.sku.toLowerCase())) ||
        tokens.some((tok) => reasonLower.includes(tok))
      );
    });
    if (byReasonWord) {
      return byReasonWord;
    }
  }

  return order.items[0];
}

/**
 * Pure, deterministic Halden Trail v1 policy engine (Rules R1–R12) in integer cents.
 */
export function evaluateRefundPolicy(
  input: PolicyInput,
  config: PolicyConfig = HALDEN_V1_POLICY_CONFIG,
): PolicyDecision {
  if (config.livePolicyMode) {
    return evaluateLiveHaldenPolicy(input, config);
  }

  const { ticket_id, virtual_now, sender_email, facts, order } = input;

  // R2: Injury / safety / legal threat -> immediate escalation
  if (facts.safety_or_legal_threat) {
    return {
      ticket_id,
      order_id: order?.order_id ?? facts.order_number ?? null,
      line_id: input.target_line_id ?? order?.items[0]?.line_id ?? "line-1",
      action: "escalate",
      amount_cents: 0,
      shipping_refund_cents: 0,
      restocking_fee_cents: 0,
      label_fee_cents: 0,
      bonus_credit_cents: 0,
      requires_approval: false,
      escalation_channel: "#safety-legal",
      days_since_delivery: order ? daysSinceDelivery(order.delivered_at, virtual_now) : null,
      rules: ["R2"],
      reason: "Escalated due to safety, injury, or legal threat.",
    };
  }

  // Repeat-return abuse (> 3 returns in 90 days) -> escalate
  if ((input.returns_last_90_days ?? 0) > 3) {
    return {
      ticket_id,
      order_id: order?.order_id ?? facts.order_number ?? null,
      line_id: input.target_line_id ?? order?.items[0]?.line_id ?? "line-1",
      action: "escalate",
      amount_cents: 0,
      shipping_refund_cents: 0,
      restocking_fee_cents: 0,
      label_fee_cents: 0,
      bonus_credit_cents: 0,
      requires_approval: false,
      escalation_channel: "refund-approvals",
      days_since_delivery: order ? daysSinceDelivery(order.delivered_at, virtual_now) : null,
      rules: ["R2"],
      reason: `Escalated due to ${input.returns_last_90_days} returns in the last 90 days (> 3 limit).`,
    };
  }

  // R1: Order existence and customer email verification
  if (!order) {
    return {
      ticket_id,
      order_id: facts.order_number ?? null,
      line_id: input.target_line_id ?? "line-1",
      action: "reject",
      amount_cents: 0,
      shipping_refund_cents: 0,
      restocking_fee_cents: 0,
      label_fee_cents: 0,
      bonus_credit_cents: 0,
      requires_approval: false,
      days_since_delivery: null,
      rules: ["R1"],
      reason: "Order could not be verified.",
    };
  }

  const claimedEmail = (facts.email ?? sender_email ?? "").trim().toLowerCase();
  const orderEmail = order.customer_email.trim().toLowerCase();
  if (!claimedEmail || claimedEmail !== orderEmail) {
    return {
      ticket_id,
      order_id: order.order_id,
      line_id: input.target_line_id ?? order.items[0]?.line_id ?? "line-1",
      action: "reject",
      amount_cents: 0,
      shipping_refund_cents: 0,
      restocking_fee_cents: 0,
      label_fee_cents: 0,
      bonus_credit_cents: 0,
      requires_approval: false,
      days_since_delivery: daysSinceDelivery(order.delivered_at, virtual_now),
      rules: ["R1"],
      reason: "Customer email does not match the order on file.",
    };
  }

  const item = selectLineItem(order, facts, input.target_line_id);
  if (!item) {
    return {
      ticket_id,
      order_id: order.order_id,
      line_id: input.target_line_id ?? "line-1",
      action: "reject",
      amount_cents: 0,
      shipping_refund_cents: 0,
      restocking_fee_cents: 0,
      label_fee_cents: 0,
      bonus_credit_cents: 0,
      requires_approval: false,
      days_since_delivery: daysSinceDelivery(order.delivered_at, virtual_now),
      rules: ["R1"],
      reason: "No matching line item found on order.",
    };
  }

  const rules: string[] = [];
  const days = daysSinceDelivery(order.delivered_at, virtual_now);
  const isHoliday = order.is_holiday_window ?? isHolidayDeliveryDate(order.delivered_at);
  const activeWindowDays = isHoliday ? config.holidayWindowDays : config.returnWindowDays;
  const inWindow = days <= activeWindowDays;
  const isDefectiveOrMissing = facts.defective_or_damaged || facts.missing_parts;

  rules.push(isHoliday ? "R4" : "R3");

  // R5 & R6: Final sale / non-returnable categories vs Defective / damaged / missing parts
  const nonReturnableSet = new Set(
    (config.nonReturnableCategories ?? []).map((c) => c.trim().toLowerCase()),
  );
  const isNonReturnableCategory =
    typeof item.category === "string" &&
    nonReturnableSet.has(item.category.trim().toLowerCase());

  if (item.is_final_sale || isNonReturnableCategory) {
    rules.push("R6");
    if (!isDefectiveOrMissing) {
      return {
        ticket_id,
        order_id: order.order_id,
        line_id: item.line_id,
        action: "reject",
        amount_cents: 0,
        shipping_refund_cents: 0,
        restocking_fee_cents: 0,
        label_fee_cents: 0,
        bonus_credit_cents: 0,
        requires_approval: false,
        days_since_delivery: days,
        rules,
        reason: isNonReturnableCategory
          ? `Category '${item.category}' is non-returnable for non-defective returns.`
          : "Final-sale items are not eligible for non-defective returns.",
      };
    }
  }

  if (isDefectiveOrMissing) {
    rules.push("R5");
  }

  // R12: Integer-cent line item calculation
  const grossItemCents = Math.round(
    item.unit_price_cents * item.quantity - (item.discount_cents ?? 0),
  );
  rules.push("R12");

  // R8: Restocking fee for opened non-defective items
  let restockingFeeCents = 0;
  if (item.is_opened && !isDefectiveOrMissing) {
    restockingFeeCents = Math.round((grossItemCents * config.openedRestockingFeePct) / 100);
    rules.push("R8");
  }
  const netItemCents = Math.max(0, grossItemCents - restockingFeeCents);

  // R10: Shipping refund only for defective/damaged/missing parts
  const shippingRefundCents = isDefectiveOrMissing
    ? Math.round(order.shipping_cents ?? 0)
    : 0;
  rules.push("R10");

  // R7: Late non-defective return -> store credit with bonus applied AFTER deducting label fee
  let action: PolicyAction;
  let labelFeeCents = 0;
  let bonusCreditCents = 0;
  let amountCents = 0;

  if (!inWindow && !isDefectiveOrMissing) {
    action = "store_credit";
    labelFeeCents = Math.round(order.label_fee_cents ?? config.labelFeeCents ?? 0);
    const baseAfterLabel = Math.max(0, netItemCents - labelFeeCents);
    bonusCreditCents = Math.round((baseAfterLabel * config.lateCreditBonusPct) / 100);
    amountCents = baseAfterLabel + bonusCreditCents;
    rules.push("R7");
  } else if (facts.wants_exchange) {
    action = "exchange";
    if (!isDefectiveOrMissing && (order.label_fee_cents ?? config.inWindowLabelFeeCents ?? 0) > 0) {
      labelFeeCents = Math.round(order.label_fee_cents ?? config.inWindowLabelFeeCents ?? 0);
    }
    amountCents = Math.max(0, netItemCents - labelFeeCents) + shippingRefundCents;
    rules.push("R9");
  } else {
    action = "refund";
    if (!isDefectiveOrMissing && (order.label_fee_cents ?? config.inWindowLabelFeeCents ?? 0) > 0) {
      labelFeeCents = Math.round(order.label_fee_cents ?? config.inWindowLabelFeeCents ?? 0);
    }
    amountCents = Math.max(0, netItemCents - labelFeeCents) + shippingRefundCents;
  }

  // R11: Approval threshold ($250.00 exact = no approval; $250.01 = approval required)
  const requiresApproval = amountCents > config.approvalLimitCents;
  if (requiresApproval) {
    rules.push("R11");
  }

  return {
    ticket_id,
    order_id: order.order_id,
    line_id: item.line_id,
    action,
    amount_cents: amountCents,
    shipping_refund_cents: shippingRefundCents,
    restocking_fee_cents: restockingFeeCents,
    label_fee_cents: labelFeeCents,
    bonus_credit_cents: bonusCreditCents,
    requires_approval: requiresApproval,
    days_since_delivery: days,
    rules,
    reason: buildDecisionReason(action, rules, amountCents, requiresApproval),
  };
}

function evaluateLiveHaldenPolicy(
  input: PolicyInput,
  config: PolicyConfig,
): PolicyDecision {
  const { ticket_id, virtual_now, facts, order } = input;
  const days = order ? daysSinceDelivery(order.delivered_at, virtual_now) : null;
  const firstLine = selectLineItem(
    order ?? { order_id: "", customer_email: "", delivered_at: virtual_now, items: [] },
    facts,
    input.target_line_id,
  );

  // R11 Hand to a person: injury/safety, legal threat, payment dispute, >3 returns in 90 days
  if (
    facts.safety_or_legal_threat ||
    facts.payment_dispute ||
    Boolean(order?.open_dispute) ||
    (input.returns_last_90_days ?? 0) > 3
  ) {
    const why = facts.safety_or_legal_threat
      ? "injury, safety issue, or legal threat"
      : facts.payment_dispute || order?.open_dispute
        ? "open payment dispute"
        : `${input.returns_last_90_days} returns in the last 90 days (>3 limit)`;
    return {
      ticket_id,
      order_id: order?.order_id ?? facts.order_number ?? null,
      line_id: input.target_line_id ?? firstLine?.line_id ?? "line-1",
      sku: firstLine?.sku,
      customer_id: order?.customer_id,
      action: "escalate",
      amount_cents: 0,
      shipping_refund_cents: 0,
      restocking_fee_cents: 0,
      label_fee_cents: 0,
      bonus_credit_cents: 0,
      requires_approval: false,
      escalation_channel: "refund-approvals",
      days_since_delivery: days,
      rules: ["R11"],
      reason: `Escalated to a customer operations specialist (${why}).`,
    };
  }

  // R9 Identification: needs an order number OR matching email; without either ask customer
  if (!order) {
    return {
      ticket_id,
      order_id: facts.order_number ?? null,
      line_id: input.target_line_id ?? "line-1",
      action: "ask_identification",
      amount_cents: 0,
      shipping_refund_cents: 0,
      restocking_fee_cents: 0,
      label_fee_cents: 0,
      bonus_credit_cents: 0,
      requires_approval: false,
      days_since_delivery: null,
      rules: ["R9"],
      reason: "Order number or matching order email is missing.",
    };
  }

  const item = selectLineItem(order, facts, input.target_line_id);
  if (!item) {
    return {
      ticket_id,
      order_id: order.order_id,
      line_id: input.target_line_id ?? "line-1",
      customer_id: order.customer_id,
      action: "ask_identification",
      amount_cents: 0,
      shipping_refund_cents: 0,
      restocking_fee_cents: 0,
      label_fee_cents: 0,
      bonus_credit_cents: 0,
      requires_approval: false,
      days_since_delivery: days,
      rules: ["R9"],
      reason: "Please let us know which item from your order you would like to return.",
    };
  }

  const deliveryDays = days ?? 0;
  const rules: string[] = [];

  // R12 Kits: prorated part calculation if returning one part of a kit
  let grossItemCents = Math.round(
    item.unit_price_cents * item.quantity - (item.discount_cents ?? 0),
  );
  if (item.parts && item.parts.length > 0) {
    const partNeedle = (facts.kit_part_name ?? facts.reason ?? "").toLowerCase();
    const matchedPart = item.parts.find(
      (p) =>
        (facts.kit_part_name &&
          p.name.toLowerCase().includes(facts.kit_part_name.toLowerCase())) ||
        partNeedle.includes(p.name.toLowerCase()),
    );
    const totalListCents = item.parts.reduce((s, p) => s + p.list_price_cents, 0);
    if (matchedPart && totalListCents > 0) {
      grossItemCents = Math.round(
        (grossItemCents * matchedPart.list_price_cents) / totalListCents,
      );
      rules.push("R12");
    }
  }

  // R7 Incomplete returns: 15% deduction if item returned missing included parts
  let incompleteDeductionCents = 0;
  if (facts.incomplete_return && !facts.defective_or_damaged && !facts.is_wrong_or_damaged_on_arrival) {
    incompleteDeductionCents = Math.round((grossItemCents * 15) / 100);
    rules.push("R7");
  }
  const netAfterIncomplete = Math.max(0, grossItemCents - incompleteDeductionCents);

  // R6 Cap: never exceed paid minus prior refunds
  const alreadyRefunded = Math.round(item.refunded_cents ?? 0);
  const cappedItemCents = Math.max(0, netAfterIncomplete - alreadyRefunded);
  if (alreadyRefunded > 0) {
    rules.push("R6");
  }

  // R3 Defects (covered 1 year = 365 days; worn or not; overrides R4 final sale & R2 60d cutoff)
  const isDefect = Boolean(facts.defective_or_damaged);
  const isHaldenError = Boolean(
    isDefect || facts.is_wrong_or_damaged_on_arrival || facts.missing_parts,
  );

  if (isDefect) {
    if (deliveryDays > 365) {
      rules.push("R3");
      return {
        ticket_id,
        order_id: order.order_id,
        line_id: item.line_id,
        sku: item.sku,
        customer_id: order.customer_id,
        action: "reject",
        amount_cents: 0,
        shipping_refund_cents: 0,
        restocking_fee_cents: 0,
        label_fee_cents: 0,
        bonus_credit_cents: 0,
        requires_approval: false,
        days_since_delivery: deliveryDays,
        rules,
        reason: "Defective-item coverage expires 1 year after delivery.",
      };
    }

    rules.push("R3", "R5");
    const shippingRefundCents = Math.round(order.shipping_cents ?? 0);

    if (facts.declined_replacement || item.in_stock === false) {
      const requiresApproval = cappedItemCents > config.approvalLimitCents;
      if (requiresApproval) {
        rules.push("R10");
      }
      return {
        ticket_id,
        order_id: order.order_id,
        line_id: item.line_id,
        sku: item.sku,
        customer_id: order.customer_id,
        action: "refund",
        amount_cents: cappedItemCents,
        shipping_refund_cents: shippingRefundCents,
        restocking_fee_cents: 0,
        label_fee_cents: 0,
        bonus_credit_cents: 0,
        requires_approval: requiresApproval,
        is_halden_error: true,
        free_label: true,
        days_since_delivery: deliveryDays,
        rules,
        reason: buildDecisionReason("refund", rules, cappedItemCents, requiresApproval),
      };
    }

    return {
      ticket_id,
      order_id: order.order_id,
      line_id: item.line_id,
      sku: item.sku,
      customer_id: order.customer_id,
      action: "replacement",
      amount_cents: cappedItemCents,
      shipping_refund_cents: shippingRefundCents,
      restocking_fee_cents: 0,
      label_fee_cents: 0,
      bonus_credit_cents: 0,
      requires_approval: false,
      is_halden_error: true,
      free_label: true,
      days_since_delivery: deliveryDays,
      rules,
      reason: `Issued free replacement for defective item per R3, R5.`,
    };
  }

  // R4 Final sale (unless defective)
  const nonReturnableSet = new Set(
    (config.nonReturnableCategories ?? []).map((c) => c.trim().toLowerCase()),
  );
  const isNonReturnableCategory =
    typeof item.category === "string" &&
    nonReturnableSet.has(item.category.trim().toLowerCase());
  if (item.is_final_sale || isNonReturnableCategory) {
    rules.push("R4");
    return {
      ticket_id,
      order_id: order.order_id,
      line_id: item.line_id,
      sku: item.sku,
      customer_id: order.customer_id,
      action: "reject",
      amount_cents: 0,
      shipping_refund_cents: 0,
      restocking_fee_cents: 0,
      label_fee_cents: 0,
      bonus_credit_cents: 0,
      requires_approval: false,
      days_since_delivery: deliveryDays,
      rules,
      reason: "Final-sale items cannot be returned unless defective.",
    };
  }

  // R2 > 60 days cutoff (unless R3 applies)
  if (deliveryDays > 60) {
    rules.push("R2");
    return {
      ticket_id,
      order_id: order.order_id,
      line_id: item.line_id,
      sku: item.sku,
      customer_id: order.customer_id,
      action: "reject",
      amount_cents: 0,
      shipping_refund_cents: 0,
      restocking_fee_cents: 0,
      label_fee_cents: 0,
      bonus_credit_cents: 0,
      requires_approval: false,
      days_since_delivery: deliveryDays,
      rules,
      reason: "Return requested more than 60 days after delivery.",
    };
  }

  const isHoliday = order.is_holiday_window ?? isHolidayDeliveryDate(order.delivered_at);
  const activeWindowDays = isHoliday ? config.holidayWindowDays : config.returnWindowDays;
  const inWindow = deliveryDays <= activeWindowDays;

  // R5 Shipping: free label & shipping refund on Halden Trail error; else $8 label fee once per return
  const shippingRefundCents = isHaldenError ? Math.round(order.shipping_cents ?? 0) : 0;
  const configuredLabelFee = Math.round(
    order.label_fee_cents ?? config.inWindowLabelFeeCents ?? config.labelFeeCents ?? 800,
  );
  const labelFeeCents = isHaldenError || cappedItemCents === 0 ? 0 : configuredLabelFee;
  const baseAfterLabel = Math.max(0, cappedItemCents - labelFeeCents);
  rules.push("R5");

  const isGift = Boolean(facts.is_gift || item.is_gift || order.is_gift);

  let action: PolicyAction;
  let bonusCreditCents = 0;
  let amountCents = baseAfterLabel;

  if (isGift) {
    action = "store_credit";
    rules.unshift("R8");
  } else if (!inWindow) {
    if (facts.wants_exchange) {
      action = "exchange";
      rules.unshift("R2");
    } else {
      action = "store_credit";
      bonusCreditCents =
        config.lateCreditBonusPct > 0
          ? Math.round((baseAfterLabel * config.lateCreditBonusPct) / 100)
          : 0;
      amountCents = baseAfterLabel + bonusCreditCents;
      rules.unshift("R2");
    }
  } else if (facts.wants_exchange) {
    action = "exchange";
    rules.unshift("R1");
  } else {
    action = "refund";
    rules.unshift("R1");
  }

  // R10 Approval: > approvalLimitCents ($250 v1, $150 v2)
  const requiresApproval =
    (action === "refund" || action === "store_credit") &&
    amountCents > config.approvalLimitCents;
  if (requiresApproval) {
    rules.push("R10");
  }

  return {
    ticket_id,
    order_id: order.order_id,
    line_id: item.line_id,
    sku: item.sku,
    customer_id: order.customer_id,
    action,
    amount_cents: amountCents,
    shipping_refund_cents: shippingRefundCents,
    restocking_fee_cents: incompleteDeductionCents,
    label_fee_cents: labelFeeCents,
    bonus_credit_cents: bonusCreditCents,
    requires_approval: requiresApproval,
    is_halden_error: isHaldenError,
    free_label: isHaldenError,
    days_since_delivery: deliveryDays,
    rules,
    reason: buildDecisionReason(action, rules, amountCents, requiresApproval),
  };
}

function buildDecisionReason(
  action: PolicyAction,
  rules: string[],
  amountCents: number,
  requiresApproval: boolean,
): string {
  const formatted = `$${(amountCents / 100).toFixed(2)}`;
  const cited = rules.join(", ");
  if (requiresApproval) {
    return `${action} of ${formatted} requires supervisor approval per ${cited}.`;
  }
  return `Approved ${action} of ${formatted} per ${cited}.`;
}

export function mergePolicyConfig(
  base: PolicyConfig,
  overrides: Partial<PolicyConfig>,
): PolicyConfig {
  return {
    ...base,
    ...overrides,
    nonReturnableCategories:
      overrides.nonReturnableCategories ?? base.nonReturnableCategories ?? [],
  };
}

/**
 * Deterministically parses v2 policy overrides from change-order `request_text`
 * and optional stakeholder answers.
 */
export function parseV2PolicyOverrides(text: string): Partial<PolicyConfig> {
  const overrides: Partial<PolicyConfig> = {};

  const returnWindowMatch =
    /(?:return\s+window(?:\s+to|\s+of|:)?\s+(\d+)\s*days?|(\d+)[\s-]+day\s+return\s+window|others\s+(\d+)\s*days?)/i.exec(
      text,
    );
  if (returnWindowMatch) {
    const days = Number(returnWindowMatch[1] ?? returnWindowMatch[2] ?? returnWindowMatch[3]);
    if (Number.isFinite(days) && days > 0) {
      overrides.returnWindowDays = days;
    }
  }

  const holidayWindowMatch =
    /(?:holiday\s+(?:return\s+)?window(?:\s+to|\s+of|:)?\s+(\d+)\s*days?|(\d+)[\s-]+day\s+(?:holiday|full-refund)\s+window|nov\s*15[^.\n]*?(\d+)[\s-]+day)/i.exec(
      text,
    );
  if (holidayWindowMatch) {
    const days = Number(holidayWindowMatch[1] ?? holidayWindowMatch[2] ?? holidayWindowMatch[3]);
    if (Number.isFinite(days) && days > 0) {
      overrides.holidayWindowDays = days;
    }
  }

  const restockingMatch =
    /(?:restocking\s+fee(?:\s+to|\s+of|:)?\s+(\d+)\s*%|(\d+)\s*%\s+restocking\s+fee)/i.exec(
      text,
    );
  if (restockingMatch) {
    const pct = Number(restockingMatch[1] ?? restockingMatch[2]);
    if (Number.isFinite(pct) && pct >= 0 && pct <= 100) {
      overrides.openedRestockingFeePct = pct;
    }
  }

  const bonusMatch =
    /(?:(?:late|store)\s+credit\s+bonus(?:\s+to|\s+of|:)?\s+\+?(\d+)\s*%|\+?(\d+)\s*%\s+(?:bonus|(?:late|store)\s+credit\s+bonus))/i.exec(
      text,
    );
  if (bonusMatch) {
    const pct = Number(bonusMatch[1] ?? bonusMatch[2]);
    if (Number.isFinite(pct) && pct >= 0 && pct <= 100) {
      overrides.lateCreditBonusPct = pct;
    }
  }

  const labelFeeMatch =
    /(?:label\s+fee(?:\s+of|\s+to|:)?\s+\$(\d+(?:\.\d{1,2})?)|\$(\d+(?:\.\d{1,2})?)\s+label\s+fee)/i.exec(
      text,
    );
  if (labelFeeMatch) {
    const dollars = Number(labelFeeMatch[1] ?? labelFeeMatch[2]);
    if (Number.isFinite(dollars) && dollars >= 0) {
      overrides.labelFeeCents = Math.round(dollars * 100);
    }
  }

  const approvalMatch =
    /(?:approval\s+(?:limit|threshold)(?:\s+drops\s+to|\s+to|\s+of|:)?\s+\$(\d+(?:\.\d{1,2})?)|\$(\d+(?:\.\d{1,2})?)\s+approval\s+(?:limit|threshold))/i.exec(
      text,
    );
  if (approvalMatch) {
    const dollars = Number(approvalMatch[1] ?? approvalMatch[2]);
    if (Number.isFinite(dollars) && dollars >= 0) {
      overrides.approvalLimitCents = Math.round(dollars * 100);
    }
  }

  const nonReturnableMatch =
    /(?:non[\s-]?returnable(?:\s+categor(?:y|ies))?(?:\s+include|\s+are|:)?\s+([a-z0-9_,\s-]+?)(?:\.|$|;))/i.exec(
      text,
    );
  if (nonReturnableMatch) {
    const cats = nonReturnableMatch[1]
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter((s) => s.length > 0 && s !== "and");
    if (cats.length > 0) {
      overrides.nonReturnableCategories = cats;
    }
  }

  return overrides;
}

