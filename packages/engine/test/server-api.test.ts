import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgeVault,
  apps,
  deployments,
  generateTestRsaKeyPair,
  openDatabase,
  signTestCfAccessJwt,
} from "@dockyard/core";
import { hc } from "hono/client";
import {
  CloudflaredManager,
  createDockyardServer,
  DeployEngine,
  type DockyardApiType,
  defaultSetupState,
  defaultSystemConfig,
  generateDefaultGitHubAppName,
  getSettingJson,
  getSetupState,
  getSystemConfig,
  mintSetupToken,
  RealCloudflareAdapter,
  RealGitHubAdapter,
  resetSetupState,
  resolveSelfContainerAndDataVolume,
  SETTINGS_CF_ACCESS_AUD,
  SETTINGS_CF_ACCESS_AUD_BY_HOST,
  SETTINGS_GITHUB_MANIFEST_STATE,
  SETTINGS_SETUP_STATE,
  SETTINGS_SYSTEM_CONFIG,
  setSettingJson,
  VAULT_FEEDBACK_API_TOKEN,
  verifySetupToken,
} from "../src/index.ts";
import { FakeCaddyAdapter, FakeClock, FakeDockerAdapter } from "./fakes.ts";

// 1x1 transparent PNG base64
const TINY_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

describe("Typed Hono RPC Server API", () => {
  it("runs Setup Wizard + 6 probes + recovery key shown-once, then serves apps, write-only env, Address Book, Time Machine, Feedback/ship compat, IaC export/import, and CLI auth", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "dockyard-api-"));
    try {
      const dataDir = join(tempRoot, "data");
      const keysDir = join(tempRoot, "keys");
      const dbHandle = openDatabase(join(dataDir, "factory.db"));
      const vault = new AgeVault({
        vaultPath: join(dataDir, "secrets.enc"),
        masterKeyPath: join(keysDir, "master.key"),
      });
      await vault.ensureInitialized();

      const docker = new FakeDockerAdapter();
      const caddy = new FakeCaddyAdapter();
      const clock = new FakeClock("2026-12-23T12:00:00.000Z");

      const deployEngine = new DeployEngine({
        db: dbHandle.db,
        vault,
        docker,
        caddy,
        clock,
        config: {
          mode: "local",
          domain: "localhost",
          dataDir,
          dataMountMode: "bind",
          healthcheckFetcher: async () => new Response("ok", { status: 200 }),
        },
      });

      const { app } = createDockyardServer({
        db: dbHandle.db,
        vault,
        docker,
        caddy,
        deployEngine,
        clock,
        dataDir,
        keysDir,
        wakeFetcher: async (url, init) => {
          return Response.json({
            proxiedUrl: String(url),
            method: init?.method ?? "GET",
            forwardedEmail: new Headers(init?.headers).get("x-dockyard-user-email"),
          });
        },
      });

      // Verify typed Hono RPC client `hc<DockyardApiType>` compiles and works end-to-end!
      const rpcClient = hc<DockyardApiType>("http://dockyard.local", {
        fetch: (input: RequestInfo | URL, init?: RequestInit) => app.request(input, init),
      });

      // 1. Pre-setup guard blocks /api/apps until setup completes
      const preSetupBlocked = await app.request("/api/apps");
      expect(preSetupBlocked.status).toBe(503);

      const healthRes = await rpcClient.healthz.$get();
      expect(healthRes.status).toBe(200);
      const healthBody = await healthRes.json();
      expect(healthBody.ok).toBe(true);
      expect(healthBody.setupComplete).toBe(false);

      // Mint setup token
      const { token: setupToken } = await mintSetupToken(dbHandle.db, clock);
      const setupHeaders = {
        "X-Dockyard-Setup-Token": setupToken,
        "Content-Type": "application/json",
      };

      // Mode selection
      const modeRes = await app.request("/api/setup/mode", {
        method: "POST",
        headers: setupHeaders,
        body: JSON.stringify({ mode: "local", ownerEmail: "milan@example.com" }),
      });
      expect(modeRes.status).toBe(200);

      // Recovery key shown ONCE until confirmed
      const keyRes1 = await app.request("/api/setup/recovery-key", { headers: setupHeaders });
      expect(keyRes1.status).toBe(200);
      const keyData = (await keyRes1.json()) as { recoveryKey: string };
      expect(keyData.recoveryKey).toStartWith("AGE-SECRET-KEY-");

      const confirmRes = await app.request("/api/setup/recovery-key/confirm", {
        method: "POST",
        headers: setupHeaders,
      });
      expect(confirmRes.status).toBe(200);

      const keyRes2 = await app.request("/api/setup/recovery-key", { headers: setupHeaders });
      expect(keyRes2.status).toBe(410);

      // Preflight runs all 6 live probes
      const preflightRes = await app.request("/api/setup/preflight", {
        method: "POST",
        headers: setupHeaders,
      });
      expect(preflightRes.status).toBe(200);
      const preflight = (await preflightRes.json()) as {
        passed: boolean;
        probes: Array<{ id: string; ok: boolean }>;
      };
      expect(preflight.passed).toBe(true);
      expect(preflight.probes).toHaveLength(6);

      // Complete setup
      const completeRes = await app.request("/api/setup/complete", {
        method: "POST",
        headers: setupHeaders,
      });
      expect(completeRes.status).toBe(200);

      // 2. Create app via API
      const createAppRes = await app.request("/api/apps", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          slug: "notes",
          repoOwner: "milan",
          repoName: "notes",
          db: "sqlite",
          deployNow: true,
        }),
      });
      expect(createAppRes.status).toBe(201);

      // 3. Write-only Env API NEVER returns plaintext!
      const secretVal = ["my", "ultra", "secret", "value"].join("-");
      const putEnv = await app.request("/api/apps/notes/env/API_SECRET", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ value: secretVal }),
      });
      expect(putEnv.status).toBe(200);
      const putEnvText = await putEnv.text();
      expect(putEnvText).not.toContain(secretVal);

      const getEnv = await app.request("/api/apps/notes/env");
      expect(getEnv.status).toBe(200);
      const getEnvText = await getEnv.text();
      expect(getEnvText).toContain("API_SECRET");
      expect(getEnvText).toContain("sha256:");
      expect(getEnvText).not.toContain(secretVal);

      // 4. Address Book CRUD + bind to app
      const createGrp = await app.request("/api/groups", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          slug: "family",
          name: "Family",
          emails: ["alice@example.com", "bob@example.com"],
        }),
      });
      expect(createGrp.status).toBe(201);
      const grpData = (await createGrp.json()) as { group: { id: string } };

      const bindGrp = await app.request("/api/apps/notes/groups", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ groupIds: [grpData.group.id] }),
      });
      expect(bindGrp.status).toBe(200);

      // 5. SQLite Time Machine: backup, download, mutate, restore (stops & restarts container!)
      const notesDataDir = join(dataDir, "apps", "notes", "data");
      mkdirSync(notesDataDir, { recursive: true });
      const notesDbPath = join(notesDataDir, "app.sqlite");
      const appSqlite = new Database(notesDbPath, { create: true });
      appSqlite.exec("PRAGMA journal_mode = WAL;");
      appSqlite.exec("CREATE TABLE entries (id INTEGER PRIMARY KEY, body TEXT);");
      appSqlite.exec("INSERT INTO entries (body) VALUES ('original-note');");
      appSqlite.close();

      const createBkp = await app.request("/api/apps/notes/backups", { method: "POST" });
      expect(createBkp.status).toBe(201);
      const bkpData = (await createBkp.json()) as {
        bundle: { files: Array<{ backupId: string }> };
      };
      const backupId = bkpData.bundle.files[0]?.backupId ?? "";
      expect(backupId).toBeTruthy();

      const dlRes = await app.request(`/api/apps/notes/backups/${backupId}/download`);
      expect(dlRes.status).toBe(200);
      expect(dlRes.headers.get("content-disposition")).toContain("attachment");
      const dlBytes = new Uint8Array(await dlRes.arrayBuffer());
      expect(new TextDecoder().decode(dlBytes.subarray(0, 15))).toBe("SQLite format 3");

      // Mutate live DB then restore Time Machine snapshot
      const mutatedDb = new Database(notesDbPath);
      mutatedDb.exec("DELETE FROM entries; INSERT INTO entries (body) VALUES ('corrupted');");
      mutatedDb.close();

      const restoreRes = await app.request(`/api/apps/notes/backups/${backupId}/restore`, {
        method: "POST",
      });
      expect(restoreRes.status).toBe(200);
      const restoreBody = (await restoreRes.json()) as { containerRestarted: boolean };
      expect(restoreBody.containerRestarted).toBe(true);

      const checkDb = new Database(notesDbPath, { readonly: true });
      const rows = checkDb.query<{ body: string }, []>("SELECT body FROM entries").all();
      checkDb.close();
      expect(rows).toEqual([{ body: "original-note" }]);

      // 6. Preview wake proxy `/internal/wake/:deploymentId`
      const previewDep = await deployEngine.deployPreview({
        slug: "notes",
        commitSha: "prev1234",
        ref: "draft",
        contextDir: join(dataDir, "workspaces", "notes"),
      });
      expect(previewDep.ok).toBe(true);
      await app.request(`/api/apps/notes/previews/${previewDep.deploymentId}/sleep`, {
        method: "POST",
      });

      const wakeRes = await app.request(`/internal/wake/${previewDep.deploymentId}`, {
        method: "GET",
        headers: {
          "X-Dockyard-Wake-Original-Uri": "/hello?x=1",
          "X-Dockyard-User-Email": "milan@example.com",
        },
      });
      expect(wakeRes.status).toBe(200);
      expect(wakeRes.headers.get("x-dockyard-preview-woken")).toBe("true");
      const wakeBody = (await wakeRes.json()) as {
        proxiedUrl: string;
        forwardedEmail: string;
      };
      expect(wakeBody.proxiedUrl).toContain("/hello?x=1");
      expect(wakeBody.forwardedEmail).toBe("milan@example.com");

      // 7. Feedback Inbox + `ship` Chrome MV3 overlay compatibility
      await vault.setSystemSecret(VAULT_FEEDBACK_API_TOKEN, "ship_ext_token_xyz");
      const extHeaders = {
        Authorization: "Bearer ship_ext_token_xyz",
        "Content-Type": "application/json",
      };

      const shipAppsRes = await app.request("/api/apps?scope=coolify", {
        headers: { Authorization: "Bearer ship_ext_token_xyz" },
      });
      expect(shipAppsRes.status).toBe(200);
      const shipAppsData = (await shipAppsRes.json()) as {
        apps: Array<{ fullName: string; domains: string[] }>;
      };
      expect(shipAppsData.apps[0]?.fullName).toBe("milan/notes");
      expect(shipAppsData.apps[0]?.domains).toContain("notes.localhost");

      const upRes = await app.request("/api/uploads", {
        method: "POST",
        headers: extHeaders,
        body: JSON.stringify({ dataUrl: TINY_PNG_DATA_URL }),
      });
      expect(upRes.status).toBe(201);
      const upData = (await upRes.json()) as { url: string; bytes: number };
      expect(upData.url).toStartWith("/api/uploads/");
      expect(upData.bytes).toBeGreaterThan(0);

      const getUp = await app.request(upData.url);
      expect(getUp.status).toBe(200);
      expect(getUp.headers.get("content-type")).toBe("image/png");

      const shipIssueRes = await app.request("/api/issues", {
        method: "POST",
        headers: extHeaders,
        body: JSON.stringify({
          repo: "milan/notes",
          prompt: "Fix spacing on the mobile header",
          mode: "log",
          screenshots: [upData.url],
          context: { url: "http://notes.localhost/settings", viewport: "390x844" },
        }),
      });
      expect(shipIssueRes.status).toBe(201);

      const inboxRes = await app.request("/api/inbox?repo=milan/notes", {
        headers: { Authorization: "Bearer ship_ext_token_xyz" },
      });
      expect(inboxRes.status).toBe(200);
      const inboxData = (await inboxRes.json()) as { feedback: Array<{ title: string }> };
      expect(inboxData.feedback).toHaveLength(1);
      expect(inboxData.feedback[0]?.title).toContain("Fix spacing");

      // 8. Verify removed legacy endpoints return 404 + Doctor + CLI auth flow
      const exportRes = await app.request("/api/system/config/export");
      expect(exportRes.status).toBe(404);
      const importRes = await app.request("/api/system/config/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      expect(importRes.status).toBe(404);
      const remotePentestRes = await app.request("/api/pentest/jobs/next");
      expect(remotePentestRes.status).toBe(404);
      const legacyPublishRes = await app.request("/api/apps/notes/publish", { method: "POST" });
      expect(legacyPublishRes.status).toBe(404);
      const legacyUndoRes = await app.request("/api/apps/notes/undo", { method: "POST" });
      expect(legacyUndoRes.status).toBe(404);
      const legacyImportRes = await app.request("/api/apps/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      expect(legacyImportRes.status).toBe(404);

      // Unified POST /api/apps with source: "existing"
      const connectExistingRes = await app.request("/api/apps", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          source: "existing",
          slug: "imported-repo",
          repoOwner: "milan",
          repoName: "existing-tool",
          deployGate: "proper",
        }),
      });
      expect(connectExistingRes.status).toBe(201);
      const connectExistingBody = (await connectExistingRes.json()) as {
        app: { slug: string; deployGate: string; visibility: string };
      };
      expect(connectExistingBody.app.slug).toBe("imported-repo");
      expect(connectExistingBody.app.deployGate).toBe("proper");
      expect(connectExistingBody.app.visibility).toBe("private");

      const docRes = await app.request("/api/doctor");
      expect(docRes.status).toBe(200);
      const docBody = (await docRes.json()) as { ok: boolean; checks: unknown[] };
      expect(docBody.ok).toBe(true);
      expect(docBody.checks.length).toBeGreaterThanOrEqual(4);

      const cliStart = await app.request("/api/cli/auth/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deviceName: "laptop" }),
      });
      expect(cliStart.status).toBe(201);
      const { code } = (await cliStart.json()) as { code: string };

      const cliApprove = await app.request("/api/cli/auth/approve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code }),
      });
      expect(cliApprove.status).toBe(200);

      const cliPoll = await app.request(`/api/cli/auth/poll/${code}`);
      expect(cliPoll.status).toBe(200);
      const pollData = (await cliPoll.json()) as { status: string; token: string };
      expect(pollData.status).toBe("approved");
      expect(pollData.token).toStartWith("dockyard_cli_");

      void deployments;
      dbHandle.close();
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("enforces fail-closed Cloudflare Access RS256 JWT + Address Book policy on /internal/auth", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "dockyard-cfauth-"));
    try {
      const dataDir = join(tempRoot, "data");
      const keysDir = join(tempRoot, "keys");
      const dbHandle = openDatabase(join(dataDir, "factory.db"));
      const vault = new AgeVault({
        vaultPath: join(dataDir, "secrets.enc"),
        masterKeyPath: join(keysDir, "master.key"),
      });
      await vault.ensureInitialized();

      const keyPair = await generateTestRsaKeyPair("kid-cf-1");
      const clock = new FakeClock("2026-12-23T12:00:00.000Z");
      const now = clock.nowIso();

      await setSettingJson(
        dbHandle.db,
        SETTINGS_SYSTEM_CONFIG,
        {
          mode: "cloudflare",
          domain: "example.com",
          ownerEmail: "owner@example.com",
          cloudflareTeamDomain: "myteam",
        },
        now,
      );
      await setSettingJson(dbHandle.db, SETTINGS_CF_ACCESS_AUD, "aud-tag-123", now);
      await setSettingJson(
        dbHandle.db,
        "setup.state",
        {
          setupComplete: true,
          modeSelected: true,
          recoveryKeyConfirmed: true,
          githubConfigured: true,
          cloudflareConfigured: true,
          preflightPassed: true,
          completedAt: now,
        },
        now,
      );

      await dbHandle.db.insert(apps).values({
        id: "app_gated",
        slug: "photos",
        repoOwner: "milan",
        repoName: "photos",
        defaultBranch: "main",
        visibility: "gated",
        workflowMode: "maker",
        status: "live",
        appYamlJson: JSON.stringify({
          schema: 1,
          name: "photos",
          runtime: { port: 3000, healthcheck: "/healthz", db: "none", memory: "256m" },
          env: { required: [], optional: [] },
          access: {
            default: "gated",
            public_paths: ["/share/*"],
            protected_paths: ["/share/admin"],
          },
          template: { id: "web", archetype: "custom" },
        }),
        createdAt: now,
        updatedAt: now,
      });

      const docker = new FakeDockerAdapter();
      const caddy = new FakeCaddyAdapter();
      const deployEngine = new DeployEngine({
        db: dbHandle.db,
        vault,
        docker,
        caddy,
        clock,
        config: { mode: "cloudflare", domain: "example.com", dataDir },
      });

      const { app } = createDockyardServer({
        db: dbHandle.db,
        vault,
        docker,
        caddy,
        deployEngine,
        clock,
        dataDir,
        keysDir,
        jwksOverride: { keys: [keyPair.jwk] },
      });

      const mintJwt = (email: string) =>
        signTestCfAccessJwt({
          privateKey: keyPair.privateKey,
          kid: keyPair.kid,
          payload: {
            email,
            iss: "https://myteam.cloudflareaccess.com",
            aud: ["aud-tag-123"],
            exp: clock.nowSeconds() + 3600,
          },
        });

      const ownerJwt = await mintJwt("owner@example.com");
      const familyJwt = await mintJwt("sister@example.com");
      const strangerJwt = await mintJwt("stranger@evil.example");

      // Create Address Book group & bind to gated `photos` app using Owner JWT
      const grpRes = await app.request("/api/groups", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Cf-Access-Jwt-Assertion": ownerJwt,
        },
        body: JSON.stringify({ slug: "family", name: "Family", emails: ["sister@example.com"] }),
      });
      expect(grpRes.status).toBe(201);
      const { group } = (await grpRes.json()) as { group: { id: string } };

      await app.request("/api/apps/photos/groups", {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          "Cf-Access-Jwt-Assertion": ownerJwt,
        },
        body: JSON.stringify({ groupIds: [group.id] }),
      });

      // 1. Missing JWT on gated root -> 401
      const noJwtRes = await app.request("/internal/auth", {
        headers: { "X-Forwarded-Host": "photos.example.com", "X-Forwarded-Uri": "/" },
      });
      expect(noJwtRes.status).toBe(401);

      // 2. Stranger JWT on gated root -> 403
      const strangerRes = await app.request("/internal/auth", {
        headers: {
          "X-Forwarded-Host": "photos.example.com",
          "X-Forwarded-Uri": "/",
          "Cf-Access-Jwt-Assertion": strangerJwt,
        },
      });
      expect(strangerRes.status).toBe(403);

      // 3. Family member JWT on gated root -> 200 with role: member
      const familyRes = await app.request("/internal/auth", {
        headers: {
          "X-Forwarded-Host": "photos.example.com",
          "X-Forwarded-Uri": "/",
          "Cf-Access-Jwt-Assertion": familyJwt,
        },
      });
      expect(familyRes.status).toBe(200);
      expect(familyRes.headers.get("x-dockyard-user-email")).toBe("sister@example.com");
      expect(familyRes.headers.get("x-dockyard-user-role")).toBe("member");

      // 4. Anonymous allowed on public_path `/share/pic1`, DENIED on protected_path `/share/admin`
      const publicPathRes = await app.request("/internal/auth", {
        headers: { "X-Forwarded-Host": "photos.example.com", "X-Forwarded-Uri": "/share/pic1" },
      });
      expect(publicPathRes.status).toBe(200);

      const protectedPathRes = await app.request("/internal/auth", {
        headers: { "X-Forwarded-Host": "photos.example.com", "X-Forwarded-Uri": "/share/admin" },
      });
      expect(protectedPathRes.status).toBe(401);

      // 5. Preview host strictly owner-only (family member denied, owner allowed)
      const previewFamily = await app.request("/internal/auth", {
        headers: {
          "X-Forwarded-Host": "draft--photos.example.com",
          "X-Forwarded-Uri": "/",
          "Cf-Access-Jwt-Assertion": familyJwt,
        },
      });
      expect(previewFamily.status).toBe(403);

      const previewOwner = await app.request("/internal/auth", {
        headers: {
          "X-Forwarded-Host": "draft--photos.example.com",
          "X-Forwarded-Uri": "/",
          "Cf-Access-Jwt-Assertion": ownerJwt,
        },
      });
      expect(previewOwner.status).toBe(200);
      expect(previewOwner.headers.get("x-dockyard-user-role")).toBe("owner");

      // 6. Per-app Access AUD map: gated app with distinct Cloudflare Access AUD enforces its own AUD
      await setSettingJson(
        dbHandle.db,
        SETTINGS_CF_ACCESS_AUD_BY_HOST,
        {
          "hq.example.com": "aud-tag-123",
          "photos.example.com": "aud-photos-456",
          "draft--*.example.com": "aud-draft-789",
        },
        now,
      );
      const photosJwt = await signTestCfAccessJwt({
        privateKey: keyPair.privateKey,
        kid: keyPair.kid,
        payload: {
          email: "sister@example.com",
          iss: "https://myteam.cloudflareaccess.com",
          aud: ["aud-photos-456"],
          exp: clock.nowSeconds() + 3600,
        },
      });
      // HQ AUD is rejected for photos.example.com when photos has its own AUD
      const wrongAudForPhotos = await app.request("/internal/auth", {
        headers: {
          "X-Forwarded-Host": "photos.example.com",
          "X-Forwarded-Uri": "/",
          "Cf-Access-Jwt-Assertion": familyJwt,
        },
      });
      expect(wrongAudForPhotos.status).toBe(401);

      const rightAudForPhotos = await app.request("/internal/auth", {
        headers: {
          "X-Forwarded-Host": "photos.example.com",
          "X-Forwarded-Uri": "/",
          "Cf-Access-Jwt-Assertion": photosJwt,
        },
      });
      expect(rightAudForPhotos.status).toBe(200);
      expect(rightAudForPhotos.headers.get("x-dockyard-user-role")).toBe("member");

      dbHandle.close();
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("authenticates GitHub App manifest callback via one-time state nonce, auto-discovers Cloudflare AUD & reloads Caddy, and passes all 6 live probes", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "dockyard-live-setup-"));
    try {
      const dataDir = join(tempRoot, "data");
      const keysDir = join(tempRoot, "keys");
      const dbHandle = openDatabase(join(dataDir, "factory.db"));
      const vault = new AgeVault({
        vaultPath: join(dataDir, "secrets.enc"),
        masterKeyPath: join(keysDir, "master.key"),
      });
      await vault.ensureInitialized();

      const docker = new FakeDockerAdapter();
      await docker.ensureNetwork("dockyard_control");
      await docker.createAndStartContainer({
        name: "dockyard-caddy",
        imageTag: "caddy:2-alpine",
        networkName: "dockyard_control",
        memoryBytes: 64 * 1024 * 1024,
      });

      const caddy = new FakeCaddyAdapter();
      const clock = new FakeClock("2026-12-23T12:00:00.000Z");

      const ghKeyPair = generateKeyPairSync("rsa", {
        modulusLength: 2048,
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });
      const fakeGhPem = String(ghKeyPair.privateKey);
      const fakeGhWebhookSecret = ["whsec", "manifest", "test", "secret"].join("_");
      const fakeGhClientSecret = ["ghcs", "manifest", "test", "secret"].join("_");

      const github = new RealGitHubAdapter({
        getCredentials: async () => {
          const appId = await vault.getSystemSecret("github_app_id");
          const privateKeyPem = await vault.getSystemSecret("github_app_pem");
          return appId && privateKeyPem ? { appId, privateKeyPem } : null;
        },
        clock,
        fetchFn: (async (url: string | URL) => {
          if (String(url).includes("/app-manifests/gh_code_ok/conversions")) {
            return new Response(
              JSON.stringify({
                id: 777123,
                slug: "dockyard-factory-test",
                name: "Dockyard Factory",
                client_id: "Iv1.testclient",
                client_secret: fakeGhClientSecret,
                pem: fakeGhPem,
                webhook_secret: fakeGhWebhookSecret,
                html_url: "https://github.com/apps/dockyard-factory-test",
              }),
              { status: 201 },
            );
          }
          return new Response(JSON.stringify({}), { status: 200 });
        }) as typeof fetch,
      });

      const cfKeyPair = await generateTestRsaKeyPair("kid-live-1");
      const createdPolicies = new Map<string, { id: string; name: string }>();
      const createdApps: Array<{
        id: string;
        aud: string;
        name: string;
        domain: string;
        policies: Array<{ id: string; name: string }>;
      }> = [];
      let tunnelIngressRules: unknown[] = [];

      const cloudflare = new RealCloudflareAdapter({
        getApiToken: () => vault.getSystemSecret("cloudflare_api_token"),
        clock,
        fetchFn: (async (url: string | URL, init?: RequestInit) => {
          const u = String(url);
          const method = (init?.method ?? "GET").toUpperCase();

          if (u.endsWith("/user/tokens/verify")) {
            return Response.json({ success: true, result: { id: "tok1", status: "active" } });
          }
          if (u.includes("/zones?per_page=50")) {
            return Response.json({
              success: true,
              result: [
                {
                  id: "zone_live_1",
                  name: "myfactory.dev",
                  status: "active",
                  account: { id: "acc_live_1", name: "Personal" },
                },
              ],
            });
          }
          if (u.endsWith("/accounts/acc_live_1/access/organizations")) {
            return Response.json({
              success: true,
              result: { auth_domain: "myfactory.cloudflareaccess.com" },
            });
          }
          if (u.includes("/cfd_tunnel?name=")) {
            return Response.json({ success: true, result: [] });
          }
          if (u.endsWith("/accounts/acc_live_1/cfd_tunnel") && method === "POST") {
            return Response.json({ success: true, result: { id: "tun_live_99" } });
          }
          if (u.endsWith("/cfd_tunnel/tun_live_99/token")) {
            return Response.json({ success: true, result: "cf_perm_tunnel_tok_live" });
          }
          if (u.endsWith("/cfd_tunnel/tun_live_99/configurations") && method === "GET") {
            return Response.json({
              success: true,
              result: { config: { ingress: tunnelIngressRules } },
            });
          }
          if (u.endsWith("/cfd_tunnel/tun_live_99/configurations") && method === "PUT") {
            const parsed = JSON.parse(String(init?.body ?? "{}")) as {
              config?: { ingress?: unknown[] };
            };
            tunnelIngressRules = parsed.config?.ingress ?? [];
            return Response.json({ success: true, result: {} });
          }
          if (u.includes("/dns_records") && method === "GET") {
            return Response.json({ success: true, result: [] });
          }
          if (u.includes("/dns_records") && method === "POST") {
            return Response.json({ success: true, result: { id: "dns_created_1" } });
          }
          if (u.endsWith("/access/policies") && method === "GET") {
            return Response.json({
              success: true,
              result: Array.from(createdPolicies.values()).map((p) => ({
                id: p.id,
                name: p.name,
                decision: "allow",
                include: [],
              })),
            });
          }
          if (u.endsWith("/access/policies") && method === "POST") {
            const body = JSON.parse(String(init?.body ?? "{}")) as { name: string };
            const id = `pol_${createdPolicies.size + 1}`;
            createdPolicies.set(id, { id, name: body.name });
            return Response.json({ success: true, result: { id } });
          }
          if (u.endsWith("/access/apps") && method === "GET") {
            return Response.json({ success: true, result: createdApps });
          }
          if (u.endsWith("/access/apps") && method === "POST") {
            const body = JSON.parse(String(init?.body ?? "{}")) as {
              name: string;
              domain: string;
              policies?: Array<{ id: string }>;
            };
            const id = `app_${createdApps.length + 1}`;
            const aud = `aud_auto_${body.name.replace(/[^a-z0-9]/gi, "_")}`;
            createdApps.push({
              id,
              aud,
              name: body.name,
              domain: body.domain,
              policies: (body.policies ?? []).map((p) => ({
                id: p.id,
                name: createdPolicies.get(p.id)?.name ?? "",
              })),
            });
            return Response.json({ success: true, result: { id, aud } });
          }
          if (u.endsWith("/cdn-cgi/access/certs")) {
            return Response.json({ keys: [cfKeyPair.jwk] });
          }
          return Response.json({ success: true, result: {} });
        }) as typeof fetch,
      });

      const cloudflared = new CloudflaredManager({
        docker,
        vault,
        pollIntervalMs: 5,
      });

      const deployEngine = new DeployEngine({
        db: dbHandle.db,
        vault,
        docker,
        caddy,
        clock,
        config: {
          mode: "local",
          domain: "localhost",
          syncSystemConfigFromDb: true,
          dataDir,
          dataMountMode: "volume",
          dataVolumeName: "dockyard_data",
          healthcheckFetcher: async () => new Response("ok", { status: 200 }),
        },
      });

      const { app } = createDockyardServer({
        db: dbHandle.db,
        vault,
        docker,
        caddy,
        deployEngine,
        github,
        cloudflare,
        cloudflared,
        clock,
        dataDir,
        keysDir,
      });

      // Boot mints Token A, then --setup-token mints Token B; BOTH stay valid before completion!
      const { token: tokenA } = await mintSetupToken(dbHandle.db, clock);
      const { token: tokenB } = await mintSetupToken(dbHandle.db, clock);

      // Step 1: Save cloudflare mode using Token A
      const modeRes = await app.request("/api/setup/mode", {
        method: "POST",
        headers: {
          "X-Dockyard-Setup-Token": tokenA,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          mode: "cloudflare",
          domain: "myfactory.dev",
          ownerEmail: "owner@myfactory.dev",
        }),
      });
      expect(modeRes.status).toBe(200);

      // Step 2a: Generate GitHub manifest using Token B -> webhook points to permanent hq.myfactory.dev!
      const manifestRes = await app.request("/api/setup/github/manifest", {
        method: "POST",
        headers: {
          "X-Dockyard-Setup-Token": tokenB,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          name: "Dockyard Factory",
          publicBaseUrl: "https://quick-boot-123.trycloudflare.com",
        }),
      });
      expect(manifestRes.status).toBe(200);
      const manifestBody = (await manifestRes.json()) as {
        state: string;
        manifest: { redirect_url: string; hook_attributes: { url: string }; url: string };
      };
      expect(manifestBody.manifest.redirect_url).toBe(
        "https://quick-boot-123.trycloudflare.com/api/setup/github/callback",
      );
      expect(manifestBody.manifest.hook_attributes.url).toBe(
        "https://hq.myfactory.dev/hooks/github",
      );
      expect(manifestBody.manifest.url).toBe("https://hq.myfactory.dev");

      // Callback without state -> 401!
      const noStateRes = await app.request("/api/setup/github/callback?code=gh_code_ok");
      expect(noStateRes.status).toBe(401);

      // Callback with wrong state -> 401!
      const wrongStateRes = await app.request(
        "/api/setup/github/callback?code=gh_code_ok&state=wrongstate",
      );
      expect(wrongStateRes.status).toBe(401);

      // Top-level browser redirect from github.com (NO auth or setup-token headers!) with valid one-time state -> 302!
      const okCallbackRes = await app.request(
        `/api/setup/github/callback?code=gh_code_ok&state=${manifestBody.state}`,
        { headers: { Accept: "text/html,application/xhtml+xml" } },
      );
      expect(okCallbackRes.status).toBe(302);
      expect(okCallbackRes.headers.get("location")).toBe("/setup?github=connected&step=2");
      expect(await vault.getSystemSecret("github_app_id")).toBe("777123");
      expect(await vault.getSystemSecret("github_app_pem")).toBe(fakeGhPem);

      // Replaying the same one-time state nonce -> 401!
      const replayRes = await app.request(
        `/api/setup/github/callback?code=gh_code_ok&state=${manifestBody.state}`,
      );
      expect(replayRes.status).toBe(401);

      // Step 2b: Mismatched domain returns clear 400 (never silently picks unrelated zone!)
      const badDomainRes = await app.request("/api/setup/cloudflare", {
        method: "POST",
        headers: {
          "X-Dockyard-Setup-Token": tokenB,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          apiToken: "cf_valid_token",
          domain: "unrelated-domain.org",
        }),
      });
      expect(badDomainRes.status).toBe(400);

      // Step 2c: Connect Cloudflare WITHOUT manual accountId or accessAud -> auto-discovers everything!
      const cfRes = await app.request("/api/setup/cloudflare", {
        method: "POST",
        headers: {
          "X-Dockyard-Setup-Token": tokenB,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          apiToken: "cf_valid_token",
          domain: "myfactory.dev",
        }),
      });
      expect(cfRes.status).toBe(200);
      const cfBodyText = await cfRes.text();
      // NEVER leak API token or tunnel token in HTTP response!
      expect(cfBodyText).not.toContain("cf_valid_token");
      expect(cfBodyText).not.toContain("cf_perm_tunnel_tok_live");
      const cfBody = JSON.parse(cfBodyText) as {
        ok: boolean;
        domain: string;
        hqUrl: string;
        accessAudConfigured: boolean;
        permanentTunnelSwapped: boolean;
      };
      expect(cfBody.ok).toBe(true);
      expect(cfBody.domain).toBe("myfactory.dev");
      expect(cfBody.hqUrl).toBe("https://hq.myfactory.dev");
      expect(cfBody.accessAudConfigured).toBe(true);
      expect(cfBody.permanentTunnelSwapped).toBe(true);

      // Verify tunnel ingress configured + cloudflared pulled & swapped with TUNNEL_TOKEN in env (not CLI) + Caddy reloaded!
      expect(tunnelIngressRules).toEqual([
        { hostname: "*.myfactory.dev", service: "http://dockyard-caddy:8080" },
        { service: "http_status:404" },
      ]);
      expect(docker.pulledImages.some((i) => i.startsWith("cloudflare/cloudflared:"))).toBe(true);
      const cfdInspect = await docker.inspectContainer("dockyard-cloudflared");
      expect(cfdInspect?.env.TUNNEL_TOKEN).toBe("cf_perm_tunnel_tok_live");
      expect(cfdInspect?.cmd.join(" ")).not.toContain("cf_perm_tunnel_tok_live");

      const latestCaddyCfg = await caddy.getConfig();
      expect(JSON.stringify(latestCaddyCfg)).toContain("hq.myfactory.dev");

      // Step 2d: Run all 6 live preflight probes -> ALL 6 PASS!
      const preflightRes = await app.request("/api/setup/preflight", {
        method: "POST",
        headers: { "X-Dockyard-Setup-Token": tokenA },
      });
      expect(preflightRes.status).toBe(200);
      const preflight = (await preflightRes.json()) as {
        passed: boolean;
        probes: Array<{ id: string; ok: boolean; message: string }>;
      };
      expect(preflight.probes).toHaveLength(6);
      expect(preflight.passed).toBe(true);

      // Confirm recovery key and complete setup -> invalidates BOTH Token A and Token B!
      await app.request("/api/setup/recovery-key/confirm", {
        method: "POST",
        headers: { "X-Dockyard-Setup-Token": tokenA },
      });
      const completeRes = await app.request("/api/setup/complete", {
        method: "POST",
        headers: { "X-Dockyard-Setup-Token": tokenB },
      });
      expect(completeRes.status).toBe(200);

      // Both tokens are now rejected
      expect(
        (
          await app.request("/api/setup/recovery-key", {
            headers: { "X-Dockyard-Setup-Token": tokenA },
          })
        ).status,
      ).toBe(401);
      expect(
        (
          await app.request("/api/setup/recovery-key", {
            headers: { "X-Dockyard-Setup-Token": tokenB },
          })
        ).status,
      ).toBe(401);

      dbHandle.close();
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("dynamically resolves custom Compose-prefixed Docker data volume name from the running dockyard container", async () => {
    const docker = new FakeDockerAdapter();
    await docker.ensureNetwork("custom_dockyard_control");
    const created = await docker.createAndStartContainer({
      name: "dockyard",
      imageTag: "ghcr.io/milankablar/dockyard:latest",
      networkName: "custom_dockyard_control",
      memoryBytes: 256 * 1024 * 1024,
      mounts: [
        { type: "volume", volumeName: "customproj_dockyard_data", target: "/data" },
        { type: "volume", volumeName: "customproj_dockyard_keys", target: "/keys" },
      ],
    });

    const resolved = await resolveSelfContainerAndDataVolume(docker, {
      dataDir: "/data",
      env: { HOSTNAME: created.containerId },
      inDocker: true,
    });
    expect(resolved.selfContainerId).toBe(created.containerId);
    expect(resolved.dataVolumeName).toBe("customproj_dockyard_data");

    const overridden = await resolveSelfContainerAndDataVolume(docker, {
      dataDir: "/data",
      env: { HOSTNAME: created.containerId, DOCKYARD_DATA_VOLUME: "explicit_vol" },
      inDocker: true,
    });
    expect(overridden.dataVolumeName).toBe("explicit_vol");

    const hostFallback = await resolveSelfContainerAndDataVolume(docker, {
      dataDir: "/data",
      env: {},
      inDocker: false,
    });
    expect(hostFallback.selfContainerId).toBeNull();
    expect(hostFallback.dataVolumeName).toBe("dockyard_data");
  });

  it("generates globally unique, GitHub-valid (<= 34 chars) default GitHub App manifest names and preserves explicit names", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "dockyard-gh-manifest-name-"));
    try {
      const dataDir = join(tempRoot, "data");
      const keysDir = join(tempRoot, "keys");
      const dbHandle = openDatabase(join(dataDir, "factory.db"));
      const vault = new AgeVault({
        vaultPath: join(dataDir, "secrets.enc"),
        masterKeyPath: join(keysDir, "master.key"),
      });
      await vault.ensureInitialized();

      const docker = new FakeDockerAdapter();
      const caddy = new FakeCaddyAdapter();
      const clock = new FakeClock("2026-12-23T12:00:00.000Z");
      const github = new RealGitHubAdapter({ clock });
      const deployEngine = new DeployEngine({
        db: dbHandle.db,
        vault,
        docker,
        caddy,
        clock,
        config: { mode: "local", domain: "localhost", dataDir, dataMountMode: "bind" },
      });
      const { app } = createDockyardServer({
        db: dbHandle.db,
        vault,
        docker,
        caddy,
        deployEngine,
        github,
        clock,
        dataDir,
        keysDir,
      });

      const { token } = await mintSetupToken(dbHandle.db, clock);

      // 1. Localhost mode: generates `dockyard-<6-hex>` names, unique across calls
      const localNames = new Set<string>();
      for (let i = 0; i < 5; i++) {
        const res = await app.request("/api/setup/github/manifest", {
          method: "POST",
          headers: {
            "X-Dockyard-Setup-Token": token,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            ...(i === 0 ? { name: "" } : {}),
            publicBaseUrl: "http://hq.localhost:8080",
          }),
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { manifest: { name: string } };
        expect(body.manifest.name).not.toBe("Dockyard Factory");
        expect(body.manifest.name.length).toBeLessThanOrEqual(34);
        expect(body.manifest.name).toMatch(/^dockyard-[0-9a-f]{6}$/);
        localNames.add(body.manifest.name);
      }
      expect(localNames.size).toBe(5);

      // 2. Public domain mode: derives from sysCfg.domain + 4 random hex chars
      await app.request("/api/setup/mode", {
        method: "POST",
        headers: {
          "X-Dockyard-Setup-Token": token,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          mode: "cloudflare",
          domain: "milankablar.com",
          ownerEmail: "owner@milankablar.com",
        }),
      });

      const domainNames = new Set<string>();
      for (let i = 0; i < 5; i++) {
        const res = await app.request("/api/setup/github/manifest", {
          method: "POST",
          headers: {
            "X-Dockyard-Setup-Token": token,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            publicBaseUrl: "https://quick-test.trycloudflare.com",
          }),
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { manifest: { name: string } };
        expect(body.manifest.name).not.toBe("Dockyard Factory");
        expect(body.manifest.name.length).toBeLessThanOrEqual(34);
        expect(body.manifest.name).toMatch(/^dockyard-milankablar-[0-9a-f]{4}$/);
        domainNames.add(body.manifest.name);
      }
      expect(domainNames.size).toBe(5);

      // 3. Long domain stays strictly <= 34 chars and alphanumeric + hyphens only
      const longDomainName = generateDefaultGitHubAppName(
        "super-extremely-long-custom-domain-name.example.dev",
      );
      expect(longDomainName.length).toBeLessThanOrEqual(34);
      expect(longDomainName).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
      expect(longDomainName).not.toBe("Dockyard Factory");

      // 4. Explicit `body.name` is respected
      const explicitRes = await app.request("/api/setup/github/manifest", {
        method: "POST",
        headers: {
          "X-Dockyard-Setup-Token": token,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          name: "My Custom Dockyard App",
          publicBaseUrl: "https://quick-test.trycloudflare.com",
        }),
      });
      expect(explicitRes.status).toBe(200);
      const explicitBody = (await explicitRes.json()) as { manifest: { name: string } };
      expect(explicitBody.manifest.name).toBe("My Custom Dockyard App");

      dbHandle.close();
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("distinguishes Cloudflare 403 missing token scope from 404 Zero Trust inactive (409)", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "dockyard-cf-zt-status-"));
    try {
      const dataDir = join(tempRoot, "data");
      const keysDir = join(tempRoot, "keys");
      const dbHandle = openDatabase(join(dataDir, "factory.db"));
      const vault = new AgeVault({
        vaultPath: join(dataDir, "secrets.enc"),
        masterKeyPath: join(keysDir, "master.key"),
      });
      await vault.ensureInitialized();

      const docker = new FakeDockerAdapter();
      const caddy = new FakeCaddyAdapter();
      const clock = new FakeClock("2026-12-23T12:00:00.000Z");
      let accessOrgStatus: 403 | 404 = 403;

      const cloudflare = new RealCloudflareAdapter({
        clock,
        fetchFn: (async (url: string | URL) => {
          const u = String(url);
          if (u.endsWith("/user/tokens/verify")) {
            return Response.json({ success: true, result: { id: "tok1", status: "active" } });
          }
          if (u.includes("/zones?per_page=50")) {
            return Response.json({
              success: true,
              result: [
                {
                  id: "zone_1",
                  name: "example.dev",
                  status: "active",
                  account: { id: "acc_zt_1", name: "Personal" },
                },
              ],
            });
          }
          if (u.endsWith("/accounts/acc_zt_1/access/organizations")) {
            return Response.json(
              {
                success: false,
                result: null,
                errors: [
                  {
                    code: accessOrgStatus === 403 ? 10000 : 11021,
                    message:
                      accessOrgStatus === 403
                        ? "Authentication error"
                        : "access.api.error.organization_not_found",
                  },
                ],
              },
              { status: accessOrgStatus },
            );
          }
          return Response.json({ success: true, result: {} });
        }) as typeof fetch,
      });

      const deployEngine = new DeployEngine({
        db: dbHandle.db,
        vault,
        docker,
        caddy,
        clock,
        config: { mode: "local", domain: "localhost", dataDir, dataMountMode: "bind" },
      });

      const { app } = createDockyardServer({
        db: dbHandle.db,
        vault,
        docker,
        caddy,
        deployEngine,
        cloudflare,
        clock,
        dataDir,
        keysDir,
      });

      const { token } = await mintSetupToken(dbHandle.db, clock);

      // Case A: Cloudflare returns 403 -> HTTP 403 with permissionError: true, NO activationUrl / zeroTrustActive
      accessOrgStatus = 403;
      const res403 = await app.request("/api/setup/cloudflare", {
        method: "POST",
        headers: {
          "X-Dockyard-Setup-Token": token,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          apiToken: "cf_missing_scope_token",
          domain: "example.dev",
        }),
      });
      expect(res403.status).toBe(403);
      const body403 = (await res403.json()) as Record<string, unknown>;
      expect(body403.ok).toBe(false);
      expect(body403.permissionError).toBe(true);
      expect(typeof body403.error).toBe("string");
      expect(String(body403.error)).toContain(
        "Access: Organizations, Identity Providers, and Groups: Read",
      );
      expect(body403.zeroTrustActive).toBeUndefined();
      expect(body403.activationUrl).toBeUndefined();

      // Case B: Cloudflare returns 404 -> HTTP 409 with zeroTrustActive: false and activationUrl
      accessOrgStatus = 404;
      const res409 = await app.request("/api/setup/cloudflare", {
        method: "POST",
        headers: {
          "X-Dockyard-Setup-Token": token,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          apiToken: "cf_valid_token",
          domain: "example.dev",
        }),
      });
      expect(res409.status).toBe(409);
      const body409 = (await res409.json()) as Record<string, unknown>;
      expect(body409.ok).toBe(false);
      expect(body409.zeroTrustActive).toBe(false);
      expect(body409.activationUrl).toBe("https://one.dash.cloudflare.com/acc_zt_1/");
      expect(body409.message).toBe("Cloudflare Zero Trust Free is not active on this account yet.");
      expect(Array.isArray(body409.zones)).toBe(true);

      dbHandle.close();
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("mints 60-minute default setup tokens and resetSetupState refuses when apps exist unless forced", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "dockyard-reset-setup-"));
    try {
      const dataDir = join(tempRoot, "data");
      const keysDir = join(tempRoot, "keys");
      const dbHandle = openDatabase(join(dataDir, "factory.db"));
      const vault = new AgeVault({
        vaultPath: join(dataDir, "secrets.enc"),
        masterKeyPath: join(keysDir, "master.key"),
      });
      await vault.ensureInitialized();

      const clock = new FakeClock("2026-12-23T12:00:00.000Z");

      // Verify default setup token TTL is 60 minutes
      const initialMint = await mintSetupToken(dbHandle.db, clock);
      expect(initialMint.expiresAt).toBe("2026-12-23T13:00:00.000Z");
      clock.advanceMs(59 * 60 * 1000);
      expect(await verifySetupToken(dbHandle.db, clock, initialMint.token)).toBe(true);
      clock.advanceMs(2 * 60 * 1000);
      expect(await verifySetupToken(dbHandle.db, clock, initialMint.token)).toBe(false);

      // Seed partially/fully configured onboarding state & secrets
      const nowIso = clock.nowIso();
      await setSettingJson(
        dbHandle.db,
        SETTINGS_SETUP_STATE,
        {
          setupComplete: true,
          modeSelected: true,
          recoveryKeyConfirmed: true,
          githubConfigured: true,
          cloudflareConfigured: true,
          preflightPassed: true,
          completedAt: nowIso,
        },
        nowIso,
      );
      await setSettingJson(
        dbHandle.db,
        SETTINGS_SYSTEM_CONFIG,
        {
          mode: "cloudflare",
          domain: "myfactory.dev",
          ownerEmail: "owner@myfactory.dev",
          defaultWorkflowMode: "pro",
          cloudflareAccountId: "acc_1",
          cloudflareZoneId: "zone_1",
          cloudflareTunnelId: "tun_1",
          cloudflareTeamDomain: "myteam.cloudflareaccess.com",
        },
        nowIso,
      );
      await setSettingJson(dbHandle.db, SETTINGS_CF_ACCESS_AUD, "aud_hq_1", nowIso);
      await setSettingJson(
        dbHandle.db,
        SETTINGS_CF_ACCESS_AUD_BY_HOST,
        { "hq.myfactory.dev": "aud_hq_1" },
        nowIso,
      );
      await setSettingJson(
        dbHandle.db,
        SETTINGS_GITHUB_MANIFEST_STATE,
        { stateHash: "abc", expiresAt: nowIso },
        nowIso,
      );
      await vault.setSystemSecret("github_app_id", "12345");
      await vault.setSystemSecret("github_app_slug", "dockyard-myfactory-a1b2");
      await vault.setSystemSecret("github_app_pem", "pem-data");
      await vault.setSystemSecret("github_webhook_secret", "whsec_1");
      await vault.setSystemSecret("github_client_secret", "ghcs_1");
      await vault.setSystemSecret("cloudflare_api_token", "cf_tok_1");
      await vault.setSystemSecret("cloudflare_tunnel_token", "cf_tun_1");
      await vault.setSystemSecret(VAULT_FEEDBACK_API_TOKEN, "keep-non-setup-secret");

      // 1. With no apps, resetSetupState succeeds and wipes setup state, config, AUDs, and setup secrets
      const emptyReset = await resetSetupState({ db: dbHandle.db, vault, clock });
      expect(emptyReset.ok).toBe(true);
      if (!emptyReset.ok) {
        throw new Error("Expected resetSetupState to succeed when apps table is empty");
      }
      expect(emptyReset.deletedSecrets.sort()).toEqual([
        "cloudflare_api_token",
        "cloudflare_tunnel_token",
        "github_app_id",
        "github_app_pem",
        "github_app_slug",
        "github_client_secret",
        "github_webhook_secret",
      ]);
      expect(await getSetupState(dbHandle.db)).toEqual(defaultSetupState());
      expect(await getSystemConfig(dbHandle.db)).toEqual(defaultSystemConfig());
      expect(await getSettingJson(dbHandle.db, SETTINGS_CF_ACCESS_AUD)).toBeNull();
      expect(await getSettingJson(dbHandle.db, SETTINGS_CF_ACCESS_AUD_BY_HOST)).toBeNull();
      expect(await getSettingJson(dbHandle.db, SETTINGS_GITHUB_MANIFEST_STATE)).toBeNull();
      expect(await vault.getSystemSecret("github_app_id")).toBeUndefined();
      expect(await vault.getSystemSecret("cloudflare_api_token")).toBeUndefined();
      expect(await vault.getSystemSecret("cloudflare_tunnel_token")).toBeUndefined();
      expect(await vault.getSystemSecret(VAULT_FEEDBACK_API_TOKEN)).toBe("keep-non-setup-secret");
      expect(await verifySetupToken(dbHandle.db, clock, emptyReset.token)).toBe(true);

      // 2. Insert an app and re-seed setup state -> resetSetupState without force MUST refuse
      await dbHandle.db.insert(apps).values({
        id: "app_existing_1",
        slug: "existing-app",
        repoOwner: "local",
        repoName: "existing-app",
        defaultBranch: "main",
        visibility: "private",
        workflowMode: "maker",
        status: "live",
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      await setSettingJson(
        dbHandle.db,
        SETTINGS_SETUP_STATE,
        { ...defaultSetupState(), setupComplete: true },
        nowIso,
      );
      await vault.setSystemSecret("cloudflare_api_token", "cf_tok_2");

      const blockedReset = await resetSetupState({ db: dbHandle.db, vault, clock });
      expect(blockedReset.ok).toBe(false);
      if (blockedReset.ok) {
        throw new Error("Expected resetSetupState to refuse when apps exist without force");
      }
      expect(blockedReset.reason).toBe("apps_exist");
      expect(blockedReset.appCount).toBe(1);
      expect(blockedReset.error).toContain("--force");
      // Existing state and secrets were NOT modified
      expect((await getSetupState(dbHandle.db)).setupComplete).toBe(true);
      expect(await vault.getSystemSecret("cloudflare_api_token")).toBe("cf_tok_2");

      // 3. With `force: true`, resetSetupState succeeds even when apps exist
      const forcedReset = await resetSetupState({ db: dbHandle.db, vault, clock, force: true });
      expect(forcedReset.ok).toBe(true);
      if (!forcedReset.ok) {
        throw new Error("Expected forced resetSetupState to succeed");
      }
      expect(await getSetupState(dbHandle.db)).toEqual(defaultSetupState());
      expect(await vault.getSystemSecret("cloudflare_api_token")).toBeUndefined();
      expect(await verifySetupToken(dbHandle.db, clock, forcedReset.token)).toBe(true);
      // Prior setup token was invalidated
      expect(await verifySetupToken(dbHandle.db, clock, emptyReset.token)).toBe(false);

      dbHandle.close();
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("authenticates Setup via HttpOnly dockyard_setup cookie (302 stripping ?token=) and Cloudflare Access owner JWT, with non-blocking Recovery Key", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "dockyard-setup-auth-"));
    try {
      const dataDir = join(tempRoot, "data");
      const keysDir = join(tempRoot, "keys");
      const dbHandle = openDatabase(join(dataDir, "factory.db"));
      const vault = new AgeVault({
        vaultPath: join(dataDir, "secrets.enc"),
        masterKeyPath: join(keysDir, "master.key"),
      });
      await vault.ensureInitialized();

      const keyPair = await generateTestRsaKeyPair("kid-setup-1");
      const clock = new FakeClock("2026-12-23T12:00:00.000Z");
      const minted = await mintSetupToken(dbHandle.db, clock, 60);

      const docker = new FakeDockerAdapter();
      const caddy = new FakeCaddyAdapter();
      const deployEngine = new DeployEngine({
        db: dbHandle.db,
        vault,
        docker,
        caddy,
        clock,
        config: { mode: "local", domain: "localhost", dataDir },
      });

      const { app } = createDockyardServer({
        db: dbHandle.db,
        vault,
        docker,
        caddy,
        deployEngine,
        clock,
        dataDir,
        keysDir,
        jwksOverride: { keys: [keyPair.jwk] },
      });

      // 1. Unauthenticated /api/setup/status reports setupAuthenticated: false
      const unauthStatus = await app.request("/api/setup/status");
      expect(unauthStatus.status).toBe(200);
      const unauthData = (await unauthStatus.json()) as {
        setupAuthenticated: boolean;
        recoveryKeyConfirmed: boolean;
      };
      expect(unauthData.setupAuthenticated).toBe(false);
      expect(unauthData.recoveryKeyConfirmed).toBe(false);

      // 2. GET /setup?token=<valid>&step=2 sets HttpOnly dockyard_setup cookie and 302s stripping token
      const redirectRes = await app.request(`/setup?token=${minted.token}&step=2`, {
        headers: { "X-Forwarded-Proto": "https" },
      });
      expect(redirectRes.status).toBe(302);
      expect(redirectRes.headers.get("location")).toBe("/setup?step=2");
      const setCookie = redirectRes.headers.get("set-cookie") ?? "";
      expect(setCookie).toContain(`dockyard_setup=${minted.token}`);
      expect(setCookie).toContain("HttpOnly");
      expect(setCookie).toContain("SameSite=Lax");
      expect(setCookie).toContain("Secure");

      // 3. Using the cookie authenticates /api/setup/status and /api/setup/mode
      const cookieHeader = `dockyard_setup=${minted.token}`;
      const authedStatus = await app.request("/api/setup/status", {
        headers: { Cookie: cookieHeader },
      });
      const authedData = (await authedStatus.json()) as { setupAuthenticated: boolean };
      expect(authedData.setupAuthenticated).toBe(true);

      const modeRes = await app.request("/api/setup/mode", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookieHeader },
        body: JSON.stringify({
          mode: "cloudflare",
          domain: "example.com",
          ownerEmail: "owner@example.com",
        }),
      });
      expect(modeRes.status).toBe(200);

      // Configure Cloudflare teamDomain + AUD as Cloudflare connect would
      const nowIso = clock.nowIso();
      await setSettingJson(
        dbHandle.db,
        SETTINGS_SYSTEM_CONFIG,
        {
          mode: "cloudflare",
          domain: "example.com",
          ownerEmail: "owner@example.com",
          cloudflareTeamDomain: "myteam",
        },
        nowIso,
      );
      await setSettingJson(dbHandle.db, SETTINGS_CF_ACCESS_AUD, "aud-setup-hq", nowIso);

      // 4. Cloudflare Access RS256 owner JWT authenticates ALL /api/setup/* endpoints with NO token/cookie!
      const ownerJwt = await signTestCfAccessJwt({
        privateKey: keyPair.privateKey,
        kid: keyPair.kid,
        payload: {
          iss: "https://myteam.cloudflareaccess.com",
          aud: ["aud-setup-hq"],
          email: "owner@example.com",
          exp: clock.nowSeconds() + 3600,
          iat: clock.nowSeconds(),
        },
      });

      const jwtStatus = await app.request("/api/setup/status", {
        headers: { "Cf-Access-Jwt-Assertion": ownerJwt },
      });
      expect(((await jwtStatus.json()) as { setupAuthenticated: boolean }).setupAuthenticated).toBe(
        true,
      );

      // Non-owner JWT is rejected with 403
      const strangerJwt = await signTestCfAccessJwt({
        privateKey: keyPair.privateKey,
        kid: keyPair.kid,
        payload: {
          iss: "https://myteam.cloudflareaccess.com",
          aud: ["aud-setup-hq"],
          email: "stranger@example.com",
          exp: clock.nowSeconds() + 3600,
          iat: clock.nowSeconds(),
        },
      });
      const strangerComplete = await app.request("/api/setup/complete", {
        method: "POST",
        headers: { "Cf-Access-Jwt-Assertion": strangerJwt },
      });
      expect(strangerComplete.status).toBe(403);

      // 5. POST /api/setup/complete succeeds WITHOUT blocking on recoveryKeyConfirmed!
      const completeRes = await app.request("/api/setup/complete", {
        method: "POST",
        headers: { "Cf-Access-Jwt-Assertion": ownerJwt },
      });
      expect(completeRes.status).toBe(200);
      const completeBody = (await completeRes.json()) as {
        setupComplete: boolean;
        recoveryKeyConfirmed: boolean;
      };
      expect(completeBody.setupComplete).toBe(true);
      expect(completeBody.recoveryKeyConfirmed).toBe(false);

      // 6. After setup completes, authenticated HQ owner can STILL retrieve recovery key once,
      // confirm it, and get 410 Gone permanently thereafter!
      const settingsRes = await app.request("/api/system/settings", {
        headers: { "Cf-Access-Jwt-Assertion": ownerJwt },
      });
      expect(
        ((await settingsRes.json()) as { recoveryKeyConfirmed: boolean }).recoveryKeyConfirmed,
      ).toBe(false);

      const getKeyRes = await app.request("/api/setup/recovery-key", {
        headers: { "Cf-Access-Jwt-Assertion": ownerJwt },
      });
      expect(getKeyRes.status).toBe(200);
      const keyData = (await getKeyRes.json()) as { recoveryKey: string };
      expect(keyData.recoveryKey).toStartWith("AGE-SECRET-KEY-1");

      const confirmRes = await app.request("/api/setup/recovery-key/confirm", {
        method: "POST",
        headers: { "Cf-Access-Jwt-Assertion": ownerJwt },
      });
      expect(confirmRes.status).toBe(200);

      const sealedRes = await app.request("/api/setup/recovery-key", {
        headers: { "Cf-Access-Jwt-Assertion": ownerJwt },
      });
      expect(sealedRes.status).toBe(410);

      dbHandle.close();
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
