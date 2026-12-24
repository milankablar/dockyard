import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseAppYaml } from "@dockyard/core";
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
  it("parses the 7 streamlined core commands and flags accurately", () => {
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
    expect(parseCliArgs(["dev"])).toEqual({ kind: "dev" });
    expect(parseCliArgs(["deploy", "tracker", "--preview", "--branch", "feat-1"])).toEqual({
      kind: "deploy",
      slug: "tracker",
      preview: true,
      branch: "feat-1",
    });
    expect(parseCliArgs(["status", "tracker"])).toEqual({
      kind: "status",
      slug: "tracker",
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
  });

  it("rejects removed legacy commands and invalid flag combinations", () => {
    expect(() => parseCliArgs(["new", "hq", "--web"])).toThrow(CliUsageError);
    expect(() => parseCliArgs(["new", "demo", "--web", "--db"])).toThrow(CliUsageError);
    expect(() => parseCliArgs(["new", "demo", "--app", "--singlefile"])).toThrow(CliUsageError);
    expect(() => parseCliArgs(["new", "demo", "--app", "--react", "--vanilla"])).toThrow(
      CliUsageError,
    );
    expect(() => parseCliArgs(["save"])).toThrow(CliUsageError);
    expect(() => parseCliArgs(["publish"])).toThrow(CliUsageError);
    expect(() => parseCliArgs(["doctor"])).toThrow(CliUsageError);
    expect(() => parseCliArgs(["config", "export"])).toThrow(CliUsageError);
    expect(() => parseCliArgs(["upgrade"])).toThrow(CliUsageError);
    expect(() => parseCliArgs(["unlock"])).toThrow(CliUsageError);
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
        expect(readFileSync(join(dir, "index.html"), "utf8")).toContain(
          '<script src="/__dockyard/feedback.js" defer></script>',
        );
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
        const craft = readFileSync(join(dir, "docs/CRAFT.md"), "utf8");
        expect(craft).toContain("Browser Game");
        expect(craft).toContain("window.dockyardFeedback?.open()");
        expect(readFileSync(join(dir, "index.html"), "utf8")).toContain(
          '<script src="/__dockyard/feedback.js" data-mode="manual" defer></script>',
        );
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
        expect(readFileSync(join(dir, "index.html"), "utf8")).toContain(
          '<script src="/__dockyard/feedback.js" defer></script>',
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
      expect(parsed.feedback).toBe(true);
      expect(parsed.runtime.port).toBe(variant.expectedPort);
      expect(parsed.runtime.healthcheck).toBe("/healthz");
      expect(parsed.runtime.db).toBe(variant.expectedDb);
      expect(parsed.template.id).toBe(variant.expectedTemplate);

      expect(readFileSync(join(outDir, ".gitattributes"), "utf8")).toContain("eol=lf");
      expect(existsSync(join(outDir, "AGENTS.md"))).toBe(true);
      expect(existsSync(join(outDir, "docs/CRAFT.md"))).toBe(true);
      const ciYml = readFileSync(join(outDir, ".github/workflows/ci.yml"), "utf8");
      expect(ciYml).toContain("reusable-gitleaks.yml@v1");
      expect(ciYml).toContain("reusable-guardrails.yml@v1");
      expect(ciYml).toContain("reusable-docker-smoke.yml@v1");
      expect(ciYml).toContain("reusable-auto-merge.yml@v1");
      expect(ciYml).not.toContain("@main");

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

  it("handles deploy (fast prod, proper PR gate, preview), status, logs, and rollback", async () => {
    const deployBodies: unknown[] = [];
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
            deployGate: "fast",
            liveSha: "abc12345",
            repoOwner: "me",
            repoName: "demo",
          },
          primaryUrl: "http://demo.localhost",
        });
      }
      if (url.endsWith("/api/apps/strict-app")) {
        return Response.json({
          app: {
            slug: "strict-app",
            status: "live",
            visibility: "private",
            deployGate: "proper",
            defaultBranch: "main",
            liveSha: "abc12345",
            repoOwner: "me",
            repoName: "strict-app",
          },
          primaryUrl: "http://strict-app.localhost",
        });
      }
      if (url.endsWith("/api/apps/demo/deploy") && init?.method === "POST") {
        deployBodies.push(JSON.parse(String(init.body)));
        return Response.json({ ok: true, result: { status: "live" } });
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
    expect(await runCli(["deploy", "demo"], ctx)).toBe(0);
    expect(await runCli(["deploy", "demo", "--preview", "--branch", "feat-x"], ctx)).toBe(0);
    expect(await runCli(["deploy", "strict-app"], ctx)).toBe(0);
    expect(await runCli(["logs", "demo"], ctx)).toBe(0);
    expect(await runCli(["logs", "demo", "--follow"], ctx)).toBe(0);
    expect(await runCli(["rollback", "demo", "--backup", "bkp_1"], ctx)).toBe(0);

    expect(deployBodies).toEqual([{ target: "prod" }, { target: "preview", branch: "feat-x" }]);

    const output = stdout.join("\n");
    expect(output).toContain("gate=fast");
    expect(output).toContain('Deployed "demo" live');
    expect(output).toContain('Preview deployed for "demo" (branch: feat-x)');
    expect(output).toContain("https://github.com/me/strict-app/compare/main...draft");
    expect(output).toContain("hello from container");
    expect(output).toContain("line-1");
    expect(output).toContain('Rolled back "demo" to dockyard/demo:prev.');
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
