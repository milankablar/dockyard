import type { AccessMode } from "./types.ts";

interface CfEnvelope<T> {
  success: boolean;
  errors?: Array<{ message: string }>;
  result: T;
}

export interface CfContext {
  token: string;
  accountId: string;
  zoneId: string;
  domain: string;
}

export class CloudflareClient {
  private readonly baseUrl = "https://api.cloudflare.com/client/v4";

  private async req<T>(token: string, method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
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
    const existing = await this.req<Array<{ id: string }>>(
      ctx.token,
      "GET",
      `/zones/${ctx.zoneId}/dns_records?type=CNAME&name=${encodeURIComponent(name)}`,
    );
    const payload = { type: "CNAME", name, content: target, proxied: true, ttl: 1 };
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
    if (opts.mode === "public") {
      if (opts.existingAppId) {
        await this.req(
          ctx.token,
          "DELETE",
          `/accounts/${ctx.accountId}/access/apps/${opts.existingAppId}`,
        ).catch(() => {});
      }
      return { appId: null, aud: null };
    }

    const emails = Array.from(
      new Set(
        [opts.ownerEmail, ...(opts.mode === "allowlist" ? opts.allowlistEmails : [])]
          .map((e) => e.trim().toLowerCase())
          .filter(Boolean),
      ),
    );
    const include = emails.map((email) => ({ email: { email } }));

    const appPayload = {
      name: opts.name,
      domain: opts.hostname,
      type: "self_hosted",
      session_duration: "24h",
    };

    const app = opts.existingAppId
      ? await this.req<{ id: string; aud: string }>(
          ctx.token,
          "PUT",
          `/accounts/${ctx.accountId}/access/apps/${opts.existingAppId}`,
          appPayload,
        )
      : await this.req<{ id: string; aud: string }>(
          ctx.token,
          "POST",
          `/accounts/${ctx.accountId}/access/apps`,
          appPayload,
        );

    const policies = await this.req<Array<{ id: string; name: string }>>(
      ctx.token,
      "GET",
      `/accounts/${ctx.accountId}/access/apps/${app.id}/policies`,
    );
    const policyPayload = {
      name: "Dockyard Allowlist",
      decision: "allow",
      precedence: 1,
      include,
    };

    if (policies[0]?.id) {
      await this.req(
        ctx.token,
        "PUT",
        `/accounts/${ctx.accountId}/access/apps/${app.id}/policies/${policies[0].id}`,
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
}
