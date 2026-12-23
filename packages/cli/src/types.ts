export const CLI_VERSION = "0.1.0";

export interface CliConfig {
  hqUrl: string;
  token?: string;
  domain?: string;
  mode?: "local" | "cloudflare";
  updatedAt: string;
}

export interface CliIo {
  stdout(line: string): void;
  stderr(line: string): void;
}

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type ExecFn = (
  cmd: string[],
  opts?: { cwd?: string; env?: Record<string, string | undefined>; inheritStdio?: boolean },
) => Promise<ExecResult>;

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export interface CliRuntimeContext {
  cwd: string;
  env: Record<string, string | undefined>;
  configPath?: string;
  io: CliIo;
  fetchFn: FetchFn;
  execFn: ExecFn;
  sleepMs: (ms: number) => Promise<void>;
}

export type StarterTemplateId = "web" | "app";
export type StarterArchetype = "game" | "tool" | "website" | "custom";

export interface NewCommandOptions {
  slug: string;
  template: StarterTemplateId;
  archetype: StarterArchetype;
  db: boolean;
  ws: boolean;
  react: boolean;
  vanilla: boolean;
  singlefile: boolean;
  dir?: string;
  noRemote: boolean;
}

export type CliCommand =
  | { kind: "help" }
  | { kind: "version" }
  | { kind: "init"; url?: string; deviceName?: string }
  | { kind: "new"; options: NewCommandOptions }
  | { kind: "clone"; slug: string; dir?: string }
  | { kind: "dev" }
  | { kind: "save"; message?: string }
  | { kind: "publish"; slug?: string }
  | { kind: "status"; slug?: string }
  | { kind: "logs"; slug: string; follow: boolean; tail?: number }
  | { kind: "rollback"; slug: string; backupId?: string }
  | { kind: "doctor" }
  | { kind: "config-export"; outFile?: string }
  | { kind: "config-import"; file: string }
  | { kind: "upgrade"; image: string }
  | { kind: "unlock"; containerName: string; ownerEmail?: string };
