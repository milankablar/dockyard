# Custom Polyglot Stack Craft Guide

Dockyard can build and run **any language or framework** (Python/FastAPI, Go, Rust, Next.js, Elixir, Ruby, static generators) as long as the repository obeys Dockyard's minimal standards contract.

## The Dockyard Contract (5 Requirements)

### 1. Root `app.yaml` (`schema: 1`)

Place an `app.yaml` at the repository root:

```yaml
schema: 1
name: my-service
runtime:
  port: 8000
  healthcheck: /healthz
  db: none # or "sqlite" if writing SQLite files under /data
  memory: 512m # 64m .. 8g
env:
  required: [] # Names of secrets/vars that MUST exist in Dockyard Vault before deploy
  optional: []
access:
  default: private # private | gated | public
  public_paths: [] # e.g. ["/webhooks/stripe"]
  protected_paths: [] # Always auth-gated even when default is public
template:
  id: custom
  archetype: custom
```

### 2. Root `Dockerfile`

- Must live at `./Dockerfile` and build cleanly with `docker build --build-arg SOURCE_COMMIT=<sha> .`.
- Accept `ARG SOURCE_COMMIT=dev` and pass it into runtime env (e.g. `ENV DOCKYARD_COMMIT=${SOURCE_COMMIT}`).
- Run as a **non-root user** (`USER appuser`, `USER nonroot`, or numeric UID `10001`). Dockyard hardens containers with `cap-drop=ALL`, `no-new-privileges`, and PID limits.
- Listen on `0.0.0.0:${PORT}` matching `runtime.port` in `app.yaml`.

### 3. `/healthz` Endpoint

- Serve `GET /healthz` (or the path in `runtime.healthcheck`) returning `HTTP 200` within 30 seconds of container start.
- Recommended payload: `{"ok": true, "sha": "<DOCKYARD_COMMIT>"}`.
- Do not require authentication on `/healthz`; Dockyard probes it directly inside the app's private Docker network.

### 4. Persistent Data in `/data`

- Dockyard mounts persistent storage at `/data` and aligns ownership with the container image's non-root UID.
- If using SQLite, set `runtime.db: sqlite` in `app.yaml`, enable `PRAGMA journal_mode = WAL;`, and flush/close cleanly on `SIGTERM`.
- Never write persistent state outside `/data`.

### 5. Identity Headers (Zero Custom Auth Required)

When `access.default` is `private` or `gated` (or on `protected_paths`), Dockyard verifies Cloudflare Access JWTs before traffic reaches your container and injects:

- `X-Dockyard-User-Email`: verified user email
- `X-Dockyard-User-Role`: `owner` or `member`

Client-supplied copies of these headers are stripped unconditionally by Caddy.

## Stack Examples

- **Python / FastAPI**: `FROM python:3.12-slim`, install with `uv` or `pip --no-cache-dir`, create `appuser`, run `uvicorn app.main:app --host 0.0.0.0 --port 8000`.
- **Go**: multi-stage `golang:1.24-alpine` -> `gcr.io/distroless/static-debian12:nonroot`, static binary listening on `:8080`.
- **Rust**: multi-stage `rust:1-slim` -> `debian:bookworm-slim` or `distroless/cc-debian12:nonroot`, release binary listening on `:8080`.
- **Next.js**: `output: "standalone"` in `next.config.ts`, copy `.next/standalone` + `.next/static`, run `node server.js` as non-root `node` user on `PORT=3000`.
