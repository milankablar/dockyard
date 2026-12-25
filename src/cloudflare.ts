import type { AccessMode } from "./types.ts";

interface CfEnvelope<T> {
  success: boolean;
  errors?: Array<{ message: string }>;
  result: T;
  result_info?: { total_pages?: number; page?: number };
}

export interface CfContext {
  token: string;
  accountId: string;
  zoneId: string;
  domain: string;
}

const DOCKYARD_POLICY_NAMES = new Set(["Dockyard Public Bypass", "Dockyard Allowlist"]);

export class CloudflareClient {
  private readonly baseUrl = "https://api.cloudflare.com/client/v4";

  constructor(private readonly fetchFn: typeof fetch = fetch) {}

  private async req<T>(token: string, method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.fetchFn(`${this.baseUrl}${path}`, {
      method,
      signal: AbortSignal.timeout(15000),
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const json = (await res.json()) as CfEnvelope<T>;
    if (!res.ok || !json.success) {
      const msg = json.errors?.map((e) => e.message).join("; ") || `HTTP ${res.status}`;
      throw new Error(`Cloudflare API ${method} ${path} failed: ${msg}`);
    }
    const page = json.result_info?.page ?? 1;
    if (
      method === "GET" &&
      Array.isArray(json.result) &&
      page < (json.result_info?.total_pages ?? 1)
    ) {
      const next = new URL(this.baseUrl + path);
      next.searchParams.set("page", String(page + 1));
      const more = await this.req<unknown[]>(token, method, path.split("?")[0] + next.search);
      json.result.push(...more);
    }
    return json.result;
  }

  async resolveZone(token: string, domain: string): Promise<{ accountId: string; zoneId: string }> {
    const zones = await this.req<Array<{ id: string; name: string; account: { id: string } }>>(
      token,
      "GET",
      `/zones?name=${encodeURIComponent(domain)}`,
    );
    const zone = zones[0];
    if (!zone) {
      throw new Error(`Cloudflare zone not found for domain "${domain}"`);
    }
    return { accountId: zone.account.id, zoneId: zone.id };
  }

  async getTeamDomain(token: string, accountId: string): Promise<string> {
    const org = await this.req<{ auth_domain?: string }>(
      token,
      "GET",
      `/accounts/${accountId}/access/organizations`,
    );
    if (!org.auth_domain) {
      throw new Error("Cloudflare Zero Trust organization is not initialized on this account");
    }
    return org.auth_domain;
  }

  async ensureTunnel(
    ctx: CfContext,
    caddyServiceUrl = "http://dockyard-caddy:8080",
  ): Promise<{ tunnelId: string; tunnelToken: string }> {
    const name = `dockyard-${ctx.domain.replace(/\./g, "-")}`;
    const existing = await this.req<Array<{ id: string; name: string; deleted_at?: string }>>(
      ctx.token,
      "GET",
      `/accounts/${ctx.accountId}/cfd_tunnel?name=${encodeURIComponent(name)}&is_deleted=false`,
    );

    let tunnelId = existing[0]?.id;
    if (!tunnelId) {
      const created = await this.req<{ id: string }>(
        ctx.token,
        "POST",
        `/accounts/${ctx.accountId}/cfd_tunnel`,
        { name, config_src: "cloudflare" },
      );
      tunnelId = created.id;
    }

    await this.req(
      ctx.token,
      "PUT",
      `/accounts/${ctx.accountId}/cfd_tunnel/${tunnelId}/configurations`,
      {
        config: {
          ingress: [
            { hostname: `hq.${ctx.domain}`, service: caddyServiceUrl },
            { hostname: `*.${ctx.domain}`, service: caddyServiceUrl },
            { service: "http_status:404" },
          ],
        },
      },
    );

    await this.upsertCname(ctx, `hq.${ctx.domain}`, `${tunnelId}.cfargotunnel.com`);
    await this.upsertCname(ctx, `*.${ctx.domain}`, `${tunnelId}.cfargotunnel.com`);

    const tunnelToken = await this.req<string>(
      ctx.token,
      "GET",
      `/accounts/${ctx.accountId}/cfd_tunnel/${tunnelId}/token`,
    );
    return { tunnelId, tunnelToken };
  }

  private async upsertCname(ctx: CfContext, name: string, target: string): Promise<void> {
    const existing = await this.req<Array<{ id: string; content?: string }>>(
      ctx.token,
      "GET",
      `/zones/${ctx.zoneId}/dns_records?type=CNAME&name=${encodeURIComponent(name)}`,
    );
    const payload = { type: "CNAME", name, content: target, proxied: true, ttl: 1 };
    if (existing[0]?.content && existing[0].content !== target)
      throw new Error("DNS name already points elsewhere");
    if (existing[0]?.id) {
      await this.req(
        ctx.token,
        "PUT",
        `/zones/${ctx.zoneId}/dns_records/${existing[0].id}`,
        payload,
      );
    } else {
      await this.req(ctx.token, "POST", `/zones/${ctx.zoneId}/dns_records`, payload);
    }
  }

  async syncAccessApp(
    ctx: CfContext,
    opts: {
      name: string;
      hostname: string;
      mode: AccessMode;
      ownerEmail: string;
      allowlistEmails: string[];
      existingAppId: string | null;
    },
  ): Promise<{ appId: string | null; aud: string | null }> {
    let appId: string | undefined;
    {
      const existingApps = await this.req<Array<{ id: string; domain?: string; name?: string }>>(
        ctx.token,
        "GET",
        `/accounts/${ctx.accountId}/access/apps`,
      );
      const found = existingApps.find(
        (a) => a.domain?.toLowerCase() === opts.hostname.toLowerCase(),
      );
      if (found?.name && found.id !== opts.existingAppId && found.name !== opts.name)
        throw new Error("Another Access application owns this hostname");
      if (found) appId = found.id;
    }

    const appPayload = {
      name: opts.name,
      domain: opts.hostname,
      type: "self_hosted",
      session_duration: "24h",
    };

    const app = appId
      ? await this.req<{ id: string; aud: string }>(
          ctx.token,
          "PUT",
          `/accounts/${ctx.accountId}/access/apps/${appId}`,
          appPayload,
        )
      : await this.req<{ id: string; aud: string }>(
          ctx.token,
          "POST",
          `/accounts/${ctx.accountId}/access/apps`,
          appPayload,
        );

    const policies = await this.req<
      Array<{ id: string; name?: string; decision?: string; precedence?: number }>
    >(ctx.token, "GET", `/accounts/${ctx.accountId}/access/apps/${app.id}/policies`);

    // Preserve any non_identity / Service Auth or non-Dockyard policies intact.
    const preserved = policies.filter(
      (p) =>
        p.decision === "non_identity" ||
        (typeof p.name === "string" && p.name.length > 0 && !DOCKYARD_POLICY_NAMES.has(p.name)),
    );
    const managed = policies.filter((p) => !preserved.includes(p));
    const usedPrecedence = new Set(
      preserved.map((p) => p.precedence).filter((n): n is number => typeof n === "number"),
    );
    let precedence = 1;
    while (usedPrecedence.has(precedence)) precedence++;

    // Public apps use an explicit Cloudflare Access "bypass" policy so they override
    // the owner-only *.domain wildcard Access App while previews stay fail-closed.
    const policyPayload =
      opts.mode === "public"
        ? {
            name: "Dockyard Public Bypass",
            decision: "bypass",
            precedence,
            include: [{ everyone: {} }],
          }
        : {
            name: "Dockyard Allowlist",
            decision: "allow",
            precedence,
            include: Array.from(
              new Set(
                [opts.ownerEmail, ...(opts.mode === "allowlist" ? opts.allowlistEmails : [])]
                  .map((e) => e.trim().toLowerCase())
                  .filter(Boolean),
              ),
            ).map((email) => ({ email: { email } })),
          };

    for (const stale of managed.slice(1)) {
      await this.req(
        ctx.token,
        "DELETE",
        `/accounts/${ctx.accountId}/access/apps/${app.id}/policies/${stale.id}`,
      );
    }
    if (managed[0]?.id) {
      await this.req(
        ctx.token,
        "PUT",
        `/accounts/${ctx.accountId}/access/apps/${app.id}/policies/${managed[0].id}`,
        policyPayload,
      );
    } else {
      await this.req(
        ctx.token,
        "POST",
        `/accounts/${ctx.accountId}/access/apps/${app.id}/policies`,
        policyPayload,
      );
    }

    return { appId: app.id, aud: app.aud };
  }

  async syncPublicPathApps(
    ctx: CfContext,
    opts: { slug: string; hostname: string; ownerEmail: string; publicPaths: string[] },
  ): Promise<void> {
    const prefix = `Dockyard Public Path: ${opts.slug} `;
    const existingApps = await this.req<Array<{ id: string; domain?: string; name?: string }>>(
      ctx.token,
      "GET",
      `/accounts/${ctx.accountId}/access/apps`,
    );
    const owned = existingApps.filter((a) => a.name?.startsWith(prefix));
    const desiredNames = new Set<string>();

    for (const p of opts.publicPaths) {
      const name = `${prefix}${p}`;
      desiredNames.add(name);
      const match = owned.find((a) => a.name === name);
      await this.syncAccessApp(ctx, {
        name,
        hostname: `${opts.hostname}${p}`,
        mode: "public",
        ownerEmail: opts.ownerEmail,
        allowlistEmails: [],
        existingAppId: match?.id ?? null,
      });
    }

    for (const stale of owned) {
      if (!stale.name || !desiredNames.has(stale.name)) {
        await this.deleteAccessApp(ctx, stale.id);
      }
    }
  }

  async waitForTunnel(ctx: CfContext, id: string) {
    for (let i = 0; i < 20; i++) {
      const tunnel = await this.req<{ status: string }>(
        ctx.token,
        "GET",
        `/accounts/${ctx.accountId}/cfd_tunnel/${id}`,
      );
      if (tunnel.status === "healthy") return;
      await Bun.sleep(1500);
    }
    throw new Error("Tunnel did not become healthy");
  }

  async deleteAccessApp(ctx: CfContext, appId: string): Promise<void> {
    await this.req(ctx.token, "DELETE", `/accounts/${ctx.accountId}/access/apps/${appId}`);
  }
}
