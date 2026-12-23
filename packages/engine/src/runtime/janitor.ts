import { existsSync, rmSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import {
  type AlertAdapter,
  type Clock,
  type DockyardDb,
  deployments,
  type Logger,
} from "@dockyard/core";
import { eq } from "drizzle-orm";
import type { DockerDiskUsage, EngineDockerAdapter } from "../adapters/docker.ts";
import { createNoopLogger, createSystemClock } from "./defaults.ts";
import {
  getPreviewContainerName,
  getPreviewNetworkName,
  sanitizeRefForDocker,
} from "./deploy-machine.ts";

export const DEFAULT_MAX_BUILD_CACHE_BYTES = 5 * 1024 * 1024 * 1024; // 5 GiB
export const DEFAULT_PREVIEW_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
export const DEFAULT_DISK_ALERT_PERCENT = 80;

export interface JanitorOptions {
  db: DockyardDb;
  docker: EngineDockerAdapter;
  alertAdapter?: AlertAdapter;
  clock?: Clock;
  logger?: Logger;
  dataDir: string;
  caddyContainerName?: string;
  selfContainerId?: string | null;
  maxBuildCacheBytes?: number;
  previewMaxAgeMs?: number;
  diskAlertThresholdPercent?: number;
}

export interface JanitorReport {
  removedImages: string[];
  reclaimedBuildCacheBytes: number;
  cleanedPreviews: string[];
  diskUsage: DockerDiskUsage;
  diskAlertTriggered: boolean;
}

/**
 * Daily/periodic maintenance janitor:
 * - Retains `:live` and `:prev` images per app, pruning older `dockyard/*` images
 * - Caps BuildKit build cache at 5 GiB
 * - Removes stale/expired preview containers, networks, and `/data` directories
 * - Checks host disk usage and alerts at >= 80%
 */
export class Janitor {
  private readonly db: DockyardDb;
  private readonly docker: EngineDockerAdapter;
  private readonly alertAdapter?: AlertAdapter;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly dataDir: string;
  private readonly caddyContainerName: string;
  private readonly selfContainerId: string | null;
  private readonly maxBuildCacheBytes: number;
  private readonly previewMaxAgeMs: number;
  private readonly diskAlertThresholdPercent: number;

  constructor(options: JanitorOptions) {
    this.db = options.db;
    this.docker = options.docker;
    this.alertAdapter = options.alertAdapter;
    this.clock = options.clock ?? createSystemClock();
    this.logger = options.logger ?? createNoopLogger();
    this.dataDir = options.dataDir;
    this.caddyContainerName = options.caddyContainerName ?? "dockyard-caddy";
    this.selfContainerId = options.selfContainerId ?? null;
    this.maxBuildCacheBytes = options.maxBuildCacheBytes ?? DEFAULT_MAX_BUILD_CACHE_BYTES;
    this.previewMaxAgeMs = options.previewMaxAgeMs ?? DEFAULT_PREVIEW_MAX_AGE_MS;
    this.diskAlertThresholdPercent =
      options.diskAlertThresholdPercent ?? DEFAULT_DISK_ALERT_PERCENT;
  }

  async runMaintenance(): Promise<JanitorReport> {
    const cleanedPreviews = await this.cleanStalePreviews();
    const removedImages = await this.pruneOldAppImages();
    const buildPrune = await this.docker.pruneBuildCache({
      keepStorageBytes: this.maxBuildCacheBytes,
    });
    const diskUsage = await this.docker.getDiskUsage();

    let diskAlertTriggered = false;
    if (diskUsage.usedPercent >= this.diskAlertThresholdPercent) {
      diskAlertTriggered = true;
      if (this.alertAdapter) {
        const severity = diskUsage.usedPercent >= 90 ? "critical" : "warning";
        await this.alertAdapter.sendAlert({
          severity,
          title: `Host disk usage at ${diskUsage.usedPercent.toFixed(1)}%`,
          body: `Disk usage reached ${diskUsage.usedPercent.toFixed(1)}% (threshold: ${this.diskAlertThresholdPercent}%). Docker occupies ${Math.round(diskUsage.totalDockerBytes / (1024 * 1024))} MiB.`,
        });
      }
    }

    return {
      removedImages,
      reclaimedBuildCacheBytes: buildPrune.reclaimedBytes,
      cleanedPreviews,
      diskUsage,
      diskAlertTriggered,
    };
  }

  private async pruneOldAppImages(): Promise<string[]> {
    const allApps = await this.db.query.apps.findMany();
    const protectedTags = new Set<string>();

    for (const appRow of allApps) {
      protectedTags.add(`dockyard/${appRow.slug}:live`);
      protectedTags.add(`dockyard/${appRow.slug}:prev`);
      if (appRow.liveImageTag) {
        protectedTags.add(appRow.liveImageTag);
      }
      if (appRow.prevImageTag) {
        protectedTags.add(appRow.prevImageTag);
      }
    }

    const allDeployments = await this.db.query.deployments.findMany({
      where: eq(deployments.kind, "preview"),
    });
    for (const dep of allDeployments) {
      if ((dep.status === "live" || dep.status === "sleeping") && dep.imageTag) {
        protectedTags.add(dep.imageTag);
      }
    }

    const dockyardImages = await this.docker.listImages("dockyard/");
    const protectedIds = new Set<string>();
    for (const img of dockyardImages) {
      if (img.repoTags.some((tag) => protectedTags.has(tag))) {
        protectedIds.add(img.id);
      }
    }

    const removed: string[] = [];
    for (const img of dockyardImages) {
      if (protectedIds.has(img.id)) {
        continue;
      }

      const tagsToRemove = img.repoTags.filter((tag) => tag.startsWith("dockyard/"));
      if (tagsToRemove.length === 0) {
        await this.docker.removeImage(img.id, false).catch(() => {});
        removed.push(img.id);
        continue;
      }

      for (const tag of tagsToRemove) {
        if (protectedTags.has(tag)) {
          continue;
        }
        try {
          await this.docker.removeImage(tag, false);
          removed.push(tag);
        } catch (error) {
          this.logger.warn("Could not remove old Dockyard image", {
            tag,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }

    return removed;
  }

  private safeRemovePreviewDir(slug: string, ref: string): void {
    const previewsRoot = resolve(join(this.dataDir, "apps", slug, "previews"));
    const targetDir = resolve(join(previewsRoot, sanitizeRefForDocker(ref)));
    if (!targetDir.startsWith(`${previewsRoot}${sep}`)) {
      return;
    }
    if (existsSync(targetDir)) {
      rmSync(targetDir, { recursive: true, force: true });
    }
  }

  private async cleanStalePreviews(): Promise<string[]> {
    const nowMs = this.clock.now().getTime();
    const cutoffMs = nowMs - this.previewMaxAgeMs;

    const allApps = await this.db.query.apps.findMany();
    const appById = new Map(allApps.map((row) => [row.id, row]));

    const previewDeps = await this.db.query.deployments.findMany({
      where: eq(deployments.kind, "preview"),
    });

    const activeRefsByApp = new Set<string>();
    for (const dep of previewDeps) {
      const activityMs = Date.parse(dep.lastActiveAt ?? dep.finishedAt ?? dep.createdAt);
      const isExpired = !Number.isNaN(activityMs) && activityMs < cutoffMs;
      if ((dep.status === "live" || dep.status === "sleeping") && !isExpired) {
        activeRefsByApp.add(`${dep.appId}:${sanitizeRefForDocker(dep.ref)}`);
      }
    }

    const cleanedIds: string[] = [];
    for (const dep of previewDeps) {
      if (dep.status === "cleaned") {
        continue;
      }
      const appRow = appById.get(dep.appId);
      if (!appRow) {
        continue;
      }

      const activityMs = Date.parse(dep.lastActiveAt ?? dep.finishedAt ?? dep.createdAt);
      const isExpired = !Number.isNaN(activityMs) && activityMs < cutoffMs;
      const isTerminalStale =
        dep.status === "failed" || dep.status === "superseded" || dep.status === "deleted";

      if (!isExpired && !isTerminalStale) {
        continue;
      }

      const safeRef = sanitizeRefForDocker(dep.ref);
      const refStillActive = activeRefsByApp.has(`${dep.appId}:${safeRef}`);

      // If another newer preview for the same ref is active, only clean this superseded container ID if distinct
      if (dep.containerId) {
        const containerName = getPreviewContainerName(appRow.slug, safeRef);
        const inspected = await this.docker.inspectContainer(dep.containerId);
        if (inspected && (!refStillActive || inspected.name !== containerName)) {
          await this.docker.stopAndRemoveContainer(dep.containerId).catch(() => {});
        }
      }

      if (!refStillActive) {
        const containerName = getPreviewContainerName(appRow.slug, safeRef);
        const previewNet = getPreviewNetworkName(appRow.slug, safeRef);
        await this.docker.stopAndRemoveContainer(containerName).catch(() => {});
        await this.docker.detachNetwork(previewNet, this.caddyContainerName, true).catch(() => {});
        if (this.selfContainerId) {
          await this.docker.detachNetwork(previewNet, this.selfContainerId, true).catch(() => {});
        }
        await this.docker.removeNetwork(previewNet).catch(() => {});
        this.safeRemovePreviewDir(appRow.slug, safeRef);
      }

      await this.db
        .update(deployments)
        .set({ status: "cleaned" })
        .where(eq(deployments.id, dep.id));
      cleanedIds.push(dep.id);
    }

    return cleanedIds;
  }
}
