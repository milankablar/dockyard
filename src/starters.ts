import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// Bun evaluates this macro at compile time. Only explicitly selected template files
// can enter the standalone binary, even in a dirty working tree.
export function templates() {
  const common = [
    ".dockerignore",
    ".gitattributes",
    ".gitignore",
    "AGENTS.md",
    "Dockerfile",
    "app.yaml",
    "biome.json",
    "index.html",
    "package.json",
    "tests/smoke.spec.ts",
    "tests/contract.test.ts",
    "tsconfig.json",
    "vite.config.ts",
    "playwright.config.ts",
    "public/__dockyard/feedback.js",
    ".github/workflows/ci.yml",
    ".github/PULL_REQUEST_TEMPLATE.md",
    ".editorconfig",
    ".gitleaks.toml",
    "CLAUDE.md",
    "GEMINI.md",
  ];
  function load(kind: string, extras: string[]) {
    return Object.fromEntries(
      [...common, ...extras].map((file) => [
        file,
        readFileSync(resolve(import.meta.dir, "../starters", kind, file), "utf8"),
      ]),
    );
  }
  return {
    web: load("web", ["src/main.ts", "src/style.css", "Caddyfile"]),
    app: load("app", [
      "src/server/index.ts",
      "src/client/main.tsx",
      "src/client/App.tsx",
      "src/client/index.css",
    ]),
  };
}
