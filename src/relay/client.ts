import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { ContractHandlers, type LoggerFn } from "../contract/handlers.js";

export const MAX_REPLY_BYTES = 64 * 1024; // 64 KiB
const DEFAULT_WAIT_S = 15;
const INITIAL_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 15_000;
const DEFAULT_MAX_CONCURRENT_DELIVERIES = 12;
const DEFAULT_INBOX_POLLERS = 1;

function isTransientRelayError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /\b50[234]\b|bad gateway|gateway timeout|service[_\s]unavailable|connection closed|econnreset|socket hang up|fetch failed|not connected|timed out/i.test(
    msg,
  );
}

class ConcurrencyLimiter {
  private active = 0;
  private readonly queue: Array<() => void> = [];

  constructor(private readonly maxConcurrent: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.maxConcurrent) {
      await new Promise<void>((resolve) => {
        this.queue.push(resolve);
      });
    }
    this.active += 1;
    try {
      return await fn();
    } finally {
      this.active -= 1;
      const next = this.queue.shift();
      if (next) {
        next();
      }
    }
  }
}

export type RelayItemKind = "health" | "call" | "webhook" | "probe";

export interface RelayInboxItem {
  message_id: string;
  kind: RelayItemKind | string;
  run_id?: string;
  method?: string;
  tool?: string;
  name?: string;
  params?: unknown;
  arguments?: unknown;
  args?: unknown;
  payload?: unknown;
  body?: unknown;
  [key: string]: unknown;
}

export interface RelayClientConfig {
  relayUrl: string;
  relayKey: string;
  waitSeconds?: number;
  log?: LoggerFn;
}

const defaultLogger: LoggerFn = (level, event, data) => {
  process.stderr.write(
    `${JSON.stringify({ ts: new Date().toISOString(), level, event, ...data })}\n`,
  );
};

/**
 * Extracts a parsed JSON value from an MCP `CallToolResult`.
 */
export function parseToolResultPayload(result: unknown): unknown {
  if (!result || typeof result !== "object") {
    return result;
  }

  const record = result as Record<string, unknown>;
  if (record.structuredContent !== undefined) {
    return record.structuredContent;
  }

  if (Array.isArray(record.content)) {
    for (const block of record.content) {
      if (
        block &&
        typeof block === "object" &&
        (block as Record<string, unknown>).type === "text" &&
        typeof (block as Record<string, unknown>).text === "string"
      ) {
        const text = (block as Record<string, unknown>).text as string;
        if (!text.trim()) {
          continue;
        }
        try {
          return JSON.parse(text) as unknown;
        } catch {
          return text;
        }
      }
    }
  }

  return result;
}

/**
 * Normalizes the response of `endpoint_inbox_next` into a `RelayInboxItem` or `null` when empty.
 */
export function extractInboxItem(rawResult: unknown): RelayInboxItem | null {
  const payload = parseToolResultPayload(rawResult);
  if (!payload || typeof payload !== "object") {
    return null;
  }

  const record = payload as Record<string, unknown>;
  if (record.empty === true || record.item === null || record.message === null) {
    return null;
  }

  const candidate =
    record.item && typeof record.item === "object"
      ? (record.item as Record<string, unknown>)
      : record.message && typeof record.message === "object"
        ? (record.message as Record<string, unknown>)
        : record;

  const messageId =
    typeof candidate.message_id === "string"
      ? candidate.message_id
      : typeof candidate.id === "string"
        ? candidate.id
        : typeof candidate.messageId === "string"
          ? candidate.messageId
          : null;

  const kind = typeof candidate.kind === "string" ? candidate.kind : null;

  if (!messageId || !kind) {
    return null;
  }

  return {
    ...candidate,
    message_id: messageId,
    kind,
  };
}

/**
 * Ensures the serialized JSON representation of `payload` stays strictly under `maxBytes` (64 KiB).
 */
export function truncateReplyPayload<T>(payload: T, maxBytes: number = MAX_REPLY_BYTES): T | Record<string, unknown> {
  const serialized = JSON.stringify(payload);
  if (Buffer.byteLength(serialized, "utf8") < maxBytes) {
    return payload;
  }

  const budget = Math.max(256, maxBytes - 512);
  const preview = serialized.slice(0, budget);
  return {
    truncated: true,
    original_bytes: Buffer.byteLength(serialized, "utf8"),
    preview,
  };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }

    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };

    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);

    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export type JsonSchema = {
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  enum?: unknown[];
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  [key: string]: unknown;
};

function schemaExpectsString(prop: JsonSchema | undefined): boolean {
  if (!prop) {
    return false;
  }
  if (prop.type === "string") {
    return true;
  }
  if (Array.isArray(prop.type) && prop.type.includes("string") && !prop.type.includes("object")) {
    return true;
  }
  const variants = [...(prop.anyOf ?? []), ...(prop.oneOf ?? [])];
  if (variants.length > 0) {
    const hasString = variants.some((v) => v.type === "string");
    const hasObject = variants.some((v) => v.type === "object");
    return hasString && !hasObject;
  }
  return false;
}

function schemaAcceptsObject(prop: JsonSchema | undefined): boolean {
  if (!prop) {
    return false;
  }
  if (prop.type === "object" || Boolean(prop.properties)) {
    return true;
  }
  if (Array.isArray(prop.type) && prop.type.includes("object")) {
    return true;
  }
  const variants = [...(prop.anyOf ?? []), ...(prop.oneOf ?? [])];
  return variants.some((v) => v.type === "object" || Boolean(v.properties));
}

/**
 * Builds arguments for `endpoint_reply` matching the `inputSchema` returned by `listTools()`.
 */
export function buildReplyArgs(
  schema: JsonSchema | undefined,
  params: {
    messageId: string;
    ok: boolean;
    payload: unknown;
    error?: string;
  },
): Record<string, unknown> {
  const props = schema?.properties;
  if (!props) {
    if (params.ok) {
      return {
        message_id: params.messageId,
        ok: true,
        result: params.payload as Record<string, unknown>,
      };
    }
    return {
      message_id: params.messageId,
      ok: false,
      error: {
        code: "tool_error",
        message: (params.error ?? "Unknown error").slice(0, 500),
      },
    };
  }

  const args: Record<string, unknown> = {};

  // 1. Message identifier
  const idKey = ["message_id", "messageId", "id"].find((k) => k in props) ?? "message_id";
  args[idKey] = params.messageId;

  // 2. Status / boolean indicator
  if ("ok" in props) {
    args.ok = params.ok;
  } else if ("success" in props) {
    args.success = params.ok;
  } else if ("status" in props) {
    const statusEnum = props.status?.enum;
    if (Array.isArray(statusEnum)) {
      const okChoice = statusEnum.find((v) => v === "ok" || v === "success" || v === "completed");
      const errChoice = statusEnum.find((v) => v === "error" || v === "failed");
      args.status = params.ok ? (okChoice ?? "ok") : (errChoice ?? "error");
    } else {
      args.status = params.ok ? "ok" : "error";
    }
  }

  // 3. Output / result / body field
  const outputKey = ["output", "result", "body", "payload", "data", "response"].find(
    (k) => k in props,
  );
  const errorKey = ["error", "err", "error_message"].find((k) => k in props);

  if (params.ok) {
    if (outputKey) {
      const val = params.payload;
      args[outputKey] = schemaExpectsString(props[outputKey])
        ? typeof val === "string"
          ? val
          : JSON.stringify(val)
        : val;
    }
  } else {
    const errMessage = (params.error ?? "Unknown error").slice(0, 500);
    const errObj = {
      code: "tool_error",
      message: errMessage,
    };
    if (errorKey) {
      args[errorKey] =
        schemaExpectsString(props[errorKey]) && !schemaAcceptsObject(props[errorKey])
          ? errMessage
          : errObj;
    }
    const required = schema?.required ?? [];
    if (outputKey && (required.includes(outputKey) || !errorKey)) {
      args[outputKey] = schemaExpectsString(props[outputKey])
        ? JSON.stringify(errObj)
        : errObj;
    }
  }

  return args;
}

export class RelayClient {
  private readonly relayUrl: string;
  private readonly relayKey: string;
  private readonly waitSeconds: number;
  private readonly handlers: ContractHandlers;
  private readonly log: LoggerFn;

  private client: Client | null = null;
  private transport: StreamableHTTPClientTransport | null = null;
  private replyClient: Client | null = null;
  private replyTransport: StreamableHTTPClientTransport | null = null;
  private replyConnectPromise: Promise<void> | null = null;
  private abortController: AbortController | null = null;
  private replySchema: JsonSchema | undefined = undefined;
  private readonly inFlightReplies = new Set<Promise<void>>();
  private readonly seenMessageIds = new Set<string>();
  private readonly deliverLimiter: ConcurrencyLimiter;

  constructor(config: RelayClientConfig, handlers: ContractHandlers) {
    this.relayUrl = config.relayUrl;
    this.relayKey = config.relayKey;
    this.waitSeconds = config.waitSeconds ?? DEFAULT_WAIT_S;
    this.handlers = handlers;
    this.log = config.log ?? defaultLogger;
    const envConcurrency = Number.parseInt(
      process.env.RELAY_MAX_CONCURRENCY ?? "",
      10,
    );
    const maxConcurrent =
      Number.isFinite(envConcurrency) && envConcurrency > 0 && envConcurrency <= 32
        ? envConcurrency
        : DEFAULT_MAX_CONCURRENT_DELIVERIES;
    this.deliverLimiter = new ConcurrencyLimiter(maxConcurrent);
  }

  private async createRelaySession(suffix: string): Promise<{
    client: Client;
    transport: StreamableHTTPClientTransport;
  }> {
    const transport = new StreamableHTTPClientTransport(new URL(this.relayUrl), {
      requestInit: {
        headers: {
          Authorization: `Bearer ${this.relayKey}`,
        },
      },
    });

    const client = new Client({
      name: `verified-delivery-harness-${suffix}`,
      version: "0.1.0",
    });

    await client.connect(transport);
    return { client, transport };
  }

  private async ensureReplyClient(): Promise<Client> {
    if (this.replyClient) {
      return this.replyClient;
    }
    if (this.replyConnectPromise) {
      await this.replyConnectPromise;
      if (this.replyClient) {
        return this.replyClient;
      }
    }
    this.replyConnectPromise = (async () => {
      const session = await this.createRelaySession("reply");
      this.replyTransport = session.transport;
      this.replyClient = session.client;
    })();
    try {
      await this.replyConnectPromise;
      return this.replyClient!;
    } finally {
      this.replyConnectPromise = null;
    }
  }

  private async resetReplyClient(): Promise<void> {
    const transport = this.replyTransport;
    this.replyTransport = null;
    this.replyClient = null;
    if (transport) {
      try {
        await transport.close();
      } catch {
        // Ignore close errors
      }
    }
  }

  private async callReplyToolWithRetry(
    name: "endpoint_inbox_ack" | "endpoint_reply",
    args: Record<string, unknown>,
  ) {
    let lastErr: unknown;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        const client = await this.ensureReplyClient();
        return await client.callTool(
          { name, arguments: args },
          { timeout: 15_000 },
        );
      } catch (err) {
        lastErr = err;
        if (!isTransientRelayError(err) || attempt === 3) {
          throw err;
        }
        const msg = err instanceof Error ? err.message : String(err);
        if (/connection closed|not connected|session|econnreset/i.test(msg)) {
          await this.resetReplyClient();
        }
        await sleep(300 * 2 ** attempt);
      }
    }
    throw lastErr;
  }

  async connect(): Promise<void> {
    await this.disconnectInbox();

    const inboxSession = await this.createRelaySession("inbox");
    this.transport = inboxSession.transport;
    this.client = inboxSession.client;

    await this.ensureReplyClient();

    this.log("info", "relay.connected", { relay_url: this.relayUrl });

    const { tools } = await this.client.listTools();
    const targetTools = new Set([
      "endpoint_inbox_next",
      "endpoint_inbox_ack",
      "endpoint_reply",
    ]);
    const schemas: Record<string, unknown> = {};
    for (const tool of tools) {
      if (targetTools.has(tool.name)) {
        schemas[tool.name] = tool.inputSchema;
      }
    }
    this.replySchema = schemas.endpoint_reply as JsonSchema | undefined;

    this.log("info", "relay.tool_schemas", { schemas });
  }

  private async disconnectInbox(): Promise<void> {
    const transport = this.transport;
    this.transport = null;
    this.client = null;
    if (transport) {
      try {
        await transport.close();
      } catch {
        // Ignore close errors during teardown/reconnect
      }
    }
  }

  async disconnect(): Promise<void> {
    await Promise.all([this.disconnectInbox(), this.resetReplyClient()]);
  }

  stop(): void {
    this.abortController?.abort();
  }

  private dispatchInboxItem(item: RelayInboxItem, raw: unknown): void {
    if (this.seenMessageIds.has(item.message_id)) {
      return;
    }
    this.seenMessageIds.add(item.message_id);
    if (this.seenMessageIds.size > 4000) {
      const oldest = this.seenMessageIds.values().next().value;
      if (oldest) this.seenMessageIds.delete(oldest);
    }

    this.log("info", "relay.inbox_item", {
      raw,
      parsed_item: item,
    });

    const task = this.handleAndReply(item)
      .catch((err) => {
        this.log("error", "relay.reply_unhandled", {
          message_id: item.message_id,
          error: err instanceof Error ? err.message : String(err),
        });
      })
      .finally(() => {
        this.inFlightReplies.delete(task);
      });
    this.inFlightReplies.add(task);
  }

  private async runExtraPoller(pollerIndex: number, signal: AbortSignal): Promise<void> {
    let localClient: Client | null = null;
    let localTransport: StreamableHTTPClientTransport | null = null;
    let backoffMs = INITIAL_BACKOFF_MS;
    const pollTimeoutMs = (this.waitSeconds + 20) * 1_000;

    const closeLocal = async () => {
      const t = localTransport;
      localTransport = null;
      localClient = null;
      if (t) {
        try {
          await t.close();
        } catch {
          // ignore
        }
      }
    };

    while (!signal.aborted) {
      try {
        if (!localClient) {
          const session = await this.createRelaySession(`inbox-${pollerIndex}`);
          localClient = session.client;
          localTransport = session.transport;
        }

        const nextRaw = await localClient.callTool(
          {
            name: "endpoint_inbox_next",
            arguments: { wait_s: this.waitSeconds },
          },
          { timeout: pollTimeoutMs },
        );

        backoffMs = INITIAL_BACKOFF_MS;
        const item = extractInboxItem(nextRaw);
        if (!item) {
          continue;
        }
        this.dispatchInboxItem(item, nextRaw);
      } catch (err) {
        if (signal.aborted) {
          break;
        }
        this.log("warn", "relay.poller_error", {
          poller: pollerIndex,
          error: err instanceof Error ? err.message : String(err),
          backoff_ms: backoffMs,
        });
        await closeLocal();
        await sleep(backoffMs, signal);
        backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
      }
    }

    await closeLocal();
  }

  async runLoop(): Promise<void> {
    this.abortController = new AbortController();
    const signal = this.abortController.signal;
    let backoffMs = INITIAL_BACKOFF_MS;
    const pollTimeoutMs = (this.waitSeconds + 20) * 1_000;

    // Ensure primary connection is up before spawning auxiliary wave-draining pollers
    while (!signal.aborted && !this.client) {
      try {
        await this.connect();
        backoffMs = INITIAL_BACKOFF_MS;
      } catch (err) {
        if (signal.aborted) break;
        this.log("error", "relay.loop_error", {
          error: err instanceof Error ? err.message : String(err),
          backoff_ms: backoffMs,
        });
        await this.disconnectInbox();
        await sleep(backoffMs, signal);
        backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
      }
    }

    const extraPollers: Array<Promise<void>> = [];
    for (let i = 1; i < DEFAULT_INBOX_POLLERS; i += 1) {
      extraPollers.push(this.runExtraPoller(i, signal));
    }

    while (!signal.aborted) {
      try {
        if (!this.client) {
          await this.connect();
        }

        const nextRaw = await this.client!.callTool(
          {
            name: "endpoint_inbox_next",
            arguments: { wait_s: this.waitSeconds },
          },
          { timeout: pollTimeoutMs },
        );

        backoffMs = INITIAL_BACKOFF_MS;

        const item = extractInboxItem(nextRaw);
        if (!item) {
          continue;
        }

        this.dispatchInboxItem(item, nextRaw);
      } catch (err) {
        if (signal.aborted) {
          break;
        }

        this.log("error", "relay.loop_error", {
          error: err instanceof Error ? err.message : String(err),
          backoff_ms: backoffMs,
        });

        // Only reset the inbox transport; leave replyClient alive for in-flight replies!
        await this.disconnectInbox();
        await sleep(backoffMs, signal);
        backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
      }
    }

    await Promise.allSettled(extraPollers);
    if (this.inFlightReplies.size > 0) {
      await Promise.allSettled([...this.inFlightReplies]);
    }
    await this.disconnect();
  }

  async handleItem(item: RelayInboxItem): Promise<unknown> {
    switch (item.kind) {
      case "health":
      case "probe":
        return {
          ok: true,
          status: "healthy",
          ...this.handlers.describe(),
        };

      case "webhook": {
        let rawPayload: unknown =
          item.payload ?? item.body ?? item.params ?? item.arguments ?? item;
        if (typeof rawPayload === "string" && rawPayload.trim().startsWith("{")) {
          try {
            rawPayload = JSON.parse(rawPayload) as unknown;
          } catch {
            // Leave raw string if not valid JSON
          }
        }
        const enriched =
          rawPayload && typeof rawPayload === "object" && !Array.isArray(rawPayload)
            ? {
                message_id: item.message_id,
                ...(typeof item.run_id === "string" ? { run_id: item.run_id } : {}),
                ...(typeof item.event === "string" ? { event: item.event } : {}),
                ...(typeof item.event_type === "string" ? { event_type: item.event_type } : {}),
                ...(rawPayload as Record<string, unknown>),
              }
            : { message_id: item.message_id, data: { raw: rawPayload } };
        return this.handlers.webhook(enriched);
      }

      case "call": {
        const method = item.method ?? item.tool ?? item.name;
        const args = item.params ?? item.arguments ?? item.args ?? item.payload ?? {};

        switch (method) {
          case "describe":
            return this.handlers.describe();
          case "submit_order":
            return this.handlers.submitOrder(args);
          case "order_status":
            return this.handlers.orderStatus(args);
          case "deliver": {
            const runId = typeof item.run_id === "string" ? item.run_id : undefined;
            // Cache-first fast path: redeliveries (e.g. again-LK-*) return in <1ms without
            // entering the concurrency queue or checking deadlines!
            const cached = this.handlers.tryGetCachedDelivery(args, runId);
            if (cached !== undefined) {
              return cached;
            }
            const deadlineMs =
              typeof item.deadline_ms === "number" && Number.isFinite(item.deadline_ms)
                ? item.deadline_ms
                : undefined;
            return await this.deliverLimiter.run(() => {
              if (deadlineMs && Date.now() > deadlineMs) {
                throw new Error(
                  `Skipped delivery ${item.message_id}: deadline already expired while queued`,
                );
              }
              return this.handlers.deliver(args, runId, deadlineMs);
            });
          }
          case "webhook":
            return this.handlers.webhook(args);
          default:
            throw new Error(`Unsupported contract method: ${String(method)}`);
        }
      }

      default:
        throw new Error(`Unsupported relay item kind: ${item.kind}`);
    }
  }

  private async ackMessage(messageId: string): Promise<void> {
    const ackArgs = { message_id: messageId };
    this.log("info", "relay.ack_request", {
      tool: "endpoint_inbox_ack",
      arguments: ackArgs,
    });

    try {
      const ackRes = await this.callReplyToolWithRetry(
        "endpoint_inbox_ack",
        ackArgs,
      );

      this.log("info", "relay.ack_response", {
        message_id: messageId,
        isError: Boolean(ackRes.isError),
        content: ackRes.content,
        raw: ackRes,
      });

      if (ackRes.isError) {
        this.log("error", "relay.ack_error", {
          message_id: messageId,
          isError: true,
          content: ackRes.content,
        });
      }
    } catch (err) {
      this.log("warn", "relay.ack_failed", {
        message_id: messageId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async handleAndReply(item: RelayInboxItem): Promise<void> {
    const ackPromise = this.ackMessage(item.message_id);

    try {
      const result = await this.handleItem(item);
      const boundedResult = truncateReplyPayload(result, MAX_REPLY_BYTES);
      const replyArgs = buildReplyArgs(this.replySchema, {
        messageId: item.message_id,
        ok: true,
        payload: boundedResult,
      });

      this.log("info", "relay.reply_request", {
        tool: "endpoint_reply",
        arguments: replyArgs,
      });

      const replyRes = await this.callReplyToolWithRetry(
        "endpoint_reply",
        replyArgs,
      );

      this.log("info", "relay.reply_response", {
        message_id: item.message_id,
        isError: Boolean(replyRes.isError),
        content: replyRes.content,
        raw: replyRes,
      });

      if (replyRes.isError) {
        this.log("error", "relay.reply_error", {
          message_id: item.message_id,
          kind: item.kind,
          isError: true,
          content: replyRes.content,
        });
      } else {
        this.log("info", "relay.replied", {
          message_id: item.message_id,
          kind: item.kind,
          ok: true,
        });
      }
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      const boundedError = truncateReplyPayload({ error: errorMessage }, MAX_REPLY_BYTES);
      const errText =
        typeof boundedError === "object" && boundedError !== null && "error" in boundedError
          ? String((boundedError as { error: unknown }).error)
          : errorMessage;

      const replyArgs = buildReplyArgs(this.replySchema, {
        messageId: item.message_id,
        ok: false,
        payload: boundedError,
        error: errText,
      });

      this.log("info", "relay.reply_request", {
        tool: "endpoint_reply",
        arguments: replyArgs,
      });

      const replyRes = await this.callReplyToolWithRetry(
        "endpoint_reply",
        replyArgs,
      );

      this.log("info", "relay.reply_response", {
        message_id: item.message_id,
        isError: Boolean(replyRes.isError),
        content: replyRes.content,
        raw: replyRes,
      });

      if (replyRes.isError) {
        this.log("error", "relay.reply_error", {
          message_id: item.message_id,
          kind: item.kind,
          isError: true,
          content: replyRes.content,
        });
      } else {
        this.log("warn", "relay.replied_error", {
          message_id: item.message_id,
          kind: item.kind,
          error: errorMessage,
        });
      }
    } finally {
      await ackPromise;
    }
  }
}

