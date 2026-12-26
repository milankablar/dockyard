# AGENTS.md — Dockyard v2 Contributor Guide

Dockyard v2 is intentionally lean (~2,850 LOC backend/CLI + ~1,600 LOC HQ UI, single Bun package). **Do not re-introduce monorepo bloat or hand-rolled primitives.**

## Layout

- `src/types.ts`, `src/db.ts`, `src/secrets.ts`, `src/app-yaml.ts`, `src/auth.ts`, `src/locks.ts`, `src/jobs.ts` — schemas, `bun:sqlite`, AES-256-GCM secrets, `jose` CF Access JWT auth, per-key locks, async job queue
- `src/docker.ts`, `src/caddy.ts`, `src/cloudflare.ts`, `src/github.ts`, `src/source.ts` — thin wrappers over `docker` CLI, Caddyfile Admin API, Cloudflare REST, `octokit`, and shallow `git` fetches
- `src/deploy.ts`, `src/setup.ts`, `src/sync.ts`, `src/events.ts`, `src/pentest.ts`, `src/feedback.ts`, `src/server.ts`, `src/index.ts` — deploy/preview engine, live setup & CF re-sync, GitHub topic auto-sync, webhook delivery, isolated Kali+OpenAI pentester, feedback widget, Hono API
- `src/cli.ts`, `src/starters.ts`, `src/client-job.ts` — standalone CLI, compile-time starter templates macro, and CLI async job poller
- `web/` — single-bundle React 19 + Tailwind CSS v4 HQ UI
- `deploy/` — `Dockerfile`, `Dockerfile.scanner`, `compose.yaml`, `install.sh`
- `starters/` — minimal `web/` and `app/` starters
- `.github/workflows/` — CI, GHCR multi-arch release, and reusable `@v1` workflows consumed by app repos

## Guardrails

- Strict TypeScript (`noExplicitAny`, `noNonNullAssertion`, `useImportType`). Keep `bun run verify` green.
- Never return plaintext secrets from APIs or write them to logs.
- Never weaken fail-closed Cloudflare Access JWT checks, webhook HMAC verification, or `--internal` zero-egress pentest isolation.
- Never push directly to `main` or pass `--no-verify`. Verify `gitleaks` is clean before opening a PR.
