import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

    // Duplicate run_id:order_id returns accepted without overwriting
    const duplicate = handlers.submitOrder({
      order_id: "ord-123",
      run_id: "run-1",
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

  it("new_product worker runs discovery, saves mold.json, calls mark_build_complete, and transitions to live", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "harness-mold-"));
    const moldPath = join(tempDir, "mold.json");
    const observedStates: string[] = [];

    const mockWorldClient = {
      view: vi.fn().mockResolvedValue({
        location: "halden_trail",
        personas: [
          { persona_id: "p_rosa" },
          { persona_id: "p_tomas" },
          { persona_id: "p_ivy" },
        ],
      }),
      askPerson: vi.fn().mockImplementation(async (personaId: string, question: string) => {
        if (personaId === "p_tomas") {
          throw new Error("persona temporarily unavailable");
        }
        return {
          persona_id: personaId,
          question,
          answer: `${personaId} answer`,
        };
      }),
      markBuildComplete: vi.fn().mockResolvedValue({ ok: true }),
      close: vi.fn().mockResolvedValue(undefined),
    };

    const origUpdate = store.updateOrderStatusByKey.bind(store);
    vi.spyOn(store, "updateOrderStatusByKey").mockImplementation((key, state, stage, release) => {
      observedStates.push(state);
      return origUpdate(key, state, stage, release);
    });

    const newProductHandlers = new ContractHandlers(store, noopLog, {
      moldPath,
      worldClientFactory: () => mockWorldClient,
    });

    try {
      const res = newProductHandlers.submitOrder({
        order_id: "ord-np-1",
        kind: "new_product",
        product_id: "halden-refund-desk",
        world: {
          mcp_url: "https://world.test/mcp",
          factory_token: "f-tok",
        },
      });
      expect(res).toEqual({ accepted: true, product_id: "halden-refund-desk" });

      await new Promise((resolve) => setTimeout(resolve, 60));

      expect(observedStates).toEqual([
        "discovering",
        "building",
        "testing",
        "deploying",
        "live",
      ]);
      expect(mockWorldClient.view).toHaveBeenCalledTimes(1);
      expect(mockWorldClient.askPerson.mock.calls.map((c) => c[0])).toEqual([
        "p_rosa",
        "p_tomas",
        "p_ivy",
      ]);
      expect(mockWorldClient.markBuildComplete).toHaveBeenCalledWith("ord-np-1", {
        version: "1.0.0",
        product_id: "halden-refund-desk",
      });
      expect(mockWorldClient.close).toHaveBeenCalledTimes(1);

      const mold = JSON.parse(readFileSync(moldPath, "utf8")) as Record<string, unknown>;
      expect(mold.order_id).toBe("ord-np-1");
      expect(mold.version).toBe("1.0.0");
      expect(mold.world_view).toMatchObject({ location: "halden_trail" });
      expect(Object.keys(mold.people as Record<string, unknown>)).toEqual([
        "p_rosa",
        "p_tomas",
        "p_ivy",
      ]);

      expect(newProductHandlers.orderStatus({ order_id: "ord-np-1" })).toEqual({
        state: "live",
        stage: "active",
        release: "1.0.0",
      });
    } finally {
      newProductHandlers.dispose();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("scopes submit_order and deliver idempotency to run_id/product_id while order_status returns most recent", () => {
    const r1 = handlers.submitOrder({
      run_id: "run-A",
      order_id: "shared-ord",
      kind: "product",
      product_id: "prod-A",
      release_version: "1.0.0",
    });
    const r2 = handlers.submitOrder({
      run_id: "run-B",
      order_id: "shared-ord",
      kind: "product",
      product_id: "prod-B",
      release_version: "2.0.0",
    });

    expect(r1).toEqual({ accepted: true, product_id: "prod-A" });
    expect(r2).toEqual({ accepted: true, product_id: "prod-B" });
    expect(handlers.orderStatus({ order_id: "shared-ord" }).release).toBe("2.0.0");

    const d1 = handlers.deliver({
      run_id: "run-A",
      product_id: "prod-A",
      request_id: "req-shared",
      action: "first",
    });
    const d2 = handlers.deliver({
      run_id: "run-B",
      product_id: "prod-B",
      request_id: "req-shared",
      action: "second",
    });
    const d2Repeat = handlers.deliver({
      run_id: "run-B",
      product_id: "prod-B",
      request_id: "req-shared",
      action: "ignored",
    });

    expect(d1.summary).toContain("(first)");
    expect(d2.summary).toContain("(second)");
    expect(d2Repeat).toEqual(d2);
  });
});

