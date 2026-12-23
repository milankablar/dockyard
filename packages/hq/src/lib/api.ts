import type {
  AppAccessLevel,
  AppAccessSpec,
  AppYaml,
  DockyardMode,
  ErrorCard,
  PortableConfigSnapshot,
  SystemConfig,
  WorkflowMode,
} from "@dockyard/core";
import type { DockyardApiType } from "@dockyard/engine";
import { hc } from "hono/client";

const SETUP_TOKEN_STORAGE_KEY = "dockyard_setup_token";

export function getStoredSetupToken(): string {
  try {
    return window.sessionStorage.getItem(SETUP_TOKEN_STORAGE_KEY) ?? "";
  } catch {
    return "";
  }
}

export function setStoredSetupToken(token: string): void {
  try {
    const trimmed = token.trim();
    if (trimmed) {
      window.sessionStorage.setItem(SETUP_TOKEN_STORAGE_KEY, trimmed);
    } else {
      window.sessionStorage.removeItem(SETUP_TOKEN_STORAGE_KEY);
    }
  } catch {
    // Ignore storage unavailability
  }
}

export function captureSetupTokenFromUrl(): string {
  const params = new URLSearchParams(window.location.search);
  const fromQuery = params.get("token")?.trim();
  if (fromQuery) {
    setStoredSetupToken(fromQuery);
    return fromQuery;
  }
  return getStoredSetupToken();
}

export class ApiError extends Error {
  public readonly status: number;
  public readonly code?: string;
  public readonly data?: Record<string, unknown>;

  constructor(message: string, status: number, code?: string, data?: Record<string, unknown>) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

// Typed Hono RPC client targeting same-origin Dockyard server
export const rpc = hc<DockyardApiType>("/", {
  fetch: (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const setupToken = getStoredSetupToken();
    if (setupToken && !headers.has("X-Dockyard-Setup-Token")) {
      headers.set("X-Dockyard-Setup-Token", setupToken);
    }
    return fetch(input, { ...init, headers });
  },
});

async function requestJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  const setupToken = getStoredSetupToken();
  if (setupToken && !headers.has("X-Dockyard-Setup-Token")) {
    headers.set("X-Dockyard-Setup-Token", setupToken);
  }
  if (init.body && typeof init.body === "string" && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  const res = await fetch(path, { ...init, headers });
  const text = await res.text();
  let parsed: Record<string, unknown> | null = null;
  if (text) {
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      parsed = null;
    }
  }

  if (!res.ok) {
    const msg =
      (parsed && typeof parsed.error === "string" && parsed.error) ||
      (parsed && typeof parsed.message === "string" && parsed.message) ||
      `Request failed (${res.status})`;
    const code = parsed && typeof parsed.code === "string" ? parsed.code : undefined;
    throw new ApiError(msg, res.status, code, parsed ?? undefined);
  }

  return (parsed ?? {}) as T;
}

// --- Shared API DTO Types ---

export interface SetupStepsState {
  setupComplete: boolean;
  modeSelected: boolean;
  recoveryKeyConfirmed: boolean;
  githubConfigured: boolean;
  cloudflareConfigured: boolean;
  preflightPassed: boolean;
  completedAt: string | null;
}

export interface SetupStatusResponse {
  setupComplete: boolean;
  mode: DockyardMode;
  domain: string;
  ownerEmail: string;
  quickTunnelUrl: string | null;
  githubAppSlug?: string | null;
  githubInstallUrl?: string | null;
  steps: SetupStepsState;
  tokenExpiresAt: string | null;
}

export interface PreflightProbe {
  id: string;
  name: string;
  ok: boolean;
  message: string;
}

export interface DeploymentRow {
  id: string;
  appId: string;
  kind: "prod" | "preview";
  ref: string;
  prNumber: number | null;
  commitSha: string;
  status: string;
  imageTag: string | null;
  containerId: string | null;
  backupPath: string | null;
  errorCode: string | null;
  errorSummary: string | null;
  errorDetail: string | null;
  logsExcerpt: string | null;
  lastActiveAt: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
}

export interface AppSummary {
  id: string;
  slug: string;
  repoOwner: string;
  repoName: string;
  defaultBranch: string;
  visibility: AppAccessLevel;
  workflowMode: WorkflowMode;
  customDomain: string | null;
  status: string;
  liveSha: string | null;
  prevSha: string | null;
  lastDeployedAt: string | null;
  pendingExposure: AppAccessSpec | null;
  latestDeployment: DeploymentRow | null;
  metrics24h: {
    requests: number;
    status5xx: number;
    uptimePercent: number;
  };
  openPentestCount: number;
  db: "none" | "sqlite";
  domain: string;
  appUrl: string;
  domains: string[];
  healthcheck: string;
  pushedAt: string;
  htmlUrl: string;
}

export interface SecretKeyMeta {
  key: string;
  updatedAt: string;
  fingerprint: string;
}

export interface PentestRunRow {
  id: string;
  appId: string;
  commitSha: string;
  adapter: string;
  trigger: string;
  status: string;
  summaryJson: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
}

export interface PentestFindingRow {
  id: string;
  appId: string;
  runId: string;
  fingerprint: string;
  severity: "critical" | "high" | "medium" | "low" | "info";
  rule: string;
  method: string;
  path: string;
  title: string;
  description: string;
  fixPrompt: string;
  status: "open" | "resolved" | "suppressed";
  suppressReason: string | null;
  githubIssueNumber: number | null;
  firstSeenAt: string;
  lastSeenAt: string;
  resolvedAt: string | null;
}

export interface BackupRow {
  id: string;
  appId: string | null;
  kind: string;
  filename: string;
  sizeBytes: number;
  sha256: string;
  integrityOk: boolean;
  createdAt: string;
}

export interface AppDetailResponse {
  app: {
    id: string;
    slug: string;
    repoOwner: string;
    repoName: string;
    defaultBranch: string;
    visibility: AppAccessLevel;
    workflowMode: WorkflowMode;
    customDomain: string | null;
    status: string;
    liveSha: string | null;
    prevSha: string | null;
    liveContainerId: string | null;
    liveImageTag: string | null;
    prevImageTag: string | null;
    lastDeployedAt: string | null;
    createdAt: string;
    updatedAt: string;
  };
  mode: DockyardMode;
  domain: string;
  primaryUrl: string;
  appYaml: AppYaml | null;
  approvedExposure: AppAccessSpec | null;
  pendingExposure: AppAccessSpec | null;
  deployments: DeploymentRow[];
  envKeys: SecretKeyMeta[];
  pentestRuns: PentestRunRow[];
  pentestFindings: PentestFindingRow[];
  backups: BackupRow[];
  groupIds: string[];
}

export interface AddressBookGroup {
  id: string;
  slug: string;
  name: string;
  emails: string[];
  appSlugs?: string[];
  createdAt?: string;
  updatedAt?: string;
}

export interface FeedbackReply {
  author: string;
  body: string;
  createdAt: string;
}

export interface FeedbackItem {
  id: string;
  appId: string;
  appSlug: string | null;
  kind: string;
  title: string;
  body: string;
  pageUrl: string | null;
  screenshotUrl: string | null;
  authorEmail: string | null;
  status: string;
  githubIssueNumber: number | null;
  metadata: (Record<string, unknown> & { replies?: FeedbackReply[] }) | null;
  createdAt: string;
  updatedAt: string;
}

export interface MetricBucket {
  appId: string;
  bucketHour: string;
  requests: number;
  status2xx: number;
  status4xx: number;
  status5xx: number;
  latencySumMs: number;
  p95Ms: number;
  uptimeChecks: number;
  uptimeOk: number;
}

export interface MetricsOverviewResponse {
  windowDays: number;
  totals: {
    requests: number;
    status2xx: number;
    status4xx: number;
    status5xx: number;
    latencySumMs: number;
    maxP95Ms: number;
    uptimeChecks: number;
    uptimeOk: number;
    avgLatencyMs: number;
    uptimePercent: number;
  };
  buckets: MetricBucket[];
}

export interface DoctorCheck {
  id: string;
  ok: boolean;
  summary: string;
}

export interface DoctorResponse {
  ok: boolean;
  version: string;
  commitSha: string;
  mode: DockyardMode;
  setupComplete: boolean;
  appsSummary: {
    total: number;
    live: number;
  };
  diskUsage: {
    imagesBytes: number;
    containersBytes: number;
    volumesBytes: number;
    buildCacheBytes: number;
    totalDockerBytes: number;
    totalDiskBytes: number;
    freeDiskBytes: number;
    usedPercent: number;
  } | null;
  checks: DoctorCheck[];
}

export interface SystemSettingsResponse {
  config: SystemConfig;
  configuredSecrets: string[];
  cloudflareAccessAudSet: boolean;
}

export interface CliTokenSummary {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export function parseDeploymentErrorCard(dep: DeploymentRow): ErrorCard | null {
  if (dep.errorDetail) {
    try {
      const parsed = JSON.parse(dep.errorDetail) as ErrorCard;
      if (parsed && typeof parsed.title === "string") {
        return parsed;
      }
    } catch {
      // Fall back below
    }
  }
  if (dep.errorSummary || dep.errorCode) {
    return {
      code: (dep.errorCode as ErrorCard["code"]) ?? "DEPLOY_FAILED",
      title: dep.errorCode ?? "Deployment failed",
      summary: dep.errorSummary ?? "Deployment encountered an unexpected error.",
      action: "Review the log excerpt below, resolve the issue, and redeploy.",
      copyPromptForAi: `Fix this Dockyard deployment error (${dep.errorCode ?? "DEPLOY_FAILED"}): ${dep.errorSummary ?? ""}\n\n${dep.logsExcerpt ?? ""}`,
      rawExcerpt: dep.logsExcerpt ?? "",
    };
  }
  return null;
}

// --- Typed API Facade ---

export const api = {
  // Health & Setup
  async getHealth() {
    const res = await rpc.healthz.$get();
    if (!res.ok) {
      throw new ApiError("Health check failed", res.status);
    }
    return res.json();
  },

  getSetupStatus(): Promise<SetupStatusResponse> {
    return requestJson("/api/setup/status");
  },

  setSetupMode(body: {
    mode: DockyardMode;
    domain?: string;
    ownerEmail: string;
    defaultWorkflowMode?: WorkflowMode;
  }) {
    return requestJson<{ ok: boolean; config: SystemConfig; steps: SetupStepsState }>(
      "/api/setup/mode",
      { method: "POST", body: JSON.stringify(body) },
    );
  },

  getRecoveryKey(): Promise<{ recoveryKey: string; warning: string }> {
    return requestJson("/api/setup/recovery-key");
  },

  confirmRecoveryKey(): Promise<{ ok: boolean; recoveryKeyConfirmed: boolean }> {
    return requestJson("/api/setup/recovery-key/confirm", { method: "POST" });
  },

  createGitHubManifest(body: { name?: string; publicBaseUrl: string }) {
    return requestJson<{
      manifest: Record<string, unknown>;
      createUrl: string;
      state: string;
    }>("/api/setup/github/manifest", { method: "POST", body: JSON.stringify(body) });
  },

  connectCloudflare(body: {
    apiToken: string;
    domain?: string;
    accountId?: string;
    zoneId?: string;
    tunnelName?: string;
    accessAud?: string;
  }) {
    return requestJson<{
      ok: boolean;
      zeroTrustActive: boolean;
      domain?: string;
      hqUrl?: string;
      teamDomain?: string;
      accessAudConfigured?: boolean;
      tunnelId?: string;
      permanentTunnelSwapped?: boolean;
      swapScheduled?: boolean;
      activationUrl?: string;
      message?: string;
    }>("/api/setup/cloudflare", { method: "POST", body: JSON.stringify(body) });
  },

  runPreflight(): Promise<{ passed: boolean; probes: PreflightProbe[] }> {
    return requestJson("/api/setup/preflight", { method: "POST" });
  },

  completeSetup(): Promise<{ ok: boolean; setupComplete: boolean; completedAt: string }> {
    return requestJson("/api/setup/complete", { method: "POST" });
  },

  // Apps
  listApps(): Promise<{ fetchedAt: string; apps: AppSummary[] }> {
    return requestJson("/api/apps");
  },

  createApp(body: {
    slug: string;
    repoOwner?: string;
    repoName?: string;
    defaultBranch?: string;
    workflowMode?: WorkflowMode;
    db?: "none" | "sqlite";
    templateId?: "web" | "app";
    archetype?: "game" | "tool" | "website" | "custom";
    visibility?: "private" | "gated";
    createGitHubRepo?: boolean;
    deployNow?: boolean;
  }) {
    return requestJson<{ ok: boolean; app: AppDetailResponse["app"] }>("/api/apps", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  importApp(body: {
    slug: string;
    repoOwner: string;
    repoName: string;
    defaultBranch?: string;
    workflowMode?: WorkflowMode;
  }) {
    return requestJson<{ ok: boolean; app: AppDetailResponse["app"] }>("/api/apps/import", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  getApp(slug: string): Promise<AppDetailResponse> {
    return requestJson(`/api/apps/${encodeURIComponent(slug)}`);
  },

  updateApp(
    slug: string,
    body: {
      workflowMode?: WorkflowMode;
      customDomain?: string | null;
      visibility?: AppAccessLevel;
      publicPaths?: string[];
      protectedPaths?: string[];
    },
  ) {
    return requestJson<{ ok: boolean; app: AppDetailResponse["app"] }>(
      `/api/apps/${encodeURIComponent(slug)}`,
      { method: "PATCH", body: JSON.stringify(body) },
    );
  },

  deleteApp(slug: string) {
    return requestJson<{ ok: boolean; deletedSlug: string }>(
      `/api/apps/${encodeURIComponent(slug)}`,
      { method: "DELETE" },
    );
  },

  approveExposure(slug: string) {
    return requestJson<{ ok: boolean; approvedExposure: AppAccessSpec }>(
      `/api/apps/${encodeURIComponent(slug)}/exposure/approve`,
      { method: "POST" },
    );
  },

  rejectExposure(slug: string) {
    return requestJson<{ ok: boolean }>(`/api/apps/${encodeURIComponent(slug)}/exposure/reject`, {
      method: "POST",
    });
  },

  triggerDeploy(
    slug: string,
    body: {
      kind?: "prod" | "preview";
      ref?: string;
      commitSha?: string;
      exposureApproved?: boolean;
    } = {},
  ) {
    return requestJson<{
      ok: boolean;
      result: { ok: boolean; deploymentId: string; status: string; errorCard?: ErrorCard };
    }>(`/api/apps/${encodeURIComponent(slug)}/deploy`, {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  publishMakerDraft(slug: string) {
    return requestJson<{ ok: boolean; error?: string }>(
      `/api/apps/${encodeURIComponent(slug)}/publish`,
      { method: "POST" },
    );
  },

  undoDeploy(slug: string) {
    return requestJson<{ ok: boolean; errorCard?: ErrorCard }>(
      `/api/apps/${encodeURIComponent(slug)}/undo`,
      { method: "POST" },
    );
  },

  rollbackDeploy(slug: string, backupId?: string) {
    return requestJson<{ ok: boolean; errorCard?: ErrorCard }>(
      `/api/apps/${encodeURIComponent(slug)}/rollback`,
      { method: "POST", body: JSON.stringify(backupId ? { backupId } : {}) },
    );
  },

  getLogs(slug: string, tail = 200): Promise<{ logs: string; containerId: string | null }> {
    return requestJson(`/api/apps/${encodeURIComponent(slug)}/logs?tail=${tail}`);
  },

  wakePreview(slug: string, deploymentId: string) {
    return requestJson<{ ok: boolean }>(
      `/api/apps/${encodeURIComponent(slug)}/previews/${encodeURIComponent(deploymentId)}/wake`,
      { method: "POST" },
    );
  },

  sleepPreview(slug: string, deploymentId: string) {
    return requestJson<{ ok: boolean }>(
      `/api/apps/${encodeURIComponent(slug)}/previews/${encodeURIComponent(deploymentId)}/sleep`,
      { method: "POST" },
    );
  },

  // Env Vars (Write-Only)
  listEnvKeys(slug: string): Promise<{ keys: SecretKeyMeta[] }> {
    return requestJson(`/api/apps/${encodeURIComponent(slug)}/env`);
  },

  setEnvVar(slug: string, key: string, value: string, redeploy = false) {
    return requestJson<{
      ok: boolean;
      key: string;
      updatedAt: string;
      fingerprint: string;
      deployResult?: { ok: boolean; status: string; errorCard?: ErrorCard } | null;
    }>(`/api/apps/${encodeURIComponent(slug)}/env/${encodeURIComponent(key)}`, {
      method: "PUT",
      body: JSON.stringify({ value, redeploy }),
    });
  },

  deleteEnvVar(slug: string, key: string) {
    return requestJson<{ ok: boolean; deleted: boolean }>(
      `/api/apps/${encodeURIComponent(slug)}/env/${encodeURIComponent(key)}`,
      { method: "DELETE" },
    );
  },

  bindAppGroups(slug: string, groupIds: string[]) {
    return requestJson<{ ok: boolean; groupIds: string[] }>(
      `/api/apps/${encodeURIComponent(slug)}/groups`,
      { method: "PUT", body: JSON.stringify({ groupIds }) },
    );
  },

  // Time Machine Backups
  listBackups(slug: string): Promise<{ backups: BackupRow[] }> {
    return requestJson(`/api/apps/${encodeURIComponent(slug)}/backups`);
  },

  createBackup(slug: string) {
    return requestJson<{ ok: boolean }>(`/api/apps/${encodeURIComponent(slug)}/backups`, {
      method: "POST",
    });
  },

  restoreBackup(slug: string, backupId: string) {
    return requestJson<{ ok: boolean; containerRestarted: boolean }>(
      `/api/apps/${encodeURIComponent(slug)}/backups/${encodeURIComponent(backupId)}/restore`,
      { method: "POST" },
    );
  },

  // Security Audit / Pentest
  triggerPentest(slug: string, adapter: "builtin" | "remote" = "builtin") {
    return requestJson<{ ok: boolean; mode: string; runId?: string }>(
      `/api/apps/${encodeURIComponent(slug)}/pentest`,
      { method: "POST", body: JSON.stringify({ adapter, trigger: "manual" }) },
    );
  },

  suppressFinding(slug: string, findingId: string, reason: string) {
    return requestJson<{ ok: boolean; findingId: string; status: string }>(
      `/api/apps/${encodeURIComponent(slug)}/pentest/findings/${encodeURIComponent(findingId)}/suppress`,
      { method: "POST", body: JSON.stringify({ reason }) },
    );
  },

  // Metrics
  getMetricsOverview(): Promise<MetricsOverviewResponse> {
    return requestJson("/api/metrics/overview");
  },

  getAppMetrics(
    slug: string,
  ): Promise<{ slug: string; windowDays: number; buckets: MetricBucket[] }> {
    return requestJson(`/api/metrics/apps/${encodeURIComponent(slug)}`);
  },

  // Groups
  listGroups(): Promise<{ groups: AddressBookGroup[] }> {
    return requestJson("/api/groups");
  },

  createGroup(body: { slug: string; name: string; emails: string[] }) {
    return requestJson<{ ok: boolean; group: AddressBookGroup }>("/api/groups", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  updateGroup(id: string, body: { name?: string; emails?: string[] }) {
    return requestJson<{ ok: boolean; group: AddressBookGroup }>(
      `/api/groups/${encodeURIComponent(id)}`,
      { method: "PATCH", body: JSON.stringify(body) },
    );
  },

  deleteGroup(id: string) {
    return requestJson<{ ok: boolean }>(`/api/groups/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  },

  // Feedback
  listFeedback(
    params: { status?: string; appSlug?: string } = {},
  ): Promise<{ items: FeedbackItem[] }> {
    const query = new URLSearchParams();
    if (params.status && params.status !== "all") {
      query.set("status", params.status);
    }
    if (params.appSlug) {
      query.set("appSlug", params.appSlug);
    }
    const qs = query.toString();
    return requestJson(`/api/feedback${qs ? `?${qs}` : ""}`);
  },

  createFeedback(body: {
    appSlug: string;
    kind?: string;
    title: string;
    body: string;
    pageUrl?: string;
    screenshotDataUrl?: string;
    createGitHubIssue?: boolean;
  }) {
    return requestJson<{ ok: boolean; item: FeedbackItem }>("/api/feedback", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  updateFeedback(
    id: string,
    body: {
      status?: "open" | "in_progress" | "done" | "dismissed" | "resolved" | "closed";
      reply?: string;
      createGitHubIssue?: boolean;
    },
  ) {
    return requestJson<{ ok: boolean; item: FeedbackItem }>(
      `/api/feedback/${encodeURIComponent(id)}`,
      { method: "PATCH", body: JSON.stringify(body) },
    );
  },

  // Doctor & System
  getDoctor(): Promise<DoctorResponse> {
    return requestJson("/api/doctor");
  },

  runJanitor() {
    return requestJson<{
      ok: boolean;
      result: {
        removedImages: string[];
        reclaimedBuildCacheBytes: number;
        truncatedLogFiles: string[];
      };
    }>("/api/doctor/janitor", { method: "POST" });
  },

  getSettings(): Promise<SystemSettingsResponse> {
    return requestJson("/api/system/settings");
  },

  updateSettings(body: Record<string, unknown>) {
    return requestJson<{ ok: boolean; config: SystemConfig }>("/api/system/settings", {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  },

  sendTestAlert() {
    return requestJson<{ ok: boolean; sent: boolean; message: string }>("/api/system/alerts/test", {
      method: "POST",
    });
  },

  exportConfig(): Promise<PortableConfigSnapshot> {
    return requestJson("/api/system/config/export");
  },

  importConfig(snapshot: unknown) {
    return requestJson<{ ok: boolean; importedApps: number; importedGroups: number }>(
      "/api/system/config/import",
      { method: "POST", body: JSON.stringify(snapshot) },
    );
  },

  triggerUpgrade(targetImage: string) {
    return requestJson<{ ok: boolean }>("/api/system/upgrade", {
      method: "POST",
      body: JSON.stringify({ targetImage }),
    });
  },

  // CLI Auth
  approveCliCode(code: string) {
    return requestJson<{ ok: boolean; tokenId: string }>("/api/cli/auth/approve", {
      method: "POST",
      body: JSON.stringify({ code }),
    });
  },

  listCliTokens(): Promise<{ tokens: CliTokenSummary[] }> {
    return requestJson("/api/cli/tokens");
  },

  revokeCliToken(id: string) {
    return requestJson<{ ok: boolean }>(`/api/cli/tokens/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  },
};
