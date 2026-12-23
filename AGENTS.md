# AGENTS.md — Contributor Guide for AI Agents

This document defines the architecture boundaries, coding conventions, and safety rules for AI agents and human contributors working on **Dockyard**.

## Workspace Structure

```text
dockyard/
├── docs/                  # Architecture, app.yaml spec, security model
├── packages/
│   ├── core/              # @dockyard/core — 100% pure logic, zero Docker/network I/O
│   ├── engine/            # @dockyard/engine — Docker, Caddy, GitHub, Cloudflare, Restic, Pentest runtime
│   ├── hq/                # @dockyard/hq — Web UI, API, webhooks, forward-auth, wake proxy
│   └── cli/               # @dockyard/cli — dockyard / dockyard.exe CLI
├── biome.json             # Formatter & linter config
├── tsconfig.base.json     # Strict TypeScript baseline
└── package.json           # Bun workspace root
```

## Strict Naming & Conventions

Always use **Dockyard** naming consistently:

- Packages: `@dockyard/core`, `@dockyard/engine`, `@dockyard/hq`, `@dockyard/cli`
- Containers: `dockyard`, `dockyard-caddy`, `dockyard-cloudflared`, `dockyard-<slug>-<sha>`, `dockyard-preview-<slug>-<ref>`
- Volumes: `dockyard_data`, `dockyard_keys`, `caddy_admin`, `caddy_logs`, `caddy_config`
- Forward-auth identity headers: `X-Dockyard-User-Email`, `X-Dockyard-User-Role`
- Environment variables: `DOCKYARD_*`
- App contract file: `app.yaml` (`schema: 1`)

## Package Purity & Single-Owner Boundaries

1. **`@dockyard/core` must stay pure:**
   - No Docker daemon calls, no outbound HTTP/network requests, no shell spawns.
   - All external dependencies are expressed via TypeScript interfaces in `packages/core/src/adapters/interfaces.ts`.
   - Everything in `@dockyard/core` must be deterministic and testable in milliseconds using in-memory fakes or temporary directories.
2. **Single-owner resource boundaries:**
   - Only the Caddy reconciler writes to Caddy Admin (`unix//run/caddy/admin.sock`).
   - Only the Cloudflare reconciler touches Dockyard-managed DNS/Tunnel/Access resources — never delete or mutate unmanaged resources (such as R2 buckets/records like `ship-assets`).
   - Only the `AgeVault` reads or writes `secrets.enc`, and its public listing API is strictly **write-only** (keys + timestamps + fingerprints, never plaintext secret values).

## Coding Standards

- TypeScript strict mode (`strict: true`, `noUncheckedIndexedAccess: true`, `verbatimModuleSyntax: true`).
- Zero `any` (`suspicious/noExplicitAny: error`) and zero non-null assertions (`style/noNonNullAssertion: error`).
- Use explicit `import type` for type-only imports.
- Prefer pure functions, discriminated unions, and Zod validation at every trust boundary.
- Keep `bun run verify` fast and green before every commit.

## Security & Secret Hygiene

- **Never** commit secrets, tokens, private keys, `.env` files, `master.key`, or `*.enc` files.
- **Never** log plaintext secret values, decrypted vault payloads, or raw authorization headers.
- **Never** bypass Git hooks (`--no-verify` is strictly forbidden).
- **Never** weaken fail-closed defaults in JWT verification, forward-auth, or deployment gates.

## Verification & PR Workflow

1. Create a feature branch from `main` (never push directly to `main`).
2. Run `bun run verify` (`biome check .` + `tsc --noEmit` + `bun test`) and ensure 0 errors.
3. Run `gitleaks detect --source . --verbose` to confirm zero secret findings.
4. Open a Pull Request via `gh pr create`, wait for GitHub Actions CI (`secret-scan` + `verify`) to pass, and merge cleanly.
