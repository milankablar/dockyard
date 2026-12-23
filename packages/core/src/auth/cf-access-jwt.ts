import type { AppAccessSpec } from "../schema/app-yaml.ts";
import type { DockyardMode } from "../schema/config.ts";

export interface JwkRsaKey extends JsonWebKey {
  kty: "RSA";
  kid?: string;
  alg?: string;
  use?: string;
  n: string;
  e: string;
}

export interface JwksDocument {
  keys: JwkRsaKey[];
}

export interface CfAccessJwtClaims {
  email: string;
  sub?: string;
  iss: string;
  aud: string[];
  exp: number;
  nbf?: number;
  iat?: number;
}

export type CfAccessVerifyErrorCode =
  | "MISSING_TOKEN"
  | "MALFORMED_TOKEN"
  | "INVALID_ALG"
  | "UNKNOWN_KID"
  | "INVALID_SIGNATURE"
  | "TOKEN_EXPIRED"
  | "TOKEN_NOT_YET_VALID"
  | "INVALID_ISSUER"
  | "INVALID_AUDIENCE"
  | "MISSING_EMAIL"
  | "VERIFICATION_ERROR";

export type CfAccessVerifyResult =
  | { ok: true; claims: CfAccessJwtClaims }
  | { ok: false; code: CfAccessVerifyErrorCode; reason: string };

export interface VerifyCfAccessJwtOptions {
  token: string | null | undefined;
  jwks: JwksDocument;
  teamDomain: string;
  expectedAudience: string;
  nowSeconds?: number;
  clockSkewSeconds?: number;
}

function base64UrlToBytes(input: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) {
    throw new Error("Invalid base64url encoding");
  }
  const padded = input + "=".repeat((4 - (input.length % 4)) % 4);
  const base64 = padded.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeJsonSegment(segment: string): Record<string, unknown> {
  const bytes = base64UrlToBytes(segment);
  const text = new TextDecoder().decode(bytes);
  const parsed: unknown = JSON.parse(text);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("JWT segment must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function normalizeTeamIssuer(teamDomain: string): string {
  const cleaned = teamDomain
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/+$/, "");
  if (cleaned.endsWith(".cloudflareaccess.com")) {
    return `https://${cleaned}`;
  }
  return `https://${cleaned}.cloudflareaccess.com`;
}

/**
 * Pure WebCrypto RS256 verifier for Cloudflare Access JWT assertions.
 * Strictly fail-closed: any malformed token, signature failure, unknown key,
 * expired timestamp, or claim mismatch returns `{ ok: false, code, reason }`.
 */
export async function verifyCfAccessJwt(
  options: VerifyCfAccessJwtOptions,
): Promise<CfAccessVerifyResult> {
  try {
    const rawToken = options.token?.trim();
    if (!rawToken) {
      return {
        ok: false,
        code: "MISSING_TOKEN",
        reason: "Missing Cloudflare Access JWT assertion",
      };
    }

    const parts = rawToken.split(".");
    if (parts.length !== 3) {
      return {
        ok: false,
        code: "MALFORMED_TOKEN",
        reason: "JWT must contain exactly three dot-separated segments",
      };
    }

    const headerPart = parts[0];
    const payloadPart = parts[1];
    const signaturePart = parts[2];
    if (!headerPart || !payloadPart || !signaturePart) {
      return {
        ok: false,
        code: "MALFORMED_TOKEN",
        reason: "JWT contains an empty segment",
      };
    }

    let header: Record<string, unknown>;
    let payload: Record<string, unknown>;
    let signatureBytes: Uint8Array;
    try {
      header = decodeJsonSegment(headerPart);
      payload = decodeJsonSegment(payloadPart);
      signatureBytes = base64UrlToBytes(signaturePart);
    } catch {
      return {
        ok: false,
        code: "MALFORMED_TOKEN",
        reason: "Unable to decode JWT header, payload, or signature",
      };
    }

    if (header.alg !== "RS256") {
      return {
        ok: false,
        code: "INVALID_ALG",
        reason: `Unsupported JWT algorithm "${String(header.alg)}"; expected "RS256"`,
      };
    }

    const kid = typeof header.kid === "string" && header.kid.length > 0 ? header.kid : null;
    if (!kid) {
      return {
        ok: false,
        code: "UNKNOWN_KID",
        reason: "JWT header is missing key ID (kid)",
      };
    }

    const jwk = options.jwks.keys.find((key) => key.kid === kid && key.kty === "RSA");
    if (!jwk) {
      return {
        ok: false,
        code: "UNKNOWN_KID",
        reason: `No matching RSA JWK found for kid "${kid}"`,
      };
    }

    const cryptoKey = await crypto.subtle.importKey(
      "jwk",
      jwk,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );

    const signingInput = new TextEncoder().encode(`${headerPart}.${payloadPart}`);
    const signatureCopy = new Uint8Array(signatureBytes.byteLength);
    signatureCopy.set(signatureBytes);

    const signatureValid = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      cryptoKey,
      signatureCopy,
      signingInput,
    );

    if (!signatureValid) {
      return {
        ok: false,
        code: "INVALID_SIGNATURE",
        reason: "JWT RSA-SHA256 signature verification failed",
      };
    }

    const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
    const skew = options.clockSkewSeconds ?? 30;

    if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) {
      return {
        ok: false,
        code: "TOKEN_EXPIRED",
        reason: "JWT is missing a numeric exp claim",
      };
    }
    if (now - skew >= payload.exp) {
      return {
        ok: false,
        code: "TOKEN_EXPIRED",
        reason: "JWT has expired",
      };
    }

    if (payload.nbf !== undefined) {
      if (typeof payload.nbf !== "number" || !Number.isFinite(payload.nbf)) {
        return {
          ok: false,
          code: "TOKEN_NOT_YET_VALID",
          reason: "JWT nbf claim is not a valid number",
        };
      }
      if (now + skew < payload.nbf) {
        return {
          ok: false,
          code: "TOKEN_NOT_YET_VALID",
          reason: "JWT is not valid yet (nbf in the future)",
        };
      }
    }

    const expectedIssuer = normalizeTeamIssuer(options.teamDomain);
    if (typeof payload.iss !== "string" || payload.iss.toLowerCase() !== expectedIssuer) {
      return {
        ok: false,
        code: "INVALID_ISSUER",
        reason: `JWT issuer "${String(payload.iss)}" does not match "${expectedIssuer}"`,
      };
    }

    const rawAud = payload.aud;
    const audList =
      typeof rawAud === "string"
        ? [rawAud]
        : Array.isArray(rawAud) && rawAud.every((item): item is string => typeof item === "string")
          ? rawAud
          : [];

    if (!options.expectedAudience || !audList.includes(options.expectedAudience)) {
      return {
        ok: false,
        code: "INVALID_AUDIENCE",
        reason: "JWT audience does not match expected Cloudflare Access application tag",
      };
    }

    if (
      typeof payload.email !== "string" ||
      payload.email.trim().length === 0 ||
      !payload.email.includes("@")
    ) {
      return {
        ok: false,
        code: "MISSING_EMAIL",
        reason: "JWT is missing a valid email claim",
      };
    }

    const claims: CfAccessJwtClaims = {
      email: payload.email.trim().toLowerCase(),
      sub: typeof payload.sub === "string" ? payload.sub : undefined,
      iss: payload.iss,
      aud: audList,
      exp: payload.exp,
      nbf: typeof payload.nbf === "number" ? payload.nbf : undefined,
      iat: typeof payload.iat === "number" ? payload.iat : undefined,
    };

    return { ok: true, claims };
  } catch (error) {
    return {
      ok: false,
      code: "VERIFICATION_ERROR",
      reason: error instanceof Error ? error.message : "JWT verification failed",
    };
  }
}

/**
 * Generates an RSA-2048 key pair and JWK suitable for testing Cloudflare Access JWT verification.
 */
export async function generateTestRsaKeyPair(kid = "test-kid-1"): Promise<{
  kid: string;
  jwk: JwkRsaKey;
  privateKey: CryptoKey;
  publicKey: CryptoKey;
}> {
  const keyPair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );

  const exported = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
  if (exported.kty !== "RSA" || !exported.n || !exported.e) {
    throw new Error("Failed to export RSA JWK");
  }

  const jwk: JwkRsaKey = {
    kty: "RSA",
    kid,
    alg: "RS256",
    use: "sig",
    n: exported.n,
    e: exported.e,
  };

  return {
    kid,
    jwk,
    privateKey: keyPair.privateKey,
    publicKey: keyPair.publicKey,
  };
}

/**
 * Signs a test JWT using an RSA private key (for unit and integration tests).
 */
export async function signTestCfAccessJwt(options: {
  privateKey: CryptoKey;
  kid: string;
  payload: Record<string, unknown>;
  alg?: string;
}): Promise<string> {
  const header = {
    alg: options.alg ?? "RS256",
    typ: "JWT",
    kid: options.kid,
  };
  const encoder = new TextEncoder();
  const headerPart = bytesToBase64Url(encoder.encode(JSON.stringify(header)));
  const payloadPart = bytesToBase64Url(encoder.encode(JSON.stringify(options.payload)));
  const signingInput = encoder.encode(`${headerPart}.${payloadPart}`);

  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", options.privateKey, signingInput);
  const signaturePart = bytesToBase64Url(new Uint8Array(signature));
  return `${headerPart}.${payloadPart}.${signaturePart}`;
}

export type DockyardUserRole = "owner" | "member" | "anonymous";

export interface EvaluateAccessPolicyInput {
  app: {
    access: AppAccessSpec;
  };
  allowedEmails: readonly string[];
  ownerEmail: string;
  userEmail: string | null | undefined;
  path: string;
  mode: DockyardMode;
  isPreview?: boolean;
}

export interface AccessPolicyDecision {
  allowed: boolean;
  role: DockyardUserRole;
  reason: string;
  stripHeaders: boolean;
}

export function matchesRoutePattern(rawRequestPath: string, rawPattern: string): boolean {
  const pathWithoutQuery = rawRequestPath.split("?")[0]?.split("#")[0] ?? "/";
  const normalizedPath =
    pathWithoutQuery.length > 1 && pathWithoutQuery.endsWith("/")
      ? pathWithoutQuery.slice(0, -1)
      : pathWithoutQuery || "/";

  const pattern = rawPattern.trim();
  if (pattern === "/*" || pattern === "*") {
    return true;
  }
  if (pattern.endsWith("/*")) {
    const base = pattern.slice(0, -2);
    return normalizedPath === base || normalizedPath.startsWith(`${base}/`);
  }
  if (pattern.endsWith("*")) {
    const prefix = pattern.slice(0, -1);
    return normalizedPath.startsWith(prefix);
  }
  const cleanPattern = pattern.length > 1 && pattern.endsWith("/") ? pattern.slice(0, -1) : pattern;
  return normalizedPath === cleanPattern;
}

export function evaluateAccessPolicy(input: EvaluateAccessPolicyInput): AccessPolicyDecision {
  const normalizedOwner = input.ownerEmail.trim().toLowerCase();
  const normalizedUser = input.userEmail?.trim().toLowerCase() || null;
  const allowedSet = new Set(input.allowedEmails.map((email) => email.trim().toLowerCase()));

  // Local mode operates on localhost with no Cloudflare edge identity layer.
  if (input.mode === "local") {
    return {
      allowed: true,
      role: "owner",
      reason: "Local mode grants owner access",
      stripHeaders: true,
    };
  }

  const resolvedRole: DockyardUserRole =
    normalizedUser === normalizedOwner
      ? "owner"
      : normalizedUser !== null && allowedSet.has(normalizedUser)
        ? "member"
        : "anonymous";

  // Previews are strictly owner-only regardless of app.yaml visibility.
  if (input.isPreview) {
    if (resolvedRole === "owner") {
      return {
        allowed: true,
        role: "owner",
        reason: "Owner authenticated for preview deployment",
        stripHeaders: true,
      };
    }
    return {
      allowed: false,
      role: "anonymous",
      reason: "Preview deployments are restricted to the owner",
      stripHeaders: true,
    };
  }

  const { access } = input.app;

  // Protected paths always take precedence over public_paths and default visibility.
  const isProtectedPath = access.protected_paths.some((pattern) =>
    matchesRoutePattern(input.path, pattern),
  );
  if (isProtectedPath) {
    if (resolvedRole === "owner" || resolvedRole === "member") {
      return {
        allowed: true,
        role: resolvedRole,
        reason: `Authenticated ${resolvedRole} permitted on protected path`,
        stripHeaders: true,
      };
    }
    return {
      allowed: false,
      role: "anonymous",
      reason: "Path is explicitly protected and requires authorized identity",
      stripHeaders: true,
    };
  }

  // Public paths allow anonymous access even on private or gated apps.
  const isPublicPath = access.public_paths.some((pattern) =>
    matchesRoutePattern(input.path, pattern),
  );
  if (isPublicPath) {
    return {
      allowed: true,
      role: resolvedRole,
      reason: "Path matches public_paths allowlist",
      stripHeaders: true,
    };
  }

  switch (access.default) {
    case "public":
      return {
        allowed: true,
        role: resolvedRole,
        reason: "App default visibility is public",
        stripHeaders: true,
      };
    case "private":
      if (resolvedRole === "owner") {
        return {
          allowed: true,
          role: "owner",
          reason: "Owner authenticated for private app",
          stripHeaders: true,
        };
      }
      return {
        allowed: false,
        role: "anonymous",
        reason: "Private app restricts access to the owner",
        stripHeaders: true,
      };
    case "gated":
      if (resolvedRole === "owner" || resolvedRole === "member") {
        return {
          allowed: true,
          role: resolvedRole,
          reason: `Authenticated ${resolvedRole} permitted on gated app`,
          stripHeaders: true,
        };
      }
      return {
        allowed: false,
        role: "anonymous",
        reason: "Gated app requires owner or Address Book group membership",
        stripHeaders: true,
      };
  }
}
