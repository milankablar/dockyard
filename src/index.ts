import path from "node:path";
import { CaddyClient } from "./caddy.ts";
import { CloudflareClient } from "./cloudflare.ts";
import { Store } from "./db.ts";
import { reapIdlePreviews, reconcileOnStartup } from "./deploy.ts";
import { DockerClient } from "./docker.ts";
import { GitHubClient } from "./github.ts";
import { SecretBox } from "./secrets.ts";
import { createServer } from "./server.ts";

const port = Number(process.env.PORT ?? "3000");
const hostname = process.env.DOCKYARD_HOST ?? "0.0.0.0";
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

const server = createServer({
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

// Reconcile routes, Docker app networks, interrupted runs, and cloudflared after restarts/reboots.
void reconcileOnStartup(deployCtx)
  .then((res) => {
    console.log(
      `Startup reconciliation complete (networks=${res.networksConnected}, caddySynced=${res.caddySynced}, interruptedDeploys=${res.interrupted.deploys})`,
    );
  })
  .catch((err) => {
    console.error("Startup reconciliation warning:", err instanceof Error ? err.message : err);
  });

// Auto-sleep idle preview containers every 5 minutes (30m idle TTL).
setInterval(
  () => {
    void reapIdlePreviews(deployCtx).catch(() => {});
  },
  5 * 60 * 1000,
);

Bun.serve({ port, hostname, fetch: server.fetch });
console.log(`Dockyard v2 listening on http://${hostname}:${port}`);
