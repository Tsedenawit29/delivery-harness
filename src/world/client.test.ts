import { describe, expect, it, vi } from "vitest";
import { createWorldClient, isHttp503Error, WorldClient } from "./client.js";

const noopLog = () => {};

describe("WorldClient", () => {
  it("isHttp503Error detects 503 status codes and messages", () => {
    expect(isHttp503Error({ code: 503 })).toBe(true);
    expect(isHttp503Error({ status: 503 })).toBe(true);
    expect(isHttp503Error({ data: { httpStatus: 503 } })).toBe(true);
    expect(isHttp503Error(new Error("HTTP 503 Service Unavailable"))).toBe(true);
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
});
