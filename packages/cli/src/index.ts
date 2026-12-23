#!/usr/bin/env bun
import { runCli } from "./commands.ts";
import type { CliRuntimeContext, ExecResult } from "./types.ts";

export { parseCliArgs } from "./args.ts";
export { runCli } from "./commands.ts";
export { loadCliConfig, resolveConfigPath, saveCliConfig } from "./config.ts";
export { installPrePushHookInDir, installRepoPrePushHook } from "./hooks.ts";
export { scaffoldNewApp } from "./scaffolder.ts";

async function defaultExec(
  cmd: string[],
  opts: { cwd?: string; env?: Record<string, string | undefined>; inheritStdio?: boolean } = {},
): Promise<ExecResult> {
  const proc = Bun.spawn(cmd, {
    cwd: opts.cwd,
    env: opts.env,
    stdout: opts.inheritStdio ? "inherit" : "pipe",
    stderr: opts.inheritStdio ? "inherit" : "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    opts.inheritStdio || !proc.stdout ? Promise.resolve("") : new Response(proc.stdout).text(),
    opts.inheritStdio || !proc.stderr ? Promise.resolve("") : new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

export function createDefaultCliContext(): CliRuntimeContext {
  return {
    cwd: process.cwd(),
    env: process.env,
    io: {
      stdout: (line) => console.log(line),
      stderr: (line) => console.error(line),
    },
    fetchFn: (input, init) => fetch(input, init),
    execFn: defaultExec,
    sleepMs: (ms) => Bun.sleep(ms),
  };
}

if (import.meta.main) {
  const exitCode = await runCli(process.argv.slice(2), createDefaultCliContext());
  process.exit(exitCode);
}
