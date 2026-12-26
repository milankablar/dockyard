# AGENTS.md — Dockyard Full-Stack App

This repository uses the **Dockyard `app` starter** (`Bun.serve` + Hono + React 19 + Tailwind CSS v4).

## Workflow

1. Create a feature branch (never push directly to `main`).
2. Run `bun run verify` (`lint`, `typecheck`, `test`, `build`); run `bun run test:e2e` only when UI, routes, or user flows change.
3. Open a PR — fast CI (`gitleaks` + `guardrails`) runs while Dockyard builds a live PR preview (`pr-N--<app>`).
4. Squash merge to `main` — Dockyard performs a cached production swap automatically.
5. Security pentesting is manual/on-demand in Dockyard HQ (run before switching an app to `public`).

## Contract Rules

- Keep `app.yaml` (`schema: 1`) valid (`runtime.port: 3000`, `runtime.healthcheck: /healthz`).
- Tag the GitHub repo with topic `dockyard` (`gh repo edit --add-topic dockyard`) to enable Dockyard Auto-Sync (registers `Private`, auto-wires webhooks, and auto-deploys; deleting in HQ strips the topic).
- Read authenticated user identity from `X-Dockyard-User-Email` (injected at the edge by Cloudflare Access + Caddy) — never build custom auth or per-app feedback drawers.
- Keep all browser/build packages (`react`, `vite`, `tailwindcss`, `typescript`, `@biomejs/biome`, Playwright) in `devDependencies`.
- Store persistent SQLite data under `/data/app.db` with `PRAGMA journal_mode = WAL;` and set `runtime.db: sqlite` in `app.yaml`.
- Never commit `.env` files, tokens, or secrets.
