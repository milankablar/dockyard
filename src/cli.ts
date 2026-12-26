#!/usr/bin/env bun
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import pkg from "../package.json";
import { waitForJob } from "./client-job.ts";
import { templates } from "./starters.ts" with { type: "macro" };
import { SlugSchema } from "./types.ts";

const VERSION = pkg.version;
const CONFIG_PATH = process.env.DOCKYARD_CONFIG ?? path.join(os.homedir(), ".dockyard.json");

interface CliConfig {
  url: string;
  token: string;
}

function loadConfig(): CliConfig {
  if (!fs.existsSync(CONFIG_PATH)) {
    fail("Not configured. Run: dockyard init <hq-url> <api-token>");
  }
  return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8")) as CliConfig;
}

function fail(msg: string): never {
  console.error(`error: ${msg}`);
  process.exit(1);
}

function authHeaders(cfg: CliConfig, json = true): Record<string, string> {
  return {
    ...(process.env.CF_ACCESS_CLIENT_ID && process.env.CF_ACCESS_CLIENT_SECRET
      ? {
          "CF-Access-Client-Id": process.env.CF_ACCESS_CLIENT_ID,
          "CF-Access-Client-Secret": process.env.CF_ACCESS_CLIENT_SECRET,
        }
      : {}),
    ...(process.env.CF_ACCESS_TOKEN
      ? { Cookie: `CF_Authorization=${process.env.CF_ACCESS_TOKEN}` }
      : {}),
    Authorization: `Bearer ${cfg.token}`,
    ...(json ? { "Content-Type": "application/json" } : {}),
  };
}

async function api<T>(method: string, route: string, body?: unknown): Promise<T> {
  const cfg = loadConfig();
  const res = await fetch(`${cfg.url.replace(/\/$/, "")}${route}`, {
    method,
    redirect: "manual",
    signal: AbortSignal.timeout(60000),
    headers: authHeaders(cfg, true),
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!res.headers.get("content-type")?.includes("application/json"))
    fail(
      "Expected HQ JSON. Check the URL and supply a Cloudflare Access session via CF_ACCESS_TOKEN for Live HQ.",
    );
  const text = await res.text();
  const data = text ? (JSON.parse(text) as T & { error?: unknown }) : ({} as T);
  if (!res.ok) {
    fail(
      `HTTP ${res.status}: ${typeof (data as { error?: unknown }).error === "string" ? (data as { error: string }).error : text}`,
    );
  }
  if (
    res.status === 202 &&
    typeof data === "object" &&
    data &&
    "job" in data &&
    typeof data.job === "string"
  )
    return waitForJob<T>(data.job, route, (url) => api("GET", url));
  return data;
}

function scaffoldNew(slug: string, kind: "web" | "app", sqlite: boolean): void {
  const parsed = SlugSchema.safeParse(slug);
  if (!parsed.success) fail(parsed.error.issues[0]?.message ?? "Invalid slug");
  if (sqlite && kind === "web") fail("SQLite requires the app starter");
  const starter = templates()[kind];
  if (sqlite) {
    starter["app.yaml"] = String(starter["app.yaml"]).replace("db: none", "db: sqlite");
    starter.Dockerfile = String(starter.Dockerfile).replace(
      "USER bun",
      "ENV DOCKYARD_DATABASE_PATH=/data/app.db\nUSER bun",
    );
  }
  const dest = path.resolve(process.cwd(), slug);
  if (fs.existsSync(dest)) fail(`Directory already exists: ${dest}`);
  fs.mkdirSync(dest);
  for (const [file, text] of Object.entries(starter)) {
    const target = path.join(dest, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(
      target,
      text.replaceAll(/my-dockyard-app|my-web-app|my-app|__APP_SLUG__/g, slug),
      { flag: "wx" },
    );
  }
  console.log(`Scaffolded ${kind} starter in ./${slug}`);
}

function printHelp(): void {
  console.log(`dockyard v${VERSION} — Personal Software Factory CLI

Usage:
  dockyard init <hq-url> <token>    Save HQ URL and API token to ~/.dockyard.json
  dockyard new <slug> [--web|--app] [--db] Scaffold a new repo from a Dockyard starter
  dockyard status                   Show HQ status and registered apps
  dockyard deploy <slug> [branch]   Deploy production container for an app
  dockyard preview <slug> <branch>  Deploy an isolated preview container
  dockyard rollback <slug>          Roll back an app to its previous deploy
  dockyard logs <slug>              Print recent container logs
  dockyard backup <slug> [-o file]  Download a SQLite backup archive (.tar)
  dockyard pentest <slug>           Run isolated Kali + LLM pentest against an app
  dockyard --version                Print CLI version`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0];

  if (!cmd || cmd === "-h" || cmd === "--help") {
    printHelp();
    return;
  }
  if (cmd === "-v" || cmd === "--version") {
    console.log(`dockyard ${VERSION}`);
    return;
  }

  switch (cmd) {
    case "init": {
      const url = args[1];
      const token = process.env.DOCKYARD_TOKEN ?? args[2];
      if (!url || !token) fail("Usage: dockyard init <hq-url> <api-token>");
      const parsed = new URL(url);
      if (
        parsed.protocol !== "https:" &&
        !["127.0.0.1", "localhost", "hq.localhost"].includes(parsed.hostname)
      )
        fail("Use HTTPS for Live HQ");
      fs.writeFileSync(CONFIG_PATH, `${JSON.stringify({ url, token }, null, 2)}\n`, {
        mode: 0o600,
      });
      fs.chmodSync(CONFIG_PATH, 0o600);
      console.log(`Saved config to ${CONFIG_PATH}`);
      return;
    }
    case "new": {
      const slug = args[1];
      if (!slug) fail("Usage: dockyard new <slug> [--web|--app]");
      const kind = args.includes("--web") ? "web" : "app";
      scaffoldNew(slug, kind, args.includes("--db"));
      return;
    }
    case "status": {
      const status = await api<{ mode: string; domain: string; commitSha: string }>(
        "GET",
        "/api/status",
      );
      const { apps } = await api<{
        apps: Array<{ slug: string; status: string; accessMode: string; liveUrl: string }>;
      }>("GET", "/api/apps");
      console.log(`Dockyard (${status.mode}) — ${status.domain} [${status.commitSha.slice(0, 7)}]`);
      if (apps.length === 0) {
        console.log("No apps registered yet.");
        return;
      }
      for (const a of apps) {
        console.log(
          `  ${a.slug.padEnd(22)} ${a.status.padEnd(10)} ${a.accessMode.padEnd(10)} ${a.liveUrl}`,
        );
      }
      return;
    }
    case "deploy": {
      const slug = args[1];
      if (!slug) fail("Usage: dockyard deploy <slug> [branch]");
      const res = await api<{ deploy: { id: string; url: string; sha: string } }>(
        "POST",
        `/api/apps/${encodeURIComponent(slug)}/deploy`,
        { kind: "prod", ref: args[2] },
      );
      console.log(`Deployed ${slug} (${res.deploy.sha.slice(0, 8)}) -> ${res.deploy.url}`);
      return;
    }
    case "preview": {
      const slug = args[1];
      const ref = args[2];
      if (!slug || !ref) fail("Usage: dockyard preview <slug> <branch>");
      const res = await api<{ deploy: { id: string; url: string; sha: string } }>(
        "POST",
        `/api/apps/${encodeURIComponent(slug)}/deploy`,
        { kind: "preview", ref },
      );
      console.log(`Preview ready (${res.deploy.sha.slice(0, 8)}) -> ${res.deploy.url}`);
      return;
    }
    case "rollback": {
      const slug = args[1];
      if (!slug) fail("Usage: dockyard rollback <slug>");
      const res = await api<{ deploy: { sha: string; url: string } }>(
        "POST",
        `/api/apps/${encodeURIComponent(slug)}/rollback`,
      );
      console.log(`Rolled back ${slug} to ${res.deploy.sha.slice(0, 8)} -> ${res.deploy.url}`);
      return;
    }
    case "logs": {
      const slug = args[1];
      if (!slug) fail("Usage: dockyard logs <slug>");
      const res = await api<{ logs: string }>("GET", `/api/apps/${encodeURIComponent(slug)}/logs`);
      console.log(res.logs);
      return;
    }
    case "backup": {
      const slug = args[1];
      if (!slug) fail("Usage: dockyard backup <slug> [-o <file>]");
      const outFlag = args.findIndex((a) => a === "-o" || a === "--output");
      const outPath = outFlag !== -1 ? args[outFlag + 1] : `${slug}-backup.tar`;
      if (!outPath) fail("Missing output file path after -o");
      const cfg = loadConfig();
      const res = await fetch(
        `${cfg.url.replace(/\/$/, "")}/api/apps/${encodeURIComponent(slug)}/backup`,
        {
          method: "GET",
          redirect: "manual",
          signal: AbortSignal.timeout(120_000),
          headers: authHeaders(cfg, false),
        },
      );
      if (!res.ok) {
        const text = await res.text();
        fail(`HTTP ${res.status}: ${text}`);
      }
      const buf = new Uint8Array(await res.arrayBuffer());
      fs.writeFileSync(outPath, buf);
      console.log(`Saved SQLite backup to ${outPath} (${buf.byteLength} bytes)`);
      return;
    }
    case "pentest": {
      const slug = args[1];
      if (!slug) fail("Usage: dockyard pentest <slug>");
      console.log(`Running isolated pentest against ${slug}...`);
      const res = await api<{
        scan: { id: string; status: string; findings: Array<{ severity: string; title: string }> };
      }>("POST", `/api/apps/${encodeURIComponent(slug)}/pentest`);
      console.log(`Scan ${res.scan.id}: ${res.scan.status} (${res.scan.findings.length} findings)`);
      for (const f of res.scan.findings) {
        console.log(`  [${f.severity.toUpperCase()}] ${f.title}`);
      }
      return;
    }
    default:
      fail(`Unknown command "${cmd}". Run "dockyard --help".`);
  }
}

await main().catch((e) => fail(e instanceof Error ? e.message : "Request failed"));
