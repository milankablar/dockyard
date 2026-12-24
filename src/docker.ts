export interface CmdOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type CmdRunner = (
  args: string[],
  opts?: { cwd?: string; timeoutMs?: number },
) => Promise<CmdOutput>;

export async function runDockerCmd(
  args: string[],
  opts?: { cwd?: string; timeoutMs?: number },
): Promise<CmdOutput> {
  const proc = Bun.spawn(["docker", ...args], {
    cwd: opts?.cwd,
    stdout: "pipe",
    stderr: "pipe",
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  if (opts?.timeoutMs) {
    timer = setTimeout(() => proc.kill(), opts.timeoutMs);
  }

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

  async run(args: string[], opts?: { cwd?: string; timeoutMs?: number }): Promise<CmdOutput> {
    return this.execCmd(args, opts);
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
      throw new Error(`docker build failed:\n${res.stderr || res.stdout}`);
    }
    return `${res.stdout}\n${res.stderr}`.trim();
  }

  async startContainer(opts: RunContainerOpts): Promise<void> {
    await this.stopAndRemove(opts.name);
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
    for (const [k, v] of Object.entries(opts.env)) {
      args.push("-e", `${k}=${v}`);
    }
    args.push(opts.image);
    if (opts.cmd?.length) {
      args.push(...opts.cmd);
    }

    const res = await this.execCmd(args);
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
    await this.execCmd(["rm", "-f", name]);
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
    opts?: { timeoutMs?: number; probeContainer?: string },
  ): Promise<void> {
    const timeoutMs = opts?.timeoutMs ?? 45_000;
    const deadline = Date.now() + timeoutMs;
    const url = `http://${containerName}:${port}${healthPath}`;
    let lastErr = "no response";

    while (Date.now() < deadline) {
      if (opts?.probeContainer) {
        const res = await this.execCmd(
          ["exec", opts.probeContainer, "wget", "-q", "-O", "/dev/null", "-T", "3", url],
          { timeoutMs: 5_000 },
        );
        if (res.exitCode === 0) return;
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
      await this.connectNetwork(name, controlNetwork).catch(() => {});
      return;
    }
    await this.stopAndRemove(name);
    const res = await this.execCmd([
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
      "cloudflare/cloudflared:latest",
      "tunnel",
      "--no-autoupdate",
      "run",
      "--token",
      tunnelToken,
    ]);
    if (res.exitCode !== 0) {
      throw new Error(`Failed to start cloudflared: ${res.stderr.trim()}`);
    }
  }
}
