import { z } from "zod";
import { syncCaddy } from "./deploy.ts";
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

export async function provision(deps: ServerDeps, data: z.infer<typeof SetupSchema>) {
  const { store, secrets, cloudflare: cf, docker } = deps;
  const before = store.getConfig();
  if (before.mode !== "unconfigured") throw new Error("Already configured");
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
  const policy = (name: string, hostname: string, mode: "private" | "public" = "private") =>
    cf.syncAccessApp(ctx, {
      name,
      hostname,
      mode,
      ownerEmail,
      allowlistEmails: [],
      existingAppId: null,
    });
  const hq = await policy("Dockyard HQ", `hq.${domain}`);
  const wildcard = await policy(`Dockyard Previews (*.${domain})`, `*.${domain}`);
  if (!hq.aud || !wildcard.aud) throw new Error("Missing Access audiences");
  await policy("Dockyard GitHub webhook", `hq.${domain}/api/webhooks/github`, "public");
  const tunnel = await cf.ensureTunnel(ctx, `http://${deps.caddyContainer}:8080`);
  const live = {
    ...base,
    mode: "live" as const,
    domain,
    cfTokenEnc: secrets.encrypt(cfToken),
    cfAccountId: accountId,
    cfZoneId: zoneId,
    cfTunnelId: tunnel.tunnelId,
    cfTunnelTokenEnc: secrets.encrypt(tunnel.tunnelToken),
    cfTeamDomain: team,
    cfHqAccessAppId: hq.appId ?? undefined,
    cfHqAud: hq.aud,
    webhookPolicyReady: true,
    cfWildcardAccessAppId: wildcard.appId ?? undefined,
    cfWildcardAccessAud: wildcard.aud,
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
