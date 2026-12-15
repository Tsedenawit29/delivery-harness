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

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS orders (
        order_id TEXT PRIMARY KEY,
        run_id TEXT,
        kind TEXT NOT NULL,
        product_id TEXT NOT NULL,
        state TEXT NOT NULL,
        stage TEXT NOT NULL DEFAULT 'accepted',
        world_json TEXT NOT NULL DEFAULT '{}',
        release_version TEXT NOT NULL DEFAULT '0.1.0',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS deliveries (
        request_id TEXT PRIMARY KEY,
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
    `);
  }

  getOrder(orderId: string): OrderRecord | undefined {
    const stmt = this.db.prepare(
      `SELECT order_id, run_id, kind, product_id, state, stage, world_json, release_version, created_at, updated_at
       FROM orders WHERE order_id = ?`,
    );
    const row = stmt.get(orderId) as
      | {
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
        }
      | undefined;

    if (!row) {
      return undefined;
    }

    return {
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

  /**
   * Inserts an order if `order_id` does not already exist.
   * Returns `{ created: true, order }` when inserted, or `{ created: false, order }` on duplicate.
   */
  createOrderIfAbsent(input: NewOrderInput): { created: boolean; order: OrderRecord } {
    const existing = this.getOrder(input.order_id);
    if (existing) {
      return { created: false, order: existing };
    }

    const now = new Date().toISOString();
    const state = input.state ?? "accepted";
    const stage = input.stage ?? "queued";
    const releaseVersion = input.release_version ?? "0.1.0";
    const worldJson = JSON.stringify(input.world ?? {});

    const stmt = this.db.prepare(
      `INSERT OR IGNORE INTO orders
       (order_id, run_id, kind, product_id, state, stage, world_json, release_version, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    const result = stmt.run(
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

    const order = this.getOrder(input.order_id);
    if (!order) {
      throw new Error(`Failed to load order after insert: ${input.order_id}`);
    }

    return { created: Number(result.changes) > 0, order };
  }

  updateOrderStatus(
    orderId: string,
    state: string,
    stage: string,
    releaseVersion?: string,
  ): boolean {
    const now = new Date().toISOString();
    if (releaseVersion !== undefined) {
      const stmt = this.db.prepare(
        `UPDATE orders SET state = ?, stage = ?, release_version = ?, updated_at = ? WHERE order_id = ?`,
      );
      const res = stmt.run(state, stage, releaseVersion, now, orderId);
      return Number(res.changes) > 0;
    }

    const stmt = this.db.prepare(
      `UPDATE orders SET state = ?, stage = ?, updated_at = ? WHERE order_id = ?`,
    );
    const res = stmt.run(state, stage, now, orderId);
    return Number(res.changes) > 0;
  }

  getDelivery(requestId: string): unknown | undefined {
    const stmt = this.db.prepare(
      `SELECT response_json FROM deliveries WHERE request_id = ?`,
    );
    const row = stmt.get(requestId) as { response_json: string } | undefined;
    if (!row) {
      return undefined;
    }
    return JSON.parse(row.response_json) as unknown;
  }

  saveDelivery(requestId: string, orderId: string | null, response: unknown): void {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      `INSERT OR IGNORE INTO deliveries (request_id, order_id, response_json, created_at)
       VALUES (?, ?, ?, ?)`,
    );
    stmt.run(requestId, orderId, JSON.stringify(response), now);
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

  close(): void {
    this.db.close();
  }
}

export function createStore(dbPath?: string): HarnessStore {
  return new HarnessStore(dbPath);
}

