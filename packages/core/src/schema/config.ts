import { z } from "zod";

export const DockyardModeSchema = z.enum(["local", "cloudflare"]);
export type DockyardMode = z.infer<typeof DockyardModeSchema>;

export const DeployGateSchema = z.preprocess(
  (value) => {
    if (value === "maker") {
      return "fast";
    }
    if (value === "pro") {
      return "proper";
    }
    return value;
  },
  z.enum(["fast", "proper"]),
);
export type DeployGate = z.infer<typeof DeployGateSchema>;

export function normalizeDeployGate(value: string | null | undefined): DeployGate {
  if (value === "proper" || value === "pro") {
    return "proper";
  }
  return "fast";
}

const HOSTNAME_REGEX =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

export const HostnameSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(HOSTNAME_REGEX, "Must be a valid hostname or domain name");

export const AGENT_ISSUE_LABEL_REGEX = /^[a-zA-Z0-9_-]{1,40}$/;

export const AgentIssueLabelSchema = z
  .string()
  .trim()
  .min(1, "Agent issue label must not be empty")
  .max(40, "Agent issue label must be at most 40 characters")
  .regex(
    AGENT_ISSUE_LABEL_REGEX,
    "Agent issue label may only contain letters, numbers, hyphens, and underscores",
  );

const optionalTrimmedString = z.preprocess((value) => {
  if (typeof value === "string" && value.trim() === "") {
    return undefined;
  }
  return value;
}, z.string().trim().min(1).optional());

const optionalUrlString = z.preprocess((value) => {
  if (typeof value === "string" && value.trim() === "") {
    return undefined;
  }
  return value;
}, z.string().trim().url().optional());

export const BackupConfigSchema = z.object({
  enabled: z.boolean().default(false),
  provider: z.enum(["local", "s3", "r2", "b2", "sftp"]).default("local"),
  repositoryUrl: optionalTrimmedString,
  scheduleCron: z.string().trim().min(1).default("0 3 * * *"),
  retentionDays: z.number().int().min(1).max(3650).default(30),
});
export type BackupConfig = z.infer<typeof BackupConfigSchema>;

export const AlertConfigSchema = z.object({
  enabled: z.boolean().default(false),
  channels: z.array(z.enum(["email", "webhook", "ntfy"])).default([]),
  webhookUrl: optionalUrlString,
  email: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z.string().trim().email().optional(),
  ),
  notifyOnDeployFailure: z.boolean().default(true),
  notifyOnBackupFailure: z.boolean().default(true),
  notifyOnHighSeverityFinding: z.boolean().default(true),
});
export type AlertConfig = z.infer<typeof AlertConfigSchema>;

export const R2ConfigSchema = z.object({
  enabled: z.boolean().default(false),
  accountId: optionalTrimmedString,
  bucketName: optionalTrimmedString,
  publicBaseUrl: optionalUrlString,
});
export type R2Config = z.infer<typeof R2ConfigSchema>;

export const DEFAULT_PENTEST_KALI_IMAGE = "ghcr.io/milankablar/dockyard-scanner:latest";

export const PentestLlmConfigSchema = z.object({
  enabled: z.boolean().default(false),
  baseUrl: optionalUrlString,
  model: optionalTrimmedString,
  kaliImage: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z.string().trim().min(1).default(DEFAULT_PENTEST_KALI_IMAGE),
  ),
});
export type PentestLlmConfig = z.infer<typeof PentestLlmConfigSchema>;

export const SystemConfigSchema = z
  .object({
    mode: DockyardModeSchema.default("local"),
    domain: HostnameSchema.default("localhost"),
    ownerEmail: z.string().trim().toLowerCase().email("ownerEmail must be a valid email address"),
    defaultDeployGate: DeployGateSchema.default("fast"),
    agentIssueLabel: AgentIssueLabelSchema.default("agent"),
    lanDirect: z.boolean().default(false),
    cloudflareTeamDomain: optionalTrimmedString.transform((v) => v?.toLowerCase()),
    cloudflareAccountId: optionalTrimmedString,
    cloudflareZoneId: optionalTrimmedString,
    cloudflareTunnelId: optionalTrimmedString,
    backupConfig: BackupConfigSchema.default({}),
    alertConfig: AlertConfigSchema.default({}),
    r2Config: R2ConfigSchema.default({}),
    pentestLlmConfig: PentestLlmConfigSchema.default({}),
  })
  .strict()
  .superRefine((cfg, ctx) => {
    if (cfg.mode === "cloudflare" && (cfg.domain === "localhost" || !cfg.domain.includes("."))) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["domain"],
        message: 'Cloudflare mode requires a public domain (cannot be "localhost")',
      });
    }
  });

export type SystemConfig = z.infer<typeof SystemConfigSchema>;

/**
 * Parses and normalizes system configuration, seamlessly upgrading legacy
 * `defaultWorkflowMode` ("maker" | "pro") and stripping deprecated `remotePentestEnabled`
 * fields stored in existing SQLite databases.
 */
export function parseSystemConfig(input: unknown): SystemConfig {
  if (input && typeof input === "object" && !Array.isArray(input)) {
    const raw = { ...(input as Record<string, unknown>) };
    if (raw.defaultDeployGate === undefined && raw.defaultWorkflowMode !== undefined) {
      raw.defaultDeployGate = raw.defaultWorkflowMode;
    }
    delete raw.defaultWorkflowMode;
    delete raw.remotePentestEnabled;
    return SystemConfigSchema.parse(raw);
  }
  return SystemConfigSchema.parse(input);
}
