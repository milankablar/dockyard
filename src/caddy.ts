import type { AppRecord, DeployRecord, SystemConfig } from "./types.ts";

export interface CaddySyncInput {
  config: SystemConfig;
  apps: AppRecord[];
  previews: DeployRecord[];
  dockyardUpstream: string;
}

export function buildCaddyfile(input: CaddySyncInput): string {
  const { config, apps, previews, dockyardUpstream } = input;
  const domain = config.domain || "localhost";
  const hqHost = `hq.${domain}`;

  const blocks: string[] = [
    `{
  auto_https off
  admin unix//run/caddy/admin.sock
}`,
    `http://${hqHost}:8080, http://localhost:8080, http://127.0.0.1:8080 {
  reverse_proxy ${dockyardUpstream} {
    header_up -X-Dockyard-User-Email
    header_up -X-Dockyard-User-Role
  }
}`,
  ];

  for (const app of apps) {
    if (!app.activeContainer || app.status !== "running") continue;
    blocks.push(
      renderAppBlock({
        host: `${app.slug}.${domain}`,
        upstream: `${app.activeContainer}:${app.port}`,
        dockyardUpstream,
        isPublic: app.accessMode === "public",
        feedbackEnabled: app.feedbackEnabled,
        slug: app.slug,
      }),
    );
  }

  for (const preview of previews) {
    if (!preview.containerName || preview.status !== "running") continue;
    const app = apps.find((a) => a.slug === preview.slug);
    if (!app) continue;
    const safeRef = preview.ref.replace(/[^a-z0-9-]/gi, "-").toLowerCase();
    blocks.push(
      renderAppBlock({
        host: `${safeRef}--${app.slug}.${domain}`,
        upstream: `${preview.containerName}:${app.port}`,
        dockyardUpstream,
        isPublic: false,
        feedbackEnabled: app.feedbackEnabled,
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
  feedbackEnabled: boolean;
  slug: string;
}): string {
  const robotsHeader = opts.isPublic ? "" : `\n    X-Robots-Tag "noindex, nofollow"`;
  const feedbackRoute = opts.feedbackEnabled
    ? `
  handle /__dockyard/* {
    reverse_proxy ${opts.dockyardUpstream} {
      header_up X-Dockyard-App-Slug ${opts.slug}
    }
  }`
    : "";

  return `http://${opts.host}:8080 {
  header {
    X-Content-Type-Options "nosniff"
    X-Frame-Options "SAMEORIGIN"
    Referrer-Policy "strict-origin-when-cross-origin"${robotsHeader}
  }${feedbackRoute}

  handle {
    reverse_proxy ${opts.upstream} {
      lb_try_duration 5s
      lb_try_interval 250ms
      header_up -X-Dockyard-User-Email
      header_up -X-Dockyard-User-Role
      header_up X-Dockyard-User-Email {http.request.header.Cf-Access-Authenticated-User-Email}
    }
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
      unix: socketPath,
    } as RequestInit);
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Caddy reload failed (${res.status}): ${text}`);
    }
  }
}
