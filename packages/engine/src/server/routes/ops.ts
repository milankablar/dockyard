import { randomBytes } from "node:crypto";
import {
  AgentIssueLabelSchema,
  apps,
  DeployGateSchema,
  HostnameSchema,
  metricsHourly,
  parseSystemConfig,
} from "@dockyard/core";
import { and, eq, gte } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import {
  getSettingJson,
  getSetupState,
  getSystemConfig,
  issueCliToken,
  SETTINGS_CF_ACCESS_AUD,
  SETTINGS_CLI_DEVICE_CODES,
  SETTINGS_CLI_TOKENS,
  SETTINGS_SYSTEM_CONFIG,
  type StoredCliDeviceCode,
  type StoredCliToken,
  setSettingJson,
  VAULT_FEEDBACK_API_TOKEN,
  VAULT_PENTEST_LLM_API_KEY,
} from "../auth.ts";
import { isPathInsideDir, type ServerContext, zJson } from "../context.ts";

const UpdateSettingsSchema = z.object({
  domain: HostnameSchema.optional(),
  defaultDeployGate: DeployGateSchema.optional(),
  defaultWorkflowMode: DeployGateSchema.optional(),
  agentIssueLabel: AgentIssueLabelSchema.optional(),
  lanDirect: z.boolean().optional(),
  ownerEmail: z.string().trim().toLowerCase().email().optional(),
  pentestLlmConfig: z
    .object({
      enabled: z.boolean().optional(),
      baseUrl: z.string().trim().optional(),
      model: z.string().trim().optional(),
      kaliImage: z.string().trim().optional(),
    })
    .optional(),
  backupConfig: z
    .object({
      enabled: z.boolean().optional(),
      provider: z.enum(["local", "s3", "r2", "b2", "sftp"]).optional(),
      repositoryUrl: z.string().trim().optional(),
      scheduleCron: z.string().trim().min(1).optional(),
      retentionDays: z.number().int().min(1).max(3650).optional(),
    })
    .optional(),
  alertConfig: z
    .object({
      enabled: z.boolean().optional(),
      channels: z.array(z.enum(["email", "webhook", "ntfy"])).optional(),
      webhookUrl: z.string().trim().optional(),
      email: z.string().trim().optional(),
      notifyOnDeployFailure: z.boolean().optional(),
      notifyOnBackupFailure: z.boolean().optional(),
      notifyOnHighSeverityFinding: z.boolean().optional(),
    })
    .optional(),
  r2Config: z
    .object({
      enabled: z.boolean().optional(),
      accountId: z.string().trim().optional(),
      bucketName: z.string().trim().optional(),
      publicBaseUrl: z.string().trim().optional(),
    })
    .optional(),
  secrets: z
    .object({
      resticPassword: z.string().min(1).optional(),
      resticAwsAccessKeyId: z.string().min(1).optional(),
      resticAwsSecretAccessKey: z.string().min(1).optional(),
      pentestLlmApiKey: z.string().min(1).optional(),
      feedbackApiToken: z.string().min(1).optional(),
      cloudflareAccessAud: z.string().min(1).optional(),
    })
    .optional(),
});

const UpgradeSchema = z.object({
  targetImage: z.string().trim().min(1),
});

const CliAuthStartSchema = z.object({
  deviceName: z.string().trim().min(1).max(100).default("dockyard-cli"),
});

const CliAuthApproveSchema = z.object({
  code: z.string().trim().min(1),
});

export function createSystemRoutes(ctx: ServerContext) {
  const { deps, clock } = ctx;

  return new Hono()
    .get("/settings", async (c) => {
      const auth = await ctx.requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const [sysCfg, setupState, systemSecretMeta, cfAccessAud, githubAppSlug] = await Promise.all([
        getSystemConfig(deps.db),
        getSetupState(deps.db),
        deps.vault.listSystemSecretKeys(),
        getSettingJson<string>(deps.db, SETTINGS_CF_ACCESS_AUD),
        deps.vault.getSystemSecret("github_app_slug").catch(() => undefined),
      ]);
      const cleanGhSlug = githubAppSlug?.trim() || null;

      return c.json(
        {
          config: sysCfg,
          configuredSecrets: systemSecretMeta.map((m) => m.key),
          cloudflareAccessAudSet: Boolean(cfAccessAud),
          recoveryKeyConfirmed: setupState.recoveryKeyConfirmed,
          githubAppSlug: cleanGhSlug,
          githubInstallUrl: cleanGhSlug
            ? `https://github.com/apps/${encodeURIComponent(cleanGhSlug)}/installations/new`
            : null,
        },
        200,
      );
    })
    .patch("/settings", zJson(UpdateSettingsSchema), async (c) => {
      const auth = await ctx.requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const body = c.req.valid("json");
      const current = await getSystemConfig(deps.db);
      const nowIso = clock.nowIso();

      const nextOwnerEmail = body.ownerEmail?.trim().toLowerCase() || current.ownerEmail;
      if (!nextOwnerEmail) {
        return c.json({ error: "ownerEmail cannot be removed (break-glass protection)" }, 400);
      }

      const nextConfig = parseSystemConfig({
        ...current,
        domain: body.domain ?? current.domain,
        ownerEmail: nextOwnerEmail,
        defaultDeployGate:
          body.defaultDeployGate ?? body.defaultWorkflowMode ?? current.defaultDeployGate,
        agentIssueLabel: body.agentIssueLabel ?? current.agentIssueLabel,
        lanDirect: body.lanDirect ?? current.lanDirect,
        pentestLlmConfig: body.pentestLlmConfig
          ? { ...current.pentestLlmConfig, ...body.pentestLlmConfig }
          : current.pentestLlmConfig,
        backupConfig: body.backupConfig
          ? { ...current.backupConfig, ...body.backupConfig }
          : current.backupConfig,
        alertConfig: body.alertConfig
          ? { ...current.alertConfig, ...body.alertConfig }
          : current.alertConfig,
        r2Config: body.r2Config ? { ...current.r2Config, ...body.r2Config } : current.r2Config,
      });

      await setSettingJson(deps.db, SETTINGS_SYSTEM_CONFIG, nextConfig, nowIso);

      if (body.secrets) {
        if (body.secrets.resticPassword) {
          await deps.vault.setSystemSecret("restic_password", body.secrets.resticPassword);
        }
        if (body.secrets.resticAwsAccessKeyId) {
          await deps.vault.setSystemSecret(
            "restic_aws_access_key_id",
            body.secrets.resticAwsAccessKeyId,
          );
        }
        if (body.secrets.resticAwsSecretAccessKey) {
          await deps.vault.setSystemSecret(
            "restic_aws_secret_access_key",
            body.secrets.resticAwsSecretAccessKey,
          );
        }
        if (body.secrets.pentestLlmApiKey) {
          await deps.vault.setSystemSecret(
            VAULT_PENTEST_LLM_API_KEY,
            body.secrets.pentestLlmApiKey,
          );
        }
        if (body.secrets.feedbackApiToken) {
          await deps.vault.setSystemSecret(VAULT_FEEDBACK_API_TOKEN, body.secrets.feedbackApiToken);
        }
        if (body.secrets.cloudflareAccessAud) {
          await setSettingJson(
            deps.db,
            SETTINGS_CF_ACCESS_AUD,
            body.secrets.cloudflareAccessAud,
            nowIso,
          );
        }
      }

      await ctx.recordAudit(auth.principal.email, "system.settings.updated", "dockyard");
      return c.json({ ok: true, config: nextConfig }, 200);
    })
    .post("/alerts/test", async (c) => {
      const auth = await ctx.requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const sysCfg = await getSystemConfig(deps.db);
      if (!sysCfg.alertConfig.enabled || !sysCfg.alertConfig.webhookUrl) {
        return c.json(
          { ok: false, sent: false, message: "Enable alerts and configure a webhook URL first" },
          400,
        );
      }
      if (!deps.alertAdapter) {
        return c.json(
          { ok: false, sent: false, message: "Alert adapter is not configured on this server" },
          503,
        );
      }
      await deps.alertAdapter.sendAlert({
        severity: "info",
        title: "Dockyard Test Alert",
        body: `Test notification triggered from Dockyard HQ (${sysCfg.domain})`,
      });
      await ctx.recordAudit(auth.principal.email, "system.alerts.test", "dockyard");
      return c.json({ ok: true, sent: true, message: "Test alert dispatched" }, 200);
    })
    .post("/upgrade", zJson(UpgradeSchema), async (c) => {
      const auth = await ctx.requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      if (!deps.selfUpgrader) {
        return c.json({ error: "Self-upgrader is not configured" }, 503);
      }
      const body = c.req.valid("json");
      const result = await deps.selfUpgrader.startUpgrade(body.targetImage);
      await ctx.recordAudit(auth.principal.email, "system.upgrade.started", body.targetImage);
      return c.json({ ok: true, upgrade: result }, 202);
    });
}

export function createCliRoutes(ctx: ServerContext) {
  const { deps, clock } = ctx;

  return new Hono()
    .post("/auth/start", zJson(CliAuthStartSchema), async (c) => {
      const body = c.req.valid("json");
      const code = randomBytes(4).toString("hex").toUpperCase();
      const nowIso = clock.nowIso();
      const expiresAt = new Date(clock.now().getTime() + 10 * 60 * 1000).toISOString();
      const codes =
        (await getSettingJson<StoredCliDeviceCode[]>(deps.db, SETTINGS_CLI_DEVICE_CODES)) ?? [];
      codes.push({
        code,
        deviceName: body.deviceName,
        status: "pending",
        issuedToken: null,
        createdAt: nowIso,
        expiresAt,
      });
      await setSettingJson(deps.db, SETTINGS_CLI_DEVICE_CODES, codes.slice(-20), nowIso);
      return c.json({ code, expiresAt, verificationPath: `/cli/auth?code=${code}` }, 201);
    })
    .post("/auth/approve", zJson(CliAuthApproveSchema), async (c) => {
      const auth = await ctx.requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const body = c.req.valid("json");
      const codes =
        (await getSettingJson<StoredCliDeviceCode[]>(deps.db, SETTINGS_CLI_DEVICE_CODES)) ?? [];
      const entry = codes.find((item) => item.code === body.code && item.status === "pending");
      if (!entry) {
        return c.json({ error: "Invalid or expired CLI device code" }, 404);
      }
      const issued = await issueCliToken(deps.db, clock, entry.deviceName);
      entry.status = "approved";
      entry.issuedToken = issued.token;
      await setSettingJson(deps.db, SETTINGS_CLI_DEVICE_CODES, codes, clock.nowIso());
      await ctx.recordAudit(auth.principal.email, "cli.token.approved", issued.id);
      return c.json({ ok: true, tokenId: issued.id }, 200);
    })
    .get("/auth/poll/:code", async (c) => {
      const code = c.req.param("code");
      const codes =
        (await getSettingJson<StoredCliDeviceCode[]>(deps.db, SETTINGS_CLI_DEVICE_CODES)) ?? [];
      const idx = codes.findIndex((item) => item.code === code);
      const entry = idx >= 0 ? codes[idx] : undefined;
      if (!entry) {
        return c.json({ status: "not_found" as const }, 404);
      }
      if (Date.parse(entry.expiresAt) < clock.now().getTime()) {
        return c.json({ status: "expired" as const }, 410);
      }
      if (entry.status === "approved" && entry.issuedToken) {
        const token = entry.issuedToken;
        codes.splice(idx, 1);
        await setSettingJson(deps.db, SETTINGS_CLI_DEVICE_CODES, codes, clock.nowIso());
        return c.json({ status: "approved" as const, token }, 200);
      }
      return c.json({ status: "pending" as const }, 200);
    })
    .get("/tokens", async (c) => {
      const auth = await ctx.requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const tokens = (await getSettingJson<StoredCliToken[]>(deps.db, SETTINGS_CLI_TOKENS)) ?? [];
      return c.json(
        {
          tokens: tokens.map((t) => ({
            id: t.id,
            name: t.name,
            createdAt: t.createdAt,
            lastUsedAt: t.lastUsedAt,
          })),
        },
        200,
      );
    })
    .delete("/tokens/:id", async (c) => {
      const auth = await ctx.requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const id = c.req.param("id");
      const tokens = (await getSettingJson<StoredCliToken[]>(deps.db, SETTINGS_CLI_TOKENS)) ?? [];
      const next = tokens.filter((t) => t.id !== id);
      await setSettingJson(deps.db, SETTINGS_CLI_TOKENS, next, clock.nowIso());
      return c.json({ ok: true, revokedId: id }, 200);
    });
}

export function createDoctorRoutes(ctx: ServerContext) {
  const { deps, version, commitSha } = ctx;

  return new Hono()
    .get("/", async (c) => {
      const auth = await ctx.requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }

      const [sysCfg, setupState, daemon, diskUsage, caddyOk, allApps, tunnelStatus, vaultKeys] =
        await Promise.all([
          getSystemConfig(deps.db),
          getSetupState(deps.db),
          deps.docker.inspectDaemon().catch(() => null),
          deps.docker.getDiskUsage().catch(() => null),
          deps.caddy.healthCheck().catch(() => false),
          deps.db.query.apps.findMany(),
          deps.cloudflared ? deps.cloudflared.getStatus().catch(() => null) : Promise.resolve(null),
          deps.vault.listSystemSecretKeys().catch(() => null),
        ]);

      const checks = [
        {
          id: "docker",
          ok: Boolean(daemon?.supportsVolumeSubpath),
          summary: daemon
            ? `Docker ${daemon.serverVersion} (subpath: ${daemon.supportsVolumeSubpath})`
            : "Docker daemon unreachable",
        },
        {
          id: "caddy",
          ok: caddyOk,
          summary: caddyOk ? "Caddy Unix socket healthy" : "Caddy Unix socket unreachable",
        },
        {
          id: "vault",
          ok: vaultKeys !== null && !isPathInsideDir(deps.keysDir, deps.dataDir),
          summary:
            vaultKeys !== null
              ? `AgeVault healthy (${vaultKeys.length} system secrets, isolated keys dir)`
              : "AgeVault check failed",
        },
        {
          id: "tunnel",
          ok: sysCfg.mode === "local" ? true : Boolean(tunnelStatus?.running),
          summary:
            sysCfg.mode === "local"
              ? "Local mode (tunnel disabled)"
              : tunnelStatus?.running
                ? `Cloudflared running (${tunnelStatus.mode})`
                : "Cloudflared not running",
        },
        {
          id: "disk",
          ok: diskUsage ? diskUsage.usedPercent < 85 : true,
          summary: diskUsage
            ? `Disk usage ${diskUsage.usedPercent.toFixed(1)}%`
            : "Disk usage unavailable",
        },
      ];

      return c.json(
        {
          ok: checks.every((ch) => ch.ok),
          version,
          commitSha,
          mode: sysCfg.mode,
          setupComplete: setupState.setupComplete,
          appsSummary: {
            total: allApps.length,
            live: allApps.filter((a) => a.status === "live").length,
          },
          diskUsage,
          checks,
        },
        200,
      );
    })
    .post("/janitor", async (c) => {
      const auth = await ctx.requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      if (deps.janitor) {
        const result = await deps.janitor.runMaintenance();
        await ctx.recordAudit(auth.principal.email, "doctor.janitor.ran", "dockyard");
        return c.json({ ok: true, result }, 200);
      }
      const reclaimed = await deps.docker.pruneBuildCache().catch(() => ({ reclaimedBytes: 0 }));
      await ctx.recordAudit(auth.principal.email, "doctor.janitor.ran", "dockyard");
      return c.json(
        {
          ok: true,
          result: {
            removedImages: [],
            reclaimedBuildCacheBytes: reclaimed.reclaimedBytes,
            truncatedLogFiles: [],
          },
        },
        200,
      );
    });
}

export function createMetricsRoutes(ctx: ServerContext) {
  const { deps, clock } = ctx;

  return new Hono()
    .get("/overview", async (c) => {
      const auth = await ctx.requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const since30d = new Date(clock.now().getTime() - 30 * 24 * 60 * 60 * 1000).toISOString();
      const rows = await deps.db.query.metricsHourly.findMany({
        where: gte(metricsHourly.bucketHour, since30d),
      });
      const totals = rows.reduce(
        (acc, r) => ({
          requests: acc.requests + r.requests,
          status2xx: acc.status2xx + r.status2xx,
          status4xx: acc.status4xx + r.status4xx,
          status5xx: acc.status5xx + r.status5xx,
          latencySumMs: acc.latencySumMs + r.latencySumMs,
          maxP95Ms: Math.max(acc.maxP95Ms, r.p95Ms),
          uptimeChecks: acc.uptimeChecks + r.uptimeChecks,
          uptimeOk: acc.uptimeOk + r.uptimeOk,
        }),
        {
          requests: 0,
          status2xx: 0,
          status4xx: 0,
          status5xx: 0,
          latencySumMs: 0,
          maxP95Ms: 0,
          uptimeChecks: 0,
          uptimeOk: 0,
        },
      );
      return c.json(
        {
          windowDays: 30,
          totals: {
            ...totals,
            avgLatencyMs:
              totals.requests > 0 ? Number((totals.latencySumMs / totals.requests).toFixed(2)) : 0,
            uptimePercent:
              totals.uptimeChecks > 0
                ? Number(((totals.uptimeOk / totals.uptimeChecks) * 100).toFixed(2))
                : 100,
          },
          buckets: rows,
        },
        200,
      );
    })
    .get("/apps/:slug", async (c) => {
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
      const rows = await deps.db.query.metricsHourly.findMany({
        where: and(eq(metricsHourly.appId, appRow.id), gte(metricsHourly.bucketHour, since24h)),
      });
      return c.json({ slug, windowHours: 24, buckets: rows }, 200);
    });
}
