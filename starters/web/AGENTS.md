# AGENTS.md — Dockyard Web App

This repository uses the **Dockyard `web` starter** (Vite + TypeScript + non-root `caddy:2-alpine`).

## Contract Rules

- Keep `app.yaml` (`schema: 1`) valid (`runtime.port: 8080`, `runtime.healthcheck: /healthz`).
- Keep `Caddyfile` serving `200 {"ok":true,"sha":"..."}` on `/healthz` with `admin off` and `auto_https off`.
- Never push directly to `main` — work on `draft` (Maker Mode) or a feature branch PR (Pro Mode).
- Never commit `.env` files, tokens, or secrets.
- Run `bun run lint && bun run typecheck && bun run build` before pushing.
- See `docs/CRAFT.md` for craft and UX guidelines.
