import { waitForJob } from "../src/client-job.ts";
import type { SyncResult } from "../src/sync.ts";
import type {
  AccessMode,
  DeployRecord,
  GitHubPulse,
  PublicFeedbackRecord,
  ScanRecord,
} from "../src/types.ts";

export interface StatusResponse {
  mode: "unconfigured" | "local" | "live";
  domain: string;
  ownerEmail: string;
  hasGithub: boolean;
  hasCloudflare: boolean;
  hasWebhookSecret: boolean;
  pentest: {
    baseUrl: string;
    model: string;
    image: string;
    hasApiKey: boolean;
  };
  commitSha: string;
}

export interface AppSummary {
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
  feedbackEnabled: boolean;
  activeSha: string | null;
  status: "idle" | "building" | "running" | "failed";
  liveUrl: string;
  envKeys: string[];
  requiredEnv?: string[];
  missingEnv?: string[];
  webhookWired?: boolean;
  previews?: DeployRecord[];
  latestScan?: ScanRecord | null;
  pulse?: GitHubPulse | null;
}

export interface AppDetailResponse {
  canRollback: boolean;
  app: AppSummary;
  deploys: DeployRecord[];
  scans: ScanRecord[];
  pulse: GitHubPulse | null;
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!res.headers.get("content-type")?.includes("application/json"))
    throw new ApiError(
      res.status,
      "HQ returned an unexpected response. Sign in again or check the proxy.",
    );
  const data = (await res.json()) as T & { error?: unknown };
  if (!res.ok) {
    const err =
      typeof data.error === "string"
        ? data.error
        : data.error
          ? JSON.stringify(data.error)
          : `Request failed (${res.status})`;
    throw new ApiError(res.status, err);
  }
  if (res.status === 202 && "job" in data && typeof data.job === "string")
    return waitForJob<T>(data.job, path, (url) => request("GET", url));
  return data;
}

export const api = {
  status: () => request<StatusResponse>("GET", "/api/status"),
  setup: (body: Record<string, unknown>) =>
    request<{
      ok: boolean;
      mode: "local" | "live";
      apiToken: string;
      webhookSecret: string;
      hqUrl?: string;
      webhookUrl?: string;
    }>("POST", "/api/setup", body),
  saveSettings: (body: Record<string, unknown>) =>
    request<{ ok: boolean; apiToken?: string; webhookSecret?: string }>(
      "PUT",
      "/api/settings",
      body,
    ),
  resyncCloudflare: () =>
    request<{ ok: boolean; appsSynced: number }>("POST", "/api/settings/resync-cloudflare"),
  repos: () =>
    request<{ repos: Array<{ fullName: string; defaultBranch: string; private: boolean }> }>(
      "GET",
      "/api/github/repos",
    ),
  apps: (pulse = false) =>
    request<{ apps: AppSummary[] }>("GET", `/api/apps?pulse=${pulse ? "1" : "0"}`),
  appDetail: (slug: string) =>
    request<AppDetailResponse>("GET", `/api/apps/${encodeURIComponent(slug)}`),
  createApp: (body: Record<string, unknown>) =>
    request<{ app: AppSummary; webhookWired?: boolean; webhookWarning?: string }>(
      "POST",
      "/api/apps",
      body,
    ),
  syncApps: () => request<SyncResult>("POST", "/api/apps/sync"),
  wireWebhook: (slug: string) =>
    request<{ ok: boolean; created: boolean; id: number; url: string }>(
      "POST",
      `/api/apps/${encodeURIComponent(slug)}/webhook`,
    ),
  publicFeedback: (slug?: string) =>
    request<{ items: PublicFeedbackRecord[] }>(
      "GET",
      slug ? `/api/feedback?slug=${encodeURIComponent(slug)}` : "/api/feedback",
    ),
  promoteFeedback: (id: string, label: "feedback" | "scope" | "build") =>
    request<{ issue: { number: number; url: string }; item: PublicFeedbackRecord }>(
      "POST",
      `/api/feedback/${encodeURIComponent(id)}/promote`,
      { label },
    ),
  dismissFeedback: (id: string) =>
    request<{ ok: boolean }>("DELETE", `/api/feedback/${encodeURIComponent(id)}`),
  deleteApp: (slug: string) =>
    request<{ ok: boolean }>("DELETE", `/api/apps/${encodeURIComponent(slug)}`),
  deploy: (slug: string, kind: "prod" | "preview" = "prod", ref?: string) =>
    request<{ deploy: DeployRecord }>("POST", `/api/apps/${encodeURIComponent(slug)}/deploy`, {
      kind,
      ref,
    }),
  rollback: (slug: string) =>
    request<{ deploy: DeployRecord }>("POST", `/api/apps/${encodeURIComponent(slug)}/rollback`),
  setAccess: (slug: string, accessMode: AccessMode, allowlistEmails: string[]) =>
    request<{ app: AppSummary }>("PUT", `/api/apps/${encodeURIComponent(slug)}/access`, {
      accessMode,
      allowlistEmails,
    }),
  setEnv: (slug: string, set: Record<string, string>, unset: string[]) =>
    request<{ envKeys: string[] }>("PUT", `/api/apps/${encodeURIComponent(slug)}/env`, {
      set,
      unset,
    }),
  logs: (slug: string) =>
    request<{ logs: string }>("GET", `/api/apps/${encodeURIComponent(slug)}/logs`),
  pentest: (slug: string) =>
    request<{ scan: ScanRecord }>("POST", `/api/apps/${encodeURIComponent(slug)}/pentest`),
  scanFindingIssue: (slug: string, scanId: string, findingIndex: number, triggerBuild: boolean) =>
    request<{ issue: { number: number; url: string } }>(
      "POST",
      `/api/apps/${encodeURIComponent(slug)}/scans/${encodeURIComponent(scanId)}/issue`,
      { findingIndex, triggerBuild },
    ),
  createIssue: (
    slug: string,
    body: { title: string; body: string; label: string; autoShip: boolean },
  ) =>
    request<{ issue: { number: number; url: string } }>(
      "POST",
      `/api/apps/${encodeURIComponent(slug)}/issue`,
      body,
    ),
};
