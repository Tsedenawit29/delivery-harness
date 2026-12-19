import { createHash } from "node:crypto";
import { createServer, get as httpGet, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { DeploymentRecord, HarnessStore } from "../storage/db.js";
import type { MoldSpec } from "../discovery/mold.js";
import { sanitizeProductId } from "../products/repo.js";

export interface DeployedReleaseInfo {
  productId: string;
  version: string;
  port: number;
  healthUrl: string;
  publicHealthUrl?: string;
  publicWebhookUrl?: string;
  repoUrl?: string;
  commitSha?: string;
  imageDigest: string;
  startedAt: string;
}

interface RunningInstance {
  info: DeployedReleaseInfo;
  server: Server;
}

export function computeReleaseDigest(input: {
  productId: string;
  version: string;
  commitSha?: string | null;
  mold?: unknown;
}): string {
  const hash = createHash("sha256");
  hash.update(
    JSON.stringify({
      product_id: input.productId,
      version: input.version,
      commit_sha: input.commitSha ?? null,
      mold: input.mold ?? null,
    }),
  );
  return `sha256:${hash.digest("hex")}`;
}

function getHttpsPublicBaseUrl(): string | undefined {
  const raw = process.env.PUBLIC_BASE_URL?.trim().replace(/\/+$/, "");
  if (!raw || !raw.startsWith("https://")) {
    return undefined;
  }
  return raw;
}

function probeLocalHealth(url: string, timeoutMs = 3000): Promise<{
  statusCode: number;
  body: Record<string, unknown>;
}> {
  return new Promise((resolve, reject) => {
    const req = httpGet(url, { timeout: timeoutMs }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        data += chunk;
      });
      res.on("end", () => {
        try {
          const parsed = JSON.parse(data) as Record<string, unknown>;
          resolve({ statusCode: res.statusCode ?? 0, body: parsed });
        } catch (err) {
          reject(
            new Error(
              `Health probe returned non-JSON (${res.statusCode}): ${err instanceof Error ? err.message : String(err)}`,
            ),
          );
        }
      });
    });
    req.on("timeout", () => {
      req.destroy(new Error(`Health probe timed out after ${timeoutMs}ms`));
    });
    req.on("error", reject);
  });
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      if (!raw.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

/**
 * Ships each built `(product_id, version)` as an isolated running HTTP server
 * bound to `127.0.0.1:<port>`, probes `GET /health` before promotion, computes
 * a deterministic `sha256:` image digest, tracks live/draining/stopped states
 * in SQLite, and gracefully retires the previous version after blue-green cutover.
 */
export class ReleaseDeploymentManager {
  private readonly instances = new Map<string, RunningInstance>();
  private readonly activeVersionByProduct = new Map<string, string>();
  private readonly deliveryHandlers = new Map<
    string,
    (payload: unknown) => Promise<unknown>
  >();

  constructor(private readonly store: HarnessStore) {}

  private key(productId: string, version: string): string {
    return `${productId}:${version}`;
  }

  registerDeliveryHandler(
    productId: string,
    handler: (payload: unknown) => Promise<unknown>,
  ): void {
    this.deliveryHandlers.set(productId, handler);
  }

  async deployVersion(params: {
    productId: string;
    version: string;
    mold?: MoldSpec;
    repoUrl?: string;
    commitSha?: string;
    host?: string;
  }): Promise<DeployedReleaseInfo> {
    const k = this.key(params.productId, params.version);
    const existing = this.instances.get(k);
    if (existing) {
      await this.closeServer(existing.server);
      this.instances.delete(k);
    }

    const startedAt = new Date().toISOString();
    const imageDigest = computeReleaseDigest({
      productId: params.productId,
      version: params.version,
      commitSha: params.commitSha,
      mold: params.mold,
    });

    const handleRequest = async (req: IncomingMessage, res: ServerResponse) => {
      const urlPath = (req.url ?? "/").split("?")[0];

      if (req.method === "GET" && urlPath === "/") {
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.statusCode = 200;
        const rulesHtml = (params.mold?.rules ?? [])
          .slice(0, 20)
          .map((r) => `<li><strong>${r.id}</strong> [${r.category}]: ${r.summary.replace(/</g, "&lt;")}</li>`)
          .join("");
        res.end(
          `<!doctype html><html><head><meta charset="utf-8"><title>${params.productId} v${params.version}</title></head>` +
            `<body style="font-family:system-ui,sans-serif;max-width:760px;margin:2rem auto;padding:0 1rem">` +
            `<h1>${params.mold?.client_name ?? params.productId} (v${params.version})</h1>` +
            `<p><strong>Status:</strong> healthy · <strong>Digest:</strong> <code>${imageDigest.slice(0, 24)}...</code>` +
            `${params.repoUrl ? ` · <a href="${params.repoUrl}">GitHub Repo</a>` : ""}</p>` +
            `<h2>Active Rules (${params.mold?.rules.length ?? 0})</h2><ul>${rulesHtml || "<li>Active</li>"}</ul>` +
            `<p>Endpoints: <a href="/health">/health</a> · <a href="/release">/release</a> · <code>POST /deliver</code></p>` +
            `</body></html>`,
        );
        return;
      }

      res.setHeader("Content-Type", "application/json");

      if (req.method === "GET" && urlPath === "/health") {
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            ok: true,
            status: "healthy",
            product_id: params.productId,
            version: params.version,
            commit_sha: params.commitSha ?? null,
            repo_url: params.repoUrl ?? null,
            image_digest: imageDigest,
            started_at: startedAt,
          }),
        );
        return;
      }

      if (req.method === "GET" && urlPath === "/release") {
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            product_id: params.productId,
            version: params.version,
            commit_sha: params.commitSha ?? null,
            repo_url: params.repoUrl ?? null,
            image_digest: imageDigest,
            rules_count: params.mold?.rules.length ?? 0,
            defaults_assumed: params.mold?.defaults_assumed.length ?? 0,
            started_at: startedAt,
          }),
        );
        return;
      }

      if (req.method === "POST" && urlPath === "/deliver") {
        try {
          const body = await readJsonBody(req);
          const fn = this.deliveryHandlers.get(params.productId);
          const result = fn
            ? await fn(body)
            : {
                ok: true,
                product_id: params.productId,
                served_by_version: params.version,
              };
          res.statusCode = 200;
          res.end(JSON.stringify(result));
        } catch (err) {
          res.statusCode = 500;
          res.end(
            JSON.stringify({
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            }),
          );
        }
        return;
      }

      res.statusCode = 404;
      res.end(JSON.stringify({ ok: false, error: "not_found" }));
    };

    const server = createServer((req, res) => {
      void handleRequest(req, res);
    });

    const host = params.host ?? "127.0.0.1";
    const port = await new Promise<number>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, host, () => {
        server.off("error", reject);
        const addr = server.address() as AddressInfo | null;
        if (!addr || typeof addr.port !== "number") {
          reject(new Error("Failed to bind ephemeral port for deployed release"));
          return;
        }
        resolve(addr.port);
      });
    });

    const healthUrl = `http://${host}:${port}/health`;
    const publicBase = getHttpsPublicBaseUrl();
    const slug = sanitizeProductId(params.productId);
    const publicHealthUrl = publicBase
      ? `${publicBase}/products/${slug}/v${params.version}/health`
      : undefined;
    const publicWebhookUrl = publicBase
      ? `${publicBase}/webhooks/${slug}`
      : undefined;

    // Real HTTP health probe before marking the release ready
    try {
      const probe = await probeLocalHealth(healthUrl);
      if (
        probe.statusCode !== 200 ||
        probe.body.ok !== true ||
        probe.body.version !== params.version
      ) {
        throw new Error(
          `Health probe failed for ${params.productId}@${params.version}: status=${probe.statusCode}`,
        );
      }
    } catch (err) {
      await this.closeServer(server);
      this.store.upsertDeployment({
        product_id: params.productId,
        version: params.version,
        port,
        health_url: healthUrl,
        public_health_url: publicHealthUrl ?? null,
        repo_url: params.repoUrl ?? null,
        commit_sha: params.commitSha ?? null,
        image_digest: imageDigest,
        status: "failed",
      });
      throw err;
    }

    const info: DeployedReleaseInfo = {
      productId: params.productId,
      version: params.version,
      port,
      healthUrl,
      publicHealthUrl,
      publicWebhookUrl,
      repoUrl: params.repoUrl,
      commitSha: params.commitSha,
      imageDigest,
      startedAt,
    };

    this.instances.set(k, { info, server });
    this.store.upsertDeployment({
      product_id: params.productId,
      version: params.version,
      port,
      health_url: healthUrl,
      public_health_url: publicHealthUrl ?? null,
      repo_url: params.repoUrl ?? null,
      commit_sha: params.commitSha ?? null,
      image_digest: imageDigest,
      status: "staging",
    });

    return info;
  }

  /**
   * Marks `(productId, version)` as live and retires any older version's HTTP
   * server cleanly after cutover.
   */
  async activateVersion(
    productId: string,
    version: string,
  ): Promise<DeployedReleaseInfo | undefined> {
    const k = this.key(productId, version);
    const next = this.instances.get(k);
    if (!next) {
      return undefined;
    }

    const prevVersion = this.activeVersionByProduct.get(productId);
    this.activeVersionByProduct.set(productId, version);
    this.store.updateDeploymentStatus(productId, version, "live");

    if (prevVersion && prevVersion !== version) {
      const prevKey = this.key(productId, prevVersion);
      const prev = this.instances.get(prevKey);
      if (prev) {
        this.store.updateDeploymentStatus(productId, prevVersion, "draining");
        await this.closeServer(prev.server);
        this.instances.delete(prevKey);
        this.store.updateDeploymentStatus(productId, prevVersion, "stopped");
      }
    }

    return next.info;
  }

  getActiveDeployment(productId: string): DeployedReleaseInfo | undefined {
    const activeVer = this.activeVersionByProduct.get(productId);
    if (!activeVer) return undefined;
    return this.instances.get(this.key(productId, activeVer))?.info;
  }

  getRunningInstance(
    productId: string,
    version: string,
  ): DeployedReleaseInfo | undefined {
    return this.instances.get(this.key(productId, version))?.info;
  }

  listDeployments(productId?: string): DeploymentRecord[] {
    return this.store.listDeployments(productId);
  }

  async shutdownAll(): Promise<void> {
    const entries = [...this.instances.entries()];
    this.instances.clear();
    this.activeVersionByProduct.clear();
    await Promise.all(
      entries.map(async ([, inst]) => {
        try {
          await this.closeServer(inst.server);
          this.store.updateDeploymentStatus(
            inst.info.productId,
            inst.info.version,
            "stopped",
          );
        } catch {
          // Ignore close errors during shutdown
        }
      }),
    );
  }

  private closeServer(server: Server): Promise<void> {
    return new Promise((resolve) => {
      server.close(() => resolve());
    });
  }
}

