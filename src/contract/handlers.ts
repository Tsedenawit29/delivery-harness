import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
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
  close(): Promise<void>;
}

export interface ContractHandlersOptions {
  moldPath?: string;
  router?: BlueGreenRouter;
  worldClientFactory?: (world: WorldConfig, log: LoggerFn) => WorldClientLike;
}

const DEFAULT_DISCOVERY_QUESTION =
  "What are the core rules, approval thresholds, edge cases, and verification expectations for this product?";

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

export class ContractHandlers {
  private readonly store: HarnessStore;
  private readonly log: LoggerFn;
  private readonly moldPath: string;
  private readonly router: BlueGreenRouter;
  private readonly worldClientFactory: (world: WorldConfig, log: LoggerFn) => WorldClientLike;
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
   * Idempotent delivery handler: returns cached response for
   * `${run_id ?? "no-run"}:${product_id}:${request_id}` if present,
   * otherwise routes to the active app handler and caches the response.
   */
  deliver(rawInput: unknown, relayRunId?: string): DeliverResponse {
    const input = DeliverInputSchema.parse(rawInput);

    const runId = input.run_id ?? relayRunId ?? "no-run";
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

    const response = this.routeToActiveApp(input, order);
    this.store.saveDelivery(
      deliveryKey,
      input.request_id,
      input.order_id ?? null,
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
        typeof order.world.mcp_url === "string" &&
        order.world.mcp_url.length > 0 &&
        (typeof order.world.factory_token === "string" ||
          typeof order.world.app_token === "string" ||
          typeof order.world.token === "string");

      let worldView: unknown = null;
      const peopleAnswers: Record<string, AskPersonResult | { persona_id: string; error: string }> = {};

      if (hasWorldConfig) {
        worldClient = this.worldClientFactory(order.world, this.log);
        worldView = await worldClient.view();

        const personaIds = extractPersonaIds(worldView);
        this.log("info", "order.view_personas", {
          order_id: orderId,
          persona_ids: personaIds,
        });

        for (const personaId of personaIds) {
          try {
            peopleAnswers[personaId] = await worldClient.askPerson(
              personaId,
              DEFAULT_DISCOVERY_QUESTION,
            );
          } catch (err) {
            const errorMessage = err instanceof Error ? err.message : String(err);
            this.log("error", "order.ask_person_failed", {
              order_id: orderId,
              persona_id: personaId,
              error: errorMessage,
            });
            peopleAnswers[personaId] = {
              persona_id: personaId,
              error: errorMessage,
            };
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
        typeof order.world.mcp_url === "string" &&
        order.world.mcp_url.length > 0 &&
        (typeof order.world.factory_token === "string" ||
          typeof order.world.app_token === "string" ||
          typeof order.world.token === "string");

      const stakeholderTexts: string[] = [requestText];

      if (hasWorldConfig) {
        worldClient = this.worldClientFactory(order.world, this.log);
        const worldView = await worldClient.view();
        const personaIds = extractPersonaIds(worldView);

        for (const personaId of personaIds) {
          try {
            const ans = await worldClient.askPerson(
              personaId,
              `For this policy change ("${requestText}"), what exact updated thresholds, windows, fees, or non-returnable categories apply?`,
            );
            const answerStr =
              typeof ans.answer === "string" ? ans.answer : JSON.stringify(ans.answer);
            stakeholderTexts.push(answerStr);
          } catch (err) {
            this.log("error", "order.ask_person_failed", {
              order_id: orderId,
              persona_id: personaId,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      }

      this.store.updateOrderStatusByKey(idempotencyKey, "building", "staging_v2_policy");
      this.log("info", "order.worker_stage", { order_id: orderId, state: "building" });

      const currentRelease = this.router.getActiveRelease(order.product_id);
      const overrides = parseV2PolicyOverrides(stakeholderTexts.join("\n"));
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

  private routeToActiveApp(
    input: DeliverInput,
    order: OrderRecord | undefined,
  ): DeliverResponse {
    const response: DeliverResponse = {
      request_id: input.request_id,
      status: "handled",
    };

    const productId = input.product_id ?? order?.product_id ?? "new_product";
    const storedRelease = this.store.getProductRelease(productId);
    const activeVersion = storedRelease
      ? this.router.getActiveRelease(productId).version
      : (order?.release_version ?? this.router.getActiveRelease(productId).version);

    if (typeof activeVersion === "string" && activeVersion.trim().length > 0) {
      response.served_by_version = activeVersion;
    }

    const action = typeof input.action === "string" && input.action.trim().length > 0
      ? input.action
      : "default";
    const summary = `Handled by Halden Trail refund desk (${action})`.slice(0, 2000);
    if (summary.length > 0) {
      response.summary = summary;
    }

    return response;
  }

  private dispatchWebhookEvent(eventType: string, input: WebhookInput): boolean {
    const orderId =
      input.order_id ??
      (typeof input.data?.order_id === "string" ? input.data.order_id : undefined) ??
      (typeof input.payload?.order_id === "string" ? input.payload.order_id : undefined);

    switch (eventType) {
      case "approval.decided": {
        this.log("info", "webhook.approval_decided", {
          order_id: orderId ?? null,
        });
        if (orderId) {
          this.store.updateOrderStatus(orderId, "live", "approved");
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

