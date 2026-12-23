import type { AgeVault, Logger } from "@dockyard/core";
import type { EngineDockerAdapter } from "../adapters/docker.ts";
import { createNoopLogger } from "./defaults.ts";

export const DEFAULT_CLOUDFLARED_IMAGE = "cloudflare/cloudflared:2026.10.4";
export const DEFAULT_CLOUDFLARED_CONTAINER_NAME = "dockyard-cloudflared";
export const DEFAULT_TUNNEL_NETWORK_NAME = "net-tunnel";
export const CLOUDFLARE_TUNNEL_TOKEN_VAULT_KEY = "cloudflare_tunnel_token";

const QUICK_TUNNEL_URL_REGEX = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;

export interface CloudflaredManagerOptions {
  docker: EngineDockerAdapter;
  vault: AgeVault;
  logger?: Logger;
  image?: string;
  containerName?: string;
  caddyContainerName?: string;
  caddyOriginUrl?: string;
  tunnelNetworkName?: string;
  quickTunnelTimeoutMs?: number;
  pollIntervalMs?: number;
  connectivityCheckFn?: (url: string) => Promise<boolean>;
}

export interface QuickTunnelStartResult {
  containerId: string;
  containerName: string;
  quickTunnelUrl: string;
}

export interface PermanentTunnelSwapResult {
  containerId: string;
  containerName: string;
  connected: boolean;
}

export interface CloudflaredStatus {
  running: boolean;
  mode: "quick" | "permanent" | "stopped";
  containerId: string | null;
  quickTunnelUrl: string | null;
}

/**
 * Extracts a `https://<random>.trycloudflare.com` URL from cloudflared container logs.
 */
export function parseQuickTunnelUrl(logs: string): string | null {
  const match = QUICK_TUNNEL_URL_REGEX.exec(logs);
  return match ? match[0].toLowerCase() : null;
}

/**
 * Manages the sibling `dockyard-cloudflared` container on the isolated 2-container
 * `net-tunnel` network (`dockyard-cloudflared` <-> `dockyard-caddy:8080`):
 * - Minute 0 Quick Tunnel (`*.trycloudflare.com`)
 * - Permanent Tunnel auto-swap reading `system.cloudflare_tunnel_token` via env var
 * - Local Mode (`*.localhost`) teardown/skip
 */
export class CloudflaredManager {
  private readonly docker: EngineDockerAdapter;
  private readonly vault: AgeVault;
  private readonly logger: Logger;
  private readonly image: string;
  private readonly containerName: string;
  private readonly caddyContainerName: string;
  private readonly caddyOriginUrl: string;
  private readonly tunnelNetworkName: string;
  private readonly quickTunnelTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly connectivityCheckFn?: (url: string) => Promise<boolean>;

  private activeQuickTunnelUrl: string | null = null;

  constructor(options: CloudflaredManagerOptions) {
    this.docker = options.docker;
    this.vault = options.vault;
    this.logger = options.logger ?? createNoopLogger();
    this.image = options.image ?? DEFAULT_CLOUDFLARED_IMAGE;
    this.containerName = options.containerName ?? DEFAULT_CLOUDFLARED_CONTAINER_NAME;
    this.caddyContainerName = options.caddyContainerName ?? "dockyard-caddy";
    this.caddyOriginUrl = options.caddyOriginUrl ?? "http://dockyard-caddy:8080";
    this.tunnelNetworkName = options.tunnelNetworkName ?? DEFAULT_TUNNEL_NETWORK_NAME;
    this.quickTunnelTimeoutMs = options.quickTunnelTimeoutMs ?? 20_000;
    this.pollIntervalMs = options.pollIntervalMs ?? 250;
    this.connectivityCheckFn = options.connectivityCheckFn;
  }

  private async ensureImage(): Promise<void> {
    const exists = await this.docker.imageExists(this.image);
    if (!exists) {
      this.logger.info("Pulling cloudflared image", { image: this.image });
      await this.docker.pullImage(this.image);
    }
  }

  private async ensureTunnelNetwork(): Promise<void> {
    await this.docker.ensureNetwork(this.tunnelNetworkName, {
      internal: false,
      labels: { "dockyard.role": "tunnel" },
    });
    const caddy = await this.docker.inspectContainer(this.caddyContainerName);
    if (caddy) {
      await this.docker.attachNetwork(this.tunnelNetworkName, this.caddyContainerName);
    }
  }

  /**
   * Minute 0 Quick Tunnel: boots temporary Quick Tunnel targeting `dockyard-caddy:8080`
   * and parses `https://<random>.trycloudflare.com` from container logs.
   */
  async startQuickTunnel(): Promise<QuickTunnelStartResult> {
    await this.ensureImage();
    await this.ensureTunnelNetwork();
    await this.docker.stopAndRemoveContainer(this.containerName, 5).catch(() => {});

    const created = await this.docker.createAndStartContainer({
      name: this.containerName,
      imageTag: this.image,
      networkName: this.tunnelNetworkName,
      memoryBytes: 128 * 1024 * 1024,
      restartPolicy: "no",
      cmd: ["tunnel", "--no-autoupdate", "--url", this.caddyOriginUrl],
      kind: "system",
      labels: {
        "dockyard.role": "cloudflared",
        "dockyard.tunnel_mode": "quick",
      },
    });

    const deadline = Date.now() + this.quickTunnelTimeoutMs;
    while (Date.now() < deadline) {
      const logs = await this.docker.getContainerLogs(created.containerId, { tail: 200 });
      const parsedUrl = parseQuickTunnelUrl(logs);
      if (parsedUrl) {
        this.activeQuickTunnelUrl = parsedUrl;
        this.logger.info("Quick Tunnel ready", { quickTunnelUrl: parsedUrl });
        return {
          containerId: created.containerId,
          containerName: created.name,
          quickTunnelUrl: parsedUrl,
        };
      }

      const inspected = await this.docker.inspectContainer(created.containerId);
      if (!inspected?.running) {
        throw new Error(
          `Quick Tunnel container "${this.containerName}" exited before publishing trycloudflare URL`,
        );
      }

      await Bun.sleep(this.pollIntervalMs);
    }

    throw new Error(
      `Timed out waiting for Quick Tunnel URL from "${this.containerName}" logs after ${this.quickTunnelTimeoutMs}ms`,
    );
  }

  /**
   * Permanent Tunnel Auto-Swap: reads `system.cloudflare_tunnel_token` from `AgeVault`,
   * replaces `dockyard-cloudflared` with `tunnel --no-autoupdate run`, passing
   * `TUNNEL_TOKEN` strictly via container environment variable (NEVER CLI args!).
   */
  async swapToPermanentTunnel(
    opts: { verifyUrl?: string } = {},
  ): Promise<PermanentTunnelSwapResult> {
    const tunnelToken = await this.vault.getSystemSecret(CLOUDFLARE_TUNNEL_TOKEN_VAULT_KEY);
    if (!tunnelToken?.trim()) {
      throw new Error(
        `Missing system secret "${CLOUDFLARE_TUNNEL_TOKEN_VAULT_KEY}" in AgeVault; cannot start permanent tunnel`,
      );
    }

    await this.ensureImage();
    await this.ensureTunnelNetwork();
    await this.docker.stopAndRemoveContainer(this.containerName, 5).catch(() => {});

    const created = await this.docker.createAndStartContainer({
      name: this.containerName,
      imageTag: this.image,
      networkName: this.tunnelNetworkName,
      env: {
        TUNNEL_TOKEN: tunnelToken.trim(),
      },
      memoryBytes: 128 * 1024 * 1024,
      restartPolicy: "unless-stopped",
      cmd: ["tunnel", "--no-autoupdate", "run"],
      kind: "system",
      labels: {
        "dockyard.role": "cloudflared",
        "dockyard.tunnel_mode": "permanent",
      },
    });

    this.activeQuickTunnelUrl = null;

    let connected = false;
    const inspected = await this.docker.inspectContainer(created.containerId);
    if (inspected?.running) {
      if (opts.verifyUrl && this.connectivityCheckFn) {
        connected = await this.connectivityCheckFn(opts.verifyUrl);
      } else if (opts.verifyUrl) {
        try {
          const res = await fetch(opts.verifyUrl, { method: "GET" });
          connected = res.status < 500;
        } catch {
          connected = false;
        }
      } else {
        connected = true;
      }
    }

    return {
      containerId: created.containerId,
      containerName: created.name,
      connected,
    };
  }

  /**
   * Local Mode (`*.localhost`): stops & removes any running Quick/Permanent Tunnel
   * container and skips starting `dockyard-cloudflared`.
   */
  async ensureLocalMode(): Promise<void> {
    const existing = await this.docker.inspectContainer(this.containerName);
    if (existing) {
      await this.docker.stopAndRemoveContainer(this.containerName, 5);
    }
    this.activeQuickTunnelUrl = null;
  }

  async getStatus(): Promise<CloudflaredStatus> {
    const existing = await this.docker.inspectContainer(this.containerName);
    if (!existing?.running) {
      return {
        running: false,
        mode: "stopped",
        containerId: existing?.id ?? null,
        quickTunnelUrl: null,
      };
    }

    const labelMode = existing.labels["dockyard.tunnel_mode"];
    const mode = labelMode === "quick" ? "quick" : "permanent";
    let quickTunnelUrl = this.activeQuickTunnelUrl;
    if (mode === "quick" && !quickTunnelUrl) {
      const logs = await this.docker.getContainerLogs(existing.id, { tail: 200 }).catch(() => "");
      quickTunnelUrl = parseQuickTunnelUrl(logs);
      this.activeQuickTunnelUrl = quickTunnelUrl;
    }

    return {
      running: true,
      mode,
      containerId: existing.id,
      quickTunnelUrl: mode === "quick" ? quickTunnelUrl : null,
    };
  }
}
