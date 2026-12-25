import { afterEach, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type OpenAI from "openai";
import { normalizeAccessMode, parseAppYaml } from "../src/app-yaml.ts";
import { buildCaddyfile, CaddyClient, formatPreviewLabel } from "../src/caddy.ts";
import { CloudflareClient } from "../src/cloudflare.ts";
import { Store } from "../src/db.ts";
import { deployApp, reconcileOnStartup, stopPreview } from "../src/deploy.ts";
import { DockerClient } from "../src/docker.ts";
import { GitHubClient, verifyWebhookSignature } from "../src/github.ts";
import { parseFindingsJson, runPentest } from "../src/pentest.ts";
import { generateToken, hashToken, SecretBox } from "../src/secrets.ts";
import { createServer } from "../src/server.ts";

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dockyard-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("SecretBox", () => {
  test("encrypts/decrypts and detects tampering", () => {
    const dir = makeTmpDir();
    const box = new SecretBox(dir);
    const enc = box.encrypt("super-secret-value");
    expect(enc).not.toContain("super-secret-value");
    expect(box.decrypt(enc)).toBe("super-secret-value");

    // Re-loading from persisted master.key decrypts the same blob.
    const reloaded = new SecretBox(dir);
    expect(reloaded.decrypt(enc)).toBe("super-secret-value");

    // Tampered ciphertext fails authentication.
    const parts = enc.split(":");
    const tampered = `${parts[0]}:${parts[1]}:${parts[2]}:AAAA`;
    expect(() => reloaded.decrypt(tampered)).toThrow();
  });
});

describe("app.yaml parser", () => {
  test("parses valid schema 1 and normalizes gated -> allowlist", () => {
    const parsed = parseAppYaml(`
schema: 1
name: my-notes
runtime:
  port: 3000
  healthcheck: /healthz
  db: sqlite
  memory: 256m
access:
  default: gated
feedback: true
`);
    expect(parsed.name).toBe("my-notes");
    expect(parsed.runtime.db).toBe("sqlite");
    expect(normalizeAccessMode(parsed.access.default)).toBe("allowlist");
  });

  test("rejects reserved Dockyard slugs", () => {
    expect(() =>
      parseAppYaml(`
schema: 1
name: hq
`),
    ).toThrow();
  });
});

describe("Caddyfile generator", () => {
  test("generates anti-spoof headers, robots tag on private apps, and feedback route", () => {
    const store = new Store(":memory:");
    store.saveConfig({ mode: "live", domain: "example.dev", ownerEmail: "me@example.dev" });
    const privApp = store.upsertApp({
      slug: "notes",
      repo: "me/notes",
      branch: "main",
      port: 3000,
      healthcheck: "/healthz",
      dbMode: "sqlite",
      memory: "512m",
      accessMode: "private",
      allowlistEmails: [],
      feedbackEnabled: true,
      activeSha: "abcdef123456",
      activeContainer: "dockyard-notes-abcdef12",
      status: "running",
      cfAccessAppId: null,
      envEnc: {},
    });
    const pubApp = store.upsertApp({
      ...privApp,
      slug: "blog",
      accessMode: "public",
      activeContainer: "dockyard-blog-abcdef12",
      feedbackEnabled: false,
    });

    const caddyfile = buildCaddyfile({
      config: store.getConfig(),
      apps: [privApp, pubApp],
      previews: [],
      dockyardUpstream: "dockyard:3000",
    });

    expect(caddyfile).toContain("http://hq.example.dev:8080");
    expect(caddyfile).toContain("http://notes.example.dev:8080");
    expect(caddyfile).toContain("handle /__dockyard/*");
    expect(caddyfile).toContain('X-Robots-Tag "noindex, nofollow"');
    expect(caddyfile).toContain("header_up -X-Dockyard-User-Email");
    expect(caddyfile).toContain("http://blog.example.dev:8080");
    // Public blog block should not emit /__dockyard/* since feedbackEnabled=false
    const blogSection = caddyfile.split("http://blog.example.dev:8080")[1] ?? "";
    expect(blogSection).not.toContain("X-Robots-Tag");
    expect(blogSection).not.toContain("/__dockyard/*");
    expect(blogSection).toContain("header_up -Cf-Access-Authenticated-User-Email");
    store.close();
  });

  test("deduplicates preview host blocks and keeps DNS preview labels <= 63 chars", () => {
    const longRef = "feature/very-long-branch-name-that-exceeds-dns-label-limits-easily-2026";
    const labelA = formatPreviewLabel("my-long-application-slug", `${longRef}-a`);
    const labelB = formatPreviewLabel("my-long-application-slug", `${longRef}-b`);
    expect(labelA.length).toBeLessThanOrEqual(63);
    expect(labelB.length).toBeLessThanOrEqual(63);
    expect(labelA).not.toBe(labelB);
    expect(labelA).toMatch(/^[a-z0-9][a-z0-9-]*[a-z0-9]$/);

    const store = new Store(":memory:");
    store.saveConfig({ mode: "live", domain: "example.dev", ownerEmail: "me@example.dev" });
    const app = store.upsertApp({
      slug: "notes",
      repo: "me/notes",
      branch: "main",
      port: 3000,
      healthcheck: "/healthz",
      dbMode: "none",
      memory: "512m",
      accessMode: "private",
      allowlistEmails: [],
      feedbackEnabled: true,
      activeSha: "abcdef123456",
      activeContainer: "dockyard-notes-abcdef12",
      status: "running",
      cfAccessAppId: null,
      envEnc: {},
    });
    const dupPreview1 = {
      id: "p1",
      slug: "notes",
      kind: "preview" as const,
      ref: "feat/ui",
      sha: "11111111",
      status: "running" as const,
      containerName: "dockyard-preview-feat-ui--notes",
      url: "https://feat-ui--notes.example.dev",
      log: "",
      createdAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
    };
    const dupPreview2 = { ...dupPreview1, id: "p2", sha: "22222222" };
    const caddyfile = buildCaddyfile({
      config: store.getConfig(),
      apps: [app],
      previews: [dupPreview1, dupPreview2],
      dockyardUpstream: "dockyard:3000",
    });
    const matches = caddyfile.match(/http:\/\/feat-ui-[a-f0-9]+--notes\.example\.dev:8080/g) ?? [];
    expect(matches).toHaveLength(1);
    store.close();
  });
});

describe("CloudflareClient Access policies", () => {
  test("reuses existing app by domain and uses bypass policy for public apps", async () => {
    const requests: Array<{ method: string; url: string; body?: unknown }> = [];
    const cf = new CloudflareClient((async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ method, url, body });

      if (method === "GET" && url.endsWith("/access/apps")) {
        return new Response(
          JSON.stringify({
            success: true,
            result: [{ id: "app-existing", domain: "blog.example.dev" }],
          }),
        );
      }
      if (method === "PUT" && url.includes("/access/apps/app-existing")) {
        return new Response(
          JSON.stringify({ success: true, result: { id: "app-existing", aud: "aud-blog" } }),
        );
      }
      if (method === "GET" && url.endsWith("/policies")) {
        return new Response(JSON.stringify({ success: true, result: [] }));
      }
      return new Response(JSON.stringify({ success: true, result: { id: "pol-1" } }));
    }) as typeof fetch);

    const res = await cf.syncAccessApp(
      { token: "cf-tok", accountId: "acc1", zoneId: "z1", domain: "example.dev" },
      {
        name: "Dockyard: blog",
        hostname: "blog.example.dev",
        mode: "public",
        ownerEmail: "me@example.dev",
        allowlistEmails: [],
        existingAppId: null,
      },
    );

    expect(res).toEqual({ appId: "app-existing", aud: "aud-blog" });
    const policyReq = requests.find((r) => r.method === "POST" && r.url.endsWith("/policies"));
    expect(policyReq?.body).toEqual({
      name: "Dockyard Public Bypass",
      decision: "bypass",
      precedence: 1,
      include: [{ everyone: {} }],
    });
  });
});

describe("Startup reconciliation, isolation, rollback, and preview cleanup", () => {
  test("reconcileOnStartup recovers interrupted runs, reconnects Caddy networks, preserves running cloudflared, and retries Caddy", async () => {
    const dir = makeTmpDir();
    const store = new Store(":memory:");
    const secrets = new SecretBox(dir);
    store.saveConfig({
      mode: "live",
      domain: "example.dev",
      ownerEmail: "me@example.dev",
      cfTunnelTokenEnc: secrets.encrypt("tunnel-tok-123"),
    });
    store.upsertApp({
      slug: "notes",
      repo: "me/notes",
      branch: "main",
      port: 3000,
      healthcheck: "/healthz",
      dbMode: "sqlite",
      memory: "512m",
      accessMode: "private",
      allowlistEmails: [],
      feedbackEnabled: true,
      activeSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      activeContainer: "dockyard-notes-aaaaaaaa",
      status: "building",
      cfAccessAppId: null,
      envEnc: {},
    });
    store.insertDeploy({
      id: "stale-build",
      slug: "notes",
      kind: "prod",
      ref: "main",
      sha: "head",
      status: "building",
      containerName: null,
      url: null,
      log: "",
      createdAt: new Date().toISOString(),
      finishedAt: null,
    });

    const calls: string[][] = [];
    const docker = new DockerClient(async (args) => {
      calls.push(args);
      if (args[0] === "inspect" && args[3] === "dockyard-cloudflared") {
        return { exitCode: 0, stdout: "true\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    });

    let caddyAttempts = 0;
    const caddy = new CaddyClient("/nonexistent.sock");
    caddy.apply = async () => {
      caddyAttempts++;
      if (caddyAttempts === 1) throw new Error("socket not ready");
    };

    const res = await reconcileOnStartup(
      {
        store,
        secrets,
        docker,
        caddy,
        cloudflare: new CloudflareClient(),
        caddyContainer: "dockyard-caddy",
        dockyardUpstream: "dockyard:3000",
        controlNetwork: "dockyard_control",
        dataVolumePrefix: "dockyard",
      },
      { caddyRetries: 3, retryDelayMs: 5 },
    );

    expect(res.interrupted.deploys).toBe(1);
    expect(res.networksConnected).toBe(1);
    expect(res.caddySynced).toBe(true);
    expect(caddyAttempts).toBe(2);
    expect(store.getApp("notes")?.status).toBe("running");
    expect(store.getDeploy("stale-build")?.status).toBe("failed");
    // Must NOT kill already-running dockyard-cloudflared on restart.
    expect(calls.some((c) => c[0] === "rm" && c.includes("dockyard-cloudflared"))).toBe(false);
    expect(
      calls.some(
        (c) =>
          c[0] === "network" &&
          c[1] === "connect" &&
          c[2] === "dockyard-app-notes" &&
          c[3] === "dockyard-caddy",
      ),
    ).toBe(true);
    store.close();
  });

  test("rollback reuses existing image by SHA, isolates container from control network, and probes via Caddy", async () => {
    const dir = makeTmpDir();
    const store = new Store(":memory:");
    const secrets = new SecretBox(dir);
    store.saveConfig({ mode: "local", domain: "localhost", ownerEmail: "local@localhost" });
    const prevSha = "1111111111111111111111111111111111111111";
    const curSha = "2222222222222222222222222222222222222222";
    store.upsertApp({
      slug: "notes",
      repo: "me/notes",
      branch: "main",
      port: 3000,
      healthcheck: "/healthz",
      dbMode: "sqlite",
      memory: "512m",
      accessMode: "private",
      allowlistEmails: [],
      feedbackEnabled: true,
      activeSha: curSha,
      activeContainer: "dockyard-notes-22222222",
      status: "running",
      cfAccessAppId: null,
      envEnc: {},
    });
    store.insertDeploy({
      id: "dep-1",
      slug: "notes",
      kind: "prod",
      ref: "main",
      sha: prevSha,
      status: "stopped",
      containerName: "dockyard-notes-11111111",
      url: "http://notes.localhost:8080",
      log: "",
      createdAt: "2026-01-01T00:00:00.000Z",
      finishedAt: "2026-01-01T00:01:00.000Z",
    });
    store.insertDeploy({
      id: "dep-2",
      slug: "notes",
      kind: "prod",
      ref: "main",
      sha: curSha,
      status: "running",
      containerName: "dockyard-notes-22222222",
      url: "http://notes.localhost:8080",
      log: "",
      createdAt: "2026-01-02T00:00:00.000Z",
      finishedAt: "2026-01-02T00:01:00.000Z",
    });

    store.stage(
      "dep-1",
      "previous",
      {
        port: 3000,
        healthcheck: "/healthz",
        memory: "512m",
        dbMode: "sqlite",
        feedbackEnabled: true,
        required: [],
      },
      "dockyard/notes:11111111",
    );
    const calls: string[][] = [];
    const docker = new DockerClient(async (args) => {
      calls.push(args);
      return {
        exitCode: 0,
        stdout: args[0] === "image" ? "bun" : JSON.stringify({ ok: true, sha: prevSha }),
        stderr: "",
      };
    });
    const caddy = new CaddyClient("/nonexistent.sock");
    caddy.apply = async () => {};

    const rolled = await deployApp(
      {
        store,
        secrets,
        docker,
        caddy,
        cloudflare: new CloudflareClient(),
        caddyContainer: "dockyard-caddy",
        dockyardUpstream: "dockyard:3000",
        controlNetwork: "dockyard_control",
        dataVolumePrefix: "dockyard",
      },
      { slug: "notes", kind: "prod", ref: prevSha, sha: prevSha, useExistingImage: true },
    );

    expect(rolled.status).toBe("running");
    expect(rolled.sha).toBe(prevSha);
    expect(store.getDeploy("dep-2")?.status).toBe("stopped");
    expect(store.getApp("notes")?.activeSha).toBe(prevSha);
    // Reused local image directly without running docker build.
    expect(calls.some((c) => c[0] === "image" && c[1] === "inspect")).toBe(true);
    expect(calls.some((c) => c[0] === "build")).toBe(false);
    // Container is NOT attached to dockyard_control (strict per-app network isolation).
    expect(
      calls.some(
        (c) =>
          c[0] === "network" &&
          c[1] === "connect" &&
          c[2] === "dockyard_control" &&
          c[3] === rolled.containerName,
      ),
    ).toBe(false);
    // Health probed via Caddy container wget.
    expect(
      calls.some(
        (c) =>
          c[0] === "exec" &&
          c[1] === "dockyard-caddy" &&
          c[2] === "wget" &&
          c.includes(`http://${rolled.containerName}:3000/healthz`),
      ),
    ).toBe(true);

    // stopPreview cleans up active preview containers on PR close.
    store.insertDeploy({
      id: "prev-1",
      slug: "notes",
      kind: "preview",
      ref: "feat/demo",
      sha: curSha,
      status: "running",
      containerName: "dockyard-preview-feat-demo--notes",
      url: "http://feat-demo--notes.localhost:8080",
      log: "",
      createdAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
    });
    const stoppedCount = await stopPreview(
      {
        store,
        secrets,
        docker,
        caddy,
        cloudflare: new CloudflareClient(),
        caddyContainer: "dockyard-caddy",
        dockyardUpstream: "dockyard:3000",
        controlNetwork: "dockyard_control",
        dataVolumePrefix: "dockyard",
      },
      "notes",
      "feat/demo",
    );
    expect(stoppedCount).toBe(1);
    expect(store.getDeploy("prev-1")?.status).toBe("stopped");
    expect(
      calls.some((c) => c[0] === "rm" && c.includes("dockyard-preview-feat-demo--notes")),
    ).toBe(true);
    store.close();
  });
});

describe("GitHub webhook signature", () => {
  test("verifies valid HMAC-SHA256 and rejects invalid signatures", () => {
    const body = JSON.stringify({ ref: "refs/heads/main" });
    const secret = "test-secret";
    const sig = `sha256=${crypto.createHmac("sha256", secret).update(body).digest("hex")}`;
    expect(verifyWebhookSignature(body, sig, secret)).toBe(true);
    expect(verifyWebhookSignature(`${body} `, sig, secret)).toBe(false);
    expect(verifyWebhookSignature(body, "sha256=deadbeef", secret)).toBe(false);
    expect(verifyWebhookSignature(body, undefined, secret)).toBe(false);
  });
});

describe("Isolated Kali + OpenAI pentest", () => {
  test("runs on --internal network with dummy env stubs, executes tool call, parses findings, and cleans up", async () => {
    const dir = makeTmpDir();
    const store = new Store(":memory:");
    const secrets = new SecretBox(dir);

    store.saveConfig({
      mode: "local",
      domain: "localhost",
      ownerEmail: "me@example.dev",
      pentestBaseUrl: "http://localhost:11434/v1",
      pentestModel: "qwen4-uncensored",
      pentestImage: "dockyard-scanner:test",
    });
    store.upsertApp({
      slug: "shop",
      repo: "me/shop",
      branch: "main",
      port: 3000,
      healthcheck: "/healthz",
      dbMode: "sqlite",
      memory: "512m",
      accessMode: "public",
      allowlistEmails: [],
      feedbackEnabled: true,
      activeSha: "1234567890ab",
      activeContainer: "dockyard-shop-12345678",
      status: "running",
      cfAccessAppId: null,
      envEnc: { REAL_PROD_KEY: secrets.encrypt("LIVE_SECRET_NEVER_LEAK") },
    });

    const calls: string[][] = [];
    const docker = new DockerClient(async (args) => {
      calls.push(args);
      if (args[0] === "network" && args[1] === "inspect") {
        return { exitCode: 1, stdout: "", stderr: "not found" };
      }
      if (args[0] === "exec") {
        return { exitCode: 0, stdout: "HTTP/1.1 200 OK\nX-Debug: exposed", stderr: "" };
      }
      return { exitCode: 0, stdout: "ok", stderr: "" };
    });

    let llmTurn = 0;
    const fakeOpenAI = {
      chat: {
        completions: {
          create: async () => {
            llmTurn++;
            if (llmTurn === 1) {
              return {
                choices: [
                  {
                    message: {
                      role: "assistant",
                      content: null,
                      tool_calls: [
                        {
                          id: "call_1",
                          type: "function",
                          function: {
                            name: "run_shell",
                            arguments: JSON.stringify({ command: "curl -i http://target:3000" }),
                          },
                        },
                      ],
                    },
                  },
                ],
              };
            }
            return {
              choices: [
                {
                  message: {
                    role: "assistant",
                    content: JSON.stringify({
                      findings: [
                        {
                          severity: "high",
                          title: "Debug header exposed",
                          summary: "Target leaks X-Debug header.",
                          repro: "curl -i http://target:3000",
                          fix: "Remove X-Debug header in production.",
                        },
                      ],
                    }),
                  },
                },
              ],
            };
          },
        },
      },
    } as unknown as OpenAI;

    const scan = await runPentest(
      { store, secrets, docker, createOpenAI: () => fakeOpenAI },
      "shop",
    );

    expect(scan.status).toBe("findings");
    expect(scan.findings).toHaveLength(1);
    expect(scan.findings[0]?.title).toBe("Debug header exposed");

    // Verify zero-egress --internal network created and cleaned up.
    expect(
      calls.some((c) => c[0] === "network" && c[1] === "create" && c.includes("--internal")),
    ).toBe(true);
    expect(calls.some((c) => c[0] === "network" && c[1] === "rm")).toBe(true);
    // Verify ephemeral pentest containers use --restart no so they never resurrect on reboot.
    const runCalls = calls.filter((c) => c[0] === "run");
    expect(runCalls.length).toBe(2);
    for (const rc of runCalls) {
      const idx = rc.indexOf("--restart");
      expect(rc[idx + 1]).toBe("no");
    }

    // Verify real production secret was NEVER passed to throwaway container.
    const serialized = JSON.stringify(calls);
    expect(serialized).not.toContain("LIVE_SECRET_NEVER_LEAK");
    expect(serialized).toContain("REAL_PROD_KEY");
    store.close();
  });

  test("parseFindingsJson handles markdown fenced JSON cleanly", () => {
    const out = parseFindingsJson(
      'Done.\n```json\n{"findings":[{"severity":"medium","title":"Missing CSP","summary":"No CSP","repro":"curl -I /","fix":"Add CSP"}]}\n```',
    );
    expect(out).toHaveLength(1);
    expect(out[0]?.severity).toBe("medium");
  });
});

describe("Server API & security boundaries", () => {
  test("enforces fail-closed auth in live mode, supports bearer token, and keeps secrets write-only", async () => {
    const dir = makeTmpDir();
    const store = new Store(":memory:");
    const secrets = new SecretBox(dir);
    const token = generateToken("dy");
    store.saveConfig({
      mode: "live",
      domain: "example.dev",
      ownerEmail: "owner@example.dev",
      apiTokenHash: hashToken(token),
      cfTeamDomain: "team.cloudflareaccess.com",
      cfHqAud: "aud-123",
      githubTokenEnc: secrets.encrypt("ghp_fake_token"),
      githubWebhookSecretEnc: secrets.encrypt("whsec_test"),
    });

    const createdIssues: Array<{ repo: string; title: string; labels: string[] }> = [];
    const github = new GitHubClient();
    github.createIssue = async (_t, opts) => {
      createdIssues.push({ repo: opts.repo, title: opts.title, labels: opts.labels });
      return { number: 42, url: "https://github.com/me/demo/issues/42" };
    };

    const server = createServer({
      store,
      secrets,
      docker: new DockerClient(async () => ({ exitCode: 0, stdout: "", stderr: "" })),
      caddy: new CaddyClient("/nonexistent.sock"),
      cloudflare: new CloudflareClient(),
      github,
      webDistDir: dir,
      commitSha: "abc1234",
      caddyContainer: "dockyard-caddy",
      dockyardUpstream: "dockyard:3000",
      controlNetwork: "dockyard_control",
      dataVolumePrefix: "dockyard",
    });

    // Public healthz & feedback widget work without auth.
    const hz = await server.request("/healthz");
    expect(hz.status).toBe(200);
    expect(await hz.json()).toEqual({ ok: true, sha: "abc1234" });

    const widget = await server.request("/__dockyard/feedback.js");
    expect(widget.status).toBe(200);
    expect(await widget.text()).toContain("window.dockyardFeedback");

    // Live mode rejects unauthenticated HQ API calls (fail-closed).
    const unauth = await server.request("/api/status");
    expect(unauth.status).toBe(401);

    // Bearer token succeeds.
    const authHeaders = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const authed = await server.request("/api/status", { headers: authHeaders });
    expect(authed.status).toBe(200);

    // Create app & set write-only secret.
    const createRes = await server.request("/api/apps", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ slug: "demo", repo: "me/demo" }),
    });
    expect(createRes.status).toBe(201);

    const envRes = await server.request("/api/apps/demo/env", {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({ set: { DB_PASS: "s3cr3t-value" }, unset: [] }),
    });
    expect(envRes.status).toBe(202);
    const job = ((await envRes.json()) as { job: string }).job;
    await Bun.sleep(5);
    const envJson = await (
      await server.request(`/api/jobs/${job}`, { headers: authHeaders })
    ).text();
    expect(envJson).toContain("DB_PASS");
    expect(envJson).not.toContain("s3cr3t-value");

    // Feedback in live mode ignores spoofed Cf-Access-Authenticated-User-Email without a valid JWT.
    const demo = store.getApp("demo");
    if (!demo) throw new Error("Missing app");
    store.upsertApp({ ...demo, accessMode: "public" });
    const fbRes = await server.request("/__dockyard/feedback", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Host: "demo.example.dev",
        "X-Dockyard-App-Slug": "demo",
        "Cf-Access-Authenticated-User-Email": "owner@example.dev",
      },
      body: JSON.stringify({ title: "Spoof attempt", body: "Cannot trigger build", mode: "build" }),
    });
    expect(fbRes.status).toBe(201);
    expect(createdIssues[0]?.labels).toEqual(["feedback"]);

    // Global error handler returns JSON { error } instead of plain text 500.
    const ptErr = await server.request("/api/apps/demo/pentest", {
      method: "POST",
      headers: authHeaders,
    });
    expect(ptErr.status).toBe(409);
    const ptBody = (await ptErr.json()) as { error?: string };
    expect(ptBody.error).toContain("no deployed image");

    // Webhook secret rotation works via PUT /api/settings.
    const rot = await server.request("/api/settings", {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({ rotateWebhookSecret: true }),
    });
    expect(rot.status).toBe(200);
    const rotJson = (await rot.json()) as { webhookSecret?: string };
    expect(rotJson.webhookSecret).toMatch(/^whsec_/);

    // Webhook rejects unsigned payloads.
    const badWh = await server.request("/api/webhooks/github", {
      method: "POST",
      body: "{}",
    });
    expect(badWh.status).toBe(401);

    store.close();
  });
});
