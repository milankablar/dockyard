import { randomInt } from "node:crypto";
export interface CmdOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type CmdRunner = (
  args: string[],
  opts?: { cwd?: string; timeoutMs?: number; env?: Record<string, string> },
) => Promise<CmdOutput>;

export async function runDockerCmd(
  args: string[],
  opts?: { cwd?: string; timeoutMs?: number; env?: Record<string, string> },
): Promise<CmdOutput> {
  const proc = Bun.spawn(["docker", ...args], {
    cwd: opts?.cwd,
    env: { ...process.env, ...opts?.env },
    stdout: "pipe",
    stderr: "pipe",
  });

  const timer = setTimeout(() => proc.kill(9), opts?.timeoutMs ?? 30_000);

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (timer) clearTimeout(timer);
  return { exitCode, stdout, stderr };
}

export interface RunContainerOpts {
  name: string;
  image: string;
  network: string;
  memory: string;
  env: Record<string, string>;
  dataVolume?: string;
  labels?: Record<string, string>;
  cmd?: string[];
  extraNetworks?: string[];
  restartPolicy?: "unless-stopped" | "no";
}

export class DockerClient {
  constructor(private readonly execCmd: CmdRunner = runDockerCmd) {}

  async run(
    args: string[],
    opts?: { cwd?: string; timeoutMs?: number; env?: Record<string, string> },
  ): Promise<CmdOutput> {
    return this.execCmd(args, opts);
  }

  async controlAddress(container: string, network: string) {
    const res = await this.execCmd([
      "inspect",
      "-f",
      `{{(index .NetworkSettings.Networks "${network}").IPAddress}}`,
      container,
    ]);
    if (res.exitCode || !/^([0-9]{1,3}\.){3}[0-9]{1,3}$/.test(res.stdout.trim()))
      throw new Error("Cannot resolve Caddy control address");
    return res.stdout.trim();
  }

  async checkExposure(name: string, sha: string) {
    const result = await this.execCmd(["inspect", "-f", "{{json .HostConfig}}", name]);
    if (result.exitCode) throw new Error("Cannot verify container restrictions");
    const cfg = JSON.parse(result.stdout);
    if (
      cfg.Privileged ||
      cfg.CapAdd?.length ||
      !cfg.CapDrop?.includes("ALL") ||
      !cfg.SecurityOpt?.some((v: string) => v.startsWith("no-new-privileges")) ||
      cfg.PidsLimit !== 256 ||
      cfg.NetworkMode === "host" ||
      Object.keys(cfg.PortBindings ?? {}).length ||
      cfg.Binds?.some((v: string) => !v.endsWith(":/data"))
    )
      throw new Error("Container restrictions failed. Redeploy before widening access.");
    const user = await this.execCmd([
      "inspect",
      "-f",
      '{{.Config.User}} {{index .Config.Labels "dockyard.sha"}}',
      name,
    ]);
    const [uid, label] = user.stdout.trim().split(" ");
    if (user.exitCode || !uid || /^(root|0+)(:|$)/i.test(uid) || label !== sha)
      throw new Error("Container identity mismatch");
  }

  async imageExists(tag: string): Promise<boolean> {
    const res = await this.execCmd(["image", "inspect", tag]);
    return res.exitCode === 0;
  }

  async isContainerRunning(name: string): Promise<boolean> {
    const res = await this.execCmd(["inspect", "-f", "{{.State.Running}}", name]);
    return res.exitCode === 0 && res.stdout.trim() === "true";
  }

  async ensureNetwork(name: string, internal = false): Promise<void> {
    const inspect = await this.execCmd(["network", "inspect", name]);
    if (inspect.exitCode === 0) return;
    if (!internal && /^dockyard-(app|preview)-/.test(name)) {
      for (let attempt = 0; attempt < 12; attempt++) {
        const subnet = `10.${randomInt(128, 240)}.${randomInt(256)}.${randomInt(16) * 16}/28`;
        const made = await this.execCmd(["network", "create", "--subnet", subnet, name]);
        if (!made.exitCode || made.stderr.includes("already exists")) return;
        if (!made.stderr.includes("overlap")) throw new Error("App network creation failed");
      }
      throw new Error("No non-overlapping /28 available");
    }
    const args = ["network", "create"];
    if (internal) args.push("--internal");
    args.push(name);
    const res = await this.execCmd(args);
    if (res.exitCode !== 0 && !res.stderr.includes("already exists")) {
      throw new Error(`docker network create ${name} failed: ${res.stderr.trim()}`);
    }
  }

  async removeNetwork(name: string): Promise<void> {
    await this.execCmd(["network", "rm", name]);
  }

  async build(opts: { contextDir: string; tag: string; sha: string }): Promise<string> {
    const res = await this.execCmd(
      [
        "build",
        "--pull",
        "--build-arg",
        `SOURCE_COMMIT=${opts.sha}`,
        "-t",
        opts.tag,
        opts.contextDir,
      ],
      { timeoutMs: 10 * 60 * 1000 },
    );
    if (res.exitCode !== 0) {
      throw new Error("Docker build failed. Check the Dockerfile and build context.");
    }
    return `${res.stdout}\n${res.stderr}`.trim();
  }

  async startContainer(opts: RunContainerOpts): Promise<void> {
    const args = [
      "run",
      "-d",
      "--name",
      opts.name,
      "--restart",
      opts.restartPolicy ?? "unless-stopped",
      "--network",
      opts.network,
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges:true",
      "--pids-limit=256",
      `--memory=${opts.memory}`,
    ];

    if (opts.dataVolume) {
      args.push("-v", `${opts.dataVolume}:/data`);
    }
    for (const [k, v] of Object.entries(opts.labels ?? {})) {
      args.push("--label", `${k}=${v}`);
    }
    for (const k of Object.keys(opts.env)) {
      if (
        !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(k) ||
        /^(?:DOCKER_|LD_|BUILDKIT_|BUN_|PATH$|HOME$|HTTP_PROXY$|HTTPS_PROXY$|ALL_PROXY$|SSL_CERT_)/i.test(
          k,
        )
      )
        throw new Error(`Reserved environment key: ${k}`);
      args.push("-e", k);
    }
    args.push(opts.image);
    if (opts.cmd?.length) {
      args.push(...opts.cmd);
    }

    const res = await this.execCmd(args, { env: opts.env });
    if (res.exitCode !== 0) {
      throw new Error(`docker run ${opts.name} failed: ${res.stderr.trim()}`);
    }

    for (const net of opts.extraNetworks ?? []) {
      await this.connectNetwork(opts.name, net);
    }
  }

  async connectNetwork(container: string, network: string): Promise<void> {
    const res = await this.execCmd(["network", "connect", network, container]);
    if (res.exitCode !== 0 && !res.stderr.includes("already exists")) {
      throw new Error(`docker network connect failed: ${res.stderr.trim()}`);
    }
  }

  async disconnectNetwork(container: string, network: string): Promise<void> {
    await this.execCmd(["network", "disconnect", "-f", network, container]);
  }

  async stopAndRemove(name: string): Promise<void> {
    const res = await this.execCmd(["rm", "-f", name]);
    if (res.exitCode && !/no such container/i.test(res.stderr))
      throw new Error(`Could not remove ${name}`);
  }

  async power(action: "stop" | "start", name: string) {
    const res = await this.execCmd([action, name]);
    if (res.exitCode) throw new Error(`Cannot ${action} ${name}`);
  }

  async persist(name: string) {
    const res = await this.execCmd(["update", "--restart=unless-stopped", name]);
    if (res.exitCode) throw new Error("Failed to set restart policy");
  }

  async snapshot(volume: string) {
    const res = await this.execCmd(
      [
        "run",
        "--rm",
        "--network",
        "none",
        "-v",
        `${volume}:/source:ro`,
        "-v",
        `${volume}_backup:/backup`,
        "--entrypoint",
        "sh",
        "caddy:2-alpine",
        "-ec",
        "tar -cf /backup/next.tar -C /source . && mv /backup/next.tar /backup/previous.tar",
      ],
      { timeoutMs: 120000 },
    );
    if (res.exitCode) throw new Error("Failed to back up SQLite volume");
  }

  async streamBackupTar(volume: string): Promise<ReadableStream<Uint8Array>> {
    const args = [
      "run",
      "--rm",
      "--network",
      "none",
      "-v",
      `${volume}:/source:ro`,
      "-v",
      `${volume}_backup:/backup:ro`,
      "--entrypoint",
      "sh",
      "caddy:2-alpine",
      "-ec",
      "if [ -f /backup/previous.tar ]; then cat /backup/previous.tar; else tar -cf - -C /source .; fi",
    ];
    if (this.execCmd !== runDockerCmd) {
      const res = await this.execCmd(args, { timeoutMs: 120_000 });
      if (res.exitCode !== 0) throw new Error(`Backup export failed: ${res.stderr.trim()}`);
      return new Blob([res.stdout]).stream();
    }
    const proc = Bun.spawn(["docker", ...args], { stdout: "pipe", stderr: "pipe" });
    const reader = proc.stdout.getReader();
    const first = await reader.read();
    if (first.done) {
      const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
      if (exitCode !== 0) throw new Error(`Backup export failed: ${stderr.trim() || exitCode}`);
      return new Blob([]).stream();
    }
    return new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(first.value);
        for (let r = await reader.read(); !r.done; r = await reader.read())
          controller.enqueue(r.value);
        controller.close();
      },
      cancel() {
        proc.kill(9);
      },
    });
  }

  async pruneImages(keepImages: Set<string>): Promise<{ removed: string[] }> {
    const res = await this.execCmd([
      "image",
      "ls",
      "--format",
      "{{.Repository}}:{{.Tag}}",
      "dockyard/*",
    ]);
    const removed: string[] = [];
    if (res.exitCode === 0) {
      for (const ref of res.stdout.split("\n").map((s) => s.trim())) {
        if (!ref || ref.endsWith(":<none>") || keepImages.has(ref)) continue;
        if ((await this.execCmd(["image", "rm", ref])).exitCode === 0) removed.push(ref);
      }
    }
    await this.execCmd(["image", "prune", "-f"], { timeoutMs: 120_000 });
    await this.execCmd(["builder", "prune", "-f", "--keep-storage", "5gb"], { timeoutMs: 120_000 });
    return { removed };
  }

  async assertNonRoot(image: string) {
    const res = await this.execCmd(["image", "inspect", "--format", "{{.Config.User}}", image]);
    const user = res.stdout.trim().split(":")[0];
    if (res.exitCode || !user || /^(root|0+)$/i.test(user))
      throw new Error("App image must declare a non-root USER");
  }

  async execInContainer(
    name: string,
    cmd: string,
    timeoutMs = 30_000,
  ): Promise<{ exitCode: number; output: string }> {
    const res = await this.execCmd(["exec", name, "/bin/sh", "-lc", cmd], { timeoutMs });
    const combined = [res.stdout, res.stderr].filter(Boolean).join("\n").trim();
    return { exitCode: res.exitCode, output: combined.slice(0, 12_000) };
  }

  async logs(name: string, tail = 200): Promise<string> {
    const res = await this.execCmd(["logs", "--tail", String(tail), name]);
    return [res.stdout, res.stderr].filter(Boolean).join("\n");
  }

  async waitForHttpHealth(
    containerName: string,
    port: number,
    healthPath: string,
    opts?: { timeoutMs?: number; probeContainer?: string; expectedSha?: string },
  ): Promise<void> {
    const timeoutMs = opts?.timeoutMs ?? 45_000;
    const deadline = Date.now() + timeoutMs;
    const url = `http://${containerName}:${port}${healthPath}`;
    let lastErr = "no response";

    while (Date.now() < deadline) {
      if (opts?.probeContainer) {
        const res = await this.execCmd(
          ["exec", opts.probeContainer, "wget", "-q", "-O", "-", "-T", "3", url],
          { timeoutMs: 5_000 },
        );
        if (res.exitCode === 0) {
          if (!opts.expectedSha) return;
          try {
            const body = JSON.parse(res.stdout);
            if (body.ok === true && body.sha === opts.expectedSha) return;
          } catch {}
          throw new Error("Health response does not match release SHA");
        }
        lastErr = res.stderr.trim() || `exit ${res.exitCode}`;
      } else {
        try {
          const res = await fetch(url, { signal: AbortSignal.timeout(2_500) });
          if (res.ok) return;
          lastErr = `HTTP ${res.status}`;
        } catch (err) {
          lastErr = err instanceof Error ? err.message : String(err);
        }
      }
      await Bun.sleep(1_000);
    }
    throw new Error(`Healthcheck ${url} timed out (${lastErr})`);
  }

  async ensureCloudflared(
    tunnelToken: string,
    controlNetwork: string,
    opts?: { forceRestart?: boolean },
  ): Promise<void> {
    const name = "dockyard-cloudflared";
    if (!opts?.forceRestart && (await this.isContainerRunning(name))) {
      await this.connectNetwork(name, controlNetwork);
      return;
    }
    await this.stopAndRemove(name);
    const res = await this.execCmd(
      [
        "run",
        "-d",
        "--name",
        name,
        "--restart",
        "unless-stopped",
        "--network",
        controlNetwork,
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges:true",
        "-e",
        "TUNNEL_TOKEN",
        "cloudflare/cloudflared:latest",
        "tunnel",
        "--no-autoupdate",
        "run",
      ],
      { env: { TUNNEL_TOKEN: tunnelToken }, timeoutMs: 120000 },
    );
    if (res.exitCode !== 0) {
      throw new Error(`Failed to start cloudflared: ${res.stderr.trim()}`);
    }
  }
}
