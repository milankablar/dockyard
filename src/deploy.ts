import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeAccessMode, parseAppYaml } from "./app-yaml.ts";
import {
  buildCaddyfile,
  type CaddyClient,
  formatPreviewHost,
  formatPreviewLabel,
} from "./caddy.ts";
import type { CloudflareClient } from "./cloudflare.ts";
import type { Store } from "./db.ts";
import type { DockerClient } from "./docker.ts";
import type { SecretBox } from "./secrets.ts";
import type { AppRecord, DeployRecord } from "./types.ts";

export interface DeployContext {
  store: Store;
  secrets: SecretBox;
  docker: DockerClient;
  caddy: CaddyClient;
  cloudflare: CloudflareClient;
  caddyContainer: string;
  dockyardUpstream: string;
  controlNetwork: string;
  dataVolumePrefix: string;
}

const appLocks = new Map<string, Promise<unknown>>();

function withAppLock<T>(slug: string, fn: () => Promise<T>): Promise<T> {
  const prev = appLocks.get(slug) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  const tail = next.finally(() => {
    if (appLocks.get(slug) === tail) appLocks.delete(slug);
  });
  appLocks.set(slug, tail);
  return next;
}

export async function syncCaddy(ctx: DeployContext): Promise<void> {
  const caddyfile = buildCaddyfile({
    config: ctx.store.getConfig(),
    apps: ctx.store.listApps(),
    previews: ctx.store.listActivePreviews(),
    dockyardUpstream: ctx.dockyardUpstream,
  });
  await ctx.caddy.apply(caddyfile);
}

export async function syncCloudflareAccessForApp(
  ctx: DeployContext,
  app: AppRecord,
): Promise<AppRecord> {
  const cfg = ctx.store.getConfig();
  if (cfg.mode !== "live" || !cfg.cfTokenEnc || !cfg.cfAccountId || !cfg.cfZoneId) {
    return app;
  }
  const token = ctx.secrets.decrypt(cfg.cfTokenEnc);
  const res = await ctx.cloudflare.syncAccessApp(
    { token, accountId: cfg.cfAccountId, zoneId: cfg.cfZoneId, domain: cfg.domain },
    {
      name: `Dockyard: ${app.slug}`,
      hostname: `${app.slug}.${cfg.domain}`,
      mode: app.accessMode,
      ownerEmail: cfg.ownerEmail,
      allowlistEmails: app.allowlistEmails,
      existingAppId: app.cfAccessAppId,
    },
  );
  return ctx.store.upsertApp({ ...app, cfAccessAppId: res.appId });
}

export async function deleteCloudflareAccessForApp(
  ctx: DeployContext,
  app: AppRecord,
): Promise<void> {
  const cfg = ctx.store.getConfig();
  if (
    cfg.mode !== "live" ||
    !app.cfAccessAppId ||
    !cfg.cfTokenEnc ||
    !cfg.cfAccountId ||
    !cfg.cfZoneId
  ) {
    return;
  }
  const token = ctx.secrets.decrypt(cfg.cfTokenEnc);
  await ctx.cloudflare.deleteAccessApp(
    { token, accountId: cfg.cfAccountId, zoneId: cfg.cfZoneId, domain: cfg.domain },
    app.cfAccessAppId,
  );
}

export async function reconcileOnStartup(
  ctx: DeployContext,
  opts?: { caddyRetries?: number; retryDelayMs?: number },
): Promise<{
  interrupted: { deploys: number; scans: number };
  networksConnected: number;
  caddySynced: boolean;
}> {
  const interrupted = ctx.store.failInterruptedRuns();
  const cfg = ctx.store.getConfig();
  let networksConnected = 0;

  for (const app of ctx.store.listApps()) {
    if (!app.activeContainer) continue;
    const net = `dockyard-app-${app.slug}`;
    await ctx.docker.ensureNetwork(net).catch(() => {});
    await ctx.docker
      .connectNetwork(ctx.caddyContainer, net)
      .then(() => {
        networksConnected++;
      })
      .catch(() => {});
  }

  if (cfg.mode === "live" && cfg.cfTunnelTokenEnc) {
    const tunnelToken = ctx.secrets.decrypt(cfg.cfTunnelTokenEnc);
    await ctx.docker.ensureCloudflared(tunnelToken, ctx.controlNetwork).catch(() => {});
  }

  const retries = opts?.caddyRetries ?? 10;
  const delayMs = opts?.retryDelayMs ?? 1_000;
  let caddySynced = false;
  for (let i = 0; i < retries; i++) {
    try {
      await syncCaddy(ctx);
      caddySynced = true;
      break;
    } catch {
      if (i < retries - 1) await Bun.sleep(delayMs);
    }
  }

  return { interrupted, networksConnected, caddySynced };
}

export async function deployApp(
  ctx: DeployContext,
  opts: {
    slug: string;
    kind: "prod" | "preview";
    ref?: string;
    sha?: string;
    useExistingImage?: boolean;
  },
): Promise<DeployRecord> {
  return withAppLock(opts.slug, () => deployAppLocked(ctx, opts));
}

async function deployAppLocked(
  ctx: DeployContext,
  opts: {
    slug: string;
    kind: "prod" | "preview";
    ref?: string;
    sha?: string;
    useExistingImage?: boolean;
  },
): Promise<DeployRecord> {
  const app = ctx.store.getApp(opts.slug);
  if (!app) throw new Error(`Unknown app "${opts.slug}"`);

  const cfg = ctx.store.getConfig();
  const ref = opts.ref || app.branch || "main";
  const deployId = crypto.randomBytes(6).toString("hex");
  const now = new Date().toISOString();

  const record: DeployRecord = {
    id: deployId,
    slug: app.slug,
    kind: opts.kind,
    ref,
    sha: opts.sha || "head",
    status: "building",
    containerName: null,
    url: null,
    log: "",
    createdAt: now,
    finishedAt: null,
  };
  ctx.store.insertDeploy(record);
  if (opts.kind === "prod") {
    ctx.store.upsertApp({ ...app, status: "building" });
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `dockyard-build-${app.slug}-`));
  const logs: string[] = [];

  try {
    let currentApp = app;
    let sha = opts.sha ?? "";
    let imageTag = "";
    const canReuseSha = Boolean(opts.useExistingImage && sha && /^[0-9a-f]{7,40}$/i.test(sha));

    if (canReuseSha) {
      const candidateTag = `dockyard/${app.slug}:${sha.slice(0, 8)}`;
      if (await ctx.docker.imageExists(candidateTag)) {
        imageTag = candidateTag;
        logs.push(`Reusing existing image ${imageTag} for rollback.`);
      }
    }

    if (!imageTag) {
      const ghToken = cfg.githubTokenEnc ? ctx.secrets.decrypt(cfg.githubTokenEnc) : "";
      const cloned = await cloneRepo(app.repo, ref, tmpDir, ghToken);
      sha = cloned.sha;
      logs.push(cloned.cloneLog);

      const yamlPath = path.join(tmpDir, "app.yaml");
      if (fs.existsSync(yamlPath)) {
        const parsed = parseAppYaml(fs.readFileSync(yamlPath, "utf8"));
        currentApp = ctx.store.upsertApp({
          ...currentApp,
          port: parsed.runtime.port,
          healthcheck: parsed.runtime.healthcheck,
          dbMode: parsed.runtime.db,
          memory: parsed.runtime.memory,
          feedbackEnabled: parsed.feedback,
          accessMode:
            currentApp.activeSha === null
              ? normalizeAccessMode(parsed.access.default)
              : currentApp.accessMode,
        });
      }

      imageTag = `dockyard/${app.slug}:${sha.slice(0, 8)}`;
      logs.push(`Building ${imageTag}...`);
      const buildLog = await ctx.docker.build({ contextDir: tmpDir, tag: imageTag, sha });
      logs.push(buildLog);
    }

    ctx.store.updateDeploy(deployId, { sha });

    const shortSha = sha.slice(0, 8);
    const appNetwork = `dockyard-app-${app.slug}`;
    await ctx.docker.ensureNetwork(appNetwork);
    await ctx.docker.connectNetwork(ctx.caddyContainer, appNetwork).catch(() => {});

    const previewLabel = formatPreviewLabel(app.slug, ref);
    const containerName =
      opts.kind === "prod"
        ? `dockyard-${app.slug}-${shortSha}`
        : `dockyard-preview-${previewLabel}`;

    const envPlain = ctx.secrets.decryptMap(currentApp.envEnc);
    envPlain.PORT = String(currentApp.port);
    envPlain.SOURCE_COMMIT = sha;
    envPlain.DOCKYARD_COMMIT = sha;

    const dataVolume =
      opts.kind === "prod" && currentApp.dbMode === "sqlite"
        ? `${ctx.dataVolumePrefix}_${app.slug}_data`
        : undefined;

    logs.push(`Starting container ${containerName}...`);
    await ctx.docker.startContainer({
      name: containerName,
      image: imageTag,
      network: appNetwork,
      memory: currentApp.memory,
      env: envPlain,
      dataVolume,
      restartPolicy: opts.kind === "prod" ? "unless-stopped" : "no",
      labels: {
        "dockyard.managed": "true",
        "dockyard.slug": app.slug,
        "dockyard.kind": opts.kind,
        "dockyard.sha": sha,
      },
    });

    await ctx.docker.waitForHttpHealth(containerName, currentApp.port, currentApp.healthcheck, {
      probeContainer: ctx.caddyContainer,
    });
    logs.push(`Healthcheck passed (${currentApp.healthcheck}).`);

    const scheme = cfg.mode === "live" ? "https" : "http";
    const portSuffix = cfg.mode === "live" ? "" : ":8080";
    const host =
      opts.kind === "prod"
        ? `${app.slug}.${cfg.domain}`
        : formatPreviewHost(app.slug, ref, cfg.domain);
    const url = `${scheme}://${host}${portSuffix}`;

    const prevContainer = currentApp.activeContainer;
    if (opts.kind === "prod") {
      currentApp = ctx.store.upsertApp({
        ...currentApp,
        activeSha: sha,
        activeContainer: containerName,
        status: "running",
      });
      ctx.store.markDeploysStopped(app.slug, "prod", { exceptId: deployId });
    } else {
      ctx.store.markDeploysStopped(app.slug, "preview", { ref, exceptId: deployId });
    }

    ctx.store.updateDeploy(deployId, {
      sha,
      status: "running",
      containerName,
      url,
      log: logs.join("\n"),
      finishedAt: new Date().toISOString(),
    });

    await syncCaddy(ctx).catch((err) => {
      logs.push(
        `Warning: Caddy reload skipped: ${err instanceof Error ? err.message : String(err)}`,
      );
    });

    if (opts.kind === "prod") {
      await syncCloudflareAccessForApp(ctx, currentApp).catch((err) => {
        logs.push(
          `Warning: Cloudflare Access sync failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
      if (prevContainer && prevContainer !== containerName) {
        await ctx.docker.stopAndRemove(prevContainer);
      }
    }

    const final = ctx.store.getDeploy(deployId);
    if (!final) throw new Error("Deploy record missing after update");
    return final;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logs.push(`ERROR: ${msg}`);
    ctx.store.updateDeploy(deployId, {
      status: "failed",
      log: logs.join("\n"),
      finishedAt: new Date().toISOString(),
    });
    if (opts.kind === "prod") {
      const latest = ctx.store.getApp(app.slug);
      if (latest) {
        ctx.store.upsertApp({
          ...latest,
          status: latest.activeContainer ? "running" : "failed",
        });
      }
    }
    throw err;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function stopPreview(ctx: DeployContext, slug: string, ref: string): Promise<number> {
  return withAppLock(slug, async () => {
    const matching = ctx.store.listActivePreviews().filter((p) => p.slug === slug && p.ref === ref);
    for (const p of matching) {
      if (p.containerName) {
        await ctx.docker.stopAndRemove(p.containerName).catch(() => {});
      }
      ctx.store.updateDeploy(p.id, { status: "stopped" });
    }
    if (matching.length > 0) {
      await syncCaddy(ctx).catch(() => {});
    }
    return matching.length;
  });
}

export async function reapIdlePreviews(
  ctx: DeployContext,
  maxAgeMs = 30 * 60 * 1000,
): Promise<number> {
  const now = Date.now();
  let stopped = 0;
  for (const preview of ctx.store.listActivePreviews()) {
    const ts = Date.parse(preview.finishedAt ?? preview.createdAt);
    if (Number.isNaN(ts) || now - ts < maxAgeMs) continue;
    if (preview.containerName) {
      await ctx.docker.stopAndRemove(preview.containerName).catch(() => {});
    }
    ctx.store.updateDeploy(preview.id, { status: "stopped" });
    stopped++;
  }
  if (stopped > 0) {
    await syncCaddy(ctx).catch(() => {});
  }
  return stopped;
}

async function runGit(args: string[], cwd?: string): Promise<{ stdout: string; stderr: string }> {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(`git ${args[0]} failed: ${stderr.trim() || stdout.trim()}`);
  }
  return { stdout, stderr };
}

export async function cloneRepo(
  repo: string,
  ref: string,
  destDir: string,
  token: string,
): Promise<{ sha: string; cloneLog: string }> {
  const authArgs = token
    ? [
        "-c",
        `http.extraHeader=Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
      ]
    : [];
  const url = `https://github.com/${repo}.git`;

  if (/^[0-9a-f]{40}$/i.test(ref)) {
    // Raw commit SHA cannot be passed to `git clone --branch`.
    await runGit(["init", "-q"], destDir);
    await runGit(["remote", "add", "origin", url], destDir);
    await runGit([...authArgs, "fetch", "--depth", "1", "origin", ref], destDir);
    await runGit(["checkout", "-q", "FETCH_HEAD"], destDir);
  } else {
    await runGit([...authArgs, "clone", "--depth", "1", "--branch", ref, url, destDir]);
  }

  const { stdout } = await runGit(["-C", destDir, "rev-parse", "HEAD"]);
  const sha = stdout.trim() || "unknown";
  return { sha, cloneLog: `Cloned ${repo}@${ref} (${sha.slice(0, 8)})` };
}
