import { existsSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { normalizeDeployGate, parseAppYaml } from "@dockyard/core";
import { CliUsageError, formatHelpText, parseCliArgs } from "./args.ts";
import { DockyardApiClient, DockyardApiError } from "./client.ts";
import { loadCliConfig, resolveConfigPath, saveCliConfig } from "./config.ts";
import { ensureGlobalPrePushHook } from "./hooks.ts";
import { scaffoldNewApp } from "./scaffolder.ts";
import { CLI_VERSION, type CliConfig, type CliRuntimeContext } from "./types.ts";

async function checkBinary(
  ctx: CliRuntimeContext,
  bin: string,
  versionArgs: string[],
): Promise<{ ok: boolean; version: string }> {
  try {
    const res = await ctx.execFn([bin, ...versionArgs], { env: ctx.env });
    if (res.exitCode === 0) {
      const line = (res.stdout || res.stderr).trim().split("\n")[0] ?? "installed";
      return { ok: true, version: line };
    }
    return { ok: false, version: "not found" };
  } catch {
    return { ok: false, version: "not found" };
  }
}

function readLocalAppYaml(cwd: string) {
  const yamlPath = join(cwd, "app.yaml");
  if (!existsSync(yamlPath)) {
    throw new Error(`app.yaml not found in ${cwd}`);
  }
  return parseAppYaml(readFileSync(yamlPath, "utf8"));
}

function requireConfig(ctx: CliRuntimeContext): { config: CliConfig; configPath: string } {
  const configPath = resolveConfigPath(ctx.env, ctx.configPath);
  const config = loadCliConfig(configPath);
  if (!config) {
    throw new Error(
      `Not connected to a Dockyard server. Run "dockyard init --url <hqUrl>" first (config: ${configPath}).`,
    );
  }
  return { config, configPath };
}

export async function runCli(argv: string[], ctx: CliRuntimeContext): Promise<number> {
  try {
    const cmd = parseCliArgs(argv);

    switch (cmd.kind) {
      case "help":
        ctx.io.stdout(formatHelpText());
        return 0;

      case "version":
        ctx.io.stdout(`dockyard v${CLI_VERSION}`);
        return 0;

      case "init": {
        const configPath = resolveConfigPath(ctx.env, ctx.configPath);
        const existing = loadCliConfig(configPath);
        const hqUrl = (cmd.url ?? existing?.hqUrl ?? "http://hq.localhost:8080").replace(
          /\/+$/,
          "",
        );
        const deviceName = cmd.deviceName ?? hostname();

        ctx.io.stdout(`Connecting to Dockyard HQ at ${hqUrl}...`);
        const client = new DockyardApiClient({ hqUrl }, ctx.fetchFn);

        const started = await client.requestJson<{
          code: string;
          expiresAt: string;
          verificationPath?: string;
        }>("/api/cli/auth/start", {
          method: "POST",
          body: { deviceName },
        });

        const verifyUrl = `${hqUrl}/cli-auth?code=${encodeURIComponent(started.code)}`;
        ctx.io.stdout("");
        ctx.io.stdout(`Verification code: ${started.code}`);
        ctx.io.stdout(`Open in browser to approve: ${verifyUrl}`);
        ctx.io.stdout("Waiting for approval...");

        let issuedToken: string | undefined;
        for (let attempt = 0; attempt < 120; attempt++) {
          const poll = await client.requestJson<{
            status: "pending" | "approved" | "expired" | "not_found";
            token?: string;
          }>(`/api/cli/auth/poll/${encodeURIComponent(started.code)}`);

          if (poll.status === "approved" && poll.token) {
            issuedToken = poll.token;
            break;
          }
          if (poll.status === "expired" || poll.status === "not_found") {
            throw new Error(`Device login code ${poll.status}. Please run "dockyard init" again.`);
          }
          await ctx.sleepMs(1_500);
        }

        if (!issuedToken) {
          throw new Error("Timed out waiting for CLI device approval.");
        }

        const authedClient = new DockyardApiClient({ hqUrl, token: issuedToken }, ctx.fetchFn);
        const health = await authedClient
          .requestJson<{ mode?: "local" | "cloudflare" }>("/healthz")
          .catch(() => ({ mode: undefined }));
        const settings = await authedClient
          .requestJson<{ config?: { domain?: string; mode?: "local" | "cloudflare" } }>(
            "/api/system/settings",
          )
          .catch(() => null);

        saveCliConfig(configPath, {
          hqUrl,
          token: issuedToken,
          domain: settings?.config?.domain,
          mode: settings?.config?.mode ?? health.mode,
          updatedAt: new Date().toISOString(),
        });
        ctx.io.stdout(`Credentials saved to ${configPath} (0600).`);

        const [gitCheck, bunCheck, gitleaksCheck] = await Promise.all([
          checkBinary(ctx, "git", ["--version"]),
          checkBinary(ctx, "bun", ["--version"]),
          checkBinary(ctx, "gitleaks", ["version"]),
        ]);
        ctx.io.stdout(`  git:      ${gitCheck.ok ? "OK" : "MISSING"} (${gitCheck.version})`);
        ctx.io.stdout(`  bun:      ${bunCheck.ok ? "OK" : "MISSING"} (${bunCheck.version})`);
        ctx.io.stdout(
          `  gitleaks: ${gitleaksCheck.ok ? "OK" : "MISSING"} (${gitleaksCheck.version})`,
        );

        const hook = await ensureGlobalPrePushHook(ctx.execFn, ctx.env);
        ctx.io.stdout(
          hook.status === "installed"
            ? `Pre-push safety hook installed at ${hook.hookPath}`
            : `Existing custom Git hooks path detected (${hook.hookPath}); left untouched.`,
        );
        return 0;
      }

      case "new": {
        const result = scaffoldNewApp(cmd.options, ctx.cwd, ctx.env.DOCKYARD_GUIDES_DIR);
        const parsed = parseAppYaml(readFileSync(join(result.targetDir, "app.yaml"), "utf8"));
        ctx.io.stdout(
          `Scaffolded ${parsed.name ?? cmd.options.slug} (${cmd.options.template}/${cmd.options.archetype}) in ${result.targetDir}`,
        );
        ctx.io.stdout(
          `Created ${result.files.length} files (including app.yaml, Dockerfile, docs/CRAFT.md, .github/workflows/ci.yml).`,
        );

        if (!cmd.options.noRemote) {
          const configPath = resolveConfigPath(ctx.env, ctx.configPath);
          const cfg = loadCliConfig(configPath);
          if (cfg) {
            const client = new DockyardApiClient(cfg, ctx.fetchFn);
            try {
              await client.requestJson("/api/apps", {
                method: "POST",
                body: {
                  source: "starter",
                  slug: cmd.options.slug,
                  db: cmd.options.db ? "sqlite" : "none",
                  templateId: cmd.options.template,
                  archetype: cmd.options.archetype,
                  createGitHubRepo: false,
                  deployNow: false,
                },
              });
              ctx.io.stdout(`Registered "${cmd.options.slug}" on Dockyard HQ (${cfg.hqUrl}).`);
            } catch (error) {
              ctx.io.stderr(
                `Warning: could not register app on Dockyard HQ (${error instanceof Error ? error.message : String(error)}). Continuing locally.`,
              );
            }
          }
        }
        return 0;
      }

      case "dev": {
        const appYaml = readLocalAppYaml(ctx.cwd);
        const missing = appYaml.env.required.filter((name) => !ctx.env[name]);
        if (missing.length > 0) {
          throw new Error(
            `Missing required environment variables declared in app.yaml: ${missing.join(", ")}`,
          );
        }
        ctx.io.stdout(
          `Validated app.yaml (${appYaml.name ?? "app"}, port ${appYaml.runtime.port}, db: ${appYaml.runtime.db}). Starting dev server...`,
        );
        const run = await ctx.execFn(["bun", "run", "dev"], {
          cwd: ctx.cwd,
          env: { ...ctx.env, PORT: String(appYaml.runtime.port) },
          inheritStdio: true,
        });
        return run.exitCode;
      }

      case "deploy": {
        const { config } = requireConfig(ctx);
        const slug = cmd.slug ?? readLocalAppYaml(ctx.cwd).name;
        if (!slug) {
          throw new Error(
            'Specify a slug ("dockyard deploy <slug>") or run inside an app directory with app.yaml.',
          );
        }
        const client = new DockyardApiClient(config, ctx.fetchFn);
        const detail = await client.requestJson<{
          app: {
            slug: string;
            deployGate?: string;
            workflowMode?: string;
            repoOwner: string;
            repoName: string;
            defaultBranch?: string;
          };
          primaryUrl: string;
        }>(`/api/apps/${encodeURIComponent(slug)}`);

        const gate = normalizeDeployGate(detail.app.deployGate ?? detail.app.workflowMode);

        if (cmd.preview) {
          const branch = cmd.branch ?? "draft";
          const res = await client.requestJson<{
            ok: boolean;
            result?: { status?: string; errorCard?: { summary: string } };
          }>(`/api/apps/${encodeURIComponent(slug)}/deploy`, {
            method: "POST",
            body: { target: "preview", branch },
          });
          if (!res.ok) {
            throw new Error(res.result?.errorCard?.summary ?? "Preview deploy failed");
          }
          ctx.io.stdout(`Preview deployed for "${slug}" (branch: ${branch}).`);
          return 0;
        }

        if (gate === "proper") {
          const base = detail.app.defaultBranch ?? "main";
          const head = cmd.branch ?? "draft";
          ctx.io.stdout(
            `App "${slug}" uses the Proper deploy gate. Open and merge a Pull Request to deploy: https://github.com/${detail.app.repoOwner}/${detail.app.repoName}/compare/${base}...${head}`,
          );
          return 0;
        }

        const res = await client.requestJson<{
          ok: boolean;
          result?: { status?: string; errorCard?: { summary: string } };
          error?: string;
        }>(`/api/apps/${encodeURIComponent(slug)}/deploy`, {
          method: "POST",
          body: { target: "prod", ...(cmd.branch ? { branch: cmd.branch } : {}) },
        });
        if (!res.ok) {
          throw new Error(res.result?.errorCard?.summary ?? res.error ?? "Deploy failed");
        }
        ctx.io.stdout(`Deployed "${slug}" live at ${detail.primaryUrl}.`);
        return 0;
      }

      case "status": {
        const { config } = requireConfig(ctx);
        const client = new DockyardApiClient(config, ctx.fetchFn);
        if (cmd.slug) {
          const detail = await client.requestJson<{
            app: {
              slug: string;
              status: string;
              visibility: string;
              deployGate?: string;
              workflowMode?: string;
              liveSha: string | null;
            };
            primaryUrl: string;
          }>(`/api/apps/${encodeURIComponent(cmd.slug)}`);
          const gate = normalizeDeployGate(detail.app.deployGate ?? detail.app.workflowMode);
          ctx.io.stdout(
            `${detail.app.slug}  status=${detail.app.status}  visibility=${detail.app.visibility}  gate=${gate}  sha=${detail.app.liveSha ?? "-"}`,
          );
          ctx.io.stdout(`URL: ${detail.primaryUrl}`);
          return 0;
        }

        const list = await client.requestJson<{
          apps: Array<{
            slug: string;
            status: string;
            visibility: string;
            liveSha: string | null;
            appUrl: string;
          }>;
        }>("/api/apps");

        if (list.apps.length === 0) {
          ctx.io.stdout("No apps registered on Dockyard HQ yet.");
          return 0;
        }
        for (const app of list.apps) {
          ctx.io.stdout(
            `${app.slug.padEnd(20)} ${app.status.padEnd(10)} ${app.visibility.padEnd(8)} ${(app.liveSha ?? "-").slice(0, 8).padEnd(10)} ${app.appUrl}`,
          );
        }
        return 0;
      }

      case "logs": {
        const { config } = requireConfig(ctx);
        const client = new DockyardApiClient(config, ctx.fetchFn);
        if (cmd.follow) {
          const res = await client.requestRaw(
            `/api/apps/${encodeURIComponent(cmd.slug)}/logs/stream`,
            { accept: "text/event-stream" },
          );
          if (!res.ok) {
            throw new DockyardApiError(res.status, `Failed to stream logs (HTTP ${res.status})`);
          }
          const text = await res.text();
          for (const line of text.split("\n")) {
            if (line.startsWith("data: ")) {
              const payload = line.slice(6);
              if (payload !== "end") {
                ctx.io.stdout(payload);
              }
            }
          }
          return 0;
        }

        const tailQuery = cmd.tail ? `?tail=${cmd.tail}` : "";
        const data = await client.requestJson<{ logs: string }>(
          `/api/apps/${encodeURIComponent(cmd.slug)}/logs${tailQuery}`,
        );
        ctx.io.stdout(data.logs || "(no logs)");
        return 0;
      }

      case "rollback": {
        const { config } = requireConfig(ctx);
        const client = new DockyardApiClient(config, ctx.fetchFn);
        const res = await client.requestJson<{
          ok: boolean;
          restoredImageTag?: string;
          errorCard?: { summary: string };
        }>(`/api/apps/${encodeURIComponent(cmd.slug)}/rollback`, {
          method: "POST",
          body: cmd.backupId ? { backupId: cmd.backupId } : {},
        });
        if (!res.ok) {
          throw new Error(res.errorCard?.summary ?? "Rollback failed");
        }
        ctx.io.stdout(
          `Rolled back "${cmd.slug}"${res.restoredImageTag ? ` to ${res.restoredImageTag}` : ""}.`,
        );
        return 0;
      }
    }
  } catch (error) {
    if (error instanceof CliUsageError) {
      ctx.io.stderr(`Error: ${error.message}`);
      return 2;
    }
    if (error instanceof DockyardApiError) {
      ctx.io.stderr(`API Error (${error.status}): ${error.message}`);
      return 1;
    }
    ctx.io.stderr(`Error: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}
