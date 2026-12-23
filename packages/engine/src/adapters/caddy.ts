import type { CaddyAdapter, CaddyJsonConfig } from "@dockyard/core";

export interface EngineCaddyAdapter extends CaddyAdapter {
  healthCheck(): Promise<boolean>;
}

export interface UnixSocketCaddyAdapterOptions {
  /**
   * Unix domain socket path for Caddy Admin API.
   * Accepts either "unix//run/caddy/admin.sock" or "/run/caddy/admin.sock".
   * TCP endpoints (such as localhost:2019) are strictly rejected.
   */
  adminSocketPath?: string;
  requestTimeoutMs?: number;
}

export function normalizeCaddyUnixSocketPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    throw new Error("Caddy admin socket path must not be empty");
  }
  if (/^https?:\/\//i.test(trimmed) || /(?:^|\/)[^/]*:\d+$/.test(trimmed)) {
    throw new Error(
      `Caddy admin API must use a Unix domain socket, not a TCP address ("${rawPath}")`,
    );
  }
  const normalized = trimmed.startsWith("unix/") ? trimmed.slice("unix/".length) : trimmed;
  if (!normalized.startsWith("/")) {
    throw new Error(
      `Caddy admin socket path must be an absolute Unix socket path (got "${rawPath}")`,
    );
  }
  return normalized;
}

/**
 * Communicates with Caddy's Admin API strictly over a Unix domain socket
 * (default: `/run/caddy/admin.sock`, zero TCP `:2019`).
 */
export class UnixSocketCaddyAdapter implements EngineCaddyAdapter {
  public readonly socketPath: string;
  private readonly requestTimeoutMs: number;

  constructor(options: UnixSocketCaddyAdapterOptions = {}) {
    this.socketPath = normalizeCaddyUnixSocketPath(
      options.adminSocketPath ?? "unix//run/caddy/admin.sock",
    );
    this.requestTimeoutMs = options.requestTimeoutMs ?? 10_000;
  }

  private async request(
    path: string,
    init: { method: string; body?: string; contentType?: string; timeoutMs?: number },
  ): Promise<Response> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), init.timeoutMs ?? this.requestTimeoutMs);
    try {
      const headers: Record<string, string> = {};
      if (init.contentType) {
        headers["Content-Type"] = init.contentType;
      }
      return await fetch(`http://localhost${path}`, {
        method: init.method,
        headers,
        body: init.body,
        signal: controller.signal,
        unix: this.socketPath,
      });
    } finally {
      clearTimeout(timeout);
    }
  }

  async loadConfig(config: CaddyJsonConfig): Promise<void> {
    const response = await this.request("/load", {
      method: "POST",
      contentType: "application/json",
      body: JSON.stringify(config),
    });

    if (!response.ok) {
      const errorText = (await response.text()).trim();
      throw new Error(
        `Caddy /load failed with HTTP ${response.status}: ${errorText || response.statusText}`,
      );
    }
  }

  async getConfig(): Promise<CaddyJsonConfig> {
    const response = await this.request("/config/", {
      method: "GET",
    });

    if (!response.ok) {
      const errorText = (await response.text()).trim();
      throw new Error(
        `Caddy GET /config/ failed with HTTP ${response.status}: ${errorText || response.statusText}`,
      );
    }

    return (await response.json()) as CaddyJsonConfig;
  }

  async healthCheck(): Promise<boolean> {
    try {
      const response = await this.request("/config/", {
        method: "GET",
        timeoutMs: 3_000,
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  async isHealthy(): Promise<boolean> {
    return this.healthCheck();
  }
}
