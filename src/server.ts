import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import { z } from "zod";
import { appIdentity, extractCfAccessJwt, requireAuth } from "./auth.ts";
import type { CaddyClient } from "./caddy.ts";
import type { CloudflareClient } from "./cloudflare.ts";
import type { Store } from "./db.ts";
import {
  changeAccess,
  type DeployContext,
  deleteApp,
  deployApp,
  localSuffix,
  rollback,
  withAppLock,
} from "./deploy.ts";
import type { DockerClient } from "./docker.ts";
import { deliver } from "./events.ts";
import { FEEDBACK_WIDGET_JS } from "./feedback.ts";
import { type GitHubClient, verifyWebhookSignature } from "./github.ts";
import { Jobs } from "./jobs.ts";
import { runPentest } from "./pentest.ts";
import { generateToken, hashToken, type SecretBox } from "./secrets.ts";
import { localModeAllowed, provision, resyncCloudflare, SetupSchema } from "./setup.ts";
import { Ref, Repo } from "./source.ts";
import { syncGitHubApps } from "./sync.ts";
import { AccessModeSchema, SlugSchema } from "./types.ts";

export interface ServerDeps {
  requireProxy?: boolean;
  store: Store;
  secrets: SecretBox;
  docker: DockerClient;
  caddy: CaddyClient;
  cloudflare: CloudflareClient;
  github: GitHubClient;
  webDistDir: string;
  commitSha: string;
  caddyContainer: string;
  dockyardUpstream: string;
  controlNetwork: string;
  dataVolumePrefix: string;
}

const CreateAppSchema = z.object({
  slug: SlugSchema,
  repo: Repo,
  branch: Ref.default("main"),
  port: z.number().int().min(1).max(65535).default(3000),
  accessMode: z.literal("private").default("private"),
  allowlistEmails: z.array(z.string().email()).default([]),
});

const FeedbackPayloadSchema = z.object({
  slug: SlugSchema.optional(),
  title: z.string().min(2).max(160),
  body: z.string().max(4000).default(""),
  mode: z.enum(["feedback", "scope", "build"]).default("feedback"),
  pageUrl: z
    .string()
    .max(500)
    .refine((u) => {
      try {
        const p = new URL(u);
        return p.protocol === "http:" || p.protocol === "https:";
      } catch {
        return false;
      }
    }, "pageUrl must use http(s)")
    .optional(),
  viewport: z.string().max(40).optional(),
  website: z.string().max(500).optional(),
});

const NON_SECRET_LOG_VALUES = new Set(["true", "false", "production", "development"]);
const FEEDBACK_MAX_BYTES = 16 * 1024;
const PUBLIC_FEEDBACK_CAP = 200;

export function redactLogSecrets(logs: string, envValues: string[]): string {
  const unique = Array.from(
    new Set(envValues.filter((v) => v.length >= 6 && !NON_SECRET_LOG_VALUES.has(v.toLowerCase()))),
  ).sort((a, b) => b.length - a.length);
  let out = logs;
  for (const value of unique) out = out.replaceAll(value, "[redacted]");
  return out;
}

export function resolveStaticFile(webDistDir: string, reqPath: string): string {
  const rootDir = path.resolve(webDistDir);
  const fallback = path.join(rootDir, "index.html");
  if (reqPath.includes("\0")) return fallback;
  const rel = reqPath === "/" ? "/index.html" : reqPath;
  const resolved = path.resolve(rootDir, rel.replace(/^[/\\]+/, ""));
  if (
    resolved.startsWith(rootDir + path.sep) &&
    fs.existsSync(resolved) &&
    fs.statSync(resolved).isFile()
  ) {
    return resolved;
  }
  return fallback;
}

function checkRateLimit(
  buckets: Map<string, number[]>,
  key: string,
  limit: number,
  windowMs: number,
): boolean {
  const now = Date.now();
  const cutoff = now - windowMs;
  const recent = (buckets.get(key) ?? []).filter((t) => t > cutoff);
  if (recent.length >= limit) {
    buckets.set(key, recent);
    return false;
  }
  recent.push(now);
  buckets.set(key, recent);
  if (buckets.size > 5000) {
    for (const [k, ts] of buckets) {
      if (ts.every((t) => t <= cutoff)) buckets.delete(k);
    }
  }
  return true;
}

export function createServer(deps: ServerDeps): Hono {
  const app = new Hono();
  app.onError((err, c) => {
    const rawStatus = "status" in err && typeof err.status === "number" ? err.status : 500;
    const status = (rawStatus >= 400 && rawStatus < 600 ? rawStatus : 500) as
      | 400
      | 401
      | 403
      | 404
      | 409
      | 500;
    return c.json({ error: err.message || "Internal Server Error" }, status);
  });
  const deployCtx: DeployContext = deps;
  const jobs = new Jobs();
  const setupJobs = new Jobs();
  let configuring = false;
  const ipLimits = new Map<string, number[]>();
  const appLimits = new Map<string, number[]>();
  app.use("*", async (c, next) => {
    await next();
    c.header("X-Content-Type-Options", "nosniff");
    c.header("X-Frame-Options", "DENY");
    c.header("Referrer-Policy", "no-referrer");
    if (c.req.path.startsWith("/api/")) c.header("Cache-Control", "no-store");
  });
  const identity = (slug: string, request: Request) =>
    appIdentity(
      deps.store,
      slug,
      (request.headers.get("host") ?? new URL(request.url).host).split(":")[0] ?? "",
      extractCfAccessJwt((name) => request.headers.get(name) ?? undefined),
    );
  app.get("/internal/authorize/:slug", async (c) => {
    const actor = await identity(c.req.param("slug"), c.req.raw);
    if (!actor) return c.text("Access denied", 403);
    if (actor.email) c.header("X-Dockyard-User-Email", actor.email);
    c.header("X-Dockyard-User-Role", actor.role);
    return c.body(null, 204);
  });
  app.get("/api/setup/jobs/:id", (c) => {
    const job = setupJobs.read(c.req.param("id"), true);
    return job ? c.json(job) : c.json({ error: "Setup result expired" }, 404);
  });
  // --- Public & utility routes ---
  app.get("/healthz", (c) => c.json({ ok: true, sha: deps.commitSha }));

  app.get("/__dockyard/feedback.js", (c) =>
    c.body(FEEDBACK_WIDGET_JS, 200, {
      "Content-Type": "application/javascript; charset=utf-8",
      "Cache-Control": "public, max-age=300",
    }),
  );

  app.get("/__dockyard/feedback/meta", async (c) => {
    const slug = c.req.header("x-dockyard-app-slug");
    if (!slug || !deps.store.getApp(slug)) return c.json({ owner: false });
    const actor = await identity(slug, c.req.raw);
    return c.json({ owner: actor?.role === "owner" });
  });

  // Feedback submitted from any deployed app via /__dockyard/feedback.js
  app.post("/__dockyard/feedback", async (c) => {
    const contentLength = Number(c.req.header("content-length") ?? "0");
    if (contentLength > FEEDBACK_MAX_BYTES) {
      return c.json({ error: "Payload too large" }, 413);
    }
    const rawText = await c.req.text();
    if (Buffer.byteLength(rawText, "utf8") > FEEDBACK_MAX_BYTES) {
      return c.json({ error: "Payload too large" }, 413);
    }
    let raw: unknown = null;
    try {
      raw = JSON.parse(rawText);
    } catch {
      return c.json({ error: "Invalid JSON" }, 400);
    }
    const parsed = FeedbackPayloadSchema.safeParse(raw);
    if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);

    // Silent honeypot drop (zero DB writes, zero GitHub API calls).
    if (parsed.data.website?.trim()) return c.json({ ok: true }, 200);

    const slug = c.req.header("x-dockyard-app-slug");
    if (!slug) return c.json({ error: "Missing app slug" }, 400);

    const target = deps.store.getApp(slug);
    if (!target) return c.json({ error: `Unknown app "${slug}"` }, 404);

    const actor = await identity(slug, c.req.raw);
    if (!actor?.feedback) return c.json({ error: "Feedback unavailable" }, 403);

    const ip =
      c.req.header("cf-connecting-ip")?.trim() ||
      c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ||
      "local";
    if (
      !checkRateLimit(ipLimits, ip, 5, 15 * 60 * 1000) ||
      !checkRateLimit(appLimits, slug, 30, 60 * 60 * 1000)
    ) {
      return c.json({ error: "Try again later" }, 429);
    }

    // Anonymous public intake: store in SQLite for owner triage, never hit GitHub directly.
    if (!actor.email) {
      if (deps.store.countOpenPublicFeedback(slug) >= PUBLIC_FEEDBACK_CAP) {
        return c.json({ error: "Feedback inbox full for this app" }, 429);
      }
      const id = crypto.randomBytes(6).toString("hex");
      deps.store.insertPublicFeedback({
        id,
        slug,
        title: parsed.data.title,
        body: parsed.data.body,
        pageUrl: parsed.data.pageUrl ?? null,
        viewport: parsed.data.viewport ?? null,
        status: "open",
        issueUrl: null,
        createdAt: new Date().toISOString(),
      });
      return c.json({ ok: true, queued: true, id }, 201);
    }

    const cfg = deps.store.getConfig();
    if (!cfg.githubTokenEnc) return c.json({ error: "GitHub is not configured" }, 400);

    const isOwner = actor.role === "owner";
    const label = isOwner ? parsed.data.mode : "feedback";
    const labels = label === "feedback" ? ["feedback"] : ["feedback", label];

    const bodyLines = [
      parsed.data.body || "_No additional details provided._",
      "",
      "---",
      `- **App:** \`${target.slug}\``,
      `- **Submitted by:** \`${actor.email}\``,
      parsed.data.pageUrl ? `- **Page:** ${parsed.data.pageUrl}` : "",
      parsed.data.viewport ? `- **Viewport:** ${parsed.data.viewport}` : "",
    ].filter(Boolean);

    const token = deps.secrets.decrypt(cfg.githubTokenEnc);
    const issue = await deps.github.createIssue(token, {
      repo: target.repo,
      title: parsed.data.title,
      body: bodyLines.join("\n"),
      labels,
    });
    return c.json(issue, 201);
  });

  // GitHub Webhooks (HMAC-SHA256 verified) -> triggers prod deploys & PR previews.
  app.post("/api/webhooks/github", async (c) => {
    const cfg = deps.store.getConfig();
    if (!cfg.githubWebhookSecretEnc) {
      return c.json({ error: "Webhook secret not configured" }, 400);
    }
    const rawBody = await c.req.text();
    const secret = deps.secrets.decrypt(cfg.githubWebhookSecretEnc);
    const sig = c.req.header("x-hub-signature-256");
    if (!verifyWebhookSignature(rawBody, sig, secret)) {
      return c.json({ error: "Invalid webhook signature" }, 401);
    }

    const event = c.req.header("x-github-event") ?? "";
    return deliver(deployCtx, event, rawBody)
      ? c.json({ ok: true })
      : c.json({ error: "Malformed delivery" }, 400);
  });

  // --- Authenticated HQ API ---
  const api = new Hono();
  api.use("*", requireAuth(deps.store));

  api.get("/status", (c) => {
    const cfg = deps.store.getConfig();
    return c.json({
      mode: cfg.mode,
      domain: cfg.domain,
      ownerEmail: cfg.ownerEmail,
      hasGithub: Boolean(cfg.githubTokenEnc),
      hasCloudflare: Boolean(cfg.cfTokenEnc),
      hasWebhookSecret: Boolean(cfg.githubWebhookSecretEnc),
      pentest: {
        baseUrl: cfg.pentestBaseUrl ?? "",
        model: cfg.pentestModel ?? "",
        image: cfg.pentestImage ?? "ghcr.io/milankablar/dockyard-scanner:latest",
        hasApiKey: Boolean(cfg.pentestApiKeyEnc),
      },
      commitSha: deps.commitSha,
    });
  });

  api.post("/setup", async (c) => {
    const parsed = SetupSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
    if (parsed.data.mode === "local" && !localModeAllowed())
      return c.json({ error: "Local mode is disabled" }, 403);

    if (configuring) return c.json({ error: "Setup in progress" }, 409);
    configuring = true;
    return c.json(
      setupJobs.start(() =>
        provision(deps, parsed.data).finally(() => {
          configuring = false;
        }),
      ),
      202,
    );
  });
  api.get("/jobs/:id", (c) => {
    const result = jobs.read(c.req.param("id"));
    return result
      ? c.json(result)
      : c.json({ error: "Job expired or server restarted. Check release history." }, 404);
  });

  api.put("/settings", async (c) => {
    const body = z
      .object({
        githubToken: z.string().optional(),
        cfToken: z.string().optional(),
        pentestBaseUrl: z.string().optional(),
        pentestModel: z.string().optional(),
        pentestApiKey: z.string().optional(),
        pentestImage: z.string().optional(),
        rotateApiToken: z.boolean().optional(),
        rotateWebhookSecret: z.boolean().optional(),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: body.error.flatten() }, 400);

    const patch: Record<string, unknown> = {};
    let newApiToken: string | undefined;
    let newWebhookSecret: string | undefined;

    if (body.data.githubToken?.trim()) {
      await deps.github.verifyToken(body.data.githubToken.trim());
      patch.githubTokenEnc = deps.secrets.encrypt(body.data.githubToken.trim());
    }
    if (body.data.cfToken?.trim()) {
      const cfg = deps.store.getConfig();
      if (cfg.mode !== "live")
        return c.json({ error: "Cloudflare settings require Live mode" }, 400);
      const cfToken = body.data.cfToken.trim();
      const { accountId, zoneId } = await deps.cloudflare.resolveZone(cfToken, cfg.domain);
      if (
        (cfg.cfAccountId && accountId !== cfg.cfAccountId) ||
        (cfg.cfZoneId && zoneId !== cfg.cfZoneId)
      ) {
        return c.json(
          { error: `Cloudflare token does not match configured zone for "${cfg.domain}"` },
          400,
        );
      }
      const teamDomain = await deps.cloudflare.getTeamDomain(cfToken, accountId);
      patch.cfTokenEnc = deps.secrets.encrypt(cfToken);
      if (!cfg.cfAccountId) patch.cfAccountId = accountId;
      if (!cfg.cfZoneId) patch.cfZoneId = zoneId;
      if (!cfg.cfTeamDomain) patch.cfTeamDomain = teamDomain;
    }
    if (body.data.pentestBaseUrl !== undefined)
      patch.pentestBaseUrl = body.data.pentestBaseUrl.trim();
    if (body.data.pentestModel !== undefined) patch.pentestModel = body.data.pentestModel.trim();
    if (body.data.pentestImage !== undefined) patch.pentestImage = body.data.pentestImage.trim();
    if (body.data.pentestApiKey?.trim()) {
      patch.pentestApiKeyEnc = deps.secrets.encrypt(body.data.pentestApiKey.trim());
    }
    if (body.data.rotateApiToken) {
      newApiToken = generateToken("dy");
      patch.apiTokenHash = hashToken(newApiToken);
    }
    if (body.data.rotateWebhookSecret) {
      newWebhookSecret = generateToken("whsec");
      patch.githubWebhookSecretEnc = deps.secrets.encrypt(newWebhookSecret);
    }

    deps.store.saveConfig(patch);
    return c.json({ ok: true, apiToken: newApiToken, webhookSecret: newWebhookSecret });
  });

  api.post("/settings/resync-cloudflare", (c) => {
    const cfg = deps.store.getConfig();
    if (cfg.mode !== "live") return c.json({ error: "Cloudflare re-sync requires Live mode" }, 400);
    if (!cfg.cfTokenEnc) return c.json({ error: "Cloudflare token not configured" }, 400);
    return c.json(
      jobs.start(() => resyncCloudflare(deps)),
      202,
    );
  });

  api.get("/github/repos", async (c) => {
    const cfg = deps.store.getConfig();
    if (!cfg.githubTokenEnc) return c.json({ repos: [] });
    const token = deps.secrets.decrypt(cfg.githubTokenEnc);
    const repos = await deps.github.listRepos(token);
    return c.json({ repos });
  });

  api.get("/apps", async (c) => {
    const includePulse = c.req.query("pulse") === "1";
    const cfg = deps.store.getConfig();
    const ghToken =
      includePulse && cfg.githubTokenEnc ? deps.secrets.decrypt(cfg.githubTokenEnc) : "";
    const previews = deps.store.listActivePreviews();

    const items = await Promise.all(
      deps.store.listApps().map(async (item) => ({
        ...sanitizeApp(item, cfg.mode, cfg.domain),
        previews: previews.filter((p) => p.slug === item.slug),
        latestScan: deps.store.listScans(item.slug, 1)[0] ?? null,
        pulse: ghToken ? await deps.github.getRepoPulse(ghToken, item.repo) : null,
      })),
    );
    return c.json({ apps: items });
  });

  api.post("/apps", async (c) => {
    const parsed = CreateAppSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);
    if (deps.store.getApp(parsed.data.slug)) {
      return c.json({ error: `App "${parsed.data.slug}" already exists` }, 409);
    }

    let created = deps.store.upsertApp({
      slug: parsed.data.slug,
      repo: parsed.data.repo,
      branch: parsed.data.branch,
      port: parsed.data.port,
      healthcheck: "/healthz",
      dbMode: "none",
      memory: "512m",
      accessMode: parsed.data.accessMode,
      allowlistEmails: parsed.data.allowlistEmails,
      feedbackEnabled: true,
      activeSha: null,
      activeContainer: null,
      status: "idle",
      cfAccessAppId: null,
      envEnc: {},
    });
    const cfg = deps.store.getConfig();
    let webhookWired = false;
    let webhookWarning: string | undefined;
    if (cfg.mode === "live" && cfg.githubTokenEnc && cfg.githubWebhookSecretEnc) {
      try {
        await deps.github.ensureWebhook(
          deps.secrets.decrypt(cfg.githubTokenEnc),
          created.repo,
          `https://hq.${cfg.domain}/api/webhooks/github`,
          deps.secrets.decrypt(cfg.githubWebhookSecretEnc),
        );
        webhookWired = true;
        created = deps.store.upsertApp({ ...created, webhookWired: true });
      } catch (err) {
        webhookWarning = err instanceof Error ? err.message : "Failed to wire GitHub webhook";
      }
    }
    return c.json(
      {
        app: sanitizeApp(created, cfg.mode, cfg.domain),
        webhookWired,
        ...(webhookWarning ? { webhookWarning } : {}),
      },
      201,
    );
  });

  api.post("/apps/sync", async (c) => c.json(await syncGitHubApps(deps)));

  api.post("/apps/:slug/webhook", async (c) => {
    const item = deps.store.getApp(c.req.param("slug"));
    if (!item) return c.json({ error: "Not found" }, 404);
    const cfg = deps.store.getConfig();
    if (cfg.mode !== "live") {
      return c.json({ error: "GitHub webhook wiring requires Live mode" }, 400);
    }
    if (!cfg.githubTokenEnc || !cfg.githubWebhookSecretEnc) {
      return c.json({ error: "GitHub token and webhook secret must be configured" }, 400);
    }
    const url = `https://hq.${cfg.domain}/api/webhooks/github`;
    const res = await deps.github.ensureWebhook(
      deps.secrets.decrypt(cfg.githubTokenEnc),
      item.repo,
      url,
      deps.secrets.decrypt(cfg.githubWebhookSecretEnc),
    );
    const current = deps.store.getApp(item.slug);
    if (current) deps.store.upsertApp({ ...current, webhookWired: true });
    return c.json({ ok: true, created: res.created, id: res.id, url });
  });

  api.get("/apps/:slug/backup", async (c) => {
    const item = deps.store.getApp(c.req.param("slug"));
    if (!item) return c.json({ error: "Not found" }, 404);
    if (item.dbMode !== "sqlite") {
      return c.json({ error: "App does not use SQLite storage" }, 400);
    }
    const stream = await deps.docker.streamBackupTar(`${deps.dataVolumePrefix}_${item.slug}_data`);
    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "application/x-tar",
        "Content-Disposition": `attachment; filename="${item.slug}-backup.tar"`,
        "Cache-Control": "no-store",
      },
    });
  });

  api.get("/feedback", (c) => {
    const slug = c.req.query("slug") || undefined;
    const includePromoted = c.req.query("all") === "1";
    return c.json({ items: deps.store.listPublicFeedback({ slug, includePromoted }) });
  });

  api.post("/feedback/:id/promote", async (c) => {
    const fb = deps.store.getPublicFeedback(c.req.param("id"));
    if (!fb) return c.json({ error: "Feedback not found" }, 404);
    const target = deps.store.getApp(fb.slug);
    if (!target) return c.json({ error: "App not found" }, 404);
    const body = z
      .object({ label: z.enum(["feedback", "scope", "build"]).default("feedback") })
      .safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: body.error.flatten() }, 400);

    const cfg = deps.store.getConfig();
    if (!cfg.githubTokenEnc) return c.json({ error: "GitHub token not configured" }, 400);

    const labels = body.data.label === "feedback" ? ["feedback"] : ["feedback", body.data.label];
    const bodyLines = [
      fb.body || "_No additional details provided._",
      "",
      "---",
      `- **App:** \`${fb.slug}\``,
      "- **Submitted by:** `public-anonymous` (promoted by owner)",
      fb.pageUrl ? `- **Page:** ${fb.pageUrl}` : "",
      fb.viewport ? `- **Viewport:** ${fb.viewport}` : "",
    ].filter(Boolean);

    const issue = await deps.github.createIssue(deps.secrets.decrypt(cfg.githubTokenEnc), {
      repo: target.repo,
      title: fb.title,
      body: bodyLines.join("\n"),
      labels,
    });
    deps.store.markPublicFeedbackPromoted(fb.id, issue.url);
    return c.json({ issue, item: deps.store.getPublicFeedback(fb.id) });
  });

  api.delete("/feedback/:id", (c) => {
    const removed = deps.store.deletePublicFeedback(c.req.param("id"));
    if (!removed) return c.json({ error: "Feedback not found" }, 404);
    return c.json({ ok: true });
  });

  api.get("/apps/:slug", async (c) => {
    const item = deps.store.getApp(c.req.param("slug"));
    if (!item) return c.json({ error: "Not found" }, 404);
    const cfg = deps.store.getConfig();
    const ghToken = cfg.githubTokenEnc ? deps.secrets.decrypt(cfg.githubTokenEnc) : "";
    return c.json({
      app: sanitizeApp(item, cfg.mode, cfg.domain),
      canRollback: Boolean(deps.store.previousRelease(item.slug, item.activeSha)),
      deploys: deps.store.listDeploys(item.slug, 15),
      scans: deps.store.listScans(item.slug, 10),
      pulse: ghToken ? await deps.github.getRepoPulse(ghToken, item.repo) : null,
    });
  });

  api.delete("/apps/:slug", async (c) => {
    const item = deps.store.getApp(c.req.param("slug"));
    if (!item) return c.json({ error: "Not found" }, 404);
    return c.json(
      jobs.start(async () => {
        await deleteApp(deps, item.slug);
        const cfg = deps.store.getConfig();
        if (cfg.githubTokenEnc) {
          await deps.github
            .removeTopic(deps.secrets.decrypt(cfg.githubTokenEnc), item.repo, "dockyard")
            .catch(() => {});
        }
        return { ok: true };
      }),
      202,
    );
  });

  api.post("/apps/:slug/deploy", async (c) => {
    const body = z
      .object({ kind: z.enum(["prod", "preview"]).default("prod"), ref: Ref.optional() })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: body.error.flatten() }, 400);
    if (!deps.store.getApp(c.req.param("slug"))) return c.json({ error: "Not found" }, 404);
    return c.json(
      jobs.start(async () => ({
        deploy: await deployApp(deployCtx, {
          slug: c.req.param("slug"),
          kind: body.data.kind,
          ref: body.data.ref,
        }),
      })),
      202,
    );
  });

  api.post("/apps/:slug/rollback", async (c) => {
    const slug = c.req.param("slug");
    const item = deps.store.getApp(slug);
    if (!item) return c.json({ error: "Not found" }, 404);
    if (!deps.store.previousRelease(slug, item.activeSha))
      return c.json({ error: "No previous production release" }, 400);
    return c.json(
      jobs.start(async () => ({ deploy: await rollback(deps, slug) })),
      202,
    );
  });

  api.put("/apps/:slug/access", async (c) => {
    const item = deps.store.getApp(c.req.param("slug"));
    if (!item) return c.json({ error: "Not found" }, 404);
    const body = z
      .object({
        accessMode: AccessModeSchema,
        allowlistEmails: z.array(z.string().email()).default([]),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: body.error.flatten() }, 400);

    return c.json(
      jobs.start(async () => {
        const updated = await changeAccess(deps, item.slug, body.data);
        const cfg = deps.store.getConfig();
        return { app: sanitizeApp(updated, cfg.mode, cfg.domain) };
      }),
      202,
    );
  });

  api.put("/apps/:slug/env", async (c) => {
    const item = deps.store.getApp(c.req.param("slug"));
    if (!item) return c.json({ error: "Not found" }, 404);
    const body = z
      .object({
        set: z
          .record(
            z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
            z
              .string()
              .min(1)
              .refine((v) => !v.includes("\0")),
          )
          .default({}),
        unset: z.array(z.string().min(1)).default([]),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: body.error.flatten() }, 400);

    return c.json(
      jobs.start(() =>
        withAppLock(item.slug, async () => {
          const current = deps.store.getApp(item.slug);
          if (!current) throw new Error("App removed");
          const nextEnv = { ...current.envEnc };
          for (const key of body.data.unset) delete nextEnv[key];
          for (const [k, v] of Object.entries(body.data.set)) {
            nextEnv[k] = deps.secrets.encrypt(v);
          }
          const updated = deps.store.upsertApp({ ...current, envEnc: nextEnv });
          return { envKeys: Object.keys(updated.envEnc).sort() };
        }),
      ),
      202,
    );
  });

  api.get("/apps/:slug/logs", async (c) => {
    const item = deps.store.getApp(c.req.param("slug"));
    if (!item) return c.json({ error: "Not found" }, 404);
    if (!item.activeContainer) return c.json({ logs: "Container is not running yet." });
    const rawLogs = await deps.docker.logs(item.activeContainer, 200);
    const logs = redactLogSecrets(rawLogs, Object.values(deps.secrets.decryptMap(item.envEnc)));
    return c.json({ logs });
  });

  api.post("/apps/:slug/pentest", async (c) => {
    const slug = c.req.param("slug");
    if (!deps.store.getApp(slug)?.activeSha)
      return c.json({ error: "App has no deployed image" }, 409);
    return c.json(
      jobs.start(async () => ({ scan: await withAppLock(slug, () => runPentest(deps, slug)) })),
      202,
    );
  });

  api.post("/apps/:slug/scans/:scanId/issue", async (c) => {
    const item = deps.store.getApp(c.req.param("slug"));
    const scan = deps.store.getScan(c.req.param("scanId"));
    if (!item || !scan || scan.slug !== item.slug) return c.json({ error: "Not found" }, 404);

    const body = z
      .object({
        findingIndex: z.number().int().min(0),
        triggerBuild: z.boolean().default(false),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: body.error.flatten() }, 400);

    const finding = scan.findings[body.data.findingIndex];
    if (!finding) return c.json({ error: "Finding index out of range" }, 404);

    const cfg = deps.store.getConfig();
    if (!cfg.githubTokenEnc) return c.json({ error: "GitHub token not configured" }, 400);

    const token = deps.secrets.decrypt(cfg.githubTokenEnc);
    const issue = await deps.github.createIssue(token, {
      repo: item.repo,
      title: `[Security][${finding.severity.toUpperCase()}] ${finding.title}`,
      body: [
        `Found by Dockyard Pentest (\`${scan.model}\`, scan \`${scan.id}\`).`,
        "",
        "### Summary",
        finding.summary,
        "",
        "### Reproduction",
        "```sh",
        finding.repro,
        "```",
        "",
        "### Suggested Fix",
        finding.fix,
      ].join("\n"),
      labels: body.data.triggerBuild ? ["security", "build"] : ["security", "feedback"],
    });

    const nextFindings = scan.findings.map((f, idx) =>
      idx === body.data.findingIndex ? { ...f, issueUrl: issue.url } : f,
    );
    deps.store.updateScan(scan.id, { findings: nextFindings });
    return c.json({ issue });
  });

  api.post("/apps/:slug/issue", async (c) => {
    const item = deps.store.getApp(c.req.param("slug"));
    if (!item) return c.json({ error: "Not found" }, 404);
    const body = z
      .object({
        title: z.string().min(2).max(160),
        body: z.string().max(4000).default(""),
        label: z.enum(["feedback", "scope", "build"]).default("feedback"),
        autoShip: z.boolean().default(false),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: body.error.flatten() }, 400);

    const cfg = deps.store.getConfig();
    if (!cfg.githubTokenEnc) return c.json({ error: "GitHub token not configured" }, 400);

    const labels: string[] = [body.data.label];
    if (body.data.label === "build" && body.data.autoShip) labels.push("auto-ship");

    const token = deps.secrets.decrypt(cfg.githubTokenEnc);
    const issue = await deps.github.createIssue(token, {
      repo: item.repo,
      title: body.data.title,
      body: body.data.body || "_Opened from Dockyard HQ._",
      labels,
    });
    return c.json({ issue }, 201);
  });

  api.all("*", (c) => c.json({ error: "Unknown API endpoint" }, 404));
  app.route("/api", api);

  // --- Static HQ Web UI ---
  app.get("*", (c) => {
    const target = resolveStaticFile(deps.webDistDir, c.req.path);
    if (!fs.existsSync(target)) {
      return c.text("Dockyard HQ UI not built. Run `bun run build:web`.", 503);
    }
    return new Response(Bun.file(target));
  });

  return app;
}

function sanitizeApp(app: ReturnType<Store["listApps"]>[number], mode: string, domain: string) {
  const scheme = mode === "live" ? "https" : "http";
  const suffix = mode === "live" ? "" : localSuffix();
  const envKeys = Object.keys(app.envEnc).sort();
  const requiredEnv = app.requiredEnv ?? [];
  return {
    slug: app.slug,
    repo: app.repo,
    branch: app.branch,
    port: app.port,
    healthcheck: app.healthcheck,
    dbMode: app.dbMode,
    memory: app.memory,
    accessMode: app.accessMode,
    allowlistEmails: app.allowlistEmails,
    publicPaths: app.publicPaths ?? [],
    feedbackEnabled: app.feedbackEnabled,
    activeSha: app.activeSha,
    status: app.status,
    liveUrl: `${scheme}://${app.slug}.${domain}${suffix}`,
    envKeys,
    requiredEnv,
    missingEnv: requiredEnv.filter((key) => !envKeys.includes(key)),
    webhookWired: Boolean(app.webhookWired),
    createdAt: app.createdAt,
    updatedAt: app.updatedAt,
  };
}
