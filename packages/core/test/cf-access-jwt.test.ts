import { describe, expect, it } from "bun:test";
import {
  evaluateAccessPolicy,
  generateTestRsaKeyPair,
  signTestCfAccessJwt,
  verifyCfAccessJwt,
} from "../src/index.ts";

describe("Cloudflare Access RS256 JWT verification", () => {
  const teamDomain = "my-factory";
  const expectedAudience = "cf-aud-tag-123456";
  const nowSeconds = 1_800_000_000;

  it("accepts a valid RS256 Cloudflare Access JWT", async () => {
    const keyPair = await generateTestRsaKeyPair("kid-active");
    const token = await signTestCfAccessJwt({
      privateKey: keyPair.privateKey,
      kid: keyPair.kid,
      payload: {
        email: "Owner@Example.com",
        sub: "user-123",
        iss: `https://${teamDomain}.cloudflareaccess.com`,
        aud: [expectedAudience],
        iat: nowSeconds - 60,
        nbf: nowSeconds - 60,
        exp: nowSeconds + 3600,
      },
    });

    const result = await verifyCfAccessJwt({
      token,
      jwks: { keys: [keyPair.jwk] },
      teamDomain,
      expectedAudience,
      nowSeconds,
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.claims.email).toBe("owner@example.com");
      expect(result.claims.aud).toEqual([expectedAudience]);
    }
  });

  it("fails closed on missing, malformed, expired, not-yet-valid, wrong aud/iss, unknown kid, bad alg, and tampered tokens", async () => {
    const keyPair = await generateTestRsaKeyPair("kid-1");
    const jwks = { keys: [keyPair.jwk] };
    const basePayload = {
      email: "owner@example.com",
      iss: `https://${teamDomain}.cloudflareaccess.com`,
      aud: [expectedAudience],
      exp: nowSeconds + 600,
    };

    // Missing token
    const missing = await verifyCfAccessJwt({
      token: undefined,
      jwks,
      teamDomain,
      expectedAudience,
      nowSeconds,
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.code).toBe("MISSING_TOKEN");

    // Malformed token
    const malformed = await verifyCfAccessJwt({
      token: "not.a.valid.jwt.token",
      jwks,
      teamDomain,
      expectedAudience,
      nowSeconds,
    });
    expect(malformed.ok).toBe(false);
    if (!malformed.ok) expect(malformed.code).toBe("MALFORMED_TOKEN");

    // Expired token
    const expiredToken = await signTestCfAccessJwt({
      privateKey: keyPair.privateKey,
      kid: keyPair.kid,
      payload: { ...basePayload, exp: nowSeconds - 120 },
    });
    const expired = await verifyCfAccessJwt({
      token: expiredToken,
      jwks,
      teamDomain,
      expectedAudience,
      nowSeconds,
    });
    expect(expired.ok).toBe(false);
    if (!expired.ok) expect(expired.code).toBe("TOKEN_EXPIRED");

    // Not yet valid (nbf)
    const futureToken = await signTestCfAccessJwt({
      privateKey: keyPair.privateKey,
      kid: keyPair.kid,
      payload: { ...basePayload, nbf: nowSeconds + 600 },
    });
    const notYetValid = await verifyCfAccessJwt({
      token: futureToken,
      jwks,
      teamDomain,
      expectedAudience,
      nowSeconds,
    });
    expect(notYetValid.ok).toBe(false);
    if (!notYetValid.ok) expect(notYetValid.code).toBe("TOKEN_NOT_YET_VALID");

    // Wrong audience
    const wrongAudToken = await signTestCfAccessJwt({
      privateKey: keyPair.privateKey,
      kid: keyPair.kid,
      payload: { ...basePayload, aud: ["other-app-aud"] },
    });
    const wrongAud = await verifyCfAccessJwt({
      token: wrongAudToken,
      jwks,
      teamDomain,
      expectedAudience,
      nowSeconds,
    });
    expect(wrongAud.ok).toBe(false);
    if (!wrongAud.ok) expect(wrongAud.code).toBe("INVALID_AUDIENCE");

    // Wrong issuer
    const wrongIssToken = await signTestCfAccessJwt({
      privateKey: keyPair.privateKey,
      kid: keyPair.kid,
      payload: { ...basePayload, iss: "https://evil-team.cloudflareaccess.com" },
    });
    const wrongIss = await verifyCfAccessJwt({
      token: wrongIssToken,
      jwks,
      teamDomain,
      expectedAudience,
      nowSeconds,
    });
    expect(wrongIss.ok).toBe(false);
    if (!wrongIss.ok) expect(wrongIss.code).toBe("INVALID_ISSUER");

    // Unknown kid
    const unknownKidToken = await signTestCfAccessJwt({
      privateKey: keyPair.privateKey,
      kid: "kid-does-not-exist",
      payload: basePayload,
    });
    const unknownKid = await verifyCfAccessJwt({
      token: unknownKidToken,
      jwks,
      teamDomain,
      expectedAudience,
      nowSeconds,
    });
    expect(unknownKid.ok).toBe(false);
    if (!unknownKid.ok) expect(unknownKid.code).toBe("UNKNOWN_KID");

    // Wrong alg
    const badAlgToken = await signTestCfAccessJwt({
      privateKey: keyPair.privateKey,
      kid: keyPair.kid,
      alg: "HS256",
      payload: basePayload,
    });
    const badAlg = await verifyCfAccessJwt({
      token: badAlgToken,
      jwks,
      teamDomain,
      expectedAudience,
      nowSeconds,
    });
    expect(badAlg.ok).toBe(false);
    if (!badAlg.ok) expect(badAlg.code).toBe("INVALID_ALG");

    // Tampered payload (re-encoded without re-signing)
    const validToken = await signTestCfAccessJwt({
      privateKey: keyPair.privateKey,
      kid: keyPair.kid,
      payload: basePayload,
    });
    const [h, , s] = validToken.split(".");
    const forgedPayload = Buffer.from(
      JSON.stringify({ ...basePayload, email: "attacker@evil.com" }),
    ).toString("base64url");
    const tampered = await verifyCfAccessJwt({
      token: `${h}.${forgedPayload}.${s}`,
      jwks,
      teamDomain,
      expectedAudience,
      nowSeconds,
    });
    expect(tampered.ok).toBe(false);
    if (!tampered.ok) expect(tampered.code).toBe("INVALID_SIGNATURE");
  });
});

describe("evaluateAccessPolicy", () => {
  const ownerEmail = "owner@example.com";
  const allowedEmails = ["friend@example.com"];

  it("enforces private, gated, public, public_paths, protected_paths, previews, and local mode", () => {
    // Private app
    const privateApp = {
      access: {
        default: "private" as const,
        public_paths: ["/share/*"],
        protected_paths: [],
      },
    };
    expect(
      evaluateAccessPolicy({
        app: privateApp,
        allowedEmails,
        ownerEmail,
        userEmail: ownerEmail,
        path: "/dashboard",
        mode: "cloudflare",
      }),
    ).toMatchObject({ allowed: true, role: "owner", stripHeaders: true });

    expect(
      evaluateAccessPolicy({
        app: privateApp,
        allowedEmails,
        ownerEmail,
        userEmail: "friend@example.com",
        path: "/dashboard",
        mode: "cloudflare",
      }),
    ).toMatchObject({ allowed: false, role: "anonymous", stripHeaders: true });

    expect(
      evaluateAccessPolicy({
        app: privateApp,
        allowedEmails,
        ownerEmail,
        userEmail: null,
        path: "/share/123",
        mode: "cloudflare",
      }),
    ).toMatchObject({ allowed: true, role: "anonymous", stripHeaders: true });

    // Gated app
    const gatedApp = {
      access: { default: "gated" as const, public_paths: [], protected_paths: [] },
    };
    expect(
      evaluateAccessPolicy({
        app: gatedApp,
        allowedEmails,
        ownerEmail,
        userEmail: "friend@example.com",
        path: "/",
        mode: "cloudflare",
      }),
    ).toMatchObject({ allowed: true, role: "member", stripHeaders: true });

    expect(
      evaluateAccessPolicy({
        app: gatedApp,
        allowedEmails,
        ownerEmail,
        userEmail: "stranger@example.com",
        path: "/",
        mode: "cloudflare",
      }),
    ).toMatchObject({ allowed: false, role: "anonymous", stripHeaders: true });

    // Public app with protected_paths (protected_paths takes precedence over public_paths)
    const publicApp = {
      access: {
        default: "public" as const,
        public_paths: ["/admin/*"],
        protected_paths: ["/admin/*"],
      },
    };
    expect(
      evaluateAccessPolicy({
        app: publicApp,
        allowedEmails: [],
        ownerEmail,
        userEmail: null,
        path: "/",
        mode: "cloudflare",
      }),
    ).toMatchObject({ allowed: true, role: "anonymous", stripHeaders: true });

    expect(
      evaluateAccessPolicy({
        app: publicApp,
        allowedEmails: [],
        ownerEmail,
        userEmail: null,
        path: "/admin",
        mode: "cloudflare",
      }),
    ).toMatchObject({ allowed: false, role: "anonymous", stripHeaders: true });

    expect(
      evaluateAccessPolicy({
        app: publicApp,
        allowedEmails: [],
        ownerEmail,
        userEmail: ownerEmail,
        path: "/admin/settings",
        mode: "cloudflare",
      }),
    ).toMatchObject({ allowed: true, role: "owner", stripHeaders: true });

    // Previews are ALWAYS owner-only even on a public app
    expect(
      evaluateAccessPolicy({
        app: publicApp,
        allowedEmails,
        ownerEmail,
        userEmail: "friend@example.com",
        path: "/",
        mode: "cloudflare",
        isPreview: true,
      }),
    ).toMatchObject({ allowed: false, role: "anonymous", stripHeaders: true });

    // Local mode grants owner access while still stripping headers
    expect(
      evaluateAccessPolicy({
        app: privateApp,
        allowedEmails: [],
        ownerEmail,
        userEmail: null,
        path: "/secret",
        mode: "local",
      }),
    ).toMatchObject({ allowed: true, role: "owner", stripHeaders: true });
  });
});
