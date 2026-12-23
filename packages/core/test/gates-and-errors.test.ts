import { describe, expect, it } from "bun:test";
import {
  classifyDeployError,
  detectExposureWidening,
  evaluateMainBranchGate,
  evaluatePrePublicGate,
  parseAppYaml,
} from "../src/index.ts";

describe("exposure widening & deployment gates", () => {
  it("detects any broadening of access default, added public_paths, or removed protected_paths", () => {
    const approved = {
      default: "gated" as const,
      public_paths: ["/og.png"],
      protected_paths: ["/admin/*"],
    };

    // Unchanged or narrowed is NOT widening
    expect(detectExposureWidening(approved, approved)).toEqual({
      widened: false,
      reasons: [],
    });
    expect(
      detectExposureWidening(approved, {
        default: "private",
        public_paths: [],
        protected_paths: ["/admin/*", "/settings/*"],
      }),
    ).toEqual({ widened: false, reasons: [] });

    // Broadened default + new public path + removed protected path
    const widened = detectExposureWidening(approved, {
      default: "public",
      public_paths: ["/og.png", "/api/public/*"],
      protected_paths: [],
    });
    expect(widened.widened).toBe(true);
    expect(widened.reasons.length).toBe(3);

    // Null baseline defaults to private (fail-closed)
    const fromNull = detectExposureWidening(null, {
      default: "gated",
      public_paths: [],
      protected_paths: [],
    });
    expect(fromNull.widened).toBe(true);
  });

  it("evaluates protected-main deploy gate across all 5 blockers", () => {
    const passing = evaluateMainBranchGate({
      commitSha: "1234567890abcdef",
      verifiedPrMerge: true,
      ciChecksPassed: true,
      workflowMode: "maker",
      exposureWidened: true,
      exposureApproved: true,
      missingEnvVars: [],
      pentestGatePassed: true,
    });
    expect(passing).toEqual({ allowed: true, blockingReasons: [] });

    const blocked = evaluateMainBranchGate({
      commitSha: "1234567890abcdef",
      verifiedPrMerge: false,
      ciChecksPassed: false,
      workflowMode: "pro",
      exposureWidened: true,
      exposureApproved: false,
      missingEnvVars: ["OPENAI_API_KEY"],
      pentestGatePassed: false,
    });
    expect(blocked.allowed).toBe(false);
    expect(blocked.blockingReasons.map((b) => b.code)).toEqual([
      "UNVERIFIED_MAIN_COMMIT",
      "CI_CHECKS_FAILED",
      "MISSING_REQUIRED_ENV",
      "UNAPPROVED_EXPOSURE_WIDENING",
      "PENTEST_GATE_FAILED",
    ]);
  });

  it("enforces pre-public pentest gate for public apps or public_paths while honoring suppressed findings", () => {
    // Private app with no public paths skips pre-public gate
    expect(
      evaluatePrePublicGate({
        targetVisibility: "private",
        targetPublicPaths: [],
        latestPentestRun: null,
        openFindings: [],
      }),
    ).toEqual({ allowed: true, blockers: [] });

    // Public app with no pentest run is blocked
    const noScan = evaluatePrePublicGate({
      targetVisibility: "public",
      targetPublicPaths: [],
      latestPentestRun: null,
      openFindings: [],
    });
    expect(noScan.allowed).toBe(false);

    // Gated app with a public path + open high finding is blocked
    const withHigh = evaluatePrePublicGate({
      targetVisibility: "gated",
      targetPublicPaths: ["/share/*"],
      targetCommitSha: "abc12345",
      latestPentestRun: { status: "passed", commitSha: "abc12345" },
      openFindings: [{ severity: "high", status: "open", title: "SQL injection on /share" }],
    });
    expect(withHigh.allowed).toBe(false);
    expect(withHigh.blockers[0]).toContain("Open high security finding");

    // Passing run with only suppressed high + open low finding is allowed
    const allowed = evaluatePrePublicGate({
      targetVisibility: "public",
      targetPublicPaths: [],
      targetCommitSha: "abc12345",
      latestPentestRun: { status: "passed", commitSha: "abc12345" },
      openFindings: [
        { severity: "high", status: "suppressed", title: "Accepted risk" },
        { severity: "low", status: "open", title: "Minor header note" },
      ],
    });
    expect(allowed).toEqual({ allowed: true, blockers: [] });
  });
});

describe("classifyDeployError", () => {
  it("produces Maker-friendly error cards and redacts sensitive tokens from log excerpts", () => {
    const appYaml = parseAppYaml(
      "schema: 1\nruntime:\n  port: 4000\n  db: sqlite\n  memory: 256m\n",
    );

    const missingEnv = classifyDeployError({
      stage: "env",
      missingEnvVars: ["SESSION_SECRET"],
      appYaml,
    });
    expect(missingEnv.code).toBe("MISSING_ENV_VARS");
    expect(missingEnv.summary).toContain("SESSION_SECRET");

    const oom = classifyDeployError({
      stage: "start",
      exitCode: 137,
      logs: "API_KEY=secret12345\nContainer killed: OOMKilled",
      appYaml,
    });
    expect(oom.code).toBe("OUT_OF_MEMORY");
    expect(oom.rawExcerpt).toContain("API_KEY=[REDACTED]");
    expect(oom.rawExcerpt).not.toContain("secret12345");

    const health = classifyDeployError({
      stage: "healthcheck",
      logs: "connect ECONNREFUSED 127.0.0.1:4000",
      appYaml,
    });
    expect(health.code).toBe("HEALTHCHECK_FAILED");
    expect(health.summary).toContain("4000");

    const missingDocker = classifyDeployError({
      stage: "build",
      exitCode: 1,
      logs: "failed to read dockerfile: open Dockerfile: no such file or directory",
    });
    expect(missingDocker.code).toBe("MISSING_DOCKERFILE");

    const sqliteErr = classifyDeployError({
      stage: "start",
      logs: "Error: SQLITE_BUSY: database is locked",
      appYaml,
    });
    expect(sqliteErr.code).toBe("SQLITE_ERROR");
  });
});
