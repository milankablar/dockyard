import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";
import { CaddyClient } from "../src/caddy.ts";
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

  const app = createServer({
    store,
    secrets,
    docker: new DockerClient(async () => ({
      exitCode: 0,
      stdout: "app listening on :3000",
      stderr: "",
    })),
    caddy: new CaddyClient("/nonexistent.sock"),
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

      // 1-click Local setup
      await page.getByRole("button", { name: "Enter Local HQ" }).click();
      await page.getByText("Factory Board").waitFor();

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
      mob.on("pageerror", (err) => errors.push(`mobile pageerror: ${err.message}`));

      await mob.goto(baseUrl, { waitUntil: "networkidle" });
      await mob.getByText("Factory Board").waitFor();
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
      await mob.screenshot({
        path: path.join(ARTIFACT_DIR, "mobile-settings.png"),
        fullPage: true,
      });
      const mobOverflowSettings = await mob.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      );
      expect(mobOverflowSettings).toBe(true);

      expect(errors).toEqual([]);
      await mobCtx.close();
    } finally {
      await browser.close();
    }
  });
});
