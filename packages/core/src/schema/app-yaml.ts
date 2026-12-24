import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { z } from "zod";

export const APP_SLUG_REGEX = /^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$/;
export const ENV_VAR_NAME_REGEX = /^[A-Z_][A-Z0-9_]*$/;
export const MEMORY_STRING_REGEX = /^(\d+)([mMgG])$/;

export const MIN_MEMORY_BYTES = 64 * 1024 * 1024; // 64 MiB
export const MAX_MEMORY_BYTES = 8 * 1024 * 1024 * 1024; // 8 GiB

export const RESERVED_APP_SLUGS = new Set<string>([
  "hq",
  "api",
  "hooks",
  "auth",
  "admin",
  "status",
  "www",
  "mail",
  "ns1",
  "ns2",
  "draft",
  "preview",
  "dockyard",
  "internal",
  "assets",
]);

export function isValidAppSlug(slug: string): boolean {
  if (!APP_SLUG_REGEX.test(slug)) {
    return false;
  }
  return !RESERVED_APP_SLUGS.has(slug);
}

export function parseMemoryBytes(memory: string): number {
  const trimmed = memory.trim();
  const match = MEMORY_STRING_REGEX.exec(trimmed);
  if (!match) {
    throw new Error(
      `Invalid memory value "${memory}". Expected a value between 64m and 8g (e.g. "256m", "512m", "2g").`,
    );
  }
  const amountText = match[1];
  const unitText = match[2];
  if (!amountText || !unitText) {
    throw new Error(`Invalid memory value "${memory}".`);
  }
  const amount = Number.parseInt(amountText, 10);
  const multiplier = unitText.toLowerCase() === "g" ? 1024 * 1024 * 1024 : 1024 * 1024;
  const bytes = amount * multiplier;

  if (bytes < MIN_MEMORY_BYTES || bytes > MAX_MEMORY_BYTES) {
    throw new Error(`Memory value "${memory}" is out of allowed range (minimum 64m, maximum 8g).`);
  }
  return bytes;
}

export function normalizeRoutePath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    throw new Error("Route path must not be empty.");
  }
  if (/\s/.test(trimmed)) {
    throw new Error(`Route path "${rawPath}" must not contain whitespace.`);
  }
  const withLeadingSlash = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  // Collapse multiple leading slashes (e.g. "///foo" -> "/foo") while keeping root "/"
  const collapsed = withLeadingSlash.replace(/^\/+/, "/");
  if (collapsed.length > 1 && collapsed.endsWith("/")) {
    return collapsed.slice(0, -1);
  }
  return collapsed;
}

function normalizePathArray(paths: string[]): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const entry of paths) {
    const clean = normalizeRoutePath(entry);
    if (!seen.has(clean)) {
      seen.add(clean);
      normalized.push(clean);
    }
  }
  return normalized;
}

function deduplicateStrings(values: string[]): string[] {
  return Array.from(new Set(values));
}

const routePathSchema = z
  .string()
  .trim()
  .min(1, "Path must not be empty")
  .refine((val) => !/\s/.test(val), "Path must not contain whitespace")
  .transform((val) => normalizeRoutePath(val));

const envVarNameSchema = z
  .string()
  .trim()
  .regex(
    ENV_VAR_NAME_REGEX,
    "Environment variable name must match POSIX format ^[A-Z_][A-Z0-9_]*$",
  );

const memoryStringSchema = z
  .string()
  .trim()
  .superRefine((val, ctx) => {
    try {
      parseMemoryBytes(val);
    } catch (error) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: error instanceof Error ? error.message : "Invalid memory value",
      });
    }
  })
  .transform((val) => val.toLowerCase());

export const AppSlugSchema = z
  .string()
  .trim()
  .superRefine((slug, ctx) => {
    if (!APP_SLUG_REGEX.test(slug)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Slug must be 1-40 lowercase alphanumeric characters or hyphens, starting and ending with a letter or digit",
      });
      return;
    }
    if (RESERVED_APP_SLUGS.has(slug)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Slug "${slug}" is reserved by Dockyard`,
      });
    }
  });

export const AppAccessLevelSchema = z.enum(["private", "gated", "public"]);
export type AppAccessLevel = z.infer<typeof AppAccessLevelSchema>;

export const AppRuntimeSchema = z.object({
  port: z.number().int().min(1).max(65535).default(3000),
  healthcheck: z
    .string()
    .trim()
    .refine((val) => val.startsWith("/"), 'Healthcheck path must start with "/"')
    .refine((val) => !/\s/.test(val), "Healthcheck path must not contain whitespace")
    .default("/healthz"),
  db: z.enum(["none", "sqlite"]).default("none"),
  memory: memoryStringSchema.default("512m"),
});

export const AppEnvSchema = z.object({
  required: z.array(envVarNameSchema).default([]).transform(deduplicateStrings),
  optional: z.array(envVarNameSchema).default([]).transform(deduplicateStrings),
});

export const AppAccessSchema = z.object({
  default: AppAccessLevelSchema.default("private"),
  public_paths: z.array(routePathSchema).default([]).transform(normalizePathArray),
  protected_paths: z.array(routePathSchema).default([]).transform(normalizePathArray),
});

export const AppTemplateSchema = z.object({
  id: z.enum(["web", "app", "custom"]).default("custom"),
  archetype: z.enum(["game", "tool", "website", "custom"]).default("custom"),
});

export const AppYamlSchema = z.object({
  schema: z.literal(1, {
    errorMap: () => ({ message: "app.yaml must declare 'schema: 1'" }),
  }),
  name: AppSlugSchema.optional(),
  feedback: z.boolean().default(false),
  runtime: AppRuntimeSchema.default({}),
  env: AppEnvSchema.default({}),
  access: AppAccessSchema.default({}),
  template: AppTemplateSchema.default({}),
});

export type AppYaml = z.infer<typeof AppYamlSchema>;
export type AppYamlInput = z.input<typeof AppYamlSchema>;
export type AppAccessSpec = z.infer<typeof AppAccessSchema>;
export type AppRuntimeSpec = z.infer<typeof AppRuntimeSchema>;

export interface AppYamlValidationIssue {
  path: string;
  message: string;
}

export class AppYamlValidationError extends Error {
  public readonly issues: AppYamlValidationIssue[];

  constructor(issues: AppYamlValidationIssue[]) {
    const formatted = issues
      .map((issue) => (issue.path ? `${issue.path}: ${issue.message}` : issue.message))
      .join("; ");
    super(`Invalid app.yaml: ${formatted}`);
    this.name = "AppYamlValidationError";
    this.issues = issues;
  }
}

export type SafeParseAppYamlResult =
  { ok: true; data: AppYaml } | { ok: false; error: string; issues: AppYamlValidationIssue[] };

export function safeParseAppYaml(yamlText: string): SafeParseAppYamlResult {
  let raw: unknown;
  try {
    raw = parseYaml(yamlText);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Malformed YAML syntax";
    const issues: AppYamlValidationIssue[] = [
      { path: "", message: `YAML syntax error: ${message}` },
    ];
    return {
      ok: false,
      error: `Invalid app.yaml: YAML syntax error: ${message}`,
      issues,
    };
  }

  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    const issues: AppYamlValidationIssue[] = [
      { path: "", message: "app.yaml must be a YAML mapping/object" },
    ];
    return {
      ok: false,
      error: "Invalid app.yaml: app.yaml must be a YAML mapping/object",
      issues,
    };
  }

  const parsed = AppYamlSchema.safeParse(raw);
  if (!parsed.success) {
    const issues: AppYamlValidationIssue[] = parsed.error.issues.map((issue) => ({
      path: issue.path.join("."),
      message: issue.message,
    }));
    const err = new AppYamlValidationError(issues);
    return {
      ok: false,
      error: err.message,
      issues,
    };
  }

  return { ok: true, data: parsed.data };
}

export function parseAppYaml(yamlText: string): AppYaml {
  const result = safeParseAppYaml(yamlText);
  if (!result.ok) {
    throw new AppYamlValidationError(result.issues);
  }
  return result.data;
}

export function serializeAppYaml(spec: AppYamlInput): string {
  const validated = AppYamlSchema.parse(spec);
  return stringifyYaml(validated, {
    indent: 2,
    lineWidth: 100,
  });
}
