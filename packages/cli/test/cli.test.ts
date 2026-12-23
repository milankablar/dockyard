import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPortableConfigSnapshot, parseAppYaml } from "@dockyard/core";
import { CliUsageError, parseCliArgs } from "../src/args.ts";
import { runCli } from "../src/commands.ts";
import { loadCliConfig, saveCliConfig } from "../src/config.ts";
import type { CliRuntimeContext, ExecFn, FetchFn } from "../src/types.ts";

let tempDir: string;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "dockyard-cli-test-"));
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

function createTestContext(overrides: Partial<CliRuntimeContext> = {}) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const execCalls: string[][] = [];

  const defaultExec: ExecFn = async (cmd) => {
    execCalls.push(cmd);
    if (cmd[0] === "git" && cmd[1] === "--version") {
      return { exitCode: 0, stdout: "git version 2.47.0\n", stderr: "" };
    }
    if (cmd[0] === "bun" && cmd[1] === "--version") {
      return { exitCode: 0, stdout: "1.4.5\n", stderr: "" };
    }
    if (cmd[0] === "gitleaks" && cmd[1] === "version") {
      return { exitCode: 0, stdout: "8.30.1\n", stderr: "" };
    }
    if (cmd[0] === "git" && cmd[1] === "config") {
      return { exitCode: 1, stdout: "", stderr: "" };
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  };

  const defaultFetch: FetchFn = async () => new Response("{}", { status: 200 });

  const ctx: CliRuntimeContext = {
    cwd: tempDir,
    env: { XDG_CONFIG_HOME: join(tempDir, "xdg") },
    configPath: join(tempDir, "config.json"),
    io: {
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line),
    },
    fetchFn: overrides.fetchFn ?? defaultFetch,
    execFn: overrides.execFn ?? defaultExec,
    sleepMs: async () => {},
    ...overrides,
  };

  return { ctx, stdout, stderr, execCalls };
}

describe("@dockyard/cli arg parsing", () => {
  it("parses core commands and flags accurately", () => {
    expect(parseCliArgs(["--version"])).toEqual({ kind: "version" });
    expect(parseCliArgs(["--help"])).toEqual({ kind: "help" });
    expect(parseCliArgs(["init", "--url", "https://hq.example.com"])).toEqual({
      kind: "init",
      url: "https://hq.example.com",
      deviceName: undefined,
    });
    expect(
      parseCliArgs(["new", "space-game", "--web", "--game", "--singlefile", "--no-remote"]),
    ).toEqual({
      kind: "new",
      options: {
        slug: "space-game",
        template: "web",
        archetype: "game",
        db: false,
        ws: false,
        react: false,
        vanilla: false,
        singlefile: true,
        dir: undefined,
        noRemote: true,
      },
    });
    expect(parseCliArgs(["new", "tracker", "--db", "--ws", "--vanilla"])).toEqual({
      kind: "new",
      options: {
        slug: "tracker",
        template: "app",
        archetype: "tool",
        db: true,
        ws: true,
        react: false,
        vanilla: true,
        singlefile: false,
        dir: undefined,
        noRemote: false,
      },
    });
    expect(parseCliArgs(["logs", "tracker", "--follow", "--tail", "50"])).toEqual({
      kind: "logs",
      slug: "tracker",
      follow: true,
      tail: 50,
    });
    expect(parseCliArgs(["rollback", "tracker", "--backup", "bkp_123"])).toEqual({
      kind: "rollback",
      slug: "tracker",
      backupId: "bkp_123",
    });
    expect(parseCliArgs(["config", "export", "-o", "factory.json"])).toEqual({
      kind: "config-export",
      outFile: "factory.json",
    });
    expect(parseCliArgs(["config", "import", "factory.json"])).toEqual({
      kind: "config-import",
      file: "factory.json",
    });
    expect(parseCliArgs(["upgrade"])).toEqual({
      kind: "upgrade",
      image: "ghcr.io/milankablar/dockyard:latest",
    });
  });

  it("rejects invalid flag combinations and reserved slugs", () => {
    expect(() => parseCliArgs(["new", "hq", "--web"])).toThrow(CliUsageError);
    expect(() => parseCliArgs(["new", "demo", "--web", "--db"])).toThrow(CliUsageError);
    expect(() => parseCliArgs(["new", "demo", "--app", "--singlefile"])).toThrow(CliUsageError);
    expect(() => parseCliArgs(["new", "demo", "--app", "--react", "--vanilla"])).toThrow(
      CliUsageError,
    );
    expect(() => parseCliArgs(["unknown-cmd"])).toThrow(CliUsageError);
  });
});

describe("@dockyard/cli starter scaffolding", () => {
  const variants: Array<{
    label: string;
    args: string[];
    expectedTemplate: "web" | "app";
    expectedDb: "none" | "sqlite";
    expectedPort: number;
    check: (dir: string) => void;
  }> = [
    {
      label: "web default",
      args: ["new", "my-site", "--web", "--website", "--no-remote"],
      expectedTemplate: "web",
      expectedDb: "none",
      expectedPort: 8080,
      check: (dir) => {
        expect(existsSync(join(dir, "Caddyfile"))).toBe(true);
        expect(existsSync(join(dir, "src/main.ts"))).toBe(true);
        expect(readFileSync(join(dir, "Dockerfile"), "utf8")).toContain("caddy:2-alpine");
      },
    },
    {
      label: "web --react",
      args: ["new", "react-site", "--web", "--react", "--no-remote"],
      expectedTemplate: "web",
      expectedDb: "none",
      expectedPort: 8080,
      check: (dir) => {
        expect(existsSync(join(dir, "src/App.tsx"))).toBe(true);
        expect(existsSync(join(dir, "src/main.tsx"))).toBe(true);
        const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
          devDependencies: Record<string, string>;
        };
        expect(pkg.devDependencies.react).toBeDefined();
      },
    },
    {
      label: "web --singlefile --game",
      args: ["new", "arcade-one", "--web", "--game", "--singlefile", "--no-remote"],
      expectedTemplate: "web",
      expectedDb: "none",
      expectedPort: 8080,
      check: (dir) => {
        expect(readFileSync(join(dir, "vite.config.ts"), "utf8")).toContain("viteSingleFile");
        expect(readFileSync(join(dir, "docs/CRAFT.md"), "utf8")).toContain("Browser Game");
      },
    },
    {
      label: "app default",
      args: ["new", "notes-app", "--app", "--tool", "--no-remote"],
      expectedTemplate: "app",
      expectedDb: "none",
      expectedPort: 3000,
      check: (dir) => {
        expect(existsSync(join(dir, "src/client/App.tsx"))).toBe(true);
        const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
          dependencies: Record<string, string>;
          devDependencies: Record<string, string>;
        };
        expect(pkg.dependencies.hono).toBeDefined();
        expect(pkg.dependencies.react).toBeUndefined();
        expect(pkg.devDependencies.react).toBeDefined();
        expect(readFileSync(join(dir, "src/server/index.ts"), "utf8")).toContain(
          "x-dockyard-user-email",
        );
      },
    },
    {
      label: "app --db",
      args: ["new", "journal-db", "--app", "--db", "--no-remote"],
      expectedTemplate: "app",
      expectedDb: "sqlite",
      expectedPort: 3000,
      check: (dir) => {
        expect(existsSync(join(dir, "src/server/db.ts"))).toBe(true);
        const dbCode = readFileSync(join(dir, "src/server/db.ts"), "utf8");
        expect(dbCode).toContain("PRAGMA journal_mode = WAL;");
        expect(dbCode).toContain("/data/app.db");
        const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
          dependencies: Record<string, string>;
        };
        expect(pkg.dependencies["drizzle-orm"]).toBeDefined();
      },
    },
    {
      label: "app --ws --vanilla --custom",
      args: ["new", "live-board", "--app", "--ws", "--vanilla", "--custom", "--no-remote"],
      expectedTemplate: "app",
      expectedDb: "none",
      expectedPort: 3000,
      check: (dir) => {
        expect(existsSync(join(dir, "src/client/main.ts"))).toBe(true);
        expect(existsSync(join(dir, "src/client/App.tsx"))).toBe(false);
        expect(readFileSync(join(dir, "src/server/index.ts"), "utf8")).toContain("websocket:");
        expect(readFileSync(join(dir, "docs/CRAFT.md"), "utf8")).toContain("Polyglot");
      },
    },
  ];

  for (const variant of variants) {
    it(`scaffolds valid Dockyard repo for "${variant.label}"`, async () => {
      const outDir = join(tempDir, variant.label.replace(/[^a-z0-9]+/gi, "-"));
      const { ctx, stderr } = createTestContext();
      const code = await runCli([...variant.args, "--dir", outDir], ctx);
      expect(code).toBe(0);
      expect(stderr).toEqual([]);

      const parsed = parseAppYaml(readFileSync(join(outDir, "app.yaml"), "utf8"));
      expect(parsed.schema).toBe(1);
      expect(parsed.runtime.port).toBe(variant.expectedPort);
      expect(parsed.runtime.healthcheck).toBe("/healthz");
      expect(parsed.runtime.db).toBe(variant.expectedDb);
      expect(parsed.template.id).toBe(variant.expectedTemplate);

      expect(readFileSync(join(outDir, ".gitattributes"), "utf8")).toContain("eol=lf");
      expect(existsSync(join(outDir, "AGENTS.md"))).toBe(true);
      expect(existsSync(join(outDir, "docs/CRAFT.md"))).toBe(true);
      const ciYml = readFileSync(join(outDir, ".github/workflows/ci.yml"), "utf8");
      expect(ciYml).toContain("reusable-gitleaks.yml@main");
      expect(ciYml).toContain("reusable-guardrails.yml@main");
      expect(ciYml).toContain("reusable-docker-smoke.yml@main");

      variant.check(outDir);
    });
  }
});

describe("@dockyard/cli API & workflow commands", () => {
  it("runs device-login flow on init, saves 0600 credentials, and installs pre-push hook", async () => {
    let pollCount = 0;
    const fetchFn: FetchFn = async (url) => {
      if (url.endsWith("/api/cli/auth/start")) {
        return Response.json(
          { code: "ABCD1234", expiresAt: "2030-01-01T00:00:00.000Z" },
          { status: 201 },
        );
      }
      if (url.endsWith("/api/cli/auth/poll/ABCD1234")) {
        pollCount++;
        if (pollCount === 1) {
          return Response.json({ status: "pending" });
        }
        return Response.json({ status: "approved", token: "dockyard_cli_testtoken123" });
      }
      if (url.endsWith("/api/system/settings")) {
        return Response.json({ config: { domain: "factory.example.com", mode: "cloudflare" } });
      }
      if (url.endsWith("/healthz")) {
        return Response.json({ ok: true, mode: "cloudflare" });
      }
      return new Response("not found", { status: 404 });
    };

    const { ctx, stdout } = createTestContext({ fetchFn });
    const code = await runCli(["init", "--url", "https://hq.factory.example.com"], ctx);
    expect(code).toBe(0);
    expect(stdout.join("\n")).toContain("https://hq.factory.example.com/cli-auth?code=ABCD1234");

    const saved = loadCliConfig(ctx.configPath ?? "");
    expect(saved?.hqUrl).toBe("https://hq.factory.example.com");
    expect(saved?.token).toBe("dockyard_cli_testtoken123");
    expect(saved?.domain).toBe("factory.example.com");

    const mode = statSync(ctx.configPath ?? "").mode & 0o777;
    expect(mode).toBe(0o600);
    expect(existsSync(join(tempDir, "xdg", "dockyard", "hooks", "pre-push"))).toBe(true);
  });

  it("supports config export and config import with schema validation", async () => {
    const sampleSnapshot = createPortableConfigSnapshot({
      exportedAt: "2026-12-23T00:00:00.000Z",
      system: {
        mode: "local",
        domain: "localhost",
        ownerEmail: "owner@example.com",
        defaultWorkflowMode: "maker",
        lanDirect: false,
        remotePentestEnabled: false,
        backupConfig: {
          enabled: false,
          provider: "local",
          scheduleCron: "0 3 * * *",
          retentionDays: 30,
        },
        alertConfig: {
          enabled: false,
          channels: [],
          notifyOnDeployFailure: true,
          notifyOnBackupFailure: true,
          notifyOnHighSeverityFinding: true,
        },
        r2Config: { enabled: false },
      },
      addressBookGroups: [{ slug: "friends", name: "Friends", emails: ["a@example.com"] }],
      apps: [],
    });

    let importedBody: unknown = null;
    const fetchFn: FetchFn = async (url, init) => {
      if (url.endsWith("/api/system/config/export")) {
        return Response.json(sampleSnapshot);
      }
      if (url.endsWith("/api/system/config/import") && init?.method === "POST") {
        importedBody = JSON.parse(String(init.body));
        return Response.json({ ok: true, importedApps: 0, importedGroups: 1 });
      }
      return new Response("not found", { status: 404 });
    };

    const { ctx, stdout } = createTestContext({ fetchFn });
    saveCliConfig(ctx.configPath ?? "", {
      hqUrl: "http://hq.localhost:8080",
      token: "dockyard_cli_tok",
      updatedAt: "2026-12-23T00:00:00.000Z",
    });

    const outPath = join(tempDir, "exported.json");
    expect(await runCli(["config", "export", "-o", outPath], ctx)).toBe(0);
    expect(existsSync(outPath)).toBe(true);

    expect(await runCli(["config", "import", outPath], ctx)).toBe(0);
    expect(importedBody).toMatchObject({ version: 1, addressBookGroups: [{ slug: "friends" }] });
    expect(stdout.join("\n")).toContain("Imported config snapshot: 0 app(s), 1 group(s).");
  });

  it("handles status, logs, rollback, publish, doctor, upgrade, and unlock", async () => {
    const fetchFn: FetchFn = async (url, init) => {
      if (url.endsWith("/api/apps")) {
        return Response.json({
          apps: [
            {
              slug: "demo",
              status: "live",
              visibility: "private",
              liveSha: "abc12345",
              appUrl: "http://demo.localhost",
            },
          ],
        });
      }
      if (url.endsWith("/api/apps/demo")) {
        return Response.json({
          app: {
            slug: "demo",
            status: "live",
            visibility: "private",
            workflowMode: "maker",
            liveSha: "abc12345",
            repoOwner: "me",
            repoName: "demo",
          },
          primaryUrl: "http://demo.localhost",
        });
      }
      if (url.includes("/api/apps/demo/logs/stream")) {
        return new Response("event: log\ndata: line-1\n\nevent: eof\ndata: end\n\n", {
          status: 200,
        });
      }
      if (url.includes("/api/apps/demo/logs")) {
        return Response.json({ logs: "hello from container" });
      }
      if (url.endsWith("/api/apps/demo/rollback") && init?.method === "POST") {
        return Response.json({ ok: true, restoredImageTag: "dockyard/demo:prev" });
      }
      if (url.endsWith("/api/apps/demo/publish") && init?.method === "POST") {
        return Response.json({ ok: true, mergeSha: "def67890" });
      }
      if (url.endsWith("/api/doctor")) {
        return Response.json({
          ok: true,
          version: "0.1.0",
          mode: "local",
          checks: [{ id: "docker", ok: true, summary: "Docker 29 ok" }],
        });
      }
      if (url.endsWith("/api/system/upgrade") && init?.method === "POST") {
        return Response.json({ ok: true }, { status: 202 });
      }
      return new Response("not found", { status: 404 });
    };

    const { ctx, stdout } = createTestContext({ fetchFn });
    saveCliConfig(ctx.configPath ?? "", {
      hqUrl: "http://hq.localhost:8080",
      token: "dockyard_cli_tok",
      updatedAt: "2026-12-23T00:00:00.000Z",
    });

    expect(await runCli(["status"], ctx)).toBe(0);
    expect(await runCli(["status", "demo"], ctx)).toBe(0);
    expect(await runCli(["logs", "demo"], ctx)).toBe(0);
    expect(await runCli(["logs", "demo", "--follow"], ctx)).toBe(0);
    expect(await runCli(["rollback", "demo", "--backup", "bkp_1"], ctx)).toBe(0);
    expect(await runCli(["publish", "demo"], ctx)).toBe(0);
    expect(await runCli(["doctor"], ctx)).toBe(0);
    expect(await runCli(["upgrade", "ghcr.io/milankablar/dockyard:v1.0.0"], ctx)).toBe(0);
    expect(await runCli(["unlock"], ctx)).toBe(0);

    const output = stdout.join("\n");
    expect(output).toContain("hello from container");
    expect(output).toContain("line-1");
    expect(output).toContain('Rolled back "demo" to dockyard/demo:prev.');
    expect(output).toContain('Published "demo" live');
    expect(output).toContain("Docker 29 ok");
    expect(output).toContain("ghcr.io/milankablar/dockyard:v1.0.0");
  });

  it("validates required env vars in dockyard dev", async () => {
    writeFileSync(
      join(tempDir, "app.yaml"),
      `schema: 1
name: env-check
runtime:
  port: 3000
  healthcheck: /healthz
  db: none
  memory: 256m
env:
  required: [STRIPE_KEY]
`,
    );
    const { ctx, stderr } = createTestContext();
    const code = await runCli(["dev"], ctx);
    expect(code).toBe(1);
    expect(stderr.join("\n")).toContain("STRIPE_KEY");
  });
});
