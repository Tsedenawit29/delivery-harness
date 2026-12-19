import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { MoldSpec } from "../discovery/mold.js";
import type {
  HarnessStore,
  IssueRecord,
  IssueSource,
} from "../storage/db.js";
import { generateProductAppFiles } from "./codegen.js";
import {
  GitHubProductPublisher,
  loadGitHubConfigFromEnv,
} from "./github.js";

export interface ProductCommitResult {
  repoPath: string;
  commitSha: string;
  issueId: number;
  commitMessage: string;
  repoUrl?: string;
  githubIssueNumber?: number;
  githubIssueUrl?: string;
  githubPrNumber?: number;
  githubPrUrl?: string;
  pushedToGitHub?: boolean;
}

export function sanitizeProductId(productId: string): string {
  const cleaned = productId
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "default-product";
}

/**
 * Manages an isolated git repository ("home per product") under `products/<product_id>/`.
 * Every change is tracked by an issue in SQLite + `ISSUES.md`, and every commit
 * names its issue ID and Sim Hours run ID, returning a real 40-char git commit SHA.
 */
export class ProductHomeManager {
  private readonly baseDir: string;
  private readonly github?: GitHubProductPublisher;

  constructor(
    private readonly store: HarnessStore,
    baseDir: string = resolve(process.cwd(), "products"),
    github?: GitHubProductPublisher,
  ) {
    this.baseDir = baseDir;
    if (github) {
      this.github = github;
    } else {
      const ghConfig = loadGitHubConfigFromEnv();
      this.github = ghConfig ? new GitHubProductPublisher(ghConfig) : undefined;
    }
  }

  hasGitHubPublisher(): boolean {
    return Boolean(this.github);
  }

  getRepoPath(productId: string): string {
    return join(this.baseDir, sanitizeProductId(productId));
  }

  private git(repoPath: string, args: string[]): string {
    return execFileSync("git", args, {
      cwd: repoPath,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Verified Delivery Harness",
        GIT_AUTHOR_EMAIL: "harness@verified-delivery.local",
        GIT_COMMITTER_NAME: "Verified Delivery Harness",
        GIT_COMMITTER_EMAIL: "harness@verified-delivery.local",
      },
    }).trim();
  }

  ensureRepo(productId: string, clientName?: string): string {
    const repoPath = this.getRepoPath(productId);
    mkdirSync(repoPath, { recursive: true });

    if (!existsSync(join(repoPath, ".git"))) {
      this.git(repoPath, ["init", "-b", "main"]);
      this.git(repoPath, ["config", "user.name", "Verified Delivery Harness"]);
      this.git(repoPath, [
        "config",
        "user.email",
        "harness@verified-delivery.local",
      ]);

      writeFileSync(
        join(repoPath, "README.md"),
        `# Product Home: ${productId}\n\nClient: ${clientName ?? productId}\nManaged by Verified Delivery Harness.\n`,
        "utf8",
      );
      writeFileSync(join(repoPath, "ISSUES.md"), "# Issues\n\n", "utf8");
      this.git(repoPath, ["add", "."]);
      this.git(repoPath, [
        "commit",
        "-m",
        `chore(${sanitizeProductId(productId)}): initialize product repository`,
      ]);
    }

    return repoPath;
  }

  createIssue(input: {
    product_id: string;
    run_id?: string | null;
    title: string;
    description: string;
    source: IssueSource;
    client_name?: string;
  }): IssueRecord {
    const repoPath = this.ensureRepo(input.product_id, input.client_name);
    const issue = this.store.createIssue({
      product_id: input.product_id,
      run_id: input.run_id ?? null,
      title: input.title,
      description: input.description,
      source: input.source,
      status: "open",
    });

    this.syncIssuesFile(repoPath, input.product_id);
    return issue;
  }

  private syncIssuesFile(repoPath: string, productId: string): void {
    const issues = this.store.listIssues({ product_id: productId });
    const lines = ["# Issues", ""];
    for (const issue of issues) {
      const sha = issue.commit_sha ? ` (${issue.commit_sha.slice(0, 10)})` : "";
      lines.push(
        `- **#${issue.id}** [${issue.status}] (${issue.source}) ${issue.title}${sha}`,
      );
      if (issue.description) {
        lines.push(`  - ${issue.description.replace(/\s+/g, " ").slice(0, 240)}`);
      }
    }
    lines.push("");
    writeFileSync(join(repoPath, "ISSUES.md"), lines.join("\n"), "utf8");
  }

  commitVersionArtifacts(params: {
    productId: string;
    clientName?: string;
    runId: string;
    orderId: string;
    version: string;
    kind: "new_product" | "change" | "fix";
    summary: string;
    mold: unknown;
    specMarkdown: string;
    extraFiles?: Record<string, string>;
    issueId?: number;
    closeIssue?: boolean;
  }): ProductCommitResult {
    const repoPath = this.ensureRepo(params.productId, params.clientName);

    const issueId =
      params.issueId ??
      this.createIssue({
        product_id: params.productId,
        run_id: params.runId,
        title: `${params.kind} v${params.version} (${params.orderId})`,
        description: params.summary,
        source: params.kind === "change" ? "change" : "order",
        client_name: params.clientName,
      }).id;

    this.store.updateIssue(issueId, { status: "in_progress" });

    writeFileSync(
      join(repoPath, "mold.json"),
      JSON.stringify(params.mold, null, 2) + "\n",
      "utf8",
    );
    writeFileSync(
      join(repoPath, "spec.md"),
      params.specMarkdown.trimEnd() + "\n",
      "utf8",
    );
    writeFileSync(
      join(repoPath, "release.json"),
      JSON.stringify(
        {
          product_id: params.productId,
          version: params.version,
          order_id: params.orderId,
          run_id: params.runId,
          issue_id: issueId,
          built_at: new Date().toISOString(),
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );

    if (
      params.mold &&
      typeof params.mold === "object" &&
      "approval_policy" in params.mold &&
      "escalation_policy" in params.mold &&
      "rules" in params.mold
    ) {
      const generatedFiles = generateProductAppFiles({
        mold: params.mold as MoldSpec,
        orderId: params.orderId,
        runId: params.runId,
        issueId,
      });
      for (const [relPath, content] of Object.entries(generatedFiles)) {
        const fullPath = join(repoPath, relPath);
        mkdirSync(dirname(fullPath), { recursive: true });
        writeFileSync(fullPath, content, "utf8");
      }
    }

    if (params.extraFiles) {
      for (const [relPath, content] of Object.entries(params.extraFiles)) {
        const fullPath = join(repoPath, relPath);
        mkdirSync(dirname(fullPath), { recursive: true });
        writeFileSync(fullPath, content, "utf8");
      }
    }

    this.syncIssuesFile(repoPath, params.productId);
    this.git(repoPath, ["add", "."]);

    const prefix =
      params.kind === "change"
        ? "feat"
        : params.kind === "fix"
          ? "fix"
          : "feat";
    const commitMessage = `${prefix}(${sanitizeProductId(params.productId)}): v${params.version} ${params.summary.slice(0, 72)} (issue #${issueId}, run ${params.runId})`;

    const status = this.git(repoPath, ["status", "--porcelain"]);
    if (status.length > 0) {
      this.git(repoPath, ["commit", "-m", commitMessage]);
    } else {
      this.git(repoPath, ["commit", "--allow-empty", "-m", commitMessage]);
    }

    const commitSha = this.git(repoPath, ["rev-parse", "HEAD"]);

    this.store.updateIssue(issueId, {
      status: params.closeIssue === false ? "in_progress" : "closed",
      commit_sha: commitSha,
    });

    return {
      repoPath,
      commitSha,
      issueId,
      commitMessage,
    };
  }

  /**
   * Commits version artifacts locally AND, when GitHub publishing is configured
   * (`GITHUB_TOKEN` + `GITHUB_OWNER`), creates/reuses the remote GitHub repo,
   * opens a GitHub Issue, pushes `main`, and closes the issue referencing `commitSha`.
   * Gracefully degrades to the local Git repo if GitHub is unavailable.
   */
  async commitAndPublishVersion(params: {
    productId: string;
    clientName?: string;
    runId: string;
    orderId: string;
    version: string;
    kind: "new_product" | "change" | "fix";
    summary: string;
    mold: unknown;
    specMarkdown: string;
    extraFiles?: Record<string, string>;
    issueId?: number;
    closeIssue?: boolean;
    onWarning?: (msg: string) => void;
  }): Promise<ProductCommitResult> {
    if (!this.github) {
      return this.commitVersionArtifacts(params);
    }

    let repoUrl: string | undefined;
    let cloneUrl: string | undefined;
    let ghIssueNumber: number | undefined;
    let ghIssueUrl: string | undefined;

    try {
      const remote = await this.github.ensureRemoteRepo(
        params.productId,
        `Product home for ${params.clientName ?? params.productId} (managed by Verified Delivery Harness)`,
      );
      repoUrl = remote.htmlUrl;
      cloneUrl = remote.cloneUrl;

      const ghIssue = await this.github.createIssue(
        params.productId,
        `${params.kind} v${params.version} (${params.orderId})`,
        `Order: \`${params.orderId}\`\nRun: \`${params.runId}\`\nVersion: \`${params.version}\`\n\n${params.summary}`,
      );
      ghIssueNumber = ghIssue.number;
      ghIssueUrl = ghIssue.htmlUrl;
    } catch (err) {
      params.onWarning?.(
        `GitHub repo/issue preparation skipped: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const summaryWithGhIssue = ghIssueNumber
      ? `${params.summary} (GH #${ghIssueNumber})`
      : params.summary;

    const local = this.commitVersionArtifacts({
      ...params,
      summary: summaryWithGhIssue,
    });

    let pushedToGitHub = false;
    let ghPrNumber: number | undefined;
    let ghPrUrl: string | undefined;
    let finalCommitSha = local.commitSha;
    if (cloneUrl) {
      try {
        // For change/fix updates on an existing repo, push a release branch and open+merge a PR
        // linked to the GitHub issue and Sim Hours run_id; fall back to direct `main` push for
        // brand-new repos or if PR creation is unavailable.
        const releaseBranch = `release/v${sanitizeProductId(params.version)}-${sanitizeProductId(params.orderId)}`;
        if (params.kind !== "new_product") {
          this.github.pushBranch(local.repoPath, cloneUrl, releaseBranch);
          const pr = await this.github.createAndMergePullRequest(params.productId, {
            head: releaseBranch,
            base: "main",
            title: `${params.kind} v${params.version}: ${params.summary.slice(0, 140)}`,
            body:
              `Order: \`${params.orderId}\`\nRun: \`${params.runId}\`\nVersion: \`${params.version}\`\nCommit: \`${local.commitSha}\`` +
              (ghIssueNumber ? `\n\nCloses #${ghIssueNumber}` : ""),
          });
          if (pr) {
            ghPrNumber = pr.number;
            ghPrUrl = pr.htmlUrl;
            if (pr.mergeCommitSha) {
              finalCommitSha = pr.mergeCommitSha;
            }
            pushedToGitHub = true;
          }
        }
        if (!pushedToGitHub) {
          this.github.pushBranch(local.repoPath, cloneUrl, "main");
          pushedToGitHub = true;
        }
        if (ghIssueNumber !== undefined && params.closeIssue !== false) {
          await this.github.closeIssue(
            params.productId,
            ghIssueNumber,
            finalCommitSha,
          );
        }
      } catch (err) {
        params.onWarning?.(
          `GitHub push failed (kept local commit ${local.commitSha.slice(0, 10)}): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    return {
      ...local,
      commitSha: finalCommitSha,
      repoUrl,
      githubIssueNumber: ghIssueNumber,
      githubIssueUrl: ghIssueUrl,
      githubPrNumber: ghPrNumber,
      githubPrUrl: ghPrUrl,
      pushedToGitHub,
    };
  }

  getLatestCommitSha(productId: string): string | undefined {
    const repoPath = this.getRepoPath(productId);
    if (!existsSync(join(repoPath, ".git"))) {
      return undefined;
    }
    try {
      return this.git(repoPath, ["rev-parse", "HEAD"]);
    } catch {
      return undefined;
    }
  }

  readRepoFile(productId: string, relPath: string): string | undefined {
    const full = join(this.getRepoPath(productId), relPath);
    if (!existsSync(full)) {
      return undefined;
    }
    return readFileSync(full, "utf8");
  }
}

