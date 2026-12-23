import { index, integer, primaryKey, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  valueJson: text("value_json").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const apps = sqliteTable("apps", {
  id: text("id").primaryKey(),
  slug: text("slug").notNull().unique(),
  repoOwner: text("repo_owner").notNull(),
  repoName: text("repo_name").notNull(),
  defaultBranch: text("default_branch").notNull().default("main"),
  visibility: text("visibility", { enum: ["private", "gated", "public"] })
    .notNull()
    .default("private"),
  workflowMode: text("workflow_mode", { enum: ["fast", "proper", "maker", "pro"] })
    .notNull()
    .default("fast"),
  customDomain: text("custom_domain"),
  status: text("status").notNull().default("pending"),
  liveSha: text("live_sha"),
  prevSha: text("prev_sha"),
  liveContainerId: text("live_container_id"),
  liveImageTag: text("live_image_tag"),
  prevImageTag: text("prev_image_tag"),
  appYamlJson: text("app_yaml_json"),
  approvedExposureJson: text("approved_exposure_json"),
  pendingExposureJson: text("pending_exposure_json"),
  lastDeployedAt: text("last_deployed_at"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const addressBookGroups = sqliteTable("address_book_groups", {
  id: text("id").primaryKey(),
  slug: text("slug").notNull().unique(),
  name: text("name").notNull(),
  emailsJson: text("emails_json").notNull().default("[]"),
  cfPolicyId: text("cf_policy_id"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const appGroupAccess = sqliteTable(
  "app_group_access",
  {
    appId: text("app_id")
      .notNull()
      .references(() => apps.id, { onDelete: "cascade" }),
    groupId: text("group_id")
      .notNull()
      .references(() => addressBookGroups.id, { onDelete: "cascade" }),
  },
  (table) => [primaryKey({ columns: [table.appId, table.groupId] })],
);

export const deployments = sqliteTable(
  "deployments",
  {
    id: text("id").primaryKey(),
    appId: text("app_id")
      .notNull()
      .references(() => apps.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["prod", "preview"] }).notNull(),
    ref: text("ref").notNull(),
    prNumber: integer("pr_number"),
    commitSha: text("commit_sha").notNull(),
    status: text("status").notNull(),
    imageTag: text("image_tag"),
    containerId: text("container_id"),
    backupPath: text("backup_path"),
    errorCode: text("error_code"),
    errorSummary: text("error_summary"),
    errorDetail: text("error_detail"),
    logsExcerpt: text("logs_excerpt"),
    lastActiveAt: text("last_active_at"),
    startedAt: text("started_at"),
    finishedAt: text("finished_at"),
    createdAt: text("created_at").notNull(),
  },
  (table) => [index("idx_deployments_app_created").on(table.appId, table.createdAt)],
);

export const backups = sqliteTable(
  "backups",
  {
    id: text("id").primaryKey(),
    appId: text("app_id").references(() => apps.id, { onDelete: "set null" }),
    kind: text("kind").notNull(),
    filename: text("filename").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    sha256: text("sha256").notNull(),
    integrityOk: integer("integrity_ok", { mode: "boolean" }).notNull().default(false),
    createdAt: text("created_at").notNull(),
  },
  (table) => [index("idx_backups_app_created").on(table.appId, table.createdAt)],
);

export const metricsHourly = sqliteTable(
  "metrics_hourly",
  {
    appId: text("app_id")
      .notNull()
      .references(() => apps.id, { onDelete: "cascade" }),
    bucketHour: text("bucket_hour").notNull(),
    requests: integer("requests").notNull().default(0),
    status2xx: integer("status_2xx").notNull().default(0),
    status4xx: integer("status_4xx").notNull().default(0),
    status5xx: integer("status_5xx").notNull().default(0),
    latencySumMs: real("latency_sum_ms").notNull().default(0),
    p95Ms: real("p95_ms").notNull().default(0),
    uptimeChecks: integer("uptime_checks").notNull().default(0),
    uptimeOk: integer("uptime_ok").notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.appId, table.bucketHour] })],
);

export const pentestRuns = sqliteTable(
  "pentest_runs",
  {
    id: text("id").primaryKey(),
    appId: text("app_id")
      .notNull()
      .references(() => apps.id, { onDelete: "cascade" }),
    commitSha: text("commit_sha").notNull(),
    adapter: text("adapter").notNull(),
    trigger: text("trigger").notNull(),
    status: text("status").notNull(),
    summaryJson: text("summary_json"),
    startedAt: text("started_at"),
    finishedAt: text("finished_at"),
    createdAt: text("created_at").notNull(),
  },
  (table) => [index("idx_pentest_runs_app_created").on(table.appId, table.createdAt)],
);

export const pentestFindings = sqliteTable(
  "pentest_findings",
  {
    id: text("id").primaryKey(),
    appId: text("app_id")
      .notNull()
      .references(() => apps.id, { onDelete: "cascade" }),
    runId: text("run_id")
      .notNull()
      .references(() => pentestRuns.id, { onDelete: "cascade" }),
    fingerprint: text("fingerprint").notNull(),
    severity: text("severity", { enum: ["critical", "high", "medium", "low", "info"] }).notNull(),
    rule: text("rule").notNull(),
    method: text("method").notNull(),
    path: text("path").notNull(),
    title: text("title").notNull(),
    description: text("description").notNull(),
    fixPrompt: text("fix_prompt").notNull(),
    status: text("status", { enum: ["open", "resolved", "suppressed"] })
      .notNull()
      .default("open"),
    suppressReason: text("suppress_reason"),
    githubIssueNumber: integer("github_issue_number"),
    firstSeenAt: text("first_seen_at").notNull(),
    lastSeenAt: text("last_seen_at").notNull(),
    resolvedAt: text("resolved_at"),
  },
  (table) => [index("idx_pentest_findings_app_fp").on(table.appId, table.fingerprint)],
);

export const feedbackItems = sqliteTable(
  "feedback_items",
  {
    id: text("id").primaryKey(),
    appId: text("app_id")
      .notNull()
      .references(() => apps.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    title: text("title").notNull(),
    body: text("body").notNull(),
    pageUrl: text("page_url"),
    screenshotUrl: text("screenshot_url"),
    authorEmail: text("author_email"),
    status: text("status").notNull().default("open"),
    githubIssueNumber: integer("github_issue_number"),
    metadataJson: text("metadata_json"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [index("idx_feedback_items_app_status").on(table.appId, table.status)],
);

export const auditEvents = sqliteTable(
  "audit_events",
  {
    id: text("id").primaryKey(),
    actor: text("actor").notNull(),
    action: text("action").notNull(),
    target: text("target").notNull(),
    detailJson: text("detail_json"),
    createdAt: text("created_at").notNull(),
  },
  (table) => [index("idx_audit_events_created").on(table.createdAt)],
);

export const dockyardSchema = {
  settings,
  apps,
  addressBookGroups,
  appGroupAccess,
  deployments,
  backups,
  metricsHourly,
  pentestRuns,
  pentestFindings,
  feedbackItems,
  auditEvents,
};
