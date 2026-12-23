import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import {
  addressBookGroups,
  appGroupAccess,
  apps,
  auditEvents,
  backups,
  CORE_MIGRATIONS,
  deployments,
  feedbackItems,
  type Migration,
  metricsHourly,
  openDatabase,
  pentestFindings,
  pentestRuns,
  runMigrations,
  settings,
} from "../src/index.ts";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dockyard-db-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("SQLite Drizzle database & migrations", () => {
  it("applies pragmas, runs initial migrations, and supports CRUD across all tables", () => {
    const dir = createTempDir();
    const dbPath = join(dir, "dockyard.db");
    const handle = openDatabase(dbPath);

    try {
      const journalMode = handle.sqlite
        .query<{ journal_mode: string }, []>("PRAGMA journal_mode;")
        .get();
      const foreignKeys = handle.sqlite
        .query<{ foreign_keys: number }, []>("PRAGMA foreign_keys;")
        .get();
      const busyTimeout = handle.sqlite
        .query<{ timeout: number }, []>("PRAGMA busy_timeout;")
        .get();

      expect(journalMode?.journal_mode.toLowerCase()).toBe("wal");
      expect(foreignKeys?.foreign_keys).toBe(1);
      expect(busyTimeout?.timeout).toBe(5000);
      expect(handle.migrationResult?.appliedVersions).toEqual([1]);
      expect(handle.migrationResult?.backupPath).toBeNull();

      const now = "2026-12-23T19:00:00.000Z";

      handle.db
        .insert(settings)
        .values({ key: "system_config", valueJson: '{"mode":"local"}', updatedAt: now })
        .run();

      handle.db
        .insert(apps)
        .values({
          id: "app_1",
          slug: "notes",
          repoOwner: "milankablar",
          repoName: "notes",
          createdAt: now,
          updatedAt: now,
        })
        .run();

      handle.db
        .insert(addressBookGroups)
        .values({
          id: "grp_1",
          slug: "friends",
          name: "Friends",
          emailsJson: '["friend@example.com"]',
          createdAt: now,
          updatedAt: now,
        })
        .run();

      handle.db.insert(appGroupAccess).values({ appId: "app_1", groupId: "grp_1" }).run();

      handle.db
        .insert(deployments)
        .values({
          id: "dep_1",
          appId: "app_1",
          kind: "prod",
          ref: "main",
          commitSha: "abcdef123456",
          status: "live",
          createdAt: now,
        })
        .run();

      handle.db
        .insert(backups)
        .values({
          id: "bkp_1",
          appId: "app_1",
          kind: "sqlite-pre-deploy",
          filename: "notes-2026.sqlite",
          sizeBytes: 4096,
          sha256: "0123456789abcdef",
          integrityOk: true,
          createdAt: now,
        })
        .run();

      handle.db
        .insert(metricsHourly)
        .values({
          appId: "app_1",
          bucketHour: "2026-12-23T19:00:00Z",
          requests: 42,
          status2xx: 40,
          status4xx: 2,
          status5xx: 0,
          latencySumMs: 420,
          p95Ms: 18.5,
          uptimeChecks: 12,
          uptimeOk: 12,
        })
        .run();

      handle.db
        .insert(pentestRuns)
        .values({
          id: "run_1",
          appId: "app_1",
          commitSha: "abcdef123456",
          adapter: "builtin",
          trigger: "pre-public",
          status: "passed",
          createdAt: now,
        })
        .run();

      handle.db
        .insert(pentestFindings)
        .values({
          id: "fnd_1",
          appId: "app_1",
          runId: "run_1",
          fingerprint: "fp_1234567890ab",
          severity: "low",
          rule: "missing-csp",
          method: "GET",
          path: "/",
          title: "Missing CSP header",
          description: "Consider adding Content-Security-Policy.",
          fixPrompt: "Add CSP header middleware.",
          status: "open",
          firstSeenAt: now,
          lastSeenAt: now,
        })
        .run();

      handle.db
        .insert(feedbackItems)
        .values({
          id: "fb_1",
          appId: "app_1",
          kind: "bug",
          title: "Button misaligned",
          body: "On mobile viewports the save button wraps.",
          createdAt: now,
          updatedAt: now,
        })
        .run();

      handle.db
        .insert(auditEvents)
        .values({
          id: "aud_1",
          actor: "owner@example.com",
          action: "app.deploy",
          target: "notes",
          createdAt: now,
        })
        .run();

      const storedApp = handle.db.select().from(apps).where(eq(apps.slug, "notes")).get();
      expect(storedApp?.id).toBe("app_1");
      expect(storedApp?.visibility).toBe("private");
    } finally {
      handle.close();
    }
  });

  it("is idempotent on re-run and creates a WAL-safe pre-migration backup on version bump", () => {
    const dir = createTempDir();
    const dbPath = join(dir, "dockyard.db");
    const backupDir = join(dir, "pre-migration-backups");

    // 1. Fresh DB -> v1
    const first = openDatabase(dbPath, { backupDir });
    expect(first.migrationResult?.appliedVersions).toEqual([1]);
    expect(first.migrationResult?.backupPath).toBeNull();
    first.db
      .insert(settings)
      .values({ key: "k1", valueJson: '"v1"', updatedAt: "2026-12-23T19:00:00Z" })
      .run();
    first.close();

    // 2. Re-open with same migrations -> idempotent no-op, no backup
    const second = openDatabase(dbPath, { backupDir });
    expect(second.migrationResult?.appliedVersions).toEqual([]);
    expect(second.migrationResult?.currentVersion).toBe(1);
    expect(second.migrationResult?.backupPath).toBeNull();

    // 3. Upgrade with a v2 migration -> creates verified SQLite backup first
    const migrationsV2: Migration[] = [
      ...CORE_MIGRATIONS,
      {
        version: 2,
        name: "0002_test_extra_table",
        sql: "CREATE TABLE IF NOT EXISTS _test_v2_marker (id INTEGER PRIMARY KEY);",
      },
    ];

    const upgradeResult = runMigrations(second.sqlite, {
      dbPath,
      backupDir,
      migrations: migrationsV2,
    });
    expect(upgradeResult.appliedVersions).toEqual([2]);
    expect(upgradeResult.currentVersion).toBe(2);
    expect(upgradeResult.backupPath).not.toBeNull();
    if (upgradeResult.backupPath) {
      expect(existsSync(upgradeResult.backupPath)).toBe(true);
      const backupDb = new Database(upgradeResult.backupPath, { readonly: true });
      try {
        const integrity = backupDb
          .query<{ integrity_check: string }, []>("PRAGMA integrity_check;")
          .get();
        expect(integrity?.integrity_check).toBe("ok");
        const preserved = backupDb
          .query<{ value_json: string }, []>("SELECT value_json FROM settings WHERE key = 'k1'")
          .get();
        expect(preserved?.value_json).toBe('"v1"');
      } finally {
        backupDb.close();
      }
    }
    second.close();
  });
});
