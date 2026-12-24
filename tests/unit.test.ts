import { afterEach, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type OpenAI from "openai";
import { normalizeAccessMode, parseAppYaml } from "../src/app-yaml.ts";
import { buildCaddyfile, CaddyClient } from "../src/caddy.ts";
import { CloudflareClient } from "../src/cloudflare.ts";
import { Store } from "../src/db.ts";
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

    // Verify real production secret was NEVER passed to throwaway container.
    const serialized = JSON.stringify(calls);
    expect(serialized).not.toContain("LIVE_SECRET_NEVER_LEAK");
    expect(serialized).toContain("REAL_PROD_KEY=dummy_pentest_stub_value");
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
    expect(envRes.status).toBe(200);
    const envJson = await envRes.text();
    expect(envJson).toContain("DB_PASS");
    expect(envJson).not.toContain("s3cr3t-value");

    // Feedback from non-owner downgrades `build` to `feedback` (prevents unauthorized agent trigger).
    const fbRes = await server.request("/__dockyard/feedback", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Dockyard-App-Slug": "demo",
        "Cf-Access-Authenticated-User-Email": "guest@other.com",
      },
      body: JSON.stringify({ title: "Button broken", body: "Cannot click", mode: "build" }),
    });
    expect(fbRes.status).toBe(201);
    expect(createdIssues[0]?.labels).toEqual(["feedback"]);

    // Feedback from owner allows `build`.
    const ownerFb = await server.request("/__dockyard/feedback", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Dockyard-App-Slug": "demo",
        "Cf-Access-Authenticated-User-Email": "owner@example.dev",
      },
      body: JSON.stringify({ title: "Add dark toggle", body: "Please", mode: "build" }),
    });
    expect(ownerFb.status).toBe(201);
    expect(createdIssues[1]?.labels).toEqual(["feedback", "build"]);

    // Webhook rejects unsigned payloads.
    const badWh = await server.request("/api/webhooks/github", {
      method: "POST",
      body: "{}",
    });
    expect(badWh.status).toBe(401);

    store.close();
  });
});
