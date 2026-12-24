import type { JwksDocument } from "../auth/cf-access-jwt.ts";
import type { CaddyJsonConfig } from "../generators/caddy-config.ts";
import type { CloudflareCurrentState, CloudflareDiffPlan } from "../generators/cloudflare-plan.ts";
import type { RawPentestFinding } from "../pentest/types.ts";

// --- Clock & Logger ---

export interface Clock {
  now(): Date;
  nowIso(): string;
  nowSeconds(): number;
}

export interface Logger {
  debug(message: string, context?: Record<string, unknown>): void;
  info(message: string, context?: Record<string, unknown>): void;
  warn(message: string, context?: Record<string, unknown>): void;
  error(message: string, context?: Record<string, unknown>): void;
  child(bindings: Record<string, unknown>): Logger;
}

// --- Docker Adapter ---

export interface DockerBuildOptions {
  contextDir: string;
  dockerfile?: string;
  imageTag: string;
  buildArgs?: Record<string, string>;
}

export interface DockerBuildResult {
  imageId: string;
  imageTag: string;
  logs: string;
}

export interface DockerVolumeMount {
  volumeName: string;
  subpath?: string;
  target: string;
  readOnly?: boolean;
}

export interface DockerRunContainerOptions {
  name: string;
  imageTag: string;
  networkName: string;
  env: Record<string, string>;
  memoryBytes: number;
  pidsLimit?: number;
  user?: string;
  mounts?: DockerVolumeMount[];
  labels?: Record<string, string>;
  internalOnly?: boolean;
}

export interface DockerContainerStatus {
  id: string;
  name: string;
  running: boolean;
  exitCode: number | null;
  oomKilled: boolean;
  ipAddress: string | null;
}

export interface DockerAdapter {
  buildImage(options: DockerBuildOptions): Promise<DockerBuildResult>;
  ensureNetwork(options: { name: string; internal?: boolean; subnet?: string }): Promise<string>;
  removeNetwork(name: string): Promise<void>;
  connectToNetwork(containerNameOrId: string, networkName: string): Promise<void>;
  disconnectFromNetwork(containerNameOrId: string, networkName: string): Promise<void>;
  runContainer(options: DockerRunContainerOptions): Promise<{ containerId: string }>;
  startContainer(containerIdOrName: string): Promise<void>;
  stopContainer(containerIdOrName: string, timeoutSeconds?: number): Promise<void>;
  removeContainer(containerIdOrName: string, force?: boolean): Promise<void>;
  inspectContainer(containerIdOrName: string): Promise<DockerContainerStatus | null>;
  getContainerLogs(containerIdOrName: string, tailLines?: number): Promise<string>;
  pruneDangling(): Promise<{ reclaimedBytes: number }>;
}

// --- Caddy Adapter ---

export interface CaddyAdapter {
  loadConfig(config: CaddyJsonConfig): Promise<void>;
  getConfig(): Promise<CaddyJsonConfig>;
  isHealthy(): Promise<boolean>;
}

// --- GitHub Adapter ---

export interface GitHubRepoInfo {
  owner: string;
  name: string;
  defaultBranch: string;
  private: boolean;
  cloneUrl: string;
}

export interface GitHubPrMergeVerification {
  verified: boolean;
  prNumber: number | null;
  mergedBy: string | null;
  ciChecksPassed: boolean;
}

export interface GitHubAdapter {
  getRepo(owner: string, repo: string): Promise<GitHubRepoInfo>;
  getFileContent(owner: string, repo: string, path: string, ref: string): Promise<string | null>;
  verifyPrMerge(owner: string, repo: string, commitSha: string): Promise<GitHubPrMergeVerification>;
  createIssue(options: {
    owner: string;
    repo: string;
    title: string;
    body: string;
    labels?: string[];
  }): Promise<{ number: number; url: string }>;
  ensureBranchProtection(owner: string, repo: string, branch: string): Promise<void>;
  pushDirectoryToRepo(options: {
    owner: string;
    repo: string;
    branch: string;
    sourceDir: string;
    commitMessage?: string;
  }): Promise<{ commitSha: string }>;
  verifyWebhookSignature(
    payload: string,
    signatureHeader: string,
    secret: string,
  ): Promise<boolean>;
}

// --- Cloudflare Adapter ---

export interface CloudflareAdapter {
  getCurrentState(options: {
    accountId: string;
    zoneId: string;
    tunnelId: string;
  }): Promise<CloudflareCurrentState>;
  applyDiffPlan(options: {
    accountId: string;
    zoneId: string;
    tunnelId: string;
    plan: CloudflareDiffPlan;
  }): Promise<void>;
  getJwks(teamDomain: string): Promise<JwksDocument>;
  ensureNamedTunnel(options: {
    accountId: string;
    name: string;
  }): Promise<{ tunnelId: string; tunnelToken: string }>;
}

// --- Backup Adapter ---

export interface SqliteBackupResult {
  filename: string;
  path: string;
  sizeBytes: number;
  sha256: string;
  integrityOk: boolean;
}

export interface OffsiteSnapshotInfo {
  id: string;
  createdAt: string;
  sizeBytes: number;
  tags: string[];
}

export interface BackupAdapter {
  createSqliteBackup(sourceDbPath: string, outputDir: string): Promise<SqliteBackupResult>;
  verifySqliteIntegrity(dbPath: string): Promise<boolean>;
  runOffsiteSnapshot(options: { sourceDir: string; tags?: string[] }): Promise<OffsiteSnapshotInfo>;
  listOffsiteSnapshots(): Promise<OffsiteSnapshotInfo[]>;
  restoreOffsiteSnapshot(snapshotId: string, targetDir: string): Promise<void>;
}

// --- Pentest Adapter ---

export interface PentestTargetContext {
  appSlug: string;
  commitSha: string;
  baseUrl: string;
  healthcheckPath: string;
  publicPaths: readonly string[];
  protectedPaths: readonly string[];
  isolatedNetworkName: string;
}

export interface PentestAdapterResult {
  adapter: string;
  passed: boolean;
  findings: RawPentestFinding[];
  durationMs: number;
}

export interface PentestAdapter {
  readonly name: string;
  runScan(target: PentestTargetContext): Promise<PentestAdapterResult>;
}

// --- Alert Adapter ---

export interface AlertMessage {
  severity: "info" | "warning" | "critical";
  title: string;
  body: string;
  appSlug?: string;
  url?: string;
}

export interface AlertAdapter {
  sendAlert(message: AlertMessage): Promise<void>;
}
