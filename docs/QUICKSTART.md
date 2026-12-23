# Dockyard Quickstart

Get your self-hosted **Personal Software Factory** running in under two minutes on Linux, macOS, Windows (Docker Desktop WSL2), or any Ubuntu 24.04 VPS.

---

## 1. Boot Dockyard

### Linux & macOS

```bash
curl -fsSL https://raw.githubusercontent.com/milankablar/dockyard/main/deploy/install.sh | bash
```

### Windows (PowerShell + Docker Desktop WSL2)

```powershell
irm https://raw.githubusercontent.com/milankablar/dockyard/main/deploy/install.ps1 | iex
```

### Ubuntu 24.04 Cloud VPS (`cloud-init`)

Paste [`deploy/cloud-init.yaml`](../deploy/cloud-init.yaml) into your VPS provider's User Data field. No inbound firewall ports (80/443) need to be opened — Dockyard uses outbound Cloudflare Tunnels.

---

## 2. Complete the Single-Flow Setup Wizard

When Dockyard boots for the first time, it automatically generates an isolated X25519 `age` master key in the `dockyard_keys` volume and prints two one-time setup links (valid 60 minutes):

- **Local Machine:** `http://hq.localhost:8080/setup?token=...`
- **Headless VPS (Quick Tunnel):** `https://<random>.trycloudflare.com/setup?token=...`

Need a fresh link later? Run:

```bash
docker exec dockyard bun run /app/server.js --setup-token
```

Inside the Setup Wizard:

1. **Choose Mode:**
   - **Local Mode (`*.localhost`)**: Zero accounts required; build, preview, and test apps locally right away.
   - **Live Mode (Cloudflare Tunnel + Access)**: Paste a scoped Cloudflare API token to wire DNS, Tunnel, and Zero Trust Access automatically (swapping from the Quick Tunnel to your permanent tunnel).
2. **Save Your Vault Recovery Key**: Copy the one-time `age` master key offline. It can never be retrieved over HTTP again once confirmed.
3. **Connect GitHub App (1-Click Manifest)**: Creates a private GitHub App owned by your account for automatic webhooks, preview deploys, and branch protection.
4. **Run Preflight Checks & Launch HQ**: Verifies Docker subpath mounts, Caddy Unix socket, Tunnel, JWKS, GitHub App, and Vault isolation.

---

## 3. Connect Your Workstation CLI

Install or compile the standalone `dockyard` CLI:

```bash
bun run build:cli
# Binary created at ./packages/cli/dist/dockyard
```

Link your workstation to Dockyard HQ via browser device login:

```bash
dockyard init --url http://hq.localhost:8080
```

This stores a hashed bearer token in `~/.config/dockyard/config.json` (`0600`), checks `git`/`bun`/`gitleaks`, and installs a cross-platform pre-push safety hook that blocks direct pushes to `main`.

---

## 4. Build, Preview & Ship Your First App

### Scaffold from a Production Starter

```bash
# Static site or browser game (~60 MB caddy:2-alpine image)
dockyard new space-blaster --web --game

# Full-stack Bun + Hono + React 19 + Tailwind v4 + SQLite WAL app
dockyard new habit-tracker --app --tool --db

# Real-time multiplayer WebSocket + SQLite app
dockyard new party-trivia --app --game --ws --db
```

### Everyday Workflow

```bash
dockyard dev                      # Validate app.yaml + env vars & launch dev server
dockyard save "add level 2"       # Maker Mode: push to draft -> draft--<slug> preview
dockyard publish                  # Ship draft to production & poll until live
dockyard status                   # Inspect fleet health & URLs
dockyard logs habit-tracker -f    # Stream live container logs
dockyard rollback habit-tracker   # Instant rollback to previous release
dockyard doctor                   # Check workstation + server health
```

### Portable IaC Backup & Upgrades

```bash
dockyard config export -o dockyard-config.json   # Exports settings, groups & key names (never secret values)
dockyard config import dockyard-config.json
dockyard upgrade                                 # Crash-safe sidecar upgrade with automatic rollback
```

---

## 5. Break-Glass Owner Recovery

Locked out of Cloudflare Access or need to rotate the owner email? Run on the Dockyard host:

```bash
docker exec dockyard bun run /app/server.js --unlock --owner-email you@example.com
```

Or run `dockyard unlock` locally for guided recovery instructions.
