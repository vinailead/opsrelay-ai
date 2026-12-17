import { ResilientHttpClient } from "../core/http.js";

export interface GitHubRepoSummary {
  ok: boolean;
  repo: string;
  description?: string;
  stars?: number;
  openIssuesCount?: number;
  defaultBranch?: string;
  archived?: boolean;
  pushedAt?: string;
  latestRelease?: {
    tagName: string;
    name: string;
    publishedAt: string;
    url: string;
  } | null;
  url?: string;
  latencyMs: number;
  cached: boolean;
  error?: string;
}

export interface GitHubIssueSearchResult {
  ok: boolean;
  repo: string;
  query: string;
  totalCount: number;
  issues: Array<{
    number: number;
    title: string;
    state: string;
    labels: string[];
    comments: number;
    updatedAt: string;
    url: string;
  }>;
  latencyMs: number;
  cached: boolean;
  error?: string;
}

export interface GitHubCreateIssueResult {
  ok: boolean;
  dryRun: boolean;
  repo: string;
  issueNumber?: number;
  url?: string;
  title: string;
  note: string;
  latencyMs: number;
  error?: string;
}

export class GitHubClient {
  public static readonly PROVIDER = "github";

  constructor(
    private readonly http: ResilientHttpClient,
    private readonly token?: string
  ) {
    this.http.registerProvider(GitHubClient.PROVIDER);
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    };
    if (this.token) {
      h.Authorization = `Bearer ${this.token}`;
    }
    return h;
  }

  private isValidRepo(repo: string): boolean {
    return /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repo.trim());
  }

  async getRepositoryOverview(repo: string): Promise<GitHubRepoSummary> {
    const clean = repo.trim();
    if (!this.isValidRepo(clean)) {
      return {
        ok: false,
        repo: clean,
        latencyMs: 0,
        cached: false,
        error: 'Invalid repo format. Expected "owner/repo".',
      };
    }

    const [repoRes, relRes] = await Promise.all([
      this.http.requestJson<{
        full_name?: string;
        description?: string;
        stargazers_count?: number;
        open_issues_count?: number;
        default_branch?: string;
        archived?: boolean;
        pushed_at?: string;
        html_url?: string;
      }>({
        provider: GitHubClient.PROVIDER,
        url: `https://api.github.com/repos/${clean}`,
        headers: this.headers(),
        cacheTtlMs: 120_000,
      }),
      this.http.requestJson<{
        tag_name?: string;
        name?: string;
        published_at?: string;
        html_url?: string;
      }>({
        provider: GitHubClient.PROVIDER,
        url: `https://api.github.com/repos/${clean}/releases/latest`,
        headers: this.headers(),
        cacheTtlMs: 120_000,
        maxRetries: 0,
      }),
    ]);

    if (!repoRes.ok || !repoRes.data) {
      return {
        ok: false,
        repo: clean,
        latencyMs: repoRes.latencyMs,
        cached: repoRes.cached,
        error: repoRes.error,
      };
    }

    return {
      ok: true,
      repo: repoRes.data.full_name || clean,
      description: repoRes.data.description ?? "",
      stars: repoRes.data.stargazers_count ?? 0,
      openIssuesCount: repoRes.data.open_issues_count ?? 0,
      defaultBranch: repoRes.data.default_branch ?? "main",
      archived: Boolean(repoRes.data.archived),
      pushedAt: repoRes.data.pushed_at,
      url: repoRes.data.html_url,
      latestRelease:
        relRes.ok && relRes.data?.tag_name
          ? {
              tagName: relRes.data.tag_name,
              name: relRes.data.name || relRes.data.tag_name,
              publishedAt: relRes.data.published_at || "",
              url: relRes.data.html_url || "",
            }
          : null,
      latencyMs: repoRes.latencyMs + relRes.latencyMs,
      cached: repoRes.cached && relRes.cached,
    };
  }

  async searchIssues(
    repo: string,
    query: string,
    state: "open" | "closed" | "all" = "open"
  ): Promise<GitHubIssueSearchResult> {
    const clean = repo.trim();
    if (!this.isValidRepo(clean)) {
      return {
        ok: false,
        repo: clean,
        query,
        totalCount: 0,
        issues: [],
        latencyMs: 0,
        cached: false,
        error: 'Invalid repo format. Expected "owner/repo".',
      };
    }

    const qualifiers = [`repo:${clean}`, "is:issue"];
    if (state !== "all") qualifiers.push(`is:${state}`);
    if (query.trim()) qualifiers.push(query.trim());
    const encoded = encodeURIComponent(qualifiers.join(" "));

    const res = await this.http.requestJson<{
      total_count?: number;
      items?: Array<{
        number: number;
        title: string;
        state: string;
        labels?: Array<{ name?: string }>;
        comments?: number;
        updated_at?: string;
        html_url: string;
      }>;
    }>({
      provider: GitHubClient.PROVIDER,
      url: `https://api.github.com/search/issues?q=${encoded}&per_page=5&sort=updated&order=desc`,
      headers: this.headers(),
      cacheTtlMs: 60_000,
    });

    if (!res.ok || !res.data) {
      return {
        ok: false,
        repo: clean,
        query,
        totalCount: 0,
        issues: [],
        latencyMs: res.latencyMs,
        cached: res.cached,
        error: res.error,
      };
    }

    return {
      ok: true,
      repo: clean,
      query,
      totalCount: res.data.total_count ?? 0,
      issues: (res.data.items ?? []).map((item) => ({
        number: item.number,
        title: item.title,
        state: item.state,
        labels: (item.labels ?? []).map((l) => l.name || "").filter(Boolean),
        comments: item.comments ?? 0,
        updatedAt: item.updated_at || "",
        url: item.html_url,
      })),
      latencyMs: res.latencyMs,
      cached: res.cached,
    };
  }

  async createTriageIssue(input: {
    repo: string;
    title: string;
    body: string;
    labels?: string[];
    confirmWrite?: boolean;
  }): Promise<GitHubCreateIssueResult> {
    const clean = input.repo.trim();
    if (!this.isValidRepo(clean)) {
      return {
        ok: false,
        dryRun: true,
        repo: clean,
        title: input.title,
        note: 'Invalid repo format. Expected "owner/repo".',
        latencyMs: 0,
        error: "Invalid repo",
      };
    }

    // Safety guardrail: only perform mutating write if GITHUB_TOKEN is configured AND confirmWrite=true
    if (!this.token || !input.confirmWrite) {
      return {
        ok: true,
        dryRun: true,
        repo: clean,
        title: input.title,
        note: !this.token
          ? "Dry-run draft created (set GITHUB_TOKEN in .env to allow live GitHub issue creation)."
          : "Dry-run draft created (pass confirmWrite: true after operator approval to create live issue).",
        latencyMs: 0,
      };
    }

    const res = await this.http.requestJson<{ number?: number; html_url?: string }>({
      provider: GitHubClient.PROVIDER,
      url: `https://api.github.com/repos/${clean}/issues`,
      method: "POST",
      headers: {
        ...this.headers(),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        title: input.title,
        body: input.body,
        labels: input.labels ?? ["triage", "opsrelay-ai"],
      }),
      maxRetries: 1,
    });

    if (!res.ok || !res.data) {
      return {
        ok: false,
        dryRun: false,
        repo: clean,
        title: input.title,
        note: "Failed to create GitHub issue.",
        latencyMs: res.latencyMs,
        error: res.error,
      };
    }

    return {
      ok: true,
      dryRun: false,
      repo: clean,
      issueNumber: res.data.number,
      url: res.data.html_url,
      title: input.title,
      note: `Created GitHub issue #${res.data.number}`,
      latencyMs: res.latencyMs,
    };
  }
}
