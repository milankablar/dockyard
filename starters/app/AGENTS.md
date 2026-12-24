# AGENTS.md — Dockyard Full-Stack App

This repository uses the **Dockyard `app` starter** (`Bun.serve` + Hono + React 19 + Tailwind CSS v4).

## Contract Rules

- Keep `app.yaml` (`schema: 1`) valid (`runtime.port: 3000`, `runtime.healthcheck: /healthz`).
- Read authenticated user identity from `X-Dockyard-User-Email` (injected at the edge by Cloudflare Access + Caddy) — never build custom auth or per-app feedback drawers.
- Keep all browser/build packages (`react`, `vite`, `tailwindcss`, `typescript`, `@biomejs/biome`, Playwright) in `devDependencies`.
- Store persistent SQLite data under `/data/app.db` with `PRAGMA journal_mode = WAL;` and set `runtime.db: sqlite` in `app.yaml`.
- Never push directly to `main` — work on a feature branch and open a PR.
- Run `bun run lint && bun run typecheck && bun run build` (and dual Desktop/Mobile Playwright E2E) before pushing.
