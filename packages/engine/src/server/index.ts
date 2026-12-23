import { existsSync } from "node:fs";
import { join } from "node:path";
import { AgeVault, openDatabase } from "@dockyard/core";
import { inferWebhookChannel, WebhookAlertAdapter } from "../adapters/alert.ts";
import { ResticBackupAdapter } from "../adapters/backup.ts";
import { UnixSocketCaddyAdapter } from "../adapters/caddy.ts";
import { RealCloudflareAdapter } from "../adapters/cloudflare.ts";
import { UnixSocketDockerAdapter } from "../adapters/docker.ts";
import { RealGitHubAdapter } from "../adapters/github.ts";
import { PentestOrchestrator, RemotePentestAdapter } from "../adapters/pentest.ts";
import { CloudflaredManager } from "../runtime/cloudflared.ts";
import { createSystemClock } from "../runtime/defaults.ts";
import { DeployEngine } from "../runtime/deploy-machine.ts";
import { GitHubSyncEngine } from "../runtime/github-sync.ts";
import { Janitor } from "../runtime/janitor.ts";
import { MetricsCollector } from "../runtime/metrics-collector.ts";
import { SelfUpgrader } from "../runtime/self-upgrade.ts";
import { createDockyardServer } from "./app.ts";
import {
  getSetupState,
  getSystemConfig,
  mintSetupToken,
  SETTINGS_SYSTEM_CONFIG,
  setSettingJson,
} from "./auth.ts";

function parseCliFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) {
    return args[idx + 1];
  }
  return undefined;
}

export interface BootDockyardOptions {
  argv?: string[];
  env?: Record<string, string | undefined>;
}

/**
 * Production control-plane entrypoint supporting:
 * - `--upgrade` (ephemeral self-upgrade sidecar mode)
 * - `--unlock` (break-glass owner recovery & fresh setup token minting)
 * - `--setup-token` (mint/print a fresh 15-minute Setup Wizard URL while pre-setup)
 * - Normal control-plane boot (`Bun.serve`, SQLite WAL init, `AgeVault` auto-keygen
 *   in isolated `DOCKYARD_KEYS_DIR`, initial Caddy Unix-socket config push,
 *   Quick Tunnel if needed, Caddy event watcher, and background maintenance timers)
 */
export async function startDockyardControlPlane(options: BootDockyardOptions = {}) {
  const argv = options.argv ?? process.argv.slice(2);
  const env = options.env ?? process.env;

  const dataDir = env.DOCKYARD_DATA_DIR ?? "/data";
  const keysDir = env.DOCKYARD_KEYS_DIR ?? "/keys";
  const dockerSocket = env.DOCKYARD_DOCKER_SOCKET ?? "/var/run/docker.sock";
  const caddyAdminSocket = env.DOCKYARD_CADDY_ADMIN_SOCKET ?? "unix//run/caddy/admin.sock";
  const caddyAccessLogPath = env.DOCKYARD_CADDY_ACCESS_LOG ?? "/var/log/caddy/access.log";
  const hqDistDir = env.DOCKYARD_HQ_DIST_DIR;
  const startersDir = env.DOCKYARD_STARTERS_DIR;
  const guidesDir = env.DOCKYARD_GUIDES_DIR;
  const httpPort = Number.parseInt(env.DOCKYARD_HTTP_PORT ?? "8080", 10) || 8080;
  const port = Number.parseInt(env.PORT ?? env.DOCKYARD_PORT ?? "3000", 10);
  const host = env.DOCKYARD_HOST ?? "0.0.0.0";
  const commitSha = env.DOCKYARD_COMMIT ?? env.SOURCE_COMMIT ?? "dev";

  const clock = createSystemClock();
  const docker = new UnixSocketDockerAdapter({ socketPath: dockerSocket, diskUsagePath: dataDir });
  const factoryDbPath = join(dataDir, "factory.db");

  // Mode 1: Ephemeral `--upgrade` sidecar
  if (argv.includes("--upgrade")) {
    const targetImage = parseCliFlag(argv, "--target-image");
    const previousImage = parseCliFlag(argv, "--previous-image");
    const backupPath = parseCliFlag(argv, "--backup-path");
    const containerName = parseCliFlag(argv, "--container-name") ?? "dockyard";
    if (!targetImage || !backupPath) {
      throw new Error("--upgrade requires --target-image and --backup-path");
    }
    const upgrader = new SelfUpgrader({
      docker,
      factoryDbPath,
      backupDir: join(dataDir, "backups", "control-plane"),
      dockerSocketPath: dockerSocket,
      dockyardContainerName: containerName,
      clock,
    });
    const result = await upgrader.runUpgradeSidecar({
      targetImage,
      previousImage,
      backupPath,
      containerName,
    });
    if (!result.ok) {
      throw new Error(`Self-upgrade failed and rolled back: ${result.reason ?? "unknown"}`);
    }
    return { mode: "upgrade" as const, result };
  }

  // Open SQLite WAL DB and initialize isolated AgeVault
  const dbHandle = openDatabase(factoryDbPath, {
    backupDir: join(dataDir, "backups", "migrations"),
  });
  const vault = new AgeVault({
    vaultPath: join(dataDir, "secrets.enc"),
    masterKeyPath: join(keysDir, "master.key"),
  });
  await vault.ensureInitialized();

  // Mode 2: Break-glass `--unlock` owner recovery
  if (argv.includes("--unlock")) {
    const ownerEmailFlag = parseCliFlag(argv, "--owner-email");
    const sysCfg = await getSystemConfig(dbHandle.db);
    if (ownerEmailFlag) {
      await setSettingJson(
        dbHandle.db,
        SETTINGS_SYSTEM_CONFIG,
        { ...sysCfg, ownerEmail: ownerEmailFlag.trim().toLowerCase() },
        clock.nowIso(),
      );
    }
    const minted = await mintSetupToken(dbHandle.db, clock, 15);
    const localUrl = `http://hq.localhost:${httpPort}/setup?token=${minted.token}`;
    console.log(`[dockyard] Break-glass unlock token (valid 15m): ${minted.token}`);
    console.log(`[dockyard] Local unlock URL: ${localUrl}`);
    dbHandle.close();
    return { mode: "unlock" as const, token: minted.token, expiresAt: minted.expiresAt, localUrl };
  }

  // Mode 3: `--setup-token` prints/mints a fresh 15-minute Setup Wizard URL while pre-setup
  if (argv.includes("--setup-token")) {
    const setupState = await getSetupState(dbHandle.db);
    if (setupState.setupComplete) {
      console.log(
        "[dockyard] Setup is already complete. Use `dockyard --unlock` for break-glass recovery.",
      );
      dbHandle.close();
      return { mode: "setup-token" as const, alreadyComplete: true };
    }
    const minted = await mintSetupToken(dbHandle.db, clock, 15);
    const localUrl = `http://hq.localhost:${httpPort}/setup?token=${minted.token}`;
    const tempCloudflared = new CloudflaredManager({ docker, vault });
    const qtStatus = await tempCloudflared.getStatus().catch(() => null);
    const quickTunnelUrl = qtStatus?.quickTunnelUrl
      ? `${qtStatus.quickTunnelUrl}/setup?token=${minted.token}`
      : null;

    console.log(`[dockyard] Setup Wizard token (valid 15m, expires ${minted.expiresAt})`);
    console.log(`[dockyard] Local Setup URL:        ${localUrl}`);
    if (quickTunnelUrl) {
      console.log(`[dockyard] Quick Tunnel Setup URL: ${quickTunnelUrl}`);
    }
    dbHandle.close();
    return {
      mode: "setup-token" as const,
      alreadyComplete: false,
      token: minted.token,
      expiresAt: minted.expiresAt,
      localUrl,
      quickTunnelUrl,
    };
  }

  const sysCfg = await getSystemConfig(dbHandle.db);
  const setupState = await getSetupState(dbHandle.db);
  const caddy = new UnixSocketCaddyAdapter({ adminSocketPath: caddyAdminSocket });

  const alertAdapter = new WebhookAlertAdapter({
    getChannels: async () => {
      const cfg = await getSystemConfig(dbHandle.db);
      if (!cfg.alertConfig.enabled || !cfg.alertConfig.webhookUrl) {
        return [];
      }
      return [inferWebhookChannel(cfg.alertConfig.webhookUrl)];
    },
    clock,
  });

  const github = new RealGitHubAdapter({
    getCredentials: async () => {
      const appId = await vault.getSystemSecret("github_app_id");
      const privateKeyPem = await vault.getSystemSecret("github_app_pem");
      if (!appId || !privateKeyPem) {
        return null;
      }
      const installationId = await vault.getSystemSecret("github_installation_id");
      return { appId, privateKeyPem, installationId };
    },
    clock,
  });

  const cloudflare = new RealCloudflareAdapter({
    getApiToken: () => vault.getSystemSecret("cloudflare_api_token"),
    clock,
  });

  const cloudflared = new CloudflaredManager({
    docker,
    vault,
  });

  const deployEngine = new DeployEngine({
    db: dbHandle.db,
    vault,
    docker,
    caddy,
    clock,
    config: {
      mode: sysCfg.mode,
      domain: sysCfg.domain,
      lanDirect: sysCfg.lanDirect,
      syncSystemConfigFromDb: true,
      dockyardUpstream: env.DOCKYARD_UPSTREAM ?? `dockyard:${port}`,
      caddyAdminSocket,
      caddyAccessLogPath,
      dataDir,
      dataMountMode: env.DOCKYARD_DATA_MOUNT_MODE === "bind" ? "bind" : "volume",
    },
  });

  const githubSync = new GitHubSyncEngine({
    db: dbHandle.db,
    github,
    deployEngine,
    domain: sysCfg.domain,
    workspacesDir: join(dataDir, "workspaces"),
    clock,
    webhookSecretProvider: () => vault.getSystemSecret("github_webhook_secret"),
  });

  const pentestOrchestrator = new PentestOrchestrator({
    db: dbHandle.db,
    docker,
    github,
    clock,
  });

  const remotePentest = new RemotePentestAdapter({
    db: dbHandle.db,
    github,
    clock,
  });

  const restic = new ResticBackupAdapter({
    keysDir,
    getConfig: async () => {
      const cfg = await getSystemConfig(dbHandle.db);
      if (!cfg.backupConfig.enabled || !cfg.backupConfig.repositoryUrl) {
        return null;
      }
      const password = await vault.getSystemSecret("restic_password");
      if (!password) {
        return null;
      }
      return {
        repository: cfg.backupConfig.repositoryUrl,
        password,
        awsAccessKeyId: await vault.getSystemSecret("restic_aws_access_key_id"),
        awsSecretAccessKey: await vault.getSystemSecret("restic_aws_secret_access_key"),
      };
    },
  });

  const metricsCollector = new MetricsCollector({
    db: dbHandle.db,
    docker,
    alertAdapter,
    clock,
    domain: sysCfg.domain,
    accessLogPath: caddyAccessLogPath,
  });

  const janitor = new Janitor({
    db: dbHandle.db,
    docker,
    alertAdapter,
    clock,
    dataDir,
  });

  const selfUpgrader = new SelfUpgrader({
    docker,
    factoryDbPath,
    backupDir: join(dataDir, "backups", "control-plane"),
    dockerSocketPath: dockerSocket,
    clock,
  });

  const { app } = createDockyardServer({
    db: dbHandle.db,
    vault,
    docker,
    caddy,
    deployEngine,
    github,
    cloudflare,
    cloudflared,
    githubSync,
    pentestOrchestrator,
    remotePentest,
    restic,
    selfUpgrader,
    metricsCollector,
    janitor,
    alertAdapter,
    clock,
    dataDir,
    keysDir,
    commitSha,
    startersDir: startersDir && existsSync(startersDir) ? startersDir : undefined,
    guidesDir: guidesDir && existsSync(guidesDir) ? guidesDir : undefined,
    hqDistDir: hqDistDir && existsSync(hqDistDir) ? hqDistDir : undefined,
  });

  // Start HTTP server before pushing Caddy routes so dockyard:3000 is immediately reachable
  const server = Bun.serve({
    hostname: host,
    port,
    fetch: app.fetch,
  });

  console.log(`[dockyard] Control plane listening on http://${host}:${server.port}`);

  // Push initial Caddy config over Unix socket (retry briefly while dockyard-caddy boots)
  let caddySynced = false;
  for (let attempt = 0; attempt < 20; attempt++) {
    if (await caddy.healthCheck()) {
      try {
        await deployEngine.syncCaddyConfig();
        caddySynced = true;
        console.log("[dockyard] Loaded initial Caddy configuration over Unix socket");
      } catch (error) {
        console.warn(
          "[dockyard] Initial Caddy config load failed:",
          error instanceof Error ? error.message : String(error),
        );
      }
      break;
    }
    await Bun.sleep(250);
  }
  if (!caddySynced) {
    console.warn("[dockyard] Caddy Unix socket not reachable at boot; watcher will sync on start");
  }

  // Mint setup token & optionally boot Minute 0 Quick Tunnel if setup is not complete
  if (!setupState.setupComplete) {
    const minted = await mintSetupToken(dbHandle.db, clock, 15);
    const localSetupUrl = `http://hq.localhost:${httpPort}/setup?token=${minted.token}`;
    console.log("====================================================================");
    console.log("  Dockyard Setup Wizard Ready (token valid 15m)");
    console.log(`  Local:        ${localSetupUrl}`);
    console.log("  Refresh link: docker exec dockyard bun run /app/server.js --setup-token");
    console.log("====================================================================");
    if (env.DOCKYARD_QUICK_TUNNEL !== "false") {
      cloudflared
        .startQuickTunnel()
        .then((qt) => {
          console.log(`  Quick Tunnel: ${qt.quickTunnelUrl}/setup?token=${minted.token}`);
        })
        .catch((error) => {
          console.warn(
            "[dockyard] Quick Tunnel unavailable (continuing with local setup URL):",
            error instanceof Error ? error.message : String(error),
          );
        });
    }
  }

  // Start Caddy Docker event watcher & background timers
  const caddyWatcher = deployEngine.startCaddyWatcher();
  const timers: Array<ReturnType<typeof setInterval>> = [
    // 2-minute GitHub fallback polling loop
    setInterval(
      () => {
        void githubSync.pollAllApps().catch(() => {});
      },
      2 * 60 * 1000,
    ),
    // 5-minute preview idle sleep & metrics collection
    setInterval(
      () => {
        void deployEngine.sleepIdlePreviews().catch(() => {});
        void metricsCollector.ingestAccessLogs().catch(() => {});
        void metricsCollector.runUptimeChecks().catch(() => {});
      },
      5 * 60 * 1000,
    ),
    // Daily janitor & 30-day metrics prune
    setInterval(
      () => {
        void janitor.runMaintenance().catch(() => {});
        void metricsCollector.pruneOldMetrics(30).catch(() => {});
      },
      24 * 60 * 60 * 1000,
    ),
    // Nightly offsite restic backup (checks config dynamically)
    setInterval(
      () => {
        void (async () => {
          const cfg = await getSystemConfig(dbHandle.db);
          if (cfg.backupConfig.enabled && cfg.backupConfig.repositoryUrl) {
            await restic.backupDataDir(dataDir);
            await restic.prune({ keepDaily: 7, keepWeekly: 4, keepMonthly: 3 });
          }
        })().catch(() => {});
      },
      24 * 60 * 60 * 1000,
    ),
  ];

  const stop = () => {
    for (const timer of timers) {
      clearInterval(timer);
    }
    caddyWatcher.close();
    server.stop(true);
    dbHandle.close();
  };

  return { mode: "server" as const, server, app, stop };
}

if (import.meta.main) {
  void startDockyardControlPlane().catch((err) => {
    console.error("[dockyard] Fatal startup error:", err);
    process.exit(1);
  });
}
