import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseAppYaml } from "./app-yaml.ts";
import { buildCaddyfile, type CaddyClient, formatPreviewHost } from "./caddy.ts";
import type { CloudflareClient } from "./cloudflare.ts";
import type { Store } from "./db.ts";
import type { DockerClient } from "./docker.ts";
import { serialize } from "./locks.ts";
import type { SecretBox } from "./secrets.ts";
import { cloneRepo, Ref, Sha } from "./source.ts";
import type { AppRecord, DeployRecord, Runtime, SystemConfig } from "./types.ts";

export interface DeployContext {
  requireProxy?: boolean;
  store: Store;
  secrets: SecretBox;
  docker: DockerClient;
  caddy: CaddyClient;
  cloudflare: CloudflareClient;
  caddyContainer: string;
  dockyardUpstream: string;
  controlNetwork: string;
  dataVolumePrefix: string;
  checkout?: typeof cloneRepo;
}

export { cloneRepo };
export const withAppLock = <T>(slug: string, fn: () => Promise<T>) => serialize(`app:${slug}`, fn);
const routes = <T>(fn: () => Promise<T>) => serialize("routes", fn);
export const localSuffix = () => `:${process.env.DOCKYARD_HTTP_PORT || "8080"}`;

interface Change {
  config?: SystemConfig;
  app?: AppRecord;
  preview?: DeployRecord;
  removeSlug?: string;
  removePreviews?: string[];
}

async function apply(ctx: DeployContext, change: Change = {}) {
  const apps = ctx.store
    .listApps()
    .filter((a) => a.slug !== change.removeSlug)
    .map((a) => (a.slug === change.app?.slug ? change.app : a));
  const previews = ctx.store
    .listActivePreviews()
    .filter((d) => d.slug !== change.removeSlug && !change.removePreviews?.includes(d.id));
  if (change.preview) previews.unshift(change.preview);
  await ctx.caddy.apply(
    buildCaddyfile({
      bind: ctx.requireProxy
        ? await ctx.docker.controlAddress(ctx.caddyContainer, ctx.controlNetwork)
        : undefined,
      apps,
      previews,
      config: change.config ?? ctx.store.getConfig(),
      dockyardUpstream: ctx.dockyardUpstream,
    }),
  );
}

// Serialize across slugs because Caddy swaps the complete route table.
async function publish(ctx: DeployContext, change: Change, commit: () => void) {
  return routes(async () => {
    try {
      await apply(ctx, change);
      ctx.store.sqlite.transaction(commit)();
    } catch (error) {
      await apply(ctx).catch(() => console.warn("Route restoration pending reconciliation"));
      throw error;
    }
  });
}
export const syncCaddy = (ctx: DeployContext, config?: SystemConfig) =>
  routes(() => apply(ctx, { config }));

export async function syncCloudflareAccessForApp(
  ctx: DeployContext,
  app: AppRecord,
  prevPublicPaths?: string[],
): Promise<AppRecord> {
  const cfg = ctx.store.getConfig();
  if (cfg.mode !== "live") return app;
  if (!cfg.cfTokenEnc || !cfg.cfAccountId || !cfg.cfZoneId)
    throw new Error("Cloudflare configuration incomplete");
  const token = ctx.secrets.decrypt(cfg.cfTokenEnc);
  const cfCtx = { token, accountId: cfg.cfAccountId, zoneId: cfg.cfZoneId, domain: cfg.domain };
  const hostname = `${app.slug}.${cfg.domain}`;
  const res = await ctx.cloudflare.syncAccessApp(cfCtx, {
    name: `Dockyard: ${app.slug}`,
    hostname,
    mode: app.accessMode,
    ownerEmail: cfg.ownerEmail,
    allowlistEmails: app.allowlistEmails,
    existingAppId: app.cfAccessAppId,
  });
  if (!res.appId || !res.aud) throw new Error("Missing Cloudflare app identity");
  const nextPaths = app.accessMode === "public" ? [] : (app.publicPaths ?? []);
  if (nextPaths.length > 0 || (prevPublicPaths?.length ?? 0) > 0) {
    await ctx.cloudflare.syncPublicPathApps(cfCtx, {
      slug: app.slug,
      hostname,
      ownerEmail: cfg.ownerEmail,
      publicPaths: nextPaths,
    });
  }
  return { ...app, cfAccessAppId: res.appId, audience: res.aud };
}

export async function deleteCloudflareAccessForApp(
  ctx: DeployContext,
  app: AppRecord,
): Promise<void> {
  const cfg = ctx.store.getConfig();
  if (cfg.mode !== "live" || !cfg.cfTokenEnc || !cfg.cfAccountId || !cfg.cfZoneId) {
    return;
  }
  const token = ctx.secrets.decrypt(cfg.cfTokenEnc);
  const cfCtx = { token, accountId: cfg.cfAccountId, zoneId: cfg.cfZoneId, domain: cfg.domain };
  if ((app.publicPaths?.length ?? 0) > 0) {
    await ctx.cloudflare.syncPublicPathApps(cfCtx, {
      slug: app.slug,
      hostname: `${app.slug}.${cfg.domain}`,
      ownerEmail: cfg.ownerEmail,
      publicPaths: [],
    });
  }
  if (app.cfAccessAppId) {
    await ctx.cloudflare.deleteAccessApp(cfCtx, app.cfAccessAppId);
  }
}

interface ReleaseRequest {
  slug: string;
  kind: "prod" | "preview";
  ref?: string;
  sha?: string;
  useExistingImage?: boolean;
  sourceRef?: string;
}

export function deployApp(ctx: DeployContext, opts: ReleaseRequest) {
  return withAppLock(opts.slug, () => release(ctx, opts));
}

const now = () => new Date().toISOString();
const network = (slug: string, preview = false) =>
  `dockyard-${preview ? "preview-" : "app-"}${slug}`;

async function prepare(
  ctx: DeployContext,
  app: AppRecord,
  opts: ReleaseRequest,
  dir: string,
  ref: string,
  id: string,
) {
  const cfg = ctx.store.getConfig();
  if (opts.useExistingImage && opts.sha) {
    const sha = Sha.parse(opts.sha);
    const prior = ctx.store.releaseBySha(app.slug, sha);
    if (!prior) throw new Error("Rollback target is not a successful production release");
    if (prior.image && prior.runtime && (await ctx.docker.imageExists(prior.image))) {
      return { sha, image: prior.image, runtime: prior.runtime };
    }
  }
  const token = cfg.githubTokenEnc ? ctx.secrets.decrypt(cfg.githubTokenEnc) : "";
  const { sha } = await (ctx.checkout ?? cloneRepo)(app.repo, opts.sourceRef ?? ref, dir, token);
  if (opts.sha && sha !== opts.sha) throw new Error("Ref changed since delivery");
  const file = path.join(dir, "app.yaml");
  if (!fs.lstatSync(file).isFile()) throw new Error("app.yaml must be a regular file");
  const manifest = parseAppYaml(fs.readFileSync(file, "utf8"));
  if (manifest.access.protected_paths.length)
    throw new Error(
      "protected_paths is unsupported. Use private/allowlist with access.public_paths instead.",
    );
  app.requiredEnv = [...manifest.env.required];
  const { db, ...runtime } = manifest.runtime;
  const settings: Runtime = {
    ...runtime,
    dbMode: db,
    feedbackEnabled: manifest.feedback,
    publicPaths: Array.from(new Set(manifest.access.public_paths)),
    required: manifest.env.required,
  };
  if (opts.kind === "prod") checkEnv(app, settings);
  const image = `dockyard/${app.slug}:${sha}-${id}`;
  await ctx.docker.build({ contextDir: dir, tag: image, sha });
  return { sha, image, runtime: settings };
}

function checkEnv(app: AppRecord, runtime: Runtime) {
  const missing = runtime.required.filter((k) => !Object.hasOwn(app.envEnc, k));
  if (missing.length) throw new Error(`Missing required secrets: ${missing.join(", ")}`);
}

async function collect(ctx: DeployContext, slug: string) {
  for (const retired of ctx.store.retired()) {
    if (retired.slug !== slug) continue;
    await ctx.docker.stopAndRemove(retired.name);
    ctx.store.forget(retired.name);
  }
}

export async function retryCleanup(ctx: DeployContext) {
  const slugs = new Set(ctx.store.retired().map((row) => row.slug));
  for (const slug of slugs) await withAppLock(slug, () => collect(ctx, slug));
}

export function rollback(ctx: DeployContext, slug: string) {
  return withAppLock(slug, async () => {
    const app = ctx.store.getApp(slug);
    const prev = app && ctx.store.previousRelease(slug, app.activeSha);
    if (!prev) throw new Error("No previous production release");
    return release(ctx, {
      slug,
      kind: "prod",
      ref: prev.sha,
      sha: prev.sha,
      useExistingImage: true,
    });
  });
}

async function release(ctx: DeployContext, opts: ReleaseRequest): Promise<DeployRecord> {
  const { store, docker } = ctx;
  const app = store.getApp(opts.slug);
  if (!app) throw new Error("Unknown app");
  if (store.unfinished().some((d) => d.slug === app.slug))
    throw new Error("Recovery pending. Restart HQ to reconcile the previous release.");
  await collect(ctx, app.slug);
  const preview = opts.kind === "preview";
  const cfg = store.getConfig();
  const ref = Ref.parse(opts.ref ?? app.branch);
  const id = crypto.randomBytes(8).toString("hex");
  const name = `dockyard-${preview ? "preview-" : ""}${app.slug}-${id}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dockyard-build-"));
  const record: DeployRecord = {
    id,
    slug: app.slug,
    kind: opts.kind,
    ref,
    sha: opts.sha ?? "head",
    status: "building",
    containerName: null,
    url: null,
    log: "Preparing release",
    createdAt: now(),
    finishedAt: null,
  };
  store.insertDeploy(record);
  let paused = false;
  let staged = false;
  let committed = false;
  const old = app.activeContainer;
  const steps: string[] = [];
  try {
    const { sha, image, runtime } = await prepare(ctx, app, opts, dir, ref, id);
    store.updateDeploy(id, { sha, log: "Checking image" });
    await docker.assertNonRoot(image);
    if (!preview) checkEnv(app, runtime);
    if (!preview && old && app.dbMode === "sqlite" && runtime.dbMode !== "sqlite")
      throw new Error("Cannot detach a live SQLite volume automatically");
    const net = network(app.slug, preview);
    await docker.ensureNetwork(net);
    await docker.connectNetwork(ctx.caddyContainer, net);
    const env = preview
      ? Object.fromEntries(runtime.required.map((k) => [k, "preview-placeholder"]))
      : ctx.secrets.decryptMap(app.envEnc);
    const volume =
      !preview && runtime.dbMode === "sqlite"
        ? `${ctx.dataVolumePrefix}_${app.slug}_data`
        : undefined;
    const previous = preview
      ? store.listActivePreviews().filter((p) => p.slug === app.slug && p.ref === ref)
      : [];
    let candidate = {
      ...app,
      ...runtime,
      requiredEnv: [...runtime.required],
      activeContainer: name,
      activeSha: sha,
      status: "running" as const,
    };
    if (!preview) {
      const policy = await syncCloudflareAccessForApp(ctx, candidate, app.publicPaths);
      candidate = { ...candidate, cfAccessAppId: policy.cfAccessAppId, audience: policy.audience };
    }
    store.stage(id, name, runtime, image);
    staged = true;
    if (volume && old && app.dbMode === "sqlite") {
      paused = true;
      await docker.power("stop", old);
      await docker.snapshot(volume);
      steps.push("Saved stopped SQLite volume before migration");
    }
    await docker.startContainer({
      name,
      image,
      network: net,
      memory: runtime.memory,
      env: { ...env, PORT: String(runtime.port), SOURCE_COMMIT: sha, DOCKYARD_COMMIT: sha },
      dataVolume: volume,
      restartPolicy: "no",
      labels: {
        "dockyard.managed": "true",
        "dockyard.slug": app.slug,
        "dockyard.kind": opts.kind,
        "dockyard.sha": sha,
      },
    });
    await docker.waitForHttpHealth(name, runtime.port, runtime.healthcheck, {
      probeContainer: ctx.caddyContainer,
      expectedSha: sha,
    });
    steps.push(`Health confirmed for ${sha}`);
    if (!preview) {
      if (app.accessMode !== "private" || (runtime.publicPaths?.length ?? 0) > 0)
        await docker.checkExposure(name, sha);
      await docker.persist(name);
    }
    const host = preview
      ? formatPreviewHost(app.slug, ref, cfg.domain)
      : `${app.slug}.${cfg.domain}`;
    const url = cfg.mode === "live" ? `https://${host}` : `http://${host}${localSuffix()}`;
    const live: DeployRecord = {
      ...record,
      sha,
      url,
      image,
      runtime,
      containerName: name,
      status: "running",
      log: steps.join("\n"),
      finishedAt: now(),
    };
    await publish(
      ctx,
      preview ? { preview: live, removePreviews: previous.map((p) => p.id) } : { app: candidate },
      () => {
        store.retire(app.slug, preview ? previous.map((p) => p.containerName) : [old]);
        if (!preview) store.upsertApp(candidate);
        store.markDeploysStopped(app.slug, opts.kind, {
          ref: preview ? ref : undefined,
          exceptId: id,
        });
        store.updateDeploy(id, live);
      },
    );
    committed = true;
    await collect(ctx, app.slug).catch(() =>
      steps.push("Container cleanup pending. HQ will retry."),
    );
    live.log = steps.join("\n");
    store.updateDeploy(id, { log: live.log });
    return live;
  } catch (error) {
    if (committed) throw error;
    steps.push(error instanceof Error ? error.message : "Release failed");
    let recovered = true;
    try {
      if (staged) await docker.stopAndRemove(name);
      if (paused && old) await docker.power("start", old);
    } catch {
      recovered = false;
      steps.push("Recovery pending. Check Docker before resuming writes.");
    }
    store.updateDeploy(id, {
      status: recovered ? "failed" : "building",
      finishedAt: now(),
      log: steps.join("\n"),
    });
    if (!preview && !old) store.upsertApp({ ...app, status: "failed" });
    throw error;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export async function changeAccess(
  ctx: DeployContext,
  slug: string,
  policy: Pick<AppRecord, "accessMode" | "allowlistEmails">,
) {
  return withAppLock(slug, async () => {
    const current = ctx.store.getApp(slug);
    if (!current) throw new Error("Unknown app");
    if (ctx.store.getConfig().mode === "live" && policy.accessMode !== "private") {
      if (!current.activeContainer || !current.activeSha)
        throw new Error("Deploy privately before widening access");
      await ctx.docker.checkExposure(current.activeContainer, current.activeSha);
      await ctx.docker.waitForHttpHealth(
        current.activeContainer,
        current.port,
        current.healthcheck,
        { probeContainer: ctx.caddyContainer, expectedSha: current.activeSha },
      );
    }
    const updated = await syncCloudflareAccessForApp(
      ctx,
      { ...current, ...policy },
      current.publicPaths,
    );
    try {
      await publish(ctx, { app: updated }, () => ctx.store.upsertApp(updated));
    } catch (error) {
      await syncCloudflareAccessForApp(
        ctx,
        { ...current, cfAccessAppId: updated.cfAccessAppId },
        updated.publicPaths,
      );
      throw error;
    }
    return updated;
  });
}

export function stopPreview(ctx: DeployContext, slug: string, ref: string, expiredBefore?: number) {
  return withAppLock(slug, async () => {
    const rows = ctx.store
      .listActivePreviews()
      .filter(
        (d) =>
          d.slug === slug &&
          d.ref === ref &&
          (expiredBefore === undefined ||
            Date.parse(d.touchedAt ?? d.finishedAt ?? d.createdAt) < expiredBefore),
      );
    if (!rows.length) return 0;
    await publish(ctx, { removePreviews: rows.map((d) => d.id) }, () => {
      ctx.store.retire(
        slug,
        rows.map((d) => d.containerName),
      );
      for (const d of rows) ctx.store.updateDeploy(d.id, { status: "stopped" });
    });
    await collect(ctx, slug);
    return rows.length;
  });
}

export async function reapIdlePreviews(ctx: DeployContext, maxAgeMs = 1800000) {
  let n = 0;
  const cutoff = Date.now() - maxAgeMs;
  for (const d of ctx.store.listActivePreviews())
    n += await stopPreview(ctx, d.slug, d.ref, cutoff);
  return n;
}

export function deleteApp(ctx: DeployContext, slug: string) {
  return withAppLock(slug, async () => {
    const app = ctx.store.getApp(slug);
    if (!app) return;
    const previews = ctx.store.listActivePreviews().filter((d) => d.slug === slug);
    await deleteCloudflareAccessForApp(ctx, app);
    await publish(ctx, { removeSlug: slug }, () => {
      ctx.store.retire(slug, [app.activeContainer, ...previews.map((p) => p.containerName)]);
      ctx.store.deleteApp(slug);
    });
    await collect(ctx, slug);
    for (const net of [network(slug), network(slug, true)]) {
      await ctx.docker.disconnectNetwork(ctx.caddyContainer, net);
      await ctx.docker.removeNetwork(net);
    }
  });
}

export async function pruneUnusedImages(ctx: DeployContext): Promise<{ removed: string[] }> {
  const keep = new Set<string>();
  for (const app of ctx.store.listApps()) {
    if (app.activeSha) {
      const active = ctx.store
        .listDeploys(app.slug, 100)
        .find((d) => d.kind === "prod" && d.status === "running" && d.sha === app.activeSha);
      if (active?.image) keep.add(active.image);
      keep.add(`dockyard/${app.slug}:${app.activeSha.slice(0, 8)}`);
    }
    const prev = ctx.store.previousRelease(app.slug, app.activeSha);
    if (prev?.image) keep.add(prev.image);
  }
  for (const preview of ctx.store.listActivePreviews()) {
    if (preview.image) keep.add(preview.image);
  }
  return ctx.docker.pruneImages(keep);
}

export async function reconcileRoutes(ctx: DeployContext) {
  const nets = new Set<string>();
  for (const a of ctx.store.listApps()) if (a.activeContainer) nets.add(network(a.slug));
  for (const p of ctx.store.listActivePreviews()) nets.add(network(p.slug, Boolean(p.runtime)));
  for (const net of nets) {
    await ctx.docker.ensureNetwork(net);
    await ctx.docker.connectNetwork(ctx.caddyContainer, net);
  }
  await syncCaddy(ctx);
  return nets.size;
}

export async function reconcileOnStartup(
  ctx: DeployContext,
  opts?: { caddyRetries?: number; retryDelayMs?: number },
) {
  const { store, docker } = ctx;
  for (const d of store.unfinished()) {
    if (!d.containerName) continue;
    await docker.stopAndRemove(d.containerName);
    const a = store.getApp(d.slug);
    if (
      d.kind === "prod" &&
      a?.dbMode === "sqlite" &&
      a.activeContainer &&
      !(await docker.isContainerRunning(a.activeContainer))
    )
      await docker.power("start", a.activeContainer);
  }
  const interrupted = store.failInterruptedRuns();
  await retryCleanup(ctx);
  const cfg = store.getConfig();
  for (const p of store.listActivePreviews()) {
    if (!p.runtime || !p.containerName || !(await docker.isContainerRunning(p.containerName))) {
      if (p.containerName) await docker.stopAndRemove(p.containerName);
      store.updateDeploy(p.id, { status: "stopped" });
    }
  }
  if (cfg.mode === "live" && cfg.cfAccountId && cfg.cfZoneId && cfg.cfTokenEnc) {
    for (const app of store.listApps()) {
      if (app.activeContainer && !app.audience)
        store.upsertApp(await syncCloudflareAccessForApp(ctx, app));
    }
    if (!cfg.webhookPolicyReady) {
      await ctx.cloudflare.syncAccessApp(
        {
          token: ctx.secrets.decrypt(cfg.cfTokenEnc),
          accountId: cfg.cfAccountId,
          zoneId: cfg.cfZoneId,
          domain: cfg.domain,
        },
        {
          hostname: `hq.${cfg.domain}/api/webhooks/github`,
          name: "Dockyard GitHub webhook",
          mode: "public",
          ownerEmail: cfg.ownerEmail,
          allowlistEmails: [],
          existingAppId: null,
        },
      );
      store.saveConfig({ webhookPolicyReady: true });
    }
  }
  if (cfg.mode === "live" && cfg.cfTunnelTokenEnc) {
    await docker.ensureCloudflared(ctx.secrets.decrypt(cfg.cfTunnelTokenEnc), ctx.controlNetwork);
  }
  let networksConnected = 0;
  for (let i = 0; i < (opts?.caddyRetries ?? 10); i++) {
    try {
      networksConnected = await reconcileRoutes(ctx);
      return { networksConnected, interrupted, caddySynced: true };
    } catch {
      await Bun.sleep(opts?.retryDelayMs ?? 1000);
    }
  }
  return { networksConnected, interrupted, caddySynced: false };
}
