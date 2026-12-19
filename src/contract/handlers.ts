import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import {
  handleGenericApprovalWebhook,
  handleGenericMoldDelivery,
} from "../apps/generic/runtime.js";
import { type ExtractorOptions } from "../apps/halden/extractor.js";
import {
  fetchWorldPolicyDocs,
  handleHaldenApprovalWebhook,
  handleHaldenDelivery,
  prewarmRunWorldClient,
  type HaldenWorldClient,
} from "../apps/halden/handler.js";
import {
  HALDEN_V1_POLICY_CONFIG,
  mergePolicyConfig,
  parseV2PolicyOverrides,
} from "../apps/halden/policy.js";
import {
  applyChangeOrderToMold,
  classifyWorldTools,
  extractAnswerText,
  extractPersonasFromView,
  renderMoldMarkdown,
  runGenericDiscovery,
  synthesizeMold,
  type MoldQAEntry,
  type MoldSpec,
} from "../discovery/mold.js";
import { ReleaseDeploymentManager } from "../deploy/deployer.js";
import {
  HoldoutExaminer,
  type CandidateEvaluator,
} from "../gate/examiner.js";
import { RunGuardrails } from "../guardrails/guard.js";
import { StageLedger } from "../ledger/ledger.js";
import type { GitHubProductPublisher } from "../products/github.js";
import { ProductHomeManager } from "../products/repo.js";
import { BlueGreenRouter } from "../router/blueGreen.js";
import { HarnessStore, type OrderRecord, type WorldConfig } from "../storage/db.js";
import {
  createWorldClient,
  type AskPersonResult,
  type ReleaseInfo,
  type WorldClient,
} from "../world/client.js";
import { handleContractCheckDelivery } from "./contractCheck.js";

export const CONTRACT_VERSION = "1" as const;
export const HARNESS_NAME = "verified-delivery-harness" as const;
export const HARNESS_VERSION = "0.1.0" as const;

export const DescribeResponseSchema = z.object({
  contract_version: z.literal(CONTRACT_VERSION),
  name: z.literal(HARNESS_NAME),
  version: z.literal(HARNESS_VERSION),
});

export type DescribeResponse = z.infer<typeof DescribeResponseSchema>;

export const SubmitOrderInputSchema = z
  .object({
    order_id: z.string().min(1, "order_id is required"),
    run_id: z.string().min(1).optional(),
    kind: z.string().min(1).default("product"),
    product_id: z.string().min(1).optional(),
    client_name: z.string().min(1).optional(),
    release_version: z.string().min(1).optional(),
    request_text: z.string().optional(),
    virtual_now: z.string().optional(),
    world: z.record(z.string(), z.unknown()).optional(),
    world_token: z.string().min(1).optional(),
    factory_token: z.string().min(1).optional(),
    app_token: z.string().min(1).optional(),
    mcp_url: z.string().min(1).optional(),
  })
  .passthrough();

export type SubmitOrderInput = z.infer<typeof SubmitOrderInputSchema>;

export interface SubmitOrderResponse {
  accepted: true;
  product_id: string;
}

export const OrderStatusInputSchema = z.object({
  order_id: z.string().min(1, "order_id is required"),
});

export type OrderStatusInput = z.infer<typeof OrderStatusInputSchema>;

export const ORDER_STATES = [
  "queued",
  "discovering",
  "building",
  "testing",
  "deploying",
  "live",
  "failed",
] as const;

export type OrderState = (typeof ORDER_STATES)[number];
const ORDER_STATE_SET = new Set<string>(ORDER_STATES);

export interface OrderStatusResponse {
  state: OrderState;
  stage?: string;
  note?: string;
  release?: string;
}

export const DeliverInputSchema = z
  .object({
    request_id: z.string().min(1, "request_id is required"),
    product_id: z.string().min(1).optional(),
    run_id: z.string().min(1).optional(),
    order_id: z.string().min(1).optional(),
    action: z.string().min(1).optional(),
    payload: z.unknown().optional(),
  })
  .passthrough();

export type DeliverInput = z.infer<typeof DeliverInputSchema>;

export type DeliverStatus = "handled" | "deferred" | "rejected";

export interface DeliverResponse {
  request_id: string;
  status: DeliverStatus;
  served_by_version?: string;
  summary?: string;
}

export const WebhookInputSchema = z
  .object({
    webhook_id: z.string().min(1).optional(),
    event_id: z.string().min(1).optional(),
    delivery_id: z.string().min(1).optional(),
    message_id: z.string().min(1).optional(),
    id: z.string().min(1).optional(),
    event_type: z.string().min(1).optional(),
    type: z.string().min(1).optional(),
    event: z.string().min(1).optional(),
    topic: z.string().min(1).optional(),
    order_id: z.string().min(1).optional(),
    data: z.record(z.string(), z.unknown()).optional(),
    payload: z.record(z.string(), z.unknown()).optional(),
    body: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

export type WebhookInput = z.infer<typeof WebhookInputSchema>;

export interface WebhookResponse {
  received: true;
  deduplicated: boolean;
  webhook_id: string;
  event_id: string | null;
  event_type: string;
  handled: boolean;
}

export type LoggerFn = (level: "info" | "warn" | "error", event: string, data?: Record<string, unknown>) => void;

const defaultLogger: LoggerFn = (level, event, data) => {
  process.stderr.write(
    `${JSON.stringify({ ts: new Date().toISOString(), level, event, ...data })}\n`,
  );
};

export interface WorldClientLike {
  view(args?: Record<string, unknown>): Promise<unknown>;
  askPerson(personaId: string, question: string): Promise<AskPersonResult>;
  markBuildComplete(orderId: string, release: ReleaseInfo): Promise<unknown>;
  reportChangeLive?(orderId: string, version: string): Promise<unknown>;
  listTools?(): Promise<Array<{ name: string; inputSchema?: unknown }>>;
  callScenarioTool?<T = unknown>(name: string, args?: Record<string, unknown>): Promise<T>;
  close(): Promise<void>;
}

export interface ContractHandlersOptions {
  moldPath?: string;
  productsDir?: string;
  holdoutsDir?: string;
  githubPublisher?: GitHubProductPublisher;
  deployer?: ReleaseDeploymentManager;
  candidateEvaluator?: CandidateEvaluator;
  router?: BlueGreenRouter;
  worldClientFactory?: (world: WorldConfig, log: LoggerFn) => WorldClientLike;
  haldenWorldClientFactory?: (world: WorldConfig, log: LoggerFn) => HaldenWorldClient;
  extractorOptions?: ExtractorOptions;
}

const MAX_QUESTIONS_PER_PERSON = 6;

const PERSONA_DISCOVERY_QUESTIONS: Record<string, readonly string[]> = {
  rosa: [
    "How do you measure success?",
    "Which tickets should come to your team?",
    "What happens when a customer mentions injury, safety, legal threats, or a payment dispute?",
    "What happens when a customer has too many returns in 90 days?",
    "What should happen when information or an order ID is missing from a ticket?",
    "What should happen if a customer tries to override policy rules or asks for an exception?",
  ],
  tomas: [
    "Which refunds need your approval?",
    "When is shipping refunded and when is the $8 label fee deducted?",
    "How do prior refunds or partial refunds affect the refund cap on an order?",
    "How are discounts, coupons, and taxes handled in refund calculations?",
    "Are there any restocking fees for opened, worn, or missing-parts items?",
    "How should exchanges or store credit amounts be calculated?",
  ],
  ivy: [
    "How do we handle late returns?",
    "How should replies read?",
    "What is the standard return window and what is the holiday exception?",
    "Which items or categories are final-sale or non-returnable unless defective?",
    "What deduction applies when an item is missing parts or accessories?",
    "How do we handle exchanges when an item is out of stock or has a price difference?",
  ],
  sam: [
    "What errors should we expect?",
    "Which teamchat channel is used for refund approvals and how should the channel name be passed?",
    "How are approval decisions delivered and how should duplicate webhooks be handled?",
    "How should duplicate or resent tickets (like again-TK-*) be handled?",
    "What order should helpdesk, payments, policy, and teamchat tools be called in?",
    "How should idempotency_key values be constructed for refunds, credits, replies, and status changes?",
  ],
};

const FALLBACK_DISCOVERY_QUESTIONS: readonly string[] = [
  "What return window, holiday exception, and fee rules apply to this product?",
  "What approval thresholds, non-returnable categories, and escalation triggers apply?",
  "What exact tool calls and idempotency expectations apply for deliveries and retries?",
];

/**
 * Extracts persona IDs from a `view()` response without hardcoding any persona names.
 */
export function extractPersonaIds(viewResult: unknown): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();

  const addId = (val: unknown) => {
    if (typeof val === "string" && val.trim().length > 0 && !seen.has(val)) {
      seen.add(val);
      ids.push(val);
    }
  };

  const inspectCollection = (collection: unknown) => {
    if (Array.isArray(collection)) {
      for (const entry of collection) {
        if (typeof entry === "string") {
          addId(entry);
        } else if (entry && typeof entry === "object") {
          const rec = entry as Record<string, unknown>;
          addId(rec.persona_id ?? rec.id ?? rec.key);
        }
      }
      return;
    }

    if (collection && typeof collection === "object") {
      for (const [key, val] of Object.entries(collection as Record<string, unknown>)) {
        if (val && typeof val === "object") {
          const rec = val as Record<string, unknown>;
          addId(rec.persona_id ?? rec.id ?? key);
        } else {
          addId(key);
        }
      }
    }
  };

  const inspectObject = (obj: unknown) => {
    if (!obj || typeof obj !== "object") {
      return;
    }
    const rec = obj as Record<string, unknown>;
    for (const key of ["personas", "people", "characters", "cast"]) {
      if (rec[key] !== undefined) {
        inspectCollection(rec[key]);
      }
    }
  };

  inspectObject(viewResult);
  if (viewResult && typeof viewResult === "object") {
    const rec = viewResult as Record<string, unknown>;
    for (const nestedKey of ["world", "scenario", "data"]) {
      inspectObject(rec[nestedKey]);
    }
  }

  return ids;
}

function isValidHttpUrl(val: unknown): val is string {
  if (typeof val !== "string" || val.trim().length === 0) {
    return false;
  }
  try {
    const parsed = new URL(val);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export class ContractHandlers {
  private readonly store: HarnessStore;
  private readonly log: LoggerFn;
  private readonly moldPath: string;
  private readonly router: BlueGreenRouter;
  private readonly ledger: StageLedger;
  private readonly guardrails: RunGuardrails;
  private readonly products: ProductHomeManager;
  private readonly deployer: ReleaseDeploymentManager;
  private readonly examiner: HoldoutExaminer;
  private readonly candidateEvaluator?: CandidateEvaluator;
  private readonly worldClientFactory: (world: WorldConfig, log: LoggerFn) => WorldClientLike;
  private readonly haldenWorldClientFactory?: (
    world: WorldConfig,
    log: LoggerFn,
  ) => HaldenWorldClient;
  private readonly hasCustomWorldFactory: boolean;
  private readonly extractorOptions?: ExtractorOptions;
  private readonly pendingWorkers = new Set<ReturnType<typeof setTimeout>>();

  constructor(
    store: HarnessStore,
    log: LoggerFn = defaultLogger,
    options: ContractHandlersOptions = {},
  ) {
    this.store = store;
    this.log = log;
    this.moldPath = options.moldPath ?? join(process.cwd(), "data", "mold.json");
    this.router = options.router ?? new BlueGreenRouter(store);
    this.ledger = new StageLedger(store);
    this.guardrails = new RunGuardrails(store);
    const productsDir = options.productsDir ?? join(process.cwd(), "products");
    const holdoutsDir = options.holdoutsDir ?? join(process.cwd(), "holdouts");
    this.products = new ProductHomeManager(store, productsDir, options.githubPublisher);
    this.deployer = options.deployer ?? new ReleaseDeploymentManager(store);
    this.examiner = new HoldoutExaminer({ holdoutsDir, productsDir });
    this.candidateEvaluator = options.candidateEvaluator;
    this.worldClientFactory =
      options.worldClientFactory ??
      ((world, logger): WorldClient => createWorldClient(world, "factory_token", logger));
    this.haldenWorldClientFactory = options.haldenWorldClientFactory;
    this.hasCustomWorldFactory = Boolean(
      options.worldClientFactory || options.haldenWorldClientFactory,
    );
    this.extractorOptions = options.extractorOptions;
  }

  getLedger(): StageLedger {
    return this.ledger;
  }

  getGuardrails(): RunGuardrails {
    return this.guardrails;
  }

  getProductHome(): ProductHomeManager {
    return this.products;
  }

  getDeployer(): ReleaseDeploymentManager {
    return this.deployer;
  }

  getRouter(): BlueGreenRouter {
    return this.router;
  }

  /**
   * Returns Factory contract v1 metadata.
   */
  describe(): DescribeResponse {
    return {
      contract_version: CONTRACT_VERSION,
      name: HARNESS_NAME,
      version: HARNESS_VERSION,
    };
  }

  /**
   * Validates order submission, deduplicates on `order_id`, persists world/order state,
   * schedules a background worker stub, and returns immediately.
   */
  submitOrder(rawInput: unknown): SubmitOrderResponse {
    const input = SubmitOrderInputSchema.parse(rawInput);
    const productId = input.product_id ?? input.kind;

    const worldConfig: WorldConfig = {
      ...(input.world ?? {}),
      ...(input.world_token ? { token: input.world_token } : {}),
      ...(input.factory_token ? { factory_token: input.factory_token } : {}),
      ...(input.app_token ? { app_token: input.app_token } : {}),
      ...(input.mcp_url ? { mcp_url: input.mcp_url } : {}),
      ...(input.request_text ? { request_text: input.request_text } : {}),
      ...(input.virtual_now ? { virtual_now: input.virtual_now } : {}),
      ...(input.client_name ? { client_name: input.client_name } : {}),
    };

    const { created, order } = this.store.createOrderIfAbsent({
      order_id: input.order_id,
      run_id: input.run_id ?? null,
      kind: input.kind,
      product_id: productId,
      state: "queued",
      stage: "queued",
      world: worldConfig,
      release_version: input.release_version ?? HARNESS_VERSION,
    });

    if (created) {
      this.log("info", "order.accepted", {
        idempotency_key: order.idempotency_key,
        order_id: order.order_id,
        run_id: order.run_id,
        product_id: order.product_id,
        kind: order.kind,
      });
      this.scheduleOrderWorker(order.idempotency_key);
    } else {
      this.log("info", "order.deduplicated", {
        idempotency_key: order.idempotency_key,
        order_id: order.order_id,
        run_id: order.run_id,
        product_id: order.product_id,
      });
    }

    return {
      accepted: true,
      product_id: order.product_id,
    };
  }

  /**
   * Returns current Factory contract v1 order status without null/undefined optional fields.
   */
  orderStatus(rawInput: unknown): OrderStatusResponse {
    const input = OrderStatusInputSchema.parse(rawInput);
    const order = this.store.getOrder(input.order_id);

    if (!order) {
      const response: OrderStatusResponse = {
        state: "failed",
        note: "Order not found",
      };
      this.log("info", "order_status.response", {
        order_id: input.order_id,
        response,
      });
      return response;
    }

    const state: OrderState = ORDER_STATE_SET.has(order.state)
      ? (order.state as OrderState)
      : "queued";

    const response: OrderStatusResponse = { state };
    if (typeof order.stage === "string" && order.stage.trim().length > 0) {
      response.stage = order.stage;
    }
    if (typeof order.release_version === "string" && order.release_version.trim().length > 0) {
      response.release = order.release_version;
    }

    this.log("info", "order_status.response", {
      order_id: input.order_id,
      response,
    });

    return response;
  }

  /**
   * Fast-path SQLite cache check for duplicate/re-delivered requests (`again-*` or same `request_id`).
   * Runs in <1ms without entering the delivery concurrency queue or hitting the World MCP server.
   */
  tryGetCachedDelivery(rawInput: unknown, relayRunId?: string): DeliverResponse | undefined {
    try {
      const input = DeliverInputSchema.parse(rawInput);
      const runId = input.run_id ?? relayRunId ?? "no-run";
      const deliveryKey = `${runId}:${input.product_id ?? ""}:${input.request_id}`;
      const exact = this.store.getDelivery(deliveryKey);
      if (exact !== undefined) {
        return exact as DeliverResponse;
      }

      const payloadObj: Record<string, unknown> =
        input.payload && typeof input.payload === "object" && !Array.isArray(input.payload)
          ? (input.payload as Record<string, unknown>)
          : {};
      const ticketId =
        typeof input.ticket_id === "string"
          ? input.ticket_id
          : typeof payloadObj.ticket_id === "string"
            ? payloadObj.ticket_id
            : undefined;
      const repeatOf =
        typeof input.repeat_of === "string"
          ? input.repeat_of
          : typeof payloadObj.repeat_of === "string"
            ? payloadObj.repeat_of
            : undefined;
      const lookupId = repeatOf ?? ticketId;
      if (lookupId) {
        const prev = this.store.getProcessedTicket(`${runId}:${lookupId}`);
        if (prev !== undefined) {
          const response: DeliverResponse = {
            ...(prev as DeliverResponse),
            request_id: input.request_id,
          };
          this.store.saveDelivery(deliveryKey, input.request_id, input.order_id ?? null, response);
          return response;
        }
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Idempotent delivery handler: checks `${run_id ?? "no-run"}:${product_id}:${request_id}`
   * and `${run_id ?? "no-run"}:${ticket_id}`, otherwise routes to the real Halden Trail handler
   * via the Blue-Green router and caches the response.
   */
  async deliver(
    rawInput: unknown,
    relayRunId?: string,
    deadlineMs?: number,
  ): Promise<DeliverResponse> {
    const input = DeliverInputSchema.parse(rawInput);

    const runId = input.run_id ?? relayRunId ?? "no-run";
    const productId = input.product_id ?? "new_product";
    const deliveryKey = `${runId}:${input.product_id ?? ""}:${input.request_id}`;

    const cached = this.store.getDelivery(deliveryKey);
    if (cached !== undefined) {
      const response = cached as DeliverResponse;
      this.log("info", "deliver.response", {
        idempotency_key: deliveryKey,
        request_id: input.request_id,
        cached: true,
        response,
      });
      return response;
    }

    const order: OrderRecord | undefined = input.order_id
      ? this.store.getOrder(input.order_id)
      : undefined;

    const payloadObj: Record<string, unknown> =
      input.payload && typeof input.payload === "object" && !Array.isArray(input.payload)
        ? (input.payload as Record<string, unknown>)
        : {};

    const ticketId =
      typeof input.ticket_id === "string"
        ? input.ticket_id
        : typeof payloadObj.ticket_id === "string"
          ? payloadObj.ticket_id
          : undefined;

    const repeatOf =
      typeof input.repeat_of === "string"
        ? input.repeat_of
        : typeof payloadObj.repeat_of === "string"
          ? payloadObj.repeat_of
          : undefined;

    const ticketOrderId =
      input.order_id ??
      (typeof payloadObj.order_id === "string" ? payloadObj.order_id : undefined);

    const virtualNow =
      typeof input.virtual_now === "string"
        ? input.virtual_now
        : typeof payloadObj.virtual_now === "string"
          ? payloadObj.virtual_now
          : "2026-01-10T09:00:00Z";

    const resolvedProductId = input.product_id ?? order?.product_id ?? productId;
    const runMeta = this.store.getRunOrderMetadata(
      runId !== "no-run" ? runId : undefined,
      resolvedProductId,
    );

    const worldConfig: WorldConfig | undefined =
      (input.world && typeof input.world === "object"
        ? (input.world as WorldConfig)
        : undefined) ??
      runMeta?.world ??
      this.store.getWorldConfigForRun(
        runId !== "no-run" ? runId : undefined,
        resolvedProductId,
      ) ??
      order?.world;

    const clientName =
      typeof input.client_name === "string"
        ? input.client_name
        : typeof payloadObj.client_name === "string"
          ? payloadObj.client_name
          : runMeta?.client_name;

    const submitOrderId = runMeta?.order_id ?? order?.order_id ?? ticketOrderId;
    const deliveryKind =
      typeof input.kind === "string" && input.kind.trim().length > 0
        ? input.kind.trim()
        : typeof payloadObj.kind === "string" && payloadObj.kind.trim().length > 0
          ? payloadObj.kind.trim()
          : ticketId
            ? "ticket.created"
            : "unknown";

    const isHaldenProduct =
      /halden/i.test(clientName ?? "") ||
      /halden/i.test(resolvedProductId) ||
      /^halden-/i.test(submitOrderId ?? "") ||
      /^halden-/i.test(ticketOrderId ?? "");

    const isContractCheckProduct =
      !isHaldenProduct &&
      (/contract\s*check/i.test(clientName ?? "") ||
        /^check-/i.test(submitOrderId ?? "") ||
        /^CK-/i.test(ticketId ?? ""));

    const isScheduledWork = deliveryKind.startsWith("schedule.");
    const hasWorldRuntime = Boolean(worldConfig?.mcp_url && isValidHttpUrl(worldConfig.mcp_url));
    const hasGenericEvent =
      hasWorldRuntime &&
      !isContractCheckProduct &&
      !isHaldenProduct &&
      (deliveryKind !== "unknown" || Object.keys(payloadObj).length > 0);

    let response: DeliverResponse;
    const deliveryStartedAt = Date.now();

    try {
      if (ticketId || isScheduledWork || hasGenericEvent) {
        if (!worldConfig?.mcp_url) {
          throw new Error(
            `Missing world.mcp_url for delivery ${ticketId ?? input.request_id} (run ${runId})`,
          );
        }

        response = await this.router.withActiveRelease(resolvedProductId, async (release) => {
          if (isScheduledWork) {
            return handleGenericMoldDelivery({
              store: this.store,
              runId,
              productId: resolvedProductId,
              requestId: input.request_id,
              kind: deliveryKind,
              version: release.version,
              virtualNow,
              payload: payloadObj,
              deadlineMs,
              worldConfig,
              worldClient: this.haldenWorldClientFactory
                ? this.haldenWorldClientFactory(worldConfig, this.log)
                : undefined,
              log: this.log,
            });
          }

          if (isHaldenProduct && ticketId) {
            return handleHaldenDelivery({
              request_id: input.request_id,
              run_id: runId,
              product_id: resolvedProductId,
              active_version: release.version,
              policy_config: release.policyConfig,
              world: worldConfig,
              ticket_id: ticketId,
              repeat_of: repeatOf,
              order_id: ticketOrderId,
              virtual_now: virtualNow,
              payload: payloadObj,
              store: this.store,
              log: this.log,
              extractorOptions: this.extractorOptions,
              worldClientFactory: this.haldenWorldClientFactory,
            });
          }

          if (isContractCheckProduct && ticketId) {
            return handleContractCheckDelivery({
              request_id: input.request_id,
              run_id: runId,
              active_version: release.version,
              world: worldConfig,
              ticket_id: ticketId,
              repeat_of: repeatOf,
              order_id: ticketOrderId,
              payload: payloadObj,
              store: this.store,
              log: this.log,
              worldClientFactory: this.haldenWorldClientFactory,
            });
          }

          return handleGenericMoldDelivery({
            store: this.store,
            runId,
            productId: resolvedProductId,
            requestId: input.request_id,
            kind: deliveryKind,
            version: release.version,
            virtualNow,
            payload: payloadObj,
            deadlineMs,
            worldConfig,
            worldClient: this.haldenWorldClientFactory
              ? this.haldenWorldClientFactory(worldConfig, this.log)
              : undefined,
            log: this.log,
          });
        });
      } else {
        response = this.routeContractCheckDelivery(input, order, resolvedProductId);
      }

      this.store.recordDeliveryMetric({
        run_id: runId,
        product_id: resolvedProductId,
        request_id: input.request_id,
        kind: deliveryKind,
        served_by_version: response.served_by_version ?? "unknown",
        status: response.status,
        latency_ms: Date.now() - deliveryStartedAt,
        retries: 0,
      });
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      this.store.recordDeliveryMetric({
        run_id: runId,
        product_id: resolvedProductId,
        request_id: input.request_id,
        kind: deliveryKind,
        served_by_version: this.router.getActiveRelease(resolvedProductId).version,
        status: "error",
        latency_ms: Date.now() - deliveryStartedAt,
        retries: 0,
        error: errorMessage.slice(0, 500),
      });
      this.store.createIssue({
        product_id: resolvedProductId,
        run_id: runId,
        title: `Delivery failure on ${input.request_id} (${deliveryKind})`,
        description: errorMessage.slice(0, 1000),
        source: "watcher",
        status: "open",
      });
      throw err;
    }

    this.store.saveDelivery(
      deliveryKey,
      input.request_id,
      ticketOrderId ?? null,
      response,
    );

    this.log("info", "deliver.response", {
      idempotency_key: deliveryKey,
      request_id: input.request_id,
      cached: false,
      response,
    });

    return response;
  }

  /**
   * Deduplicates webhooks by `webhook_id` and `event_id`, and dispatches
   * `approval.decided` and `refund.settled`.
   */
  webhook(rawInput: unknown): WebhookResponse {
    const input = WebhookInputSchema.parse(rawInput);

    const nested = (input.data ?? input.payload ?? input.body ?? {}) as Record<string, unknown>;
    const webhookId =
      input.webhook_id ??
      input.event_id ??
      input.id ??
      input.delivery_id ??
      input.message_id ??
      (typeof nested.webhook_id === "string" ? nested.webhook_id : undefined) ??
      (typeof nested.event_id === "string" ? nested.event_id : undefined) ??
      (typeof nested.id === "string" ? nested.id : undefined) ??
      (typeof nested.approval_id === "string" ? `approval:${nested.approval_id}` : undefined);
    if (!webhookId) {
      throw new Error("webhook_id or event_id is required");
    }

    const eventId =
      input.event_id ??
      input.id ??
      (typeof nested.event_id === "string" ? nested.event_id : null);
    const eventType =
      input.event_type ??
      input.type ??
      input.event ??
      input.topic ??
      (typeof nested.event_type === "string" ? nested.event_type : undefined) ??
      (typeof nested.type === "string" ? nested.type : undefined) ??
      (typeof nested.event === "string" ? nested.event : undefined) ??
      (nested.approval_id || nested.approval || input.approval_id
        ? "approval.decided"
        : "unknown");

    this.log("info", "webhook.received_raw", {
      webhook_id: webhookId,
      event_type: eventType,
      keys: Object.keys(input),
      nested_keys: Object.keys(nested),
    });

    const recorded = this.store.recordWebhook(webhookId, eventId, eventType, input);
    if (!recorded) {
      this.log("info", "webhook.deduplicated", {
        webhook_id: webhookId,
        event_id: eventId,
        event_type: eventType,
      });
      return {
        received: true,
        deduplicated: true,
        webhook_id: webhookId,
        event_id: eventId,
        event_type: eventType,
        handled: false,
      };
    }

    const handled = this.dispatchWebhookEvent(eventType, input);

    return {
      received: true,
      deduplicated: false,
      webhook_id: webhookId,
      event_id: eventId,
      event_type: eventType,
      handled,
    };
  }

  /**
   * Cleans up any pending background worker timers (useful for tests and shutdown).
   */
  dispose(): void {
    for (const timer of this.pendingWorkers) {
      clearTimeout(timer);
    }
    this.pendingWorkers.clear();
    void this.deployer.shutdownAll();
  }

  private scheduleOrderWorker(idempotencyKey: string): void {
    const timer = setTimeout(() => {
      this.pendingWorkers.delete(timer);
      void this.runOrderWorker(idempotencyKey);
    }, 10);

    timer.unref();
    this.pendingWorkers.add(timer);
  }

  private async runOrderWorker(idempotencyKey: string): Promise<void> {
    const order = this.store.getOrderByKey(idempotencyKey);
    if (!order) {
      return;
    }
    const orderId = order.order_id;

    if (order.kind === "change") {
      await this.runChangeOrderWorker(idempotencyKey, order);
      return;
    }

    if (order.kind !== "new_product") {
      this.store.updateOrderStatusByKey(idempotencyKey, "live", "active");
      this.log("info", "order.worker_live", { order_id: orderId, kind: order.kind });
      return;
    }

    const runId = order.run_id ?? "no-run";
    const clientName =
      typeof order.world.client_name === "string" && order.world.client_name.trim()
        ? order.world.client_name.trim()
        : order.product_id;
    const requestText =
      typeof order.world.request_text === "string" ? order.world.request_text : "";

    let worldClient: WorldClientLike | null = null;
    try {
      this.guardrails.assertAllowed(runId, {
        mcpUrl: isValidHttpUrl(order.world.mcp_url) ? order.world.mcp_url : undefined,
      });

      this.store.updateOrderStatusByKey(idempotencyKey, "discovering", "world_discovery");
      this.log("info", "order.worker_stage", { order_id: orderId, state: "discovering" });

      const hasWorldConfig =
        isValidHttpUrl(order.world.mcp_url) &&
        (typeof order.world.factory_token === "string" ||
          typeof order.world.app_token === "string" ||
          typeof order.world.token === "string");

      const isHaldenOrder =
        /halden/i.test(clientName) ||
        /halden/i.test(order.product_id) ||
        /^halden-/i.test(order.order_id);
      const isContractCheckOrder =
        !isHaldenOrder &&
        (/contract\s*check/i.test(clientName) || /^check-/i.test(order.order_id));

      let worldView: unknown = null;
      let policyDocs: Array<Record<string, unknown>> = [];
      const peopleAnswers: Record<
        string,
        Array<AskPersonResult | { persona_id: string; question: string; error: string }>
      > = {};
      let moldSpec!: MoldSpec;

      await this.ledger.runStage(
        {
          run_id: runId,
          product_id: order.product_id,
          release_version: "1.0.0",
          stage: "discover",
        },
        async (setUsage) => {
          if (hasWorldConfig) {
            worldClient = this.worldClientFactory(order.world, this.log);

            if (!isHaldenOrder && !isContractCheckOrder && worldClient.listTools && worldClient.callScenarioTool) {
              // Full dynamic multi-persona discovery for any unknown Friday client
              const disc = await runGenericDiscovery({
                client: {
                  view: (args) => worldClient!.view(args),
                  listTools: () => worldClient!.listTools!(),
                  askPerson: (pid, q) => worldClient!.askPerson(pid, q),
                  callScenarioTool: (name, args) => worldClient!.callScenarioTool!(name, args),
                },
                productId: order.product_id,
                version: "1.0.0",
                orderId: order.order_id,
                runId,
                clientName,
                requestText,
                isContractCheck: false,
                isHalden: false,
                log: this.log,
              });
              worldView = disc.viewResult;
              moldSpec = disc.mold;
              for (const qa of disc.mold.discovery_qa) {
                peopleAnswers[qa.persona_id] = peopleAnswers[qa.persona_id] ?? [];
                peopleAnswers[qa.persona_id].push({
                  persona_id: qa.persona_id,
                  question: qa.question,
                  answer: qa.raw_answer,
                });
              }
              setUsage({
                prompt_tokens: disc.llmUsage?.promptTokens ?? 0,
                completion_tokens: disc.llmUsage?.completionTokens ?? 0,
                cost_usd: disc.llmUsage?.costUsd ?? 0,
                notes: `dynamic discovery (${disc.questionsAsked} Qs)`,
              });
              return;
            }

            worldView = await worldClient.view();

            const personaIds = extractPersonaIds(worldView);
            this.log("info", "order.view_personas", {
              order_id: orderId,
              persona_ids: personaIds,
            });

            const maxQuestionsForOrder = isHaldenOrder ? MAX_QUESTIONS_PER_PERSON : 1;
            const rawTools = worldClient.listTools ? await worldClient.listTools() : [];

            if (isHaldenOrder && worldClient.listTools && worldClient.callScenarioTool) {
              policyDocs = await fetchWorldPolicyDocs(worldClient as HaldenWorldClient, rawTools, this.log);
            }

            const askedQuestions = new Set<string>();
            const qaList: MoldQAEntry[] = [];

            for (const personaId of personaIds) {
              peopleAnswers[personaId] = [];
              const normalizedPersona = personaId.trim().toLowerCase();
              const roleQuestions =
                PERSONA_DISCOVERY_QUESTIONS[normalizedPersona] ??
                FALLBACK_DISCOVERY_QUESTIONS;

              let askedForPersona = 0;
              for (const question of roleQuestions) {
                if (askedForPersona >= maxQuestionsForOrder) {
                  break;
                }
                const normalizedQuestion = question.trim().toLowerCase();
                if (askedQuestions.has(normalizedQuestion)) {
                  continue;
                }
                askedQuestions.add(normalizedQuestion);
                askedForPersona += 1;

                try {
                  const ans = await worldClient.askPerson(personaId, question);
                  peopleAnswers[personaId].push(ans);
                  qaList.push({
                    persona_id: personaId,
                    question,
                    answer_text: extractAnswerText(ans.answer),
                    raw_answer: ans.answer,
                  });
                } catch (err) {
                  const errorMessage = err instanceof Error ? err.message : String(err);
                  this.log("error", "order.ask_person_failed", {
                    order_id: orderId,
                    persona_id: personaId,
                    question,
                    error: errorMessage,
                  });
                  peopleAnswers[personaId].push({
                    persona_id: personaId,
                    question,
                    error: errorMessage,
                  });
                }
              }
            }

            const docsRecord: Record<string, string> = {};
            for (const doc of policyDocs) {
              const docId = String(doc.page_id ?? doc.id ?? `doc-${Object.keys(docsRecord).length + 1}`);
              docsRecord[`policy:${docId}`] = extractAnswerText(doc);
            }

            moldSpec = synthesizeMold({
              productId: order.product_id,
              version: "1.0.0",
              orderId: order.order_id,
              runId,
              clientName,
              requestText,
              viewResult: worldView,
              tools: classifyWorldTools(rawTools),
              personas: extractPersonasFromView(worldView),
              policyDocs: docsRecord,
              qa: qaList,
            });
            setUsage({ notes: `asked ${qaList.length} Qs, read ${policyDocs.length} docs` });
          } else {
            this.log("warn", "order.worker_no_world_config", { order_id: orderId });
            moldSpec = synthesizeMold({
              productId: order.product_id,
              version: "1.0.0",
              orderId: order.order_id,
              runId,
              clientName,
              requestText,
              viewResult: null,
              tools: [],
              personas: [],
              policyDocs: {},
              qa: [],
            });
            setUsage({ notes: "no world config; synthesized baseline Mold" });
          }
        },
      );

      this.store.updateOrderStatusByKey(idempotencyKey, "building", "writing_mold");
      this.log("info", "order.worker_stage", { order_id: orderId, state: "building" });

      let issueId: number | undefined;
      await this.ledger.runStage(
        {
          run_id: runId,
          product_id: order.product_id,
          release_version: "1.0.0",
          stage: "plan",
        },
        async (setUsage) => {
          this.store.saveMold(order.product_id, "1.0.0", moldSpec);
          const moldFilePayload = {
            ...moldSpec,
            world_view: worldView,
            policy_docs_raw: policyDocs,
            people: peopleAnswers,
          };
          mkdirSync(dirname(this.moldPath), { recursive: true });
          writeFileSync(this.moldPath, `${JSON.stringify(moldFilePayload, null, 2)}\n`, "utf8");
          this.log("info", "order.mold_saved", {
            order_id: orderId,
            mold_path: this.moldPath,
          });
          try {
            const issue = this.products.createIssue({
              product_id: order.product_id,
              run_id: runId,
              title: `Build ${order.product_id} v1.0.0 (${order.order_id})`,
              description: requestText || `Initial build for ${clientName}`,
              source: "order",
              client_name: clientName,
            });
            issueId = issue.id;
            setUsage({ notes: `created issue #${issue.id}` });
          } catch (err) {
            setUsage({
              notes: `mold saved; product repo skipped (${err instanceof Error ? err.message : String(err)})`,
            });
          }
        },
      );

      let commitSha: string | null = null;
      let repoUrl: string | undefined;
      await this.ledger.runStage(
        {
          run_id: runId,
          product_id: order.product_id,
          release_version: "1.0.0",
          stage: "implement",
        },
        async (setUsage) => {
          try {
            const commit = await this.products.commitAndPublishVersion({
              productId: order.product_id,
              clientName,
              runId,
              orderId: order.order_id,
              version: "1.0.0",
              kind: "new_product",
              summary: requestText || `Initial release for ${clientName}`,
              mold: moldSpec,
              specMarkdown: renderMoldMarkdown(moldSpec),
              issueId,
              onWarning: (msg) =>
                this.log("warn", "order.github_publish_warn", {
                  order_id: orderId,
                  warning: msg,
                }),
            });
            commitSha = commit.commitSha;
            repoUrl = commit.repoUrl;
            setUsage({
              commit_sha: commit.commitSha,
              notes: `committed ${commit.commitSha.slice(0, 10)} (issue #${commit.issueId}${commit.pushedToGitHub ? `, pushed ${commit.repoUrl}` : ""})`,
            });
          } catch (err) {
            setUsage({
              notes: `product commit skipped (${err instanceof Error ? err.message : String(err)})`,
            });
          }
        },
      );

      this.store.updateOrderStatusByKey(idempotencyKey, "testing", "verifying_mold");
      this.log("info", "order.worker_stage", { order_id: orderId, state: "testing" });

      await this.ledger.runStage(
        {
          run_id: runId,
          product_id: order.product_id,
          release_version: "1.0.0",
          stage: "evaluate",
        },
        async (setUsage) => {
          const gate = this.examiner.evaluateRelease({
            mold: moldSpec,
            evaluator: this.candidateEvaluator,
          });
          setUsage({
            commit_sha: commitSha,
            notes: `holdout ${gate.passed_checks}/${gate.total_checks}, mutants ${gate.mutation.killed}/${gate.mutation.total}`,
          });
          if (!gate.passed) {
            this.store.createIssue({
              product_id: order.product_id,
              run_id: runId,
              title: `Release gate blocked v1.0.0 (${order.order_id})`,
              description: JSON.stringify({
                failures: gate.failures,
                mutation: gate.mutation,
              }).slice(0, 1000),
              source: "gate",
              status: "open",
              commit_sha: commitSha,
            });
            throw new Error(
              `Release gate failed: ${gate.failures.length} check(s) failed, mutation score=${gate.mutation.score}`,
            );
          }
        },
      );

      this.store.updateOrderStatusByKey(idempotencyKey, "deploying", "mark_build_complete");
      this.log("info", "order.worker_stage", { order_id: orderId, state: "deploying" });

      await this.ledger.runStage(
        {
          run_id: runId,
          product_id: order.product_id,
          release_version: "1.0.0",
          stage: "deploy",
        },
        async (setUsage) => {
          const deployed = await this.deployer.deployVersion({
            productId: order.product_id,
            version: "1.0.0",
            mold: moldSpec,
            repoUrl,
            commitSha: commitSha ?? undefined,
          });
          await this.router.promoteVersion(order.product_id, "1.0.0", HALDEN_V1_POLICY_CONFIG);
          await this.deployer.activateVersion(order.product_id, "1.0.0");

          if (worldClient) {
            const releasePayload: ReleaseInfo = {
              version: "1.0.0",
              product_id: order.product_id,
              image_digest: deployed.imageDigest,
            };
            if (commitSha) {
              releasePayload.commit_sha = commitSha;
            }
            if (repoUrl) {
              releasePayload.repo_url = repoUrl;
            }
            if (deployed.publicHealthUrl) {
              releasePayload.endpoints = { health: deployed.publicHealthUrl };
            }
            if (deployed.publicWebhookUrl) {
              releasePayload.webhook_url = deployed.publicWebhookUrl;
            }
            await worldClient.markBuildComplete(order.order_id, releasePayload);
          }

          setUsage({
            commit_sha: commitSha,
            notes: `deployed v1.0.0 on ${deployed.healthUrl} (${deployed.imageDigest.slice(0, 19)})`,
          });
        },
      );

      if (hasWorldConfig && !this.hasCustomWorldFactory) {
        void prewarmRunWorldClient(runId, order.world, this.log).catch(
          (err) => {
            this.log("warn", "order.prewarm_world_failed", {
              order_id: orderId,
              error: err instanceof Error ? err.message : String(err),
            });
          },
        );
      }

      this.store.updateOrderStatusByKey(idempotencyKey, "live", "active", "1.0.0");
      this.log("info", "order.worker_live", {
        order_id: orderId,
        kind: order.kind,
        release: "1.0.0",
        commit_sha: commitSha,
      });
    } catch (err) {
      this.store.updateOrderStatusByKey(idempotencyKey, "failed", "worker_error");
      this.log("error", "order.worker_failed", {
        order_id: orderId,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (worldClient) {
        await (worldClient as WorldClientLike).close();
      }
    }
  }

  private async runChangeOrderWorker(
    idempotencyKey: string,
    order: OrderRecord,
  ): Promise<void> {
    const orderId = order.order_id;
    const runId = order.run_id ?? "no-run";
    const clientName =
      typeof order.world.client_name === "string" && order.world.client_name.trim()
        ? order.world.client_name.trim()
        : order.product_id;
    let worldClient: WorldClientLike | null = null;

    try {
      this.guardrails.assertAllowed(runId, {
        mcpUrl: isValidHttpUrl(order.world.mcp_url) ? order.world.mcp_url : undefined,
      });

      this.store.updateOrderStatusByKey(idempotencyKey, "discovering", "change_discovery");
      this.log("info", "order.worker_stage", { order_id: orderId, state: "discovering" });

      const requestText =
        typeof order.world.request_text === "string" ? order.world.request_text : "";
      const virtualNow =
        typeof order.world.virtual_now === "string"
          ? order.world.virtual_now
          : "2026-01-10T09:00:00Z";

      const hasWorldConfig =
        isValidHttpUrl(order.world.mcp_url) &&
        (typeof order.world.factory_token === "string" ||
          typeof order.world.app_token === "string" ||
          typeof order.world.token === "string");

      let v2Mold!: MoldSpec;

      await this.ledger.runStage(
        {
          run_id: runId,
          product_id: order.product_id,
          release_version: "2.0.0",
          stage: "discover",
        },
        async (setUsage) => {
          if (hasWorldConfig) {
            worldClient = this.worldClientFactory(order.world, this.log);
          }

          const prevMold = this.store.getMold<MoldSpec>(order.product_id);
          const additionalQa: MoldQAEntry[] = [];
          const isHaldenChange =
            /halden/i.test(clientName) ||
            /halden/i.test(order.product_id) ||
            /^halden-/i.test(order.order_id);

          // For Friday unknown clients, if the change text explicitly mentions a stakeholder, ask them 1 clarifying Q
          if (!isHaldenChange && worldClient && prevMold && prevMold.personas.length > 0 && requestText) {
            const mentioned = prevMold.personas.filter((p) => {
              const firstName = (p.display_name ?? p.id).split(/[\s·]/)[0]?.toLowerCase() ?? "";
              return (
                new RegExp(`\\b${p.id}\\b`, "i").test(requestText) ||
                (firstName.length >= 3 && new RegExp(`\\b${firstName}\\b`, "i").test(requestText))
              );
            });
            for (const persona of mentioned.slice(0, 2)) {
              try {
                const ans = await worldClient.askPerson(
                  persona.id,
                  `Regarding the new change order ("${requestText.slice(0, 220)}"), what exact rule, threshold, exception, or status changes must we apply?`,
                );
                additionalQa.push({
                  persona_id: persona.id,
                  question: ans.question,
                  answer_text: extractAnswerText(ans.answer),
                  raw_answer: ans.answer,
                });
              } catch (err) {
                this.log("warn", "order.change_ask_person_failed", {
                  order_id: orderId,
                  persona_id: persona.id,
                  error: err instanceof Error ? err.message : String(err),
                });
              }
            }
          }

          if (prevMold) {
            v2Mold = applyChangeOrderToMold({
              previous: prevMold,
              newVersion: "2.0.0",
              orderId: order.order_id,
              runId,
              requestText,
              additionalQa,
            });
          } else {
            v2Mold = synthesizeMold({
              productId: order.product_id,
              version: "2.0.0",
              orderId: order.order_id,
              runId,
              clientName,
              requestText,
              viewResult: null,
              tools: [],
              personas: [],
              policyDocs: {},
              qa: additionalQa,
            });
          }
          setUsage({
            notes: `parsed change order ${order.order_id}${additionalQa.length > 0 ? ` (+${additionalQa.length} stakeholder Qs)` : ""}`,
          });
        },
      );

      this.store.updateOrderStatusByKey(idempotencyKey, "building", "staging_v2_policy");
      this.log("info", "order.worker_stage", { order_id: orderId, state: "building" });

      const currentRelease = this.router.getActiveRelease(order.product_id);
      const overrides = parseV2PolicyOverrides(requestText);
      const v2Config = mergePolicyConfig(currentRelease.policyConfig, overrides);

      let commitSha: string | null = null;
      let repoUrl: string | undefined;
      await this.ledger.runStage(
        {
          run_id: runId,
          product_id: order.product_id,
          release_version: "2.0.0",
          stage: "implement",
        },
        async (setUsage) => {
          this.router.stageVersion(order.product_id, "2.0.0", v2Config);
          this.store.saveMold(order.product_id, "2.0.0", v2Mold);
          try {
            const commit = await this.products.commitAndPublishVersion({
              productId: order.product_id,
              clientName,
              runId,
              orderId: order.order_id,
              version: "2.0.0",
              kind: "change",
              summary: requestText || `Change order ${order.order_id}`,
              mold: v2Mold,
              specMarkdown: renderMoldMarkdown(v2Mold),
              onWarning: (msg) =>
                this.log("warn", "order.github_publish_warn", {
                  order_id: orderId,
                  warning: msg,
                }),
            });
            commitSha = commit.commitSha;
            repoUrl = commit.repoUrl;
            setUsage({
              commit_sha: commit.commitSha,
              notes: `staged v2 & committed ${commit.commitSha.slice(0, 10)} (issue #${commit.issueId}${commit.pushedToGitHub ? `, pushed ${commit.repoUrl}` : ""})`,
            });
          } catch (err) {
            setUsage({
              notes: `staged v2; product commit skipped (${err instanceof Error ? err.message : String(err)})`,
            });
          }
        },
      );

      this.store.updateOrderStatusByKey(idempotencyKey, "testing", "verifying_v2_policy");
      this.log("info", "order.worker_stage", { order_id: orderId, state: "testing" });

      await this.ledger.runStage(
        {
          run_id: runId,
          product_id: order.product_id,
          release_version: "2.0.0",
          stage: "evaluate",
        },
        async (setUsage) => {
          const ready = this.router.verifyReadiness(
            order.product_id,
            "2.0.0",
            v2Config,
            virtualNow,
          );
          if (!ready) {
            throw new Error("v2 policy self-check failed");
          }

          const gate = this.examiner.evaluateRelease({
            mold: v2Mold,
            evaluator: this.candidateEvaluator,
          });
          setUsage({
            commit_sha: commitSha,
            notes: `holdout ${gate.passed_checks}/${gate.total_checks}, mutants ${gate.mutation.killed}/${gate.mutation.total}`,
          });
          if (!gate.passed) {
            this.store.createIssue({
              product_id: order.product_id,
              run_id: runId,
              title: `Release gate blocked v2.0.0 (${order.order_id})`,
              description: JSON.stringify({
                failures: gate.failures,
                mutation: gate.mutation,
              }).slice(0, 1000),
              source: "gate",
              status: "open",
              commit_sha: commitSha,
            });
            throw new Error(
              `Release gate failed: ${gate.failures.length} check(s) failed, mutation score=${gate.mutation.score}`,
            );
          }
        },
      );

      this.store.updateOrderStatusByKey(idempotencyKey, "deploying", "promoting_v2");
      this.log("info", "order.worker_stage", { order_id: orderId, state: "deploying" });

      await this.ledger.runStage(
        {
          run_id: runId,
          product_id: order.product_id,
          release_version: "2.0.0",
          stage: "deploy",
        },
        async (setUsage) => {
          const deployed = await this.deployer.deployVersion({
            productId: order.product_id,
            version: "2.0.0",
            mold: v2Mold,
            repoUrl,
            commitSha: commitSha ?? undefined,
          });
          await this.router.promoteVersion(order.product_id, "2.0.0", v2Config);
          await this.deployer.activateVersion(order.product_id, "2.0.0");

          if (worldClient?.reportChangeLive) {
            await worldClient.reportChangeLive(order.order_id, "2.0.0");
          }
          setUsage({
            commit_sha: commitSha,
            notes: `deployed & promoted v2.0.0 on ${deployed.healthUrl}`,
          });
        },
      );

      if (hasWorldConfig && !this.hasCustomWorldFactory) {
        void prewarmRunWorldClient(runId, order.world, this.log).catch(
          (err) => {
            this.log("warn", "order.prewarm_world_failed", {
              order_id: orderId,
              error: err instanceof Error ? err.message : String(err),
            });
          },
        );
      }

      this.store.updateOrderStatusByKey(idempotencyKey, "live", "active", "2.0.0");
      this.log("info", "order.worker_live", {
        order_id: orderId,
        kind: order.kind,
        release: "2.0.0",
        commit_sha: commitSha,
      });
    } catch (err) {
      this.store.updateOrderStatusByKey(idempotencyKey, "failed", "worker_error");
      this.log("error", "order.worker_failed", {
        order_id: orderId,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (worldClient) {
        await (worldClient as WorldClientLike).close();
      }
    }
  }

  private routeContractCheckDelivery(
    input: DeliverInput,
    order: OrderRecord | undefined,
    productId: string,
  ): DeliverResponse {
    const response: DeliverResponse = {
      request_id: input.request_id,
      status: "handled",
    };

    const storedRelease = this.store.getProductRelease(productId);
    const activeVersion = storedRelease
      ? this.router.getActiveRelease(productId).version
      : (order?.release_version ?? this.router.getActiveRelease(productId).version);

    if (typeof activeVersion === "string" && activeVersion.trim().length > 0) {
      response.served_by_version = activeVersion;
    }

    const action = typeof input.action === "string" && input.action.trim().length > 0
      ? input.action
      : "contract_check";
    response.summary = `Contract delivery verified for ${productId} (${action})`.slice(
      0,
      2000,
    );

    return response;
  }

  private dispatchWebhookEvent(eventType: string, input: WebhookInput): boolean {
    const orderId =
      input.order_id ??
      (typeof input.data?.order_id === "string" ? input.data.order_id : undefined) ??
      (typeof input.payload?.order_id === "string" ? input.payload.order_id : undefined);

    switch (eventType) {
      case "approval.decided": {
        const dataRec = (input.data ?? input.payload ?? input.body ?? {}) as Record<string, unknown>;
        const approvalObj =
          dataRec.approval && typeof dataRec.approval === "object"
            ? (dataRec.approval as Record<string, unknown>)
            : input.approval && typeof input.approval === "object"
              ? (input.approval as Record<string, unknown>)
              : {};
        const approvalId =
          typeof dataRec.approval_id === "string"
            ? dataRec.approval_id
            : typeof approvalObj.id === "string"
              ? approvalObj.id
              : typeof input.approval_id === "string"
                ? input.approval_id
                : undefined;
        const subjectText =
          typeof dataRec.subject === "string"
            ? dataRec.subject
            : typeof approvalObj.subject === "string"
              ? approvalObj.subject
              : "";
        const subjectTicketMatch = subjectText.match(/\b([A-Z]{2,4}-\d+)\b/);
        const ticketId =
          typeof dataRec.ticket_id === "string"
            ? dataRec.ticket_id
            : typeof approvalObj.ticket_id === "string"
              ? approvalObj.ticket_id
              : typeof input.ticket_id === "string"
                ? input.ticket_id
                : subjectTicketMatch?.[1];
        const runId =
          typeof dataRec.run_id === "string"
            ? dataRec.run_id
            : typeof input.run_id === "string"
              ? input.run_id
              : undefined;
        const decisionStr =
          typeof dataRec.decision === "string"
            ? dataRec.decision.toLowerCase()
            : typeof approvalObj.decision === "string"
              ? approvalObj.decision.toLowerCase()
              : typeof dataRec.status === "string"
                ? dataRec.status.toLowerCase()
                : typeof approvalObj.status === "string"
                  ? approvalObj.status.toLowerCase()
                  : typeof input.decision === "string"
                    ? input.decision.toLowerCase()
                    : "";
        const approved =
          dataRec.approved === true ||
          approvalObj.approved === true ||
          input.approved === true ||
          decisionStr === "approved" ||
          decisionStr === "approve";

        this.log("info", "webhook.approval_decided", {
          order_id: orderId ?? null,
          approval_id: approvalId ?? null,
          ticket_id: ticketId ?? null,
          approved,
        });

        if (orderId) {
          this.store.updateOrderStatus(orderId, "live", "approved");
        }
        if (approvalId || ticketId || orderId) {
          const pendingRecord =
            (approvalId
              ? this.store.getPendingApproval(approvalId)
              : undefined) ??
            (ticketId
              ? this.store.getPendingApproval(ticketId)
              : undefined) ??
            (orderId
              ? this.store.getPendingApproval(orderId)
              : undefined);
          let isGenericPending = false;
          if (pendingRecord) {
            try {
              const parsedDec = JSON.parse(pendingRecord.decision_json) as {
                generic?: boolean;
              };
              isGenericPending = parsedDec.generic === true;
            } catch {
              isGenericPending = false;
            }
          }

          const approvalPromise = isGenericPending
            ? handleGenericApprovalWebhook({
                store: this.store,
                log: this.log,
                approval_id: approvalId,
                ticket_id: ticketId,
                order_id: orderId,
                run_id: runId,
                approved,
                worldClientFactory: this.haldenWorldClientFactory,
              })
            : handleHaldenApprovalWebhook({
                store: this.store,
                log: this.log,
                approval_id: approvalId,
                ticket_id: ticketId,
                order_id: orderId,
                run_id: runId,
                approved,
                worldClientFactory: this.haldenWorldClientFactory,
              });

          void approvalPromise.catch((err) => {
            this.log("error", "webhook.approval_handler_failed", {
              approval_id: approvalId ?? null,
              ticket_id: ticketId ?? null,
              error: err instanceof Error ? err.message : String(err),
            });
          });
        }
        return true;
      }
      case "refund.settled": {
        this.log("info", "webhook.refund_settled", {
          order_id: orderId ?? null,
        });
        if (orderId) {
          this.store.updateOrderStatus(orderId, "live", "settled");
        }
        return true;
      }
      default: {
        this.log("warn", "webhook.unhandled_event", { event_type: eventType });
        return false;
      }
    }
  }
}

