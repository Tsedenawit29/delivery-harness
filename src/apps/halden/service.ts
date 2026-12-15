import type { LoggerFn } from "../../contract/handlers.js";
import type { HarnessStore, WorldConfig } from "../../storage/db.js";
import { createWorldClient } from "../../world/client.js";
import {
  extractTicketFacts,
  type ExtractedTicketFacts,
  type ExtractorOptions,
} from "./extractor.js";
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
      body = `We have processed a refund of ${amountText} for order ${decision.order_id ?? ""} (Rules ${rulesText}).`;
      break;
    case "store_credit":
      body = `We have issued store credit of ${amountText} for order ${decision.order_id ?? ""} (Rules ${rulesText}).`;
      break;
    case "exchange":
      body = `We have initiated an exchange (value ${amountText}) for order ${decision.order_id ?? ""} (Rules ${rulesText}).`;
      break;
    case "escalate":
      body = `Your ticket has been escalated to our specialist team for priority review (Rules ${rulesText}).`;
      break;
    case "reject":
    default:
      body = `We are unable to approve this refund request: ${decision.reason} (Rules ${rulesText}).`;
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
        const approvalRes = await worldClient.callScenarioTool<Record<string, unknown>>(
          "teamchat_request_approval",
          {
            idempotency_key: approvalIdempotencyKey,
            channel: "#refund-approvals",
            ticket_id: ticket.ticket_id,
            order_id: decision.order_id,
            amount_cents: decision.amount_cents,
            rules: decision.rules,
            summary: decision.reason,
          },
        );

        const approvalId =
          typeof approvalRes?.approval_id === "string"
            ? approvalRes.approval_id
            : approvalIdempotencyKey;

        await worldClient.callScenarioTool("helpdesk_add_note", {
          ticket_id: ticket.ticket_id,
          internal: true,
          body: `Pending supervisor approval in #refund-approvals (${approvalId}): ${decision.reason}`,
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
          summary: `Deferred pending #refund-approvals (${approvalId}): ${decision.reason}`.slice(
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
    if (decision.action === "refund" && decision.amount_cents > 0) {
      const refundIdempotencyKey = `refund:${decision.ticket_id}:${decision.line_id}`;
      await worldClient.callScenarioTool("payments_refund", {
        idempotency_key: refundIdempotencyKey,
        order_id: decision.order_id,
        line_id: decision.line_id,
        amount_cents: decision.amount_cents,
      });
    } else if (decision.action === "escalate") {
      await worldClient.callScenarioTool("helpdesk_add_note", {
        ticket_id: decision.ticket_id,
        internal: true,
        body: `Escalated to ${decision.escalation_channel ?? "#safety-legal"}: ${decision.reason}`,
      });
    }

    await this.replyAndSolve(worldClient, decision);
  }

  private async replyAndSolve(
    worldClient: WorldToolRunner,
    decision: PolicyDecision,
  ): Promise<void> {
    const replyText = formatCustomerReply(decision);
    await worldClient.callScenarioTool("helpdesk_reply", {
      ticket_id: decision.ticket_id,
      body: replyText,
    });
    await worldClient.callScenarioTool("helpdesk_solve", {
      ticket_id: decision.ticket_id,
    });
  }

  private async lookupOrderInWorld(
    worldClient: WorldToolRunner,
    orderNumber: string,
  ): Promise<OrderRecordForPolicy | null> {
    try {
      const res = await worldClient.callScenarioTool<Record<string, unknown>>(
        "orders_get",
        { order_id: orderNumber },
      );
      if (res && typeof res === "object" && "order_id" in res) {
        return res as unknown as OrderRecordForPolicy;
      }
      return null;
    } catch {
      return null;
    }
  }
}

