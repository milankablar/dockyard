# Dockyard

**Lean, self-hosted Personal Software Factory** (~2,850 LOC backend/CLI + ~1,600 LOC HQ UI, single Bun package) — deploy, preview, lock down, monitor, and pentest your apps from any Docker host.

## Quickstart (60 seconds)

```bash
git clone https://github.com/milankablar/dockyard.git
cd dockyard
./deploy/install.sh
```

Open **`http://localhost:8080`** (or **`http://hq.localhost:8080`**, or forward port `8080` over SSH to your host) and complete the 4-field live setup:

- **Root Domain**, **Owner Email**, **GitHub Token (PAT)**, and a **5-scope Cloudflare API Token** (one-click pre-filled link in the form) -> Dockyard provisions your Cloudflare Tunnel, wildcard DNS, and Cloudflare Access gate automatically, then hands off to **`https://hq.<yourdomain>`** with your one-time CLI API token and GitHub webhook secret.

### Automatic Deploys & PR Previews (GitHub Webhook)

Point a GitHub repository (or organization) webhook to:

- **Payload URL:** `https://hq.<yourdomain>/api/webhooks/github`
- **Content type:** `application/json`
- **Secret:** the webhook secret shown after setup
- **Events:** `Pushes` + `Pull requests`

Merges to an app's default branch trigger a zero-downtime swap; open/updated PRs spin up auto-sleeping preview containers (`pr-N--<slug>.<yourdomain>`; manual `dockyard preview` uses `<branch>--<slug>.<yourdomain>`).

### GitHub Auto-Sync (`dockyard` topic)

Tag any owned repository containing a root `app.yaml` (`schema: 1`) with the **`dockyard`** GitHub topic and Dockyard auto-discovers it every 2 minutes (or on demand via **Sync GitHub** in HQ), registers it fail-closed as `private`, wires its webhook, and deploys immediately unless `env.required` secrets are pending. Deleting an app in HQ removes the `dockyard` topic so it is not re-added.

## How It Works (Native Primitives, Zero Bloat)

| Concern                | Native Primitive                                                                                                                                                                                          | Where It Runs                                                                                                                                  |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| **Queue & State**      | **GitHub Issues + Labels** (`feedback`, `scope`, `build`, `auto-ship` -> `working`, `needs-input`, `pr-open`) + `/__dockyard/feedback.js`                                                                 | **GitHub** (source of truth) · **Dockyard** (writes issues, reads pulse)                                                                       |
| **Build & Verify**     | Coding agent worktrees + fast static starter CI (`reusable-gitleaks`, `reusable-guardrails`, `reusable-auto-merge`) + Playwright                                                                          | **Local dev box** (AI build + interactive QA) · **GitHub Actions CI** (fast static merge gate) · **Dockyard Server** (cached container builds) |
| **Hosting & Previews** | **`docker` CLI** + generated **`Caddyfile`** (`caddy:2-alpine`) + **`cloudflared`**                                                                                                                       | **Dockyard Server** (zero open host ports, isolated per-app networks, non-root containers)                                                     |
| **Access & Secrets**   | **Cloudflare Access** (`Private` / `Email allow-list` / `Public`, verified with `jose`) + AES-256-GCM write-only env store                                                                                | **Dockyard Server + Cloudflare Edge**                                                                                                          |
| **Pentest**            | Isolated `--internal` Docker network + throwaway app copy + ephemeral scanner (`deploy/Dockerfile.scanner` with `nuclei`, `ffuf`, `nmap`, `curl`) + any **OpenAI-compatible LLM** (e.g. Qwen4 uncensored) | **Dockyard Server** -> files Issues in **GitHub**                                                                                              |
| **Control Panel**      | Single **Bun + Hono + `bun:sqlite`** server + React/Tailwind HQ UI                                                                                                                                        | **Dockyard Server** (`hq.<domain>`)                                                                                                            |

## App Contract (`app.yaml`)

```yaml
schema: 1
name: my-app
runtime:
  port: 3000
  healthcheck: /healthz
  db: sqlite # none | sqlite (mounts /data)
  memory: 512m
env:
  required: [] # e.g. [OPENAI_API_KEY] (must be set in HQ before prod deploy)
access:
  default: private # private | allowlist | public
  public_paths: [] # optional public route exceptions (e.g. [/api/public/*])
feedback: true # serves same-origin /__dockyard/feedback.js
```

## CLI

```bash
bun run build:cli
./dist/dockyard init https://hq.yourdomain.dev <api-token>
./dist/dockyard new my-app --app --db # or --web for static sites (--db adds SQLite)
./dist/dockyard status
./dist/dockyard deploy my-app
./dist/dockyard preview my-app feat-branch
./dist/dockyard backup my-app -o my-app-backup.tar
./dist/dockyard pentest my-app
./dist/dockyard logs my-app
./dist/dockyard rollback my-app
```

## Development

```bash
bun install
bun run verify     # Biome lint + strict tsc + unit tests
bun run build      # Build HQ web UI + server bundle
bun run build:cli  # Compile standalone dockyard CLI
bun run test:e2e   # Dual Desktop (1440x900) + Mobile (390x844) Playwright E2E
```

## License

MIT — see [LICENSE](LICENSE).
