import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backups, openDatabase } from "@dockyard/core";
import {
  allocateNonOverlappingSlash28,
  BuildQueue,
  cidrsOverlap,
  demuxDockerLogs,
  normalizeCaddyUnixSocketPath,
  parseDockerImageUser,
  parseIpv4Cidr,
  SqliteBackupManager,
  UnixSocketCaddyAdapter,
} from "../src/index.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dockyard-engine-unit-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Docker & Caddy adapter pure helpers", () => {
  it("allocates deterministic non-overlapping /28 subnets avoiding existing Docker CIDRs", () => {
    const existing = ["172.17.0.0/16", "172.28.0.0/20"];
    const first = allocateNonOverlappingSlash28("net-dockyard-alpha", existing);
    const second = allocateNonOverlappingSlash28("net-dockyard-beta", [...existing, first]);

    expect(first.endsWith("/28")).toBe(true);
    expect(second.endsWith("/28")).toBe(true);
    expect(first).not.toBe(second);

    const parsedFirst = parseIpv4Cidr(first);
    const parsedBlocked = parseIpv4Cidr("172.28.0.0/20");
    expect(parsedFirst).not.toBeNull();
    expect(parsedBlocked).not.toBeNull();
    if (parsedFirst && parsedBlocked) {
      expect(cidrsOverlap(parsedFirst, parsedBlocked)).toBe(false);
    }
  });

  it("parses image Config.User and demultiplexes Docker stream headers", () => {
    expect(parseDockerImageUser("")).toEqual({ raw: "", uid: 0, gid: 0, isRoot: true });
    expect(parseDockerImageUser("1000:1000")).toEqual({
      raw: "1000:1000",
      uid: 1000,
      gid: 1000,
      isRoot: false,
    });
    expect(parseDockerImageUser("bun")).toEqual({
      raw: "bun",
      uid: null,
      gid: null,
      isRoot: false,
    });

    const payload = new TextEncoder().encode("hello from docker\n");
    const frame = new Uint8Array(8 + payload.length);
    frame[0] = 1; // stdout
    new DataView(frame.buffer).setUint32(4, payload.length, false);
    frame.set(payload, 8);
    expect(demuxDockerLogs(frame)).toBe("hello from docker\n");
    expect(demuxDockerLogs(payload)).toBe("hello from docker\n");
  });

  it("normalizes Caddy Unix socket paths and strictly rejects TCP endpoints like :2019", () => {
    expect(normalizeCaddyUnixSocketPath("unix//run/caddy/admin.sock")).toBe(
      "/run/caddy/admin.sock",
    );
    expect(normalizeCaddyUnixSocketPath("/tmp/caddy.sock")).toBe("/tmp/caddy.sock");
    expect(() => new UnixSocketCaddyAdapter({ adminSocketPath: "http://127.0.0.1:2019" })).toThrow(
      /Unix domain socket/i,
    );
    expect(() => new UnixSocketCaddyAdapter({ adminSocketPath: "localhost:2019" })).toThrow(
      /Unix domain socket/i,
    );
  });
});

describe("BuildQueue", () => {
  it("serializes jobs with concurrency=1, coalesces superseded queued jobs per key, and isolates errors", async () => {
    const queue = new BuildQueue();
    const executionOrder: string[] = [];
    let releaseFirstJob: (() => void) | null = null;

    const firstStarted = new Promise<void>((resolve) => {
      const p1 = queue.enqueue("notes:prod:main", async () => {
        executionOrder.push("notes-v1-start");
        resolve();
        await new Promise<void>((done) => {
          releaseFirstJob = done;
        });
        executionOrder.push("notes-v1-end");
        return "v1";
      });
      void p1;
    });

    await firstStarted;
    expect(queue.getActiveJob()?.key).toBe("notes:prod:main");

    // Queue notes-v2, another app that throws, then notes-v3 (which MUST supersede notes-v2!)
    const p2 = queue.enqueue("notes:prod:main", async () => {
      executionOrder.push("notes-v2-should-never-run");
      return "v2";
    });

    const pFail = queue.enqueue("broken:prod:main", async () => {
      executionOrder.push("broken-throws");
      throw new Error("boom build failed");
    });

    const p3 = queue.enqueue("notes:prod:main", async () => {
      executionOrder.push("notes-v3");
      return "v3";
    });

    expect(queue.getPendingJobs().map((j) => j.key)).toEqual([
      "broken:prod:main",
      "notes:prod:main",
    ]);

    // Release first job
    if (releaseFirstJob) {
      (releaseFirstJob as () => void)();
    }

    const res2 = await p2;
    expect(res2.status).toBe("superseded");

    await expect(pFail).rejects.toThrow("boom build failed");

    const res3 = await p3;
    expect(res3.status).toBe("completed");
    if (res3.status === "completed") {
      expect(res3.value).toBe("v3");
    }

    await queue.waitForIdle();
    expect(queue.getActiveJob()).toBeNull();
    expect(queue.getPendingJobs()).toHaveLength(0);
    expect(executionOrder).toEqual(["notes-v1-start", "notes-v1-end", "broken-throws", "notes-v3"]);
  });
});

describe("SqliteBackupManager", () => {
  it("performs online WAL-safe VACUUM INTO backups, verifies quick_check, and restores cleanly removing stale WAL/SHM", async () => {
    const dir = makeTempDir();
    const dataDir = join(dir, "app-data");
    const backupDir = join(dir, "backups");
    mkdirSync(dataDir, { recursive: true });

    const factoryDb = openDatabase(join(dir, "factory.db"));
    const appDbPath = join(dataDir, "app.sqlite");

    // Create live WAL SQLite database and keep an open writer while backing up!
    const liveDb = new Database(appDbPath, { create: true });
    liveDb.exec("PRAGMA journal_mode = WAL;");
    liveDb.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL);");
    liveDb.exec("INSERT INTO items (name) VALUES ('before-backup');");

    const manager = new SqliteBackupManager();
    const bundle = await manager.backupDataDir({
      appId: null,
      appSlug: "notes",
      dataDir,
      backupDir,
      kind: "pre_deploy",
      db: factoryDb.db,
    });

    expect(bundle.files).toHaveLength(1);
    const record = bundle.files[0];
    expect(record?.integrityOk).toBe(true);
    expect(record?.sha256.length).toBe(64);
    expect(record?.sizeBytes).toBeGreaterThan(0);

    const rows = await factoryDb.db.select().from(backups);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.integrityOk).toBe(true);

    // Mutate DB after backup and leave WAL/SHM sidecars around
    liveDb.exec("INSERT INTO items (name) VALUES ('bad-v2-row');");
    liveDb.close();

    // Ensure stale -wal / -shm exist before restore
    writeFileSync(`${appDbPath}-wal`, "stale-wal-bytes");
    writeFileSync(`${appDbPath}-shm`, "stale-shm-bytes");

    const restored = await manager.restoreBackup(record?.backupPath ?? "", dataDir);
    expect(restored.integrityOk).toBe(true);
    expect(existsSync(`${appDbPath}-wal`)).toBe(false);
    expect(existsSync(`${appDbPath}-shm`)).toBe(false);

    const reopened = new Database(appDbPath, { readonly: true });
    const items = reopened.query<{ name: string }, []>("SELECT name FROM items").all();
    reopened.close();
    expect(items).toEqual([{ name: "before-backup" }]);

    // Reject restoring a corrupt backup file
    const corruptPath = join(backupDir, "corrupt__target__app.sqlite");
    writeFileSync(corruptPath, "NOT A VALID SQLITE FILE");
    await expect(manager.restoreBackup(corruptPath, dataDir)).rejects.toThrow(
      /PRAGMA quick_check/i,
    );

    factoryDb.close();
  });
});
