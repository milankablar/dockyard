import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  type AgeVault,
  type AppAccessSpec,
  type AppYaml,
  appGroupAccess,
  apps,
  type Clock,
  type DockyardDb,
  type DockyardUserRole,
  deployments,
  evaluateAccessPolicy,
  type JwksDocument,
  parseSystemConfig,
  type SystemConfig,
  settings,
  verifyCfAccessJwt,
} from "@dockyard/core";
import { eq } from "drizzle-orm";
import type { RealCloudflareAdapter } from "../adapters/cloudflare.ts";

export const SETTINGS_SYSTEM_CONFIG = "system.config";
export const SETTINGS_SETUP_STATE = "setup.state";
export const SETTINGS_SETUP_TOKEN = "setup.token";
export const SETTINGS_CF_ACCESS_AUD = "system.cloudflare_access_aud";
export const SETTINGS_CLI_TOKENS = "auth.cli_tokens";
export const SETTINGS_CLI_DEVICE_CODES = "auth.cli_device_codes";

export const VAULT_REMOTE_PENTEST_TOKEN = "remote_pentest_token";
export const VAULT_FEEDBACK_API_TOKEN = "feedback_api_token";

export interface SetupState {
  setupComplete: boolean;
  modeSelected: boolean;
  recoveryKeyConfirmed: boolean;
  githubConfigured: boolean;
  cloudflareConfigured: boolean;
  preflightPassed: boolean;
  completedAt: string | null;
}

export interface StoredSetupToken {
  tokenHash: string;
  expiresAt: string;
}

export interface StoredCliToken {
  id: string;
  name: string;
  tokenHash: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface StoredCliDeviceCode {
  code: string;
  deviceName: string;
  status: "pending" | "approved";
  issuedToken: string | null;
  createdAt: string;
  expiresAt: string;
}

export interface AuthenticatedPrincipal {
  email: string;
  role: DockyardUserRole;
  authMethod:
    | "local"
    | "cf-access-jwt"
    | "cli-token"
    | "feedback-token"
    | "pentest-token"
    | "setup-token";
  scopes: Set<"hq" | "feedback" | "pentest" | "setup">;
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function timingSafeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

export function defaultSetupState(): SetupState {
  return {
    setupComplete: false,
    modeSelected: false,
    recoveryKeyConfirmed: false,
    githubConfigured: false,
    cloudflareConfigured: false,
    preflightPassed: false,
    completedAt: null,
  };
}

export function defaultSystemConfig(): SystemConfig {
  return parseSystemConfig({
    mode: "local",
    domain: "localhost",
    ownerEmail: "owner@localhost.invalid",
    defaultWorkflowMode: "maker",
  });
}

export async function getSettingJson<T>(db: DockyardDb, key: string): Promise<T | null> {
  const row = await db.query.settings.findFirst({
    where: eq(settings.key, key),
  });
  if (!row) {
    return null;
  }
  try {
    return JSON.parse(row.valueJson) as T;
  } catch {
    return null;
  }
}

export async function setSettingJson(
  db: DockyardDb,
  key: string,
  value: unknown,
  nowIso: string,
): Promise<void> {
  const valueJson = JSON.stringify(value);
  await db
    .insert(settings)
    .values({ key, valueJson, updatedAt: nowIso })
    .onConflictDoUpdate({
      target: settings.key,
      set: { valueJson, updatedAt: nowIso },
    });
}

export async function getSystemConfig(db: DockyardDb): Promise<SystemConfig> {
  const saved = await getSettingJson<unknown>(db, SETTINGS_SYSTEM_CONFIG);
  if (!saved) {
    return defaultSystemConfig();
  }
  return parseSystemConfig(saved);
}

export async function getSetupState(db: DockyardDb): Promise<SetupState> {
  const saved = await getSettingJson<SetupState>(db, SETTINGS_SETUP_STATE);
  return saved ? { ...defaultSetupState(), ...saved } : defaultSetupState();
}

/**
 * Generates a 256-bit setup token valid for 15 minutes.
 * Stores only its SHA-256 hash in SQLite; returns the plaintext once for boot logs / CLI.
 */
export async function mintSetupToken(
  db: DockyardDb,
  clock: Clock,
  ttlMinutes = 15,
): Promise<{ token: string; expiresAt: string }> {
  const token = `dks_${randomBytes(32).toString("hex")}`;
  const expiresAt = new Date(clock.now().getTime() + ttlMinutes * 60 * 1000).toISOString();
  const stored: StoredSetupToken = {
    tokenHash: sha256Hex(token),
    expiresAt,
  };
  await setSettingJson(db, SETTINGS_SETUP_TOKEN, stored, clock.nowIso());
  return { token, expiresAt };
}

export async function verifySetupToken(
  db: DockyardDb,
  clock: Clock,
  candidateToken: string | null | undefined,
): Promise<boolean> {
  const trimmed = candidateToken?.trim();
  if (!trimmed) {
    return false;
  }
  const stored = await getSettingJson<StoredSetupToken>(db, SETTINGS_SETUP_TOKEN);
  if (!stored) {
    return false;
  }
  const expMs = Date.parse(stored.expiresAt);
  if (Number.isNaN(expMs) || clock.now().getTime() >= expMs) {
    return false;
  }
  return timingSafeEqualStrings(sha256Hex(trimmed), stored.tokenHash);
}

export async function issueCliToken(
  db: DockyardDb,
  clock: Clock,
  name: string,
): Promise<{ id: string; token: string; name: string; createdAt: string }> {
  const id = `cli_${randomBytes(6).toString("hex")}`;
  const token = `dockyard_cli_${randomBytes(24).toString("hex")}`;
  const createdAt = clock.nowIso();
  const existing = (await getSettingJson<StoredCliToken[]>(db, SETTINGS_CLI_TOKENS)) ?? [];
  existing.push({
    id,
    name: name.trim() || "CLI Token",
    tokenHash: sha256Hex(token),
    createdAt,
    lastUsedAt: null,
  });
  await setSettingJson(db, SETTINGS_CLI_TOKENS, existing, createdAt);
  return { id, token, name: name.trim() || "CLI Token", createdAt };
}

export async function verifyCliToken(
  db: DockyardDb,
  clock: Clock,
  bearerToken: string,
): Promise<StoredCliToken | null> {
  if (!bearerToken.startsWith("dockyard_cli_")) {
    return null;
  }
  const existing = (await getSettingJson<StoredCliToken[]>(db, SETTINGS_CLI_TOKENS)) ?? [];
  const candidateHash = sha256Hex(bearerToken);
  const matched = existing.find((entry) => timingSafeEqualStrings(candidateHash, entry.tokenHash));
  if (!matched) {
    return null;
  }
  matched.lastUsedAt = clock.nowIso();
  await setSettingJson(db, SETTINGS_CLI_TOKENS, existing, clock.nowIso());
  return matched;
}

export interface VerifyCloudflareJwtWithRefreshOptions {
  token: string | null | undefined;
  teamDomain: string;
  expectedAudience: string;
  cloudflare?: RealCloudflareAdapter;
  jwksOverride?: JwksDocument;
  clock: Clock;
}

export async function verifyCloudflareJwtWithRefresh(opts: VerifyCloudflareJwtWithRefreshOptions) {
  let jwks: JwksDocument;
  if (opts.jwksOverride) {
    jwks = opts.jwksOverride;
  } else if (opts.cloudflare) {
    jwks = await opts.cloudflare.fetchJwks(opts.teamDomain, { forceRefresh: false });
  } else {
    return {
      ok: false as const,
      code: "VERIFICATION_ERROR" as const,
      reason: "Cloudflare adapter / JWKS is unavailable",
    };
  }

  let result = await verifyCfAccessJwt({
    token: opts.token,
    jwks,
    teamDomain: opts.teamDomain,
    expectedAudience: opts.expectedAudience,
    nowSeconds: opts.clock.nowSeconds(),
  });

  // On unknown kid, force-refresh JWKS once before failing closed
  if (!result.ok && result.code === "UNKNOWN_KID" && !opts.jwksOverride && opts.cloudflare) {
    const refreshedJwks = await opts.cloudflare.fetchJwks(opts.teamDomain, {
      forceRefresh: true,
    });
    result = await verifyCfAccessJwt({
      token: opts.token,
      jwks: refreshedJwks,
      teamDomain: opts.teamDomain,
      expectedAudience: opts.expectedAudience,
      nowSeconds: opts.clock.nowSeconds(),
    });
  }

  return result;
}

export function extractBearerToken(authHeader: string | null | undefined): string | null {
  if (!authHeader) {
    return null;
  }
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  return match?.[1]?.trim() || null;
}

export interface AuthenticateApiRequestOptions {
  db: DockyardDb;
  vault: AgeVault;
  clock: Clock;
  cloudflare?: RealCloudflareAdapter;
  jwksOverride?: JwksDocument;
  authorizationHeader?: string | null;
  cfAccessJwtHeader?: string | null;
  setupTokenHeader?: string | null;
  requiredScope: "hq" | "feedback" | "pentest" | "setup";
}

export async function authenticateApiRequest(
  opts: AuthenticateApiRequestOptions,
): Promise<
  { ok: true; principal: AuthenticatedPrincipal } | { ok: false; status: 401 | 403; error: string }
> {
  const bearer = extractBearerToken(opts.authorizationHeader);

  if (opts.requiredScope === "setup") {
    const setupToken = opts.setupTokenHeader?.trim() || bearer;
    const valid = await verifySetupToken(opts.db, opts.clock, setupToken);
    if (!valid) {
      return { ok: false, status: 401, error: "Valid setup token required" };
    }
    return {
      ok: true,
      principal: {
        email: "setup@dockyard.local",
        role: "owner",
        authMethod: "setup-token",
        scopes: new Set(["setup"]),
      },
    };
  }

  const sysCfg = await getSystemConfig(opts.db);

  // 1. Scoped remote pentest worker token
  if (opts.requiredScope === "pentest" && bearer) {
    const expected = await opts.vault.getSystemSecret(VAULT_REMOTE_PENTEST_TOKEN);
    if (expected && timingSafeEqualStrings(bearer, expected)) {
      return {
        ok: true,
        principal: {
          email: "pentest-worker@dockyard.internal",
          role: "owner",
          authMethod: "pentest-token",
          scopes: new Set(["pentest"]),
        },
      };
    }
  }

  // 2. Scoped feedback / ship Chrome extension API token
  if (opts.requiredScope === "feedback" && bearer) {
    const expected = await opts.vault.getSystemSecret(VAULT_FEEDBACK_API_TOKEN);
    if (expected && timingSafeEqualStrings(bearer, expected)) {
      return {
        ok: true,
        principal: {
          email: sysCfg.ownerEmail,
          role: "owner",
          authMethod: "feedback-token",
          scopes: new Set(["feedback"]),
        },
      };
    }
  }

  // 3. Hashed CLI bearer token (`dockyard_cli_...`) grants owner access across HQ/feedback/pentest
  if (bearer?.startsWith("dockyard_cli_")) {
    const cli = await verifyCliToken(opts.db, opts.clock, bearer);
    if (cli) {
      return {
        ok: true,
        principal: {
          email: sysCfg.ownerEmail,
          role: "owner",
          authMethod: "cli-token",
          scopes: new Set(["hq", "feedback", "pentest"]),
        },
      };
    }
    return { ok: false, status: 401, error: "Invalid CLI bearer token" };
  }

  // 4. Local mode grants localhost owner identity for HQ/feedback (pentest worker still needs token if configured)
  if (sysCfg.mode === "local") {
    if (opts.requiredScope === "pentest") {
      const configuredToken = await opts.vault.getSystemSecret(VAULT_REMOTE_PENTEST_TOKEN);
      if (configuredToken) {
        return { ok: false, status: 401, error: "Valid remote pentest bearer token required" };
      }
    }
    return {
      ok: true,
      principal: {
        email: sysCfg.ownerEmail || "local@localhost",
        role: "owner",
        authMethod: "local",
        scopes: new Set(["hq", "feedback", "pentest"]),
      },
    };
  }

  // 5. Cloudflare mode: strictly fail-closed RS256 Cf-Access-Jwt-Assertion
  if (opts.requiredScope === "pentest") {
    return { ok: false, status: 401, error: "Valid remote pentest bearer token required" };
  }

  const teamDomain = sysCfg.cloudflareTeamDomain;
  const expectedAudience = await getSettingJson<string>(opts.db, SETTINGS_CF_ACCESS_AUD);
  if (!teamDomain || !expectedAudience) {
    return {
      ok: false,
      status: 401,
      error: "Cloudflare Access JWT verification is not fully configured (fail-closed)",
    };
  }

  const verified = await verifyCloudflareJwtWithRefresh({
    token: opts.cfAccessJwtHeader,
    teamDomain,
    expectedAudience,
    cloudflare: opts.cloudflare,
    jwksOverride: opts.jwksOverride,
    clock: opts.clock,
  });

  if (!verified.ok) {
    return { ok: false, status: 401, error: `Cloudflare Access JWT rejected: ${verified.reason}` };
  }

  const ownerEmail = sysCfg.ownerEmail.trim().toLowerCase();
  if (verified.claims.email !== ownerEmail) {
    return {
      ok: false,
      status: 403,
      error: "Authenticated user is not the Dockyard owner",
    };
  }

  return {
    ok: true,
    principal: {
      email: verified.claims.email,
      role: "owner",
      authMethod: "cf-access-jwt",
      scopes: new Set(["hq", "feedback"]),
    },
  };
}

// --- Caddy forward_auth evaluation (/internal/auth) ---

export interface ForwardAuthEvalInput {
  db: DockyardDb;
  clock: Clock;
  cloudflare?: RealCloudflareAdapter;
  jwksOverride?: JwksDocument;
  forwardedHost: string | null | undefined;
  forwardedUri: string | null | undefined;
  cfAccessJwt: string | null | undefined;
}

export type ForwardAuthEvalResult =
  | { allowed: true; email: string; role: DockyardUserRole }
  | { allowed: false; status: 401 | 403; reason: string };

function normalizeHost(raw: string | null | undefined): string {
  if (!raw) {
    return "";
  }
  const trimmed = raw.trim().toLowerCase();
  const colonIdx = trimmed.indexOf(":");
  return colonIdx >= 0 ? trimmed.slice(0, colonIdx) : trimmed;
}

export async function evaluateForwardAuthRequest(
  input: ForwardAuthEvalInput,
): Promise<ForwardAuthEvalResult> {
  const sysCfg = await getSystemConfig(input.db);
  const host = normalizeHost(input.forwardedHost);
  const uri = input.forwardedUri?.trim() || "/";

  if (!host) {
    return { allowed: false, status: 403, reason: "Missing X-Forwarded-Host" };
  }

  // Local mode grants owner access on localhost
  if (sysCfg.mode === "local") {
    return {
      allowed: true,
      email: sysCfg.ownerEmail || "local@localhost",
      role: "owner",
    };
  }

  // Cloudflare mode: verify JWT if provided (may still allow public_paths if absent)
  const teamDomain = sysCfg.cloudflareTeamDomain;
  const expectedAudience = await getSettingJson<string>(input.db, SETTINGS_CF_ACCESS_AUD);

  let verifiedEmail: string | null = null;
  let jwtFailureReason: string | null = null;

  if (input.cfAccessJwt?.trim()) {
    if (!teamDomain || !expectedAudience) {
      return {
        allowed: false,
        status: 401,
        reason: "Cloudflare Access teamDomain or audience is not configured",
      };
    }
    const verified = await verifyCloudflareJwtWithRefresh({
      token: input.cfAccessJwt,
      teamDomain,
      expectedAudience,
      cloudflare: input.cloudflare,
      jwksOverride: input.jwksOverride,
      clock: input.clock,
    });
    if (!verified.ok) {
      jwtFailureReason = verified.reason;
    } else {
      verifiedEmail = verified.claims.email;
    }
  }

  const domain = sysCfg.domain.trim().toLowerCase();
  const ownerEmail = sysCfg.ownerEmail.trim().toLowerCase();

  // 1. HQ host (`hq.<domain>`) is strictly owner-only (except /hooks/github handled directly)
  if (host === `hq.${domain}`) {
    if (!verifiedEmail) {
      return {
        allowed: false,
        status: 401,
        reason: jwtFailureReason ?? "Authentication required for Dockyard HQ",
      };
    }
    if (verifiedEmail !== ownerEmail) {
      return { allowed: false, status: 403, reason: "Dockyard HQ is restricted to the owner" };
    }
    return { allowed: true, email: verifiedEmail, role: "owner" };
  }

  // 2. Preview host (`draft--<slug>.<domain>` or `pr-<N>--<slug>.<domain>`) -> strictly owner-only
  const previewMatch = /^(?:draft|pr-\d+)--([a-z0-9-]+)\.(.+)$/.exec(host);
  if (previewMatch && previewMatch[2] === domain) {
    const slug = previewMatch[1] ?? "";
    const appRow = await input.db.query.apps.findFirst({ where: eq(apps.slug, slug) });
    const access: AppAccessSpec = { default: "private", public_paths: [], protected_paths: [] };
    const decision = evaluateAccessPolicy({
      app: { access },
      allowedEmails: [],
      ownerEmail,
      userEmail: verifiedEmail,
      path: uri,
      mode: sysCfg.mode,
      isPreview: true,
    });
    if (!decision.allowed) {
      return {
        allowed: false,
        status: verifiedEmail ? 403 : 401,
        reason: jwtFailureReason ?? decision.reason,
      };
    }
    if (!appRow) {
      return { allowed: false, status: 403, reason: `Unknown preview app "${slug}"` };
    }
    return { allowed: true, email: verifiedEmail ?? ownerEmail, role: decision.role };
  }

  // 3. Production app host (`<slug>.<domain>` or `customDomain`)
  const allApps = await input.db.query.apps.findMany();
  const matchedApp = allApps.find(
    (a) =>
      `${a.slug}.${domain}` === host ||
      (a.customDomain && a.customDomain.trim().toLowerCase() === host),
  );

  if (!matchedApp) {
    // Also check if host matches any active preview deployment explicitly
    const previewCount = await input.db.query.deployments.findMany({
      where: eq(deployments.kind, "preview"),
    });
    void previewCount;
    return { allowed: false, status: 403, reason: `No Dockyard app registered for host "${host}"` };
  }

  let appAccess: AppAccessSpec = {
    default: matchedApp.visibility,
    public_paths: [],
    protected_paths: [],
  };
  if (matchedApp.appYamlJson) {
    try {
      const parsedYaml = JSON.parse(matchedApp.appYamlJson) as AppYaml;
      appAccess = {
        default: matchedApp.visibility,
        public_paths: parsedYaml.access?.public_paths ?? [],
        protected_paths: parsedYaml.access?.protected_paths ?? [],
      };
    } catch {
      // Keep default
    }
  }

  // Gather allowed Address Book group emails for this app
  const groupBindings = await input.db.query.appGroupAccess.findMany({
    where: eq(appGroupAccess.appId, matchedApp.id),
  });
  const allowedEmails: string[] = [];
  if (groupBindings.length > 0) {
    const allGroups = await input.db.query.addressBookGroups.findMany();
    const groupById = new Map(allGroups.map((g) => [g.id, g]));
    for (const binding of groupBindings) {
      const group = groupById.get(binding.groupId);
      if (!group) {
        continue;
      }
      try {
        const emails = JSON.parse(group.emailsJson) as unknown;
        if (Array.isArray(emails)) {
          for (const email of emails) {
            if (typeof email === "string") {
              allowedEmails.push(email);
            }
          }
        }
      } catch {
        // Ignore malformed group emails
      }
    }
  }

  const decision = evaluateAccessPolicy({
    app: { access: appAccess },
    allowedEmails,
    ownerEmail,
    userEmail: verifiedEmail,
    path: uri,
    mode: sysCfg.mode,
    isPreview: false,
  });

  if (!decision.allowed) {
    return {
      allowed: false,
      status: verifiedEmail ? 403 : 401,
      reason: jwtFailureReason ?? decision.reason,
    };
  }

  return {
    allowed: true,
    email: verifiedEmail ?? "",
    role: decision.role,
  };
}
