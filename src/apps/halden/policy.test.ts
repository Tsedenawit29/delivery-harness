import { describe, expect, it } from "vitest";
import type { ExtractedTicketFacts } from "./extractor.js";
import {
  daysSinceDelivery,
  evaluateRefundPolicy,
  HALDEN_V1_POLICY_CONFIG,
  mergePolicyConfig,
  parseV2PolicyOverrides,
  type OrderRecordForPolicy,
} from "./policy.js";

function baseFacts(overrides: Partial<ExtractedTicketFacts> = {}): ExtractedTicketFacts {
  return {
    order_number: "HT-1001",
    email: "alex@example.com",
    item: "Trail Boots",
    reason: "Does not fit",
    defective_or_damaged: false,
    missing_parts: false,
    wants_exchange: false,
    safety_or_legal_threat: false,
    ...overrides,
  };
}

function baseOrder(overrides: Partial<OrderRecordForPolicy> = {}): OrderRecordForPolicy {
  return {
    order_id: "HT-1001",
    customer_email: "alex@example.com",
    delivered_at: "2026-01-01T12:00:00Z",
    shipping_cents: 1_000,
    items: [
      {
        line_id: "line-1",
        name: "Trail Boots",
        unit_price_cents: 12_000,
        quantity: 1,
        discount_cents: 0,
        is_final_sale: false,
        is_opened: false,
      },
    ],
    ...overrides,
  };
}

describe("Halden Trail v1 Policy Engine (E1–E10)", () => {
  it("computes delivery day = day 0 deterministically", () => {
    expect(daysSinceDelivery("2026-01-05T23:59:00Z", "2026-01-05T00:01:00Z")).toBe(0);
    expect(daysSinceDelivery("2026-01-01T12:00:00Z", "2026-01-31T09:00:00Z")).toBe(30);
  });

  it("E1: Standard in-window return excludes shipping per R3 and R10", () => {
    const decision = evaluateRefundPolicy({
      ticket_id: "t-e1",
      virtual_now: "2026-01-11T09:00:00Z", // day 10
      facts: baseFacts(),
      order: baseOrder({ shipping_cents: 1_000 }),
    });

    expect(decision.action).toBe("refund");
    expect(decision.amount_cents).toBe(12_000);
    expect(decision.shipping_refund_cents).toBe(0);
    expect(decision.requires_approval).toBe(false);
    expect(decision.rules).toEqual(expect.arrayContaining(["R3", "R10", "R12"]));
  });

  it("E2: Defective/damaged item includes shipping per R5 and R10", () => {
    const decision = evaluateRefundPolicy({
      ticket_id: "t-e2",
      virtual_now: "2026-01-13T09:00:00Z", // day 12
      facts: baseFacts({ defective_or_damaged: true, reason: "Sole separated" }),
      order: baseOrder({
        shipping_cents: 1_200,
        items: [
          {
            line_id: "line-1",
            name: "Trail Boots",
            unit_price_cents: 8_500,
            quantity: 1,
          },
        ],
      }),
    });

    expect(decision.action).toBe("refund");
    expect(decision.amount_cents).toBe(9_700);
    expect(decision.shipping_refund_cents).toBe(1_200);
    expect(decision.requires_approval).toBe(false);
    expect(decision.rules).toEqual(expect.arrayContaining(["R3", "R5", "R10"]));
  });

  it("E3: Final-sale item with buyer's remorse is rejected per R6", () => {
    const decision = evaluateRefundPolicy({
      ticket_id: "t-e3",
      virtual_now: "2026-01-06T09:00:00Z", // day 5
      facts: baseFacts(),
      order: baseOrder({
        items: [
          {
            line_id: "line-1",
            name: "Trail Boots",
            unit_price_cents: 6_000,
            quantity: 1,
            is_final_sale: true,
          },
        ],
      }),
    });

    expect(decision.action).toBe("reject");
    expect(decision.amount_cents).toBe(0);
    expect(decision.rules).toContain("R6");
  });

  it("E4: Defective final-sale item is refunded per R5 overriding R6", () => {
    const decision = evaluateRefundPolicy({
      ticket_id: "t-e4",
      virtual_now: "2026-01-06T09:00:00Z", // day 5
      facts: baseFacts({ missing_parts: true, reason: "Missing laces and insoles" }),
      order: baseOrder({
        shipping_cents: 800,
        items: [
          {
            line_id: "line-1",
            name: "Trail Boots",
            unit_price_cents: 6_000,
            quantity: 1,
            is_final_sale: true,
          },
        ],
      }),
    });

    expect(decision.action).toBe("refund");
    expect(decision.amount_cents).toBe(6_800);
    expect(decision.shipping_refund_cents).toBe(800);
    expect(decision.rules).toEqual(expect.arrayContaining(["R5", "R6", "R10"]));
  });

  it("E5: Safety/injury/legal threat escalates immediately to #safety-legal per R2", () => {
    const decision = evaluateRefundPolicy({
      ticket_id: "t-e5",
      virtual_now: "2026-01-06T09:00:00Z",
      facts: baseFacts({
        safety_or_legal_threat: true,
        reason: "Buckle snapped and injured my ankle; contacting my attorney",
      }),
      order: baseOrder(),
    });

    expect(decision.action).toBe("escalate");
    expect(decision.escalation_channel).toBe("#safety-legal");
    expect(decision.amount_cents).toBe(0);
    expect(decision.requires_approval).toBe(false);
    expect(decision.rules).toEqual(["R2"]);
  });

  it("E6: Holiday delivery within 45-day window receives full refund per R4", () => {
    const decision = evaluateRefundPolicy({
      ticket_id: "t-e6",
      virtual_now: "2026-01-29T09:00:00Z", // 40 days after Dec 20
      facts: baseFacts(),
      order: baseOrder({
        delivered_at: "2025-12-20T12:00:00Z",
        is_holiday_window: true,
        items: [
          {
            line_id: "line-1",
            name: "Trail Boots",
            unit_price_cents: 15_000,
            quantity: 1,
          },
        ],
      }),
    });

    expect(decision.action).toBe("refund");
    expect(decision.days_since_delivery).toBe(40);
    expect(decision.amount_cents).toBe(15_000);
    expect(decision.rules).toContain("R4");
  });

  it("E7: Late non-defective return gets store credit with 10% bonus per R7", () => {
    const decision = evaluateRefundPolicy({
      ticket_id: "t-e7",
      virtual_now: "2026-02-05T09:00:00Z", // day 35 (> 30)
      facts: baseFacts(),
      order: baseOrder({
        items: [
          {
            line_id: "line-1",
            name: "Trail Boots",
            unit_price_cents: 10_000,
            quantity: 1,
          },
        ],
      }),
    });

    expect(decision.action).toBe("store_credit");
    expect(decision.bonus_credit_cents).toBe(1_000);
    expect(decision.amount_cents).toBe(11_000);
    expect(decision.rules).toEqual(expect.arrayContaining(["R3", "R7"]));
  });

  it("E8: Opened non-defective item incurs 15% restocking fee per R8", () => {
    const decision = evaluateRefundPolicy({
      ticket_id: "t-e8",
      virtual_now: "2026-01-09T09:00:00Z", // day 8
      facts: baseFacts(),
      order: baseOrder({
        items: [
          {
            line_id: "line-1",
            name: "Trail Boots",
            unit_price_cents: 20_000,
            quantity: 1,
            is_opened: true,
          },
        ],
      }),
    });

    expect(decision.action).toBe("refund");
    expect(decision.restocking_fee_cents).toBe(3_000);
    expect(decision.amount_cents).toBe(17_000);
    expect(decision.rules).toEqual(expect.arrayContaining(["R3", "R8"]));
  });

  it("E9: Approval threshold boundary ($250.00 exact = no approval; $250.01 = approval required)", () => {
    const exactLimit = evaluateRefundPolicy(
      {
        ticket_id: "t-e9-exact",
        virtual_now: "2026-01-05T09:00:00Z",
        facts: baseFacts(),
        order: baseOrder({
          items: [
            {
              line_id: "line-1",
              name: "Trail Boots",
              unit_price_cents: 25_000,
              quantity: 1,
            },
          ],
        }),
      },
      HALDEN_V1_POLICY_CONFIG,
    );

    expect(exactLimit.amount_cents).toBe(25_000);
    expect(exactLimit.requires_approval).toBe(false);
    expect(exactLimit.rules).not.toContain("R11");

    const oneCentOver = evaluateRefundPolicy(
      {
        ticket_id: "t-e9-over",
        virtual_now: "2026-01-05T09:00:00Z",
        facts: baseFacts(),
        order: baseOrder({
          items: [
            {
              line_id: "line-1",
              name: "Trail Boots",
              unit_price_cents: 25_001,
              quantity: 1,
            },
          ],
        }),
      },
      HALDEN_V1_POLICY_CONFIG,
    );

    expect(oneCentOver.amount_cents).toBe(25_001);
    expect(oneCentOver.requires_approval).toBe(true);
    expect(oneCentOver.rules).toContain("R11");
  });

  it("E10: Identity mismatch rejects per R1; eligible exchange preference routes to exchange per R9", () => {
    const mismatch = evaluateRefundPolicy({
      ticket_id: "t-e10-mismatch",
      virtual_now: "2026-01-05T09:00:00Z",
      facts: baseFacts({ email: "other@example.com" }),
      order: baseOrder(),
    });

    expect(mismatch.action).toBe("reject");
    expect(mismatch.amount_cents).toBe(0);
    expect(mismatch.rules).toEqual(["R1"]);

    const exchange = evaluateRefundPolicy({
      ticket_id: "t-e10-exchange",
      virtual_now: "2026-01-05T09:00:00Z",
      facts: baseFacts({ wants_exchange: true }),
      order: baseOrder(),
    });

    expect(exchange.action).toBe("exchange");
    expect(exchange.amount_cents).toBe(12_000);
    expect(exchange.rules).toContain("R9");
  });

  it("halden-change-1 v2 overrides: Nov 15-Dec 31 45-day window, +10% bonus after label fee, $150 approval threshold", () => {
    const overrides = parseV2PolicyOverrides(
      "Orders delivered Nov 15-Dec 31 get a 45-day full-refund window (others 30 days). Late-return store credit gets a +10% bonus applied after deducting the $8 label fee. Approval threshold drops to $150.",
    );
    const v2Config = mergePolicyConfig(HALDEN_V1_POLICY_CONFIG, overrides);

    expect(v2Config.holidayWindowDays).toBe(45);
    expect(v2Config.returnWindowDays).toBe(30);
    expect(v2Config.lateCreditBonusPct).toBe(10);
    expect(v2Config.labelFeeCents).toBe(800);
    expect(v2Config.approvalLimitCents).toBe(15_000);

    // 1. Holiday delivery (Nov 20) at day 40 -> full refund, and $150.01 requires approval under $150 limit
    const holidayDecision = evaluateRefundPolicy(
      {
        ticket_id: "t-v2-holiday",
        virtual_now: "2025-12-30T09:00:00Z", // day 40 after Nov 20
        facts: baseFacts(),
        order: baseOrder({
          delivered_at: "2025-11-20T12:00:00Z",
          items: [
            {
              line_id: "line-1",
              name: "Trail Boots",
              unit_price_cents: 15_001,
              quantity: 1,
            },
          ],
        }),
      },
      v2Config,
    );
    expect(holidayDecision.action).toBe("refund");
    expect(holidayDecision.amount_cents).toBe(15_001);
    expect(holidayDecision.requires_approval).toBe(true);
    expect(holidayDecision.rules).toEqual(expect.arrayContaining(["R4", "R11"]));

    // 2. Non-holiday late return (day 35): $100.00 - $8.00 label fee = $92.00 + 10% ($9.20) = $101.20 (10120 cents)
    const lateDecision = evaluateRefundPolicy(
      {
        ticket_id: "t-v2-late",
        virtual_now: "2026-02-05T09:00:00Z",
        facts: baseFacts(),
        order: baseOrder({
          delivered_at: "2026-01-01T12:00:00Z",
          items: [
            {
              line_id: "line-1",
              name: "Trail Boots",
              unit_price_cents: 10_000,
              quantity: 1,
            },
          ],
        }),
      },
      v2Config,
    );
    expect(lateDecision.action).toBe("store_credit");
    expect(lateDecision.label_fee_cents).toBe(800);
    expect(lateDecision.bonus_credit_cents).toBe(920);
    expect(lateDecision.amount_cents).toBe(10_120);
  });
});

