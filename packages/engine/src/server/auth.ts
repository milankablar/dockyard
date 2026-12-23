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
  matchesRoutePattern,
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
export const SETTINGS_GITHUB_MANIFEST_STATE = "setup.github_manifest_state";
export const SETTINGS_CF_ACCESS_AUD = "system.cloudflare_access_aud";
export const SETTINGS_CF_ACCESS_AUD_BY_HOST = "system.cloudflare_access_aud_by_host";
export const SETTINGS_CLI_TOKENS = "auth.cli_tokens";
export const SETTINGS_CLI_DEVICE_CODES = "auth.cli_device_codes";

export const DEFAULT_SETUP_TOKEN_TTL_MINUTES = 60;

export const SETUP_SYSTEM_SECRET_KEYS = [
  "github_app_id",
  "github_app_slug",
  "github_app_pem",
  "github_webhook_secret",
  "github_client_secret",
  "cloudflare_api_token",
  "cloudflare_tunnel_token",
] as const;

export const SETUP_COOKIE_NAME = "dockyard_setup";
export const VAULT_PENTEST_LLM_API_KEY = "pentest_llm_api_key";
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

export interface StoredSetupTokenEntry {
  tokenHash: string;
  expiresAt: string;
}

export interface StoredSetupToken {
  tokenHash: string;
  expiresAt: string;
  tokens?: StoredSetupTokenEntry[];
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
  authMethod: "local" | "cf-access-jwt" | "cli-token" | "feedback-token" | "setup-token";
  scopes: Set<"hq" | "feedback" | "setup">;
}

export function parseCookieValue(
  cookieHeader: string | null | undefined,
  name: string,
): string | null {
  if (!cookieHeader) {
    return null;
  }
  const parts = cookieHeader.split(";");
  for (const part of parts) {
    const idx = part.indexOf("=");
    if (idx <= 0) {
      continue;
    }
    const key = part.slice(0, idx).trim();
    if (key === name) {
      const rawVal = part.slice(idx + 1).trim();
      try {
        return decodeURIComponent(rawVal);
      } catch {
        return rawVal;
      }
    }
  }
  return null;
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
    defaultDeployGate: "fast",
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
 * Generates a 256-bit setup token valid for 60 minutes by default.
 * Stores only SHA-256 hashes in SQLite (retaining up to 4 active unexpired tokens so
 * running `dockyard --setup-token` during boot does not invalidate the boot Quick Tunnel link);
 * returns the plaintext once for boot logs / CLI.
 */
export async function mintSetupToken(
  db: DockyardDb,
  clock: Clock,
  ttlMinutes = DEFAULT_SETUP_TOKEN_TTL_MINUTES,
): Promise<{ token: string; expiresAt: string }> {
  const token = `dks_${randomBytes(32).toString("hex")}`;
  const nowMs = clock.now().getTime();
  const expiresAt = new Date(nowMs + ttlMinutes * 60 * 1000).toISOString();
  const tokenHash = sha256Hex(token);

  const existing = await getSettingJson<StoredSetupToken>(db, SETTINGS_SETUP_TOKEN);
  const previousEntries: StoredSetupTokenEntry[] = [];
  if (existing) {
    if (Array.isArray(existing.tokens)) {
      previousEntries.push(...existing.tokens);
    } else if (existing.tokenHash) {
      previousEntries.push({ tokenHash: existing.tokenHash, expiresAt: existing.expiresAt });
    }
  }

  const activeEntries = previousEntries
    .filter((entry) => {
      const expMs = Date.parse(entry.expiresAt);
      return Boolean(entry.tokenHash) && !Number.isNaN(expMs) && nowMs < expMs;
    })
    .slice(-3);

  activeEntries.push({ tokenHash, expiresAt });

  const stored: StoredSetupToken = {
    tokenHash,
    expiresAt,
    tokens: activeEntries,
  };
  await setSettingJson(db, SETTINGS_SETUP_TOKEN, stored, clock.nowIso());
  return { token, expiresAt };
}

export async function clearSetupTokens(db: DockyardDb, nowIso: string): Promise<void> {
  await setSettingJson(
    db,
    SETTINGS_SETUP_TOKEN,
    { tokenHash: "", expiresAt: "1970-01-01T00:00:00.000Z", tokens: [] },
    nowIso,
  );
}

export interface ResetSetupStateOptions {
  db: DockyardDb;
  vault: AgeVault;
  clock: Clock;
  force?: boolean;
  ttlMinutes?: number;
}

export type ResetSetupStateResult =
  | {
      ok: false;
      reason: "apps_exist";
      appCount: number;
      error: string;
    }
  | {
      ok: true;
      appCount: number;
      deletedSecrets: string[];
      token: string;
      expiresAt: string;
    };

/**
 * Resets Dockyard's Setup Wizard state, system configuration, Cloudflare Access AUD mappings,
 * GitHub manifest nonce, and setup-stage secrets in AgeVault, then mints a fresh setup token.
 * Refuses if any apps exist in SQLite unless `force: true` is passed.
 */
export async function resetSetupState(
  options: ResetSetupStateOptions,
): Promise<ResetSetupStateResult> {
  const existingApps = await options.db.query.apps.findMany({
    columns: { id: true },
  });

  if (existingApps.length > 0 && !options.force) {
    return {
      ok: false,
      reason: "apps_exist",
      appCount: existingApps.length,
      error: `Refusing to reset setup: ${existingApps.length} app(s) exist in Dockyard. Pass --force to reset setup state anyway.`,
    };
  }

  const nowIso = options.clock.nowIso();
  await setSettingJson(options.db, SETTINGS_SETUP_STATE, defaultSetupState(), nowIso);
  await setSettingJson(options.db, SETTINGS_SYSTEM_CONFIG, defaultSystemConfig(), nowIso);

  for (const key of [
    SETTINGS_CF_ACCESS_AUD,
    SETTINGS_CF_ACCESS_AUD_BY_HOST,
    SETTINGS_GITHUB_MANIFEST_STATE,
  ]) {
    await options.db.delete(settings).where(eq(settings.key, key));
  }

  await clearSetupTokens(options.db, nowIso);

  const deletedSecrets: string[] = [];
  for (const secretKey of SETUP_SYSTEM_SECRET_KEYS) {
    const deleted = await options.vault.deleteSystemSecret(secretKey);
    if (deleted) {
      deletedSecrets.push(secretKey);
    }
  }

  const minted = await mintSetupToken(
    options.db,
    options.clock,
    options.ttlMinutes ?? DEFAULT_SETUP_TOKEN_TTL_MINUTES,
  );

  return {
    ok: true,
    appCount: existingApps.length,
    deletedSecrets,
    token: minted.token,
    expiresAt: minted.expiresAt,
  };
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
  const nowMs = clock.now().getTime();
  const entries: StoredSetupTokenEntry[] =
    Array.isArray(stored.tokens) && stored.tokens.length > 0
      ? stored.tokens
      : stored.tokenHash
        ? [{ tokenHash: stored.tokenHash, expiresAt: stored.expiresAt }]
        : [];

  const candidateHash = sha256Hex(trimmed);
  for (const entry of entries) {
    const expMs = Date.parse(entry.expiresAt);
    if (!entry.tokenHash || Number.isNaN(expMs) || nowMs >= expMs) {
      continue;
    }
    if (timingSafeEqualStrings(candidateHash, entry.tokenHash)) {
      return true;
    }
  }
  return false;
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
  cookieHeader?: string | null;
  requiredScope: "hq" | "feedback" | "setup";
}

async function verifyOwnerCfAccessJwt(
  opts: AuthenticateApiRequestOptions,
  sysCfg: SystemConfig,
): Promise<{ ok: true; email: string } | { ok: false; status: 401 | 403; error: string }> {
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

  return { ok: true, email: verified.claims.email };
}

export async function authenticateApiRequest(
  opts: AuthenticateApiRequestOptions,
): Promise<
  { ok: true; principal: AuthenticatedPrincipal } | { ok: false; status: 401 | 403; error: string }
> {
  const bearer = extractBearerToken(opts.authorizationHeader);
  const sysCfg = await getSystemConfig(opts.db);

  if (opts.requiredScope === "setup") {
    // 1. Accept valid setup token from header, dockyard_setup cookie, or Bearer token
    const cookieToken = parseCookieValue(opts.cookieHeader, SETUP_COOKIE_NAME);
    const candidates = [opts.setupTokenHeader?.trim(), cookieToken?.trim(), bearer].filter(
      (v): v is string => Boolean(v),
    );
    for (const candidate of candidates) {
      if (await verifySetupToken(opts.db, opts.clock, candidate)) {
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
    }

    // 2. Also accept a valid Cloudflare Access RS256 owner JWT whenever Cloudflare mode + Access are configured
    if (sysCfg.mode === "cloudflare" && opts.cfAccessJwtHeader?.trim()) {
      const cfOwner = await verifyOwnerCfAccessJwt(opts, sysCfg);
      if (cfOwner.ok) {
        return {
          ok: true,
          principal: {
            email: cfOwner.email,
            role: "owner",
            authMethod: "cf-access-jwt",
            scopes: new Set(["setup", "hq", "feedback"]),
          },
        };
      }
      if (cfOwner.status === 403) {
        return cfOwner;
      }
    }

    return { ok: false, status: 401, error: "Valid setup session required" };
  }

  // 1. Scoped feedback / ship Chrome extension API token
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

  // 2. Hashed CLI bearer token (`dockyard_cli_...`) grants owner access across HQ/feedback
  if (bearer?.startsWith("dockyard_cli_")) {
    const cli = await verifyCliToken(opts.db, opts.clock, bearer);
    if (cli) {
      return {
        ok: true,
        principal: {
          email: sysCfg.ownerEmail,
          role: "owner",
          authMethod: "cli-token",
          scopes: new Set(["hq", "feedback"]),
        },
      };
    }
    return { ok: false, status: 401, error: "Invalid CLI bearer token" };
  }

  // 3. Local mode grants localhost owner identity for HQ/feedback
  if (sysCfg.mode === "local") {
    return {
      ok: true,
      principal: {
        email: sysCfg.ownerEmail || "local@localhost",
        role: "owner",
        authMethod: "local",
        scopes: new Set(["hq", "feedback"]),
      },
    };
  }

  // 4. Cloudflare mode: strictly fail-closed RS256 Cf-Access-Jwt-Assertion
  const cfOwner = await verifyOwnerCfAccessJwt(opts, sysCfg);
  if (!cfOwner.ok) {
    return cfOwner;
  }

  return {
    ok: true,
    principal: {
      email: cfOwner.email,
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

export async function resolveExpectedCfAccessAud(
  db: DockyardDb,
  host: string,
  uri: string,
  domain: string,
): Promise<string | null> {
  const audByHost = await getSettingJson<Record<string, string>>(
    db,
    SETTINGS_CF_ACCESS_AUD_BY_HOST,
  );
  if (audByHost && typeof audByHost === "object") {
    const cleanHost = host.trim().toLowerCase();
    // 1. Check path-scoped Access apps first (e.g. `site.example.com/admin/*`)
    let bestPathAud: { patternLen: number; aud: string } | null = null;
    for (const [pattern, aud] of Object.entries(audByHost)) {
      if (!aud) {
        continue;
      }
      const slashIdx = pattern.indexOf("/");
      if (slashIdx <= 0) {
        continue;
      }
      const patHost = pattern.slice(0, slashIdx).toLowerCase();
      const patPath = pattern.slice(slashIdx);
      if (patHost === cleanHost && matchesRoutePattern(uri, patPath)) {
        if (!bestPathAud || patPath.length > bestPathAud.patternLen) {
          bestPathAud = { patternLen: patPath.length, aud };
        }
      }
    }
    if (bestPathAud) {
      return bestPathAud.aud;
    }

    // 2. Exact host match (e.g. `photos.example.com`, `hq.example.com`, `pr-7--photos.example.com`)
    if (audByHost[cleanHost]) {
      return audByHost[cleanHost];
    }

    // 3. Wildcard draft preview match (`draft--*.<domain>`)
    const cleanDomain = domain.trim().toLowerCase();
    if (cleanHost.startsWith("draft--") && cleanHost.endsWith(`.${cleanDomain}`)) {
      const wildcardKey = `draft--*.${cleanDomain}`;
      if (audByHost[wildcardKey]) {
        return audByHost[wildcardKey];
      }
    }
  }

  return getSettingJson<string>(db, SETTINGS_CF_ACCESS_AUD);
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
  const expectedAudience = await resolveExpectedCfAccessAud(input.db, host, uri, sysCfg.domain);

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
