import { randomBytes } from "node:crypto";
import {
  CLOUDFLARE_DNS_MANAGED_COMMENT,
  CLOUDFLARE_MANAGED_PREFIX,
  type Clock,
  type CloudflareAccessAppSpec,
  type CloudflareAccessPolicySpec,
  type CloudflareAdapter,
  type CloudflareCurrentState,
  type CloudflareDiffPlan,
  type CloudflareDnsRecord,
  type CloudflareTunnelIngressRule,
  type JwksDocument,
  type Logger,
} from "@dockyard/core";
import { createNoopLogger, createSystemClock } from "../runtime/defaults.ts";

export interface CloudflareTokenVerifyResult {
  valid: boolean;
  id: string | null;
  status: string;
  message?: string;
}

export interface CloudflareZoneSummary {
  id: string;
  name: string;
  status: string;
  accountId: string;
  accountName: string;
}

export interface CloudflareAccountSummary {
  id: string;
  name: string;
}

export interface CloudflareZeroTrustStatus {
  active: boolean;
  teamDomain: string | null;
  activationUrl: string;
  permissionError?: string;
}

export interface RealCloudflareAdapterOptions {
  apiToken?: string;
  getApiToken?: () => Promise<string | undefined>;
  apiBaseUrl?: string;
  fetchFn?: typeof fetch;
  clock?: Clock;
  logger?: Logger;
  jwksTtlMs?: number;
}

interface CfApiEnvelope<T> {
  success: boolean;
  result: T;
  errors?: Array<{ code?: number; message?: string }>;
  messages?: Array<{ code?: number; message?: string }>;
}

export class CloudflareApiError extends Error {
  public readonly status: number;
  public readonly errors: Array<{ code?: number; message?: string }>;

  constructor(
    message: string,
    status: number,
    errors: Array<{ code?: number; message?: string }> = [],
  ) {
    super(message);
    this.name = "CloudflareApiError";
    this.status = status;
    this.errors = errors;
  }
}

function normalizeTeamDomainHost(teamDomain: string): string {
  const cleaned = teamDomain
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/+$/, "");
  if (cleaned.endsWith(".cloudflareaccess.com")) {
    return cleaned;
  }
  return `${cleaned}.cloudflareaccess.com`;
}

function isManagedDnsRecord(record: CloudflareDnsRecord, tunnelId: string): boolean {
  if (record.comment?.startsWith(CLOUDFLARE_DNS_MANAGED_COMMENT)) {
    return true;
  }
  return record.type.toUpperCase() === "CNAME" && record.content === `${tunnelId}.cfargotunnel.com`;
}

function assertManagedAccessName(name: string, action: string): void {
  if (!name.startsWith(CLOUDFLARE_MANAGED_PREFIX)) {
    throw new Error(
      `Refusing to ${action} unmanaged Cloudflare Access resource "${name}" (missing "${CLOUDFLARE_MANAGED_PREFIX}" prefix)`,
    );
  }
}

function buildPolicyIncludePayload(
  policy: CloudflareAccessPolicySpec,
): Array<Record<string, unknown>> {
  if (policy.everyone) {
    return [{ everyone: {} }];
  }
  const emails = policy.includeEmails ?? [];
  if (emails.length === 0) {
    return [];
  }
  return emails.map((email) => ({ email: { email } }));
}

function parsePolicyInclude(include: Array<Record<string, unknown>> | undefined): {
  everyone: boolean;
  includeEmails: string[];
} {
  let everyone = false;
  const emails: string[] = [];
  for (const rule of include ?? []) {
    if ("everyone" in rule) {
      everyone = true;
    }
    const emailObj = rule.email as { email?: string } | undefined;
    if (typeof emailObj?.email === "string" && emailObj.email.length > 0) {
      emails.push(emailObj.email.trim().toLowerCase());
    }
  }
  return { everyone, includeEmails: Array.from(new Set(emails)).sort() };
}

/**
 * Cloudflare API v4 adapter enforcing strict single-owner resource boundaries:
 * - Only manages Dockyard-managed DNS records (`dockyard:managed` / tunnel CNAME)
 * - Only manages `dockyard:`-prefixed Access policies and applications
 * - Never touches unmanaged records (e.g. R2 `ship-assets`, MX, TXT)
 */
export class RealCloudflareAdapter implements CloudflareAdapter {
  private readonly staticApiToken: string | undefined;
  private readonly getApiTokenFn?: () => Promise<string | undefined>;
  private readonly apiBaseUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly jwksTtlMs: number;

  private readonly jwksCache = new Map<string, { jwks: JwksDocument; fetchedAtMs: number }>();

  constructor(options: RealCloudflareAdapterOptions = {}) {
    this.staticApiToken = options.apiToken?.trim() || undefined;
    this.getApiTokenFn = options.getApiToken;
    this.apiBaseUrl = (options.apiBaseUrl ?? "https://api.cloudflare.com/client/v4").replace(
      /\/+$/,
      "",
    );
    this.fetchFn = options.fetchFn ?? fetch;
    this.clock = options.clock ?? createSystemClock();
    this.logger = options.logger ?? createNoopLogger();
    this.jwksTtlMs = options.jwksTtlMs ?? 10 * 60 * 1000;
  }

  private async resolveToken(overrideToken?: string): Promise<string> {
    const token =
      overrideToken?.trim() ||
      (this.getApiTokenFn ? await this.getApiTokenFn() : this.staticApiToken);
    if (!token) {
      throw new Error("Cloudflare API token is not configured");
    }
    return token;
  }

  private async cfRequest<T>(
    path: string,
    opts: { method?: string; body?: unknown; token?: string } = {},
  ): Promise<T> {
    const token = await this.resolveToken(opts.token);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    };
    let serialized: string | undefined;
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
      serialized = JSON.stringify(opts.body);
    }

    const res = await this.fetchFn(`${this.apiBaseUrl}${path}`, {
      method: opts.method ?? "GET",
      headers,
      body: serialized,
    });

    const text = await res.text();
    let parsed: CfApiEnvelope<T> | null = null;
    try {
      parsed = JSON.parse(text) as CfApiEnvelope<T>;
    } catch {
      parsed = null;
    }

    if (!res.ok || !parsed?.success) {
      const errMsg =
        parsed?.errors
          ?.map((e) => e.message)
          .filter(Boolean)
          .join("; ") ||
        text.slice(0, 200) ||
        `HTTP ${res.status}`;
      throw new CloudflareApiError(
        `Cloudflare API ${opts.method ?? "GET"} ${path} failed (${res.status}): ${errMsg}`,
        res.status,
        parsed?.errors ?? [],
      );
    }

    return parsed.result;
  }

  async verifyToken(overrideToken?: string): Promise<CloudflareTokenVerifyResult> {
    try {
      const result = await this.cfRequest<{ id?: string; status?: string }>("/user/tokens/verify", {
        token: overrideToken,
      });
      return {
        valid: result.status === "active",
        id: result.id ?? null,
        status: result.status ?? "unknown",
      };
    } catch (error) {
      // Account-owned Cloudflare API tokens do not authorize `/user/tokens/verify`;
      // fall back to probing `/zones?per_page=1` so Account tokens still work seamlessly.
      if (error instanceof CloudflareApiError && (error.status === 400 || error.status === 403)) {
        try {
          await this.cfRequest<unknown[]>("/zones?per_page=1", { token: overrideToken });
          return {
            valid: true,
            id: null,
            status: "active",
          };
        } catch {
          // Return original verification failure below
        }
      }
      return {
        valid: false,
        id: null,
        status: "invalid",
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async listAccounts(overrideToken?: string): Promise<CloudflareAccountSummary[]> {
    const accounts = await this.cfRequest<Array<{ id: string; name?: string }>>(
      "/accounts?per_page=50",
      { token: overrideToken },
    );
    return accounts.map((a) => ({
      id: a.id,
      name: a.name ?? "",
    }));
  }

  async listZones(overrideToken?: string): Promise<CloudflareZoneSummary[]> {
    const zones = await this.cfRequest<
      Array<{
        id: string;
        name: string;
        status: string;
        account?: { id?: string; name?: string };
      }>
    >("/zones?per_page=50", { token: overrideToken });

    return zones.map((z) => ({
      id: z.id,
      name: z.name,
      status: z.status,
      accountId: z.account?.id ?? "",
      accountName: z.account?.name ?? "",
    }));
  }

  async checkZeroTrustStatus(
    accountId: string,
    overrideToken?: string,
  ): Promise<CloudflareZeroTrustStatus> {
    const activationUrl = `https://one.dash.cloudflare.com/${encodeURIComponent(accountId)}/`;
    try {
      const org = await this.cfRequest<{ auth_domain?: string }>(
        `/accounts/${encodeURIComponent(accountId)}/access/organizations`,
        { token: overrideToken },
      );
      if (org?.auth_domain) {
        return {
          active: true,
          teamDomain: org.auth_domain,
          activationUrl,
        };
      }
      return { active: false, teamDomain: null, activationUrl };
    } catch (error) {
      if (error instanceof CloudflareApiError) {
        if (error.status === 404 || error.status === 400) {
          return { active: false, teamDomain: null, activationUrl };
        }
        if (error.status === 403) {
          return {
            active: false,
            teamDomain: null,
            activationUrl,
            permissionError:
              "Cloudflare returned 403 for Access Organizations. Your API token is missing required permissions — ensure Account → Access: Organizations, Identity Providers, and Groups: Read and Access: Apps and Policies: Edit are granted for your account.",
          };
        }
      }
      throw error;
    }
  }

  async createTunnel(
    accountId: string,
    name: string,
  ): Promise<{ tunnelId: string; tunnelToken: string }> {
    const tunnelSecret = randomBytes(32).toString("base64");
    const created = await this.cfRequest<{ id: string }>(
      `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel`,
      {
        method: "POST",
        body: {
          name,
          config_src: "cloudflare",
          tunnel_secret: tunnelSecret,
        },
      },
    );

    const tunnelToken = await this.cfRequest<string>(
      `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel/${encodeURIComponent(created.id)}/token`,
    );

    return {
      tunnelId: created.id,
      tunnelToken,
    };
  }

  async ensureNamedTunnel(options: {
    accountId: string;
    name: string;
  }): Promise<{ tunnelId: string; tunnelToken: string }> {
    const existing = await this.cfRequest<
      Array<{ id: string; name: string; deleted_at?: string | null }>
    >(
      `/accounts/${encodeURIComponent(options.accountId)}/cfd_tunnel?name=${encodeURIComponent(options.name)}&is_deleted=false`,
    );
    const matched = existing.find((t) => t.name === options.name && !t.deleted_at);
    if (matched) {
      const tunnelToken = await this.cfRequest<string>(
        `/accounts/${encodeURIComponent(options.accountId)}/cfd_tunnel/${encodeURIComponent(matched.id)}/token`,
      );
      return { tunnelId: matched.id, tunnelToken };
    }
    return this.createTunnel(options.accountId, options.name);
  }

  async getTunnelIngress(
    accountId: string,
    tunnelId: string,
  ): Promise<CloudflareTunnelIngressRule[]> {
    const data = await this.cfRequest<{
      config?: { ingress?: CloudflareTunnelIngressRule[] };
    }>(
      `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel/${encodeURIComponent(tunnelId)}/configurations`,
    );
    return data?.config?.ingress ?? [];
  }

  async updateTunnelIngress(
    accountId: string,
    tunnelId: string,
    ingress: CloudflareTunnelIngressRule[],
  ): Promise<void> {
    await this.cfRequest(
      `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel/${encodeURIComponent(tunnelId)}/configurations`,
      {
        method: "PUT",
        body: {
          config: {
            ingress,
          },
        },
      },
    );
  }

  async deleteTunnel(accountId: string, tunnelId: string): Promise<void> {
    await this.cfRequest(
      `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel/${encodeURIComponent(tunnelId)}`,
      { method: "DELETE" },
    );
  }

  async listDnsRecords(zoneId: string): Promise<CloudflareDnsRecord[]> {
    const records = await this.cfRequest<
      Array<{
        id: string;
        type: string;
        name: string;
        content: string;
        proxied?: boolean;
        comment?: string;
      }>
    >(`/zones/${encodeURIComponent(zoneId)}/dns_records?per_page=500`);

    return records.map((r) => ({
      id: r.id,
      type: r.type,
      name: r.name,
      content: r.content,
      proxied: Boolean(r.proxied),
      comment: r.comment,
    }));
  }

  async applyDnsDiff(
    zoneId: string,
    diff: CloudflareDiffPlan["dns"],
    tunnelId: string,
  ): Promise<void> {
    for (const record of diff.create) {
      await this.cfRequest(`/zones/${encodeURIComponent(zoneId)}/dns_records`, {
        method: "POST",
        body: {
          type: record.type,
          name: record.name,
          content: record.content,
          proxied: record.proxied,
          comment: record.comment ?? CLOUDFLARE_DNS_MANAGED_COMMENT,
        },
      });
    }

    for (const { existing, desired } of diff.update) {
      if (!existing.id) {
        continue;
      }
      if (!isManagedDnsRecord(existing, tunnelId)) {
        this.logger.warn("Skipping DNS update for unmanaged record", {
          name: existing.name,
          type: existing.type,
        });
        continue;
      }
      await this.cfRequest(
        `/zones/${encodeURIComponent(zoneId)}/dns_records/${encodeURIComponent(existing.id)}`,
        {
          method: "PUT",
          body: {
            type: desired.type,
            name: desired.name,
            content: desired.content,
            proxied: desired.proxied,
            comment: desired.comment ?? CLOUDFLARE_DNS_MANAGED_COMMENT,
          },
        },
      );
    }

    for (const record of diff.delete) {
      if (!record.id) {
        continue;
      }
      if (!isManagedDnsRecord(record, tunnelId)) {
        throw new Error(
          `Refusing to delete unmanaged DNS record "${record.type} ${record.name}" (single-owner safety guard)`,
        );
      }
      await this.cfRequest(
        `/zones/${encodeURIComponent(zoneId)}/dns_records/${encodeURIComponent(record.id)}`,
        { method: "DELETE" },
      );
    }
  }

  async listAccessPolicies(accountId: string): Promise<CloudflareAccessPolicySpec[]> {
    const items = await this.cfRequest<
      Array<{
        id: string;
        name: string;
        decision: "allow" | "bypass";
        include?: Array<Record<string, unknown>>;
      }>
    >(`/accounts/${encodeURIComponent(accountId)}/access/policies`);

    return items.map((p) => {
      const parsed = parsePolicyInclude(p.include);
      return {
        id: p.id,
        name: p.name,
        decision: p.decision,
        ...(parsed.everyone ? { everyone: true } : { includeEmails: parsed.includeEmails }),
      };
    });
  }

  async listAccessApps(
    accountId: string,
    policyNameById?: ReadonlyMap<string, string>,
  ): Promise<CloudflareAccessAppSpec[]> {
    const items = await this.cfRequest<
      Array<{
        id: string;
        aud?: string;
        name: string;
        domain: string;
        session_duration?: string;
        policies?: Array<string | { id?: string; name?: string }>;
      }>
    >(`/accounts/${encodeURIComponent(accountId)}/access/apps`);

    return items.map((a) => ({
      id: a.id,
      aud: typeof a.aud === "string" && a.aud.trim().length > 0 ? a.aud.trim() : undefined,
      name: a.name,
      domain: a.domain,
      sessionDuration: a.session_duration ?? "24h",
      policyNames: (a.policies ?? [])
        .map((p) => {
          if (typeof p === "string") {
            return policyNameById?.get(p) ?? "";
          }
          if (p.name) {
            return p.name;
          }
          return p.id ? (policyNameById?.get(p.id) ?? "") : "";
        })
        .filter(Boolean),
    }));
  }

  async applyAccessDiff(
    accountId: string,
    diff: Pick<CloudflareDiffPlan, "accessPolicies" | "accessApps">,
  ): Promise<void> {
    const policyIdByName = new Map<string, string>();
    const existingPolicies = await this.listAccessPolicies(accountId);
    for (const p of existingPolicies) {
      if (p.id) {
        policyIdByName.set(p.name, p.id);
      }
    }

    // 1. Create / update managed Access policies first
    for (const policy of diff.accessPolicies.create) {
      assertManagedAccessName(policy.name, "create");
      const include = buildPolicyIncludePayload(policy);
      if (include.length === 0) {
        this.logger.debug("Skipping empty Cloudflare Access policy creation", {
          name: policy.name,
        });
        continue;
      }
      const created = await this.cfRequest<{ id: string }>(
        `/accounts/${encodeURIComponent(accountId)}/access/policies`,
        {
          method: "POST",
          body: {
            name: policy.name,
            decision: policy.decision,
            include,
          },
        },
      );
      policyIdByName.set(policy.name, created.id);
    }

    for (const { existing, desired } of diff.accessPolicies.update) {
      assertManagedAccessName(existing.name, "update");
      assertManagedAccessName(desired.name, "update");
      if (!existing.id) {
        continue;
      }
      const include = buildPolicyIncludePayload(desired);
      if (include.length === 0) {
        this.logger.debug("Skipping empty Cloudflare Access policy update", {
          name: desired.name,
        });
        continue;
      }
      await this.cfRequest(
        `/accounts/${encodeURIComponent(accountId)}/access/policies/${encodeURIComponent(existing.id)}`,
        {
          method: "PUT",
          body: {
            name: desired.name,
            decision: desired.decision,
            include,
          },
        },
      );
      policyIdByName.set(desired.name, existing.id);
    }

    // 2. Create / update / delete managed Access apps
    const resolvePoliciesField = (
      policyNames: string[],
    ): Array<{ id: string; precedence: number }> =>
      policyNames
        .map((name) => policyIdByName.get(name))
        .filter((id): id is string => Boolean(id))
        .map((id, idx) => ({ id, precedence: idx + 1 }));

    for (const app of diff.accessApps.create) {
      assertManagedAccessName(app.name, "create");
      await this.cfRequest(`/accounts/${encodeURIComponent(accountId)}/access/apps`, {
        method: "POST",
        body: {
          name: app.name,
          domain: app.domain,
          type: "self_hosted",
          session_duration: app.sessionDuration,
          policies: resolvePoliciesField(app.policyNames),
        },
      });
    }

    for (const { existing, desired } of diff.accessApps.update) {
      assertManagedAccessName(existing.name, "update");
      assertManagedAccessName(desired.name, "update");
      if (!existing.id) {
        continue;
      }
      await this.cfRequest(
        `/accounts/${encodeURIComponent(accountId)}/access/apps/${encodeURIComponent(existing.id)}`,
        {
          method: "PUT",
          body: {
            name: desired.name,
            domain: desired.domain,
            type: "self_hosted",
            session_duration: desired.sessionDuration,
            policies: resolvePoliciesField(desired.policyNames),
          },
        },
      );
    }

    for (const app of diff.accessApps.delete) {
      assertManagedAccessName(app.name, "delete");
      if (!app.id) {
        continue;
      }
      await this.cfRequest(
        `/accounts/${encodeURIComponent(accountId)}/access/apps/${encodeURIComponent(app.id)}`,
        { method: "DELETE" },
      );
    }

    // 3. Delete removed managed Access policies last (after apps detach)
    for (const policy of diff.accessPolicies.delete) {
      assertManagedAccessName(policy.name, "delete");
      if (!policy.id) {
        continue;
      }
      await this.cfRequest(
        `/accounts/${encodeURIComponent(accountId)}/access/policies/${encodeURIComponent(policy.id)}`,
        { method: "DELETE" },
      );
    }
  }

  async getCurrentState(options: {
    accountId: string;
    zoneId: string;
    tunnelId: string;
  }): Promise<CloudflareCurrentState> {
    const [tunnelIngress, dnsRecords, accessPolicies] = await Promise.all([
      this.getTunnelIngress(options.accountId, options.tunnelId),
      this.listDnsRecords(options.zoneId),
      this.listAccessPolicies(options.accountId),
    ]);
    const policyNameById = new Map<string, string>();
    for (const p of accessPolicies) {
      if (p.id) {
        policyNameById.set(p.id, p.name);
      }
    }
    const accessApps = await this.listAccessApps(options.accountId, policyNameById);

    return {
      tunnelIngress,
      dnsRecords,
      accessPolicies,
      accessApps,
    };
  }

  async applyDiffPlan(options: {
    accountId: string;
    zoneId: string;
    tunnelId: string;
    plan: CloudflareDiffPlan;
  }): Promise<void> {
    if (options.plan.tunnelIngressChanged) {
      await this.updateTunnelIngress(
        options.accountId,
        options.tunnelId,
        options.plan.desiredTunnelIngress,
      );
    }

    await this.applyDnsDiff(options.zoneId, options.plan.dns, options.tunnelId);
    await this.applyAccessDiff(options.accountId, {
      accessPolicies: options.plan.accessPolicies,
      accessApps: options.plan.accessApps,
    });
  }

  async fetchJwks(
    teamDomain: string,
    opts: { forceRefresh?: boolean } = {},
  ): Promise<JwksDocument> {
    const host = normalizeTeamDomainHost(teamDomain);
    const nowMs = this.clock.now().getTime();
    const cached = this.jwksCache.get(host);

    if (!opts.forceRefresh && cached && nowMs - cached.fetchedAtMs < this.jwksTtlMs) {
      return cached.jwks;
    }

    const res = await this.fetchFn(`https://${host}/cdn-cgi/access/certs`, {
      method: "GET",
      headers: { Accept: "application/json" },
    });
    if (!res.ok) {
      throw new CloudflareApiError(
        `Failed to fetch Cloudflare Access JWKS from ${host} (${res.status})`,
        res.status,
      );
    }

    const body = (await res.json()) as { keys?: JwksDocument["keys"] };
    const jwks: JwksDocument = {
      keys: Array.isArray(body.keys) ? body.keys : [],
    };
    this.jwksCache.set(host, { jwks, fetchedAtMs: nowMs });
    return jwks;
  }

  async getJwks(teamDomain: string): Promise<JwksDocument> {
    return this.fetchJwks(teamDomain, { forceRefresh: false });
  }
}
