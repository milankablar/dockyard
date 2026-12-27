import { afterEach, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { generateKeyPair, SignJWT } from "jose";
import type OpenAI from "openai";
import { normalizeAccessMode, parseAppYaml } from "../src/app-yaml.ts";
import { appIdentity, verifyCfAccessJwt } from "../src/auth.ts";
import { buildCaddyfile, CaddyClient, formatPreviewLabel } from "../src/caddy.ts";
import { CloudflareClient } from "../src/cloudflare.ts";
import { Store } from "../src/db.ts";
import {
  deleteApp,
  deployApp,
  pruneUnusedImages,
  reconcileOnStartup,
  stopPreview,
  syncCloudflareAccessForApp,
} from "../src/deploy.ts";
import { DockerClient } from "../src/docker.ts";
import { FEEDBACK_WIDGET_JS } from "../src/feedback.ts";
import { GitHubClient, verifyWebhookSignature } from "../src/github.ts";
import { mergeFindings, parseFindingsJson, parseNucleiJsonl, runPentest } from "../src/pentest.ts";
import { generateToken, hashToken, SecretBox } from "../src/secrets.ts";
import { createServer, redactLogSecrets, resolveStaticFile } from "../src/server.ts";
import { syncGitHubApps } from "../src/sync.ts";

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

  test("retains http://hq.localhost:8080 in live mode and deduplicates localhost domain", () => {
    const store = new Store(":memory:");
    store.saveConfig({ mode: "live", domain: "example.dev", ownerEmail: "me@example.dev" });
    const liveCaddyfile = buildCaddyfile({
      config: store.getConfig(),
      apps: [],
      previews: [],
      dockyardUpstream: "dockyard:3000",
    });
    expect(liveCaddyfile).toContain(
      "http://hq.example.dev:8080, http://hq.localhost:8080, http://localhost:8080, http://127.0.0.1:8080 {",
    );

    store.saveConfig({ mode: "local", domain: "localhost", ownerEmail: "local@localhost" });
    const localCaddyfile = buildCaddyfile({
      config: store.getConfig(),
      apps: [],
      previews: [],
      dockyardUpstream: "dockyard:3000",
    });
    expect(localCaddyfile).toContain(
      "http://hq.localhost:8080, http://localhost:8080, http://127.0.0.1:8080 {",
    );
    expect(localCaddyfile.match(/http:\/\/hq\.localhost:8080/g)).toHaveLength(1);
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

    // Feedback in live mode ignores spoofed Cf-Access-Authenticated-User-Email without a valid JWT
    // and stores anonymous public feedback in SQLite instead of calling github.createIssue.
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
    const fbJson = (await fbRes.json()) as { queued?: boolean; id?: string };
    expect(fbJson.queued).toBe(true);
    expect(createdIssues).toHaveLength(0);
    expect(store.listPublicFeedback({ slug: "demo" })).toHaveLength(1);

    // Owner can list, promote, and dismiss public feedback via HQ API.
    const fbListRes = await server.request("/api/feedback?slug=demo", { headers: authHeaders });
    expect(fbListRes.status).toBe(200);
    const fbList = (await fbListRes.json()) as { items: Array<{ id: string }> };
    expect(fbList.items).toHaveLength(1);

    const promoteRes = await server.request(`/api/feedback/${fbJson.id}/promote`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ label: "build" }),
    });
    expect(promoteRes.status).toBe(200);
    expect(createdIssues[0]?.labels).toEqual(["feedback", "build"]);
    expect(store.listPublicFeedback({ slug: "demo" })).toHaveLength(0);

    const delFbRes = await server.request(`/api/feedback/${fbJson.id}`, {
      method: "DELETE",
      headers: authHeaders,
    });
    expect(delFbRes.status).toBe(200);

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

  test("log redaction skips short/literal values and redacts real secrets longest-first", () => {
    const raw =
      "ok=1 flag=true env=production dev=development short=abc12 token=secret_long_token_12345 sub=secret_long";
    const out = redactLogSecrets(raw, [
      "1",
      "true",
      "false",
      "production",
      "development",
      "abc12",
      "secret_long",
      "secret_long_token_12345",
    ]);
    expect(out).toContain("ok=1 flag=true env=production dev=development short=abc12");
    expect(out).toContain("token=[redacted]");
    expect(out).toContain("sub=[redacted]");
    expect(out).not.toContain("secret_long");
  });

  test("static file path prefix guard rejects sibling directory prefix traversal", () => {
    const base = makeTmpDir();
    const webDir = path.join(base, "web");
    const siblingDir = path.join(base, "web-secret");
    fs.mkdirSync(webDir, { recursive: true });
    fs.mkdirSync(siblingDir, { recursive: true });
    fs.writeFileSync(path.join(webDir, "index.html"), "<html>hq</html>");
    fs.writeFileSync(path.join(webDir, "app.js"), "console.log(1)");
    fs.writeFileSync(path.join(siblingDir, "leak.txt"), "TOP_SECRET");

    expect(resolveStaticFile(webDir, "/app.js")).toBe(path.join(webDir, "app.js"));
    expect(resolveStaticFile(webDir, "/../web-secret/leak.txt")).toBe(
      path.join(webDir, "index.html"),
    );
    expect(resolveStaticFile(webDir, "/../../etc/passwd")).toBe(path.join(webDir, "index.html"));
  });

  test("feedback widget uses closed Shadow DOM, checks meta, enforces 16KB/pageUrl/honeypot/rate limits", async () => {
    expect(FEEDBACK_WIDGET_JS).toContain('attachShadow({ mode: "closed" })');
    expect(FEEDBACK_WIDGET_JS).toContain("/__dockyard/feedback/meta");
    expect(FEEDBACK_WIDGET_JS).toContain('name="website"');

    const dir = makeTmpDir();
    const store = new Store(":memory:");
    const secrets = new SecretBox(dir);
    store.saveConfig({
      mode: "live",
      domain: "example.dev",
      ownerEmail: "owner@example.dev",
      githubTokenEnc: secrets.encrypt("ghp_tok"),
    });
    store.upsertApp({
      slug: "pub",
      repo: "me/pub",
      branch: "main",
      port: 3000,
      healthcheck: "/healthz",
      dbMode: "none",
      memory: "512m",
      accessMode: "public",
      allowlistEmails: [],
      feedbackEnabled: true,
      activeSha: "a".repeat(40),
      activeContainer: "c1",
      status: "running",
      cfAccessAppId: null,
      envEnc: {},
    });

    let ghCalls = 0;
    const github = new GitHubClient();
    github.createIssue = async () => {
      ghCalls++;
      return { number: 1, url: "https://github.com/me/pub/issues/1" };
    };
    const server = createServer({
      store,
      secrets,
      docker: new DockerClient(async () => ({ exitCode: 0, stdout: "", stderr: "" })),
      caddy: new CaddyClient("/nonexistent.sock"),
      cloudflare: new CloudflareClient(),
      github,
      webDistDir: dir,
      commitSha: "sha",
      caddyContainer: "dockyard-caddy",
      dockyardUpstream: "dockyard:3000",
      controlNetwork: "dockyard_control",
      dataVolumePrefix: "dockyard",
    });

    // Meta reports owner: false for anonymous public visitors.
    const metaAnon = await server.request("/__dockyard/feedback/meta", {
      headers: { Host: "pub.example.dev", "X-Dockyard-App-Slug": "pub" },
    });
    expect(await metaAnon.json()).toEqual({ owner: false });

    // Rejects >16KB body.
    const bigRes = await server.request("/__dockyard/feedback", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Host: "pub.example.dev",
        "X-Dockyard-App-Slug": "pub",
      },
      body: JSON.stringify({ title: "Big", body: "x".repeat(17_000) }),
    });
    expect(bigRes.status).toBe(413);

    // Rejects javascript: pageUrl.
    const badUrl = await server.request("/__dockyard/feedback", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Host: "pub.example.dev",
        "X-Dockyard-App-Slug": "pub",
      },
      body: JSON.stringify({ title: "XSS", pageUrl: "javascript:alert(1)" }),
    });
    expect(badUrl.status).toBe(400);

    // Silently drops non-empty honeypot with 200 and zero DB writes / GitHub calls.
    const bot = await server.request("/__dockyard/feedback", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Host: "pub.example.dev",
        "X-Dockyard-App-Slug": "pub",
      },
      body: JSON.stringify({ title: "Spam bot", website: "http://spam.invalid" }),
    });
    expect(bot.status).toBe(200);
    expect(store.listPublicFeedback({ slug: "pub" })).toHaveLength(0);
    expect(ghCalls).toBe(0);

    // Per-IP 5/15m limit enforced independently per IP.
    for (let i = 0; i < 5; i++) {
      const r = await server.request("/__dockyard/feedback", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Host: "pub.example.dev",
          "X-Dockyard-App-Slug": "pub",
          "CF-Connecting-IP": "1.2.3.4",
        },
        body: JSON.stringify({ title: `Note ${i}`, pageUrl: "https://pub.example.dev/home" }),
      });
      expect(r.status).toBe(201);
    }
    const sixthSameIp = await server.request("/__dockyard/feedback", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Host: "pub.example.dev",
        "X-Dockyard-App-Slug": "pub",
        "CF-Connecting-IP": "1.2.3.4",
      },
      body: JSON.stringify({ title: "Blocked 6th" }),
    });
    expect(sixthSameIp.status).toBe(429);

    // Different IP succeeds.
    const otherIp = await server.request("/__dockyard/feedback", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Host: "pub.example.dev",
        "X-Dockyard-App-Slug": "pub",
        "CF-Connecting-IP": "5.6.7.8",
      },
      body: JSON.stringify({ title: "From another IP" }),
    });
    expect(otherIp.status).toBe(201);
    expect(ghCalls).toBe(0);
    store.close();
  });

  test("SQLite backup endpoint streams tar and rejects non-sqlite apps", async () => {
    const dir = makeTmpDir();
    const store = new Store(":memory:");
    const secrets = new SecretBox(dir);
    store.saveConfig({ mode: "local", domain: "localhost", ownerEmail: "local@localhost" });
    store.upsertApp({
      slug: "dbapp",
      repo: "me/dbapp",
      branch: "main",
      port: 3000,
      healthcheck: "/healthz",
      dbMode: "sqlite",
      memory: "512m",
      accessMode: "private",
      allowlistEmails: [],
      feedbackEnabled: true,
      activeSha: "a".repeat(40),
      activeContainer: "c1",
      status: "running",
      cfAccessAppId: null,
      envEnc: {},
    });
    store.upsertApp({
      slug: "webonly",
      repo: "me/webonly",
      branch: "main",
      port: 3000,
      healthcheck: "/healthz",
      dbMode: "none",
      memory: "512m",
      accessMode: "private",
      allowlistEmails: [],
      feedbackEnabled: true,
      activeSha: null,
      activeContainer: null,
      status: "idle",
      cfAccessAppId: null,
      envEnc: {},
    });

    const server = createServer({
      store,
      secrets,
      docker: new DockerClient(async () => ({ exitCode: 0, stdout: "FAKE_TAR_BYTES", stderr: "" })),
      caddy: new CaddyClient("/nonexistent.sock"),
      cloudflare: new CloudflareClient(),
      github: new GitHubClient(),
      webDistDir: dir,
      commitSha: "sha",
      caddyContainer: "dockyard-caddy",
      dockyardUpstream: "dockyard:3000",
      controlNetwork: "dockyard_control",
      dataVolumePrefix: "dockyard",
    });

    const ok = await server.request("/api/apps/dbapp/backup");
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toBe("application/x-tar");
    expect(ok.headers.get("content-disposition")).toBe('attachment; filename="dbapp-backup.tar"');
    expect(await ok.text()).toBe("FAKE_TAR_BYTES");

    const bad = await server.request("/api/apps/webonly/backup");
    expect(bad.status).toBe(400);
    store.close();
  });
});

describe("Hardening: Service Auth, Service Token JWTs, public_paths, image pruning, webhook & baseline pentest", () => {
  test("Cloudflare syncAccessApp preserves non_identity Service Auth policies and manages public_paths apps", async () => {
    const deletedPolicies: string[] = [];
    const deletedApps: string[] = [];
    const createdPolicies: unknown[] = [];
    const syncedApps: Array<{ name: string; domain: string }> = [];

    const existingApps: Array<{ id: string; domain: string; name: string }> = [
      { id: "app-main", domain: "notes.example.dev", name: "Dockyard: notes" },
      {
        id: "app-old-path",
        domain: "notes.example.dev/old",
        name: "Dockyard Public Path: notes /old",
      },
    ];

    const cf = new CloudflareClient((async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;

      if (method === "GET" && url.endsWith("/access/apps")) {
        return Response.json({ success: true, result: existingApps });
      }
      if (
        (method === "POST" || method === "PUT") &&
        url.includes("/access/apps") &&
        !url.includes("/policies")
      ) {
        syncedApps.push({ name: body.name, domain: body.domain });
        const id = method === "PUT" ? url.split("/").at(-1) : `app-${syncedApps.length}`;
        return Response.json({ success: true, result: { id, aud: `aud-${id}` } });
      }
      if (method === "DELETE" && url.includes("/access/apps/") && !url.includes("/policies/")) {
        deletedApps.push(url.split("/").at(-1) ?? "");
        return Response.json({ success: true, result: {} });
      }
      if (method === "GET" && url.endsWith("/policies")) {
        return Response.json({
          success: true,
          result: [
            { id: "svc-1", name: "Monitor Service Auth", decision: "non_identity", precedence: 1 },
            { id: "dy-1", name: "Dockyard Allowlist", decision: "allow", precedence: 2 },
            { id: "dy-dup", name: "Dockyard Public Bypass", decision: "bypass", precedence: 3 },
          ],
        });
      }
      if (method === "DELETE" && url.includes("/policies/")) {
        deletedPolicies.push(url.split("/").at(-1) ?? "");
        return Response.json({ success: true, result: {} });
      }
      if ((method === "PUT" || method === "POST") && url.includes("/policies")) {
        createdPolicies.push(body);
        return Response.json({ success: true, result: { id: "dy-1" } });
      }
      return Response.json({ success: true, result: {} });
    }) as typeof fetch);

    const dir = makeTmpDir();
    const store = new Store(":memory:");
    const secrets = new SecretBox(dir);
    store.saveConfig({
      mode: "live",
      domain: "example.dev",
      ownerEmail: "me@example.dev",
      cfTokenEnc: secrets.encrypt("cf-tok"),
      cfAccountId: "acc1",
      cfZoneId: "z1",
    });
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
      publicPaths: ["/api/public/*"],
      feedbackEnabled: true,
      activeSha: "a".repeat(40),
      activeContainer: "c1",
      status: "running",
      cfAccessAppId: "app-main",
      envEnc: {},
    });

    const caddy = new CaddyClient("/nonexistent.sock");
    caddy.apply = async () => {};
    const ctx = {
      store,
      secrets,
      docker: new DockerClient(async () => ({ exitCode: 0, stdout: "", stderr: "" })),
      caddy,
      cloudflare: cf,
      caddyContainer: "dockyard-caddy",
      dockyardUpstream: "dockyard:3000",
      controlNetwork: "dockyard_control",
      dataVolumePrefix: "dockyard",
    };

    await syncCloudflareAccessForApp(ctx, app, ["/old"]);
    // Non-identity Service Auth policy MUST NOT be deleted, only duplicate Dockyard policy deleted.
    expect(deletedPolicies).not.toContain("svc-1");
    expect(deletedPolicies).toContain("dy-dup");
    // Precedence avoids colliding with svc-1 (precedence 1 -> uses 2).
    expect((createdPolicies[0] as { precedence: number }).precedence).toBe(2);
    // Created new public path app and deleted stale /old path app.
    expect(syncedApps.some((a) => a.name === "Dockyard Public Path: notes /api/public/*")).toBe(
      true,
    );
    expect(deletedApps).toContain("app-old-path");

    // Deleting app also cleans up remaining public path apps.
    existingApps.push({
      id: "app-new-path",
      domain: "notes.example.dev/api/public/*",
      name: "Dockyard Public Path: notes /api/public/*",
    });
    await deleteApp(ctx, "notes");
    expect(deletedApps).toContain("app-new-path");
    expect(deletedApps).toContain("app-main");
    store.close();
  });

  test("verifyCfAccessJwt and appIdentity accept Cloudflare Service Token common_name JWTs", async () => {
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const teamDomain = "team.cloudflareaccess.com";
    const aud = "aud-private-app";

    const serviceJwt = await new SignJWT({ common_name: "svc-token-id-123" })
      .setProtectedHeader({ alg: "RS256" })
      .setIssuer(`https://${teamDomain}`)
      .setAudience(aud)
      .setExpirationTime("1h")
      .sign(privateKey);

    const verified = await verifyCfAccessJwt(serviceJwt, teamDomain, aud, publicKey);
    expect(verified).toEqual({ email: "", serviceToken: "svc-token-id-123" });

    const emptyJwt = await new SignJWT({})
      .setProtectedHeader({ alg: "RS256" })
      .setIssuer(`https://${teamDomain}`)
      .setAudience(aud)
      .setExpirationTime("1h")
      .sign(privateKey);
    expect(await verifyCfAccessJwt(emptyJwt, teamDomain, aud, publicKey)).toBeNull();

    const store = new Store(":memory:");
    store.saveConfig({
      mode: "live",
      domain: "example.dev",
      ownerEmail: "owner@example.dev",
      cfTeamDomain: teamDomain,
    });
    store.upsertApp({
      slug: "api",
      repo: "me/api",
      branch: "main",
      port: 3000,
      healthcheck: "/healthz",
      dbMode: "none",
      memory: "512m",
      accessMode: "private",
      allowlistEmails: [],
      feedbackEnabled: true,
      activeSha: "a".repeat(40),
      activeContainer: "c1",
      status: "running",
      cfAccessAppId: "cf-1",
      audience: aud,
      envEnc: {},
    });

    const id = await appIdentity(store, "api", "api.example.dev", serviceJwt, (t, d, a) =>
      verifyCfAccessJwt(t, d, a, publicKey),
    );
    expect(id).toEqual({ email: "", role: "service", feedback: true });
    store.close();
  });

  test("public_paths validates strictly and emits Caddy handle blocks before forward_auth", () => {
    const ok = parseAppYaml(`
schema: 1
name: demo
access:
  default: private
  public_paths:
    - /api/public/*
    - /webhook
`);
    expect(ok.access.public_paths).toEqual(["/api/public/*", "/webhook"]);

    expect(() =>
      parseAppYaml("schema: 1\nname: demo\naccess:\n  public_paths: [/../secret]"),
    ).toThrow();
    expect(() =>
      parseAppYaml("schema: 1\nname: demo\naccess:\n  public_paths: [/ok?query=1]"),
    ).toThrow();
    expect(() =>
      parseAppYaml(
        `schema: 1\nname: demo\naccess:\n  public_paths:\n${Array.from({ length: 11 }, (_, i) => `    - /p${i}`).join("\n")}`,
      ),
    ).toThrow();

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
      publicPaths: ["/api/public/*"],
      feedbackEnabled: true,
      activeSha: "abc12345",
      activeContainer: "dockyard-notes-abc",
      status: "running",
      cfAccessAppId: null,
      envEnc: {},
    });
    const cf = buildCaddyfile({
      config: store.getConfig(),
      apps: [app],
      previews: [],
      dockyardUpstream: "dockyard:3000",
    });
    const section = cf.split("http://notes.example.dev:8080")[1] ?? "";
    const pubIdx = section.indexOf("handle /api/public/*");
    const authIdx = section.indexOf("forward_auth");
    expect(pubIdx).toBeGreaterThan(-1);
    expect(authIdx).toBeGreaterThan(pubIdx);
    const pubBlock = section.slice(pubIdx, authIdx);
    expect(pubBlock).toContain("header_up -X-Dockyard-User-Email");
    expect(pubBlock).toContain("header_up -X-Dockyard-User-Role");
    expect(pubBlock).toContain("header_up -Cf-Access-Jwt-Assertion");
    expect(pubBlock).toContain("CF_Authorization");
    store.close();
  });

  test("pruneUnusedImages retains active, previous, and preview images while removing stale ones", async () => {
    const dir = makeTmpDir();
    const store = new Store(":memory:");
    const secrets = new SecretBox(dir);
    store.saveConfig({ mode: "local", domain: "localhost", ownerEmail: "local@localhost" });
    store.upsertApp({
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
      activeSha: "2".repeat(40),
      activeContainer: "c-cur",
      status: "running",
      cfAccessAppId: null,
      envEnc: {},
    });
    const rt = {
      port: 3000,
      healthcheck: "/healthz",
      dbMode: "none" as const,
      memory: "512m",
      feedbackEnabled: true,
      required: [],
    };
    store.insertDeploy({
      id: "d-prev",
      slug: "notes",
      kind: "prod",
      ref: "main",
      sha: "1".repeat(40),
      status: "stopped",
      containerName: "c-prev",
      url: null,
      log: "",
      createdAt: "2026-01-01T00:00:00Z",
      finishedAt: "2026-01-01T00:01:00Z",
    });
    store.stage("d-prev", "c-prev", rt, "dockyard/notes:prev");
    store.insertDeploy({
      id: "d-cur",
      slug: "notes",
      kind: "prod",
      ref: "main",
      sha: "2".repeat(40),
      status: "running",
      containerName: "c-cur",
      url: null,
      log: "",
      createdAt: "2026-01-02T00:00:00Z",
      finishedAt: "2026-01-02T00:01:00Z",
    });
    store.stage("d-cur", "c-cur", rt, "dockyard/notes:cur");
    store.insertDeploy({
      id: "d-pr",
      slug: "notes",
      kind: "preview",
      ref: "pr-5",
      sha: "3".repeat(40),
      status: "running",
      containerName: "c-pr",
      url: null,
      log: "",
      createdAt: "2026-01-03T00:00:00Z",
      finishedAt: "2026-01-03T00:01:00Z",
    });
    store.stage("d-pr", "c-pr", rt, "dockyard/notes:preview");

    const calls: string[][] = [];
    const docker = new DockerClient(async (args) => {
      calls.push(args);
      if (args[0] === "image" && args[1] === "ls") {
        return {
          exitCode: 0,
          stdout: [
            "dockyard/notes:cur",
            "dockyard/notes:prev",
            "dockyard/notes:preview",
            "dockyard/notes:stale-1",
            "dockyard/notes:stale-2",
          ].join("\n"),
          stderr: "",
        };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    });

    const res = await pruneUnusedImages({
      store,
      secrets,
      docker,
      caddy: new CaddyClient("/nonexistent.sock"),
      cloudflare: new CloudflareClient(),
      caddyContainer: "dockyard-caddy",
      dockyardUpstream: "dockyard:3000",
      controlNetwork: "dockyard_control",
      dataVolumePrefix: "dockyard",
    });

    expect(res.removed).toEqual(["dockyard/notes:stale-1", "dockyard/notes:stale-2"]);
    expect(calls.some((c) => c[0] === "image" && c[1] === "prune" && c[2] === "-f")).toBe(true);
    expect(calls.some((c) => c[0] === "builder" && c.includes("5gb"))).toBe(true);
    store.close();
  });

  test("GitHub ensureWebhook is idempotent and POST /api/apps wires best-effort", async () => {
    const dir = makeTmpDir();
    const store = new Store(":memory:");
    const secrets = new SecretBox(dir);
    const token = generateToken("dy");
    store.saveConfig({
      mode: "live",
      domain: "example.dev",
      ownerEmail: "owner@example.dev",
      apiTokenHash: hashToken(token),
      githubTokenEnc: secrets.encrypt("ghp_tok"),
      githubWebhookSecretEnc: secrets.encrypt("whsec_123"),
    });

    const registered = new Set<string>();
    const github = new GitHubClient();
    github.ensureWebhook = async (_t, repo, url) => {
      const key = `${repo}:${url}`;
      if (registered.has(key)) return { created: false, id: 99 };
      if (repo === "me/noperm") throw new Error("Must have admin rights to Repository");
      registered.add(key);
      return { created: true, id: 99 };
    };

    const server = createServer({
      store,
      secrets,
      docker: new DockerClient(async () => ({ exitCode: 0, stdout: "", stderr: "" })),
      caddy: new CaddyClient("/nonexistent.sock"),
      cloudflare: new CloudflareClient(),
      github,
      webDistDir: dir,
      commitSha: "sha",
      caddyContainer: "dockyard-caddy",
      dockyardUpstream: "dockyard:3000",
      controlNetwork: "dockyard_control",
      dataVolumePrefix: "dockyard",
    });
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

    // App creation wires webhook best-effort.
    const r1 = await server.request("/api/apps", {
      method: "POST",
      headers,
      body: JSON.stringify({ slug: "hooked", repo: "me/hooked" }),
    });
    expect(r1.status).toBe(201);
    expect(((await r1.json()) as { webhookWired: boolean }).webhookWired).toBe(true);
    expect(store.getApp("hooked")?.webhookWired).toBe(true);

    // Calling POST /api/apps/:slug/webhook again is idempotent (created: false).
    const r2 = await server.request("/api/apps/hooked/webhook", { method: "POST", headers });
    expect(r2.status).toBe(200);
    expect(((await r2.json()) as { created: boolean }).created).toBe(false);

    // Lack of admin:repo_hook does not fail app creation.
    const r3 = await server.request("/api/apps", {
      method: "POST",
      headers,
      body: JSON.stringify({ slug: "noperm", repo: "me/noperm" }),
    });
    expect(r3.status).toBe(201);
    const j3 = (await r3.json()) as { webhookWired: boolean; webhookWarning?: string };
    expect(j3.webhookWired).toBe(false);
    expect(j3.webhookWarning).toContain("admin rights");
    expect(store.getApp("noperm")?.webhookWired).toBe(false);
    store.close();
  });

  test("pentest runs deterministic baseline without LLM and passes 120s timeout when LLM is configured", async () => {
    const dir = makeTmpDir();
    const store = new Store(":memory:");
    const secrets = new SecretBox(dir);
    store.saveConfig({ mode: "local", domain: "localhost", ownerEmail: "me@example.dev" });
    store.upsertApp({
      slug: "shop",
      repo: "me/shop",
      branch: "main",
      port: 3000,
      healthcheck: "/healthz",
      dbMode: "none",
      memory: "512m",
      accessMode: "public",
      allowlistEmails: [],
      feedbackEnabled: true,
      activeSha: "1234567890ab",
      activeContainer: "dockyard-shop-12345678",
      status: "running",
      cfAccessAppId: null,
      envEnc: {},
    });

    const nucleiLine = JSON.stringify({
      "template-id": "exposed-env",
      "matched-at": "http://target:3000/.env",
      info: {
        name: "Exposed .env File",
        severity: "high",
        description: "Environment file is publicly readable.",
        remediation: "Block dotfiles from static serving.",
      },
    });
    const docker = new DockerClient(async (args) => {
      if (args[0] === "exec" && args.join(" ").includes("nuclei")) {
        return { exitCode: 0, stdout: nucleiLine, stderr: "" };
      }
      return { exitCode: 0, stdout: "HTTP/1.1 200 OK\nContent-Type: text/plain", stderr: "" };
    });

    // No LLM configured: runs deterministic baseline and succeeds with nuclei finding.
    const baseScan = await runPentest({ store, secrets, docker }, "shop");
    expect(baseScan.model).toBe("deterministic-baseline");
    expect(baseScan.status).toBe("findings");
    expect(baseScan.findings).toHaveLength(1);
    expect(baseScan.findings[0]?.title).toBe("Exposed .env File");

    // With LLM configured: uses 120_000ms cold-wake timeout and merges/dedupes findings.
    store.saveConfig({ pentestBaseUrl: "http://localhost:11434/v1", pentestModel: "qwen4-deep" });
    let capturedTimeout = 0;
    const fakeOpenAI = {
      chat: {
        completions: {
          create: async () => ({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: JSON.stringify({
                    findings: [
                      {
                        severity: "high",
                        title: "Exposed .env File",
                        summary: "Verified with LLM.",
                        repro: "curl /.env",
                        fix: "Remove .env from image.",
                      },
                      {
                        severity: "medium",
                        title: "SQL Injection in search",
                        summary: "Param not escaped.",
                        repro: "curl /search?q='",
                        fix: "Use bound parameters.",
                      },
                    ],
                  }),
                },
              },
            ],
          }),
        },
      },
    } as unknown as OpenAI;

    const llmScan = await runPentest(
      {
        store,
        secrets,
        docker,
        createOpenAI: (opts) => {
          capturedTimeout = opts.timeout;
          return fakeOpenAI;
        },
      },
      "shop",
    );
    expect(capturedTimeout).toBe(120_000);
    expect(llmScan.findings).toHaveLength(2);
    expect(parseNucleiJsonl(nucleiLine)).toHaveLength(1);
    expect(
      mergeFindings(
        [{ severity: "low", title: "Dup", summary: "a", repro: "a", fix: "a" }],
        [{ severity: "high", title: "dup", summary: "b", repro: "b", fix: "b" }],
      ),
    ).toEqual([{ severity: "high", title: "dup", summary: "b", repro: "b", fix: "b" }]);
    store.close();
  });

  test("POST /api/setup gates local mode behind DOCKYARD_ALLOW_LOCAL_MODE=true", async () => {
    const dir = makeTmpDir();
    const store = new Store(":memory:");
    const secrets = new SecretBox(dir);
    const caddy = new CaddyClient("/nonexistent.sock");
    caddy.apply = async () => {};
    const server = createServer({
      store,
      secrets,
      docker: new DockerClient(async () => ({ exitCode: 0, stdout: "", stderr: "" })),
      caddy,
      cloudflare: new CloudflareClient(),
      github: new GitHubClient(),
      webDistDir: dir,
      commitSha: "sha",
      caddyContainer: "dockyard-caddy",
      dockyardUpstream: "dockyard:3000",
      controlNetwork: "dockyard_control",
      dataVolumePrefix: "dockyard",
    });

    const prev = process.env.DOCKYARD_ALLOW_LOCAL_MODE;
    delete process.env.DOCKYARD_ALLOW_LOCAL_MODE;
    try {
      const blocked = await server.request("/api/setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "local" }),
      });
      expect(blocked.status).toBe(403);
      expect(store.getConfig().mode).toBe("unconfigured");

      process.env.DOCKYARD_ALLOW_LOCAL_MODE = "true";
      const allowed = await server.request("/api/setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "local" }),
      });
      expect(allowed.status).toBe(202);
      const { job } = (await allowed.json()) as { job: string };
      await Bun.sleep(10);
      const done = (await (await server.request(`/api/setup/jobs/${job}`)).json()) as {
        state: string;
        value?: { mode: string };
      };
      expect(done.state).toBe("done");
      expect(done.value?.mode).toBe("local");
      expect(store.getConfig().mode).toBe("local");
    } finally {
      if (prev === undefined) delete process.env.DOCKYARD_ALLOW_LOCAL_MODE;
      else process.env.DOCKYARD_ALLOW_LOCAL_MODE = prev;
      store.close();
    }
  });

  test("PUT /api/settings validates and rotates cfToken without corrupting existing token on failure", async () => {
    const dir = makeTmpDir();
    const store = new Store(":memory:");
    const secrets = new SecretBox(dir);
    const apiToken = generateToken("dy");
    const origEnc = secrets.encrypt("cf_original_token");
    store.saveConfig({
      mode: "live",
      domain: "example.dev",
      ownerEmail: "owner@example.dev",
      apiTokenHash: hashToken(apiToken),
      cfTokenEnc: origEnc,
      cfAccountId: "acc-1",
      cfZoneId: "zone-1",
      cfTeamDomain: "team.cloudflareaccess.com",
    });

    const cf = new CloudflareClient();
    cf.resolveZone = async (tok) => {
      if (tok === "cf_invalid_token") throw new Error("Invalid API Token");
      if (tok === "cf_wrong_zone") return { accountId: "acc-1", zoneId: "zone-other" };
      return { accountId: "acc-1", zoneId: "zone-1" };
    };
    cf.getTeamDomain = async (tok) => {
      if (tok === "cf_no_access_scope") throw new Error("Missing Access Organizations Read");
      return "team.cloudflareaccess.com";
    };

    const server = createServer({
      store,
      secrets,
      docker: new DockerClient(async () => ({ exitCode: 0, stdout: "", stderr: "" })),
      caddy: new CaddyClient("/nonexistent.sock"),
      cloudflare: cf,
      github: new GitHubClient(),
      webDistDir: dir,
      commitSha: "sha",
      caddyContainer: "dockyard-caddy",
      dockyardUpstream: "dockyard:3000",
      controlNetwork: "dockyard_control",
      dataVolumePrefix: "dockyard",
    });
    const headers = { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" };

    // Invalid token rejected, original cfTokenEnc untouched.
    const rBad = await server.request("/api/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({ cfToken: "cf_invalid_token" }),
    });
    expect(rBad.status).toBe(500);
    expect(store.getConfig().cfTokenEnc).toBe(origEnc);

    // Wrong zone rejected with 400, original cfTokenEnc untouched.
    const rWrongZone = await server.request("/api/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({ cfToken: "cf_wrong_zone" }),
    });
    expect(rWrongZone.status).toBe(400);
    expect(store.getConfig().cfTokenEnc).toBe(origEnc);

    // Missing Access Organizations Read scope rejected, original cfTokenEnc untouched.
    const rNoScope = await server.request("/api/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({ cfToken: "cf_no_access_scope" }),
    });
    expect(rNoScope.status).toBe(500);
    expect(store.getConfig().cfTokenEnc).toBe(origEnc);

    // Valid token rotates cfTokenEnc cleanly.
    const rOk = await server.request("/api/settings", {
      method: "PUT",
      headers,
      body: JSON.stringify({ cfToken: "cf_rotated_token_123" }),
    });
    expect(rOk.status).toBe(200);
    const updatedEnc = store.getConfig().cfTokenEnc;
    expect(updatedEnc).toBeDefined();
    expect(secrets.decrypt(updatedEnc ?? "")).toBe("cf_rotated_token_123");
    store.close();
  });

  test("POST /api/settings/resync-cloudflare re-syncs HQ, wildcard, webhook, tunnel, cloudflared, apps, and Caddy", async () => {
    const dir = makeTmpDir();
    const store = new Store(":memory:");
    const secrets = new SecretBox(dir);
    const apiToken = generateToken("dy");
    store.saveConfig({
      mode: "live",
      domain: "example.dev",
      ownerEmail: "owner@example.dev",
      apiTokenHash: hashToken(apiToken),
      cfTokenEnc: secrets.encrypt("cf_live_token"),
      cfAccountId: "acc-1",
      cfZoneId: "zone-1",
      cfTeamDomain: "team.cloudflareaccess.com",
      cfTunnelId: "tun-1",
      cfHqAccessAppId: "hq-app",
      cfWildcardAccessAppId: "wc-app",
    });
    store.upsertApp({
      slug: "notes",
      repo: "me/notes",
      branch: "main",
      port: 3000,
      healthcheck: "/healthz",
      dbMode: "none",
      memory: "512m",
      accessMode: "private",
      allowlistEmails: [],
      publicPaths: ["/api/public/*"],
      feedbackEnabled: true,
      activeSha: "a".repeat(40),
      activeContainer: "c1",
      status: "running",
      cfAccessAppId: "notes-app",
      envEnc: {},
    });

    const syncedHosts: string[] = [];
    let tunnelSynced = false;
    let publicPathsSynced = false;
    let cloudflaredChecked = false;
    let caddySynced = false;

    const cf = new CloudflareClient();
    cf.syncAccessApp = async (_ctx, opts) => {
      syncedHosts.push(opts.hostname);
      return {
        appId: opts.existingAppId ?? `app-${syncedHosts.length}`,
        aud: `aud-${opts.hostname}`,
      };
    };
    cf.syncPublicPathApps = async () => {
      publicPathsSynced = true;
    };
    cf.ensureTunnel = async () => {
      tunnelSynced = true;
      return { tunnelId: "tun-1", tunnelToken: "tun-tok-1" };
    };

    const docker = new DockerClient(async (args) => {
      if (args[0] === "inspect" && args[3] === "dockyard-cloudflared") {
        cloudflaredChecked = true;
        return { exitCode: 0, stdout: "true\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    });
    const caddy = new CaddyClient("/nonexistent.sock");
    caddy.apply = async () => {
      caddySynced = true;
    };

    const server = createServer({
      store,
      secrets,
      docker,
      caddy,
      cloudflare: cf,
      github: new GitHubClient(),
      webDistDir: dir,
      commitSha: "sha",
      caddyContainer: "dockyard-caddy",
      dockyardUpstream: "dockyard:3000",
      controlNetwork: "dockyard_control",
      dataVolumePrefix: "dockyard",
    });
    const headers = { Authorization: `Bearer ${apiToken}` };

    const res = await server.request("/api/settings/resync-cloudflare", {
      method: "POST",
      headers,
    });
    expect(res.status).toBe(202);
    const { job } = (await res.json()) as { job: string };
    await Bun.sleep(15);
    const jobRes = (await (await server.request(`/api/jobs/${job}`, { headers })).json()) as {
      state: string;
      value?: { ok: boolean; appsSynced: number };
    };
    expect(jobRes.state).toBe("done");
    expect(jobRes.value).toEqual({ ok: true, appsSynced: 1 });
    expect(syncedHosts).toEqual([
      "hq.example.dev",
      "*.example.dev",
      "hq.example.dev/api/webhooks/github",
      "notes.example.dev",
    ]);
    expect(tunnelSynced).toBe(true);
    expect(publicPathsSynced).toBe(true);
    expect(cloudflaredChecked).toBe(true);
    expect(caddySynced).toBe(true);
    expect(store.getApp("notes")?.audience).toBe("aud-notes.example.dev");
    expect(store.getConfig().cfHqAud).toBe("aud-hq.example.dev");
    store.close();
  });
});

describe("Fast aligned pipeline contracts", () => {
  test("DockerClient.build omits --pull to reuse local base images and BuildKit cache", async () => {
    const calls: string[][] = [];
    const docker = new DockerClient(async (args) => {
      calls.push(args);
      return { exitCode: 0, stdout: "ok", stderr: "" };
    });

    await docker.build({ contextDir: "/tmp/app", tag: "dockyard/app:abc12345", sha: "abc12345" });

    expect(calls).toEqual([
      ["build", "--build-arg", "SOURCE_COMMIT=abc12345", "-t", "dockyard/app:abc12345", "/tmp/app"],
    ]);
    expect(calls[0]).not.toContain("--pull");
  });

  test("starter CI workflows run gitleaks, guardrails, and auto-merge without docker smoke", () => {
    for (const kind of ["app", "web"]) {
      const ci = fs.readFileSync(
        path.resolve(import.meta.dir, "..", "starters", kind, ".github/workflows/ci.yml"),
        "utf8",
      );
      expect(ci).toContain("reusable-gitleaks.yml@v1");
      expect(ci).toContain("reusable-guardrails.yml@v1");
      expect(ci).toContain("reusable-auto-merge.yml@v1");
      expect(ci).toContain("needs: [secrets-scan, verify]");
      expect(ci).not.toContain("reusable-docker-smoke");
    }
  });

  test("starter Dockerfiles copy bun.lock* and place SOURCE_COMMIT after COPY --from=builder", () => {
    for (const kind of ["app", "web"]) {
      const df = fs.readFileSync(
        path.resolve(import.meta.dir, "..", "starters", kind, "Dockerfile"),
        "utf8",
      );
      expect(df).toContain("COPY package.json bun.lock* ./");
      const lastCopyIdx = df.lastIndexOf("COPY --from=builder");
      const argIdx = df.indexOf("ARG SOURCE_COMMIT");
      const envIdx = df.search(/ENV DOCKYARD_COMMIT=\$\{SOURCE_COMMIT\}/);
      expect(lastCopyIdx).toBeGreaterThan(-1);
      expect(argIdx).toBeGreaterThan(lastCopyIdx);
      expect(envIdx).toBeGreaterThan(argIdx);
      if (kind === "app") {
        expect(df).toContain("USER bun");
      }
    }
  });
});

describe("GitHub GitOps Auto-Sync", () => {
  test("syncGitHubApps registers valid dockyard repos fail-closed, wires webhooks, deploys only without required env, skips invalid/duplicates, and is idempotent", async () => {
    const dir = makeTmpDir();
    const store = new Store(":memory:");
    const secrets = new SecretBox(dir);
    const github = new GitHubClient();
    const caddy = new CaddyClient("/nonexistent.sock");
    caddy.apply = async () => {};

    const baseDeps = {
      store,
      secrets,
      docker: new DockerClient(async () => ({ exitCode: 0, stdout: "", stderr: "" })),
      caddy,
      cloudflare: new CloudflareClient(),
      github,
      caddyContainer: "dockyard-caddy",
      dockyardUpstream: "dockyard:3000",
      controlNetwork: "dockyard_control",
      dataVolumePrefix: "dockyard",
    };

    // Unconfigured mode is a no-op.
    expect(await syncGitHubApps(baseDeps)).toEqual({
      added: [],
      deploying: [],
      needsEnv: [],
      webhooksWired: [],
      skipped: [],
    });

    store.saveConfig({
      mode: "live",
      domain: "example.dev",
      ownerEmail: "owner@example.dev",
      githubTokenEnc: secrets.encrypt("ghp_sync_token"),
      githubWebhookSecretEnc: secrets.encrypt("whsec_sync_secret"),
    });
    // Pre-existing app to test case-insensitive repo skip and slug collision.
    store.upsertApp({
      slug: "taken-slug",
      repo: "Me/Existing-App",
      branch: "main",
      port: 3000,
      healthcheck: "/healthz",
      dbMode: "none",
      memory: "512m",
      accessMode: "private",
      allowlistEmails: [],
      feedbackEnabled: true,
      activeSha: null,
      activeContainer: null,
      status: "idle",
      cfAccessAppId: null,
      envEnc: {},
    });

    const yamls: Record<string, string | null> = {
      "me/blog": `
schema: 1
name: my-blog
runtime:
  port: 4000
  healthcheck: /ready
  db: sqlite
  memory: 256m
access:
  default: public
  public_paths:
    - /api/public/*
    - /api/public/*
feedback: false
`,
      "me/api-secret": `
schema: 1
name: my-api
env:
  required:
    - STRIPE_KEY
`,
      "me/no-yaml": null,
      "me/bad-yaml": "schema: 2\nname: bad",
      "me/protected-yaml": `
schema: 1
name: bad-prot
access:
  protected_paths:
    - /admin
`,
      "me/dup-slug": `
schema: 1
name: taken-slug
`,
    };

    github.listDockyardRepos = async () => [
      { fullName: "me/existing-app", defaultBranch: "main", private: true },
      { fullName: "me/blog", defaultBranch: "main", private: false },
      { fullName: "me/api-secret", defaultBranch: "develop", private: true },
      { fullName: "me/no-yaml", defaultBranch: "main", private: true },
      { fullName: "me/bad-yaml", defaultBranch: "main", private: true },
      { fullName: "me/protected-yaml", defaultBranch: "main", private: true },
      { fullName: "me/dup-slug", defaultBranch: "main", private: true },
    ];
    github.getFileText = async (_tok, repo, filePath) =>
      filePath === "app.yaml" ? (yamls[repo] ?? null) : null;

    const webhooks: Array<{ repo: string; url: string; secret: string }> = [];
    github.ensureWebhook = async (_tok, repo, url, secret) => {
      if (repo === "me/api-secret") throw new Error("No admin hook permission");
      webhooks.push({ repo, url, secret });
      return { created: true, id: 1 };
    };

    const deployed: Array<{ slug: string; kind: "prod"; ref: string }> = [];
    const deps = {
      ...baseDeps,
      deploy: async (_ctx: unknown, opts: { slug: string; kind: "prod"; ref: string }) => {
        deployed.push(opts);
      },
    };

    const first = await syncGitHubApps(deps);
    expect(first.added).toEqual(["my-blog", "my-api"]);
    expect(first.deploying).toEqual(["my-blog"]);
    expect(first.needsEnv).toEqual(["my-api"]);
    expect(first.webhooksWired).toEqual(["taken-slug"]);
    expect(first.skipped.map((s) => s.repo)).toEqual([
      "me/no-yaml",
      "me/bad-yaml",
      "me/protected-yaml",
      "me/dup-slug",
    ]);

    // Fail-closed: accessMode forced to "private" even though app.yaml declared "public".
    const blog = store.getApp("my-blog");
    expect(blog?.accessMode).toBe("private");
    expect(blog?.publicPaths).toEqual(["/api/public/*"]);
    expect(blog?.requiredEnv).toEqual([]);
    expect(blog?.webhookWired).toBe(true);
    expect(blog?.port).toBe(4000);
    expect(blog?.healthcheck).toBe("/ready");
    expect(blog?.dbMode).toBe("sqlite");
    expect(blog?.memory).toBe("256m");
    expect(blog?.feedbackEnabled).toBe(false);
    expect(blog?.status).toBe("idle");

    // App with required env stays idle and is NOT deployed; webhook failure did not block registration.
    const apiApp = store.getApp("my-api");
    expect(apiApp?.branch).toBe("develop");
    expect(apiApp?.accessMode).toBe("private");
    expect(apiApp?.requiredEnv).toEqual(["STRIPE_KEY"]);
    expect(apiApp?.webhookWired).toBe(false);
    expect(apiApp?.status).toBe("idle");
    expect(store.getApp("taken-slug")?.webhookWired).toBe(true);
    expect(deployed).toEqual([{ slug: "my-blog", kind: "prod", ref: "main" }]);
    expect(webhooks).toEqual([
      {
        repo: "me/blog",
        url: "https://hq.example.dev/api/webhooks/github",
        secret: "whsec_sync_secret",
      },
      {
        repo: "Me/Existing-App",
        url: "https://hq.example.dev/api/webhooks/github",
        secret: "whsec_sync_secret",
      },
    ]);

    // Repeat run is idempotent (already-registered repos not re-added or re-deployed).
    const second = await syncGitHubApps(deps);
    expect(second.added).toEqual([]);
    expect(second.deploying).toEqual([]);
    expect(second.needsEnv).toEqual([]);
    expect(second.webhooksWired).toEqual([]);
    expect(deployed).toHaveLength(1);
    store.close();
  });

  test("POST /api/apps/sync returns sync result and DELETE /api/apps/:slug removes dockyard topic best-effort", async () => {
    const dir = makeTmpDir();
    const store = new Store(":memory:");
    const secrets = new SecretBox(dir);
    const apiToken = generateToken("dy");
    store.saveConfig({
      mode: "live",
      domain: "example.dev",
      ownerEmail: "owner@example.dev",
      apiTokenHash: hashToken(apiToken),
      githubTokenEnc: secrets.encrypt("ghp_api_sync"),
    });

    const removedTopics: Array<{ token: string; repo: string; topic: string }> = [];
    const github = new GitHubClient();
    github.listDockyardRepos = async () => [
      { fullName: "me/synced-app", defaultBranch: "main", private: true },
      { fullName: "me/no-manifest", defaultBranch: "main", private: true },
    ];
    github.getFileText = async (_tok, repo) =>
      repo === "me/synced-app"
        ? "schema: 1\nname: synced-app\nenv:\n  required:\n    - API_KEY\n"
        : null;
    github.removeTopic = async (tok, repo, topic) => {
      removedTopics.push({ token: tok, repo, topic });
      if (repo === "me/fail-topic") throw new Error("Forbidden");
    };

    const caddy = new CaddyClient("/nonexistent.sock");
    caddy.apply = async () => {};
    const server = createServer({
      store,
      secrets,
      docker: new DockerClient(async () => ({ exitCode: 0, stdout: "", stderr: "" })),
      caddy,
      cloudflare: new CloudflareClient(),
      github,
      webDistDir: dir,
      commitSha: "sha",
      caddyContainer: "dockyard-caddy",
      dockyardUpstream: "dockyard:3000",
      controlNetwork: "dockyard_control",
      dataVolumePrefix: "dockyard",
    });
    const headers = { Authorization: `Bearer ${apiToken}` };

    // Unauthenticated sync fails closed.
    expect((await server.request("/api/apps/sync", { method: "POST" })).status).toBe(401);

    // Authenticated POST /api/apps/sync returns SyncResult JSON.
    const syncRes = await server.request("/api/apps/sync", { method: "POST", headers });
    expect(syncRes.status).toBe(200);
    expect(await syncRes.json()).toEqual({
      added: ["synced-app"],
      deploying: [],
      needsEnv: ["synced-app"],
      webhooksWired: [],
      skipped: [{ repo: "me/no-manifest", reason: "Missing app.yaml" }],
    });

    // DELETE /api/apps/:slug calls removeTopic(token, repo, "dockyard").
    const delRes = await server.request("/api/apps/synced-app", { method: "DELETE", headers });
    expect(delRes.status).toBe(202);
    const { job } = (await delRes.json()) as { job: string };
    await Bun.sleep(15);
    const jobRes = (await (await server.request(`/api/jobs/${job}`, { headers })).json()) as {
      state: string;
      value?: { ok: boolean };
    };
    expect(jobRes.state).toBe("done");
    expect(jobRes.value).toEqual({ ok: true });
    expect(removedTopics).toEqual([
      { token: "ghp_api_sync", repo: "me/synced-app", topic: "dockyard" },
    ]);

    // DELETE still succeeds when removeTopic rejects.
    store.upsertApp({
      slug: "fail-topic",
      repo: "me/fail-topic",
      branch: "main",
      port: 3000,
      healthcheck: "/healthz",
      dbMode: "none",
      memory: "512m",
      accessMode: "private",
      allowlistEmails: [],
      feedbackEnabled: true,
      activeSha: null,
      activeContainer: null,
      status: "idle",
      cfAccessAppId: null,
      envEnc: {},
    });
    const delFailRes = await server.request("/api/apps/fail-topic", { method: "DELETE", headers });
    expect(delFailRes.status).toBe(202);
    const { job: failJob } = (await delFailRes.json()) as { job: string };
    await Bun.sleep(15);
    const failJobRes = (await (
      await server.request(`/api/jobs/${failJob}`, { headers })
    ).json()) as { state: string; value?: { ok: boolean } };
    expect(failJobRes.state).toBe("done");
    expect(failJobRes.value).toEqual({ ok: true });
    expect(store.getApp("fail-topic")).toBeNull();
    expect(removedTopics).toHaveLength(2);
    store.close();
  });

  test("surfaces requiredEnv/missingEnv via API, clears once saved, persists webhookWired, and retries only unwired apps", async () => {
    const dir = makeTmpDir();
    const dbPath = path.join(dir, "legacy.db");
    // Simulate a pre-v2.3.1 SQLite DB without required_env_json / webhook_wired columns.
    const legacyStore = new Store(dbPath);
    legacyStore.sqlite.exec("ALTER TABLE apps DROP COLUMN required_env_json");
    legacyStore.sqlite.exec("ALTER TABLE apps DROP COLUMN webhook_wired");
    legacyStore.sqlite
      .query(
        `INSERT INTO apps (slug, repo, branch, port, healthcheck, db_mode, memory, access_mode, allowlist_json, feedback_enabled, status, env_json, created_at, updated_at)
         VALUES ('legacy', 'me/legacy', 'main', 3000, '/healthz', 'none', '512m', 'private', '[]', 1, 'idle', '{}', '2026-01-01', '2026-01-01')`,
      )
      .run();
    legacyStore.close();

    const store = new Store(dbPath);
    const legacy = store.getApp("legacy");
    expect(legacy?.requiredEnv).toEqual([]);
    expect(legacy?.webhookWired).toBe(false);

    const secrets = new SecretBox(dir);
    const apiToken = generateToken("dy");
    store.saveConfig({
      mode: "live",
      domain: "example.dev",
      ownerEmail: "owner@example.dev",
      apiTokenHash: hashToken(apiToken),
      githubTokenEnc: secrets.encrypt("ghp_tok"),
      githubWebhookSecretEnc: secrets.encrypt("whsec_tok"),
    });

    const baseApp = {
      branch: "main",
      port: 3000,
      healthcheck: "/healthz",
      dbMode: "none" as const,
      memory: "512m",
      accessMode: "private" as const,
      allowlistEmails: [],
      feedbackEnabled: true,
      activeSha: null,
      activeContainer: null,
      status: "idle" as const,
      cfAccessAppId: null,
      envEnc: {},
    };
    store.upsertApp({
      ...baseApp,
      slug: "wired-app",
      repo: "me/wired-app",
      webhookWired: true,
    });
    store.upsertApp({
      ...baseApp,
      slug: "retry-ok",
      repo: "me/retry-ok",
      webhookWired: false,
    });
    store.upsertApp({
      ...baseApp,
      slug: "needs-secret",
      repo: "me/needs-secret",
      requiredEnv: ["API_KEY", "DB_URL"],
      webhookWired: false,
    });

    const hookCalls: string[] = [];
    let failLegacyOnce = true;
    const github = new GitHubClient();
    github.listDockyardRepos = async () => [];
    github.ensureWebhook = async (_tok, repo) => {
      hookCalls.push(repo);
      if (repo === "me/legacy" && failLegacyOnce) {
        failLegacyOnce = false;
        throw new Error("Temporary GitHub error");
      }
      return { created: true, id: 7 };
    };

    const caddy = new CaddyClient("/nonexistent.sock");
    caddy.apply = async () => {};
    const deps = {
      store,
      secrets,
      docker: new DockerClient(async () => ({ exitCode: 0, stdout: "", stderr: "" })),
      caddy,
      cloudflare: new CloudflareClient(),
      github,
      webDistDir: dir,
      commitSha: "sha",
      caddyContainer: "dockyard-caddy",
      dockyardUpstream: "dockyard:3000",
      controlNetwork: "dockyard_control",
      dataVolumePrefix: "dockyard",
    };
    const server = createServer(deps);
    const headers = { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" };

    // API surfaces requiredEnv & missingEnv (key names only) and webhookWired.
    const before = (await (await server.request("/api/apps/needs-secret", { headers })).json()) as {
      app: {
        requiredEnv: string[];
        missingEnv: string[];
        webhookWired: boolean;
        envKeys: string[];
      };
    };
    expect(before.app.requiredEnv).toEqual(["API_KEY", "DB_URL"]);
    expect(before.app.missingEnv).toEqual(["API_KEY", "DB_URL"]);
    expect(before.app.webhookWired).toBe(false);

    // Saving required keys via PUT /api/apps/:slug/env clears missingEnv without leaking values.
    const envRes = await server.request("/api/apps/needs-secret/env", {
      method: "PUT",
      headers,
      body: JSON.stringify({ set: { API_KEY: "secret_a", DB_URL: "secret_b" }, unset: [] }),
    });
    expect(envRes.status).toBe(202);
    const { job } = (await envRes.json()) as { job: string };
    await Bun.sleep(15);
    expect((await server.request(`/api/jobs/${job}`, { headers })).status).toBe(200);

    const afterText = await (await server.request("/api/apps/needs-secret", { headers })).text();
    expect(afterText).not.toContain("secret_a");
    expect(afterText).not.toContain("secret_b");
    const after = JSON.parse(afterText) as {
      app: { requiredEnv: string[]; missingEnv: string[]; envKeys: string[] };
    };
    expect(after.app.requiredEnv).toEqual(["API_KEY", "DB_URL"]);
    expect(after.app.missingEnv).toEqual([]);
    expect(after.app.envKeys).toEqual(["API_KEY", "DB_URL"]);

    // POST /api/apps/:slug/webhook persists webhookWired: true.
    const whRes = await server.request("/api/apps/needs-secret/webhook", {
      method: "POST",
      headers,
    });
    expect(whRes.status).toBe(200);
    expect(store.getApp("needs-secret")?.webhookWired).toBe(true);
    const detailAfterWh = (await (
      await server.request("/api/apps/needs-secret", { headers })
    ).json()) as { app: { webhookWired: boolean } };
    expect(detailAfterWh.app.webhookWired).toBe(true);

    // syncGitHubApps retries ONLY unwired apps; one failure (me/legacy) does not abort me/retry-ok.
    hookCalls.length = 0;
    const tick1 = await syncGitHubApps(deps);
    expect(hookCalls).toEqual(["me/legacy", "me/retry-ok"]);
    expect(tick1.webhooksWired).toEqual(["retry-ok"]);
    expect(store.getApp("legacy")?.webhookWired).toBe(false);
    expect(store.getApp("retry-ok")?.webhookWired).toBe(true);

    // Next tick retries me/legacy again, succeeds, persists webhookWired: true, reports slug.
    hookCalls.length = 0;
    const tick2 = await syncGitHubApps(deps);
    expect(hookCalls).toEqual(["me/legacy"]);
    expect(tick2.webhooksWired).toEqual(["legacy"]);
    expect(store.getApp("legacy")?.webhookWired).toBe(true);

    // Subsequent sync tick makes 0 ensureWebhook calls once all apps are wired.
    hookCalls.length = 0;
    const tick3 = await syncGitHubApps(deps);
    expect(hookCalls).toEqual([]);
    expect(tick3.webhooksWired).toEqual([]);
    store.close();
  });
});
