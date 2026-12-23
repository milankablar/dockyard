# Dockyard

**Open-source, self-hosted Personal Software Factory** — build, preview, ship, and share apps from any Docker host.

Dockyard gives a solo builder or small team a self-hosted platform where AI coding agents and humans can build apps in GitHub, preview every change safely, pass automated security & health checks, and ship to production with zero-downtime swaps, encrypted secrets, automatic backups, and one-click sharing.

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
|   | - 10 MB JSON logs     |            |  - Kali+LLM Pentest + Janitor  |   |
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

## Streamlined 2-Step Onboarding

Run Dockyard on Linux, macOS, Windows (Docker Desktop WSL2), or an Ubuntu 24.04 VPS with a single command, then complete the 2-step Setup Wizard in your browser:

- **Linux / macOS:** `./deploy/install.sh` (or `docker compose -f deploy/compose.yaml up -d`)
- **Windows:** `.\deploy\install.ps1` (or `docker compose -f deploy/compose.yaml up -d`)
- **Cloud VPS:** [`deploy/cloud-init.yaml`](deploy/cloud-init.yaml)
- Open the one-time setup link printed in logs (exchanged immediately for an `HttpOnly` `dockyard_setup` cookie):
  - **Step 1:** Choose **Local only (`*.localhost`)** (1-click auto-verify & enter HQ) or **Live on my domain (`*.yourdomain.dev`)**.
  - **Step 2 (Live only):** Connect your GitHub App and paste one scoped Cloudflare API token. Dockyard provisions your permanent tunnel, DNS, and Access policies, hands off seamlessly to `https://hq.<domain>`, authenticates via your Cloudflare Access owner JWT, runs all 6 health checks, and opens HQ.
- Back up your one-time `age` vault recovery key anytime from the non-blocking HQ banner (permanently sealed with `410 Gone` once confirmed).

See [docs/QUICKSTART.md](docs/QUICKSTART.md) for the full walkthrough.

---

## Unified App UI & Per-App Deploy Gate (`Fast` vs `Proper`)

Every app shares the exact same clean 4-tab interface (**Overview**, **Logs**, **Access & Security**, **Settings**) and action bar (**Open Live**, **Preview**, **Deploy**, **Rollback**). Per-app deploy strictness is controlled by a single **Deploy Gate** toggle:

| Capability               | `fast` Gate (Default)                                             | `proper` Gate                                              |
| ------------------------ | ----------------------------------------------------------------- | ---------------------------------------------------------- |
| Primary workflow         | 1-click **Deploy** / `dockyard deploy` and quick `draft` previews | Pull Request previews (`pr-<N>--<slug>`) + green CI checks |
| Protected `main`         | Enforced (branch protection, webhook verification, deploy gate)   | Enforced                                                   |
| Preview URLs             | `draft--<slug>.<domain>` (owner-only, auto-sleeps after 30m idle) | `pr-<N>--<slug>.<domain>` per pull request                 |
| Exposure widening        | Requires explicit owner approval in HQ before deploying           | Requires explicit owner approval in HQ before deploying    |
| Pre-public security gate | Required before exposing any app or path publicly                 | Required before exposing any app or path publicly          |

---

## Security Scanning (Built-in + Optional Kali & LLM API)

Every scan boots a throwaway staging container of your app on an isolated zero-egress `--internal` Docker network with disposable `/data` and dummy env stubs (never touching live production or `secrets.enc`):

1. **Built-in Deterministic Scanner (always on):** Scans client JS bundles for leaked secrets, checks `protected_paths` auth boundaries and spoofed identity headers, verifies security headers/cookies/CORS/open redirects, and checks sensitive files with SPA-fallback baseline comparison.
2. **Optional Ephemeral Kali + OpenAI-Compatible LLM Audit:** Configure any OpenAI-compatible endpoint (`baseUrl`, `model`, optional write-only API key in `AgeVault`) in **Settings → Security Scanner** to spin up a hardened ephemeral Kali container (`--cap-drop=ALL`, zero egress, zero secrets inside container) driven by a bounded tool loop against the isolated staging target.

---

## Workspace Structure

| Path              | Description                                                                                                                                                                                                     |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/core`   | `@dockyard/core` — Pure schemas (`app.yaml`, `SystemConfig`, `DeployGate`), Drizzle SQLite schema & migrations, `age` vault, Cloudflare Access RS256 JWT verifier, Caddy & Cloudflare generators, deploy gates. |
| `packages/engine` | `@dockyard/engine` — Docker, Caddy, GitHub, Cloudflare, Backup, Janitor, Built-in + Kali/LLM Pentest runtime adapters, and modular Hono RPC control plane (`routes/{setup,apps,groups,feedback,ops}.ts`).       |
| `packages/hq`     | `@dockyard/hq` — Dockyard HQ React 19 + Tailwind v4 web dashboard: 2-step Setup Wizard, 4-item nav (`Apps`, `People`, `Feedback`, `Settings`), unified Add App modal, 4-tab App Detail, 3-section Settings.     |
| `packages/cli`    | `@dockyard/cli` — Cross-platform standalone `dockyard` / `dockyard.exe` CLI with 7 core commands (`init`, `new`, `dev`, `deploy`, `status`, `logs`, `rollback`).                                                |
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
