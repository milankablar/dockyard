import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  apps,
  auditEvents,
  type Clock,
  type DockyardDb,
  deployments,
  getPreviewHostname,
  type Logger,
  normalizeDeployGate,
} from "@dockyard/core";
import { and, eq } from "drizzle-orm";
import type { RealGitHubAdapter } from "../adapters/github.ts";
import { createNoopLogger, createSystemClock } from "./defaults.ts";
import type { DeployEngine, DeployResult } from "./deploy-machine.ts";

export interface GitHubSyncWorkspaceResolver {
  prepareCheckout(options: {
    slug: string;
    owner: string;
    repo: string;
    ref: string;
    commitSha: string;
  }): Promise<{ contextDir: string; commitSha: string }>;
}

export interface GitHubSyncFastGateRunner {
  runSecretScan(contextDir: string): Promise<{ passed: boolean; details?: string }>;
}

export interface GitHubSyncEngineOptions {
  db: DockyardDb;
  github: RealGitHubAdapter;
  deployEngine: DeployEngine;
  domain: string;
  getDomain?: () => Promise<string>;
  workspacesDir: string;
  clock?: Clock;
  logger?: Logger;
  workspaceResolver?: GitHubSyncWorkspaceResolver;
  fastGateRunner?: GitHubSyncFastGateRunner;
  webhookSecretProvider?: () => Promise<string | undefined>;
}

export interface WebhookHandleResult {
  handled: boolean;
  action: string;
  appSlug?: string;
  reason?: string;
  deployResult?: DeployResult;
}

export interface MakerPublishResult {
  ok: boolean;
  prNumber?: number;
  mergedSha?: string;
  deployResult?: DeployResult;
  reason?: string;
}

interface PushWebhookPayload {
  ref?: string;
  after?: string;
  deleted?: boolean;
  repository?: {
    name?: string;
    owner?: { login?: string; name?: string };
  };
}

interface PullRequestWebhookPayload {
  action?: string;
  number?: number;
  pull_request?: {
    number?: number;
    title?: string;
    merged?: boolean;
    merge_commit_sha?: string | null;
    head?: { ref?: string; sha?: string };
    base?: { ref?: string };
  };
  repository?: {
    name?: string;
    owner?: { login?: string; name?: string };
  };
}

interface CheckSuiteWebhookPayload {
  action?: string;
  check_suite?: {
    head_sha?: string;
    head_branch?: string;
    conclusion?: string | null;
  };
  repository?: {
    name?: string;
    owner?: { login?: string; name?: string };
  };
}

/**
 * Coordinates GitHub webhooks (`push`, `pull_request`, `check_suite`) and the
 * 2-minute fallback polling loop with strict protected-`main` enforcement:
 * - Direct unverified pushes to `main` are ALWAYS refused (`UNVERIFIED_MAIN_PUSH`)
 * - Maker Mode: `draft` branch auto-deploys `draft--<slug>.<domain>`; Publish opens/merges PR
 * - Pro Mode: open PRs auto-deploy `pr-<N>--<slug>.<domain>`; merged green PR deploys `main`
 */
export class GitHubSyncEngine {
  private readonly db: DockyardDb;
  private readonly github: RealGitHubAdapter;
  private readonly deployEngine: DeployEngine;
  private readonly domain: string;
  private readonly getDomainFn?: () => Promise<string>;
  private readonly workspacesDir: string;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly workspaceResolver: GitHubSyncWorkspaceResolver;
  private readonly fastGateRunner?: GitHubSyncFastGateRunner;
  private readonly webhookSecretProvider?: () => Promise<string | undefined>;

  constructor(options: GitHubSyncEngineOptions) {
    this.db = options.db;
    this.github = options.github;
    this.deployEngine = options.deployEngine;
    this.domain = options.domain;
    this.getDomainFn = options.getDomain;
    this.workspacesDir = options.workspacesDir;
    this.clock = options.clock ?? createSystemClock();
    this.logger = options.logger ?? createNoopLogger();
    this.fastGateRunner = options.fastGateRunner;
    this.webhookSecretProvider = options.webhookSecretProvider;

    this.workspaceResolver = options.workspaceResolver ?? {
      prepareCheckout: async ({ slug, owner, repo, ref, commitSha }) => {
        const targetDir = join(this.workspacesDir, slug);
        const cloned = await this.github.cloneOrFetchRepo({
          owner,
          repo,
          targetDir,
          ref,
          commitSha,
        });
        return { contextDir: cloned.dir, commitSha: cloned.commitSha || commitSha };
      },
    };
  }

  async verifyWebhook(rawBody: string, signatureHeader: string): Promise<boolean> {
    const secret = this.webhookSecretProvider ? await this.webhookSecretProvider() : undefined;
    if (!secret) {
      return false;
    }
    return this.github.verifyWebhookSignature(rawBody, signatureHeader, secret);
  }

  private async findAppByRepo(owner: string, repo: string) {
    const allApps = await this.db.query.apps.findMany();
    return allApps.find(
      (a) =>
        a.repoOwner.toLowerCase() === owner.toLowerCase() &&
        a.repoName.toLowerCase() === repo.toLowerCase(),
    );
  }

  private async postStatusSafe(options: {
    owner: string;
    repo: string;
    sha: string;
    state: "error" | "failure" | "pending" | "success";
    context: "dockyard/preview" | "dockyard/gate";
    description: string;
    targetUrl?: string;
  }): Promise<void> {
    try {
      await this.github.createCommitStatus(options);
    } catch (error) {
      this.logger.warn("Failed to post GitHub commit status", {
        context: options.context,
        sha: options.sha,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async handleWebhookEvent(eventName: string, payload: unknown): Promise<WebhookHandleResult> {
    switch (eventName) {
      case "push":
        return this.handlePushEvent(payload as PushWebhookPayload);
      case "pull_request":
        return this.handlePullRequestEvent(payload as PullRequestWebhookPayload);
      case "check_suite":
        return this.handleCheckSuiteEvent(payload as CheckSuiteWebhookPayload);
      default:
        return { handled: false, action: "ignored", reason: `Unhandled event "${eventName}"` };
    }
  }

  private async handlePushEvent(payload: PushWebhookPayload): Promise<WebhookHandleResult> {
    if (payload.deleted) {
      return { handled: false, action: "ignored", reason: "Branch deletion event" };
    }

    const owner = payload.repository?.owner?.login ?? payload.repository?.owner?.name;
    const repo = payload.repository?.name;
    const commitSha = payload.after;
    const ref = payload.ref;

    if (!owner || !repo || !commitSha || !ref || /^0+$/.test(commitSha)) {
      return { handled: false, action: "ignored", reason: "Incomplete push payload" };
    }

    const appRow = await this.findAppByRepo(owner, repo);
    if (!appRow) {
      return { handled: false, action: "ignored", reason: `Repo ${owner}/${repo} is not tracked` };
    }

    const branch = ref.replace(/^refs\/heads\//, "");

    // Fast Gate: pushing to `draft` auto-deploys draft--<slug>.<domain>
    if (branch === "draft" && normalizeDeployGate(appRow.workflowMode) === "fast") {
      return this.deployPreviewForBranch(appRow, {
        ref: "draft",
        commitSha,
        prNumber: null,
      });
    }

    // Default branch (`main`): strictly enforce verified PR merge everywhere!
    if (branch === appRow.defaultBranch) {
      return this.deployMainIfVerified(appRow, commitSha);
    }

    return {
      handled: false,
      action: "ignored",
      appSlug: appRow.slug,
      reason: `Branch "${branch}" is neither "${appRow.defaultBranch}" nor Maker "draft"`,
    };
  }

  private async handlePullRequestEvent(
    payload: PullRequestWebhookPayload,
  ): Promise<WebhookHandleResult> {
    const owner = payload.repository?.owner?.login ?? payload.repository?.owner?.name;
    const repo = payload.repository?.name;
    const pr = payload.pull_request;
    const action = payload.action;

    if (!owner || !repo || !pr || !action) {
      return { handled: false, action: "ignored", reason: "Incomplete pull_request payload" };
    }

    const appRow = await this.findAppByRepo(owner, repo);
    if (!appRow) {
      return { handled: false, action: "ignored", reason: `Repo ${owner}/${repo} is not tracked` };
    }

    const prNumber = pr.number ?? payload.number;
    const headSha = pr.head?.sha;
    const headRef = pr.head?.ref ?? `pr-${prNumber}`;
    const baseRef = pr.base?.ref ?? appRow.defaultBranch;

    if (!prNumber || !headSha) {
      return { handled: false, action: "ignored", reason: "Missing PR number or head SHA" };
    }

    // Pro Mode (or any PR targeting main): open/synchronize auto-deploys pr-<N>--<slug>.<domain>
    if (action === "opened" || action === "reopened" || action === "synchronize") {
      return this.deployPreviewForBranch(appRow, {
        ref: `pr-${prNumber}`,
        commitSha: headSha,
        prNumber,
        checkoutRef: headRef,
      });
    }

    if (action === "closed") {
      // Mark PR preview deployments as deleted so Janitor cleans them up
      await this.db
        .update(deployments)
        .set({ status: "deleted" })
        .where(
          and(
            eq(deployments.appId, appRow.id),
            eq(deployments.kind, "preview"),
            eq(deployments.prNumber, prNumber),
          ),
        );

      if (pr.merged && baseRef === appRow.defaultBranch) {
        const targetSha = pr.merge_commit_sha || headSha;
        return this.deployMainIfVerified(appRow, targetSha, {
          knownMergedPr: true,
          cachedHeadSha: headSha,
        });
      }

      return { handled: true, action: "pr_closed", appSlug: appRow.slug };
    }

    return { handled: false, action: "ignored", appSlug: appRow.slug };
  }

  private async handleCheckSuiteEvent(
    payload: CheckSuiteWebhookPayload,
  ): Promise<WebhookHandleResult> {
    if (payload.action !== "completed") {
      return { handled: false, action: "ignored" };
    }
    const owner = payload.repository?.owner?.login ?? payload.repository?.owner?.name;
    const repo = payload.repository?.name;
    const sha = payload.check_suite?.head_sha;
    const branch = payload.check_suite?.head_branch;
    const conclusion = payload.check_suite?.conclusion;

    if (!owner || !repo || !sha) {
      return { handled: false, action: "ignored" };
    }
    const appRow = await this.findAppByRepo(owner, repo);
    if (!appRow) {
      return { handled: false, action: "ignored" };
    }

    if (branch === appRow.defaultBranch && conclusion === "success" && appRow.liveSha !== sha) {
      return this.deployMainIfVerified(appRow, sha);
    }

    return {
      handled: true,
      action: "check_suite_observed",
      appSlug: appRow.slug,
      reason: `conclusion=${conclusion ?? "unknown"}`,
    };
  }

  private async deployPreviewForBranch(
    appRow: typeof apps.$inferSelect,
    opts: { ref: string; commitSha: string; prNumber: number | null; checkoutRef?: string },
  ): Promise<WebhookHandleResult> {
    await this.postStatusSafe({
      owner: appRow.repoOwner,
      repo: appRow.repoName,
      sha: opts.commitSha,
      state: "pending",
      context: "dockyard/preview",
      description: `Deploying preview for ${opts.ref}...`,
    });

    const checkout = await this.workspaceResolver.prepareCheckout({
      slug: appRow.slug,
      owner: appRow.repoOwner,
      repo: appRow.repoName,
      ref: opts.checkoutRef ?? opts.ref,
      commitSha: opts.commitSha,
    });

    const deployResult = await this.deployEngine.deployPreview({
      slug: appRow.slug,
      commitSha: checkout.commitSha,
      ref: opts.ref,
      prNumber: opts.prNumber,
      contextDir: checkout.contextDir,
    });

    const activeDomain = this.getDomainFn
      ? (await this.getDomainFn()).trim().toLowerCase()
      : this.domain;
    const previewHost = getPreviewHostname(
      {
        slug: appRow.slug,
        kind: typeof opts.prNumber === "number" ? "pr" : "draft",
        prNumber: opts.prNumber,
      },
      activeDomain,
    );
    const scheme = activeDomain === "localhost" ? "http" : "https";

    await this.postStatusSafe({
      owner: appRow.repoOwner,
      repo: appRow.repoName,
      sha: opts.commitSha,
      state: deployResult.ok ? "success" : "failure",
      context: "dockyard/preview",
      description: deployResult.ok
        ? `Preview live at ${previewHost}`
        : (deployResult.errorCard?.summary ?? "Preview deploy failed"),
      targetUrl: `${scheme}://${previewHost}`,
    });

    return {
      handled: true,
      action: "preview_deployed",
      appSlug: appRow.slug,
      deployResult,
    };
  }

  private async deployMainIfVerified(
    appRow: typeof apps.$inferSelect,
    commitSha: string,
    opts: { knownMergedPr?: boolean; cachedHeadSha?: string } = {},
  ): Promise<WebhookHandleResult> {
    const verification = await this.github.verifyPrMerge(
      appRow.repoOwner,
      appRow.repoName,
      commitSha,
    );

    const verified = verification.verified || Boolean(opts.knownMergedPr);
    if (!verified) {
      // Strictly refuse unverified direct pushes to main (even on GitHub Free private repos!)
      const nowIso = this.clock.nowIso();
      const deploymentId = `dep_${randomUUID().slice(0, 12)}`;
      const summary = `Refused unverified direct push ${commitSha.slice(0, 8)} to ${appRow.defaultBranch}; merge via PR or Maker Publish instead.`;

      await this.db.insert(deployments).values({
        id: deploymentId,
        appId: appRow.id,
        kind: "prod",
        ref: appRow.defaultBranch,
        commitSha,
        status: "failed",
        errorCode: "UNVERIFIED_MAIN_PUSH",
        errorSummary: summary,
        startedAt: nowIso,
        finishedAt: nowIso,
        createdAt: nowIso,
      });

      await this.db.insert(auditEvents).values({
        id: `aud_${randomUUID().slice(0, 12)}`,
        actor: "github-webhook",
        action: "deploy.blocked.unverified_main_push",
        target: appRow.slug,
        detailJson: JSON.stringify({
          commitSha,
          branch: appRow.defaultBranch,
          code: "UNVERIFIED_MAIN_PUSH",
        }),
        createdAt: nowIso,
      });

      await this.postStatusSafe({
        owner: appRow.repoOwner,
        repo: appRow.repoName,
        sha: commitSha,
        state: "failure",
        context: "dockyard/gate",
        description: "Blocked: direct unverified push to main (UNVERIFIED_MAIN_PUSH)",
      });

      return {
        handled: true,
        action: "blocked",
        appSlug: appRow.slug,
        reason: "UNVERIFIED_MAIN_PUSH",
      };
    }

    const checkout = await this.workspaceResolver.prepareCheckout({
      slug: appRow.slug,
      owner: appRow.repoOwner,
      repo: appRow.repoName,
      ref: appRow.defaultBranch,
      commitSha,
    });

    // If a PR preview already built the head SHA and the merge commit is fast-forward/same SHA,
    // DeployEngine automatically promotes the cached image without rebuilding.
    const deploySha =
      opts.cachedHeadSha && opts.cachedHeadSha === commitSha
        ? opts.cachedHeadSha
        : checkout.commitSha;

    const deployResult = await this.deployEngine.deployProd({
      slug: appRow.slug,
      commitSha: deploySha,
      ref: appRow.defaultBranch,
      contextDir: checkout.contextDir,
      verifiedPrMerge: true,
      ciChecksPassed: verification.ciChecksPassed,
    });

    await this.postStatusSafe({
      owner: appRow.repoOwner,
      repo: appRow.repoName,
      sha: commitSha,
      state: deployResult.ok ? "success" : "failure",
      context: "dockyard/gate",
      description: deployResult.ok
        ? `Production live (${deploySha.slice(0, 8)})`
        : (deployResult.errorCard?.summary ?? "Production deploy blocked or failed"),
    });

    return {
      handled: true,
      action: deployResult.ok ? "prod_deployed" : "prod_failed",
      appSlug: appRow.slug,
      deployResult,
    };
  }

  /**
   * Maker Mode Draft -> Publish flow:
   * 1. Checks out `draft` branch & runs Fast Gate (secret scan + preview build/healthcheck).
   * 2. Opens or reuses PR `draft -> main` and squash-merges it on GitHub.
   * 3. Deploys merged commit to production (reusing cached SHA image when identical).
   */
  async publishMakerDraft(slug: string): Promise<MakerPublishResult> {
    const appRow = await this.db.query.apps.findFirst({
      where: eq(apps.slug, slug),
    });
    if (!appRow) {
      throw new Error(`App "${slug}" not found`);
    }

    const draftCommit = await this.github.getCommit(appRow.repoOwner, appRow.repoName, "draft");
    const checkout = await this.workspaceResolver.prepareCheckout({
      slug: appRow.slug,
      owner: appRow.repoOwner,
      repo: appRow.repoName,
      ref: "draft",
      commitSha: draftCommit.sha,
    });

    // Fast Gate 1: Optional secret scan
    if (this.fastGateRunner) {
      const scan = await this.fastGateRunner.runSecretScan(checkout.contextDir);
      if (!scan.passed) {
        await this.postStatusSafe({
          owner: appRow.repoOwner,
          repo: appRow.repoName,
          sha: draftCommit.sha,
          state: "failure",
          context: "dockyard/gate",
          description: "Fast Gate failed: secret detected in draft",
        });
        return {
          ok: false,
          reason: scan.details ?? "Secret scan failed in Fast Gate",
        };
      }
    }

    // Fast Gate 2: Ensure draft builds cleanly & passes /healthz via preview deploy
    const previewCheck = await this.deployEngine.deployPreview({
      slug: appRow.slug,
      commitSha: draftCommit.sha,
      ref: "draft",
      contextDir: checkout.contextDir,
    });
    if (!previewCheck.ok) {
      await this.postStatusSafe({
        owner: appRow.repoOwner,
        repo: appRow.repoName,
        sha: draftCommit.sha,
        state: "failure",
        context: "dockyard/gate",
        description: previewCheck.errorCard?.summary ?? "Fast Gate preview healthcheck failed",
      });
      return {
        ok: false,
        deployResult: previewCheck,
        reason: previewCheck.errorCard?.summary ?? "Draft failed Fast Gate healthcheck",
      };
    }

    // Open or find existing PR from draft -> defaultBranch
    const existingPrs = await this.github.listPullRequests(appRow.repoOwner, appRow.repoName, {
      state: "open",
      head: `${appRow.repoOwner}:draft`,
      base: appRow.defaultBranch,
    });
    const pr =
      existingPrs[0] ??
      (await this.github.createPullRequest({
        owner: appRow.repoOwner,
        repo: appRow.repoName,
        title: `Publish ${appRow.slug} (${draftCommit.sha.slice(0, 8)})`,
        head: "draft",
        base: appRow.defaultBranch,
        body: "Automated Maker Mode Publish via Dockyard Fast Gate.",
      }));

    const mergeRes = await this.github.mergePullRequest({
      owner: appRow.repoOwner,
      repo: appRow.repoName,
      pullNumber: pr.number,
      mergeMethod: "squash",
      commitTitle: `Publish ${appRow.slug} (#${pr.number})`,
    });

    const mergedSha = mergeRes.sha || draftCommit.sha;

    // Deploy merged commit to prod (reuses cached image if SHA matches draftCommit.sha)
    const prodCheckout = await this.workspaceResolver.prepareCheckout({
      slug: appRow.slug,
      owner: appRow.repoOwner,
      repo: appRow.repoName,
      ref: appRow.defaultBranch,
      commitSha: mergedSha,
    });

    const deployResult = await this.deployEngine.deployProd({
      slug: appRow.slug,
      commitSha: mergedSha,
      ref: appRow.defaultBranch,
      contextDir: prodCheckout.contextDir,
      verifiedPrMerge: true,
      ciChecksPassed: true,
    });

    await this.postStatusSafe({
      owner: appRow.repoOwner,
      repo: appRow.repoName,
      sha: mergedSha,
      state: deployResult.ok ? "success" : "failure",
      context: "dockyard/gate",
      description: deployResult.ok
        ? `Published #${pr.number} to production`
        : (deployResult.errorCard?.summary ?? "Production publish failed"),
    });

    return {
      ok: deployResult.ok,
      prNumber: pr.number,
      mergedSha,
      deployResult,
      reason: deployResult.ok ? undefined : deployResult.errorCard?.summary,
    };
  }

  /**
   * 2-minute fallback polling loop catching missed webhooks across all tracked apps.
   */
  async pollAllApps(): Promise<Array<{ slug: string; action: string }>> {
    const allApps = await this.db.query.apps.findMany();
    const outcomes: Array<{ slug: string; action: string }> = [];

    for (const appRow of allApps) {
      if (!appRow.repoOwner || !appRow.repoName || appRow.repoOwner === "local") {
        continue;
      }

      try {
        // 1. Check main HEAD vs liveSha
        const mainCommit = await this.github.getCommit(
          appRow.repoOwner,
          appRow.repoName,
          appRow.defaultBranch,
        );
        if (mainCommit.sha && mainCommit.sha !== appRow.liveSha) {
          const res = await this.deployMainIfVerified(appRow, mainCommit.sha);
          outcomes.push({ slug: appRow.slug, action: res.action });
        }

        // 2. Proper gate: check open PRs
        if (normalizeDeployGate(appRow.workflowMode) === "proper") {
          const openPrs = await this.github.listPullRequests(appRow.repoOwner, appRow.repoName, {
            state: "open",
            base: appRow.defaultBranch,
          });
          for (const pr of openPrs) {
            const existing = await this.db.query.deployments.findFirst({
              where: and(
                eq(deployments.appId, appRow.id),
                eq(deployments.kind, "preview"),
                eq(deployments.prNumber, pr.number),
                eq(deployments.commitSha, pr.headSha),
              ),
            });
            if (!existing) {
              const res = await this.deployPreviewForBranch(appRow, {
                ref: `pr-${pr.number}`,
                commitSha: pr.headSha,
                prNumber: pr.number,
                checkoutRef: pr.headRef,
              });
              outcomes.push({ slug: appRow.slug, action: res.action });
            }
          }
        }
      } catch (error) {
        this.logger.warn("GitHub fallback poll failed for app", {
          slug: appRow.slug,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return outcomes;
  }
}
