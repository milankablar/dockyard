import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { CliConfig } from "./types.ts";

export function resolveConfigPath(
  env: Record<string, string | undefined> = process.env,
  explicitPath?: string,
): string {
  if (explicitPath) {
    return explicitPath;
  }
  if (env.DOCKYARD_CONFIG_PATH) {
    return env.DOCKYARD_CONFIG_PATH;
  }
  const baseDir = env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(baseDir, "dockyard", "config.json");
}

export function loadCliConfig(configPath: string): CliConfig | null {
  if (!existsSync(configPath)) {
    return null;
  }
  try {
    const raw = JSON.parse(readFileSync(configPath, "utf8")) as Partial<CliConfig>;
    if (typeof raw.hqUrl !== "string" || raw.hqUrl.trim().length === 0) {
      return null;
    }
    return {
      hqUrl: raw.hqUrl.replace(/\/+$/, ""),
      token: typeof raw.token === "string" ? raw.token : undefined,
      domain: typeof raw.domain === "string" ? raw.domain : undefined,
      mode: raw.mode === "cloudflare" ? "cloudflare" : raw.mode === "local" ? "local" : undefined,
      updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

export function saveCliConfig(configPath: string, config: CliConfig): void {
  const dir = dirname(configPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const normalized: CliConfig = {
    ...config,
    hqUrl: config.hqUrl.replace(/\/+$/, ""),
    updatedAt: config.updatedAt || new Date().toISOString(),
  };
  writeFileSync(configPath, `${JSON.stringify(normalized, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  try {
    chmodSync(configPath, 0o600);
  } catch {
    // Windows filesystems may ignore POSIX chmod
  }
}
