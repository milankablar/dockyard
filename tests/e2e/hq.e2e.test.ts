import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type Browser, chromium } from "playwright";
import {
  AgeVault,
  openDatabase,
  pentestFindings,
  pentestRuns,
  serializeAppYaml,
} from "../../packages/core/src/index.ts";
import {
  createDockyardServer,
  DeployEngine,
  mintSetupToken,
} from "../../packages/engine/src/index.ts";
import {
  FakeAlertAdapter,
  FakeCaddyAdapter,
  FakeClock,
  FakeDockerAdapter,
} from "../../packages/engine/test/fakes.ts";

const HQ_DIST_DIR = resolve(import.meta.dir, "../../packages/hq/dist");

function createErrorCollectors() {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  return { consoleErrors, pageErrors };
}

describe("Dockyard HQ Web App & PWA — Playwright E2E", () => {
  let tempRoot = "";
  let dataDir = "";
  let keysDir = "";
  let baseUrl = "";
  let setupToken = "";
  let server: ReturnType<typeof Bun.serve> | null = null;
  let dbHandle: ReturnType<typeof openDatabase> | null = null;
  let deployEngine: DeployEngine | null = null;
  let clock: FakeClock | null = null;
  let browser: Browser | null = null;

  beforeAll(async () => {
    if (!existsSync(join(HQ_DIST_DIR, "index.html"))) {
      throw new Error(
        `Compiled HQ bundle not found at ${HQ_DIST_DIR}. Run "bun run build:hq" before running E2E tests.`,
      );
    }

    tempRoot = mkdtempSync(join(tmpdir(), "dockyard-hq-e2e-"));
    dataDir = join(tempRoot, "data");
    keysDir = join(tempRoot, "keys");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(keysDir, { recursive: true });

    dbHandle = openDatabase(join(dataDir, "factory.db"));
    const vault = new AgeVault({
      vaultPath: join(dataDir, "secrets.enc"),
      masterKeyPath: join(keysDir, "master.key"),
    });
    await vault.ensureInitialized();

    const docker = new FakeDockerAdapter();
    const caddy = new FakeCaddyAdapter();
    const alertAdapter = new FakeAlertAdapter();
    clock = new FakeClock("2026-12-23T18:00:00.000Z");

    deployEngine = new DeployEngine({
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

    const minted = await mintSetupToken(dbHandle.db, clock, 30);
    setupToken = minted.token;

    const { app } = createDockyardServer({
      db: dbHandle.db,
      vault,
      docker,
      caddy,
      deployEngine,
      alertAdapter,
      clock,
      dataDir,
      keysDir,
      hqDistDir: HQ_DIST_DIR,
    });

    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: app.fetch,
    });
    baseUrl = `http://127.0.0.1:${server.port}`;

    browser = await chromium.launch({ headless: true });
  });

  afterAll(async () => {
    if (browser) {
      await browser.close();
    }
    if (server) {
      server.stop(true);
    }
    if (dbHandle) {
      dbHandle.close();
    }
    if (tempRoot) {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("1. Setup Wizard E2E: redirects to /setup?token=..., displays & seals recovery key (410), selects Maker Mode, and creates pixel-arcade", async () => {
    if (!browser) {
      throw new Error("Browser not initialized");
    }
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    const { consoleErrors, pageErrors } = createErrorCollectors();
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        consoleErrors.push(msg.text());
      }
    });
    page.on("pageerror", (err) => pageErrors.push(err.message));

    try {
      // Visiting `/` before setup auto-redirects to `/setup?token=...`
      await page.goto(`${baseUrl}/?token=${setupToken}`);
      await page.waitForURL(/\/setup/);

      // Step 1: Pick Local Mode & continue
      await page.getByTestId("setup-mode-local").click();
      await page.getByTestId("setup-step1-next").click();

      // Step 3 (Step 2 skipped in Local Mode): Recovery key displayed once
      const keyLocator = page.getByTestId("recovery-key-value");
      await keyLocator.waitFor({ state: "visible" });
      const recoveryKeyText = (await keyLocator.textContent())?.trim() ?? "";
      expect(recoveryKeyText).toStartWith("AGE-SECRET-KEY-1");

      // Pick Maker Mode, confirm recovery key, and advance to Step 4
      await page.getByTestId("setup-workflow-maker").click();
      await page.getByTestId("recovery-key-checkbox").check();
      await page.getByTestId("setup-step3-next").click();
      await page.getByTestId("setup-first-app-input").waitFor({ state: "visible" });

      // Verify server strictly returns 410 Gone on re-fetch of recovery key!
      const refetchRes = await fetch(`${baseUrl}/api/setup/recovery-key`, {
        headers: { "X-Dockyard-Setup-Token": setupToken },
      });
      expect(refetchRes.status).toBe(410);
      const refetchBody = await refetchRes.text();
      expect(refetchBody).not.toContain(recoveryKeyText);

      // Reloading /setup renders confirmed state without re-exposing the key!
      await page.reload();
      await page.getByTestId("recovery-key-confirmed-banner").waitFor({ state: "visible" });
      expect(await page.content()).not.toContain(recoveryKeyText);

      // Advance back to Step 4 and create first app `pixel-arcade`
      await page.getByTestId("setup-step3-next").click();
      await page.getByTestId("setup-first-app-input").fill("pixel-arcade");
      await page.getByTestId("setup-finish-create").click();

      // Verify instant CLI command and open Dashboard
      await page.getByTestId("setup-open-dashboard").waitFor({ state: "visible" });
      expect(await page.textContent("body")).toContain("dockyard clone pixel-arcade");
      await page.getByTestId("setup-open-dashboard").click();

      // Lands on `/` with `pixel-arcade` visible
      await page.waitForURL(`${baseUrl}/`);
      await page.getByTestId("app-card-pixel-arcade").waitFor({ state: "visible" });

      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it("2. Maker Error Card & Write-Only Env Vars E2E: surfaces missing OPENAI_API_KEY, saves secret write-only (never in API/DOM), and retries to live", async () => {
    if (!browser || !dbHandle || !deployEngine) {
      throw new Error("Server or browser not initialized");
    }

    // Update pixel-arcade's app.yaml to require OPENAI_API_KEY and trigger a failed deploy
    const workspaceDir = join(dataDir, "workspaces", "pixel-arcade");
    const updatedYaml = serializeAppYaml({
      schema: 1,
      name: "pixel-arcade",
      runtime: { port: 3000, healthcheck: "/healthz", db: "none", memory: "256m" },
      env: { required: ["OPENAI_API_KEY"], optional: [] },
      access: { default: "private", public_paths: [], protected_paths: [] },
      template: { id: "web", archetype: "game" },
    });
    writeFileSync(join(workspaceDir, "app.yaml"), updatedYaml, "utf8");
    const appRow = dbHandle.sqlite
      .query<{ id: string; live_sha: string | null }, [string]>(
        "SELECT id, live_sha FROM apps WHERE slug = ?",
      )
      .get("pixel-arcade");
    expect(appRow).toBeTruthy();
    if (appRow) {
      dbHandle.sqlite.query("UPDATE apps SET app_yaml_json = ? WHERE id = ?").run(
        JSON.stringify({
          schema: 1,
          name: "pixel-arcade",
          runtime: { port: 3000, healthcheck: "/healthz", db: "none", memory: "256m" },
          env: { required: ["OPENAI_API_KEY"], optional: [] },
          access: { default: "private", public_paths: [], protected_paths: [] },
          template: { id: "web", archetype: "game" },
        }),
        appRow.id,
      );
    }

    const failedDeploy = await deployEngine.deployProd({
      slug: "pixel-arcade",
      commitSha: "failenv1",
      contextDir: workspaceDir,
      verifiedPrMerge: true,
      ciChecksPassed: true,
    });
    expect(failedDeploy.ok).toBe(false);
    expect(failedDeploy.errorCard?.code).toBe("MISSING_ENV_VARS");

    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    const { consoleErrors, pageErrors } = createErrorCollectors();
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        consoleErrors.push(msg.text());
      }
    });
    page.on("pageerror", (err) => pageErrors.push(err.message));

    const testSecretValue = ["e2e", "openai", "writeonly", "sentinel", "9942"].join("-");

    try {
      await page.goto(`${baseUrl}/apps/pixel-arcade`);

      // Verify Maker Error Card renders with plain-English message + Copy Error for AI
      const errorCard = page.getByTestId("maker-error-card");
      await errorCard.waitFor({ state: "visible" });
      const cardText = (await errorCard.textContent()) ?? "";
      expect(cardText).toContain("Missing required environment variables");
      expect(cardText).toContain("OPENAI_API_KEY");
      expect(cardText).toContain("Copy Error for AI");

      // Jump directly to Env Vars via the suggested action button
      await page.getByTestId("error-card-fix-env").click();
      await page.getByTestId("env-key-input").waitFor({ state: "visible" });

      // Intercept PUT /api/apps/pixel-arcade/env/OPENAI_API_KEY response to assert zero plaintext echo
      const putPromise = page.waitForResponse(
        (res) =>
          res.url().includes("/api/apps/pixel-arcade/env/OPENAI_API_KEY") &&
          res.request().method() === "PUT",
      );

      await page.getByTestId("env-key-input").fill("OPENAI_API_KEY");
      await page.getByTestId("env-value-input").fill(testSecretValue);
      // Save & Retry Deploy checkbox is checked by default
      await page.getByTestId("env-save-button").click();

      const putRes = await putPromise;
      expect(putRes.status()).toBe(200);
      const putText = await putRes.text();
      expect(putText).not.toContain(testSecretValue);

      // Verify GET /api/apps/pixel-arcade/env also never returns plaintext
      const listEnvRes = await fetch(`${baseUrl}/api/apps/pixel-arcade/env`);
      const listEnvText = await listEnvRes.text();
      expect(listEnvText).toContain("OPENAI_API_KEY");
      expect(listEnvText).toContain("sha256:");
      expect(listEnvText).not.toContain(testSecretValue);

      // Verify DOM never contains the plaintext secret value and shows the stored key
      await page.getByText("sha256:").first().waitFor({ state: "visible" });
      expect(await page.content()).not.toContain(testSecretValue);

      // Jump back to Overview and confirm app turned live (no error card!)
      await page.getByTestId("tab-overview").click();
      await page.getByText("live").first().waitFor({ state: "visible" });
      expect(await page.getByTestId("maker-error-card").count()).toBe(0);

      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it("3. Address Book, Gated Sharing & Pre-Public Pentest Gate E2E: blocks public on open high finding, then passes after suppression", async () => {
    if (!browser || !dbHandle || !clock) {
      throw new Error("Server or browser not initialized");
    }

    // Seed a completed pentest run with an open `high` severity finding on pixel-arcade
    const appRow = dbHandle.sqlite
      .query<{ id: string; live_sha: string | null }, [string]>(
        "SELECT id, live_sha FROM apps WHERE slug = ?",
      )
      .get("pixel-arcade");
    expect(appRow).toBeTruthy();
    if (!appRow) {
      throw new Error("pixel-arcade missing");
    }
    const nowIso = clock.nowIso();
    const runId = "run_e2e_gate_1";
    const findingId = "fnd_e2e_high_1";
    await dbHandle.db.insert(pentestRuns).values({
      id: runId,
      appId: appRow.id,
      commitSha: appRow.live_sha ?? "head",
      adapter: "builtin",
      trigger: "manual",
      status: "failed",
      startedAt: nowIso,
      finishedAt: nowIso,
      createdAt: nowIso,
    });
    await dbHandle.db.insert(pentestFindings).values({
      id: findingId,
      appId: appRow.id,
      runId,
      fingerprint: "fp_e2e_high_redirect",
      severity: "high",
      rule: "open_redirect",
      method: "GET",
      path: "/login?next=https://evil.example",
      title: "Unvalidated open redirect on login endpoint",
      description: "The login endpoint redirects directly to unvalidated external URLs.",
      fixPrompt:
        "Validate the `next` query parameter so only relative same-origin paths are allowed.",
      status: "open",
      firstSeenAt: nowIso,
      lastSeenAt: nowIso,
    });

    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    const { consoleErrors, pageErrors } = createErrorCollectors();
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        // Ignore Chromium's network status log for our intentional 412 Pre-Public Gate block test
        if (msg.text().includes("status of 412")) {
          return;
        }
        consoleErrors.push(msg.text());
      }
    });
    page.on("pageerror", (err) => pageErrors.push(err.message));

    try {
      // 1. Create `family` group in Address Book (`/groups`)
      await page.goto(`${baseUrl}/groups`);
      await page.getByTestId("new-group-button").click();
      await page.getByTestId("group-name-input").fill("Family");
      await page.getByTestId("group-slug-input").fill("family");
      await page.getByTestId("group-email-input").fill("alice@example.com");
      await page.getByTestId("group-add-email").click();
      await page.getByTestId("group-save-button").click();
      await page.getByTestId("group-card-family").waitFor({ state: "visible" });

      // 2. Assign `family` to pixel-arcade as Gated
      await page.goto(`${baseUrl}/apps/pixel-arcade`);
      await page.getByTestId("tab-sharing").click();
      await page.getByTestId("visibility-gated").click();
      await page.getByText("Visibility updated to gated.").waitFor({ state: "visible" });
      await page.getByTestId("group-toggle-family").click();
      await page.getByText("Address Book sharing groups updated.").waitFor({ state: "visible" });

      // 3. Attempt switching to Public while open `high` finding exists -> blocked by Pre-Public Gate!
      await page.getByTestId("visibility-public").click();
      const gateModal = page.getByTestId("pre-public-gate-modal");
      await gateModal.waitFor({ state: "visible" });
      expect((await gateModal.textContent()) ?? "").toContain("Unvalidated open redirect");

      // Jump to Security Audit tab & suppress finding with reason
      await page.getByTestId("gate-jump-security").click();
      await page.getByTestId(`suppress-finding-${findingId}`).click();
      await page
        .getByTestId("suppress-reason-input")
        .fill("Mitigated at edge proxy; allowlist enforced.");
      await page.getByTestId("confirm-suppress-button").click();
      await page.getByText("Finding suppressed with audit reason.").waitFor({ state: "visible" });

      // Mark latest run passed (simulating verified commit state after suppression)
      dbHandle.sqlite.query("UPDATE pentest_runs SET status = ? WHERE id = ?").run("passed", runId);

      // 4. Switch to Public again -> succeeds!
      await page.getByTestId("tab-sharing").click();
      await page.getByTestId("visibility-public").click();
      await page.getByText("Visibility updated to public.").waitFor({ state: "visible" });

      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it("4. SQLite Time Machine E2E: takes snapshot on a db:sqlite app, displays backup, and restores cleanly", async () => {
    if (!browser) {
      throw new Error("Browser not initialized");
    }

    // Create a db:sqlite app via API and seed a real SQLite WAL database in its /data dir
    const createRes = await fetch(`${baseUrl}/api/apps`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        slug: "notes-sqlite",
        db: "sqlite",
        templateId: "app",
        archetype: "tool",
        deployNow: true,
      }),
    });
    expect(createRes.status).toBe(201);

    const notesDataDir = join(dataDir, "apps", "notes-sqlite", "data");
    mkdirSync(notesDataDir, { recursive: true });
    const sqlitePath = join(notesDataDir, "app.sqlite");
    const appDb = new Database(sqlitePath, { create: true });
    appDb.exec("PRAGMA journal_mode = WAL;");
    appDb.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT);");
    appDb.exec("INSERT INTO notes (body) VALUES ('snapshot-v1');");
    appDb.close();

    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    const { consoleErrors, pageErrors } = createErrorCollectors();
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        consoleErrors.push(msg.text());
      }
    });
    page.on("pageerror", (err) => pageErrors.push(err.message));

    try {
      await page.goto(`${baseUrl}/apps/notes-sqlite`);
      await page.getByTestId("tab-backups").click();

      // Take Snapshot Now
      await page.getByTestId("take-snapshot-button").click();
      await page.getByText("SQLite snapshot created and verified.").waitFor({ state: "visible" });
      await page.getByText("quick_check OK").first().waitFor({ state: "visible" });

      // Mutate SQLite DB on disk to verify restore really rolls back data
      const mutatedDb = new Database(sqlitePath);
      mutatedDb.exec("DELETE FROM notes; INSERT INTO notes (body) VALUES ('corrupted-v2');");
      mutatedDb.close();

      // Click Restore + confirm dialog
      await page.locator("[data-testid^='restore-backup-']").first().click();
      await page.getByTestId("confirm-restore-button").click();
      await page.getByText(/Restored SQLite backup/).waitFor({ state: "visible" });

      // Verify SQLite file was restored back to `snapshot-v1`
      const checkDb = new Database(sqlitePath, { readonly: true });
      const rows = checkDb.query<{ body: string }, []>("SELECT body FROM notes").all();
      checkDb.close();
      expect(rows).toEqual([{ body: "snapshot-v1" }]);

      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it("5. Feedback Inbox, Doctor & Mobile Viewport (390×844) E2E: submits/updates feedback, verifies Doctor checks, and checks mobile nav/layout with zero errors", async () => {
    if (!browser) {
      throw new Error("Browser not initialized");
    }

    // Desktop feedback + doctor
    const desktopCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const desktopPage = await desktopCtx.newPage();
    const desktopErrs = createErrorCollectors();
    desktopPage.on("console", (msg) => {
      if (msg.type() === "error") {
        desktopErrs.consoleErrors.push(msg.text());
      }
    });
    desktopPage.on("pageerror", (err) => desktopErrs.pageErrors.push(err.message));

    try {
      await desktopPage.goto(`${baseUrl}/feedback`);
      await desktopPage.getByTestId("new-feedback-button").click();
      await desktopPage.getByTestId("feedback-title-input").fill("Polish high-score table");
      await desktopPage
        .getByTestId("feedback-body-input")
        .fill("Align score numbers in monospace on desktop and mobile.");
      await desktopPage.getByTestId("feedback-submit-button").click();

      await desktopPage.getByText("Polish high-score table").waitFor({ state: "visible" });

      // Update status to `in_progress`
      await desktopPage
        .locator("[data-testid^='feedback-status-']")
        .first()
        .selectOption("in_progress");
      await desktopPage.getByText("Feedback marked as in progress.").waitFor({ state: "visible" });

      // Open Doctor and verify live system checks render cleanly
      await desktopPage.goto(`${baseUrl}/doctor`);
      const checksGrid = desktopPage.getByTestId("doctor-checks-grid");
      await checksGrid.waitFor({ state: "visible" });
      const doctorText = (await checksGrid.textContent()) ?? "";
      expect(doctorText).toContain("docker");
      expect(doctorText).toContain("caddy");
      expect(doctorText).toContain("vault");

      // Also visit Settings & CLI Auth cleanly
      await desktopPage.goto(`${baseUrl}/settings`);
      await desktopPage.getByTestId("go-live-button").waitFor({ state: "visible" });
      await desktopPage.goto(`${baseUrl}/cli-auth`);
      await desktopPage.getByText("Authorize Dockyard CLI").waitFor({ state: "visible" });

      expect(desktopErrs.pageErrors).toEqual([]);
      expect(desktopErrs.consoleErrors).toEqual([]);
    } finally {
      await desktopCtx.close();
    }

    // Mobile viewport (390x844) navigation & layout cleanliness check
    const mobileCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const mobilePage = await mobileCtx.newPage();
    const mobileErrs = createErrorCollectors();
    mobilePage.on("console", (msg) => {
      if (msg.type() === "error") {
        mobileErrs.consoleErrors.push(msg.text());
      }
    });
    mobilePage.on("pageerror", (err) => mobileErrs.pageErrors.push(err.message));

    try {
      await mobilePage.goto(`${baseUrl}/`);
      await mobilePage.getByTestId("app-card-pixel-arcade").waitFor({ state: "visible" });

      // Verify mobile bottom navigation is visible and functional
      const mobileNav = mobilePage.locator('nav[aria-label="Mobile navigation"]');
      await mobileNav.waitFor({ state: "visible" });

      // Check zero horizontal overflow on mobile Dashboard
      const hasOverflow = await mobilePage.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth + 2,
      );
      expect(hasOverflow).toBe(false);

      // Navigate via mobile bottom nav to Feedback, Doctor, Settings, and back to Apps
      await mobileNav.getByText("Feedback").click();
      await mobilePage.getByText("Polish high-score table").waitFor({ state: "visible" });

      await mobileNav.getByText("Doctor").click();
      await mobilePage.getByTestId("doctor-checks-grid").waitFor({ state: "visible" });

      await mobileNav.getByText("Settings").click();
      await mobilePage.getByTestId("go-live-button").waitFor({ state: "visible" });

      // Check PWA manifest & icon.svg serve with valid headers
      const manifestRes = await fetch(`${baseUrl}/manifest.webmanifest`);
      expect(manifestRes.status).toBe(200);
      expect(manifestRes.headers.get("content-type")).toContain("application/manifest+json");
      const iconRes = await fetch(`${baseUrl}/icon.svg`);
      expect(iconRes.status).toBe(200);
      expect(iconRes.headers.get("content-type")).toContain("image/svg+xml");

      expect(mobileErrs.pageErrors).toEqual([]);
      expect(mobileErrs.consoleErrors).toEqual([]);
    } finally {
      await mobileCtx.close();
    }
  });
});
