import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appIdentity, extractCfAccessJwt } from "../src/auth.ts";
import { CaddyClient } from "../src/caddy.ts";
import { CloudflareClient } from "../src/cloudflare.ts";
import { Store } from "../src/db.ts";
import {
  changeAccess,
  deleteApp,
  deployApp,
  reapIdlePreviews,
  reconcileOnStartup,
  withAppLock,
} from "../src/deploy.ts";
import { DockerClient } from "../src/docker.ts";
import { deliver } from "../src/events.ts";
import { GitHubClient } from "../src/github.ts";
import { parseFindingsJson } from "../src/pentest.ts";
import { SecretBox } from "../src/secrets.ts";
import { createServer } from "../src/server.ts";
import { provision } from "../src/setup.ts";
import { Ref, Repo } from "../src/source.ts";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanup.splice(0)) fn();
});
const sha = "b".repeat(40);
const slug = "demo";
const prod = { kind: "prod", slug } as const;
const preview = { kind: "preview", slug, ref: "pr-42" } as const;
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "release-test-"));
  const store = new Store(join(dir, "hq.db"));
  const secrets = new SecretBox(dir);
  cleanup.push(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.saveConfig({ mode: "local", ownerEmail: "owner@example.org" });
  const original = store.upsertApp({
    slug,
    repo: "team/demo",
    branch: "main",
    port: 3000,
    healthcheck: "/healthz",
    dbMode: "sqlite",
    memory: "512m",
    accessMode: "private",
    allowlistEmails: [],
    feedbackEnabled: true,
    activeSha: "a".repeat(40),
    activeContainer: "original",
    status: "running",
    cfAccessAppId: null,
    envEnc: { KEY: secrets.encrypt("private-value") },
  });
  const calls: string[] = [];
  const envs: Record<string, string>[] = [];
  const docker = new DockerClient(async (args, opts) => {
    calls.push(args.join(" "));
    if (opts?.env) envs.push(opts.env);
    const stdout =
      args[0] === "image" ? "bun" : args[0] === "exec" ? JSON.stringify({ ok: true, sha }) : "";
    return { exitCode: 0, stdout, stderr: "" };
  });
  const caddy = new CaddyClient();
  const loads: string[] = [];
  caddy.apply = async (file) => {
    loads.push(file);
  };
  const ctx = {
    store,
    secrets,
    docker,
    caddy,
    cloudflare: new CloudflareClient(),
    github: new GitHubClient(),
    caddyContainer: "proxy",
    dockyardUpstream: "hq:3000",
    controlNetwork: "control",
    dataVolumePrefix: "data",
    webDistDir: dir,
    commitSha: "test",
    checkout: async (_repo: string, ref: string, path: string) => {
      calls.push(`checkout ${ref}`);
      writeFileSync(
        join(path, "app.yaml"),
        "schema: 1\nname: demo\nruntime: {port: 3100, db: sqlite}\nenv: {required: [KEY]}\naccess: {default: public}",
      );
      return { sha, cloneLog: "ok" };
    },
  };
  return { ctx, store, original, calls, envs, loads };
}

test("a rejected Caddy load restores the old route and restarts SQLite only after candidate removal", async () => {
  const { ctx, store, original, calls, loads } = fixture();
  ctx.caddy.apply = async (file) => {
    loads.push(file);
    if (loads.length === 1) throw new Error("Caddy unavailable");
  };
  await expect(deployApp(ctx, prod)).rejects.toThrow("Caddy unavailable");
  expect(store.getApp(slug)).toEqual(original);
  expect(store.listDeploys(slug)[0]?.status).toBe("failed");
  expect(loads[0]).toContain(":3100");
  expect(loads[1]).toContain("original:3000");
  expect(calls.indexOf("stop original")).toBeLessThan(
    calls.findIndex((v) => v.startsWith("run -d")),
  );
  expect(calls.at(-2)).toStartWith("rm -f dockyard-demo-");
  expect(calls.at(-1)).toBe("start original");
  expect(calls).not.toContain("rm -f original");
});

test("preview has its own port, network and secrets, refreshes on actual traffic and survives stale expiry", async () => {
  const { ctx, store, original, calls, envs, loads } = fixture();
  const result = await deployApp(ctx, preview);
  expect(store.getApp(slug)).toEqual(original);
  expect(result.url).toContain("pr-42--demo.localhost");
  expect(envs[0]?.KEY).toBe("preview-placeholder");
  expect(calls.join(" ")).toContain("dockyard-preview-demo");
  expect(calls.join(" ")).not.toContain(":/data");
  expect(loads[0]).toContain("original:3000");
  expect(loads[0]).toContain(`${result.containerName}:3100`);
  store.sqlite.query("UPDATE deploys SET created_at='2000-01-01',finished_at='2000-01-01'").run();
  await appIdentity(store, slug, "pr-42--demo.localhost", null);
  expect(await reapIdlePreviews(ctx)).toBe(0);
  const newer = await deployApp(ctx, preview);
  expect(store.listActivePreviews().map((d) => d.id)).toEqual([newer.id]);
  expect(calls).toContain(`rm -f ${result.containerName}`);
});

test("restart after staging removes the unfinished writer and recovers the durable app", async () => {
  const { ctx, store, calls } = fixture();
  store.insertDeploy({
    ...prod,
    id: "interrupted",
    sha,
    ref: "main",
    status: "building",
    containerName: "candidate",
    url: null,
    log: "",
    createdAt: new Date().toISOString(),
    finishedAt: null,
  });
  await reconcileOnStartup(ctx);
  expect(calls.indexOf("rm -f candidate")).toBeLessThan(calls.indexOf("start original"));
  expect(store.getDeploy("interrupted")?.status).toBe("failed");
  expect(store.getApp(slug)?.activeContainer).toBe("original");
});

test("app lock serializes mutation and deletion after an in-flight build", async () => {
  const { ctx, store, calls } = fixture();
  const first = deployApp(ctx, prod);
  const edit = withAppLock(slug, async () => {
    const current = store.getApp(slug);
    if (!current) throw new Error("missing");
    expect(current.activeSha).toBe(sha);
    expect(current.accessMode).toBe("private");
    store.upsertApp({ ...current, envEnc: {} });
  });
  const remove = deleteApp(ctx, slug);
  const release = await first;
  await edit;
  await remove;
  expect(calls).toContain(`rm -f ${release.containerName}`);
  expect(store.getApp(slug)).toBeNull();
});

test("failed Access updates never publish a policy or update SQLite", async () => {
  const { ctx, store, original, loads } = fixture();
  store.saveConfig({
    mode: "live",
    cfTokenEnc: ctx.secrets.encrypt("fixture"),
    cfAccountId: "a",
    cfZoneId: "z",
  });
  ctx.cloudflare.syncAccessApp = async () => {
    throw new Error("API unavailable");
  };
  await expect(
    changeAccess(ctx, slug, { accessMode: "private", allowlistEmails: [] }),
  ).rejects.toThrow("API unavailable");
  expect(store.getApp(slug)).toEqual(original);
  expect(loads).toHaveLength(0);
  expect(await appIdentity(store, slug, "demo.localhost", null)).toBeNull();
});

test("setup stays retryable when tunnel readiness fails", async () => {
  const { ctx, store, loads } = fixture();
  store.saveConfig({ mode: "unconfigured" });
  ctx.github.verifyToken = async () => ({ login: "demo" });
  const cf = ctx.cloudflare;
  cf.resolveZone = async () => ({ accountId: "a", zoneId: "z" });
  cf.getTeamDomain = async () => "example.cloudflareaccess.com";
  cf.ensureTunnel = async () => ({ tunnelId: "id", tunnelToken: "test" });
  cf.syncAccessApp = async () => ({ appId: "a", aud: "aud" });
  cf.waitForTunnel = async () => {
    throw new Error("unhealthy");
  };
  const data = {
    mode: "live" as const,
    domain: "example.org",
    ownerEmail: "me@example.org",
    cfToken: "test",
    githubToken: "test",
  };
  await expect(provision(ctx, data)).rejects.toThrow("unhealthy");
  expect(store.getConfig().mode).toBe("unconfigured");
  expect(loads.at(-1)).toContain("hq.localhost");
  cf.waitForTunnel = async () => {};
  await provision(ctx, data);
  expect(store.getConfig().mode).toBe("live");
  await expect(provision(ctx, data)).rejects.toThrow("Already configured");
});

test("webhook uses the PR ref and rejects stale commits, forks and malformed payloads", async () => {
  const { ctx, calls, store } = fixture();
  expect(deliver(ctx, "push", "{")).toBe(false);
  const payload = (repo: string) =>
    JSON.stringify({
      repository: { full_name: "team/demo" },
      action: "opened",
      pull_request: { number: 42, head: { sha: "d".repeat(40), repo: { full_name: repo } } },
    });
  deliver(ctx, "pull_request", payload("fork/demo"));
  deliver(ctx, "pull_request", payload("team/demo"));
  await withAppLock(slug, async () => {});
  expect(calls).toEqual(["checkout refs/pull/42/head"]);
  expect(store.listDeploys(slug)[0]?.status).toBe("failed");
  expect(Ref.safeParse("--option").success).toBe(false);
  expect(Repo.safeParse("team/../x").success).toBe(false);
  expect(extractCfAccessJwt((k) => (k === "cookie" ? "CF_Authorization=%" : undefined))).toBeNull();
});

test("origin, setup, access and disabled feedback checks apply before any mutation", async () => {
  const { ctx, store, original } = fixture();
  const api = createServer(ctx);
  const response = await api.request("/api/setup", { method: "POST" });
  expect(response.status).toBe(409);
  expect(
    (
      await api.request("/api/apps/demo", {
        method: "DELETE",
        headers: { origin: "https://other.example" },
      })
    ).status,
  ).toBe(403);
  store.saveConfig({ githubTokenEnc: ctx.secrets.encrypt("test") });
  store.upsertApp({ ...original, feedbackEnabled: false });
  const post = () =>
    api.request("/__dockyard/feedback", {
      method: "POST",
      headers: { host: "demo.localhost", "x-dockyard-app-slug": "demo" },
      body: JSON.stringify({ title: "test" }),
    });
  expect((await post()).status).toBe(403);
  store.upsertApp(original);
  ctx.github.createIssue = async () => ({
    number: 1,
    url: "https://github.com/team/demo/issues/1",
  });
  for (let i = 0; i < 5; i++) expect((await post()).status).toBe(201);
  expect((await post()).status).toBe(429);
});

test("deployApp enforces checkExposure when public_paths are configured and rejects protected_paths", async () => {
  const { ctx, store, calls } = fixture();
  ctx.checkout = async (_repo, _ref, dir) => {
    writeFileSync(
      join(dir, "app.yaml"),
      "schema: 1\nname: demo\nruntime: {port: 3000, db: sqlite}\nenv: {required: [KEY]}\naccess: {default: private, protected_paths: [/admin]}",
    );
    return { sha, cloneLog: "ok" };
  };
  await expect(deployApp(ctx, prod)).rejects.toThrow(/protected_paths is unsupported/);

  ctx.checkout = async (_repo, _ref, dir) => {
    writeFileSync(
      join(dir, "app.yaml"),
      "schema: 1\nname: demo\nruntime: {port: 3000, db: sqlite}\nenv: {required: [KEY]}\naccess: {default: private, public_paths: [/api/public/*]}",
    );
    return { sha, cloneLog: "ok" };
  };
  let checkedExposure = false;
  ctx.docker.checkExposure = async () => {
    checkedExposure = true;
  };
  const done = await deployApp(ctx, prod);
  expect(done.status).toBe("running");
  expect(checkedExposure).toBe(true);
  expect(store.getApp(slug)?.publicPaths).toEqual(["/api/public/*"]);
  expect(store.getApp(slug)?.requiredEnv).toEqual(["KEY"]);
  expect(calls.length).toBeGreaterThan(0);
});

test("invalid reports cannot turn into a passed status", () => {
  for (const raw of ["", "not JSON", '{"findings":[null]}', '{"findings":[]} {"findings":[]}'])
    expect(() => parseFindingsJson(raw)).toThrow();
  expect(parseFindingsJson('{"findings":[]}')).toEqual([]);
});

test("a failed cleanup survives the route commit and is retried on boot", async () => {
  const { ctx, store } = fixture();
  const remove = ctx.docker.stopAndRemove.bind(ctx.docker);
  ctx.docker.stopAndRemove = async () => {
    throw new Error("temporarily unavailable");
  };
  const done = await deployApp(ctx, prod);
  expect(done.status).toBe("running");
  expect(done.log).toContain("cleanup pending");
  expect(store.retired()).toEqual([{ name: "original", slug }]);
  ctx.docker.stopAndRemove = remove;
  await reconcileOnStartup(ctx);
  expect(store.retired()).toEqual([]);
  expect(store.getApp(slug)?.activeContainer).toBe(done.containerName);
});

test("Cloudflare finds a replacement app on page two and removes obsolete policies", async () => {
  const calls: string[] = [];
  const cf = new CloudflareClient((async (input: string, init: RequestInit) => {
    const path = new URL(input).pathname;
    const page = input.endsWith("?page=2") ? 2 : 1;
    const method = init.method;
    calls.push(`${method} ${path}`);
    const reply = (result: unknown, total = 1) =>
      Response.json({ success: true, result, result_info: { page, total_pages: total } });
    if (path.endsWith("/apps"))
      return reply(page === 1 ? [] : [{ id: "new", domain: "demo.example.org" }], 2);
    if (method === "GET" && path.endsWith("/policies"))
      return reply([{ id: "first" }, { id: "obsolete" }]);
    return reply({ id: "new", aud: "app-audience" });
  }) as unknown as typeof fetch);
  const result = await cf.syncAccessApp(
    { accountId: "acc", zoneId: "zone", domain: "example.org", token: "test" },
    {
      name: "Demo",
      mode: "private",
      ownerEmail: "me@example.org",
      hostname: "demo.example.org",
      allowlistEmails: [],
      existingAppId: "deleted",
    },
  );
  expect(result.appId).toBe("new");
  expect(calls.some((c) => c.startsWith("DELETE") && c.endsWith("new/policies/obsolete"))).toBe(
    true,
  );
  expect(calls.join(" ")).not.toContain("deleted");
});
