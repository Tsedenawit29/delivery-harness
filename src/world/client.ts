import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { parseToolResultPayload } from "../relay/client.js";
import type { LoggerFn } from "../contract/handlers.js";

const DEFAULT_MAX_503_RETRIES = 5;
const DEFAULT_BASE_DELAY_MS = 500;
const DEFAULT_MAX_DELAY_MS = 16_000;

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
  notes?: string;
}

const defaultLogger: LoggerFn = (level, event, data) => {
  process.stderr.write(
    `${JSON.stringify({ ts: new Date().toISOString(), level, event, ...data })}\n`,
  );
};

/**
 * Checks whether an error represents an HTTP 503 Service Unavailable response.
 */
export function isHttp503Error(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }

  const record = err as Record<string, unknown>;
  if (record.code === 503 || record.status === 503 || record.statusCode === 503) {
    return true;
  }

  if (record.data && typeof record.data === "object") {
    const data = record.data as Record<string, unknown>;
    if (data.status === 503 || data.httpStatus === 503 || data.statusCode === 503) {
      return true;
    }
  }

  const message = err instanceof Error ? err.message : String(err);
  return /\b503\b|service unavailable/i.test(message);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

    await client.connect(transport);
    this.transport = transport;
    this.client = client;

    this.log("info", "world.connected", { mcp_url: this.mcpUrl });

    const { tools } = await client.listTools();
    const targetTools = new Set([
      "view",
      "ask_person",
      "mark_build_complete",
      "report_change_live",
    ]);
    const schemas: Record<string, unknown> = {};
    for (const tool of tools) {
      if (targetTools.has(tool.name)) {
        schemas[tool.name] = tool.inputSchema;
      }
    }
    this.log("info", "world.tool_schemas", { schemas });
  }

  async close(): Promise<void> {
    if (this.transport) {
      try {
        await this.transport.close();
      } catch {
        // Ignore close errors during teardown
      }
      this.transport = null;
    }
    this.client = null;
  }

  /**
   * Calls an MCP tool on the scenario world server, retrying HTTP 503 errors
   * with exponential backoff.
   */
  async callScenarioTool<T = unknown>(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<T> {
    let attempt = 0;

    while (true) {
      try {
        if (!this.client) {
          await this.connect();
        }

        const raw = await this.client!.callTool({
          name,
          arguments: args,
        });

        const parsed = parseToolResultPayload(raw);
        if (raw.isError) {
          const errText =
            typeof parsed === "string" ? parsed : JSON.stringify(parsed);
          throw new Error(`World tool ${name} failed: ${errText}`);
        }

        return parsed as T;
      } catch (err) {
        if (isHttp503Error(err) && attempt < this.maxRetries) {
          const delayMs = Math.min(
            this.baseDelayMs * 2 ** attempt,
            this.maxDelayMs,
          );
          attempt += 1;
          this.log("warn", "world.retry_503", {
            tool: name,
            attempt,
            delay_ms: delayMs,
            error: err instanceof Error ? err.message : String(err),
          });
          await this.close();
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
      cleanRelease.product_id = release.product_id;
    }
    if (typeof release.notes === "string" && release.notes.length > 0) {
      cleanRelease.notes = release.notes;
    }

    return this.callScenarioTool<T>("mark_build_complete", {
      order_id: orderId,
      release: cleanRelease,
    });
  }

  async reportChangeLive<T = unknown>(
    orderId: string,
    version: string,
  ): Promise<T> {
    return this.callScenarioTool<T>("report_change_live", {
      order_id: orderId,
      version,
    });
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

  return new WorldClient({ mcpUrl, token, log });
}

