import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ContractHandlers } from "./handlers.js";
import { createStore, HarnessStore } from "../storage/db.js";

const noopLog = () => {};

describe("ContractHandlers (Factory contract v1)", () => {
  let store: HarnessStore;
  let handlers: ContractHandlers;

  beforeEach(() => {
    store = createStore(":memory:");
    handlers = new ContractHandlers(store, noopLog);
  });

  afterEach(() => {
    handlers.dispose();
    store.close();
  });

  it("describe returns contract v1 metadata", () => {
    expect(handlers.describe()).toEqual({
      contract_version: "1",
      name: "verified-delivery-harness",
      version: "0.1.0",
    });
  });

  it("submit_order validates payload, deduplicates on order_id, and updates status via worker", async () => {
    const first = handlers.submitOrder({
      order_id: "ord-123",
      run_id: "run-1",
      kind: "refund_desk",
      product_id: "halden-refund-desk",
      world: { world_id: "w-1", mcp_url: "https://example.test/mcp" },
    });

    expect(first).toEqual({ accepted: true, product_id: "halden-refund-desk" });

    // Duplicate order_id returns accepted without overwriting
    const duplicate = handlers.submitOrder({
      order_id: "ord-123",
      kind: "refund_desk",
      product_id: "other-product",
    });
    expect(duplicate).toEqual({ accepted: true, product_id: "halden-refund-desk" });

    // Invalid payload throws ZodError
    expect(() => handlers.submitOrder({ kind: "refund_desk" })).toThrow();

    // Background worker stub transitions order to live/active
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(handlers.orderStatus({ order_id: "ord-123" })).toEqual({
      state: "live",
      stage: "active",
      release: "0.1.0",
    });

    // Missing order returns failed state with note and no null/undefined fields
    const missing = handlers.orderStatus({ order_id: "ord-missing" });
    expect(missing).toEqual({
      state: "failed",
      note: "Order not found",
    });
    expect(Object.values(missing).every((v) => v !== null && v !== undefined)).toBe(true);
  });

  it("deliver caches exact response by request_id for idempotency", () => {
    handlers.submitOrder({
      order_id: "ord-456",
      kind: "refund_desk",
      product_id: "halden-refund-desk",
      release_version: "0.1.0",
    });

    const first = handlers.deliver({
      request_id: "req-1",
      order_id: "ord-456",
      action: "issue_refund",
    });
    const second = handlers.deliver({
      request_id: "req-1",
      order_id: "ord-456",
      action: "different_action_ignored",
    });

    expect(first).toEqual(second);
    expect(first).toEqual({
      request_id: "req-1",
      status: "handled",
      served_by_version: "0.1.0",
      summary: "Handled by Halden Trail refund desk (issue_refund)",
    });
  });

  it("webhook deduplicates on webhook_id and event_id and dispatches known events", () => {
    handlers.submitOrder({
      order_id: "ord-789",
      kind: "refund_desk",
      product_id: "halden-refund-desk",
    });

    const approval = handlers.webhook({
      webhook_id: "wh-1",
      event_id: "evt-1",
      event_type: "approval.decided",
      order_id: "ord-789",
    });
    expect(approval).toEqual({
      received: true,
      deduplicated: false,
      webhook_id: "wh-1",
      event_id: "evt-1",
      event_type: "approval.decided",
      handled: true,
    });
    expect(handlers.orderStatus({ order_id: "ord-789" })).toEqual({
      state: "live",
      stage: "approved",
      release: "0.1.0",
    });

    // Same event_id with a different webhook_id is deduplicated
    const dupByEvent = handlers.webhook({
      webhook_id: "wh-2",
      event_id: "evt-1",
      event_type: "approval.decided",
      order_id: "ord-789",
    });
    expect(dupByEvent.deduplicated).toBe(true);

    const settled = handlers.webhook({
      webhook_id: "wh-3",
      event_id: "evt-2",
      event_type: "refund.settled",
      order_id: "ord-789",
    });
    expect(settled.handled).toBe(true);
    expect(handlers.orderStatus({ order_id: "ord-789" })).toEqual({
      state: "live",
      stage: "settled",
      release: "0.1.0",
    });
  });
});

