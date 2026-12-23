import { isValidAppSlug } from "@dockyard/core";
import {
  CLI_VERSION,
  type CliCommand,
  type StarterArchetype,
  type StarterTemplateId,
} from "./types.ts";

export class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliUsageError";
  }
}

export function formatHelpText(): string {
  return `Dockyard CLI v${CLI_VERSION} — Personal Software Factory

Usage:
  dockyard <command> [options]

Commands:
  init [--url <hqUrl>]               Connect workstation to Dockyard HQ & install safety hooks
  new <slug> [flags]                 Scaffold a Dockyard-ready app repository
    --web | --app                    Choose starter (web = Caddy static, app = Bun+Hono+React)
    --game | --tool | --website | --custom   Select craft guide & archetype
    --db                             Enable bun:sqlite + Drizzle WAL in /data/app.db (app)
    --ws                             Enable native Bun WebSocket endpoint /ws (app)
    --react | --vanilla              Choose client flavor (web --react, app --vanilla)
    --singlefile                     Inline static bundle into single HTML file (web)
    --dir <path>                     Output directory (default: ./<slug>)
    --no-remote                      Skip registering remote app on Dockyard HQ
  clone <slug> [--dir <path>]        Clone a Dockyard app repo & install pre-push safety hook
  dev                                Validate app.yaml + env vars and start local dev server
  save [message]                     Maker Mode: ensure draft branch, commit & push preview
  publish [slug]                     Publish draft to production (or print PR link in Pro Mode)
  status [slug]                      Show fleet or single-app deployment status
  logs <slug> [--follow] [--tail N]  View or stream live application container logs
  rollback <slug> [--backup <id>]    Instant rollback to previous release (and optional backup)
  doctor                             Check local toolchain, safety hooks, and server health
  config export [-o <file>]          Export portable IaC config JSON (write-only key names)
  config import <file>               Import portable IaC config JSON into Dockyard HQ
  upgrade [image]                    Trigger crash-safe control-plane upgrade
  unlock [--owner-email <email>]     Break-glass owner recovery guidance / container command

Options:
  -h, --help                         Show this help message
  -v, --version                      Show CLI version`;
}

function readFlagValue(args: string[], index: number, flagName: string): string {
  const val = args[index + 1];
  if (!val || val.startsWith("-")) {
    throw new CliUsageError(`Missing value for ${flagName}`);
  }
  return val;
}

export function parseCliArgs(argv: string[]): CliCommand {
  if (argv.length === 0) {
    return { kind: "help" };
  }

  const first = argv[0];
  if (!first || first === "-h" || first === "--help" || first === "help") {
    return { kind: "help" };
  }
  if (first === "-v" || first === "--version" || first === "version") {
    return { kind: "version" };
  }

  const rest = argv.slice(1);
  if (rest.includes("-h") || rest.includes("--help")) {
    return { kind: "help" };
  }

  switch (first) {
    case "init": {
      let url: string | undefined;
      let deviceName: string | undefined;
      for (let i = 0; i < rest.length; i++) {
        const arg = rest[i];
        if (arg === "--url") {
          url = readFlagValue(rest, i, "--url");
          i++;
        } else if (arg === "--device") {
          deviceName = readFlagValue(rest, i, "--device");
          i++;
        } else if (arg && !arg.startsWith("-") && !url) {
          url = arg;
        } else {
          throw new CliUsageError(`Unknown option for init: ${arg}`);
        }
      }
      return { kind: "init", url, deviceName };
    }

    case "new": {
      let slug: string | undefined;
      let template: StarterTemplateId | undefined;
      let archetype: StarterArchetype | undefined;
      let db = false;
      let ws = false;
      let react = false;
      let vanilla = false;
      let singlefile = false;
      let dir: string | undefined;
      let noRemote = false;

      for (let i = 0; i < rest.length; i++) {
        const arg = rest[i];
        if (!arg) continue;
        if (arg === "--web") {
          template = "web";
        } else if (arg === "--app") {
          template = "app";
        } else if (arg === "--game") {
          archetype = "game";
        } else if (arg === "--tool") {
          archetype = "tool";
        } else if (arg === "--website") {
          archetype = "website";
        } else if (arg === "--custom") {
          archetype = "custom";
        } else if (arg === "--db") {
          db = true;
        } else if (arg === "--ws") {
          ws = true;
        } else if (arg === "--react") {
          react = true;
        } else if (arg === "--vanilla") {
          vanilla = true;
        } else if (arg === "--singlefile") {
          singlefile = true;
        } else if (arg === "--no-remote") {
          noRemote = true;
        } else if (arg === "--dir") {
          dir = readFlagValue(rest, i, "--dir");
          i++;
        } else if (!arg.startsWith("-") && !slug) {
          slug = arg;
        } else {
          throw new CliUsageError(`Unknown option for new: ${arg}`);
        }
      }

      if (!slug) {
        throw new CliUsageError("Usage: dockyard new <slug> [--web | --app] [options]");
      }
      if (!isValidAppSlug(slug)) {
        throw new CliUsageError(
          `Invalid app slug "${slug}". Use 1-40 lowercase letters, digits, and hyphens (reserved Dockyard slugs are disallowed).`,
        );
      }

      const resolvedTemplate: StarterTemplateId = template ?? (db || ws ? "app" : "web");
      if (resolvedTemplate === "web" && (db || ws)) {
        throw new CliUsageError(
          "--db and --ws require the full-stack --app starter (cannot be combined with --web).",
        );
      }
      if (resolvedTemplate === "app" && singlefile) {
        throw new CliUsageError("--singlefile is only supported with the --web starter.");
      }
      if (react && vanilla) {
        throw new CliUsageError("--react and --vanilla cannot be used together.");
      }

      const resolvedArchetype: StarterArchetype =
        archetype ?? (resolvedTemplate === "web" ? "website" : "tool");

      return {
        kind: "new",
        options: {
          slug,
          template: resolvedTemplate,
          archetype: resolvedArchetype,
          db,
          ws,
          react,
          vanilla,
          singlefile,
          dir,
          noRemote,
        },
      };
    }

    case "clone": {
      let slug: string | undefined;
      let dir: string | undefined;
      for (let i = 0; i < rest.length; i++) {
        const arg = rest[i];
        if (!arg) continue;
        if (arg === "--dir") {
          dir = readFlagValue(rest, i, "--dir");
          i++;
        } else if (!arg.startsWith("-") && !slug) {
          slug = arg;
        } else {
          throw new CliUsageError(`Unknown option for clone: ${arg}`);
        }
      }
      if (!slug) {
        throw new CliUsageError("Usage: dockyard clone <slug> [--dir <path>]");
      }
      return { kind: "clone", slug, dir };
    }

    case "dev":
      return { kind: "dev" };

    case "save": {
      const message = rest.length > 0 ? rest.join(" ") : undefined;
      return { kind: "save", message };
    }

    case "publish": {
      const slug = rest[0] && !rest[0].startsWith("-") ? rest[0] : undefined;
      return { kind: "publish", slug };
    }

    case "status": {
      const slug = rest[0] && !rest[0].startsWith("-") ? rest[0] : undefined;
      return { kind: "status", slug };
    }

    case "logs": {
      let slug: string | undefined;
      let follow = false;
      let tail: number | undefined;
      for (let i = 0; i < rest.length; i++) {
        const arg = rest[i];
        if (!arg) continue;
        if (arg === "--follow" || arg === "-f") {
          follow = true;
        } else if (arg === "--tail") {
          const parsed = Number.parseInt(readFlagValue(rest, i, "--tail"), 10);
          if (Number.isNaN(parsed) || parsed <= 0) {
            throw new CliUsageError("--tail must be a positive integer");
          }
          tail = parsed;
          i++;
        } else if (!arg.startsWith("-") && !slug) {
          slug = arg;
        } else {
          throw new CliUsageError(`Unknown option for logs: ${arg}`);
        }
      }
      if (!slug) {
        throw new CliUsageError("Usage: dockyard logs <slug> [--follow] [--tail N]");
      }
      return { kind: "logs", slug, follow, tail };
    }

    case "rollback": {
      let slug: string | undefined;
      let backupId: string | undefined;
      for (let i = 0; i < rest.length; i++) {
        const arg = rest[i];
        if (!arg) continue;
        if (arg === "--backup") {
          backupId = readFlagValue(rest, i, "--backup");
          i++;
        } else if (!arg.startsWith("-") && !slug) {
          slug = arg;
        } else {
          throw new CliUsageError(`Unknown option for rollback: ${arg}`);
        }
      }
      if (!slug) {
        throw new CliUsageError("Usage: dockyard rollback <slug> [--backup <id>]");
      }
      return { kind: "rollback", slug, backupId };
    }

    case "doctor":
      return { kind: "doctor" };

    case "config": {
      const sub = rest[0];
      if (sub === "export") {
        let outFile: string | undefined;
        for (let i = 1; i < rest.length; i++) {
          const arg = rest[i];
          if (arg === "-o" || arg === "--output") {
            outFile = readFlagValue(rest, i, arg);
            i++;
          } else {
            throw new CliUsageError(`Unknown option for config export: ${arg}`);
          }
        }
        return { kind: "config-export", outFile };
      }
      if (sub === "import") {
        const file = rest[1];
        if (!file || file.startsWith("-")) {
          throw new CliUsageError("Usage: dockyard config import <file>");
        }
        return { kind: "config-import", file };
      }
      throw new CliUsageError("Usage: dockyard config <export [-o <file>] | import <file>>");
    }

    case "upgrade": {
      const image =
        rest[0] && !rest[0].startsWith("-") ? rest[0] : "ghcr.io/milankablar/dockyard:latest";
      return { kind: "upgrade", image };
    }

    case "unlock": {
      let containerName = "dockyard";
      let ownerEmail: string | undefined;
      for (let i = 0; i < rest.length; i++) {
        const arg = rest[i];
        if (arg === "--container") {
          containerName = readFlagValue(rest, i, "--container");
          i++;
        } else if (arg === "--owner-email") {
          ownerEmail = readFlagValue(rest, i, "--owner-email");
          i++;
        } else {
          throw new CliUsageError(`Unknown option for unlock: ${arg}`);
        }
      }
      return { kind: "unlock", containerName, ownerEmail };
    }

    default:
      throw new CliUsageError(`Unknown command "${first}". Run "dockyard --help" for usage.`);
  }
}
