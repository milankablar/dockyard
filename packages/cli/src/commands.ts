import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { parseAppYaml, parsePortableConfigSnapshot } from "@dockyard/core";
import { CliUsageError, formatHelpText, parseCliArgs } from "./args.ts";
import { DockyardApiClient, DockyardApiError } from "./client.ts";
import { loadCliConfig, resolveConfigPath, saveCliConfig } from "./config.ts";
import {
  ensureGlobalPrePushHook,
  installRepoPrePushHook,
  isDockyardHookInstalled,
  resolveDefaultGlobalHooksDir,
} from "./hooks.ts";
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

        // Verify local prerequisites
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
        // Validate generated app.yaml strictly via @dockyard/core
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

      case "clone": {
        const { config } = requireConfig(ctx);
        const client = new DockyardApiClient(config, ctx.fetchFn);
        const detail = await client.requestJson<{
          app: { slug: string; repoOwner: string; repoName: string };
        }>(`/api/apps/${encodeURIComponent(cmd.slug)}`);

        const repoUrl = `https://github.com/${detail.app.repoOwner}/${detail.app.repoName}.git`;
        const targetDir = cmd.dir ? resolve(ctx.cwd, cmd.dir) : resolve(ctx.cwd, detail.app.slug);
        const cloned = await ctx.execFn(["git", "clone", repoUrl, targetDir], {
          cwd: ctx.cwd,
          env: ctx.env,
        });
        if (cloned.exitCode !== 0) {
          throw new Error(`git clone failed: ${cloned.stderr.trim() || cloned.stdout.trim()}`);
        }
        const hookPath = installRepoPrePushHook(targetDir);
        ctx.io.stdout(`Cloned ${repoUrl} into ${targetDir}`);
        if (hookPath) {
          ctx.io.stdout(`Installed pre-push safety hook at ${hookPath}`);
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

      case "save": {
        const appYaml = readLocalAppYaml(ctx.cwd);
        const slug = appYaml.name ?? "app";

        const branchRes = await ctx.execFn(["git", "rev-parse", "--abbrev-ref", "HEAD"], {
          cwd: ctx.cwd,
          env: ctx.env,
        });
        const currentBranch = branchRes.stdout.trim();
        if (currentBranch !== "draft") {
          const checkout = await ctx.execFn(["git", "checkout", "-B", "draft"], {
            cwd: ctx.cwd,
            env: ctx.env,
          });
          if (checkout.exitCode !== 0) {
            throw new Error(`Failed to switch to draft branch: ${checkout.stderr.trim()}`);
          }
        }

        const addRes = await ctx.execFn(["git", "add", "-A"], { cwd: ctx.cwd, env: ctx.env });
        if (addRes.exitCode !== 0) {
          throw new Error(`git add failed: ${addRes.stderr.trim()}`);
        }

        const statusRes = await ctx.execFn(["git", "status", "--porcelain"], {
          cwd: ctx.cwd,
          env: ctx.env,
        });
        if (statusRes.stdout.trim().length > 0) {
          const msg = cmd.message?.trim() || "chore: save draft";
          const commitRes = await ctx.execFn(["git", "commit", "-m", msg], {
            cwd: ctx.cwd,
            env: ctx.env,
          });
          if (commitRes.exitCode !== 0) {
            throw new Error(`git commit failed: ${commitRes.stderr.trim()}`);
          }
        }

        const pushRes = await ctx.execFn(["git", "push", "-u", "origin", "draft"], {
          cwd: ctx.cwd,
          env: ctx.env,
        });
        if (pushRes.exitCode !== 0) {
          throw new Error(`git push failed: ${pushRes.stderr.trim()}`);
        }

        const cfg = loadCliConfig(resolveConfigPath(ctx.env, ctx.configPath));
        const domain = cfg?.domain ?? "localhost";
        const scheme = cfg?.mode === "cloudflare" ? "https" : "http";
        const portSuffix = cfg?.mode === "cloudflare" ? "" : ":8080";
        ctx.io.stdout(`Saved draft branch for "${slug}".`);
        ctx.io.stdout(`Preview URL: ${scheme}://draft--${slug}.${domain}${portSuffix}`);
        return 0;
      }

      case "publish": {
        const { config } = requireConfig(ctx);
        const slug = cmd.slug ?? readLocalAppYaml(ctx.cwd).name;
        if (!slug) {
          throw new Error(
            'Specify a slug ("dockyard publish <slug>") or run inside an app directory with app.yaml.',
          );
        }
        const client = new DockyardApiClient(config, ctx.fetchFn);
        const detail = await client.requestJson<{
          app: { slug: string; workflowMode: "maker" | "pro"; repoOwner: string; repoName: string };
          primaryUrl: string;
        }>(`/api/apps/${encodeURIComponent(slug)}`);

        if (detail.app.workflowMode === "pro") {
          ctx.io.stdout(
            `App "${slug}" uses Pro Mode. Open a Pull Request to publish: https://github.com/${detail.app.repoOwner}/${detail.app.repoName}/compare/main...draft`,
          );
          return 0;
        }

        const res = await client.requestJson<{ ok: boolean; error?: string; mergeSha?: string }>(
          `/api/apps/${encodeURIComponent(slug)}/publish`,
          { method: "POST" },
        );
        if (!res.ok) {
          throw new Error(res.error ?? "Publish failed");
        }
        ctx.io.stdout(`Triggered publish for "${slug}". Waiting for live deployment...`);

        for (let attempt = 0; attempt < 40; attempt++) {
          const check = await client.requestJson<{
            app: { status: string; liveSha: string | null };
            primaryUrl: string;
          }>(`/api/apps/${encodeURIComponent(slug)}`);
          if (check.app.status === "live") {
            ctx.io.stdout(
              `Published "${slug}" live at ${check.primaryUrl} (sha: ${check.app.liveSha ?? "unknown"})`,
            );
            return 0;
          }
          await ctx.sleepMs(1_500);
        }

        ctx.io.stdout(`Publish in progress — check "dockyard status ${slug}" shortly.`);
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
              workflowMode: string;
              liveSha: string | null;
            };
            primaryUrl: string;
          }>(`/api/apps/${encodeURIComponent(cmd.slug)}`);
          ctx.io.stdout(
            `${detail.app.slug}  status=${detail.app.status}  visibility=${detail.app.visibility}  workflow=${detail.app.workflowMode}  sha=${detail.app.liveSha ?? "-"}`,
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

      case "doctor": {
        const [gitCheck, bunCheck, gitleaksCheck, hooksRes] = await Promise.all([
          checkBinary(ctx, "git", ["--version"]),
          checkBinary(ctx, "bun", ["--version"]),
          checkBinary(ctx, "gitleaks", ["version"]),
          ctx.execFn(["git", "config", "--global", "--get", "core.hooksPath"], { env: ctx.env }),
        ]);

        const globalHooksPath = hooksRes.exitCode === 0 ? hooksRes.stdout.trim() : "";
        const hookOk =
          Boolean(globalHooksPath) ||
          isDockyardHookInstalled(resolveDefaultGlobalHooksDir(ctx.env));

        ctx.io.stdout("Local Workstation Checks:");
        ctx.io.stdout(`  [${gitCheck.ok ? "OK" : "FAIL"}] git: ${gitCheck.version}`);
        ctx.io.stdout(`  [${bunCheck.ok ? "OK" : "FAIL"}] bun: ${bunCheck.version}`);
        ctx.io.stdout(`  [${gitleaksCheck.ok ? "OK" : "WARN"}] gitleaks: ${gitleaksCheck.version}`);
        ctx.io.stdout(
          `  [${hookOk ? "OK" : "WARN"}] pre-push safety hook: ${globalHooksPath || (hookOk ? resolveDefaultGlobalHooksDir(ctx.env) : "not installed")}`,
        );

        let allOk = gitCheck.ok && bunCheck.ok;
        const cfg = loadCliConfig(resolveConfigPath(ctx.env, ctx.configPath));
        if (cfg) {
          ctx.io.stdout("");
          ctx.io.stdout(`Server Checks (${cfg.hqUrl}):`);
          const client = new DockyardApiClient(cfg, ctx.fetchFn);
          const remote = await client.requestJson<{
            ok: boolean;
            version: string;
            mode: string;
            checks: Array<{ id: string; ok: boolean; summary: string }>;
          }>("/api/doctor");

          for (const check of remote.checks) {
            ctx.io.stdout(`  [${check.ok ? "OK" : "FAIL"}] ${check.id}: ${check.summary}`);
          }
          allOk = allOk && remote.ok;
        } else {
          ctx.io.stdout("");
          ctx.io.stdout('Server Checks: not connected (run "dockyard init --url <hqUrl>").');
        }
        return allOk ? 0 : 1;
      }

      case "config-export": {
        const { config } = requireConfig(ctx);
        const client = new DockyardApiClient(config, ctx.fetchFn);
        const snapshot = await client.requestJson<unknown>("/api/system/config/export");
        const formatted = `${JSON.stringify(snapshot, null, 2)}\n`;
        if (cmd.outFile) {
          const outPath = resolve(ctx.cwd, cmd.outFile);
          writeFileSync(outPath, formatted, "utf8");
          ctx.io.stdout(`Exported Dockyard portable config to ${outPath}`);
        } else {
          ctx.io.stdout(formatted.trimEnd());
        }
        return 0;
      }

      case "config-import": {
        const { config } = requireConfig(ctx);
        const filePath = resolve(ctx.cwd, cmd.file);
        if (!existsSync(filePath)) {
          throw new Error(`Config file not found: ${filePath}`);
        }
        const raw = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
        // Validate portable IaC schema client-side before sending
        const snapshot = parsePortableConfigSnapshot(raw);
        const client = new DockyardApiClient(config, ctx.fetchFn);
        const res = await client.requestJson<{
          ok: boolean;
          importedApps: number;
          importedGroups: number;
        }>("/api/system/config/import", {
          method: "POST",
          body: snapshot,
        });
        ctx.io.stdout(
          `Imported config snapshot: ${res.importedApps} app(s), ${res.importedGroups} group(s).`,
        );
        return 0;
      }

      case "upgrade": {
        const { config } = requireConfig(ctx);
        const client = new DockyardApiClient(config, ctx.fetchFn);
        await client.requestJson<{ ok: boolean }>("/api/system/upgrade", {
          method: "POST",
          body: { targetImage: cmd.image },
        });
        ctx.io.stdout(`Crash-safe control-plane upgrade started for ${cmd.image}.`);
        return 0;
      }

      case "unlock": {
        const emailFlag = cmd.ownerEmail ? ` --owner-email ${cmd.ownerEmail}` : "";
        const dockerArgs = [
          "docker",
          "exec",
          cmd.containerName,
          "bun",
          "run",
          "/app/server.js",
          "--unlock",
          ...(cmd.ownerEmail ? ["--owner-email", cmd.ownerEmail] : []),
        ];
        const res = await ctx.execFn(dockerArgs, { cwd: ctx.cwd, env: ctx.env });
        if (res.exitCode === 0) {
          ctx.io.stdout(res.stdout.trim());
          return 0;
        }
        ctx.io.stdout("Break-Glass Owner Recovery:");
        ctx.io.stdout("Run this command on the Dockyard host:");
        ctx.io.stdout(
          `  docker exec ${cmd.containerName} bun run /app/server.js --unlock${emailFlag}`,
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
