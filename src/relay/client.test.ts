import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ContractHandlers } from "../contract/handlers.js";
import { createStore, HarnessStore } from "../storage/db.js";
import {
  buildReplyArgs,
  extractInboxItem,
  MAX_REPLY_BYTES,
  RelayClient,
  truncateReplyPayload,
} from "./client.js";

const noopLog = () => {};

describe("RelayClient helpers and dispatch", () => {
  let store: HarnessStore;
  let handlers: ContractHandlers;
  let relay: RelayClient;

  beforeEach(() => {
    store = createStore(":memory:");
    handlers = new ContractHandlers(store, noopLog);
    relay = new RelayClient(
      {
        relayUrl: "https://sim-hours.test/api/mcp/relay",
        relayKey: "swrelay.v1.test",
        log: noopLog,
      },
      handlers,
    );
  });

  afterEach(() => {
    handlers.dispose();
    store.close();
  });

  it("extractInboxItem parses MCP CallToolResult payloads and handles empty responses", () => {
    expect(extractInboxItem({ content: [{ type: "text", text: '{"empty":true}' }] })).toBeNull();

    const item = extractInboxItem({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            item: { message_id: "msg-1", kind: "call", method: "describe" },
          }),
        },
      ],
    });

    expect(item).toEqual({ message_id: "msg-1", kind: "call", method: "describe" });
  });

  it("truncateReplyPayload keeps serialized replies strictly under 64 KiB", () => {
    const oversized = { data: "x".repeat(70 * 1024) };
    const bounded = truncateReplyPayload(oversized);
    expect(Buffer.byteLength(JSON.stringify(bounded), "utf8")).toBeLessThan(MAX_REPLY_BYTES);
    expect((bounded as Record<string, unknown>).truncated).toBe(true);
  });

  it("dispatches health, probe, and call items", async () => {
    const health = await relay.handleItem({ message_id: "m1", kind: "health" });
    expect(health).toMatchObject({ ok: true, contract_version: "1" });

    const probe = await relay.handleItem({ message_id: "m2", kind: "probe" });
    expect(probe).toMatchObject({ ok: true, name: "verified-delivery-harness" });

    const desc = await relay.handleItem({
      message_id: "m3",
      kind: "call",
      method: "describe",
    });
    expect(desc).toEqual({
      contract_version: "1",
      name: "verified-delivery-harness",
      version: "0.1.0",
    });
  });

  it("buildReplyArgs adapts to endpoint_reply inputSchema (string output vs object result)", () => {
    const stringOutputSchema = {
      type: "object",
      properties: {
        message_id: { type: "string" },
        status: { type: "string", enum: ["ok", "error"] },
        output: { type: "string" },
      },
      required: ["message_id", "status", "output"],
    };

    expect(
      buildReplyArgs(stringOutputSchema, {
        messageId: "msg-1",
        ok: true,
        payload: { ok: true, status: "healthy" },
      }),
    ).toEqual({
      message_id: "msg-1",
      status: "ok",
      output: JSON.stringify({ ok: true, status: "healthy" }),
    });

    const objectResultSchema = {
      type: "object",
      properties: {
        message_id: { type: "string" },
        ok: { type: "boolean" },
        result: { type: "object" },
        error: {
          anyOf: [
            {
              type: "object",
              properties: {
                code: { type: "string" },
                message: { type: "string" },
              },
            },
            { type: "null" },
          ],
        },
      },
      required: ["message_id", "ok"],
    };

    expect(
      buildReplyArgs(objectResultSchema, {
        messageId: "msg-2",
        ok: false,
        payload: { error: "boom" },
        error: "boom",
      }),
    ).toEqual({
      message_id: "msg-2",
      ok: false,
      error: {
        code: "tool_error",
        message: "boom",
      },
    });
  });

  it("passes Relay item run_id into deliver for run-scoped idempotency", async () => {
    const first = await relay.handleItem({
      message_id: "m-run1",
      kind: "call",
      run_id: "run-1",
      tool: "deliver",
      args: {
        request_id: "req-same",
        product_id: "halden",
        action: "run1_action",
      },
    });

    const firstRetry = await relay.handleItem({
      message_id: "m-run1-retry",
      kind: "call",
      run_id: "run-1",
      tool: "deliver",
      args: {
        request_id: "req-same",
        product_id: "halden",
        action: "ignored_on_retry",
      },
    });

    const secondRun = await relay.handleItem({
      message_id: "m-run2",
      kind: "call",
      run_id: "run-2",
      tool: "deliver",
      args: {
        request_id: "req-same",
        product_id: "halden",
        action: "run2_action",
      },
    });

    expect(firstRetry).toEqual(first);
    expect((first as { summary: string }).summary).toContain("(run1_action)");
    expect((secondRun as { summary: string }).summary).toContain("(run2_action)");
  });
});

