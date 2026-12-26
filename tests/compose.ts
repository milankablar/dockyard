import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { waitForJob } from "../src/client-job.ts";

const slug = `dycheck-${crypto.randomUUID().slice(0, 8)}`;
const proxy = `${slug}-caddy`;
const dir = mkdtempSync(join(tmpdir(), slug));
const port = String(18000 + Math.floor(Math.random() * 10000));
const env = {
  ...process.env,
  DOCKYARD_HTTP_PORT: port,
  DOCKYARD_CONTROL_NETWORK: `${slug}-control`,
  DOCKYARD_CADDY_CONTAINER: proxy,
  DOCKYARD_CONTAINER: slug,
  DOCKYARD_VOLUME_PREFIX: slug,
  DOCKYARD_IMAGE: `${slug}:test`,
  DOCKYARD_ALLOW_LOCAL_MODE: "true",
};
function run(args: string[], optional = false) {
  const p = Bun.spawnSync(args, { env, cwd: dir, timeout: 240000 });
  if (!optional && p.exitCode)
    throw new Error(`${args.slice(0, 3).join(" ")} ${p.stderr.toString().slice(-1800)}`);
  return p.stdout.toString().trim();
}
const docker = (...args: string[]) => run(["docker", ...args]);
const compose = (...args: string[]) =>
  docker("compose", "-p", slug, "-f", join(process.cwd(), "deploy/compose.yaml"), ...args);
const base = `http://127.0.0.1:${port}`;
async function request(path: string, method = "GET", body?: unknown) {
  const r = await fetch(base + path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!r.ok) throw new Error(`${path} ${r.status} ${await r.text()}`);
  return r.json();
}
async function submit(path: string, body?: unknown, method = "POST") {
  const response = await request(path, method, body);
  return response.job
    ? waitForJob<{ deploy: { url: string; sha: string; containerName: string } }>(
        response.job,
        path,
        request,
      )
    : response;
}
async function waitReady(path = "/healthz", host = "localhost") {
  for (let i = 0; i < 90; i++) {
    const r = await fetch(base + path, { headers: { host } }).catch(() => null);
    if (r?.ok) return await r.json();
    await Bun.sleep(500);
  }
  throw new Error(`Not ready: ${host}`);
}
const git = (...args: string[]) => run(["git", ...args]);
function revision(port: number, bad = false) {
  writeFileSync(
    join(dir, "app.yaml"),
    `schema: 1
name: ${slug}
runtime:
  port: ${port}
  db: sqlite
env:
  required: [FIXTURE_VALUE]
`,
  );
  writeFileSync(
    join(dir, "Dockerfile"),
    `FROM oven/bun:1-debian
RUN mkdir /data && chown bun:bun /data
USER bun
COPY server.js /server.js
CMD ["bun","/server.js"]
`,
  );
  writeFileSync(
    join(dir, "server.js"),
    `import { Database } from "bun:sqlite";
 process.on("SIGTERM",()=>process.exit(0));
 const db=new Database("/data/app.db",{create:true});
 db.exec("PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS starts (v INTEGER); INSERT INTO starts VALUES (1)");
 Bun.serve({port:Number(process.env.PORT),fetch(req){
  return Response.json({ok:true,sha:${bad ? '"incorrect"' : "process.env.SOURCE_COMMIT"},starts:db.query("SELECT COUNT(*) AS n FROM starts").get().n,preview:process.env.FIXTURE_VALUE==="preview-placeholder",role:req.headers.get("x-dockyard-user-role"),email:req.headers.get("x-dockyard-user-email")});
 }})`,
  );
  git("add", "app.yaml", "Dockerfile", "server.js");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-qm",
    "test: record fixture release",
  );
  docker("cp", `${dir}/.`, `${slug}:/fixture`);
  docker("exec", slug, "git", "ls-remote", `https://github.com/demo/${slug}.git`, "HEAD");
  return git("rev-parse", "HEAD");
}
const route = `/api/apps/${slug}`;
const host = `${slug}.localhost`;
try {
  compose("up", "-d", "--build");
  assert.equal((await waitReady()).ok, true);
  await submit("/api/setup", { mode: "local" });
  await submit("/api/apps", { slug, repo: `demo/${slug}` });
  docker("exec", slug, "mkdir", "/fixture");
  docker("exec", slug, "git", "config", "--global", "--add", "safe.directory", "/fixture/.git");
  docker(
    "exec",
    slug,
    "git",
    "config",
    "--global",
    "url.file:///fixture.insteadOf",
    `https://github.com/demo/${slug}.git`,
  );
  git("init", "-q", "-b", "main");
  const first = revision(3000);
  const prod = () => submit(`${route}/deploy`, { kind: "prod" });
  await assert.rejects(prod(), /Missing required secrets/);
  await submit(`${route}/env`, { set: { FIXTURE_VALUE: "test-only-value" } }, "PUT");
  const a = await prod();
  assert.equal(a.deploy.sha, first);
  assert.equal((await waitReady("/healthz", host)).role, "owner");
  await submit(`${route}/access`, { accessMode: "public" }, "PUT");
  const anonymous = await fetch(`${base}/healthz`, {
    headers: {
      host,
      "x-dockyard-user-role": "owner",
      "x-dockyard-user-email": "owner@example.dev",
    },
  }).then((r) => r.json());
  assert.equal(anonymous.role, "member");
  assert.equal(anonymous.email, null);
  const again = await prod();
  assert.notEqual(a.deploy.containerName, again.deploy.containerName);
  assert.equal((await waitReady("/healthz", host)).starts, 2);
  await submit(`${route}/access`, { accessMode: "private" }, "PUT");
  console.log("Passed required env, SQLite persistence and same-commit redeploy");
  const second = revision(3100);
  const preview = await submit(`${route}/deploy`, { kind: "preview", ref: "main" });
  assert.equal((await waitReady("/healthz", new URL(preview.deploy.url).hostname)).preview, true);
  assert.equal((await waitReady("/healthz", host)).sha, first);
  assert.equal((await request(route)).app.port, 3000);
  assert.equal((await prod()).deploy.sha, second);
  const rollback = await submit(`${route}/rollback`);
  assert.equal(rollback.deploy.sha, first);
  assert.equal((await waitReady("/healthz", host)).sha, first);
  console.log("Passed preview segregation, port change and rollback");
  revision(3000, true);
  await assert.rejects(prod(), /Health response/);
  assert.equal((await waitReady("/healthz", host)).sha, first);
  const browser = await chromium.launch({ headless: true });
  try {
    for (const viewport of [
      { width: 1440, height: 900 },
      { width: 390, height: 844 },
    ]) {
      const page = await browser.newPage({ viewport });
      const errors: string[] = [];
      page.on("response", (r) => {
        if (r.status() >= 400) errors.push(r.url());
      });
      page.on("requestfailed", (r) => errors.push(r.url()));
      page.on("pageerror", (e) => errors.push(e.message));
      page.on("console", (m) => {
        if (m.type() === "error") errors.push(m.text());
      });
      await page.goto(base, { waitUntil: "networkidle" });
      await page.getByRole("button", { name: "Manage" }).click();
      await page.getByText("Release log").first().click();
      await page
        .getByText(/Health response does not match/)
        .first()
        .waitFor({ timeout: 5000 });
      await page.screenshot({ path: `e2e-artifacts/release-${viewport.width}.png` });
      assert(
        await page.evaluate(
          () =>
            document.doctype?.name === "html" &&
            document.styleSheets.length > 0 &&
            document.documentElement.scrollWidth <= innerWidth &&
            Array.from(document.querySelectorAll("main")).every(
              (m) => m.scrollWidth <= m.clientWidth,
            ),
        ),
      );
      assert.deepEqual(errors, []);
      await page.close();
    }
  } finally {
    await browser.close();
  }
  console.log("Passed production HQ desktop and mobile release history");
  docker("restart", proxy);
  assert.equal((await waitReady("/healthz", host)).sha, first);
  docker("restart", slug);
  assert.equal((await waitReady("/healthz", host)).sha, first);
  await submit(route, undefined, "DELETE");
  assert.equal((await request("/api/apps")).apps.length, 0);
  console.log("Passed failed candidate recovery, independent restarts and app deletion");
} catch (err) {
  console.error(err);
  console.error(run(["docker", "logs", "--tail", "10", slug], true));
  throw err;
} finally {
  const clean = (...args: string[]) => run(["docker", ...args], true);
  for (const id of clean("ps", "-aq", "--filter", `label=dockyard.slug=${slug}`).split("\n"))
    if (id) clean("rm", "-f", id);
  clean(
    "compose",
    "-p",
    slug,
    "-f",
    join(process.cwd(), "deploy/compose.yaml"),
    "down",
    "-v",
    "--timeout",
    "2",
  );
  for (const net of ["dockyard-app-", "dockyard-preview-"]) clean("network", "rm", net + slug);
  for (const suffix of ["_data", "_data_backup"]) clean("volume", "rm", `${slug}_${slug}${suffix}`);
  for (const id of clean(
    "image",
    "ls",
    "--format",
    "{{.Repository}}:{{.Tag}}",
    `dockyard/${slug}`,
  ).split("\n"))
    if (id) clean("image", "rm", id);
  clean("image", "rm", `${slug}:test`);
  rmSync(dir, { recursive: true, force: true });
}
