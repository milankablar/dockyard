# Dockyard

**Open-source, self-hosted Personal Software Factory** — build, preview, ship, and share apps from any Docker host.

Dockyard gives a solo builder or small maker team a self-hosted platform where AI coding agents and humans can build apps in GitHub, preview every draft safely, pass automated security & health checks, and ship to production with zero-downtime swaps, encrypted secrets, automatic backups, and one-click sharing.

---

## 3-Zone Architecture

```text
+-----------------------------------------------------------------------------+
| Zone 1: Edge & Identity (Cloudflare Tunnel + Access, or Local *.localhost)  |
|   hq.<domain> | <slug>.<domain> | draft--<slug>.<domain> | custom domains   |
+--------------------------------------+--------------------------------------+
                                       |
                                       v
+-----------------------------------------------------------------------------+
| Zone 2: Dockyard Control Plane (2-container deploy/compose.yaml)            |
|   +-----------------------+  unix://   +--------------------------------+   |
|   | dockyard-caddy        |<---------->| dockyard (oven/bun:1-slim)     |   |
|   | (caddy:2-alpine)      | admin.sock |  - HQ Web UI & REST API        |   |
|   | - Reverse proxy       |            |  - Forward-auth JWT gate       |   |
|   | - Header anti-spoof   |            |  - Build/Deploy/Preview Engine |   |
|   | - 5s swap buffering   |            |  - SQLite WAL + age vault      |   |
|   | - 10 MB JSON logs     |            |  - Pentest + Restic + Janitor  |   |
|   +-----------+-----------+            +---------------+----------------+   |
+---------------|----------------------------------------|--------------------+
                |                                        | Docker API
                v                                        v
+-----------------------------------------------------------------------------+
| Zone 3: Isolated App Runtime (per-app /28 networks, hardened containers)    |
|   dockyard-<slug>-<sha>     (production, non-root, cap-drop=ALL, pids=256)  |
|   dockyard-preview-<slug>-* (owner-only previews, auto-sleep after 30m)     |
|   dockyard-cloudflared      (optional managed Cloudflare Tunnel container)  |
+-----------------------------------------------------------------------------+
```

---

## Single-Flow Onboarding

Run Dockyard on Linux, macOS, Windows (Docker Desktop WSL2), or an Ubuntu 24.04 VPS with a single command, then complete the guided Setup Wizard in your browser:

- **Linux / macOS:** `./deploy/install.sh` (or `docker compose -f deploy/compose.yaml up -d`)
- **Windows:** `.\deploy\install.ps1` (or `docker compose -f deploy/compose.yaml up -d`)
- **Cloud VPS:** [`deploy/cloud-init.yaml`](deploy/cloud-init.yaml)
- Open **Dockyard HQ** (`http://hq.localhost:8080/setup?token=...` locally, or via the temporary Quick Tunnel URL) to save your vault recovery key, choose **Local** or **Cloudflare** mode, connect GitHub, and start shipping.

See [docs/QUICKSTART.md](docs/QUICKSTART.md) for the full walkthrough.

---

## Maker Mode vs Pro Mode

| Capability               | Maker Mode (Default)                                                          | Pro Mode                                                  |
| ------------------------ | ----------------------------------------------------------------------------- | --------------------------------------------------------- |
| Primary workflow         | Build on `draft` branch -> preview -> **Publish** button / `dockyard publish` | Standard GitHub PR review, CI checks, and merge to `main` |
| Protected `main`         | Enforced (3-layer gate: GitHub protection, webhook verification, deploy gate) | Enforced                                                  |
| Preview URLs             | `draft--<slug>.<domain>` (owner-only, auto-sleeps after 30 min idle)          | `pr-<N>--<slug>.<domain>` per pull request                |
| Exposure widening        | Requires explicit human approval in HQ before deploying                       | Requires explicit human approval in HQ before deploying   |
| Pre-public security gate | Required before exposing any app or path publicly                             | Required before exposing any app or path publicly         |

---

## Workspace Structure

| Path              | Description                                                                                                                                                                                                     |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/core`   | `@dockyard/core` — Pure schemas (`app.yaml`, config), Drizzle SQLite schema & migrations, `age` secret vault, Cloudflare Access RS256 JWT verifier, Caddy & Cloudflare config generators, deploy/pentest gates. |
| `packages/engine` | `@dockyard/engine` — Docker, Caddy, GitHub, Cloudflare, Backup, Janitor, Pentest runtime adapters, and typed Hono RPC control plane server.                                                                     |
| `packages/hq`     | `@dockyard/hq` — Dockyard HQ React 19 + Tailwind v4 web dashboard, Setup Wizard, Address Book, Feedback Inbox, Security Center, and Doctor UI.                                                                  |
| `packages/cli`    | `@dockyard/cli` — Cross-platform standalone `dockyard` / `dockyard.exe` CLI (`init`, `new`, `clone`, `dev`, `save`, `publish`, `status`, `logs`, `rollback`, `doctor`, `config`, `upgrade`, `unlock`).          |
| `starters/`       | Production starters: `starters/web` (`caddy:2-alpine` non-root static SPA) and `starters/app` (`oven/bun:1-slim` non-root Bun + Hono + React 19 + Tailwind v4 + optional SQLite WAL & WebSockets).              |
| `guides/`         | One-page craft guides (`guides/game.md`, `guides/app.md`, `guides/custom.md`) copied into new apps as `docs/CRAFT.md`.                                                                                          |
| `deploy/`         | Lean multi-stage `Dockerfile`, 2-service `compose.yaml`, `install.sh`, `install.ps1`, and `cloud-init.yaml`.                                                                                                    |

---

## Development Commands

```bash
bun install          # Install workspace dependencies
bun run verify       # Run Biome lint + TypeScript typecheck + Bun unit tests
bun run build:hq     # Build Dockyard HQ SPA bundle
bun run build:cli    # Compile standalone native CLI binary (packages/cli/dist/dockyard)
bun run test:e2e     # Run live Docker + Caddy + Pentest + HQ Playwright E2E suite
```

## Documentation

- [Quickstart & Onboarding Guide](docs/QUICKSTART.md)
- [Architecture Guide](docs/ARCHITECTURE.md)
- [`app.yaml` Contract Specification](docs/APP_YAML.md)
- [Security Model](docs/SECURITY.md)
- [AI Agent & Contributor Guide](AGENTS.md)

## License

MIT — see [LICENSE](LICENSE).
