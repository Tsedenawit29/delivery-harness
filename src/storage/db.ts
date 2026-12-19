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

export interface StageRunRecord {
  id: number;
  run_id: string;
  product_id: string;
  release_version: string;
  stage: string;
  harness: string;
  model: string;
  prompt_tokens: number;
  completion_tokens: number;
  cost_usd: number;
  duration_ms: number;
  outcome: string;
  commit_sha: string | null;
  notes: string | null;
  created_at: string;
}

export interface NewStageRunInput {
  run_id: string;
  product_id: string;
  release_version: string;
  stage: string;
  harness: string;
  model: string;
  prompt_tokens?: number;
  completion_tokens?: number;
  cost_usd?: number;
  duration_ms: number;
  outcome: "ok" | "failed" | "blocked" | "skipped";
  commit_sha?: string | null;
  notes?: string | null;
}

export type IssueSource = "order" | "change" | "watcher" | "gate";
export type IssueStatus = "open" | "in_progress" | "closed";

export interface IssueRecord {
  id: number;
  product_id: string;
  run_id: string | null;
  title: string;
  description: string;
  source: IssueSource;
  status: IssueStatus;
  commit_sha: string | null;
  created_at: string;
  updated_at: string;
}

export interface NewIssueInput {
  product_id: string;
  run_id?: string | null;
  title: string;
  description: string;
  source: IssueSource;
  status?: IssueStatus;
  commit_sha?: string | null;
}

export interface DeliveryMetricRecord {
  id: number;
  run_id: string;
  product_id: string;
  request_id: string;
  kind: string;
  served_by_version: string;
  status: string;
  latency_ms: number;
  retries: number;
  error: string | null;
  created_at: string;
}

export interface NewDeliveryMetricInput {
  run_id: string;
  product_id: string;
  request_id: string;
  kind: string;
  served_by_version: string;
  status: string;
  latency_ms: number;
  retries?: number;
  error?: string | null;
}

export interface RunGuardrailsRecord {
  run_id: string;
  test_mode_only: boolean;
  budget_usd: number;
  spent_usd: number;
  killed: boolean;
  kill_reason: string | null;
  updated_at: string;
}

export interface MoldRecord {
  mold_key: string;
  product_id: string;
  version: string;
  mold_json: string;
  created_at: string;
  updated_at: string;
}

export type DeploymentStatus = "staging" | "live" | "draining" | "stopped" | "failed";

export interface DeploymentRecord {
  deployment_key: string;
  product_id: string;
  version: string;
  port: number;
  health_url: string;
  public_health_url: string | null;
  repo_url: string | null;
  commit_sha: string | null;
  image_digest: string;
  status: DeploymentStatus;
  created_at: string;
  updated_at: string;
}

export interface UpsertDeploymentInput {
  product_id: string;
  version: string;
  port: number;
  health_url: string;
  public_health_url?: string | null;
  repo_url?: string | null;
  commit_sha?: string | null;
  image_digest: string;
  status: DeploymentStatus;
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

      CREATE TABLE IF NOT EXISTS stage_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        product_id TEXT NOT NULL,
        release_version TEXT NOT NULL,
        stage TEXT NOT NULL,
        harness TEXT NOT NULL,
        model TEXT NOT NULL,
        prompt_tokens INTEGER NOT NULL DEFAULT 0,
        completion_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        outcome TEXT NOT NULL,
        commit_sha TEXT,
        notes TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_stage_runs_run_id
        ON stage_runs(run_id, id ASC);

      CREATE TABLE IF NOT EXISTS issues (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        product_id TEXT NOT NULL,
        run_id TEXT,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        source TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open',
        commit_sha TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_issues_product_id
        ON issues(product_id, id DESC);

      CREATE TABLE IF NOT EXISTS delivery_metrics (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        product_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        served_by_version TEXT NOT NULL,
        status TEXT NOT NULL,
        latency_ms INTEGER NOT NULL DEFAULT 0,
        retries INTEGER NOT NULL DEFAULT 0,
        error TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_delivery_metrics_run_id
        ON delivery_metrics(run_id, id ASC);

      CREATE TABLE IF NOT EXISTS run_guardrails (
        run_id TEXT PRIMARY KEY,
        test_mode_only INTEGER NOT NULL DEFAULT 1,
        budget_usd REAL NOT NULL DEFAULT 5.0,
        spent_usd REAL NOT NULL DEFAULT 0.0,
        killed INTEGER NOT NULL DEFAULT 0,
        kill_reason TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS molds (
        mold_key TEXT PRIMARY KEY,
        product_id TEXT NOT NULL,
        version TEXT NOT NULL,
        mold_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_molds_product_version
        ON molds(product_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS deployments (
        deployment_key TEXT PRIMARY KEY,
        product_id TEXT NOT NULL,
        version TEXT NOT NULL,
        port INTEGER NOT NULL,
        health_url TEXT NOT NULL,
        public_health_url TEXT,
        repo_url TEXT,
        commit_sha TEXT,
        image_digest TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_deployments_product
        ON deployments(product_id, updated_at DESC);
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
         order_id = excluded.order_id,
         line_id = excluded.line_id,
         amount_cents = excluded.amount_cents,
         decision_json = excluded.decision_json,
         status = 'pending',
         created_at = excluded.created_at,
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
       WHERE ticket_id = ? OR approval_id = ? OR order_id = ?
       ORDER BY updated_at DESC
       LIMIT 1`,
    );
    return stmt.get(ticketOrApprovalId, ticketOrApprovalId, ticketOrApprovalId) as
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

  /**
   * Finds an earlier distinct ticket already processed for the same `(run_id, order_id)`
   * so duplicate complaints about the same order can be merged (`helpdesk_merge`) instead of paid twice.
   */
  getEarlierTicketForOrder(
    runId: string,
    orderId: string,
    currentTicketId: string,
  ): string | undefined {
    const stmt = this.db.prepare(
      `SELECT request_id
       FROM deliveries
       WHERE idempotency_key LIKE ? AND order_id = ? AND request_id != ? AND request_id NOT LIKE 'again-%'
       ORDER BY created_at ASC
       LIMIT 1`,
    );
    const row = stmt.get(`${runId}:%`, orderId, currentTicketId) as
      | { request_id: string }
      | undefined;
    return row?.request_id;
  }

  recordStageRun(input: NewStageRunInput): StageRunRecord {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      `INSERT INTO stage_runs
       (run_id, product_id, release_version, stage, harness, model, prompt_tokens, completion_tokens, cost_usd, duration_ms, outcome, commit_sha, notes, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const res = stmt.run(
      input.run_id,
      input.product_id,
      input.release_version,
      input.stage,
      input.harness,
      input.model,
      input.prompt_tokens ?? 0,
      input.completion_tokens ?? 0,
      input.cost_usd ?? 0,
      Math.max(0, Math.round(input.duration_ms)),
      input.outcome,
      input.commit_sha ?? null,
      input.notes ?? null,
      now,
    );
    const id = Number(res.lastInsertRowid);
    const row = this.db
      .prepare(`SELECT * FROM stage_runs WHERE id = ?`)
      .get(id) as StageRunRecord | undefined;
    if (!row) {
      throw new Error(`Failed to load stage_run ${id}`);
    }
    return row;
  }

  listStageRuns(filter?: { run_id?: string; product_id?: string }): StageRunRecord[] {
    if (filter?.run_id) {
      return this.db
        .prepare(`SELECT * FROM stage_runs WHERE run_id = ? ORDER BY id ASC`)
        .all(filter.run_id) as unknown as StageRunRecord[];
    }
    if (filter?.product_id) {
      return this.db
        .prepare(`SELECT * FROM stage_runs WHERE product_id = ? ORDER BY id ASC`)
        .all(filter.product_id) as unknown as StageRunRecord[];
    }
    return this.db
      .prepare(`SELECT * FROM stage_runs ORDER BY id ASC`)
      .all() as unknown as StageRunRecord[];
  }

  createIssue(input: NewIssueInput): IssueRecord {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      `INSERT INTO issues
       (product_id, run_id, title, description, source, status, commit_sha, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const res = stmt.run(
      input.product_id,
      input.run_id ?? null,
      input.title,
      input.description,
      input.source,
      input.status ?? "open",
      input.commit_sha ?? null,
      now,
      now,
    );
    const id = Number(res.lastInsertRowid);
    const row = this.db
      .prepare(`SELECT * FROM issues WHERE id = ?`)
      .get(id) as IssueRecord | undefined;
    if (!row) {
      throw new Error(`Failed to load issue ${id}`);
    }
    return row;
  }

  updateIssue(
    id: number,
    patch: { status?: IssueStatus; commit_sha?: string | null; description?: string },
  ): IssueRecord | undefined {
    const existing = this.db
      .prepare(`SELECT * FROM issues WHERE id = ?`)
      .get(id) as IssueRecord | undefined;
    if (!existing) {
      return undefined;
    }
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE issues
         SET status = ?, commit_sha = ?, description = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.status ?? existing.status,
        patch.commit_sha !== undefined ? patch.commit_sha : existing.commit_sha,
        patch.description ?? existing.description,
        now,
        id,
      );
    return this.db
      .prepare(`SELECT * FROM issues WHERE id = ?`)
      .get(id) as IssueRecord | undefined;
  }

  listIssues(filter?: {
    product_id?: string;
    run_id?: string;
    status?: IssueStatus;
  }): IssueRecord[] {
    const clauses: string[] = [];
    const params: Array<string> = [];
    if (filter?.product_id) {
      clauses.push("product_id = ?");
      params.push(filter.product_id);
    }
    if (filter?.run_id) {
      clauses.push("run_id = ?");
      params.push(filter.run_id);
    }
    if (filter?.status) {
      clauses.push("status = ?");
      params.push(filter.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    return this.db
      .prepare(`SELECT * FROM issues ${where} ORDER BY id DESC`)
      .all(...params) as unknown as IssueRecord[];
  }

  recordDeliveryMetric(input: NewDeliveryMetricInput): DeliveryMetricRecord {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      `INSERT INTO delivery_metrics
       (run_id, product_id, request_id, kind, served_by_version, status, latency_ms, retries, error, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const res = stmt.run(
      input.run_id,
      input.product_id,
      input.request_id,
      input.kind,
      input.served_by_version,
      input.status,
      Math.max(0, Math.round(input.latency_ms)),
      input.retries ?? 0,
      input.error ?? null,
      now,
    );
    const id = Number(res.lastInsertRowid);
    const row = this.db
      .prepare(`SELECT * FROM delivery_metrics WHERE id = ?`)
      .get(id) as DeliveryMetricRecord | undefined;
    if (!row) {
      throw new Error(`Failed to load delivery_metric ${id}`);
    }
    return row;
  }

  listDeliveryMetrics(filter?: {
    run_id?: string;
    product_id?: string;
  }): DeliveryMetricRecord[] {
    if (filter?.run_id) {
      return this.db
        .prepare(`SELECT * FROM delivery_metrics WHERE run_id = ? ORDER BY id ASC`)
        .all(filter.run_id) as unknown as DeliveryMetricRecord[];
    }
    if (filter?.product_id) {
      return this.db
        .prepare(`SELECT * FROM delivery_metrics WHERE product_id = ? ORDER BY id ASC`)
        .all(filter.product_id) as unknown as DeliveryMetricRecord[];
    }
    return this.db
      .prepare(`SELECT * FROM delivery_metrics ORDER BY id ASC`)
      .all() as unknown as DeliveryMetricRecord[];
  }

  private mapGuardrailsRow(row: {
    run_id: string;
    test_mode_only: number;
    budget_usd: number;
    spent_usd: number;
    killed: number;
    kill_reason: string | null;
    updated_at: string;
  }): RunGuardrailsRecord {
    return {
      run_id: row.run_id,
      test_mode_only: row.test_mode_only === 1,
      budget_usd: row.budget_usd,
      spent_usd: row.spent_usd,
      killed: row.killed === 1,
      kill_reason: row.kill_reason,
      updated_at: row.updated_at,
    };
  }

  getOrCreateRunGuardrails(
    runId: string,
    defaults?: { test_mode_only?: boolean; budget_usd?: number },
  ): RunGuardrailsRecord {
    const existing = this.db
      .prepare(`SELECT * FROM run_guardrails WHERE run_id = ?`)
      .get(runId) as Parameters<HarnessStore["mapGuardrailsRow"]>[0] | undefined;
    if (existing) {
      return this.mapGuardrailsRow(existing);
    }
    const now = new Date().toISOString();
    const testModeOnly = defaults?.test_mode_only ?? true;
    const budgetUsd =
      defaults?.budget_usd ??
      (Number.isFinite(Number(process.env.RUN_BUDGET_USD)) &&
      Number(process.env.RUN_BUDGET_USD) > 0
        ? Number(process.env.RUN_BUDGET_USD)
        : 5.0);
    this.db
      .prepare(
        `INSERT OR IGNORE INTO run_guardrails
         (run_id, test_mode_only, budget_usd, spent_usd, killed, kill_reason, updated_at)
         VALUES (?, ?, ?, 0.0, 0, NULL, ?)`,
      )
      .run(runId, testModeOnly ? 1 : 0, budgetUsd, now);
    const created = this.db
      .prepare(`SELECT * FROM run_guardrails WHERE run_id = ?`)
      .get(runId) as Parameters<HarnessStore["mapGuardrailsRow"]>[0];
    return this.mapGuardrailsRow(created);
  }

  addRunSpend(runId: string, deltaUsd: number): RunGuardrailsRecord {
    this.getOrCreateRunGuardrails(runId);
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE run_guardrails
         SET spent_usd = spent_usd + ?, updated_at = ?
         WHERE run_id = ?`,
      )
      .run(Math.max(0, deltaUsd), now, runId);
    return this.getOrCreateRunGuardrails(runId);
  }

  tripRunKillSwitch(runId: string, reason: string): RunGuardrailsRecord {
    this.getOrCreateRunGuardrails(runId);
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE run_guardrails
         SET killed = 1, kill_reason = ?, updated_at = ?
         WHERE run_id = ?`,
      )
      .run(reason, now, runId);
    return this.getOrCreateRunGuardrails(runId);
  }

  listRunGuardrails(): RunGuardrailsRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM run_guardrails ORDER BY updated_at DESC`)
      .all() as unknown as Array<Parameters<HarnessStore["mapGuardrailsRow"]>[0]>;
    return rows.map((row) => this.mapGuardrailsRow(row));
  }

  saveMold(productId: string, version: string, mold: unknown): MoldRecord {
    const now = new Date().toISOString();
    const moldKey = `${productId}:${version}`;
    this.db
      .prepare(
        `INSERT INTO molds (mold_key, product_id, version, mold_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(mold_key) DO UPDATE SET
           mold_json = excluded.mold_json,
           updated_at = excluded.updated_at`,
      )
      .run(moldKey, productId, version, JSON.stringify(mold), now, now);
    return this.db
      .prepare(`SELECT * FROM molds WHERE mold_key = ?`)
      .get(moldKey) as unknown as MoldRecord;
  }

  getMold<T = unknown>(productId: string, version?: string): T | undefined {
    const row = version
      ? (this.db
          .prepare(`SELECT mold_json FROM molds WHERE mold_key = ?`)
          .get(`${productId}:${version}`) as { mold_json: string } | undefined)
      : (this.db
          .prepare(
            `SELECT mold_json FROM molds WHERE product_id = ? ORDER BY updated_at DESC LIMIT 1`,
          )
          .get(productId) as { mold_json: string } | undefined);
    if (!row) {
      return undefined;
    }
    return JSON.parse(row.mold_json) as T;
  }

  listMolds(productId?: string): MoldRecord[] {
    if (productId) {
      return this.db
        .prepare(`SELECT * FROM molds WHERE product_id = ? ORDER BY updated_at DESC`)
        .all(productId) as unknown as MoldRecord[];
    }
    return this.db
      .prepare(`SELECT * FROM molds ORDER BY updated_at DESC`)
      .all() as unknown as MoldRecord[];
  }

  upsertDeployment(input: UpsertDeploymentInput): DeploymentRecord {
    const now = new Date().toISOString();
    const key = `${input.product_id}:${input.version}`;
    this.db
      .prepare(
        `INSERT INTO deployments
         (deployment_key, product_id, version, port, health_url, public_health_url, repo_url, commit_sha, image_digest, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(deployment_key) DO UPDATE SET
           port = excluded.port,
           health_url = excluded.health_url,
           public_health_url = excluded.public_health_url,
           repo_url = excluded.repo_url,
           commit_sha = excluded.commit_sha,
           image_digest = excluded.image_digest,
           status = excluded.status,
           updated_at = excluded.updated_at`,
      )
      .run(
        key,
        input.product_id,
        input.version,
        input.port,
        input.health_url,
        input.public_health_url ?? null,
        input.repo_url ?? null,
        input.commit_sha ?? null,
        input.image_digest,
        input.status,
        now,
        now,
      );
    return this.db
      .prepare(`SELECT * FROM deployments WHERE deployment_key = ?`)
      .get(key) as unknown as DeploymentRecord;
  }

  updateDeploymentStatus(
    productId: string,
    version: string,
    status: DeploymentStatus,
  ): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE deployments SET status = ?, updated_at = ? WHERE deployment_key = ?`,
      )
      .run(status, now, `${productId}:${version}`);
  }

  listDeployments(productId?: string): DeploymentRecord[] {
    if (productId) {
      return this.db
        .prepare(`SELECT * FROM deployments WHERE product_id = ? ORDER BY updated_at DESC`)
        .all(productId) as unknown as DeploymentRecord[];
    }
    return this.db
      .prepare(`SELECT * FROM deployments ORDER BY updated_at DESC`)
      .all() as unknown as DeploymentRecord[];
  }

  close(): void {
    this.db.close();
  }
}

export function createStore(dbPath?: string): HarnessStore {
  return new HarnessStore(dbPath);
}

