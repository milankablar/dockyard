import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { DOCKYARD_USER_EMAIL_HEADER, DOCKYARD_USER_ROLE_HEADER } from "@dockyard/core";
import { Hono } from "hono";
import {
  evaluateForwardAuthRequest,
  getSetupState,
  getSystemConfig,
  SETUP_COOKIE_NAME,
  verifySetupToken,
} from "./auth.ts";
import {
  createServerContext,
  type DockyardServerDeps,
  generateDefaultGitHubAppName,
  isPathInsideDir,
  MIME_BY_EXT,
} from "./context.ts";
import { createAppsRoutes } from "./routes/apps.ts";
import {
  createFeedbackRoutes,
  createPublicFeedbackRoutes,
  createShipCompatRoutes,
} from "./routes/feedback.ts";
import { createGroupsRoutes } from "./routes/groups.ts";
import {
  createCliRoutes,
  createDoctorRoutes,
  createMetricsRoutes,
  createSystemRoutes,
} from "./routes/ops.ts";
import { createSetupRoutes } from "./routes/setup.ts";

export type { DockyardServerDeps };
export { generateDefaultGitHubAppName };

/**
 * Thin composition root for the typed Dockyard Hono RPC server:
 * - Cookie-based setup session exchange (`GET /setup?token=...` -> HttpOnly cookie + 302)
 * - Security headers & pre-setup guard
 * - Core runtime endpoints (`/healthz`, `/internal/auth`, `/internal/wake/:id`, `/hooks/github`)
 * - Modular route mounts (`/api/setup`, `/api/apps`, `/api/groups`, `/api/feedback`, `/api/metrics`,
 *   `/api/system`, `/api/cli`, `/api/doctor`, and `ship` Chrome extension compat)
 * - Static HQ SPA fallback
 */
export function createDockyardServer(deps: DockyardServerDeps) {
  const ctx = createServerContext(deps);
  const { clock, logger, startedAtMs, version, commitSha, wakeFetcher } = ctx;

  const root = new Hono();

  // Security headers, cookie-based setup token capture, and pre-setup guard
  root.use("*", async (c, next) => {
    const path = c.req.path;

    // Exchange `?token=<validToken>` on `GET /setup` (or `GET /` pre-setup) for an HttpOnly
    // `dockyard_setup` cookie and strip the token from the URL bar via 302 redirect.
    if (c.req.method === "GET" && (path === "/setup" || path === "/")) {
      const rawToken = c.req.query("token")?.trim();
      if (rawToken) {
        const setupState = await getSetupState(deps.db);
        if (path === "/setup" || !setupState.setupComplete) {
          const valid = await verifySetupToken(deps.db, clock, rawToken);
          if (valid) {
            const url = new URL(c.req.url);
            url.searchParams.delete("token");
            const qs = url.searchParams.toString();
            const target = `/setup${qs ? `?${qs}` : ""}`;
            const forwardedProto = (c.req.header("x-forwarded-proto") ?? "").toLowerCase();
            const isHttps = forwardedProto === "https" || url.protocol === "https:";
            const cookie = `${SETUP_COOKIE_NAME}=${encodeURIComponent(rawToken)}; HttpOnly; SameSite=Lax; Path=/${isHttps ? "; Secure" : ""}`;
            return new Response(null, {
              status: 302,
              headers: {
                Location: target,
                "Set-Cookie": cookie,
                "Cache-Control": "no-store",
                "X-Content-Type-Options": "nosniff",
              },
            });
          }
        }
      }
    }

    const isBackendRoute =
      path.startsWith("/api/") ||
      path.startsWith("/hooks/") ||
      path.startsWith("/internal/") ||
      path.startsWith("/public/");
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

  // Core / Internal / Webhook routes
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

  // Mount all typed RPC route modules
  const app = root
    .route("/", coreRoutes)
    .route("/public", createPublicFeedbackRoutes(ctx))
    .route("/api/setup", createSetupRoutes(ctx))
    .route("/api/apps", createAppsRoutes(ctx))
    .route("/api/groups", createGroupsRoutes(ctx))
    .route("/api/feedback", createFeedbackRoutes(ctx))
    .route("/api/metrics", createMetricsRoutes(ctx))
    .route("/api/system", createSystemRoutes(ctx))
    .route("/api/cli", createCliRoutes(ctx))
    .route("/api/doctor", createDoctorRoutes(ctx))
    .route("/api", createShipCompatRoutes(ctx));

  // Unknown /api/* routes -> 404 JSON
  app.all("/api/*", (c) => c.json({ error: "Not found" }, 404));

  // Static HQ SPA serving when compiled dist directory exists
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
