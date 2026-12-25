# Dockyard v2 release and recovery

This branch starts at aa3c64f. Run one HQ process per database. App operations queue by slug. A separate lock serializes Caddy configuration changes across apps. The build reads the Git ref into a clean temporary checkout and records its resolved SHA. Webhook builds check that SHA against the delivery before building.

## Upgrade

- Back up the HQ database with SQLite's online backup facility and preserve the matching keys volume separately. Preserve all app data volumes. Keep an offline copy outside the Docker host.
- Use Docker Compose with support for gateway priority. Caddy binds the control network address and its published port stays on loopback. Keep the Docker socket private. Only register repositories with trusted writers. App Dockerfiles execute on this host.
- Upgrade the HQ image and CLI together. Setup, deployment, rollback, access, environment changes, deletion and scans return HTTP 202 and a job ID. Poll GET /api/jobs/{id}. The setup result lives under /api/setup/jobs/{id} and can be read once. Keep these identifiers private. Results expire five minutes after completion. Queued requests and polling handles are process-local. After a restart consult durable deployment and scan history before resubmitting.
- Migrations add release runtime, image, preview activity, audience and retired container records. Existing previews without isolation metadata are retired on startup. Live upgrades need a valid Cloudflare token to reconcile missing Access audiences and the webhook rule.
- Local mode is for one trusted operator. In live mode supply the CLI with a Cloudflare Access session via CF_ACCESS_TOKEN, or supply CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET with a separately authorized Service Auth policy. The Dockyard bearer token is still required by the CLI. A path-specific exception passes GitHub deliveries to the HMAC verifier. See [Cloudflare path exceptions](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/common-policies/) and [Caddy forward_auth](https://caddyserver.com/docs/caddyfile/directives/forward_auth).
- HQ starts new apps private. Access is controlled by HQ. A manifest cannot publish an app. Nonempty path-specific policy lists are rejected. Widening live access requires a running app, versioned health and container checks. Optional scans are manual. Legacy pentestAutoOnPublic is ignored.
- PR previews use pr-N--slug, a separate preview network per app and placeholder values for required secrets. Fork PRs are skipped. Production secrets and volumes stay out of preview containers. After 30 minutes without requests a preview is retired. Deploy it again to reopen.
- The generated starter calls @v1 reusable workflows. Publishing updated workflow definitions to that version is a separate release operation.

## Failure behavior

The candidate must serve JSON with ok true and the expected SHA. Caddy must accept the full routing table before SQLite records the switch. If a process dies before that transaction, startup removes the staged container and restarts the prior SQLite writer. After commit, container cleanup survives a restart. The periodic reconciliation interval is 30 seconds.

SQLite swaps have a service interruption while the old writer is stopped. A stopped-volume archive is saved as previous.tar in the app data volume's matching _backup volume. A later swap replaces it. Rollback switches code and runtime settings, retaining current secrets and current data. It does not reverse migrations. Keep migrations backward compatible. For a data restore, stop writers first, preserve the current volume, extract the backup into a separate volume and validate integrity before switching. Deleting an app preserves volumes. Check for existing data before reusing a slug. Image retention and off-host backups remain operator responsibilities.

## Verification

Run bun run verify, bun run build, bun run build:cli, bun run test:e2e, bun run test:starters, bun run test:starter-images and bun run test:compose. The Compose fixture has its own generated resource names and uses a local Git remote inside the test HQ container. It exercises real Docker, Caddy, Git, WAL storage, the production server and Chromium. The standalone browser fixture uses simulated integrations for live setup.

A separate local upgrade check created a disposable database and key with aa3c64f, reopened it twice using this branch, checked decryption, history, foreign keys and SQLite integrity. It did not read production data.

Before live rollout, validate an owner login, a denied account, an allowlisted member, CLI authentication, actual signed push and PR events, DNS, Tunnel and Access policies in a disposable domain. Live service behavior and a real external model run are outside the local verification result.
