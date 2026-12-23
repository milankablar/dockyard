import { randomBytes, randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import {
  type AgeVault,
  type AlertAdapter,
  AppAccessLevelSchema,
  type AppAccessSpec,
  AppSlugSchema,
  type AppYaml,
  addressBookGroups,
  appGroupAccess,
  apps,
  auditEvents,
  backups,
  buildCloudflareDesiredState,
  CLOUDFLARE_MANAGED_PREFIX,
  type Clock,
  createPortableConfigSnapshot,
  DOCKYARD_USER_EMAIL_HEADER,
  DOCKYARD_USER_ROLE_HEADER,
  type DockyardDb,
  DockyardModeSchema,
  deployments,
  diffCloudflareState,
  ENV_VAR_NAME_REGEX,
  evaluatePrePublicGate,
  feedbackItems,
  HostnameSchema,
  type JwksDocument,
  type Logger,
  metricsHourly,
  parseAppYaml,
  parsePortableConfigSnapshot,
  parseSystemConfig,
  pentestFindings,
  pentestRuns,
  type RawPentestFinding,
  type SystemConfig,
  serializeAppYaml,
  WorkflowModeSchema,
} from "@dockyard/core";
import { and, desc, eq, gte } from "drizzle-orm";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { validator } from "hono/validator";
import { z } from "zod";
import type { ResticBackupAdapter } from "../adapters/backup.ts";
import type { EngineCaddyAdapter } from "../adapters/caddy.ts";
import type { RealCloudflareAdapter } from "../adapters/cloudflare.ts";
import type { EngineDockerAdapter } from "../adapters/docker.ts";
import type { RealGitHubAdapter } from "../adapters/github.ts";
import { PentestOrchestrator, RemotePentestAdapter } from "../adapters/pentest.ts";
import type { CloudflaredManager } from "../runtime/cloudflared.ts";
import { CLOUDFLARE_TUNNEL_TOKEN_VAULT_KEY } from "../runtime/cloudflared.ts";
import { createNoopLogger, createSystemClock } from "../runtime/defaults.ts";
import {
  type DeployEngine,
  getPreviewNetworkName,
  getProdNetworkName,
} from "../runtime/deploy-machine.ts";
import type { GitHubSyncEngine } from "../runtime/github-sync.ts";
import type { Janitor } from "../runtime/janitor.ts";
import type { MetricsCollector } from "../runtime/metrics-collector.ts";
import type { SelfUpgrader } from "../runtime/self-upgrade.ts";
import {
  authenticateApiRequest,
  clearSetupTokens,
  evaluateForwardAuthRequest,
  getSettingJson,
  getSetupState,
  getSystemConfig,
  issueCliToken,
  SETTINGS_CF_ACCESS_AUD,
  SETTINGS_CF_ACCESS_AUD_BY_HOST,
  SETTINGS_CLI_DEVICE_CODES,
  SETTINGS_CLI_TOKENS,
  SETTINGS_GITHUB_MANIFEST_STATE,
  SETTINGS_SETUP_STATE,
  SETTINGS_SETUP_TOKEN,
  SETTINGS_SYSTEM_CONFIG,
  type StoredCliDeviceCode,
  type StoredCliToken,
  setSettingJson,
  sha256Hex,
  timingSafeEqualStrings,
  VAULT_FEEDBACK_API_TOKEN,
  VAULT_REMOTE_PENTEST_TOKEN,
} from "./auth.ts";

export interface DockyardServerDeps {
  db: DockyardDb;
  vault: AgeVault;
  docker: EngineDockerAdapter;
  caddy: EngineCaddyAdapter;
  deployEngine: DeployEngine;
  github?: RealGitHubAdapter;
  cloudflare?: RealCloudflareAdapter;
  cloudflared?: CloudflaredManager;
  githubSync?: GitHubSyncEngine;
  pentestOrchestrator?: PentestOrchestrator;
  remotePentest?: RemotePentestAdapter;
  restic?: ResticBackupAdapter;
  selfUpgrader?: SelfUpgrader;
  metricsCollector?: MetricsCollector;
  janitor?: Janitor;
  alertAdapter?: AlertAdapter;
  clock?: Clock;
  logger?: Logger;
  dataDir: string;
  keysDir: string;
  caddyContainerName?: string;
  selfContainerId?: string | null;
  workspacesDir?: string;
  hqDistDir?: string;
  startersDir?: string;
  guidesDir?: string;
  version?: string;
  commitSha?: string;
  jwksOverride?: JwksDocument;
  wakeFetcher?: (url: string, init?: RequestInit) => Promise<Response>;
  uploadImageFn?: (
    buffer: Buffer,
    mimeType: string,
    ext: string,
  ) => Promise<{ url: string; key: string }>;
}

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

const ALLOWED_IMAGE_MIMES: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/webp": ".webp",
};

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

function zJson<T extends z.ZodTypeAny>(schema: T) {
  return validator("json", (value, c) => {
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      return c.json(
        {
          error: "Validation failed",
          issues: parsed.error.issues.map((i) => ({
            path: i.path.join("."),
            message: i.message,
          })),
        },
        400,
      );
    }
    return parsed.data as z.infer<T>;
  });
}

function parseJsonOrNull<T>(raw: string | null | undefined): T | null {
  if (!raw) {
    return null;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function parseImageDataUrl(dataUrl: string): { buffer: Buffer; mimeType: string; ext: string } {
  const match = /^data:(image\/(?:png|jpeg|jpg|webp));base64,([A-Za-z0-9+/=\s]+)$/i.exec(
    dataUrl.trim(),
  );
  if (!match?.[1] || !match[2]) {
    throw new Error("Invalid image dataUrl (expected base64 PNG, JPEG, or WebP)");
  }
  const mimeType = match[1].toLowerCase();
  const ext = ALLOWED_IMAGE_MIMES[mimeType] ?? ".png";
  const buffer = Buffer.from(match[2].replace(/\s+/g, ""), "base64");
  if (buffer.byteLength === 0 || buffer.byteLength > MAX_UPLOAD_BYTES) {
    throw new Error("Image size must be between 1 byte and 10 MiB");
  }
  return { buffer, mimeType, ext };
}

function isPathInsideDir(candidate: string, parentDir: string): boolean {
  const resolvedParent = resolve(parentDir);
  const resolvedCandidate = resolve(candidate);
  return (
    resolvedCandidate === resolvedParent || resolvedCandidate.startsWith(`${resolvedParent}${sep}`)
  );
}

function createStarterWorkspace(
  workspaceDir: string,
  slug: string,
  dbType: "none" | "sqlite",
  opts: {
    templateId?: "web" | "app";
    archetype?: "game" | "tool" | "website" | "custom";
    visibility?: "private" | "gated";
    startersDir?: string;
    guidesDir?: string;
  } = {},
): void {
  mkdirSync(workspaceDir, { recursive: true });
  const templateId = opts.templateId ?? (dbType === "sqlite" ? "app" : "web");
  const archetype = opts.archetype ?? "custom";
  const effectiveDb = templateId === "web" ? "none" : dbType;
  const defaultPort = templateId === "web" ? 8080 : 3000;

  const startersRoot = opts.startersDir ?? process.env.DOCKYARD_STARTERS_DIR;
  const guidesRoot = opts.guidesDir ?? process.env.DOCKYARD_GUIDES_DIR;
  const templateDir = startersRoot ? join(startersRoot, templateId) : null;

  if (templateDir && existsSync(templateDir)) {
    cpSync(templateDir, workspaceDir, {
      recursive: true,
      force: true,
      filter: (src) => !src.includes("node_modules") && !src.includes(`${sep}dist`),
    });

    // Stamp package.json name if present
    const pkgPath = join(workspaceDir, "package.json");
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as Record<string, unknown>;
        pkg.name = slug;
        writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");
      } catch {
        // Leave starter package.json untouched if non-standard
      }
    }

    // Stamp app.yaml with requested slug, db, visibility, and template metadata
    const appYamlPath = join(workspaceDir, "app.yaml");
    const existingYaml = existsSync(appYamlPath)
      ? parseAppYaml(readFileSync(appYamlPath, "utf8"))
      : null;
    const stampedYaml = serializeAppYaml({
      schema: 1,
      name: slug,
      runtime: {
        port: existingYaml?.runtime.port ?? defaultPort,
        healthcheck: existingYaml?.runtime.healthcheck ?? "/healthz",
        db: effectiveDb,
        memory: existingYaml?.runtime.memory ?? (templateId === "web" ? "128m" : "512m"),
      },
      env: existingYaml?.env ?? { required: [], optional: [] },
      access: {
        default: opts.visibility ?? "private",
        public_paths: [],
        protected_paths: [],
      },
      template: {
        id: templateId,
        archetype,
      },
    });
    writeFileSync(appYamlPath, stampedYaml, "utf8");

    // Copy matching craft guide into docs/CRAFT.md when guidesDir is available
    if (guidesRoot && existsSync(guidesRoot)) {
      const guideFilename =
        archetype === "game" ? "game.md" : archetype === "custom" ? "custom.md" : "app.md";
      const guideSource = join(guidesRoot, guideFilename);
      if (existsSync(guideSource)) {
        mkdirSync(join(workspaceDir, "docs"), { recursive: true });
        writeFileSync(join(workspaceDir, "docs", "CRAFT.md"), readFileSync(guideSource, "utf8"));
      }
    }
    return;
  }

  const appYaml = serializeAppYaml({
    schema: 1,
    name: slug,
    runtime: {
      port: 3000,
      healthcheck: "/healthz",
      db: dbType,
      memory: "256m",
    },
    env: { required: [], optional: [] },
    access: { default: opts.visibility ?? "private", public_paths: [], protected_paths: [] },
    template: {
      id: templateId,
      archetype,
    },
  });
  writeFileSync(join(workspaceDir, "app.yaml"), appYaml, "utf8");
  writeFileSync(
    join(workspaceDir, "server.ts"),
    `Bun.serve({
  hostname: "0.0.0.0",
  port: Number(process.env.PORT ?? "3000"),
  fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/healthz") {
      return Response.json({ ok: true, sha: process.env.DOCKYARD_COMMIT ?? "dev" });
    }
    return new Response("<h1>Hello from ${slug}</h1>", {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "SAMEORIGIN",
      },
    });
  },
});
`,
    "utf8",
  );
  writeFileSync(
    join(workspaceDir, "Dockerfile"),
    `FROM oven/bun:1-debian
ARG SOURCE_COMMIT=dev
WORKDIR /app
COPY server.ts /app/server.ts
USER bun
EXPOSE 3000
CMD ["bun", "run", "/app/server.ts"]
`,
    "utf8",
  );
}

// --- Zod Schemas for RPC Endpoints ---

const SetupModeSchema = z.object({
  mode: DockyardModeSchema,
  domain: HostnameSchema.optional(),
  ownerEmail: z.string().trim().toLowerCase().email(),
  defaultWorkflowMode: WorkflowModeSchema.optional(),
});

const MAX_GITHUB_APP_NAME_LENGTH = 34;

/**
 * Generates a globally unique, GitHub-valid default GitHub App name (`<= 34` chars,
 * lowercase alphanumeric + hyphens only). Derives a readable prefix from the configured
 * public domain when not `localhost` (e.g. `dockyard-milankablar-a1b2`), falling back to
 * `dockyard-<6-hex>` for `localhost`.
 */
export function generateDefaultGitHubAppName(domain?: string | null): string {
  const cleanDomain = (domain ?? "").trim().toLowerCase();
  if (!cleanDomain || cleanDomain === "localhost" || cleanDomain.endsWith(".localhost")) {
    return `dockyard-${randomBytes(3).toString("hex")}`;
  }

  const parts = cleanDomain.split(".").filter(Boolean);
  const rawBase = parts.length > 1 ? parts.slice(0, -1).join("-") : (parts[0] ?? "");
  const suffix = randomBytes(2).toString("hex"); // 4 hex chars
  const maxSlugLength = MAX_GITHUB_APP_NAME_LENGTH - "dockyard-".length - 1 - suffix.length;
  const slug = rawBase
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxSlugLength)
    .replace(/-+$/g, "");

  if (!slug) {
    return `dockyard-${randomBytes(3).toString("hex")}`;
  }

  return `dockyard-${slug}-${suffix}`;
}

const SetupGithubManifestSchema = z.object({
  name: z.string().trim().max(60).optional(),
  publicBaseUrl: z.string().url(),
});

const SetupCloudflareSchema = z.object({
  apiToken: z.string().trim().min(1),
  domain: HostnameSchema.optional(),
  accountId: z.string().trim().min(1).optional(),
  zoneId: z.string().trim().min(1).optional(),
  tunnelName: z.string().trim().min(1).optional(),
  accessAud: z.string().trim().min(1).optional(),
});

const CreateAppSchema = z.object({
  slug: AppSlugSchema,
  repoOwner: z.string().trim().min(1).optional(),
  repoName: z.string().trim().min(1).optional(),
  defaultBranch: z.string().trim().min(1).default("main"),
  workflowMode: WorkflowModeSchema.optional(),
  db: z.enum(["none", "sqlite"]).default("none"),
  templateId: z.enum(["web", "app"]).optional(),
  archetype: z.enum(["game", "tool", "website", "custom"]).optional(),
  visibility: z.enum(["private", "gated"]).optional(),
  createGitHubRepo: z.boolean().default(false),
  deployNow: z.boolean().default(false),
});

const ImportAppSchema = z.object({
  slug: AppSlugSchema,
  repoOwner: z.string().trim().min(1),
  repoName: z.string().trim().min(1),
  defaultBranch: z.string().trim().min(1).optional(),
  workflowMode: WorkflowModeSchema.optional(),
});

const UpdateAppSchema = z.object({
  workflowMode: WorkflowModeSchema.optional(),
  customDomain: HostnameSchema.nullable().optional(),
  visibility: AppAccessLevelSchema.optional(),
  publicPaths: z.array(z.string().trim().min(1)).optional(),
  protectedPaths: z.array(z.string().trim().min(1)).optional(),
});

const TriggerDeploySchema = z.object({
  kind: z.enum(["prod", "preview"]).default("prod"),
  commitSha: z.string().trim().min(1).optional(),
  ref: z.string().trim().min(1).optional(),
  prNumber: z.number().int().positive().nullable().optional(),
  contextDir: z.string().trim().min(1).optional(),
  verifiedPrMerge: z.boolean().optional(),
  ciChecksPassed: z.boolean().optional(),
  exposureApproved: z.boolean().optional(),
});

const RollbackSchema = z.object({
  backupId: z.string().trim().min(1).optional(),
});

const SetEnvSchema = z.object({
  value: z.string(),
  redeploy: z.boolean().optional(),
});

const CreateGroupSchema = z.object({
  slug: z
    .string()
    .trim()
    .regex(/^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$/),
  name: z.string().trim().min(1).max(100),
  emails: z.array(z.string().trim().toLowerCase().email()).default([]),
});

const UpdateGroupSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  emails: z.array(z.string().trim().toLowerCase().email()).optional(),
});

const BindGroupsSchema = z.object({
  groupIds: z.array(z.string().trim().min(1)),
});

const TriggerPentestSchema = z.object({
  adapter: z.enum(["builtin", "remote"]).default("builtin"),
  commitSha: z.string().trim().min(1).optional(),
  imageTag: z.string().trim().min(1).optional(),
  trigger: z.string().trim().min(1).default("manual"),
});

const SuppressFindingSchema = z.object({
  reason: z.string().trim().min(1).max(500),
});

const RemotePentestResultsSchema = z.object({
  runId: z.string().trim().min(1),
  durationMs: z.number().nonnegative().optional(),
  findings: z.array(
    z.object({
      severity: z.enum(["critical", "high", "medium", "low", "info"]),
      rule: z.string().trim().min(1),
      method: z.string().trim().min(1),
      path: z.string().trim().min(1),
      title: z.string().trim().min(1),
      description: z.string(),
      fixPrompt: z.string(),
    }),
  ),
});

const CreateFeedbackSchema = z.object({
  appSlug: z.string().trim().min(1),
  kind: z.string().trim().min(1).default("feedback"),
  title: z.string().trim().min(1).max(200),
  body: z.string().trim().min(1),
  pageUrl: z.string().trim().optional(),
  screenshotUrl: z.string().trim().optional(),
  screenshotDataUrl: z.string().trim().optional(),
  authorEmail: z.string().trim().email().optional(),
  createGitHubIssue: z.boolean().default(false),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

const UpdateFeedbackSchema = z.object({
  status: z.enum(["open", "in_progress", "resolved", "closed", "done", "dismissed"]).optional(),
  reply: z.string().trim().min(1).max(4000).optional(),
  createGitHubIssue: z.boolean().optional(),
});

const ShipCreateIssueSchema = z.object({
  repo: z.string().trim().min(1),
  title: z.string().trim().optional(),
  prompt: z.string().trim().min(1),
  mode: z.enum(["log", "build", "auto-ship"]).default("build"),
  screenshots: z.array(z.string()).optional(),
  context: z.record(z.string(), z.unknown()).optional(),
});

const UpdateSettingsSchema = z.object({
  domain: HostnameSchema.optional(),
  defaultWorkflowMode: WorkflowModeSchema.optional(),
  lanDirect: z.boolean().optional(),
  remotePentestEnabled: z.boolean().optional(),
  ownerEmail: z.string().trim().toLowerCase().email().optional(),
  backupConfig: z
    .object({
      enabled: z.boolean().optional(),
      provider: z.enum(["local", "s3", "r2", "b2", "sftp"]).optional(),
      repositoryUrl: z.string().trim().min(1).optional(),
      scheduleCron: z.string().trim().min(1).optional(),
      retentionDays: z.number().int().min(1).max(3650).optional(),
    })
    .optional(),
  alertConfig: z
    .object({
      enabled: z.boolean().optional(),
      channels: z.array(z.enum(["email", "webhook", "ntfy"])).optional(),
      webhookUrl: z.string().url().optional(),
      email: z.string().email().optional(),
      notifyOnDeployFailure: z.boolean().optional(),
      notifyOnBackupFailure: z.boolean().optional(),
      notifyOnHighSeverityFinding: z.boolean().optional(),
    })
    .optional(),
  r2Config: z
    .object({
      enabled: z.boolean().optional(),
      accountId: z.string().trim().min(1).optional(),
      bucketName: z.string().trim().min(1).optional(),
      publicBaseUrl: z.string().url().optional(),
    })
    .optional(),
  secrets: z
    .object({
      resticPassword: z.string().min(1).optional(),
      resticAwsAccessKeyId: z.string().min(1).optional(),
      resticAwsSecretAccessKey: z.string().min(1).optional(),
      remotePentestToken: z.string().min(1).optional(),
      feedbackApiToken: z.string().min(1).optional(),
      cloudflareAccessAud: z.string().min(1).optional(),
    })
    .optional(),
});

const UpgradeSchema = z.object({
  targetImage: z.string().trim().min(1),
});

const CliAuthStartSchema = z.object({
  deviceName: z.string().trim().min(1).max(100).default("dockyard-cli"),
});

const CliAuthApproveSchema = z.object({
  code: z.string().trim().min(1),
});

/**
 * Creates the typed Dockyard Hono RPC server with full Setup Wizard,
 * forward_auth, preview wake proxy, apps/env/groups/backups/pentest/feedback/
 * ship-compat/metrics/doctor/IaC/CLI endpoints.
 */
export function createDockyardServer(deps: DockyardServerDeps) {
  const clock = deps.clock ?? createSystemClock();
  const logger = deps.logger ?? createNoopLogger();
  const startedAtMs = clock.now().getTime();
  const version = deps.version ?? "0.1.0";
  const commitSha =
    deps.commitSha ?? process.env.DOCKYARD_COMMIT ?? process.env.SOURCE_COMMIT ?? "dev";
  const workspacesDir = deps.workspacesDir ?? join(deps.dataDir, "workspaces");
  const uploadsDir = join(deps.dataDir, "uploads");
  const wakeFetcher = deps.wakeFetcher ?? fetch;

  const pentestOrchestrator =
    deps.pentestOrchestrator ??
    new PentestOrchestrator({
      db: deps.db,
      docker: deps.docker,
      github: deps.github,
      clock,
      logger,
    });

  const remotePentest =
    deps.remotePentest ??
    new RemotePentestAdapter({
      db: deps.db,
      github: deps.github,
      clock,
      logger,
    });

  async function recordAudit(
    actor: string,
    action: string,
    target: string,
    detail?: Record<string, unknown>,
  ): Promise<void> {
    await deps.db.insert(auditEvents).values({
      id: `aud_${randomUUID().slice(0, 12)}`,
      actor,
      action,
      target,
      detailJson: detail ? JSON.stringify(detail) : null,
      createdAt: clock.nowIso(),
    });
  }

  async function saveUploadedImage(
    buffer: Buffer,
    mimeType: string,
    ext: string,
  ): Promise<{ url: string; key: string; width: number; height: number; bytes: number }> {
    if (deps.uploadImageFn) {
      const uploaded = await deps.uploadImageFn(buffer, mimeType, ext);
      return { ...uploaded, width: 0, height: 0, bytes: buffer.byteLength };
    }
    mkdirSync(uploadsDir, { recursive: true });
    const filename = `${Date.now()}-${randomUUID().slice(0, 10)}${ext}`;
    writeFileSync(join(uploadsDir, filename), buffer);
    return {
      url: `/api/uploads/${filename}`,
      key: filename,
      width: 0,
      height: 0,
      bytes: buffer.byteLength,
    };
  }

  async function syncCloudflareIfEnabled(
    opts: { preserveExplicitAud?: string } = {},
  ): Promise<{ hqAud: string | null; audByHost: Record<string, string> } | null> {
    const sysCfg = await getSystemConfig(deps.db);
    if (
      sysCfg.mode !== "cloudflare" ||
      !deps.cloudflare ||
      !sysCfg.cloudflareAccountId ||
      !sysCfg.cloudflareZoneId ||
      !sysCfg.cloudflareTunnelId
    ) {
      return null;
    }

    const allApps = await deps.db.query.apps.findMany();
    const allGroups = await deps.db.query.addressBookGroups.findMany();
    const allBindings = await deps.db.query.appGroupAccess.findMany();
    const groupById = new Map(allGroups.map((g) => [g.id, g]));

    const activePreviews = await deps.db.query.deployments.findMany({
      where: eq(deployments.kind, "preview"),
    });
    const appById = new Map(allApps.map((a) => [a.id, a]));

    const desired = buildCloudflareDesiredState({
      domain: sysCfg.domain,
      tunnelId: sysCfg.cloudflareTunnelId,
      ownerEmail: sysCfg.ownerEmail,
      groups: allGroups.map((g) => ({
        slug: g.slug,
        name: g.name,
        emails: parseJsonOrNull<string[]>(g.emailsJson) ?? [],
      })),
      apps: allApps.map((a) => {
        const parsedYaml = parseJsonOrNull<AppYaml>(a.appYamlJson);
        const access: AppAccessSpec = {
          default: a.visibility,
          public_paths: parsedYaml?.access.public_paths ?? [],
          protected_paths: parsedYaml?.access.protected_paths ?? [],
        };
        const slugs = allBindings
          .filter((b) => b.appId === a.id)
          .map((b) => groupById.get(b.groupId)?.slug)
          .filter((s): s is string => Boolean(s));
        return {
          slug: a.slug,
          customDomain: a.customDomain,
          access,
          groupSlugs: slugs,
        };
      }),
      previews: activePreviews
        .filter((p) => p.status === "live" || p.status === "sleeping")
        .map((p) => {
          const appRow = appById.get(p.appId);
          return appRow
            ? {
                slug: appRow.slug,
                kind: (typeof p.prNumber === "number" ? "pr" : "draft") as "pr" | "draft",
                prNumber: p.prNumber,
              }
            : null;
        })
        .filter((item): item is NonNullable<typeof item> => item !== null),
    });

    const current = await deps.cloudflare.getCurrentState({
      accountId: sysCfg.cloudflareAccountId,
      zoneId: sysCfg.cloudflareZoneId,
      tunnelId: sysCfg.cloudflareTunnelId,
    });
    const plan = diffCloudflareState(current, desired, sysCfg.cloudflareTunnelId);
    await deps.cloudflare.applyDiffPlan({
      accountId: sysCfg.cloudflareAccountId,
      zoneId: sysCfg.cloudflareZoneId,
      tunnelId: sysCfg.cloudflareTunnelId,
      plan,
    });

    // Auto-discover Cloudflare Access Application AUD tags for HQ and every managed app/preview
    const liveApps = await deps.cloudflare
      .listAccessApps(sysCfg.cloudflareAccountId)
      .catch(() => []);
    const audByHost: Record<string, string> = {};
    let hqAud: string | null = null;
    const expectedHqHost = `hq.${sysCfg.domain.trim().toLowerCase()}`;

    for (const accessApp of liveApps) {
      if (!accessApp.name.startsWith(CLOUDFLARE_MANAGED_PREFIX) || !accessApp.aud) {
        continue;
      }
      const normDomain = accessApp.domain.trim().toLowerCase();
      audByHost[normDomain] = accessApp.aud;
      if (accessApp.name === `${CLOUDFLARE_MANAGED_PREFIX}hq` || normDomain === expectedHqHost) {
        hqAud = accessApp.aud;
      }
    }

    const nowIso = clock.nowIso();
    if (Object.keys(audByHost).length > 0) {
      await setSettingJson(deps.db, SETTINGS_CF_ACCESS_AUD_BY_HOST, audByHost, nowIso);
    }
    const resolvedHqAud = opts.preserveExplicitAud?.trim() || hqAud;
    if (resolvedHqAud) {
      await setSettingJson(deps.db, SETTINGS_CF_ACCESS_AUD, resolvedHqAud, nowIso);
    }

    return { hqAud: resolvedHqAud, audByHost };
  }

  async function requireAuth(reqHeaders: Headers, scope: "hq" | "feedback" | "pentest" | "setup") {
    return authenticateApiRequest({
      db: deps.db,
      vault: deps.vault,
      clock,
      cloudflare: deps.cloudflare,
      jwksOverride: deps.jwksOverride,
      authorizationHeader: reqHeaders.get("authorization"),
      cfAccessJwtHeader: reqHeaders.get("cf-access-jwt-assertion"),
      setupTokenHeader: reqHeaders.get("x-dockyard-setup-token"),
      requiredScope: scope,
    });
  }

  async function requireSetupOrOwnerAuth(reqHeaders: Headers) {
    const setupState = await getSetupState(deps.db);
    return requireAuth(reqHeaders, setupState.setupComplete ? "hq" : "setup");
  }

  // --- Root Hono Application ---
  const root = new Hono();

  // Security headers + Pre-setup guard
  root.use("*", async (c, next) => {
    const path = c.req.path;
    const isBackendRoute =
      path.startsWith("/api/") || path.startsWith("/hooks/") || path.startsWith("/internal/");
    const hasStaticSpa = Boolean(deps.hqDistDir && existsSync(deps.hqDistDir));
    const isPreSetupAllowed =
      path === "/healthz" ||
      path === "/setup" ||
      path.startsWith("/setup/") ||
      path.startsWith("/api/setup/") ||
      path === "/internal/auth" ||
      (!isBackendRoute && hasStaticSpa);

    if (!isPreSetupAllowed) {
      const setupState = await getSetupState(deps.db);
      if (!setupState.setupComplete) {
        return c.json(
          {
            error: "Dockyard setup is not complete yet",
            code: "SETUP_REQUIRED",
            setupUrl: "/setup",
          },
          503,
        );
      }
    }

    await next();
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "strict-origin-when-cross-origin");
  });

  // 1. Core / Internal / Webhook routes
  const coreRoutes = new Hono()
    .get("/healthz", async (c) => {
      const [setupState, sysCfg] = await Promise.all([
        getSetupState(deps.db),
        getSystemConfig(deps.db),
      ]);
      const uptimeSec = Math.max(0, Math.floor((clock.now().getTime() - startedAtMs) / 1000));
      return c.json(
        {
          ok: true,
          sha: commitSha,
          version,
          uptimeSec,
          setupComplete: setupState.setupComplete,
          mode: sysCfg.mode,
        },
        200,
      );
    })
    .all("/internal/auth", async (c) => {
      const decision = await evaluateForwardAuthRequest({
        db: deps.db,
        clock,
        cloudflare: deps.cloudflare,
        jwksOverride: deps.jwksOverride,
        forwardedHost: c.req.header("x-forwarded-host") ?? c.req.header("host"),
        forwardedUri: c.req.header("x-forwarded-uri") ?? "/",
        cfAccessJwt: c.req.header("cf-access-jwt-assertion"),
      });

      if (!decision.allowed) {
        return c.json({ ok: false, error: decision.reason }, decision.status);
      }

      c.header(DOCKYARD_USER_EMAIL_HEADER, decision.email);
      c.header(DOCKYARD_USER_ROLE_HEADER, decision.role);
      return c.body(null, 200);
    })
    .all("/internal/wake/:deploymentId", async (c) => {
      const deploymentId = c.req.param("deploymentId");
      try {
        const woken = await deps.deployEngine.wakePreview(deploymentId);
        const inspected = await deps.docker.inspectContainer(woken.upstreamHost);
        const targetHost = inspected?.ipAddress ?? woken.upstreamHost;
        const originalUri = c.req.header("x-dockyard-wake-original-uri") ?? "/";
        const targetUrl = `http://${targetHost}:${woken.port}${originalUri.startsWith("/") ? originalUri : `/${originalUri}`}`;

        const forwardHeaders = new Headers();
        for (const [k, v] of c.req.raw.headers.entries()) {
          const lower = k.toLowerCase();
          if (lower === "host" || lower === "content-length" || lower === "connection") {
            continue;
          }
          forwardHeaders.set(k, v);
        }

        const method = c.req.method;
        const hasBody = method !== "GET" && method !== "HEAD";
        const body = hasBody ? await c.req.arrayBuffer() : undefined;

        const upstreamRes = await wakeFetcher(targetUrl, {
          method,
          headers: forwardHeaders,
          body,
          redirect: "manual",
        });

        const resHeaders = new Headers(upstreamRes.headers);
        resHeaders.set("X-Dockyard-Preview-Woken", woken.wasSleeping ? "true" : "false");
        return new Response(upstreamRes.body, {
          status: upstreamRes.status,
          headers: resHeaders,
        });
      } catch (error) {
        return c.json(
          { error: error instanceof Error ? error.message : "Failed to wake preview" },
          502,
        );
      }
    })
    .post("/hooks/github", async (c) => {
      if (!deps.githubSync) {
        return c.json({ error: "GitHub sync is not configured" }, 503);
      }
      const rawBody = await c.req.text();
      const signature = c.req.header("x-hub-signature-256") ?? "";
      const eventName = c.req.header("x-github-event") ?? "";

      const valid = await deps.githubSync.verifyWebhook(rawBody, signature);
      if (!valid) {
        return c.json({ error: "Invalid webhook signature" }, 401);
      }

      let payload: unknown;
      try {
        payload = JSON.parse(rawBody);
      } catch {
        return c.json({ error: "Invalid JSON payload" }, 400);
      }

      const result = await deps.githubSync.handleWebhookEvent(eventName, payload);
      return c.json({ ok: true, result }, 200);
    });

  // 2. Setup Wizard routes (`/api/setup/*`)
  const setupRoutes = new Hono()
    .get("/status", async (c) => {
      const [setupState, sysCfg, storedToken, tunnelStatus, githubAppSlug] = await Promise.all([
        getSetupState(deps.db),
        getSystemConfig(deps.db),
        getSettingJson<{ expiresAt: string }>(deps.db, SETTINGS_SETUP_TOKEN),
        deps.cloudflared ? deps.cloudflared.getStatus().catch(() => null) : Promise.resolve(null),
        deps.vault.getSystemSecret("github_app_slug").catch(() => undefined),
      ]);
      const cleanGhSlug = githubAppSlug?.trim() || null;
      return c.json(
        {
          setupComplete: setupState.setupComplete,
          mode: sysCfg.mode,
          domain: sysCfg.domain,
          ownerEmail: sysCfg.ownerEmail,
          quickTunnelUrl: tunnelStatus?.quickTunnelUrl ?? null,
          githubAppSlug: cleanGhSlug,
          githubInstallUrl: cleanGhSlug
            ? `https://github.com/apps/${encodeURIComponent(cleanGhSlug)}/installations/new`
            : null,
          steps: setupState,
          tokenExpiresAt: storedToken?.expiresAt ?? null,
        },
        200,
      );
    })
    .post("/mode", zJson(SetupModeSchema), async (c) => {
      const auth = await requireSetupOrOwnerAuth(c.req.raw.headers);
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const body = c.req.valid("json");
      const current = await getSystemConfig(deps.db);
      const nextDomain = body.mode === "local" ? "localhost" : (body.domain ?? current.domain);

      const nextConfig: SystemConfig = parseSystemConfig({
        ...current,
        mode: body.mode,
        domain: nextDomain,
        ownerEmail: body.ownerEmail,
        defaultWorkflowMode: body.defaultWorkflowMode ?? current.defaultWorkflowMode,
      });

      const nowIso = clock.nowIso();
      await setSettingJson(deps.db, SETTINGS_SYSTEM_CONFIG, nextConfig, nowIso);

      if (body.mode === "local" && deps.cloudflared) {
        await deps.cloudflared.ensureLocalMode();
      }

      const state = await getSetupState(deps.db);
      state.modeSelected = true;
      await setSettingJson(deps.db, SETTINGS_SETUP_STATE, state, nowIso);
      await recordAudit(auth.principal.email, "setup.mode", body.mode, { domain: nextDomain });

      return c.json({ ok: true, config: nextConfig, steps: state }, 200);
    })
    .get("/recovery-key", async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "setup");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const state = await getSetupState(deps.db);
      if (state.recoveryKeyConfirmed || state.setupComplete) {
        return c.json(
          {
            error:
              "Recovery key has already been confirmed and cannot be retrieved over HTTP again",
            code: "RECOVERY_KEY_ALREADY_CONFIRMED",
          },
          410,
        );
      }
      const masterKeyPath = join(deps.keysDir, "master.key");
      if (!existsSync(masterKeyPath)) {
        return c.json({ error: "Vault master key not initialized" }, 404);
      }
      const recoveryKey = readFileSync(masterKeyPath, "utf8").trim();
      return c.json(
        { recoveryKey, warning: "Save this key offline now; it will only be shown once." },
        200,
      );
    })
    .post("/recovery-key/confirm", async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "setup");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const state = await getSetupState(deps.db);
      state.recoveryKeyConfirmed = true;
      await setSettingJson(deps.db, SETTINGS_SETUP_STATE, state, clock.nowIso());
      await recordAudit(auth.principal.email, "setup.recovery_key.confirmed", "vault");
      return c.json({ ok: true, recoveryKeyConfirmed: true }, 200);
    })
    .post("/github/manifest", zJson(SetupGithubManifestSchema), async (c) => {
      const auth = await requireSetupOrOwnerAuth(c.req.raw.headers);
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      if (!deps.github) {
        return c.json({ error: "GitHub adapter is unavailable" }, 503);
      }
      const body = c.req.valid("json");
      const sysCfg = await getSystemConfig(deps.db);
      const base = body.publicBaseUrl.replace(/\/+$/, "");
      // Use permanent `https://hq.<domain>` for the GitHub App homepage & webhook URL
      // whenever Cloudflare mode has a public domain, while keeping callbackUrl on the
      // currently reachable setup origin so the browser redirect preserves sessionStorage!
      const permanentBase =
        sysCfg.mode === "cloudflare" && sysCfg.domain && sysCfg.domain !== "localhost"
          ? `https://hq.${sysCfg.domain}`
          : base;
      const appName =
        body.name && body.name.length > 0 ? body.name : generateDefaultGitHubAppName(sysCfg.domain);
      const manifest = deps.github.buildAppManifest({
        name: appName,
        url: permanentBase,
        callbackUrl: `${base}/api/setup/github/callback`,
        webhookUrl: `${permanentBase}/hooks/github`,
      });
      const state = randomBytes(32).toString("hex");
      const expiresAt = new Date(clock.now().getTime() + 15 * 60 * 1000).toISOString();
      await setSettingJson(
        deps.db,
        SETTINGS_GITHUB_MANIFEST_STATE,
        { stateHash: sha256Hex(state), expiresAt },
        clock.nowIso(),
      );
      return c.json(
        {
          manifest,
          createUrl: `https://github.com/settings/apps/new?state=${state}`,
          state,
        },
        200,
      );
    })
    .get("/github/callback", async (c) => {
      if (!deps.github) {
        return c.json({ error: "GitHub adapter is unavailable" }, 503);
      }
      const code = c.req.query("code")?.trim();
      if (!code) {
        return c.json({ error: "Missing GitHub manifest callback code" }, 400);
      }

      // Top-level browser redirect from github.com carries no Authorization or setup-token header;
      // strictly authenticate via the cryptographically random one-time `state` nonce!
      const providedState = c.req.query("state")?.trim();
      const storedState = await getSettingJson<{ stateHash?: string; expiresAt?: string }>(
        deps.db,
        SETTINGS_GITHUB_MANIFEST_STATE,
      );
      const expMs = storedState?.expiresAt ? Date.parse(storedState.expiresAt) : Number.NaN;
      const isStateValid =
        Boolean(providedState) &&
        Boolean(storedState?.stateHash) &&
        !Number.isNaN(expMs) &&
        clock.now().getTime() < expMs &&
        timingSafeEqualStrings(sha256Hex(providedState ?? ""), storedState?.stateHash ?? "");

      if (!isStateValid) {
        return c.json({ error: "Invalid, missing, or expired GitHub manifest state" }, 401);
      }

      // Consume one-time state nonce immediately to prevent replay
      await setSettingJson(deps.db, SETTINGS_GITHUB_MANIFEST_STATE, null, clock.nowIso());

      const converted = await deps.github.exchangeManifestCode(code);
      await deps.vault.setSystemSecret("github_app_id", String(converted.id));
      await deps.vault.setSystemSecret("github_app_slug", converted.slug);
      await deps.vault.setSystemSecret("github_app_pem", converted.pem);
      await deps.vault.setSystemSecret("github_webhook_secret", converted.webhookSecret);
      await deps.vault.setSystemSecret("github_client_secret", converted.clientSecret);

      const state = await getSetupState(deps.db);
      state.githubConfigured = true;
      await setSettingJson(deps.db, SETTINGS_SETUP_STATE, state, clock.nowIso());
      await recordAudit("setup", "setup.github.connected", converted.slug, { appId: converted.id });

      if ((c.req.header("accept") ?? "").includes("text/html")) {
        return c.redirect(
          state.setupComplete ? "/settings?github=connected" : "/setup?github=connected&step=2",
          302,
        );
      }

      return c.json(
        {
          ok: true,
          app: {
            id: converted.id,
            slug: converted.slug,
            name: converted.name,
            htmlUrl: converted.htmlUrl,
          },
        },
        200,
      );
    })
    .post("/cloudflare", zJson(SetupCloudflareSchema), async (c) => {
      const auth = await requireSetupOrOwnerAuth(c.req.raw.headers);
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      if (!deps.cloudflare) {
        return c.json({ error: "Cloudflare adapter is unavailable" }, 503);
      }

      const body = c.req.valid("json");
      const verify = await deps.cloudflare.verifyToken(body.apiToken);
      if (!verify.valid) {
        return c.json({ error: verify.message ?? "Invalid Cloudflare API token" }, 400);
      }

      const zones = await deps.cloudflare.listZones(body.apiToken);
      if (zones.length === 0) {
        return c.json(
          {
            error:
              "No accessible Cloudflare zones found for this API token. Ensure Zone: Read and Zone: DNS Edit permissions are granted.",
          },
          400,
        );
      }

      const requestedDomain = body.domain?.trim().toLowerCase();
      let selectedZone: (typeof zones)[number] | undefined;
      if (body.zoneId) {
        selectedZone = zones.find((z) => z.id === body.zoneId);
        if (!selectedZone) {
          return c.json(
            {
              error: `Cloudflare zone "${body.zoneId}" not found. Accessible zones: ${zones.map((z) => z.name).join(", ")}`,
            },
            400,
          );
        }
      } else if (requestedDomain) {
        selectedZone =
          zones.find((z) => z.name.toLowerCase() === requestedDomain) ??
          zones
            .filter((z) => requestedDomain.endsWith(`.${z.name.toLowerCase()}`))
            .sort((a, b) => b.name.length - a.name.length)[0];
        if (!selectedZone) {
          return c.json(
            {
              error: `Domain "${requestedDomain}" does not match any accessible Cloudflare zone (${zones.map((z) => z.name).join(", ")}).`,
            },
            400,
          );
        }
      } else {
        selectedZone = zones[0];
      }

      if (!selectedZone) {
        return c.json({ error: "No accessible Cloudflare zones found for this API token" }, 400);
      }

      let accountId = body.accountId ?? selectedZone.accountId;
      if (!accountId) {
        const accounts = await deps.cloudflare.listAccounts(body.apiToken).catch(() => []);
        accountId = accounts[0]?.id ?? "";
      }
      if (!accountId) {
        return c.json({ error: "Could not auto-discover Cloudflare Account ID from token." }, 400);
      }

      const ztStatus = await deps.cloudflare.checkZeroTrustStatus(accountId, body.apiToken);
      if (!ztStatus.active) {
        if (ztStatus.permissionError) {
          return c.json(
            {
              ok: false,
              error: ztStatus.permissionError,
              permissionError: true,
            },
            403,
          );
        }
        return c.json(
          {
            ok: false,
            zeroTrustActive: false,
            activationUrl: ztStatus.activationUrl,
            zones,
            message: "Cloudflare Zero Trust Free is not active on this account yet.",
          },
          409,
        );
      }

      await deps.vault.setSystemSecret("cloudflare_api_token", body.apiToken);
      const tunnel = await deps.cloudflare.ensureNamedTunnel({
        accountId,
        name: body.tunnelName ?? `dockyard-${selectedZone.name.replace(/\./g, "-")}`,
      });
      await deps.vault.setSystemSecret(CLOUDFLARE_TUNNEL_TOKEN_VAULT_KEY, tunnel.tunnelToken);

      const currentCfg = await getSystemConfig(deps.db);
      const resolvedDomain = requestedDomain ?? selectedZone.name;
      const nextCfg = parseSystemConfig({
        ...currentCfg,
        mode: "cloudflare",
        domain: resolvedDomain,
        cloudflareAccountId: accountId,
        cloudflareZoneId: selectedZone.id,
        cloudflareTunnelId: tunnel.tunnelId,
        cloudflareTeamDomain: ztStatus.teamDomain ?? undefined,
      });

      const nowIso = clock.nowIso();
      await setSettingJson(deps.db, SETTINGS_SYSTEM_CONFIG, nextCfg, nowIso);
      if (body.accessAud) {
        await setSettingJson(deps.db, SETTINGS_CF_ACCESS_AUD, body.accessAud, nowIso);
      }

      const synced = await syncCloudflareIfEnabled({
        preserveExplicitAud: body.accessAud,
      });

      // Reload Caddy immediately with the new domain and cloudflare mode
      await deps.deployEngine.syncCaddyConfig();

      const rawReqHost = (c.req.header("x-forwarded-host") ?? c.req.header("host") ?? "")
        .trim()
        .toLowerCase();
      const reqHost = rawReqHost.includes(":")
        ? rawReqHost.slice(0, rawReqHost.indexOf(":"))
        : rawReqHost;
      const viaQuickTunnel = reqHost.endsWith(".trycloudflare.com");

      let permanentTunnelSwapped = false;
      let swapScheduled = false;
      if (deps.cloudflared) {
        if (viaQuickTunnel) {
          // Defer swapping `dockyard-cloudflared` briefly so this HTTP 200 JSON response
          // flushes cleanly across the active Quick Tunnel before the container is replaced!
          const manager = deps.cloudflared;
          setTimeout(() => {
            void manager.swapToPermanentTunnel().catch((err) => {
              logger.error("Deferred swap to permanent Cloudflare Tunnel failed", {
                error: err instanceof Error ? err.message : String(err),
              });
            });
          }, 750);
          permanentTunnelSwapped = true;
          swapScheduled = true;
        } else {
          const swap = await deps.cloudflared.swapToPermanentTunnel();
          permanentTunnelSwapped = swap.connected;
        }
      }

      const state = await getSetupState(deps.db);
      state.cloudflareConfigured = true;
      await setSettingJson(deps.db, SETTINGS_SETUP_STATE, state, nowIso);
      await recordAudit(auth.principal.email, "setup.cloudflare.connected", resolvedDomain, {
        tunnelId: tunnel.tunnelId,
      });

      const finalAud =
        synced?.hqAud ?? (await getSettingJson<string>(deps.db, SETTINGS_CF_ACCESS_AUD));

      return c.json(
        {
          ok: true,
          zeroTrustActive: true,
          domain: resolvedDomain,
          hqUrl: `https://hq.${resolvedDomain}`,
          teamDomain: ztStatus.teamDomain,
          accessAudConfigured: Boolean(finalAud),
          zone: selectedZone,
          tunnelId: tunnel.tunnelId,
          permanentTunnelSwapped,
          swapScheduled,
        },
        200,
      );
    })
    .post("/preflight", async (c) => {
      const auth = await requireSetupOrOwnerAuth(c.req.raw.headers);
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const sysCfg = await getSystemConfig(deps.db);
      const probes: Array<{ id: string; name: string; ok: boolean; message: string }> = [];

      // Probe 1: Docker & VolumeOptions.Subpath
      try {
        const daemon = await deps.docker.inspectDaemon();
        probes.push({
          id: "docker_subpath",
          name: "Docker Daemon & Volume Subpath",
          ok: daemon.supportsVolumeSubpath,
          message: daemon.supportsVolumeSubpath
            ? `Docker ${daemon.serverVersion} supports VolumeOptions.Subpath`
            : `Docker ${daemon.serverVersion} is older than 26.0 (subpath unsupported)`,
        });
      } catch (error) {
        probes.push({
          id: "docker_subpath",
          name: "Docker Daemon & Volume Subpath",
          ok: false,
          message: error instanceof Error ? error.message : "Docker probe failed",
        });
      }

      // Probe 2: Caddy Unix Socket / HSTS
      try {
        const healthy = await deps.caddy.healthCheck();
        probes.push({
          id: "caddy_socket",
          name: "Caddy Unix Socket & HSTS",
          ok: healthy,
          message: healthy
            ? "Caddy Admin API is reachable over Unix socket"
            : "Caddy Admin Unix socket health check failed",
        });
      } catch (error) {
        probes.push({
          id: "caddy_socket",
          name: "Caddy Unix Socket & HSTS",
          ok: false,
          message: error instanceof Error ? error.message : "Caddy probe failed",
        });
      }

      // Probe 3: Tunnel / HTTPS
      if (sysCfg.mode === "local") {
        probes.push({
          id: "tunnel_https",
          name: "Tunnel / HTTPS",
          ok: true,
          message: "Local mode active (*.localhost); Cloudflare Tunnel skipped",
        });
      } else {
        const status = deps.cloudflared ? await deps.cloudflared.getStatus() : null;
        const ok = Boolean(status?.running && status.mode === "permanent");
        probes.push({
          id: "tunnel_https",
          name: "Tunnel / HTTPS",
          ok,
          message: ok
            ? "Permanent dockyard-cloudflared tunnel is running"
            : "Permanent dockyard-cloudflared tunnel is not running",
        });
      }

      // Probe 4: Cloudflare Access JWT / JWKS + AUD
      if (sysCfg.mode === "local") {
        probes.push({
          id: "cf_access_jwt",
          name: "Cloudflare Access JWT",
          ok: true,
          message: "Local mode active; localhost owner identity enabled",
        });
      } else {
        try {
          const team = sysCfg.cloudflareTeamDomain;
          const expectedAud = await getSettingJson<string>(deps.db, SETTINGS_CF_ACCESS_AUD);
          const jwks =
            deps.jwksOverride ??
            (team && deps.cloudflare ? await deps.cloudflare.fetchJwks(team) : { keys: [] });
          const ok = Boolean(team && jwks.keys.length > 0 && expectedAud);
          probes.push({
            id: "cf_access_jwt",
            name: "Cloudflare Access JWT",
            ok,
            message: ok
              ? `Fetched ${jwks.keys.length} RSA signing key(s) from ${team} and HQ AUD tag is configured`
              : !team || jwks.keys.length === 0
                ? "Missing Cloudflare Access team domain or empty JWKS"
                : "Cloudflare Access Application AUD tag is not configured yet (re-run Cloudflare connect)",
          });
        } catch (error) {
          probes.push({
            id: "cf_access_jwt",
            name: "Cloudflare Access JWT",
            ok: false,
            message: error instanceof Error ? error.message : "JWKS fetch failed",
          });
        }
      }

      // Probe 5: GitHub App & Webhook
      try {
        const ghId = await deps.vault.getSystemSecret("github_app_id");
        if (!ghId && sysCfg.mode === "local") {
          probes.push({
            id: "github_app",
            name: "GitHub App & Webhook",
            ok: true,
            message: "GitHub App optional in Local Mode (can be connected later)",
          });
        } else if (ghId && deps.github) {
          const jwt = await deps.github.mintAppJwt();
          probes.push({
            id: "github_app",
            name: "GitHub App & Webhook",
            ok: jwt.split(".").length === 3,
            message: `GitHub App #${ghId} RS256 JWT minting verified`,
          });
        } else {
          probes.push({
            id: "github_app",
            name: "GitHub App & Webhook",
            ok: false,
            message: "GitHub App credentials not configured",
          });
        }
      } catch (error) {
        probes.push({
          id: "github_app",
          name: "GitHub App & Webhook",
          ok: false,
          message: error instanceof Error ? error.message : "GitHub App probe failed",
        });
      }

      // Probe 6: Age Vault & Separate Keys Isolation
      try {
        await deps.vault.listSystemSecretKeys();
        const keyInsideData = isPathInsideDir(deps.keysDir, deps.dataDir);
        probes.push({
          id: "age_vault",
          name: "Age Vault & Key Isolation",
          ok: !keyInsideData,
          message: keyInsideData
            ? "Security violation: keysDir must be outside dataDir"
            : "AgeVault operational and master.key is isolated from dataDir",
        });
      } catch (error) {
        probes.push({
          id: "age_vault",
          name: "Age Vault & Key Isolation",
          ok: false,
          message: error instanceof Error ? error.message : "AgeVault probe failed",
        });
      }

      const passed = probes.every((p) => p.ok);
      const state = await getSetupState(deps.db);
      state.preflightPassed = passed;
      await setSettingJson(deps.db, SETTINGS_SETUP_STATE, state, clock.nowIso());

      return c.json({ passed, probes }, 200);
    })
    .post("/complete", async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "setup");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const state = await getSetupState(deps.db);
      if (!state.recoveryKeyConfirmed) {
        return c.json(
          { error: "You must confirm saving the vault recovery key before completing setup" },
          400,
        );
      }

      const nowIso = clock.nowIso();
      state.setupComplete = true;
      state.completedAt = nowIso;
      await setSettingJson(deps.db, SETTINGS_SETUP_STATE, state, nowIso);
      // Invalidate all active setup tokens once setup is complete
      await clearSetupTokens(deps.db, nowIso);
      await deps.deployEngine.syncCaddyConfig().catch(() => {});
      await recordAudit(auth.principal.email, "setup.completed", "dockyard");

      return c.json({ ok: true, setupComplete: true, completedAt: nowIso }, 200);
    });

  // 3. Apps, Deployments, Env Vault, Groups Binding, Backups & App Pentest (`/api/apps/*`)
  const appsRoutes = new Hono()
    .get("/", async (c) => {
      // Allow both HQ auth and `ship` Chrome extension feedback token!
      const auth = await requireAuth(c.req.raw.headers, "feedback");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }

      const sysCfg = await getSystemConfig(deps.db);
      const allApps = await deps.db.query.apps.findMany({ orderBy: [desc(apps.updatedAt)] });
      const since24h = new Date(clock.now().getTime() - 24 * 60 * 60 * 1000).toISOString();

      const enriched = await Promise.all(
        allApps.map(async (appRow) => {
          const [latestDeployment, recentMetrics, openFindings] = await Promise.all([
            deps.db.query.deployments.findFirst({
              where: eq(deployments.appId, appRow.id),
              orderBy: [desc(deployments.createdAt)],
            }),
            deps.db.query.metricsHourly.findMany({
              where: and(
                eq(metricsHourly.appId, appRow.id),
                gte(metricsHourly.bucketHour, since24h),
              ),
            }),
            deps.db.query.pentestFindings.findMany({
              where: and(eq(pentestFindings.appId, appRow.id), eq(pentestFindings.status, "open")),
            }),
          ]);

          const requests24h = recentMetrics.reduce((sum, m) => sum + m.requests, 0);
          const errors5xx24h = recentMetrics.reduce((sum, m) => sum + m.status5xx, 0);
          const uptimeChecks = recentMetrics.reduce((sum, m) => sum + m.uptimeChecks, 0);
          const uptimeOk = recentMetrics.reduce((sum, m) => sum + m.uptimeOk, 0);

          const parsedYaml = parseJsonOrNull<AppYaml>(appRow.appYamlJson);
          const primaryHost = `${appRow.slug}.${sysCfg.domain}`;
          const scheme = sysCfg.mode === "local" ? "http" : "https";
          const domains = [primaryHost, ...(appRow.customDomain ? [appRow.customDomain] : [])];

          return {
            // Dockyard fields
            id: appRow.id,
            slug: appRow.slug,
            repoOwner: appRow.repoOwner,
            repoName: appRow.repoName,
            defaultBranch: appRow.defaultBranch,
            visibility: appRow.visibility,
            workflowMode: appRow.workflowMode,
            customDomain: appRow.customDomain,
            status: appRow.status,
            liveSha: appRow.liveSha,
            prevSha: appRow.prevSha,
            lastDeployedAt: appRow.lastDeployedAt,
            pendingExposure: parseJsonOrNull<AppAccessSpec>(appRow.pendingExposureJson),
            latestDeployment: latestDeployment ?? null,
            metrics24h: {
              requests: requests24h,
              status5xx: errors5xx24h,
              uptimePercent:
                uptimeChecks > 0 ? Number(((uptimeOk / uptimeChecks) * 100).toFixed(2)) : 100,
            },
            openPentestCount: openFindings.length,
            // `ship` Chrome MV3 overlay compatibility fields
            fullName: `${appRow.repoOwner}/${appRow.repoName}`,
            owner: appRow.repoOwner,
            name: appRow.slug,
            description: null,
            topics: ["dockyard"],
            isCoolify: true,
            exposure: appRow.visibility === "public" ? "public" : "private",
            db: parsedYaml?.runtime.db ?? "none",
            domain: primaryHost,
            appUrl: `${scheme}://${primaryHost}`,
            domains,
            healthcheck: parsedYaml?.runtime.healthcheck ?? "/healthz",
            pushedAt: appRow.updatedAt,
            htmlUrl: `https://github.com/${appRow.repoOwner}/${appRow.repoName}`,
          };
        }),
      );

      const scope = c.req.query("scope") === "all" ? "all" : "coolify";
      return c.json(
        {
          fetchedAt: clock.nowIso(),
          scope,
          apps: enriched,
          warnings: [],
        },
        200,
      );
    })
    .post("/", zJson(CreateAppSchema), async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }

      const body = c.req.valid("json");
      const existing = await deps.db.query.apps.findFirst({ where: eq(apps.slug, body.slug) });
      if (existing) {
        return c.json({ error: `App with slug "${body.slug}" already exists` }, 409);
      }

      const sysCfg = await getSystemConfig(deps.db);
      let repoOwner = body.repoOwner ?? "local";
      let repoName = body.repoName ?? body.slug;

      if (body.createGitHubRepo && deps.github) {
        const createdRepo = await deps.github.createRepo({
          name: repoName,
          isPrivate: true,
          autoInit: true,
        });
        repoOwner = createdRepo.owner;
        repoName = createdRepo.name;
        await deps.github.ensureBranchProtection(repoOwner, repoName, body.defaultBranch);
      }

      const workspaceDir = join(workspacesDir, body.slug);
      createStarterWorkspace(workspaceDir, body.slug, body.db, {
        templateId: body.templateId,
        archetype: body.archetype,
        visibility: body.visibility,
        startersDir: deps.startersDir,
        guidesDir: deps.guidesDir,
      });

      const starterYaml = parseAppYaml(readFileSync(join(workspaceDir, "app.yaml"), "utf8"));
      const initialVisibility = body.visibility ?? "private";
      const nowIso = clock.nowIso();
      const appId = `app_${randomUUID().slice(0, 12)}`;

      await deps.db.insert(apps).values({
        id: appId,
        slug: body.slug,
        repoOwner,
        repoName,
        defaultBranch: body.defaultBranch,
        visibility: initialVisibility,
        workflowMode: body.workflowMode ?? sysCfg.defaultWorkflowMode,
        status: "pending",
        appYamlJson: JSON.stringify({
          ...starterYaml,
          access: { ...starterYaml.access, default: initialVisibility },
        }),
        approvedExposureJson: JSON.stringify({
          ...starterYaml.access,
          default: initialVisibility,
        }),
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      await recordAudit(auth.principal.email, "app.created", body.slug, {
        repoOwner,
        repoName,
        db: body.db,
      });

      let deployResult = null;
      if (body.deployNow) {
        deployResult = await deps.deployEngine.deployProd({
          slug: body.slug,
          commitSha: `init${randomBytes(6).toString("hex")}`,
          contextDir: workspaceDir,
          verifiedPrMerge: true,
          ciChecksPassed: true,
          exposureApproved: true,
        });
      }

      const created = await deps.db.query.apps.findFirst({ where: eq(apps.id, appId) });
      return c.json({ ok: true, app: created, deployResult }, 201);
    })
    .post("/import", zJson(ImportAppSchema), async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }

      const body = c.req.valid("json");
      const existing = await deps.db.query.apps.findFirst({ where: eq(apps.slug, body.slug) });
      if (existing) {
        return c.json({ error: `App with slug "${body.slug}" already exists` }, 409);
      }

      const sysCfg = await getSystemConfig(deps.db);
      let defaultBranch = body.defaultBranch ?? "main";
      let appYaml: AppYaml | null = null;

      if (deps.github) {
        const repoInfo = await deps.github.getRepo(body.repoOwner, body.repoName);
        defaultBranch = body.defaultBranch ?? repoInfo.defaultBranch;
        const yamlText = await deps.github.getFileContent(
          body.repoOwner,
          body.repoName,
          "app.yaml",
          defaultBranch,
        );
        if (yamlText) {
          appYaml = parseAppYaml(yamlText);
        }
      }

      const nowIso = clock.nowIso();
      const appId = `app_${randomUUID().slice(0, 12)}`;
      const baselineAccess: AppAccessSpec = {
        default: "private",
        public_paths: [],
        protected_paths: appYaml?.access.protected_paths ?? [],
      };

      await deps.db.insert(apps).values({
        id: appId,
        slug: body.slug,
        repoOwner: body.repoOwner,
        repoName: body.repoName,
        defaultBranch,
        visibility: "private",
        workflowMode: body.workflowMode ?? sysCfg.defaultWorkflowMode,
        status: "pending",
        appYamlJson: appYaml ? JSON.stringify(appYaml) : null,
        approvedExposureJson: JSON.stringify(baselineAccess),
        pendingExposureJson:
          appYaml && appYaml.access.default !== "private" ? JSON.stringify(appYaml.access) : null,
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      await recordAudit(auth.principal.email, "app.imported", body.slug, {
        repo: `${body.repoOwner}/${body.repoName}`,
      });

      const created = await deps.db.query.apps.findFirst({ where: eq(apps.id, appId) });
      return c.json({ ok: true, app: created }, 201);
    })
    .get("/:slug", async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const slug = c.req.param("slug");
      const appRow = await deps.db.query.apps.findFirst({ where: eq(apps.slug, slug) });
      if (!appRow) {
        return c.json({ error: `App "${slug}" not found` }, 404);
      }

      const [sysCfg, appDeps, envKeys, runs, findings, appBackups, bindings] = await Promise.all([
        getSystemConfig(deps.db),
        deps.db.query.deployments.findMany({
          where: eq(deployments.appId, appRow.id),
          orderBy: [desc(deployments.createdAt)],
        }),
        deps.vault.listAppSecretKeys(slug),
        deps.db.query.pentestRuns.findMany({
          where: eq(pentestRuns.appId, appRow.id),
          orderBy: [desc(pentestRuns.createdAt)],
        }),
        deps.db.query.pentestFindings.findMany({
          where: eq(pentestFindings.appId, appRow.id),
        }),
        deps.db.query.backups.findMany({
          where: eq(backups.appId, appRow.id),
          orderBy: [desc(backups.createdAt)],
        }),
        deps.db.query.appGroupAccess.findMany({
          where: eq(appGroupAccess.appId, appRow.id),
        }),
      ]);

      const scheme = sysCfg.mode === "local" ? "http" : "https";
      const primaryUrl = `${scheme}://${appRow.slug}.${sysCfg.domain}`;

      return c.json(
        {
          app: appRow,
          mode: sysCfg.mode,
          domain: sysCfg.domain,
          primaryUrl,
          appYaml: parseJsonOrNull<AppYaml>(appRow.appYamlJson),
          approvedExposure: parseJsonOrNull<AppAccessSpec>(appRow.approvedExposureJson),
          pendingExposure: parseJsonOrNull<AppAccessSpec>(appRow.pendingExposureJson),
          deployments: appDeps,
          envKeys,
          pentestRuns: runs,
          pentestFindings: findings,
          backups: appBackups,
          groupIds: bindings.map((b) => b.groupId),
        },
        200,
      );
    })
    .patch("/:slug", zJson(UpdateAppSchema), async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const slug = c.req.param("slug");
      const appRow = await deps.db.query.apps.findFirst({ where: eq(apps.slug, slug) });
      if (!appRow) {
        return c.json({ error: `App "${slug}" not found` }, 404);
      }

      const body = c.req.valid("json");
      const currentYaml = parseJsonOrNull<AppYaml>(appRow.appYamlJson);
      const nextVisibility = body.visibility ?? appRow.visibility;
      const nextPublicPaths = body.publicPaths ?? currentYaml?.access.public_paths ?? [];
      const nextProtectedPaths = body.protectedPaths ?? currentYaml?.access.protected_paths ?? [];

      // Enforce Pre-Public Pentest Gate before flipping to `public` or adding `public_paths`!
      const isExposingPublic =
        (body.visibility === "public" && appRow.visibility !== "public") ||
        (body.publicPaths !== undefined && body.publicPaths.length > 0);

      if (isExposingPublic) {
        const latestRun = await deps.db.query.pentestRuns.findFirst({
          where: eq(pentestRuns.appId, appRow.id),
          orderBy: [desc(pentestRuns.createdAt)],
        });
        const allFindings = await deps.db.query.pentestFindings.findMany({
          where: eq(pentestFindings.appId, appRow.id),
        });
        const gate = evaluatePrePublicGate({
          targetVisibility: nextVisibility,
          targetPublicPaths: nextPublicPaths,
          targetCommitSha: appRow.liveSha ?? undefined,
          latestPentestRun: latestRun
            ? {
                status: latestRun.status as "pending" | "running" | "passed" | "failed" | "error",
                commitSha: latestRun.commitSha,
              }
            : null,
          openFindings: allFindings.map((f) => ({
            severity: f.severity,
            status: f.status,
            title: f.title,
          })),
        });

        if (!gate.allowed) {
          return c.json(
            {
              error: "Pre-Public Pentest Gate blocked public exposure",
              code: "PRE_PUBLIC_PENTEST_GATE_BLOCKED",
              blockers: gate.blockers,
            },
            412,
          );
        }
      }

      const nextAccess: AppAccessSpec = {
        default: nextVisibility,
        public_paths: nextPublicPaths,
        protected_paths: nextProtectedPaths,
      };

      const nextAppYaml: AppYaml | null = currentYaml
        ? { ...currentYaml, access: nextAccess }
        : null;

      await deps.db
        .update(apps)
        .set({
          workflowMode: body.workflowMode ?? appRow.workflowMode,
          customDomain: body.customDomain !== undefined ? body.customDomain : appRow.customDomain,
          visibility: nextVisibility,
          appYamlJson: nextAppYaml ? JSON.stringify(nextAppYaml) : appRow.appYamlJson,
          approvedExposureJson: JSON.stringify(nextAccess),
          pendingExposureJson: null,
          updatedAt: clock.nowIso(),
        })
        .where(eq(apps.id, appRow.id));

      await deps.deployEngine.syncCaddyConfig().catch(() => {});
      await syncCloudflareIfEnabled().catch(() => {});
      await recordAudit(auth.principal.email, "app.updated", slug, body);

      const updated = await deps.db.query.apps.findFirst({ where: eq(apps.id, appRow.id) });
      return c.json({ ok: true, app: updated }, 200);
    })
    .post("/:slug/exposure/approve", async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const slug = c.req.param("slug");
      const appRow = await deps.db.query.apps.findFirst({ where: eq(apps.slug, slug) });
      if (!appRow) {
        return c.json({ error: `App "${slug}" not found` }, 404);
      }
      const pending = parseJsonOrNull<AppAccessSpec>(appRow.pendingExposureJson);
      if (!pending) {
        return c.json({ error: "No pending exposure widening to approve" }, 400);
      }

      // Also enforce Pre-Public Pentest Gate if pending widens to public!
      const latestRun = await deps.db.query.pentestRuns.findFirst({
        where: eq(pentestRuns.appId, appRow.id),
        orderBy: [desc(pentestRuns.createdAt)],
      });
      const allFindings = await deps.db.query.pentestFindings.findMany({
        where: eq(pentestFindings.appId, appRow.id),
      });
      const gate = evaluatePrePublicGate({
        targetVisibility: pending.default,
        targetPublicPaths: pending.public_paths,
        targetCommitSha: appRow.liveSha ?? undefined,
        latestPentestRun: latestRun
          ? {
              status: latestRun.status as "pending" | "running" | "passed" | "failed" | "error",
              commitSha: latestRun.commitSha,
            }
          : null,
        openFindings: allFindings.map((f) => ({
          severity: f.severity,
          status: f.status,
          title: f.title,
        })),
      });
      if (!gate.allowed) {
        return c.json(
          {
            error: "Pre-Public Pentest Gate blocked approving exposure widening",
            code: "PRE_PUBLIC_PENTEST_GATE_BLOCKED",
            blockers: gate.blockers,
          },
          412,
        );
      }

      await deps.db
        .update(apps)
        .set({
          visibility: pending.default,
          approvedExposureJson: JSON.stringify(pending),
          pendingExposureJson: null,
          updatedAt: clock.nowIso(),
        })
        .where(eq(apps.id, appRow.id));

      await deps.deployEngine.syncCaddyConfig().catch(() => {});
      await syncCloudflareIfEnabled().catch(() => {});
      await recordAudit(auth.principal.email, "app.exposure.approved", slug, { approved: pending });

      return c.json({ ok: true, approvedExposure: pending }, 200);
    })
    .post("/:slug/exposure/reject", async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const slug = c.req.param("slug");
      const appRow = await deps.db.query.apps.findFirst({ where: eq(apps.slug, slug) });
      if (!appRow) {
        return c.json({ error: `App "${slug}" not found` }, 404);
      }
      await deps.db
        .update(apps)
        .set({ pendingExposureJson: null, updatedAt: clock.nowIso() })
        .where(eq(apps.id, appRow.id));
      await recordAudit(auth.principal.email, "app.exposure.rejected", slug);
      return c.json({ ok: true }, 200);
    })
    .post("/:slug/deploy", zJson(TriggerDeploySchema), async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const slug = c.req.param("slug");
      const appRow = await deps.db.query.apps.findFirst({ where: eq(apps.slug, slug) });
      if (!appRow) {
        return c.json({ error: `App "${slug}" not found` }, 404);
      }
      const body = c.req.valid("json");
      const contextDir = body.contextDir ?? join(workspacesDir, slug);
      const commitSha = body.commitSha ?? `manual${randomBytes(5).toString("hex")}`;

      const result =
        body.kind === "preview"
          ? await deps.deployEngine.deployPreview({
              slug,
              commitSha,
              ref: body.ref ?? "draft",
              prNumber: body.prNumber ?? null,
              contextDir,
            })
          : await deps.deployEngine.deployProd({
              slug,
              commitSha,
              ref: body.ref ?? appRow.defaultBranch,
              contextDir,
              verifiedPrMerge: body.verifiedPrMerge ?? true,
              ciChecksPassed: body.ciChecksPassed ?? true,
              exposureApproved: body.exposureApproved ?? false,
            });

      return c.json({ ok: result.ok, result }, result.ok ? 200 : 422);
    })
    .post("/:slug/publish", async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      if (!deps.githubSync) {
        return c.json({ error: "GitHub sync engine is not configured" }, 503);
      }
      const slug = c.req.param("slug");
      const result = await deps.githubSync.publishMakerDraft(slug);
      return c.json(result, result.ok ? 200 : 422);
    })
    .post("/:slug/undo", async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const slug = c.req.param("slug");
      const result = await deps.deployEngine.rollbackApp(slug);
      await recordAudit(auth.principal.email, "app.undo", slug, { ok: result.ok });
      return c.json(result, result.ok ? 200 : 422);
    })
    .post("/:slug/rollback", zJson(RollbackSchema), async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const slug = c.req.param("slug");
      const body = c.req.valid("json");
      const result = await deps.deployEngine.rollbackApp(slug, { backupId: body.backupId });
      await recordAudit(auth.principal.email, "app.rollback", slug, {
        ok: result.ok,
        backupId: body.backupId ?? null,
      });
      return c.json(result, result.ok ? 200 : 422);
    })
    .delete("/:slug", async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const slug = c.req.param("slug");
      const appRow = await deps.db.query.apps.findFirst({ where: eq(apps.slug, slug) });
      if (!appRow) {
        return c.json({ error: `App "${slug}" not found` }, 404);
      }

      const managed = await deps.docker.listManagedContainers({ appSlug: slug, all: true });
      for (const ctr of managed) {
        await deps.docker.stopAndRemoveContainer(ctr.id, 5).catch(() => {});
      }
      const caddyName = deps.caddyContainerName ?? "dockyard-caddy";
      const prodNet = getProdNetworkName(slug);
      await deps.docker.detachNetwork(prodNet, caddyName, true).catch(() => {});
      if (deps.selfContainerId) {
        await deps.docker.detachNetwork(prodNet, deps.selfContainerId, true).catch(() => {});
      }
      await deps.docker.removeNetwork(prodNet).catch(() => {});

      const appPreviews = await deps.db.query.deployments.findMany({
        where: and(eq(deployments.appId, appRow.id), eq(deployments.kind, "preview")),
      });
      for (const preview of appPreviews) {
        const previewNet = getPreviewNetworkName(slug, preview.ref);
        await deps.docker.detachNetwork(previewNet, caddyName, true).catch(() => {});
        if (deps.selfContainerId) {
          await deps.docker.detachNetwork(previewNet, deps.selfContainerId, true).catch(() => {});
        }
        await deps.docker.removeNetwork(previewNet).catch(() => {});
      }

      await deps.vault.deleteAllAppSecrets(slug);
      await deps.db.delete(apps).where(eq(apps.id, appRow.id));
      await deps.deployEngine.syncCaddyConfig().catch(() => {});
      await syncCloudflareIfEnabled().catch(() => {});
      await recordAudit(auth.principal.email, "app.deleted", slug);

      return c.json({ ok: true, deletedSlug: slug }, 200);
    })
    .get("/:slug/deployments", async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const slug = c.req.param("slug");
      const appRow = await deps.db.query.apps.findFirst({ where: eq(apps.slug, slug) });
      if (!appRow) {
        return c.json({ error: `App "${slug}" not found` }, 404);
      }
      const rows = await deps.db.query.deployments.findMany({
        where: eq(deployments.appId, appRow.id),
        orderBy: [desc(deployments.createdAt)],
      });
      return c.json({ deployments: rows }, 200);
    })
    .get("/:slug/logs", async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const slug = c.req.param("slug");
      const appRow = await deps.db.query.apps.findFirst({ where: eq(apps.slug, slug) });
      if (!appRow) {
        return c.json({ error: `App "${slug}" not found` }, 404);
      }
      const tail = Number.parseInt(c.req.query("tail") ?? "200", 10) || 200;
      if (!appRow.liveContainerId) {
        return c.json({ logs: "", containerId: null }, 200);
      }
      const logs = await deps.docker.getContainerLogs(appRow.liveContainerId, { tail });
      return c.json({ logs, containerId: appRow.liveContainerId }, 200);
    })
    .get("/:slug/logs/stream", async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const slug = c.req.param("slug");
      const appRow = await deps.db.query.apps.findFirst({ where: eq(apps.slug, slug) });
      if (!appRow) {
        return c.json({ error: `App "${slug}" not found` }, 404);
      }
      return streamSSE(c, async (stream) => {
        const logs = appRow.liveContainerId
          ? await deps.docker.getContainerLogs(appRow.liveContainerId, { tail: 200 })
          : "";
        for (const line of logs.split("\n")) {
          if (line.length > 0) {
            await stream.writeSSE({ event: "log", data: line });
          }
        }
        await stream.writeSSE({ event: "eof", data: "end" });
      });
    })
    .get("/:slug/previews", async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const slug = c.req.param("slug");
      const appRow = await deps.db.query.apps.findFirst({ where: eq(apps.slug, slug) });
      if (!appRow) {
        return c.json({ error: `App "${slug}" not found` }, 404);
      }
      const rows = await deps.db.query.deployments.findMany({
        where: and(eq(deployments.appId, appRow.id), eq(deployments.kind, "preview")),
        orderBy: [desc(deployments.createdAt)],
      });
      return c.json({ previews: rows }, 200);
    })
    .post("/:slug/previews/:deploymentId/wake", async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const deploymentId = c.req.param("deploymentId");
      const woken = await deps.deployEngine.wakePreview(deploymentId);
      return c.json({ ok: true, preview: woken }, 200);
    })
    .post("/:slug/previews/:deploymentId/sleep", async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const deploymentId = c.req.param("deploymentId");
      const dep = await deps.db.query.deployments.findFirst({
        where: and(eq(deployments.id, deploymentId), eq(deployments.kind, "preview")),
      });
      if (!dep) {
        return c.json({ error: "Preview deployment not found" }, 404);
      }
      if (dep.containerId) {
        await deps.docker.stopContainer(dep.containerId, 10).catch(() => {});
      }
      await deps.db
        .update(deployments)
        .set({ status: "sleeping" })
        .where(eq(deployments.id, dep.id));
      await deps.deployEngine.syncCaddyConfig().catch(() => {});
      return c.json({ ok: true, deploymentId: dep.id, status: "sleeping" }, 200);
    })
    // Write-Only Secrets (`/api/apps/:slug/env`)
    .get("/:slug/env", async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const slug = c.req.param("slug");
      const keys = await deps.vault.listAppSecretKeys(slug);
      // Write-only guarantee: strictly { key, updatedAt, fingerprint } metadata only!
      return c.json({ keys }, 200);
    })
    .put("/:slug/env/:key", zJson(SetEnvSchema), async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const slug = c.req.param("slug");
      const key = c.req.param("key");
      if (!ENV_VAR_NAME_REGEX.test(key)) {
        return c.json({ error: `Invalid environment variable name "${key}"` }, 400);
      }
      const body = c.req.valid("json");
      const meta = await deps.vault.setAppSecret(slug, key, body.value);
      await recordAudit(auth.principal.email, "env.set", `${slug}:${key}`, {
        fingerprint: meta.fingerprint,
      });

      let deployResult = null;
      if (body.redeploy) {
        const appRow = await deps.db.query.apps.findFirst({ where: eq(apps.slug, slug) });
        const workspaceDir = join(workspacesDir, slug);
        if (appRow && existsSync(workspaceDir)) {
          deployResult = await deps.deployEngine.deployProd({
            slug,
            commitSha: appRow.liveSha ?? `env${randomBytes(5).toString("hex")}`,
            ref: appRow.defaultBranch,
            contextDir: workspaceDir,
            verifiedPrMerge: true,
            ciChecksPassed: true,
          });
        }
      }

      // NEVER echo plaintext value back in response!
      return c.json(
        {
          ok: true,
          key: meta.key,
          updatedAt: meta.updatedAt,
          fingerprint: meta.fingerprint,
          deployResult,
        },
        200,
      );
    })
    .delete("/:slug/env/:key", async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const slug = c.req.param("slug");
      const key = c.req.param("key");
      const deleted = await deps.vault.deleteAppSecret(slug, key);
      await recordAudit(auth.principal.email, "env.deleted", `${slug}:${key}`);
      return c.json({ ok: true, deleted }, 200);
    })
    // Address Book group binding for gated apps
    .put("/:slug/groups", zJson(BindGroupsSchema), async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const slug = c.req.param("slug");
      const appRow = await deps.db.query.apps.findFirst({ where: eq(apps.slug, slug) });
      if (!appRow) {
        return c.json({ error: `App "${slug}" not found` }, 404);
      }
      const body = c.req.valid("json");
      await deps.db.delete(appGroupAccess).where(eq(appGroupAccess.appId, appRow.id));
      for (const groupId of Array.from(new Set(body.groupIds))) {
        await deps.db.insert(appGroupAccess).values({ appId: appRow.id, groupId });
      }
      await syncCloudflareIfEnabled().catch(() => {});
      await recordAudit(auth.principal.email, "app.groups.updated", slug, {
        groupIds: body.groupIds,
      });
      return c.json({ ok: true, groupIds: body.groupIds }, 200);
    })
    // SQLite Time Machine (`/api/apps/:slug/backups`)
    .get("/:slug/backups", async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const slug = c.req.param("slug");
      const appRow = await deps.db.query.apps.findFirst({ where: eq(apps.slug, slug) });
      if (!appRow) {
        return c.json({ error: `App "${slug}" not found` }, 404);
      }
      const rows = await deps.db.query.backups.findMany({
        where: eq(backups.appId, appRow.id),
        orderBy: [desc(backups.createdAt)],
      });
      return c.json({ backups: rows }, 200);
    })
    .post("/:slug/backups", async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const slug = c.req.param("slug");
      const appRow = await deps.db.query.apps.findFirst({ where: eq(apps.slug, slug) });
      if (!appRow) {
        return c.json({ error: `App "${slug}" not found` }, 404);
      }
      const appDataDir = join(deps.dataDir, "apps", slug, "data");
      const appBackupDir = join(deps.dataDir, "backups", slug);
      const bundle = await deps.deployEngine.backupManager.backupDataDir({
        appId: appRow.id,
        appSlug: slug,
        dataDir: appDataDir,
        backupDir: appBackupDir,
        kind: "manual",
        db: deps.db,
      });
      await recordAudit(auth.principal.email, "backup.created", slug, {
        fileCount: bundle.files.length,
      });
      return c.json({ ok: true, bundle }, 201);
    })
    .get("/:slug/backups/:backupId/download", async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const slug = c.req.param("slug");
      const backupId = c.req.param("backupId");
      const appRow = await deps.db.query.apps.findFirst({ where: eq(apps.slug, slug) });
      if (!appRow) {
        return c.json({ error: `App "${slug}" not found` }, 404);
      }
      const row = await deps.db.query.backups.findFirst({
        where: and(eq(backups.id, backupId), eq(backups.appId, appRow.id)),
      });
      if (!row) {
        return c.json({ error: "Backup not found" }, 404);
      }
      const backupDir = join(deps.dataDir, "backups", slug);
      const filePath = join(backupDir, row.filename);
      if (!isPathInsideDir(filePath, backupDir) || !existsSync(filePath)) {
        return c.json({ error: "Backup file missing on disk" }, 404);
      }
      const bytes = readFileSync(filePath);
      const downloadName = `${slug}-${row.id}.db`;
      return new Response(bytes, {
        status: 200,
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Disposition": `attachment; filename="${downloadName}"`,
          "Cache-Control": "no-store",
        },
      });
    })
    .post("/:slug/backups/:backupId/restore", async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const slug = c.req.param("slug");
      const backupId = c.req.param("backupId");
      const appRow = await deps.db.query.apps.findFirst({ where: eq(apps.slug, slug) });
      if (!appRow) {
        return c.json({ error: `App "${slug}" not found` }, 404);
      }
      const row = await deps.db.query.backups.findFirst({
        where: and(eq(backups.id, backupId), eq(backups.appId, appRow.id)),
      });
      if (!row) {
        return c.json({ error: "Backup not found" }, 404);
      }
      const backupDir = join(deps.dataDir, "backups", slug);
      const backupPath = join(backupDir, row.filename);
      if (!isPathInsideDir(backupPath, backupDir) || !existsSync(backupPath)) {
        return c.json({ error: "Backup file missing on disk" }, 404);
      }

      const appDataDir = join(deps.dataDir, "apps", slug, "data");
      const wasRunning = appRow.liveContainerId
        ? Boolean((await deps.docker.inspectContainer(appRow.liveContainerId))?.running)
        : false;

      // Stop container for exclusive WAL-safe restore, then restart!
      if (wasRunning && appRow.liveContainerId) {
        await deps.docker.stopContainer(appRow.liveContainerId, 10);
      }
      let restored: Awaited<ReturnType<typeof deps.deployEngine.backupManager.restoreBackup>>;
      try {
        restored = await deps.deployEngine.backupManager.restoreBackup(backupPath, appDataDir);
      } finally {
        if (wasRunning && appRow.liveContainerId) {
          await deps.docker.startContainer(appRow.liveContainerId);
        }
      }

      await recordAudit(auth.principal.email, "backup.restored", slug, {
        backupId,
        restoredPath: restored.restoredPath,
      });
      return c.json({ ok: true, restored, containerRestarted: wasRunning }, 200);
    })
    // App Security & Pentest (`/api/apps/:slug/pentest*`)
    .post("/:slug/pentest", zJson(TriggerPentestSchema), async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const slug = c.req.param("slug");
      const appRow = await deps.db.query.apps.findFirst({ where: eq(apps.slug, slug) });
      if (!appRow) {
        return c.json({ error: `App "${slug}" not found` }, 404);
      }
      const body = c.req.valid("json");
      if (body.adapter === "remote") {
        const queued = await remotePentest.enqueueRun({
          appId: appRow.id,
          commitSha: body.commitSha ?? appRow.liveSha ?? "head",
          trigger: body.trigger,
        });
        return c.json(
          { ok: true, mode: "remote", runId: queued.runId, status: queued.status },
          202,
        );
      }

      const result = await pentestOrchestrator.runIsolatedScan({
        appSlug: slug,
        commitSha: body.commitSha,
        imageTag: body.imageTag,
        trigger: body.trigger,
      });
      return c.json({ ok: true, mode: "builtin", result }, 200);
    })
    .get("/:slug/pentest/runs", async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const slug = c.req.param("slug");
      const appRow = await deps.db.query.apps.findFirst({ where: eq(apps.slug, slug) });
      if (!appRow) {
        return c.json({ error: `App "${slug}" not found` }, 404);
      }
      const runs = await deps.db.query.pentestRuns.findMany({
        where: eq(pentestRuns.appId, appRow.id),
        orderBy: [desc(pentestRuns.createdAt)],
      });
      return c.json({ runs }, 200);
    })
    .get("/:slug/pentest/findings", async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const slug = c.req.param("slug");
      const appRow = await deps.db.query.apps.findFirst({ where: eq(apps.slug, slug) });
      if (!appRow) {
        return c.json({ error: `App "${slug}" not found` }, 404);
      }
      const findings = await deps.db.query.pentestFindings.findMany({
        where: eq(pentestFindings.appId, appRow.id),
      });
      return c.json({ findings }, 200);
    })
    .post(
      "/:slug/pentest/findings/:findingId/suppress",
      zJson(SuppressFindingSchema),
      async (c) => {
        const auth = await requireAuth(c.req.raw.headers, "hq");
        if (!auth.ok) {
          return c.json({ error: auth.error }, auth.status);
        }
        const slug = c.req.param("slug");
        const findingId = c.req.param("findingId");
        const appRow = await deps.db.query.apps.findFirst({ where: eq(apps.slug, slug) });
        if (!appRow) {
          return c.json({ error: `App "${slug}" not found` }, 404);
        }
        const finding = await deps.db.query.pentestFindings.findFirst({
          where: and(eq(pentestFindings.id, findingId), eq(pentestFindings.appId, appRow.id)),
        });
        if (!finding) {
          return c.json({ error: "Finding not found" }, 404);
        }
        const body = c.req.valid("json");
        await deps.db
          .update(pentestFindings)
          .set({ status: "suppressed", suppressReason: body.reason })
          .where(eq(pentestFindings.id, findingId));
        await recordAudit(
          auth.principal.email,
          "pentest.finding.suppressed",
          `${slug}:${findingId}`,
          {
            reason: body.reason,
          },
        );
        return c.json({ ok: true, findingId, status: "suppressed", reason: body.reason }, 200);
      },
    );

  // 4. Address Book Groups (`/api/groups`)
  const groupsRoutes = new Hono()
    .get("/", async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const [rows, allBindings, allApps] = await Promise.all([
        deps.db.query.addressBookGroups.findMany(),
        deps.db.query.appGroupAccess.findMany(),
        deps.db.query.apps.findMany(),
      ]);
      const appSlugById = new Map(allApps.map((a) => [a.id, a.slug]));
      return c.json(
        {
          groups: rows.map((r) => ({
            ...r,
            emails: parseJsonOrNull<string[]>(r.emailsJson) ?? [],
            appSlugs: allBindings
              .filter((b) => b.groupId === r.id)
              .map((b) => appSlugById.get(b.appId))
              .filter((s): s is string => Boolean(s)),
          })),
        },
        200,
      );
    })
    .post("/", zJson(CreateGroupSchema), async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const body = c.req.valid("json");
      const id = `grp_${randomUUID().slice(0, 12)}`;
      const nowIso = clock.nowIso();
      const dedupEmails = Array.from(new Set(body.emails)).sort();

      await deps.db.insert(addressBookGroups).values({
        id,
        slug: body.slug,
        name: body.name,
        emailsJson: JSON.stringify(dedupEmails),
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      await syncCloudflareIfEnabled().catch(() => {});
      await recordAudit(auth.principal.email, "group.created", body.slug);

      return c.json(
        { ok: true, group: { id, slug: body.slug, name: body.name, emails: dedupEmails } },
        201,
      );
    })
    .patch("/:id", zJson(UpdateGroupSchema), async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const id = c.req.param("id");
      const existing = await deps.db.query.addressBookGroups.findFirst({
        where: eq(addressBookGroups.id, id),
      });
      if (!existing) {
        return c.json({ error: "Group not found" }, 404);
      }
      const body = c.req.valid("json");
      const nextEmails =
        body.emails !== undefined
          ? Array.from(new Set(body.emails)).sort()
          : (parseJsonOrNull<string[]>(existing.emailsJson) ?? []);

      await deps.db
        .update(addressBookGroups)
        .set({
          name: body.name ?? existing.name,
          emailsJson: JSON.stringify(nextEmails),
          updatedAt: clock.nowIso(),
        })
        .where(eq(addressBookGroups.id, id));
      await syncCloudflareIfEnabled().catch(() => {});
      await recordAudit(auth.principal.email, "group.updated", existing.slug);

      return c.json(
        {
          ok: true,
          group: { id, slug: existing.slug, name: body.name ?? existing.name, emails: nextEmails },
        },
        200,
      );
    })
    .delete("/:id", async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const id = c.req.param("id");
      await deps.db.delete(addressBookGroups).where(eq(addressBookGroups.id, id));
      await syncCloudflareIfEnabled().catch(() => {});
      await recordAudit(auth.principal.email, "group.deleted", id);
      return c.json({ ok: true, deletedId: id }, 200);
    });

  // 5. Remote Pentest Worker API (`/api/pentest/*`)
  const pentestWorkerRoutes = new Hono()
    .get("/jobs/next", async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "pentest");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const job = await remotePentest.claimNextJob();
      return c.json({ job }, 200);
    })
    .post("/results", zJson(RemotePentestResultsSchema), async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "pentest");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const body = c.req.valid("json");
      const summary = await remotePentest.ingestResults({
        runId: body.runId,
        findings: body.findings as RawPentestFinding[],
        durationMs: body.durationMs,
      });
      return c.json({ ok: true, summary }, 200);
    });

  // 6. Feedback Inbox (`/api/feedback*`) + Uploads + `ship` Chrome MV3 Extension Compat
  const feedbackRoutes = new Hono()
    .get("/", async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "feedback");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const appSlugFilter = c.req.query("appSlug")?.trim();
      const statusFilter = c.req.query("status")?.trim();
      const kindFilter = c.req.query("kind")?.trim();

      const allApps = await deps.db.query.apps.findMany();
      const appById = new Map(allApps.map((a) => [a.id, a]));
      const items = await deps.db.query.feedbackItems.findMany({
        orderBy: [desc(feedbackItems.createdAt)],
      });

      const filtered = items
        .map((item) => ({
          ...item,
          appSlug: appById.get(item.appId)?.slug ?? null,
          metadata: parseJsonOrNull<Record<string, unknown>>(item.metadataJson),
        }))
        .filter((item) => {
          if (appSlugFilter && item.appSlug !== appSlugFilter) {
            return false;
          }
          if (statusFilter && item.status !== statusFilter) {
            return false;
          }
          if (kindFilter && item.kind !== kindFilter) {
            return false;
          }
          return true;
        });

      return c.json({ items: filtered }, 200);
    })
    .post("/", zJson(CreateFeedbackSchema), async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "feedback");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const body = c.req.valid("json");
      const appRow = await deps.db.query.apps.findFirst({ where: eq(apps.slug, body.appSlug) });
      if (!appRow) {
        return c.json({ error: `App "${body.appSlug}" not found` }, 404);
      }

      let screenshotUrl = body.screenshotUrl ?? null;
      if (body.screenshotDataUrl) {
        const parsed = parseImageDataUrl(body.screenshotDataUrl);
        const saved = await saveUploadedImage(parsed.buffer, parsed.mimeType, parsed.ext);
        screenshotUrl = saved.url;
      }

      let githubIssueNumber: number | null = null;
      if (body.createGitHubIssue && deps.github && appRow.repoOwner !== "local") {
        const issue = await deps.github.createIssue({
          owner: appRow.repoOwner,
          repo: appRow.repoName,
          title: body.title,
          body: [
            body.body,
            body.pageUrl ? `\nPage: ${body.pageUrl}` : "",
            screenshotUrl ? `\n![Screenshot](${screenshotUrl})` : "",
          ]
            .filter(Boolean)
            .join("\n"),
          labels: [body.kind],
        });
        githubIssueNumber = issue.number;
      }

      const id = `fb_${randomUUID().slice(0, 12)}`;
      const nowIso = clock.nowIso();
      await deps.db.insert(feedbackItems).values({
        id,
        appId: appRow.id,
        kind: body.kind,
        title: body.title,
        body: body.body,
        pageUrl: body.pageUrl ?? null,
        screenshotUrl,
        authorEmail: body.authorEmail ?? auth.principal.email,
        status: "open",
        githubIssueNumber,
        metadataJson: body.metadata ? JSON.stringify(body.metadata) : null,
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      const created = await deps.db.query.feedbackItems.findFirst({
        where: eq(feedbackItems.id, id),
      });
      return c.json({ ok: true, item: created }, 201);
    })
    .patch("/:id", zJson(UpdateFeedbackSchema), async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "feedback");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const id = c.req.param("id");
      const existing = await deps.db.query.feedbackItems.findFirst({
        where: eq(feedbackItems.id, id),
      });
      if (!existing) {
        return c.json({ error: "Feedback item not found" }, 404);
      }
      const body = c.req.valid("json");
      let githubIssueNumber = existing.githubIssueNumber;

      if (body.createGitHubIssue && !githubIssueNumber && deps.github) {
        const appRow = await deps.db.query.apps.findFirst({ where: eq(apps.id, existing.appId) });
        if (appRow && appRow.repoOwner !== "local") {
          const issue = await deps.github.createIssue({
            owner: appRow.repoOwner,
            repo: appRow.repoName,
            title: existing.title,
            body: existing.body,
            labels: [existing.kind],
          });
          githubIssueNumber = issue.number;
        }
      }

      const existingMeta = parseJsonOrNull<Record<string, unknown>>(existing.metadataJson) ?? {};
      let nextMetadataJson = existing.metadataJson;
      if (body.reply) {
        const existingReplies = Array.isArray(existingMeta.replies) ? existingMeta.replies : [];
        const nextReplies = [
          ...existingReplies,
          {
            author: auth.principal.email,
            body: body.reply,
            createdAt: clock.nowIso(),
          },
        ];
        nextMetadataJson = JSON.stringify({ ...existingMeta, replies: nextReplies });
        if (githubIssueNumber && deps.github) {
          const appRow = await deps.db.query.apps.findFirst({ where: eq(apps.id, existing.appId) });
          if (appRow && appRow.repoOwner !== "local") {
            await deps.github
              .commentOnIssue({
                owner: appRow.repoOwner,
                repo: appRow.repoName,
                issueNumber: githubIssueNumber,
                body: body.reply,
              })
              .catch(() => {});
          }
        }
      }

      await deps.db
        .update(feedbackItems)
        .set({
          status: body.status ?? existing.status,
          githubIssueNumber,
          metadataJson: nextMetadataJson,
          updatedAt: clock.nowIso(),
        })
        .where(eq(feedbackItems.id, id));

      const updated = await deps.db.query.feedbackItems.findFirst({
        where: eq(feedbackItems.id, id),
      });
      return c.json({ ok: true, item: updated }, 200);
    });

  // `ship` Chrome MV3 Shadow DOM Extension compatibility endpoints (`/api/uploads`, `/api/issues`, `/api/inbox`, `/api/pulls/...`)
  const shipCompatRoutes = new Hono()
    .post("/uploads", async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "feedback");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const ct = (c.req.header("content-type") ?? "").toLowerCase();
      if (ct.includes("multipart/form-data")) {
        const form = await c.req.formData();
        const file = form.get("file");
        if (!(file instanceof File)) {
          return c.json({ error: "Missing multipart 'file' field" }, 400);
        }
        const mimeType = (file.type || "image/png").toLowerCase();
        const ext = ALLOWED_IMAGE_MIMES[mimeType];
        if (!ext) {
          return c.json({ error: `Unsupported image type "${mimeType}"` }, 400);
        }
        const buffer = Buffer.from(await file.arrayBuffer());
        if (buffer.byteLength === 0 || buffer.byteLength > MAX_UPLOAD_BYTES) {
          return c.json({ error: "Image exceeds maximum 10 MiB limit" }, 400);
        }
        const saved = await saveUploadedImage(buffer, mimeType, ext);
        return c.json(saved, 201);
      }

      if (ct.includes("application/json")) {
        const body = (await c.req.json().catch(() => null)) as { dataUrl?: unknown } | null;
        if (!body || typeof body.dataUrl !== "string") {
          return c.json({ error: "Missing 'dataUrl' string field" }, 400);
        }
        try {
          const parsed = parseImageDataUrl(body.dataUrl);
          const saved = await saveUploadedImage(parsed.buffer, parsed.mimeType, parsed.ext);
          return c.json(saved, 201);
        } catch (error) {
          return c.json({ error: error instanceof Error ? error.message : "Invalid image" }, 400);
        }
      }

      return c.json({ error: "Expected multipart/form-data or application/json" }, 415);
    })
    .get("/uploads/:filename", async (c) => {
      const filename = c.req.param("filename");
      if (!/^[a-zA-Z0-9._-]+$/.test(filename)) {
        return c.json({ error: "Invalid filename" }, 400);
      }
      const filePath = join(uploadsDir, filename);
      if (!isPathInsideDir(filePath, uploadsDir) || !existsSync(filePath)) {
        return c.json({ error: "Upload not found" }, 404);
      }
      const ext = extname(filename).toLowerCase();
      return new Response(readFileSync(filePath), {
        status: 200,
        headers: {
          "Content-Type": MIME_BY_EXT[ext] ?? "application/octet-stream",
          "Cache-Control": "public, max-age=31536000, immutable",
          "X-Content-Type-Options": "nosniff",
        },
      });
    })
    .post("/issues", zJson(ShipCreateIssueSchema), async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "feedback");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const body = c.req.valid("json");
      const allApps = await deps.db.query.apps.findMany();
      const targetRepoLower = body.repo.toLowerCase();
      const matchedApp = allApps.find(
        (a) =>
          `${a.repoOwner}/${a.repoName}`.toLowerCase() === targetRepoLower ||
          a.slug.toLowerCase() === targetRepoLower ||
          a.repoName.toLowerCase() === targetRepoLower,
      );
      if (!matchedApp) {
        return c.json({ error: `Unknown app/repository "${body.repo}"` }, 404);
      }

      const firstLine = body.prompt.split("\n")[0]?.trim() ?? "Feedback";
      const title = body.title?.trim() || firstLine.slice(0, 90);
      const labels =
        body.mode === "log"
          ? ["feedback"]
          : body.mode === "auto-ship"
            ? ["ship", "auto-ship"]
            : ["ship"];

      let githubIssueNumber: number | null = null;
      let htmlUrl = `/feedback`;

      if (deps.github && matchedApp.repoOwner !== "local") {
        try {
          const contextBlock = body.context
            ? `\n\n### Debug Context\n\`\`\`json\n${JSON.stringify(body.context, null, 2)}\n\`\`\``
            : "";
          const shotBlock =
            body.screenshots && body.screenshots.length > 0
              ? `\n\n### Screenshots\n${body.screenshots.map((u) => `![](${u})`).join("\n")}`
              : "";
          const created = await deps.github.createIssue({
            owner: matchedApp.repoOwner,
            repo: matchedApp.repoName,
            title,
            body: `${body.prompt}${shotBlock}${contextBlock}`,
            labels,
          });
          githubIssueNumber = created.number;
          htmlUrl = created.url;
        } catch (error) {
          logger.warn(
            "GitHub issue creation failed for ship compat POST /api/issues; saved locally",
            {
              error: error instanceof Error ? error.message : String(error),
            },
          );
        }
      }

      const feedbackId = `fb_${randomUUID().slice(0, 12)}`;
      const nowIso = clock.nowIso();
      const contextUrl =
        body.context && typeof body.context.url === "string" ? body.context.url : null;

      await deps.db.insert(feedbackItems).values({
        id: feedbackId,
        appId: matchedApp.id,
        kind: body.mode === "log" ? "feedback" : body.mode,
        title,
        body: body.prompt,
        pageUrl: contextUrl,
        screenshotUrl: body.screenshots?.[0] ?? null,
        authorEmail: auth.principal.email,
        status: "open",
        githubIssueNumber,
        metadataJson: JSON.stringify({
          source: "ship-extension",
          mode: body.mode,
          screenshots: body.screenshots ?? [],
          context: body.context ?? null,
        }),
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      const localNumber = githubIssueNumber ?? Math.floor(Date.now() % 1_000_000);
      return c.json(
        {
          number: localNumber,
          htmlUrl: githubIssueNumber ? htmlUrl : `/apps/${matchedApp.slug}/feedback/${feedbackId}`,
          title,
          labels,
          feedbackId,
        },
        201,
      );
    })
    .get("/inbox", async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "feedback");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const repoFilter = c.req.query("repo")?.trim().toLowerCase() || null;
      const allApps = await deps.db.query.apps.findMany();
      const matchingApps = repoFilter
        ? allApps.filter(
            (a) =>
              `${a.repoOwner}/${a.repoName}`.toLowerCase() === repoFilter ||
              a.slug.toLowerCase() === repoFilter,
          )
        : allApps;

      const appById = new Map(matchingApps.map((a) => [a.id, a]));
      const items = await deps.db.query.feedbackItems.findMany({
        orderBy: [desc(feedbackItems.createdAt)],
      });
      const openFindings = await deps.db.query.pentestFindings.findMany({
        where: eq(pentestFindings.status, "open"),
      });

      const feedback = items
        .filter((i) => appById.has(i.appId) && i.status === "open")
        .map((i, idx) => {
          const appRow = appById.get(i.appId);
          const owner = appRow?.repoOwner ?? "local";
          const repoName = appRow?.repoName ?? "app";
          return {
            kind: "issue" as const,
            repo: `${owner}/${repoName}`,
            owner,
            repoName,
            number: i.githubIssueNumber ?? idx + 1,
            title: i.title,
            body: i.body,
            excerpt: i.body.slice(0, 180),
            htmlUrl: i.githubIssueNumber
              ? `https://github.com/${owner}/${repoName}/issues/${i.githubIssueNumber}`
              : `/apps/${appRow?.slug ?? ""}/feedback/${i.id}`,
            author: i.authorEmail ?? "owner",
            commentsCount: 0,
            labels: [i.kind],
            createdAt: i.createdAt,
            updatedAt: i.updatedAt,
            images: i.screenshotUrl ? [i.screenshotUrl] : [],
            screenshots: i.screenshotUrl ? [i.screenshotUrl] : [],
          };
        });

      const securityAudits = openFindings
        .filter((f) => appById.has(f.appId))
        .map((f, idx) => {
          const appRow = appById.get(f.appId);
          const owner = appRow?.repoOwner ?? "local";
          const repoName = appRow?.repoName ?? "app";
          return {
            kind: "issue" as const,
            repo: `${owner}/${repoName}`,
            owner,
            repoName,
            number: f.githubIssueNumber ?? idx + 1,
            title: `[${f.severity.toUpperCase()}] ${f.title}`,
            body: f.description,
            excerpt: f.description.slice(0, 180),
            htmlUrl: `/apps/${appRow?.slug ?? ""}/security`,
            author: "dockyard-pentest",
            commentsCount: 0,
            labels: ["security-audit", `severity:${f.severity}`],
            createdAt: f.firstSeenAt,
            updatedAt: f.lastSeenAt,
            images: [],
            screenshots: [],
          };
        });

      return c.json(
        {
          fetchedAt: clock.nowIso(),
          scopeRepo: repoFilter,
          readyToMerge: [],
          needsInput: [],
          securityAudits,
          feedback,
          inFlight: [],
          recentlyMerged: [],
          warnings: [],
        },
        200,
      );
    })
    .post("/issues/:owner/:repo/:number/reply", async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "feedback");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      if (!deps.github) {
        return c.json({ error: "GitHub adapter is not configured" }, 503);
      }
      const body = (await c.req.json().catch(() => null)) as { body?: string } | null;
      if (!body?.body?.trim()) {
        return c.json({ error: "Reply body cannot be empty" }, 400);
      }
      const res = await deps.github.commentOnIssue({
        owner: c.req.param("owner"),
        repo: c.req.param("repo"),
        issueNumber: Number.parseInt(c.req.param("number"), 10),
        body: body.body.trim(),
      });
      return c.json({ ok: true, comment: res }, 200);
    })
    .post("/pulls/:owner/:repo/:number/merge", async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      if (!deps.github) {
        return c.json({ error: "GitHub adapter is not configured" }, 503);
      }
      const body = (await c.req.json().catch(() => null)) as {
        headSha?: string;
        commitTitle?: string;
      } | null;
      const res = await deps.github.mergePullRequest({
        owner: c.req.param("owner"),
        repo: c.req.param("repo"),
        pullNumber: Number.parseInt(c.req.param("number"), 10),
        sha: body?.headSha,
        commitTitle: body?.commitTitle,
      });
      return c.json(res, 200);
    });

  // 7. Metrics, Doctor, System IaC & Settings (`/api/metrics/*`, `/api/doctor`, `/api/system/*`)
  const metricsRoutes = new Hono()
    .get("/overview", async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const since30d = new Date(clock.now().getTime() - 30 * 24 * 60 * 60 * 1000).toISOString();
      const rows = await deps.db.query.metricsHourly.findMany({
        where: gte(metricsHourly.bucketHour, since30d),
      });
      const totals = rows.reduce(
        (acc, r) => ({
          requests: acc.requests + r.requests,
          status2xx: acc.status2xx + r.status2xx,
          status4xx: acc.status4xx + r.status4xx,
          status5xx: acc.status5xx + r.status5xx,
          latencySumMs: acc.latencySumMs + r.latencySumMs,
          maxP95Ms: Math.max(acc.maxP95Ms, r.p95Ms),
          uptimeChecks: acc.uptimeChecks + r.uptimeChecks,
          uptimeOk: acc.uptimeOk + r.uptimeOk,
        }),
        {
          requests: 0,
          status2xx: 0,
          status4xx: 0,
          status5xx: 0,
          latencySumMs: 0,
          maxP95Ms: 0,
          uptimeChecks: 0,
          uptimeOk: 0,
        },
      );
      return c.json(
        {
          windowDays: 30,
          totals: {
            ...totals,
            avgLatencyMs:
              totals.requests > 0 ? Number((totals.latencySumMs / totals.requests).toFixed(2)) : 0,
            uptimePercent:
              totals.uptimeChecks > 0
                ? Number(((totals.uptimeOk / totals.uptimeChecks) * 100).toFixed(2))
                : 100,
          },
          buckets: rows,
        },
        200,
      );
    })
    .get("/apps/:slug", async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const slug = c.req.param("slug");
      const appRow = await deps.db.query.apps.findFirst({ where: eq(apps.slug, slug) });
      if (!appRow) {
        return c.json({ error: `App "${slug}" not found` }, 404);
      }
      const since30d = new Date(clock.now().getTime() - 30 * 24 * 60 * 60 * 1000).toISOString();
      const rows = await deps.db.query.metricsHourly.findMany({
        where: and(eq(metricsHourly.appId, appRow.id), gte(metricsHourly.bucketHour, since30d)),
      });
      return c.json({ slug, windowDays: 30, buckets: rows }, 200);
    });

  const systemRoutes = new Hono()
    .get("/settings", async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const [sysCfg, systemSecretMeta, cfAccessAud] = await Promise.all([
        getSystemConfig(deps.db),
        deps.vault.listSystemSecretKeys(),
        getSettingJson<string>(deps.db, SETTINGS_CF_ACCESS_AUD),
      ]);
      // Strictly write-only: key names + timestamps only, never plaintext secret values!
      return c.json(
        {
          config: sysCfg,
          configuredSecrets: systemSecretMeta.map((m) => m.key),
          cloudflareAccessAudSet: Boolean(cfAccessAud),
        },
        200,
      );
    })
    .post("/alerts/test", async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const sysCfg = await getSystemConfig(deps.db);
      if (!sysCfg.alertConfig.enabled || !sysCfg.alertConfig.webhookUrl) {
        return c.json(
          { ok: false, sent: false, message: "Enable alerts and configure a webhook URL first" },
          400,
        );
      }
      if (!deps.alertAdapter) {
        return c.json(
          { ok: false, sent: false, message: "Alert adapter is not configured on this server" },
          503,
        );
      }
      await deps.alertAdapter.sendAlert({
        severity: "info",
        title: "Dockyard Test Alert",
        body: `Test notification triggered from Dockyard HQ (${sysCfg.domain})`,
      });
      await recordAudit(auth.principal.email, "system.alerts.test", "dockyard");
      return c.json({ ok: true, sent: true, message: "Test alert dispatched" }, 200);
    })
    .get("/config/export", async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const [sysCfg, allGroups, allApps, allBindings] = await Promise.all([
        getSystemConfig(deps.db),
        deps.db.query.addressBookGroups.findMany(),
        deps.db.query.apps.findMany(),
        deps.db.query.appGroupAccess.findMany(),
      ]);
      const groupById = new Map(allGroups.map((g) => [g.id, g]));

      const portableApps = await Promise.all(
        allApps.map(async (appRow) => {
          // STRICTLY key names only — NEVER plaintext secret values!
          const envKeys = await deps.vault.listAppSecretKeys(appRow.slug);
          const groupSlugs = allBindings
            .filter((b) => b.appId === appRow.id)
            .map((b) => groupById.get(b.groupId)?.slug)
            .filter((s): s is string => Boolean(s));

          return {
            slug: appRow.slug,
            repoOwner: appRow.repoOwner,
            repoName: appRow.repoName,
            defaultBranch: appRow.defaultBranch,
            visibility: appRow.visibility,
            workflowMode: appRow.workflowMode,
            customDomain: appRow.customDomain,
            groupSlugs,
            secretKeys: envKeys.map((k) => k.key),
          };
        }),
      );

      const snapshot = createPortableConfigSnapshot({
        exportedAt: clock.nowIso(),
        system: sysCfg,
        addressBookGroups: allGroups.map((g) => ({
          slug: g.slug,
          name: g.name,
          emails: parseJsonOrNull<string[]>(g.emailsJson) ?? [],
        })),
        apps: portableApps,
      });

      return c.json(snapshot, 200);
    })
    .post("/config/import", async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      let rawBody: unknown;
      try {
        rawBody = await c.req.json();
      } catch {
        return c.json({ error: "Invalid JSON body" }, 400);
      }
      let snapshot: ReturnType<typeof parsePortableConfigSnapshot>;
      try {
        snapshot = parsePortableConfigSnapshot(rawBody);
      } catch (error) {
        return c.json(
          { error: error instanceof Error ? error.message : "Invalid config snapshot" },
          400,
        );
      }

      const nowIso = clock.nowIso();
      await setSettingJson(deps.db, SETTINGS_SYSTEM_CONFIG, snapshot.system, nowIso);

      const groupIdBySlug = new Map<string, string>();
      for (const group of snapshot.addressBookGroups) {
        const existing = await deps.db.query.addressBookGroups.findFirst({
          where: eq(addressBookGroups.slug, group.slug),
        });
        if (existing) {
          await deps.db
            .update(addressBookGroups)
            .set({
              name: group.name,
              emailsJson: JSON.stringify(group.emails),
              updatedAt: nowIso,
            })
            .where(eq(addressBookGroups.id, existing.id));
          groupIdBySlug.set(group.slug, existing.id);
        } else {
          const id = `grp_${randomUUID().slice(0, 12)}`;
          await deps.db.insert(addressBookGroups).values({
            id,
            slug: group.slug,
            name: group.name,
            emailsJson: JSON.stringify(group.emails),
            createdAt: nowIso,
            updatedAt: nowIso,
          });
          groupIdBySlug.set(group.slug, id);
        }
      }

      for (const appCfg of snapshot.apps) {
        const existing = await deps.db.query.apps.findFirst({
          where: eq(apps.slug, appCfg.slug),
        });
        let appId: string;
        if (existing) {
          appId = existing.id;
          await deps.db
            .update(apps)
            .set({
              repoOwner: appCfg.repoOwner,
              repoName: appCfg.repoName,
              defaultBranch: appCfg.defaultBranch,
              visibility: appCfg.visibility,
              workflowMode: appCfg.workflowMode,
              customDomain: appCfg.customDomain,
              updatedAt: nowIso,
            })
            .where(eq(apps.id, appId));
        } else {
          appId = `app_${randomUUID().slice(0, 12)}`;
          await deps.db.insert(apps).values({
            id: appId,
            slug: appCfg.slug,
            repoOwner: appCfg.repoOwner,
            repoName: appCfg.repoName,
            defaultBranch: appCfg.defaultBranch,
            visibility: appCfg.visibility,
            workflowMode: appCfg.workflowMode,
            customDomain: appCfg.customDomain,
            status: "pending",
            createdAt: nowIso,
            updatedAt: nowIso,
          });
        }

        await deps.db.delete(appGroupAccess).where(eq(appGroupAccess.appId, appId));
        for (const gSlug of appCfg.groupSlugs) {
          const gId = groupIdBySlug.get(gSlug);
          if (gId) {
            await deps.db.insert(appGroupAccess).values({ appId, groupId: gId });
          }
        }
      }

      await recordAudit(auth.principal.email, "system.config.imported", "dockyard", {
        appsCount: snapshot.apps.length,
        groupsCount: snapshot.addressBookGroups.length,
      });

      return c.json(
        {
          ok: true,
          importedApps: snapshot.apps.length,
          importedGroups: snapshot.addressBookGroups.length,
        },
        200,
      );
    })
    .patch("/settings", zJson(UpdateSettingsSchema), async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const body = c.req.valid("json");
      const current = await getSystemConfig(deps.db);
      const nowIso = clock.nowIso();

      // Break-glass safety: ownerEmail can never be emptied or removed
      const nextOwnerEmail = body.ownerEmail?.trim().toLowerCase() || current.ownerEmail;
      if (!nextOwnerEmail) {
        return c.json({ error: "ownerEmail cannot be removed (break-glass protection)" }, 400);
      }

      const nextConfig = parseSystemConfig({
        ...current,
        domain: body.domain ?? current.domain,
        ownerEmail: nextOwnerEmail,
        defaultWorkflowMode: body.defaultWorkflowMode ?? current.defaultWorkflowMode,
        lanDirect: body.lanDirect ?? current.lanDirect,
        remotePentestEnabled: body.remotePentestEnabled ?? current.remotePentestEnabled,
        backupConfig: body.backupConfig
          ? { ...current.backupConfig, ...body.backupConfig }
          : current.backupConfig,
        alertConfig: body.alertConfig
          ? { ...current.alertConfig, ...body.alertConfig }
          : current.alertConfig,
        r2Config: body.r2Config ? { ...current.r2Config, ...body.r2Config } : current.r2Config,
      });

      await setSettingJson(deps.db, SETTINGS_SYSTEM_CONFIG, nextConfig, nowIso);

      if (body.secrets) {
        if (body.secrets.resticPassword) {
          await deps.vault.setSystemSecret("restic_password", body.secrets.resticPassword);
        }
        if (body.secrets.resticAwsAccessKeyId) {
          await deps.vault.setSystemSecret(
            "restic_aws_access_key_id",
            body.secrets.resticAwsAccessKeyId,
          );
        }
        if (body.secrets.resticAwsSecretAccessKey) {
          await deps.vault.setSystemSecret(
            "restic_aws_secret_access_key",
            body.secrets.resticAwsSecretAccessKey,
          );
        }
        if (body.secrets.remotePentestToken) {
          await deps.vault.setSystemSecret(
            VAULT_REMOTE_PENTEST_TOKEN,
            body.secrets.remotePentestToken,
          );
        }
        if (body.secrets.feedbackApiToken) {
          await deps.vault.setSystemSecret(VAULT_FEEDBACK_API_TOKEN, body.secrets.feedbackApiToken);
        }
        if (body.secrets.cloudflareAccessAud) {
          await setSettingJson(
            deps.db,
            SETTINGS_CF_ACCESS_AUD,
            body.secrets.cloudflareAccessAud,
            nowIso,
          );
        }
      }

      await recordAudit(auth.principal.email, "system.settings.updated", "dockyard");
      return c.json({ ok: true, config: nextConfig }, 200);
    })
    .post("/upgrade", zJson(UpgradeSchema), async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      if (!deps.selfUpgrader) {
        return c.json({ error: "Self-upgrader is not configured" }, 503);
      }
      const body = c.req.valid("json");
      const result = await deps.selfUpgrader.startUpgrade(body.targetImage);
      await recordAudit(auth.principal.email, "system.upgrade.started", body.targetImage);
      return c.json({ ok: true, upgrade: result }, 202);
    });

  // 8. CLI Auth Flow (`/api/cli/*`)
  const cliRoutes = new Hono()
    .post("/auth/start", zJson(CliAuthStartSchema), async (c) => {
      const body = c.req.valid("json");
      const code = randomBytes(4).toString("hex").toUpperCase();
      const nowIso = clock.nowIso();
      const expiresAt = new Date(clock.now().getTime() + 10 * 60 * 1000).toISOString();
      const codes =
        (await getSettingJson<StoredCliDeviceCode[]>(deps.db, SETTINGS_CLI_DEVICE_CODES)) ?? [];
      codes.push({
        code,
        deviceName: body.deviceName,
        status: "pending",
        issuedToken: null,
        createdAt: nowIso,
        expiresAt,
      });
      await setSettingJson(deps.db, SETTINGS_CLI_DEVICE_CODES, codes.slice(-20), nowIso);
      return c.json({ code, expiresAt, verificationPath: `/cli/auth?code=${code}` }, 201);
    })
    .post("/auth/approve", zJson(CliAuthApproveSchema), async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const body = c.req.valid("json");
      const codes =
        (await getSettingJson<StoredCliDeviceCode[]>(deps.db, SETTINGS_CLI_DEVICE_CODES)) ?? [];
      const entry = codes.find((item) => item.code === body.code && item.status === "pending");
      if (!entry) {
        return c.json({ error: "Invalid or expired CLI device code" }, 404);
      }
      const issued = await issueCliToken(deps.db, clock, entry.deviceName);
      entry.status = "approved";
      entry.issuedToken = issued.token;
      await setSettingJson(deps.db, SETTINGS_CLI_DEVICE_CODES, codes, clock.nowIso());
      await recordAudit(auth.principal.email, "cli.token.approved", issued.id);
      return c.json({ ok: true, tokenId: issued.id }, 200);
    })
    .get("/auth/poll/:code", async (c) => {
      const code = c.req.param("code");
      const codes =
        (await getSettingJson<StoredCliDeviceCode[]>(deps.db, SETTINGS_CLI_DEVICE_CODES)) ?? [];
      const idx = codes.findIndex((item) => item.code === code);
      const entry = idx >= 0 ? codes[idx] : undefined;
      if (!entry) {
        return c.json({ status: "not_found" as const }, 404);
      }
      if (Date.parse(entry.expiresAt) < clock.now().getTime()) {
        return c.json({ status: "expired" as const }, 410);
      }
      if (entry.status === "approved" && entry.issuedToken) {
        const token = entry.issuedToken;
        // Consume once on poll so plaintext token isn't kept in settings
        codes.splice(idx, 1);
        await setSettingJson(deps.db, SETTINGS_CLI_DEVICE_CODES, codes, clock.nowIso());
        return c.json({ status: "approved" as const, token }, 200);
      }
      return c.json({ status: "pending" as const }, 200);
    })
    .get("/tokens", async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const tokens = (await getSettingJson<StoredCliToken[]>(deps.db, SETTINGS_CLI_TOKENS)) ?? [];
      return c.json(
        {
          tokens: tokens.map((t) => ({
            id: t.id,
            name: t.name,
            createdAt: t.createdAt,
            lastUsedAt: t.lastUsedAt,
          })),
        },
        200,
      );
    })
    .delete("/tokens/:id", async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const id = c.req.param("id");
      const tokens = (await getSettingJson<StoredCliToken[]>(deps.db, SETTINGS_CLI_TOKENS)) ?? [];
      const next = tokens.filter((t) => t.id !== id);
      await setSettingJson(deps.db, SETTINGS_CLI_TOKENS, next, clock.nowIso());
      return c.json({ ok: true, revokedId: id }, 200);
    });

  // 9. Doctor diagnostics (`/api/doctor`)
  const doctorRoutes = new Hono()
    .get("/", async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }

      const [sysCfg, setupState, daemon, diskUsage, caddyOk, allApps, tunnelStatus, vaultKeys] =
        await Promise.all([
          getSystemConfig(deps.db),
          getSetupState(deps.db),
          deps.docker.inspectDaemon().catch(() => null),
          deps.docker.getDiskUsage().catch(() => null),
          deps.caddy.healthCheck().catch(() => false),
          deps.db.query.apps.findMany(),
          deps.cloudflared ? deps.cloudflared.getStatus().catch(() => null) : Promise.resolve(null),
          deps.vault.listSystemSecretKeys().catch(() => null),
        ]);

      const checks = [
        {
          id: "docker",
          ok: Boolean(daemon?.supportsVolumeSubpath),
          summary: daemon
            ? `Docker ${daemon.serverVersion} (subpath: ${daemon.supportsVolumeSubpath})`
            : "Docker daemon unreachable",
        },
        {
          id: "caddy",
          ok: caddyOk,
          summary: caddyOk ? "Caddy Unix socket healthy" : "Caddy Unix socket unreachable",
        },
        {
          id: "vault",
          ok: vaultKeys !== null && !isPathInsideDir(deps.keysDir, deps.dataDir),
          summary:
            vaultKeys !== null
              ? `AgeVault healthy (${vaultKeys.length} system secrets, isolated keys dir)`
              : "AgeVault check failed",
        },
        {
          id: "tunnel",
          ok: sysCfg.mode === "local" ? true : Boolean(tunnelStatus?.running),
          summary:
            sysCfg.mode === "local"
              ? "Local mode (tunnel disabled)"
              : tunnelStatus?.running
                ? `Cloudflared running (${tunnelStatus.mode})`
                : "Cloudflared not running",
        },
        {
          id: "disk",
          ok: diskUsage ? diskUsage.usedPercent < 85 : true,
          summary: diskUsage
            ? `Disk usage ${diskUsage.usedPercent.toFixed(1)}%`
            : "Disk usage unavailable",
        },
      ];

      return c.json(
        {
          ok: checks.every((ch) => ch.ok),
          version,
          commitSha,
          mode: sysCfg.mode,
          setupComplete: setupState.setupComplete,
          appsSummary: {
            total: allApps.length,
            live: allApps.filter((a) => a.status === "live").length,
          },
          diskUsage,
          checks,
        },
        200,
      );
    })
    .post("/janitor", async (c) => {
      const auth = await requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      if (deps.janitor) {
        const result = await deps.janitor.runMaintenance();
        await recordAudit(auth.principal.email, "doctor.janitor.ran", "dockyard");
        return c.json({ ok: true, result }, 200);
      }
      const reclaimed = await deps.docker.pruneBuildCache().catch(() => ({ reclaimedBytes: 0 }));
      await recordAudit(auth.principal.email, "doctor.janitor.ran", "dockyard");
      return c.json(
        {
          ok: true,
          result: {
            removedImages: [],
            reclaimedBuildCacheBytes: reclaimed.reclaimedBytes,
            truncatedLogFiles: [],
          },
        },
        200,
      );
    });

  // Mount all typed RPC routes on root
  const app = root
    .route("/", coreRoutes)
    .route("/api/setup", setupRoutes)
    .route("/api/apps", appsRoutes)
    .route("/api/groups", groupsRoutes)
    .route("/api/pentest", pentestWorkerRoutes)
    .route("/api/feedback", feedbackRoutes)
    .route("/api/metrics", metricsRoutes)
    .route("/api/system", systemRoutes)
    .route("/api/cli", cliRoutes)
    .route("/api/doctor", doctorRoutes)
    .route("/api", shipCompatRoutes);

  // Unknown /api/* routes -> 404 JSON
  app.all("/api/*", (c) => c.json({ error: "Not found" }, 404));

  // Optional static SPA serving for packages/hq/dist when present
  if (deps.hqDistDir && existsSync(deps.hqDistDir)) {
    const resolvedDist = resolve(deps.hqDistDir);
    app.get("*", (c) => {
      const cleanRel = c.req.path.replace(/^\/+/, "");
      if (cleanRel && !cleanRel.includes("..")) {
        const candidate = resolve(resolvedDist, cleanRel);
        if (
          isPathInsideDir(candidate, resolvedDist) &&
          existsSync(candidate) &&
          statSync(candidate).isFile()
        ) {
          const ext = extname(candidate).toLowerCase();
          return new Response(readFileSync(candidate), {
            status: 200,
            headers: {
              "Content-Type": MIME_BY_EXT[ext] ?? "application/octet-stream",
              "Cache-Control": cleanRel.startsWith("assets/")
                ? "public, max-age=31536000, immutable"
                : "no-cache",
            },
          });
        }
      }
      const indexPath = join(resolvedDist, "index.html");
      if (existsSync(indexPath)) {
        return c.html(readFileSync(indexPath, "utf8"), 200);
      }
      return c.text("Dockyard Control Plane", 200);
    });
  }

  app.onError((err, c) => {
    logger.error("Unhandled HTTP server error", {
      path: c.req.path,
      error: err.message,
    });
    return c.json({ error: err.message || "Internal server error" }, 500);
  });

  return { app };
}

export type DockyardApiType = ReturnType<typeof createDockyardServer>["app"];
