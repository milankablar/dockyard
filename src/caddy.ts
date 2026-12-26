import crypto from "node:crypto";
import type { AppRecord, DeployRecord, SystemConfig } from "./types.ts";

export interface CaddySyncInput {
  bind?: string;
  config: SystemConfig;
  apps: AppRecord[];
  previews: DeployRecord[];
  dockyardUpstream: string;
}

export function formatPreviewLabel(slug: string, ref: string): string {
  const clean = ref
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  const base = clean || "preview";
  // DNS labels are max 63 chars; reserve room for "--<slug>" (slug max 40 chars -> >= 21 chars for ref).
  const maxRefLen = Math.max(8, 63 - 2 - slug.length);
  if (base.length <= maxRefLen && ref === base) {
    return `${base}--${slug}`;
  }
  const hash = crypto.createHash("sha256").update(ref).digest("hex").slice(0, 6);
  const trimmed = base.slice(0, Math.max(1, maxRefLen - 7)).replace(/-+$/, "") || "p";
  return `${trimmed}-${hash}--${slug}`;
}

export function formatPreviewHost(slug: string, ref: string, domain: string): string {
  return `${formatPreviewLabel(slug, ref)}.${domain}`;
}

export function buildCaddyfile(input: CaddySyncInput): string {
  const { config, apps, previews, dockyardUpstream } = input;
  const domain = config.domain || "localhost";
  const hqHost = `hq.${domain}`;
  const hqHosts = Array.from(new Set([hqHost, "hq.localhost", "localhost", "127.0.0.1"]));
  const seenHosts = new Set<string>(hqHosts);

  const blocks: string[] = [
    `{
  auto_https off
  ${input.bind ? `default_bind ${input.bind}` : ""}
  admin unix//run/caddy/admin.sock
}`,
    `${hqHosts.map((host) => `http://${host}:8080`).join(", ")} {
  reverse_proxy ${dockyardUpstream} {
    header_up -X-Dockyard-App-Slug
    header_up -X-Dockyard-User-Email
    header_up -X-Dockyard-User-Role
  }
}`,
  ];

  for (const app of apps) {
    if (!app.activeContainer || app.status === "idle") continue;
    const host = `${app.slug}.${domain}`;
    if (seenHosts.has(host)) continue;
    seenHosts.add(host);
    blocks.push(
      renderAppBlock({
        host,
        upstream: `${app.activeContainer}:${app.port}`,
        dockyardUpstream,
        isPublic: app.accessMode === "public",
        publicPaths: app.accessMode === "public" ? [] : (app.publicPaths ?? []),
        feedbackEnabled: app.feedbackEnabled,
        slug: app.slug,
      }),
    );
  }

  for (const preview of previews) {
    if (!preview.containerName || preview.status !== "running") continue;
    const app = apps.find((a) => a.slug === preview.slug);
    if (!app) continue;
    const host = formatPreviewHost(app.slug, preview.ref, domain);
    if (seenHosts.has(host)) continue;
    seenHosts.add(host);
    blocks.push(
      renderAppBlock({
        host,
        upstream: `${preview.containerName}:${preview.runtime?.port ?? app.port}`,
        dockyardUpstream,
        isPublic: false,
        publicPaths: [],
        feedbackEnabled: preview.runtime?.feedbackEnabled ?? app.feedbackEnabled,
        slug: app.slug,
      }),
    );
  }

  return `${blocks.join("\n\n")}\n`;
}

function renderAppBlock(opts: {
  host: string;
  upstream: string;
  dockyardUpstream: string;
  isPublic: boolean;
  publicPaths: string[];
  feedbackEnabled: boolean;
  slug: string;
}): string {
  const robotsHeader = opts.isPublic ? "" : `\n    X-Robots-Tag "noindex, nofollow"`;
  const identityHeaders = `      header_up -Cf-Access-Authenticated-User-Email
      header_up -Cf-Access-Jwt-Assertion
      header_up -X-Dockyard-App-Slug
      header_up Cookie "(^|; *)CF_Authorization=[^;]*" ""`;

  const feedbackRoute = opts.feedbackEnabled
    ? `
  handle /__dockyard/* {
    reverse_proxy ${opts.dockyardUpstream} {
      header_up X-Dockyard-App-Slug ${opts.slug}
    }
  }`
    : "";

  const publicHandles = opts.publicPaths
    .map(
      (p) => `
  handle ${p} {
    reverse_proxy ${opts.upstream} {
      lb_try_duration 5s
      lb_try_interval 250ms
      header_up -X-Dockyard-User-Email
      header_up -X-Dockyard-User-Role
${identityHeaders}
    }
  }`,
    )
    .join("");

  const protectedBody = `  forward_auth ${opts.dockyardUpstream} {
    uri /internal/authorize/${opts.slug}
    copy_headers X-Dockyard-User-Email X-Dockyard-User-Role
  }${feedbackRoute}

  handle {
    reverse_proxy ${opts.upstream} {
      lb_try_duration 5s
      lb_try_interval 250ms
${identityHeaders}
    }
  }`;

  const routing = opts.publicPaths.length
    ? `${publicHandles}

  handle {
    route {
${protectedBody}
    }
  }`
    : protectedBody;

  return `http://${opts.host}:8080 {
  route {
  request_header -X-Dockyard-User-Email
  request_header -X-Dockyard-User-Role
  request_header -X-Dockyard-App-Slug
  header {
    X-Content-Type-Options "nosniff"
    X-Frame-Options "SAMEORIGIN"
    Referrer-Policy "strict-origin-when-cross-origin"${robotsHeader}
  }
${routing}
  }
}`;
}

export class CaddyClient {
  constructor(private readonly adminSocket = "/run/caddy/admin.sock") {}

  async apply(caddyfile: string): Promise<void> {
    const socketPath = this.adminSocket.replace(/^unix:\/\//, "").replace(/^unix\//, "");
    const res = await fetch("http://localhost/load", {
      method: "POST",
      headers: { "Content-Type": "text/caddyfile" },
      body: caddyfile,
      signal: AbortSignal.timeout(10000),
      unix: socketPath,
    } as RequestInit);
    if (res.ok) await res.arrayBuffer();
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Caddy reload failed (${res.status}): ${text}`);
    }
  }
}
