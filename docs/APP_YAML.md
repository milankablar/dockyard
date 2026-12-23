# `app.yaml` Contract Specification (`schema: 1`)

Every repository deployed by Dockyard includes an `app.yaml` file at the repository root. It declares how the app runs, what environment variables it expects, and how it should be exposed.

## Minimal Example

```yaml
schema: 1
```

All other fields have safe, fail-closed defaults (`port: 3000`, `healthcheck: /healthz`, `db: none`, `memory: 512m`, `access.default: private`).

## Full Example

```yaml
schema: 1
name: habit-tracker

runtime:
  port: 3000
  healthcheck: /healthz
  db: sqlite
  memory: 512m

env:
  required:
    - SESSION_SECRET
    - OPENAI_API_KEY
  optional:
    - LOG_LEVEL

access:
  default: gated
  public_paths:
    - /share/*
    - /og.png
  protected_paths:
    - /admin/*

template:
  id: app
  archetype: tool
```

---

## Field Reference

### Top-Level Fields

| Field    | Type          | Default      | Constraints                                                                                                                                                                                                                            |
| -------- | ------------- | ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schema` | `1` (literal) | _required_   | Must be integer `1`.                                                                                                                                                                                                                   |
| `name`   | `string`      | _(optional)_ | DNS-safe lowercase slug: `^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$`. Must not be a reserved hostname (`hq`, `api`, `hooks`, `auth`, `admin`, `status`, `www`, `mail`, `ns1`, `ns2`, `draft`, `preview`, `dockyard`, `internal`, `assets`). |

### `runtime`

| Field         | Type                 | Default      | Constraints                                                                                                                            |
| ------------- | -------------------- | ------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| `port`        | `integer`            | `3000`       | `1` to `65535`. Container TCP port that Dockyard routes traffic to.                                                                    |
| `healthcheck` | `string`             | `"/healthz"` | Must start with `/` and contain no whitespace. Expected to return HTTP `2xx`.                                                          |
| `db`          | `"none" \| "sqlite"` | `"none"`     | `"none"` uses blue/green zero-downtime swaps; `"sqlite"` uses single-writer swap with WAL-safe `.backup` + 5s Caddy request buffering. |
| `memory`      | `string`             | `"512m"`     | Memory limit between `64m` and `8g` (e.g. `128m`, `512m`, `1g`, `2048m`, `4g`). Case-insensitive `m`/`g` suffixes.                     |

### `env`

| Field      | Type       | Default | Constraints                                                                                                                        |
| ---------- | ---------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `required` | `string[]` | `[]`    | Valid POSIX env var names (`^[A-Z_][A-Z0-9_]*$`). Deployments block if any required key is missing from the app's encrypted vault. |
| `optional` | `string[]` | `[]`    | Valid POSIX env var names. Injected if present in the vault; deployment proceeds if absent.                                        |

### `access`

| Field             | Type                               | Default     | Constraints                                                                                                                                                                             |
| ----------------- | ---------------------------------- | ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `default`         | `"private" \| "gated" \| "public"` | `"private"` | Default visibility for routes not matched by `public_paths` or `protected_paths`. `private` = owner only; `gated` = owner + assigned Address Book groups; `public` = anonymous allowed. |
| `public_paths`    | `string[]`                         | `[]`        | URL path patterns (normalized to start with `/`) accessible without authentication even when `default` is `private` or `gated`.                                                         |
| `protected_paths` | `string[]`                         | `[]`        | URL path patterns (normalized to start with `/`) requiring owner/gated authentication even when `default` is `public`. Always takes precedence over `public_paths`.                     |

> **Exposure Widening Guard:** Increasing `access.default` (`private → gated/public`, `gated → public`), adding entries to `public_paths`, or removing entries from `protected_paths` triggers Dockyard's exposure-widening gate and requires explicit owner approval in HQ before deployment.

### `template`

| Field       | Type                                        | Default    | Constraints                                              |
| ----------- | ------------------------------------------- | ---------- | -------------------------------------------------------- |
| `id`        | `"web" \| "app" \| "custom"`                | `"custom"` | Template family used when scaffolding the app.           |
| `archetype` | `"game" \| "tool" \| "website" \| "custom"` | `"custom"` | App archetype for HQ categorization and starter presets. |
