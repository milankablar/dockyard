import type { AppAccessSpec } from "../schema/app-yaml.ts";

export const CLOUDFLARE_MANAGED_PREFIX = "dockyard:";
export const CLOUDFLARE_DNS_MANAGED_COMMENT = "dockyard:managed";

export interface CloudflareTunnelIngressRule {
  hostname?: string;
  service: string;
}

export interface CloudflareDnsRecord {
  id?: string;
  type: string;
  name: string;
  content: string;
  proxied: boolean;
  comment?: string;
}

export interface CloudflareAccessPolicySpec {
  id?: string;
  name: string;
  decision: "allow" | "bypass";
  includeEmails?: string[];
  everyone?: boolean;
}

export interface CloudflareAccessAppSpec {
  id?: string;
  aud?: string;
  name: string;
  domain: string;
  policyNames: string[];
  sessionDuration: string;
}

export interface CloudflareAddressBookGroupInput {
  slug: string;
  name: string;
  emails: readonly string[];
}

export interface CloudflareAppInput {
  slug: string;
  customDomain?: string | null;
  access: AppAccessSpec;
  groupSlugs: readonly string[];
}

export interface CloudflarePreviewInput {
  slug: string;
  kind: "draft" | "pr";
  prNumber?: number | null;
}

export interface CloudflarePlanInput {
  domain: string;
  tunnelId: string;
  ownerEmail: string;
  caddyOrigin?: string;
  groups: readonly CloudflareAddressBookGroupInput[];
  apps: readonly CloudflareAppInput[];
  previews: readonly CloudflarePreviewInput[];
}

export interface CloudflareDesiredState {
  tunnelIngress: CloudflareTunnelIngressRule[];
  dnsRecords: CloudflareDnsRecord[];
  accessPolicies: CloudflareAccessPolicySpec[];
  accessApps: CloudflareAccessAppSpec[];
}

export interface CloudflareCurrentState {
  tunnelIngress: CloudflareTunnelIngressRule[];
  dnsRecords: CloudflareDnsRecord[];
  accessPolicies: CloudflareAccessPolicySpec[];
  accessApps: CloudflareAccessAppSpec[];
}

export interface CloudflareDiffOperations<T> {
  create: T[];
  update: Array<{ existing: T; desired: T }>;
  delete: T[];
}

export interface CloudflareDiffPlan {
  tunnelIngressChanged: boolean;
  desiredTunnelIngress: CloudflareTunnelIngressRule[];
  dns: CloudflareDiffOperations<CloudflareDnsRecord>;
  accessPolicies: CloudflareDiffOperations<CloudflareAccessPolicySpec>;
  accessApps: CloudflareDiffOperations<CloudflareAccessAppSpec>;
}

function normalizePathForAccessDomain(host: string, pathPattern: string): string {
  const cleaned = pathPattern.trim().replace(/^\/+/, "");
  return `${host}/${cleaned}`;
}

export function buildCloudflareDesiredState(input: CloudflarePlanInput): CloudflareDesiredState {
  const domain = input.domain.trim().toLowerCase();
  const ownerEmail = input.ownerEmail.trim().toLowerCase();
  const caddyOrigin = input.caddyOrigin ?? "http://dockyard-caddy:8080";
  const tunnelTarget = `${input.tunnelId}.cfargotunnel.com`;

  // 1. Tunnel ingress rules
  const tunnelIngress: CloudflareTunnelIngressRule[] = [];
  const seenCustomHosts = new Set<string>();

  for (const app of input.apps) {
    if (app.customDomain) {
      const host = app.customDomain.trim().toLowerCase();
      if (!seenCustomHosts.has(host)) {
        seenCustomHosts.add(host);
        tunnelIngress.push({ hostname: host, service: caddyOrigin });
      }
    }
  }

  tunnelIngress.push({ hostname: `*.${domain}`, service: caddyOrigin });
  tunnelIngress.push({ service: "http_status:404" });

  // 2. DNS records
  const dnsRecords: CloudflareDnsRecord[] = [
    {
      type: "CNAME",
      name: `*.${domain}`,
      content: tunnelTarget,
      proxied: true,
      comment: CLOUDFLARE_DNS_MANAGED_COMMENT,
    },
  ];

  for (const customHost of seenCustomHosts) {
    if (!customHost.endsWith(`.${domain}`)) {
      dnsRecords.push({
        type: "CNAME",
        name: customHost,
        content: tunnelTarget,
        proxied: true,
        comment: CLOUDFLARE_DNS_MANAGED_COMMENT,
      });
    }
  }

  // 3. Reusable Cloudflare Access policies
  const ownerPolicyName = `${CLOUDFLARE_MANAGED_PREFIX}owner-only`;
  const bypassPolicyName = `${CLOUDFLARE_MANAGED_PREFIX}bypass-everyone`;

  const accessPolicies: CloudflareAccessPolicySpec[] = [
    {
      name: ownerPolicyName,
      decision: "allow",
      includeEmails: [ownerEmail],
    },
    {
      name: bypassPolicyName,
      decision: "bypass",
      everyone: true,
    },
  ];

  const groupPolicyNameBySlug = new Map<string, string>();
  for (const group of input.groups) {
    const policyName = `${CLOUDFLARE_MANAGED_PREFIX}group:${group.slug}`;
    groupPolicyNameBySlug.set(group.slug, policyName);
    accessPolicies.push({
      name: policyName,
      decision: "allow",
      includeEmails: Array.from(
        new Set(group.emails.map((email) => email.trim().toLowerCase())),
      ).sort(),
    });
  }

  // 4. Cloudflare Access applications
  const accessApps: CloudflareAccessAppSpec[] = [
    {
      name: `${CLOUDFLARE_MANAGED_PREFIX}hq`,
      domain: `hq.${domain}`,
      policyNames: [ownerPolicyName],
      sessionDuration: "24h",
    },
    {
      name: `${CLOUDFLARE_MANAGED_PREFIX}hq-github-hooks`,
      domain: `hq.${domain}/hooks/github`,
      policyNames: [bypassPolicyName],
      sessionDuration: "24h",
    },
    {
      name: `${CLOUDFLARE_MANAGED_PREFIX}previews-draft`,
      domain: `draft--*.${domain}`,
      policyNames: [ownerPolicyName],
      sessionDuration: "24h",
    },
  ];

  for (const preview of input.previews) {
    if (preview.kind === "pr" && typeof preview.prNumber === "number") {
      accessApps.push({
        name: `${CLOUDFLARE_MANAGED_PREFIX}preview:pr-${preview.prNumber}-${preview.slug}`,
        domain: `pr-${preview.prNumber}--${preview.slug}.${domain}`,
        policyNames: [ownerPolicyName],
        sessionDuration: "24h",
      });
    }
  }

  for (const app of input.apps) {
    const hosts = [`${app.slug}.${domain}`];
    if (app.customDomain) {
      const custom = app.customDomain.trim().toLowerCase();
      if (!hosts.includes(custom)) {
        hosts.push(custom);
      }
    }

    const groupPolicyNames = app.groupSlugs
      .map((slug) => groupPolicyNameBySlug.get(slug))
      .filter((name): name is string => Boolean(name))
      .sort();

    for (const [hostIndex, host] of hosts.entries()) {
      const hostTag = hostIndex === 0 ? app.slug : `${app.slug}-custom`;

      if (app.access.default === "private") {
        accessApps.push({
          name: `${CLOUDFLARE_MANAGED_PREFIX}app:${hostTag}`,
          domain: host,
          policyNames: [ownerPolicyName],
          sessionDuration: "24h",
        });

        for (const publicPath of app.access.public_paths) {
          accessApps.push({
            name: `${CLOUDFLARE_MANAGED_PREFIX}app:${hostTag}:public:${publicPath}`,
            domain: normalizePathForAccessDomain(host, publicPath),
            policyNames: [bypassPolicyName],
            sessionDuration: "24h",
          });
        }
      } else if (app.access.default === "gated") {
        accessApps.push({
          name: `${CLOUDFLARE_MANAGED_PREFIX}app:${hostTag}`,
          domain: host,
          policyNames: [ownerPolicyName, ...groupPolicyNames],
          sessionDuration: "24h",
        });

        for (const publicPath of app.access.public_paths) {
          accessApps.push({
            name: `${CLOUDFLARE_MANAGED_PREFIX}app:${hostTag}:public:${publicPath}`,
            domain: normalizePathForAccessDomain(host, publicPath),
            policyNames: [bypassPolicyName],
            sessionDuration: "24h",
          });
        }
      } else {
        // Public apps get NO blanket Access app — only explicit Access apps for protected_paths.
        for (const protectedPath of app.access.protected_paths) {
          accessApps.push({
            name: `${CLOUDFLARE_MANAGED_PREFIX}app:${hostTag}:protected:${protectedPath}`,
            domain: normalizePathForAccessDomain(host, protectedPath),
            policyNames: [ownerPolicyName, ...groupPolicyNames],
            sessionDuration: "24h",
          });
        }
      }
    }
  }

  return {
    tunnelIngress,
    dnsRecords,
    accessPolicies,
    accessApps,
  };
}

function isManagedDnsRecord(record: CloudflareDnsRecord, tunnelId: string): boolean {
  if (record.comment?.startsWith(CLOUDFLARE_DNS_MANAGED_COMMENT)) {
    return true;
  }
  return record.type === "CNAME" && record.content === `${tunnelId}.cfargotunnel.com`;
}

function isManagedAccessName(name: string): boolean {
  return name.startsWith(CLOUDFLARE_MANAGED_PREFIX);
}

function arraysEqual(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  const left = [...(a ?? [])].sort();
  const right = [...(b ?? [])].sort();
  if (left.length !== right.length) {
    return false;
  }
  return left.every((val, idx) => val === right[idx]);
}

function tunnelIngressEqual(
  current: readonly CloudflareTunnelIngressRule[],
  desired: readonly CloudflareTunnelIngressRule[],
): boolean {
  if (current.length !== desired.length) {
    return false;
  }
  return current.every(
    (rule, idx) =>
      rule.hostname === desired[idx]?.hostname && rule.service === desired[idx]?.service,
  );
}

/**
 * Computes an idempotent diff between current and desired Cloudflare state.
 * Unmanaged DNS records (e.g. R2 `ship-assets`, MX, TXT) and unmanaged Access
 * policies/applications are NEVER modified or deleted.
 */
export function diffCloudflareState(
  current: CloudflareCurrentState,
  desired: CloudflareDesiredState,
  tunnelId: string,
): CloudflareDiffPlan {
  // 1. Tunnel ingress
  const tunnelIngressChanged = !tunnelIngressEqual(current.tunnelIngress, desired.tunnelIngress);

  // 2. DNS diff (scoped strictly to Dockyard-managed records)
  const dnsCreate: CloudflareDnsRecord[] = [];
  const dnsUpdate: Array<{ existing: CloudflareDnsRecord; desired: CloudflareDnsRecord }> = [];
  const dnsDelete: CloudflareDnsRecord[] = [];

  const currentDnsByKey = new Map<string, CloudflareDnsRecord>();
  for (const record of current.dnsRecords) {
    currentDnsByKey.set(`${record.type.toUpperCase()}:${record.name.toLowerCase()}`, record);
  }

  const desiredDnsKeys = new Set<string>();
  for (const desiredRec of desired.dnsRecords) {
    const key = `${desiredRec.type.toUpperCase()}:${desiredRec.name.toLowerCase()}`;
    desiredDnsKeys.add(key);
    const existing = currentDnsByKey.get(key);
    if (!existing) {
      dnsCreate.push(desiredRec);
    } else if (
      existing.content !== desiredRec.content ||
      existing.proxied !== desiredRec.proxied ||
      (desiredRec.comment && existing.comment !== desiredRec.comment)
    ) {
      dnsUpdate.push({ existing, desired: desiredRec });
    }
  }

  for (const existing of current.dnsRecords) {
    const key = `${existing.type.toUpperCase()}:${existing.name.toLowerCase()}`;
    if (!desiredDnsKeys.has(key) && isManagedDnsRecord(existing, tunnelId)) {
      dnsDelete.push(existing);
    }
  }

  // 3. Access policies diff (scoped strictly to `dockyard:` prefix)
  const policyCreate: CloudflareAccessPolicySpec[] = [];
  const policyUpdate: Array<{
    existing: CloudflareAccessPolicySpec;
    desired: CloudflareAccessPolicySpec;
  }> = [];
  const policyDelete: CloudflareAccessPolicySpec[] = [];

  const currentPoliciesByName = new Map<string, CloudflareAccessPolicySpec>();
  for (const policy of current.accessPolicies) {
    currentPoliciesByName.set(policy.name, policy);
  }

  const desiredPolicyNames = new Set<string>();
  for (const desiredPolicy of desired.accessPolicies) {
    desiredPolicyNames.add(desiredPolicy.name);
    const existing = currentPoliciesByName.get(desiredPolicy.name);
    if (!existing) {
      policyCreate.push(desiredPolicy);
    } else if (
      existing.decision !== desiredPolicy.decision ||
      Boolean(existing.everyone) !== Boolean(desiredPolicy.everyone) ||
      !arraysEqual(existing.includeEmails, desiredPolicy.includeEmails)
    ) {
      policyUpdate.push({ existing, desired: desiredPolicy });
    }
  }

  for (const existing of current.accessPolicies) {
    if (!desiredPolicyNames.has(existing.name) && isManagedAccessName(existing.name)) {
      policyDelete.push(existing);
    }
  }

  // 4. Access apps diff (scoped strictly to `dockyard:` prefix)
  const appCreate: CloudflareAccessAppSpec[] = [];
  const appUpdate: Array<{
    existing: CloudflareAccessAppSpec;
    desired: CloudflareAccessAppSpec;
  }> = [];
  const appDelete: CloudflareAccessAppSpec[] = [];

  const currentAppsByName = new Map<string, CloudflareAccessAppSpec>();
  for (const app of current.accessApps) {
    currentAppsByName.set(app.name, app);
  }

  const desiredAppNames = new Set<string>();
  for (const desiredApp of desired.accessApps) {
    desiredAppNames.add(desiredApp.name);
    const existing = currentAppsByName.get(desiredApp.name);
    if (!existing) {
      appCreate.push(desiredApp);
    } else if (
      existing.domain !== desiredApp.domain ||
      existing.sessionDuration !== desiredApp.sessionDuration ||
      !arraysEqual(existing.policyNames, desiredApp.policyNames)
    ) {
      appUpdate.push({ existing, desired: desiredApp });
    }
  }

  for (const existing of current.accessApps) {
    if (!desiredAppNames.has(existing.name) && isManagedAccessName(existing.name)) {
      appDelete.push(existing);
    }
  }

  return {
    tunnelIngressChanged,
    desiredTunnelIngress: desired.tunnelIngress,
    dns: { create: dnsCreate, update: dnsUpdate, delete: dnsDelete },
    accessPolicies: { create: policyCreate, update: policyUpdate, delete: policyDelete },
    accessApps: { create: appCreate, update: appUpdate, delete: appDelete },
  };
}
