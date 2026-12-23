import { createHash } from "node:crypto";
import { statfsSync } from "node:fs";
import type { Logger } from "@dockyard/core";
import { createNoopLogger } from "../runtime/defaults.ts";

export const DEFAULT_DOCKER_SOCKET_PATH = "/var/run/docker.sock";
export const DEFAULT_BUILD_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes
export const DEFAULT_PIDS_LIMIT = 256;
export const DOCKYARD_MANAGED_LABEL = "dockyard.managed";

export interface DockerDaemonInfo {
  serverVersion: string;
  apiVersion: string;
  os: string;
  arch: string;
  supportsVolumeSubpath: boolean;
}

export interface EnsureNetworkOptions {
  internal?: boolean;
  subnet?: string;
  labels?: Record<string, string>;
}

export interface DockerNetworkInfo {
  id: string;
  name: string;
  subnet: string | null;
  internal: boolean;
}

export interface EngineBuildImageOptions {
  contextDir: string;
  dockerfile?: string;
  tag: string;
  /**
   * Commit SHA passed as the ONLY permitted `--build-arg SOURCE_COMMIT=<sha>`.
   * Arbitrary build args are intentionally disallowed to prevent baking secrets into image layers.
   */
  sourceCommit: string;
  memoryLimitBytes?: number;
  timeoutMs?: number;
  onLog?: (line: string) => void;
}

export interface EngineBuildImageResult {
  imageId: string;
  digest: string | null;
  tag: string;
  logs: string;
}

export interface ImageUserInfo {
  raw: string;
  uid: number | null;
  gid: number | null;
  isRoot: boolean;
}

export type ContainerMountSpec =
  | {
      type: "volume";
      volumeName: string;
      subpath?: string;
      target: string;
      readOnly?: boolean;
    }
  | {
      type: "bind";
      hostPath: string;
      target: string;
      readOnly?: boolean;
    }
  | {
      type: "tmpfs";
      target: string;
      mode?: number;
      sizeBytes?: number;
    };

export interface ContainerPortBinding {
  containerPort: number;
  hostPort: number;
  hostIp?: string;
  protocol?: "tcp" | "udp";
}

export type ContainerRestartPolicy = "no" | "unless-stopped" | "on-failure" | "always";

export interface CreateContainerOptions {
  name: string;
  imageTag: string;
  networkName: string;
  extraNetworks?: string[];
  env?: Record<string, string>;
  memoryBytes: number;
  pidsLimit?: number;
  restartPolicy?: ContainerRestartPolicy;
  user?: string;
  cmd?: string[];
  entrypoint?: string[];
  workingDir?: string;
  mounts?: ContainerMountSpec[];
  portBindings?: ContainerPortBinding[];
  labels?: Record<string, string>;
  appSlug?: string;
  kind?: "prod" | "preview" | "system" | "pentest" | "ephemeral";
  commitSha?: string;
  deploymentId?: string;
}

export interface RunEphemeralContainerOptions
  extends Omit<CreateContainerOptions, "restartPolicy"> {
  timeoutMs?: number;
}

export interface EphemeralContainerResult {
  exitCode: number;
  logs: string;
  timedOut: boolean;
}

export interface DockerContainerEvent {
  action: "start" | "die";
  containerId: string;
  containerName: string;
  image: string;
  labels: Record<string, string>;
  time: number;
}

export interface DockerEventSubscription {
  close(): void;
}

export interface ManagedContainerInfo {
  id: string;
  name: string;
  image: string;
  state: string;
  status: string;
  labels: Record<string, string>;
  networks: string[];
}

export interface DockerContainerInspection {
  id: string;
  name: string;
  image: string;
  running: boolean;
  status: string;
  exitCode: number | null;
  oomKilled: boolean;
  ipAddress: string | null;
  ipAddressesByNetwork: Record<string, string>;
  networks: string[];
  env: Record<string, string>;
  mounts: ContainerMountSpec[];
  labels: Record<string, string>;
  memoryBytes: number;
  restartPolicy: ContainerRestartPolicy;
  cmd: string[];
  entrypoint: string[];
  user: string;
}

export interface DockerImageInfo {
  id: string;
  repoTags: string[];
  sizeBytes: number;
  createdAt: number;
}

export interface DockerDiskUsage {
  imagesBytes: number;
  containersBytes: number;
  volumesBytes: number;
  buildCacheBytes: number;
  totalDockerBytes: number;
  totalDiskBytes: number;
  freeDiskBytes: number;
  usedPercent: number;
}

export interface ContainerExecResult {
  exitCode: number;
  output: string;
  timedOut: boolean;
}

export interface EngineDockerAdapter {
  inspectDaemon(): Promise<DockerDaemonInfo>;
  ensureNetwork(name: string, opts?: EnsureNetworkOptions): Promise<DockerNetworkInfo>;
  removeNetwork(name: string): Promise<void>;
  attachNetwork(networkName: string, containerIdOrName: string): Promise<void>;
  detachNetwork(networkName: string, containerIdOrName: string, force?: boolean): Promise<void>;
  buildImage(opts: EngineBuildImageOptions): Promise<EngineBuildImageResult>;
  inspectImageUser(imageTag: string): Promise<ImageUserInfo>;
  createAndStartContainer(
    opts: CreateContainerOptions,
  ): Promise<{ containerId: string; name: string }>;
  runEphemeralContainer(opts: RunEphemeralContainerOptions): Promise<EphemeralContainerResult>;
  execInContainer(
    containerIdOrName: string,
    cmd: string[],
    opts?: { timeoutMs?: number; maxOutputBytes?: number },
  ): Promise<ContainerExecResult>;
  watchEvents(
    onEvent: (event: DockerContainerEvent) => void | Promise<void>,
  ): DockerEventSubscription;
  getContainerLogs(
    containerIdOrName: string,
    opts?: { tail?: number; since?: number },
  ): Promise<string>;
  inspectContainer(containerIdOrName: string): Promise<DockerContainerInspection | null>;
  startContainer(containerIdOrName: string): Promise<void>;
  stopContainer(containerIdOrName: string, timeoutSeconds?: number): Promise<void>;
  removeContainer(containerIdOrName: string, force?: boolean): Promise<void>;
  stopAndRemoveContainer(containerIdOrName: string, timeoutSeconds?: number): Promise<void>;
  listManagedContainers(filters?: {
    appSlug?: string;
    kind?: string;
    all?: boolean;
  }): Promise<ManagedContainerInfo[]>;
  imageExists(imageTag: string): Promise<boolean>;
  tagImage(sourceTag: string, targetRepo: string, targetTag: string): Promise<void>;
  pullImage(imageRef: string): Promise<{ imageId: string }>;
  removeImage(imageTagOrId: string, force?: boolean): Promise<void>;
  listImages(referencePrefix?: string): Promise<DockerImageInfo[]>;
  pruneBuildCache(opts?: { keepStorageBytes?: number }): Promise<{ reclaimedBytes: number }>;
  getDiskUsage(): Promise<DockerDiskUsage>;
}

// --- Pure Helpers (exported for unit testing) ---

export interface Ipv4Range {
  start: number;
  end: number;
}

export function parseIpv4Cidr(cidr: string): Ipv4Range | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(cidr.trim());
  if (!match) {
    return null;
  }
  const octets = [match[1], match[2], match[3], match[4]].map((part) => Number(part));
  const prefixLen = Number(match[5]);
  if (
    octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255) ||
    !Number.isInteger(prefixLen) ||
    prefixLen < 0 ||
    prefixLen > 32
  ) {
    return null;
  }

  const o0 = octets[0] ?? 0;
  const o1 = octets[1] ?? 0;
  const o2 = octets[2] ?? 0;
  const o3 = octets[3] ?? 0;
  const ip = ((o0 << 24) | (o1 << 16) | (o2 << 8) | o3) >>> 0;
  const hostBits = 32 - prefixLen;
  const mask = prefixLen === 0 ? 0 : (0xffffffff << hostBits) >>> 0;
  const start = (ip & mask) >>> 0;
  const size = hostBits === 32 ? 0xffffffff : (1 << hostBits) - 1;
  const end = (start + size) >>> 0;
  return { start, end };
}

export function cidrsOverlap(a: Ipv4Range, b: Ipv4Range): boolean {
  return a.start <= b.end && b.start <= a.end;
}

function uint32ToIpv4(value: number): string {
  return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff].join(
    ".",
  );
}

/**
 * Deterministically allocates a non-overlapping `/28` CIDR block from
 * `172.28.0.0/16` (falling back to `172.29.0.0/16` and `172.30.0.0/16`),
 * avoiding every subnet already in use on the Docker host.
 */
export function allocateNonOverlappingSlash28(
  networkName: string,
  existingSubnets: readonly string[],
): string {
  const usedRanges: Ipv4Range[] = [];
  for (const subnet of existingSubnets) {
    const parsed = parseIpv4Cidr(subnet);
    if (parsed) {
      usedRanges.push(parsed);
    }
  }

  const digest = createHash("sha256").update(networkName).digest();
  const seed = (((digest[0] ?? 0) << 8) | (digest[1] ?? 0)) % 4096;
  const baseBlocks = [(172 << 24) | (28 << 16), (172 << 24) | (29 << 16), (172 << 24) | (30 << 16)];

  for (const base of baseBlocks) {
    const baseUnsigned = base >>> 0;
    for (let offset = 0; offset < 4096; offset++) {
      const slot = (seed + offset) % 4096;
      const start = (baseUnsigned + slot * 16) >>> 0;
      const candidate: Ipv4Range = { start, end: (start + 15) >>> 0 };
      const overlaps = usedRanges.some((existing) => cidrsOverlap(candidate, existing));
      if (!overlaps) {
        return `${uint32ToIpv4(start)}/28`;
      }
    }
  }

  throw new Error(
    `Exhausted available /28 bridge subnets while allocating network "${networkName}"`,
  );
}

export function parseDockerImageUser(rawUser: string | undefined): ImageUserInfo {
  const raw = (rawUser ?? "").trim();
  if (raw.length === 0) {
    return { raw: "", uid: 0, gid: 0, isRoot: true };
  }

  const parts = raw.split(":");
  const userPart = (parts[0] ?? "").trim();
  const groupPart = (parts[1] ?? "").trim();

  const uid = /^\d+$/.test(userPart) ? Number.parseInt(userPart, 10) : null;
  const gid =
    groupPart.length > 0 && /^\d+$/.test(groupPart) ? Number.parseInt(groupPart, 10) : uid;

  const isRoot =
    userPart === "root" || userPart === "0" || (uid === 0 && (gid === 0 || gid === null));

  return { raw, uid, gid, isRoot };
}

/**
 * Demultiplexes Docker's non-TTY 8-byte multiplexed log stream format.
 * Falls back cleanly to UTF-8 text if input is already raw/TTY output.
 */
export function demuxDockerLogs(bytes: Uint8Array): string {
  if (bytes.length === 0) {
    return "";
  }

  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let offset = 0;
  let validFrames = 0;

  while (offset + 8 <= bytes.length) {
    const streamType = bytes[offset];
    const b1 = bytes[offset + 1];
    const b2 = bytes[offset + 2];
    const b3 = bytes[offset + 3];
    if (
      (streamType !== 0 && streamType !== 1 && streamType !== 2) ||
      b1 !== 0 ||
      b2 !== 0 ||
      b3 !== 0
    ) {
      if (validFrames === 0) {
        return decoder.decode(bytes);
      }
      chunks.push(decoder.decode(bytes.subarray(offset)));
      return chunks.join("");
    }

    const view = new DataView(bytes.buffer, bytes.byteOffset + offset, 8);
    const frameSize = view.getUint32(4, false);
    const frameStart = offset + 8;
    const frameEnd = frameStart + frameSize;
    if (frameEnd > bytes.length) {
      if (validFrames === 0) {
        return decoder.decode(bytes);
      }
      chunks.push(decoder.decode(bytes.subarray(frameStart)));
      return chunks.join("");
    }

    chunks.push(decoder.decode(bytes.subarray(frameStart, frameEnd)));
    offset = frameEnd;
    validFrames += 1;
  }

  if (validFrames === 0) {
    return decoder.decode(bytes);
  }
  return chunks.join("");
}

function parseDockerMajorVersion(version: string): number {
  const match = /^(\d+)/.exec(version.trim());
  if (!match?.[1]) {
    return 0;
  }
  return Number.parseInt(match[1], 10);
}

function normalizeContainerName(name: string): string {
  return name.startsWith("/") ? name.slice(1) : name;
}

function parseEnvArray(envList: readonly string[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!envList) {
    return out;
  }
  for (const entry of envList) {
    const eqIndex = entry.indexOf("=");
    if (eqIndex > 0) {
      const key = entry.slice(0, eqIndex);
      const value = entry.slice(eqIndex + 1);
      out[key] = value;
    }
  }
  return out;
}

function normalizeRestartPolicy(name: string | undefined): ContainerRestartPolicy {
  switch (name) {
    case "unless-stopped":
    case "on-failure":
    case "always":
    case "no":
      return name;
    default:
      return "no";
  }
}

export interface UnixSocketDockerAdapterOptions {
  socketPath?: string;
  diskUsagePath?: string;
  logger?: Logger;
}

interface RawDockerVersionResponse {
  Version?: string;
  ApiVersion?: string;
  Os?: string;
  Arch?: string;
}

interface RawDockerNetwork {
  Id?: string;
  Name?: string;
  Internal?: boolean;
  IPAM?: {
    Config?: Array<{ Subnet?: string }>;
  };
}

interface RawDockerImageInspect {
  Id?: string;
  RepoDigests?: string[];
  Config?: {
    User?: string;
  };
}

interface RawDockerContainerInspect {
  Id?: string;
  Name?: string;
  Image?: string;
  Config?: {
    Image?: string;
    Env?: string[];
    Cmd?: string[] | null;
    Entrypoint?: string[] | null;
    User?: string;
    Labels?: Record<string, string> | null;
  };
  State?: {
    Running?: boolean;
    Status?: string;
    ExitCode?: number;
    OOMKilled?: boolean;
  };
  HostConfig?: {
    Memory?: number;
    RestartPolicy?: { Name?: string };
    Mounts?: Array<{
      Type?: string;
      Source?: string;
      Target?: string;
      ReadOnly?: boolean;
      VolumeOptions?: { Subpath?: string };
    }>;
  };
  Mounts?: Array<{
    Type?: string;
    Name?: string;
    Source?: string;
    Destination?: string;
    RW?: boolean;
  }>;
  NetworkSettings?: {
    Networks?: Record<string, { IPAddress?: string }>;
  };
}

interface RawDockerContainerListItem {
  Id?: string;
  Names?: string[];
  Image?: string;
  State?: string;
  Status?: string;
  Labels?: Record<string, string>;
  NetworkSettings?: {
    Networks?: Record<string, unknown>;
  };
}

interface RawDockerImageListItem {
  Id?: string;
  RepoTags?: string[] | null;
  Size?: number;
  Created?: number;
}

interface RawDockerSystemDf {
  Images?: Array<{ Size?: number }>;
  Containers?: Array<{ SizeRw?: number }>;
  Volumes?: Array<{ UsageData?: { Size?: number } }>;
  BuildCache?: Array<{ Size?: number }>;
}

/**
 * Direct Docker Engine API client over Bun's native Unix-socket `fetch({ unix })`.
 * Zero third-party Dockerode dependency; works on Linux, macOS, and Windows WSL2.
 */
export class UnixSocketDockerAdapter implements EngineDockerAdapter {
  public readonly socketPath: string;
  private readonly diskUsagePath: string;
  private readonly logger: Logger;

  constructor(options: UnixSocketDockerAdapterOptions = {}) {
    this.socketPath = options.socketPath ?? DEFAULT_DOCKER_SOCKET_PATH;
    this.diskUsagePath = options.diskUsagePath ?? "/";
    this.logger = options.logger ?? createNoopLogger();
  }

  private async apiRequest(
    path: string,
    init: {
      method?: string;
      body?: string;
      contentType?: string;
      signal?: AbortSignal;
    } = {},
  ): Promise<Response> {
    const headers: Record<string, string> = {};
    if (init.contentType) {
      headers["Content-Type"] = init.contentType;
    }
    return fetch(`http://localhost${path}`, {
      method: init.method ?? "GET",
      headers,
      body: init.body,
      signal: init.signal,
      unix: this.socketPath,
    });
  }

  private async readErrorMessage(response: Response): Promise<string> {
    const text = (await response.text()).trim();
    if (!text) {
      return response.statusText || `HTTP ${response.status}`;
    }
    try {
      const parsed = JSON.parse(text) as { message?: string };
      if (typeof parsed.message === "string" && parsed.message.length > 0) {
        return parsed.message;
      }
    } catch {
      // Plain text error body
    }
    return text;
  }

  async inspectDaemon(): Promise<DockerDaemonInfo> {
    const response = await this.apiRequest("/version");
    if (!response.ok) {
      throw new Error(
        `Docker /version failed (${response.status}): ${await this.readErrorMessage(response)}`,
      );
    }
    const data = (await response.json()) as RawDockerVersionResponse;
    const serverVersion = data.Version ?? "0.0.0";
    const major = parseDockerMajorVersion(serverVersion);

    return {
      serverVersion,
      apiVersion: data.ApiVersion ?? "unknown",
      os: data.Os ?? "unknown",
      arch: data.Arch ?? "unknown",
      supportsVolumeSubpath: major >= 26,
    };
  }

  private async inspectNetworkRaw(name: string): Promise<RawDockerNetwork | null> {
    const response = await this.apiRequest(`/networks/${encodeURIComponent(name)}`);
    if (response.status === 404) {
      return null;
    }
    if (!response.ok) {
      throw new Error(
        `Docker inspect network "${name}" failed (${response.status}): ${await this.readErrorMessage(response)}`,
      );
    }
    return (await response.json()) as RawDockerNetwork;
  }

  async ensureNetwork(name: string, opts: EnsureNetworkOptions = {}): Promise<DockerNetworkInfo> {
    const existing = await this.inspectNetworkRaw(name);
    if (existing?.Id) {
      return {
        id: existing.Id,
        name: existing.Name ?? name,
        subnet: existing.IPAM?.Config?.[0]?.Subnet ?? null,
        internal: Boolean(existing.Internal),
      };
    }

    let subnet = opts.subnet;
    if (!subnet) {
      const listRes = await this.apiRequest("/networks");
      if (!listRes.ok) {
        throw new Error(
          `Docker list networks failed (${listRes.status}): ${await this.readErrorMessage(listRes)}`,
        );
      }
      const networks = (await listRes.json()) as RawDockerNetwork[];
      const existingSubnets: string[] = [];
      for (const net of networks) {
        for (const cfg of net.IPAM?.Config ?? []) {
          if (cfg.Subnet) {
            existingSubnets.push(cfg.Subnet);
          }
        }
      }
      subnet = allocateNonOverlappingSlash28(name, existingSubnets);
    }

    const createRes = await this.apiRequest("/networks/create", {
      method: "POST",
      contentType: "application/json",
      body: JSON.stringify({
        Name: name,
        Driver: "bridge",
        Internal: opts.internal ?? false,
        CheckDuplicate: true,
        IPAM: {
          Driver: "default",
          Config: [{ Subnet: subnet }],
        },
        Labels: {
          [DOCKYARD_MANAGED_LABEL]: "true",
          ...opts.labels,
        },
      }),
    });

    if (createRes.status === 409) {
      const raced = await this.inspectNetworkRaw(name);
      if (raced?.Id) {
        return {
          id: raced.Id,
          name: raced.Name ?? name,
          subnet: raced.IPAM?.Config?.[0]?.Subnet ?? subnet,
          internal: Boolean(raced.Internal),
        };
      }
    }

    if (!createRes.ok) {
      throw new Error(
        `Docker create network "${name}" failed (${createRes.status}): ${await this.readErrorMessage(createRes)}`,
      );
    }

    const created = (await createRes.json()) as { Id?: string };
    return {
      id: created.Id ?? "",
      name,
      subnet,
      internal: opts.internal ?? false,
    };
  }

  async removeNetwork(name: string): Promise<void> {
    const response = await this.apiRequest(`/networks/${encodeURIComponent(name)}`, {
      method: "DELETE",
    });
    if (response.status === 404) {
      return;
    }
    if (!response.ok) {
      throw new Error(
        `Docker remove network "${name}" failed (${response.status}): ${await this.readErrorMessage(response)}`,
      );
    }
  }

  async attachNetwork(networkName: string, containerIdOrName: string): Promise<void> {
    const response = await this.apiRequest(`/networks/${encodeURIComponent(networkName)}/connect`, {
      method: "POST",
      contentType: "application/json",
      body: JSON.stringify({ Container: containerIdOrName }),
    });

    if (response.ok) {
      return;
    }

    const msg = await this.readErrorMessage(response);
    if (/already exists in network|already connected/i.test(msg)) {
      return;
    }

    throw new Error(
      `Docker attach "${containerIdOrName}" to network "${networkName}" failed (${response.status}): ${msg}`,
    );
  }

  async detachNetwork(
    networkName: string,
    containerIdOrName: string,
    force = false,
  ): Promise<void> {
    const response = await this.apiRequest(
      `/networks/${encodeURIComponent(networkName)}/disconnect`,
      {
        method: "POST",
        contentType: "application/json",
        body: JSON.stringify({ Container: containerIdOrName, Force: force }),
      },
    );

    if (response.ok || response.status === 404) {
      return;
    }

    const msg = await this.readErrorMessage(response);
    if (/is not connected|no such network|no such container/i.test(msg)) {
      return;
    }

    throw new Error(
      `Docker detach "${containerIdOrName}" from network "${networkName}" failed (${response.status}): ${msg}`,
    );
  }

  async buildImage(opts: EngineBuildImageOptions): Promise<EngineBuildImageResult> {
    const sourceCommit = opts.sourceCommit.trim();
    if (!/^[a-zA-Z0-9._-]{1,128}$/.test(sourceCommit)) {
      throw new Error(`Invalid sourceCommit "${opts.sourceCommit}" for docker build`);
    }

    const args: string[] = [
      "build",
      "--progress=plain",
      "--tag",
      opts.tag,
      "--build-arg",
      `SOURCE_COMMIT=${sourceCommit}`,
    ];

    if (opts.dockerfile) {
      args.push("--file", opts.dockerfile);
    }

    if (typeof opts.memoryLimitBytes === "number" && opts.memoryLimitBytes > 0) {
      args.push("--memory", String(Math.floor(opts.memoryLimitBytes)));
    }

    args.push(opts.contextDir);

    const timeoutMs = opts.timeoutMs ?? DEFAULT_BUILD_TIMEOUT_MS;
    const proc = Bun.spawn(["docker", ...args], {
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        DOCKER_BUILDKIT: "1",
        DOCKER_HOST: `unix://${this.socketPath}`,
      },
    });

    const logLines: string[] = [];
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill("SIGKILL");
    }, timeoutMs);

    const consumeStream = async (stream: ReadableStream<Uint8Array> | null): Promise<void> => {
      if (!stream) {
        return;
      }
      const reader = stream.getReader();
      const decoder = new TextDecoder();
      let remainder = "";
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          remainder += decoder.decode(value, { stream: true });
          const parts = remainder.split(/\r?\n/);
          remainder = parts.pop() ?? "";
          for (const line of parts) {
            logLines.push(line);
            opts.onLog?.(line);
          }
        }
        remainder += decoder.decode();
        if (remainder.length > 0) {
          logLines.push(remainder);
          opts.onLog?.(remainder);
        }
      } finally {
        reader.releaseLock();
      }
    };

    try {
      await Promise.all([consumeStream(proc.stdout), consumeStream(proc.stderr)]);
      const exitCode = await proc.exited;
      const logs = logLines.join("\n");

      if (timedOut) {
        const err = new Error(`Docker build timed out after ${timeoutMs}ms`);
        throw Object.assign(err, { exitCode: 124, logs });
      }

      if (exitCode !== 0) {
        const err = new Error(`Docker build failed with exit code ${exitCode}`);
        throw Object.assign(err, { exitCode, logs });
      }

      const inspectRes = await this.apiRequest(`/images/${encodeURIComponent(opts.tag)}/json`);
      if (!inspectRes.ok) {
        throw new Error(
          `Built image "${opts.tag}" could not be inspected (${inspectRes.status}): ${await this.readErrorMessage(inspectRes)}`,
        );
      }

      const inspected = (await inspectRes.json()) as RawDockerImageInspect;
      return {
        imageId: inspected.Id ?? "",
        digest: inspected.RepoDigests?.[0] ?? null,
        tag: opts.tag,
        logs,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async inspectImageUser(imageTag: string): Promise<ImageUserInfo> {
    const response = await this.apiRequest(`/images/${encodeURIComponent(imageTag)}/json`);
    if (!response.ok) {
      throw new Error(
        `Docker inspect image "${imageTag}" failed (${response.status}): ${await this.readErrorMessage(response)}`,
      );
    }
    const data = (await response.json()) as RawDockerImageInspect;
    return parseDockerImageUser(data.Config?.User);
  }

  private buildCreatePayload(opts: CreateContainerOptions): Record<string, unknown> {
    const envArray: string[] = [];
    for (const [key, value] of Object.entries(opts.env ?? {})) {
      envArray.push(`${key}=${value}`);
    }

    const labels: Record<string, string> = {
      ...opts.labels,
      [DOCKYARD_MANAGED_LABEL]: "true",
    };
    if (opts.appSlug) {
      labels["dockyard.app"] = opts.appSlug;
    }
    if (opts.kind) {
      labels["dockyard.kind"] = opts.kind;
    }
    if (opts.commitSha) {
      labels["dockyard.sha"] = opts.commitSha;
    }
    if (opts.deploymentId) {
      labels["dockyard.deployment"] = opts.deploymentId;
    }

    const mounts = (opts.mounts ?? []).map((mount) => {
      if (mount.type === "volume") {
        const volumeMount: Record<string, unknown> = {
          Type: "volume",
          Source: mount.volumeName,
          Target: mount.target,
          ReadOnly: mount.readOnly ?? false,
        };
        if (mount.subpath) {
          volumeMount.VolumeOptions = { Subpath: mount.subpath };
        }
        return volumeMount;
      }
      if (mount.type === "tmpfs") {
        const tmpfsMount: Record<string, unknown> = {
          Type: "tmpfs",
          Target: mount.target,
          ReadOnly: false,
        };
        const tmpfsOptions: Record<string, unknown> = {};
        if (typeof mount.mode === "number") {
          tmpfsOptions.Mode = mount.mode;
        }
        if (typeof mount.sizeBytes === "number") {
          tmpfsOptions.SizeBytes = mount.sizeBytes;
        }
        if (Object.keys(tmpfsOptions).length > 0) {
          tmpfsMount.TmpfsOptions = tmpfsOptions;
        }
        return tmpfsMount;
      }
      return {
        Type: "bind",
        Source: mount.hostPath,
        Target: mount.target,
        ReadOnly: mount.readOnly ?? false,
      };
    });

    const exposedPorts: Record<string, Record<string, never>> = {};
    const portBindings: Record<string, Array<{ HostIp: string; HostPort: string }>> = {};
    for (const binding of opts.portBindings ?? []) {
      const key = `${binding.containerPort}/${binding.protocol ?? "tcp"}`;
      exposedPorts[key] = {};
      const list = portBindings[key] ?? [];
      list.push({
        HostIp: binding.hostIp ?? "127.0.0.1",
        HostPort: String(binding.hostPort),
      });
      portBindings[key] = list;
    }

    const restartPolicyName = opts.restartPolicy ?? "unless-stopped";
    const hostConfig: Record<string, unknown> = {
      // Hardened security guardrails ALWAYS applied to every container created by Dockyard
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges:true"],
      PidsLimit: opts.pidsLimit ?? DEFAULT_PIDS_LIMIT,
      LogConfig: {
        Type: "json-file",
        Config: {
          "max-size": "10m",
          "max-file": "3",
        },
      },
      Memory: opts.memoryBytes,
      RestartPolicy: {
        Name: restartPolicyName,
      },
      NetworkMode: opts.networkName,
      Mounts: mounts,
    };

    if (Object.keys(portBindings).length > 0) {
      hostConfig.PortBindings = portBindings;
    }

    const payload: Record<string, unknown> = {
      Image: opts.imageTag,
      Env: envArray,
      Labels: labels,
      HostConfig: hostConfig,
      NetworkingConfig: {
        EndpointsConfig: {
          [opts.networkName]: {},
        },
      },
    };

    if (Object.keys(exposedPorts).length > 0) {
      payload.ExposedPorts = exposedPorts;
    }
    if (opts.user) {
      payload.User = opts.user;
    }
    if (opts.cmd && opts.cmd.length > 0) {
      payload.Cmd = opts.cmd;
    }
    if (opts.entrypoint && opts.entrypoint.length > 0) {
      payload.Entrypoint = opts.entrypoint;
    }
    if (opts.workingDir) {
      payload.WorkingDir = opts.workingDir;
    }

    return payload;
  }

  async createAndStartContainer(
    opts: CreateContainerOptions,
  ): Promise<{ containerId: string; name: string }> {
    const payload = this.buildCreatePayload(opts);
    const createRes = await this.apiRequest(
      `/containers/create?name=${encodeURIComponent(opts.name)}`,
      {
        method: "POST",
        contentType: "application/json",
        body: JSON.stringify(payload),
      },
    );

    if (!createRes.ok) {
      throw new Error(
        `Docker create container "${opts.name}" failed (${createRes.status}): ${await this.readErrorMessage(createRes)}`,
      );
    }

    const created = (await createRes.json()) as { Id?: string };
    const containerId = created.Id ?? "";
    if (!containerId) {
      throw new Error(`Docker create container "${opts.name}" returned an empty container ID`);
    }

    try {
      for (const extraNet of opts.extraNetworks ?? []) {
        if (extraNet !== opts.networkName) {
          await this.attachNetwork(extraNet, containerId);
        }
      }
      await this.startContainer(containerId);
    } catch (error) {
      // Ensure we never leak an unstarted created container on error
      await this.removeContainer(containerId, true).catch(() => {});
      throw error;
    }

    return { containerId, name: opts.name };
  }

  async runEphemeralContainer(
    opts: RunEphemeralContainerOptions,
  ): Promise<EphemeralContainerResult> {
    const { containerId } = await this.createAndStartContainer({
      ...opts,
      kind: opts.kind ?? "ephemeral",
      restartPolicy: "no",
    });

    const timeoutMs = opts.timeoutMs ?? 60_000;
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    try {
      let exitCode = 1;
      try {
        const waitRes = await this.apiRequest(
          `/containers/${encodeURIComponent(containerId)}/wait`,
          {
            method: "POST",
            signal: controller.signal,
          },
        );
        if (waitRes.ok) {
          const waitData = (await waitRes.json()) as { StatusCode?: number };
          exitCode = typeof waitData.StatusCode === "number" ? waitData.StatusCode : 1;
        }
      } catch (error) {
        if (timedOut) {
          await this.stopContainer(containerId, 2).catch(() => {});
          exitCode = 124;
        } else {
          throw error;
        }
      }

      const logs = await this.getContainerLogs(containerId).catch(() => "");
      return { exitCode, logs, timedOut };
    } finally {
      clearTimeout(timer);
      await this.removeContainer(containerId, true).catch(() => {});
    }
  }

  async execInContainer(
    containerIdOrName: string,
    cmd: string[],
    opts: { timeoutMs?: number; maxOutputBytes?: number } = {},
  ): Promise<ContainerExecResult> {
    const createRes = await this.apiRequest(
      `/containers/${encodeURIComponent(containerIdOrName)}/exec`,
      {
        method: "POST",
        contentType: "application/json",
        body: JSON.stringify({
          AttachStdout: true,
          AttachStderr: true,
          Tty: false,
          Cmd: cmd,
        }),
      },
    );
    if (!createRes.ok) {
      throw new Error(
        `Docker exec create in "${containerIdOrName}" failed (${createRes.status}): ${await this.readErrorMessage(createRes)}`,
      );
    }
    const created = (await createRes.json()) as { Id?: string };
    const execId = created.Id;
    if (!execId) {
      throw new Error(`Docker exec create in "${containerIdOrName}" returned empty exec ID`);
    }

    const timeoutMs = opts.timeoutMs ?? 20_000;
    const maxOutputBytes = opts.maxOutputBytes ?? 16_384;
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    try {
      const startRes = await this.apiRequest(`/exec/${encodeURIComponent(execId)}/start`, {
        method: "POST",
        contentType: "application/json",
        body: JSON.stringify({ Detach: false, Tty: false }),
        signal: controller.signal,
      });

      if (!startRes.ok) {
        throw new Error(
          `Docker exec start "${execId}" failed (${startRes.status}): ${await this.readErrorMessage(startRes)}`,
        );
      }

      const rawBytes = new Uint8Array(await startRes.arrayBuffer());
      let output = demuxDockerLogs(rawBytes);
      if (output.length > maxOutputBytes) {
        output = `${output.slice(0, maxOutputBytes)}\n...[truncated]`;
      }

      const inspectRes = await this.apiRequest(`/exec/${encodeURIComponent(execId)}/json`);
      let exitCode = 0;
      if (inspectRes.ok) {
        const inspectData = (await inspectRes.json()) as { ExitCode?: number | null };
        exitCode = typeof inspectData.ExitCode === "number" ? inspectData.ExitCode : 0;
      }

      return { exitCode, output, timedOut: false };
    } catch (error) {
      if (timedOut) {
        return {
          exitCode: 124,
          output: `Command timed out after ${timeoutMs}ms`,
          timedOut: true,
        };
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  watchEvents(
    onEvent: (event: DockerContainerEvent) => void | Promise<void>,
  ): DockerEventSubscription {
    let closed = false;
    let activeController: AbortController | null = null;

    const filters = encodeURIComponent(
      JSON.stringify({
        type: ["container"],
        event: ["start", "die"],
      }),
    );

    const runLoop = async (): Promise<void> => {
      let backoffMs = 500;
      while (!closed) {
        activeController = new AbortController();
        try {
          const response = await this.apiRequest(`/events?filters=${filters}`, {
            method: "GET",
            signal: activeController.signal,
          });
          if (!response.ok || !response.body) {
            throw new Error(`Docker /events returned HTTP ${response.status}`);
          }

          backoffMs = 500;
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";

          while (!closed) {
            const { done, value } = await reader.read();
            if (done) {
              break;
            }
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split("\n");
            buffer = lines.pop() ?? "";
            for (const rawLine of lines) {
              const trimmed = rawLine.trim();
              if (!trimmed) {
                continue;
              }
              try {
                const parsed = JSON.parse(trimmed) as {
                  Action?: string;
                  time?: number;
                  Actor?: {
                    ID?: string;
                    Attributes?: Record<string, string>;
                  };
                };
                if (parsed.Action !== "start" && parsed.Action !== "die") {
                  continue;
                }
                const attrs = parsed.Actor?.Attributes ?? {};
                const containerName = normalizeContainerName(attrs.name ?? "");
                const image = attrs.image ?? "";
                const event: DockerContainerEvent = {
                  action: parsed.Action,
                  containerId: parsed.Actor?.ID ?? "",
                  containerName,
                  image,
                  labels: attrs,
                  time: parsed.time ?? Math.floor(Date.now() / 1000),
                };
                await Promise.resolve(onEvent(event));
              } catch (err) {
                this.logger.warn("Failed to parse Docker event line", {
                  error: err instanceof Error ? err.message : String(err),
                });
              }
            }
          }
          reader.releaseLock();
        } catch (error) {
          if (closed) {
            break;
          }
          this.logger.warn("Docker event stream interrupted, reconnecting", {
            error: error instanceof Error ? error.message : String(error),
            backoffMs,
          });
          await Bun.sleep(backoffMs);
          backoffMs = Math.min(backoffMs * 2, 10_000);
        }
      }
    };

    void runLoop();

    return {
      close: () => {
        closed = true;
        activeController?.abort();
      },
    };
  }

  async getContainerLogs(
    containerIdOrName: string,
    opts: { tail?: number; since?: number } = {},
  ): Promise<string> {
    const params = new URLSearchParams({
      stdout: "true",
      stderr: "true",
      tail: String(opts.tail ?? 200),
    });
    if (typeof opts.since === "number") {
      params.set("since", String(opts.since));
    }

    const response = await this.apiRequest(
      `/containers/${encodeURIComponent(containerIdOrName)}/logs?${params.toString()}`,
    );
    if (response.status === 404) {
      return "";
    }
    if (!response.ok) {
      throw new Error(
        `Docker getContainerLogs "${containerIdOrName}" failed (${response.status}): ${await this.readErrorMessage(response)}`,
      );
    }

    const buffer = new Uint8Array(await response.arrayBuffer());
    return demuxDockerLogs(buffer);
  }

  async inspectContainer(containerIdOrName: string): Promise<DockerContainerInspection | null> {
    const response = await this.apiRequest(
      `/containers/${encodeURIComponent(containerIdOrName)}/json`,
    );
    if (response.status === 404) {
      return null;
    }
    if (!response.ok) {
      throw new Error(
        `Docker inspect container "${containerIdOrName}" failed (${response.status}): ${await this.readErrorMessage(response)}`,
      );
    }

    const raw = (await response.json()) as RawDockerContainerInspect;
    const rawNetworks = raw.NetworkSettings?.Networks ?? {};
    const ipAddressesByNetwork: Record<string, string> = {};
    const networks: string[] = [];
    let firstIp: string | null = null;

    for (const [netName, netInfo] of Object.entries(rawNetworks)) {
      networks.push(netName);
      if (netInfo?.IPAddress) {
        ipAddressesByNetwork[netName] = netInfo.IPAddress;
        if (!firstIp) {
          firstIp = netInfo.IPAddress;
        }
      }
    }

    const mounts: ContainerMountSpec[] = [];
    const seenTargets = new Set<string>();
    for (const m of raw.HostConfig?.Mounts ?? []) {
      if (!m.Target) {
        continue;
      }
      if (m.Type === "volume" && m.Source) {
        mounts.push({
          type: "volume",
          volumeName: m.Source,
          subpath: m.VolumeOptions?.Subpath,
          target: m.Target,
          readOnly: Boolean(m.ReadOnly),
        });
        seenTargets.add(m.Target);
      } else if (m.Type === "bind" && m.Source) {
        mounts.push({
          type: "bind",
          hostPath: m.Source,
          target: m.Target,
          readOnly: Boolean(m.ReadOnly),
        });
        seenTargets.add(m.Target);
      } else if (m.Type === "tmpfs") {
        mounts.push({
          type: "tmpfs",
          target: m.Target,
        });
        seenTargets.add(m.Target);
      }
    }
    for (const m of raw.Mounts ?? []) {
      if (!m.Destination || seenTargets.has(m.Destination)) {
        continue;
      }
      if (m.Type === "volume" && m.Name) {
        mounts.push({
          type: "volume",
          volumeName: m.Name,
          target: m.Destination,
          readOnly: m.RW === false,
        });
        seenTargets.add(m.Destination);
      } else if (m.Type === "bind" && m.Source) {
        mounts.push({
          type: "bind",
          hostPath: m.Source,
          target: m.Destination,
          readOnly: m.RW === false,
        });
        seenTargets.add(m.Destination);
      }
    }

    return {
      id: raw.Id ?? "",
      name: normalizeContainerName(raw.Name ?? containerIdOrName),
      image: raw.Config?.Image ?? raw.Image ?? "",
      running: Boolean(raw.State?.Running),
      status: raw.State?.Status ?? "unknown",
      exitCode: typeof raw.State?.ExitCode === "number" ? raw.State.ExitCode : null,
      oomKilled: Boolean(raw.State?.OOMKilled),
      ipAddress: firstIp,
      ipAddressesByNetwork,
      networks,
      env: parseEnvArray(raw.Config?.Env),
      mounts,
      labels: raw.Config?.Labels ?? {},
      memoryBytes: raw.HostConfig?.Memory ?? 0,
      restartPolicy: normalizeRestartPolicy(raw.HostConfig?.RestartPolicy?.Name),
      cmd: raw.Config?.Cmd ?? [],
      entrypoint: raw.Config?.Entrypoint ?? [],
      user: raw.Config?.User ?? "",
    };
  }

  async startContainer(containerIdOrName: string): Promise<void> {
    const response = await this.apiRequest(
      `/containers/${encodeURIComponent(containerIdOrName)}/start`,
      { method: "POST" },
    );
    if (response.ok || response.status === 304) {
      return;
    }
    throw new Error(
      `Docker start container "${containerIdOrName}" failed (${response.status}): ${await this.readErrorMessage(response)}`,
    );
  }

  async stopContainer(containerIdOrName: string, timeoutSeconds = 10): Promise<void> {
    const response = await this.apiRequest(
      `/containers/${encodeURIComponent(containerIdOrName)}/stop?t=${timeoutSeconds}`,
      { method: "POST" },
    );
    if (response.ok || response.status === 304 || response.status === 404) {
      return;
    }
    throw new Error(
      `Docker stop container "${containerIdOrName}" failed (${response.status}): ${await this.readErrorMessage(response)}`,
    );
  }

  async removeContainer(containerIdOrName: string, force = true): Promise<void> {
    const response = await this.apiRequest(
      `/containers/${encodeURIComponent(containerIdOrName)}?force=${force ? "true" : "false"}&v=false`,
      { method: "DELETE" },
    );
    if (response.ok || response.status === 404) {
      return;
    }
    throw new Error(
      `Docker remove container "${containerIdOrName}" failed (${response.status}): ${await this.readErrorMessage(response)}`,
    );
  }

  async stopAndRemoveContainer(containerIdOrName: string, timeoutSeconds = 10): Promise<void> {
    await this.stopContainer(containerIdOrName, timeoutSeconds);
    await this.removeContainer(containerIdOrName, true);
  }

  async listManagedContainers(
    filters: { appSlug?: string; kind?: string; all?: boolean } = {},
  ): Promise<ManagedContainerInfo[]> {
    const labelFilters = [`${DOCKYARD_MANAGED_LABEL}=true`];
    if (filters.appSlug) {
      labelFilters.push(`dockyard.app=${filters.appSlug}`);
    }
    if (filters.kind) {
      labelFilters.push(`dockyard.kind=${filters.kind}`);
    }

    const params = new URLSearchParams({
      all: filters.all === false ? "false" : "true",
      filters: JSON.stringify({ label: labelFilters }),
    });

    const response = await this.apiRequest(`/containers/json?${params.toString()}`);
    if (!response.ok) {
      throw new Error(
        `Docker listManagedContainers failed (${response.status}): ${await this.readErrorMessage(response)}`,
      );
    }

    const rawList = (await response.json()) as RawDockerContainerListItem[];
    return rawList.map((item) => ({
      id: item.Id ?? "",
      name: normalizeContainerName(item.Names?.[0] ?? ""),
      image: item.Image ?? "",
      state: item.State ?? "unknown",
      status: item.Status ?? "",
      labels: item.Labels ?? {},
      networks: Object.keys(item.NetworkSettings?.Networks ?? {}),
    }));
  }

  async imageExists(imageTag: string): Promise<boolean> {
    const response = await this.apiRequest(`/images/${encodeURIComponent(imageTag)}/json`);
    if (response.status === 404) {
      return false;
    }
    if (!response.ok) {
      throw new Error(
        `Docker imageExists "${imageTag}" failed (${response.status}): ${await this.readErrorMessage(response)}`,
      );
    }
    return true;
  }

  async tagImage(sourceTag: string, targetRepo: string, targetTag: string): Promise<void> {
    const params = new URLSearchParams({
      repo: targetRepo,
      tag: targetTag,
    });
    const response = await this.apiRequest(
      `/images/${encodeURIComponent(sourceTag)}/tag?${params.toString()}`,
      { method: "POST" },
    );
    if (!response.ok) {
      throw new Error(
        `Docker tagImage "${sourceTag}" -> "${targetRepo}:${targetTag}" failed (${response.status}): ${await this.readErrorMessage(response)}`,
      );
    }
  }

  async pullImage(imageRef: string): Promise<{ imageId: string }> {
    const response = await this.apiRequest(
      `/images/create?fromImage=${encodeURIComponent(imageRef)}`,
      { method: "POST" },
    );
    if (!response.ok) {
      throw new Error(
        `Docker pullImage "${imageRef}" failed (${response.status}): ${await this.readErrorMessage(response)}`,
      );
    }
    // Consume the NDJSON pull progress stream completely before returning
    const bodyText = await response.text();
    for (const line of bodyText.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }
      try {
        const parsed = JSON.parse(trimmed) as { error?: string };
        if (parsed.error) {
          throw new Error(`Docker pull "${imageRef}" error: ${parsed.error}`);
        }
      } catch (err) {
        if (err instanceof Error && err.message.startsWith("Docker pull")) {
          throw err;
        }
      }
    }

    const inspectRes = await this.apiRequest(`/images/${encodeURIComponent(imageRef)}/json`);
    if (!inspectRes.ok) {
      throw new Error(
        `Pulled image "${imageRef}" could not be inspected (${inspectRes.status}): ${await this.readErrorMessage(inspectRes)}`,
      );
    }
    const inspected = (await inspectRes.json()) as RawDockerImageInspect;
    return { imageId: inspected.Id ?? "" };
  }

  async removeImage(imageTagOrId: string, force = false): Promise<void> {
    const response = await this.apiRequest(
      `/images/${encodeURIComponent(imageTagOrId)}?force=${force ? "true" : "false"}`,
      { method: "DELETE" },
    );
    if (response.ok || response.status === 404) {
      return;
    }
    throw new Error(
      `Docker removeImage "${imageTagOrId}" failed (${response.status}): ${await this.readErrorMessage(response)}`,
    );
  }

  async listImages(referencePrefix?: string): Promise<DockerImageInfo[]> {
    const response = await this.apiRequest("/images/json");
    if (!response.ok) {
      throw new Error(
        `Docker listImages failed (${response.status}): ${await this.readErrorMessage(response)}`,
      );
    }
    const items = (await response.json()) as RawDockerImageListItem[];
    const mapped = items.map((item) => ({
      id: item.Id ?? "",
      repoTags: item.RepoTags ?? [],
      sizeBytes: item.Size ?? 0,
      createdAt: item.Created ?? 0,
    }));

    if (!referencePrefix) {
      return mapped;
    }
    return mapped.filter((img) => img.repoTags.some((tag) => tag.startsWith(referencePrefix)));
  }

  async pruneBuildCache(
    opts: { keepStorageBytes?: number } = {},
  ): Promise<{ reclaimedBytes: number }> {
    const params = new URLSearchParams();
    if (typeof opts.keepStorageBytes === "number" && opts.keepStorageBytes >= 0) {
      params.set("keep-storage", String(Math.floor(opts.keepStorageBytes)));
    }
    const query = params.toString();
    const response = await this.apiRequest(`/build/prune${query ? `?${query}` : ""}`, {
      method: "POST",
    });
    if (!response.ok) {
      throw new Error(
        `Docker pruneBuildCache failed (${response.status}): ${await this.readErrorMessage(response)}`,
      );
    }
    const data = (await response.json()) as { SpaceReclaimed?: number };
    return { reclaimedBytes: data.SpaceReclaimed ?? 0 };
  }

  async getDiskUsage(): Promise<DockerDiskUsage> {
    const response = await this.apiRequest("/system/df");
    if (!response.ok) {
      throw new Error(
        `Docker /system/df failed (${response.status}): ${await this.readErrorMessage(response)}`,
      );
    }
    const df = (await response.json()) as RawDockerSystemDf;
    const imagesBytes = (df.Images ?? []).reduce((acc, i) => acc + (i.Size ?? 0), 0);
    const containersBytes = (df.Containers ?? []).reduce((acc, c) => acc + (c.SizeRw ?? 0), 0);
    const volumesBytes = (df.Volumes ?? []).reduce((acc, v) => acc + (v.UsageData?.Size ?? 0), 0);
    const buildCacheBytes = (df.BuildCache ?? []).reduce((acc, b) => acc + (b.Size ?? 0), 0);
    const totalDockerBytes = imagesBytes + containersBytes + volumesBytes + buildCacheBytes;

    let totalDiskBytes = 0;
    let freeDiskBytes = 0;
    let usedPercent = 0;

    try {
      const fsStat = statfsSync(this.diskUsagePath);
      totalDiskBytes = fsStat.blocks * fsStat.bsize;
      freeDiskBytes = fsStat.bavail * fsStat.bsize;
      if (totalDiskBytes > 0) {
        usedPercent = Number(
          (((totalDiskBytes - freeDiskBytes) / totalDiskBytes) * 100).toFixed(2),
        );
      }
    } catch {
      // Fallback if statfs fails
    }

    return {
      imagesBytes,
      containersBytes,
      volumesBytes,
      buildCacheBytes,
      totalDockerBytes,
      totalDiskBytes,
      freeDiskBytes,
      usedPercent,
    };
  }
}
