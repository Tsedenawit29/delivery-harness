import type { LoggerFn } from "../../contract/handlers.js";
import type { HarnessStore, WorldConfig } from "../../storage/db.js";
import {
  createWorldClient,
  unwrapWorldEnvelope,
  worldHelpdeskReply,
  worldHelpdeskSetStatus,
  worldPaymentsGet,
  worldPaymentsIssueCredit,
  worldPaymentsRefund,
  worldTeamchatPost,
  worldTeamchatRequestApproval,
} from "../../world/client.js";
import {
  extractTicketFacts,
  type ExtractedTicketFacts,
  type ExtractorOptions,
} from "./extractor.js";
import { normalizeWorldOrder } from "./handler.js";
import {
  evaluateRefundPolicy,
  HALDEN_V1_POLICY_CONFIG,
  type OrderRecordForPolicy,
  type PolicyConfig,
  type PolicyDecision,
} from "./policy.js";

export interface WorldToolRunner {
  callScenarioTool<T = unknown>(name: string, args?: Record<string, unknown>): Promise<T>;
  close(): Promise<void>;
}

export interface HaldenServiceOptions {
  policyConfig?: PolicyConfig;
  extractorOptions?: ExtractorOptions;
  worldClientFactory?: (world: WorldConfig, log: LoggerFn) => WorldToolRunner;
  log?: LoggerFn;
}

export interface TicketCreatedPayload {
  ticket_id: string;
  subject?: string;
  body: string;
  customer_email?: string;
  virtual_now: string;
  order?: OrderRecordForPolicy | null;
  target_line_id?: string;
}

export interface HaldenDeliverOutcome {
  status: "handled" | "deferred" | "rejected";
  summary: string;
  decision: PolicyDecision;
}

export interface ApprovalDecidedPayload {
  ticket_id?: string;
  approval_id?: string;
  approved?: boolean;
  decision?: string;
  decided_by?: string;
  note?: string;
}

const defaultLogger: LoggerFn = (level, event, data) => {
  process.stderr.write(
    `${JSON.stringify({ ts: new Date().toISOString(), level, event, ...data })}\n`,
  );
};

export function formatCustomerReply(decision: PolicyDecision): string {
  const rulesText = decision.rules.join(", ");
  const amountText = `$${(decision.amount_cents / 100).toFixed(2)}`;

  let body: string;
  switch (decision.action) {
    case "refund":
      body = `We have processed a refund of ${amountText} for order ${decision.order_id ?? ""} (${rulesText}).`;
      break;
    case "store_credit":
      body = `We have issued store credit of ${amountText} for order ${decision.order_id ?? ""} (${rulesText}).`;
      break;
    case "exchange":
      body = `We have initiated an exchange (value ${amountText}) for order ${decision.order_id ?? ""} (${rulesText}).`;
      break;
    case "replacement":
      body = `We are sending a free replacement for your defective item on order ${decision.order_id ?? ""} (${rulesText}).`;
      break;
    case "ask_identification":
      body = `Could you please confirm your order number or the email address used on your order so we can review your return? (${rulesText}).`;
      break;
    case "escalate":
      body = `I am passing your ticket to a customer operations specialist for review (${rulesText}).`;
      break;
    case "reject":
    default:
      body = `We are unable to approve this return request: ${decision.reason} (${rulesText}).`;
      break;
  }

  return `${body}\n\n— Halden Trail Support`.slice(0, 2000);
}

export class HaldenRefundService {
  private readonly store: HarnessStore;
  private readonly policyConfig: PolicyConfig;
  private readonly extractorOptions: ExtractorOptions;
  private readonly worldClientFactory: (world: WorldConfig, log: LoggerFn) => WorldToolRunner;
  private readonly log: LoggerFn;

  constructor(store: HarnessStore, options: HaldenServiceOptions = {}) {
    this.store = store;
    this.policyConfig = options.policyConfig ?? HALDEN_V1_POLICY_CONFIG;
    this.extractorOptions = options.extractorOptions ?? {};
    this.log = options.log ?? defaultLogger;
    this.worldClientFactory =
      options.worldClientFactory ??
      ((world, logger) => createWorldClient(world, "app_token", logger));
  }

  async handleTicketCreated(
    ticket: TicketCreatedPayload,
    world: WorldConfig,
  ): Promise<HaldenDeliverOutcome> {
    const facts: ExtractedTicketFacts = await extractTicketFacts(
      {
        subject: ticket.subject,
        body: ticket.body,
        customer_email: ticket.customer_email,
      },
      this.extractorOptions,
    );

    const worldClient = this.worldClientFactory(world, this.log);
    try {
      let order = ticket.order ?? null;
      if (!order && facts.order_number) {
        order = await this.lookupOrderInWorld(worldClient, facts.order_number);
      }

      const decision = evaluateRefundPolicy(
        {
          ticket_id: ticket.ticket_id,
          virtual_now: ticket.virtual_now,
          sender_email: ticket.customer_email,
          facts,
          order,
          target_line_id: ticket.target_line_id,
        },
        this.policyConfig,
      );

      if (decision.requires_approval) {
        const approvalIdempotencyKey = `approval:${ticket.ticket_id}`;
        const approvalRes = await worldTeamchatRequestApproval(worldClient, {
          channel: "refund-approvals",
          subject: `Refund approval for ${ticket.ticket_id} (${decision.order_id ?? "no-order"})`,
          amount: decision.amount_cents,
          reason: decision.reason,
          idempotency_key: approvalIdempotencyKey,
        });

        const unwrappedApproval = unwrapWorldEnvelope<Record<string, unknown>>(
          "teamchat_request_approval",
          { idempotency_key: approvalIdempotencyKey },
          approvalRes,
          this.log,
        );
        const approvalId =
          typeof unwrappedApproval?.approval_id === "string"
            ? unwrappedApproval.approval_id
            : approvalIdempotencyKey;

        await worldHelpdeskSetStatus(worldClient, {
          ticket_id: ticket.ticket_id,
          status: "pending",
          idempotency_key: `status:${ticket.ticket_id}:pending`,
        });

        this.store.savePendingApproval({
          ticket_id: ticket.ticket_id,
          approval_id: approvalId,
          order_id: decision.order_id ?? "",
          line_id: decision.line_id,
          amount_cents: decision.amount_cents,
          decision,
        });

        this.log("info", "halden.approval_requested", {
          ticket_id: ticket.ticket_id,
          approval_id: approvalId,
          amount_cents: decision.amount_cents,
          rules: decision.rules,
        });

        return {
          status: "deferred",
          summary: `Deferred pending refund-approvals (${approvalId}): ${decision.reason}`.slice(
            0,
            2000,
          ),
          decision,
        };
      }

      await this.executeDecisionActions(worldClient, decision);

      return {
        status: decision.action === "reject" ? "rejected" : "handled",
        summary: formatCustomerReply(decision),
        decision,
      };
    } finally {
      await worldClient.close();
    }
  }

  async handleApprovalDecided(
    payload: ApprovalDecidedPayload,
    world: WorldConfig,
  ): Promise<{ handled: boolean; status: string; ticket_id?: string }> {
    const lookupKey = payload.ticket_id ?? payload.approval_id;
    if (!lookupKey) {
      return { handled: false, status: "missing_identifier" };
    }

    const pending = this.store.getPendingApproval(lookupKey);
    if (!pending) {
      this.log("warn", "halden.approval_not_found", { lookup_key: lookupKey });
      return { handled: false, status: "not_found" };
    }

    if (pending.status !== "pending") {
      return {
        handled: true,
        status: `already_${pending.status}`,
        ticket_id: pending.ticket_id,
      };
    }

    const decision = JSON.parse(pending.decision_json) as PolicyDecision;
    const isApproved =
      payload.approved === true ||
      payload.decision === "approved" ||
      payload.decision === "approve";

    const worldClient = this.worldClientFactory(world, this.log);
    try {
      if (isApproved) {
        await this.executeDecisionActions(worldClient, decision);
        this.store.resolvePendingApproval(pending.ticket_id, "approved");
        return {
          handled: true,
          status: "approved",
          ticket_id: pending.ticket_id,
        };
      }

      const rejectedDecision: PolicyDecision = {
        ...decision,
        action: "reject",
        amount_cents: 0,
        reason: payload.note ?? "Supervisor declined the refund request.",
      };
      await this.replyAndSolve(worldClient, rejectedDecision);
      this.store.resolvePendingApproval(pending.ticket_id, "rejected");

      return {
        handled: true,
        status: "rejected",
        ticket_id: pending.ticket_id,
      };
    } finally {
      await worldClient.close();
    }
  }

  private async executeDecisionActions(
    worldClient: WorldToolRunner,
    decision: PolicyDecision,
  ): Promise<void> {
    if (decision.action === "refund" && decision.amount_cents > 0 && decision.order_id) {
      await worldPaymentsRefund(worldClient, {
        order_id: decision.order_id,
        amount: decision.amount_cents,
        reason: decision.reason,
        idempotency_key: `refund:${decision.ticket_id}:${decision.line_id}`,
      });
    } else if (
      (decision.action === "store_credit" || decision.action === "exchange") &&
      decision.amount_cents > 0 &&
      decision.order_id
    ) {
      await worldPaymentsIssueCredit(worldClient, {
        order_id: decision.order_id,
        amount: decision.amount_cents,
        reason: decision.reason,
        idempotency_key: `refund:${decision.ticket_id}:${decision.line_id}`,
      });
    } else if (decision.action === "escalate") {
      await worldTeamchatPost(worldClient, {
        channel: (decision.escalation_channel ?? "refund-approvals").replace(/^#/, ""),
        text: `Escalation for ${decision.ticket_id} (order ${decision.order_id ?? "unknown"}): ${decision.reason}`,
        idempotency_key: `escalate:${decision.ticket_id}`,
      });
    }

    await this.replyAndSolve(worldClient, decision);
  }

  private async replyAndSolve(
    worldClient: WorldToolRunner,
    decision: PolicyDecision,
  ): Promise<void> {
    const replyText = formatCustomerReply(decision);
    await worldHelpdeskReply(worldClient, {
      ticket_id: decision.ticket_id,
      text: replyText,
      idempotency_key: `reply:${decision.ticket_id}`,
    });
    const isRoutineClosed = decision.action !== "escalate";
    await worldHelpdeskSetStatus(worldClient, {
      ticket_id: decision.ticket_id,
      status: isRoutineClosed ? "closed" : "open",
      idempotency_key: `status:${decision.ticket_id}:${isRoutineClosed ? "closed" : "open"}`,
    });
  }

  private async lookupOrderInWorld(
    worldClient: WorldToolRunner,
    orderNumber: string,
  ): Promise<OrderRecordForPolicy | null> {
    try {
      const res = await worldPaymentsGet(worldClient, orderNumber);
      return normalizeWorldOrder(res, orderNumber);
    } catch {
      return null;
    }
  }
}

