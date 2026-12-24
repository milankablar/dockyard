import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { serializeAppYaml } from "@dockyard/core";
import type { NewCommandOptions, StarterArchetype } from "./types.ts";

const EMBEDDED_CRAFT_GUIDES: Record<"game" | "app" | "custom", string> = {
  game: `# Browser Game Craft Guide

Build fast, tactile browser games that ship in seconds on **Dockyard**.

- **Fixed-timestep physics, variable-rate render**: clamp \`dt <= 50ms\` and step physics at 60Hz.
- **Mobile touch + desktop first-class**: support keyboard + pointer + touch (\`touch-action: none\`, \`>= 44px\` controls).
- **Asset budget**: target < 5 MB initial load and < 1.5s Time-to-First-Playable.
- **Healthcheck**: keep \`GET /healthz\` returning \`200 {"ok":true,"sha":"..."}\`.
- **Multiplayer & saves**: use \`--app --ws --db\`, store SQLite WAL in \`/data/app.db\`, and read \`X-Dockyard-User-Email\` / \`X-Dockyard-User-Role\`.
- **Built-in feedback**: keep \`feedback: true\` in \`app.yaml\` and open the widget from your game's menu/footer via \`window.dockyardFeedback?.open()\` (script uses \`data-mode="manual"\` so no floating pill blocks the canvas).
`,
  app: `# Full-Stack Personal App Craft Guide

Build crisp, low-maintenance personal and small-team web apps for **Dockyard**.

- **Zero custom auth**: read trusted \`X-Dockyard-User-Email\` and \`X-Dockyard-User-Role\` headers injected by Dockyard.
- **SQLite WAL in \`/data\`**: set \`runtime.db: sqlite\` in \`app.yaml\`, open \`/data/app.db\` with \`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;\`, and close cleanly on \`SIGTERM\`.
- **Lean runtime image**: keep React, Vite, Tailwind, TypeScript, Biome, and Playwright strictly inside \`devDependencies\`.
- **Dual-viewport quality bar**: verify \`1280x800\` desktop and \`390x844\` mobile with zero horizontal overflow and zero console errors.
- **Built-in feedback**: keep \`feedback: true\` in \`app.yaml\` to enable \`/__dockyard/feedback.js\`, or trigger the modal programmatically with \`window.dockyardFeedback?.open()\`.
`,
  custom: `# Custom Polyglot Stack Craft Guide

Dockyard builds and runs any stack obeying the 5-point standards contract:

1. Root \`app.yaml\` (\`schema: 1\`) declaring \`runtime.port\`, \`runtime.healthcheck\`, \`runtime.db\`, \`runtime.memory\`, \`env\`, and \`access\`.
2. Root \`Dockerfile\` accepting \`ARG SOURCE_COMMIT=dev\` and running as a non-root \`USER\`.
3. \`GET /healthz\` returning \`HTTP 200 {"ok":true,"sha":"..."}\` within 30 seconds.
4. Persistent state stored strictly under \`/data\`.
5. Identity read from \`X-Dockyard-User-Email\` and \`X-Dockyard-User-Role\` (never roll custom auth).
`,
};

function selectGuideKey(archetype: StarterArchetype): "game" | "app" | "custom" {
  if (archetype === "game") {
    return "game";
  }
  if (archetype === "custom") {
    return "custom";
  }
  return "app";
}

function loadCraftGuide(archetype: StarterArchetype, guidesDir?: string): string {
  const key = selectGuideKey(archetype);
  const candidates = [
    guidesDir ? join(guidesDir, `${key}.md`) : null,
    resolve(process.cwd(), "guides", `${key}.md`),
  ].filter((p): p is string => Boolean(p));

  for (const filePath of candidates) {
    if (existsSync(filePath)) {
      return readFileSync(filePath, "utf8");
    }
  }
  return EMBEDDED_CRAFT_GUIDES[key];
}

function writeProjectFile(rootDir: string, relPath: string, content: string): void {
  const fullPath = join(rootDir, relPath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content, "utf8");
}

function buildReusableCiWorkflow(slug: string, port: number): string {
  return `name: CI

on:
  push:
    branches: [main, draft]
  pull_request:

permissions:
  contents: write
  pull-requests: write

jobs:
  secret-scan:
    uses: milankablar/dockyard/.github/workflows/reusable-gitleaks.yml@main

  guardrails:
    uses: milankablar/dockyard/.github/workflows/reusable-guardrails.yml@main

  docker-smoke:
    uses: milankablar/dockyard/.github/workflows/reusable-docker-smoke.yml@main
    with:
      app-slug: ${slug}
      port: ${port}
      healthcheck-path: /healthz

  auto-merge:
    if: github.event_name == 'pull_request'
    needs: [secret-scan, guardrails, docker-smoke]
    uses: milankablar/dockyard/.github/workflows/reusable-auto-merge.yml@main
`;
}

function scaffoldWebStarter(targetDir: string, opts: NewCommandOptions): string[] {
  const files: Array<[string, string]> = [];

  const appYaml = serializeAppYaml({
    schema: 1,
    name: opts.slug,
    feedback: true,
    runtime: {
      port: 8080,
      healthcheck: "/healthz",
      db: "none",
      memory: "128m",
    },
    env: { required: [], optional: [] },
    access: {
      default: "private",
      public_paths: [],
      protected_paths: [],
    },
    template: {
      id: "web",
      archetype: opts.archetype,
    },
  });

  files.push(["app.yaml", appYaml]);
  files.push([".gitattributes", "* text=auto eol=lf\n"]);
  files.push([
    ".gitignore",
    "node_modules/\ndist/\n.env\n.env.*\nplaywright-report/\ntest-results/\n",
  ]);
  files.push([
    ".dockerignore",
    "node_modules\ndist\n.git\n.env\n.env.*\nplaywright-report\ntest-results\n",
  ]);
  files.push([
    "Caddyfile",
    `{
  admin off
  auto_https off
}

:8080 {
  root * /srv
  encode zstd gzip

  handle /healthz {
    header Content-Type "application/json; charset=utf-8"
    header Cache-Control "no-store"
    respond \`{"ok":true,"sha":"{$DOCKYARD_COMMIT:dev}"}\` 200
  }

  handle {
    header X-Content-Type-Options "nosniff"
    header Referrer-Policy "strict-origin-when-cross-origin"
    header X-Frame-Options "SAMEORIGIN"
    try_files {path} /index.html
    file_server
  }
}
`,
  ]);
  files.push([
    "Dockerfile",
    `FROM oven/bun:1-slim AS builder
WORKDIR /src

COPY package.json ./
RUN bun install

COPY . .
RUN bun run build

FROM caddy:2-alpine
ARG SOURCE_COMMIT=dev
ENV DOCKYARD_COMMIT=\${SOURCE_COMMIT}

RUN adduser -D -u 10001 appuser \\
  && mkdir -p /srv /config/caddy /data/caddy \\
  && chown -R appuser:appuser /srv /config/caddy /data/caddy

COPY Caddyfile /etc/caddy/Caddyfile
COPY --from=builder --chown=appuser:appuser /src/dist /srv

USER appuser
EXPOSE 8080

CMD ["caddy", "run", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]
`,
  ]);

  const devDeps: Record<string, string> = {
    "@biomejs/biome": "^2.0.0",
    "@playwright/test": "^1.52.0",
    typescript: "^5.8.3",
    vite: "^6.3.5",
  };
  if (opts.react) {
    devDeps["@types/react"] = "^19.1.4";
    devDeps["@types/react-dom"] = "^19.1.4";
    devDeps["@vitejs/plugin-react"] = "^4.5.0";
    devDeps.react = "^19.1.0";
    devDeps["react-dom"] = "^19.1.0";
  }
  if (opts.singlefile) {
    devDeps["vite-plugin-singlefile"] = "^2.2.0";
  }

  const pkg = {
    name: opts.slug,
    version: "0.1.0",
    private: true,
    type: "module",
    scripts: {
      dev: "vite --host 0.0.0.0 --port 8080",
      build: "vite build",
      preview: "vite preview --host 0.0.0.0 --port 8080",
      lint: "biome check .",
      typecheck: "tsc --noEmit",
      test: "bun test",
      "test:e2e": "playwright test",
    },
    devDependencies: devDeps,
  };
  files.push(["package.json", `${JSON.stringify(pkg, null, 2)}\n`]);

  files.push([
    "biome.json",
    `${JSON.stringify(
      {
        $schema: "https://biomejs.dev/schemas/2.0.0/schema.json",
        files: { ignoreUnknown: true },
        formatter: { enabled: true, indentStyle: "space", indentWidth: 2, lineWidth: 100 },
        linter: { enabled: true, rules: { recommended: true } },
      },
      null,
      2,
    )}\n`,
  ]);

  files.push([
    "tsconfig.json",
    `${JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "bundler",
          ...(opts.react ? { jsx: "react-jsx" } : {}),
          strict: true,
          noUncheckedIndexedAccess: true,
          noEmit: true,
          skipLibCheck: true,
          lib: ["ES2022", "DOM", "DOM.Iterable"],
        },
        include: ["src", "vite.config.ts"],
      },
      null,
      2,
    )}\n`,
  ]);

  const viteImports: string[] = ['import { defineConfig } from "vite";'];
  const vitePlugins: string[] = [];
  if (opts.react) {
    viteImports.unshift('import react from "@vitejs/plugin-react";');
    vitePlugins.push("react()");
  }
  if (opts.singlefile) {
    viteImports.unshift('import { viteSingleFile } from "vite-plugin-singlefile";');
    vitePlugins.push("viteSingleFile()");
  }
  files.push([
    "vite.config.ts",
    `${viteImports.join("\n")}

export default defineConfig({
  ${vitePlugins.length > 0 ? `plugins: [${vitePlugins.join(", ")}],\n  ` : ""}server: {
    port: 8080,
    host: "0.0.0.0",
  },
  build: {
    outDir: "dist",
    sourcemap: false,
  },
});
`,
  ]);

  const entryScript = opts.react ? "/src/main.tsx" : "/src/main.ts";
  const feedbackScriptTag =
    opts.archetype === "game"
      ? '<script src="/__dockyard/feedback.js" data-mode="manual" defer></script>'
      : '<script src="/__dockyard/feedback.js" defer></script>';
  files.push([
    "index.html",
    `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${opts.slug}</title>
  </head>
  <body>
    <main id="app"></main>
    <script type="module" src="${entryScript}"></script>
    ${feedbackScriptTag}
  </body>
</html>
`,
  ]);

  files.push([
    "src/style.css",
    `:root {
  color-scheme: dark;
  font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  background: #090d16;
  color: #e2e8f0;
}

* {
  box-sizing: border-box;
}

body {
  margin: 0;
  min-height: 100dvh;
  display: grid;
  place-items: center;
  padding: 1.5rem;
}

.card {
  width: min(100%, 30rem);
  border: 1px solid #1e293b;
  background: #0f172a;
  border-radius: 1rem;
  padding: 2rem;
}

.badge {
  display: inline-block;
  font-size: 0.75rem;
  font-weight: 600;
  text-transform: uppercase;
  color: #38bdf8;
  background: rgba(56, 189, 248, 0.12);
  border: 1px solid rgba(56, 189, 248, 0.3);
  border-radius: 999px;
  padding: 0.25rem 0.75rem;
}

button {
  border: 1px solid #38bdf8;
  background: #0284c7;
  color: #fff;
  font-weight: 600;
  padding: 0.65rem 1.25rem;
  border-radius: 0.6rem;
  cursor: pointer;
}
`,
  ]);

  if (opts.react) {
    files.push([
      "src/App.tsx",
      `import { useState } from "react";

export function App() {
  const [clicks, setClicks] = useState(0);

  return (
    <section className="card">
      <span className="badge">${opts.slug}</span>
      <h1>Ready to ship.</h1>
      <p>React + Vite static bundle served by non-root Caddy with SPA fallback.</p>
      <button type="button" onClick={() => setClicks((c) => c + 1)}>
        Clicks: {clicks}
      </button>
    </section>
  );
}
`,
    ]);
    files.push([
      "src/main.tsx",
      `import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./style.css";

const rootEl = document.getElementById("app");
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
`,
    ]);
  } else {
    files.push([
      "src/main.ts",
      `import "./style.css";

const root = document.querySelector<HTMLElement>("#app");

if (root) {
  let clicks = 0;

  const render = () => {
    root.innerHTML = \`
      <section class="card">
        <span class="badge">${opts.slug}</span>
        <h1>Ready to ship.</h1>
        <p>Static Vite + TypeScript bundle served by non-root Caddy with SPA fallback.</p>
        <button id="counter-btn" type="button">Clicks: \${clicks}</button>
      </section>
    \`;
    root.querySelector<HTMLButtonElement>("#counter-btn")?.addEventListener("click", () => {
      clicks += 1;
      render();
    });
  };

  render();
}
`,
    ]);
  }

  files.push([
    "tests/smoke.spec.ts",
    `import { expect, test } from "@playwright/test";

const BASE_URL = process.env.APP_URL ?? "http://127.0.0.1:8080";

for (const viewport of [
  { name: "desktop", width: 1280, height: 800 },
  { name: "mobile", width: 390, height: 844 },
]) {
  test(\`renders cleanly on \${viewport.name}\`, async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(err.message));
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.goto(BASE_URL, { waitUntil: "networkidle" });
    await expect(page.locator("h1")).toBeVisible();
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    );
    expect(overflow).toBe(false);
    expect(errors).toEqual([]);
  });
}
`,
  ]);

  files.push([
    "AGENTS.md",
    `# AGENTS.md — ${opts.slug}

This repository uses the **Dockyard \`web\` starter** (Vite + TypeScript + non-root \`caddy:2-alpine\`).

- Keep \`app.yaml\` (\`schema: 1\`) valid (\`runtime.port: 8080\`, \`runtime.healthcheck: /healthz\`).
- Never push directly to \`main\` — push to \`draft\` (\`dockyard save\`) or open a Pull Request.
- Never commit secrets or \`.env\` files.
- Run \`bun run lint && bun run typecheck && bun run build\` before pushing.
- Follow \`docs/CRAFT.md\`.
`,
  ]);

  files.push([".github/workflows/ci.yml", buildReusableCiWorkflow(opts.slug, 8080)]);

  for (const [rel, content] of files) {
    writeProjectFile(targetDir, rel, content);
  }
  return files.map(([rel]) => rel);
}

function scaffoldAppStarter(targetDir: string, opts: NewCommandOptions): string[] {
  const files: Array<[string, string]> = [];
  const useReact = !opts.vanilla;

  const appYaml = serializeAppYaml({
    schema: 1,
    name: opts.slug,
    feedback: true,
    runtime: {
      port: 3000,
      healthcheck: "/healthz",
      db: opts.db ? "sqlite" : "none",
      memory: "512m",
    },
    env: { required: [], optional: [] },
    access: {
      default: "private",
      public_paths: [],
      protected_paths: [],
    },
    template: {
      id: "app",
      archetype: opts.archetype,
    },
  });

  files.push(["app.yaml", appYaml]);
  files.push([".gitattributes", "* text=auto eol=lf\n"]);
  files.push([
    ".gitignore",
    "node_modules/\ndist/\ndist-server/\n.env\n.env.*\n*.db\n*.db-wal\n*.db-shm\nplaywright-report/\ntest-results/\n",
  ]);
  files.push([
    ".dockerignore",
    "node_modules\ndist\ndist-server\n.git\n.env\n.env.*\n*.db\nplaywright-report\ntest-results\n",
  ]);
  files.push([
    "Dockerfile",
    `FROM oven/bun:1-slim AS builder
WORKDIR /src

COPY package.json ./
RUN bun install

COPY . .
RUN bun run build:client && bun run build:server

FROM oven/bun:1-slim AS runtime
ARG SOURCE_COMMIT=dev
ENV NODE_ENV=production \\
  PORT=3000 \\
  DOCKYARD_COMMIT=\${SOURCE_COMMIT} \\
  DOCKYARD_STATIC_DIR=/app/public

WORKDIR /app
RUN mkdir -p /data /app/public && chown -R bun:bun /data /app

COPY --from=builder --chown=bun:bun /src/dist-server /app/server
COPY --from=builder --chown=bun:bun /src/dist /app/public

USER bun
EXPOSE 3000

CMD ["bun", "run", "/app/server/index.js"]
`,
  ]);

  const dependencies: Record<string, string> = {
    hono: "^4.7.7",
  };
  if (opts.db) {
    dependencies["drizzle-orm"] = "^0.44.0";
  }

  const devDependencies: Record<string, string> = {
    "@biomejs/biome": "^2.0.0",
    "@playwright/test": "^1.52.0",
    "@tailwindcss/vite": "^4.1.7",
    "@types/bun": "^1.2.15",
    tailwindcss: "^4.1.7",
    typescript: "^5.8.3",
    vite: "^6.3.5",
  };
  if (useReact) {
    devDependencies["@types/react"] = "^19.1.4";
    devDependencies["@types/react-dom"] = "^19.1.4";
    devDependencies["@vitejs/plugin-react"] = "^4.5.0";
    devDependencies.react = "^19.1.0";
    devDependencies["react-dom"] = "^19.1.0";
  }

  const pkg = {
    name: opts.slug,
    version: "0.1.0",
    private: true,
    type: "module",
    scripts: {
      dev: "bun --watch src/server/index.ts",
      "dev:client": "vite --host 0.0.0.0 --port 5173",
      build: "bun run build:client && bun run build:server",
      "build:client": "vite build",
      "build:server": "bun build src/server/index.ts --outdir dist-server --target bun --minify",
      start: "bun run dist-server/index.js",
      lint: "biome check .",
      typecheck: "tsc --noEmit",
      test: "bun test",
      "test:e2e": "playwright test",
    },
    dependencies,
    devDependencies,
  };
  files.push(["package.json", `${JSON.stringify(pkg, null, 2)}\n`]);

  files.push([
    "biome.json",
    `${JSON.stringify(
      {
        $schema: "https://biomejs.dev/schemas/2.0.0/schema.json",
        files: { ignoreUnknown: true },
        formatter: { enabled: true, indentStyle: "space", indentWidth: 2, lineWidth: 100 },
        linter: { enabled: true, rules: { recommended: true } },
      },
      null,
      2,
    )}\n`,
  ]);

  files.push([
    "tsconfig.json",
    `${JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "bundler",
          ...(useReact ? { jsx: "react-jsx" } : {}),
          strict: true,
          noUncheckedIndexedAccess: true,
          noEmit: true,
          skipLibCheck: true,
          types: ["bun"],
          lib: ["ES2022", "DOM", "DOM.Iterable"],
        },
        include: ["src", "vite.config.ts"],
      },
      null,
      2,
    )}\n`,
  ]);

  files.push([
    "vite.config.ts",
    `${useReact ? 'import react from "@vitejs/plugin-react";\n' : ""}import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [${useReact ? "react(), " : ""}tailwindcss()],
  server: {
    port: 5173,
    host: "0.0.0.0",
    proxy: {
      "/api": "http://127.0.0.1:3000",
      "/healthz": "http://127.0.0.1:3000",${opts.ws ? '\n      "/ws": { target: "ws://127.0.0.1:3000", ws: true },' : ""}
    },
  },
  build: {
    outDir: "dist",
    sourcemap: false,
  },
});
`,
  ]);

  const clientEntry = useReact ? "/src/client/main.tsx" : "/src/client/main.ts";
  const feedbackScriptTag =
    opts.archetype === "game"
      ? '<script src="/__dockyard/feedback.js" data-mode="manual" defer></script>'
      : '<script src="/__dockyard/feedback.js" defer></script>';
  files.push([
    "index.html",
    `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${opts.slug}</title>
  </head>
  <body class="bg-slate-950 text-slate-100 antialiased">
    <div id="root"></div>
    <script type="module" src="${clientEntry}"></script>
    ${feedbackScriptTag}
  </body>
</html>
`,
  ]);

  files.push(["src/client/index.css", '@import "tailwindcss";\n']);

  if (opts.db) {
    files.push([
      "src/server/db.ts",
      `import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { desc } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";

export const itemsTable = sqliteTable("items", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  createdAt: text("created_at").notNull(),
});

const dbPath = process.env.DATABASE_PATH ?? "/data/app.db";
mkdirSync(dirname(dbPath), { recursive: true });

const sqlite = new Database(dbPath, { create: true });
sqlite.exec("PRAGMA journal_mode = WAL;");
sqlite.exec("PRAGMA busy_timeout = 5000;");
sqlite.exec("PRAGMA foreign_keys = ON;");
sqlite.exec(\`
  CREATE TABLE IF NOT EXISTS items (
    id TEXT PRIMARY KEY NOT NULL,
    title TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
\`);

export const db = drizzle(sqlite, { schema: { itemsTable } });

export function listItems() {
  return db.select().from(itemsTable).orderBy(desc(itemsTable.createdAt)).all();
}

export function insertItem(title: string) {
  const row = {
    id: crypto.randomUUID(),
    title,
    createdAt: new Date().toISOString(),
  };
  db.insert(itemsTable).values(row).run();
  return row;
}

export function closeDb(): void {
  try {
    sqlite.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    sqlite.close();
  } catch {
    // Ignore close errors during shutdown
  }
}
`,
    ]);
  }

  const dbImports = opts.db ? 'import { closeDb, insertItem, listItems } from "./db";\n' : "";
  const inMemoryStore = opts.db
    ? ""
    : `interface Item {
  id: string;
  title: string;
  createdAt: string;
}

const items: Item[] = [];
`;
  const getItemsHandler = opts.db
    ? 'app.get("/api/items", (c) => c.json({ items: listItems() }, 200));'
    : 'app.get("/api/items", (c) => c.json({ items }, 200));';
  const postItemsHandler = opts.db
    ? `app.post("/api/items", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { title?: unknown } | null;
  const title = typeof body?.title === "string" ? body.title.trim() : "";
  if (!title || title.length > 200) {
    return c.json({ error: "Title must be 1-200 characters" }, 400);
  }
  const entry = insertItem(title);
  return c.json({ ok: true, item: entry }, 201);
});`
    : `app.post("/api/items", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { title?: unknown } | null;
  const title = typeof body?.title === "string" ? body.title.trim() : "";
  if (!title || title.length > 200) {
    return c.json({ error: "Title must be 1-200 characters" }, 400);
  }
  const entry: Item = {
    id: crypto.randomUUID(),
    title,
    createdAt: new Date().toISOString(),
  };
  items.unshift(entry);
  return c.json({ ok: true, item: entry }, 201);
});`;

  const serveBlock = opts.ws
    ? `const server = Bun.serve<{ email: string }>({
  hostname: "0.0.0.0",
  port,
  fetch(req, srv) {
    const url = new URL(req.url);
    if (url.pathname === "/ws") {
      const email = req.headers.get("x-dockyard-user-email") ?? "local@localhost";
      if (srv.upgrade(req, { data: { email } })) {
        return undefined;
      }
      return new Response("WebSocket upgrade failed", { status: 400 });
    }
    return app.fetch(req);
  },
  websocket: {
    open(ws) {
      ws.subscribe("room");
      ws.send(JSON.stringify({ type: "welcome", email: ws.data.email }));
    },
    message(ws, message) {
      const payload = typeof message === "string" ? message : new TextDecoder().decode(message);
      server.publish("room", JSON.stringify({ type: "message", from: ws.data.email, payload }));
    },
    close(ws) {
      ws.unsubscribe("room");
    },
  },
});`
    : `const server = Bun.serve({
  hostname: "0.0.0.0",
  port,
  fetch: app.fetch,
});`;

  files.push([
    "src/server/index.ts",
    `import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import { Hono } from "hono";
${dbImports}
const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
};

${inMemoryStore}const commitSha = process.env.DOCKYARD_COMMIT ?? process.env.SOURCE_COMMIT ?? "dev";
const staticDir = resolve(process.env.DOCKYARD_STATIC_DIR ?? join(process.cwd(), "dist"));

function isInsideDir(candidate: string, parent: string): boolean {
  return candidate === parent || candidate.startsWith(\`\${parent}\${sep}\`);
}

const app = new Hono();

app.use("*", async (c, next) => {
  await next();
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Referrer-Policy", "strict-origin-when-cross-origin");
  c.header("X-Frame-Options", "SAMEORIGIN");
});

app.get("/healthz", (c) => {
  return c.json({ ok: true, sha: commitSha${opts.db ? ', db: "sqlite"' : ""}${opts.ws ? ", ws: true" : ""} }, 200);
});

app.get("/api/me", (c) => {
  const email = c.req.header("x-dockyard-user-email") ?? "local@localhost";
  const role = c.req.header("x-dockyard-user-role") ?? "owner";
  return c.json({ email, role }, 200);
});

${getItemsHandler}

${postItemsHandler}

app.all("/api/*", (c) => c.json({ error: "Not found" }, 404));

app.get("*", (c) => {
  if (existsSync(staticDir)) {
    const cleanRel = c.req.path.replace(/^\\/+/, "");
    if (cleanRel && !cleanRel.includes("..")) {
      const candidate = resolve(staticDir, cleanRel);
      if (isInsideDir(candidate, staticDir) && existsSync(candidate) && statSync(candidate).isFile()) {
        const ext = extname(candidate).toLowerCase();
        return new Response(readFileSync(candidate), {
          status: 200,
          headers: {
            "Content-Type": MIME_BY_EXT[ext] ?? "application/octet-stream",
            "Cache-Control": cleanRel.startsWith("assets/")
              ? "public, max-age=31536000, immutable"
              : "no-cache",
          },
        });
      }
    }
    const indexPath = join(staticDir, "index.html");
    if (existsSync(indexPath)) {
      return c.html(readFileSync(indexPath, "utf8"), 200);
    }
  }
  return c.text("${opts.slug} server", 200);
});

const port = Number.parseInt(process.env.PORT ?? "3000", 10) || 3000;

${serveBlock}

process.on("SIGTERM", () => {
  server.stop(true);
  ${opts.db ? "closeDb();\n  " : ""}process.exit(0);
});

console.log(\`[${opts.slug}] Listening on http://0.0.0.0:\${server.port} (sha: \${commitSha})\`);
`,
  ]);

  if (useReact) {
    files.push([
      "src/client/main.tsx",
      `import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./index.css";

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
`,
    ]);
    files.push([
      "src/client/App.tsx",
      `import { type FormEvent, useCallback, useEffect, useState } from "react";

interface UserInfo {
  email: string;
  role: string;
}

interface Item {
  id: string;
  title: string;
  createdAt: string;
}

export function App() {
  const [user, setUser] = useState<UserInfo | null>(null);
  const [items, setItems] = useState<Item[]>([]);
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);

  const loadData = useCallback(async () => {
    const [meRes, itemsRes] = await Promise.all([fetch("/api/me"), fetch("/api/items")]);
    if (meRes.ok) {
      setUser((await meRes.json()) as UserInfo);
    }
    if (itemsRes.ok) {
      const data = (await itemsRes.json()) as { items: Item[] };
      setItems(data.items);
    }
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const handleCreate = async (e: FormEvent) => {
    e.preventDefault();
    const clean = title.trim();
    if (!clean) {
      return;
    }
    setBusy(true);
    try {
      const res = await fetch("/api/items", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: clean }),
      });
      if (res.ok) {
        setTitle("");
        await loadData();
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="mx-auto flex min-h-dvh max-w-2xl flex-col gap-6 px-4 py-10">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-4">
        <div>
          <span className="inline-block rounded-full border border-sky-500/30 bg-sky-500/10 px-3 py-0.5 text-xs font-medium text-sky-400">
            ${opts.slug}
          </span>
          <h1 className="mt-2 text-2xl font-semibold tracking-tight text-white">
            Full-Stack Workspace
          </h1>
        </div>
        {user && (
          <div className="rounded-lg border border-slate-800 bg-slate-900 px-3 py-2 text-right text-xs">
            <div className="font-medium text-slate-200">{user.email}</div>
            <div className="uppercase tracking-wider text-slate-400">{user.role}</div>
          </div>
        )}
      </header>

      <form onSubmit={handleCreate} className="flex gap-2">
        <input
          type="text"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="Add an item..."
          className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-white placeholder:text-slate-500 focus:border-sky-500 focus:outline-none"
        />
        <button
          type="submit"
          disabled={busy}
          className="rounded-lg bg-sky-600 px-4 py-2 text-sm font-medium text-white hover:bg-sky-500 disabled:opacity-50"
        >
          {busy ? "Saving..." : "Add"}
        </button>
      </form>

      <section className="space-y-2">
        {items.length === 0 ? (
          <p className="rounded-lg border border-dashed border-slate-800 p-6 text-center text-sm text-slate-400">
            No items yet. Add one above to test the API.
          </p>
        ) : (
          items.map((item) => (
            <div
              key={item.id}
              className="flex items-center justify-between rounded-lg border border-slate-800 bg-slate-900/60 px-4 py-3 text-sm"
            >
              <span className="text-slate-100">{item.title}</span>
              <span className="font-mono text-xs text-slate-500">
                {new Date(item.createdAt).toLocaleTimeString()}
              </span>
            </div>
          ))
        )}
      </section>
    </main>
  );
}
`,
    ]);
  } else {
    files.push([
      "src/client/main.ts",
      `import "./index.css";

interface Item {
  id: string;
  title: string;
  createdAt: string;
}

const root = document.getElementById("root");

async function init() {
  if (!root) return;
  const [meRes, itemsRes] = await Promise.all([fetch("/api/me"), fetch("/api/items")]);
  const user = meRes.ok ? ((await meRes.json()) as { email: string; role: string }) : null;
  const data = itemsRes.ok ? ((await itemsRes.json()) as { items: Item[] }) : { items: [] };

  root.innerHTML = \`
    <main class="mx-auto flex min-h-dvh max-w-2xl flex-col gap-6 px-4 py-10">
      <header class="flex items-center justify-between border-b border-slate-800 pb-4">
        <div>
          <span class="rounded-full border border-sky-500/30 bg-sky-500/10 px-3 py-0.5 text-xs text-sky-400">${opts.slug}</span>
          <h1 class="mt-2 text-2xl font-semibold text-white">Vanilla App Workspace</h1>
        </div>
        <div class="text-right text-xs text-slate-400">\${user ? user.email : "local@localhost"}</div>
      </header>
      <p class="text-sm text-slate-400">Items loaded: \${data.items.length}</p>
    </main>
  \`;
}

void init();
`,
    ]);
  }

  files.push([
    "tests/smoke.spec.ts",
    `import { expect, test } from "@playwright/test";

const BASE_URL = process.env.APP_URL ?? "http://127.0.0.1:3000";

test("healthz returns HTTP 200 ok", async ({ request }) => {
  const res = await request.get(\`\${BASE_URL}/healthz\`);
  expect(res.status()).toBe(200);
  const body = (await res.json()) as { ok: boolean; sha: string };
  expect(body.ok).toBe(true);
  expect(typeof body.sha).toBe("string");
});

for (const viewport of [
  { name: "desktop", width: 1280, height: 800 },
  { name: "mobile", width: 390, height: 844 },
]) {
  test(\`renders cleanly on \${viewport.name}\`, async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(err.message));
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.goto(BASE_URL, { waitUntil: "networkidle" });
    await expect(page.locator("h1")).toBeVisible();
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth,
    );
    expect(overflow).toBe(false);
    expect(errors).toEqual([]);
  });
}
`,
  ]);

  files.push([
    "AGENTS.md",
    `# AGENTS.md — ${opts.slug}

This repository uses the **Dockyard \`app\` starter** (Bun.serve + Hono + ${useReact ? "React 19" : "Vanilla TS"} + Tailwind CSS v4${opts.db ? " + SQLite WAL" : ""}${opts.ws ? " + WebSockets" : ""}).

- Keep \`app.yaml\` (\`schema: 1\`) valid (\`runtime.port: 3000\`, \`runtime.healthcheck: /healthz\`).
- Read user identity strictly from \`X-Dockyard-User-Email\` and \`X-Dockyard-User-Role\` headers.
- Keep all browser/build libraries inside \`devDependencies\`.
- Never push directly to \`main\` — push to \`draft\` (\`dockyard save\`) or open a Pull Request.
- Run \`bun run lint && bun run typecheck && bun run build\` before pushing.
- Follow \`docs/CRAFT.md\`.
`,
  ]);

  files.push([".github/workflows/ci.yml", buildReusableCiWorkflow(opts.slug, 3000)]);

  for (const [rel, content] of files) {
    writeProjectFile(targetDir, rel, content);
  }
  return files.map(([rel]) => rel);
}

export interface ScaffoldResult {
  targetDir: string;
  files: string[];
}

export function scaffoldNewApp(
  opts: NewCommandOptions,
  cwd: string,
  guidesDir?: string,
): ScaffoldResult {
  const targetDir = opts.dir ? resolve(cwd, opts.dir) : resolve(cwd, opts.slug);
  mkdirSync(targetDir, { recursive: true });

  const files =
    opts.template === "web"
      ? scaffoldWebStarter(targetDir, opts)
      : scaffoldAppStarter(targetDir, opts);

  const craftGuide = loadCraftGuide(opts.archetype, guidesDir);
  writeProjectFile(targetDir, "docs/CRAFT.md", craftGuide);
  files.push("docs/CRAFT.md");

  return { targetDir, files };
}
