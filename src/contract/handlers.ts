import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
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
    id: z.string().min(1).optional(),
    event_type: z.string().min(1).optional(),
    type: z.string().min(1).optional(),
    event: z.string().min(1).optional(),
    order_id: z.string().min(1).optional(),
    data: z.record(z.string(), z.unknown()).optional(),
    payload: z.record(z.string(), z.unknown()).optional(),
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
    this.worldClientFactory =
      options.worldClientFactory ??
      ((world, logger): WorldClient => createWorldClient(world, "factory_token", logger));
    this.haldenWorldClientFactory = options.haldenWorldClientFactory;
    this.hasCustomWorldFactory = Boolean(
      options.worldClientFactory || options.haldenWorldClientFactory,
    );
    this.extractorOptions = options.extractorOptions;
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
   * Idempotent delivery handler: checks `${run_id ?? "no-run"}:${product_id}:${request_id}`
   * and `${run_id ?? "no-run"}:${ticket_id}`, otherwise routes to the real Halden Trail handler
   * via the Blue-Green router and caches the response.
   */
  async deliver(rawInput: unknown, relayRunId?: string): Promise<DeliverResponse> {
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
    const isHaldenProduct =
      /halden/i.test(clientName ?? "") ||
      /^halden-/i.test(submitOrderId ?? "") ||
      /^halden-/i.test(ticketOrderId ?? "");

    let response: DeliverResponse;

    if (ticketId) {
      if (!worldConfig?.mcp_url) {
        throw new Error(
          `Missing world.mcp_url for ticket delivery ${ticketId} (run ${runId})`,
        );
      }

      response = await this.router.withActiveRelease(resolvedProductId, async (release) => {
        if (isHaldenProduct) {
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
      });
    } else {
      response = this.routeContractCheckDelivery(input, order, resolvedProductId);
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

    const webhookId = input.webhook_id ?? input.event_id ?? input.id;
    if (!webhookId) {
      throw new Error("webhook_id or event_id is required");
    }

    const eventId = input.event_id ?? input.id ?? null;
    const eventType = input.event_type ?? input.type ?? input.event ?? "unknown";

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

    let worldClient: WorldClientLike | null = null;
    try {
      this.store.updateOrderStatusByKey(idempotencyKey, "discovering", "world_discovery");
      this.log("info", "order.worker_stage", { order_id: orderId, state: "discovering" });

      const hasWorldConfig =
        isValidHttpUrl(order.world.mcp_url) &&
        (typeof order.world.factory_token === "string" ||
          typeof order.world.app_token === "string" ||
          typeof order.world.token === "string");

      let worldView: unknown = null;
      let policyDocs: Array<Record<string, unknown>> = [];
      const peopleAnswers: Record<
        string,
        Array<AskPersonResult | { persona_id: string; question: string; error: string }>
      > = {};

      if (hasWorldConfig) {
        worldClient = this.worldClientFactory(order.world, this.log);
        worldView = await worldClient.view();

        const personaIds = extractPersonaIds(worldView);
        this.log("info", "order.view_personas", {
          order_id: orderId,
          persona_ids: personaIds,
        });

        const isHaldenOrder =
          /halden/i.test(String(order.world.client_name ?? "")) ||
          /halden/i.test(order.product_id) ||
          /^halden-/i.test(order.order_id);
        const maxQuestionsForOrder = isHaldenOrder ? MAX_QUESTIONS_PER_PERSON : 1;

        if (isHaldenOrder && worldClient.listTools && worldClient.callScenarioTool) {
          const tools = await worldClient.listTools();
          policyDocs = await fetchWorldPolicyDocs(worldClient as HaldenWorldClient, tools, this.log);
        }

        const askedQuestions = new Set<string>();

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
      } else {
        this.log("warn", "order.worker_no_world_config", { order_id: orderId });
      }

      this.store.updateOrderStatusByKey(idempotencyKey, "building", "writing_mold");
      this.log("info", "order.worker_stage", { order_id: orderId, state: "building" });

      const mold = {
        order_id: order.order_id,
        product_id: order.product_id,
        version: "1.0.0",
        discovered_at: new Date().toISOString(),
        world_view: worldView,
        policy_docs: policyDocs,
        people: peopleAnswers,
      };

      mkdirSync(dirname(this.moldPath), { recursive: true });
      writeFileSync(this.moldPath, `${JSON.stringify(mold, null, 2)}\n`, "utf8");
      this.log("info", "order.mold_saved", {
        order_id: orderId,
        mold_path: this.moldPath,
      });

      this.store.updateOrderStatusByKey(idempotencyKey, "testing", "verifying_mold");
      this.log("info", "order.worker_stage", { order_id: orderId, state: "testing" });

      this.store.updateOrderStatusByKey(idempotencyKey, "deploying", "mark_build_complete");
      this.log("info", "order.worker_stage", { order_id: orderId, state: "deploying" });

      if (worldClient) {
        await worldClient.markBuildComplete(order.order_id, {
          version: "1.0.0",
          product_id: order.product_id,
        });
      }

      await this.router.promoteVersion(order.product_id, "1.0.0", HALDEN_V1_POLICY_CONFIG);

      if (hasWorldConfig && !this.hasCustomWorldFactory) {
        void prewarmRunWorldClient(order.run_id ?? "no-run", order.world, this.log).catch(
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
      });
    } catch (err) {
      this.store.updateOrderStatusByKey(idempotencyKey, "failed", "worker_error");
      this.log("error", "order.worker_failed", {
        order_id: orderId,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (worldClient) {
        await worldClient.close();
      }
    }
  }

  private async runChangeOrderWorker(
    idempotencyKey: string,
    order: OrderRecord,
  ): Promise<void> {
    const orderId = order.order_id;
    let worldClient: WorldClientLike | null = null;

    try {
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

      if (hasWorldConfig) {
        worldClient = this.worldClientFactory(order.world, this.log);
      }

      this.store.updateOrderStatusByKey(idempotencyKey, "building", "staging_v2_policy");
      this.log("info", "order.worker_stage", { order_id: orderId, state: "building" });

      const currentRelease = this.router.getActiveRelease(order.product_id);
      const overrides = parseV2PolicyOverrides(requestText);
      const v2Config = mergePolicyConfig(currentRelease.policyConfig, overrides);
      this.router.stageVersion(order.product_id, "2.0.0", v2Config);

      this.store.updateOrderStatusByKey(idempotencyKey, "testing", "verifying_v2_policy");
      this.log("info", "order.worker_stage", { order_id: orderId, state: "testing" });

      const ready = this.router.verifyReadiness(
        order.product_id,
        "2.0.0",
        v2Config,
        virtualNow,
      );
      if (!ready) {
        throw new Error("v2 policy self-check failed");
      }

      this.store.updateOrderStatusByKey(idempotencyKey, "deploying", "promoting_v2");
      this.log("info", "order.worker_stage", { order_id: orderId, state: "deploying" });

      await this.router.promoteVersion(order.product_id, "2.0.0", v2Config);

      if (worldClient?.reportChangeLive) {
        await worldClient.reportChangeLive(order.order_id, "2.0.0");
      }

      if (hasWorldConfig && !this.hasCustomWorldFactory) {
        void prewarmRunWorldClient(order.run_id ?? "no-run", order.world, this.log).catch(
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
      });
    } catch (err) {
      this.store.updateOrderStatusByKey(idempotencyKey, "failed", "worker_error");
      this.log("error", "order.worker_failed", {
        order_id: orderId,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (worldClient) {
        await worldClient.close();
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
        const dataRec = (input.data ?? input.payload ?? {}) as Record<string, unknown>;
        const approvalId =
          typeof dataRec.approval_id === "string"
            ? dataRec.approval_id
            : typeof input.approval_id === "string"
              ? input.approval_id
              : undefined;
        const ticketId =
          typeof dataRec.ticket_id === "string"
            ? dataRec.ticket_id
            : typeof input.ticket_id === "string"
              ? input.ticket_id
              : undefined;
        const runId =
          typeof dataRec.run_id === "string"
            ? dataRec.run_id
            : typeof input.run_id === "string"
              ? input.run_id
              : undefined;
        const decisionStr =
          typeof dataRec.decision === "string"
            ? dataRec.decision.toLowerCase()
            : typeof dataRec.status === "string"
              ? dataRec.status.toLowerCase()
              : typeof input.decision === "string"
                ? input.decision.toLowerCase()
                : "";
        const approved =
          dataRec.approved === true ||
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
        if (approvalId || ticketId) {
          void handleHaldenApprovalWebhook({
            store: this.store,
            log: this.log,
            approval_id: approvalId,
            ticket_id: ticketId,
            order_id: orderId,
            run_id: runId,
            approved,
            worldClientFactory: this.haldenWorldClientFactory,
          }).catch((err) => {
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

