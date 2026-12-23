import type { AppYaml } from "../schema/app-yaml.ts";

export type DeployStage =
  | "clone"
  | "app_yaml"
  | "env"
  | "build"
  | "start"
  | "healthcheck"
  | "swap"
  | "rollback"
  | "gate"
  | "unknown";

export type DeployErrorCode =
  | "MISSING_ENV_VARS"
  | "INVALID_APP_YAML"
  | "MISSING_DOCKERFILE"
  | "OUT_OF_MEMORY"
  | "HEALTHCHECK_FAILED"
  | "BUILD_FAILED"
  | "SQLITE_ERROR"
  | "DEPLOY_GATE_BLOCKED"
  | "DEPLOY_FAILED";

export interface DeployErrorInput {
  stage: DeployStage;
  exitCode?: number | null;
  logs?: string;
  missingEnvVars?: readonly string[];
  appYaml?: AppYaml | null;
}

export interface ErrorCard {
  code: DeployErrorCode;
  title: string;
  summary: string;
  action: string;
  copyPromptForAi: string;
  rawExcerpt: string;
}

const MAX_EXCERPT_LENGTH = 1500;

function sanitizeAndTrimExcerpt(logs: string | undefined): string {
  if (!logs) {
    return "";
  }
  const redacted = logs.replace(
    /((?:API_KEY|SECRET|TOKEN|PASSWORD|PRIVATE_KEY)[A-Z0-9_]*\s*[=:]\s*)([^\s"'`]+)/gi,
    "$1[REDACTED]",
  );
  if (redacted.length <= MAX_EXCERPT_LENGTH) {
    return redacted.trim();
  }
  return `...${redacted.slice(-MAX_EXCERPT_LENGTH).trim()}`;
}

export function classifyDeployError(input: DeployErrorInput): ErrorCard {
  const logs = input.logs ?? "";
  const rawExcerpt = sanitizeAndTrimExcerpt(logs);
  const missingEnvVars = input.missingEnvVars ?? [];

  if (input.stage === "env" || missingEnvVars.length > 0) {
    const keys = missingEnvVars.join(", ") || "required variables";
    return {
      code: "MISSING_ENV_VARS",
      title: "Missing required environment variables",
      summary: `This app declares required secrets in app.yaml that have not been set in the Dockyard vault yet: ${keys}.`,
      action: "Open App Settings → Secrets in Dockyard HQ and add the missing values, then retry.",
      copyPromptForAi: `Check app.yaml env.required (${keys}). Confirm which variables are truly required and document expected formats for the operator.`,
      rawExcerpt,
    };
  }

  if (input.stage === "app_yaml") {
    return {
      code: "INVALID_APP_YAML",
      title: "Invalid app.yaml configuration",
      summary: "Dockyard could not validate app.yaml against schema: 1.",
      action: "Fix the reported schema fields in app.yaml and push a new commit.",
      copyPromptForAi: `Fix app.yaml so it conforms to Dockyard schema: 1. Error details:\n\n${rawExcerpt}`,
      rawExcerpt,
    };
  }

  if (input.stage === "gate") {
    return {
      code: "DEPLOY_GATE_BLOCKED",
      title: "Deployment blocked by safety gate",
      summary:
        "This commit did not satisfy Dockyard's production safety checks (PR merge, CI checks, exposure approval, or security scan).",
      action: "Review the highlighted blockers in Dockyard HQ and approve or resolve them.",
      copyPromptForAi: `Resolve the Dockyard deploy gate blocker reported below:\n\n${rawExcerpt}`,
      rawExcerpt,
    };
  }

  if (/no such file or directory.*dockerfile|failed to read dockerfile/i.test(logs)) {
    return {
      code: "MISSING_DOCKERFILE",
      title: "Dockerfile not found",
      summary: "Dockyard expected a Dockerfile at the repository root to build the app container.",
      action: "Add a root Dockerfile (running as a non-root user) and commit it to your branch.",
      copyPromptForAi: `Create a minimal production Dockerfile at the repository root that listens on port ${input.appYaml?.runtime.port ?? 3000}, exposes ${input.appYaml?.runtime.healthcheck ?? "/healthz"}, and runs as a non-root user.`,
      rawExcerpt,
    };
  }

  if (input.exitCode === 137 || /oomkilled|out of memory|cannot allocate memory/i.test(logs)) {
    const memory = input.appYaml?.runtime.memory ?? "512m";
    return {
      code: "OUT_OF_MEMORY",
      title: "Container ran out of memory (OOM)",
      summary: `The container exceeded its configured memory limit (${memory}) and was terminated by the kernel (exit 137).`,
      action: `Reduce memory usage or raise runtime.memory above ${memory} in app.yaml.`,
      copyPromptForAi: `The container was OOM-killed with runtime.memory=${memory}. Investigate memory leaks/spikes or recommend a safe runtime.memory setting in app.yaml. Logs:\n\n${rawExcerpt}`,
      rawExcerpt,
    };
  }

  if (
    /sqlite_busy|sqlite_corrupt|database is locked|malformed database/i.test(logs) ||
    (input.stage === "swap" && input.appYaml?.runtime.db === "sqlite")
  ) {
    return {
      code: "SQLITE_ERROR",
      title: "SQLite database swap or access error",
      summary:
        "The app encountered a SQLite locking or integrity error during startup or deployment swap.",
      action:
        "Ensure the app enables WAL mode and busy_timeout, stores its DB under /data, and closes connections cleanly on SIGTERM.",
      copyPromptForAi: `Fix SQLite handling for Dockyard single-writer deploys: enable WAL + busy_timeout=5000, store DB in /data, and close SQLite on SIGTERM. Logs:\n\n${rawExcerpt}`,
      rawExcerpt,
    };
  }

  if (input.stage === "healthcheck") {
    const port = input.appYaml?.runtime.port ?? 3000;
    const healthcheck = input.appYaml?.runtime.healthcheck ?? "/healthz";
    return {
      code: "HEALTHCHECK_FAILED",
      title: "App failed healthcheck",
      summary: `Dockyard started the container, but GET http://127.0.0.1:${port}${healthcheck} did not return HTTP 2xx in time.`,
      action: `Verify your server binds to 0.0.0.0:${port} (not only 127.0.0.1) and returns 200 OK on ${healthcheck}.`,
      copyPromptForAi: `The app failed Dockyard's healthcheck on port ${port} path ${healthcheck}. Ensure the server binds to 0.0.0.0:${port} and responds 200 OK on ${healthcheck}. Logs:\n\n${rawExcerpt}`,
      rawExcerpt,
    };
  }

  if (input.stage === "build") {
    return {
      code: "BUILD_FAILED",
      title: "Container image build failed",
      summary: `Docker build exited with status ${input.exitCode ?? "non-zero"} while building the app image.`,
      action: "Inspect the build output below and fix the failing build step.",
      copyPromptForAi: `Fix the Docker image build failure shown below:\n\n${rawExcerpt}`,
      rawExcerpt,
    };
  }

  return {
    code: "DEPLOY_FAILED",
    title: "Deployment failed",
    summary: `Deployment failed during stage "${input.stage}"${input.exitCode !== undefined && input.exitCode !== null ? ` (exit code ${input.exitCode})` : ""}.`,
    action: "Review the log excerpt below, fix the root cause, and redeploy.",
    copyPromptForAi: `Diagnose and fix this Dockyard deployment failure (stage: ${input.stage}):\n\n${rawExcerpt}`,
    rawExcerpt,
  };
}
