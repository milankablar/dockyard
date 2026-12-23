import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import type { Clock, Logger } from "@dockyard/core";
import type {
  ContainerMountSpec,
  DockerContainerInspection,
  EngineDockerAdapter,
} from "../adapters/docker.ts";
import { createNoopLogger, createSystemClock } from "./defaults.ts";
import type { HealthcheckFetcher, HealthcheckTarget } from "./deploy-machine.ts";
import { SqliteBackupManager } from "./sqlite-backup.ts";

export const DEFAULT_DOCKYARD_CONTAINER_NAME = "dockyard";
export const DEFAULT_UPGRADE_HEALTH_TIMEOUT_MS = 30_000;
export const DEFAULT_UPGRADE_HEALTH_INTERVAL_MS = 250;

export interface SelfUpgraderOptions {
  docker: EngineDockerAdapter;
  backupManager?: SqliteBackupManager;
  clock?: Clock;
  logger?: Logger;
  dockyardContainerName?: string;
  dockyardPort?: number;
  healthcheckPath?: string;
  factoryDbPath: string;
  backupDir: string;
  dockerSocketPath?: string;
  healthcheckTimeoutMs?: number;
  healthcheckIntervalMs?: number;
  healthcheckFetcher?: HealthcheckFetcher;
  resolveHealthcheckUrl?: (target: HealthcheckTarget) => string;
}

export interface StartUpgradeResult {
  backupPath: string;
  previousImage: string;
  targetImage: string;
  sidecarContainerId: string;
  sidecarContainerName: string;
}

export interface RunUpgradeSidecarOptions {
  targetImage: string;
  previousImage?: string;
  backupPath: string;
  containerName?: string;
  healthcheckTimeoutMs?: number;
}

export interface RunUpgradeSidecarResult {
  ok: boolean;
  upgradedTo?: string;
  rolledBack: boolean;
  restoredImage?: string;
  restoredBackupPath?: string;
  containerId?: string;
  reason?: string;
}

function assertSafeDockyardTarget(containerName: string): void {
  const clean = containerName.trim().replace(/^\//, "");
  if (
    clean.length === 0 ||
    clean === "dockyard-caddy" ||
    clean === "dockyard-cloudflared" ||
    clean.startsWith("dockyard-preview-")
  ) {
    throw new Error(
      `SelfUpgrader refuses to modify protected container "${containerName}" — only the control-plane dockyard container may be upgraded`,
    );
  }
}

/**
 * Self-upgrade orchestration for the Dockyard control plane (`dockyard` container).
 *
 * Guarantees that `dockyard-caddy`, `dockyard-cloudflared`, and all live app
 * containers are NEVER touched during an upgrade or rollback.
 */
export class SelfUpgrader {
  private readonly docker: EngineDockerAdapter;
  private readonly backupManager: SqliteBackupManager;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly dockyardContainerName: string;
  private readonly dockyardPort: number;
  private readonly healthcheckPath: string;
  private readonly factoryDbPath: string;
  private readonly backupDir: string;
  private readonly dockerSocketPath: string;
  private readonly healthcheckTimeoutMs: number;
  private readonly healthcheckIntervalMs: number;
  private readonly healthcheckFetcher: HealthcheckFetcher;
  private readonly resolveHealthcheckUrl: (target: HealthcheckTarget) => string;

  constructor(options: SelfUpgraderOptions) {
    this.docker = options.docker;
    this.backupManager =
      options.backupManager ??
      new SqliteBackupManager({ clock: options.clock, logger: options.logger });
    this.clock = options.clock ?? createSystemClock();
    this.logger = options.logger ?? createNoopLogger();
    this.dockyardContainerName = options.dockyardContainerName ?? DEFAULT_DOCKYARD_CONTAINER_NAME;
    this.dockyardPort = options.dockyardPort ?? 3000;
    this.healthcheckPath = options.healthcheckPath ?? "/healthz";
    this.factoryDbPath = options.factoryDbPath;
    this.backupDir = options.backupDir;
    this.dockerSocketPath = options.dockerSocketPath ?? "/var/run/docker.sock";
    this.healthcheckTimeoutMs = options.healthcheckTimeoutMs ?? DEFAULT_UPGRADE_HEALTH_TIMEOUT_MS;
    this.healthcheckIntervalMs =
      options.healthcheckIntervalMs ?? DEFAULT_UPGRADE_HEALTH_INTERVAL_MS;
    this.healthcheckFetcher = options.healthcheckFetcher ?? ((url, init) => fetch(url, init));
    this.resolveHealthcheckUrl =
      options.resolveHealthcheckUrl ??
      ((target) =>
        `http://${target.ipAddress ?? target.containerName}:${target.port}${target.path}`);
  }

  /**
   * Host-side upgrade trigger:
   * 1. Creates a verified WAL-safe backup of `factory.db`.
   * 2. Pulls `targetImage`.
   * 3. Spawns an ephemeral `dockyard --upgrade` sidecar container.
   */
  async startUpgrade(targetImage: string): Promise<StartUpgradeResult> {
    const cleanTarget = targetImage.trim();
    if (cleanTarget.length === 0) {
      throw new Error("Target upgrade image must not be empty");
    }

    assertSafeDockyardTarget(this.dockyardContainerName);

    const current = await this.docker.inspectContainer(this.dockyardContainerName);
    if (!current) {
      throw new Error(`Control-plane container "${this.dockyardContainerName}" was not found`);
    }

    // 1. WAL-safe backup of factory.db
    const backup = await this.backupManager.backupSingleFile({
      sourceDbPath: this.factoryDbPath,
      backupDir: this.backupDir,
      kind: "self_upgrade",
    });

    // 2. Pull new image before touching anything
    await this.docker.pullImage(cleanTarget);

    // 3. Spawn ephemeral `dockyard --upgrade` sidecar
    const stamp = this.clock
      .nowIso()
      .replace(/[^0-9]/g, "")
      .slice(0, 14);
    const sidecarContainerName = `dockyard-upgrader-${stamp}-${randomUUID().slice(0, 6)}`;
    const primaryNetwork = current.networks[0] ?? "bridge";

    const sidecarMounts: ContainerMountSpec[] = [
      ...current.mounts,
      {
        type: "bind",
        hostPath: this.dockerSocketPath,
        target: "/var/run/docker.sock",
        readOnly: false,
      },
    ];

    const created = await this.docker.createAndStartContainer({
      name: sidecarContainerName,
      imageTag: cleanTarget,
      networkName: primaryNetwork,
      env: {
        DOCKYARD_UPGRADE_MODE: "sidecar",
      },
      memoryBytes: Math.max(current.memoryBytes || 256 * 1024 * 1024, 256 * 1024 * 1024),
      restartPolicy: "no",
      mounts: sidecarMounts,
      cmd: [
        "dockyard",
        "--upgrade",
        "--target-image",
        cleanTarget,
        "--previous-image",
        current.image,
        "--backup-path",
        backup.backupPath,
        "--container-name",
        this.dockyardContainerName,
      ],
      kind: "ephemeral",
      labels: {
        "dockyard.role": "self-upgrader",
        "dockyard.target_image": cleanTarget,
      },
    });

    return {
      backupPath: backup.backupPath,
      previousImage: current.image,
      targetImage: cleanTarget,
      sidecarContainerId: created.containerId,
      sidecarContainerName,
    };
  }

  /**
   * Sidecar-side upgrade execution:
   * 1. Inspects current `dockyard` container (capturing volumes, env, networks, labels).
   * 2. Stops & removes ONLY old `dockyard`.
   * 3. Starts new `dockyard` preserving volumes/env/networks.
   * 4. Polls `/healthz` for up to 30s.
   * 5. On failure, stops/removes failed new container, restores `factory.db` backup,
   *    and restarts previous image — never touching Caddy, cloudflared, or apps.
   */
  async runUpgradeSidecar(opts: RunUpgradeSidecarOptions): Promise<RunUpgradeSidecarResult> {
    const containerName = opts.containerName ?? this.dockyardContainerName;
    assertSafeDockyardTarget(containerName);

    const existing = await this.docker.inspectContainer(containerName);
    if (!existing) {
      throw new Error(`Cannot run upgrade sidecar: container "${containerName}" not found`);
    }

    const previousImage = opts.previousImage ?? existing.image;
    const timeoutMs = opts.healthcheckTimeoutMs ?? this.healthcheckTimeoutMs;

    this.logger.info("Starting control-plane self-upgrade", {
      containerName,
      previousImage,
      targetImage: opts.targetImage,
    });

    // Stop & remove ONLY the old dockyard container
    await this.docker.stopAndRemoveContainer(existing.id, 15);

    const startFromSpec = async (imageTag: string): Promise<string> => {
      const primaryNetwork = existing.networks[0] ?? "bridge";
      const extraNetworks = existing.networks.slice(1);
      const created = await this.docker.createAndStartContainer({
        name: containerName,
        imageTag,
        networkName: primaryNetwork,
        extraNetworks,
        env: existing.env,
        memoryBytes: existing.memoryBytes > 0 ? existing.memoryBytes : 512 * 1024 * 1024,
        restartPolicy: existing.restartPolicy === "no" ? "unless-stopped" : existing.restartPolicy,
        mounts: existing.mounts,
        labels: existing.labels,
        cmd: existing.cmd.length > 0 ? existing.cmd : undefined,
        entrypoint: existing.entrypoint.length > 0 ? existing.entrypoint : undefined,
        user: existing.user.length > 0 ? existing.user : undefined,
        kind: "system",
      });
      return created.containerId;
    };

    let newContainerId: string | null = null;
    let healthy = false;
    let failureReason = "Unknown upgrade failure";

    try {
      newContainerId = await startFromSpec(opts.targetImage);
      const health = await this.pollHealthcheck(newContainerId, containerName, timeoutMs);
      healthy = health.ok;
      if (!healthy) {
        failureReason = health.reason;
      }
    } catch (error) {
      healthy = false;
      failureReason = error instanceof Error ? error.message : String(error);
    }

    if (healthy && newContainerId) {
      this.logger.info("Control-plane self-upgrade succeeded", {
        containerName,
        upgradedTo: opts.targetImage,
        containerId: newContainerId,
      });
      return {
        ok: true,
        upgradedTo: opts.targetImage,
        rolledBack: false,
        containerId: newContainerId,
      };
    }

    // Automatic rollback on /healthz failure
    this.logger.warn("Control-plane self-upgrade failed; rolling back", {
      containerName,
      targetImage: opts.targetImage,
      previousImage,
      reason: failureReason,
    });

    if (newContainerId) {
      await this.docker.stopAndRemoveContainer(newContainerId, 10).catch(() => {});
    }

    const dbTargetDir = dirname(this.factoryDbPath);
    const dbBaseName = this.factoryDbPath.slice(dbTargetDir.length + 1) || join("factory.db");
    await this.backupManager.restoreBackup(opts.backupPath, dbTargetDir, {
      targetRelativePath: dbBaseName,
    });

    const restoredContainerId = await startFromSpec(previousImage);
    await this.pollHealthcheck(restoredContainerId, containerName, timeoutMs);

    return {
      ok: false,
      rolledBack: true,
      restoredImage: previousImage,
      restoredBackupPath: opts.backupPath,
      containerId: restoredContainerId,
      reason: failureReason,
    };
  }

  private async pollHealthcheck(
    containerId: string,
    containerName: string,
    timeoutMs: number,
  ): Promise<{ ok: boolean; reason: string }> {
    const deadline = Date.now() + timeoutMs;
    let lastReason = `Control plane /healthz timed out after ${timeoutMs}ms`;

    while (Date.now() < deadline) {
      const inspection: DockerContainerInspection | null =
        await this.docker.inspectContainer(containerId);
      if (!inspection?.running) {
        return {
          ok: false,
          reason: `Container "${containerName}" is not running (exit code ${inspection?.exitCode ?? "unknown"})`,
        };
      }

      const url = this.resolveHealthcheckUrl({
        containerId,
        containerName,
        ipAddress: inspection.ipAddress,
        port: this.dockyardPort,
        path: this.healthcheckPath,
      });

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2_000);
      try {
        const res = await this.healthcheckFetcher(url, {
          method: "GET",
          signal: controller.signal,
        });
        if (res.status >= 200 && res.status < 300) {
          return { ok: true, reason: "ok" };
        }
        lastReason = `GET ${url} returned HTTP ${res.status}`;
      } catch (error) {
        lastReason = `GET ${url} failed: ${error instanceof Error ? error.message : String(error)}`;
      } finally {
        clearTimeout(timer);
      }

      await Bun.sleep(this.healthcheckIntervalMs);
    }

    return { ok: false, reason: lastReason };
  }
}
