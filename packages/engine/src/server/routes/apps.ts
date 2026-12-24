import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  AppAccessLevelSchema,
  type AppAccessSpec,
  AppSlugSchema,
  type AppYaml,
  appGroupAccess,
  apps,
  backups,
  DeployGateSchema,
  deployments,
  ENV_VAR_NAME_REGEX,
  evaluatePrePublicGate,
  HostnameSchema,
  metricsHourly,
  normalizeDeployGate,
  parseAppYaml,
  pentestFindings,
  pentestRuns,
} from "@dockyard/core";
import { and, desc, eq, gte } from "drizzle-orm";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import { getPreviewNetworkName, getProdNetworkName } from "../../runtime/deploy-machine.ts";
import { getSystemConfig } from "../auth.ts";
import {
  createStarterWorkspace,
  isPathInsideDir,
  parseJsonOrNull,
  type ServerContext,
  zJson,
} from "../context.ts";

const CreateAppSchema = z.object({
  source: z.enum(["starter", "existing"]).default("starter"),
  slug: AppSlugSchema,
  repoOwner: z.string().trim().min(1).optional(),
  repoName: z.string().trim().min(1).optional(),
  defaultBranch: z.string().trim().min(1).optional(),
  deployGate: DeployGateSchema.optional(),
  workflowMode: DeployGateSchema.optional(),
  db: z.enum(["none", "sqlite"]).default("none"),
  templateId: z.enum(["web", "app"]).optional(),
  archetype: z.enum(["game", "tool", "website", "custom"]).optional(),
  visibility: z.enum(["private", "gated"]).optional(),
  createGitHubRepo: z.boolean().default(false),
  deployNow: z.boolean().default(false),
});

const UpdateAppSchema = z.object({
  deployGate: DeployGateSchema.optional(),
  workflowMode: DeployGateSchema.optional(),
  customDomain: HostnameSchema.nullable().optional(),
  visibility: AppAccessLevelSchema.optional(),
  publicPaths: z.array(z.string().trim().min(1)).optional(),
  protectedPaths: z.array(z.string().trim().min(1)).optional(),
});

const TriggerDeploySchema = z.object({
  target: z.enum(["prod", "preview"]).optional(),
  kind: z.enum(["prod", "preview"]).optional(),
  branch: z.string().trim().min(1).optional(),
  promote: z.boolean().optional(),
  commitSha: z.string().trim().min(1).optional(),
  ref: z.string().trim().min(1).optional(),
  prNumber: z.number().int().positive().nullable().optional(),
  contextDir: z.string().trim().min(1).optional(),
  verifiedPrMerge: z.boolean().optional(),
  ciChecksPassed: z.boolean().optional(),
  exposureApproved: z.boolean().optional(),
});

const RollbackSchema = z.object({
  backupId: z.string().trim().min(1).optional(),
});

const SetEnvSchema = z.object({
  value: z.string(),
  redeploy: z.boolean().optional(),
});

const BindGroupsSchema = z.object({
  groupIds: z.array(z.string().trim().min(1)),
});

const TriggerPentestSchema = z.object({
  commitSha: z.string().trim().min(1).optional(),
  imageTag: z.string().trim().min(1).optional(),
  trigger: z.string().trim().min(1).default("manual"),
});

const SuppressFindingSchema = z.object({
  reason: z.string().trim().min(1).max(500),
});

function serializeAppRow(row: typeof apps.$inferSelect) {
  return {
    ...row,
    deployGate: normalizeDeployGate(row.workflowMode),
  };
}

export function createAppsRoutes(ctx: ServerContext) {
  const { deps, clock, workspacesDir, pentestOrchestrator } = ctx;

  return (
    new Hono()
      .get("/", async (c) => {
        const auth = await ctx.requireAuth(c.req.raw.headers, "feedback");
        if (!auth.ok) {
          return c.json({ error: auth.error }, auth.status);
        }

        const sysCfg = await getSystemConfig(deps.db);
        const allApps = await deps.db.query.apps.findMany({ orderBy: [desc(apps.updatedAt)] });
        const since24h = new Date(clock.now().getTime() - 24 * 60 * 60 * 1000).toISOString();

        const enriched = await Promise.all(
          allApps.map(async (appRow) => {
            const [latestDeployment, recentMetrics, openFindings] = await Promise.all([
              deps.db.query.deployments.findFirst({
                where: eq(deployments.appId, appRow.id),
                orderBy: [desc(deployments.createdAt)],
              }),
              deps.db.query.metricsHourly.findMany({
                where: and(
                  eq(metricsHourly.appId, appRow.id),
                  gte(metricsHourly.bucketHour, since24h),
                ),
              }),
              deps.db.query.pentestFindings.findMany({
                where: and(
                  eq(pentestFindings.appId, appRow.id),
                  eq(pentestFindings.status, "open"),
                ),
              }),
            ]);

            const requests24h = recentMetrics.reduce((sum, m) => sum + m.requests, 0);
            const errors5xx24h = recentMetrics.reduce((sum, m) => sum + m.status5xx, 0);
            const maxP95Ms = recentMetrics.reduce((max, m) => Math.max(max, m.p95Ms), 0);
            const uptimeChecks = recentMetrics.reduce((sum, m) => sum + m.uptimeChecks, 0);
            const uptimeOk = recentMetrics.reduce((sum, m) => sum + m.uptimeOk, 0);

            const parsedYaml = parseJsonOrNull<AppYaml>(appRow.appYamlJson);
            const primaryHost = `${appRow.slug}.${sysCfg.domain}`;
            const scheme = sysCfg.mode === "local" ? "http" : "https";
            const domains = [primaryHost, ...(appRow.customDomain ? [appRow.customDomain] : [])];

            return {
              id: appRow.id,
              slug: appRow.slug,
              repoOwner: appRow.repoOwner,
              repoName: appRow.repoName,
              defaultBranch: appRow.defaultBranch,
              visibility: appRow.visibility,
              deployGate: normalizeDeployGate(appRow.workflowMode),
              customDomain: appRow.customDomain,
              status: appRow.status,
              liveSha: appRow.liveSha,
              prevSha: appRow.prevSha,
              lastDeployedAt: appRow.lastDeployedAt,
              pendingExposure: parseJsonOrNull<AppAccessSpec>(appRow.pendingExposureJson),
              latestDeployment: latestDeployment ?? null,
              metrics24h: {
                requests: requests24h,
                status5xx: errors5xx24h,
                p95Ms: Number(maxP95Ms.toFixed(1)),
                uptimePercent:
                  uptimeChecks > 0 ? Number(((uptimeOk / uptimeChecks) * 100).toFixed(2)) : 100,
              },
              openPentestCount: openFindings.length,
              // `ship` Chrome MV3 overlay compatibility fields
              fullName: `${appRow.repoOwner}/${appRow.repoName}`,
              owner: appRow.repoOwner,
              name: appRow.slug,
              description: null,
              topics: ["dockyard"],
              isCoolify: true,
              exposure: appRow.visibility === "public" ? "public" : "private",
              db: parsedYaml?.runtime.db ?? "none",
              domain: primaryHost,
              appUrl: `${scheme}://${primaryHost}`,
              domains,
              healthcheck: parsedYaml?.runtime.healthcheck ?? "/healthz",
              pushedAt: appRow.updatedAt,
              htmlUrl: `https://github.com/${appRow.repoOwner}/${appRow.repoName}`,
            };
          }),
        );

        const scope = c.req.query("scope") === "all" ? "all" : "coolify";
        return c.json(
          {
            fetchedAt: clock.nowIso(),
            scope,
            apps: enriched,
            warnings: [],
          },
          200,
        );
      })
      .post("/", zJson(CreateAppSchema), async (c) => {
        const auth = await ctx.requireAuth(c.req.raw.headers, "hq");
        if (!auth.ok) {
          return c.json({ error: auth.error }, auth.status);
        }

        const body = c.req.valid("json");
        const existing = await deps.db.query.apps.findFirst({ where: eq(apps.slug, body.slug) });
        if (existing) {
          return c.json({ error: `App with slug "${body.slug}" already exists` }, 409);
        }

        const sysCfg = await getSystemConfig(deps.db);
        const deployGate = body.deployGate ?? body.workflowMode ?? sysCfg.defaultDeployGate;
        const nowIso = clock.nowIso();
        const appId = `app_${randomUUID().slice(0, 12)}`;

        // Existing repository import branch (unified into POST /api/apps)
        if (body.source === "existing") {
          if (!body.repoOwner || !body.repoName) {
            return c.json(
              { error: 'Connecting an existing repository requires "repoOwner" and "repoName"' },
              400,
            );
          }

          let defaultBranch = body.defaultBranch ?? "main";
          let appYaml: AppYaml | null = null;

          if (deps.github) {
            const repoInfo = await deps.github.getRepo(body.repoOwner, body.repoName);
            defaultBranch = body.defaultBranch ?? repoInfo.defaultBranch;
            const yamlText = await deps.github.getFileContent(
              body.repoOwner,
              body.repoName,
              "app.yaml",
              defaultBranch,
            );
            if (yamlText) {
              appYaml = parseAppYaml(yamlText);
            }
          }

          const baselineAccess: AppAccessSpec = {
            default: "private",
            public_paths: [],
            protected_paths: appYaml?.access.protected_paths ?? [],
          };

          await deps.db.insert(apps).values({
            id: appId,
            slug: body.slug,
            repoOwner: body.repoOwner,
            repoName: body.repoName,
            defaultBranch,
            visibility: "private",
            workflowMode: deployGate,
            status: "pending",
            appYamlJson: appYaml ? JSON.stringify(appYaml) : null,
            approvedExposureJson: JSON.stringify(baselineAccess),
            pendingExposureJson:
              appYaml && appYaml.access.default !== "private"
                ? JSON.stringify(appYaml.access)
                : null,
            createdAt: nowIso,
            updatedAt: nowIso,
          });

          await ctx.recordAudit(auth.principal.email, "app.connected", body.slug, {
            repo: `${body.repoOwner}/${body.repoName}`,
            deployGate,
          });

          const created = await deps.db.query.apps.findFirst({ where: eq(apps.id, appId) });
          return c.json(
            { ok: true, app: created ? serializeAppRow(created) : null, deployResult: null },
            201,
          );
        }

        // Starter branch
        let repoOwner = body.repoOwner ?? "local";
        let repoName = body.repoName ?? body.slug;
        const defaultBranch = body.defaultBranch ?? "main";

        const workspaceDir = join(workspacesDir, body.slug);
        createStarterWorkspace(workspaceDir, body.slug, body.db, {
          templateId: body.templateId,
          archetype: body.archetype,
          visibility: body.visibility,
          startersDir: deps.startersDir,
          guidesDir: deps.guidesDir,
        });

        let pushedCommitSha: string | null = null;
        if (body.createGitHubRepo && deps.github) {
          const createdRepo = await deps.github.createRepo({
            name: repoName,
            isPrivate: true,
            autoInit: false,
          });
          repoOwner = createdRepo.owner;
          repoName = createdRepo.name;
          const pushed = await deps.github.pushDirectoryToRepo({
            owner: repoOwner,
            repo: repoName,
            branch: defaultBranch,
            sourceDir: workspaceDir,
            commitMessage: "init: scaffold Dockyard starter",
          });
          pushedCommitSha = pushed.commitSha;
          await deps.github.ensureBranchProtection(repoOwner, repoName, defaultBranch);
        }

        const starterYaml = parseAppYaml(readFileSync(join(workspaceDir, "app.yaml"), "utf8"));
        const initialVisibility = body.visibility ?? "private";

        await deps.db.insert(apps).values({
          id: appId,
          slug: body.slug,
          repoOwner,
          repoName,
          defaultBranch,
          visibility: initialVisibility,
          workflowMode: deployGate,
          status: "pending",
          appYamlJson: JSON.stringify({
            ...starterYaml,
            access: { ...starterYaml.access, default: initialVisibility },
          }),
          approvedExposureJson: JSON.stringify({
            ...starterYaml.access,
            default: initialVisibility,
          }),
          createdAt: nowIso,
          updatedAt: nowIso,
        });

        await ctx.recordAudit(auth.principal.email, "app.created", body.slug, {
          repoOwner,
          repoName,
          db: body.db,
          deployGate,
        });

        let deployResult = null;
        if (body.deployNow) {
          deployResult = await deps.deployEngine.deployProd({
            slug: body.slug,
            commitSha: pushedCommitSha || `init${randomBytes(6).toString("hex")}`,
            contextDir: workspaceDir,
            verifiedPrMerge: true,
            ciChecksPassed: true,
            exposureApproved: true,
          });
        }

        const created = await deps.db.query.apps.findFirst({ where: eq(apps.id, appId) });
        return c.json(
          { ok: true, app: created ? serializeAppRow(created) : null, deployResult },
          201,
        );
      })
      .get("/:slug", async (c) => {
        const auth = await ctx.requireAuth(c.req.raw.headers, "hq");
        if (!auth.ok) {
          return c.json({ error: auth.error }, auth.status);
        }
        const slug = c.req.param("slug");
        const appRow = await deps.db.query.apps.findFirst({ where: eq(apps.slug, slug) });
        if (!appRow) {
          return c.json({ error: `App "${slug}" not found` }, 404);
        }

        const since24h = new Date(clock.now().getTime() - 24 * 60 * 60 * 1000).toISOString();
        const [sysCfg, appDeps, envKeys, runs, findings, appBackups, bindings, recentMetrics] =
          await Promise.all([
            getSystemConfig(deps.db),
            deps.db.query.deployments.findMany({
              where: eq(deployments.appId, appRow.id),
              orderBy: [desc(deployments.createdAt)],
            }),
            deps.vault.listAppSecretKeys(slug),
            deps.db.query.pentestRuns.findMany({
              where: eq(pentestRuns.appId, appRow.id),
              orderBy: [desc(pentestRuns.createdAt)],
            }),
            deps.db.query.pentestFindings.findMany({
              where: eq(pentestFindings.appId, appRow.id),
            }),
            deps.db.query.backups.findMany({
              where: eq(backups.appId, appRow.id),
              orderBy: [desc(backups.createdAt)],
            }),
            deps.db.query.appGroupAccess.findMany({
              where: eq(appGroupAccess.appId, appRow.id),
            }),
            deps.db.query.metricsHourly.findMany({
              where: and(
                eq(metricsHourly.appId, appRow.id),
                gte(metricsHourly.bucketHour, since24h),
              ),
            }),
          ]);

        const requests24h = recentMetrics.reduce((sum, m) => sum + m.requests, 0);
        const status5xx24h = recentMetrics.reduce((sum, m) => sum + m.status5xx, 0);
        const p95Ms24h = recentMetrics.reduce((max, m) => Math.max(max, m.p95Ms), 0);
        const uptimeChecks = recentMetrics.reduce((sum, m) => sum + m.uptimeChecks, 0);
        const uptimeOk = recentMetrics.reduce((sum, m) => sum + m.uptimeOk, 0);

        const scheme = sysCfg.mode === "local" ? "http" : "https";
        const primaryUrl = `${scheme}://${appRow.slug}.${sysCfg.domain}`;

        return c.json(
          {
            app: serializeAppRow(appRow),
            mode: sysCfg.mode,
            domain: sysCfg.domain,
            primaryUrl,
            pentestLlmEnabled: Boolean(
              sysCfg.pentestLlmConfig.enabled &&
                sysCfg.pentestLlmConfig.baseUrl &&
                sysCfg.pentestLlmConfig.model,
            ),
            pentestLlmModel: sysCfg.pentestLlmConfig.model ?? null,
            appYaml: parseJsonOrNull<AppYaml>(appRow.appYamlJson),
            approvedExposure: parseJsonOrNull<AppAccessSpec>(appRow.approvedExposureJson),
            pendingExposure: parseJsonOrNull<AppAccessSpec>(appRow.pendingExposureJson),
            deployments: appDeps,
            envKeys,
            pentestRuns: runs,
            pentestFindings: findings,
            backups: appBackups,
            groupIds: bindings.map((b) => b.groupId),
            metrics24h: {
              requests: requests24h,
              status5xx: status5xx24h,
              errorRatePercent:
                requests24h > 0 ? Number(((status5xx24h / requests24h) * 100).toFixed(2)) : 0,
              p95Ms: Number(p95Ms24h.toFixed(1)),
              uptimePercent:
                uptimeChecks > 0 ? Number(((uptimeOk / uptimeChecks) * 100).toFixed(2)) : 100,
            },
          },
          200,
        );
      })
      .patch("/:slug", zJson(UpdateAppSchema), async (c) => {
        const auth = await ctx.requireAuth(c.req.raw.headers, "hq");
        if (!auth.ok) {
          return c.json({ error: auth.error }, auth.status);
        }
        const slug = c.req.param("slug");
        const appRow = await deps.db.query.apps.findFirst({ where: eq(apps.slug, slug) });
        if (!appRow) {
          return c.json({ error: `App "${slug}" not found` }, 404);
        }

        const body = c.req.valid("json");
        const currentYaml = parseJsonOrNull<AppYaml>(appRow.appYamlJson);
        const nextVisibility = body.visibility ?? appRow.visibility;
        const nextPublicPaths = body.publicPaths ?? currentYaml?.access.public_paths ?? [];
        const nextProtectedPaths = body.protectedPaths ?? currentYaml?.access.protected_paths ?? [];

        const isExposingPublic =
          (body.visibility === "public" && appRow.visibility !== "public") ||
          (body.publicPaths !== undefined && body.publicPaths.length > 0);

        if (isExposingPublic) {
          const latestRun = await deps.db.query.pentestRuns.findFirst({
            where: eq(pentestRuns.appId, appRow.id),
            orderBy: [desc(pentestRuns.createdAt)],
          });
          const allFindings = await deps.db.query.pentestFindings.findMany({
            where: eq(pentestFindings.appId, appRow.id),
          });
          const gate = evaluatePrePublicGate({
            targetVisibility: nextVisibility,
            targetPublicPaths: nextPublicPaths,
            targetCommitSha: appRow.liveSha ?? undefined,
            latestPentestRun: latestRun
              ? {
                  status: latestRun.status as "pending" | "running" | "passed" | "failed" | "error",
                  commitSha: latestRun.commitSha,
                }
              : null,
            openFindings: allFindings.map((f) => ({
              severity: f.severity,
              status: f.status,
              title: f.title,
            })),
          });

          if (!gate.allowed) {
            return c.json(
              {
                error: "Pre-Public Pentest Gate blocked public exposure",
                code: "PRE_PUBLIC_PENTEST_GATE_BLOCKED",
                blockers: gate.blockers,
              },
              412,
            );
          }
        }

        const nextAccess: AppAccessSpec = {
          default: nextVisibility,
          public_paths: nextPublicPaths,
          protected_paths: nextProtectedPaths,
        };

        const nextAppYaml: AppYaml | null = currentYaml
          ? { ...currentYaml, access: nextAccess }
          : null;

        const nextGate =
          body.deployGate ?? body.workflowMode ?? normalizeDeployGate(appRow.workflowMode);

        await deps.db
          .update(apps)
          .set({
            workflowMode: nextGate,
            customDomain: body.customDomain !== undefined ? body.customDomain : appRow.customDomain,
            visibility: nextVisibility,
            appYamlJson: nextAppYaml ? JSON.stringify(nextAppYaml) : appRow.appYamlJson,
            approvedExposureJson: JSON.stringify(nextAccess),
            pendingExposureJson: null,
            updatedAt: clock.nowIso(),
          })
          .where(eq(apps.id, appRow.id));

        await deps.deployEngine.syncCaddyConfig().catch(() => {});
        await ctx.syncCloudflareIfEnabled().catch(() => {});
        await ctx.recordAudit(auth.principal.email, "app.updated", slug, body);

        const updated = await deps.db.query.apps.findFirst({ where: eq(apps.id, appRow.id) });
        return c.json({ ok: true, app: updated ? serializeAppRow(updated) : null }, 200);
      })
      .post("/:slug/exposure/approve", async (c) => {
        const auth = await ctx.requireAuth(c.req.raw.headers, "hq");
        if (!auth.ok) {
          return c.json({ error: auth.error }, auth.status);
        }
        const slug = c.req.param("slug");
        const appRow = await deps.db.query.apps.findFirst({ where: eq(apps.slug, slug) });
        if (!appRow) {
          return c.json({ error: `App "${slug}" not found` }, 404);
        }
        const pending = parseJsonOrNull<AppAccessSpec>(appRow.pendingExposureJson);
        if (!pending) {
          return c.json({ error: "No pending exposure widening to approve" }, 400);
        }

        const latestRun = await deps.db.query.pentestRuns.findFirst({
          where: eq(pentestRuns.appId, appRow.id),
          orderBy: [desc(pentestRuns.createdAt)],
        });
        const allFindings = await deps.db.query.pentestFindings.findMany({
          where: eq(pentestFindings.appId, appRow.id),
        });
        const gate = evaluatePrePublicGate({
          targetVisibility: pending.default,
          targetPublicPaths: pending.public_paths,
          targetCommitSha: appRow.liveSha ?? undefined,
          latestPentestRun: latestRun
            ? {
                status: latestRun.status as "pending" | "running" | "passed" | "failed" | "error",
                commitSha: latestRun.commitSha,
              }
            : null,
          openFindings: allFindings.map((f) => ({
            severity: f.severity,
            status: f.status,
            title: f.title,
          })),
        });
        if (!gate.allowed) {
          return c.json(
            {
              error: "Pre-Public Pentest Gate blocked approving exposure widening",
              code: "PRE_PUBLIC_PENTEST_GATE_BLOCKED",
              blockers: gate.blockers,
            },
            412,
          );
        }

        await deps.db
          .update(apps)
          .set({
            visibility: pending.default,
            approvedExposureJson: JSON.stringify(pending),
            pendingExposureJson: null,
            updatedAt: clock.nowIso(),
          })
          .where(eq(apps.id, appRow.id));

        await deps.deployEngine.syncCaddyConfig().catch(() => {});
        await ctx.syncCloudflareIfEnabled().catch(() => {});
        await ctx.recordAudit(auth.principal.email, "app.exposure.approved", slug, {
          approved: pending,
        });

        return c.json({ ok: true, approvedExposure: pending }, 200);
      })
      .post("/:slug/exposure/reject", async (c) => {
        const auth = await ctx.requireAuth(c.req.raw.headers, "hq");
        if (!auth.ok) {
          return c.json({ error: auth.error }, auth.status);
        }
        const slug = c.req.param("slug");
        const appRow = await deps.db.query.apps.findFirst({ where: eq(apps.slug, slug) });
        if (!appRow) {
          return c.json({ error: `App "${slug}" not found` }, 404);
        }
        await deps.db
          .update(apps)
          .set({ pendingExposureJson: null, updatedAt: clock.nowIso() })
          .where(eq(apps.id, appRow.id));
        await ctx.recordAudit(auth.principal.email, "app.exposure.rejected", slug);
        return c.json({ ok: true }, 200);
      })
      .post("/:slug/deploy", zJson(TriggerDeploySchema), async (c) => {
        const auth = await ctx.requireAuth(c.req.raw.headers, "hq");
        if (!auth.ok) {
          return c.json({ error: auth.error }, auth.status);
        }
        const slug = c.req.param("slug");
        const appRow = await deps.db.query.apps.findFirst({ where: eq(apps.slug, slug) });
        if (!appRow) {
          return c.json({ error: `App "${slug}" not found` }, 404);
        }
        const body = c.req.valid("json");
        const target = body.target ?? body.kind ?? "prod";

        // Unified promote flow (replaces /api/apps/:slug/publish)
        if (body.promote && target === "prod") {
          if (!deps.githubSync) {
            return c.json({ error: "GitHub sync engine is not configured" }, 503);
          }
          const promoted = await deps.githubSync.publishMakerDraft(slug);
          return c.json(promoted, promoted.ok ? 200 : 422);
        }

        const contextDir = body.contextDir ?? join(workspacesDir, slug);
        const commitSha = body.commitSha ?? `manual${randomBytes(5).toString("hex")}`;
        const branch = body.branch ?? body.ref;

        const result =
          target === "preview"
            ? await deps.deployEngine.deployPreview({
                slug,
                commitSha,
                ref: branch ?? "draft",
                prNumber: body.prNumber ?? null,
                contextDir,
              })
            : await deps.deployEngine.deployProd({
                slug,
                commitSha,
                ref: branch ?? appRow.defaultBranch,
                contextDir,
                verifiedPrMerge: body.verifiedPrMerge ?? true,
                ciChecksPassed: body.ciChecksPassed ?? true,
                exposureApproved: body.exposureApproved ?? false,
              });

        return c.json({ ok: result.ok, result }, result.ok ? 200 : 422);
      })
      .post("/:slug/rollback", async (c) => {
        const auth = await ctx.requireAuth(c.req.raw.headers, "hq");
        if (!auth.ok) {
          return c.json({ error: auth.error }, auth.status);
        }
        const slug = c.req.param("slug");
        let rawBody: unknown = {};
        const ct = c.req.header("content-type") ?? "";
        if (ct.includes("application/json")) {
          rawBody = (await c.req.json().catch(() => ({}))) ?? {};
        }
        const parsed = RollbackSchema.safeParse(rawBody);
        if (!parsed.success) {
          return c.json({ error: "Invalid rollback request" }, 400);
        }
        const result = await deps.deployEngine.rollbackApp(slug, {
          backupId: parsed.data.backupId,
        });
        await ctx.recordAudit(auth.principal.email, "app.rollback", slug, {
          ok: result.ok,
          backupId: parsed.data.backupId ?? null,
        });
        return c.json(result, result.ok ? 200 : 422);
      })
      .delete("/:slug", async (c) => {
        const auth = await ctx.requireAuth(c.req.raw.headers, "hq");
        if (!auth.ok) {
          return c.json({ error: auth.error }, auth.status);
        }
        const slug = c.req.param("slug");
        const appRow = await deps.db.query.apps.findFirst({ where: eq(apps.slug, slug) });
        if (!appRow) {
          return c.json({ error: `App "${slug}" not found` }, 404);
        }

        const managed = await deps.docker.listManagedContainers({ appSlug: slug, all: true });
        for (const ctr of managed) {
          await deps.docker.stopAndRemoveContainer(ctr.id, 5).catch(() => {});
        }
        const caddyName = deps.caddyContainerName ?? "dockyard-caddy";
        const prodNet = getProdNetworkName(slug);
        await deps.docker.detachNetwork(prodNet, caddyName, true).catch(() => {});
        if (deps.selfContainerId) {
          await deps.docker.detachNetwork(prodNet, deps.selfContainerId, true).catch(() => {});
        }
        await deps.docker.removeNetwork(prodNet).catch(() => {});

        const appPreviews = await deps.db.query.deployments.findMany({
          where: and(eq(deployments.appId, appRow.id), eq(deployments.kind, "preview")),
        });
        for (const preview of appPreviews) {
          const previewNet = getPreviewNetworkName(slug, preview.ref);
          await deps.docker.detachNetwork(previewNet, caddyName, true).catch(() => {});
          if (deps.selfContainerId) {
            await deps.docker.detachNetwork(previewNet, deps.selfContainerId, true).catch(() => {});
          }
          await deps.docker.removeNetwork(previewNet).catch(() => {});
        }

        await deps.vault.deleteAllAppSecrets(slug);
        await deps.db.delete(apps).where(eq(apps.id, appRow.id));
        await deps.deployEngine.syncCaddyConfig().catch(() => {});
        await ctx.syncCloudflareIfEnabled().catch(() => {});
        await ctx.recordAudit(auth.principal.email, "app.deleted", slug);

        return c.json({ ok: true, deletedSlug: slug }, 200);
      })
      .get("/:slug/deployments", async (c) => {
        const auth = await ctx.requireAuth(c.req.raw.headers, "hq");
        if (!auth.ok) {
          return c.json({ error: auth.error }, auth.status);
        }
        const slug = c.req.param("slug");
        const appRow = await deps.db.query.apps.findFirst({ where: eq(apps.slug, slug) });
        if (!appRow) {
          return c.json({ error: `App "${slug}" not found` }, 404);
        }
        const rows = await deps.db.query.deployments.findMany({
          where: eq(deployments.appId, appRow.id),
          orderBy: [desc(deployments.createdAt)],
        });
        return c.json({ deployments: rows }, 200);
      })
      .get("/:slug/logs", async (c) => {
        const auth = await ctx.requireAuth(c.req.raw.headers, "hq");
        if (!auth.ok) {
          return c.json({ error: auth.error }, auth.status);
        }
        const slug = c.req.param("slug");
        const appRow = await deps.db.query.apps.findFirst({ where: eq(apps.slug, slug) });
        if (!appRow) {
          return c.json({ error: `App "${slug}" not found` }, 404);
        }
        const tail = Number.parseInt(c.req.query("tail") ?? "200", 10) || 200;
        if (!appRow.liveContainerId) {
          return c.json({ logs: "", containerId: null }, 200);
        }
        const logs = await deps.docker.getContainerLogs(appRow.liveContainerId, { tail });
        return c.json({ logs, containerId: appRow.liveContainerId }, 200);
      })
      .get("/:slug/logs/stream", async (c) => {
        const auth = await ctx.requireAuth(c.req.raw.headers, "hq");
        if (!auth.ok) {
          return c.json({ error: auth.error }, auth.status);
        }
        const slug = c.req.param("slug");
        const appRow = await deps.db.query.apps.findFirst({ where: eq(apps.slug, slug) });
        if (!appRow) {
          return c.json({ error: `App "${slug}" not found` }, 404);
        }
        return streamSSE(c, async (stream) => {
          const logs = appRow.liveContainerId
            ? await deps.docker.getContainerLogs(appRow.liveContainerId, { tail: 200 })
            : "";
          for (const line of logs.split("\n")) {
            if (line.length > 0) {
              await stream.writeSSE({ event: "log", data: line });
            }
          }
          await stream.writeSSE({ event: "eof", data: "end" });
        });
      })
      .get("/:slug/previews", async (c) => {
        const auth = await ctx.requireAuth(c.req.raw.headers, "hq");
        if (!auth.ok) {
          return c.json({ error: auth.error }, auth.status);
        }
        const slug = c.req.param("slug");
        const appRow = await deps.db.query.apps.findFirst({ where: eq(apps.slug, slug) });
        if (!appRow) {
          return c.json({ error: `App "${slug}" not found` }, 404);
        }
        const rows = await deps.db.query.deployments.findMany({
          where: and(eq(deployments.appId, appRow.id), eq(deployments.kind, "preview")),
          orderBy: [desc(deployments.createdAt)],
        });
        return c.json({ previews: rows }, 200);
      })
      .post("/:slug/previews/:deploymentId/wake", async (c) => {
        const auth = await ctx.requireAuth(c.req.raw.headers, "hq");
        if (!auth.ok) {
          return c.json({ error: auth.error }, auth.status);
        }
        const deploymentId = c.req.param("deploymentId");
        const woken = await deps.deployEngine.wakePreview(deploymentId);
        return c.json({ ok: true, preview: woken }, 200);
      })
      .post("/:slug/previews/:deploymentId/sleep", async (c) => {
        const auth = await ctx.requireAuth(c.req.raw.headers, "hq");
        if (!auth.ok) {
          return c.json({ error: auth.error }, auth.status);
        }
        const deploymentId = c.req.param("deploymentId");
        const dep = await deps.db.query.deployments.findFirst({
          where: and(eq(deployments.id, deploymentId), eq(deployments.kind, "preview")),
        });
        if (!dep) {
          return c.json({ error: "Preview deployment not found" }, 404);
        }
        if (dep.containerId) {
          await deps.docker.stopContainer(dep.containerId, 10).catch(() => {});
        }
        await deps.db
          .update(deployments)
          .set({ status: "sleeping" })
          .where(eq(deployments.id, dep.id));
        await deps.deployEngine.syncCaddyConfig().catch(() => {});
        return c.json({ ok: true, deploymentId: dep.id, status: "sleeping" }, 200);
      })
      // Write-Only Secrets (`/api/apps/:slug/env`)
      .get("/:slug/env", async (c) => {
        const auth = await ctx.requireAuth(c.req.raw.headers, "hq");
        if (!auth.ok) {
          return c.json({ error: auth.error }, auth.status);
        }
        const slug = c.req.param("slug");
        const keys = await deps.vault.listAppSecretKeys(slug);
        return c.json({ keys }, 200);
      })
      .put("/:slug/env/:key", zJson(SetEnvSchema), async (c) => {
        const auth = await ctx.requireAuth(c.req.raw.headers, "hq");
        if (!auth.ok) {
          return c.json({ error: auth.error }, auth.status);
        }
        const slug = c.req.param("slug");
        const key = c.req.param("key");
        if (!ENV_VAR_NAME_REGEX.test(key)) {
          return c.json({ error: `Invalid environment variable name "${key}"` }, 400);
        }
        const body = c.req.valid("json");
        const meta = await deps.vault.setAppSecret(slug, key, body.value);
        await ctx.recordAudit(auth.principal.email, "env.set", `${slug}:${key}`, {
          fingerprint: meta.fingerprint,
        });

        let deployResult = null;
        if (body.redeploy) {
          const appRow = await deps.db.query.apps.findFirst({ where: eq(apps.slug, slug) });
          const workspaceDir = join(workspacesDir, slug);
          if (appRow && existsSync(workspaceDir)) {
            deployResult = await deps.deployEngine.deployProd({
              slug,
              commitSha: appRow.liveSha ?? `env${randomBytes(5).toString("hex")}`,
              ref: appRow.defaultBranch,
              contextDir: workspaceDir,
              verifiedPrMerge: true,
              ciChecksPassed: true,
            });
          }
        }

        return c.json(
          {
            ok: true,
            key: meta.key,
            updatedAt: meta.updatedAt,
            fingerprint: meta.fingerprint,
            deployResult,
          },
          200,
        );
      })
      .delete("/:slug/env/:key", async (c) => {
        const auth = await ctx.requireAuth(c.req.raw.headers, "hq");
        if (!auth.ok) {
          return c.json({ error: auth.error }, auth.status);
        }
        const slug = c.req.param("slug");
        const key = c.req.param("key");
        const deleted = await deps.vault.deleteAppSecret(slug, key);
        await ctx.recordAudit(auth.principal.email, "env.deleted", `${slug}:${key}`);
        return c.json({ ok: true, deleted }, 200);
      })
      // People / Address Book group binding for gated apps
      .put("/:slug/groups", zJson(BindGroupsSchema), async (c) => {
        const auth = await ctx.requireAuth(c.req.raw.headers, "hq");
        if (!auth.ok) {
          return c.json({ error: auth.error }, auth.status);
        }
        const slug = c.req.param("slug");
        const appRow = await deps.db.query.apps.findFirst({ where: eq(apps.slug, slug) });
        if (!appRow) {
          return c.json({ error: `App "${slug}" not found` }, 404);
        }
        const body = c.req.valid("json");
        await deps.db.delete(appGroupAccess).where(eq(appGroupAccess.appId, appRow.id));
        for (const groupId of Array.from(new Set(body.groupIds))) {
          await deps.db.insert(appGroupAccess).values({ appId: appRow.id, groupId });
        }
        await ctx.syncCloudflareIfEnabled().catch(() => {});
        await ctx.recordAudit(auth.principal.email, "app.groups.updated", slug, {
          groupIds: body.groupIds,
        });
        return c.json({ ok: true, groupIds: body.groupIds }, 200);
      })
      // SQLite Backups / Time Machine (`/api/apps/:slug/backups`)
      .get("/:slug/backups", async (c) => {
        const auth = await ctx.requireAuth(c.req.raw.headers, "hq");
        if (!auth.ok) {
          return c.json({ error: auth.error }, auth.status);
        }
        const slug = c.req.param("slug");
        const appRow = await deps.db.query.apps.findFirst({ where: eq(apps.slug, slug) });
        if (!appRow) {
          return c.json({ error: `App "${slug}" not found` }, 404);
        }
        const rows = await deps.db.query.backups.findMany({
          where: eq(backups.appId, appRow.id),
          orderBy: [desc(backups.createdAt)],
        });
        return c.json({ backups: rows }, 200);
      })
      .post("/:slug/backups", async (c) => {
        const auth = await ctx.requireAuth(c.req.raw.headers, "hq");
        if (!auth.ok) {
          return c.json({ error: auth.error }, auth.status);
        }
        const slug = c.req.param("slug");
        const appRow = await deps.db.query.apps.findFirst({ where: eq(apps.slug, slug) });
        if (!appRow) {
          return c.json({ error: `App "${slug}" not found` }, 404);
        }
        const appDataDir = join(deps.dataDir, "apps", slug, "data");
        const appBackupDir = join(deps.dataDir, "backups", slug);
        const bundle = await deps.deployEngine.backupManager.backupDataDir({
          appId: appRow.id,
          appSlug: slug,
          dataDir: appDataDir,
          backupDir: appBackupDir,
          kind: "manual",
          db: deps.db,
        });
        await ctx.recordAudit(auth.principal.email, "backup.created", slug, {
          fileCount: bundle.files.length,
        });
        return c.json({ ok: true, bundle }, 201);
      })
      .get("/:slug/backups/:backupId/download", async (c) => {
        const auth = await ctx.requireAuth(c.req.raw.headers, "hq");
        if (!auth.ok) {
          return c.json({ error: auth.error }, auth.status);
        }
        const slug = c.req.param("slug");
        const backupId = c.req.param("backupId");
        const appRow = await deps.db.query.apps.findFirst({ where: eq(apps.slug, slug) });
        if (!appRow) {
          return c.json({ error: `App "${slug}" not found` }, 404);
        }
        const row = await deps.db.query.backups.findFirst({
          where: and(eq(backups.id, backupId), eq(backups.appId, appRow.id)),
        });
        if (!row) {
          return c.json({ error: "Backup not found" }, 404);
        }
        const backupDir = join(deps.dataDir, "backups", slug);
        const filePath = join(backupDir, row.filename);
        if (!isPathInsideDir(filePath, backupDir) || !existsSync(filePath)) {
          return c.json({ error: "Backup file missing on disk" }, 404);
        }
        const bytes = readFileSync(filePath);
        const downloadName = `${slug}-${row.id}.db`;
        return new Response(bytes, {
          status: 200,
          headers: {
            "Content-Type": "application/octet-stream",
            "Content-Disposition": `attachment; filename="${downloadName}"`,
            "Cache-Control": "no-store",
          },
        });
      })
      .post("/:slug/backups/:backupId/restore", async (c) => {
        const auth = await ctx.requireAuth(c.req.raw.headers, "hq");
        if (!auth.ok) {
          return c.json({ error: auth.error }, auth.status);
        }
        const slug = c.req.param("slug");
        const backupId = c.req.param("backupId");
        const appRow = await deps.db.query.apps.findFirst({ where: eq(apps.slug, slug) });
        if (!appRow) {
          return c.json({ error: `App "${slug}" not found` }, 404);
        }
        const row = await deps.db.query.backups.findFirst({
          where: and(eq(backups.id, backupId), eq(backups.appId, appRow.id)),
        });
        if (!row) {
          return c.json({ error: "Backup not found" }, 404);
        }
        const backupDir = join(deps.dataDir, "backups", slug);
        const backupPath = join(backupDir, row.filename);
        if (!isPathInsideDir(backupPath, backupDir) || !existsSync(backupPath)) {
          return c.json({ error: "Backup file missing on disk" }, 404);
        }

        const appDataDir = join(deps.dataDir, "apps", slug, "data");
        const wasRunning = appRow.liveContainerId
          ? Boolean((await deps.docker.inspectContainer(appRow.liveContainerId))?.running)
          : false;

        if (wasRunning && appRow.liveContainerId) {
          await deps.docker.stopContainer(appRow.liveContainerId, 10);
        }
        let restored: Awaited<ReturnType<typeof deps.deployEngine.backupManager.restoreBackup>>;
        try {
          restored = await deps.deployEngine.backupManager.restoreBackup(backupPath, appDataDir);
        } finally {
          if (wasRunning && appRow.liveContainerId) {
            await deps.docker.startContainer(appRow.liveContainerId);
          }
        }

        await ctx.recordAudit(auth.principal.email, "backup.restored", slug, {
          backupId,
          restoredPath: restored.restoredPath,
        });
        return c.json({ ok: true, restored, containerRestarted: wasRunning }, 200);
      })
      // Security Scan (Tier A Built-in + Optional Ephemeral Kali + LLM API)
      .post("/:slug/pentest", zJson(TriggerPentestSchema), async (c) => {
        const auth = await ctx.requireAuth(c.req.raw.headers, "hq");
        if (!auth.ok) {
          return c.json({ error: auth.error }, auth.status);
        }
        const slug = c.req.param("slug");
        const appRow = await deps.db.query.apps.findFirst({ where: eq(apps.slug, slug) });
        if (!appRow) {
          return c.json({ error: `App "${slug}" not found` }, 404);
        }
        const body = c.req.valid("json");
        const result = await pentestOrchestrator.runIsolatedScan({
          appSlug: slug,
          commitSha: body.commitSha,
          imageTag: body.imageTag,
          trigger: body.trigger,
        });
        return c.json(
          {
            ok: true,
            mode: result.llmAudit.ran ? "builtin+kali-llm" : "builtin",
            result,
          },
          200,
        );
      })
      .get("/:slug/pentest/runs", async (c) => {
        const auth = await ctx.requireAuth(c.req.raw.headers, "hq");
        if (!auth.ok) {
          return c.json({ error: auth.error }, auth.status);
        }
        const slug = c.req.param("slug");
        const appRow = await deps.db.query.apps.findFirst({ where: eq(apps.slug, slug) });
        if (!appRow) {
          return c.json({ error: `App "${slug}" not found` }, 404);
        }
        const runs = await deps.db.query.pentestRuns.findMany({
          where: eq(pentestRuns.appId, appRow.id),
          orderBy: [desc(pentestRuns.createdAt)],
        });
        return c.json({ runs }, 200);
      })
      .get("/:slug/pentest/findings", async (c) => {
        const auth = await ctx.requireAuth(c.req.raw.headers, "hq");
        if (!auth.ok) {
          return c.json({ error: auth.error }, auth.status);
        }
        const slug = c.req.param("slug");
        const appRow = await deps.db.query.apps.findFirst({ where: eq(apps.slug, slug) });
        if (!appRow) {
          return c.json({ error: `App "${slug}" not found` }, 404);
        }
        const findings = await deps.db.query.pentestFindings.findMany({
          where: eq(pentestFindings.appId, appRow.id),
        });
        return c.json({ findings }, 200);
      })
      .post(
        "/:slug/pentest/findings/:findingId/suppress",
        zJson(SuppressFindingSchema),
        async (c) => {
          const auth = await ctx.requireAuth(c.req.raw.headers, "hq");
          if (!auth.ok) {
            return c.json({ error: auth.error }, auth.status);
          }
          const slug = c.req.param("slug");
          const findingId = c.req.param("findingId");
          const appRow = await deps.db.query.apps.findFirst({ where: eq(apps.slug, slug) });
          if (!appRow) {
            return c.json({ error: `App "${slug}" not found` }, 404);
          }
          const finding = await deps.db.query.pentestFindings.findFirst({
            where: and(eq(pentestFindings.id, findingId), eq(pentestFindings.appId, appRow.id)),
          });
          if (!finding) {
            return c.json({ error: "Finding not found" }, 404);
          }
          const body = c.req.valid("json");
          await deps.db
            .update(pentestFindings)
            .set({ status: "suppressed", suppressReason: body.reason })
            .where(eq(pentestFindings.id, findingId));
          await ctx.recordAudit(
            auth.principal.email,
            "pentest.finding.suppressed",
            `${slug}:${findingId}`,
            { reason: body.reason },
          );
          return c.json({ ok: true, findingId, status: "suppressed", reason: body.reason }, 200);
        },
      )
  );
}
