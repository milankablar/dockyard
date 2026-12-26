# AGENTS.md — Dockyard Web App

This repository uses the **Dockyard `web` starter** (Vite + TypeScript + non-root `caddy:2-alpine`).

## Workflow

1. Create a feature branch (never push directly to `main`).
2. Run `bun run verify` (`lint`, `typecheck`, `test`, `build`); run `bun run test:e2e` only when UI, routes, or user flows change.
3. Open a PR — fast CI (`gitleaks` + `guardrails`) runs while Dockyard builds a live PR preview (`pr-N--<app>`).
4. Squash merge to `main` — Dockyard performs a cached production swap automatically.
5. Security pentesting is manual/on-demand in Dockyard HQ (run before switching an app to `public`).

## Contract Rules

- Keep `app.yaml` (`schema: 1`) valid (`runtime.port: 8080`, `runtime.healthcheck: /healthz`).
- Tag the GitHub repo with topic `dockyard` (`gh repo edit --add-topic dockyard`) to enable Dockyard Auto-Sync (registers `Private`, auto-wires webhooks, and auto-deploys; deleting in HQ strips the topic).
- Keep `Caddyfile` serving `200 {"ok":true,"sha":"..."}` on `/healthz` with `admin off` and `auto_https off`.
- Never build custom auth or per-app feedback drawers — Cloudflare Access handles access and Dockyard serves `/__dockyard/feedback.js`.
- Never commit `.env` files, tokens, or secrets.
