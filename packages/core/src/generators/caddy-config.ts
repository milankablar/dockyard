import type { AppAccessSpec } from "../schema/app-yaml.ts";
import type { DockyardMode } from "../schema/config.ts";

export const DOCKYARD_USER_EMAIL_HEADER = "X-Dockyard-User-Email";
export const DOCKYARD_USER_ROLE_HEADER = "X-Dockyard-User-Role";
export const DOCKYARD_APP_HOST_HEADER = "X-Dockyard-App-Host";

export interface CaddyAppRouteInput {
  slug: string;
  upstreamHost: string;
  port: number;
  customDomain?: string | null;
  access: AppAccessSpec;
  feedbackEnabled?: boolean;
}

export interface CaddyPreviewRouteInput {
  deploymentId: string;
  slug: string;
  /**
   * "draft" -> draft--<slug>.<domain>
   * numeric PR -> pr-<N>--<slug>.<domain>
   */
  kind: "draft" | "pr";
  prNumber?: number | null;
  status: "live" | "sleeping";
  upstreamHost?: string | null;
  port: number;
}

export interface CaddyConfigInput {
  mode: DockyardMode;
  domain: string;
  lanDirect?: boolean;
  /**
   * When false (Minute 0 pre-setup), adds a catch-all fallback route forwarding
   * unmatched hosts (such as `*.trycloudflare.com` Quick Tunnels and `hq.localhost`)
   * directly to Dockyard HQ's Setup Wizard. Defaults to true.
   */
  setupComplete?: boolean;
  dockyardUpstream?: string;
  adminSocketPath?: string;
  accessLogPath?: string;
  apps: readonly CaddyAppRouteInput[];
  previews: readonly CaddyPreviewRouteInput[];
}

export interface CaddyRoute {
  match?: Array<Record<string, unknown>>;
  handle: Array<Record<string, unknown>>;
  terminal?: boolean;
}

export interface CaddyHttpServer {
  listen: string[];
  automatic_https?: {
    disable?: boolean;
  };
  routes: CaddyRoute[];
  logs?: {
    default_logger_name: string;
  };
}

export interface CaddyJsonConfig {
  admin: {
    listen: string;
  };
  logging: {
    logs: Record<string, Record<string, unknown>>;
  };
  apps: {
    http: {
      servers: Record<string, CaddyHttpServer>;
    };
  };
}

const SECURITY_RESPONSE_HEADERS: Record<string, string[]> = {
  "Strict-Transport-Security": ["max-age=31536000; includeSubDomains"],
  "X-Content-Type-Options": ["nosniff"],
  "Referrer-Policy": ["strict-origin-when-cross-origin"],
  "X-Frame-Options": ["SAMEORIGIN"],
};

function stripIdentityHeadersHandler(): Record<string, unknown> {
  return {
    handler: "headers",
    request: {
      delete: [DOCKYARD_USER_EMAIL_HEADER, DOCKYARD_USER_ROLE_HEADER],
    },
  };
}

function securityHeadersHandler(): Record<string, unknown> {
  return {
    handler: "headers",
    response: {
      set: SECURITY_RESPONSE_HEADERS,
    },
  };
}

function buildForwardAuthHandler(dockyardUpstream: string): Record<string, unknown> {
  return {
    handler: "reverse_proxy",
    upstreams: [{ dial: dockyardUpstream }],
    rewrite: {
      method: "GET",
      uri: "/internal/auth",
    },
    headers: {
      request: {
        set: {
          "X-Forwarded-Method": ["{http.request.method}"],
          "X-Forwarded-Uri": ["{http.request.uri}"],
          "X-Forwarded-Host": ["{http.request.host}"],
          "X-Forwarded-Proto": ["{http.request.scheme}"],
        },
      },
    },
    handle_response: [
      {
        match: {
          status_code: [2],
        },
        routes: [
          {
            handle: [
              {
                handler: "headers",
                request: {
                  set: {
                    [DOCKYARD_USER_EMAIL_HEADER]: [
                      `{http.reverse_proxy.header.${DOCKYARD_USER_EMAIL_HEADER}}`,
                    ],
                    [DOCKYARD_USER_ROLE_HEADER]: [
                      `{http.reverse_proxy.header.${DOCKYARD_USER_ROLE_HEADER}}`,
                    ],
                  },
                },
              },
            ],
          },
        ],
      },
    ],
  };
}

function buildAppReverseProxyHandler(upstreamHost: string, port: number): Record<string, unknown> {
  return {
    handler: "reverse_proxy",
    upstreams: [{ dial: `${upstreamHost}:${port}` }],
    flush_interval: -1,
    load_balancing: {
      try_duration: "5s",
      try_interval: "250ms",
    },
    headers: {
      request: {
        set: {
          "X-Forwarded-Proto": ["{http.request.scheme}"],
          "X-Forwarded-Host": ["{http.request.host}"],
        },
      },
    },
  };
}

function toCaddyPathMatchers(patterns: readonly string[]): string[] {
  const matchers: string[] = [];
  for (const raw of patterns) {
    const pattern = raw.trim();
    if (pattern.endsWith("/*")) {
      const base = pattern.slice(0, -2);
      if (base.length > 0) {
        matchers.push(base);
      }
      matchers.push(pattern);
    } else {
      matchers.push(pattern);
    }
  }
  return Array.from(new Set(matchers));
}

export function getPreviewHostname(
  preview: Pick<CaddyPreviewRouteInput, "slug" | "kind" | "prNumber">,
  domain: string,
): string {
  if (preview.kind === "pr" && typeof preview.prNumber === "number") {
    return `pr-${preview.prNumber}--${preview.slug}.${domain}`;
  }
  return `draft--${preview.slug}.${domain}`;
}

function buildHqRoute(domain: string, dockyardUpstream: string): CaddyRoute {
  const hqHost = `hq.${domain}`;
  const proxyToDockyard: Record<string, unknown> = {
    handler: "reverse_proxy",
    upstreams: [{ dial: dockyardUpstream }],
    flush_interval: -1,
  };

  return {
    match: [{ host: [hqHost] }],
    handle: [
      stripIdentityHeadersHandler(),
      securityHeadersHandler(),
      {
        handler: "subroute",
        routes: [
          {
            match: [{ path: ["/hooks/github"] }],
            handle: [proxyToDockyard],
            terminal: true,
          },
          {
            handle: [proxyToDockyard],
            terminal: true,
          },
        ],
      },
    ],
    terminal: true,
  };
}

function buildPublicFeedbackProxyHandler(dockyardUpstream: string): Record<string, unknown> {
  return {
    handler: "reverse_proxy",
    upstreams: [{ dial: dockyardUpstream }],
    flush_interval: -1,
    headers: {
      request: {
        set: {
          [DOCKYARD_APP_HOST_HEADER]: ["{http.request.host}"],
          "X-Forwarded-Proto": ["{http.request.scheme}"],
          "X-Forwarded-Host": ["{http.request.host}"],
        },
      },
    },
  };
}

function buildAppRoute(
  app: CaddyAppRouteInput,
  domain: string,
  dockyardUpstream: string,
): CaddyRoute {
  const hosts = [`${app.slug}.${domain}`];
  if (app.customDomain && !hosts.includes(app.customDomain)) {
    hosts.push(app.customDomain);
  }

  const proxyHandler = buildAppReverseProxyHandler(app.upstreamHost, app.port);
  const subroutes: CaddyRoute[] = [];

  // 0. Opt-in exact-path same-origin feedback widget & intake routes (NEVER wildcard /__dockyard/*)
  if (app.feedbackEnabled === true) {
    const feedbackProxy = buildPublicFeedbackProxyHandler(dockyardUpstream);
    const requiresAuth = app.access.default !== "public";

    subroutes.push({
      match: [{ path: ["/__dockyard/feedback.js"] }],
      handle: [
        ...(requiresAuth ? [buildForwardAuthHandler(dockyardUpstream)] : []),
        {
          handler: "rewrite",
          uri: "/public/feedback.js",
        },
        feedbackProxy,
      ],
      terminal: true,
    });

    subroutes.push({
      match: [{ path: ["/__dockyard/feedback"] }],
      handle: [
        ...(requiresAuth ? [buildForwardAuthHandler(dockyardUpstream)] : []),
        {
          handler: "rewrite",
          uri: "/public/feedback",
        },
        feedbackProxy,
      ],
      terminal: true,
    });
  }

  // 1. Protected paths always require forward_auth (takes precedence over public_paths).
  if (app.access.protected_paths.length > 0) {
    subroutes.push({
      match: [{ path: toCaddyPathMatchers(app.access.protected_paths) }],
      handle: [buildForwardAuthHandler(dockyardUpstream), proxyHandler],
      terminal: true,
    });
  }

  // 2. Public paths bypass forward_auth when default visibility is private/gated.
  if (app.access.default !== "public" && app.access.public_paths.length > 0) {
    subroutes.push({
      match: [{ path: toCaddyPathMatchers(app.access.public_paths) }],
      handle: [proxyHandler],
      terminal: true,
    });
  }

  // 3. Default route behavior based on app.access.default.
  if (app.access.default === "public") {
    subroutes.push({
      handle: [proxyHandler],
      terminal: true,
    });
  } else {
    subroutes.push({
      handle: [buildForwardAuthHandler(dockyardUpstream), proxyHandler],
      terminal: true,
    });
  }

  return {
    match: [{ host: hosts }],
    handle: [
      // Always strip client-supplied identity headers first (anti-spoofing)
      stripIdentityHeadersHandler(),
      securityHeadersHandler(),
      {
        handler: "subroute",
        routes: subroutes,
      },
    ],
    terminal: true,
  };
}

function buildPreviewRoute(
  preview: CaddyPreviewRouteInput,
  domain: string,
  dockyardUpstream: string,
): CaddyRoute {
  const host = getPreviewHostname(preview, domain);

  const upstreamHandlers: Array<Record<string, unknown>> =
    preview.status === "live" && preview.upstreamHost
      ? [buildAppReverseProxyHandler(preview.upstreamHost, preview.port)]
      : [
          {
            handler: "headers",
            request: {
              set: {
                "X-Dockyard-Wake-Original-Uri": ["{http.request.uri}"],
                "X-Dockyard-Wake-Host": ["{http.request.host}"],
              },
            },
          },
          {
            handler: "rewrite",
            uri: `/internal/wake/${preview.deploymentId}`,
          },
          {
            handler: "reverse_proxy",
            upstreams: [{ dial: dockyardUpstream }],
            flush_interval: -1,
          },
        ];

  return {
    match: [{ host: [host] }],
    handle: [
      stripIdentityHeadersHandler(),
      securityHeadersHandler(),
      // Previews are ALWAYS auth-gated (owner-only via forward_auth)
      buildForwardAuthHandler(dockyardUpstream),
      ...upstreamHandlers,
    ],
    terminal: true,
  };
}

function buildPreSetupFallbackRoute(dockyardUpstream: string): CaddyRoute {
  return {
    handle: [
      stripIdentityHeadersHandler(),
      securityHeadersHandler(),
      {
        handler: "reverse_proxy",
        upstreams: [{ dial: dockyardUpstream }],
        flush_interval: -1,
      },
    ],
    terminal: true,
  };
}

export function generateCaddyConfig(input: CaddyConfigInput): CaddyJsonConfig {
  const domain = input.mode === "local" ? "localhost" : input.domain.trim().toLowerCase();
  const dockyardUpstream = input.dockyardUpstream ?? "dockyard:3000";
  const adminSocketPath = input.adminSocketPath ?? "unix//run/caddy/admin.sock";
  const accessLogPath = input.accessLogPath ?? "/var/log/caddy/access.log";

  const routes: CaddyRoute[] = [
    buildHqRoute(domain, dockyardUpstream),
    ...input.apps.map((app) => buildAppRoute(app, domain, dockyardUpstream)),
    ...input.previews.map((preview) => buildPreviewRoute(preview, domain, dockyardUpstream)),
  ];

  if (input.setupComplete === false) {
    routes.push(buildPreSetupFallbackRoute(dockyardUpstream));
  }

  const servers: Record<string, CaddyHttpServer> = {
    dockyard_http: {
      listen: [":8080"],
      automatic_https: {
        disable: true,
      },
      routes,
      logs: {
        default_logger_name: "dockyard_access",
      },
    },
  };

  if (input.mode === "cloudflare" && input.lanDirect) {
    servers.dockyard_lan_https = {
      listen: [":443"],
      routes,
      logs: {
        default_logger_name: "dockyard_access",
      },
    };
  }

  return {
    admin: {
      listen: adminSocketPath,
    },
    logging: {
      logs: {
        dockyard_access: {
          writer: {
            output: "file",
            filename: accessLogPath,
            roll: true,
            roll_size_mb: 10,
            roll_keep: 5,
          },
          encoder: {
            format: "json",
          },
          include: ["http.log.access"],
        },
      },
    },
    apps: {
      http: {
        servers,
      },
    },
  };
}
