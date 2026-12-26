import { z } from "zod";
import { syncCaddy, syncCloudflareAccessForApp, withAppLock } from "./deploy.ts";
import { generateToken, hashToken } from "./secrets.ts";
import type { ServerDeps } from "./server.ts";

export const SetupSchema = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("local"),
    ownerEmail: z.string().min(1).default("local@localhost"),
    githubToken: z.string().optional(),
  }),
  z.object({
    mode: z.literal("live"),
    domain: z
      .string()
      .trim()
      .toLowerCase()
      .max(240)
      .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/),
    ownerEmail: z.string().email(),
    githubToken: z.string().min(10),
    cfToken: z.string().min(10),
  }),
]);

export const localModeAllowed = () => process.env.DOCKYARD_ALLOW_LOCAL_MODE === "true";

async function syncControlPlane(
  deps: ServerDeps,
  ctx: { accountId: string; zoneId: string; domain: string; token: string },
  ownerEmail: string,
  existing: { hq?: string | null; wildcard?: string | null } = {},
) {
  const policy = (
    name: string,
    hostname: string,
    mode: "private" | "public" = "private",
    id?: string | null,
  ) =>
    deps.cloudflare.syncAccessApp(ctx, {
      name,
      hostname,
      mode,
      ownerEmail,
      allowlistEmails: [],
      existingAppId: id ?? null,
    });
  const hq = await policy("Dockyard HQ", `hq.${ctx.domain}`, "private", existing.hq);
  const wildcard = await policy(
    `Dockyard Previews (*.${ctx.domain})`,
    `*.${ctx.domain}`,
    "private",
    existing.wildcard,
  );
  if (!hq.aud || !wildcard.aud) throw new Error("Missing Access audiences");
  await policy("Dockyard GitHub webhook", `hq.${ctx.domain}/api/webhooks/github`, "public");
  const tunnel = await deps.cloudflare.ensureTunnel(ctx, `http://${deps.caddyContainer}:8080`);
  return {
    tunnel,
    config: {
      cfAccountId: ctx.accountId,
      cfZoneId: ctx.zoneId,
      cfTunnelId: tunnel.tunnelId,
      cfTunnelTokenEnc: deps.secrets.encrypt(tunnel.tunnelToken),
      cfHqAccessAppId: hq.appId ?? undefined,
      cfHqAud: hq.aud,
      webhookPolicyReady: true,
      cfWildcardAccessAppId: wildcard.appId ?? undefined,
      cfWildcardAccessAud: wildcard.aud,
    },
  };
}

export async function provision(deps: ServerDeps, data: z.infer<typeof SetupSchema>) {
  const { store, secrets, cloudflare: cf, docker } = deps;
  const before = store.getConfig();
  if (before.mode !== "unconfigured") throw new Error("Already configured");
  if (data.mode === "local" && !localModeAllowed()) throw new Error("Local mode is disabled");
  const apiToken = generateToken("dy");
  const webhookSecret = generateToken("whsec");
  const token = data.githubToken?.trim();
  if (token) await deps.github.verifyToken(token);
  const base = {
    ...before,
    mode: data.mode,
    ownerEmail: data.ownerEmail,
    apiTokenHash: hashToken(apiToken),
    githubWebhookSecretEnc: secrets.encrypt(webhookSecret),
    githubTokenEnc: token ? secrets.encrypt(token) : undefined,
  };
  const response = { ok: true, mode: data.mode, apiToken, webhookSecret };
  if (data.mode === "local") {
    if (deps.requireProxy) await syncCaddy(deps, base);
    store.saveConfig(base);
    return response;
  }
  const { domain, cfToken, ownerEmail } = data;
  const { accountId, zoneId } = await cf.resolveZone(cfToken, domain);
  const team = await cf.getTeamDomain(cfToken, accountId);
  const ctx = { accountId, zoneId, domain, token: cfToken };
  const { tunnel, config } = await syncControlPlane(deps, ctx, ownerEmail);
  const live = {
    ...base,
    mode: "live" as const,
    domain,
    cfTokenEnc: secrets.encrypt(cfToken),
    cfTeamDomain: team,
    ...config,
  };
  await syncCaddy(deps, live);
  try {
    await docker.ensureCloudflared(tunnel.tunnelToken, deps.controlNetwork, { forceRestart: true });
    await cf.waitForTunnel(ctx, tunnel.tunnelId);
    await syncCaddy(deps, live);
    store.saveConfig(live);
  } catch (error) {
    await syncCaddy(deps, before);
    throw error;
  }
  const hqUrl = `https://hq.${domain}`;
  return { ...response, hqUrl, webhookUrl: `${hqUrl}/api/webhooks/github` };
}

export async function resyncCloudflare(deps: ServerDeps) {
  const { store, secrets, cloudflare: cf, docker } = deps;
  const cfg = store.getConfig();
  if (cfg.mode !== "live") throw new Error("Cloudflare re-sync requires Live mode");
  if (!cfg.cfTokenEnc) throw new Error("Cloudflare token not configured");
  const token = secrets.decrypt(cfg.cfTokenEnc);
  const { accountId, zoneId } =
    cfg.cfAccountId && cfg.cfZoneId
      ? { accountId: cfg.cfAccountId, zoneId: cfg.cfZoneId }
      : await cf.resolveZone(token, cfg.domain);
  const team = cfg.cfTeamDomain || (await cf.getTeamDomain(token, accountId));
  const ctx = { accountId, zoneId, domain: cfg.domain, token };
  const { tunnel, config } = await syncControlPlane(deps, ctx, cfg.ownerEmail, {
    hq: cfg.cfHqAccessAppId,
    wildcard: cfg.cfWildcardAccessAppId,
  });
  store.saveConfig({ cfTeamDomain: team, ...config });
  await docker.ensureCloudflared(tunnel.tunnelToken, deps.controlNetwork, {
    forceRestart: cfg.cfTunnelId !== tunnel.tunnelId,
  });
  let appsSynced = 0;
  for (const app of store.listApps()) {
    await withAppLock(app.slug, async () => {
      const cur = store.getApp(app.slug);
      if (!cur) return;
      store.upsertApp(await syncCloudflareAccessForApp(deps, cur, cur.publicPaths));
      appsSynced++;
    });
  }
  await syncCaddy(deps);
  return { ok: true, appsSynced };
}
