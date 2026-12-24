# AGENTS.md — Dockyard Web App

This repository uses the **Dockyard `web` starter** (Vite + TypeScript + non-root `caddy:2-alpine`).

## Contract Rules

- Keep `app.yaml` (`schema: 1`) valid (`runtime.port: 8080`, `runtime.healthcheck: /healthz`).
- Keep `Caddyfile` serving `200 {"ok":true,"sha":"..."}` on `/healthz` with `admin off` and `auto_https off`.
- Never build custom auth or per-app feedback drawers — Cloudflare Access handles access and Dockyard serves `/__dockyard/feedback.js`.
- Never push directly to `main` — work on a feature branch and open a PR.
- Never commit `.env` files, tokens, or secrets.
- Run `bun run lint && bun run typecheck && bun run build` before pushing.
