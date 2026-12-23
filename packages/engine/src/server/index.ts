import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { AgeVault, type DockyardMode, openDatabase } from "@dockyard/core";
import { inferWebhookChannel, WebhookAlertAdapter } from "../adapters/alert.ts";
import { ResticBackupAdapter } from "../adapters/backup.ts";
import { UnixSocketCaddyAdapter } from "../adapters/caddy.ts";
import { RealCloudflareAdapter } from "../adapters/cloudflare.ts";
import { type EngineDockerAdapter, UnixSocketDockerAdapter } from "../adapters/docker.ts";
import { RealGitHubAdapter } from "../adapters/github.ts";
import { PentestOrchestrator } from "../adapters/pentest.ts";
import { CLOUDFLARE_TUNNEL_TOKEN_VAULT_KEY, CloudflaredManager } from "../runtime/cloudflared.ts";
import { createSystemClock } from "../runtime/defaults.ts";
import { DeployEngine } from "../runtime/deploy-machine.ts";
import { GitHubSyncEngine } from "../runtime/github-sync.ts";
import { Janitor } from "../runtime/janitor.ts";
import { MetricsCollector } from "../runtime/metrics-collector.ts";
import { SelfUpgrader } from "../runtime/self-upgrade.ts";
import { createDockyardServer } from "./app.ts";
import {
  DEFAULT_SETUP_TOKEN_TTL_MINUTES,
  getSetupState,
  getSystemConfig,
  mintSetupToken,
  resetSetupState,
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

export interface SelfContainerResolution {
  selfContainerId: string | null;
  dataVolumeName: string;
}

export type CloudflaredBootAction = "permanent" | "quick" | "none";

export interface CloudflaredBootDecisionInput {
  setupComplete: boolean;
  mode: DockyardMode;
  hasPermanentTunnelToken: boolean;
  quickTunnelEnabled: boolean;
}

/**
 * Determines which Cloudflare Tunnel action to perform on control-plane boot.
 * Preserves/restores the permanent tunnel whenever Cloudflare mode already has
 * a tunnel token in the vault (even if Setup Wizard hasn't finished yet) so a
 * restart/upgrade never clobbers a configured permanent tunnel with a Quick Tunnel.
 */
export function decideCloudflaredBootAction(
  input: CloudflaredBootDecisionInput,
): CloudflaredBootAction {
  if (input.mode === "cloudflare" && input.hasPermanentTunnelToken) {
    return "permanent";
  }
  if (!input.setupComplete && input.quickTunnelEnabled) {
    return "quick";
  }
  return "none";
}

/**
 * Dynamically inspects the running `dockyard` container (when running inside Docker)
 * to discover:
 * 1. Its own container ID (for attaching to app/preview/pentest networks across Docker bridge isolation)
 * 2. The exact Docker named volume mounted at `dataDir` (e.g. `dockyard_data` or `<project>_dockyard_data`)
 *    so `VolumeOptions.Subpath` always targets the real mounted volume even under `docker compose -p custom`.
 */
export async function resolveSelfContainerAndDataVolume(
  docker: EngineDockerAdapter,
  options: {
    dataDir: string;
    env?: Record<string, string | undefined>;
    inDocker?: boolean;
  },
): Promise<SelfContainerResolution> {
  const env = options.env ?? process.env;
  const explicitVolume = env.DOCKYARD_DATA_VOLUME?.trim() || null;
  const dockyardName = env.DOCKYARD_CONTAINER?.trim() || "dockyard";
  const inDocker =
    options.inDocker ?? (Boolean(env.DOCKYARD_SELF_CONTAINER) || existsSync("/.dockerenv"));

  let selfContainerId: string | null = null;
  let inspectedVolumeName: string | null = null;

  if (inDocker) {
    const candidates = Array.from(
      new Set(
        [env.DOCKYARD_SELF_CONTAINER?.trim(), env.HOSTNAME?.trim(), dockyardName].filter(
          (c): c is string => Boolean(c),
        ),
      ),
    );
    const normalizedDataDir = resolve(options.dataDir);

    for (const candidate of candidates) {
      const inspected = await docker.inspectContainer(candidate).catch(() => null);
      if (!inspected) {
        continue;
      }
      selfContainerId = inspected.id || inspected.name;
      const dataMount = inspected.mounts.find(
        (m) => m.type === "volume" && resolve(m.target) === normalizedDataDir,
      );
      if (dataMount?.type === "volume" && dataMount.volumeName) {
        inspectedVolumeName = dataMount.volumeName;
      }
      break;
    }
  }

  return {
    selfContainerId,
    dataVolumeName: explicitVolume ?? inspectedVolumeName ?? "dockyard_data",
  };
}

export interface BootDockyardOptions {
  argv?: string[];
  env?: Record<string, string | undefined>;
}

/**
 * Production control-plane entrypoint supporting:
 * - `--upgrade` (ephemeral self-upgrade sidecar mode)
 * - `--unlock` (break-glass owner recovery & fresh setup token minting)
 * - `--setup-token` (mint/print a fresh 60-minute Setup Wizard URL while pre-setup)
 * - `--reset-setup [--force]` (reset Setup Wizard state/config/secrets & mint a fresh 60-minute setup token)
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
  const dockyardContainerName = env.DOCKYARD_CONTAINER?.trim() || "dockyard";
  const caddyContainerName = env.DOCKYARD_CADDY_CONTAINER?.trim() || "dockyard-caddy";

  const clock = createSystemClock();
  const docker = new UnixSocketDockerAdapter({ socketPath: dockerSocket, diskUsagePath: dataDir });
  const factoryDbPath = join(dataDir, "factory.db");

  // Mode 1: Ephemeral `--upgrade` sidecar
  if (argv.includes("--upgrade")) {
    const targetImage = parseCliFlag(argv, "--target-image");
    const previousImage = parseCliFlag(argv, "--previous-image");
    const backupPath = parseCliFlag(argv, "--backup-path");
    const containerName = parseCliFlag(argv, "--container-name") ?? dockyardContainerName;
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
    const minted = await mintSetupToken(dbHandle.db, clock, DEFAULT_SETUP_TOKEN_TTL_MINUTES);
    const localUrl = `http://hq.localhost:${httpPort}/setup?token=${minted.token}`;
    console.log(
      `[dockyard] Break-glass unlock token (valid ${DEFAULT_SETUP_TOKEN_TTL_MINUTES}m): ${minted.token}`,
    );
    console.log(`[dockyard] Local unlock URL: ${localUrl}`);
    dbHandle.close();
    return { mode: "unlock" as const, token: minted.token, expiresAt: minted.expiresAt, localUrl };
  }

  // Mode 3: `--setup-token` prints/mints a fresh 60-minute Setup Wizard URL while pre-setup
  if (argv.includes("--setup-token")) {
    const setupState = await getSetupState(dbHandle.db);
    if (setupState.setupComplete) {
      console.log(
        "[dockyard] Setup is already complete. Use `dockyard --unlock` for break-glass recovery.",
      );
      dbHandle.close();
      return { mode: "setup-token" as const, alreadyComplete: true };
    }
    const minted = await mintSetupToken(dbHandle.db, clock, DEFAULT_SETUP_TOKEN_TTL_MINUTES);
    const localUrl = `http://hq.localhost:${httpPort}/setup?token=${minted.token}`;
    const tempCloudflared = new CloudflaredManager({
      docker,
      vault,
      caddyContainerName,
      caddyOriginUrl: `http://${caddyContainerName}:8080`,
    });
    const qtStatus = await tempCloudflared.getStatus().catch(() => null);
    const quickTunnelUrl = qtStatus?.quickTunnelUrl
      ? `${qtStatus.quickTunnelUrl}/setup?token=${minted.token}`
      : null;

    console.log(
      `[dockyard] Setup Wizard token (valid ${DEFAULT_SETUP_TOKEN_TTL_MINUTES}m, expires ${minted.expiresAt})`,
    );
    console.log(`[dockyard] Local Setup URL:        ${localUrl}`);
    if (quickTunnelUrl) {
      console.log(`[dockyard] Quick Tunnel Setup URL: ${quickTunnelUrl}`);
    } else if (env.DOCKYARD_QUICK_TUNNEL !== "false") {
      console.log(
        "[dockyard] Quick Tunnel is still starting — run `docker exec dockyard dockyard --setup-token` again in a few seconds or check `docker compose logs dockyard`.",
      );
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

  // Mode 4: `--reset-setup [--force]` resets onboarding state, config & setup secrets
  if (argv.includes("--reset-setup")) {
    const force = argv.includes("--force");
    const resetResult = await resetSetupState({
      db: dbHandle.db,
      vault,
      clock,
      force,
      ttlMinutes: DEFAULT_SETUP_TOKEN_TTL_MINUTES,
    });
    if (!resetResult.ok) {
      console.error(`[dockyard] ${resetResult.error}`);
      dbHandle.close();
      throw new Error(resetResult.error);
    }

    const localUrl = `http://hq.localhost:${httpPort}/setup?token=${resetResult.token}`;
    const tempCloudflared = new CloudflaredManager({
      docker,
      vault,
      caddyContainerName,
      caddyOriginUrl: `http://${caddyContainerName}:8080`,
    });
    const qtStatus = await tempCloudflared.getStatus().catch(() => null);
    const quickTunnelUrl = qtStatus?.quickTunnelUrl
      ? `${qtStatus.quickTunnelUrl}/setup?token=${resetResult.token}`
      : null;

    console.log(
      `[dockyard] Setup state reset cleanly (removed ${resetResult.deletedSecrets.length} setup secret(s)).`,
    );
    console.log(
      `[dockyard] Fresh Setup Wizard token (valid ${DEFAULT_SETUP_TOKEN_TTL_MINUTES}m, expires ${resetResult.expiresAt})`,
    );
    console.log(`[dockyard] Local Setup URL:        ${localUrl}`);
    if (quickTunnelUrl) {
      console.log(`[dockyard] Quick Tunnel Setup URL: ${quickTunnelUrl}`);
    }
    console.log(
      "[dockyard] If dockyard-cloudflared was already swapped to a permanent tunnel, run `docker compose restart dockyard` to bring back the Quick Tunnel.",
    );
    dbHandle.close();
    return {
      mode: "reset-setup" as const,
      deletedSecrets: resetResult.deletedSecrets,
      token: resetResult.token,
      expiresAt: resetResult.expiresAt,
      localUrl,
      quickTunnelUrl,
    };
  }

  const sysCfg = await getSystemConfig(dbHandle.db);
  const setupState = await getSetupState(dbHandle.db);
  const caddy = new UnixSocketCaddyAdapter({ adminSocketPath: caddyAdminSocket });
  const { selfContainerId, dataVolumeName } = await resolveSelfContainerAndDataVolume(docker, {
    dataDir,
    env,
  });
  console.log(
    `[dockyard] Runtime mount config: mode=${env.DOCKYARD_DATA_MOUNT_MODE === "bind" ? "bind" : "volume"}, volume=${dataVolumeName}, selfContainer=${selfContainerId ? selfContainerId.slice(0, 12) : "host"}`,
  );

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
    caddyContainerName,
    caddyOriginUrl: `http://${caddyContainerName}:8080`,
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
      dockyardUpstream: env.DOCKYARD_UPSTREAM ?? `${dockyardContainerName}:${port}`,
      caddyContainerName,
      selfContainerId,
      caddyAdminSocket,
      caddyAccessLogPath,
      dataDir,
      dataMountMode: env.DOCKYARD_DATA_MOUNT_MODE === "bind" ? "bind" : "volume",
      dataVolumeName,
    },
  });

  const getLiveDomain = async () => (await getSystemConfig(dbHandle.db)).domain;

  const githubSync = new GitHubSyncEngine({
    db: dbHandle.db,
    github,
    deployEngine,
    domain: sysCfg.domain,
    getDomain: getLiveDomain,
    workspacesDir: join(dataDir, "workspaces"),
    clock,
    webhookSecretProvider: () => vault.getSystemSecret("github_webhook_secret"),
  });

  const pentestOrchestrator = new PentestOrchestrator({
    db: dbHandle.db,
    docker,
    vault,
    github,
    clock,
    selfContainerId,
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
    getDomain: getLiveDomain,
    accessLogPath: caddyAccessLogPath,
  });

  const janitor = new Janitor({
    db: dbHandle.db,
    docker,
    alertAdapter,
    clock,
    dataDir,
    caddyContainerName,
    selfContainerId,
  });

  const selfUpgrader = new SelfUpgrader({
    docker,
    factoryDbPath,
    backupDir: join(dataDir, "backups", "control-plane"),
    dockerSocketPath: dockerSocket,
    dockyardContainerName,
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
    restic,
    selfUpgrader,
    metricsCollector,
    janitor,
    alertAdapter,
    clock,
    dataDir,
    keysDir,
    caddyContainerName,
    selfContainerId,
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
        await deployEngine.reattachAndReloadCaddy();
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

  const hasPermanentTunnelToken =
    sysCfg.mode === "cloudflare" &&
    Boolean(await vault.getSystemSecret(CLOUDFLARE_TUNNEL_TOKEN_VAULT_KEY));
  const cloudflaredBootAction = decideCloudflaredBootAction({
    setupComplete: setupState.setupComplete,
    mode: sysCfg.mode,
    hasPermanentTunnelToken,
    quickTunnelEnabled: env.DOCKYARD_QUICK_TUNNEL !== "false",
  });

  // Mint setup token & print setup URLs if setup is not complete
  let mintedSetupToken: string | null = null;
  if (!setupState.setupComplete) {
    const minted = await mintSetupToken(dbHandle.db, clock, DEFAULT_SETUP_TOKEN_TTL_MINUTES);
    mintedSetupToken = minted.token;
    const localSetupUrl = `http://hq.localhost:${httpPort}/setup?token=${minted.token}`;
    console.log("====================================================================");
    console.log(`  Dockyard Setup Wizard Ready (token valid ${DEFAULT_SETUP_TOKEN_TTL_MINUTES}m)`);
    console.log(`  Local:        ${localSetupUrl}`);
    if (cloudflaredBootAction === "permanent") {
      console.log(`  Permanent:    https://hq.${sysCfg.domain}/setup`);
    }
    console.log("  Refresh link: docker exec dockyard dockyard --setup-token");
    console.log("====================================================================");
  }

  if (cloudflaredBootAction === "permanent") {
    // Ensure permanent Cloudflare Tunnel container & net-tunnel attachment after host/container restart
    void (async () => {
      const status = await cloudflared.getStatus().catch(() => null);
      if (!status?.running || status.mode !== "permanent") {
        await cloudflared.swapToPermanentTunnel();
        console.log("[dockyard] Restored permanent Cloudflare Tunnel container");
      }
    })().catch((error) => {
      console.warn(
        "[dockyard] Failed to verify permanent Cloudflare Tunnel on boot:",
        error instanceof Error ? error.message : String(error),
      );
    });
  } else if (cloudflaredBootAction === "quick" && mintedSetupToken) {
    const setupToken = mintedSetupToken;
    cloudflared
      .startQuickTunnel()
      .then((qt) => {
        console.log(`  Quick Tunnel: ${qt.quickTunnelUrl}/setup?token=${setupToken}`);
      })
      .catch((error) => {
        console.warn(
          "[dockyard] Quick Tunnel unavailable (continuing with local setup URL):",
          error instanceof Error ? error.message : String(error),
        );
      });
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
