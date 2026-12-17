import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface WorldConfig {
  mcp_url?: string;
  token?: string;
  world_id?: string;
  [key: string]: unknown;
}

export interface OrderRecord {
  idempotency_key: string;
  order_id: string;
  run_id: string | null;
  kind: string;
  product_id: string;
  state: string;
  stage: string;
  world: WorldConfig;
  release_version: string;
  created_at: string;
  updated_at: string;
}

export interface NewOrderInput {
  order_id: string;
  run_id?: string | null;
  kind: string;
  product_id: string;
  state?: string;
  stage?: string;
  world?: WorldConfig;
  release_version?: string;
}

export interface WebhookRecord {
  webhook_id: string;
  event_id: string | null;
  event_type: string;
  payload_json: string;
  processed_at: string;
}

export interface PendingApprovalRecord {
  ticket_id: string;
  approval_id: string | null;
  order_id: string;
  line_id: string;
  amount_cents: number;
  decision_json: string;
  status: string;
  created_at: string;
  updated_at: string;
}

export interface ProductReleaseRecord {
  product_id: string;
  active_version: string;
  policy_json: string;
  updated_at: string;
}

export interface ProcessedTicketRecord {
  ticket_key: string;
  run_id: string;
  ticket_id: string;
  response_json: string;
  created_at: string;
}

export class HarnessStore {
  private readonly db: DatabaseSync;

  constructor(dbPath: string = process.env.DB_PATH || "./data/harness.db") {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }

    this.db = new DatabaseSync(dbPath);
    if (dbPath !== ":memory:") {
      this.db.exec("PRAGMA journal_mode = WAL;");
    }
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.migrate();
  }

  private hasColumn(table: string, column: string): boolean {
    const rows = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
      name: string;
    }>;
    return rows.some((row) => row.name === column);
  }

  private migrate(): void {
    const ordersExists =
      this.db
        .prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='orders'`)
        .get() !== undefined;

    if (ordersExists && !this.hasColumn("orders", "idempotency_key")) {
      this.db.exec(`
        ALTER TABLE orders RENAME TO orders_legacy;
        CREATE TABLE orders (
          idempotency_key TEXT PRIMARY KEY,
          order_id TEXT NOT NULL,
          run_id TEXT,
          kind TEXT NOT NULL,
          product_id TEXT NOT NULL,
          state TEXT NOT NULL,
          stage TEXT NOT NULL DEFAULT 'queued',
          world_json TEXT NOT NULL DEFAULT '{}',
          release_version TEXT NOT NULL DEFAULT '0.1.0',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        INSERT INTO orders (
          idempotency_key, order_id, run_id, kind, product_id, state, stage,
          world_json, release_version, created_at, updated_at
        )
        SELECT
          COALESCE(run_id, '') || ':' || order_id,
          order_id, run_id, kind, product_id, state, stage,
          world_json, release_version, created_at, updated_at
        FROM orders_legacy;
        DROP TABLE orders_legacy;
      `);
    }

    const deliveriesExists =
      this.db
        .prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='deliveries'`)
        .get() !== undefined;

    if (deliveriesExists && !this.hasColumn("deliveries", "idempotency_key")) {
      this.db.exec(`
        ALTER TABLE deliveries RENAME TO deliveries_legacy;
        CREATE TABLE deliveries (
          idempotency_key TEXT PRIMARY KEY,
          request_id TEXT NOT NULL,
          order_id TEXT,
          response_json TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        INSERT INTO deliveries (idempotency_key, request_id, order_id, response_json, created_at)
        SELECT ':' || request_id, request_id, order_id, response_json, created_at
        FROM deliveries_legacy;
        DROP TABLE deliveries_legacy;
      `);
    }

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS orders (
        idempotency_key TEXT PRIMARY KEY,
        order_id TEXT NOT NULL,
        run_id TEXT,
        kind TEXT NOT NULL,
        product_id TEXT NOT NULL,
        state TEXT NOT NULL,
        stage TEXT NOT NULL DEFAULT 'queued',
        world_json TEXT NOT NULL DEFAULT '{}',
        release_version TEXT NOT NULL DEFAULT '0.1.0',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_orders_order_id_created
        ON orders(order_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS deliveries (
        idempotency_key TEXT PRIMARY KEY,
        request_id TEXT NOT NULL,
        order_id TEXT,
        response_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS webhooks (
        webhook_id TEXT PRIMARY KEY,
        event_id TEXT,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        processed_at TEXT NOT NULL
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_webhooks_event_id
        ON webhooks(event_id)
        WHERE event_id IS NOT NULL;

      CREATE TABLE IF NOT EXISTS pending_approvals (
        ticket_id TEXT PRIMARY KEY,
        approval_id TEXT,
        order_id TEXT NOT NULL,
        line_id TEXT NOT NULL,
        amount_cents INTEGER NOT NULL,
        decision_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_pending_approvals_approval_id
        ON pending_approvals(approval_id)
        WHERE approval_id IS NOT NULL;

      CREATE TABLE IF NOT EXISTS product_releases (
        product_id TEXT PRIMARY KEY,
        active_version TEXT NOT NULL,
        policy_json TEXT NOT NULL DEFAULT '{}',
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS processed_tickets (
        ticket_key TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        ticket_id TEXT NOT NULL,
        response_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
  }

  private mapOrderRow(row: {
    idempotency_key: string;
    order_id: string;
    run_id: string | null;
    kind: string;
    product_id: string;
    state: string;
    stage: string;
    world_json: string;
    release_version: string;
    created_at: string;
    updated_at: string;
  }): OrderRecord {
    return {
      idempotency_key: row.idempotency_key,
      order_id: row.order_id,
      run_id: row.run_id,
      kind: row.kind,
      product_id: row.product_id,
      state: row.state,
      stage: row.stage,
      world: JSON.parse(row.world_json) as WorldConfig,
      release_version: row.release_version,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  getOrderByKey(idempotencyKey: string): OrderRecord | undefined {
    const stmt = this.db.prepare(
      `SELECT idempotency_key, order_id, run_id, kind, product_id, state, stage, world_json, release_version, created_at, updated_at
       FROM orders WHERE idempotency_key = ?`,
    );
    const row = stmt.get(idempotencyKey) as Parameters<HarnessStore["mapOrderRow"]>[0] | undefined;
    return row ? this.mapOrderRow(row) : undefined;
  }

  /**
   * Returns the most recent order matching `orderId`.
   */
  getOrder(orderId: string): OrderRecord | undefined {
    const stmt = this.db.prepare(
      `SELECT idempotency_key, order_id, run_id, kind, product_id, state, stage, world_json, release_version, created_at, updated_at
       FROM orders WHERE order_id = ?
       ORDER BY created_at DESC, rowid DESC
       LIMIT 1`,
    );
    const row = stmt.get(orderId) as Parameters<HarnessStore["mapOrderRow"]>[0] | undefined;
    return row ? this.mapOrderRow(row) : undefined;
  }

  /**
   * Inserts an order if `idempotency_key` (`${run_id}:${order_id}`) does not already exist.
   * Returns `{ created: true, order }` when inserted, or `{ created: false, order }` on duplicate.
   */
  createOrderIfAbsent(input: NewOrderInput): { created: boolean; order: OrderRecord } {
    const idempotencyKey = `${input.run_id ?? ""}:${input.order_id}`;
    const existing = this.getOrderByKey(idempotencyKey);
    if (existing) {
      return { created: false, order: existing };
    }

    const now = new Date().toISOString();
    const state = input.state ?? "queued";
    const stage = input.stage ?? "queued";
    const releaseVersion = input.release_version ?? "0.1.0";
    const worldJson = JSON.stringify(input.world ?? {});

    const stmt = this.db.prepare(
      `INSERT OR IGNORE INTO orders
       (idempotency_key, order_id, run_id, kind, product_id, state, stage, world_json, release_version, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    const result = stmt.run(
      idempotencyKey,
      input.order_id,
      input.run_id ?? null,
      input.kind,
      input.product_id,
      state,
      stage,
      worldJson,
      releaseVersion,
      now,
      now,
    );

    const order = this.getOrderByKey(idempotencyKey);
    if (!order) {
      throw new Error(`Failed to load order after insert: ${idempotencyKey}`);
    }

    return { created: Number(result.changes) > 0, order };
  }

  updateOrderStatusByKey(
    idempotencyKey: string,
    state: string,
    stage: string,
    releaseVersion?: string,
  ): boolean {
    const now = new Date().toISOString();
    if (releaseVersion !== undefined) {
      const stmt = this.db.prepare(
        `UPDATE orders SET state = ?, stage = ?, release_version = ?, updated_at = ? WHERE idempotency_key = ?`,
      );
      const res = stmt.run(state, stage, releaseVersion, now, idempotencyKey);
      return Number(res.changes) > 0;
    }

    const stmt = this.db.prepare(
      `UPDATE orders SET state = ?, stage = ?, updated_at = ? WHERE idempotency_key = ?`,
    );
    const res = stmt.run(state, stage, now, idempotencyKey);
    return Number(res.changes) > 0;
  }

  updateOrderStatus(
    orderId: string,
    state: string,
    stage: string,
    releaseVersion?: string,
  ): boolean {
    const latest = this.getOrder(orderId);
    if (!latest) {
      return false;
    }
    return this.updateOrderStatusByKey(
      latest.idempotency_key,
      state,
      stage,
      releaseVersion,
    );
  }

  getDelivery(idempotencyKey: string): unknown | undefined {
    const stmt = this.db.prepare(
      `SELECT response_json FROM deliveries WHERE idempotency_key = ?`,
    );
    const row = stmt.get(idempotencyKey) as { response_json: string } | undefined;
    if (!row) {
      return undefined;
    }
    return JSON.parse(row.response_json) as unknown;
  }

  saveDelivery(
    idempotencyKey: string,
    requestId: string,
    orderId: string | null,
    response: unknown,
  ): void {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      `INSERT OR IGNORE INTO deliveries (idempotency_key, request_id, order_id, response_json, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    );
    stmt.run(idempotencyKey, requestId, orderId, JSON.stringify(response), now);
  }

  hasWebhook(webhookId: string, eventId?: string | null): boolean {
    if (eventId) {
      const stmt = this.db.prepare(
        `SELECT 1 FROM webhooks WHERE webhook_id = ? OR event_id = ? LIMIT 1`,
      );
      return stmt.get(webhookId, eventId) !== undefined;
    }

    const stmt = this.db.prepare(
      `SELECT 1 FROM webhooks WHERE webhook_id = ? LIMIT 1`,
    );
    return stmt.get(webhookId) !== undefined;
  }

  /**
   * Records a webhook delivery. Returns `true` if recorded, `false` if duplicate.
   */
  recordWebhook(
    webhookId: string,
    eventId: string | null,
    eventType: string,
    payload: unknown,
  ): boolean {
    if (this.hasWebhook(webhookId, eventId)) {
      return false;
    }

    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      `INSERT OR IGNORE INTO webhooks (webhook_id, event_id, event_type, payload_json, processed_at)
       VALUES (?, ?, ?, ?, ?)`,
    );
    const res = stmt.run(
      webhookId,
      eventId,
      eventType,
      JSON.stringify(payload),
      now,
    );
    return Number(res.changes) > 0;
  }

  savePendingApproval(input: {
    ticket_id: string;
    approval_id?: string | null;
    order_id: string;
    line_id: string;
    amount_cents: number;
    decision: unknown;
  }): void {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      `INSERT INTO pending_approvals
       (ticket_id, approval_id, order_id, line_id, amount_cents, decision_json, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)
       ON CONFLICT(ticket_id) DO UPDATE SET
         approval_id = COALESCE(excluded.approval_id, pending_approvals.approval_id),
         decision_json = excluded.decision_json,
         updated_at = excluded.updated_at`,
    );
    stmt.run(
      input.ticket_id,
      input.approval_id ?? null,
      input.order_id,
      input.line_id,
      input.amount_cents,
      JSON.stringify(input.decision),
      now,
      now,
    );
  }

  getPendingApproval(ticketOrApprovalId: string): PendingApprovalRecord | undefined {
    const stmt = this.db.prepare(
      `SELECT ticket_id, approval_id, order_id, line_id, amount_cents, decision_json, status, created_at, updated_at
       FROM pending_approvals
       WHERE ticket_id = ? OR approval_id = ?
       LIMIT 1`,
    );
    return stmt.get(ticketOrApprovalId, ticketOrApprovalId) as
      | PendingApprovalRecord
      | undefined;
  }

  resolvePendingApproval(ticketOrApprovalId: string, status: "approved" | "rejected"): boolean {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      `UPDATE pending_approvals
       SET status = ?, updated_at = ?
       WHERE ticket_id = ? OR approval_id = ?`,
    );
    const res = stmt.run(status, now, ticketOrApprovalId, ticketOrApprovalId);
    return Number(res.changes) > 0;
  }

  getProductRelease(productId: string): ProductReleaseRecord | undefined {
    const stmt = this.db.prepare(
      `SELECT product_id, active_version, policy_json, updated_at
       FROM product_releases
       WHERE product_id = ?`,
    );
    return stmt.get(productId) as ProductReleaseRecord | undefined;
  }

  setProductRelease(
    productId: string,
    activeVersion: string,
    policyConfig: unknown,
  ): void {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      `INSERT INTO product_releases (product_id, active_version, policy_json, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(product_id) DO UPDATE SET
         active_version = excluded.active_version,
         policy_json = excluded.policy_json,
         updated_at = excluded.updated_at`,
    );
    stmt.run(productId, activeVersion, JSON.stringify(policyConfig ?? {}), now);
  }

  getWorldConfigForRun(runId?: string, productId?: string): WorldConfig | undefined {
    if (runId) {
      const row = this.db
        .prepare(
          `SELECT world_json FROM orders
           WHERE run_id = ? AND world_json != '{}'
           ORDER BY created_at DESC, rowid DESC
           LIMIT 1`,
        )
        .get(runId) as { world_json: string } | undefined;
      if (row) {
        return JSON.parse(row.world_json) as WorldConfig;
      }
    }

    if (productId) {
      const row = this.db
        .prepare(
          `SELECT world_json FROM orders
           WHERE product_id = ? AND world_json != '{}'
           ORDER BY created_at DESC, rowid DESC
           LIMIT 1`,
        )
        .get(productId) as { world_json: string } | undefined;
      if (row) {
        return JSON.parse(row.world_json) as WorldConfig;
      }
    }

    return undefined;
  }

  getRunOrderMetadata(
    runId?: string,
    productId?: string,
  ): { order_id: string; product_id: string; client_name?: string; world: WorldConfig } | undefined {
    const query = runId
      ? this.db
          .prepare(
            `SELECT order_id, product_id, world_json FROM orders
             WHERE run_id = ?
             ORDER BY created_at DESC, rowid DESC
             LIMIT 1`,
          )
          .get(runId)
      : productId
        ? this.db
            .prepare(
              `SELECT order_id, product_id, world_json FROM orders
               WHERE product_id = ?
               ORDER BY created_at DESC, rowid DESC
               LIMIT 1`,
            )
            .get(productId)
        : undefined;

    const row = query as
      | { order_id: string; product_id: string; world_json: string }
      | undefined;
    if (!row) {
      return undefined;
    }

    const world = JSON.parse(row.world_json) as WorldConfig;
    const clientName =
      typeof world.client_name === "string" ? world.client_name : undefined;

    return {
      order_id: row.order_id,
      product_id: row.product_id,
      client_name: clientName,
      world,
    };
  }

  getProcessedTicket(ticketKey: string): unknown | undefined {
    const stmt = this.db.prepare(
      `SELECT response_json FROM processed_tickets WHERE ticket_key = ?`,
    );
    const row = stmt.get(ticketKey) as { response_json: string } | undefined;
    if (!row) {
      return undefined;
    }
    return JSON.parse(row.response_json) as unknown;
  }

  saveProcessedTicket(
    ticketKey: string,
    runId: string,
    ticketId: string,
    response: unknown,
  ): void {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      `INSERT OR IGNORE INTO processed_tickets (ticket_key, run_id, ticket_id, response_json, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    );
    stmt.run(ticketKey, runId, ticketId, JSON.stringify(response), now);
  }

  close(): void {
    this.db.close();
  }
}

export function createStore(dbPath?: string): HarnessStore {
  return new HarnessStore(dbPath);
}

