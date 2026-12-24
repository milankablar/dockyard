# Full-Stack Personal App Craft Guide

Build crisp, low-maintenance personal and small-team web apps for **Dockyard** using the flat single-package Bun + Hono + React + Tailwind + SQLite architecture.

## Architecture Baseline

```text
app/
├── app.yaml              # Dockyard contract (schema: 1)
├── Dockerfile            # Multi-stage oven/bun:1-slim, non-root USER bun
├── src/
│   ├── server/           # Bun.serve + Hono API + static SPA fallback
│   └── client/           # React 19 + Tailwind CSS v4 (built by Vite)
├── tests/
│   └── smoke.spec.ts     # Dual-viewport Playwright smoke test
└── package.json          # Client libs in devDependencies, lean server runtime
```

## Identity & Access (Zero Custom Auth)

- **Never install Better Auth, Lucia, NextAuth, or custom password tables.**
- Dockyard enforces authentication at the edge (`Cloudflare Access` + `Caddy forward_auth`) and injects verified headers on every authenticated request:
  - `X-Dockyard-User-Email` — verified user email (lowercased)
  - `X-Dockyard-User-Role` — `owner` or `member`
- Read these headers in server route handlers (`c.req.header("x-dockyard-user-email")`). Dockyard strips any client-supplied copies of these headers before proxying.
- Configure visibility (`private`, `gated`, `public`) and path exceptions (`public_paths`, `protected_paths`) declaratively in `app.yaml`.

## SQLite Persistence (`/data/app.db`)

- Set `runtime.db: sqlite` in `app.yaml` whenever the app stores state on disk.
- Store the database strictly inside `/data` (e.g. `/data/app.db`). The container root filesystem is ephemeral; only `/data` persists across deploys and backups.
- Always initialize SQLite with WAL mode and a busy timeout:

  ```ts
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA foreign_keys = ON;");
  ```
- Handle `SIGTERM` cleanly by closing the SQLite connection so Dockyard's pre-swap backup and graceful stop complete without WAL corruption.

## Dependency & Image Hygiene

- Place **all browser/build-only packages** (`react`, `react-dom`, `vite`, `tailwindcss`, `@tailwindcss/vite`, `typescript`, `@biomejs/biome`, Playwright) in `devDependencies`.
- Bundle the server (`bun build src/server/index.ts --target bun --minify`) and client (`vite build`) in the builder stage so the runtime container (`oven/bun:1-slim`, `USER bun`) stays lean (~130–220 MB).
- Validate all request bodies at trust boundaries with Zod.
- Never log secrets, authorization headers, or environment variables.

## Built-In Feedback Widget

- New apps enable `feedback: true` in `app.yaml` and load `<script src="/__dockyard/feedback.js" defer></script>` for a zero-config same-origin feedback button.
- Add `data-mode="manual"` to hide the floating pill and trigger the modal from your own UI with `window.dockyardFeedback?.open()`.

## Dual-Viewport Quality Bar

1. Every view must work cleanly at both **Desktop (`1280x800`)** and **Mobile (`390x844`)** with zero horizontal scroll (`scrollWidth <= innerWidth`).
2. Expose `GET /healthz` returning `HTTP 200` `{ "ok": true, "sha": process.env.DOCKYARD_COMMIT ?? "dev" }`.
3. Keep `bun run lint && bun run typecheck && bun test` green before pushing to `draft` or opening a PR.
