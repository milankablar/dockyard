#!/usr/bin/env bun
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const VERSION = "2.0.0";
const CONFIG_PATH = path.join(os.homedir(), ".dockyard.json");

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

async function api<T>(method: string, route: string, body?: unknown): Promise<T> {
  const cfg = loadConfig();
  const res = await fetch(`${cfg.url.replace(/\/$/, "")}${route}`, {
    method,
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      "Content-Type": "application/json",
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const data = text ? (JSON.parse(text) as T & { error?: unknown }) : ({} as T);
  if (!res.ok) {
    fail(
      `HTTP ${res.status}: ${typeof (data as { error?: unknown }).error === "string" ? (data as { error: string }).error : text}`,
    );
  }
  return data;
}

function scaffoldNew(slug: string, kind: "web" | "app"): void {
  if (!/^[a-z0-9][a-z0-9-]*[a-z0-9]$/.test(slug)) {
    fail("Slug must be lowercase alphanumeric with hyphens (e.g. my-app)");
  }
  const starterDir = path.resolve(import.meta.dir, "..", "starters", kind);
  if (!fs.existsSync(starterDir)) {
    fail(`Starter "${kind}" not found at ${starterDir}`);
  }
  const destDir = path.resolve(process.cwd(), slug);
  if (fs.existsSync(destDir)) fail(`Directory already exists: ${destDir}`);

  fs.cpSync(starterDir, destDir, { recursive: true });
  for (const file of ["app.yaml", "package.json", "index.html", "AGENTS.md"]) {
    const p = path.join(destDir, file);
    if (!fs.existsSync(p)) continue;
    const updated = fs
      .readFileSync(p, "utf8")
      .replaceAll("__APP_SLUG__", slug)
      .replaceAll("my-app", slug);
    fs.writeFileSync(p, updated);
  }
  console.log(`Scaffolded ${kind} starter in ./${slug}`);
}

function printHelp(): void {
  console.log(`dockyard v${VERSION} — Personal Software Factory CLI

Usage:
  dockyard init <hq-url> <token>    Save HQ URL and API token to ~/.dockyard.json
  dockyard new <slug> [--web|--app] Scaffold a new repo from a Dockyard starter
  dockyard status                   Show HQ status and registered apps
  dockyard deploy <slug> [branch]   Deploy production container for an app
  dockyard preview <slug> <branch>  Deploy an isolated preview container
  dockyard rollback <slug>          Roll back an app to its previous deploy
  dockyard logs <slug>              Print recent container logs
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
      const token = args[2];
      if (!url || !token) fail("Usage: dockyard init <hq-url> <api-token>");
      fs.writeFileSync(CONFIG_PATH, `${JSON.stringify({ url, token }, null, 2)}\n`, {
        mode: 0o600,
      });
      console.log(`Saved config to ${CONFIG_PATH}`);
      return;
    }
    case "new": {
      const slug = args[1];
      if (!slug) fail("Usage: dockyard new <slug> [--web|--app]");
      const kind = args.includes("--web") ? "web" : "app";
      scaffoldNew(slug, kind);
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

await main();
