# Dockyard Security Model

Dockyard is built on **fail-closed defaults** and **defense in depth**, assuming apps may be written rapidly with AI coding assistants and must still be safely isolated, gated, and verified before exposure.

---

## 1. Container Hardening

Every application container (`dockyard-<slug>-<sha>` and `dockyard-preview-<slug>-<ref>`) is launched with strict runtime hardening:

- **Non-root execution:** Containers run as a non-root UID/GID.
- **Dropped Linux capabilities:** `--cap-drop=ALL`.
- **No privilege escalation:** `--security-opt=no-new-privileges:true`.
- **Process & memory limits:** `--pids-limit=256` and `--memory=<runtime.memory>` (bounded `64m`–`8g`).
- **Per-app isolated `/28` network:** Each app runs on its own bridge subnet (`net-<slug>`). Apps have no lateral visibility to other apps, the Docker socket, or Caddy's admin socket.
- **Bounded container logging:** Docker `json-file` log driver with `max-size=10m`, `max-file=3` prevents disk exhaustion.

---

## 2. Write-Only `age` Secret Vault

- All system and application secrets are encrypted at rest using **`age`** (`age-encryption`, pure TypeScript X25519 — zero external CLI binary required) in `dockyard_data/secrets.enc`.
- The decryption identity (`master.key`, `0600` permissions) lives in a **separate named volume** (`dockyard_keys`) that is excluded from offsite `restic` data backups.
- Writes use atomic temp-file (`0600`) + `rename` semantics so crashes never corrupt the vault.
- **Write-only HQ/API contract:** Public listing endpoints return only `{ key, updatedAt, fingerprint }` (truncated SHA-256 hash of value + key metadata). Plaintext values are never returned to the browser, exported in `dockyard config export`, or written to logs. Only the internal runtime injector reads plaintext values to pass into container creation.

---

## 3. Fail-Closed Authentication & Header Anti-Spoofing

1. **Client Header Stripping:** On every incoming request to every app route, Caddy unconditionally strips client-supplied `X-Dockyard-User-Email` and `X-Dockyard-User-Role` headers before routing or invoking `forward_auth`.
2. **RS256 Cloudflare Access JWT Verification:** In Cloudflare mode, Dockyard's `/internal/auth` endpoint validates the `Cf-Access-Jwt-Assertion` JWT via WebCrypto (`crypto.subtle`):
   - Rejects any algorithm other than `RS256`
   - Looks up the signing key by `kid` in the team's JWKS
   - Verifies the RSA-PKCS1-v1_5 SHA-256 signature
   - Validates `iss` (`https://<teamDomain>.cloudflareaccess.com`), `aud` (configured Cloudflare Access Audience tag), `exp`, `nbf`, and non-empty `email`
   - **Any missing claim, mismatch, or crypto error fails closed.**
3. **Policy Evaluation:**
   - `protected_paths` always take precedence over `public_paths`.
   - Previews (`draft--*`, `pr-*`) are always owner-only regardless of `app.yaml` visibility.
   - Only after authorization succeeds does `forward_auth` copy `X-Dockyard-User-Email` and `X-Dockyard-User-Role` (`owner` | `member`) to the upstream app.

---

## 4. Protected-`main` 3-Layer Enforcement

1. **GitHub Layer:** Branch protection / rulesets prevent unreviewed direct pushes to `main`.
2. **Webhook Layer:** GitHub webhooks validate HMAC-SHA256 signatures and record verified PR merges and CI check results.
3. **Deploy Gate Layer:** Dockyard refuses to deploy any commit to production unless the gate evaluator confirms:
   - Verified PR merge (or explicit Maker "Ship it" merge)
   - Required CI checks passed
   - Zero missing `env.required` vault keys
   - Exposure widening (if any) has been explicitly approved by the owner
   - Pre-public pentest gate has passed for any public app or public path

---

## 5. Human-Approved Exposure Widening

An AI agent or contributor modifying `app.yaml` in a repo cannot silently make a private app public. Dockyard compares the incoming `app.yaml` access block against `approved_exposure_json`:

- Broadening `access.default` (`private → gated/public` or `gated → public`)
- Adding any route to `public_paths`
- Removing any route from `protected_paths`

Any widening halts promotion and requires an explicit human approval action in Dockyard HQ (recorded in `audit_events`).

---

## 6. Isolated Pentest Execution

When running security scans (`PentestAdapter`), Dockyard isolates the target app completely from production state and the internet:

- **Zero-egress network:** Launched on a temporary Docker `--internal` network (no internet egress, no access to LAN or other apps).
- **Disposable `/data`:** Mounted to an ephemeral empty volume (never production `dockyard_data`).
- **Dummy environment variables:** Populated with synthetic placeholder values for `env.required` — **never** real production secrets from the `age` vault.
- **Pre-public gate:** Publicly exposing an app or adding `public_paths` requires a fresh passing pentest run with zero unresolved `critical` or `high` findings.
