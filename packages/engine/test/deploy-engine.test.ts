import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgeVault, apps, backups, deployments, openDatabase } from "@dockyard/core";
import { eq } from "drizzle-orm";
import {
  DEFAULT_PREVIEW_IDLE_MS,
  DeployEngine,
  getAppImageTag,
  getPreviewNetworkName,
  getProdNetworkName,
} from "../src/index.ts";
import { FakeCaddyAdapter, FakeClock, FakeDockerAdapter } from "./fakes.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dockyard-deploy-test-"));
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

async function createTestHarness(options: { healthcheckMap?: Map<string, number> } = {}) {
  const dir = makeTempDir();
  const dbHandle = openDatabase(join(dir, "factory.db"));
  const vault = new AgeVault({
    vaultPath: join(dir, "secrets.enc"),
    masterKeyPath: join(dir, "keys", "master.key"),
  });
  await vault.ensureInitialized();

  const docker = new FakeDockerAdapter();
  // Seed a running dockyard-caddy container
  await docker.ensureNetwork("dockyard-core");
  await docker.createAndStartContainer({
    name: "dockyard-caddy",
    imageTag: "caddy:2-alpine",
    networkName: "dockyard-core",
    memoryBytes: 128 * 1024 * 1024,
    kind: "system",
  });

  const caddy = new FakeCaddyAdapter();
  const clock = new FakeClock("2026-12-23T15:00:00.000Z");
  const healthcheckMap = options.healthcheckMap ?? new Map<string, number>();

  const engine = new DeployEngine({
    db: dbHandle.db,
    vault,
    docker,
    caddy,
    clock,
    config: {
      mode: "local",
      domain: "localhost",
      dataDir: dir,
      dataMountMode: "bind",
      healthcheckTimeoutMs: 400,
      healthcheckIntervalMs: 25,
      resolveHealthcheckUrl: (target) =>
        `http://${target.containerName}:${target.port}${target.path}`,
      healthcheckFetcher: async (url) => {
        for (const [needle, status] of healthcheckMap.entries()) {
          if (url.includes(needle)) {
            return new Response(status === 200 ? "ok" : "fail", { status });
          }
        }
        return new Response("ok", { status: 200 });
      },
    },
  });

  const now = clock.nowIso();
  const insertApp = async (slug: string, id = `app_${slug}`) => {
    await dbHandle.db.insert(apps).values({
      id,
      slug,
      repoOwner: "maker",
      repoName: slug,
      defaultBranch: "main",
      visibility: "private",
      workflowMode: "maker",
      status: "pending",
      createdAt: now,
      updatedAt: now,
    });
    return id;
  };

  return { dir, dbHandle, vault, docker, caddy, clock, engine, healthcheckMap, insertApp };
}

describe("DeployEngine", () => {
  it("executes db:none blue/green swap, keeps v1 live on broken v2 with Maker ErrorCard, and promotes cached SHA without rebuilding", async () => {
    const h = await createTestHarness();
    try {
      await h.insertApp("notes");
      await h.vault.setAppSecret("notes", "API_TOKEN", "s3cr3t-value");

      const yaml = `
schema: 1
name: notes
runtime:
  port: 3000
  healthcheck: /healthz
  db: none
  memory: 256m
env:
  required:
    - API_TOKEN
access:
  default: private
`;
      const contextDir = join(h.dir, "repo-notes");
      mkdirSync(contextDir, { recursive: true });

      // 1. Deploy preview for sha1 first (builds image once)
      const sha1 = "aaaa1111bbbb2222";
      const previewRes = await h.engine.deployPreview({
        slug: "notes",
        commitSha: sha1,
        ref: "draft",
        contextDir,
        appYamlText: yaml,
      });
      expect(previewRes.ok).toBe(true);
      expect(previewRes.reusedCachedImage).toBe(false);
      expect(h.docker.buildCalls).toHaveLength(1);

      // 2. Promote sha1 to prod -> MUST reuse cached image (build-once / promote-by-cache!)
      const prodV1 = await h.engine.deployProd({
        slug: "notes",
        commitSha: sha1,
        contextDir,
        appYamlText: yaml,
        verifiedPrMerge: true,
        ciChecksPassed: true,
      });
      expect(prodV1.ok).toBe(true);
      expect(prodV1.reusedCachedImage).toBe(true);
      expect(h.docker.buildCalls).toHaveLength(1); // zero rebuild!

      const liveV1ContainerId = prodV1.containerId ?? "";
      expect((await h.docker.inspectContainer(liveV1ContainerId))?.running).toBe(true);

      // 3. Deploy v2 (healthy blue/green swap)
      const sha2 = "cccc3333dddd4444";
      const prodV2 = await h.engine.deployProd({
        slug: "notes",
        commitSha: sha2,
        contextDir,
        appYamlText: yaml,
        verifiedPrMerge: true,
        ciChecksPassed: true,
      });
      expect(prodV2.ok).toBe(true);
      expect(prodV2.reusedCachedImage).toBe(false);
      expect(h.docker.buildCalls).toHaveLength(2);
      // Old v1 container was removed after Caddy switched to v2
      expect(await h.docker.inspectContainer(liveV1ContainerId)).toBeNull();
      expect((await h.docker.inspectContainer(prodV2.containerId ?? ""))?.running).toBe(true);

      // 4. Deploy broken v3 (/healthz returns 500) -> v2 stays 100% live + ErrorCard persisted!
      const sha3 = "eeee5555ffff6666";
      h.healthcheckMap.set("eeee5555", 500);
      const prodV3 = await h.engine.deployProd({
        slug: "notes",
        commitSha: sha3,
        contextDir,
        appYamlText: yaml,
        verifiedPrMerge: true,
        ciChecksPassed: true,
      });
      expect(prodV3.ok).toBe(false);
      expect(prodV3.status).toBe("failed");
      expect(prodV3.errorCard?.code).toBe("HEALTHCHECK_FAILED");

      // v2 is still running & live in DB, and Caddy still points to v2
      expect((await h.docker.inspectContainer(prodV2.containerId ?? ""))?.running).toBe(true);
      const appAfterFail = await h.dbHandle.db.query.apps.findFirst({
        where: eq(apps.slug, "notes"),
      });
      expect(appAfterFail?.liveSha).toBe(sha2);
      expect(appAfterFail?.prevSha).toBe(sha1);

      const depV3Row = await h.dbHandle.db.query.deployments.findFirst({
        where: eq(deployments.id, prodV3.deploymentId),
      });
      expect(depV3Row?.errorCode).toBe("HEALTHCHECK_FAILED");
      expect(depV3Row?.errorSummary).toContain("/healthz");

      // 5. 1-Click Rollback restores v1
      const rollback = await h.engine.rollbackApp("notes");
      expect(rollback.ok).toBe(true);
      expect(rollback.restoredImageTag).toBe(getAppImageTag("notes", sha1));
      const appAfterRollback = await h.dbHandle.db.query.apps.findFirst({
        where: eq(apps.slug, "notes"),
      });
      expect(appAfterRollback?.liveSha).toBe(sha1);
    } finally {
      h.dbHandle.close();
    }
  });

  it("executes db:sqlite single-writer swap with automatic pre-deploy backup & WAL-safe rollback on broken v2", async () => {
    const h = await createTestHarness();
    try {
      await h.insertApp("ledger");
      const yaml = `
schema: 1
name: ledger
runtime:
  port: 3000
  healthcheck: /healthz
  db: sqlite
  memory: 256m
access:
  default: private
`;
      const contextDir = join(h.dir, "repo-ledger");
      mkdirSync(contextDir, { recursive: true });

      const sha1 = "1111aaaabbbb2222";
      const v1 = await h.engine.deployProd({
        slug: "ledger",
        commitSha: sha1,
        contextDir,
        appYamlText: yaml,
        verifiedPrMerge: true,
        ciChecksPassed: true,
      });
      expect(v1.ok).toBe(true);

      // Write SQLite data inside /data (simulating prod traffic on v1)
      const prodDataDir = join(h.dir, "apps", "ledger", "data");
      const dbFile = join(prodDataDir, "ledger.db");
      const sqlDb = new Database(dbFile, { create: true });
      sqlDb.exec("PRAGMA journal_mode = WAL;");
      sqlDb.exec("CREATE TABLE entries (id INTEGER PRIMARY KEY, label TEXT NOT NULL);");
      sqlDb.exec("INSERT INTO entries (label) VALUES ('prod-v1-row');");
      sqlDb.close();

      // Simulate broken v2 that corrupts/mutates the DB upon container creation & fails /healthz
      const sha2 = "2222ccccdddd3333";
      h.healthcheckMap.set("2222cccc", 500);
      h.docker.onContainerCreate = (record) => {
        if (record.name.includes("2222cccc")) {
          const badDb = new Database(dbFile);
          badDb.exec("DELETE FROM entries;");
          badDb.exec("INSERT INTO entries (label) VALUES ('corrupted-by-v2');");
          badDb.close();
          writeFileSync(`${dbFile}-wal`, "dirty-v2-wal");
          writeFileSync(`${dbFile}-shm`, "dirty-v2-shm");
        }
      };

      const v2 = await h.engine.deployProd({
        slug: "ledger",
        commitSha: sha2,
        contextDir,
        appYamlText: yaml,
        verifiedPrMerge: true,
        ciChecksPassed: true,
      });

      expect(v2.ok).toBe(false);
      expect(v2.status).toBe("rolled_back");
      expect(v2.backupPath).toBeTruthy();
      expect(v2.errorCard?.code).toBe("HEALTHCHECK_FAILED");

      // Verify v1 container was restarted and SQLite row was restored cleanly (no stale WAL/SHM!)
      expect((await h.docker.inspectContainer(v1.containerId ?? ""))?.running).toBe(true);
      expect(existsSync(`${dbFile}-wal`)).toBe(false);
      expect(existsSync(`${dbFile}-shm`)).toBe(false);

      const verifiedDb = new Database(dbFile, { readonly: true });
      const rows = verifiedDb.query<{ label: string }, []>("SELECT label FROM entries").all();
      verifiedDb.close();
      expect(rows).toEqual([{ label: "prod-v1-row" }]);

      // Verify pre_deploy backup was recorded in backups table
      const backupRows = await h.dbHandle.db.select().from(backups);
      expect(backupRows).toHaveLength(1);
      expect(backupRows[0]?.kind).toBe("pre_deploy");
      expect(backupRows[0]?.integrityOk).toBe(true);
    } finally {
      h.dbHandle.close();
    }
  });

  it("sleeps idle previews after 30m, coalesces concurrent single-flight wakePreview calls, and auto-reattaches Caddy on start event", async () => {
    const h = await createTestHarness();
    try {
      await h.insertApp("shop");
      const yaml = `
schema: 1
name: shop
runtime:
  port: 3000
  healthcheck: /healthz
  db: sqlite
  memory: 256m
access:
  default: private
`;
      const contextDir = join(h.dir, "repo-shop");
      mkdirSync(contextDir, { recursive: true });

      const sha = "9999aaaabbbb8888";
      const prod = await h.engine.deployProd({
        slug: "shop",
        commitSha: sha,
        contextDir,
        appYamlText: yaml,
        verifiedPrMerge: true,
        ciChecksPassed: true,
      });
      expect(prod.ok).toBe(true);

      const preview = await h.engine.deployPreview({
        slug: "shop",
        commitSha: sha,
        ref: "pr-7",
        prNumber: 7,
        contextDir,
        appYamlText: yaml,
      });
      expect(preview.ok).toBe(true);

      // Verify preview uses isolated preview mount, never prod /data
      const previewInspect = await h.docker.inspectContainer(preview.containerId ?? "");
      const previewMount = previewInspect?.mounts[0];
      expect(previewMount?.type === "bind" ? previewMount.hostPath : "").toContain(
        join("apps", "shop", "previews", "pr-7"),
      );

      // Advance clock 31 minutes and run sleepIdlePreviews
      h.clock.advanceMs(DEFAULT_PREVIEW_IDLE_MS + 60_000);
      const slept = await h.engine.sleepIdlePreviews();
      expect(slept).toEqual([preview.deploymentId]);

      const sleepingInspect = await h.docker.inspectContainer(preview.containerId ?? "");
      expect(sleepingInspect?.running).toBe(false);

      // Latest Caddy config routes sleeping preview to /internal/wake/<deploymentId>
      const caddyCfg = await h.caddy.getConfig();
      expect(JSON.stringify(caddyCfg)).toContain(`/internal/wake/${preview.deploymentId}`);

      // Fire 10 concurrent wakePreview calls -> single-flight lock starts container ONCE!
      const startsBefore = h.docker.startedContainers.length;
      const wakeResults = await Promise.all(
        Array.from({ length: 10 }, () => h.engine.wakePreview(preview.deploymentId)),
      );
      expect(wakeResults).toHaveLength(10);
      for (const r of wakeResults) {
        expect(r.deploymentId).toBe(preview.deploymentId);
        expect(r.port).toBe(3000);
      }
      expect(h.docker.startedContainers.length - startsBefore).toBe(1);

      // Test Caddy auto-reattach on Docker start event
      const reattachedNetworks: string[] = [];
      const sub = h.engine.startCaddyWatcher((nets) => {
        reattachedNetworks.push(...nets);
      });
      const loadsBefore = h.caddy.loadedConfigs.length;

      await h.docker.emitEvent({
        action: "start",
        containerId: "caddy-new-id",
        containerName: "dockyard-caddy",
        image: "caddy:2-alpine",
        labels: {},
        time: h.clock.nowSeconds(),
      });
      sub.close();

      expect(reattachedNetworks).toContain(getProdNetworkName("shop"));
      expect(reattachedNetworks).toContain(getPreviewNetworkName("shop", "pr-7"));
      expect(h.caddy.loadedConfigs.length).toBeGreaterThan(loadsBefore);
    } finally {
      h.dbHandle.close();
    }
  });

  it("fails closed on missing required env vars and unapproved exposure widening", async () => {
    const h = await createTestHarness();
    try {
      await h.insertApp("secretapp");
      const contextDir = join(h.dir, "repo-secretapp");
      mkdirSync(contextDir, { recursive: true });

      // Missing env var
      const missingEnvRes = await h.engine.deployProd({
        slug: "secretapp",
        commitSha: "1234567890abcdef",
        contextDir,
        appYamlText: `
schema: 1
name: secretapp
env:
  required:
    - STRIPE_KEY
access:
  default: private
`,
        verifiedPrMerge: true,
        ciChecksPassed: true,
      });
      expect(missingEnvRes.ok).toBe(false);
      expect(missingEnvRes.errorCard?.code).toBe("MISSING_ENV_VARS");

      // Set secret, now widen access to public without approval -> blocked & recorded as pendingExposureJson
      await h.vault.setAppSecret("secretapp", "STRIPE_KEY", "sk_test_fake");
      const wideningRes = await h.engine.deployProd({
        slug: "secretapp",
        commitSha: "1234567890abcdef",
        contextDir,
        appYamlText: `
schema: 1
name: secretapp
env:
  required:
    - STRIPE_KEY
access:
  default: public
`,
        verifiedPrMerge: true,
        ciChecksPassed: true,
        exposureApproved: false,
      });
      expect(wideningRes.ok).toBe(false);
      expect(wideningRes.errorCard?.code).toBe("DEPLOY_GATE_BLOCKED");

      const appRow = await h.dbHandle.db.query.apps.findFirst({
        where: eq(apps.slug, "secretapp"),
      });
      expect(appRow?.pendingExposureJson).toContain('"default":"public"');
    } finally {
      h.dbHandle.close();
    }
  });
});
