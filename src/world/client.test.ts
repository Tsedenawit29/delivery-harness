import { describe, expect, it, vi } from "vitest";
import { createWorldClient, isHttp503Error, WorldClient } from "./client.js";

const noopLog = () => {};

describe("WorldClient", () => {
  it("isHttp503Error detects 503 status codes and messages", () => {
    expect(isHttp503Error({ code: 503 })).toBe(true);
    expect(isHttp503Error({ status: 503 })).toBe(true);
    expect(isHttp503Error({ data: { httpStatus: 503 } })).toBe(true);
    expect(isHttp503Error(new Error("HTTP 503 Service Unavailable"))).toBe(true);
    expect(isHttp503Error(new Error("Error POSTing to endpoint: 502 Bad Gateway"))).toBe(true);
    expect(isHttp503Error(new Error("Connection closed"))).toBe(true);
    expect(isHttp503Error(new Error("Request timed out"))).toBe(true);
    expect(isHttp503Error(new Error("storage error (sqlstate 57P03)"))).toBe(true);
    expect(isHttp503Error(new Error("storage error (sqlstate 08003)"))).toBe(true);
    expect(isHttp503Error(new Error("HTTP 404 Not Found"))).toBe(false);
  });

  it("callScenarioTool retries HTTP 503 with exponential backoff and succeeds", async () => {
    const client = new WorldClient({
      mcpUrl: "https://world.test/mcp",
      token: "factory_tok",
      maxRetries: 3,
      baseDelayMs: 1,
      maxDelayMs: 4,
      log: noopLog,
    });

    const callTool = vi
      .fn()
      .mockRejectedValueOnce(new Error("HTTP 503 Service Unavailable"))
      .mockRejectedValueOnce({ statusCode: 503, message: "Busy" })
      .mockResolvedValueOnce({
        content: [{ type: "text", text: JSON.stringify({ ok: true, scene: "halden" }) }],
      });

    // Inject mock MCP client and stub connect() so retries stay in-memory
    (client as unknown as { client: { callTool: typeof callTool } }).client = { callTool };
    vi.spyOn(client, "connect").mockImplementation(async () => {
      (client as unknown as { client: { callTool: typeof callTool } }).client = { callTool };
    });

    const res = await client.view();
    expect(res).toEqual({ ok: true, scene: "halden" });
    expect(callTool).toHaveBeenCalledTimes(3);
  });

  it("askPerson sends exact persona_id and question keys without extra fields", async () => {
    const client = new WorldClient({
      mcpUrl: "https://world.test/mcp",
      token: "factory_tok",
      log: noopLog,
    });

    const callTool = vi.fn().mockResolvedValue({
      content: [{ type: "text", text: JSON.stringify({ reply: "Refunds require receipt" }) }],
    });
    (client as unknown as { client: { callTool: typeof callTool } }).client = { callTool };

    const result = await client.askPerson("persona_rosa_1", "What are the rules?");
    expect(callTool).toHaveBeenCalledWith(
      {
        name: "ask_person",
        arguments: {
          persona_id: "persona_rosa_1",
          question: "What are the rules?",
        },
      },
      { timeout: 14_000 },
    );
    expect(result).toEqual({
      persona_id: "persona_rosa_1",
      question: "What are the rules?",
      answer: { reply: "Refunds require receipt" },
    });
  });

  it("markBuildComplete sends exact order_id and release object", async () => {
    const client = new WorldClient({
      mcpUrl: "https://world.test/mcp",
      token: "factory_tok",
      log: noopLog,
    });

    const callTool = vi.fn().mockResolvedValue({
      content: [{ type: "text", text: JSON.stringify({ ok: true }) }],
    });
    (client as unknown as { client: { callTool: typeof callTool } }).client = { callTool };

    await client.markBuildComplete("check-order-1", {
      version: "1.0.0",
      product_id: "new_product",
    });

    expect(callTool).toHaveBeenCalledWith(
      {
        name: "mark_build_complete",
        arguments: {
          order_id: "check-order-1",
          release: {
            version: "1.0.0",
            product_id: "new_product",
          },
        },
      },
      { timeout: 14_000 },
    );
  });

  it("reportChangeLive sends strictly order_id and version with no extra keys", async () => {
    const client = new WorldClient({
      mcpUrl: "https://world.test/mcp",
      token: "factory_tok",
      log: noopLog,
    });

    const callTool = vi.fn().mockResolvedValue({
      content: [{ type: "text", text: JSON.stringify({ ok: true }) }],
    });
    (client as unknown as { client: { callTool: typeof callTool } }).client = { callTool };

    await client.reportChangeLive("check-order-2", "2.0.0");

    expect(callTool).toHaveBeenCalledWith(
      {
        name: "report_change_live",
        arguments: {
          order_id: "check-order-2",
          version: "2.0.0",
        },
      },
      { timeout: 14_000 },
    );
  });

  it("createWorldClient accepts either factory_token or app_token", () => {
    const fromFactory = createWorldClient(
      { mcp_url: "https://world.test/mcp", factory_token: "f-tok" },
      "factory_token",
      noopLog,
    );
    expect(fromFactory).toBeInstanceOf(WorldClient);

    const fromApp = createWorldClient(
      { mcp_url: "https://world.test/mcp", app_token: "a-tok" },
      "factory_token",
      noopLog,
    );
    expect(fromApp).toBeInstanceOf(WorldClient);

    expect(() =>
      createWorldClient({ mcp_url: "https://world.test/mcp" }, "factory_token", noopLog),
    ).toThrow(/factory_token.*app_token/);
  });

  it("retries application-level service_unavailable responses without tearing down the client", async () => {
    const client = new WorldClient({
      mcpUrl: "https://world.test/mcp",
      token: "app_tok",
      maxRetries: 2,
      baseDelayMs: 5,
      maxDelayMs: 20,
      log: noopLog,
    });

    const callTool = vi
      .fn()
      .mockResolvedValueOnce({
        content: [
          {
            type: "text",
            text: JSON.stringify({
              ok: false,
              data: null,
              error: { code: "service_unavailable", message: "try again" },
            }),
          },
        ],
      })
      .mockResolvedValueOnce({
        content: [{ type: "text", text: JSON.stringify({ ok: true, data: { saved: true } }) }],
      });

    (client as unknown as { client: { callTool: typeof callTool } }).client = { callTool };

    const res = await client.callScenarioTool("helpdesk_reply", {
      ticket_id: "TK-1",
      text: "Hello",
      idempotency_key: "reply:TK-1",
    });

    expect(callTool).toHaveBeenCalledTimes(2);
    expect(res).toEqual({ saved: true });
  });
});
