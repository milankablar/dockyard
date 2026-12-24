import { randomUUID } from "node:crypto";
import { chmodSync, chownSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type AgeVault,
  type AppAccessSpec,
  type AppYaml,
  apps,
  backups,
  type CaddyAppRouteInput,
  type CaddyJsonConfig,
  type CaddyPreviewRouteInput,
  type Clock,
  classifyDeployError,
  type DockyardDb,
  type DockyardMode,
  deployments,
  detectExposureWidening,
  type ErrorCard,
  evaluateMainBranchGate,
  evaluatePrePublicGate,
  generateCaddyConfig,
  type Logger,
  normalizeDeployGate,
  parseMemoryBytes,
  parseSystemConfig,
  pentestFindings,
  pentestRuns,
  safeParseAppYaml,
  settings,
} from "@dockyard/core";
import { and, desc, eq, inArray } from "drizzle-orm";
import type { EngineCaddyAdapter } from "../adapters/caddy.ts";
import type {
  ContainerMountSpec,
  DockerContainerEvent,
  DockerEventSubscription,
  EngineDockerAdapter,
} from "../adapters/docker.ts";
import { BuildQueue } from "./build-queue.ts";
import { createNoopLogger, createSystemClock } from "./defaults.ts";
import { type SqliteBackupBundle, SqliteBackupManager } from "./sqlite-backup.ts";

export interface HealthcheckTarget {
  containerId: string;
  containerName: string;
  ipAddress: string | null;
  port: number;
  path: string;
}

export type HealthcheckFetcher = (url: string, init?: RequestInit) => Promise<Response>;

export interface DeployEngineConfig {
  mode: DockyardMode;
  domain: string;
  lanDirect?: boolean;
  /**
   * When true, `syncCaddyConfig()` dynamically reads live mode, domain, lanDirect,
   * and setupComplete from SQLite `settings` on every reload.
   */
  syncSystemConfigFromDb?: boolean;
  dockyardUpstream?: string;
  caddyContainerName?: string;
  /**
   * Container ID or name of the running `dockyard` control-plane container when
   * executing inside Docker. Attached to active app/preview networks so direct
   * `/healthz`, uptime, and `/internal/wake` probes traverse Docker bridge isolation.
   */
  selfContainerId?: string | null;
  tunnelNetworkName?: string;
  cloudflaredContainerName?: string;
  caddyAdminSocket?: string;
  caddyAccessLogPath?: string;
  dataDir: string;
  /**
   * "volume" (production default): mounts `dataVolumeName` with `VolumeOptions.Subpath`
   * "bind": mounts host directory under `dataDir` (Linux host-dir override & isolated E2E tests)
   */
  dataMountMode?: "volume" | "bind";
  dataVolumeName?: string;
  healthcheckTimeoutMs?: number;
  healthcheckIntervalMs?: number;
  buildTimeoutMs?: number;
  healthcheckFetcher?: HealthcheckFetcher;
  resolveHealthcheckUrl?: (target: HealthcheckTarget) => string;
}

export interface DeployEngineDependencies {
  db: DockyardDb;
  vault: AgeVault;
  docker: EngineDockerAdapter;
  caddy: EngineCaddyAdapter;
  buildQueue?: BuildQueue;
  backupManager?: SqliteBackupManager;
  clock?: Clock;
  logger?: Logger;
  config: DeployEngineConfig;
}

export interface DeployProdInput {
  slug: string;
  commitSha: string;
  ref?: string;
  contextDir: string;
  dockerfile?: string;
  appYamlText?: string;
  /**
   * Verification inputs for `@dockyard/core`'s fail-closed deploy gate.
   */
  verifiedPrMerge?: boolean;
  ciChecksPassed?: boolean;
  exposureApproved?: boolean;
  onBuildLog?: (line: string) => void;
}

export interface DeployPreviewInput {
  slug: string;
  commitSha: string;
  ref: string;
  prNumber?: number | null;
  contextDir: string;
  dockerfile?: string;
  appYamlText?: string;
  onBuildLog?: (line: string) => void;
}

export interface DeployResult {
  ok: boolean;
  superseded?: boolean;
  deploymentId: string;
  status: string;
  imageTag?: string;
  containerId?: string;
  containerName?: string;
  reusedCachedImage?: boolean;
  backupPath?: string | null;
  errorCard?: ErrorCard;
}

export interface RollbackResult {
  ok: boolean;
  deploymentId: string;
  restoredImageTag?: string;
  restoredContainerId?: string;
  restoredContainerName?: string;
  restoredBackupPath?: string | null;
  errorCard?: ErrorCard;
}

export interface WakePreviewResult {
  deploymentId: string;
  upstreamHost: string;
  port: number;
  wasSleeping: boolean;
}

export const DEFAULT_PREVIEW_IDLE_MS = 30 * 60 * 1000; // 30 minutes

export function sanitizeRefForDocker(ref: string): string {
  const cleaned = ref
    .trim()
    .toLowerCase()
    .replace(/^refs\/heads\//, "")
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned.length > 0 ? cleaned.slice(0, 32) : "draft";
}

export function getProdNetworkName(slug: string): string {
  return `net-dockyard-${slug}`;
}

export function getPreviewNetworkName(slug: string, ref: string): string {
  return `net-dockyard-preview-${slug}-${sanitizeRefForDocker(ref)}`;
}

export function getAppImageTag(slug: string, commitSha: string): string {
  const shortSha = commitSha.trim().slice(0, 8).toLowerCase();
  return `dockyard/${slug}:${shortSha}`;
}

export function getProdContainerName(slug: string, commitSha: string): string {
  const shortSha = commitSha.trim().slice(0, 8).toLowerCase();
  return `dockyard-${slug}-${shortSha}`;
}

export function getPreviewContainerName(slug: string, ref: string): string {
  return `dockyard-preview-${slug}-${sanitizeRefForDocker(ref)}`;
}

function parseJsonOrNull<T>(raw: string | null | undefined): T | null {
  if (!raw) {
    return null;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function extractBuildErrorInfo(error: unknown): { exitCode: number | null; logs: string } {
  if (error && typeof error === "object") {
    const rec = error as { exitCode?: unknown; logs?: unknown; message?: unknown };
    const exitCode = typeof rec.exitCode === "number" ? rec.exitCode : null;
    const logs =
      typeof rec.logs === "string" && rec.logs.length > 0
        ? rec.logs
        : typeof rec.message === "string"
          ? rec.message
          : String(error);
    return { exitCode, logs };
  }
  return { exitCode: null, logs: String(error) };
}

export class DeployEngine {
  public readonly buildQueue: BuildQueue;
  public readonly backupManager: SqliteBackupManager;

  private readonly db: DockyardDb;
  private readonly vault: AgeVault;
  private readonly docker: EngineDockerAdapter;
  private readonly caddy: EngineCaddyAdapter;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly config: Required<
    Pick<
      DeployEngineConfig,
      | "mode"
      | "domain"
      | "lanDirect"
      | "syncSystemConfigFromDb"
      | "dockyardUpstream"
      | "caddyContainerName"
      | "selfContainerId"
      | "tunnelNetworkName"
      | "cloudflaredContainerName"
      | "caddyAdminSocket"
      | "caddyAccessLogPath"
      | "dataDir"
      | "dataMountMode"
      | "dataVolumeName"
      | "healthcheckTimeoutMs"
      | "healthcheckIntervalMs"
      | "buildTimeoutMs"
      | "healthcheckFetcher"
      | "resolveHealthcheckUrl"
    >
  >;

  private readonly wakeInFlight = new Map<string, Promise<WakePreviewResult>>();

  constructor(deps: DeployEngineDependencies) {
    this.db = deps.db;
    this.vault = deps.vault;
    this.docker = deps.docker;
    this.caddy = deps.caddy;
    this.buildQueue = deps.buildQueue ?? new BuildQueue({ clock: deps.clock, logger: deps.logger });
    this.backupManager =
      deps.backupManager ?? new SqliteBackupManager({ clock: deps.clock, logger: deps.logger });
    this.clock = deps.clock ?? createSystemClock();
    this.logger = deps.logger ?? createNoopLogger();

    this.config = {
      mode: deps.config.mode,
      domain: deps.config.domain,
      lanDirect: deps.config.lanDirect ?? false,
      syncSystemConfigFromDb: deps.config.syncSystemConfigFromDb ?? false,
      dockyardUpstream: deps.config.dockyardUpstream ?? "dockyard:3000",
      caddyContainerName: deps.config.caddyContainerName ?? "dockyard-caddy",
      selfContainerId: deps.config.selfContainerId ?? null,
      tunnelNetworkName: deps.config.tunnelNetworkName ?? "net-tunnel",
      cloudflaredContainerName: deps.config.cloudflaredContainerName ?? "dockyard-cloudflared",
      caddyAdminSocket: deps.config.caddyAdminSocket ?? "unix//run/caddy/admin.sock",
      caddyAccessLogPath: deps.config.caddyAccessLogPath ?? "/var/log/caddy/access.log",
      dataDir: deps.config.dataDir,
      dataMountMode: deps.config.dataMountMode ?? "volume",
      dataVolumeName: deps.config.dataVolumeName ?? "dockyard_data",
      healthcheckTimeoutMs: deps.config.healthcheckTimeoutMs ?? 30_000,
      healthcheckIntervalMs: deps.config.healthcheckIntervalMs ?? 250,
      buildTimeoutMs: deps.config.buildTimeoutMs ?? 10 * 60 * 1000,
      healthcheckFetcher: deps.config.healthcheckFetcher ?? ((url, init) => fetch(url, init)),
      resolveHealthcheckUrl:
        deps.config.resolveHealthcheckUrl ??
        ((target) =>
          `http://${target.ipAddress ?? target.containerName}:${target.port}${target.path}`),
    };
  }

  private getProdHostDataDir(slug: string): string {
    return join(this.config.dataDir, "apps", slug, "data");
  }

  private getProdBackupDir(slug: string): string {
    return join(this.config.dataDir, "backups", slug);
  }

  private getPreviewHostDataDir(slug: string, ref: string): string {
    return join(this.config.dataDir, "apps", slug, "previews", sanitizeRefForDocker(ref));
  }

  private buildDataMount(subpath: string, hostDataDir: string): ContainerMountSpec {
    if (this.config.dataMountMode === "bind") {
      mkdirSync(hostDataDir, { recursive: true });
      return {
        type: "bind",
        hostPath: hostDataDir,
        target: "/data",
        readOnly: false,
      };
    }
    return {
      type: "volume",
      volumeName: this.config.dataVolumeName,
      subpath,
      target: "/data",
      readOnly: false,
    };
  }

  private async prepareDataDirOwnership(hostDataDir: string, imageTag: string): Promise<void> {
    mkdirSync(hostDataDir, { recursive: true });
    try {
      const userInfo = await this.docker.inspectImageUser(imageTag);
      if (
        userInfo.uid !== null &&
        userInfo.uid > 0 &&
        typeof process.getuid === "function" &&
        process.getuid() === 0
      ) {
        chownSync(hostDataDir, userInfo.uid, userInfo.gid ?? userInfo.uid);
      } else if (!userInfo.isRoot && userInfo.uid === null) {
        // Named non-root container users (e.g. `USER bun`, `USER appuser`, `USER node`)
        // have no numeric UID in image metadata; make the isolated per-app subpath writable.
        chmodSync(hostDataDir, 0o777);
      }
    } catch (error) {
      this.logger.debug("Skipping data directory ownership alignment", {
        hostDataDir,
        imageTag,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async attachCaddyToNetwork(networkName: string): Promise<void> {
    if (this.config.caddyContainerName) {
      const caddyInfo = await this.docker.inspectContainer(this.config.caddyContainerName);
      if (caddyInfo) {
        await this.docker.attachNetwork(networkName, this.config.caddyContainerName);
      }
    }
    if (this.config.selfContainerId) {
      await this.docker.attachNetwork(networkName, this.config.selfContainerId).catch((err) => {
        this.logger.warn("Failed to attach dockyard control plane to network", {
          networkName,
          selfContainerId: this.config.selfContainerId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }
  }

  private loadAppYaml(input: { contextDir: string; appYamlText?: string }):
    | {
        ok: true;
        data: AppYaml;
      }
    | {
        ok: false;
        error: string;
      } {
    let rawYaml = input.appYamlText;
    if (rawYaml === undefined) {
      const yamlPath = join(input.contextDir, "app.yaml");
      if (!existsSync(yamlPath)) {
        return { ok: false, error: `app.yaml not found at "${yamlPath}"` };
      }
      rawYaml = readFileSync(yamlPath, "utf8");
    }
    const parsed = safeParseAppYaml(rawYaml);
    if (!parsed.ok) {
      return { ok: false, error: parsed.error };
    }
    return { ok: true, data: parsed.data };
  }

  private async waitForHealthy(
    containerId: string,
    containerName: string,
    port: number,
    path: string,
  ): Promise<{ healthy: boolean; exitCode: number | null; oomKilled: boolean; reason?: string }> {
    const deadline = Date.now() + this.config.healthcheckTimeoutMs;
    let lastReason = `Healthcheck did not return HTTP 2xx within ${this.config.healthcheckTimeoutMs}ms`;

    while (Date.now() < deadline) {
      const inspection = await this.docker.inspectContainer(containerId);
      if (!inspection) {
        return {
          healthy: false,
          exitCode: null,
          oomKilled: false,
          reason: `Container "${containerName}" disappeared during healthcheck`,
        };
      }

      if (!inspection.running) {
        return {
          healthy: false,
          exitCode: inspection.exitCode,
          oomKilled: inspection.oomKilled,
          reason: inspection.oomKilled
            ? `Container "${containerName}" was OOM-killed (exit 137)`
            : `Container "${containerName}" exited early with code ${inspection.exitCode ?? "unknown"}`,
        };
      }

      const url = this.config.resolveHealthcheckUrl({
        containerId,
        containerName,
        ipAddress: inspection.ipAddress,
        port,
        path,
      });

      const controller = new AbortController();
      const reqTimeout = setTimeout(() => controller.abort(), 2_000);
      try {
        const res = await this.config.healthcheckFetcher(url, {
          method: "GET",
          signal: controller.signal,
        });
        if (res.status >= 200 && res.status < 300) {
          return { healthy: true, exitCode: null, oomKilled: false };
        }
        lastReason = `GET ${url} returned HTTP ${res.status}`;
      } catch (error) {
        lastReason = `GET ${url} failed: ${error instanceof Error ? error.message : String(error)}`;
      } finally {
        clearTimeout(reqTimeout);
      }

      await Bun.sleep(this.config.healthcheckIntervalMs);
    }

    const finalInspect = await this.docker.inspectContainer(containerId);
    return {
      healthy: false,
      exitCode: finalInspect?.exitCode ?? null,
      oomKilled: finalInspect?.oomKilled ?? false,
      reason: lastReason,
    };
  }

  private async persistDeploymentFailure(
    deploymentId: string,
    status: "failed" | "rolled_back",
    errorCard: ErrorCard,
  ): Promise<void> {
    await this.db
      .update(deployments)
      .set({
        status,
        errorCode: errorCard.code,
        errorSummary: errorCard.summary,
        errorDetail: JSON.stringify(errorCard),
        logsExcerpt: errorCard.rawExcerpt,
        finishedAt: this.clock.nowIso(),
      })
      .where(eq(deployments.id, deploymentId));
  }

  /**
   * Builds `dockyard/<slug>:<shortSha>` or reuses the existing local image if
   * already built (e.g., promoted from preview without rebuilding).
   */
  private async buildOrReuseImage(opts: {
    slug: string;
    commitSha: string;
    contextDir: string;
    dockerfile?: string;
    memoryLimitBytes: number;
    onBuildLog?: (line: string) => void;
  }): Promise<{ imageTag: string; reusedCachedImage: boolean }> {
    const imageTag = getAppImageTag(opts.slug, opts.commitSha);
    const alreadyExists = await this.docker.imageExists(imageTag);
    if (alreadyExists) {
      this.logger.info("Reusing already-built image for commit (build-once promotion)", {
        slug: opts.slug,
        commitSha: opts.commitSha,
        imageTag,
      });
      return { imageTag, reusedCachedImage: true };
    }

    await this.docker.buildImage({
      contextDir: opts.contextDir,
      dockerfile: opts.dockerfile,
      tag: imageTag,
      sourceCommit: opts.commitSha,
      memoryLimitBytes: Math.max(opts.memoryLimitBytes, 1024 * 1024 * 1024),
      timeoutMs: this.config.buildTimeoutMs,
      onLog: opts.onBuildLog,
    });

    return { imageTag, reusedCachedImage: false };
  }

  private async updateRollingImageTags(
    slug: string,
    newImageTag: string,
    prevImageTag: string | null,
  ): Promise<void> {
    const repo = `dockyard/${slug}`;
    await this.docker.tagImage(newImageTag, repo, "live").catch((err) => {
      this.logger.warn("Failed to tag :live image", {
        slug,
        newImageTag,
        error: err instanceof Error ? err.message : String(err),
      });
    });

    if (prevImageTag) {
      await this.docker.tagImage(prevImageTag, repo, "prev").catch((err) => {
        this.logger.warn("Failed to tag :prev image", {
          slug,
          prevImageTag,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }
  }

  /**
   * Queues and executes a production deployment (`db: none` blue/green or
   * `db: sqlite` single-writer with automatic WAL-safe backup & rollback).
   */
  async deployProd(input: DeployProdInput): Promise<DeployResult> {
    const ref = input.ref ?? "main";
    const queueKey = `${input.slug}:prod:${ref}`;
    const queuedResult = await this.buildQueue.enqueue(
      queueKey,
      () => this.executeDeployProd(input, ref),
      { slug: input.slug, kind: "prod", ref, commitSha: input.commitSha },
    );

    if (queuedResult.status === "superseded") {
      return {
        ok: false,
        superseded: true,
        deploymentId: queuedResult.jobId,
        status: "superseded",
      };
    }

    return queuedResult.value;
  }

  private async executeDeployProd(input: DeployProdInput, ref: string): Promise<DeployResult> {
    const appRow = await this.db.query.apps.findFirst({
      where: eq(apps.slug, input.slug),
    });
    if (!appRow) {
      throw new Error(`App "${input.slug}" not found in database`);
    }

    const deploymentId = `dep_${randomUUID().slice(0, 12)}`;
    const nowIso = this.clock.nowIso();

    await this.db.insert(deployments).values({
      id: deploymentId,
      appId: appRow.id,
      kind: "prod",
      ref,
      commitSha: input.commitSha,
      status: "building",
      startedAt: nowIso,
      createdAt: nowIso,
    });

    // 1. Parse & validate app.yaml
    const parsedYaml = this.loadAppYaml({
      contextDir: input.contextDir,
      appYamlText: input.appYamlText,
    });
    if (!parsedYaml.ok) {
      const card = classifyDeployError({
        stage: "app_yaml",
        logs: parsedYaml.error,
      });
      await this.persistDeploymentFailure(deploymentId, "failed", card);
      return { ok: false, deploymentId, status: "failed", errorCard: card };
    }

    const appYaml = parsedYaml.data;

    // 2. Check required env vars against AgeVault (never logs plaintext!)
    const vaultKeys = await this.vault.listAppSecretKeys(appRow.slug);
    const presentKeySet = new Set(vaultKeys.map((entry) => entry.key));
    const missingEnvVars = appYaml.env.required.filter((key) => !presentKeySet.has(key));

    if (missingEnvVars.length > 0) {
      const card = classifyDeployError({
        stage: "env",
        missingEnvVars,
        appYaml,
      });
      await this.persistDeploymentFailure(deploymentId, "failed", card);
      return { ok: false, deploymentId, status: "failed", errorCard: card };
    }

    // 3. Evaluate exposure widening, pre-public pentest gate, and main-branch gate
    const approvedExposure = parseJsonOrNull<AppAccessSpec>(appRow.approvedExposureJson);
    const widening = detectExposureWidening(approvedExposure, appYaml.access);
    const exposureApproved = Boolean(input.exposureApproved) || !widening.widened;

    if (widening.widened && !exposureApproved) {
      await this.db
        .update(apps)
        .set({
          pendingExposureJson: JSON.stringify(appYaml.access),
          updatedAt: this.clock.nowIso(),
        })
        .where(eq(apps.id, appRow.id));
    }

    const latestRun = await this.db.query.pentestRuns.findFirst({
      where: eq(pentestRuns.appId, appRow.id),
      orderBy: [desc(pentestRuns.createdAt)],
    });
    const openFindings = await this.db.query.pentestFindings.findMany({
      where: eq(pentestFindings.appId, appRow.id),
    });

    const prePublicGate = evaluatePrePublicGate({
      targetVisibility: appYaml.access.default,
      targetPublicPaths: appYaml.access.public_paths,
      targetCommitSha: input.commitSha,
      latestPentestRun: latestRun
        ? {
            status: latestRun.status as "pending" | "running" | "passed" | "failed" | "error",
            commitSha: latestRun.commitSha,
          }
        : null,
      openFindings: openFindings.map((finding) => ({
        severity: finding.severity,
        status: finding.status,
        title: finding.title,
      })),
    });

    const mainGate = evaluateMainBranchGate({
      commitSha: input.commitSha,
      verifiedPrMerge: input.verifiedPrMerge ?? false,
      ciChecksPassed: input.ciChecksPassed ?? false,
      deployGate: normalizeDeployGate(appRow.workflowMode),
      exposureWidened: widening.widened,
      exposureApproved,
      missingEnvVars,
      pentestGatePassed: prePublicGate.allowed,
    });

    if (!mainGate.allowed) {
      const reasons = [
        ...mainGate.blockingReasons.map((b) => `[${b.code}] ${b.message}`),
        ...prePublicGate.blockers,
      ];
      const card = classifyDeployError({
        stage: "gate",
        logs: reasons.join("\n"),
        appYaml,
      });
      await this.persistDeploymentFailure(deploymentId, "failed", card);
      return { ok: false, deploymentId, status: "failed", errorCard: card };
    }

    // 4. Build image OR promote cached image if commit SHA already built
    const memoryBytes = parseMemoryBytes(appYaml.runtime.memory);
    let imageTag: string;
    let reusedCachedImage: boolean;
    try {
      const buildRes = await this.buildOrReuseImage({
        slug: appRow.slug,
        commitSha: input.commitSha,
        contextDir: input.contextDir,
        dockerfile: input.dockerfile,
        memoryLimitBytes: memoryBytes,
        onBuildLog: input.onBuildLog,
      });
      imageTag = buildRes.imageTag;
      reusedCachedImage = buildRes.reusedCachedImage;
    } catch (error) {
      const { exitCode, logs } = extractBuildErrorInfo(error);
      const card = classifyDeployError({
        stage: "build",
        exitCode,
        logs,
        appYaml,
      });
      await this.persistDeploymentFailure(deploymentId, "failed", card);
      return { ok: false, deploymentId, status: "failed", errorCard: card };
    }

    await this.db
      .update(deployments)
      .set({ imageTag, status: "deploying" })
      .where(eq(deployments.id, deploymentId));

    // 5. Ensure isolated /28 network & attach Caddy
    const networkName = getProdNetworkName(appRow.slug);
    await this.docker.ensureNetwork(networkName, {
      internal: false,
      labels: { "dockyard.app": appRow.slug, "dockyard.kind": "prod" },
    });
    await this.attachCaddyToNetwork(networkName);

    // 6. Prepare runtime env (injected directly to container, never logged) & /data mount
    const runtimeSecrets = await this.vault.getAppSecretsForRuntime(appRow.slug);
    const containerEnv: Record<string, string> = {
      ...runtimeSecrets,
      PORT: String(appYaml.runtime.port),
      DOCKYARD_APP: appRow.slug,
      DOCKYARD_COMMIT: input.commitSha,
    };

    const hostDataDir = this.getProdHostDataDir(appRow.slug);
    await this.prepareDataDirOwnership(hostDataDir, imageTag);
    const dataMount = this.buildDataMount(`apps/${appRow.slug}/data`, hostDataDir);

    // Resolve container name without colliding with the currently live container
    const baseContainerName = getProdContainerName(appRow.slug, input.commitSha);
    const oldContainerId = appRow.liveContainerId;
    const oldInspect = oldContainerId ? await this.docker.inspectContainer(oldContainerId) : null;
    const oldContainerName = oldInspect?.name ?? null;

    let newContainerName = baseContainerName;
    const existingWithSameName = await this.docker.inspectContainer(baseContainerName);
    if (existingWithSameName) {
      if (oldInspect && existingWithSameName.id === oldInspect.id) {
        newContainerName = `${baseContainerName}-${deploymentId.slice(-6)}`;
      } else {
        await this.docker.stopAndRemoveContainer(existingWithSameName.id);
      }
    }

    // 7. Execute strategy based on runtime.db
    if (appYaml.runtime.db === "sqlite") {
      return this.executeSqliteSwap({
        appRow,
        appYaml,
        deploymentId,
        commitSha: input.commitSha,
        imageTag,
        reusedCachedImage,
        networkName,
        newContainerName,
        oldContainerId,
        oldContainerName,
        containerEnv,
        memoryBytes,
        dataMount,
        hostDataDir,
        exposureApproved: widening.widened && exposureApproved,
      });
    }

    return this.executeBlueGreenSwap({
      appRow,
      appYaml,
      deploymentId,
      commitSha: input.commitSha,
      imageTag,
      reusedCachedImage,
      networkName,
      newContainerName,
      oldContainerId,
      containerEnv,
      memoryBytes,
      dataMount,
      exposureApproved: widening.widened && exposureApproved,
    });
  }

  private async executeBlueGreenSwap(ctx: {
    appRow: typeof apps.$inferSelect;
    appYaml: AppYaml;
    deploymentId: string;
    commitSha: string;
    imageTag: string;
    reusedCachedImage: boolean;
    networkName: string;
    newContainerName: string;
    oldContainerId: string | null;
    containerEnv: Record<string, string>;
    memoryBytes: number;
    dataMount: ContainerMountSpec;
    exposureApproved: boolean;
  }): Promise<DeployResult> {
    let newContainerId: string;
    try {
      const created = await this.docker.createAndStartContainer({
        name: ctx.newContainerName,
        imageTag: ctx.imageTag,
        networkName: ctx.networkName,
        env: ctx.containerEnv,
        memoryBytes: ctx.memoryBytes,
        restartPolicy: "unless-stopped",
        mounts: [ctx.dataMount],
        appSlug: ctx.appRow.slug,
        kind: "prod",
        commitSha: ctx.commitSha,
        deploymentId: ctx.deploymentId,
      });
      newContainerId = created.containerId;
    } catch (error) {
      const card = classifyDeployError({
        stage: "start",
        logs: error instanceof Error ? error.message : String(error),
        appYaml: ctx.appYaml,
      });
      await this.persistDeploymentFailure(ctx.deploymentId, "failed", card);
      return { ok: false, deploymentId: ctx.deploymentId, status: "failed", errorCard: card };
    }

    const health = await this.waitForHealthy(
      newContainerId,
      ctx.newContainerName,
      ctx.appYaml.runtime.port,
      ctx.appYaml.runtime.healthcheck,
    );

    if (!health.healthy) {
      const containerLogs = await this.docker.getContainerLogs(newContainerId).catch(() => "");
      const combinedLogs = [health.reason, containerLogs].filter(Boolean).join("\n");
      await this.docker.stopAndRemoveContainer(newContainerId).catch(() => {});

      const card = classifyDeployError({
        stage: "healthcheck",
        exitCode: health.oomKilled ? 137 : health.exitCode,
        logs: combinedLogs,
        appYaml: ctx.appYaml,
      });
      await this.persistDeploymentFailure(ctx.deploymentId, "failed", card);
      return {
        ok: false,
        deploymentId: ctx.deploymentId,
        status: "failed",
        imageTag: ctx.imageTag,
        reusedCachedImage: ctx.reusedCachedImage,
        errorCard: card,
      };
    }

    const nowIso = this.clock.nowIso();
    const prevSha = ctx.appRow.liveSha;
    const prevImageTag = ctx.appRow.liveImageTag;

    await this.db
      .update(apps)
      .set({
        status: "live",
        visibility: ctx.appYaml.access.default,
        prevSha,
        prevImageTag,
        liveSha: ctx.commitSha,
        liveImageTag: ctx.imageTag,
        liveContainerId: newContainerId,
        appYamlJson: JSON.stringify(ctx.appYaml),
        approvedExposureJson: ctx.exposureApproved
          ? JSON.stringify(ctx.appYaml.access)
          : ctx.appRow.approvedExposureJson,
        pendingExposureJson: ctx.exposureApproved ? null : ctx.appRow.pendingExposureJson,
        lastDeployedAt: nowIso,
        updatedAt: nowIso,
      })
      .where(eq(apps.id, ctx.appRow.id));

    await this.updateRollingImageTags(ctx.appRow.slug, ctx.imageTag, prevImageTag);
    await this.syncCaddyConfig();

    if (ctx.oldContainerId && ctx.oldContainerId !== newContainerId) {
      await this.docker.stopAndRemoveContainer(ctx.oldContainerId).catch((err) => {
        this.logger.warn("Failed to clean up previous blue/green container", {
          oldContainerId: ctx.oldContainerId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }

    await this.db
      .update(deployments)
      .set({
        status: "live",
        containerId: newContainerId,
        finishedAt: this.clock.nowIso(),
      })
      .where(eq(deployments.id, ctx.deploymentId));

    return {
      ok: true,
      deploymentId: ctx.deploymentId,
      status: "live",
      imageTag: ctx.imageTag,
      containerId: newContainerId,
      containerName: ctx.newContainerName,
      reusedCachedImage: ctx.reusedCachedImage,
    };
  }

  private async executeSqliteSwap(ctx: {
    appRow: typeof apps.$inferSelect;
    appYaml: AppYaml;
    deploymentId: string;
    commitSha: string;
    imageTag: string;
    reusedCachedImage: boolean;
    networkName: string;
    newContainerName: string;
    oldContainerId: string | null;
    oldContainerName: string | null;
    containerEnv: Record<string, string>;
    memoryBytes: number;
    dataMount: ContainerMountSpec;
    hostDataDir: string;
    exposureApproved: boolean;
  }): Promise<DeployResult> {
    // 1. Pre-deploy online WAL-safe SQLite backup BEFORE stopping old container
    let backupBundle: SqliteBackupBundle;
    try {
      backupBundle = await this.backupManager.backupDataDir({
        appId: ctx.appRow.id,
        appSlug: ctx.appRow.slug,
        dataDir: ctx.hostDataDir,
        backupDir: this.getProdBackupDir(ctx.appRow.slug),
        kind: "pre_deploy",
        db: this.db,
      });
    } catch (error) {
      const card = classifyDeployError({
        stage: "swap",
        logs: `Pre-deploy SQLite backup failed: ${error instanceof Error ? error.message : String(error)}`,
        appYaml: ctx.appYaml,
      });
      await this.persistDeploymentFailure(ctx.deploymentId, "failed", card);
      return { ok: false, deploymentId: ctx.deploymentId, status: "failed", errorCard: card };
    }

    const primaryBackupPath = backupBundle.files[0]?.backupPath ?? null;
    if (primaryBackupPath) {
      await this.db
        .update(deployments)
        .set({ backupPath: primaryBackupPath })
        .where(eq(deployments.id, ctx.deploymentId));
    }

    // 2. Stop old container first to guarantee single exclusive SQLite writer
    //    (Caddy buffers traffic for up to 5s via try_duration: "5s")
    if (ctx.oldContainerId) {
      await this.docker.stopContainer(ctx.oldContainerId, 10);
    }

    // 3. Boot new container and wait for healthcheck
    let newContainerId: string | null = null;
    let failureExitCode: number | null = null;
    let failureOom = false;
    let failureLogs = "";
    let healthy = false;

    try {
      const created = await this.docker.createAndStartContainer({
        name: ctx.newContainerName,
        imageTag: ctx.imageTag,
        networkName: ctx.networkName,
        env: ctx.containerEnv,
        memoryBytes: ctx.memoryBytes,
        restartPolicy: "unless-stopped",
        mounts: [ctx.dataMount],
        appSlug: ctx.appRow.slug,
        kind: "prod",
        commitSha: ctx.commitSha,
        deploymentId: ctx.deploymentId,
      });
      newContainerId = created.containerId;

      const health = await this.waitForHealthy(
        newContainerId,
        ctx.newContainerName,
        ctx.appYaml.runtime.port,
        ctx.appYaml.runtime.healthcheck,
      );
      healthy = health.healthy;
      failureExitCode = health.exitCode;
      failureOom = health.oomKilled;
      if (!healthy) {
        const logs = await this.docker.getContainerLogs(newContainerId).catch(() => "");
        failureLogs = [health.reason, logs].filter(Boolean).join("\n");
      }
    } catch (error) {
      healthy = false;
      failureLogs = error instanceof Error ? error.message : String(error);
    }

    if (healthy && newContainerId) {
      const nowIso = this.clock.nowIso();
      const prevSha = ctx.appRow.liveSha;
      const prevImageTag = ctx.appRow.liveImageTag;

      await this.db
        .update(apps)
        .set({
          status: "live",
          visibility: ctx.appYaml.access.default,
          prevSha,
          prevImageTag,
          liveSha: ctx.commitSha,
          liveImageTag: ctx.imageTag,
          liveContainerId: newContainerId,
          appYamlJson: JSON.stringify(ctx.appYaml),
          approvedExposureJson: ctx.exposureApproved
            ? JSON.stringify(ctx.appYaml.access)
            : ctx.appRow.approvedExposureJson,
          pendingExposureJson: ctx.exposureApproved ? null : ctx.appRow.pendingExposureJson,
          lastDeployedAt: nowIso,
          updatedAt: nowIso,
        })
        .where(eq(apps.id, ctx.appRow.id));

      await this.updateRollingImageTags(ctx.appRow.slug, ctx.imageTag, prevImageTag);
      await this.syncCaddyConfig();

      if (ctx.oldContainerId && ctx.oldContainerId !== newContainerId) {
        await this.docker.removeContainer(ctx.oldContainerId, true).catch(() => {});
      }

      await this.db
        .update(deployments)
        .set({
          status: "live",
          containerId: newContainerId,
          finishedAt: this.clock.nowIso(),
        })
        .where(eq(deployments.id, ctx.deploymentId));

      return {
        ok: true,
        deploymentId: ctx.deploymentId,
        status: "live",
        imageTag: ctx.imageTag,
        containerId: newContainerId,
        containerName: ctx.newContainerName,
        reusedCachedImage: ctx.reusedCachedImage,
        backupPath: primaryBackupPath,
      };
    }

    // 4. AUTOMATIC WAL-SAFE ROLLBACK ON FAILURE
    if (newContainerId) {
      await this.docker.stopAndRemoveContainer(newContainerId).catch(() => {});
    }

    if (backupBundle.files.length > 0) {
      await this.backupManager.restoreBundle(backupBundle, ctx.hostDataDir);
    }

    let restoredOld = false;
    if (ctx.oldContainerId) {
      const oldStillExists = await this.docker.inspectContainer(ctx.oldContainerId);
      if (oldStillExists) {
        await this.docker.startContainer(ctx.oldContainerId);
        const oldYaml = parseJsonOrNull<AppYaml>(ctx.appRow.appYamlJson) ?? ctx.appYaml;
        await this.waitForHealthy(
          ctx.oldContainerId,
          ctx.oldContainerName ?? oldStillExists.name,
          oldYaml.runtime.port,
          oldYaml.runtime.healthcheck,
        );
        restoredOld = true;
      }
    }

    if (!restoredOld && ctx.appRow.liveImageTag) {
      const fallbackName = `${getProdContainerName(ctx.appRow.slug, ctx.appRow.liveSha ?? "prev")}-rb-${randomUUID().slice(0, 4)}`;
      const recreated = await this.docker.createAndStartContainer({
        name: fallbackName,
        imageTag: ctx.appRow.liveImageTag,
        networkName: ctx.networkName,
        env: ctx.containerEnv,
        memoryBytes: ctx.memoryBytes,
        restartPolicy: "unless-stopped",
        mounts: [ctx.dataMount],
        appSlug: ctx.appRow.slug,
        kind: "prod",
        commitSha: ctx.appRow.liveSha ?? undefined,
      });
      await this.db
        .update(apps)
        .set({ liveContainerId: recreated.containerId, updatedAt: this.clock.nowIso() })
        .where(eq(apps.id, ctx.appRow.id));
      const oldYaml = parseJsonOrNull<AppYaml>(ctx.appRow.appYamlJson) ?? ctx.appYaml;
      await this.waitForHealthy(
        recreated.containerId,
        fallbackName,
        oldYaml.runtime.port,
        oldYaml.runtime.healthcheck,
      );
      restoredOld = true;
    }

    if (restoredOld) {
      await this.syncCaddyConfig();
    }

    const card = classifyDeployError({
      stage: "healthcheck",
      exitCode: failureOom ? 137 : failureExitCode,
      logs: failureLogs,
      appYaml: ctx.appYaml,
    });
    const finalStatus = restoredOld ? "rolled_back" : "failed";
    await this.persistDeploymentFailure(ctx.deploymentId, finalStatus, card);

    return {
      ok: false,
      deploymentId: ctx.deploymentId,
      status: finalStatus,
      imageTag: ctx.imageTag,
      reusedCachedImage: ctx.reusedCachedImage,
      backupPath: primaryBackupPath,
      errorCard: card,
    };
  }

  /**
   * 1-Click Rollback: restores `prev_image_tag` (and optionally a selected
   * SQLite Time Machine backup from the `backups` table).
   */
  async rollbackApp(slug: string, opts: { backupId?: string } = {}): Promise<RollbackResult> {
    const appRow = await this.db.query.apps.findFirst({
      where: eq(apps.slug, slug),
    });
    if (!appRow) {
      throw new Error(`App "${slug}" not found`);
    }
    if (!appRow.prevImageTag) {
      throw new Error(`App "${slug}" has no previous image tag to roll back to`);
    }

    const deploymentId = `dep_${randomUUID().slice(0, 12)}`;
    const nowIso = this.clock.nowIso();
    const targetImageTag = appRow.prevImageTag;
    const targetSha = appRow.prevSha ?? "prev";
    const appYaml = parseJsonOrNull<AppYaml>(appRow.appYamlJson);
    const port = appYaml?.runtime.port ?? 3000;
    const healthcheck = appYaml?.runtime.healthcheck ?? "/healthz";
    const isSqlite = appYaml?.runtime.db === "sqlite";
    const memoryBytes = parseMemoryBytes(appYaml?.runtime.memory ?? "512m");

    await this.db.insert(deployments).values({
      id: deploymentId,
      appId: appRow.id,
      kind: "prod",
      ref: appRow.defaultBranch,
      commitSha: targetSha,
      status: "deploying",
      imageTag: targetImageTag,
      startedAt: nowIso,
      createdAt: nowIso,
    });

    const networkName = getProdNetworkName(slug);
    await this.docker.ensureNetwork(networkName, {
      internal: false,
      labels: { "dockyard.app": slug, "dockyard.kind": "prod" },
    });
    await this.attachCaddyToNetwork(networkName);

    const runtimeSecrets = await this.vault.getAppSecretsForRuntime(slug);
    const containerEnv: Record<string, string> = {
      ...runtimeSecrets,
      PORT: String(port),
      DOCKYARD_APP: slug,
      DOCKYARD_COMMIT: targetSha,
    };

    const hostDataDir = this.getProdHostDataDir(slug);
    await this.prepareDataDirOwnership(hostDataDir, targetImageTag);
    const dataMount = this.buildDataMount(`apps/${slug}/data`, hostDataDir);

    let restoredBackupPath: string | null = null;
    if (opts.backupId) {
      const backupRow = await this.db.query.backups.findFirst({
        where: and(eq(backups.id, opts.backupId), eq(backups.appId, appRow.id)),
      });
      if (!backupRow) {
        throw new Error(`Backup "${opts.backupId}" not found for app "${slug}"`);
      }
      if (!backupRow.integrityOk) {
        throw new Error(`Backup "${opts.backupId}" did not pass integrity verification`);
      }
      restoredBackupPath = join(this.getProdBackupDir(slug), backupRow.filename);
    }

    const oldContainerId = appRow.liveContainerId;
    if ((isSqlite || restoredBackupPath) && oldContainerId) {
      await this.docker.stopContainer(oldContainerId, 10);
    }

    if (restoredBackupPath) {
      await this.backupManager.restoreBackup(restoredBackupPath, hostDataDir);
    }

    const rollbackContainerName = `${getProdContainerName(slug, targetSha)}-rb-${deploymentId.slice(-4)}`;
    const created = await this.docker.createAndStartContainer({
      name: rollbackContainerName,
      imageTag: targetImageTag,
      networkName,
      env: containerEnv,
      memoryBytes,
      restartPolicy: "unless-stopped",
      mounts: [dataMount],
      appSlug: slug,
      kind: "prod",
      commitSha: targetSha,
      deploymentId,
    });

    const health = await this.waitForHealthy(
      created.containerId,
      rollbackContainerName,
      port,
      healthcheck,
    );
    if (!health.healthy) {
      const logs = await this.docker.getContainerLogs(created.containerId).catch(() => "");
      await this.docker.stopAndRemoveContainer(created.containerId).catch(() => {});
      const card = classifyDeployError({
        stage: "rollback",
        exitCode: health.exitCode,
        logs: [health.reason, logs].filter(Boolean).join("\n"),
        appYaml,
      });
      await this.persistDeploymentFailure(deploymentId, "failed", card);
      return { ok: false, deploymentId, errorCard: card };
    }

    await this.db
      .update(apps)
      .set({
        status: "live",
        prevSha: appRow.liveSha,
        prevImageTag: appRow.liveImageTag,
        liveSha: targetSha,
        liveImageTag: targetImageTag,
        liveContainerId: created.containerId,
        lastDeployedAt: this.clock.nowIso(),
        updatedAt: this.clock.nowIso(),
      })
      .where(eq(apps.id, appRow.id));

    await this.updateRollingImageTags(slug, targetImageTag, appRow.liveImageTag);
    await this.syncCaddyConfig();

    if (oldContainerId && oldContainerId !== created.containerId) {
      await this.docker.stopAndRemoveContainer(oldContainerId).catch(() => {});
    }

    await this.db
      .update(deployments)
      .set({
        status: "live",
        containerId: created.containerId,
        backupPath: restoredBackupPath,
        finishedAt: this.clock.nowIso(),
      })
      .where(eq(deployments.id, deploymentId));

    return {
      ok: true,
      deploymentId,
      restoredImageTag: targetImageTag,
      restoredContainerId: created.containerId,
      restoredContainerName: rollbackContainerName,
      restoredBackupPath,
    };
  }

  /**
   * Deploys an isolated preview container (`apps/<slug>/previews/<ref>` `/data`,
   * never touching production data or DB).
   */
  async deployPreview(input: DeployPreviewInput): Promise<DeployResult> {
    const queueKey = `${input.slug}:preview:${sanitizeRefForDocker(input.ref)}`;
    const queuedResult = await this.buildQueue.enqueue(
      queueKey,
      () => this.executeDeployPreview(input),
      { slug: input.slug, kind: "preview", ref: input.ref, commitSha: input.commitSha },
    );

    if (queuedResult.status === "superseded") {
      return {
        ok: false,
        superseded: true,
        deploymentId: queuedResult.jobId,
        status: "superseded",
      };
    }

    return queuedResult.value;
  }

  private async executeDeployPreview(input: DeployPreviewInput): Promise<DeployResult> {
    const appRow = await this.db.query.apps.findFirst({
      where: eq(apps.slug, input.slug),
    });
    if (!appRow) {
      throw new Error(`App "${input.slug}" not found in database`);
    }

    const safeRef = sanitizeRefForDocker(input.ref);
    const deploymentId = `dep_${randomUUID().slice(0, 12)}`;
    const nowIso = this.clock.nowIso();

    await this.db.insert(deployments).values({
      id: deploymentId,
      appId: appRow.id,
      kind: "preview",
      ref: safeRef,
      prNumber: input.prNumber ?? null,
      commitSha: input.commitSha,
      status: "building",
      startedAt: nowIso,
      createdAt: nowIso,
    });

    const parsedYaml = this.loadAppYaml({
      contextDir: input.contextDir,
      appYamlText: input.appYamlText,
    });
    if (!parsedYaml.ok) {
      const card = classifyDeployError({ stage: "app_yaml", logs: parsedYaml.error });
      await this.persistDeploymentFailure(deploymentId, "failed", card);
      return { ok: false, deploymentId, status: "failed", errorCard: card };
    }

    const appYaml = parsedYaml.data;
    const vaultKeys = await this.vault.listAppSecretKeys(appRow.slug);
    const presentKeySet = new Set(vaultKeys.map((k) => k.key));
    const missingEnvVars = appYaml.env.required.filter((key) => !presentKeySet.has(key));
    if (missingEnvVars.length > 0) {
      const card = classifyDeployError({ stage: "env", missingEnvVars, appYaml });
      await this.persistDeploymentFailure(deploymentId, "failed", card);
      return { ok: false, deploymentId, status: "failed", errorCard: card };
    }

    const memoryBytes = parseMemoryBytes(appYaml.runtime.memory);
    let imageTag: string;
    let reusedCachedImage: boolean;
    try {
      const buildRes = await this.buildOrReuseImage({
        slug: appRow.slug,
        commitSha: input.commitSha,
        contextDir: input.contextDir,
        dockerfile: input.dockerfile,
        memoryLimitBytes: memoryBytes,
        onBuildLog: input.onBuildLog,
      });
      imageTag = buildRes.imageTag;
      reusedCachedImage = buildRes.reusedCachedImage;
    } catch (error) {
      const { exitCode, logs } = extractBuildErrorInfo(error);
      const card = classifyDeployError({ stage: "build", exitCode, logs, appYaml });
      await this.persistDeploymentFailure(deploymentId, "failed", card);
      return { ok: false, deploymentId, status: "failed", errorCard: card };
    }

    await this.db
      .update(deployments)
      .set({ imageTag, status: "deploying" })
      .where(eq(deployments.id, deploymentId));

    // Persist parsed app.yaml on app if not yet stored (needed for preview port resolution)
    if (!appRow.appYamlJson) {
      await this.db
        .update(apps)
        .set({ appYamlJson: JSON.stringify(appYaml), updatedAt: this.clock.nowIso() })
        .where(eq(apps.id, appRow.id));
    }

    const networkName = getPreviewNetworkName(appRow.slug, safeRef);
    await this.docker.ensureNetwork(networkName, {
      internal: false,
      labels: { "dockyard.app": appRow.slug, "dockyard.kind": "preview", "dockyard.ref": safeRef },
    });
    await this.attachCaddyToNetwork(networkName);

    const previewContainerName = getPreviewContainerName(appRow.slug, safeRef);
    await this.docker.stopAndRemoveContainer(previewContainerName).catch(() => {});

    const hostPreviewDir = this.getPreviewHostDataDir(appRow.slug, safeRef);
    await this.prepareDataDirOwnership(hostPreviewDir, imageTag);
    const previewMount = this.buildDataMount(
      `apps/${appRow.slug}/previews/${safeRef}`,
      hostPreviewDir,
    );

    const runtimeSecrets = await this.vault.getAppSecretsForRuntime(appRow.slug);
    const containerEnv: Record<string, string> = {
      ...runtimeSecrets,
      PORT: String(appYaml.runtime.port),
      DOCKYARD_APP: appRow.slug,
      DOCKYARD_COMMIT: input.commitSha,
      DOCKYARD_PREVIEW: "true",
      DOCKYARD_PREVIEW_REF: safeRef,
    };

    const created = await this.docker.createAndStartContainer({
      name: previewContainerName,
      imageTag,
      networkName,
      env: containerEnv,
      memoryBytes,
      restartPolicy: "no",
      mounts: [previewMount],
      appSlug: appRow.slug,
      kind: "preview",
      commitSha: input.commitSha,
      deploymentId,
      labels: { "dockyard.ref": safeRef },
    });

    const health = await this.waitForHealthy(
      created.containerId,
      previewContainerName,
      appYaml.runtime.port,
      appYaml.runtime.healthcheck,
    );

    if (!health.healthy) {
      const logs = await this.docker.getContainerLogs(created.containerId).catch(() => "");
      await this.docker.stopAndRemoveContainer(created.containerId).catch(() => {});
      const card = classifyDeployError({
        stage: "healthcheck",
        exitCode: health.oomKilled ? 137 : health.exitCode,
        logs: [health.reason, logs].filter(Boolean).join("\n"),
        appYaml,
      });
      await this.persistDeploymentFailure(deploymentId, "failed", card);
      return { ok: false, deploymentId, status: "failed", imageTag, errorCard: card };
    }

    // Mark any prior active preview rows for this (appId, ref) as superseded
    const priorActive = await this.db.query.deployments.findMany({
      where: and(
        eq(deployments.appId, appRow.id),
        eq(deployments.kind, "preview"),
        eq(deployments.ref, safeRef),
        inArray(deployments.status, ["live", "sleeping"]),
      ),
    });
    for (const prior of priorActive) {
      if (prior.id !== deploymentId) {
        await this.db
          .update(deployments)
          .set({ status: "superseded" })
          .where(eq(deployments.id, prior.id));
      }
    }

    const doneIso = this.clock.nowIso();
    await this.db
      .update(deployments)
      .set({
        status: "live",
        containerId: created.containerId,
        lastActiveAt: doneIso,
        finishedAt: doneIso,
      })
      .where(eq(deployments.id, deploymentId));

    await this.syncCaddyConfig();

    return {
      ok: true,
      deploymentId,
      status: "live",
      imageTag,
      containerId: created.containerId,
      containerName: previewContainerName,
      reusedCachedImage,
    };
  }

  /**
   * Stops live preview containers idle beyond `idleMs` (default 30 min),
   * marks them `sleeping`, and reloads Caddy to route them to `/internal/wake/<id>`.
   */
  async sleepIdlePreviews(idleMs = DEFAULT_PREVIEW_IDLE_MS): Promise<string[]> {
    const cutoffMs = this.clock.now().getTime() - idleMs;
    const livePreviews = await this.db.query.deployments.findMany({
      where: and(eq(deployments.kind, "preview"), eq(deployments.status, "live")),
    });

    const sleptIds: string[] = [];

    for (const preview of livePreviews) {
      const activityIso = preview.lastActiveAt ?? preview.finishedAt ?? preview.createdAt;
      const activityMs = Date.parse(activityIso);
      if (Number.isNaN(activityMs) || activityMs > cutoffMs) {
        continue;
      }

      if (preview.containerId) {
        await this.docker.stopContainer(preview.containerId, 10).catch((err) => {
          this.logger.warn("Failed to stop idle preview container", {
            deploymentId: preview.id,
            containerId: preview.containerId,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }

      await this.db
        .update(deployments)
        .set({ status: "sleeping" })
        .where(eq(deployments.id, preview.id));

      sleptIds.push(preview.id);
    }

    if (sleptIds.length > 0) {
      await this.syncCaddyConfig();
    }

    return sleptIds;
  }

  /**
   * Wakes a sleeping preview deployment with a single-flight lock so concurrent
   * HTTP requests coalesce onto one container boot & healthcheck.
   */
  wakePreview(deploymentId: string): Promise<WakePreviewResult> {
    const existing = this.wakeInFlight.get(deploymentId);
    if (existing) {
      return existing;
    }

    const promise = this.executeWakePreview(deploymentId).finally(() => {
      this.wakeInFlight.delete(deploymentId);
    });

    this.wakeInFlight.set(deploymentId, promise);
    return promise;
  }

  private async executeWakePreview(deploymentId: string): Promise<WakePreviewResult> {
    const dep = await this.db.query.deployments.findFirst({
      where: and(eq(deployments.id, deploymentId), eq(deployments.kind, "preview")),
    });
    if (!dep) {
      throw new Error(`Preview deployment "${deploymentId}" not found`);
    }

    const appRow = await this.db.query.apps.findFirst({
      where: eq(apps.id, dep.appId),
    });
    if (!appRow) {
      throw new Error(`App "${dep.appId}" not found for preview "${deploymentId}"`);
    }

    const appYaml = parseJsonOrNull<AppYaml>(appRow.appYamlJson);
    const port = appYaml?.runtime.port ?? 3000;
    const healthcheck = appYaml?.runtime.healthcheck ?? "/healthz";
    const memoryBytes = parseMemoryBytes(appYaml?.runtime.memory ?? "512m");
    const previewContainerName = getPreviewContainerName(appRow.slug, dep.ref);

    if (dep.status === "live" && dep.containerId) {
      const inspection = await this.docker.inspectContainer(dep.containerId);
      if (inspection?.running) {
        await this.db
          .update(deployments)
          .set({ lastActiveAt: this.clock.nowIso() })
          .where(eq(deployments.id, dep.id));
        return {
          deploymentId: dep.id,
          upstreamHost: inspection.name || previewContainerName,
          port,
          wasSleeping: false,
        };
      }
    }

    const networkName = getPreviewNetworkName(appRow.slug, dep.ref);
    await this.docker.ensureNetwork(networkName, {
      internal: false,
      labels: { "dockyard.app": appRow.slug, "dockyard.kind": "preview", "dockyard.ref": dep.ref },
    });
    await this.attachCaddyToNetwork(networkName);

    let containerId = dep.containerId;
    const existing = containerId ? await this.docker.inspectContainer(containerId) : null;

    if (existing) {
      if (!existing.running) {
        await this.docker.startContainer(existing.id);
      }
      containerId = existing.id;
    } else {
      if (!dep.imageTag) {
        throw new Error(`Preview "${deploymentId}" has no imageTag to boot`);
      }
      const hostPreviewDir = this.getPreviewHostDataDir(appRow.slug, dep.ref);
      await this.prepareDataDirOwnership(hostPreviewDir, dep.imageTag);
      const previewMount = this.buildDataMount(
        `apps/${appRow.slug}/previews/${sanitizeRefForDocker(dep.ref)}`,
        hostPreviewDir,
      );
      const runtimeSecrets = await this.vault.getAppSecretsForRuntime(appRow.slug);
      const created = await this.docker.createAndStartContainer({
        name: previewContainerName,
        imageTag: dep.imageTag,
        networkName,
        env: {
          ...runtimeSecrets,
          PORT: String(port),
          DOCKYARD_APP: appRow.slug,
          DOCKYARD_COMMIT: dep.commitSha,
          DOCKYARD_PREVIEW: "true",
          DOCKYARD_PREVIEW_REF: dep.ref,
        },
        memoryBytes,
        restartPolicy: "no",
        mounts: [previewMount],
        appSlug: appRow.slug,
        kind: "preview",
        commitSha: dep.commitSha,
        deploymentId: dep.id,
        labels: { "dockyard.ref": dep.ref },
      });
      containerId = created.containerId;
    }

    const health = await this.waitForHealthy(containerId, previewContainerName, port, healthcheck);
    if (!health.healthy) {
      throw new Error(
        `Preview "${deploymentId}" failed healthcheck on wake: ${health.reason ?? "unhealthy"}`,
      );
    }

    await this.db
      .update(deployments)
      .set({
        status: "live",
        containerId,
        lastActiveAt: this.clock.nowIso(),
      })
      .where(eq(deployments.id, dep.id));

    await this.syncCaddyConfig();

    const inspected = await this.docker.inspectContainer(containerId);
    return {
      deploymentId: dep.id,
      upstreamHost: inspected?.name ?? previewContainerName,
      port,
      wasSleeping: true,
    };
  }

  /**
   * Rebuilds the complete Caddy JSON configuration from `factory.db` and pushes
   * it atomically over Caddy's Unix socket (`POST /load`).
   */
  async syncCaddyConfig(): Promise<CaddyJsonConfig> {
    const allApps = await this.db.query.apps.findMany();
    const appById = new Map(allApps.map((row) => [row.id, row]));

    const appRoutes: CaddyAppRouteInput[] = [];
    for (const appRow of allApps) {
      if (appRow.status !== "live" || !appRow.liveContainerId) {
        continue;
      }
      const appYaml = parseJsonOrNull<AppYaml>(appRow.appYamlJson);
      const port = appYaml?.runtime.port ?? 3000;
      const access: AppAccessSpec = appYaml?.access ?? {
        default: appRow.visibility,
        public_paths: [],
        protected_paths: [],
      };
      const inspected = await this.docker.inspectContainer(appRow.liveContainerId);
      const upstreamHost =
        inspected?.name ?? getProdContainerName(appRow.slug, appRow.liveSha ?? "live");

      appRoutes.push({
        slug: appRow.slug,
        upstreamHost,
        port,
        customDomain: appRow.customDomain,
        access,
        feedbackEnabled: appYaml?.feedback === true,
      });
    }

    const activePreviews = await this.db.query.deployments.findMany({
      where: and(
        eq(deployments.kind, "preview"),
        inArray(deployments.status, ["live", "sleeping"]),
      ),
      orderBy: [desc(deployments.createdAt)],
    });

    const previewRoutes: CaddyPreviewRouteInput[] = [];
    const seenPreviewKeys = new Set<string>();

    for (const dep of activePreviews) {
      const appRow = appById.get(dep.appId);
      if (!appRow) {
        continue;
      }
      const key = `${appRow.id}:${dep.ref}`;
      if (seenPreviewKeys.has(key)) {
        continue;
      }
      seenPreviewKeys.add(key);

      const appYaml = parseJsonOrNull<AppYaml>(appRow.appYamlJson);
      const port = appYaml?.runtime.port ?? 3000;
      const isSleeping = dep.status === "sleeping";
      let upstreamHost: string | null = null;
      if (!isSleeping) {
        const inspected = dep.containerId
          ? await this.docker.inspectContainer(dep.containerId)
          : null;
        upstreamHost = inspected?.name ?? getPreviewContainerName(appRow.slug, dep.ref);
      }

      previewRoutes.push({
        deploymentId: dep.id,
        slug: appRow.slug,
        kind: typeof dep.prNumber === "number" ? "pr" : "draft",
        prNumber: dep.prNumber,
        status: isSleeping ? "sleeping" : "live",
        upstreamHost,
        port,
      });
    }

    let effectiveMode = this.config.mode;
    let effectiveDomain = this.config.domain;
    let effectiveLanDirect = this.config.lanDirect;
    let setupComplete = true;

    if (this.config.syncSystemConfigFromDb) {
      const [sysRow, setupRow] = await Promise.all([
        this.db.query.settings.findFirst({ where: eq(settings.key, "system.config") }),
        this.db.query.settings.findFirst({ where: eq(settings.key, "setup.state") }),
      ]);
      if (sysRow) {
        const parsedSys = parseJsonOrNull<unknown>(sysRow.valueJson);
        if (parsedSys) {
          const validSys = parseSystemConfig(parsedSys);
          effectiveMode = validSys.mode;
          effectiveDomain = validSys.domain;
          effectiveLanDirect = validSys.lanDirect;
        }
      }
      if (setupRow) {
        const parsedSetup = parseJsonOrNull<{ setupComplete?: boolean }>(setupRow.valueJson);
        setupComplete = Boolean(parsedSetup?.setupComplete);
      } else {
        setupComplete = false;
      }
    }

    const config = generateCaddyConfig({
      mode: effectiveMode,
      domain: effectiveDomain,
      lanDirect: effectiveLanDirect,
      setupComplete,
      dockyardUpstream: this.config.dockyardUpstream,
      adminSocketPath: this.config.caddyAdminSocket,
      accessLogPath: this.config.caddyAccessLogPath,
      apps: appRoutes,
      previews: previewRoutes,
    });

    await this.caddy.loadConfig(config);
    return config;
  }

  /**
   * Re-attaches `dockyard-caddy` to every active app/preview network and
   * pushes the current Caddy config via `/load`.
   */
  async reattachAndReloadCaddy(): Promise<string[]> {
    const networksToAttach = new Set<string>();

    const allApps = await this.db.query.apps.findMany();
    const appById = new Map(allApps.map((row) => [row.id, row]));

    for (const appRow of allApps) {
      if (appRow.status === "live") {
        networksToAttach.add(getProdNetworkName(appRow.slug));
      }
    }

    const activePreviews = await this.db.query.deployments.findMany({
      where: and(
        eq(deployments.kind, "preview"),
        inArray(deployments.status, ["live", "sleeping"]),
      ),
    });

    for (const preview of activePreviews) {
      const appRow = appById.get(preview.appId);
      if (appRow) {
        networksToAttach.add(getPreviewNetworkName(appRow.slug, preview.ref));
      }
    }

    const attached: string[] = [];
    for (const networkName of networksToAttach) {
      await this.docker.ensureNetwork(networkName);
      await this.docker.attachNetwork(networkName, this.config.caddyContainerName);
      if (this.config.selfContainerId) {
        await this.docker.attachNetwork(networkName, this.config.selfContainerId).catch(() => {});
      }
      attached.push(networkName);
    }

    // Also keep dockyard-caddy attached to net-tunnel whenever cloudflared is present
    const cloudflaredInfo = this.config.cloudflaredContainerName
      ? await this.docker.inspectContainer(this.config.cloudflaredContainerName).catch(() => null)
      : null;
    if (cloudflaredInfo) {
      await this.docker.ensureNetwork(this.config.tunnelNetworkName, {
        internal: false,
        labels: { "dockyard.role": "tunnel" },
      });
      await this.docker.attachNetwork(
        this.config.tunnelNetworkName,
        this.config.caddyContainerName,
      );
      attached.push(this.config.tunnelNetworkName);
    }

    // Brief wait for Caddy admin socket readiness after container start
    for (let attempt = 0; attempt < 10; attempt++) {
      if (await this.caddy.healthCheck()) {
        break;
      }
      await Bun.sleep(100);
    }

    await this.syncCaddyConfig();
    return attached;
  }

  /**
   * Watches Docker container `start` events for `dockyard-caddy` and
   * automatically re-attaches it to all active `net-dockyard-*` networks +
   * reloads Caddy config.
   */
  startCaddyWatcher(onReattached?: (attachedNetworks: string[]) => void): DockerEventSubscription {
    return this.docker.watchEvents(async (event: DockerContainerEvent) => {
      if (event.action !== "start") {
        return;
      }
      const cleanName = event.containerName.replace(/^\//, "");
      if (cleanName !== this.config.caddyContainerName) {
        return;
      }
      try {
        const attached = await this.reattachAndReloadCaddy();
        onReattached?.(attached);
      } catch (error) {
        this.logger.error("Failed to reattach and reload Caddy after restart", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });
  }
}
