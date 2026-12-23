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
| Zone 2: Dockyard Control Plane (2-container compose.yaml)                   |
|   +-----------------------+  unix://   +--------------------------------+   |
|   | dockyard-caddy        |<---------->| dockyard (~150 MB Bun runtime) |   |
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

Run Dockyard on Linux, macOS, or Windows (WSL2 / Docker Desktop) with a single command, then complete the guided Setup Wizard in your browser:

- **Linux / macOS:** `./install.sh` (or `docker compose up -d`)
- **Windows:** `.\install.ps1` (or `docker compose up -d`)
- Open **Dockyard HQ** (`http://hq.localhost:8080` locally, or via the temporary Quick Tunnel URL) to connect GitHub, choose **Local** or **Cloudflare** mode, and pick **Maker** or **Pro** workflow defaults.

---

## Maker Mode vs Pro Mode

| Capability               | Maker Mode (Default)                                                          | Pro Mode                                                  |
| ------------------------ | ----------------------------------------------------------------------------- | --------------------------------------------------------- |
| Primary workflow         | Build on draft branch → preview → **Ship it** button in HQ                    | Standard GitHub PR review, CI checks, and merge to `main` |
| Protected `main`         | Enforced (3-layer gate: GitHub protection, webhook verification, deploy gate) | Enforced                                                  |
| Preview URLs             | `draft--<slug>.<domain>` (owner-only, auto-sleeps after 30 min idle)          | `pr-<N>--<slug>.<domain>` per pull request                |
| Exposure widening        | Requires explicit human approval in HQ before deploying                       | Requires explicit human approval in HQ before deploying   |
| Pre-public security gate | Required before exposing any app or path publicly                             | Required before exposing any app or path publicly         |

---

## Workspace Packages

| Package            | Description                                                                                                                                                                                                          |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@dockyard/core`   | Pure schemas (`app.yaml`, config), Drizzle SQLite schema & migrations, `age` secret vault, Cloudflare Access RS256 JWT verifier, Caddy & Cloudflare config generators, deploy/pentest gates, and adapter interfaces. |
| `@dockyard/engine` | Docker, Caddy, GitHub, Cloudflare, Backup, Janitor, and Pentest runtime adapters and orchestrators _(Phase 2)_.                                                                                                      |
| `@dockyard/hq`     | Dockyard HQ web dashboard, Setup Wizard, Address Book, internal auth/wake endpoints, and webhook handlers _(Phase 3–4)_.                                                                                             |
| `@dockyard/cli`    | `dockyard` / `dockyard.exe` CLI for local workflows, config export/import, and upgrades _(Phase 5)_.                                                                                                                 |

---

## Prerequisites

- [Bun](https://bun.sh/) `>= 1.2`
- Docker Engine / Docker Desktop (for runtime deployment & integration tests)
- Git + [Gitleaks](https://github.com/gitleaks/gitleaks) (for secret scanning)

## Development Commands

```bash
bun install          # Install workspace dependencies
bun run verify       # Run Biome lint + TypeScript typecheck + Bun unit tests
bun run lint         # Run Biome check
bun run lint:fix     # Auto-fix Biome formatting/lint issues
bun run typecheck    # Run strict TypeScript checking across all workspaces
bun run test         # Run test suite
```

## Documentation

- [Architecture Guide](docs/ARCHITECTURE.md)
- [`app.yaml` Contract Specification](docs/APP_YAML.md)
- [Security Model](docs/SECURITY.md)
- [AI Agent & Contributor Guide](AGENTS.md)

## License

MIT — see [LICENSE](LICENSE).
