import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";
import { CaddyClient } from "../src/caddy.ts";
import { waitForJob } from "../src/client-job.ts";
import { CloudflareClient } from "../src/cloudflare.ts";
import { Store } from "../src/db.ts";
import { DockerClient } from "../src/docker.ts";
import { GitHubClient } from "../src/github.ts";
import { SecretBox } from "../src/secrets.ts";
import { createServer } from "../src/server.ts";

const ARTIFACT_DIR = path.resolve("e2e-artifacts");
let tmpDir = "";
let store: Store;
let baseUrl = "";
let stopServer: (() => void) | undefined;

beforeAll(() => {
  fs.mkdirSync(ARTIFACT_DIR, { recursive: true });
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dockyard-e2e-"));
  store = new Store(path.join(tmpDir, "dockyard.db"));
  const secrets = new SecretBox(path.join(tmpDir, "keys"));

  const proxy = new CaddyClient();
  proxy.apply = async () => {};
  const app = createServer({
    store,
    secrets,
    docker: new DockerClient(async () => ({
      exitCode: 0,
      stdout: "app listening on :3000",
      stderr: "",
    })),
    caddy: proxy,
    cloudflare: new CloudflareClient(),
    github: new GitHubClient(),
    webDistDir: path.resolve("dist/web"),
    commitSha: "e2e-sha",
    caddyContainer: "dockyard-caddy",
    dockyardUpstream: "dockyard:3000",
    controlNetwork: "dockyard_control",
    dataVolumePrefix: "dockyard",
  });

  const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: app.fetch });
  baseUrl = `http://127.0.0.1:${srv.port}`;
  stopServer = () => srv.stop(true);
});

afterAll(() => {
  stopServer?.();
  store?.close();
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("Dockyard HQ dual-viewport E2E", () => {
  test("renders setup -> board -> app detail -> settings cleanly on Desktop (1440x900) and Mobile (390x844)", async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      // Desktop flow
      const deskCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await deskCtx.newPage();
      const errors: string[] = [];
      page.on("console", (msg) => {
        if (msg.type() === "error") errors.push(`console: ${msg.text()}`);
      });
      page.on("pageerror", (err) => errors.push(`pageerror: ${err.message}`));
      page.on("response", (res) => {
        if (res.status() >= 400 && !res.url().includes("/favicon")) {
          errors.push(`http ${res.status()}: ${res.url()}`);
        }
      });

      await page.goto(baseUrl, { waitUntil: "networkidle" });
      await page.getByText("Start your software factory").waitFor();
      await page.screenshot({ path: path.join(ARTIFACT_DIR, "desktop-setup.png"), fullPage: true });

      const deskOverflowSetup = await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      );
      expect(deskOverflowSetup).toBe(true);
      expect(await page.getByText("Local (*.localhost)").count()).toBe(0);
      await page.getByRole("button", { name: "Provision & Open HQ" }).waitFor();

      // Opt into local mode for this automated UI fixture, then reload into HQ Board.
      const prevAllow = process.env.DOCKYARD_ALLOW_LOCAL_MODE;
      process.env.DOCKYARD_ALLOW_LOCAL_MODE = "true";
      try {
        const res = await fetch(`${baseUrl}/api/setup`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ mode: "local" }),
        });
        expect(res.status).toBe(202);
        const { job } = (await res.json()) as { job: string };
        await waitForJob(job, "/api/setup", async (u) => {
          const r = await fetch(`${baseUrl}${u}`);
          return (await r.json()) as { state: string; error?: string; value?: unknown };
        });
      } finally {
        if (prevAllow === undefined) delete process.env.DOCKYARD_ALLOW_LOCAL_MODE;
        else process.env.DOCKYARD_ALLOW_LOCAL_MODE = prevAllow;
      }

      await page.reload({ waitUntil: "networkidle" });
      await page.getByText("Factory Board").waitFor();

      expect(
        await page.evaluate(
          () => document.doctype?.name === "html" && document.styleSheets.length > 0,
        ),
      ).toBe(true);
      // Add an app via modal
      await page.getByRole("button", { name: "+ Add App" }).click();
      await page.getByPlaceholder("owner/my-app").fill("milankablar/my-game");
      await page.getByPlaceholder("my-app", { exact: true }).fill("my-game");
      await page.getByRole("button", { name: "Add App", exact: true }).click();
      await page.getByText("milankablar/my-game").waitFor();
      await page.screenshot({ path: path.join(ARTIFACT_DIR, "desktop-board.png"), fullPage: true });

      // Open app detail & verify Access + Secrets + Pentest tabs
      await page.getByRole("button", { name: "Manage" }).click();
      await page.getByText("Send Feedback / Trigger Agent").waitFor();
      await page.screenshot({ path: path.join(ARTIFACT_DIR, "desktop-app.png"), fullPage: true });

      await page.getByRole("button", { name: "Access", exact: true }).click();
      await page.getByRole("button", { name: "Allow-list" }).click();
      await page.getByPlaceholder("friend@example.com").fill("alice@example.com");
      await page.getByRole("button", { name: "Add", exact: true }).click();
      page.once("dialog", (dialog) => dialog.accept());
      await page.getByRole("button", { name: "Save Access Policy" }).click();
      await page.getByText("Access updated to Allow-list").waitFor();
      await page.screenshot({
        path: path.join(ARTIFACT_DIR, "desktop-access.png"),
        fullPage: true,
      });

      const deskOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      );
      expect(deskOverflow).toBe(true);
      await deskCtx.close();

      // Mobile viewport flow (390x844)
      const mobCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
      const mob = await mobCtx.newPage();
      mob.on("console", (msg) => {
        if (msg.type() === "error") errors.push(`mobile console: ${msg.text()}`);
      });
      mob.on("response", (res) => {
        if (res.status() >= 400) errors.push(`mobile HTTP ${res.status()} ${res.url()}`);
      });
      mob.on("pageerror", (err) => errors.push(`mobile pageerror: ${err.message}`));

      await mob.goto(baseUrl, { waitUntil: "networkidle" });
      await mob.getByText("Factory Board").waitFor();
      expect(
        await mob.evaluate(
          () => document.doctype?.name === "html" && document.styleSheets.length > 0,
        ),
      ).toBe(true);
      await mob.screenshot({ path: path.join(ARTIFACT_DIR, "mobile-board.png"), fullPage: true });
      const mobOverflowBoard = await mob.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      );
      expect(mobOverflowBoard).toBe(true);

      await mob.getByRole("button", { name: "Manage" }).click();
      await mob.getByText("Send Feedback / Trigger Agent").waitFor();
      await mob.screenshot({ path: path.join(ARTIFACT_DIR, "mobile-app.png"), fullPage: true });
      const mobOverflowApp = await mob.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      );
      expect(mobOverflowApp).toBe(true);

      await mob.getByRole("button", { name: "Settings" }).click();
      await mob.getByText("Pentest LLM (OpenAI-Compatible)").waitFor();
      await mob.getByText("Cloudflare Integration").waitFor();
      await mob.getByRole("button", { name: "Re-sync Tunnel & Access" }).waitFor();
      await mob.screenshot({
        path: path.join(ARTIFACT_DIR, "mobile-settings.png"),
        fullPage: true,
      });
      const mobOverflowSettings = await mob.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      );
      expect(mobOverflowSettings).toBe(true);

      await mob.getByRole("button", { name: "Apps", exact: true }).click();
      await mob.getByRole("button", { name: "Manage" }).click();
      await mob.getByRole("button", { name: "Access", exact: true }).click();
      mob.once("dialog", (d) => d.accept());
      await mob.getByRole("button", { name: "Delete App" }).click();
      await mob.getByText("No apps in your factory yet").waitFor();
      expect(errors).toEqual([]);
      await mobCtx.close();
    } finally {
      await browser.close();
    }
  });

  test("Live setup transitions cleanly to Handoff screen and reloads into Cloudflare Access gate", async () => {
    const liveDir = fs.mkdtempSync(path.join(os.tmpdir(), "dockyard-e2e-live-"));
    const liveStore = new Store(path.join(liveDir, "dockyard.db"));
    const liveSecrets = new SecretBox(path.join(liveDir, "keys"));

    const gh = new GitHubClient();
    gh.verifyToken = async () => ({ login: "milankablar" });

    const cf = new CloudflareClient();
    cf.resolveZone = async () => ({ accountId: "acc-1", zoneId: "zone-1" });
    cf.getTeamDomain = async () => "team.cloudflareaccess.com";
    cf.ensureTunnel = async () => ({ tunnelId: "tun-1", tunnelToken: "tun-tok-1" });
    cf.waitForTunnel = async () => {};
    const proxy = new CaddyClient();
    proxy.apply = async () => {};
    const syncedHostnames: string[] = [];
    cf.syncAccessApp = async (_ctx, opts) => {
      syncedHostnames.push(opts.hostname);
      return { appId: `app-${syncedHostnames.length}`, aud: `aud-${syncedHostnames.length}` };
    };

    const liveApp = createServer({
      store: liveStore,
      secrets: liveSecrets,
      docker: new DockerClient(async () => ({ exitCode: 0, stdout: "", stderr: "" })),
      caddy: proxy,
      cloudflare: cf,
      github: gh,
      webDistDir: path.resolve("dist/web"),
      commitSha: "e2e-live",
      caddyContainer: "dockyard-caddy",
      dockyardUpstream: "dockyard:3000",
      controlNetwork: "dockyard_control",
      dataVolumePrefix: "dockyard",
    });

    const liveSrv = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: liveApp.fetch });
    const liveUrl = `http://127.0.0.1:${liveSrv.port}`;
    const browser = await chromium.launch({ headless: true });

    try {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await ctx.newPage();
      const errors: string[] = [];
      page.on("pageerror", (err) => errors.push(`pageerror: ${err.message}`));

      await page.goto(liveUrl, { waitUntil: "networkidle" });
      const cfLink = await page
        .getByRole("link", { name: /Create scoped token/ })
        .getAttribute("href");
      expect(cfLink).toContain("dash.cloudflare.com/profile/api-tokens");
      expect(decodeURIComponent(cfLink ?? "")).toContain('"key":"access_acct","type":"read"');
      await page.getByPlaceholder("yourdomain.dev").fill("example.dev");
      await page.getByPlaceholder("you@example.com").fill("owner@example.dev");
      await page.getByPlaceholder("ghp_... or github_pat_...").fill("ghp_test_token_123456");
      await page.getByPlaceholder("Cloudflare bearer token").fill("cf_test_token_123456");
      await page.getByRole("button", { name: "Provision & Open HQ" }).click();

      // Must show Live Handoff screen with credentials & HQ link (NOT fail with 401).
      await page.getByText("Save credentials & open Live HQ").waitFor();
      await page.getByText("https://hq.example.dev/api/webhooks/github").waitFor();
      await page.screenshot({
        path: path.join(ARTIFACT_DIR, "desktop-live-handoff.png"),
        mask: [page.locator("text=/dy_[0-9a-f]{20}|whsec_[0-9a-f]{20}/")],
        fullPage: true,
      });

      // Verify both HQ and wildcard *.example.dev Access Apps were provisioned.
      expect(syncedHostnames).toEqual([
        "hq.example.dev",
        "*.example.dev",
        "hq.example.dev/api/webhooks/github",
      ]);

      // Reloading localhost now fails closed into the Auth Required screen (NOT Setup wizard).
      await page.reload({ waitUntil: "networkidle" });
      await page.getByText("Cloudflare Access Required").waitFor();
      await page.screenshot({
        path: path.join(ARTIFACT_DIR, "desktop-auth-gate.png"),
        fullPage: true,
      });

      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      );
      expect(overflow).toBe(true);
      expect(errors).toEqual([]);
      await ctx.close();
    } finally {
      await browser.close();
      liveSrv.stop(true);
      liveStore.close();
      fs.rmSync(liveDir, { recursive: true, force: true });
    }
  });
});
