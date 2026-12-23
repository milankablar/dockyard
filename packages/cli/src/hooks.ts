import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExecFn } from "./types.ts";

export const DOCKYARD_HOOK_MARKER = "# DOCKYARD-PRE-PUSH-GUARD-V1";

/**
 * Cross-platform POSIX sh pre-push hook (works on Linux, macOS, and Windows Git Bash).
 * 1. Blocks direct `git push` to `refs/heads/main`.
 * 2. Runs local `gitleaks` secret detection when available.
 */
export const PRE_PUSH_HOOK_SCRIPT = `#!/bin/sh
${DOCKYARD_HOOK_MARKER}
set -e

while read local_ref local_sha remote_ref remote_sha; do
  if [ "$remote_ref" = "refs/heads/main" ]; then
    echo "[dockyard] Direct push to 'main' is blocked by safety hook." >&2
    echo "[dockyard] Push to 'draft' (dockyard save) or open a Pull Request instead." >&2
    exit 1
  fi
done

if command -v gitleaks >/dev/null 2>&1; then
  gitleaks detect --no-banner --source . --redact
fi
`;

export function installPrePushHookInDir(hooksDir: string): string {
  mkdirSync(hooksDir, { recursive: true });
  const hookPath = join(hooksDir, "pre-push");
  writeFileSync(hookPath, PRE_PUSH_HOOK_SCRIPT, { encoding: "utf8", mode: 0o755 });
  try {
    chmodSync(hookPath, 0o755);
  } catch {
    // Windows filesystems may ignore POSIX chmod
  }
  return hookPath;
}

export function isDockyardHookInstalled(hooksDir: string): boolean {
  const hookPath = join(hooksDir, "pre-push");
  if (!existsSync(hookPath)) {
    return false;
  }
  try {
    return readFileSync(hookPath, "utf8").includes(DOCKYARD_HOOK_MARKER);
  } catch {
    return false;
  }
}

export function resolveDefaultGlobalHooksDir(
  env: Record<string, string | undefined> = process.env,
): string {
  const baseDir = env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(baseDir, "dockyard", "hooks");
}

/**
 * Installs Dockyard's pre-push safety hook into a specific repo's `.git/hooks/pre-push`
 * without overriding an existing global `core.hooksPath` if the user already has one.
 */
export function installRepoPrePushHook(repoDir: string): string | null {
  const gitDir = join(repoDir, ".git");
  if (!existsSync(gitDir)) {
    return null;
  }
  return installPrePushHookInDir(join(gitDir, "hooks"));
}

/**
 * Ensures global pre-push safety hook is installed if no custom `core.hooksPath` is already set.
 */
export async function ensureGlobalPrePushHook(
  execFn: ExecFn,
  env: Record<string, string | undefined>,
): Promise<{ hookPath: string; status: "installed" | "existing_custom" }> {
  const check = await execFn(["git", "config", "--global", "--get", "core.hooksPath"], { env });
  const existingPath = check.exitCode === 0 ? check.stdout.trim() : "";

  if (existingPath && !isDockyardHookInstalled(existingPath)) {
    // Respect existing custom global hooksPath (e.g. organization/codebox hooks)
    return { hookPath: join(existingPath, "pre-push"), status: "existing_custom" };
  }

  const targetDir = existingPath || resolveDefaultGlobalHooksDir(env);
  const hookPath = installPrePushHookInDir(targetDir);
  if (!existingPath) {
    await execFn(["git", "config", "--global", "core.hooksPath", targetDir], { env });
  }
  return { hookPath, status: "installed" };
}
