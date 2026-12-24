import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeAccessMode, parseAppYaml } from "./app-yaml.ts";
import { buildCaddyfile, type CaddyClient } from "./caddy.ts";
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

export async function deployApp(
  ctx: DeployContext,
  opts: {
    slug: string;
    kind: "prod" | "preview";
    ref?: string;
    sha?: string;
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
    const ghToken = cfg.githubTokenEnc ? ctx.secrets.decrypt(cfg.githubTokenEnc) : "";
    const { sha, cloneLog } = await cloneRepo(app.repo, ref, tmpDir, ghToken);
    logs.push(cloneLog);
    record.sha = sha;

    let currentApp = app;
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

    const shortSha = sha.slice(0, 8);
    const imageTag = `dockyard/${app.slug}:${shortSha}`;
    logs.push(`Building ${imageTag}...`);
    const buildLog = await ctx.docker.build({ contextDir: tmpDir, tag: imageTag, sha });
    logs.push(buildLog);

    const appNetwork = `dockyard-app-${app.slug}`;
    await ctx.docker.ensureNetwork(appNetwork);
    await ctx.docker.connectNetwork(ctx.caddyContainer, appNetwork).catch(() => {});

    const safeRef = ref.replace(/[^a-z0-9-]/gi, "-").toLowerCase();
    const containerName =
      opts.kind === "prod"
        ? `dockyard-${app.slug}-${shortSha}`
        : `dockyard-preview-${app.slug}-${safeRef}`;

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
      labels: {
        "dockyard.managed": "true",
        "dockyard.slug": app.slug,
        "dockyard.kind": opts.kind,
        "dockyard.sha": sha,
      },
      extraNetworks: [ctx.controlNetwork],
    });

    await ctx.docker.waitForHttpHealth(containerName, currentApp.port, currentApp.healthcheck);
    logs.push(`Healthcheck passed (${currentApp.healthcheck}).`);

    const scheme = cfg.mode === "live" ? "https" : "http";
    const portSuffix = cfg.mode === "live" ? "" : ":8080";
    const host =
      opts.kind === "prod" ? `${app.slug}.${cfg.domain}` : `${safeRef}--${app.slug}.${cfg.domain}`;
    const url = `${scheme}://${host}${portSuffix}`;

    const prevContainer = currentApp.activeContainer;
    if (opts.kind === "prod") {
      currentApp = ctx.store.upsertApp({
        ...currentApp,
        activeSha: sha,
        activeContainer: containerName,
        status: "running",
      });
    }

    ctx.store.updateDeploy(deployId, {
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
      await ctx.docker.stopAndRemove(preview.containerName);
    }
    ctx.store.updateDeploy(preview.id, { status: "stopped" });
    stopped++;
  }
  if (stopped > 0) {
    await syncCaddy(ctx).catch(() => {});
  }
  return stopped;
}

async function cloneRepo(
  repo: string,
  ref: string,
  destDir: string,
  token: string,
): Promise<{ sha: string; cloneLog: string }> {
  const args = ["git"];
  if (token) {
    const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
    args.push("-c", `http.extraHeader=Authorization: Basic ${basic}`);
  }
  args.push("clone", "--depth", "1", "--branch", ref, `https://github.com/${repo}.git`, destDir);

  const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(`git clone ${repo}@${ref} failed: ${stderr.trim() || stdout.trim()}`);
  }

  const rev = Bun.spawn(["git", "-C", destDir, "rev-parse", "HEAD"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const sha = (await new Response(rev.stdout).text()).trim();
  await rev.exited;
  return { sha: sha || "unknown", cloneLog: `Cloned ${repo}@${ref} (${sha.slice(0, 8)})` };
}
