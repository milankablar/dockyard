import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { backups, type Clock, type DockyardDb, type Logger } from "@dockyard/core";
import { createNoopLogger, createSystemClock } from "./defaults.ts";

export type BackupKind = "pre_deploy" | "scheduled" | "manual" | "self_upgrade";

export interface SqliteFileBackupRecord {
  backupId: string;
  sourceRelativePath: string;
  filename: string;
  backupPath: string;
  sizeBytes: number;
  sha256: string;
  integrityOk: boolean;
  createdAt: string;
}

export interface SqliteBackupBundle {
  appId: string | null;
  appSlug: string;
  kind: BackupKind;
  backupDir: string;
  files: SqliteFileBackupRecord[];
  createdAt: string;
}

export interface RestoreBackupResult {
  backupPath: string;
  restoredPath: string;
  removedSidecars: string[];
  integrityOk: boolean;
}

export interface SqliteBackupManagerOptions {
  clock?: Clock;
  logger?: Logger;
}

const TARGET_MARKER = "__target__";
const SQLITE_FILE_REGEX = /\.(?:db|sqlite)$/i;

function escapeSqlStringLiteral(value: string): string {
  return value.replace(/'/g, "''");
}

function sha256File(filePath: string): string {
  const bytes = readFileSync(filePath);
  return createHash("sha256").update(bytes).digest("hex");
}

function discoverSqliteFiles(rootDir: string): string[] {
  if (!existsSync(rootDir)) {
    return [];
  }

  const found: string[] = [];
  const walk = (currentDir: string, depth: number): void => {
    if (depth > 6) {
      return;
    }
    const entries = readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name.includes(".restore.tmp.")) {
        continue;
      }
      const fullPath = join(currentDir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath, depth + 1);
      } else if (entry.isFile() && SQLITE_FILE_REGEX.test(entry.name)) {
        found.push(fullPath);
      }
    }
  };

  walk(rootDir, 0);
  found.sort();
  return found;
}

export function decodeBackupTargetRelativePath(backupFilename: string): string {
  const markerIndex = backupFilename.indexOf(TARGET_MARKER);
  if (markerIndex >= 0) {
    const encoded = backupFilename.slice(markerIndex + TARGET_MARKER.length);
    const decoded = decodeURIComponent(encoded);
    if (decoded.length > 0) {
      return decoded;
    }
  }
  return backupFilename;
}

function resolveSafeTargetPath(targetDataDir: string, relativeTarget: string): string {
  const rootResolved = resolve(targetDataDir);
  const candidate = resolve(rootResolved, relativeTarget);
  if (candidate !== rootResolved && !candidate.startsWith(`${rootResolved}${sep}`)) {
    throw new Error(
      `Refusing to restore backup outside target data directory ("${relativeTarget}")`,
    );
  }
  return candidate;
}

/**
 * WAL-safe online SQLite backup & restore manager powered by `bun:sqlite`
 * `VACUUM INTO` and `PRAGMA quick_check` (zero external `sqlite3` binary).
 */
export class SqliteBackupManager {
  private readonly clock: Clock;
  private readonly logger: Logger;

  constructor(options: SqliteBackupManagerOptions = {}) {
    this.clock = options.clock ?? createSystemClock();
    this.logger = options.logger ?? createNoopLogger();
  }

  /**
   * Verifies SQLite database integrity via `PRAGMA quick_check`.
   * Returns true iff every returned row is strictly `"ok"`.
   */
  verifyIntegrity(dbPath: string): boolean {
    if (!existsSync(dbPath)) {
      return false;
    }
    let handle: Database | null = null;
    try {
      handle = new Database(dbPath, { readonly: true });
      const rows = handle.query<{ quick_check: string }, []>("PRAGMA quick_check;").all();
      if (rows.length === 0) {
        return false;
      }
      return rows.every((row) => row.quick_check === "ok");
    } catch (error) {
      this.logger.warn("SQLite integrity check failed", {
        dbPath,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    } finally {
      handle?.close();
    }
  }

  /**
   * Performs a WAL-safe online backup of a single SQLite file via `VACUUM INTO`,
   * verifies `PRAGMA quick_check`, computes SHA-256, and optionally records it in `backups`.
   */
  async backupSingleFile(opts: {
    sourceDbPath: string;
    backupDir: string;
    kind: BackupKind;
    appId?: string | null;
    relativeName?: string;
    db?: DockyardDb;
  }): Promise<SqliteFileBackupRecord> {
    if (!existsSync(opts.sourceDbPath)) {
      throw new Error(`SQLite source database not found at "${opts.sourceDbPath}"`);
    }

    mkdirSync(opts.backupDir, { recursive: true });

    const createdAt = this.clock.nowIso();
    const stamp = createdAt.replace(/[:.]/g, "-");
    const backupId = `bkp_${randomUUID().slice(0, 12)}`;
    const sourceRelativePath = opts.relativeName ?? basename(opts.sourceDbPath);
    const filename = `${stamp}_${opts.kind}_${backupId}${TARGET_MARKER}${encodeURIComponent(sourceRelativePath)}`;
    const backupPath = join(opts.backupDir, filename);

    let sourceDb: Database | null = null;
    try {
      sourceDb = new Database(opts.sourceDbPath, { create: false });
      sourceDb.exec("PRAGMA busy_timeout = 5000;");
      sourceDb.exec(`VACUUM INTO '${escapeSqlStringLiteral(backupPath)}'`);
    } finally {
      sourceDb?.close();
    }

    const integrityOk = this.verifyIntegrity(backupPath);
    const sizeBytes = statSync(backupPath).size;
    const sha256 = sha256File(backupPath);

    if (opts.db) {
      await opts.db.insert(backups).values({
        id: backupId,
        appId: opts.appId ?? null,
        kind: opts.kind,
        filename,
        sizeBytes,
        sha256,
        integrityOk,
        createdAt,
      });
    }

    if (!integrityOk) {
      throw new Error(`SQLite backup "${backupPath}" failed PRAGMA quick_check`);
    }

    return {
      backupId,
      sourceRelativePath,
      filename,
      backupPath,
      sizeBytes,
      sha256,
      integrityOk,
      createdAt,
    };
  }

  /**
   * Backs up every `*.db` and `*.sqlite` file found in an app's `/data` directory.
   */
  async backupDataDir(opts: {
    appId: string | null;
    appSlug: string;
    dataDir: string;
    backupDir: string;
    kind: BackupKind;
    db?: DockyardDb;
  }): Promise<SqliteBackupBundle> {
    const createdAt = this.clock.nowIso();
    const dbFiles = discoverSqliteFiles(opts.dataDir);
    const records: SqliteFileBackupRecord[] = [];

    for (const fullPath of dbFiles) {
      const relPath = relative(opts.dataDir, fullPath).split(sep).join("/");
      const record = await this.backupSingleFile({
        sourceDbPath: fullPath,
        backupDir: opts.backupDir,
        kind: opts.kind,
        appId: opts.appId,
        relativeName: relPath,
        db: opts.db,
      });
      records.push(record);
    }

    return {
      appId: opts.appId,
      appSlug: opts.appSlug,
      kind: opts.kind,
      backupDir: opts.backupDir,
      files: records,
      createdAt,
    };
  }

  /**
   * Restores a verified SQLite backup into `targetDataDir`:
   * 1. Verifies backup integrity via `PRAGMA quick_check` before touching target.
   * 2. Removes stale `-wal`, `-shm`, and `-journal` sidecar files.
   * 3. Atomically replaces the target database file.
   * 4. Re-verifies `PRAGMA quick_check` on the restored file.
   */
  async restoreBackup(
    backupPath: string,
    targetDataDir: string,
    options: { targetRelativePath?: string } = {},
  ): Promise<RestoreBackupResult> {
    if (!existsSync(backupPath)) {
      throw new Error(`Backup file not found at "${backupPath}"`);
    }

    if (!this.verifyIntegrity(backupPath)) {
      throw new Error(`Backup file "${backupPath}" failed PRAGMA quick_check; refusing restore`);
    }

    const relativeTarget =
      options.targetRelativePath ?? decodeBackupTargetRelativePath(basename(backupPath));
    const restoredPath = resolveSafeTargetPath(targetDataDir, relativeTarget);
    mkdirSync(dirname(restoredPath), { recursive: true });

    // Remove stale WAL / SHM / journal sidecars BEFORE swapping the DB file
    const removedSidecars: string[] = [];
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      const sidecar = `${restoredPath}${suffix}`;
      if (existsSync(sidecar)) {
        unlinkSync(sidecar);
        removedSidecars.push(sidecar);
      }
    }

    const tempPath = `${restoredPath}.restore.tmp.${randomUUID()}`;
    try {
      copyFileSync(backupPath, tempPath);
      renameSync(tempPath, restoredPath);
    } catch (error) {
      if (existsSync(tempPath)) {
        unlinkSync(tempPath);
      }
      throw error;
    }

    const integrityOk = this.verifyIntegrity(restoredPath);
    if (!integrityOk) {
      throw new Error(`Restored SQLite database at "${restoredPath}" failed PRAGMA quick_check`);
    }

    return {
      backupPath,
      restoredPath,
      removedSidecars,
      integrityOk,
    };
  }

  async restoreBundle(
    bundle: SqliteBackupBundle,
    targetDataDir: string,
  ): Promise<RestoreBackupResult[]> {
    const results: RestoreBackupResult[] = [];
    for (const file of bundle.files) {
      const result = await this.restoreBackup(file.backupPath, targetDataDir, {
        targetRelativePath: file.sourceRelativePath,
      });
      results.push(result);
    }
    return results;
  }
}
