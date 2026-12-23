import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DeployGateSchema,
  DockyardModeSchema,
  HostnameSchema,
  parseSystemConfig,
  type SystemConfig,
} from "@dockyard/core";
import { Hono } from "hono";
import { z } from "zod";
import { CLOUDFLARE_TUNNEL_TOKEN_VAULT_KEY } from "../../runtime/cloudflared.ts";
import {
  clearSetupTokens,
  getSettingJson,
  getSetupState,
  getSystemConfig,
  SETTINGS_CF_ACCESS_AUD,
  SETTINGS_GITHUB_MANIFEST_STATE,
  SETTINGS_SETUP_STATE,
  SETTINGS_SETUP_TOKEN,
  SETTINGS_SYSTEM_CONFIG,
  setSettingJson,
  sha256Hex,
  timingSafeEqualStrings,
} from "../auth.ts";
import {
  generateDefaultGitHubAppName,
  isPathInsideDir,
  type ServerContext,
  zJson,
} from "../context.ts";

const SetupModeSchema = z.object({
  mode: DockyardModeSchema,
  domain: HostnameSchema.optional(),
  ownerEmail: z.string().trim().toLowerCase().email(),
  defaultDeployGate: DeployGateSchema.optional(),
  defaultWorkflowMode: DeployGateSchema.optional(),
});

const SetupGithubManifestSchema = z.object({
  name: z.string().trim().max(60).optional(),
  publicBaseUrl: z.string().url(),
});

const SetupCloudflareSchema = z.object({
  apiToken: z.string().trim().min(1),
  domain: HostnameSchema.optional(),
  accountId: z.string().trim().min(1).optional(),
  zoneId: z.string().trim().min(1).optional(),
  tunnelName: z.string().trim().min(1).optional(),
  accessAud: z.string().trim().min(1).optional(),
});

export function createSetupRoutes(ctx: ServerContext) {
  const { deps, clock, logger } = ctx;

  return new Hono()
    .get("/status", async (c) => {
      const [setupState, sysCfg, storedToken, tunnelStatus, githubAppSlug, setupAuth] =
        await Promise.all([
          getSetupState(deps.db),
          getSystemConfig(deps.db),
          getSettingJson<{ expiresAt: string }>(deps.db, SETTINGS_SETUP_TOKEN),
          deps.cloudflared ? deps.cloudflared.getStatus().catch(() => null) : Promise.resolve(null),
          deps.vault.getSystemSecret("github_app_slug").catch(() => undefined),
          ctx.requireSetupOrOwnerAuth(c.req.raw.headers),
        ]);
      const cleanGhSlug = githubAppSlug?.trim() || null;
      return c.json(
        {
          setupComplete: setupState.setupComplete,
          setupAuthenticated: setupAuth.ok,
          recoveryKeyConfirmed: setupState.recoveryKeyConfirmed,
          mode: sysCfg.mode,
          domain: sysCfg.domain,
          ownerEmail: sysCfg.ownerEmail,
          quickTunnelUrl: tunnelStatus?.quickTunnelUrl ?? null,
          githubAppSlug: cleanGhSlug,
          githubInstallUrl: cleanGhSlug
            ? `https://github.com/apps/${encodeURIComponent(cleanGhSlug)}/installations/new`
            : null,
          steps: setupState,
          tokenExpiresAt: storedToken?.expiresAt ?? null,
        },
        200,
      );
    })
    .post("/mode", zJson(SetupModeSchema), async (c) => {
      const auth = await ctx.requireSetupOrOwnerAuth(c.req.raw.headers);
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const body = c.req.valid("json");
      const current = await getSystemConfig(deps.db);
      const nextDomain = body.mode === "local" ? "localhost" : (body.domain ?? current.domain);

      const nextConfig: SystemConfig = parseSystemConfig({
        ...current,
        mode: body.mode,
        domain: nextDomain,
        ownerEmail: body.ownerEmail,
        defaultDeployGate:
          body.defaultDeployGate ?? body.defaultWorkflowMode ?? current.defaultDeployGate,
      });

      const nowIso = clock.nowIso();
      await setSettingJson(deps.db, SETTINGS_SYSTEM_CONFIG, nextConfig, nowIso);

      if (body.mode === "local" && deps.cloudflared) {
        await deps.cloudflared.ensureLocalMode();
      }

      const state = await getSetupState(deps.db);
      state.modeSelected = true;
      await setSettingJson(deps.db, SETTINGS_SETUP_STATE, state, nowIso);
      await ctx.recordAudit(auth.principal.email, "setup.mode", body.mode, { domain: nextDomain });

      return c.json({ ok: true, config: nextConfig, steps: state }, 200);
    })
    .get("/recovery-key", async (c) => {
      const auth = await ctx.requireSetupOrOwnerAuth(c.req.raw.headers);
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const state = await getSetupState(deps.db);
      if (state.recoveryKeyConfirmed) {
        return c.json(
          {
            error:
              "Recovery key has already been confirmed and cannot be retrieved over HTTP again",
            code: "RECOVERY_KEY_ALREADY_CONFIRMED",
          },
          410,
        );
      }
      const masterKeyPath = join(deps.keysDir, "master.key");
      if (!existsSync(masterKeyPath)) {
        return c.json({ error: "Vault master key not initialized" }, 404);
      }
      const recoveryKey = readFileSync(masterKeyPath, "utf8").trim();
      return c.json(
        { recoveryKey, warning: "Save this key offline now; it will only be shown once." },
        200,
      );
    })
    .post("/recovery-key/confirm", async (c) => {
      const auth = await ctx.requireSetupOrOwnerAuth(c.req.raw.headers);
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const state = await getSetupState(deps.db);
      state.recoveryKeyConfirmed = true;
      await setSettingJson(deps.db, SETTINGS_SETUP_STATE, state, clock.nowIso());
      await ctx.recordAudit(auth.principal.email, "setup.recovery_key.confirmed", "vault");
      return c.json({ ok: true, recoveryKeyConfirmed: true }, 200);
    })
    .post("/github/manifest", zJson(SetupGithubManifestSchema), async (c) => {
      const auth = await ctx.requireSetupOrOwnerAuth(c.req.raw.headers);
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      if (!deps.github) {
        return c.json({ error: "GitHub adapter is unavailable" }, 503);
      }
      const body = c.req.valid("json");
      const sysCfg = await getSystemConfig(deps.db);
      const base = body.publicBaseUrl.replace(/\/+$/, "");
      const permanentBase =
        sysCfg.mode === "cloudflare" && sysCfg.domain && sysCfg.domain !== "localhost"
          ? `https://hq.${sysCfg.domain}`
          : base;
      const appName =
        body.name && body.name.length > 0 ? body.name : generateDefaultGitHubAppName(sysCfg.domain);
      const manifest = deps.github.buildAppManifest({
        name: appName,
        url: permanentBase,
        callbackUrl: `${base}/api/setup/github/callback`,
        webhookUrl: `${permanentBase}/hooks/github`,
      });
      const state = randomBytes(32).toString("hex");
      const expiresAt = new Date(clock.now().getTime() + 15 * 60 * 1000).toISOString();
      await setSettingJson(
        deps.db,
        SETTINGS_GITHUB_MANIFEST_STATE,
        { stateHash: sha256Hex(state), expiresAt },
        clock.nowIso(),
      );
      return c.json(
        {
          manifest,
          createUrl: `https://github.com/settings/apps/new?state=${state}`,
          state,
        },
        200,
      );
    })
    .get("/github/callback", async (c) => {
      if (!deps.github) {
        return c.json({ error: "GitHub adapter is unavailable" }, 503);
      }
      const code = c.req.query("code")?.trim();
      if (!code) {
        return c.json({ error: "Missing GitHub manifest callback code" }, 400);
      }

      const providedState = c.req.query("state")?.trim();
      const storedState = await getSettingJson<{ stateHash?: string; expiresAt?: string }>(
        deps.db,
        SETTINGS_GITHUB_MANIFEST_STATE,
      );
      const expMs = storedState?.expiresAt ? Date.parse(storedState.expiresAt) : Number.NaN;
      const isStateValid =
        Boolean(providedState) &&
        Boolean(storedState?.stateHash) &&
        !Number.isNaN(expMs) &&
        clock.now().getTime() < expMs &&
        timingSafeEqualStrings(sha256Hex(providedState ?? ""), storedState?.stateHash ?? "");

      if (!isStateValid) {
        return c.json({ error: "Invalid, missing, or expired GitHub manifest state" }, 401);
      }

      await setSettingJson(deps.db, SETTINGS_GITHUB_MANIFEST_STATE, null, clock.nowIso());

      const converted = await deps.github.exchangeManifestCode(code);
      await deps.vault.setSystemSecret("github_app_id", String(converted.id));
      await deps.vault.setSystemSecret("github_app_slug", converted.slug);
      await deps.vault.setSystemSecret("github_app_pem", converted.pem);
      await deps.vault.setSystemSecret("github_webhook_secret", converted.webhookSecret);
      await deps.vault.setSystemSecret("github_client_secret", converted.clientSecret);

      const state = await getSetupState(deps.db);
      state.githubConfigured = true;
      await setSettingJson(deps.db, SETTINGS_SETUP_STATE, state, clock.nowIso());
      await ctx.recordAudit("setup", "setup.github.connected", converted.slug, {
        appId: converted.id,
      });

      if ((c.req.header("accept") ?? "").includes("text/html")) {
        return c.redirect(
          state.setupComplete ? "/settings?github=connected" : "/setup?github=connected&step=2",
          302,
        );
      }

      return c.json(
        {
          ok: true,
          app: {
            id: converted.id,
            slug: converted.slug,
            name: converted.name,
            htmlUrl: converted.htmlUrl,
          },
          githubInstallUrl: `https://github.com/apps/${encodeURIComponent(converted.slug)}/installations/new`,
        },
        200,
      );
    })
    .post("/cloudflare", zJson(SetupCloudflareSchema), async (c) => {
      const auth = await ctx.requireSetupOrOwnerAuth(c.req.raw.headers);
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      if (!deps.cloudflare) {
        return c.json({ error: "Cloudflare adapter is unavailable" }, 503);
      }

      const body = c.req.valid("json");
      const verify = await deps.cloudflare.verifyToken(body.apiToken);
      if (!verify.valid) {
        return c.json({ error: verify.message ?? "Invalid Cloudflare API token" }, 400);
      }

      const zones = await deps.cloudflare.listZones(body.apiToken);
      if (zones.length === 0) {
        return c.json(
          {
            error:
              "No accessible Cloudflare zones found for this API token. Ensure Zone: Read and Zone: DNS Edit permissions are granted.",
          },
          400,
        );
      }

      const requestedDomain = body.domain?.trim().toLowerCase();
      let selectedZone: (typeof zones)[number] | undefined;
      if (body.zoneId) {
        selectedZone = zones.find((z) => z.id === body.zoneId);
        if (!selectedZone) {
          return c.json(
            {
              error: `Cloudflare zone "${body.zoneId}" not found. Accessible zones: ${zones.map((z) => z.name).join(", ")}`,
            },
            400,
          );
        }
      } else if (requestedDomain) {
        selectedZone =
          zones.find((z) => z.name.toLowerCase() === requestedDomain) ??
          zones
            .filter((z) => requestedDomain.endsWith(`.${z.name.toLowerCase()}`))
            .sort((a, b) => b.name.length - a.name.length)[0];
        if (!selectedZone) {
          return c.json(
            {
              error: `Domain "${requestedDomain}" does not match any accessible Cloudflare zone (${zones.map((z) => z.name).join(", ")}).`,
            },
            400,
          );
        }
      } else {
        selectedZone = zones[0];
      }

      if (!selectedZone) {
        return c.json({ error: "No accessible Cloudflare zones found for this API token" }, 400);
      }

      let accountId = body.accountId ?? selectedZone.accountId;
      if (!accountId) {
        const accounts = await deps.cloudflare.listAccounts(body.apiToken).catch(() => []);
        accountId = accounts[0]?.id ?? "";
      }
      if (!accountId) {
        return c.json({ error: "Could not auto-discover Cloudflare Account ID from token." }, 400);
      }

      const ztStatus = await deps.cloudflare.checkZeroTrustStatus(accountId, body.apiToken);
      if (!ztStatus.active) {
        if (ztStatus.permissionError) {
          return c.json(
            {
              ok: false,
              error: ztStatus.permissionError,
              permissionError: true,
            },
            403,
          );
        }
        return c.json(
          {
            ok: false,
            zeroTrustActive: false,
            activationUrl: ztStatus.activationUrl,
            zones,
            message: "Cloudflare Zero Trust Free is not active on this account yet.",
          },
          409,
        );
      }

      await deps.vault.setSystemSecret("cloudflare_api_token", body.apiToken);
      const tunnel = await deps.cloudflare.ensureNamedTunnel({
        accountId,
        name: body.tunnelName ?? `dockyard-${selectedZone.name.replace(/\./g, "-")}`,
      });
      await deps.vault.setSystemSecret(CLOUDFLARE_TUNNEL_TOKEN_VAULT_KEY, tunnel.tunnelToken);

      const currentCfg = await getSystemConfig(deps.db);
      const resolvedDomain = requestedDomain ?? selectedZone.name;
      const nextCfg = parseSystemConfig({
        ...currentCfg,
        mode: "cloudflare",
        domain: resolvedDomain,
        cloudflareAccountId: accountId,
        cloudflareZoneId: selectedZone.id,
        cloudflareTunnelId: tunnel.tunnelId,
        cloudflareTeamDomain: ztStatus.teamDomain ?? undefined,
      });

      const nowIso = clock.nowIso();
      await setSettingJson(deps.db, SETTINGS_SYSTEM_CONFIG, nextCfg, nowIso);
      if (body.accessAud) {
        await setSettingJson(deps.db, SETTINGS_CF_ACCESS_AUD, body.accessAud, nowIso);
      }

      const synced = await ctx.syncCloudflareIfEnabled({
        preserveExplicitAud: body.accessAud,
      });

      await deps.deployEngine.syncCaddyConfig();

      const rawReqHost = (c.req.header("x-forwarded-host") ?? c.req.header("host") ?? "")
        .trim()
        .toLowerCase();
      const reqHost = rawReqHost.includes(":")
        ? rawReqHost.slice(0, rawReqHost.indexOf(":"))
        : rawReqHost;
      const viaQuickTunnel = reqHost.endsWith(".trycloudflare.com");

      let permanentTunnelSwapped = false;
      let swapScheduled = false;
      if (deps.cloudflared) {
        if (viaQuickTunnel) {
          const manager = deps.cloudflared;
          setTimeout(() => {
            void manager.swapToPermanentTunnel().catch((err) => {
              logger.error("Deferred swap to permanent Cloudflare Tunnel failed", {
                error: err instanceof Error ? err.message : String(err),
              });
            });
          }, 750);
          permanentTunnelSwapped = true;
          swapScheduled = true;
        } else {
          const swap = await deps.cloudflared.swapToPermanentTunnel();
          permanentTunnelSwapped = swap.connected;
        }
      }

      const state = await getSetupState(deps.db);
      state.cloudflareConfigured = true;
      await setSettingJson(deps.db, SETTINGS_SETUP_STATE, state, nowIso);
      await ctx.recordAudit(auth.principal.email, "setup.cloudflare.connected", resolvedDomain, {
        tunnelId: tunnel.tunnelId,
      });

      const finalAud =
        synced?.hqAud ?? (await getSettingJson<string>(deps.db, SETTINGS_CF_ACCESS_AUD));

      return c.json(
        {
          ok: true,
          zeroTrustActive: true,
          domain: resolvedDomain,
          hqUrl: `https://hq.${resolvedDomain}`,
          teamDomain: ztStatus.teamDomain,
          accessAudConfigured: Boolean(finalAud),
          zone: selectedZone,
          tunnelId: tunnel.tunnelId,
          permanentTunnelSwapped,
          swapScheduled,
        },
        200,
      );
    })
    .post("/preflight", async (c) => {
      const auth = await ctx.requireSetupOrOwnerAuth(c.req.raw.headers);
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const sysCfg = await getSystemConfig(deps.db);
      const probes: Array<{ id: string; name: string; ok: boolean; message: string }> = [];

      // Probe 1: Docker & VolumeOptions.Subpath
      try {
        const daemon = await deps.docker.inspectDaemon();
        probes.push({
          id: "docker_subpath",
          name: "Docker Daemon & Volume Subpath",
          ok: daemon.supportsVolumeSubpath,
          message: daemon.supportsVolumeSubpath
            ? `Docker ${daemon.serverVersion} supports VolumeOptions.Subpath`
            : `Docker ${daemon.serverVersion} is older than 26.0 (subpath unsupported)`,
        });
      } catch (error) {
        probes.push({
          id: "docker_subpath",
          name: "Docker Daemon & Volume Subpath",
          ok: false,
          message: error instanceof Error ? error.message : "Docker probe failed",
        });
      }

      // Probe 2: Caddy Unix Socket / HSTS
      try {
        const healthy = await deps.caddy.healthCheck();
        probes.push({
          id: "caddy_socket",
          name: "Caddy Unix Socket & HSTS",
          ok: healthy,
          message: healthy
            ? "Caddy Admin API is reachable over Unix socket"
            : "Caddy Admin Unix socket health check failed",
        });
      } catch (error) {
        probes.push({
          id: "caddy_socket",
          name: "Caddy Unix Socket & HSTS",
          ok: false,
          message: error instanceof Error ? error.message : "Caddy probe failed",
        });
      }

      // Probe 3: Tunnel / HTTPS
      if (sysCfg.mode === "local") {
        probes.push({
          id: "tunnel_https",
          name: "Tunnel / HTTPS",
          ok: true,
          message: "Local mode active (*.localhost); Cloudflare Tunnel skipped",
        });
      } else {
        const status = deps.cloudflared ? await deps.cloudflared.getStatus() : null;
        const ok = Boolean(status?.running && status.mode === "permanent");
        probes.push({
          id: "tunnel_https",
          name: "Tunnel / HTTPS",
          ok,
          message: ok
            ? "Permanent dockyard-cloudflared tunnel is running"
            : "Permanent dockyard-cloudflared tunnel is not running",
        });
      }

      // Probe 4: Cloudflare Access JWT / JWKS + AUD
      if (sysCfg.mode === "local") {
        probes.push({
          id: "cf_access_jwt",
          name: "Cloudflare Access JWT",
          ok: true,
          message: "Local mode active; localhost owner identity enabled",
        });
      } else {
        try {
          const team = sysCfg.cloudflareTeamDomain;
          const expectedAud = await getSettingJson<string>(deps.db, SETTINGS_CF_ACCESS_AUD);
          const jwks =
            deps.jwksOverride ??
            (team && deps.cloudflare ? await deps.cloudflare.fetchJwks(team) : { keys: [] });
          const ok = Boolean(team && jwks.keys.length > 0 && expectedAud);
          probes.push({
            id: "cf_access_jwt",
            name: "Cloudflare Access JWT",
            ok,
            message: ok
              ? `Fetched ${jwks.keys.length} RSA signing key(s) from ${team} and HQ AUD tag is configured`
              : !team || jwks.keys.length === 0
                ? "Missing Cloudflare Access team domain or empty JWKS"
                : "Cloudflare Access Application AUD tag is not configured yet (re-run Cloudflare connect)",
          });
        } catch (error) {
          probes.push({
            id: "cf_access_jwt",
            name: "Cloudflare Access JWT",
            ok: false,
            message: error instanceof Error ? error.message : "JWKS fetch failed",
          });
        }
      }

      // Probe 5: GitHub App & Webhook
      try {
        const ghId = await deps.vault.getSystemSecret("github_app_id");
        if (!ghId && sysCfg.mode === "local") {
          probes.push({
            id: "github_app",
            name: "GitHub App & Webhook",
            ok: true,
            message: "GitHub App optional in Local Mode (can be connected later)",
          });
        } else if (ghId && deps.github) {
          const jwt = await deps.github.mintAppJwt();
          probes.push({
            id: "github_app",
            name: "GitHub App & Webhook",
            ok: jwt.split(".").length === 3,
            message: `GitHub App #${ghId} RS256 JWT minting verified`,
          });
        } else {
          probes.push({
            id: "github_app",
            name: "GitHub App & Webhook",
            ok: false,
            message: "GitHub App credentials not configured",
          });
        }
      } catch (error) {
        probes.push({
          id: "github_app",
          name: "GitHub App & Webhook",
          ok: false,
          message: error instanceof Error ? error.message : "GitHub App probe failed",
        });
      }

      // Probe 6: Age Vault & Separate Keys Isolation
      try {
        await deps.vault.listSystemSecretKeys();
        const keyInsideData = isPathInsideDir(deps.keysDir, deps.dataDir);
        probes.push({
          id: "age_vault",
          name: "Age Vault & Key Isolation",
          ok: !keyInsideData,
          message: keyInsideData
            ? "Security violation: keysDir must be outside dataDir"
            : "AgeVault operational and master.key is isolated from dataDir",
        });
      } catch (error) {
        probes.push({
          id: "age_vault",
          name: "Age Vault & Key Isolation",
          ok: false,
          message: error instanceof Error ? error.message : "AgeVault probe failed",
        });
      }

      const passed = probes.every((p) => p.ok);
      const state = await getSetupState(deps.db);
      state.preflightPassed = passed;
      await setSettingJson(deps.db, SETTINGS_SETUP_STATE, state, clock.nowIso());

      return c.json({ passed, probes }, 200);
    })
    .post("/complete", async (c) => {
      const auth = await ctx.requireAuth(c.req.raw.headers, "setup");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const state = await getSetupState(deps.db);
      const nowIso = clock.nowIso();
      state.setupComplete = true;
      state.completedAt = nowIso;
      await setSettingJson(deps.db, SETTINGS_SETUP_STATE, state, nowIso);
      await clearSetupTokens(deps.db, nowIso);
      await deps.deployEngine.syncCaddyConfig().catch(() => {});
      await ctx.recordAudit(auth.principal.email, "setup.completed", "dockyard");

      return c.json(
        {
          ok: true,
          setupComplete: true,
          recoveryKeyConfirmed: state.recoveryKeyConfirmed,
          completedAt: nowIso,
        },
        200,
      );
    });
}
