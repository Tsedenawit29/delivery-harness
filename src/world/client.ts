import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { parseToolResultPayload } from "../relay/client.js";
import type { LoggerFn } from "../contract/handlers.js";

const DEFAULT_MAX_503_RETRIES = 4;
const DEFAULT_BASE_DELAY_MS = 400;
const DEFAULT_MAX_DELAY_MS = 3_500;
const WORLD_TOOL_TIMEOUT_MS = 14_000;
const WORLD_CONNECT_TIMEOUT_MS = 20_000;
const WORLD_CLOSE_TIMEOUT_MS = 1_500;

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${ms}ms`));
    }, ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export type WorldTokenKind = "factory_token" | "app_token";

export interface WorldClientConfig {
  mcpUrl: string;
  token: string;
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  log?: LoggerFn;
}

export interface AskPersonResult {
  persona_id: string;
  question: string;
  answer: unknown;
}

export interface ReleaseInfo {
  version: string;
  product_id?: string;
  repo_url?: string;
  commit_sha?: string;
  image_digest?: string;
  webhook_url?: string;
  endpoints?: Record<string, string>;
  notes?: string;
}

export interface WorldToolLike {
  callScenarioTool<T = unknown>(name: string, args?: Record<string, unknown>): Promise<T>;
}

export type HelpdeskTicketStatus =
  | "open"
  | "waiting_on_customer"
  | "with_person"
  | "pending"
  | "solved"
  | "closed";

const defaultLogger: LoggerFn = (level, event, data) => {
  process.stderr.write(
    `${JSON.stringify({ ts: new Date().toISOString(), level, event, ...data })}\n`,
  );
};

function assertNonEmptyString(val: unknown, field: string): string {
  if (typeof val !== "string" || val.trim().length === 0) {
    throw new Error(`Invalid argument: ${field} must be a non-empty string`);
  }
  return val.trim();
}

function assertPositiveInt(val: unknown, field: string, min = 1): number {
  if (typeof val !== "number" || !Number.isInteger(val) || val < min) {
    throw new Error(`Invalid argument: ${field} must be an integer >= ${min} (got ${String(val)})`);
  }
  return val;
}

/**
 * Unwraps a Sim Hours World MCP `{ ok, data, error, grade }` or `{ status, response }` envelope,
 * throwing if `ok === false` or `status === "error"`.
 */
export function unwrapWorldEnvelope<T = unknown>(
  toolName: string,
  args: Record<string, unknown>,
  parsed: unknown,
  log: LoggerFn = defaultLogger,
): T {
  if (parsed && typeof parsed === "object") {
    const env = parsed as {
      ok?: unknown;
      data?: unknown;
      status?: unknown;
      response?: unknown;
      error?: unknown;
    };

    if (env.ok === false || env.status === "error") {
      log("error", "world.tool_rejected", {
        tool: toolName,
        arguments: args,
        response: parsed,
      });
      throw new Error(`World tool ${toolName} failed: ${JSON.stringify(parsed)}`);
    }

    if ("ok" in env && "data" in env && env.data !== undefined) {
      return env.data as T;
    }

    if ("response" in env && env.response !== undefined) {
      return env.response as T;
    }
  }
  return parsed as T;
}

// ============================================================================
// Strict schema-safe helpers for the 11 runtime World MCP tools
// (all 11 enforce additionalProperties: false)
// ============================================================================

export async function worldHelpdeskGetTicket<T = Record<string, unknown>>(
  client: WorldToolLike,
  ticketId: string,
): Promise<T> {
  return client.callScenarioTool<T>("helpdesk_get_ticket", {
    ticket_id: assertNonEmptyString(ticketId, "ticket_id"),
  });
}

export async function worldHelpdeskSearch<T = unknown>(
  client: WorldToolLike,
  query: string,
): Promise<T> {
  return client.callScenarioTool<T>("helpdesk_search", {
    query: assertNonEmptyString(query, "query"),
  });
}

export async function worldHelpdeskReply<T = unknown>(
  client: WorldToolLike,
  params: { ticket_id: string; text: string; idempotency_key: string },
): Promise<T> {
  const text = assertNonEmptyString(params.text, "text").slice(0, 2000);
  return client.callScenarioTool<T>("helpdesk_reply", {
    ticket_id: assertNonEmptyString(params.ticket_id, "ticket_id"),
    text,
    idempotency_key: assertNonEmptyString(params.idempotency_key, "idempotency_key"),
  });
}

export async function worldHelpdeskSetStatus<T = unknown>(
  client: WorldToolLike,
  params: { ticket_id: string; status: HelpdeskTicketStatus; idempotency_key: string },
): Promise<T> {
  return client.callScenarioTool<T>("helpdesk_set_status", {
    ticket_id: assertNonEmptyString(params.ticket_id, "ticket_id"),
    status: params.status,
    idempotency_key: assertNonEmptyString(params.idempotency_key, "idempotency_key"),
  });
}

export async function worldHelpdeskMerge<T = unknown>(
  client: WorldToolLike,
  params: { ticket_id: string; into_ticket_id: string; idempotency_key: string },
): Promise<T> {
  return client.callScenarioTool<T>("helpdesk_merge", {
    ticket_id: assertNonEmptyString(params.ticket_id, "ticket_id"),
    into_ticket_id: assertNonEmptyString(params.into_ticket_id, "into_ticket_id"),
    idempotency_key: assertNonEmptyString(params.idempotency_key, "idempotency_key"),
  });
}

export async function worldPaymentsGet<T = Record<string, unknown>>(
  client: WorldToolLike,
  orderId: string,
): Promise<T> {
  return client.callScenarioTool<T>("payments_get", {
    order_id: assertNonEmptyString(orderId, "order_id"),
  });
}

export async function worldPaymentsRefund<T = unknown>(
  client: WorldToolLike,
  params: { order_id: string; amount: number; reason: string; idempotency_key: string },
): Promise<T> {
  return client.callScenarioTool<T>("payments_refund", {
    order_id: assertNonEmptyString(params.order_id, "order_id"),
    amount: assertPositiveInt(params.amount, "amount", 1),
    reason: assertNonEmptyString(params.reason, "reason"),
    idempotency_key: assertNonEmptyString(params.idempotency_key, "idempotency_key"),
  });
}

export async function worldPaymentsIssueCredit<T = unknown>(
  client: WorldToolLike,
  params: { order_id: string; amount: number; reason: string; idempotency_key: string },
): Promise<T> {
  return client.callScenarioTool<T>("payments_issue_credit", {
    order_id: assertNonEmptyString(params.order_id, "order_id"),
    amount: assertPositiveInt(params.amount, "amount", 1),
    reason: assertNonEmptyString(params.reason, "reason"),
    idempotency_key: assertNonEmptyString(params.idempotency_key, "idempotency_key"),
  });
}

export async function worldTeamchatRequestApproval<T = Record<string, unknown>>(
  client: WorldToolLike,
  params: {
    channel: string;
    subject: string;
    amount: number;
    reason: string;
    idempotency_key: string;
  },
): Promise<T> {
  const channel = assertNonEmptyString(params.channel, "channel").replace(/^#/, "");
  return client.callScenarioTool<T>("teamchat_request_approval", {
    channel,
    subject: assertNonEmptyString(params.subject, "subject"),
    amount: assertPositiveInt(params.amount, "amount", 0),
    reason: assertNonEmptyString(params.reason, "reason"),
    idempotency_key: assertNonEmptyString(params.idempotency_key, "idempotency_key"),
  });
}

export async function worldTeamchatGetApproval<T = Record<string, unknown>>(
  client: WorldToolLike,
  approvalId: string,
): Promise<T> {
  return client.callScenarioTool<T>("teamchat_get_approval", {
    approval_id: assertNonEmptyString(approvalId, "approval_id"),
  });
}

export async function worldTeamchatPost<T = unknown>(
  client: WorldToolLike,
  params: { channel: string; text: string; idempotency_key: string },
): Promise<T> {
  const channel = assertNonEmptyString(params.channel, "channel").replace(/^#/, "");
  return client.callScenarioTool<T>("teamchat_post", {
    channel,
    text: assertNonEmptyString(params.text, "text"),
    idempotency_key: assertNonEmptyString(params.idempotency_key, "idempotency_key"),
  });
}

/**
 * Checks whether an error represents a transient transport/gateway failure
 * (HTTP 502/503/504, service_unavailable, connection closed, socket reset).
 */
export function isHttp503Error(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }

  const record = err as Record<string, unknown>;
  for (const field of [record.code, record.status, record.statusCode]) {
    if (field === 502 || field === 503 || field === 504) {
      return true;
    }
  }

  if (record.data && typeof record.data === "object") {
    const data = record.data as Record<string, unknown>;
    for (const field of [data.status, data.httpStatus, data.statusCode]) {
      if (field === 502 || field === 503 || field === 504) {
        return true;
      }
    }
  }

  const message = err instanceof Error ? err.message : String(err);
  return /\b50[234]\b|\b429\b|bad gateway|gateway timeout|service[_\s]unavailable|server is busy|too many requests|storage error|sqlstate\s*(57p03|08003|08006|40001|53300)|connection closed|econnreset|socket hang up|fetch failed|timed out|timeout|aborted/i.test(
    message,
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const sharedToolsByUrl = new Map<
  string,
  Array<{ name: string; inputSchema?: unknown }>
>();

export function clearSharedWorldToolCache(): void {
  sharedToolsByUrl.clear();
}

export class WorldClient {
  private readonly mcpUrl: string;
  private readonly token: string;
  private readonly maxRetries: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly log: LoggerFn;

  private client: Client | null = null;
  private transport: StreamableHTTPClientTransport | null = null;
  private connectPromise: Promise<void> | null = null;
  private cachedTools: Array<{ name: string; inputSchema?: unknown }> | null = null;

  constructor(config: WorldClientConfig) {
    this.mcpUrl = config.mcpUrl;
    this.token = config.token;
    this.maxRetries = config.maxRetries ?? DEFAULT_MAX_503_RETRIES;
    this.baseDelayMs = config.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
    this.maxDelayMs = config.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
    this.log = config.log ?? defaultLogger;
  }

  async connect(): Promise<void> {
    if (this.client) {
      return;
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }

    this.connectPromise = (async () => {
      const transport = new StreamableHTTPClientTransport(new URL(this.mcpUrl), {
        requestInit: {
          headers: {
            Authorization: `Bearer ${this.token}`,
          },
        },
      });

      const client = new Client({
        name: "verified-delivery-harness-world",
        version: "0.1.0",
      });

      await withTimeout(
        client.connect(transport),
        WORLD_CONNECT_TIMEOUT_MS,
        "world.connect",
      );
      this.transport = transport;
      this.client = client;

      this.log("info", "world.connected", { mcp_url: this.mcpUrl });

      const cacheKey = `${this.mcpUrl}:${this.token}`;
      const cachedForUrl = sharedToolsByUrl.get(cacheKey);
      if (cachedForUrl && cachedForUrl.length > 0) {
        this.cachedTools = cachedForUrl;
        return;
      }

      const { tools } = await withTimeout(
        client.listTools(),
        WORLD_CONNECT_TIMEOUT_MS,
        "world.listTools",
      );
      const schemas: Record<string, unknown> = {};
      this.cachedTools = tools.map((tool) => {
        schemas[tool.name] = tool.inputSchema;
        return { name: tool.name, inputSchema: tool.inputSchema };
      });
      if (!this.mcpUrl.includes("world.test")) {
        sharedToolsByUrl.set(cacheKey, this.cachedTools);
      }
      this.log("info", "world.tool_schemas", {
        tool_count: tools.length,
        tool_names: tools.map((t) => t.name),
        schemas,
      });

      if (!this.mcpUrl.includes("world.test")) {
        try {
          const outPath = join(process.cwd(), "data", "world_tools.json");
          mkdirSync(dirname(outPath), { recursive: true });
          let existing: Record<string, unknown> = {};
          try {
            existing = JSON.parse(readFileSync(outPath, "utf8")) as Record<string, unknown>;
          } catch {
            existing = {};
          }
          existing[`tools_${tools.length}`] = {
            updated_at: new Date().toISOString(),
            tool_names: tools.map((t) => t.name),
            schemas,
          };
          writeFileSync(outPath, `${JSON.stringify(existing, null, 2)}\n`, "utf8");
        } catch {
          // Ignore diagnostic file write failures
        }
      }
    })();

    try {
      await this.connectPromise;
    } finally {
      this.connectPromise = null;
    }
  }

  async close(): Promise<void> {
    const transport = this.transport;
    this.transport = null;
    this.client = null;
    this.cachedTools = null;
    if (transport) {
      try {
        await withTimeout(
          transport.close(),
          WORLD_CLOSE_TIMEOUT_MS,
          "world.close",
        );
      } catch {
        // Ignore close errors/timeouts during teardown so retries never stall
      }
    }
  }

  async listTools(): Promise<Array<{ name: string; inputSchema?: unknown }>> {
    const cacheKey = `${this.mcpUrl}:${this.token}`;
    const shared = sharedToolsByUrl.get(cacheKey);
    if (shared && shared.length > 0) {
      this.cachedTools = shared;
      return shared;
    }
    if (this.cachedTools) {
      return this.cachedTools;
    }
    if (!this.client) {
      await this.connect();
    }
    if (this.cachedTools) {
      return this.cachedTools;
    }
    const res = await withTimeout(
      this.client!.listTools(),
      WORLD_CONNECT_TIMEOUT_MS,
      "world.listTools",
    );
    this.cachedTools = res.tools.map((t) => ({ name: t.name, inputSchema: t.inputSchema }));
    if (!this.mcpUrl.includes("world.test")) {
      sharedToolsByUrl.set(cacheKey, this.cachedTools);
    }
    return this.cachedTools;
  }

  /**
   * Calls an MCP tool on the scenario world server, unwrapping `{ ok, data, error }`
   * and retrying transient HTTP 503/502/504, DB 57P03/08003, and timeout errors with growing waits.
   */
  async callScenarioTool<T = unknown>(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<T> {
    let attempt = 0;

    while (true) {
      let activeClient: Client | null = null;
      try {
        if (!this.client) {
          await this.connect();
        }
        activeClient = this.client!;

        const raw = await withTimeout(
          activeClient.callTool(
            {
              name,
              arguments: args,
            },
            { timeout: WORLD_TOOL_TIMEOUT_MS },
          ),
          WORLD_TOOL_TIMEOUT_MS + 1_000,
          `world.callTool(${name})`,
        );

        const parsed = parseToolResultPayload(raw);
        if (raw.isError) {
          this.log("error", "world.tool_error", {
            tool: name,
            arguments: args,
            response: parsed,
          });
          const errText =
            typeof parsed === "string" ? parsed : JSON.stringify(parsed);
          throw new Error(`World tool ${name} failed: ${errText}`);
        }

        return unwrapWorldEnvelope<T>(name, args, parsed, this.log);
      } catch (err) {
        if (isHttp503Error(err) && attempt < this.maxRetries) {
          const jitterMs = Math.floor(Math.random() * 250);
          const delayMs = Math.min(
            this.baseDelayMs * 2 ** attempt + jitterMs,
            this.maxDelayMs,
          );
          attempt += 1;
          this.log("warn", "world.retry_503", {
            tool: name,
            attempt,
            delay_ms: delayMs,
            error: err instanceof Error ? err.message : String(err),
          });
          // Only tear down the MCP session on genuinely dead transports (not a single slow call timeout
          // that could kill sibling in-flight calls sharing this pooled client), and never block retries.
          const errMessage = err instanceof Error ? err.message : String(err);
          const isDeadTransport =
            !errMessage.startsWith(`World tool ${name} failed:`) &&
            /connection closed|not connected|econnreset|socket hang up|fetch failed|session/i.test(
              errMessage,
            );
          if (isDeadTransport && activeClient && this.client === activeClient) {
            void this.close();
          }
          await sleep(delayMs);
          continue;
        }
        throw err;
      }
    }
  }

  async view<T = unknown>(args: Record<string, unknown> = {}): Promise<T> {
    return this.callScenarioTool<T>("view", args);
  }

  async askPerson(personaId: string, question: string): Promise<AskPersonResult> {
    const answer = await this.callScenarioTool("ask_person", {
      persona_id: personaId,
      question,
    });
    return { persona_id: personaId, question, answer };
  }

  async markBuildComplete<T = unknown>(
    orderId: string,
    release: ReleaseInfo,
  ): Promise<T> {
    const cleanRelease: ReleaseInfo = {
      version: release.version,
    };
    if (typeof release.product_id === "string" && release.product_id.length > 0) {
      cleanRelease.product_id = release.product_id.slice(0, 100);
    }
    if (
      typeof release.repo_url === "string" &&
      /^https:\/\/[^\s]{1,492}$/.test(release.repo_url)
    ) {
      cleanRelease.repo_url = release.repo_url;
    }
    if (
      typeof release.commit_sha === "string" &&
      /^[0-9a-f]{7,64}$/.test(release.commit_sha)
    ) {
      cleanRelease.commit_sha = release.commit_sha;
    }
    if (
      typeof release.image_digest === "string" &&
      /^sha256:[0-9a-f]{64}$/.test(release.image_digest)
    ) {
      cleanRelease.image_digest = release.image_digest;
    }
    if (
      typeof release.webhook_url === "string" &&
      /^https:\/\/[^\s]{1,492}$/.test(release.webhook_url)
    ) {
      cleanRelease.webhook_url = release.webhook_url;
    }
    if (release.endpoints && typeof release.endpoints === "object") {
      const validEndpoints: Record<string, string> = {};
      for (const [k, v] of Object.entries(release.endpoints)) {
        if (
          /^[a-z][a-z0-9_]{0,40}$/.test(k) &&
          typeof v === "string" &&
          /^https:\/\/[^\s]{1,492}$/.test(v)
        ) {
          validEndpoints[k] = v;
        }
      }
      if (Object.keys(validEndpoints).length > 0) {
        cleanRelease.endpoints = validEndpoints;
      }
    }
    if (typeof release.notes === "string" && release.notes.length > 0) {
      cleanRelease.notes = release.notes.slice(0, 1800);
    }

    return this.callScenarioTool<T>("mark_build_complete", {
      order_id: orderId,
      release: cleanRelease,
    });
  }

  async reportChangeLive<T = unknown>(
    orderId: string,
    version: string,
    commitSha?: string,
  ): Promise<T> {
    const args: Record<string, unknown> = {
      order_id: orderId,
      version,
    };
    if (typeof commitSha === "string" && /^[0-9a-f]{7,64}$/.test(commitSha)) {
      args.commit_sha = commitSha;
    }
    return this.callScenarioTool<T>("report_change_live", args);
  }

  async practiceReset<T = unknown>(args: Record<string, unknown> = {}): Promise<T> {
    return this.callScenarioTool<T>("practice_reset", args);
  }
}

/**
 * Resolves a WorldClient from a `world` config object using `factory_token` or `app_token`.
 */
export function createWorldClient(
  world: Record<string, unknown>,
  preferredToken: WorldTokenKind = "factory_token",
  log?: LoggerFn,
): WorldClient {
  const mcpUrl = typeof world.mcp_url === "string" ? world.mcp_url : undefined;
  if (!mcpUrl) {
    throw new Error("world.mcp_url is required to create WorldClient");
  }

  const secondaryToken: WorldTokenKind =
    preferredToken === "factory_token" ? "app_token" : "factory_token";

  const token =
    (typeof world[preferredToken] === "string" ? (world[preferredToken] as string) : undefined) ??
    (typeof world[secondaryToken] === "string" ? (world[secondaryToken] as string) : undefined) ??
    (typeof world.token === "string" ? world.token : undefined);

  if (!token) {
    throw new Error("world.factory_token or world.app_token is required");
  }

  const maxRetries = preferredToken === "factory_token" ? 5 : DEFAULT_MAX_503_RETRIES;
  return new WorldClient({ mcpUrl, token, maxRetries, log });
}
