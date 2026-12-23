import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apps, deployments, metricsHourly, openDatabase } from "@dockyard/core";
import { eq } from "drizzle-orm";
import {
  DEFAULT_MAX_BUILD_CACHE_BYTES,
  Janitor,
  MetricsCollector,
  SelfUpgrader,
} from "../src/index.ts";
import { FakeAlertAdapter, FakeClock, FakeDockerAdapter } from "./fakes.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dockyard-ops-test-"));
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

describe("MetricsCollector", () => {
  it("ingests Caddy JSON logs incrementally, resets on rotation, prunes >30d rows, and alerts on 5xx bursts & uptime transitions", async () => {
    const dir = makeTempDir();
    const dbHandle = openDatabase(join(dir, "factory.db"));
    const clock = new FakeClock("2026-12-23T14:30:00.000Z");
    const alerts = new FakeAlertAdapter();
    const logPath = join(dir, "access.log");

    try {
      await dbHandle.db.insert(apps).values({
        id: "app_blog",
        slug: "blog",
        repoOwner: "maker",
        repoName: "blog",
        defaultBranch: "main",
        visibility: "public",
        workflowMode: "maker",
        status: "live",
        liveContainerId: "dockyard-blog-abc",
        appYamlJson: JSON.stringify({
          schema: 1,
          runtime: { port: 3000, healthcheck: "/healthz", db: "none", memory: "256m" },
          env: { required: [], optional: [] },
          access: { default: "public", public_paths: [], protected_paths: [] },
          template: { id: "web", archetype: "website" },
        }),
        createdAt: clock.nowIso(),
        updatedAt: clock.nowIso(),
      });

      const ts = Math.floor(Date.parse("2026-12-23T14:15:00.000Z") / 1000);
      const makeLine = (status: number, durationSec: number, host = "blog.localhost") =>
        `${JSON.stringify({ ts, status, duration: durationSec, request: { host, uri: "/", method: "GET" } })}\n`;

      writeFileSync(
        logPath,
        `${makeLine(200, 0.02)}${makeLine(200, 0.05)}${makeLine(404, 0.01)}{"incomplete":`,
      );

      let healthStatus = 200;
      const collector = new MetricsCollector({
        db: dbHandle.db,
        alertAdapter: alerts,
        clock,
        domain: "localhost",
        accessLogPath: logPath,
        burst5xxThreshold: 3,
        healthcheckFetcher: async () => new Response("ok", { status: healthStatus }),
      });

      // First incremental read processes 3 complete lines and stops before incomplete line
      const first = await collector.ingestAccessLogs();
      expect(first.linesRead).toBe(3);
      expect(first.matchedAppRequests).toBe(3);
      expect(first.burstAlertsTriggered).toBe(0);

      // Re-reading with no new lines processes 0
      const noop = await collector.ingestAccessLogs();
      expect(noop.linesRead).toBe(0);

      // Rotate log file (new inode!) with 3x 500 errors -> triggers 5xx burst alert
      unlinkSync(logPath);
      writeFileSync(logPath, makeLine(500, 0.2) + makeLine(502, 0.3) + makeLine(503, 0.4));
      const rotated = await collector.ingestAccessLogs();
      expect(rotated.linesRead).toBe(3);
      expect(rotated.burstAlertsTriggered).toBe(1);
      expect(alerts.alerts.some((a) => a.title.includes("5xx error burst"))).toBe(true);

      // Verify rolled-up metrics bucket
      const bucket = await dbHandle.db.query.metricsHourly.findFirst({
        where: eq(metricsHourly.appId, "app_blog"),
      });
      expect(bucket?.requests).toBe(6);
      expect(bucket?.status2xx).toBe(2);
      expect(bucket?.status4xx).toBe(1);
      expect(bucket?.status5xx).toBe(3);
      expect(bucket?.p95Ms).toBeGreaterThanOrEqual(300);

      // Insert an old 45-day metric row and verify 30-day pruning removes ONLY the old row
      await dbHandle.db.insert(metricsHourly).values({
        appId: "app_blog",
        bucketHour: "2026-11-01T00:00:00Z",
        requests: 99,
        status2xx: 99,
        status4xx: 0,
        status5xx: 0,
        latencySumMs: 100,
        p95Ms: 5,
        uptimeChecks: 1,
        uptimeOk: 1,
      });
      const pruned = await collector.pruneOldMetrics(30);
      expect(pruned).toBe(1);

      // Uptime checks: up -> down (critical alert) -> up (recovery info alert)
      const upCheck = await collector.runUptimeChecks();
      expect(upCheck[0]?.ok).toBe(true);
      expect(upCheck[0]?.transitioned).toBeNull();

      healthStatus = 503;
      const downCheck = await collector.runUptimeChecks();
      expect(downCheck[0]?.ok).toBe(false);
      expect(downCheck[0]?.transitioned).toBe("down");
      expect(alerts.alerts.some((a) => a.severity === "critical" && a.title.includes("DOWN"))).toBe(
        true,
      );

      healthStatus = 200;
      const recoverCheck = await collector.runUptimeChecks();
      expect(recoverCheck[0]?.ok).toBe(true);
      expect(recoverCheck[0]?.transitioned).toBe("recovered");
      expect(
        alerts.alerts.some((a) => a.severity === "info" && a.title.includes("recovered")),
      ).toBe(true);

      // Append one more line to confirm cursor stayed valid
      appendFileSync(logPath, makeLine(200, 0.01));
      const finalRead = await collector.ingestAccessLogs();
      expect(finalRead.linesRead).toBe(1);
    } finally {
      dbHandle.close();
    }
  });
});

describe("Janitor", () => {
  it("retains :live and :prev images, prunes older dockyard/* images, caps BuildKit cache at 5GB, cleans stale previews, and alerts at >=80% disk", async () => {
    const dir = makeTempDir();
    const dbHandle = openDatabase(join(dir, "factory.db"));
    const docker = new FakeDockerAdapter();
    const alerts = new FakeAlertAdapter();
    const clock = new FakeClock("2026-12-23T12:00:00.000Z");

    try {
      await dbHandle.db.insert(apps).values({
        id: "app_wiki",
        slug: "wiki",
        repoOwner: "maker",
        repoName: "wiki",
        defaultBranch: "main",
        visibility: "private",
        workflowMode: "maker",
        status: "live",
        liveImageTag: "dockyard/wiki:sha_live",
        prevImageTag: "dockyard/wiki:sha_prev",
        createdAt: clock.nowIso(),
        updatedAt: clock.nowIso(),
      });

      // Seed live, prev, old, and unrelated images
      docker.seedImage("dockyard/wiki:sha_live");
      await docker.tagImage("dockyard/wiki:sha_live", "dockyard/wiki", "live");
      docker.seedImage("dockyard/wiki:sha_prev");
      await docker.tagImage("dockyard/wiki:sha_prev", "dockyard/wiki", "prev");
      docker.seedImage("dockyard/wiki:sha_old_1");
      docker.seedImage("dockyard/wiki:sha_old_2");
      docker.seedImage("caddy:2-alpine");

      // Seed an expired preview (10 days old) + preview data directory
      const stalePreviewDir = join(dir, "apps", "wiki", "previews", "pr-9");
      mkdirSync(stalePreviewDir, { recursive: true });
      writeFileSync(join(stalePreviewDir, "temp.db"), "old-preview-data");

      await docker.ensureNetwork("net-dockyard-preview-wiki-pr-9");
      const staleCtr = await docker.createAndStartContainer({
        name: "dockyard-preview-wiki-pr-9",
        imageTag: "dockyard/wiki:sha_old_1",
        networkName: "net-dockyard-preview-wiki-pr-9",
        memoryBytes: 128 * 1024 * 1024,
        kind: "preview",
        appSlug: "wiki",
      });

      await dbHandle.db.insert(deployments).values({
        id: "dep_stale_preview",
        appId: "app_wiki",
        kind: "preview",
        ref: "pr-9",
        prNumber: 9,
        commitSha: "oldoldold",
        status: "sleeping",
        imageTag: "dockyard/wiki:sha_old_1",
        containerId: staleCtr.containerId,
        lastActiveAt: "2026-12-10T00:00:00.000Z",
        createdAt: "2026-12-10T00:00:00.000Z",
      });

      // Simulate 85% host disk usage
      docker.diskUsage.usedPercent = 85;

      const janitor = new Janitor({
        db: dbHandle.db,
        docker,
        alertAdapter: alerts,
        clock,
        dataDir: dir,
      });

      const report = await janitor.runMaintenance();

      // Retained :live, :prev, and caddy:2-alpine; removed old images
      expect(await docker.imageExists("dockyard/wiki:sha_live")).toBe(true);
      expect(await docker.imageExists("dockyard/wiki:sha_prev")).toBe(true);
      expect(await docker.imageExists("caddy:2-alpine")).toBe(true);
      expect(await docker.imageExists("dockyard/wiki:sha_old_1")).toBe(false);
      expect(await docker.imageExists("dockyard/wiki:sha_old_2")).toBe(false);
      expect(report.removedImages).toContain("dockyard/wiki:sha_old_1");
      expect(report.removedImages).toContain("dockyard/wiki:sha_old_2");

      // BuildKit 5GB cap passed
      expect(docker.pruneBuildCacheCalls).toEqual([
        { keepStorageBytes: DEFAULT_MAX_BUILD_CACHE_BYTES },
      ]);

      // Stale preview container, network, and directory cleaned
      expect(report.cleanedPreviews).toEqual(["dep_stale_preview"]);
      expect(await docker.inspectContainer("dockyard-preview-wiki-pr-9")).toBeNull();
      expect(docker.networks.has("net-dockyard-preview-wiki-pr-9")).toBe(false);
      expect(existsSync(stalePreviewDir)).toBe(false);

      // 80%+ disk alert triggered
      expect(report.diskAlertTriggered).toBe(true);
      expect(alerts.alerts).toHaveLength(1);
      expect(alerts.alerts[0]?.severity).toBe("warning");
    } finally {
      dbHandle.close();
    }
  });
});

describe("SelfUpgrader", () => {
  it("runs host startUpgrade + sidecar happy path, and automatically rolls back image & factory.db on /healthz failure without touching Caddy or apps", async () => {
    const dir = makeTempDir();
    const factoryDbPath = join(dir, "factory.db");
    const backupDir = join(dir, "backups");

    // Seed real SQLite factory.db
    const initDb = new Database(factoryDbPath, { create: true });
    initDb.exec("PRAGMA journal_mode = WAL;");
    initDb.exec("CREATE TABLE state (k TEXT PRIMARY KEY, v TEXT NOT NULL);");
    initDb.exec("INSERT INTO state VALUES ('version', '1.0.0');");
    initDb.close();

    const docker = new FakeDockerAdapter();
    await docker.ensureNetwork("dockyard-core");
    await docker.createAndStartContainer({
      name: "dockyard-caddy",
      imageTag: "caddy:2-alpine",
      networkName: "dockyard-core",
      memoryBytes: 128 * 1024 * 1024,
      kind: "system",
    });
    await docker.createAndStartContainer({
      name: "dockyard-cloudflared",
      imageTag: "cloudflare/cloudflared:latest",
      networkName: "dockyard-core",
      memoryBytes: 128 * 1024 * 1024,
      kind: "system",
    });
    await docker.createAndStartContainer({
      name: "dockyard-notes-abc12345",
      imageTag: "dockyard/notes:abc12345",
      networkName: "dockyard-core",
      memoryBytes: 256 * 1024 * 1024,
      kind: "prod",
    });
    await docker.createAndStartContainer({
      name: "dockyard",
      imageTag: "ghcr.io/milankablar/dockyard:1.0.0",
      networkName: "dockyard-core",
      env: { DOCKYARD_DOMAIN: "factory.example.com" },
      memoryBytes: 512 * 1024 * 1024,
      mounts: [{ type: "volume", volumeName: "dockyard_data", target: "/data" }],
      kind: "system",
    });

    const healthyTarget = true;
    const upgrader = new SelfUpgrader({
      docker,
      factoryDbPath,
      backupDir,
      healthcheckTimeoutMs: 300,
      healthcheckIntervalMs: 25,
      healthcheckFetcher: async () =>
        new Response(healthyTarget ? "ok" : "fail", {
          status: healthyTarget ? 200 : 500,
        }),
    });

    // 1. Host-side startUpgrade backs up factory.db, pulls target image, and launches sidecar
    const started = await upgrader.startUpgrade("ghcr.io/milankablar/dockyard:1.1.0");
    expect(existsSync(started.backupPath)).toBe(true);
    expect(docker.pulledImages).toContain("ghcr.io/milankablar/dockyard:1.1.0");
    expect(started.previousImage).toBe("ghcr.io/milankablar/dockyard:1.0.0");

    // 2. Sidecar happy path upgrades dockyard preserving volumes & env
    const okRes = await upgrader.runUpgradeSidecar({
      targetImage: "ghcr.io/milankablar/dockyard:1.1.0",
      previousImage: started.previousImage,
      backupPath: started.backupPath,
    });
    expect(okRes.ok).toBe(true);
    expect(okRes.rolledBack).toBe(false);
    expect(okRes.upgradedTo).toBe("ghcr.io/milankablar/dockyard:1.1.0");

    const upgraded = await docker.inspectContainer("dockyard");
    expect(upgraded?.image).toBe("ghcr.io/milankablar/dockyard:1.1.0");
    expect(upgraded?.env.DOCKYARD_DOMAIN).toBe("factory.example.com");
    expect(upgraded?.mounts).toEqual([
      { type: "volume", volumeName: "dockyard_data", target: "/data" },
    ]);

    // 3. Failed upgrade to 2.0.0 corrupts DB & fails /healthz -> automatic rollback!
    const startedBad = await upgrader.startUpgrade("ghcr.io/milankablar/dockyard:2.0.0-broken");
    // Simulate failed migration mutating factory.db before failing healthcheck
    const mutatedDb = new Database(factoryDbPath);
    mutatedDb.exec("UPDATE state SET v = '2.0.0-broken' WHERE k = 'version';");
    mutatedDb.close();

    let callCount = 0;
    const rollbackUpgrader = new SelfUpgrader({
      docker,
      factoryDbPath,
      backupDir,
      healthcheckTimeoutMs: 120,
      healthcheckIntervalMs: 25,
      healthcheckFetcher: async () => {
        callCount += 1;
        // Fail healthchecks while 2.0.0-broken is running, succeed once rolled back to 1.1.0
        const curr = await docker.inspectContainer("dockyard");
        if (curr?.image.includes("2.0.0-broken")) {
          return new Response("broken", { status: 500 });
        }
        return new Response("ok", { status: 200 });
      },
    });

    const rbRes = await rollbackUpgrader.runUpgradeSidecar({
      targetImage: "ghcr.io/milankablar/dockyard:2.0.0-broken",
      previousImage: startedBad.previousImage,
      backupPath: startedBad.backupPath,
    });

    expect(callCount).toBeGreaterThan(0);
    expect(rbRes.ok).toBe(false);
    expect(rbRes.rolledBack).toBe(true);
    expect(rbRes.restoredImage).toBe("ghcr.io/milankablar/dockyard:1.1.0");

    // Verify dockyard is back on 1.1.0 and factory.db was restored to pre-upgrade state
    expect((await docker.inspectContainer("dockyard"))?.image).toBe(
      "ghcr.io/milankablar/dockyard:1.1.0",
    );
    const restoredDb = new Database(factoryDbPath, { readonly: true });
    const row = restoredDb
      .query<{ v: string }, []>("SELECT v FROM state WHERE k = 'version'")
      .get();
    restoredDb.close();
    expect(row?.v).toBe("1.0.0");

    // CRITICAL INVARIANT: dockyard-caddy, dockyard-cloudflared, and live app were NEVER stopped or removed!
    expect(docker.stoppedContainers).not.toContain("dockyard-caddy");
    expect(docker.stoppedContainers).not.toContain("dockyard-cloudflared");
    expect(docker.stoppedContainers).not.toContain("dockyard-notes-abc12345");
    expect(docker.removedContainers).not.toContain("dockyard-caddy");
    expect(docker.removedContainers).not.toContain("dockyard-cloudflared");
    expect(docker.removedContainers).not.toContain("dockyard-notes-abc12345");
  });
});
