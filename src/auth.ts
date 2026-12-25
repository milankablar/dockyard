import type { MiddlewareHandler } from "hono";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { formatPreviewHost } from "./caddy.ts";
import type { Store } from "./db.ts";
import { hashToken, timingSafeEqualHex } from "./secrets.ts";

const jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

function getJwks(teamDomain: string) {
  const url = `https://${teamDomain}/cdn-cgi/access/certs`;
  let set = jwksCache.get(url);
  if (!set) {
    set = createRemoteJWKSet(new URL(url));
    jwksCache.set(url, set);
  }
  return set;
}

export interface CfAccessIdentity {
  email: string;
  serviceToken?: string;
}

export async function verifyCfAccessJwt(
  token: string,
  teamDomain: string,
  aud: string,
  key?: Parameters<typeof jwtVerify>[1],
): Promise<CfAccessIdentity | null> {
  try {
    const { payload } = await jwtVerify(token, key ?? getJwks(teamDomain), {
      issuer: `https://${teamDomain}`,
      audience: aud,
      requiredClaims: ["exp"],
    });
    const email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
    if (email) return { email };
    const commonName = typeof payload.common_name === "string" ? payload.common_name.trim() : "";
    if (commonName) return { email: "", serviceToken: commonName };
    return null;
  } catch {
    return null;
  }
}

export function extractCfAccessJwt(headerFn: (name: string) => string | undefined): string | null {
  return (
    headerFn("cf-access-jwt-assertion") ?? parseCookie(headerFn("cookie") ?? "", "CF_Authorization")
  );
}

export function requireAuth(store: Store): MiddlewareHandler {
  return async (c, next) => {
    const cfg = store.getConfig();

    const host = (c.req.header("host") ?? new URL(c.req.url).host).split(":")[0];
    const origin = c.req.header("origin");
    if (origin && !["GET", "HEAD"].includes(c.req.method)) {
      const expected =
        (cfg.mode === "live" ? "https://" : "http://") +
        (c.req.header("host") ?? new URL(c.req.url).host);
      if (origin !== expected) return c.json({ error: "Invalid origin" }, 403);
    }
    if (c.req.path === "/api/setup" && cfg.mode !== "unconfigured")
      return c.json({ error: "Already configured" }, 409);
    if (cfg.mode === "unconfigured" && !["/api/setup", "/api/status"].includes(c.req.path))
      return c.json({ error: "Setup required" }, 403);
    if (cfg.mode !== "live" && !["localhost", "127.0.0.1", "hq.localhost"].includes(host ?? ""))
      return c.json({ error: "Local HQ only" }, 403);
    if (cfg.mode === "unconfigured" || cfg.mode === "local") {
      c.set("actorEmail", cfg.ownerEmail || "local@localhost");
      return next();
    }

    // CLI / automation bearer token.
    const authz = c.req.header("authorization") ?? "";
    if (authz.startsWith("Bearer ") && cfg.apiTokenHash) {
      const provided = hashToken(authz.slice(7).trim());
      if (timingSafeEqualHex(provided, cfg.apiTokenHash)) {
        c.set("actorEmail", cfg.ownerEmail || "cli@dockyard");
        return next();
      }
    }

    // Live mode: fail closed on Cloudflare Access JWT.
    const jwt =
      c.req.header("cf-access-jwt-assertion") ??
      parseCookie(c.req.header("cookie") ?? "", "CF_Authorization");
    if (!jwt || !cfg.cfTeamDomain || !cfg.cfHqAud) {
      return c.json({ error: "Unauthorized" }, 401);
    }

    const verified = await verifyCfAccessJwt(jwt, cfg.cfTeamDomain, cfg.cfHqAud);
    if (!verified) {
      return c.json({ error: "Invalid Cloudflare Access token" }, 401);
    }

    if (
      !verified.serviceToken &&
      cfg.ownerEmail &&
      verified.email !== cfg.ownerEmail.toLowerCase()
    ) {
      return c.json({ error: "Forbidden: owner access required" }, 403);
    }

    c.set("actorEmail", verified.email);
    c.set("actorRole", verified.serviceToken ? "service" : "owner");
    return next();
  };
}

function parseCookie(header: string, name: string): string | null {
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) {
      try {
        return decodeURIComponent(part.slice(idx + 1).trim());
      } catch {
        return null;
      }
    }
  }
  return null;
}

export async function appIdentity(
  store: Store,
  slug: string,
  host: string,
  jwt: string | null,
  verifyJwt: typeof verifyCfAccessJwt = verifyCfAccessJwt,
) {
  const app = store.getApp(slug);
  const cfg = store.getConfig();
  if (!app || cfg.mode === "unconfigured") return null;
  const preview =
    host === `${slug}.${cfg.domain}`
      ? undefined
      : store
          .listActivePreviews()
          .find((p) => p.slug === slug && formatPreviewHost(slug, p.ref, cfg.domain) === host);
  if (!preview && host !== `${slug}.${cfg.domain}`) return null;
  const isPublic = !preview && app.accessMode === "public";
  let email = "";
  let isService = false;
  if (!isPublic) {
    if (cfg.mode === "local") email = cfg.ownerEmail;
    else {
      const aud = preview ? cfg.cfWildcardAccessAud : app.audience;
      if (!aud || !jwt || !cfg.cfTeamDomain) return null;
      const verified = await verifyJwt(jwt, cfg.cfTeamDomain, aud);
      if (!verified) return null;
      email = verified.email;
      isService = Boolean(verified.serviceToken);
    }
  } else if (cfg.mode === "live" && jwt && cfg.cfTeamDomain && app.audience) {
    const verified = await verifyJwt(jwt, cfg.cfTeamDomain, app.audience);
    if (verified?.email) email = verified.email;
  }
  const owner = Boolean(email && email.toLowerCase() === cfg.ownerEmail.toLowerCase());
  if (
    !isPublic &&
    !owner &&
    !isService &&
    (preview ||
      app.accessMode !== "allowlist" ||
      !app.allowlistEmails.some((e) => e.toLowerCase() === email))
  )
    return null;
  if (preview && Date.now() - Date.parse(preview.touchedAt ?? preview.createdAt) > 30000)
    store.touchPreview(preview.id);
  return {
    email,
    role: owner ? "owner" : isService ? "service" : "member",
    feedback: preview?.runtime?.feedbackEnabled ?? app.feedbackEnabled,
  };
}
