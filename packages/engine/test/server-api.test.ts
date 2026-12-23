import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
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
  createDockyardServer,
  DeployEngine,
  type DockyardApiType,
  mintSetupToken,
  SETTINGS_CF_ACCESS_AUD,
  SETTINGS_SYSTEM_CONFIG,
  setSettingJson,
  VAULT_FEEDBACK_API_TOKEN,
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

      // 8. Config IaC Export (secret names ONLY!) & Import + Doctor + CLI auth flow
      const exportRes = await app.request("/api/system/config/export");
      expect(exportRes.status).toBe(200);
      const exportText = await exportRes.text();
      expect(exportText).toContain("API_SECRET");
      expect(exportText).not.toContain(secretVal);

      const importRes = await app.request("/api/system/config/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: exportText,
      });
      expect(importRes.status).toBe(200);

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

      dbHandle.close();
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
