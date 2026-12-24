import { describe, expect, it } from "bun:test";
import {
  AppYamlValidationError,
  buildStarterCiWorkflow,
  DEFAULT_PENTEST_KALI_IMAGE,
  DeployGateSchema,
  isValidAppSlug,
  normalizeDeployGate,
  parseAppYaml,
  parseMemoryBytes,
  parseSystemConfig,
  RESERVED_APP_SLUGS,
  safeParseAppYaml,
  serializeAppYaml,
} from "../src/index.ts";

describe("app.yaml schema & parser", () => {
  it("parses minimal schema: 1 with fail-closed defaults", () => {
    const spec = parseAppYaml("schema: 1\n");
    expect(spec).toEqual({
      schema: 1,
      feedback: false,
      runtime: {
        port: 3000,
        healthcheck: "/healthz",
        db: "none",
        memory: "512m",
      },
      env: {
        required: [],
        optional: [],
      },
      access: {
        default: "private",
        public_paths: [],
        protected_paths: [],
      },
      template: {
        id: "custom",
        archetype: "custom",
      },
    });
  });

  it("supports opt-in feedback: true and defaults to false", () => {
    const disabled = parseAppYaml("schema: 1\nname: legacy-app\n");
    expect(disabled.feedback).toBe(false);

    const enabled = parseAppYaml("schema: 1\nname: new-app\nfeedback: true\n");
    expect(enabled.feedback).toBe(true);
    expect(parseAppYaml(serializeAppYaml(enabled)).feedback).toBe(true);
  });

  it("parses full app.yaml, normalizes paths/env, and round-trips cleanly", () => {
    const yaml = `
schema: 1
name: habit-tracker
runtime:
  port: 8080
  healthcheck: /api/health
  db: sqlite
  memory: 1G
env:
  required:
    - DATABASE_URL
    - SESSION_SECRET
    - SESSION_SECRET
  optional:
    - LOG_LEVEL
access:
  default: gated
  public_paths:
    - share/*
    - /og.png/
    - /share/*
  protected_paths:
    - admin/*
template:
  id: app
  archetype: tool
`;
    const parsed = parseAppYaml(yaml);
    expect(parsed.name).toBe("habit-tracker");
    expect(parsed.runtime.memory).toBe("1g");
    expect(parsed.env.required).toEqual(["DATABASE_URL", "SESSION_SECRET"]);
    expect(parsed.access.public_paths).toEqual(["/share/*", "/og.png"]);
    expect(parsed.access.protected_paths).toEqual(["/admin/*"]);

    const serialized = serializeAppYaml(parsed);
    const reparsed = parseAppYaml(serialized);
    expect(reparsed).toEqual(parsed);
  });

  it("returns friendly formatted validation errors for invalid configs", () => {
    expect(() => parseAppYaml("schema: 2\n")).toThrow(AppYamlValidationError);

    const invalidResult = safeParseAppYaml(`
schema: 1
name: hq
runtime:
  port: 99999
  healthcheck: healthz
  memory: 32m
env:
  required:
    - not-valid-env
`);
    expect(invalidResult.ok).toBe(false);
    if (!invalidResult.ok) {
      expect(invalidResult.issues.length).toBeGreaterThanOrEqual(4);
      expect(invalidResult.error).toContain("reserved by Dockyard");
      expect(invalidResult.error).toContain("Healthcheck path");
      expect(invalidResult.error).toContain("POSIX");
    }

    const syntaxResult = safeParseAppYaml("schema: [unclosed");
    expect(syntaxResult.ok).toBe(false);
    if (!syntaxResult.ok) {
      expect(syntaxResult.error).toContain("YAML syntax error");
    }
  });

  it("validates app slugs and rejects all reserved hostnames", () => {
    expect(isValidAppSlug("my-app-1")).toBe(true);
    expect(isValidAppSlug("a")).toBe(true);
    expect(isValidAppSlug("MyApp")).toBe(false);
    expect(isValidAppSlug("-leading")).toBe(false);
    expect(isValidAppSlug("trailing-")).toBe(false);
    expect(isValidAppSlug("has_underscore")).toBe(false);
    expect(isValidAppSlug("a".repeat(41))).toBe(false);

    for (const reserved of RESERVED_APP_SLUGS) {
      expect(isValidAppSlug(reserved)).toBe(false);
    }
  });

  it("parses memory strings within 64m..8g bounds", () => {
    expect(parseMemoryBytes("64m")).toBe(64 * 1024 * 1024);
    expect(parseMemoryBytes("512M")).toBe(512 * 1024 * 1024);
    expect(parseMemoryBytes("1g")).toBe(1024 * 1024 * 1024);
    expect(parseMemoryBytes("8G")).toBe(8 * 1024 * 1024 * 1024);

    expect(() => parseMemoryBytes("32m")).toThrow();
    expect(() => parseMemoryBytes("16g")).toThrow();
    expect(() => parseMemoryBytes("512mb")).toThrow();
  });
});

describe("system config & deploy gate schemas", () => {
  it("validates local and cloudflare modes and normalizes legacy maker/pro values", () => {
    const local = parseSystemConfig({
      mode: "local",
      ownerEmail: "Owner@Example.com",
    });
    expect(local.domain).toBe("localhost");
    expect(local.ownerEmail).toBe("owner@example.com");
    expect(local.defaultDeployGate).toBe("fast");
    expect(local.agentIssueLabel).toBe("agent");
    expect(local.pentestLlmConfig).toEqual({
      enabled: false,
      kaliImage: DEFAULT_PENTEST_KALI_IMAGE,
    });

    // Custom agentIssueLabel validates allowed charset and bounds
    const customLabel = parseSystemConfig({
      mode: "local",
      ownerEmail: "owner@example.com",
      agentIssueLabel: "bot_queue-1",
    });
    expect(customLabel.agentIssueLabel).toBe("bot_queue-1");

    expect(() =>
      parseSystemConfig({
        mode: "local",
        ownerEmail: "owner@example.com",
        agentIssueLabel: "has spaces",
      }),
    ).toThrow();
    expect(() =>
      parseSystemConfig({
        mode: "local",
        ownerEmail: "owner@example.com",
        agentIssueLabel: "a".repeat(41),
      }),
    ).toThrow();

    // Legacy DB rows storing defaultWorkflowMode ("maker" | "pro") and remotePentestEnabled upgrade seamlessly
    const migratedMaker = parseSystemConfig({
      mode: "local",
      ownerEmail: "owner@example.com",
      defaultWorkflowMode: "maker",
      remotePentestEnabled: true,
    });
    expect(migratedMaker.defaultDeployGate).toBe("fast");

    const migratedPro = parseSystemConfig({
      mode: "local",
      ownerEmail: "owner@example.com",
      defaultWorkflowMode: "pro",
    });
    expect(migratedPro.defaultDeployGate).toBe("proper");

    expect(DeployGateSchema.parse("maker")).toBe("fast");
    expect(DeployGateSchema.parse("pro")).toBe("proper");
    expect(normalizeDeployGate("maker")).toBe("fast");
    expect(normalizeDeployGate("pro")).toBe("proper");
    expect(normalizeDeployGate("proper")).toBe("proper");
    expect(normalizeDeployGate(undefined)).toBe("fast");

    expect(() =>
      parseSystemConfig({
        mode: "cloudflare",
        domain: "localhost",
        ownerEmail: "owner@example.com",
      }),
    ).toThrow();

    const cf = parseSystemConfig({
      mode: "cloudflare",
      domain: "apps.example.com",
      ownerEmail: "owner@example.com",
      lanDirect: true,
      pentestLlmConfig: {
        enabled: true,
        baseUrl: "http://192.168.3.20:11434/v1",
        model: "qwen3-coder",
      },
    });
    expect(cf.mode).toBe("cloudflare");
    expect(cf.lanDirect).toBe(true);
    expect(DEFAULT_PENTEST_KALI_IMAGE).toBe("ghcr.io/milankablar/dockyard-scanner:latest");
    const ciYml = buildStarterCiWorkflow("demo-app", 8080);
    expect(ciYml).toContain("reusable-gitleaks.yml@v1");
    expect(ciYml).toContain("reusable-guardrails.yml@v1");
    expect(ciYml).toContain("reusable-docker-smoke.yml@v1");
    expect(ciYml).toContain("reusable-auto-merge.yml@v1");
    expect(ciYml).toContain("app-slug: demo-app");
    expect(ciYml).toContain("port: 8080");
    expect(ciYml).not.toContain("@main");

    expect(cf.pentestLlmConfig).toEqual({
      enabled: true,
      baseUrl: "http://192.168.3.20:11434/v1",
      model: "qwen3-coder",
      kaliImage: DEFAULT_PENTEST_KALI_IMAGE,
    });
  });
});
