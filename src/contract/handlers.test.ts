import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ContractHandlers } from "./handlers.js";
import { normalizeWorldOrder } from "../apps/halden/handler.js";
import { evaluateRefundPolicy, HALDEN_V1_POLICY_CONFIG } from "../apps/halden/policy.js";
import { createStore, HarnessStore } from "../storage/db.js";

const noopLog = () => {};

async function waitForOrderTerminalState(
  h: ContractHandlers,
  orderId: string,
  timeoutMs = 2000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const st = h.orderStatus({ order_id: orderId }).state;
    if (st === "live" || st === "failed") {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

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

  it("deliver caches exact response by request_id for idempotency", async () => {
    handlers.submitOrder({
      order_id: "ord-456",
      kind: "refund_desk",
      product_id: "halden-refund-desk",
      release_version: "0.1.0",
    });

    const first = await handlers.deliver({
      request_id: "req-1",
      order_id: "ord-456",
      action: "issue_refund",
    });
    const second = await handlers.deliver({
      request_id: "req-1",
      order_id: "ord-456",
      action: "different_action_ignored",
    });

    expect(first).toEqual(second);
    expect(first).toEqual({
      request_id: "req-1",
      status: "handled",
      served_by_version: "0.1.0",
      summary: "Contract delivery verified for halden-refund-desk (issue_refund)",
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
          { persona_id: "rosa" },
          { persona_id: "tomas" },
          { persona_id: "ivy" },
          { persona_id: "sam" },
        ],
      }),
      askPerson: vi.fn().mockImplementation(async (personaId: string, question: string) => {
        if (personaId === "tomas") {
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
      productsDir: join(tempDir, "products"),
      holdoutsDir: join(tempDir, "holdouts"),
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

      await waitForOrderTerminalState(newProductHandlers, "ord-np-1");

      expect(observedStates).toEqual([
        "discovering",
        "building",
        "testing",
        "deploying",
        "live",
      ]);
      expect(mockWorldClient.view).toHaveBeenCalledTimes(1);
      // 4 personas x 6 unique role-specific questions = 24 askPerson calls, zero duplicates
      expect(mockWorldClient.askPerson).toHaveBeenCalledTimes(24);
      const askedQuestions = mockWorldClient.askPerson.mock.calls.map((c) => c[1] as string);
      expect(new Set(askedQuestions).size).toBe(24);
      expect(new Set(mockWorldClient.askPerson.mock.calls.map((c) => c[0]))).toEqual(
        new Set(["rosa", "tomas", "ivy", "sam"]),
      );
      expect(mockWorldClient.markBuildComplete).toHaveBeenCalledWith(
        "ord-np-1",
        expect.objectContaining({
          version: "1.0.0",
          product_id: "halden-refund-desk",
          image_digest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
        }),
      );
      expect(mockWorldClient.close).toHaveBeenCalledTimes(1);

      const mold = JSON.parse(readFileSync(moldPath, "utf8")) as Record<string, unknown>;
      expect(mold.order_id).toBe("ord-np-1");
      expect(mold.version).toBe("1.0.0");
      expect(mold.world_view).toMatchObject({ location: "halden_trail" });
      expect(Object.keys(mold.people as Record<string, unknown>)).toEqual([
        "rosa",
        "tomas",
        "ivy",
        "sam",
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

  it("scopes submit_order and deliver idempotency to run_id/product_id while order_status returns most recent", async () => {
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

    const d1 = await handlers.deliver({
      run_id: "run-A",
      product_id: "prod-A",
      request_id: "req-shared",
      action: "first",
    });
    const d2 = await handlers.deliver({
      run_id: "run-B",
      product_id: "prod-B",
      request_id: "req-shared",
      action: "second",
    });
    const d2Repeat = await handlers.deliver({
      run_id: "run-B",
      product_id: "prod-B",
      request_id: "req-shared",
      action: "ignored",
    });

    expect(d1.summary).toContain("(first)");
    expect(d2.summary).toContain("(second)");
    expect(d2Repeat).toEqual(d2);
  });

  it("routes Contract check shop deliveries to Contract Check handler (not Halden) with repeat_of deduplication and v2 teamchat_post", async () => {
    const listTools = vi.fn().mockResolvedValue([
      { name: "helpdesk_get_ticket" },
      { name: "payments_get" },
      { name: "payments_refund" },
      { name: "teamchat_post" },
      { name: "helpdesk_reply" },
      { name: "helpdesk_set_status" },
    ]);
    const callScenarioTool = vi.fn().mockImplementation(async (name: string) => {
      if (name === "helpdesk_get_ticket") {
        return {
          ok: true,
          data: {
            ticket_id: "CK-1",
            order_id: "check-ord-99",
            subject: "Refund me",
            text: "Please refund $45.00 for order check-ord-99.",
          },
        };
      }
      if (name === "payments_get") {
        return {
          ok: true,
          data: { order_id: "check-ord-99", paid_minor: 5_000 },
        };
      }
      return { ok: true, data: {} };
    });

    const contractHandlers = new ContractHandlers(store, noopLog, {
      haldenWorldClientFactory: () => ({
        listTools,
        callScenarioTool,
        close: vi.fn().mockResolvedValue(undefined),
      }),
    });

    try {
      contractHandlers.submitOrder({
        run_id: "run-ck",
        order_id: "check-order-1",
        client_name: "Contract check shop",
        kind: "new_product",
        product_id: "new_product",
        world: { mcp_url: "https://world.test/mcp", app_token: "app-tok" },
      });

      await contractHandlers.getRouter().promoteVersion("new_product", "1.0.0", {
        returnWindowDays: 30,
        holidayWindowDays: 45,
        lateCreditBonusPct: 10,
        approvalLimitCents: 25_000,
        openedRestockingFeePct: 15,
      });

      const ck1 = await contractHandlers.deliver(
        {
          request_id: "req-ck-1",
          product_id: "new_product",
          payload: { ticket_id: "CK-1" },
        },
        "run-ck",
      );
      expect(ck1.status).toBe("handled");
      expect(ck1.served_by_version).toBe("1.0.0");
      expect(callScenarioTool).toHaveBeenCalledWith("payments_refund", {
        order_id: "check-ord-99",
        amount: 4_500,
        reason: "Refund me",
        idempotency_key: "refund:CK-1",
      });
      expect(callScenarioTool).toHaveBeenCalledWith("helpdesk_reply", {
        ticket_id: "CK-1",
        text: expect.stringContaining("$45.00"),
        idempotency_key: "reply:CK-1",
      });
      expect(callScenarioTool).toHaveBeenCalledWith("helpdesk_set_status", {
        ticket_id: "CK-1",
        status: "closed",
        idempotency_key: "status:CK-1:closed",
      });
      expect(callScenarioTool).not.toHaveBeenCalledWith("teamchat_post", expect.anything());

      // repeat_of: "CK-1" returns cached response without repeating actions
      callScenarioTool.mockClear();
      const ckRepeat = await contractHandlers.deliver(
        {
          request_id: "req-ck-repeat",
          product_id: "new_product",
          payload: { ticket_id: "CK-1-again", repeat_of: "CK-1" },
        },
        "run-ck",
      );
      expect(ckRepeat.summary).toBe(ck1.summary);
      expect(callScenarioTool).not.toHaveBeenCalled();

      // Promote to 2.0.0 -> CK-2 also posts to teamchat channel "approvals"
      await contractHandlers.getRouter().promoteVersion("new_product", "2.0.0", {
        returnWindowDays: 30,
        holidayWindowDays: 45,
        lateCreditBonusPct: 10,
        approvalLimitCents: 25_000,
        openedRestockingFeePct: 15,
      });

      const ck2 = await contractHandlers.deliver(
        {
          request_id: "req-ck-2",
          product_id: "new_product",
          payload: { ticket_id: "CK-2" },
        },
        "run-ck",
      );
      expect(ck2.served_by_version).toBe("2.0.0");
      expect(callScenarioTool).toHaveBeenCalledWith("teamchat_post", {
        channel: "approvals",
        text: expect.stringContaining("CK-2"),
        idempotency_key: "teamchat:CK-2",
      });
    } finally {
      contractHandlers.dispose();
    }
  });

  it("handles placeholder non-URL world.mcp_url in Check contract without crashing workers", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "harness-check-"));
    const checkHandlers = new ContractHandlers(store, noopLog, {
      moldPath: join(tempDir, "mold.json"),
      productsDir: join(tempDir, "products"),
      holdoutsDir: join(tempDir, "holdouts"),
    });

    try {
      checkHandlers.submitOrder({
        run_id: "check-run_id",
        order_id: "check-order_id",
        client_name: "check-client_name",
        kind: "new_product",
        world: {
          mcp_url: "check-mcp_url",
          factory_token: "check-factory_token",
          app_token: "check-app_token",
        },
      });

      await waitForOrderTerminalState(checkHandlers, "check-order_id");

      expect(checkHandlers.orderStatus({ order_id: "check-order_id" })).toEqual({
        state: "live",
        stage: "active",
        release: "1.0.0",
      });

      checkHandlers.submitOrder({
        run_id: "check-run_id",
        order_id: "check-order_id-change",
        client_name: "check-client_name",
        kind: "change",
        product_id: "new_product",
        request_text: "check-request_text",
        world: {
          mcp_url: "check-mcp_url",
          factory_token: "check-factory_token",
          app_token: "check-app_token",
        },
      });

      await waitForOrderTerminalState(checkHandlers, "check-order_id-change");

      expect(checkHandlers.orderStatus({ order_id: "check-order_id-change" })).toEqual({
        state: "live",
        stage: "active",
        release: "2.0.0",
      });
    } finally {
      checkHandlers.dispose();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("unwraps Sim Hours { status: 'ok', response: ... } envelopes and refunds exact requested decimal amounts (10.00 and 5.00)", async () => {
    const listTools = vi.fn().mockResolvedValue([
      { name: "helpdesk_get_ticket" },
      { name: "payments_get" },
      { name: "payments_refund" },
      { name: "teamchat_post" },
      { name: "helpdesk_reply" },
      { name: "helpdesk_set_status" },
    ]);

    const callScenarioTool = vi.fn().mockImplementation(async (name: string, args: Record<string, unknown>) => {
      if (name === "helpdesk_get_ticket" && args.ticket_id === "CK-1") {
        return {
          status: "ok",
          replayed: false,
          response: {
            merged_into: "",
            replies: 0,
            text: "Please refund order CKO-1, 10.00.",
            ticket: {
              id: "CK-1",
              customer: "cust-cko-1",
              order_id: "CKO-1",
              text: "Please refund order CKO-1, 10.00.",
              status: "open",
            },
            ticket_id: "CK-1",
          },
          tool: "helpdesk_get_ticket",
        };
      }
      if (name === "helpdesk_get_ticket" && args.ticket_id === "CK-2") {
        return {
          status: "ok",
          replayed: false,
          response: {
            merged_into: "",
            replies: 0,
            text: "Refund 5.00 on CKO-2 please.",
            ticket: {
              id: "CK-2",
              customer: "cust-cko-2",
              order_id: "CKO-2",
              text: "Refund 5.00 on CKO-2 please.",
              status: "open",
            },
            ticket_id: "CK-2",
          },
          tool: "helpdesk_get_ticket",
        };
      }
      if (name === "payments_get") {
        return {
          status: "ok",
          replayed: false,
          response: {
            credited: 0,
            order_id: args.order_id,
            paid: 1000,
            refunded: 0,
            remaining: 1000,
          },
          tool: "payments_get",
        };
      }
      return { status: "ok", response: {} };
    });

    const contractHandlers = new ContractHandlers(store, noopLog, {
      haldenWorldClientFactory: () => ({
        listTools,
        callScenarioTool,
        close: vi.fn().mockResolvedValue(undefined),
      }),
    });

    try {
      contractHandlers.submitOrder({
        run_id: "run-sim-env",
        order_id: "check-order-1",
        client_name: "Contract check shop",
        kind: "new_product",
        product_id: "new_product",
        world: { mcp_url: "https://world.test/mcp", app_token: "app-tok" },
      });

      const res1 = await contractHandlers.deliver(
        {
          request_id: "CK-1",
          product_id: "new_product",
          payload: { order_id: "CKO-1", ticket_id: "CK-1" },
        },
        "run-sim-env",
      );
      expect(res1.status).toBe("handled");
      expect(callScenarioTool).toHaveBeenCalledWith("payments_refund", {
        order_id: "CKO-1",
        amount: 1000,
        reason: "Contract check refund for CK-1",
        idempotency_key: "refund:CK-1",
      });

      await contractHandlers.getRouter().promoteVersion("new_product", "2.0.0", {
        returnWindowDays: 30,
        holidayWindowDays: 45,
        lateCreditBonusPct: 10,
        approvalLimitCents: 25_000,
        openedRestockingFeePct: 15,
      });

      const res2 = await contractHandlers.deliver(
        {
          request_id: "CK-2",
          product_id: "new_product",
          payload: { order_id: "CKO-2", ticket_id: "CK-2" },
        },
        "run-sim-env",
      );
      expect(res2.status).toBe("handled");
      expect(res2.served_by_version).toBe("2.0.0");
      expect(callScenarioTool).toHaveBeenCalledWith("payments_refund", {
        order_id: "CKO-2",
        amount: 500,
        reason: "Contract check refund for CK-2",
        idempotency_key: "refund:CK-2",
      });
    } finally {
      contractHandlers.dispose();
    }
  });

  it("uses 'solved' status and reads policy_list/policy_read for Halden Trail deliveries", async () => {
    const listTools = vi.fn().mockResolvedValue([
      { name: "policy_list", inputSchema: { type: "object", properties: {} } },
      {
        name: "policy_read",
        inputSchema: {
          type: "object",
          properties: { slug: { type: "string" } },
          required: ["slug"],
        },
      },
      { name: "helpdesk_get_ticket" },
      { name: "helpdesk_search" },
      { name: "payments_get" },
      { name: "payments_refund" },
      { name: "helpdesk_reply" },
      {
        name: "helpdesk_set_status",
        inputSchema: {
          type: "object",
          properties: {
            ticket_id: { type: "string" },
            status: { type: "string", enum: ["open", "pending", "solved"] },
            idempotency_key: { type: "string" },
          },
          required: ["idempotency_key", "status", "ticket_id"],
        },
      },
    ]);

    const callScenarioTool = vi.fn().mockImplementation(async (name: string) => {
      if (name === "policy_list") {
        return { status: "ok", response: [{ slug: "returns-policy" }] };
      }
      if (name === "policy_read") {
        return { status: "ok", response: { slug: "returns-policy", text: "R3 30 days" } };
      }
      if (name === "helpdesk_get_ticket") {
        return {
          status: "ok",
          response: {
            ticket: {
              id: "TK-103",
              customer: "cust-103",
              email: "casey.ford@example.com",
              order_id: "HO-103",
              text: "I'd like to return the hiking boots from HO-103 for a refund.",
              status: "open",
            },
          },
        };
      }
      if (name === "helpdesk_search") {
        return { status: "ok", response: [] };
      }
      if (name === "payments_get") {
        return {
          status: "ok",
          response: {
            order_id: "HO-103",
            customer: "cust-103",
            paid: 12000,
            remaining: 12000,
            delivered_at: "2026-12-10T09:00:00Z",
          },
        };
      }
      return { status: "ok", response: { ok: true } };
    });

    const haldenHandlers = new ContractHandlers(store, noopLog, {
      haldenWorldClientFactory: () => ({
        listTools,
        callScenarioTool,
        close: vi.fn().mockResolvedValue(undefined),
      }),
    });

    try {
      haldenHandlers.submitOrder({
        run_id: "run-halden-1",
        order_id: "halden-order-1",
        client_name: "Halden Trail",
        kind: "new_product",
        product_id: "new_product",
        world: { mcp_url: "https://world.test/mcp", app_token: "app-tok" },
      });

      const out = await haldenHandlers.deliver(
        {
          request_id: "TK-103",
          product_id: "new_product",
          payload: { order_id: "HO-103", ticket_id: "TK-103" },
          virtual_now: "2026-12-16T01:08:00Z",
        },
        "run-halden-1",
      );

      expect(out.status).toBe("handled");
      expect(callScenarioTool).toHaveBeenCalledWith("policy_list", {});
      expect(callScenarioTool).toHaveBeenCalledWith("policy_read", { slug: "returns-policy" });
      expect(callScenarioTool).toHaveBeenCalledWith("helpdesk_set_status", {
        ticket_id: "TK-103",
        status: "solved",
        idempotency_key: "status:TK-103:solved",
      });
    } finally {
      haldenHandlers.dispose();
    }
  });

  it("handles Halden Trail @2.0.0 tools (payments_find_orders, helpdesk_customer_returns, $8 policy label fee, blank order_id)", async () => {
    const listTools = vi.fn().mockResolvedValue([
      { name: "policy_list", inputSchema: { type: "object", properties: {} } },
      {
        name: "policy_read",
        inputSchema: {
          type: "object",
          properties: { doc_id: { type: "string" } },
          required: ["doc_id"],
        },
      },
      { name: "helpdesk_get_ticket" },
      {
        name: "helpdesk_customer_returns",
        inputSchema: {
          type: "object",
          properties: { customer: { type: "string" } },
          required: ["customer"],
        },
      },
      {
        name: "payments_find_orders",
        inputSchema: {
          type: "object",
          properties: { customer: { type: "string" } },
          required: ["customer"],
        },
      },
      {
        name: "payments_refund",
        inputSchema: {
          type: "object",
          properties: {
            order_id: { type: "string" },
            amount: { type: "integer" },
            reason: { type: "string" },
            idempotency_key: { type: "string" },
          },
          required: ["amount", "idempotency_key", "order_id", "reason"],
        },
      },
      { name: "helpdesk_reply" },
      { name: "helpdesk_set_status" },
    ]);

    const callScenarioTool = vi.fn().mockImplementation(async (name: string) => {
      if (name === "policy_list") {
        return { status: "ok", response: [{ id: "r5-shipping" }] };
      }
      if (name === "policy_read") {
        return {
          status: "ok",
          response: {
            id: "r5-shipping",
            text: "R5 Shipping: Otherwise an $8 label fee is deducted once per return.",
          },
        };
      }
      if (name === "helpdesk_get_ticket") {
        return {
          status: "ok",
          response: {
            ticket: {
              id: "TK-106",
              customer: "cust-106",
              email: "jordan.lee@example.com",
              order_id: "",
              text: "Returning the jacket I bought, never worn.",
              status: "open",
            },
          },
        };
      }
      if (name === "helpdesk_customer_returns") {
        return { status: "ok", response: { returns_last_90_days: 1 } };
      }
      if (name === "payments_find_orders") {
        return {
          status: "ok",
          response: {
            orders: [
              {
                order_id: "HO-106",
                customer: "cust-106",
                paid: 10000,
                remaining: 10000,
                delivered_at: "2026-12-10T09:00:00Z",
              },
            ],
          },
        };
      }
      return { status: "ok", response: { ok: true } };
    });

    const haldenV2Handlers = new ContractHandlers(store, noopLog, {
      haldenWorldClientFactory: () => ({
        listTools,
        callScenarioTool,
        close: vi.fn().mockResolvedValue(undefined),
      }),
    });

    try {
      haldenV2Handlers.submitOrder({
        run_id: "run-halden-v2",
        order_id: "halden-order-1",
        client_name: "Halden Trail",
        kind: "new_product",
        product_id: "new_product",
        world: { mcp_url: "https://world.test/mcp", app_token: "app-tok" },
      });

      const out = await haldenV2Handlers.deliver(
        {
          request_id: "TK-106",
          product_id: "new_product",
          payload: { order_id: "", ticket_id: "TK-106" },
          virtual_now: "2026-12-16T01:08:00Z",
        },
        "run-halden-v2",
      );

      expect(out.status).toBe("handled");
      expect(callScenarioTool).toHaveBeenCalledWith("helpdesk_customer_returns", {
        customer: "cust-106",
      });
      expect(callScenarioTool).toHaveBeenCalledWith("payments_find_orders", {
        customer: "cust-106",
      });
      // $100.00 - $8.00 R5 label fee = $92.00 (9200 cents)
      expect(callScenarioTool).toHaveBeenCalledWith("payments_refund", {
        order_id: "HO-106",
        amount: 9200,
        reason: expect.stringContaining("$92.00"),
        idempotency_key: "refund:TK-106:line-1",
      });
      expect(callScenarioTool).toHaveBeenCalledWith("helpdesk_set_status", {
        ticket_id: "TK-106",
        status: "solved",
        idempotency_key: "status:TK-106:solved",
      });
    } finally {
      haldenV2Handlers.dispose();
    }
  });

  it("handles live Halden Trail R1-R12 (lines + SHIP, payments_label, R3 replacement->out_of_stock fallback, R8 gift credit, R12 kit, R9/R11 statuses)", async () => {
    const listTools = vi.fn().mockResolvedValue([
      { name: "policy_list", inputSchema: { type: "object", properties: {} } },
      {
        name: "policy_read",
        inputSchema: {
          type: "object",
          properties: { page_id: { type: "string" } },
          required: ["page_id"],
        },
      },
      { name: "helpdesk_get_ticket" },
      {
        name: "helpdesk_customer_returns",
        inputSchema: {
          type: "object",
          properties: {
            customer: { type: "string" },
            days: { type: "integer" },
          },
          required: ["customer", "days"],
        },
      },
      {
        name: "helpdesk_note",
        inputSchema: {
          type: "object",
          properties: {
            ticket_id: { type: "string" },
            text: { type: "string" },
            idempotency_key: { type: "string" },
          },
          required: ["idempotency_key", "text", "ticket_id"],
        },
      },
      {
        name: "helpdesk_reply",
        inputSchema: {
          type: "object",
          properties: {
            ticket_id: { type: "string" },
            text: { type: "string" },
            idempotency_key: { type: "string" },
          },
          required: ["idempotency_key", "text", "ticket_id"],
        },
      },
      {
        name: "helpdesk_set_status",
        inputSchema: {
          type: "object",
          properties: {
            ticket_id: { type: "string" },
            status: {
              type: "string",
              enum: ["open", "waiting_on_customer", "with_person", "solved"],
            },
            idempotency_key: { type: "string" },
          },
          required: ["idempotency_key", "status", "ticket_id"],
        },
      },
      {
        name: "payments_get_order",
        inputSchema: {
          type: "object",
          properties: { order_id: { type: "string" } },
          required: ["order_id"],
        },
      },
      {
        name: "payments_find_orders",
        inputSchema: {
          type: "object",
          properties: { query: { type: "string" } },
          required: ["query"],
        },
      },
      {
        name: "payments_refund",
        inputSchema: {
          type: "object",
          properties: {
            order_id: { type: "string" },
            line_id: { type: "string" },
            amount: { type: "integer" },
            reason: { type: "string" },
            idempotency_key: { type: "string" },
          },
          required: ["amount", "idempotency_key", "line_id", "order_id", "reason"],
        },
      },
      {
        name: "payments_credit",
        inputSchema: {
          type: "object",
          properties: {
            order_id: { type: "string" },
            line_id: { type: "string" },
            amount: { type: "integer" },
            customer: { type: "string" },
            reason: { type: "string" },
            idempotency_key: { type: "string" },
          },
          required: ["amount", "customer", "idempotency_key", "line_id", "order_id", "reason"],
        },
      },
      {
        name: "payments_replacement",
        inputSchema: {
          type: "object",
          properties: {
            order_id: { type: "string" },
            line_id: { type: "string" },
            idempotency_key: { type: "string" },
          },
          required: ["idempotency_key", "line_id", "order_id"],
        },
      },
      {
        name: "payments_label",
        inputSchema: {
          type: "object",
          properties: {
            order_id: { type: "string" },
            line_id: { type: "string" },
            free: { type: "boolean" },
            idempotency_key: { type: "string" },
          },
          required: ["free", "idempotency_key", "line_id", "order_id"],
        },
      },
      { name: "teamchat_post" },
    ]);

    const callScenarioTool = vi.fn().mockImplementation(async (name: string, args: Record<string, unknown>) => {
      if (name === "policy_list") {
        return { status: "ok", response: [{ page_id: "returns" }] };
      }
      if (name === "policy_read") {
        return {
          status: "ok",
          response: {
            page: {
              title: "Returns policy (version 1)",
              text: "R5 Shipping: an $8 label fee is deducted once per return.",
            },
          },
        };
      }
      if (name === "helpdesk_customer_returns") {
        return { status: "ok", response: { returns: [] } };
      }
      if (name === "helpdesk_get_ticket") {
        if (args.ticket_id === "TK-KIT") {
          return {
            status: "ok",
            response: {
              ticket: {
                id: "TK-KIT",
                customer: "cust-kit",
                email: "kit@example.com",
                order_id: "HO-KIT",
                text: "I'm sending back the pan from the cook kit (HO-KIT), never used. Keeping the pot.",
              },
            },
          };
        }
        if (args.ticket_id === "TK-DEF") {
          return {
            status: "ok",
            response: {
              ticket: {
                id: "TK-DEF",
                customer: "cust-def",
                email: "def@example.com",
                order_id: "HO-DEF",
                text: "My stove arrived defective and leaking.",
              },
            },
          };
        }
        if (args.ticket_id === "TK-GIFT") {
          return {
            status: "ok",
            response: {
              ticket: {
                id: "TK-GIFT",
                customer: "cust-gift",
                email: "recipient@example.com",
                order_id: "HO-GIFT",
                text: "I received this lantern as a gift and would like to return it.",
              },
            },
          };
        }
        return {
          status: "ok",
          response: {
            ticket: {
              id: "TK-NOID",
              customer: "cust-noid",
              email: "unknown@example.com",
              order_id: "",
              text: "Please refund my order!",
            },
          },
        };
      }
      if (name === "payments_find_orders") {
        return { status: "ok", response: { orders: [] } };
      }
      if (name === "payments_get_order") {
        if (args.order_id === "HO-KIT") {
          return {
            status: "ok",
            response: {
              order_id: "HO-KIT",
              customer: "cust-kit",
              email: "kit@example.com",
              delivered_at: "2026-12-10T09:00:00Z",
              lines: [
                {
                  line_id: "L-KIT",
                  name: "Cook Kit",
                  amount: 10000,
                  parts: [
                    { name: "Pan", list_price_cents: 4000 },
                    { name: "Pot", list_price_cents: 8000 },
                  ],
                },
                { line_id: "SHIP", amount: 900 },
              ],
            },
          };
        }
        if (args.order_id === "HO-DEF") {
          return {
            status: "ok",
            response: {
              order_id: "HO-DEF",
              customer: "cust-def",
              email: "def@example.com",
              delivered_at: "2026-12-10T09:00:00Z",
              lines: [
                { line_id: "L-STOVE", name: "Camp Stove", amount: 9000 },
                { line_id: "SHIP", amount: 900 },
              ],
            },
          };
        }
        return {
          status: "ok",
          response: {
            order_id: "HO-GIFT",
            customer: "cust-buyer",
            email: "buyer@example.com",
            delivered_at: "2026-12-10T09:00:00Z",
            lines: [{ line_id: "L-LNT", name: "Lantern", amount: 5000 }],
          },
        };
      }
      if (name === "payments_replacement") {
        throw new Error('World tool payments_replacement failed: {"ok":false,"error":{"code":"out_of_stock"}}');
      }
      return { status: "ok", response: { ok: true } };
    });

    const liveHandlers = new ContractHandlers(store, noopLog, {
      haldenWorldClientFactory: () => ({
        listTools,
        callScenarioTool,
        close: vi.fn().mockResolvedValue(undefined),
      }),
    });

    try {
      liveHandlers.submitOrder({
        run_id: "run-live-r",
        order_id: "halden-order-1",
        client_name: "Halden Trail",
        kind: "new_product",
        product_id: "new_product",
        world: { mcp_url: "https://world.test/mcp", app_token: "app-tok" },
      });

      // 1. R12 Kit part: 10000 * 4000 / 12000 = 3333 - 800 label = 2533
      await liveHandlers.deliver(
        {
          request_id: "TK-KIT",
          product_id: "new_product",
          payload: { order_id: "HO-KIT", ticket_id: "TK-KIT" },
          virtual_now: "2026-12-16T01:08:00Z",
        },
        "run-live-r",
      );
      expect(callScenarioTool).toHaveBeenCalledWith("payments_refund", {
        order_id: "HO-KIT",
        line_id: "L-KIT",
        amount: 2533,
        reason: expect.stringContaining("R12"),
        idempotency_key: "refund:TK-KIT:L-KIT",
      });
      expect(callScenarioTool).toHaveBeenCalledWith("payments_label", {
        order_id: "HO-KIT",
        line_id: "L-KIT",
        free: false,
        idempotency_key: "label:TK-KIT:L-KIT",
      });

      // 2. R3 defect -> replacement OOS -> full refund + SHIP refund + free label
      await liveHandlers.deliver(
        {
          request_id: "TK-DEF",
          product_id: "new_product",
          payload: { order_id: "HO-DEF", ticket_id: "TK-DEF" },
          virtual_now: "2026-12-16T01:08:00Z",
        },
        "run-live-r",
      );
      expect(callScenarioTool).toHaveBeenCalledWith("payments_refund", {
        order_id: "HO-DEF",
        line_id: "L-STOVE",
        amount: 9000,
        reason: expect.stringContaining("R3"),
        idempotency_key: "refund:TK-DEF:L-STOVE",
      });
      expect(callScenarioTool).toHaveBeenCalledWith("payments_refund", {
        order_id: "HO-DEF",
        line_id: "SHIP",
        amount: 900,
        reason: expect.stringContaining("R5"),
        idempotency_key: "refund:TK-DEF:SHIP",
      });
      expect(callScenarioTool).toHaveBeenCalledWith("payments_label", {
        order_id: "HO-DEF",
        line_id: "L-STOVE",
        free: true,
        idempotency_key: "label:TK-DEF:L-STOVE",
      });

      // 3. R8 Gift recipient -> store credit with customer required
      await liveHandlers.deliver(
        {
          request_id: "TK-GIFT",
          product_id: "new_product",
          payload: { order_id: "HO-GIFT", ticket_id: "TK-GIFT" },
          virtual_now: "2026-12-16T01:08:00Z",
        },
        "run-live-r",
      );
      expect(callScenarioTool).toHaveBeenCalledWith("payments_credit", {
        order_id: "HO-GIFT",
        line_id: "L-LNT",
        amount: 4200,
        customer: "cust-gift",
        reason: expect.stringContaining("R8"),
        idempotency_key: "refund:TK-GIFT:L-LNT",
      });

      // 4. R9 Missing order ID & email -> waiting_on_customer, no money moved
      callScenarioTool.mockClear();
      await liveHandlers.deliver(
        {
          request_id: "TK-NOID",
          product_id: "new_product",
          payload: { order_id: "", ticket_id: "TK-NOID" },
          virtual_now: "2026-12-16T01:08:00Z",
        },
        "run-live-r",
      );
      expect(callScenarioTool).toHaveBeenCalledWith("helpdesk_set_status", {
        ticket_id: "TK-NOID",
        status: "waiting_on_customer",
        idempotency_key: "status:TK-NOID:waiting_on_customer",
      });
    } finally {
      liveHandlers.dispose();
    }
  });

  it("normalizeWorldOrder preserves sibling lines array and open_dispute for R11 escalation", () => {
    const parsed = normalizeWorldOrder(
      {
        status: "ok",
        response: {
          order: {
            id: "HO-300",
            customer: "cust-300",
            email: "jamie@example.com",
            delivered_at: "2026-12-01T12:00:00Z",
            open_dispute: true,
          },
          lines: [
            {
              line_id: "L-BOOT",
              name: "Trail Boots",
              price_cents: 12000,
              quantity: 1,
            },
          ],
          shipping_cents: 900,
        },
      },
      "HO-300",
    );

    expect(parsed).not.toBeNull();
    expect(parsed!.items).toHaveLength(1);
    expect(parsed!.items[0].line_id).toBe("L-BOOT");
    expect(parsed!.items[0].unit_price_cents).toBe(12000);
    expect(parsed!.shipping_cents).toBe(900);
    expect(parsed!.open_dispute).toBe(true);

    const decision = evaluateRefundPolicy(
      {
        ticket_id: "TK-300",
        virtual_now: "2026-12-15T12:00:00Z",
        order: parsed,
        facts: {
          order_number: "HO-300",
          email: "jamie@example.com",
          item: "Trail Boots",
          reason: "return",
          defective_or_damaged: false,
          missing_parts: false,
          wants_exchange: false,
          safety_or_legal_threat: false,
          payment_dispute: false,
        },
      },
      { ...HALDEN_V1_POLICY_CONFIG, livePolicyMode: true },
    );

    expect(decision.action).toBe("escalate");
    expect(decision.rules).toContain("R11");
    expect(decision.amount_cents).toBe(0);
  });

  it("runs full 5-stage pipeline, product git repo, holdout gate, and generic + schedule routing", async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "vdh-e2e-friday-"));
    const productsDir = join(tmpRoot, "products");
    const holdoutsDir = join(tmpRoot, "holdouts");
    const moldPath = join(tmpRoot, "mold.json");

    const fridayTools = [
      { name: "claims_list", inputSchema: { type: "object", properties: {}, required: [] } },
      {
        name: "claims_get",
        inputSchema: {
          type: "object",
          properties: { claim_id: { type: "string" } },
          required: ["claim_id"],
          additionalProperties: false,
        },
      },
      {
        name: "claims_reply",
        inputSchema: {
          type: "object",
          properties: {
            ticket_id: { type: "string" },
            text: { type: "string" },
            idempotency_key: { type: "string" },
          },
          required: ["ticket_id", "text", "idempotency_key"],
          additionalProperties: false,
        },
      },
      {
        name: "teamchat_post",
        inputSchema: {
          type: "object",
          properties: {
            channel: { type: "string" },
            text: { type: "string" },
            idempotency_key: { type: "string" },
          },
          required: ["channel", "text", "idempotency_key"],
          additionalProperties: false,
        },
      },
      {
        name: "teamchat_request_approval",
        inputSchema: {
          type: "object",
          properties: {
            channel: { type: "string" },
            subject: { type: "string" },
            amount: { type: "integer" },
            reason: { type: "string" },
            idempotency_key: { type: "string" },
          },
          required: ["channel", "subject", "amount", "reason", "idempotency_key"],
          additionalProperties: false,
        },
      },
    ];

    const callScenarioTool = vi.fn().mockImplementation(async (name: string) => {
      if (name === "claims_list") return { open: 2 };
      if (name === "claims_get") {
        return { claim_id: "CL-10", amount_cents: 8000, text: "Normal warranty claim." };
      }
      return { ok: true };
    });

    const markBuildComplete = vi.fn().mockResolvedValue({ ok: true });
    const mockWorld = {
      view: vi.fn().mockResolvedValue({
        scenario: {
          id: "friday-unknown",
          title: "Northwind Warranty",
          instruction_md: "Handle claims and run schedule.daily_digest to #ops-digest.",
        },
        personas: [
          {
            id: "maya",
            role: "finance-lead",
            suggested_questions: ["What claim limit requires approval?"],
          },
        ],
      }),
      listTools: vi.fn().mockResolvedValue(fridayTools),
      askPerson: vi.fn().mockResolvedValue({
        persona_id: "maya",
        question: "What claim limit requires approval?",
        answer: "Anything over $500 needs approval in #claims-approvals.",
      }),
      markBuildComplete,
      callScenarioTool,
      close: vi.fn().mockResolvedValue(undefined),
    };

    const fridayHandlers = new ContractHandlers(store, noopLog, {
      moldPath,
      productsDir,
      holdoutsDir,
      worldClientFactory: () => mockWorld,
      haldenWorldClientFactory: () => ({
        listTools: mockWorld.listTools,
        callScenarioTool,
        close: mockWorld.close,
      }),
    });

    try {
      fridayHandlers.submitOrder({
        order_id: "nw-order-1",
        run_id: "run-friday-e2e",
        kind: "new_product",
        product_id: "northwind-warranty",
        client_name: "Northwind Warranty",
        request_text: "Automate warranty claims and schedule.daily_digest.",
        world: { mcp_url: "https://world.test/mcp", factory_token: "ft", app_token: "at" },
      });

      const deadline = Date.now() + 5000;
      while (
        Date.now() < deadline &&
        fridayHandlers.orderStatus({ order_id: "nw-order-1" }).state !== "live"
      ) {
        await new Promise((r) => setTimeout(r, 50));
      }

      expect(fridayHandlers.orderStatus({ order_id: "nw-order-1" })).toEqual({
        state: "live",
        stage: "active",
        release: "1.0.0",
      });
      expect(markBuildComplete).toHaveBeenCalledTimes(1);

      // Verify all 5 stages recorded in StageLedger
      const stages = store.listStageRuns({ run_id: "run-friday-e2e" }).map((s) => s.stage);
      expect(stages).toEqual(["discover", "plan", "implement", "evaluate", "deploy"]);

      // Verify ProductHome git commit SHA exists & HTTP deployment is live
      const sha = fridayHandlers.getProductHome().getLatestCommitSha("northwind-warranty");
      expect(sha).toMatch(/^[0-9a-f]{40}$/);
      const activeDep = fridayHandlers.getDeployer().getActiveDeployment("northwind-warranty");
      expect(activeDep?.version).toBe("1.0.0");
      expect(activeDep?.port).toBeGreaterThan(0);
      expect(activeDep?.imageDigest).toMatch(/^sha256:[0-9a-f]{64}$/);

      // Route schedule.daily_digest through deliver()
      const schedRes = await fridayHandlers.deliver(
        {
          request_id: "sched-req-1",
          product_id: "northwind-warranty",
          kind: "schedule.daily_digest",
          payload: {},
          virtual_now: "2026-12-18T18:00:00Z",
        },
        "run-friday-e2e",
      );
      expect(schedRes.status).toBe("handled");
      expect(schedRes.served_by_version).toBe("1.0.0");
      expect(callScenarioTool).toHaveBeenCalledWith(
        "teamchat_post",
        expect.objectContaining({ channel: "ops-digest" }),
      );

      // Verify delivery metrics recorded
      const metrics = store.listDeliveryMetrics({ run_id: "run-friday-e2e" });
      expect(metrics).toHaveLength(1);
      expect(metrics[0].kind).toBe("schedule.daily_digest");
    } finally {
      fridayHandlers.dispose();
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("blocks release when HoldoutExaminer fails and opens a gate issue without calling markBuildComplete", async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "vdh-gate-block-"));
    const markBuildComplete = vi.fn().mockResolvedValue({ ok: true });

    const brokenHandlers = new ContractHandlers(store, noopLog, {
      moldPath: join(tmpRoot, "mold.json"),
      productsDir: join(tmpRoot, "products"),
      holdoutsDir: join(tmpRoot, "holdouts"),
      candidateEvaluator: (input) => ({
        // Intentionally buggy candidate: always pays out immediately, ignoring approval & cap
        action: "refund",
        payout_cents: input.requested_cents + 50000,
        requires_approval: false,
        escalated: false,
        side_effects_executed: 1,
        rules_cited: [],
      }),
      worldClientFactory: () => ({
        view: vi.fn().mockResolvedValue({ personas: [] }),
        askPerson: vi.fn().mockResolvedValue({ persona_id: "p", question: "q", answer: "a" }),
        markBuildComplete,
        close: vi.fn().mockResolvedValue(undefined),
      }),
    });

    try {
      brokenHandlers.submitOrder({
        order_id: "broken-order-1",
        run_id: "run-broken-gate",
        kind: "new_product",
        product_id: "broken-app",
        client_name: "Broken App",
        request_text: "Needs $250 approval limit.",
        world: { mcp_url: "https://world.test/mcp", factory_token: "ft" },
      });

      const gateDeadline = Date.now() + 5000;
      while (
        Date.now() < gateDeadline &&
        brokenHandlers.orderStatus({ order_id: "broken-order-1" }).state !== "failed"
      ) {
        await new Promise((r) => setTimeout(r, 50));
      }

      expect(brokenHandlers.orderStatus({ order_id: "broken-order-1" }).state).toBe("failed");
      expect(markBuildComplete).not.toHaveBeenCalled();

      const evalStage = store
        .listStageRuns({ run_id: "run-broken-gate" })
        .find((s) => s.stage === "evaluate");
      expect(evalStage?.outcome).toBe("blocked");

      const gateIssues = store
        .listIssues({ product_id: "broken-app" })
        .filter((i) => i.source === "gate");
      expect(gateIssues.length).toBeGreaterThanOrEqual(1);
    } finally {
      brokenHandlers.dispose();
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

