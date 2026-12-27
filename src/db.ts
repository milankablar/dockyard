import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import type {
  AccessMode,
  AppRecord,
  DeployRecord,
  PentestFinding,
  PublicFeedbackRecord,
  ScanRecord,
  SystemConfig,
} from "./types.ts";

interface AppRow {
  slug: string;
  repo: string;
  branch: string;
  port: number;
  healthcheck: string;
  db_mode: string;
  memory: string;
  access_mode: string;
  allowlist_json: string;
  public_paths_json: string | null;
  required_env_json: string | null;
  webhook_wired: number | null;
  feedback_enabled: number;
  active_sha: string | null;
  active_container: string | null;
  status: string;
  audience: string | null;
  cf_access_app_id: string | null;
  env_json: string;
  created_at: string;
  updated_at: string;
}

interface DeployRow {
  runtime_json: string | null;
  image: string | null;
  touched_at: string | null;
  id: string;
  slug: string;
  kind: string;
  ref: string;
  sha: string;
  status: string;
  container_name: string | null;
  url: string | null;
  log: string;
  created_at: string;
  finished_at: string | null;
}

interface ScanRow {
  id: string;
  slug: string;
  status: string;
  model: string;
  findings_json: string;
  transcript: string;
  created_at: string;
  finished_at: string | null;
}

interface PublicFeedbackRow {
  id: string;
  slug: string;
  title: string;
  body: string;
  page_url: string | null;
  viewport: string | null;
  status: string;
  issue_url: string | null;
  created_at: string;
}

const DEFAULT_CONFIG: SystemConfig = {
  mode: "unconfigured",
  domain: "localhost",
  ownerEmail: "",
  apiTokenHash: "",
  pentestImage: "ghcr.io/milankablar/dockyard-scanner:latest",
  pentestAutoOnPublic: false,
};

export class Store {
  readonly sqlite: Database;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.sqlite = new Database(dbPath, { create: true });
    this.sqlite.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    this.migrate();
    for (const [table, column, type] of [
      ["apps", "audience"],
      ["apps", "public_paths_json"],
      ["apps", "required_env_json"],
      ["apps", "webhook_wired", "INTEGER"],
      ["deploys", "runtime_json"],
      ["deploys", "image"],
      ["deploys", "touched_at"],
    ] as ReadonlyArray<readonly [string, string, string?]>) {
      const exists = this.sqlite
        .query("SELECT 1 FROM pragma_table_info(?) WHERE name=?")
        .get(table, column);
      if (!exists) this.sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type ?? "TEXT"}`);
    }
    this.sqlite.exec("CREATE INDEX IF NOT EXISTS deploy_history ON deploys(slug,created_at DESC)");
  }

  private migrate(): void {
    this.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS retired_containers (
        name TEXT PRIMARY KEY,
        slug TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS apps (
        slug TEXT PRIMARY KEY,
        repo TEXT NOT NULL,
        branch TEXT NOT NULL DEFAULT 'main',
        port INTEGER NOT NULL DEFAULT 3000,
        healthcheck TEXT NOT NULL DEFAULT '/healthz',
        db_mode TEXT NOT NULL DEFAULT 'none',
        memory TEXT NOT NULL DEFAULT '512m',
        access_mode TEXT NOT NULL DEFAULT 'private',
        allowlist_json TEXT NOT NULL DEFAULT '[]',
        feedback_enabled INTEGER NOT NULL DEFAULT 1,
        active_sha TEXT,
        active_container TEXT,
        status TEXT NOT NULL DEFAULT 'idle',
        cf_access_app_id TEXT,
        env_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS deploys (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL REFERENCES apps(slug) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        ref TEXT NOT NULL,
        sha TEXT NOT NULL,
        status TEXT NOT NULL,
        container_name TEXT,
        url TEXT,
        log TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        finished_at TEXT
      );
      CREATE TABLE IF NOT EXISTS scans (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL REFERENCES apps(slug) ON DELETE CASCADE,
        status TEXT NOT NULL,
        model TEXT NOT NULL,
        findings_json TEXT NOT NULL DEFAULT '[]',
        transcript TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        finished_at TEXT
      );
      CREATE TABLE IF NOT EXISTS public_feedback (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL REFERENCES apps(slug) ON DELETE CASCADE,
        title TEXT NOT NULL,
        body TEXT NOT NULL DEFAULT '',
        page_url TEXT,
        viewport TEXT,
        status TEXT NOT NULL DEFAULT 'open',
        issue_url TEXT,
        created_at TEXT NOT NULL
      );
    `);
  }

  getConfig(): SystemConfig {
    const row = this.sqlite
      .query<{ value: string }, [string]>("SELECT value FROM settings WHERE key = ?")
      .get("system");
    if (!row) return { ...DEFAULT_CONFIG };
    return { ...DEFAULT_CONFIG, ...(JSON.parse(row.value) as Partial<SystemConfig>) };
  }

  saveConfig(patch: Partial<SystemConfig>): SystemConfig {
    const next = { ...this.getConfig(), ...patch };
    this.sqlite
      .query("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)")
      .run("system", JSON.stringify(next));
    return next;
  }

  listApps(): AppRecord[] {
    const rows = this.sqlite.query<AppRow, []>("SELECT * FROM apps ORDER BY slug ASC").all();
    return rows.map(mapApp);
  }

  getApp(slug: string): AppRecord | null {
    const row = this.sqlite.query<AppRow, [string]>("SELECT * FROM apps WHERE slug = ?").get(slug);
    return row ? mapApp(row) : null;
  }

  upsertApp(
    app: Omit<AppRecord, "createdAt" | "updatedAt"> & { createdAt?: string; updatedAt?: string },
  ): AppRecord {
    const now = new Date().toISOString();
    const existing = this.getApp(app.slug);
    const createdAt = existing?.createdAt ?? app.createdAt ?? now;
    this.sqlite
      .query(
        `INSERT INTO apps (
          slug, repo, branch, port, healthcheck, db_mode, memory, access_mode,
          allowlist_json, public_paths_json, required_env_json, webhook_wired, feedback_enabled, active_sha, active_container, status,
          cf_access_app_id, audience, env_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(slug) DO UPDATE SET
          repo = excluded.repo,
          branch = excluded.branch,
          port = excluded.port,
          healthcheck = excluded.healthcheck,
          db_mode = excluded.db_mode,
          memory = excluded.memory,
          access_mode = excluded.access_mode,
          allowlist_json = excluded.allowlist_json,
          public_paths_json = excluded.public_paths_json,
          required_env_json = excluded.required_env_json,
          webhook_wired = excluded.webhook_wired,
          feedback_enabled = excluded.feedback_enabled,
          active_sha = excluded.active_sha,
          active_container = excluded.active_container,
          status = excluded.status,
          cf_access_app_id = excluded.cf_access_app_id, audience=excluded.audience,
          env_json = excluded.env_json,
          updated_at = excluded.updated_at`,
      )
      .run(
        app.slug,
        app.repo,
        app.branch,
        app.port,
        app.healthcheck,
        app.dbMode,
        app.memory,
        app.accessMode,
        JSON.stringify(app.allowlistEmails),
        JSON.stringify(app.publicPaths ?? []),
        JSON.stringify(app.requiredEnv ?? []),
        app.webhookWired ? 1 : 0,
        app.feedbackEnabled ? 1 : 0,
        app.activeSha,
        app.activeContainer,
        app.status,
        app.cfAccessAppId,
        app.audience ?? null,
        JSON.stringify(app.envEnc),
        createdAt,
        now,
      );
    const saved = this.getApp(app.slug);
    if (!saved) throw new Error(`Failed to persist app ${app.slug}`);
    return saved;
  }

  retire(slug: string, names: (string | null)[]) {
    for (const name of names)
      if (name)
        this.sqlite
          .query("INSERT OR IGNORE INTO retired_containers (slug,name) VALUES (?,?)")
          .run(slug, name);
  }

  retired() {
    return this.sqlite
      .query<{ slug: string; name: string }, []>("SELECT slug,name FROM retired_containers")
      .all();
  }

  forget(name: string) {
    this.sqlite.query("DELETE FROM retired_containers WHERE name=?").run(name);
  }

  releaseBySha(slug: string, sha: string) {
    const row = this.sqlite
      .query<DeployRow, [string, string]>(
        "SELECT * FROM deploys WHERE slug=? AND kind='prod' AND status='stopped' AND sha=? ORDER BY created_at DESC,rowid DESC LIMIT 1",
      )
      .get(slug, sha);
    return row ? mapDeploy(row) : null;
  }

  previousRelease(slug: string, sha: string | null) {
    const row = this.sqlite
      .query<DeployRow, [string, string]>(
        "SELECT * FROM deploys WHERE slug=? AND kind='prod' AND status='stopped' AND sha!='head' AND sha!=? ORDER BY created_at DESC,rowid DESC LIMIT 1",
      )
      .get(slug, sha ?? "");
    return row ? mapDeploy(row) : null;
  }

  deleteApp(slug: string): void {
    this.sqlite.query("DELETE FROM apps WHERE slug = ?").run(slug);
  }

  insertDeploy(d: DeployRecord): void {
    this.sqlite
      .query(
        `INSERT INTO deploys (id, slug, kind, ref, sha, status, container_name, url, log, created_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        d.id,
        d.slug,
        d.kind,
        d.ref,
        d.sha,
        d.status,
        d.containerName,
        d.url,
        d.log,
        d.createdAt,
        d.finishedAt,
      );
  }

  updateDeploy(
    id: string,
    patch: Partial<
      Pick<DeployRecord, "sha" | "status" | "containerName" | "url" | "log" | "finishedAt">
    >,
  ): void {
    const cur = this.getDeploy(id);
    if (!cur) return;
    this.sqlite
      .query(
        `UPDATE deploys SET sha = ?, status = ?, container_name = ?, url = ?, log = ?, finished_at = ? WHERE id = ?`,
      )
      .run(
        patch.sha ?? cur.sha,
        patch.status ?? cur.status,
        patch.containerName !== undefined ? patch.containerName : cur.containerName,
        patch.url !== undefined ? patch.url : cur.url,
        patch.log ?? cur.log,
        patch.finishedAt !== undefined ? patch.finishedAt : cur.finishedAt,
        id,
      );
  }

  stage(id: string, container: string, runtime: DeployRecord["runtime"], image: string) {
    this.sqlite
      .query("UPDATE deploys SET container_name=?,runtime_json=?,image=? WHERE id=?")
      .run(container, JSON.stringify(runtime), image, id);
  }

  touchPreview(id: string) {
    this.sqlite
      .query("UPDATE deploys SET touched_at=? WHERE id=? AND status='running'")
      .run(new Date().toISOString(), id);
  }

  unfinished() {
    return this.sqlite
      .query<DeployRow, []>("SELECT * FROM deploys WHERE status='building'")
      .all()
      .map(mapDeploy);
  }

  markDeploysStopped(
    slug: string,
    kind: "prod" | "preview",
    opts?: { ref?: string; exceptId?: string },
  ): void {
    const conditions = ["slug = ?", "kind = ?", "status = 'running'"];
    const params: string[] = [slug, kind];
    if (opts?.ref) {
      conditions.push("ref = ?");
      params.push(opts.ref);
    }
    if (opts?.exceptId) {
      conditions.push("id != ?");
      params.push(opts.exceptId);
    }
    this.sqlite
      .query(`UPDATE deploys SET status = 'stopped' WHERE ${conditions.join(" AND ")}`)
      .run(...params);
  }

  failInterruptedRuns(): { deploys: number; scans: number } {
    const now = new Date().toISOString();
    const depRes = this.sqlite
      .query(
        "UPDATE deploys SET status = 'failed', finished_at = COALESCE(finished_at, ?) WHERE status = 'building'",
      )
      .run(now);
    const scanRes = this.sqlite
      .query(
        "UPDATE scans SET status = 'failed', finished_at = COALESCE(finished_at, ?) WHERE status = 'running'",
      )
      .run(now);
    this.sqlite
      .query(
        "UPDATE apps SET status = CASE WHEN active_container IS NOT NULL THEN 'running' ELSE 'failed' END WHERE status = 'building'",
      )
      .run();
    return { deploys: depRes.changes, scans: scanRes.changes };
  }

  getDeploy(id: string): DeployRecord | null {
    const row = this.sqlite
      .query<DeployRow, [string]>("SELECT * FROM deploys WHERE id = ?")
      .get(id);
    return row ? mapDeploy(row) : null;
  }

  listDeploys(slug: string, limit = 20): DeployRecord[] {
    return this.sqlite
      .query<DeployRow, [string, number]>(
        "SELECT * FROM deploys WHERE slug = ? ORDER BY created_at DESC,rowid DESC LIMIT ?",
      )
      .all(slug, limit)
      .map(mapDeploy);
  }

  listActivePreviews(): DeployRecord[] {
    return this.sqlite
      .query<DeployRow, []>(
        "SELECT * FROM deploys WHERE kind = 'preview' AND status = 'running' ORDER BY created_at DESC",
      )
      .all()
      .map(mapDeploy);
  }

  insertScan(s: ScanRecord): void {
    this.sqlite
      .query(
        `INSERT INTO scans (id, slug, status, model, findings_json, transcript, created_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        s.id,
        s.slug,
        s.status,
        s.model,
        JSON.stringify(s.findings),
        s.transcript,
        s.createdAt,
        s.finishedAt,
      );
  }

  updateScan(
    id: string,
    patch: Partial<Pick<ScanRecord, "status" | "findings" | "transcript" | "finishedAt">>,
  ): void {
    const cur = this.getScan(id);
    if (!cur) return;
    this.sqlite
      .query(
        `UPDATE scans SET status = ?, findings_json = ?, transcript = ?, finished_at = ? WHERE id = ?`,
      )
      .run(
        patch.status ?? cur.status,
        JSON.stringify(patch.findings ?? cur.findings),
        patch.transcript ?? cur.transcript,
        patch.finishedAt !== undefined ? patch.finishedAt : cur.finishedAt,
        id,
      );
  }

  getScan(id: string): ScanRecord | null {
    const row = this.sqlite.query<ScanRow, [string]>("SELECT * FROM scans WHERE id = ?").get(id);
    return row ? mapScan(row) : null;
  }

  listScans(slug: string, limit = 10): ScanRecord[] {
    return this.sqlite
      .query<ScanRow, [string, number]>(
        "SELECT * FROM scans WHERE slug = ? ORDER BY created_at DESC,rowid DESC LIMIT ?",
      )
      .all(slug, limit)
      .map(mapScan);
  }

  insertPublicFeedback(i: PublicFeedbackRecord): void {
    this.sqlite
      .query(
        "INSERT INTO public_feedback (id,slug,title,body,page_url,viewport,status,issue_url,created_at) VALUES (?,?,?,?,?,?,?,?,?)",
      )
      .run(i.id, i.slug, i.title, i.body, i.pageUrl, i.viewport, i.status, i.issueUrl, i.createdAt);
  }

  countOpenPublicFeedback(slug: string): number {
    return (
      this.sqlite
        .query<{ n: number }, [string]>(
          "SELECT COUNT(*) AS n FROM public_feedback WHERE slug = ? AND status = 'open'",
        )
        .get(slug)?.n ?? 0
    );
  }

  listPublicFeedback(opts?: { slug?: string; includePromoted?: boolean }): PublicFeedbackRecord[] {
    const where: string[] = [];
    const params: string[] = [];
    if (opts?.slug) {
      where.push("slug = ?");
      params.push(opts.slug);
    }
    if (!opts?.includePromoted) where.push("status = 'open'");
    const sql = `SELECT * FROM public_feedback${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC, rowid DESC LIMIT 200`;
    return this.sqlite
      .query<PublicFeedbackRow, string[]>(sql)
      .all(...params)
      .map(mapPublicFeedback);
  }

  getPublicFeedback(id: string): PublicFeedbackRecord | null {
    const row = this.sqlite
      .query<PublicFeedbackRow, [string]>("SELECT * FROM public_feedback WHERE id = ?")
      .get(id);
    return row ? mapPublicFeedback(row) : null;
  }

  markPublicFeedbackPromoted(id: string, issueUrl: string): void {
    this.sqlite
      .query("UPDATE public_feedback SET status = 'promoted', issue_url = ? WHERE id = ?")
      .run(issueUrl, id);
  }

  deletePublicFeedback(id: string): boolean {
    return this.sqlite.query("DELETE FROM public_feedback WHERE id = ?").run(id).changes > 0;
  }

  close(): void {
    this.sqlite.close();
  }
}

function mapApp(r: AppRow): AppRecord {
  return {
    slug: r.slug,
    repo: r.repo,
    branch: r.branch,
    port: r.port,
    healthcheck: r.healthcheck,
    dbMode: r.db_mode === "sqlite" ? "sqlite" : "none",
    memory: r.memory,
    accessMode: (r.access_mode as AccessMode) || "private",
    allowlistEmails: JSON.parse(r.allowlist_json) as string[],
    publicPaths: r.public_paths_json ? (JSON.parse(r.public_paths_json) as string[]) : [],
    requiredEnv: r.required_env_json ? (JSON.parse(r.required_env_json) as string[]) : [],
    webhookWired: r.webhook_wired === 1,
    feedbackEnabled: r.feedback_enabled === 1,
    activeSha: r.active_sha,
    activeContainer: r.active_container,
    status: r.status as AppRecord["status"],
    cfAccessAppId: r.cf_access_app_id,
    audience: r.audience ?? undefined,
    envEnc: JSON.parse(r.env_json) as Record<string, string>,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function mapDeploy(r: DeployRow): DeployRecord {
  return {
    id: r.id,
    slug: r.slug,
    runtime: r.runtime_json ? JSON.parse(r.runtime_json) : undefined,
    image: r.image ?? undefined,
    touchedAt: r.touched_at ?? undefined,
    kind: r.kind === "preview" ? "preview" : "prod",
    ref: r.ref,
    sha: r.sha,
    status: r.status as DeployRecord["status"],
    containerName: r.container_name,
    url: r.url,
    log: r.log,
    createdAt: r.created_at,
    finishedAt: r.finished_at,
  };
}

function mapScan(r: ScanRow): ScanRecord {
  return {
    id: r.id,
    slug: r.slug,
    status: r.status as ScanRecord["status"],
    model: r.model,
    findings: JSON.parse(r.findings_json) as PentestFinding[],
    transcript: r.transcript,
    createdAt: r.created_at,
    finishedAt: r.finished_at,
  };
}

function mapPublicFeedback(r: PublicFeedbackRow): PublicFeedbackRecord {
  return {
    id: r.id,
    slug: r.slug,
    title: r.title,
    body: r.body,
    pageUrl: r.page_url,
    viewport: r.viewport,
    status: r.status === "promoted" ? "promoted" : "open",
    issueUrl: r.issue_url,
    createdAt: r.created_at,
  };
}
