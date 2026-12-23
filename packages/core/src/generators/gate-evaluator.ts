import type { PentestFindingStatus, PentestSeverity } from "../pentest/types.ts";
import type { AppAccessLevel, AppAccessSpec } from "../schema/app-yaml.ts";
import type { DeployGate } from "../schema/config.ts";

const VISIBILITY_RANK: Record<AppAccessLevel, number> = {
  private: 0,
  gated: 1,
  public: 2,
};

export interface ExposureWideningResult {
  widened: boolean;
  reasons: string[];
}

export function detectExposureWidening(
  approvedAccess: AppAccessSpec | null | undefined,
  incomingAccess: AppAccessSpec,
): ExposureWideningResult {
  const baseline: AppAccessSpec = approvedAccess ?? {
    default: "private",
    public_paths: [],
    protected_paths: [],
  };

  const reasons: string[] = [];

  if (VISIBILITY_RANK[incomingAccess.default] > VISIBILITY_RANK[baseline.default]) {
    reasons.push(
      `Default access broadened from "${baseline.default}" to "${incomingAccess.default}"`,
    );
  }

  const approvedPublicSet = new Set(baseline.public_paths);
  for (const path of incomingAccess.public_paths) {
    if (!approvedPublicSet.has(path)) {
      reasons.push(`Added public path "${path}"`);
    }
  }

  const incomingProtectedSet = new Set(incomingAccess.protected_paths);
  for (const path of baseline.protected_paths) {
    if (!incomingProtectedSet.has(path)) {
      reasons.push(`Removed protected path "${path}"`);
    }
  }

  return {
    widened: reasons.length > 0,
    reasons,
  };
}

export type GateBlockerCode =
  | "UNVERIFIED_MAIN_COMMIT"
  | "CI_CHECKS_FAILED"
  | "MISSING_REQUIRED_ENV"
  | "UNAPPROVED_EXPOSURE_WIDENING"
  | "PENTEST_GATE_FAILED";

export interface GateBlocker {
  code: GateBlockerCode;
  message: string;
  details?: string[];
}

export interface MainBranchGateInput {
  commitSha: string;
  verifiedPrMerge: boolean;
  ciChecksPassed: boolean;
  deployGate: DeployGate;
  exposureWidened: boolean;
  exposureApproved: boolean;
  missingEnvVars: readonly string[];
  pentestGatePassed: boolean;
}

export interface MainBranchGateResult {
  allowed: boolean;
  blockingReasons: GateBlocker[];
}

export function evaluateMainBranchGate(input: MainBranchGateInput): MainBranchGateResult {
  const blockingReasons: GateBlocker[] = [];

  if (!input.verifiedPrMerge) {
    const gateHint =
      input.deployGate === "fast"
        ? 'Use "Deploy" in Dockyard HQ (or `dockyard deploy`) or merge a GitHub pull request'
        : "Open and merge a pull request into main";
    blockingReasons.push({
      code: "UNVERIFIED_MAIN_COMMIT",
      message: `Commit ${input.commitSha.slice(0, 8)} on main is not from a verified PR merge. ${gateHint}.`,
    });
  }

  if (!input.ciChecksPassed) {
    blockingReasons.push({
      code: "CI_CHECKS_FAILED",
      message: "Required CI checks must pass before deploying to production.",
    });
  }

  if (input.missingEnvVars.length > 0) {
    blockingReasons.push({
      code: "MISSING_REQUIRED_ENV",
      message: `Missing required environment variables in vault: ${input.missingEnvVars.join(", ")}`,
      details: [...input.missingEnvVars],
    });
  }

  if (input.exposureWidened && !input.exposureApproved) {
    blockingReasons.push({
      code: "UNAPPROVED_EXPOSURE_WIDENING",
      message:
        "app.yaml widens public or group exposure and requires explicit owner approval in Dockyard HQ.",
    });
  }

  if (!input.pentestGatePassed) {
    blockingReasons.push({
      code: "PENTEST_GATE_FAILED",
      message:
        "Pre-public security scan gate failed; resolve or explicitly suppress high/critical findings first.",
    });
  }

  return {
    allowed: blockingReasons.length === 0,
    blockingReasons,
  };
}

export interface PrePublicGateInput {
  targetVisibility: AppAccessLevel;
  targetPublicPaths: readonly string[];
  targetCommitSha?: string;
  latestPentestRun: {
    status: "pending" | "running" | "passed" | "failed" | "error";
    commitSha?: string;
  } | null;
  openFindings: ReadonlyArray<{
    severity: PentestSeverity;
    status: PentestFindingStatus;
    title: string;
  }>;
}

export interface PrePublicGateResult {
  allowed: boolean;
  blockers: string[];
}

export function evaluatePrePublicGate(input: PrePublicGateInput): PrePublicGateResult {
  const exposesPublicSurface =
    input.targetVisibility === "public" || input.targetPublicPaths.length > 0;

  if (!exposesPublicSurface) {
    return { allowed: true, blockers: [] };
  }

  const blockers: string[] = [];

  if (!input.latestPentestRun) {
    blockers.push("A security scan must complete before exposing an app or path publicly.");
  } else {
    if (input.latestPentestRun.status !== "passed") {
      blockers.push(
        `Latest security scan status is "${input.latestPentestRun.status}"; a passing scan is required.`,
      );
    }
    if (
      input.targetCommitSha &&
      input.latestPentestRun.commitSha &&
      input.latestPentestRun.commitSha !== input.targetCommitSha
    ) {
      blockers.push(
        `Latest security scan was for commit ${input.latestPentestRun.commitSha.slice(0, 8)}, not ${input.targetCommitSha.slice(0, 8)}.`,
      );
    }
  }

  const blockingFindings = input.openFindings.filter(
    (finding) =>
      finding.status === "open" && (finding.severity === "critical" || finding.severity === "high"),
  );

  for (const finding of blockingFindings) {
    blockers.push(`Open ${finding.severity} security finding: ${finding.title}`);
  }

  return {
    allowed: blockers.length === 0,
    blockers,
  };
}
