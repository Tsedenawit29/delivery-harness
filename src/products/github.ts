import { execFileSync } from "node:child_process";

export interface GitHubConfig {
  token: string;
  owner: string;
  repoPrefix?: string;
  isPrivate?: boolean;
  apiBaseUrl?: string;
  isOrg?: boolean;
}

export interface GitHubRepoInfo {
  owner: string;
  name: string;
  htmlUrl: string;
  cloneUrl: string;
  created: boolean;
}

export interface GitHubIssueInfo {
  number: number;
  htmlUrl: string;
}

export interface GitHubPullRequestInfo {
  number: number;
  htmlUrl: string;
  mergeCommitSha?: string;
}

export interface GitHubFetchLike {
  (url: string, init?: RequestInit): Promise<{
    ok: boolean;
    status: number;
    json(): Promise<unknown>;
    text(): Promise<string>;
  }>;
}

/**
 * Reads GitHub publisher config from environment variables.
 * Returns `null` if `GITHUB_TOKEN` or `GITHUB_OWNER` is not configured.
 */
export function loadGitHubConfigFromEnv(): GitHubConfig | null {
  const token = process.env.GITHUB_TOKEN?.trim();
  const owner = process.env.GITHUB_OWNER?.trim();
  if (!token || token === "replace_me" || !owner || owner === "replace_me") {
    return null;
  }
  return {
    token,
    owner,
    repoPrefix: process.env.GITHUB_REPO_PREFIX?.trim() || "vdh-product-",
    isPrivate: process.env.GITHUB_REPO_PRIVATE?.trim().toLowerCase() !== "false",
    apiBaseUrl:
      process.env.GITHUB_API_BASE_URL?.trim().replace(/\/+$/, "") ||
      "https://api.github.com",
    isOrg: process.env.GITHUB_OWNER_IS_ORG?.trim().toLowerCase() === "true",
  };
}

export function buildGitHubRepoName(
  productId: string,
  prefix = "vdh-product-",
): string {
  const slug = productId
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const base = `${prefix}${slug || "app"}`;
  return base.slice(0, 96).replace(/-+$/, "");
}

/**
 * Publishes per-product Git repositories and issues to GitHub via the REST API
 * and authenticates `git push` using an ephemeral HTTP header so tokens are
 * never written to `.git/config`.
 */
export class GitHubProductPublisher {
  private readonly apiBaseUrl: string;
  private readonly fetchImpl: GitHubFetchLike;

  constructor(
    private readonly config: GitHubConfig,
    fetchImpl?: GitHubFetchLike,
  ) {
    this.apiBaseUrl = (config.apiBaseUrl ?? "https://api.github.com").replace(
      /\/+$/,
      "",
    );
    this.fetchImpl = fetchImpl ?? (globalThis.fetch as unknown as GitHubFetchLike);
  }

  getRepoName(productId: string): string {
    return buildGitHubRepoName(productId, this.config.repoPrefix ?? "vdh-product-");
  }

  private headers(): Record<string, string> {
    return {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${this.config.token}`,
      "User-Agent": "verified-delivery-harness/0.1.0",
      "Content-Type": "application/json",
      "X-GitHub-Api-Version": "2022-11-28",
    };
  }

  async ensureRemoteRepo(
    productId: string,
    description: string,
  ): Promise<GitHubRepoInfo> {
    const name = this.getRepoName(productId);
    const owner = this.config.owner;

    const getRes = await this.fetchImpl(
      `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`,
      { method: "GET", headers: this.headers() },
    );

    if (getRes.ok) {
      const existing = (await getRes.json()) as {
        html_url?: string;
        clone_url?: string;
      };
      return {
        owner,
        name,
        htmlUrl: existing.html_url ?? `https://github.com/${owner}/${name}`,
        cloneUrl:
          existing.clone_url ?? `https://github.com/${owner}/${name}.git`,
        created: false,
      };
    }

    if (getRes.status !== 404) {
      const errBody = await getRes.text();
      throw new Error(
        `GitHub GET repo failed (${getRes.status}): ${errBody.slice(0, 300)}`,
      );
    }

    const payload = JSON.stringify({
      name,
      description: description.slice(0, 300),
      private: this.config.isPrivate ?? true,
      auto_init: false,
    });

    const primaryUrl = this.config.isOrg
      ? `${this.apiBaseUrl}/orgs/${encodeURIComponent(owner)}/repos`
      : `${this.apiBaseUrl}/user/repos`;

    let createRes = await this.fetchImpl(primaryUrl, {
      method: "POST",
      headers: this.headers(),
      body: payload,
    });

    // If GITHUB_OWNER_IS_ORG wasn't set but token is org-scoped, retry against /orgs/{owner}/repos
    if (!createRes.ok && !this.config.isOrg && (createRes.status === 403 || createRes.status === 404)) {
      const orgRes = await this.fetchImpl(
        `${this.apiBaseUrl}/orgs/${encodeURIComponent(owner)}/repos`,
        {
          method: "POST",
          headers: this.headers(),
          body: payload,
        },
      );
      if (orgRes.ok) {
        createRes = orgRes;
      }
    }

    if (!createRes.ok) {
      const errBody = await createRes.text();
      throw new Error(
        `GitHub create repo failed (${createRes.status}): ${errBody.slice(0, 300)}`,
      );
    }

    const created = (await createRes.json()) as {
      html_url?: string;
      clone_url?: string;
    };
    return {
      owner,
      name,
      htmlUrl: created.html_url ?? `https://github.com/${owner}/${name}`,
      cloneUrl: created.clone_url ?? `https://github.com/${owner}/${name}.git`,
      created: true,
    };
  }

  async createIssue(
    productId: string,
    title: string,
    body: string,
  ): Promise<GitHubIssueInfo> {
    const name = this.getRepoName(productId);
    const owner = this.config.owner;

    const res = await this.fetchImpl(
      `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues`,
      {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({
          title: title.slice(0, 240),
          body: body.slice(0, 4000),
        }),
      },
    );

    if (!res.ok) {
      const errBody = await res.text();
      throw new Error(
        `GitHub create issue failed (${res.status}): ${errBody.slice(0, 300)}`,
      );
    }

    const data = (await res.json()) as { number: number; html_url: string };
    return { number: data.number, htmlUrl: data.html_url };
  }

  async closeIssue(
    productId: string,
    issueNumber: number,
    commitSha: string,
  ): Promise<void> {
    const name = this.getRepoName(productId);
    const owner = this.config.owner;
    const base = `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues/${issueNumber}`;

    await this.fetchImpl(`${base}/comments`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        body: `Implemented and verified in commit \`${commitSha}\`.`,
      }),
    });

    await this.fetchImpl(base, {
      method: "PATCH",
      headers: this.headers(),
      body: JSON.stringify({ state: "closed" }),
    });
  }

  /**
   * Opens a Pull Request from `head` into `base` (default `main`) and merges it
   * via the GitHub REST API, returning the PR number, URL, and merge commit SHA.
   * Returns `null` if the remote does not support/accept PR creation (e.g. initial
   * empty repository with no base branch yet), allowing safe fallback to pushing `main`.
   */
  async createAndMergePullRequest(
    productId: string,
    params: {
      head: string;
      base?: string;
      title: string;
      body: string;
    },
  ): Promise<GitHubPullRequestInfo | null> {
    const name = this.getRepoName(productId);
    const owner = this.config.owner;
    const base = params.base ?? "main";
    const pullsUrl = `${this.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls`;

    const createRes = await this.fetchImpl(pullsUrl, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        title: params.title.slice(0, 240),
        head: params.head,
        base,
        body: params.body.slice(0, 4000),
      }),
    });

    if (!createRes.ok) {
      return null;
    }

    const pr = (await createRes.json()) as { number: number; html_url: string };
    const mergeRes = await this.fetchImpl(`${pullsUrl}/${pr.number}/merge`, {
      method: "PUT",
      headers: this.headers(),
      body: JSON.stringify({
        commit_title: params.title.slice(0, 240),
        merge_method: "merge",
      }),
    });

    if (!mergeRes.ok) {
      return { number: pr.number, htmlUrl: pr.html_url };
    }

    const merged = (await mergeRes.json()) as { sha?: string };
    return {
      number: pr.number,
      htmlUrl: pr.html_url,
      mergeCommitSha: merged.sha,
    };
  }

  /**
   * Pushes `branch` of `localRepoPath` to `cloneUrl` using Git's `GIT_CONFIG_*`
   * environment variables (never stored in `.git/config` and never placed in
   * command-line arguments so secrets can never appear in error messages).
   */
  pushBranch(
    localRepoPath: string,
    cloneUrl: string,
    branch = "main",
  ): void {
    const basic = Buffer.from(
      `x-access-token:${this.config.token}`,
      "utf8",
    ).toString("base64");

    const env = {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.extraheader",
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
    };

    const runPush = (extraArgs: string[]) =>
      execFileSync(
        "git",
        ["push", ...extraArgs, cloneUrl, `HEAD:refs/heads/${branch}`],
        {
          cwd: localRepoPath,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          env,
        },
      );

    try {
      runPush([]);
    } catch (firstErr) {
      const msg = firstErr instanceof Error ? firstErr.message : String(firstErr);
      if (/non-fast-forward|fetch first|rejected/i.test(msg)) {
        try {
          runPush(["--force"]);
          return;
        } catch (retryErr) {
          const clean = (
            retryErr instanceof Error ? retryErr.message : String(retryErr)
          ).replace(/(?:basic\s+[A-Za-z0-9+/=]+|github_pat_[A-Za-z0-9_]+|ghp_[A-Za-z0-9]+)/gi, "[REDACTED]");
          throw new Error(`git push failed: ${clean.slice(0, 300)}`);
        }
      }
      const clean = msg.replace(
        /(?:basic\s+[A-Za-z0-9+/=]+|github_pat_[A-Za-z0-9_]+|ghp_[A-Za-z0-9]+)/gi,
        "[REDACTED]",
      );
      throw new Error(`git push failed: ${clean.slice(0, 300)}`);
    }
  }
}

