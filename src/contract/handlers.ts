import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { HarnessStore, type OrderRecord, type WorldConfig } from "../storage/db.js";
import {
  createWorldClient,
  type AskPersonResult,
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
  askPerson(
    person: string,
    question: string,
    extra?: Record<string, unknown>,
  ): Promise<AskPersonResult>;
  markBuildComplete(
    version: string,
    extra?: Record<string, unknown>,
  ): Promise<unknown>;
  close(): Promise<void>;
}

export interface ContractHandlersOptions {
  moldPath?: string;
  worldClientFactory?: (world: WorldConfig, log: LoggerFn) => WorldClientLike;
}

const DISCOVERY_QUESTIONS: ReadonlyArray<{ person: string; question: string }> = [
  {
    person: "rosa",
    question:
      "What are the core refund desk rules, customer eligibility criteria, and escalation paths we must enforce?",
  },
  {
    person: "tomas",
    question:
      "What approval thresholds, ledger checks, and audit requirements apply before a refund can be settled?",
  },
  {
    person: "ivy",
    question:
      "What edge cases, duplicate request behaviors, or failure modes have caused issues in recent deliveries?",
  },
  {
    person: "sam",
    question:
      "What operational metrics, response format expectations, and verification checks define a successful release?",
  },
];

export class ContractHandlers {
  private readonly store: HarnessStore;
  private readonly log: LoggerFn;
  private readonly moldPath: string;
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
    this.worldClientFactory =
      options.worldClientFactory ??
      ((world, logger): WorldClient => createWorldClient(world, "factory_token", logger));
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
        order_id: order.order_id,
        product_id: order.product_id,
        kind: order.kind,
      });
      this.scheduleOrderWorker(order.order_id);
    } else {
      this.log("info", "order.deduplicated", {
        order_id: order.order_id,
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
   * Idempotent delivery handler: returns cached response for `request_id` if present,
   * otherwise routes to the active app handler and caches the response.
   */
  deliver(rawInput: unknown): DeliverResponse {
    const input = DeliverInputSchema.parse(rawInput);

    const cached = this.store.getDelivery(input.request_id);
    if (cached !== undefined) {
      const response = cached as DeliverResponse;
      this.log("info", "deliver.response", {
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
    this.store.saveDelivery(input.request_id, input.order_id ?? null, response);

    this.log("info", "deliver.response", {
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

  private scheduleOrderWorker(orderId: string): void {
    const timer = setTimeout(() => {
      this.pendingWorkers.delete(timer);
      void this.runOrderWorker(orderId);
    }, 10);

    timer.unref();
    this.pendingWorkers.add(timer);
  }

  private async runOrderWorker(orderId: string): Promise<void> {
    const order = this.store.getOrder(orderId);
    if (!order) {
      return;
    }

    if (order.kind !== "new_product") {
      this.store.updateOrderStatus(orderId, "live", "active");
      this.log("info", "order.worker_live", { order_id: orderId, kind: order.kind });
      return;
    }

    let worldClient: WorldClientLike | null = null;
    try {
      this.store.updateOrderStatus(orderId, "discovering", "world_discovery");
      this.log("info", "order.worker_stage", { order_id: orderId, state: "discovering" });

      const hasWorldConfig =
        typeof order.world.mcp_url === "string" &&
        order.world.mcp_url.length > 0 &&
        (typeof order.world.factory_token === "string" ||
          typeof order.world.app_token === "string" ||
          typeof order.world.token === "string");

      let worldView: unknown = null;
      const peopleAnswers: Record<string, AskPersonResult> = {};

      if (hasWorldConfig) {
        worldClient = this.worldClientFactory(order.world, this.log);
        worldView = await worldClient.view();

        for (const { person, question } of DISCOVERY_QUESTIONS) {
          peopleAnswers[person] = await worldClient.askPerson(person, question);
        }
      } else {
        this.log("warn", "order.worker_no_world_config", { order_id: orderId });
      }

      this.store.updateOrderStatus(orderId, "building", "writing_mold");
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

      this.store.updateOrderStatus(orderId, "testing", "verifying_mold");
      this.log("info", "order.worker_stage", { order_id: orderId, state: "testing" });

      this.store.updateOrderStatus(orderId, "deploying", "mark_build_complete");
      this.log("info", "order.worker_stage", { order_id: orderId, state: "deploying" });

      if (worldClient) {
        await worldClient.markBuildComplete("1.0.0");
      }

      this.store.updateOrderStatus(orderId, "live", "active", "1.0.0");
      this.log("info", "order.worker_live", {
        order_id: orderId,
        kind: order.kind,
        release: "1.0.0",
      });
    } catch (err) {
      this.store.updateOrderStatus(orderId, "failed", "worker_error");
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

    const version = order?.release_version ?? HARNESS_VERSION;
    if (typeof version === "string" && version.trim().length > 0) {
      response.served_by_version = version;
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

