import { randomUUID } from "node:crypto";
import type { AlertAdapter, AlertMessage, CaddyJsonConfig, Clock } from "@dockyard/core";
import type { EngineCaddyAdapter } from "../src/adapters/caddy.ts";
import {
  allocateNonOverlappingSlash28,
  type ContainerExecResult,
  type CreateContainerOptions,
  type DockerContainerEvent,
  type DockerContainerInspection,
  type DockerDaemonInfo,
  type DockerDiskUsage,
  type DockerEventSubscription,
  type DockerImageInfo,
  type DockerNetworkInfo,
  type EngineBuildImageOptions,
  type EngineBuildImageResult,
  type EngineDockerAdapter,
  type EnsureNetworkOptions,
  type EphemeralContainerResult,
  type ImageUserInfo,
  type ManagedContainerInfo,
  parseDockerImageUser,
  type RunEphemeralContainerOptions,
} from "../src/adapters/docker.ts";

export class FakeClock implements Clock {
  private currentMs: number;

  constructor(initialIso = "2026-12-23T12:00:00.000Z") {
    this.currentMs = Date.parse(initialIso);
  }

  advanceMs(ms: number): void {
    this.currentMs += ms;
  }

  setIso(iso: string): void {
    this.currentMs = Date.parse(iso);
  }

  now(): Date {
    return new Date(this.currentMs);
  }

  nowIso(): string {
    return new Date(this.currentMs).toISOString();
  }

  nowSeconds(): number {
    return Math.floor(this.currentMs / 1000);
  }
}

export class FakeAlertAdapter implements AlertAdapter {
  public readonly alerts: AlertMessage[] = [];

  async sendAlert(message: AlertMessage): Promise<void> {
    this.alerts.push(message);
  }
}

export class FakeCaddyAdapter implements EngineCaddyAdapter {
  public loadedConfigs: CaddyJsonConfig[] = [];
  public healthy = true;

  async loadConfig(config: CaddyJsonConfig): Promise<void> {
    this.loadedConfigs.push(structuredClone(config));
  }

  async getConfig(): Promise<CaddyJsonConfig> {
    const latest = this.loadedConfigs[this.loadedConfigs.length - 1];
    if (!latest) {
      throw new Error("No Caddy config loaded yet");
    }
    return structuredClone(latest);
  }

  async healthCheck(): Promise<boolean> {
    return this.healthy;
  }

  async isHealthy(): Promise<boolean> {
    return this.healthy;
  }
}

interface FakeContainerRecord {
  id: string;
  name: string;
  image: string;
  running: boolean;
  exitCode: number | null;
  oomKilled: boolean;
  networks: Set<string>;
  ipAddressesByNetwork: Record<string, string>;
  env: Record<string, string>;
  mounts: CreateContainerOptions["mounts"];
  labels: Record<string, string>;
  memoryBytes: number;
  restartPolicy: NonNullable<CreateContainerOptions["restartPolicy"]>;
  cmd: string[];
  entrypoint: string[];
  user: string;
  logs: string;
}

interface FakeImageRecord {
  id: string;
  repoTags: Set<string>;
  user: string;
  sizeBytes: number;
  createdAt: number;
}

export class FakeDockerAdapter implements EngineDockerAdapter {
  public readonly networks = new Map<string, DockerNetworkInfo>();
  public readonly containers = new Map<string, FakeContainerRecord>();
  public readonly images = new Map<string, FakeImageRecord>();

  public readonly buildCalls: EngineBuildImageOptions[] = [];
  public readonly attachedCalls: Array<{ networkName: string; container: string }> = [];
  public readonly startedContainers: string[] = [];
  public readonly stoppedContainers: string[] = [];
  public readonly removedContainers: string[] = [];
  public readonly pulledImages: string[] = [];
  public readonly pruneBuildCacheCalls: Array<{ keepStorageBytes?: number }> = [];

  public buildBehavior: ((opts: EngineBuildImageOptions) => void) | null = null;
  public onContainerCreate: ((record: FakeContainerRecord) => void) | null = null;
  public execCalls: Array<{ container: string; cmd: string[] }> = [];
  public execHandler:
    | ((
        containerName: string,
        cmd: string[],
      ) => Promise<Partial<ContainerExecResult>> | Partial<ContainerExecResult>)
    | null = null;
  public diskUsage: DockerDiskUsage = {
    imagesBytes: 500 * 1024 * 1024,
    containersBytes: 50 * 1024 * 1024,
    volumesBytes: 100 * 1024 * 1024,
    buildCacheBytes: 200 * 1024 * 1024,
    totalDockerBytes: 850 * 1024 * 1024,
    totalDiskBytes: 100 * 1024 * 1024 * 1024,
    freeDiskBytes: 60 * 1024 * 1024 * 1024,
    usedPercent: 40,
  };
  public buildCacheReclaimedBytes = 128 * 1024 * 1024;

  private readonly eventListeners = new Set<
    (event: DockerContainerEvent) => void | Promise<void>
  >();
  private ipCounter = 2;

  seedImage(tag: string, opts: { user?: string; id?: string; sizeBytes?: number } = {}): void {
    const existingById = opts.id ? this.images.get(opts.id) : undefined;
    if (existingById) {
      existingById.repoTags.add(tag);
      return;
    }
    const id = opts.id ?? `sha256:${randomUUID().replace(/-/g, "")}`;
    this.images.set(id, {
      id,
      repoTags: new Set([tag]),
      user: opts.user ?? "1000:1000",
      sizeBytes: opts.sizeBytes ?? 50 * 1024 * 1024,
      createdAt: Math.floor(Date.now() / 1000),
    });
  }

  private findImageByTagOrId(ref: string): FakeImageRecord | undefined {
    const direct = this.images.get(ref);
    if (direct) {
      return direct;
    }
    for (const img of this.images.values()) {
      if (img.repoTags.has(ref)) {
        return img;
      }
    }
    return undefined;
  }

  private findContainer(idOrName: string): FakeContainerRecord | undefined {
    const clean = idOrName.replace(/^\//, "");
    const direct = this.containers.get(clean);
    if (direct) {
      return direct;
    }
    for (const c of this.containers.values()) {
      if (c.name === clean) {
        return c;
      }
    }
    return undefined;
  }

  async emitEvent(event: DockerContainerEvent): Promise<void> {
    for (const listener of this.eventListeners) {
      await Promise.resolve(listener(event));
    }
  }

  async inspectDaemon(): Promise<DockerDaemonInfo> {
    return {
      serverVersion: "28.0.1",
      apiVersion: "1.48",
      os: "linux",
      arch: "amd64",
      supportsVolumeSubpath: true,
    };
  }

  async ensureNetwork(name: string, opts: EnsureNetworkOptions = {}): Promise<DockerNetworkInfo> {
    const existing = this.networks.get(name);
    if (existing) {
      return existing;
    }
    const existingSubnets = Array.from(this.networks.values())
      .map((n) => n.subnet)
      .filter((s): s is string => Boolean(s));
    const subnet = opts.subnet ?? allocateNonOverlappingSlash28(name, existingSubnets);
    const created: DockerNetworkInfo = {
      id: `net_${randomUUID().slice(0, 12)}`,
      name,
      subnet,
      internal: opts.internal ?? false,
    };
    this.networks.set(name, created);
    return created;
  }

  async removeNetwork(name: string): Promise<void> {
    this.networks.delete(name);
  }

  async attachNetwork(networkName: string, containerIdOrName: string): Promise<void> {
    const container = this.findContainer(containerIdOrName);
    if (!container) {
      throw new Error(`Container "${containerIdOrName}" not found`);
    }
    container.networks.add(networkName);
    if (!container.ipAddressesByNetwork[networkName]) {
      container.ipAddressesByNetwork[networkName] = `172.28.0.${this.ipCounter++}`;
    }
    this.attachedCalls.push({ networkName, container: container.name });
  }

  async detachNetwork(networkName: string, containerIdOrName: string): Promise<void> {
    const container = this.findContainer(containerIdOrName);
    if (!container) {
      return;
    }
    container.networks.delete(networkName);
    delete container.ipAddressesByNetwork[networkName];
  }

  async buildImage(opts: EngineBuildImageOptions): Promise<EngineBuildImageResult> {
    this.buildCalls.push(opts);
    if (this.buildBehavior) {
      this.buildBehavior(opts);
    }
    opts.onLog?.(`Building ${opts.tag} (SOURCE_COMMIT=${opts.sourceCommit})`);
    const id = `sha256:${randomUUID().replace(/-/g, "")}`;
    this.seedImage(opts.tag, { id });
    return {
      imageId: id,
      digest: `${opts.tag}@${id}`,
      tag: opts.tag,
      logs: `Built ${opts.tag}`,
    };
  }

  async inspectImageUser(imageTag: string): Promise<ImageUserInfo> {
    const img = this.findImageByTagOrId(imageTag);
    return parseDockerImageUser(img?.user ?? "1000:1000");
  }

  async createAndStartContainer(
    opts: CreateContainerOptions,
  ): Promise<{ containerId: string; name: string }> {
    const collision = this.findContainer(opts.name);
    if (collision) {
      throw new Error(`Container name "${opts.name}" is already in use`);
    }
    const id = `ctr_${randomUUID().slice(0, 12)}`;
    const ip = `172.28.1.${this.ipCounter++}`;
    const networks = new Set<string>([opts.networkName, ...(opts.extraNetworks ?? [])]);
    const ipAddressesByNetwork: Record<string, string> = {};
    for (const net of networks) {
      ipAddressesByNetwork[net] = ip;
    }

    const record: FakeContainerRecord = {
      id,
      name: opts.name,
      image: opts.imageTag,
      running: true,
      exitCode: null,
      oomKilled: false,
      networks,
      ipAddressesByNetwork,
      env: { ...(opts.env ?? {}) },
      mounts: opts.mounts ? [...opts.mounts] : [],
      labels: {
        "dockyard.managed": "true",
        ...(opts.labels ?? {}),
        ...(opts.appSlug ? { "dockyard.app": opts.appSlug } : {}),
        ...(opts.kind ? { "dockyard.kind": opts.kind } : {}),
        ...(opts.commitSha ? { "dockyard.sha": opts.commitSha } : {}),
        ...(opts.deploymentId ? { "dockyard.deployment": opts.deploymentId } : {}),
      },
      memoryBytes: opts.memoryBytes,
      restartPolicy: opts.restartPolicy ?? "unless-stopped",
      cmd: opts.cmd ? [...opts.cmd] : [],
      entrypoint: opts.entrypoint ? [...opts.entrypoint] : [],
      user: opts.user ?? "",
      logs: `Started ${opts.name} (${opts.imageTag})`,
    };

    if (this.onContainerCreate) {
      this.onContainerCreate(record);
    }

    this.containers.set(id, record);
    this.startedContainers.push(opts.name);
    return { containerId: id, name: opts.name };
  }

  async runEphemeralContainer(
    opts: RunEphemeralContainerOptions,
  ): Promise<EphemeralContainerResult> {
    const { containerId } = await this.createAndStartContainer({
      ...opts,
      restartPolicy: "no",
    });
    const logs = await this.getContainerLogs(containerId);
    await this.removeContainer(containerId, true);
    return { exitCode: 0, logs, timedOut: false };
  }

  async execInContainer(
    containerIdOrName: string,
    cmd: string[],
    _opts?: { timeoutMs?: number; maxOutputBytes?: number },
  ): Promise<ContainerExecResult> {
    const ctr = this.findContainer(containerIdOrName);
    if (!ctr) {
      throw new Error(`Container "${containerIdOrName}" not found`);
    }
    this.execCalls.push({ container: ctr.name, cmd: [...cmd] });
    if (this.execHandler) {
      const res = await this.execHandler(ctr.name, cmd);
      return {
        exitCode: res.exitCode ?? 0,
        output: res.output ?? "",
        timedOut: res.timedOut ?? false,
      };
    }
    return { exitCode: 0, output: "", timedOut: false };
  }

  watchEvents(
    onEvent: (event: DockerContainerEvent) => void | Promise<void>,
  ): DockerEventSubscription {
    this.eventListeners.add(onEvent);
    return {
      close: () => {
        this.eventListeners.delete(onEvent);
      },
    };
  }

  async getContainerLogs(containerIdOrName: string): Promise<string> {
    return this.findContainer(containerIdOrName)?.logs ?? "";
  }

  async inspectContainer(containerIdOrName: string): Promise<DockerContainerInspection | null> {
    const c = this.findContainer(containerIdOrName);
    if (!c) {
      return null;
    }
    const firstIp = Object.values(c.ipAddressesByNetwork)[0] ?? null;
    return {
      id: c.id,
      name: c.name,
      image: c.image,
      running: c.running,
      status: c.running ? "running" : "exited",
      exitCode: c.exitCode,
      oomKilled: c.oomKilled,
      ipAddress: firstIp,
      ipAddressesByNetwork: { ...c.ipAddressesByNetwork },
      networks: Array.from(c.networks),
      env: { ...c.env },
      mounts: [...(c.mounts ?? [])],
      labels: { ...c.labels },
      memoryBytes: c.memoryBytes,
      restartPolicy: c.restartPolicy,
      cmd: [...c.cmd],
      entrypoint: [...c.entrypoint],
      user: c.user,
    };
  }

  async startContainer(containerIdOrName: string): Promise<void> {
    const c = this.findContainer(containerIdOrName);
    if (!c) {
      throw new Error(`Container "${containerIdOrName}" not found`);
    }
    c.running = true;
    c.exitCode = null;
    this.startedContainers.push(c.name);
  }

  async stopContainer(containerIdOrName: string): Promise<void> {
    const c = this.findContainer(containerIdOrName);
    if (!c) {
      return;
    }
    c.running = false;
    c.exitCode = 0;
    this.stoppedContainers.push(c.name);
  }

  async removeContainer(containerIdOrName: string, _force?: boolean): Promise<void> {
    const c = this.findContainer(containerIdOrName);
    if (!c) {
      return;
    }
    this.containers.delete(c.id);
    this.removedContainers.push(c.name);
  }

  async stopAndRemoveContainer(containerIdOrName: string): Promise<void> {
    await this.stopContainer(containerIdOrName);
    await this.removeContainer(containerIdOrName);
  }

  async listManagedContainers(
    filters: { appSlug?: string; kind?: string; all?: boolean } = {},
  ): Promise<ManagedContainerInfo[]> {
    const results: ManagedContainerInfo[] = [];
    for (const c of this.containers.values()) {
      if (c.labels["dockyard.managed"] !== "true") {
        continue;
      }
      if (filters.all === false && !c.running) {
        continue;
      }
      if (filters.appSlug && c.labels["dockyard.app"] !== filters.appSlug) {
        continue;
      }
      if (filters.kind && c.labels["dockyard.kind"] !== filters.kind) {
        continue;
      }
      results.push({
        id: c.id,
        name: c.name,
        image: c.image,
        state: c.running ? "running" : "exited",
        status: c.running ? "Up 1m" : "Exited (0)",
        labels: { ...c.labels },
        networks: Array.from(c.networks),
      });
    }
    return results;
  }

  async imageExists(imageTag: string): Promise<boolean> {
    return this.findImageByTagOrId(imageTag) !== undefined;
  }

  async tagImage(sourceTag: string, targetRepo: string, targetTag: string): Promise<void> {
    const img = this.findImageByTagOrId(sourceTag);
    if (!img) {
      throw new Error(`Image "${sourceTag}" not found`);
    }
    const fullTarget = `${targetRepo}:${targetTag}`;
    // Remove tag from any other image first (Docker tag move semantics)
    for (const other of this.images.values()) {
      other.repoTags.delete(fullTarget);
    }
    img.repoTags.add(fullTarget);
  }

  async pullImage(imageRef: string): Promise<{ imageId: string }> {
    this.pulledImages.push(imageRef);
    const existing = this.findImageByTagOrId(imageRef);
    if (existing) {
      return { imageId: existing.id };
    }
    const id = `sha256:${randomUUID().replace(/-/g, "")}`;
    this.seedImage(imageRef, { id });
    return { imageId: id };
  }

  async removeImage(imageTagOrId: string): Promise<void> {
    const direct = this.images.get(imageTagOrId);
    if (direct) {
      this.images.delete(imageTagOrId);
      return;
    }
    for (const [id, img] of this.images.entries()) {
      if (img.repoTags.has(imageTagOrId)) {
        img.repoTags.delete(imageTagOrId);
        if (img.repoTags.size === 0) {
          this.images.delete(id);
        }
        return;
      }
    }
  }

  async listImages(referencePrefix?: string): Promise<DockerImageInfo[]> {
    const out: DockerImageInfo[] = [];
    for (const img of this.images.values()) {
      const repoTags = Array.from(img.repoTags);
      if (referencePrefix && !repoTags.some((t) => t.startsWith(referencePrefix))) {
        continue;
      }
      out.push({
        id: img.id,
        repoTags,
        sizeBytes: img.sizeBytes,
        createdAt: img.createdAt,
      });
    }
    return out;
  }

  async pruneBuildCache(
    opts: { keepStorageBytes?: number } = {},
  ): Promise<{ reclaimedBytes: number }> {
    this.pruneBuildCacheCalls.push(opts);
    return { reclaimedBytes: this.buildCacheReclaimedBytes };
  }

  async getDiskUsage(): Promise<DockerDiskUsage> {
    return { ...this.diskUsage };
  }
}
