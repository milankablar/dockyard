import { describe, expect, it } from "bun:test";
import {
  DOCKYARD_APP_HOST_HEADER,
  DOCKYARD_USER_EMAIL_HEADER,
  DOCKYARD_USER_ROLE_HEADER,
  generateCaddyConfig,
} from "../src/index.ts";

describe("generateCaddyConfig", () => {
  it("generates Unix-socket admin, 10MB rolled JSON logs, anti-spoofing headers, forward_auth, 5s buffering, and preview wake routes", () => {
    const config = generateCaddyConfig({
      mode: "cloudflare",
      domain: "factory.example.com",
      lanDirect: true,
      apps: [
        {
          slug: "notes",
          upstreamHost: "dockyard-notes-abc123",
          port: 3000,
          customDomain: "notes.custom.dev",
          access: {
            default: "private",
            public_paths: ["/share/*"],
            protected_paths: [],
          },
        },
        {
          slug: "blog",
          upstreamHost: "dockyard-blog-def456",
          port: 8080,
          access: {
            default: "public",
            public_paths: [],
            protected_paths: ["/admin/*"],
          },
        },
      ],
      previews: [
        {
          deploymentId: "dep_awake",
          slug: "notes",
          kind: "draft",
          status: "live",
          upstreamHost: "dockyard-preview-notes-draft",
          port: 3000,
        },
        {
          deploymentId: "dep_sleep",
          slug: "blog",
          kind: "pr",
          prNumber: 42,
          status: "sleeping",
          upstreamHost: null,
          port: 8080,
        },
      ],
    });

    // Unix socket admin (zero TCP :2019)
    expect(config.admin.listen).toBe("unix//run/caddy/admin.sock");
    expect(config.admin.listen).not.toContain("2019");

    // 10 MB rolled JSON access logs
    const accessLog = config.logging.logs.dockyard_access as Record<string, unknown>;
    expect(accessLog.encoder).toEqual({ format: "json" });
    expect(accessLog.writer).toMatchObject({
      output: "file",
      roll: true,
      roll_size_mb: 10,
      roll_keep: 5,
    });

    // Both HTTP (:8080) and optional LAN direct HTTPS (:443) servers exist
    expect(config.apps.http.servers.dockyard_http?.listen).toEqual([":8080"]);
    expect(config.apps.http.servers.dockyard_lan_https?.listen).toEqual([":443"]);

    const routes = config.apps.http.servers.dockyard_http?.routes ?? [];
    expect(routes.length).toBe(5); // HQ + 2 apps + 2 previews

    // Every single route strips spoofed identity headers as its VERY FIRST handler
    for (const route of routes) {
      expect(route.handle[0]).toEqual({
        handler: "headers",
        request: {
          delete: [DOCKYARD_USER_EMAIL_HEADER, DOCKYARD_USER_ROLE_HEADER],
        },
      });
      // And sets global security headers
      expect(route.handle[1]).toMatchObject({
        handler: "headers",
        response: {
          set: {
            "X-Content-Type-Options": ["nosniff"],
            "X-Frame-Options": ["SAMEORIGIN"],
          },
        },
      });
    }

    // Notes app matches both subdomain and customDomain
    const notesRoute = routes[1];
    expect(notesRoute?.match).toEqual([
      { host: ["notes.factory.example.com", "notes.custom.dev"] },
    ]);

    const notesJson = JSON.stringify(notesRoute);
    expect(notesJson).toContain("/internal/auth");
    expect(notesJson).toContain('"try_duration":"5s"');
    expect(notesJson).toContain('"try_interval":"250ms"');
    expect(notesJson).toContain("dockyard-notes-abc123:3000");

    // Public blog app has forward_auth ONLY on /admin/* subroute, not on default route
    const blogRoute = routes[2];
    const blogSubrouteHandler = blogRoute?.handle[2] as
      | { routes?: Array<Record<string, unknown>> }
      | undefined;
    const blogSubroutes = blogSubrouteHandler?.routes ?? [];
    expect(blogSubroutes.length).toBe(2);
    expect(JSON.stringify(blogSubroutes[0])).toContain("/internal/auth");
    expect(JSON.stringify(blogSubroutes[0])).toContain("/admin");
    expect(JSON.stringify(blogSubroutes[1])).not.toContain("/internal/auth");

    // Awake preview proxies to preview container behind forward_auth
    const awakePreview = routes[3];
    expect(awakePreview?.match).toEqual([{ host: ["draft--notes.factory.example.com"] }]);
    expect(JSON.stringify(awakePreview)).toContain("/internal/auth");
    expect(JSON.stringify(awakePreview)).toContain("dockyard-preview-notes-draft:3000");

    // Sleeping preview rewrites to /internal/wake/<deploymentId> behind forward_auth
    const sleepingPreview = routes[4];
    expect(sleepingPreview?.match).toEqual([{ host: ["pr-42--blog.factory.example.com"] }]);
    expect(JSON.stringify(sleepingPreview)).toContain("/internal/auth");
    expect(JSON.stringify(sleepingPreview)).toContain("/internal/wake/dep_sleep");
  });

  it("uses *.localhost and only :8080 in local mode", () => {
    const config = generateCaddyConfig({
      mode: "local",
      domain: "ignored.example.com",
      lanDirect: true,
      apps: [
        {
          slug: "demo",
          upstreamHost: "dockyard-demo-111",
          port: 3000,
          access: { default: "private", public_paths: [], protected_paths: [] },
        },
      ],
      previews: [],
    });

    expect(Object.keys(config.apps.http.servers)).toEqual(["dockyard_http"]);
    const routes = config.apps.http.servers.dockyard_http?.routes ?? [];
    expect(routes[0]?.match).toEqual([{ host: ["hq.localhost"] }]);
    expect(routes[1]?.match).toEqual([{ host: ["demo.localhost"] }]);
    expect(routes.length).toBe(2);
  });

  it("adds catch-all pre-setup fallback route when setupComplete is false", () => {
    const config = generateCaddyConfig({
      mode: "local",
      domain: "localhost",
      setupComplete: false,
      apps: [],
      previews: [],
    });

    const routes = config.apps.http.servers.dockyard_http?.routes ?? [];
    expect(routes.length).toBe(2); // hq.localhost + pre-setup catch-all (e.g. *.trycloudflare.com)
    expect(routes[0]?.match).toEqual([{ host: ["hq.localhost"] }]);
    expect(routes[1]?.match).toBeUndefined();
    expect(routes[1]?.handle[0]).toEqual({
      handler: "headers",
      request: {
        delete: [DOCKYARD_USER_EMAIL_HEADER, DOCKYARD_USER_ROLE_HEADER],
      },
    });
    expect(JSON.stringify(routes[1])).toContain("dockyard:3000");
  });

  it("emits exact-path /__dockyard/feedback.js and /__dockyard/feedback routes ONLY when feedbackEnabled is true", () => {
    const config = generateCaddyConfig({
      mode: "cloudflare",
      domain: "factory.example.com",
      apps: [
        {
          slug: "disabled-app",
          upstreamHost: "dockyard-disabled-1",
          port: 3000,
          access: { default: "public", public_paths: [], protected_paths: [] },
          feedbackEnabled: false,
        },
        {
          slug: "public-game",
          upstreamHost: "dockyard-game-1",
          port: 8080,
          customDomain: "play.custom.dev",
          access: { default: "public", public_paths: [], protected_paths: [] },
          feedbackEnabled: true,
        },
        {
          slug: "family-photos",
          upstreamHost: "dockyard-photos-1",
          port: 3000,
          access: { default: "gated", public_paths: [], protected_paths: [] },
          feedbackEnabled: true,
        },
      ],
      previews: [],
    });

    const routes = config.apps.http.servers.dockyard_http?.routes ?? [];
    const disabledRoute = routes[1];
    const publicRoute = routes[2];
    const gatedRoute = routes[3];

    // Disabled app has ZERO __dockyard routes
    expect(JSON.stringify(disabledRoute)).not.toContain("/__dockyard/");
    expect(JSON.stringify(disabledRoute)).not.toContain("/public/feedback");

    // Public app with feedbackEnabled: true has exact-path routes BEFORE container proxy, without forward_auth
    expect(publicRoute?.match).toEqual([
      { host: ["public-game.factory.example.com", "play.custom.dev"] },
    ]);
    const publicSubroutes = (
      publicRoute?.handle[2] as { routes?: Array<Record<string, unknown>> } | undefined
    )?.routes;
    expect(publicSubroutes?.length).toBe(3);
    expect(publicSubroutes?.[0]?.match).toEqual([{ path: ["/__dockyard/feedback.js"] }]);
    expect(publicSubroutes?.[1]?.match).toEqual([{ path: ["/__dockyard/feedback"] }]);
    expect(JSON.stringify(publicSubroutes?.[0])).toContain("/public/feedback.js");
    expect(JSON.stringify(publicSubroutes?.[0])).not.toContain("/internal/auth");
    expect(JSON.stringify(publicSubroutes?.[1])).toContain("/public/feedback");
    expect(JSON.stringify(publicSubroutes?.[1])).toContain(DOCKYARD_APP_HOST_HEADER);
    expect(JSON.stringify(publicSubroutes?.[1])).not.toContain("/internal/auth");

    // NEVER wildcard /__dockyard/* or expose /api/* or /setup on app routes
    const publicJson = JSON.stringify(publicRoute);
    expect(publicJson).not.toContain("/__dockyard/*");
    expect(publicJson).not.toContain("/api/");
    expect(publicJson).not.toContain("/setup");

    // Gated app keeps forward_auth ahead of /__dockyard/feedback so verified user email is injected
    const gatedSubroutes = (
      gatedRoute?.handle[2] as { routes?: Array<Record<string, unknown>> } | undefined
    )?.routes;
    expect(gatedSubroutes?.length).toBe(3);
    expect(gatedSubroutes?.[0]?.match).toEqual([{ path: ["/__dockyard/feedback.js"] }]);
    expect(gatedSubroutes?.[1]?.match).toEqual([{ path: ["/__dockyard/feedback"] }]);
    expect(JSON.stringify(gatedSubroutes?.[0])).toContain("/internal/auth");
    expect(JSON.stringify(gatedSubroutes?.[1])).toContain("/internal/auth");
    expect(JSON.stringify(gatedSubroutes?.[1])).toContain("/public/feedback");
    expect(JSON.stringify(gatedSubroutes?.[1])).toContain(DOCKYARD_APP_HOST_HEADER);
  });
});
