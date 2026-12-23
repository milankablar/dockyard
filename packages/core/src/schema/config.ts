import { z } from "zod";
import { AppAccessLevelSchema, AppSlugSchema, ENV_VAR_NAME_REGEX } from "./app-yaml.ts";

export const DockyardModeSchema = z.enum(["local", "cloudflare"]);
export type DockyardMode = z.infer<typeof DockyardModeSchema>;

export const WorkflowModeSchema = z.enum(["maker", "pro"]);
export type WorkflowMode = z.infer<typeof WorkflowModeSchema>;

const HOSTNAME_REGEX =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

export const HostnameSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(HOSTNAME_REGEX, "Must be a valid hostname or domain name");

export const BackupConfigSchema = z.object({
  enabled: z.boolean().default(false),
  provider: z.enum(["local", "s3", "r2", "b2", "sftp"]).default("local"),
  repositoryUrl: z.string().trim().min(1).optional(),
  scheduleCron: z.string().trim().min(1).default("0 3 * * *"),
  retentionDays: z.number().int().min(1).max(3650).default(30),
});
export type BackupConfig = z.infer<typeof BackupConfigSchema>;

export const AlertConfigSchema = z.object({
  enabled: z.boolean().default(false),
  channels: z.array(z.enum(["email", "webhook", "ntfy"])).default([]),
  webhookUrl: z.string().url().optional(),
  email: z.string().email().optional(),
  notifyOnDeployFailure: z.boolean().default(true),
  notifyOnBackupFailure: z.boolean().default(true),
  notifyOnHighSeverityFinding: z.boolean().default(true),
});
export type AlertConfig = z.infer<typeof AlertConfigSchema>;

export const R2ConfigSchema = z.object({
  enabled: z.boolean().default(false),
  accountId: z.string().trim().min(1).optional(),
  bucketName: z.string().trim().min(1).optional(),
  publicBaseUrl: z.string().url().optional(),
});
export type R2Config = z.infer<typeof R2ConfigSchema>;

export const SystemConfigSchema = z
  .object({
    mode: DockyardModeSchema.default("local"),
    domain: HostnameSchema.default("localhost"),
    ownerEmail: z.string().trim().toLowerCase().email("ownerEmail must be a valid email address"),
    defaultWorkflowMode: WorkflowModeSchema.default("maker"),
    lanDirect: z.boolean().default(false),
    cloudflareTeamDomain: z.string().trim().toLowerCase().min(1).optional(),
    cloudflareAccountId: z.string().trim().min(1).optional(),
    cloudflareZoneId: z.string().trim().min(1).optional(),
    cloudflareTunnelId: z.string().trim().min(1).optional(),
    backupConfig: BackupConfigSchema.default({}),
    alertConfig: AlertConfigSchema.default({}),
    r2Config: R2ConfigSchema.default({}),
    remotePentestEnabled: z.boolean().default(false),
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

export const PortableAddressBookGroupSchema = z
  .object({
    slug: z
      .string()
      .trim()
      .regex(/^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$/),
    name: z.string().trim().min(1).max(100),
    emails: z.array(z.string().trim().toLowerCase().email()).default([]),
  })
  .strict();

export const PortableAppConfigSchema = z
  .object({
    slug: AppSlugSchema,
    repoOwner: z.string().trim().min(1),
    repoName: z.string().trim().min(1),
    defaultBranch: z.string().trim().min(1).default("main"),
    visibility: AppAccessLevelSchema.default("private"),
    workflowMode: WorkflowModeSchema.default("maker"),
    customDomain: HostnameSchema.nullable().default(null),
    groupSlugs: z.array(z.string().trim().min(1)).default([]),
    /**
     * Manifest of secret variable NAMES only — plaintext secret values are
     * intentionally prohibited in portable IaC config snapshots.
     */
    secretKeys: z
      .array(z.string().trim().regex(ENV_VAR_NAME_REGEX, "Invalid env key name"))
      .default([]),
  })
  .strict();

export const PortableConfigSnapshotSchema = z
  .object({
    version: z.literal(1),
    exportedAt: z.string().datetime(),
    system: SystemConfigSchema,
    addressBookGroups: z.array(PortableAddressBookGroupSchema).default([]),
    apps: z.array(PortableAppConfigSchema).default([]),
  })
  .strict();

export type PortableConfigSnapshot = z.infer<typeof PortableConfigSnapshotSchema>;

export function parseSystemConfig(input: unknown): SystemConfig {
  return SystemConfigSchema.parse(input);
}

export function createPortableConfigSnapshot(
  input: Omit<PortableConfigSnapshot, "version" | "exportedAt"> & { exportedAt?: string },
): PortableConfigSnapshot {
  return PortableConfigSnapshotSchema.parse({
    version: 1,
    exportedAt: input.exportedAt ?? new Date().toISOString(),
    system: input.system,
    addressBookGroups: input.addressBookGroups,
    apps: input.apps,
  });
}

export function parsePortableConfigSnapshot(input: unknown): PortableConfigSnapshot {
  return PortableConfigSnapshotSchema.parse(input);
}
