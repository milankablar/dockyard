import path from "node:path";
import { CaddyClient } from "./caddy.ts";
import { CloudflareClient } from "./cloudflare.ts";
import { Store } from "./db.ts";
import {
  pruneUnusedImages,
  reapIdlePreviews,
  reconcileOnStartup,
  reconcileRoutes,
  retryCleanup,
} from "./deploy.ts";
import { DockerClient } from "./docker.ts";
import { GitHubClient } from "./github.ts";
import { SecretBox } from "./secrets.ts";
import { createServer } from "./server.ts";
import { syncGitHubApps } from "./sync.ts";

const port = Number(process.env.PORT ?? "3000");
const hostname = process.env.DOCKYARD_HOST ?? "127.0.0.1";
const dataDir = process.env.DOCKYARD_DATA_DIR ?? path.resolve("data");
const keysDir = process.env.DOCKYARD_KEYS_DIR ?? path.resolve("keys");
const webDistDir = process.env.DOCKYARD_WEB_DIR ?? path.resolve("dist/web");

const store = new Store(path.join(dataDir, "dockyard.db"));
const secrets = new SecretBox(keysDir);
const docker = new DockerClient();
const caddy = new CaddyClient(process.env.DOCKYARD_CADDY_ADMIN_SOCKET ?? "/run/caddy/admin.sock");
const cloudflare = new CloudflareClient();
const github = new GitHubClient();

const caddyContainer = process.env.DOCKYARD_CADDY_CONTAINER ?? "dockyard-caddy";
const dockyardUpstream = process.env.DOCKYARD_UPSTREAM ?? "dockyard:3000";
const controlNetwork = process.env.DOCKYARD_CONTROL_NETWORK ?? "dockyard_control";
const dataVolumePrefix = process.env.DOCKYARD_VOLUME_PREFIX ?? "dockyard";

const requireProxy = Boolean(process.env.DOCKYARD_CADDY_ADMIN_SOCKET);
const server = createServer({
  requireProxy,
  store,
  secrets,
  docker,
  caddy,
  cloudflare,
  github,
  webDistDir,
  commitSha: process.env.SOURCE_COMMIT ?? process.env.DOCKYARD_COMMIT ?? "dev",
  caddyContainer,
  dockyardUpstream,
  controlNetwork,
  dataVolumePrefix,
});

const deployCtx = {
  requireProxy,
  store,
  secrets,
  docker,
  caddy,
  cloudflare,
  caddyContainer,
  dockyardUpstream,
  controlNetwork,
  dataVolumePrefix,
};

if (requireProxy) {
  const state = await reconcileOnStartup(deployCtx);
  if (!state.caddySynced) throw new Error("Unable to restore Caddy routes");
  let busy = false;
  setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      await reconcileRoutes(deployCtx);
      await reapIdlePreviews(deployCtx);
      await retryCleanup(deployCtx);
    } catch {
      console.warn("Reconciliation failed. Retrying in 30s.");
    } finally {
      busy = false;
    }
  }, 30000);
}
setInterval(
  () => {
    void pruneUnusedImages(deployCtx).catch((err) =>
      console.warn("Daily image prune failed:", err instanceof Error ? err.message : err),
    );
  },
  24 * 60 * 60 * 1000,
);
const runAutoSync = () => {
  const cfg = store.getConfig();
  if (cfg.mode === "unconfigured" || !cfg.githubTokenEnc) return;
  void syncGitHubApps({ ...deployCtx, github })
    .then((r) => {
      if (r.added.length) console.log(`GitHub auto-sync added: ${r.added.join(", ")}`);
    })
    .catch((e) => console.warn("GitHub auto-sync failed:", e instanceof Error ? e.message : e));
};
setTimeout(runAutoSync, 10_000);
setInterval(runAutoSync, 120_000);
Bun.serve({
  port,
  hostname,
  fetch: server.fetch,
  idleTimeout: 60,
  maxRequestBodySize: 2 * 1024 * 1024,
});
console.log(`Dockyard v2 listening on http://${hostname}:${port}`);
