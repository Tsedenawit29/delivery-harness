import {
  extractRequestedAmountCents,
  getOrCreateRunWorldClient,
  normalizeWorldOrder,
  runWithTicketDedup,
  toMinorUnitsCents,
  type HaldenWorldClient,
} from "../apps/halden/handler.js";
import type { HarnessStore, WorldConfig } from "../storage/db.js";
import {
  unwrapWorldEnvelope,
  worldHelpdeskGetTicket,
  worldHelpdeskReply,
  worldHelpdeskSetStatus,
  worldPaymentsGet,
  worldPaymentsRefund,
  worldTeamchatPost,
} from "../world/client.js";
import type { DeliverResponse, LoggerFn } from "./handlers.js";

export interface ContractCheckDeliveryParams {
  request_id: string;
  run_id: string;
  active_version: string;
  world: WorldConfig;
  ticket_id: string;
  repeat_of?: string;
  order_id?: string;
  payload: Record<string, unknown>;
  store: HarnessStore;
  log: LoggerFn;
  worldClientFactory?: (world: WorldConfig, log: LoggerFn) => HaldenWorldClient;
}

/**
 * Dedicated delivery handler for the Sim Hours `factory-contract-check` shop.
 * Runs the strict 11-tool flow without Halden Trail policy/discovery logic.
 */
export async function handleContractCheckDelivery(
  params: ContractCheckDeliveryParams,
): Promise<DeliverResponse> {
  const {
    request_id,
    run_id,
    active_version,
    world,
    ticket_id,
    repeat_of,
    order_id,
    payload,
    store,
    log,
  } = params;

  const dedupTarget = repeat_of ?? ticket_id;
  const dedupKey = `${run_id}:${dedupTarget}`;

  return runWithTicketDedup(dedupKey, request_id, store, log, async () => {
    const { client: worldClient, managed } = await getOrCreateRunWorldClient(
      run_id,
      world,
      log,
      params.worldClientFactory,
    );

    try {
      const tools = await worldClient.listTools();
      const availableTools = new Set(tools.map((t) => t.name));

      const knownOrderId =
        (order_id && order_id.trim().length > 0 ? order_id.trim() : undefined) ??
        (typeof payload.order_id === "string" && payload.order_id.trim().length > 0
          ? payload.order_id.trim()
          : undefined);

      // 1 & 2. Fetch authoritative ticket and (when order_id is already known) order in parallel
      const [rawTicket, preFetchedRawPayment] = await Promise.all([
        availableTools.has("helpdesk_get_ticket")
          ? worldHelpdeskGetTicket(worldClient, ticket_id)
          : Promise.resolve(undefined),
        knownOrderId && availableTools.has("payments_get")
          ? worldPaymentsGet(worldClient, knownOrderId)
          : Promise.resolve(undefined),
      ]);

      let ticketRecord: Record<string, unknown> = {};
      let unwrappedTicketText: string | undefined;
      if (rawTicket !== undefined) {
        log("info", "contract_check.ticket_raw", { ticket_id, raw: rawTicket });
        const unwrapped = unwrapWorldEnvelope<Record<string, unknown>>(
          "helpdesk_get_ticket",
          { ticket_id },
          rawTicket,
          log,
        );
        if (unwrapped && typeof unwrapped.text === "string") {
          unwrappedTicketText = unwrapped.text;
        }
        ticketRecord =
          (unwrapped?.ticket as Record<string, unknown>) ?? unwrapped ?? {};
      }

      const resolvedOrderId =
        knownOrderId ??
        (typeof ticketRecord.order_id === "string" && ticketRecord.order_id.trim().length > 0
          ? ticketRecord.order_id.trim()
          : undefined);

      if (!resolvedOrderId) {
        throw new Error(`Contract check ticket ${ticket_id} is missing order_id`);
      }

      // 2b. Fetch authoritative order via payments_get({ order_id }) if it was discovered from ticket
      let orderTotalCents = 0;
      if (availableTools.has("payments_get")) {
        const rawPayment =
          preFetchedRawPayment ?? (await worldPaymentsGet(worldClient, resolvedOrderId));
        log("info", "contract_check.payments_get_raw", {
          order_id: resolvedOrderId,
          raw: rawPayment,
        });
        const unwrapped = unwrapWorldEnvelope<Record<string, unknown>>(
          "payments_get",
          { order_id: resolvedOrderId },
          rawPayment,
          log,
        );
        const normalized = normalizeWorldOrder(unwrapped, resolvedOrderId);
        if (normalized && normalized.items.length > 0) {
          orderTotalCents = normalized.items.reduce(
            (sum, item) =>
              sum + Math.round(item.unit_price_cents * item.quantity - (item.discount_cents ?? 0)),
            0,
          );
        }
        if (orderTotalCents <= 0 && unwrapped && typeof unwrapped === "object") {
          orderTotalCents = toMinorUnitsCents(
            unwrapped,
            [
              "remaining_cents",
              "amount_cents",
              "total_cents",
              "subtotal_cents",
              "paid_cents",
              "charged_cents",
              "total_minor",
              "amount_minor",
              "paid_minor",
              "price_cents",
            ],
            [
              "remaining",
              "paid",
              "amount",
              "total",
              "total_amount",
              "subtotal",
              "paid_amount",
              "charged",
              "price",
              "value",
            ],
            0,
          );
        }
      }

      const requestedCents = extractRequestedAmountCents(
        ticketRecord,
        typeof unwrappedTicketText === "string"
          ? unwrappedTicketText
          : typeof payload.text === "string"
            ? payload.text
            : undefined,
      );

      let amountCents =
        requestedCents > 0
          ? orderTotalCents > 0
            ? Math.min(requestedCents, orderTotalCents)
            : requestedCents
          : orderTotalCents;

      if (amountCents <= 0) {
        amountCents = toMinorUnitsCents(
          payload,
          ["amount_cents", "total_cents"],
          ["amount", "total"],
          0,
        );
      }

      if (amountCents < 1) {
        throw new Error(
          `Could not determine positive integer refund amount for order ${resolvedOrderId}`,
        );
      }

      const refundReason =
        typeof ticketRecord.subject === "string" && ticketRecord.subject.trim().length > 0
          ? ticketRecord.subject.trim()
          : `Contract check refund for ${ticket_id}`;

      // 3. Issue refund via payments_refund({ order_id, amount, reason, idempotency_key })
      await worldPaymentsRefund(worldClient, {
        order_id: resolvedOrderId,
        amount: amountCents,
        reason: refundReason,
        idempotency_key: `refund:${ticket_id}`,
      });

      const formattedAmount = `$${(amountCents / 100).toFixed(2)}`;
      const replyText = `Issued refund of ${formattedAmount} for order ${resolvedOrderId} (ticket ${ticket_id}).`;

      // 4 & 5. Post to #approvals on v2.0.0, reply to customer, and close ticket in parallel
      const postRefundActions: Array<Promise<unknown>> = [];
      if (active_version === "2.0.0" && availableTools.has("teamchat_post")) {
        postRefundActions.push(
          worldTeamchatPost(worldClient, {
            channel: "approvals",
            text: `Refund issued for ticket ${ticket_id} (order ${resolvedOrderId}): ${formattedAmount}`,
            idempotency_key: `teamchat:${ticket_id}`,
          }),
        );
      }

      postRefundActions.push(
        worldHelpdeskReply(worldClient, {
          ticket_id,
          text: replyText,
          idempotency_key: `reply:${ticket_id}`,
        }),
      );

      if (availableTools.has("helpdesk_set_status")) {
        postRefundActions.push(
          worldHelpdeskSetStatus(worldClient, {
            ticket_id,
            status: "closed",
            idempotency_key: `status:${ticket_id}:closed`,
          }),
        );
      }

      await Promise.all(postRefundActions);

      const response: DeliverResponse = {
        request_id,
        status: "handled",
        served_by_version: active_version,
        summary: replyText,
      };

      store.saveProcessedTicket(dedupKey, run_id, dedupTarget, response);
      if (dedupTarget !== ticket_id) {
        store.saveProcessedTicket(`${run_id}:${ticket_id}`, run_id, ticket_id, response);
      }

      return response;
    } finally {
      if (!managed) {
        await worldClient.close();
      }
    }
  });
}
