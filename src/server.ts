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
import { provision, SetupSchema } from "./setup.ts";
import { Ref, Repo } from "./source.ts";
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
  pageUrl: z.string().max(500).optional(),
  viewport: z.string().max(40).optional(),
});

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
  const limits = new Map<string, { until: number; count: number }>();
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

  // Feedback submitted from any deployed app via /__dockyard/feedback.js
  app.post("/__dockyard/feedback", async (c) => {
    const raw = await c.req.json().catch(() => null);
    const parsed = FeedbackPayloadSchema.safeParse(raw);
    if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);

    const slug = c.req.header("x-dockyard-app-slug");
    if (!slug) return c.json({ error: "Missing app slug" }, 400);

    const target = deps.store.getApp(slug);
    if (!target) return c.json({ error: `Unknown app "${slug}"` }, 404);

    const cfg = deps.store.getConfig();
    if (!cfg.githubTokenEnc) return c.json({ error: "GitHub is not configured" }, 400);

    const actor = await identity(slug, c.req.raw);
    if (!actor?.feedback) return c.json({ error: "Feedback unavailable" }, 403);
    let bucket = limits.get(slug);
    if (!bucket || Date.now() > bucket.until) {
      bucket = { until: Date.now() + 60000, count: 0 };
      limits.set(slug, bucket);
    }
    if (++bucket.count > 10) return c.json({ error: "Try again later" }, 429);
    const sender = actor.email || "anonymous";
    const isOwner = actor.role === "owner";
    const label = isOwner ? parsed.data.mode : "feedback";
    const labels = label === "feedback" ? ["feedback"] : ["feedback", label];

    const bodyLines = [
      parsed.data.body || "_No additional details provided._",
      "",
      "---",
      `- **App:** \`${target.slug}\``,
      `- **Submitted by:** \`${sender}\``,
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

    const created = deps.store.upsertApp({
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
    return c.json({ app: sanitizeApp(created, cfg.mode, cfg.domain) }, 201);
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
    let logs = await deps.docker.logs(item.activeContainer, 200);
    for (const value of Object.values(deps.secrets.decryptMap(item.envEnc)))
      if (value) logs = logs.replaceAll(value, "[redacted]");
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
    const reqPath = c.req.path === "/" ? "/index.html" : c.req.path;
    const safePath = path.normalize(reqPath).replace(/^(\.\.[/\\])+/, "");
    const candidate = path.join(deps.webDistDir, safePath);
    const target =
      candidate.startsWith(deps.webDistDir) &&
      fs.existsSync(candidate) &&
      fs.statSync(candidate).isFile()
        ? candidate
        : path.join(deps.webDistDir, "index.html");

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
    feedbackEnabled: app.feedbackEnabled,
    activeSha: app.activeSha,
    status: app.status,
    liveUrl: `${scheme}://${app.slug}.${domain}${suffix}`,
    envKeys: Object.keys(app.envEnc).sort(),
    createdAt: app.createdAt,
    updatedAt: app.updatedAt,
  };
}
