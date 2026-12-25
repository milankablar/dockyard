import crypto from "node:crypto";
import { Octokit } from "octokit";
import type { GitHubPulse } from "./types.ts";

export function parseRepoFullName(repo: string): { owner: string; name: string } {
  const parts = repo.trim().split("/");
  const owner = parts[0] ?? "";
  const name = parts[1] ?? "";
  if (parts.length !== 2 || !owner || !name) {
    throw new Error(`Invalid repository format "${repo}" (expected owner/repo)`);
  }
  return { owner, name };
}

export function verifyWebhookSignature(
  rawBody: string,
  signatureHeader: string | undefined,
  secret: string,
): boolean {
  if (!signatureHeader || !secret || !/^sha256=[0-9a-f]{64}$/.test(signatureHeader)) {
    return false;
  }
  const expected = `sha256=${crypto.createHmac("sha256", secret).update(rawBody).digest("hex")}`;
  if (expected.length !== signatureHeader.length) return false;
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signatureHeader));
}

export class GitHubClient {
  private client(token: string): Octokit {
    return new Octokit({ auth: token, request: { timeout: 15000 } });
  }

  async verifyToken(token: string): Promise<{ login: string }> {
    const octokit = this.client(token);
    const { data } = await octokit.rest.users.getAuthenticated();
    return { login: data.login };
  }

  async listRepos(
    token: string,
  ): Promise<Array<{ fullName: string; defaultBranch: string; private: boolean; url: string }>> {
    const octokit = this.client(token);
    const { data } = await octokit.rest.repos.listForAuthenticatedUser({
      sort: "updated",
      per_page: 50,
    });
    return data.map((r) => ({
      fullName: r.full_name,
      defaultBranch: r.default_branch,
      private: r.private,
      url: r.html_url,
    }));
  }

  async getRepoPulse(token: string, repo: string): Promise<GitHubPulse> {
    const { owner, name } = parseRepoFullName(repo);
    const octokit = this.client(token);

    try {
      const [issuesRes, prsRes] = await Promise.all([
        octokit.rest.issues.listForRepo({ owner, repo: name, state: "open", per_page: 40 }),
        octokit.rest.pulls.list({ owner, repo: name, state: "open", per_page: 10 }),
      ]);

      const pureIssues = issuesRes.data.filter((i) => !i.pull_request);
      let working = 0;
      let needsInput = 0;
      let prOpen = 0;
      let feedback = 0;

      for (const issue of pureIssues) {
        const names = issue.labels
          .map((l) => (typeof l === "string" ? l : (l.name ?? "")).toLowerCase())
          .filter(Boolean);
        if (names.includes("working")) working++;
        if (names.includes("needs-input")) needsInput++;
        if (names.includes("pr-open")) prOpen++;
        if (names.includes("feedback")) feedback++;
      }

      const openPrs = await Promise.all(
        prsRes.data.slice(0, 5).map(async (pr) => {
          let checks: "passing" | "failing" | "pending" | "unknown" = "unknown";
          try {
            const runs = await octokit.rest.checks.listForRef({
              owner,
              repo: name,
              ref: pr.head.sha,
              per_page: 20,
            });
            const list = runs.data.check_runs;
            if (list.length > 0) {
              if (list.some((r) => r.conclusion === "failure" || r.conclusion === "timed_out")) {
                checks = "failing";
              } else if (list.some((r) => r.status !== "completed")) {
                checks = "pending";
              } else {
                checks = "passing";
              }
            }
          } catch {
            checks = "unknown";
          }
          return {
            number: pr.number,
            title: pr.title,
            url: pr.html_url,
            branch: pr.head.ref,
            draft: Boolean(pr.draft),
            checks,
          };
        }),
      );

      return {
        repo,
        openIssues: pureIssues.length,
        working,
        needsInput,
        prOpen,
        feedback,
        openPrs,
        recentIssues: pureIssues.slice(0, 8).map((i) => ({
          number: i.number,
          title: i.title,
          url: i.html_url,
          labels: i.labels.map((l) => (typeof l === "string" ? l : (l.name ?? ""))).filter(Boolean),
        })),
      };
    } catch (err) {
      return {
        repo,
        openIssues: 0,
        working: 0,
        needsInput: 0,
        prOpen: 0,
        feedback: 0,
        openPrs: [],
        recentIssues: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async createIssue(
    token: string,
    opts: { repo: string; title: string; body: string; labels: string[] },
  ): Promise<{ number: number; url: string }> {
    const { owner, name } = parseRepoFullName(opts.repo);
    const octokit = this.client(token);
    const { data } = await octokit.rest.issues.create({
      owner,
      repo: name,
      title: opts.title,
      body: opts.body,
      labels: opts.labels,
    });
    return { number: data.number, url: data.html_url };
  }

  async ensureWebhook(
    token: string,
    repo: string,
    webhookUrl: string,
    secret: string,
  ): Promise<{ created: boolean; id: number }> {
    const { owner, name } = parseRepoFullName(repo);
    const octokit = this.client(token);
    const { data: hooks } = await octokit.rest.repos.listWebhooks({
      owner,
      repo: name,
      per_page: 100,
    });
    const existing = hooks.find((h) => h.config?.url === webhookUrl);
    if (existing) return { created: false, id: existing.id };
    const { data: created } = await octokit.rest.repos.createWebhook({
      owner,
      repo: name,
      active: true,
      events: ["push", "pull_request"],
      config: { url: webhookUrl, content_type: "json", secret },
    });
    return { created: true, id: created.id };
  }
}
