import fs from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import { z } from "zod";
import { extractCfAccessJwt, requireAuth, verifyCfAccessJwt } from "./auth.ts";
import type { CaddyClient } from "./caddy.ts";
import type { CloudflareClient } from "./cloudflare.ts";
import type { Store } from "./db.ts";
import {
  type DeployContext,
  deleteCloudflareAccessForApp,
  deployApp,
  stopPreview,
  syncCaddy,
  syncCloudflareAccessForApp,
} from "./deploy.ts";
import type { DockerClient } from "./docker.ts";
import { FEEDBACK_WIDGET_JS } from "./feedback.ts";
import { type GitHubClient, verifyWebhookSignature } from "./github.ts";
import { runPentest } from "./pentest.ts";
import { generateToken, hashToken, type SecretBox } from "./secrets.ts";
import { AccessModeSchema, SlugSchema } from "./types.ts";

export interface ServerDeps {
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

const SetupSchema = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("local"),
    ownerEmail: z.string().optional().default("local@localhost"),
    githubToken: z.string().optional(),
  }),
  z.object({
    mode: z.literal("live"),
    domain: z.string().min(3),
    ownerEmail: z.string().email(),
    githubToken: z.string().min(10),
    cfToken: z.string().min(10),
  }),
]);

const CreateAppSchema = z.object({
  slug: SlugSchema,
  repo: z.string().regex(/^[^/\s]+\/[^/\s]+$/, "Expected owner/repo"),
  branch: z.string().min(1).default("main"),
  port: z.number().int().min(1).max(65535).default(3000),
  accessMode: AccessModeSchema.default("private"),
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
  const deployCtx: DeployContext = {
    store: deps.store,
    secrets: deps.secrets,
    docker: deps.docker,
    caddy: deps.caddy,
    cloudflare: deps.cloudflare,
    caddyContainer: deps.caddyContainer,
    dockyardUpstream: deps.dockyardUpstream,
    controlNetwork: deps.controlNetwork,
    dataVolumePrefix: deps.dataVolumePrefix,
  };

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

    const slug = c.req.header("x-dockyard-app-slug") ?? parsed.data.slug;
    if (!slug) return c.json({ error: "Missing app slug" }, 400);

    const target = deps.store.getApp(slug);
    if (!target) return c.json({ error: `Unknown app "${slug}"` }, 404);

    const cfg = deps.store.getConfig();
    if (!cfg.githubTokenEnc) return c.json({ error: "GitHub is not configured" }, 400);

    // In live mode, require a cryptographically verified Cloudflare Access JWT to grant owner
    // trigger labels (`scope`/`build`) so spoofed headers on public apps cannot trigger agents.
    let sender = "anonymous";
    let isOwner = false;
    if (cfg.mode === "live") {
      const jwt = extractCfAccessJwt((name) => c.req.header(name));
      if (jwt && cfg.cfTeamDomain) {
        const verified = await verifyCfAccessJwt(jwt, cfg.cfTeamDomain);
        if (verified) {
          sender = verified.email;
          isOwner = Boolean(cfg.ownerEmail && verified.email === cfg.ownerEmail.toLowerCase());
        }
      }
    } else {
      sender = c.req.header("cf-access-authenticated-user-email") || cfg.ownerEmail || "local";
      isOwner = true;
    }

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
    const payload = JSON.parse(rawBody) as {
      action?: string;
      ref?: string;
      repository?: { full_name?: string };
      pull_request?: { number?: number; head?: { ref?: string; sha?: string } };
    };
    const fullName = payload.repository?.full_name;
    if (!fullName) return c.json({ ok: true, ignored: true });

    const matched = deps.store
      .listApps()
      .filter((a) => a.repo.toLowerCase() === fullName.toLowerCase());
    if (matched.length === 0) return c.json({ ok: true, ignored: true });

    for (const target of matched) {
      if (event === "push" && payload.ref === `refs/heads/${target.branch}`) {
        void deployApp(deployCtx, { slug: target.slug, kind: "prod", ref: target.branch }).catch(
          () => {},
        );
      } else if (
        event === "pull_request" &&
        payload.action === "closed" &&
        payload.pull_request?.head?.ref
      ) {
        void stopPreview(deployCtx, target.slug, payload.pull_request.head.ref).catch(() => {});
      } else if (
        event === "pull_request" &&
        (payload.action === "opened" ||
          payload.action === "synchronize" ||
          payload.action === "reopened") &&
        payload.pull_request?.number &&
        payload.pull_request.head?.ref
      ) {
        const prRef = payload.pull_request.head.ref;
        void deployApp(deployCtx, {
          slug: target.slug,
          kind: "preview",
          ref: prRef,
          sha: payload.pull_request.head.sha,
        }).catch(() => {});
      }
    }
    return c.json({ ok: true });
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
        autoOnPublic: Boolean(cfg.pentestAutoOnPublic),
      },
      commitSha: deps.commitSha,
    });
  });

  api.post("/setup", async (c) => {
    const parsed = SetupSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: parsed.error.flatten() }, 400);

    const apiToken = generateToken("dy");
    const webhookSecret = generateToken("whsec");

    if (parsed.data.mode === "local") {
      const patch: Record<string, unknown> = {
        mode: "local",
        domain: "localhost",
        ownerEmail: parsed.data.ownerEmail,
        apiTokenHash: hashToken(apiToken),
        githubWebhookSecretEnc: deps.secrets.encrypt(webhookSecret),
      };
      if (parsed.data.githubToken?.trim()) {
        await deps.github.verifyToken(parsed.data.githubToken.trim());
        patch.githubTokenEnc = deps.secrets.encrypt(parsed.data.githubToken.trim());
      }
      deps.store.saveConfig(patch);
      await syncCaddy(deployCtx).catch(() => {});
      return c.json({ ok: true, mode: "local", apiToken, webhookSecret });
    }

    const { domain, ownerEmail, githubToken, cfToken } = parsed.data;
    await deps.github.verifyToken(githubToken);
    const { accountId, zoneId } = await deps.cloudflare.resolveZone(cfToken, domain);
    const teamDomain = await deps.cloudflare.getTeamDomain(cfToken, accountId);
    const cfCtx = { token: cfToken, accountId, zoneId, domain };
    const { tunnelId, tunnelToken } = await deps.cloudflare.ensureTunnel(cfCtx);
    const prevCfg = deps.store.getConfig();
    const hqAccess = await deps.cloudflare.syncAccessApp(cfCtx, {
      name: "Dockyard HQ",
      hostname: `hq.${domain}`,
      mode: "private",
      ownerEmail,
      allowlistEmails: [],
      existingAppId: prevCfg.cfHqAccessAppId ?? null,
    });
    // Wildcard owner-only Access App ensures PR previews (*--<slug>.<domain>) fail closed.
    const wildcardAccess = await deps.cloudflare.syncAccessApp(cfCtx, {
      name: `Dockyard Previews (*.${domain})`,
      hostname: `*.${domain}`,
      mode: "private",
      ownerEmail,
      allowlistEmails: [],
      existingAppId: prevCfg.cfWildcardAccessAppId ?? null,
    });

    deps.store.saveConfig({
      mode: "live",
      domain,
      ownerEmail,
      apiTokenHash: hashToken(apiToken),
      githubTokenEnc: deps.secrets.encrypt(githubToken),
      githubWebhookSecretEnc: deps.secrets.encrypt(webhookSecret),
      cfTokenEnc: deps.secrets.encrypt(cfToken),
      cfAccountId: accountId,
      cfZoneId: zoneId,
      cfTunnelId: tunnelId,
      cfTunnelTokenEnc: deps.secrets.encrypt(tunnelToken),
      cfTeamDomain: teamDomain,
      cfHqAccessAppId: hqAccess.appId ?? undefined,
      cfHqAud: hqAccess.aud ?? undefined,
      cfWildcardAccessAppId: wildcardAccess.appId ?? undefined,
      cfWildcardAccessAud: wildcardAccess.aud ?? undefined,
    });

    await deps.docker
      .ensureCloudflared(tunnelToken, deps.controlNetwork, { forceRestart: true })
      .catch(() => {});
    await syncCaddy(deployCtx).catch(() => {});

    return c.json({
      ok: true,
      mode: "live",
      hqUrl: `https://hq.${domain}`,
      webhookUrl: `https://hq.${domain}/api/webhooks/github`,
      apiToken,
      webhookSecret,
    });
  });

  api.put("/settings", async (c) => {
    const body = z
      .object({
        githubToken: z.string().optional(),
        pentestBaseUrl: z.string().optional(),
        pentestModel: z.string().optional(),
        pentestApiKey: z.string().optional(),
        pentestImage: z.string().optional(),
        pentestAutoOnPublic: z.boolean().optional(),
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
    if (body.data.pentestAutoOnPublic !== undefined) {
      patch.pentestAutoOnPublic = body.data.pentestAutoOnPublic;
    }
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
      deploys: deps.store.listDeploys(item.slug, 15),
      scans: deps.store.listScans(item.slug, 10),
      pulse: ghToken ? await deps.github.getRepoPulse(ghToken, item.repo) : null,
    });
  });

  api.delete("/apps/:slug", async (c) => {
    const item = deps.store.getApp(c.req.param("slug"));
    if (!item) return c.json({ error: "Not found" }, 404);
    if (item.activeContainer) {
      await deps.docker.stopAndRemove(item.activeContainer).catch(() => {});
    }
    for (const preview of deps.store.listActivePreviews()) {
      if (preview.slug === item.slug && preview.containerName) {
        await deps.docker.stopAndRemove(preview.containerName).catch(() => {});
      }
    }
    const appNet = `dockyard-app-${item.slug}`;
    await deps.docker.disconnectNetwork(deps.caddyContainer, appNet).catch(() => {});
    await deps.docker.removeNetwork(appNet).catch(() => {});
    await deleteCloudflareAccessForApp(deployCtx, item).catch(() => {});

    deps.store.deleteApp(item.slug);
    await syncCaddy(deployCtx).catch(() => {});
    return c.json({ ok: true });
  });

  api.post("/apps/:slug/deploy", async (c) => {
    const body = z
      .object({ kind: z.enum(["prod", "preview"]).default("prod"), ref: z.string().optional() })
      .safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: body.error.flatten() }, 400);
    const result = await deployApp(deployCtx, {
      slug: c.req.param("slug"),
      kind: body.data.kind,
      ref: body.data.ref,
    });
    return c.json({ deploy: result });
  });

  api.post("/apps/:slug/rollback", async (c) => {
    const slug = c.req.param("slug");
    const item = deps.store.getApp(slug);
    if (!item) return c.json({ error: "Not found" }, 404);
    const prev = deps.store
      .listDeploys(slug, 30)
      .find(
        (d) =>
          d.kind === "prod" &&
          (d.status === "stopped" || d.status === "running") &&
          d.sha !== "head" &&
          d.sha !== item.activeSha,
      );
    if (!prev) return c.json({ error: "No previous deploy to roll back to" }, 400);
    const result = await deployApp(deployCtx, {
      slug,
      kind: "prod",
      ref: prev.sha,
      sha: prev.sha,
      useExistingImage: true,
    });
    return c.json({ deploy: result });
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

    let updated = deps.store.upsertApp({
      ...item,
      accessMode: body.data.accessMode,
      allowlistEmails: body.data.allowlistEmails,
    });
    updated = await syncCloudflareAccessForApp(deployCtx, updated);
    await syncCaddy(deployCtx).catch(() => {});

    const cfg = deps.store.getConfig();
    if (body.data.accessMode === "public" && cfg.pentestAutoOnPublic && updated.activeSha) {
      void runPentest(
        { store: deps.store, secrets: deps.secrets, docker: deps.docker },
        item.slug,
      ).catch(() => {});
    }
    return c.json({ app: sanitizeApp(updated, cfg.mode, cfg.domain) });
  });

  // Write-only secrets management: values are encrypted at rest and never returned in plaintext.
  api.put("/apps/:slug/env", async (c) => {
    const item = deps.store.getApp(c.req.param("slug"));
    if (!item) return c.json({ error: "Not found" }, 404);
    const body = z
      .object({
        set: z.record(z.string().min(1), z.string()).default({}),
        unset: z.array(z.string().min(1)).default([]),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: body.error.flatten() }, 400);

    const nextEnv = { ...item.envEnc };
    for (const key of body.data.unset) delete nextEnv[key];
    for (const [k, v] of Object.entries(body.data.set)) {
      nextEnv[k] = deps.secrets.encrypt(v);
    }
    const updated = deps.store.upsertApp({ ...item, envEnc: nextEnv });
    return c.json({ envKeys: Object.keys(updated.envEnc).sort() });
  });

  api.get("/apps/:slug/logs", async (c) => {
    const item = deps.store.getApp(c.req.param("slug"));
    if (!item) return c.json({ error: "Not found" }, 404);
    if (!item.activeContainer) return c.json({ logs: "Container is not running yet." });
    const logs = await deps.docker.logs(item.activeContainer, 200);
    return c.json({ logs });
  });

  api.post("/apps/:slug/pentest", async (c) => {
    const scan = await runPentest(
      { store: deps.store, secrets: deps.secrets, docker: deps.docker },
      c.req.param("slug"),
    );
    return c.json({ scan });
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
  const suffix = mode === "live" ? "" : ":8080";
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
