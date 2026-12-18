import { execFileSync } from "node:child_process";
import { get as httpGet } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createStore } from "../storage/db.js";
import { GitHubProductPublisher } from "../products/github.js";
import { ProductHomeManager } from "../products/repo.js";
import { ReleaseDeploymentManager } from "./deployer.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function fetchJson(url: string): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    httpGet(url, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        data += chunk;
      });
      res.on("end", () => {
        resolve({
          status: res.statusCode ?? 0,
          body: JSON.parse(data) as Record<string, unknown>,
        });
      });
    }).on("error", reject);
  });
}

describe("GitHubProductPublisher & ReleaseDeploymentManager (Shipping)", () => {
  it("creates remote GitHub repo, opens/closes issue, and pushes real commits to bare remote", async () => {
    const root = mkdtempSync(join(tmpdir(), "vdh-gh-ship-"));
    tempDirs.push(root);

    // Local bare repo simulates GitHub git remote so we can test a real `git push` offline
    const bareRemote = join(root, "remote.git");
    execFileSync("git", ["init", "--bare", "-b", "main", bareRemote], {
      stdio: "ignore",
    });

    const apiCalls: Array<{ method: string; url: string }> = [];
    const mockFetch = vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      apiCalls.push({ method, url });

      if (method === "GET" && url.includes("/repos/alice/vdh-product-acme")) {
        return { ok: false, status: 404, json: async () => ({}), text: async () => "Not Found" };
      }
      if (method === "POST" && url.endsWith("/user/repos")) {
        return {
          ok: true,
          status: 201,
          json: async () => ({
            html_url: "https://github.com/alice/vdh-product-acme",
            clone_url: bareRemote,
          }),
          text: async () => "",
        };
      }
      if (method === "POST" && url.endsWith("/issues")) {
        return {
          ok: true,
          status: 201,
          json: async () => ({
            number: 7,
            html_url: "https://github.com/alice/vdh-product-acme/issues/7",
          }),
          text: async () => "",
        };
      }
      return { ok: true, status: 200, json: async () => ({}), text: async () => "" };
    });

    const store = createStore(":memory:");
    const publisher = new GitHubProductPublisher(
      { token: "ghp_test_token", owner: "alice" },
      mockFetch,
    );
    const products = new ProductHomeManager(
      store,
      join(root, "products"),
      publisher,
    );

    const res = await products.commitAndPublishVersion({
      productId: "acme",
      clientName: "Acme Corp",
      runId: "run-gh-1",
      orderId: "ord-gh-1",
      version: "1.0.0",
      kind: "new_product",
      summary: "Initial Acme release",
      mold: { product_id: "acme", version: "1.0.0" },
      specMarkdown: "# Acme v1.0.0\n",
    });

    expect(res.repoUrl).toBe("https://github.com/alice/vdh-product-acme");
    expect(res.githubIssueNumber).toBe(7);
    expect(res.pushedToGitHub).toBe(true);
    expect(res.commitSha).toMatch(/^[0-9a-f]{40}$/);

    // Verify the commit actually landed in the bare remote repository
    const remoteHead = execFileSync("git", ["--git-dir", bareRemote, "rev-parse", "main"], {
      encoding: "utf8",
    }).trim();
    expect(remoteHead).toBe(res.commitSha);

    // Verify GitHub issue was closed via PATCH
    expect(apiCalls.some((c) => c.method === "PATCH" && c.url.endsWith("/issues/7"))).toBe(true);

    store.close();
  });

  it("deploys v1 and v2 as live HTTP servers, probes /health, and retires v1 on blue-green activation", async () => {
    const store = createStore(":memory:");
    const deployer = new ReleaseDeploymentManager(store);

    try {
      const v1 = await deployer.deployVersion({
        productId: "acme",
        version: "1.0.0",
        repoUrl: "https://github.com/alice/vdh-product-acme",
        commitSha: "a".repeat(40),
      });
      await deployer.activateVersion("acme", "1.0.0");

      expect(v1.port).toBeGreaterThan(0);
      expect(v1.imageDigest).toMatch(/^sha256:[0-9a-f]{64}$/);

      const healthV1 = await fetchJson(v1.healthUrl);
      expect(healthV1.status).toBe(200);
      expect(healthV1.body.ok).toBe(true);
      expect(healthV1.body.version).toBe("1.0.0");
      expect(healthV1.body.repo_url).toBe("https://github.com/alice/vdh-product-acme");

      // Deploy v2 alongside live v1
      const v2 = await deployer.deployVersion({
        productId: "acme",
        version: "2.0.0",
        repoUrl: "https://github.com/alice/vdh-product-acme",
        commitSha: "b".repeat(40),
      });

      expect(v2.port).not.toBe(v1.port);
      // Both v1 and v2 are live & healthy during staging
      expect((await fetchJson(v1.healthUrl)).status).toBe(200);
      expect((await fetchJson(v2.healthUrl)).status).toBe(200);

      // Activate v2 -> promotes v2 to live and stops v1
      await deployer.activateVersion("acme", "2.0.0");
      expect(deployer.getActiveDeployment("acme")?.version).toBe("2.0.0");

      const records = store.listDeployments("acme");
      expect(records.find((r) => r.version === "2.0.0")?.status).toBe("live");
      expect(records.find((r) => r.version === "1.0.0")?.status).toBe("stopped");
    } finally {
      await deployer.shutdownAll();
      store.close();
    }
  });
});

