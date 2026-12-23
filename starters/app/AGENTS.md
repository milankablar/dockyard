# AGENTS.md — Dockyard Full-Stack App

This repository uses the **Dockyard `app` starter** (flat single-package `Bun.serve` + Hono + React 19 + Tailwind CSS v4).

## Contract Rules

- Keep `app.yaml` (`schema: 1`) valid (`runtime.port: 3000`, `runtime.healthcheck: /healthz`).
- Read identity strictly from `X-Dockyard-User-Email` and `X-Dockyard-User-Role` headers — never install custom authentication frameworks.
- Keep all browser/build packages (`react`, `vite`, `tailwindcss`, `typescript`, `@biomejs/biome`, Playwright) strictly inside `devDependencies`.
- Store any persistent SQLite database under `/data/app.db` with `PRAGMA journal_mode = WAL;` and set `runtime.db: sqlite` in `app.yaml`.
- Never push directly to `main` — work on `draft` (Maker Mode) or a feature branch PR (Pro Mode).
- Run `bun run lint && bun run typecheck && bun run build` before pushing.
- See `docs/CRAFT.md` for architecture and dual-viewport guidelines.
