# Dockyard

**Lean, self-hosted Personal Software Factory** (~2,500 lines of TypeScript) — deploy, preview, lock down, monitor, and pentest your apps from any Docker host.

## Quickstart (60 seconds)

```bash
git clone https://github.com/milankablar/dockyard.git
cd dockyard
./deploy/install.sh
```

Open **`http://hq.localhost:8080`** and choose:

- **Local (`*.localhost`)**: 1-click instant HQ.
- **Live Domain (`*.yourdomain.dev`)**: paste a GitHub PAT + scoped Cloudflare API token -> Dockyard provisions your Cloudflare Tunnel, wildcard DNS, and Cloudflare Access gate automatically.

## How It Works (Native Primitives, Zero Bloat)

| Concern                | Primitive                                                                                                                                                                                                                          |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Queue & State**      | **GitHub Issues + Labels** (`feedback`, `scope`, `build`, `auto-ship` -> `working`, `needs-input`, `pr-open`) + injected `/__dockyard/feedback.js` widget                                                                          |
| **Hosting & Previews** | **`docker` CLI** + generated **`Caddyfile`** (`caddy:2-alpine`) + **`cloudflared`** (zero open host ports, isolated per-app networks, hardened non-root containers)                                                                |
| **Access & Secrets**   | **Cloudflare Access** (`Private` / `Email allow-list` / `Public`, verified with `jose`) + AES-256-GCM write-only env store                                                                                                         |
| **Pentest**            | Isolated `--internal` Docker network + throwaway app copy + ephemeral scanner (`deploy/Dockerfile.scanner` with `nuclei`, `ffuf`, `nmap`, `curl`) + any **OpenAI-compatible LLM** (e.g. Qwen4 uncensored) -> 1-click GitHub Issues |
| **Control Panel**      | Single **Bun + Hono + `bun:sqlite`** server + React/Tailwind HQ UI                                                                                                                                                                 |

## App Contract (`app.yaml`)

```yaml
schema: 1
name: my-app
runtime:
  port: 3000
  healthcheck: /healthz
  db: sqlite # none | sqlite (mounts /data)
  memory: 512m
access:
  default: private # private | allowlist | public
feedback: true # serves same-origin /__dockyard/feedback.js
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
