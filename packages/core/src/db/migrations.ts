import type { Database } from "bun:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

export const CORE_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "0001_initial_schema",
    sql: `
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY NOT NULL,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS apps (
  id TEXT PRIMARY KEY NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  repo_owner TEXT NOT NULL,
  repo_name TEXT NOT NULL,
  default_branch TEXT NOT NULL DEFAULT 'main',
  visibility TEXT NOT NULL DEFAULT 'private',
  workflow_mode TEXT NOT NULL DEFAULT 'maker',
  custom_domain TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  live_sha TEXT,
  prev_sha TEXT,
  live_container_id TEXT,
  live_image_tag TEXT,
  prev_image_tag TEXT,
  app_yaml_json TEXT,
  approved_exposure_json TEXT,
  pending_exposure_json TEXT,
  last_deployed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS address_book_groups (
  id TEXT PRIMARY KEY NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  emails_json TEXT NOT NULL DEFAULT '[]',
  cf_policy_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS app_group_access (
  app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  group_id TEXT NOT NULL REFERENCES address_book_groups(id) ON DELETE CASCADE,
  PRIMARY KEY (app_id, group_id)
);

CREATE TABLE IF NOT EXISTS deployments (
  id TEXT PRIMARY KEY NOT NULL,
  app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  ref TEXT NOT NULL,
  pr_number INTEGER,
  commit_sha TEXT NOT NULL,
  status TEXT NOT NULL,
  image_tag TEXT,
  container_id TEXT,
  backup_path TEXT,
  error_code TEXT,
  error_summary TEXT,
  error_detail TEXT,
  logs_excerpt TEXT,
  last_active_at TEXT,
  started_at TEXT,
  finished_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_deployments_app_created
  ON deployments(app_id, created_at);

CREATE TABLE IF NOT EXISTS backups (
  id TEXT PRIMARY KEY NOT NULL,
  app_id TEXT REFERENCES apps(id) ON DELETE SET NULL,
  kind TEXT NOT NULL,
  filename TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  integrity_ok INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_backups_app_created
  ON backups(app_id, created_at);

CREATE TABLE IF NOT EXISTS metrics_hourly (
  app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  bucket_hour TEXT NOT NULL,
  requests INTEGER NOT NULL DEFAULT 0,
  status_2xx INTEGER NOT NULL DEFAULT 0,
  status_4xx INTEGER NOT NULL DEFAULT 0,
  status_5xx INTEGER NOT NULL DEFAULT 0,
  latency_sum_ms REAL NOT NULL DEFAULT 0,
  p95_ms REAL NOT NULL DEFAULT 0,
  uptime_checks INTEGER NOT NULL DEFAULT 0,
  uptime_ok INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (app_id, bucket_hour)
);

CREATE TABLE IF NOT EXISTS pentest_runs (
  id TEXT PRIMARY KEY NOT NULL,
  app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  commit_sha TEXT NOT NULL,
  adapter TEXT NOT NULL,
  trigger TEXT NOT NULL,
  status TEXT NOT NULL,
  summary_json TEXT,
  started_at TEXT,
  finished_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pentest_runs_app_created
  ON pentest_runs(app_id, created_at);

CREATE TABLE IF NOT EXISTS pentest_findings (
  id TEXT PRIMARY KEY NOT NULL,
  app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL REFERENCES pentest_runs(id) ON DELETE CASCADE,
  fingerprint TEXT NOT NULL,
  severity TEXT NOT NULL,
  rule TEXT NOT NULL,
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  fix_prompt TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  suppress_reason TEXT,
  github_issue_number INTEGER,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  resolved_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_pentest_findings_app_fp
  ON pentest_findings(app_id, fingerprint);

CREATE TABLE IF NOT EXISTS feedback_items (
  id TEXT PRIMARY KEY NOT NULL,
  app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  page_url TEXT,
  screenshot_url TEXT,
  author_email TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  github_issue_number INTEGER,
  metadata_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_feedback_items_app_status
  ON feedback_items(app_id, status);

CREATE TABLE IF NOT EXISTS audit_events (
  id TEXT PRIMARY KEY NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL,
  detail_json TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_events_created
  ON audit_events(created_at);
`,
  },
];

export interface MigrationRunOptions {
  dbPath?: string;
  backupDir?: string;
  migrations?: readonly Migration[];
}

export interface MigrationRunResult {
  appliedVersions: number[];
  currentVersion: number;
  backupPath: string | null;
}

function escapeSqlStringLiteral(value: string): string {
  return value.replace(/'/g, "''");
}

/**
 * Creates a WAL-safe online SQLite backup using `VACUUM INTO`.
 */
export function createSqliteBackup(sqlite: Database, destinationPath: string): void {
  mkdirSync(dirname(destinationPath), { recursive: true });
  sqlite.exec(`VACUUM INTO '${escapeSqlStringLiteral(destinationPath)}'`);
}

export function runMigrations(
  sqlite: Database,
  options: MigrationRunOptions = {},
): MigrationRunResult {
  const migrations = [...(options.migrations ?? CORE_MIGRATIONS)].sort(
    (a, b) => a.version - b.version,
  );

  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS _dockyard_migrations (
      version INTEGER PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);

  const appliedRows = sqlite
    .query<{ version: number }, []>("SELECT version FROM _dockyard_migrations ORDER BY version ASC")
    .all();

  const appliedSet = new Set<number>(appliedRows.map((row) => row.version));
  const previousVersion =
    appliedRows.length > 0 ? (appliedRows[appliedRows.length - 1]?.version ?? 0) : 0;

  const pending = migrations.filter((migration) => !appliedSet.has(migration.version));

  if (pending.length === 0) {
    return {
      appliedVersions: [],
      currentVersion: previousVersion,
      backupPath: null,
    };
  }

  let backupPath: string | null = null;
  const isFileDb =
    Boolean(options.dbPath) && options.dbPath !== ":memory:" && existsSync(options.dbPath ?? "");

  // When upgrading an existing migrated database file, create a WAL-safe pre-migration snapshot.
  if (isFileDb && previousVersion > 0 && options.dbPath) {
    const targetDir = options.backupDir ?? join(dirname(options.dbPath), "backups");
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const base = basename(options.dbPath);
    backupPath = join(targetDir, `${base}.pre-v${previousVersion}-${stamp}.backup.sqlite`);
    createSqliteBackup(sqlite, backupPath);
  }

  const appliedVersions: number[] = [];
  const insertStmt = sqlite.prepare(
    "INSERT INTO _dockyard_migrations (version, name, applied_at) VALUES (?1, ?2, ?3)",
  );

  for (const migration of pending) {
    const runSingle = sqlite.transaction(() => {
      sqlite.exec(migration.sql);
      insertStmt.run(migration.version, migration.name, new Date().toISOString());
    });
    runSingle();
    appliedVersions.push(migration.version);
  }

  const latestVersion = appliedVersions[appliedVersions.length - 1] ?? previousVersion;

  return {
    appliedVersions,
    currentVersion: latestVersion,
    backupPath,
  };
}
