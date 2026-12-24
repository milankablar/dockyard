import { randomBytes, randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import {
  type AgeVault,
  type AlertAdapter,
  type AppAccessSpec,
  type AppYaml,
  auditEvents,
  buildCloudflareDesiredState,
  buildStarterCiWorkflow,
  CLOUDFLARE_MANAGED_PREFIX,
  type Clock,
  type DockyardDb,
  deployments,
  diffCloudflareState,
  type JwksDocument,
  type Logger,
  parseAppYaml,
  serializeAppYaml,
} from "@dockyard/core";
import { eq } from "drizzle-orm";
import { validator } from "hono/validator";
import type { z } from "zod";
import type { ResticBackupAdapter } from "../adapters/backup.ts";
import type { EngineCaddyAdapter } from "../adapters/caddy.ts";
import type { RealCloudflareAdapter } from "../adapters/cloudflare.ts";
import type { EngineDockerAdapter } from "../adapters/docker.ts";
import type { RealGitHubAdapter } from "../adapters/github.ts";
import { PentestOrchestrator } from "../adapters/pentest.ts";
import type { CloudflaredManager } from "../runtime/cloudflared.ts";
import { createNoopLogger, createSystemClock } from "../runtime/defaults.ts";
import type { DeployEngine } from "../runtime/deploy-machine.ts";
import type { GitHubSyncEngine } from "../runtime/github-sync.ts";
import type { Janitor } from "../runtime/janitor.ts";
import type { MetricsCollector } from "../runtime/metrics-collector.ts";
import type { SelfUpgrader } from "../runtime/self-upgrade.ts";
import {
  authenticateApiRequest,
  getSetupState,
  getSystemConfig,
  SETTINGS_CF_ACCESS_AUD,
  SETTINGS_CF_ACCESS_AUD_BY_HOST,
  setSettingJson,
} from "./auth.ts";
import type { PublicFeedbackRateLimiter } from "./routes/feedback.ts";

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
  publicFeedbackRateLimiter?: PublicFeedbackRateLimiter;
  publicFeedbackMaxOpenPerApp?: number;
  wakeFetcher?: (url: string, init?: RequestInit) => Promise<Response>;
  uploadImageFn?: (
    buffer: Buffer,
    mimeType: string,
    ext: string,
  ) => Promise<{ url: string; key: string }>;
}

export const MIME_BY_EXT: Record<string, string> = {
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

export const ALLOWED_IMAGE_MIMES: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/webp": ".webp",
};

export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const MAX_GITHUB_APP_NAME_LENGTH = 34;

export function zJson<T extends z.ZodTypeAny>(schema: T) {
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

export function parseJsonOrNull<T>(raw: string | null | undefined): T | null {
  if (!raw) {
    return null;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function parseImageDataUrl(dataUrl: string): {
  buffer: Buffer;
  mimeType: string;
  ext: string;
} {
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

export function isPathInsideDir(candidate: string, parentDir: string): boolean {
  const resolvedParent = resolve(parentDir);
  const resolvedCandidate = resolve(candidate);
  return (
    resolvedCandidate === resolvedParent || resolvedCandidate.startsWith(`${resolvedParent}${sep}`)
  );
}

/**
 * Generates a globally unique, GitHub-valid default GitHub App name (`<= 34` chars,
 * lowercase alphanumeric + hyphens only).
 */
export function generateDefaultGitHubAppName(domain?: string | null): string {
  const cleanDomain = (domain ?? "").trim().toLowerCase();
  if (!cleanDomain || cleanDomain === "localhost" || cleanDomain.endsWith(".localhost")) {
    return `dockyard-${randomBytes(3).toString("hex")}`;
  }

  const parts = cleanDomain.split(".").filter(Boolean);
  const rawBase = parts.length > 1 ? parts.slice(0, -1).join("-") : (parts[0] ?? "");
  const suffix = randomBytes(2).toString("hex");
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

export function createStarterWorkspace(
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

    const appYamlPath = join(workspaceDir, "app.yaml");
    const existingYaml = existsSync(appYamlPath)
      ? parseAppYaml(readFileSync(appYamlPath, "utf8"))
      : null;
    const resolvedPort = existingYaml?.runtime.port ?? defaultPort;
    const stampedYaml = serializeAppYaml({
      schema: 1,
      name: slug,
      feedback: existingYaml?.feedback ?? true,
      runtime: {
        port: resolvedPort,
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

    mkdirSync(join(workspaceDir, ".github", "workflows"), { recursive: true });
    writeFileSync(
      join(workspaceDir, ".github", "workflows", "ci.yml"),
      buildStarterCiWorkflow(slug, resolvedPort),
      "utf8",
    );

    if (archetype === "game") {
      const indexHtmlPath = join(workspaceDir, "index.html");
      if (existsSync(indexHtmlPath)) {
        const html = readFileSync(indexHtmlPath, "utf8");
        const updatedHtml = html.replace(
          '<script src="/__dockyard/feedback.js" defer></script>',
          '<script src="/__dockyard/feedback.js" data-mode="manual" defer></script>',
        );
        if (updatedHtml !== html) {
          writeFileSync(indexHtmlPath, updatedHtml, "utf8");
        }
      }
    }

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
    feedback: true,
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
  mkdirSync(join(workspaceDir, ".github", "workflows"), { recursive: true });
  writeFileSync(
    join(workspaceDir, ".github", "workflows", "ci.yml"),
    buildStarterCiWorkflow(slug, 3000),
    "utf8",
  );
}

export function createServerContext(deps: DockyardServerDeps) {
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
      vault: deps.vault,
      github: deps.github,
      clock,
      logger,
      selfContainerId: deps.selfContainerId,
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

  async function requireAuth(reqHeaders: Headers, scope: "hq" | "feedback" | "setup") {
    return authenticateApiRequest({
      db: deps.db,
      vault: deps.vault,
      clock,
      cloudflare: deps.cloudflare,
      jwksOverride: deps.jwksOverride,
      authorizationHeader: reqHeaders.get("authorization"),
      cfAccessJwtHeader: reqHeaders.get("cf-access-jwt-assertion"),
      setupTokenHeader: reqHeaders.get("x-dockyard-setup-token"),
      cookieHeader: reqHeaders.get("cookie"),
      requiredScope: scope,
    });
  }

  async function requireSetupOrOwnerAuth(reqHeaders: Headers) {
    const setupState = await getSetupState(deps.db);
    return requireAuth(reqHeaders, setupState.setupComplete ? "hq" : "setup");
  }

  return {
    deps,
    clock,
    logger,
    startedAtMs,
    version,
    commitSha,
    workspacesDir,
    uploadsDir,
    wakeFetcher,
    pentestOrchestrator,
    recordAudit,
    saveUploadedImage,
    syncCloudflareIfEnabled,
    requireAuth,
    requireSetupOrOwnerAuth,
  };
}

export type ServerContext = ReturnType<typeof createServerContext>;
