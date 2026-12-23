import { describe, expect, it } from "bun:test";
import { buildCloudflareDesiredState, diffCloudflareState } from "../src/index.ts";

describe("Cloudflare desired state & idempotent diff", () => {
  const tunnelId = "11111111-2222-3333-4444-555555555555";

  it("builds desired tunnel ingress, DNS records, and Access policies/apps for private, gated, and public apps", () => {
    const desired = buildCloudflareDesiredState({
      domain: "factory.example.com",
      tunnelId,
      ownerEmail: "owner@example.com",
      groups: [{ slug: "family", name: "Family", emails: ["mom@example.com", "dad@example.com"] }],
      apps: [
        {
          slug: "journal",
          access: { default: "private", public_paths: [], protected_paths: [] },
          groupSlugs: [],
        },
        {
          slug: "photos",
          access: { default: "gated", public_paths: ["/og.png"], protected_paths: [] },
          groupSlugs: ["family"],
        },
        {
          slug: "site",
          customDomain: "my-site.org",
          access: { default: "public", public_paths: [], protected_paths: ["/admin/*"] },
          groupSlugs: [],
        },
      ],
      previews: [{ slug: "journal", kind: "pr", prNumber: 7 }],
    });

    // Tunnel ingress ends with catch-all 404 and includes custom domain + wildcard
    expect(desired.tunnelIngress).toEqual([
      { hostname: "my-site.org", service: "http://dockyard-caddy:8080" },
      { hostname: "*.factory.example.com", service: "http://dockyard-caddy:8080" },
      { service: "http_status:404" },
    ]);

    // Wildcard CNAME + external custom domain CNAME
    expect(desired.dnsRecords.map((r) => r.name)).toEqual(["*.factory.example.com", "my-site.org"]);

    // HQ + webhook bypass + draft preview wildcard + PR preview
    const appDomains = desired.accessApps.map((a) => a.domain);
    expect(appDomains).toContain("hq.factory.example.com");
    expect(appDomains).toContain("hq.factory.example.com/hooks/github");
    expect(appDomains).toContain("draft--*.factory.example.com");
    expect(appDomains).toContain("pr-7--journal.factory.example.com");

    // Private journal + gated photos + public bypass on /og.png
    expect(appDomains).toContain("journal.factory.example.com");
    expect(appDomains).toContain("photos.factory.example.com");
    expect(appDomains).toContain("photos.factory.example.com/og.png");

    // Public site has NO blanket Access app, ONLY protected_paths Access apps!
    expect(appDomains).not.toContain("site.factory.example.com");
    expect(appDomains).not.toContain("my-site.org");
    expect(appDomains).toContain("site.factory.example.com/admin/*");
    expect(appDomains).toContain("my-site.org/admin/*");
  });

  it("computes idempotent diffs and NEVER deletes unmanaged DNS records (e.g. R2 ship-assets) or unmanaged Access apps", () => {
    const desired = buildCloudflareDesiredState({
      domain: "factory.example.com",
      tunnelId,
      ownerEmail: "owner@example.com",
      groups: [],
      apps: [
        {
          slug: "notes",
          access: { default: "private", public_paths: [], protected_paths: [] },
          groupSlugs: [],
        },
      ],
      previews: [],
    });

    // 1. Idempotent when current === desired
    const noopDiff = diffCloudflareState(desired, desired, tunnelId);
    expect(noopDiff.tunnelIngressChanged).toBe(false);
    expect(noopDiff.dns).toEqual({ create: [], update: [], delete: [] });
    expect(noopDiff.accessPolicies).toEqual({ create: [], update: [], delete: [] });
    expect(noopDiff.accessApps).toEqual({ create: [], update: [], delete: [] });

    // 2. Unmanaged resources (like R2 ship-assets CNAME, MX, custom Access app) are preserved
    const currentWithUnmanaged = {
      tunnelIngress: desired.tunnelIngress,
      dnsRecords: [
        ...desired.dnsRecords,
        {
          id: "dns_r2",
          type: "CNAME",
          name: "ship-assets.factory.example.com",
          content: "public.r2.dev",
          proxied: true,
        },
        {
          id: "dns_mx",
          type: "MX",
          name: "factory.example.com",
          content: "mail.protonmail.ch",
          proxied: false,
        },
        {
          id: "dns_stale_managed",
          type: "CNAME",
          name: "old-custom.org",
          content: `${tunnelId}.cfargotunnel.com`,
          proxied: true,
          comment: "dockyard:managed",
        },
      ],
      accessPolicies: [
        ...desired.accessPolicies,
        {
          id: "pol_manual",
          name: "my-manual-policy",
          decision: "allow" as const,
          includeEmails: ["boss@corp.com"],
        },
      ],
      accessApps: [
        ...desired.accessApps,
        {
          id: "app_manual",
          name: "my-manual-vpn",
          domain: "vpn.factory.example.com",
          policyNames: ["my-manual-policy"],
          sessionDuration: "24h",
        },
        {
          id: "app_stale_managed",
          name: "dockyard:app:removed-app",
          domain: "removed-app.factory.example.com",
          policyNames: ["dockyard:owner-only"],
          sessionDuration: "24h",
        },
      ],
    };

    const diff = diffCloudflareState(currentWithUnmanaged, desired, tunnelId);

    // Only the stale Dockyard-managed DNS record & Access app are deleted
    expect(diff.dns.delete.map((r) => r.name)).toEqual(["old-custom.org"]);
    expect(diff.accessPolicies.delete).toEqual([]);
    expect(diff.accessApps.delete.map((a) => a.name)).toEqual(["dockyard:app:removed-app"]);
  });
});
