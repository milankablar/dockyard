# Dockyard Architecture

Dockyard is a self-hosted **Personal Software Factory** designed to run cleanly on any Linux, macOS, or Windows (WSL2 / Docker Desktop) Docker host with a tiny memory footprint and fail-closed security defaults.

---

## 1. Three-Zone Architecture

### Zone 1 — Edge & Identity

- **Cloudflare Mode:** Managed `dockyard-cloudflared` tunnel connects outbound-only to Cloudflare's edge (no inbound ports required on the host). Cloudflare Access enforces identity at the edge for `hq.<domain>`, previews, `private`/`gated` apps, and `protected_paths`. Optional `lan_direct` mode adds a local `:443` listener on Caddy for fast LAN access.
- **Local Mode:** Zero external dependencies. Caddy listens on `:8080` and serves `hq.localhost`, `<slug>.localhost`, and `draft--<slug>.localhost` directly on the machine.

### Zone 2 — Control Plane (2-Container `compose.yaml`)

Dockyard's core runtime is intentionally minimal — **two containers**:

1. **`dockyard-caddy`** (`caddy:2-alpine`):
   - Serves as the single ingress router for HQ, production apps, and preview apps.
   - Admin API is bound exclusively to a Unix domain socket: `unix//run/caddy/admin.sock` (no TCP `:2019` exposed).
   - Writes structured JSON access logs to `caddy_logs` with 10 MB file rotation (`roll_size_mb: 10`, `roll_keep: 5`) consumed by Dockyard's hourly metrics aggregator.
2. **`dockyard`** (~150 MB Bun image):
   - Hosts Dockyard HQ (Web UI + API + webhooks), the internal forward-auth verifier (`/internal/auth`), the preview wake proxy (`/internal/wake/<id>`), the build/deploy engine, the SQLite WAL state store, the `age` encrypted secret vault, the nightly `restic` backup scheduler, the daily Janitor, and the pentest runner.
   - Communicates with `dockyard-caddy` over the shared `caddy_admin` named volume (`unix//run/caddy/admin.sock`).

### Zone 3 — Isolated App Runtime

- Every application gets its own `/28` isolated Docker bridge network (`net-<slug>`). Only `dockyard-caddy` attaches to app networks to route traffic; apps cannot talk directly to each other or to the Docker socket.
- Production containers are named `dockyard-<slug>-<sha>`.
- Preview containers are named `dockyard-preview-<slug>-<ref>`.

---

## 2. Cross-Platform Named Volumes (`VolumeOptions.Subpath`)

To work identically on Linux, macOS (Docker Desktop / OrbStack), and Windows (Docker Desktop / WSL2) without bind-mount permission drift or host path differences, Dockyard stores persistent state in Docker **named volumes** and mounts isolated per-app subpaths using Docker's `VolumeOptions.Subpath`:

| Volume          | Purpose                                                                                                                                        |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `dockyard_data` | Control-plane SQLite DB (`dockyard.db`), `secrets.enc`, backups, and per-app `/data` via `Subpath: "apps/<slug>"`                              |
| `dockyard_keys` | Isolated volume holding `master.key` (`0600`) — strictly separated from `dockyard_data` so data backups never contain the vault decryption key |
| `caddy_admin`   | Shared directory holding `/run/caddy/admin.sock`                                                                                               |
| `caddy_logs`    | Rotated 10 MB JSON access logs read by Dockyard's metrics pipeline                                                                             |
| `caddy_config`  | Caddy autosave / local TLS state                                                                                                               |

---

## 3. Tunnel Lifecycle: Quick → Permanent Auto-Swap

During first-run onboarding in Cloudflare Mode:

1. Dockyard starts `dockyard-cloudflared` in **Quick Tunnel** mode (`*.trycloudflare.com`) so the owner can open the Setup Wizard immediately from anywhere without pre-configuring DNS.
2. Once the owner provides a Cloudflare API token, account ID, zone/domain, and email in the Setup Wizard, Dockyard provisions the permanent named tunnel, wildcard DNS CNAME (`*.<domain>` → `<tunnelId>.cfargotunnel.com`), and Access policies.
3. Dockyard automatically swaps `dockyard-cloudflared` from the ephemeral Quick Tunnel to the permanent tunnel token and redirects the Setup Wizard to `https://hq.<domain>`.

---

## 4. Maker vs Pro Workflow & Protected `main`

Dockyard enforces a **3-layer protected-`main` workflow**:

1. **GitHub Branch Protection / Ruleset:** Direct pushes to `main` are blocked; changes arrive through PRs/draft branches.
2. **Webhook Verification:** GitHub webhooks verify HMAC-SHA256 signatures and record verified PR merge metadata (`commit_sha`, CI status).
3. **Engine Deploy Gate:** Before promoting a commit to production, Dockyard checks:
   - Verified PR merge (or approved Maker "Ship it" merge)
   - Required CI checks passed
   - All `env.required` variables present in the encrypted vault
   - No unapproved exposure widening (`private -> gated/public`, added `public_paths`, removed `protected_paths`)
   - Pre-public pentest gate passed if the app or any path is publicly exposed

---

## 5. Deployment Strategies & Rollback

### Stateless Apps (`db: none`) — Zero-Downtime Blue/Green

1. Build image `dockyard-<slug>:<sha>` and start new container `dockyard-<slug>-<sha>` on `net-<slug>`.
2. Poll `runtime.healthcheck` until healthy.
3. Atomically push updated Caddy JSON config via `POST /load` over `unix//run/caddy/admin.sock`.
4. Stop and remove the previous container (retaining previous image tag for instant rollback).

### SQLite Apps (`db: sqlite`) — Single-Writer + 5s Buffering + WAL-Safe Rollback

SQLite requires a single writer to avoid database corruption across concurrent containers:

1. Run an online WAL-safe SQLite `.backup` of the app's database and verify `PRAGMA integrity_check` before stopping the old container.
2. Configure Caddy's reverse proxy with `lb_try_duration: "5s"` and `lb_try_interval: "250ms"` so in-flight HTTP requests briefly buffer during the swap instead of returning HTTP `502`.
3. Gracefully stop the old container, start the new container mounted to the same `dockyard_data` subpath, and wait for `runtime.healthcheck`.
4. If the new container fails healthchecks, Dockyard automatically restores the pre-deploy `.backup` snapshot and restarts the previous image tag.

---

## 6. Auto-Sleeping Previews (`/internal/wake/<id>`)

- Every preview deployment (`draft--<slug>.<domain>` in Maker mode or `pr-<N>--<slug>.<domain>` in Pro mode) is strictly **owner-only** behind `forward_auth`.
- Dockyard tracks `last_active_at` from Caddy access logs. After **30 minutes** of inactivity, the Janitor stops the preview container (`status = 'sleeping'`) and switches its Caddy route upstream to `dockyard:3000/internal/wake/<deploymentId>`.
- On the next authenticated owner request, `/internal/wake/<id>` starts the stopped container, waits for healthcheck readiness, swaps Caddy back to the live preview upstream, and redirects seamlessly.

---

## 7. Observability, Backups, Maintenance & Upgrades

- **Log-Driven Metrics:** Caddy writes 10 MB rolled JSON logs to `caddy_logs`. Dockyard tails rotated logs into `metrics_hourly` (requests, 2xx/4xx/5xx counts, latency sum, p95, uptime checks) without running Prometheus or heavy agents.
- **Nightly Offsite Backups:** Scheduled `restic` snapshots back up `dockyard_data` (including WAL-safe SQLite `.backup` exports and `secrets.enc` ciphertext) to S3/R2/B2/SFTP. Because `dockyard_keys/master.key` is never inside `dockyard_data`, offsite backups cannot expose plaintext secrets on their own.
- **Daily Janitor:** Prunes dangling Docker images/build cache, enforces backup retention, sleeps idle previews (>30 min), and compacts expired audit/log artifacts.
- **Ephemeral `--upgrade` Sidecar:** `dockyard --upgrade` launches a short-lived updater sidecar container that pulls the new `dockyard` image, verifies digests, backs up `dockyard.db`, recreates the `dockyard` container cleanly, and self-removes.

---

## 8. Auth, Exposure Approval & Security Scanning

- **Fail-Closed Auth:** Caddy strips any client-supplied `X-Dockyard-User-Email` and `X-Dockyard-User-Role` headers on every request, then invokes `forward_auth` to `dockyard:3000/internal/auth`. In Cloudflare mode, Dockyard verifies the RS256 `Cf-Access-Jwt-Assertion` token using WebCrypto against Cloudflare's JWKS (`iss`, `aud`, `exp`, `nbf`, `kid`, signature) and evaluates the app's access policy before returning identity headers. Any verification failure fails closed (`401`/`403`).
- **Human-Approved Exposure Widening:** Any `app.yaml` change that broadens access (`private → gated/public`, `gated → public`, adds `public_paths`, or removes `protected_paths`) is held as `pending_exposure_json` until the owner explicitly approves it in HQ.
- **PentestAdapter Architecture:**
  - `builtin` (Tier A static/config/header checks + Tier B dynamic probes against an isolated `--internal` zero-egress test container with disposable `/data` and dummy env vars).
  - `remote` (pluggable external API scanner, opt-in via `remotePentestEnabled`).
  - Findings are fingerprinted deterministically (`rule + method + normalized path`), deduplicated across runs, auto-resolved when fixed, respect owner `suppressed` decisions, and can be filed directly as GitHub issues.
