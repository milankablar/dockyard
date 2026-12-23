import { describe, expect, it } from "bun:test";
import {
  AppYamlValidationError,
  createPortableConfigSnapshot,
  isValidAppSlug,
  parseAppYaml,
  parseMemoryBytes,
  parsePortableConfigSnapshot,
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

describe("system config & portable snapshot schemas", () => {
  it("validates local and cloudflare modes and enforces public domain in cloudflare mode", () => {
    const local = parseSystemConfig({
      mode: "local",
      ownerEmail: "Owner@Example.com",
    });
    expect(local.domain).toBe("localhost");
    expect(local.ownerEmail).toBe("owner@example.com");
    expect(local.defaultWorkflowMode).toBe("maker");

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
    });
    expect(cf.mode).toBe("cloudflare");
    expect(cf.lanDirect).toBe(true);
  });

  it("creates and validates portable IaC snapshots while rejecting unknown secret fields", () => {
    const snapshot = createPortableConfigSnapshot({
      exportedAt: "2026-12-23T19:00:00.000Z",
      system: parseSystemConfig({
        mode: "cloudflare",
        domain: "factory.example.com",
        ownerEmail: "milan@example.com",
      }),
      addressBookGroups: [{ slug: "family", name: "Family", emails: ["alice@example.com"] }],
      apps: [
        {
          slug: "budget",
          repoOwner: "milankablar",
          repoName: "budget-app",
          defaultBranch: "main",
          visibility: "gated",
          workflowMode: "maker",
          customDomain: null,
          groupSlugs: ["family"],
          secretKeys: ["SESSION_SECRET"],
        },
      ],
    });

    expect(parsePortableConfigSnapshot(snapshot)).toEqual(snapshot);

    // Strict schema rejects any attempt to embed plaintext secret values
    expect(() =>
      parsePortableConfigSnapshot({
        ...snapshot,
        apps: [
          {
            ...snapshot.apps[0],
            secrets: { SESSION_SECRET: "plaintext-not-allowed" },
          },
        ],
      }),
    ).toThrow();
  });
});
