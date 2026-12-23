import { resolve, sep } from "node:path";
import type {
  BackupAdapter,
  Logger,
  OffsiteSnapshotInfo,
  SqliteBackupResult,
} from "@dockyard/core";
import { createNoopLogger } from "../runtime/defaults.ts";
import { SqliteBackupManager } from "../runtime/sqlite-backup.ts";

export interface ResticConfig {
  repository: string;
  password: string;
  awsAccessKeyId?: string;
  awsSecretAccessKey?: string;
  awsDefaultRegion?: string;
  b2AccountId?: string;
  b2AccountKey?: string;
}

export interface ResticPrunePolicy {
  keepDaily?: number;
  keepWeekly?: number;
  keepMonthly?: number;
}

export interface ResticCommandRunner {
  run(
    args: string[],
    env: Record<string, string | undefined>,
  ): Promise<{ exitCode: number; stdout: string; stderr: string }>;
}

export interface ResticBackupAdapterOptions {
  config?: ResticConfig;
  getConfig?: () => Promise<ResticConfig | null>;
  keysDir?: string;
  resticBinary?: string;
  sqliteBackupManager?: SqliteBackupManager;
  runner?: ResticCommandRunner;
  logger?: Logger;
}

export const RESTIC_MANDATORY_EXCLUDES = [
  "apps/*/previews/**",
  "**/previews/**",
  "master.key",
  "**/master.key",
  "dockyard_keys",
  "**/dockyard_keys/**",
] as const;

function defaultResticRunner(binary: string): ResticCommandRunner {
  return {
    async run(args, env) {
      const proc = Bun.spawn([binary, ...args], {
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { exitCode, stdout, stderr };
    },
  };
}

function assertNotBackingUpKeysDir(dataDir: string, keysDir?: string): void {
  const resolvedData = resolve(dataDir);
  if (resolvedData.endsWith(`${sep}dockyard_keys`) || resolvedData.endsWith(`${sep}master.key`)) {
    throw new Error(
      `Refusing to back up vault keys path "${dataDir}" to offsite restic repository`,
    );
  }
  if (keysDir) {
    const resolvedKeys = resolve(keysDir);
    if (resolvedData === resolvedKeys || resolvedData.startsWith(`${resolvedKeys}${sep}`)) {
      throw new Error(`Refusing to back up vault keys directory "${resolvedKeys}" via restic`);
    }
  }
}

/**
 * Offsite `restic` CLI backup adapter supporting S3 / Cloudflare R2 / Backblaze B2.
 * - Injects credentials strictly via subprocess env (NEVER CLI args, NEVER logged)
 * - Always excludes `apps/ * /previews/**`, `master.key`, and `dockyard_keys`
 */
export class ResticBackupAdapter implements BackupAdapter {
  private readonly staticConfig: ResticConfig | null;
  private readonly getConfigFn?: () => Promise<ResticConfig | null>;
  private readonly keysDir?: string;
  private readonly sqliteManager: SqliteBackupManager;
  private readonly runner: ResticCommandRunner;
  private readonly logger: Logger;

  constructor(options: ResticBackupAdapterOptions = {}) {
    this.staticConfig = options.config ?? null;
    this.getConfigFn = options.getConfig;
    this.keysDir = options.keysDir;
    this.sqliteManager = options.sqliteBackupManager ?? new SqliteBackupManager();
    this.runner = options.runner ?? defaultResticRunner(options.resticBinary ?? "restic");
    this.logger = options.logger ?? createNoopLogger();
  }

  private async resolveConfig(): Promise<ResticConfig> {
    const cfg = this.getConfigFn ? await this.getConfigFn() : this.staticConfig;
    if (!cfg?.repository.trim() || !cfg.password.trim()) {
      throw new Error("Restic offsite backup repository and password are not configured");
    }
    return cfg;
  }

  private buildSubprocessEnv(cfg: ResticConfig): Record<string, string | undefined> {
    const env: Record<string, string | undefined> = {
      ...process.env,
      RESTIC_REPOSITORY: cfg.repository.trim(),
      RESTIC_PASSWORD: cfg.password,
    };
    if (cfg.awsAccessKeyId) {
      env.AWS_ACCESS_KEY_ID = cfg.awsAccessKeyId;
    }
    if (cfg.awsSecretAccessKey) {
      env.AWS_SECRET_ACCESS_KEY = cfg.awsSecretAccessKey;
    }
    if (cfg.awsDefaultRegion) {
      env.AWS_DEFAULT_REGION = cfg.awsDefaultRegion;
    }
    if (cfg.b2AccountId) {
      env.B2_ACCOUNT_ID = cfg.b2AccountId;
    }
    if (cfg.b2AccountKey) {
      env.B2_ACCOUNT_KEY = cfg.b2AccountKey;
    }
    return env;
  }

  private async execRestic(
    args: string[],
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const cfg = await this.resolveConfig();
    const env = this.buildSubprocessEnv(cfg);
    return this.runner.run(args, env);
  }

  async initRepo(): Promise<{ initialized: boolean; alreadyExisted: boolean }> {
    const check = await this.execRestic(["cat", "config"]);
    if (check.exitCode === 0) {
      return { initialized: true, alreadyExisted: true };
    }

    const init = await this.execRestic(["init"]);
    if (init.exitCode === 0) {
      return { initialized: true, alreadyExisted: false };
    }
    if (/already initialized|config file already exists/i.test(init.stderr)) {
      return { initialized: true, alreadyExisted: true };
    }
    throw new Error(`restic init failed (exit ${init.exitCode}): ${init.stderr.trim()}`);
  }

  async backupDataDir(
    dataDir: string,
    tags: string[] = ["dockyard"],
  ): Promise<OffsiteSnapshotInfo> {
    assertNotBackingUpKeysDir(dataDir, this.keysDir);

    const args: string[] = ["backup", "--json"];
    for (const pattern of RESTIC_MANDATORY_EXCLUDES) {
      args.push("--exclude", pattern);
    }
    for (const tag of tags) {
      args.push("--tag", tag);
    }
    args.push(resolve(dataDir));

    const res = await this.execRestic(args);
    if (res.exitCode !== 0) {
      throw new Error(`restic backup failed (exit ${res.exitCode}): ${res.stderr.trim()}`);
    }

    let snapshotId = "";
    let sizeBytes = 0;
    for (const rawLine of res.stdout.split("\n")) {
      const line = rawLine.trim();
      if (!line) {
        continue;
      }
      try {
        const parsed = JSON.parse(line) as {
          message_type?: string;
          snapshot_id?: string;
          total_bytes_processed?: number;
        };
        if (parsed.message_type === "summary") {
          snapshotId = parsed.snapshot_id ?? snapshotId;
          sizeBytes = parsed.total_bytes_processed ?? sizeBytes;
        }
      } catch {
        // Ignore non-JSON progress lines
      }
    }

    this.logger.info("Completed restic offsite backup", { snapshotId, sizeBytes });
    return {
      id: snapshotId || "unknown",
      createdAt: new Date().toISOString(),
      sizeBytes,
      tags,
    };
  }

  async listSnapshots(): Promise<OffsiteSnapshotInfo[]> {
    const res = await this.execRestic(["snapshots", "--json"]);
    if (res.exitCode !== 0) {
      throw new Error(`restic snapshots failed (exit ${res.exitCode}): ${res.stderr.trim()}`);
    }

    const trimmed = res.stdout.trim();
    if (!trimmed) {
      return [];
    }

    const raw = JSON.parse(trimmed) as Array<{
      id?: string;
      short_id?: string;
      time?: string;
      tags?: string[];
      summary?: { total_bytes_processed?: number };
    }>;

    return (Array.isArray(raw) ? raw : []).map((snap) => ({
      id: snap.short_id ?? snap.id ?? "",
      createdAt: snap.time ?? "",
      sizeBytes: snap.summary?.total_bytes_processed ?? 0,
      tags: Array.isArray(snap.tags) ? snap.tags : [],
    }));
  }

  async restoreSnapshot(snapshotId: string, targetDir: string): Promise<void> {
    const cleanId = snapshotId.trim();
    if (!/^[a-zA-Z0-9_-]+$/.test(cleanId)) {
      throw new Error(`Invalid restic snapshot ID "${snapshotId}"`);
    }

    const res = await this.execRestic(["restore", cleanId, "--target", resolve(targetDir)]);
    if (res.exitCode !== 0) {
      throw new Error(`restic restore failed (exit ${res.exitCode}): ${res.stderr.trim()}`);
    }
  }

  async prune(policy: ResticPrunePolicy = {}): Promise<void> {
    const keepDaily = policy.keepDaily ?? 7;
    const keepWeekly = policy.keepWeekly ?? 4;
    const keepMonthly = policy.keepMonthly ?? 3;

    const res = await this.execRestic([
      "forget",
      "--prune",
      "--keep-daily",
      String(keepDaily),
      "--keep-weekly",
      String(keepWeekly),
      "--keep-monthly",
      String(keepMonthly),
    ]);
    if (res.exitCode !== 0) {
      throw new Error(`restic forget --prune failed (exit ${res.exitCode}): ${res.stderr.trim()}`);
    }
  }

  // --- BackupAdapter interface delegation ---

  async createSqliteBackup(sourceDbPath: string, outputDir: string): Promise<SqliteBackupResult> {
    const record = await this.sqliteManager.backupSingleFile({
      sourceDbPath,
      backupDir: outputDir,
      kind: "manual",
    });
    return {
      filename: record.filename,
      path: record.backupPath,
      sizeBytes: record.sizeBytes,
      sha256: record.sha256,
      integrityOk: record.integrityOk,
    };
  }

  async verifySqliteIntegrity(dbPath: string): Promise<boolean> {
    return this.sqliteManager.verifyIntegrity(dbPath);
  }

  async runOffsiteSnapshot(options: {
    sourceDir: string;
    tags?: string[];
  }): Promise<OffsiteSnapshotInfo> {
    return this.backupDataDir(options.sourceDir, options.tags);
  }

  async listOffsiteSnapshots(): Promise<OffsiteSnapshotInfo[]> {
    return this.listSnapshots();
  }

  async restoreOffsiteSnapshot(snapshotId: string, targetDir: string): Promise<void> {
    return this.restoreSnapshot(snapshotId, targetDir);
  }
}
