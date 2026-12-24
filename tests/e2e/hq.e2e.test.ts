import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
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
  RealGitHubAdapter,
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

describe("Dockyard HQ Web App & PWA — Streamlined Playwright E2E", () => {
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
  const createdGitHubIssues: Array<{
    owner: string;
    repo: string;
    title: string;
    labels: string[];
  }> = [];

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

    const minted = await mintSetupToken(dbHandle.db, clock, 60);
    setupToken = minted.token;

    const ghKeyPair = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    let nextIssueNum = 1;
    const github = new RealGitHubAdapter({
      getCredentials: async () => ({
        appId: "55555",
        privateKeyPem: String(ghKeyPair.privateKey),
      }),
      clock,
      fetchFn: (async (url: string | URL, init?: RequestInit) => {
        const u = String(url);
        const method = (init?.method ?? "GET").toUpperCase();
        if (u.endsWith("/app/installations")) {
          return Response.json([{ id: 7, account: { login: "milan" } }], { status: 200 });
        }
        if (u.endsWith("/app/installations/7/access_tokens")) {
          return Response.json(
            {
              token: "ghs_e2e_token",
              expires_at: new Date((clock?.now().getTime() ?? Date.now()) + 3600_000).toISOString(),
            },
            { status: 201 },
          );
        }
        if (u.endsWith("/repos/milan/existing-tool") && method === "GET") {
          return Response.json({
            owner: { login: "milan" },
            name: "existing-tool",
            default_branch: "main",
            private: true,
            html_url: "https://github.com/milan/existing-tool",
          });
        }
        if (u.includes("/contents/app.yaml")) {
          return new Response("Not Found", { status: 404 });
        }
        const issueMatch = /\/repos\/([^/]+)\/([^/]+)\/issues$/.exec(u);
        if (issueMatch && method === "POST") {
          const payload = JSON.parse(String(init?.body ?? "{}")) as {
            title: string;
            labels?: string[];
          };
          const owner = issueMatch[1] ?? "";
          const repo = issueMatch[2] ?? "";
          createdGitHubIssues.push({
            owner,
            repo,
            title: payload.title,
            labels: payload.labels ?? [],
          });
          const num = nextIssueNum++;
          return Response.json(
            { number: num, html_url: `https://github.com/${owner}/${repo}/issues/${num}` },
            { status: 201 },
          );
        }
        return Response.json({}, { status: 200 });
      }) as typeof fetch,
    });

    const { app } = createDockyardServer({
      db: dbHandle.db,
      vault,
      docker,
      caddy,
      deployEngine,
      github,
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

  it("1. Cookie Setup Auth, 1-Click Local Finish & Non-Blocking Recovery Key Banner Sealing (410)", async () => {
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
      // Unauthenticated visit renders clean Setup Locked card with ZERO floating dks_... input!
      await page.goto(`${baseUrl}/setup`);
      await page.getByTestId("setup-locked-card").waitFor({ state: "visible" });
      expect(await page.locator('input[placeholder*="dks_"]').count()).toBe(0);

      // Visiting /?token=<valid> sets HttpOnly dockyard_setup cookie and 302s to /setup stripping token!
      await page.goto(`${baseUrl}/?token=${setupToken}`);
      await page.waitForURL(`${baseUrl}/setup`);
      expect(page.url()).not.toContain(setupToken);

      // Step 1: Pick Local Mode & Finish Local Setup -> auto-runs health checks & lands in HQ Dashboard!
      await page.getByTestId("setup-mode-local").click();
      await page.getByTestId("setup-step1-next").click();
      await page.waitForURL(`${baseUrl}/`);

      // Non-blocking Recovery Key banner appears in HQ Layout
      await page.getByTestId("recovery-key-banner").waitFor({ state: "visible" });
      await page.getByTestId("open-recovery-key-modal").click();
      const keyLocator = page.getByTestId("recovery-key-value");
      await keyLocator.waitFor({ state: "visible" });
      const recoveryKeyText = (await keyLocator.textContent())?.trim() ?? "";
      expect(recoveryKeyText).toStartWith("AGE-SECRET-KEY-1");

      // Confirm saving -> banner disappears and key is permanently sealed (410 Gone)
      await page.getByTestId("confirm-recovery-key-button").click();
      await page.getByTestId("recovery-key-banner").waitFor({ state: "hidden" });

      const refetchRes = await fetch(`${baseUrl}/api/setup/recovery-key`);
      expect(refetchRes.status).toBe(410);
      expect(await refetchRes.text()).not.toContain(recoveryKeyText);

      // Create first app `pixel-arcade` via unified AddAppModal (New from Starter)
      await page.getByTestId("add-app-button").click();
      await page.getByTestId("new-app-slug-input").fill("pixel-arcade");
      await page.getByTestId("add-app-submit").click();
      await page.getByTestId("add-app-done").waitFor({ state: "visible" });
      await page.getByTestId("add-app-done").click();

      await page.getByTestId("app-card-pixel-arcade").waitFor({ state: "visible" });

      // Also test Connect Existing Repo tab in the same unified AddAppModal
      await page.getByTestId("add-app-button").click();
      await page.getByTestId("add-tab-existing").click();
      await page.getByTestId("existing-repo-input").fill("milan/existing-tool");
      await page.getByTestId("deploy-gate-proper").click();
      await page.getByTestId("add-app-submit").click();
      await page.waitForURL(/\/apps\/existing-tool/);

      // Verify Dashboard shows NO Maker / Pro badges
      await page.goto(`${baseUrl}/`);
      await page.getByTestId("app-card-pixel-arcade").waitFor({ state: "visible" });
      await page.getByTestId("app-card-existing-tool").waitFor({ state: "visible" });
      const bodyText = (await page.textContent("body")) ?? "";
      expect(bodyText).not.toContain("Maker");
      expect(bodyText).not.toContain("Pro Mode");

      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it("2. Identical 4-Button Header in Fast & Proper, Error Card, and Write-Only Env Vars", async () => {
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
      .query<{ id: string }, [string]>("SELECT id FROM apps WHERE slug = ?")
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

      // Verify 4 identical header actions on Fast gate app
      const fastBarText = (await page.getByTestId("app-action-bar").textContent()) ?? "";
      expect(fastBarText).toContain("Open Live");
      expect(fastBarText).toContain("Preview");
      expect(fastBarText).toContain("Deploy");
      expect(fastBarText).toContain("Rollback");

      // Verify exactly 4 tabs exist
      expect(await page.locator('[role="tab"]').count()).toBe(4);

      // Verify plain-English Error Card renders + Copy for AI
      const errorCard = page.getByTestId("error-card");
      await errorCard.waitFor({ state: "visible" });
      const cardText = (await errorCard.textContent()) ?? "";
      expect(cardText).toContain("Missing required environment variables");
      expect(cardText).toContain("OPENAI_API_KEY");
      expect(cardText).toContain("Copy for AI");

      // Jump directly to Settings tab via Add Env Vars button
      await page.getByTestId("error-card-fix-env").click();
      await page.getByTestId("env-key-input").waitFor({ state: "visible" });

      // Stateless app should NOT render SQLite Backups section
      expect(await page.getByTestId("sqlite-backups-section").count()).toBe(0);

      // Intercept PUT /api/apps/pixel-arcade/env/OPENAI_API_KEY to assert zero plaintext echo
      const putPromise = page.waitForResponse(
        (res) =>
          res.url().includes("/api/apps/pixel-arcade/env/OPENAI_API_KEY") &&
          res.request().method() === "PUT",
      );

      await page.getByTestId("env-key-input").fill("OPENAI_API_KEY");
      await page.getByTestId("env-value-input").fill(testSecretValue);
      await page.getByTestId("env-save-button").click();

      const putRes = await putPromise;
      expect(putRes.status()).toBe(200);
      expect(await putRes.text()).not.toContain(testSecretValue);

      const listEnvRes = await fetch(`${baseUrl}/api/apps/pixel-arcade/env`);
      const listEnvText = await listEnvRes.text();
      expect(listEnvText).toContain("OPENAI_API_KEY");
      expect(listEnvText).toContain("sha256:");
      expect(listEnvText).not.toContain(testSecretValue);

      await page.getByText("sha256:").first().waitFor({ state: "visible" });
      expect(await page.content()).not.toContain(testSecretValue);

      // Toggle Deploy Gate to Proper -> verify header action bar remains 100% identical!
      await page.getByTestId("gate-option-proper").click();
      await page.getByText("Deploy gate switched to Proper.").waitFor({ state: "visible" });
      const properBarText = (await page.getByTestId("app-action-bar").textContent()) ?? "";
      expect(properBarText).toBe(fastBarText);

      // Switch back to Overview and confirm app turned live (no error card!)
      await page.getByTestId("tab-overview").click();
      await page.getByText("live").first().waitFor({ state: "visible" });
      expect(await page.getByTestId("error-card").count()).toBe(0);

      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it("3. People, Access & Security Tab, and Pre-Public Gate E2E", async () => {
    if (!browser || !dbHandle || !clock) {
      throw new Error("Server or browser not initialized");
    }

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
        if (msg.text().includes("status of 412")) {
          return;
        }
        consoleErrors.push(msg.text());
      }
    });
    page.on("pageerror", (err) => pageErrors.push(err.message));

    try {
      // 1. Create `family` group in People (`/groups`)
      await page.goto(`${baseUrl}/groups`);
      await page.getByTestId("new-group-button").click();
      await page.getByTestId("group-name-input").fill("Family");
      await page.getByTestId("group-slug-input").fill("family");
      await page.getByTestId("group-email-input").fill("alice@example.com");
      await page.getByTestId("group-add-email").click();
      await page.getByTestId("group-save-button").click();
      await page.getByTestId("group-card-family").waitFor({ state: "visible" });

      // 2. Open Access & Security tab on pixel-arcade and bind `family`
      await page.goto(`${baseUrl}/apps/pixel-arcade`);
      await page.getByTestId("tab-access").click();
      await page.getByTestId("visibility-gated").click();
      await page.getByText("Visibility updated to gated.").waitFor({ state: "visible" });
      await page.getByTestId("group-toggle-family").click();
      await page.getByText("People sharing groups updated.").waitFor({ state: "visible" });

      // 3. Attempt switching to Public while open `high` finding exists -> blocked by Pre-Public Gate!
      await page.getByTestId("visibility-public").click();
      const gateModal = page.getByTestId("pre-public-gate-modal");
      await gateModal.waitFor({ state: "visible" });
      expect((await gateModal.textContent()) ?? "").toContain("Unvalidated open redirect");

      // Dismiss modal to review findings right on the Access & Security tab & suppress finding
      await page.getByTestId("gate-jump-security").click();
      await page.getByTestId(`suppress-finding-${findingId}`).click();
      await page
        .getByTestId("suppress-reason-input")
        .fill("Mitigated at edge proxy; allowlist enforced.");
      await page.getByTestId("confirm-suppress-button").click();
      await page.getByText("Finding suppressed with audit reason.").waitFor({ state: "visible" });

      // Mark latest run passed and flip to Public -> succeeds!
      dbHandle.sqlite.query("UPDATE pentest_runs SET status = ? WHERE id = ?").run("passed", runId);
      await page.getByTestId("visibility-public").click();
      await page.getByText("Visibility updated to public.").waitFor({ state: "visible" });

      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it("4. SQLite Backups / Time Machine in Settings Tab E2E", async () => {
    if (!browser) {
      throw new Error("Browser not initialized");
    }

    const createRes = await fetch(`${baseUrl}/api/apps`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        source: "starter",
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
      await page.getByTestId("tab-settings").click();
      await page.getByTestId("sqlite-backups-section").waitFor({ state: "visible" });

      await page.getByTestId("take-snapshot-button").click();
      await page.getByText("SQLite snapshot created and verified.").waitFor({ state: "visible" });
      await page.getByText("quick_check OK").first().waitFor({ state: "visible" });

      const mutatedDb = new Database(sqlitePath);
      mutatedDb.exec("DELETE FROM notes; INSERT INTO notes (body) VALUES ('corrupted-v2');");
      mutatedDb.close();

      await page.locator("[data-testid^='restore-backup-']").first().click();
      await page.getByTestId("confirm-restore-button").click();
      await page.getByText(/Restored SQLite backup/).waitFor({ state: "visible" });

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

  it("5. Feedback, 3-Section Settings (/doctor redirect -> #health), and Mobile Viewport (390×844) E2E", async () => {
    if (!browser) {
      throw new Error("Browser not initialized");
    }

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
      // Legacy /doctor redirects cleanly to /settings#health with all 3 Settings sections visible
      await desktopPage.goto(`${baseUrl}/doctor`);
      await desktopPage.waitForURL(/\/settings#health/);
      await desktopPage.getByTestId("settings-section-connections").waitFor({ state: "visible" });
      await desktopPage.getByTestId("settings-section-scanner").waitFor({ state: "visible" });
      await desktopPage.getByTestId("settings-section-ops").waitFor({ state: "visible" });
      const checksGrid = desktopPage.getByTestId("health-checks-grid");
      await checksGrid.waitFor({ state: "visible" });
      const healthText = (await checksGrid.textContent()) ?? "";
      expect(healthText).toContain("docker");
      expect(healthText).toContain("caddy");
      expect(healthText).toContain("vault");

      // Update Agent Issue Label in Settings and verify persistence
      const labelInput = desktopPage.getByTestId("settings-agent-issue-label");
      await labelInput.waitFor({ state: "visible" });
      expect(await labelInput.inputValue()).toBe("agent");
      await labelInput.fill("ai-worker");
      await desktopPage.getByTestId("save-settings-button").click();
      await desktopPage.getByText("Settings saved.").waitFor({ state: "visible" });

      // Enable feedback on existing-tool and submit a public widget item
      if (dbHandle) {
        dbHandle.sqlite.query("UPDATE apps SET app_yaml_json = ? WHERE slug = ?").run(
          JSON.stringify({
            schema: 1,
            name: "existing-tool",
            feedback: true,
            runtime: { port: 3000, healthcheck: "/healthz", db: "none", memory: "256m" },
            env: { required: [], optional: [] },
            access: { default: "public", public_paths: [], protected_paths: [] },
            template: { id: "app", archetype: "tool" },
          }),
          "existing-tool",
        );
      }
      const pubFbRes = await fetch(`${baseUrl}/public/feedback`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Dockyard-App-Host": "existing-tool.localhost",
        },
        body: JSON.stringify({
          title: "Public button contrast",
          body: "Increase contrast on dark mode footer.",
          pageUrl: "http://existing-tool.localhost/",
        }),
      });
      expect(pubFbRes.status).toBe(201);
      const pubFbBody = (await pubFbRes.json()) as { id: string };

      await desktopPage.goto(`${baseUrl}/feedback`);
      await desktopPage.getByText("Public button contrast").waitFor({ state: "visible" });

      // 1-click "Send to Agent" on the public item creates labeled GitHub Issue using configured "ai-worker"
      await desktopPage.getByTestId(`feedback-send-to-agent-${pubFbBody.id}`).click();
      await desktopPage
        .getByText("Sent to agent (label: ai-worker).")
        .waitFor({ state: "visible" });
      await desktopPage.getByText("Issue #1").waitFor({ state: "visible" });
      expect(createdGitHubIssues).toEqual([
        {
          owner: "milan",
          repo: "existing-tool",
          title: "Public button contrast",
          labels: ["public", "ai-worker"],
        },
      ]);

      // Create new feedback via modal showing configured label & Send to Agent checkbox
      await desktopPage.getByTestId("new-feedback-button").click();
      await desktopPage.getByTestId("feedback-app-select").selectOption("existing-tool");
      await desktopPage.getByTestId("feedback-title-input").fill("Polish high-score table");
      await desktopPage
        .getByTestId("feedback-body-input")
        .fill("Align score numbers in monospace on desktop and mobile.");
      await desktopPage.getByTestId("feedback-send-to-agent-checkbox").check();
      await desktopPage.getByTestId("feedback-submit-button").click();
      await desktopPage.getByText("Polish high-score table").waitFor({ state: "visible" });
      await desktopPage.getByText("Issue #2").waitFor({ state: "visible" });
      expect(createdGitHubIssues[1]).toEqual({
        owner: "milan",
        repo: "existing-tool",
        title: "Polish high-score table",
        labels: ["feedback", "ai-worker"],
      });

      // Verify CLI Auth page loads cleanly
      await desktopPage.goto(`${baseUrl}/cli-auth`);
      await desktopPage.getByText("Authorize Dockyard CLI").waitFor({ state: "visible" });

      expect(desktopErrs.pageErrors).toEqual([]);
      expect(desktopErrs.consoleErrors).toEqual([]);
    } finally {
      await desktopCtx.close();
    }

    // Mobile viewport (390x844) with 4-item bottom nav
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

      const mobileNav = mobilePage.locator('nav[aria-label="Mobile navigation"]');
      await mobileNav.waitFor({ state: "visible" });
      expect(await mobileNav.locator("a").count()).toBe(4);

      const hasOverflow = await mobilePage.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth + 2,
      );
      expect(hasOverflow).toBe(false);

      await mobileNav.getByText("People").click();
      await mobilePage.getByTestId("group-card-family").waitFor({ state: "visible" });

      await mobileNav.getByText("Feedback").click();
      await mobilePage.getByText("Polish high-score table").waitFor({ state: "visible" });

      await mobileNav.getByText("Settings").click();
      await mobilePage.getByTestId("health-checks-grid").waitFor({ state: "visible" });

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
