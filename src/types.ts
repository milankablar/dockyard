import { z } from "zod";

export const RESERVED_SLUGS = new Set([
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

export const SlugSchema = z
  .string()
  .min(2)
  .max(40)
  .regex(/^[a-z0-9][a-z0-9-]*[a-z0-9]$/, "Lowercase alphanumeric and hyphens only")
  .refine((v) => !RESERVED_SLUGS.has(v) && !v.includes("--"), "Slug is reserved by Dockyard");

export const AccessModeSchema = z.enum(["private", "allowlist", "public"]);
export type AccessMode = z.infer<typeof AccessModeSchema>;

export const PublicPathSchema = z
  .string()
  .regex(/^\/[a-zA-Z0-9._/*-]+$/, "Public path must start with / and use safe URL characters")
  .refine((v) => !v.includes(".."), "Path traversal is not allowed");

export const AppYamlSchema = z.object({
  schema: z.literal(1),
  name: SlugSchema,
  runtime: z
    .object({
      port: z.number().int().min(1).max(65535).default(3000),
      healthcheck: z
        .string()
        .regex(/^\/[a-zA-Z0-9_./-]*$/)
        .default("/healthz"),
      db: z.enum(["none", "sqlite"]).default("none"),
      memory: z
        .string()
        .regex(/^\d+(m|g)$/i)
        .refine((v) => {
          const mb = Number(v.slice(0, -1)) * (/g$/i.test(v) ? 1024 : 1);
          return mb >= 64 && mb <= 8192;
        }, "Memory must be 64m to 8g")
        .default("512m"),
    })
    .default({ port: 3000, healthcheck: "/healthz", db: "none", memory: "512m" }),
  env: z
    .object({
      required: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/)).default([]),
      optional: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/)).default([]),
    })
    .default({ required: [], optional: [] }),
  access: z
    .object({
      default: z.enum(["private", "gated", "allowlist", "public"]).default("private"),
      public_paths: z.array(PublicPathSchema).max(10).default([]),
      protected_paths: z.array(z.string()).default([]),
    })
    .default({ default: "private", public_paths: [], protected_paths: [] }),
  feedback: z.boolean().default(true),
});

export type AppYaml = z.infer<typeof AppYamlSchema>;

export interface SystemConfig {
  mode: "unconfigured" | "local" | "live";
  domain: string;
  ownerEmail: string;
  apiTokenHash: string;
  githubTokenEnc?: string;
  githubWebhookSecretEnc?: string;
  cfTokenEnc?: string;
  cfAccountId?: string;
  cfZoneId?: string;
  cfTunnelId?: string;
  cfTunnelTokenEnc?: string;
  cfTeamDomain?: string;
  cfHqAccessAppId?: string;
  cfHqAud?: string;
  webhookPolicyReady?: boolean;
  cfWildcardAccessAppId?: string;
  cfWildcardAccessAud?: string;
  pentestBaseUrl?: string;
  pentestModel?: string;
  pentestApiKeyEnc?: string;
  pentestImage?: string;
  pentestAutoOnPublic?: boolean;
}

export interface AppRecord {
  slug: string;
  repo: string;
  branch: string;
  port: number;
  healthcheck: string;
  dbMode: "none" | "sqlite";
  memory: string;
  accessMode: AccessMode;
  allowlistEmails: string[];
  publicPaths?: string[];
  requiredEnv?: string[];
  webhookWired?: boolean;
  feedbackEnabled: boolean;
  activeSha: string | null;
  activeContainer: string | null;
  status: "idle" | "building" | "running" | "failed";
  audience?: string;
  cfAccessAppId: string | null;
  envEnc: Record<string, string>;
  createdAt: string;
  updatedAt: string;
}

export type Runtime = Pick<
  AppRecord,
  "port" | "healthcheck" | "dbMode" | "memory" | "feedbackEnabled" | "publicPaths"
> & { required: string[] };
export interface DeployRecord {
  runtime?: Runtime;
  image?: string;
  touchedAt?: string;
  id: string;
  slug: string;
  kind: "prod" | "preview";
  ref: string;
  sha: string;
  status: "building" | "running" | "failed" | "stopped";
  containerName: string | null;
  url: string | null;
  log: string;
  createdAt: string;
  finishedAt: string | null;
}

export interface PentestFinding {
  severity: "critical" | "high" | "medium" | "low" | "info";
  title: string;
  summary: string;
  repro: string;
  fix: string;
  issueUrl?: string;
}

export interface ScanRecord {
  id: string;
  slug: string;
  status: "running" | "passed" | "findings" | "failed";
  model: string;
  findings: PentestFinding[];
  transcript: string;
  createdAt: string;
  finishedAt: string | null;
}

export interface PublicFeedbackRecord {
  id: string;
  slug: string;
  title: string;
  body: string;
  pageUrl: string | null;
  viewport: string | null;
  status: "open" | "promoted";
  issueUrl: string | null;
  createdAt: string;
}

export interface GitHubPulse {
  repo: string;
  openIssues: number;
  working: number;
  needsInput: number;
  prOpen: number;
  feedback: number;
  openPrs: Array<{
    number: number;
    title: string;
    url: string;
    branch: string;
    draft: boolean;
    checks: "passing" | "failing" | "pending" | "unknown";
  }>;
  recentIssues: Array<{
    number: number;
    title: string;
    url: string;
    labels: string[];
  }>;
  error?: string;
}
