import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgeVault,
  apps,
  type Clock,
  openDatabase,
  pentestRuns,
} from "../../packages/core/src/index.ts";
import {
  DEFAULT_PREVIEW_IDLE_MS,
  DeployEngine,
  getPreviewNetworkName,
  getProdNetworkName,
  UnixSocketCaddyAdapter,
  UnixSocketDockerAdapter,
} from "../../packages/engine/src/index.ts";

class MutableClock implements Clock {
  private nowMs = Date.now();

  advanceMs(ms: number): void {
    this.nowMs += ms;
  }

  now(): Date {
    return new Date(this.nowMs);
  }

  nowIso(): string {
    return new Date(this.nowMs).toISOString();
  }

  nowSeconds(): number {
    return Math.floor(this.nowMs / 1000);
  }
}

function getFreeLocalPort(): number {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response("ok"),
  });
  const port = server.port ?? 0;
  server.stop(true);
  if (port === 0) {
    throw new Error("Failed to allocate ephemeral TCP port");
  }
  return port;
}

function createWebFixture(
  dir: string,
  opts: { version: string; healthy: boolean; appSlug: string },
): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "app.yaml"),
    `schema: 1
name: ${opts.appSlug}
runtime:
  port: 3000
  healthcheck: /healthz
  db: none
  memory: 256m
access:
  default: public
`,
  );

  writeFileSync(
    join(dir, "server.ts"),
    `const VERSION = ${JSON.stringify(opts.version)};
const HEALTHY = ${JSON.stringify(opts.healthy)};

Bun.serve({
  hostname: "0.0.0.0",
  port: Number(process.env.PORT ?? "3000"),
  fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/healthz") {
      return new Response(HEALTHY ? "ok" : "broken", { status: HEALTHY ? 200 : 500 });
    }
    return Response.json({
      version: VERSION,
      commit: process.env.DOCKYARD_COMMIT ?? null,
      preview: process.env.DOCKYARD_PREVIEW === "true",
      receivedEmail: req.headers.get("x-dockyard-user-email"),
      receivedRole: req.headers.get("x-dockyard-user-role"),
    });
  },
});
`,
  );

  writeFileSync(
    join(dir, "Dockerfile"),
    `FROM oven/bun:1-debian
ARG SOURCE_COMMIT=dev
WORKDIR /app
COPY server.ts /app/server.ts
USER bun
EXPOSE 3000
CMD ["bun", "run", "/app/server.ts"]
`,
  );
}

function createSqliteFixture(
  dir: string,
  opts: { version: string; corruptAndFail: boolean; appSlug: string },
): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "app.yaml"),
    `schema: 1
name: ${opts.appSlug}
runtime:
  port: 3000
  healthcheck: /healthz
  db: sqlite
  memory: 256m
access:
  default: public
`,
  );

  writeFileSync(
    join(dir, "server.ts"),
    `import { Database } from "bun:sqlite";

const VERSION = ${JSON.stringify(opts.version)};
const CORRUPT_AND_FAIL = ${JSON.stringify(opts.corruptAndFail)};

const db = new Database("/data/app.sqlite", { create: true });
db.exec("PRAGMA journal_mode = WAL;");
db.exec("PRAGMA busy_timeout = 5000;");
db.exec("CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL);");

if (CORRUPT_AND_FAIL) {
  db.exec("DELETE FROM items;");
  db.exec("INSERT INTO items (name) VALUES ('corrupted-by-v2');");
}

process.on("SIGTERM", () => {
  try {
    db.close();
  } catch {}
  process.exit(0);
});

Bun.serve({
  hostname: "0.0.0.0",
  port: Number(process.env.PORT ?? "3000"),
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/healthz") {
      return new Response(CORRUPT_AND_FAIL ? "fail" : "ok", {
        status: CORRUPT_AND_FAIL ? 500 : 200,
      });
    }
    if (url.pathname === "/items" && req.method === "POST") {
      const body = (await req.json()) as { name?: string };
      db.query("INSERT INTO items (name) VALUES (?1)").run(body.name ?? "unnamed");
      return Response.json({ ok: true, version: VERSION }, { status: 201 });
    }
    if (url.pathname === "/items" && req.method === "GET") {
      const rows = db.query<{ name: string }, []>("SELECT name FROM items ORDER BY id ASC").all();
      return Response.json({ version: VERSION, items: rows.map((r) => r.name) });
    }
    return Response.json({ version: VERSION });
  },
});
`,
  );

  writeFileSync(
    join(dir, "Dockerfile"),
    `FROM oven/bun:1-debian
ARG SOURCE_COMMIT=dev
WORKDIR /app
COPY server.ts /app/server.ts
USER bun
EXPOSE 3000
CMD ["bun", "run", "/app/server.ts"]
`,
  );
}

describe("Real Docker + Caddy E2E", () => {
  const runId = randomUUID().slice(0, 8).toLowerCase();
  const webSlug = `e2eweb-${runId}`;
  const dbSlug = `e2edb-${runId}`;
  const caddyName = `dockyard-caddy-e2e-${runId}`;
  const controlNetwork = `net-dockyard-e2e-ctrl-${runId}`;

  const createdNetworks = new Set<string>([
    controlNetwork,
    getProdNetworkName(webSlug),
    getProdNetworkName(dbSlug),
    getPreviewNetworkName(webSlug, "draft"),
  ]);
  const builtImages = new Set<string>();

  let tempRoot = "";
  let caddyHostPort = 0;
  let docker: UnixSocketDockerAdapter;
  let caddy: UnixSocketCaddyAdapter;
  let engine: DeployEngine;
  let clock: MutableClock;
  let dbHandle: ReturnType<typeof openDatabase>;
  let mockControlPlane: ReturnType<typeof Bun.serve> | null = null;
  let wakeHandlerCalls = 0;

  async function requestViaCaddy(
    host: string,
    path: string,
    init: RequestInit = {},
  ): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("Host", host);
    return fetch(`http://127.0.0.1:${caddyHostPort}${path}`, {
      ...init,
      headers,
    });
  }

  beforeAll(async () => {
    tempRoot = mkdtempSync(join(tmpdir(), `dockyard-e2e-${runId}-`));
    const caddyAdminDir = join(tempRoot, "caddy-admin");
    const caddyLogsDir = join(tempRoot, "caddy-logs");
    const caddyConfigDir = join(tempRoot, "caddy-config");
    const dataDir = join(tempRoot, "data");

    for (const d of [caddyAdminDir, caddyLogsDir, caddyConfigDir, dataDir]) {
      mkdirSync(d, { recursive: true });
      chmodSync(d, 0o777);
    }

    const bootstrapConfigPath = join(caddyConfigDir, "bootstrap.json");
    writeFileSync(
      bootstrapConfigPath,
      JSON.stringify({
        admin: { listen: "unix//run/caddy/admin.sock" },
      }),
    );

    docker = new UnixSocketDockerAdapter({ diskUsagePath: tempRoot });
    const daemon = await docker.inspectDaemon();
    expect(daemon.supportsVolumeSubpath).toBe(true);

    const ctrlNet = await docker.ensureNetwork(controlNetwork);
    expect(ctrlNet.subnet).toBeTruthy();

    // Host-side mock control plane over shared Unix socket (zero firewall / host-IP dependency)
    // serving /internal/auth and /internal/wake/<deploymentId> to real Caddy.
    const hostControlSocket = join(caddyAdminDir, "dockyard.sock");
    mockControlPlane = Bun.serve({
      unix: hostControlSocket,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/internal/auth") {
          return new Response(null, {
            status: 200,
            headers: {
              "X-Dockyard-User-Email": "owner@dockyard.local",
              "X-Dockyard-User-Role": "owner",
            },
          });
        }
        if (url.pathname.startsWith("/internal/wake/")) {
          wakeHandlerCalls += 1;
          const deploymentId = url.pathname.slice("/internal/wake/".length);
          const woken = await engine.wakePreview(deploymentId);
          const inspected = await docker.inspectContainer(woken.upstreamHost);
          const targetIp = inspected?.ipAddress ?? woken.upstreamHost;
          const origUri = req.headers.get("x-dockyard-wake-original-uri") ?? "/";
          const upstreamRes = await fetch(`http://${targetIp}:${woken.port}${origUri}`, {
            headers: {
              "X-Dockyard-User-Email": req.headers.get("x-dockyard-user-email") ?? "",
              "X-Dockyard-User-Role": req.headers.get("x-dockyard-user-role") ?? "",
            },
          });
          return new Response(await upstreamRes.text(), {
            status: upstreamRes.status,
            headers: {
              "Content-Type": upstreamRes.headers.get("content-type") ?? "application/json",
              "X-Dockyard-Woken": "true",
            },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    chmodSync(hostControlSocket, 0o666);

    caddyHostPort = getFreeLocalPort();
    const uid = typeof process.getuid === "function" ? process.getuid() : 1000;
    const gid = typeof process.getgid === "function" ? process.getgid() : 1000;

    await docker.createAndStartContainer({
      name: caddyName,
      imageTag: "caddy:2-alpine",
      networkName: controlNetwork,
      memoryBytes: 128 * 1024 * 1024,
      restartPolicy: "no",
      user: `${uid}:${gid}`,
      cmd: ["caddy", "run", "--config", "/etc/caddy/bootstrap.json"],
      mounts: [
        { type: "bind", hostPath: caddyAdminDir, target: "/run/caddy" },
        { type: "bind", hostPath: caddyLogsDir, target: "/var/log/caddy" },
        { type: "bind", hostPath: caddyConfigDir, target: "/etc/caddy", readOnly: true },
      ],
      portBindings: [{ containerPort: 8080, hostPort: caddyHostPort, hostIp: "127.0.0.1" }],
      kind: "system",
      labels: { "dockyard.e2e": runId },
    });

    const hostAdminSocket = join(caddyAdminDir, "admin.sock");
    caddy = new UnixSocketCaddyAdapter({ adminSocketPath: hostAdminSocket });

    // Wait for Caddy Unix socket Admin API to come online
    let caddyReady = false;
    for (let i = 0; i < 40; i++) {
      if (existsSync(hostAdminSocket) && (await caddy.healthCheck())) {
        caddyReady = true;
        break;
      }
      await Bun.sleep(150);
    }
    expect(caddyReady).toBe(true);

    dbHandle = openDatabase(join(dataDir, "factory.db"));
    const vault = new AgeVault({
      vaultPath: join(dataDir, "secrets.enc"),
      masterKeyPath: join(tempRoot, "keys", "master.key"),
    });
    await vault.ensureInitialized();

    clock = new MutableClock();
    engine = new DeployEngine({
      db: dbHandle.db,
      vault,
      docker,
      caddy,
      clock,
      config: {
        mode: "local",
        domain: "localhost",
        dockyardUpstream: "unix//run/caddy/dockyard.sock",
        caddyContainerName: caddyName,
        caddyAdminSocket: "unix//run/caddy/admin.sock",
        caddyAccessLogPath: "/var/log/caddy/access.log",
        dataDir,
        dataMountMode: "bind",
        healthcheckTimeoutMs: 12_000,
        healthcheckIntervalMs: 150,
      },
    });

    const now = clock.nowIso();
    const publicAccessJson = JSON.stringify({
      default: "public",
      public_paths: [],
      protected_paths: [],
    });

    await dbHandle.db.insert(apps).values([
      {
        id: `app_${webSlug}`,
        slug: webSlug,
        repoOwner: "e2e",
        repoName: webSlug,
        defaultBranch: "main",
        visibility: "public",
        workflowMode: "maker",
        status: "pending",
        approvedExposureJson: publicAccessJson,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: `app_${dbSlug}`,
        slug: dbSlug,
        repoOwner: "e2e",
        repoName: dbSlug,
        defaultBranch: "main",
        visibility: "public",
        workflowMode: "maker",
        status: "pending",
        approvedExposureJson: publicAccessJson,
        createdAt: now,
        updatedAt: now,
      },
    ]);
  });

  afterAll(async () => {
    try {
      mockControlPlane?.stop(true);
    } catch {}

    try {
      dbHandle?.close();
    } catch {}

    if (docker) {
      // Remove Caddy + every managed container created in this E2E run
      await docker.stopAndRemoveContainer(caddyName, 2).catch(() => {});
      const managed = await docker.listManagedContainers({ all: true }).catch(() => []);
      for (const ctr of managed) {
        if (ctr.name.includes(runId) || ctr.labels["dockyard.e2e"] === runId) {
          await docker.stopAndRemoveContainer(ctr.id, 2).catch(() => {});
        }
      }

      // Remove all E2E networks
      for (const net of createdNetworks) {
        await docker.removeNetwork(net).catch(() => {});
      }

      // Remove all E2E images (including rolling :live / :prev tags)
      for (const tag of [
        ...builtImages,
        `dockyard/${webSlug}:live`,
        `dockyard/${webSlug}:prev`,
        `dockyard/${dbSlug}:live`,
        `dockyard/${dbSlug}:prev`,
      ]) {
        await docker.removeImage(tag, true).catch(() => {});
      }
    }

    if (tempRoot && existsSync(tempRoot)) {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  async function seedPassingPentest(appId: string, commitSha: string): Promise<void> {
    const now = clock.nowIso();
    await dbHandle.db.insert(pentestRuns).values({
      id: `pt_${randomUUID().slice(0, 10)}`,
      appId,
      commitSha,
      adapter: "builtin",
      trigger: "e2e",
      status: "passed",
      startedAt: now,
      finishedAt: now,
      createdAt: now,
    });
  }

  it("1-3. Deploys db:none v1 with security headers & anti-spoofing, blue/green swaps to v2, and keeps v2 live on broken v3", async () => {
    const sha1 = "1111aaaa00001111";
    const sha2 = "2222bbbb00002222";
    const sha3 = "3333cccc00003333";

    const v1Dir = join(tempRoot, "fixtures", "web-v1");
    const v2Dir = join(tempRoot, "fixtures", "web-v2");
    const v3Dir = join(tempRoot, "fixtures", "web-v3");
    createWebFixture(v1Dir, { version: "v1", healthy: true, appSlug: webSlug });
    createWebFixture(v2Dir, { version: "v2", healthy: true, appSlug: webSlug });
    createWebFixture(v3Dir, { version: "v3-broken", healthy: false, appSlug: webSlug });

    // 1. Deploy v1
    await seedPassingPentest(`app_${webSlug}`, sha1);
    const dep1 = await engine.deployProd({
      slug: webSlug,
      commitSha: sha1,
      contextDir: v1Dir,
      verifiedPrMerge: true,
      ciChecksPassed: true,
      exposureApproved: true,
    });
    expect(dep1.ok).toBe(true);
    if (dep1.imageTag) {
      builtImages.add(dep1.imageTag);
    }

    const res1 = await requestViaCaddy(`${webSlug}.localhost`, "/whoami", {
      headers: {
        "X-Dockyard-User-Email": "spoofed@attacker.evil",
        "X-Dockyard-User-Role": "owner",
      },
    });
    expect(res1.status).toBe(200);
    // Global security headers present
    expect(res1.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res1.headers.get("x-frame-options")).toBe("SAMEORIGIN");
    expect(res1.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
    expect(res1.headers.get("strict-transport-security")).toContain("max-age=31536000");

    // Spoofed identity headers stripped by Caddy!
    const body1 = (await res1.json()) as {
      version: string;
      receivedEmail: string | null;
      receivedRole: string | null;
    };
    expect(body1.version).toBe("v1");
    expect(body1.receivedEmail).toBeNull();
    expect(body1.receivedRole).toBeNull();

    // 2. Zero-downtime Blue/Green swap to v2
    await seedPassingPentest(`app_${webSlug}`, sha2);
    const dep2 = await engine.deployProd({
      slug: webSlug,
      commitSha: sha2,
      contextDir: v2Dir,
      verifiedPrMerge: true,
      ciChecksPassed: true,
      exposureApproved: true,
    });
    expect(dep2.ok).toBe(true);
    if (dep2.imageTag) {
      builtImages.add(dep2.imageTag);
    }

    const res2 = await requestViaCaddy(`${webSlug}.localhost`, "/whoami");
    expect(res2.status).toBe(200);
    const body2 = (await res2.json()) as { version: string };
    expect(body2.version).toBe("v2");
    // v1 container was removed after swap
    expect(await docker.inspectContainer(dep1.containerId ?? "")).toBeNull();

    // 3. Broken v3 fails /healthz -> v2 remains live + ErrorCard persisted!
    await seedPassingPentest(`app_${webSlug}`, sha3);
    const dep3 = await engine.deployProd({
      slug: webSlug,
      commitSha: sha3,
      contextDir: v3Dir,
      verifiedPrMerge: true,
      ciChecksPassed: true,
      exposureApproved: true,
    });
    expect(dep3.ok).toBe(false);
    expect(dep3.status).toBe("failed");
    expect(dep3.errorCard?.code).toBe("HEALTHCHECK_FAILED");
    if (dep3.imageTag) {
      builtImages.add(dep3.imageTag);
    }

    const resAfterBroken = await requestViaCaddy(`${webSlug}.localhost`, "/whoami");
    expect(resAfterBroken.status).toBe(200);
    const bodyAfterBroken = (await resAfterBroken.json()) as { version: string };
    expect(bodyAfterBroken.version).toBe("v2");

    const dep3Row = dbHandle.sqlite
      .query<{ error_code: string | null; error_summary: string | null }, [string]>(
        "SELECT error_code, error_summary FROM deployments WHERE id = ?1",
      )
      .get(dep3.deploymentId);
    expect(dep3Row?.error_code).toBe("HEALTHCHECK_FAILED");
    expect(dep3Row?.error_summary).toContain("/healthz");
  });

  it("4. Deploys db:sqlite v1, writes a row via HTTP, and automatically rolls back broken v2 preserving the SQLite row", async () => {
    const sha1 = "4444dddd00004444";
    const sha2 = "5555eeee00005555";

    const v1Dir = join(tempRoot, "fixtures", "db-v1");
    const v2Dir = join(tempRoot, "fixtures", "db-v2");
    createSqliteFixture(v1Dir, { version: "db-v1", corruptAndFail: false, appSlug: dbSlug });
    createSqliteFixture(v2Dir, { version: "db-v2-broken", corruptAndFail: true, appSlug: dbSlug });

    await seedPassingPentest(`app_${dbSlug}`, sha1);
    const dep1 = await engine.deployProd({
      slug: dbSlug,
      commitSha: sha1,
      contextDir: v1Dir,
      verifiedPrMerge: true,
      ciChecksPassed: true,
      exposureApproved: true,
    });
    expect(dep1.ok).toBe(true);
    if (dep1.imageTag) {
      builtImages.add(dep1.imageTag);
    }

    // Write a row via HTTP through real Caddy
    const postRes = await requestViaCaddy(`${dbSlug}.localhost`, "/items", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "survives-rollback" }),
    });
    expect(postRes.status).toBe(201);

    const getBefore = await requestViaCaddy(`${dbSlug}.localhost`, "/items");
    expect(getBefore.status).toBe(200);
    const beforeData = (await getBefore.json()) as { version: string; items: string[] };
    expect(beforeData).toEqual({ version: "db-v1", items: ["survives-rollback"] });

    // Deploy broken v2 that deletes items + inserts corrupt row + fails /healthz
    await seedPassingPentest(`app_${dbSlug}`, sha2);
    const dep2 = await engine.deployProd({
      slug: dbSlug,
      commitSha: sha2,
      contextDir: v2Dir,
      verifiedPrMerge: true,
      ciChecksPassed: true,
      exposureApproved: true,
    });
    expect(dep2.ok).toBe(false);
    expect(dep2.status).toBe("rolled_back");
    expect(dep2.backupPath).toBeTruthy();
    if (dep2.imageTag) {
      builtImages.add(dep2.imageTag);
    }

    // Verify v1 is live through real Caddy AND the written SQLite row is 100% intact!
    const getAfter = await requestViaCaddy(`${dbSlug}.localhost`, "/items");
    expect(getAfter.status).toBe(200);
    const afterData = (await getAfter.json()) as { version: string; items: string[] };
    expect(afterData).toEqual({ version: "db-v1", items: ["survives-rollback"] });
  });

  it("5. Sleeps a real preview container and wakes it automatically on HTTP request through Caddy", async () => {
    const previewSha = "2222bbbb00002222"; // Reuses cached web-v2 image!
    const v2Dir = join(tempRoot, "fixtures", "web-v2");

    const previewDep = await engine.deployPreview({
      slug: webSlug,
      commitSha: previewSha,
      ref: "draft",
      contextDir: v2Dir,
    });
    expect(previewDep.ok).toBe(true);
    expect(previewDep.reusedCachedImage).toBe(true);

    const previewHost = `draft--${webSlug}.localhost`;

    // Verify live preview serves 200 with owner identity injected by forward_auth
    const liveRes = await requestViaCaddy(previewHost, "/whoami");
    expect(liveRes.status).toBe(200);
    const liveBody = (await liveRes.json()) as {
      version: string;
      preview: boolean;
      receivedEmail: string | null;
      receivedRole: string | null;
    };
    expect(liveBody.version).toBe("v2");
    expect(liveBody.preview).toBe(true);
    expect(liveBody.receivedEmail).toBe("owner@dockyard.local");
    expect(liveBody.receivedRole).toBe("owner");

    // Advance clock >30m and sleep idle preview
    clock.advanceMs(DEFAULT_PREVIEW_IDLE_MS + 60_000);
    const slept = await engine.sleepIdlePreviews();
    expect(slept).toEqual([previewDep.deploymentId]);

    const stoppedInspect = await docker.inspectContainer(previewDep.containerId ?? "");
    expect(stoppedInspect?.running).toBe(false);

    // Hit sleeping preview through real Caddy -> wakes container automatically & returns HTTP 200!
    const wakeBefore = wakeHandlerCalls;
    const wokeRes = await requestViaCaddy(previewHost, "/whoami");
    expect(wokeRes.status).toBe(200);
    expect(wakeHandlerCalls).toBe(wakeBefore + 1);
    const wokeBody = (await wokeRes.json()) as { version: string; preview: boolean };
    expect(wokeBody.version).toBe("v2");
    expect(wokeBody.preview).toBe(true);

    // Preview container is now running and subsequent request goes directly to container!
    const awakeInspect = await docker.inspectContainer(previewDep.containerId ?? "");
    expect(awakeInspect?.running).toBe(true);

    const directRes = await requestViaCaddy(previewHost, "/whoami");
    expect(directRes.status).toBe(200);
    expect(wakeHandlerCalls).toBe(wakeBefore + 1); // Did NOT hit wake handler again!
  });
});
