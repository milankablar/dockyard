import { createHmac, timingSafeEqual } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import type {
  Clock,
  GitHubAdapter,
  GitHubPrMergeVerification,
  GitHubRepoInfo,
  Logger,
} from "@dockyard/core";
import { createNoopLogger, createSystemClock } from "../runtime/defaults.ts";

export interface GitHubAppManifestInput {
  name: string;
  url: string;
  callbackUrl: string;
  webhookUrl: string;
  description?: string;
  isPublic?: boolean;
}

export interface GitHubAppManifest {
  name: string;
  url: string;
  description: string;
  hook_attributes: {
    url: string;
    active: boolean;
  };
  redirect_url: string;
  public: boolean;
  default_events: string[];
  default_permissions: Record<string, "read" | "write">;
}

export interface GitHubManifestConversionResult {
  id: number;
  slug: string;
  name: string;
  clientId: string;
  clientSecret: string;
  pem: string;
  webhookSecret: string;
  htmlUrl: string;
}

export interface GitHubAppCredentials {
  appId: string;
  privateKeyPem: string;
  installationId?: number | string;
}

export interface GitHubPullRequestInfo {
  number: number;
  title: string;
  body: string;
  state: string;
  draft: boolean;
  htmlUrl: string;
  headRef: string;
  headSha: string;
  baseRef: string;
  merged: boolean;
  mergedAt: string | null;
  mergeCommitSha: string | null;
  author: string;
  mergedBy: string | null;
}

export interface GitHubIssueInfo {
  number: number;
  title: string;
  body: string;
  state: string;
  htmlUrl: string;
  labels: string[];
  author: string;
  createdAt: string;
  updatedAt: string;
}

export interface GitHubCommitInfo {
  sha: string;
  message: string;
  authorName: string;
  authorEmail: string;
  date: string;
  htmlUrl: string;
}

export interface GitHubGitCommandRunner {
  run(
    args: string[],
    options: { cwd?: string; env: Record<string, string | undefined> },
  ): Promise<{ exitCode: number; stdout: string; stderr: string }>;
}

export interface RealGitHubAdapterOptions {
  appId?: string;
  privateKeyPem?: string;
  installationId?: number | string;
  personalAccessToken?: string;
  getCredentials?: () => Promise<GitHubAppCredentials | null>;
  apiBaseUrl?: string;
  fetchFn?: typeof fetch;
  clock?: Clock;
  logger?: Logger;
  gitRunner?: GitHubGitCommandRunner;
}

export class GitHubApiError extends Error {
  public readonly status: number;
  public readonly responseBody: string;

  constructor(message: string, status: number, responseBody: string) {
    super(message);
    this.name = "GitHubApiError";
    this.status = status;
    this.responseBody = responseBody;
  }
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function pemToDerBytes(pem: string): { kind: "pkcs1" | "pkcs8"; der: Uint8Array } {
  const trimmed = pem.trim();
  const isPkcs1 = trimmed.includes("BEGIN RSA PRIVATE KEY");
  const isPkcs8 = trimmed.includes("BEGIN PRIVATE KEY");
  if (!isPkcs1 && !isPkcs8) {
    throw new Error("Unsupported PEM key format; expected PKCS#1 or PKCS#8 RSA private key");
  }
  const base64 = trimmed
    .replace(/-----BEGIN [A-Z ]+-----/g, "")
    .replace(/-----END [A-Z ]+-----/g, "")
    .replace(/\s+/g, "");
  const binary = atob(base64);
  const der = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    der[i] = binary.charCodeAt(i);
  }
  return { kind: isPkcs1 ? "pkcs1" : "pkcs8", der };
}

function encodeAsn1Length(length: number): Uint8Array {
  if (length < 0x80) {
    return new Uint8Array([length]);
  }
  const bytes: number[] = [];
  let remaining = length;
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff);
    remaining >>>= 8;
  }
  return new Uint8Array([0x80 | bytes.length, ...bytes]);
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((acc, c) => acc + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/**
 * Wraps a PKCS#1 RSAPrivateKey DER payload in a PKCS#8 PrivateKeyInfo envelope
 * so WebCrypto `crypto.subtle.importKey("pkcs8", ...)` accepts GitHub App PEMs.
 */
export function wrapPkcs1DerToPkcs8(pkcs1Der: Uint8Array): Uint8Array {
  // INTEGER 0 (version)
  const version = new Uint8Array([0x02, 0x01, 0x00]);
  // SEQUENCE { OID rsaEncryption (1.2.840.113549.1.1.1), NULL }
  const algorithmId = new Uint8Array([
    0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00,
  ]);
  // OCTET STRING wrapping pkcs1Der
  const octetHeader = concatBytes(new Uint8Array([0x04]), encodeAsn1Length(pkcs1Der.length));
  const privateKeyOctet = concatBytes(octetHeader, pkcs1Der);

  const inner = concatBytes(version, algorithmId, privateKeyOctet);
  const seqHeader = concatBytes(new Uint8Array([0x30]), encodeAsn1Length(inner.length));
  return concatBytes(seqHeader, inner);
}

/**
 * Mints a GitHub App RS256 JWT purely with WebCrypto (`crypto.subtle`).
 */
export async function mintGitHubAppJwt(options: {
  appId: string;
  privateKeyPem: string;
  nowSeconds?: number;
}): Promise<string> {
  const parsed = pemToDerBytes(options.privateKeyPem);
  const pkcs8Bytes = parsed.kind === "pkcs1" ? wrapPkcs1DerToPkcs8(parsed.der) : parsed.der;
  const keyBuffer = new Uint8Array(pkcs8Bytes.byteLength);
  keyBuffer.set(pkcs8Bytes);

  const cryptoKey = await crypto.subtle.importKey(
    "pkcs8",
    keyBuffer,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );

  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", typ: "JWT" };
  const payload = {
    iat: now - 60,
    exp: now + 540,
    iss: String(options.appId),
  };

  const encoder = new TextEncoder();
  const headerPart = bytesToBase64Url(encoder.encode(JSON.stringify(header)));
  const payloadPart = bytesToBase64Url(encoder.encode(JSON.stringify(payload)));
  const signingInput = encoder.encode(`${headerPart}.${payloadPart}`);

  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", cryptoKey, signingInput);
  const signaturePart = bytesToBase64Url(new Uint8Array(signature));
  return `${headerPart}.${payloadPart}.${signaturePart}`;
}

/**
 * Timing-safe `HMAC-SHA256` GitHub webhook signature verification (`X-Hub-Signature-256`).
 */
export function verifyGitHubWebhookSignature(
  payload: string,
  signatureHeader: string,
  secret: string,
): boolean {
  const cleanSecret = secret.trim();
  const cleanHeader = signatureHeader.trim();
  if (!cleanSecret || !cleanHeader.startsWith("sha256=")) {
    return false;
  }

  const providedHex = cleanHeader.slice("sha256=".length);
  if (!/^[0-9a-f]{64}$/i.test(providedHex)) {
    return false;
  }

  const expectedHex = createHmac("sha256", cleanSecret).update(payload, "utf8").digest("hex");
  const expectedBuf = Buffer.from(expectedHex, "hex");
  const providedBuf = Buffer.from(providedHex, "hex");
  if (expectedBuf.length !== providedBuf.length) {
    return false;
  }
  return timingSafeEqual(expectedBuf, providedBuf);
}

/**
 * Builds the pre-filled GitHub App Manifest JSON for 1-click Setup Wizard creation.
 */
export function buildGitHubAppManifest(input: GitHubAppManifestInput): GitHubAppManifest {
  return {
    name: input.name.trim(),
    url: input.url.trim(),
    description:
      input.description?.trim() ??
      "Dockyard Personal Software Factory — automated previews, gates, and production deployments.",
    hook_attributes: {
      url: input.webhookUrl.trim(),
      active: true,
    },
    redirect_url: input.callbackUrl.trim(),
    public: input.isPublic ?? false,
    default_events: ["push", "pull_request", "check_suite", "check_run"],
    default_permissions: {
      contents: "write",
      metadata: "read",
      pull_requests: "write",
      issues: "write",
      statuses: "write",
      checks: "read",
      administration: "write",
    },
  };
}

function defaultGitRunner(): GitHubGitCommandRunner {
  return {
    async run(args, options) {
      const proc = Bun.spawn(["git", ...args], {
        cwd: options.cwd,
        env: options.env,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { exitCode, stdout, stderr };
    },
  };
}

function encodeBase64Utf8(text: string): string {
  return Buffer.from(text, "utf8").toString("base64");
}

/**
 * Production GitHub App & REST API adapter with WebCrypto RS256 JWT minting,
 * auto-refreshing 1-hour installation tokens, timing-safe webhook verification,
 * and memory-only authenticated git clone/fetch.
 */
export class RealGitHubAdapter implements GitHubAdapter {
  private readonly staticCredentials: GitHubAppCredentials | null;
  private readonly personalAccessToken: string | null;
  private readonly getCredentialsFn?: () => Promise<GitHubAppCredentials | null>;
  private readonly apiBaseUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly gitRunner: GitHubGitCommandRunner;

  private cachedToken: { token: string; expiresAtMs: number; installationId: string } | null = null;

  constructor(options: RealGitHubAdapterOptions = {}) {
    this.staticCredentials =
      options.appId && options.privateKeyPem
        ? {
            appId: options.appId,
            privateKeyPem: options.privateKeyPem,
            installationId: options.installationId,
          }
        : null;
    this.personalAccessToken = options.personalAccessToken?.trim() || null;
    this.getCredentialsFn = options.getCredentials;
    this.apiBaseUrl = (options.apiBaseUrl ?? "https://api.github.com").replace(/\/+$/, "");
    this.fetchFn = options.fetchFn ?? fetch;
    this.clock = options.clock ?? createSystemClock();
    this.logger = options.logger ?? createNoopLogger();
    this.gitRunner = options.gitRunner ?? defaultGitRunner();
  }

  buildAppManifest(input: GitHubAppManifestInput): GitHubAppManifest {
    return buildGitHubAppManifest(input);
  }

  async exchangeManifestCode(code: string): Promise<GitHubManifestConversionResult> {
    const cleanCode = code.trim();
    if (!cleanCode) {
      throw new Error("GitHub manifest exchange code must not be empty");
    }

    const res = await this.fetchFn(
      `${this.apiBaseUrl}/app-manifests/${encodeURIComponent(cleanCode)}/conversions`,
      {
        method: "POST",
        headers: {
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "Dockyard-Control-Plane",
        },
      },
    );

    const text = await res.text();
    if (!res.ok) {
      throw new GitHubApiError(
        `GitHub manifest conversion failed (${res.status})`,
        res.status,
        text,
      );
    }

    const data = JSON.parse(text) as {
      id: number;
      slug: string;
      name: string;
      client_id: string;
      client_secret: string;
      pem: string;
      webhook_secret: string;
      html_url: string;
    };

    return {
      id: data.id,
      slug: data.slug,
      name: data.name,
      clientId: data.client_id,
      clientSecret: data.client_secret,
      pem: data.pem,
      webhookSecret: data.webhook_secret,
      htmlUrl: data.html_url,
    };
  }

  private async resolveCredentials(): Promise<GitHubAppCredentials | null> {
    if (this.getCredentialsFn) {
      return this.getCredentialsFn();
    }
    return this.staticCredentials;
  }

  async mintAppJwt(): Promise<string> {
    const creds = await this.resolveCredentials();
    if (!creds) {
      throw new Error("GitHub App credentials are not configured");
    }
    return mintGitHubAppJwt({
      appId: creds.appId,
      privateKeyPem: creds.privateKeyPem,
      nowSeconds: this.clock.nowSeconds(),
    });
  }

  async listInstallations(): Promise<Array<{ id: number; accountLogin: string }>> {
    const appJwt = await this.mintAppJwt();
    const data = await this.requestJson<Array<{ id: number; account?: { login?: string } }>>(
      "/app/installations",
      { authHeader: `Bearer ${appJwt}` },
    );
    return data.map((inst) => ({
      id: inst.id,
      accountLogin: inst.account?.login ?? "",
    }));
  }

  /**
   * Returns a cached GitHub App installation access token (or PAT fallback),
   * refreshing automatically when less than 5 minutes remain before expiry.
   */
  async getInstallationToken(forceRefresh = false): Promise<string> {
    if (this.personalAccessToken) {
      return this.personalAccessToken;
    }

    const creds = await this.resolveCredentials();
    if (!creds) {
      throw new Error("GitHub App credentials are not configured");
    }

    let installationId = creds.installationId ? String(creds.installationId) : "";
    if (!installationId) {
      const installations = await this.listInstallations();
      const first = installations[0];
      if (!first) {
        throw new Error("GitHub App has no active installations");
      }
      installationId = String(first.id);
    }

    const nowMs = this.clock.now().getTime();
    const refreshBufferMs = 5 * 60 * 1000;
    if (
      !forceRefresh &&
      this.cachedToken &&
      this.cachedToken.installationId === installationId &&
      this.cachedToken.expiresAtMs - nowMs > refreshBufferMs
    ) {
      return this.cachedToken.token;
    }

    const appJwt = await this.mintAppJwt();
    const res = await this.requestJson<{ token: string; expires_at: string }>(
      `/app/installations/${encodeURIComponent(installationId)}/access_tokens`,
      {
        method: "POST",
        authHeader: `Bearer ${appJwt}`,
      },
    );

    const parsedExpiry = Date.parse(res.expires_at);
    const expiresAtMs = Number.isNaN(parsedExpiry) ? nowMs + 55 * 60 * 1000 : parsedExpiry;
    this.cachedToken = {
      token: res.token,
      expiresAtMs,
      installationId,
    };
    return res.token;
  }

  private async requestJson<T>(
    path: string,
    opts: {
      method?: string;
      body?: unknown;
      authHeader?: string;
      allow404?: boolean;
    } = {},
  ): Promise<T> {
    const authHeader = opts.authHeader ?? `Bearer ${await this.getInstallationToken()}`;
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "Dockyard-Control-Plane",
      Authorization: authHeader,
    };
    let serializedBody: string | undefined;
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
      serializedBody = JSON.stringify(opts.body);
    }

    const res = await this.fetchFn(`${this.apiBaseUrl}${path}`, {
      method: opts.method ?? "GET",
      headers,
      body: serializedBody,
    });

    if (opts.allow404 && res.status === 404) {
      return null as T;
    }

    const text = await res.text();
    if (!res.ok) {
      throw new GitHubApiError(
        `GitHub API ${opts.method ?? "GET"} ${path} failed (${res.status})`,
        res.status,
        text,
      );
    }

    if (!text.trim()) {
      return {} as T;
    }
    return JSON.parse(text) as T;
  }

  async getRepo(owner: string, repo: string): Promise<GitHubRepoInfo> {
    const data = await this.requestJson<{
      name: string;
      owner: { login: string };
      default_branch: string;
      private: boolean;
      clone_url: string;
    }>(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`);

    return {
      owner: data.owner.login,
      name: data.name,
      defaultBranch: data.default_branch,
      private: data.private,
      cloneUrl: data.clone_url,
    };
  }

  async listRepos(): Promise<GitHubRepoInfo[]> {
    const creds = await this.resolveCredentials();
    if (creds && !this.personalAccessToken) {
      const data = await this.requestJson<{
        repositories: Array<{
          name: string;
          owner: { login: string };
          default_branch: string;
          private: boolean;
          clone_url: string;
        }>;
      }>("/installation/repositories?per_page=100");
      return data.repositories.map((r) => ({
        owner: r.owner.login,
        name: r.name,
        defaultBranch: r.default_branch,
        private: r.private,
        cloneUrl: r.clone_url,
      }));
    }

    const data = await this.requestJson<
      Array<{
        name: string;
        owner: { login: string };
        default_branch: string;
        private: boolean;
        clone_url: string;
      }>
    >("/user/repos?per_page=100&sort=updated");
    return data.map((r) => ({
      owner: r.owner.login,
      name: r.name,
      defaultBranch: r.default_branch,
      private: r.private,
      cloneUrl: r.clone_url,
    }));
  }

  async createRepo(options: {
    name: string;
    description?: string;
    isPrivate?: boolean;
    org?: string;
    autoInit?: boolean;
  }): Promise<GitHubRepoInfo> {
    const path = options.org ? `/orgs/${encodeURIComponent(options.org)}/repos` : "/user/repos";
    const data = await this.requestJson<{
      name: string;
      owner: { login: string };
      default_branch: string;
      private: boolean;
      clone_url: string;
    }>(path, {
      method: "POST",
      body: {
        name: options.name,
        description: options.description ?? "",
        private: options.isPrivate ?? true,
        auto_init: options.autoInit ?? true,
      },
    });
    return {
      owner: data.owner.login,
      name: data.name,
      defaultBranch: data.default_branch ?? "main",
      private: data.private,
      cloneUrl: data.clone_url,
    };
  }

  async commitFile(options: {
    owner: string;
    repo: string;
    path: string;
    content: string;
    message: string;
    branch?: string;
    sha?: string;
  }): Promise<{ commitSha: string; contentSha: string }> {
    const cleanPath = options.path.replace(/^\/+/, "");
    const data = await this.requestJson<{
      commit?: { sha?: string };
      content?: { sha?: string };
    }>(
      `/repos/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.repo)}/contents/${cleanPath}`,
      {
        method: "PUT",
        body: {
          message: options.message,
          content: encodeBase64Utf8(options.content),
          ...(options.branch ? { branch: options.branch } : {}),
          ...(options.sha ? { sha: options.sha } : {}),
        },
      },
    );
    return {
      commitSha: data.commit?.sha ?? "",
      contentSha: data.content?.sha ?? "",
    };
  }

  async getFileContent(
    owner: string,
    repo: string,
    path: string,
    ref: string,
  ): Promise<string | null> {
    const cleanPath = path.replace(/^\/+/, "");
    const data = await this.requestJson<{ content?: string; encoding?: string } | null>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${cleanPath}?ref=${encodeURIComponent(ref)}`,
      { allow404: true },
    );
    if (!data?.content) {
      return null;
    }
    if (data.encoding === "base64") {
      return Buffer.from(data.content.replace(/\s+/g, ""), "base64").toString("utf8");
    }
    return data.content;
  }

  async getCommit(owner: string, repo: string, ref: string): Promise<GitHubCommitInfo> {
    const data = await this.requestJson<{
      sha: string;
      html_url: string;
      commit: {
        message: string;
        author?: { name?: string; email?: string; date?: string };
      };
    }>(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(ref)}`,
    );
    return {
      sha: data.sha,
      message: data.commit.message,
      authorName: data.commit.author?.name ?? "",
      authorEmail: data.commit.author?.email ?? "",
      date: data.commit.author?.date ?? "",
      htmlUrl: data.html_url,
    };
  }

  async listPullRequests(
    owner: string,
    repo: string,
    opts: { state?: "open" | "closed" | "all"; head?: string; base?: string } = {},
  ): Promise<GitHubPullRequestInfo[]> {
    const qs = new URLSearchParams({ state: opts.state ?? "open", per_page: "50" });
    if (opts.head) {
      qs.set("head", opts.head);
    }
    if (opts.base) {
      qs.set("base", opts.base);
    }
    const items = await this.requestJson<
      Array<{
        number: number;
        title: string;
        body: string | null;
        state: string;
        draft?: boolean;
        html_url: string;
        head: { ref: string; sha: string };
        base: { ref: string };
        merged_at: string | null;
        merge_commit_sha: string | null;
        user?: { login?: string };
        merged_by?: { login?: string } | null;
      }>
    >(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls?${qs.toString()}`);

    return items.map((pr) => ({
      number: pr.number,
      title: pr.title,
      body: pr.body ?? "",
      state: pr.state,
      draft: Boolean(pr.draft),
      htmlUrl: pr.html_url,
      headRef: pr.head.ref,
      headSha: pr.head.sha,
      baseRef: pr.base.ref,
      merged: Boolean(pr.merged_at),
      mergedAt: pr.merged_at,
      mergeCommitSha: pr.merge_commit_sha,
      author: pr.user?.login ?? "",
      mergedBy: pr.merged_by?.login ?? null,
    }));
  }

  async createPullRequest(options: {
    owner: string;
    repo: string;
    title: string;
    head: string;
    base: string;
    body?: string;
    draft?: boolean;
  }): Promise<GitHubPullRequestInfo> {
    const pr = await this.requestJson<{
      number: number;
      title: string;
      body: string | null;
      state: string;
      draft?: boolean;
      html_url: string;
      head: { ref: string; sha: string };
      base: { ref: string };
      merged_at: string | null;
      merge_commit_sha: string | null;
      user?: { login?: string };
      merged_by?: { login?: string } | null;
    }>(`/repos/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.repo)}/pulls`, {
      method: "POST",
      body: {
        title: options.title,
        head: options.head,
        base: options.base,
        body: options.body ?? "",
        draft: options.draft ?? false,
      },
    });
    return {
      number: pr.number,
      title: pr.title,
      body: pr.body ?? "",
      state: pr.state,
      draft: Boolean(pr.draft),
      htmlUrl: pr.html_url,
      headRef: pr.head.ref,
      headSha: pr.head.sha,
      baseRef: pr.base.ref,
      merged: Boolean(pr.merged_at),
      mergedAt: pr.merged_at,
      mergeCommitSha: pr.merge_commit_sha,
      author: pr.user?.login ?? "",
      mergedBy: pr.merged_by?.login ?? null,
    };
  }

  async mergePullRequest(options: {
    owner: string;
    repo: string;
    pullNumber: number;
    mergeMethod?: "squash" | "merge" | "rebase";
    commitTitle?: string;
    sha?: string;
  }): Promise<{ merged: boolean; sha: string; message: string }> {
    const res = await this.requestJson<{ merged: boolean; sha: string; message: string }>(
      `/repos/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.repo)}/pulls/${options.pullNumber}/merge`,
      {
        method: "PUT",
        body: {
          merge_method: options.mergeMethod ?? "squash",
          ...(options.commitTitle ? { commit_title: options.commitTitle } : {}),
          ...(options.sha ? { sha: options.sha } : {}),
        },
      },
    );
    return res;
  }

  async createCommitStatus(options: {
    owner: string;
    repo: string;
    sha: string;
    state: "error" | "failure" | "pending" | "success";
    context: string;
    description: string;
    targetUrl?: string;
  }): Promise<void> {
    await this.requestJson(
      `/repos/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.repo)}/statuses/${encodeURIComponent(options.sha)}`,
      {
        method: "POST",
        body: {
          state: options.state,
          context: options.context,
          description: options.description.slice(0, 140),
          ...(options.targetUrl ? { target_url: options.targetUrl } : {}),
        },
      },
    );
  }

  async checkCommitCiStatus(
    owner: string,
    repo: string,
    ref: string,
  ): Promise<{ passed: boolean; state: string }> {
    const [combined, checkRuns] = await Promise.all([
      this.requestJson<{
        state?: string;
        statuses?: Array<{ state: string; context: string }>;
      }>(
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(ref)}/status`,
      ).catch(() => ({ state: "pending", statuses: [] })),
      this.requestJson<{
        total_count?: number;
        check_runs?: Array<{ status: string; conclusion: string | null; name: string }>;
      }>(
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(ref)}/check-runs`,
      ).catch(() => ({ total_count: 0, check_runs: [] })),
    ]);

    const statuses = combined.statuses ?? [];
    const runs = checkRuns.check_runs ?? [];

    const hasFailedStatus = statuses.some((s) => s.state === "failure" || s.state === "error");
    const hasPendingStatus = statuses.some((s) => s.state === "pending");

    const failedConclusions = new Set(["failure", "timed_out", "cancelled", "action_required"]);
    const hasFailedCheck = runs.some(
      (r) =>
        r.status === "completed" && r.conclusion !== null && failedConclusions.has(r.conclusion),
    );
    const hasPendingCheck = runs.some((r) => r.status !== "completed");

    if (hasFailedStatus || hasFailedCheck) {
      return { passed: false, state: "failure" };
    }
    if (hasPendingStatus || hasPendingCheck) {
      return { passed: false, state: "pending" };
    }
    return { passed: true, state: "success" };
  }

  async verifyPrMerge(
    owner: string,
    repo: string,
    commitSha: string,
  ): Promise<GitHubPrMergeVerification> {
    const pulls = await this.requestJson<
      Array<{
        number: number;
        merged_at: string | null;
        merge_commit_sha: string | null;
        head?: { sha?: string };
        merged_by?: { login?: string } | null;
        user?: { login?: string };
      }>
    >(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(commitSha)}/pulls`,
    );

    const mergedPr = pulls.find((pr) => Boolean(pr.merged_at));
    if (!mergedPr) {
      return {
        verified: false,
        prNumber: null,
        mergedBy: null,
        ciChecksPassed: false,
      };
    }

    const ciRef = mergedPr.head?.sha ?? commitSha;
    const ci = await this.checkCommitCiStatus(owner, repo, ciRef);

    return {
      verified: true,
      prNumber: mergedPr.number,
      mergedBy: mergedPr.merged_by?.login ?? mergedPr.user?.login ?? null,
      ciChecksPassed: ci.passed,
    };
  }

  async createIssue(options: {
    owner: string;
    repo: string;
    title: string;
    body: string;
    labels?: string[];
  }): Promise<{ number: number; url: string }> {
    const data = await this.requestJson<{ number: number; html_url: string }>(
      `/repos/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.repo)}/issues`,
      {
        method: "POST",
        body: {
          title: options.title,
          body: options.body,
          ...(options.labels && options.labels.length > 0 ? { labels: options.labels } : {}),
        },
      },
    );
    return { number: data.number, url: data.html_url };
  }

  async commentOnIssue(options: {
    owner: string;
    repo: string;
    issueNumber: number;
    body: string;
  }): Promise<{ id: number; url: string }> {
    const data = await this.requestJson<{ id: number; html_url: string }>(
      `/repos/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.repo)}/issues/${options.issueNumber}/comments`,
      {
        method: "POST",
        body: { body: options.body },
      },
    );
    return { id: data.id, url: data.html_url };
  }

  async closeIssue(options: {
    owner: string;
    repo: string;
    issueNumber: number;
    comment?: string;
  }): Promise<void> {
    if (options.comment?.trim()) {
      await this.commentOnIssue({
        owner: options.owner,
        repo: options.repo,
        issueNumber: options.issueNumber,
        body: options.comment.trim(),
      });
    }
    await this.requestJson(
      `/repos/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.repo)}/issues/${options.issueNumber}`,
      {
        method: "PATCH",
        body: { state: "closed" },
      },
    );
  }

  async listIssues(
    owner: string,
    repo: string,
    opts: { state?: "open" | "closed" | "all"; labels?: string[] } = {},
  ): Promise<GitHubIssueInfo[]> {
    const qs = new URLSearchParams({ state: opts.state ?? "open", per_page: "50" });
    if (opts.labels && opts.labels.length > 0) {
      qs.set("labels", opts.labels.join(","));
    }
    const items = await this.requestJson<
      Array<{
        number: number;
        title: string;
        body: string | null;
        state: string;
        html_url: string;
        pull_request?: unknown;
        labels?: Array<{ name?: string } | string>;
        user?: { login?: string };
        created_at: string;
        updated_at: string;
      }>
    >(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues?${qs.toString()}`);

    return items
      .filter((item) => !item.pull_request)
      .map((item) => ({
        number: item.number,
        title: item.title,
        body: item.body ?? "",
        state: item.state,
        htmlUrl: item.html_url,
        labels: (item.labels ?? [])
          .map((l) => (typeof l === "string" ? l : (l.name ?? "")))
          .filter(Boolean),
        author: item.user?.login ?? "",
        createdAt: item.created_at,
        updatedAt: item.updated_at,
      }));
  }

  /**
   * Attempts to configure GitHub branch protection on `branch`.
   * Gracefully ignores 403/404 (e.g. GitHub Free private repos without rulesets)
   * because Dockyard's deploy engine strictly enforces protected-`main` anyway.
   */
  async ensureBranchProtection(owner: string, repo: string, branch: string): Promise<void> {
    try {
      await this.requestJson(
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branches/${encodeURIComponent(branch)}/protection`,
        {
          method: "PUT",
          body: {
            required_status_checks: null,
            enforce_admins: false,
            required_pull_request_reviews: {
              required_approving_review_count: 0,
            },
            restrictions: null,
          },
        },
      );
    } catch (error) {
      if (error instanceof GitHubApiError && (error.status === 403 || error.status === 404)) {
        this.logger.warn(
          "GitHub branch protection unavailable on this plan/repo; relying on Dockyard engine protected-main enforcement",
          { owner, repo, branch, status: error.status },
        );
        return;
      }
      throw error;
    }
  }

  async verifyWebhookSignature(
    payload: string,
    signatureHeader: string,
    secret: string,
  ): Promise<boolean> {
    return verifyGitHubWebhookSignature(payload, signatureHeader, secret);
  }

  /**
   * Initializes a clean temporary Git repository from `sourceDir`, commits all
   * scaffolded files as `Dockyard <dockyard@users.noreply.github.com>`, pushes
   * directly to `refs/heads/<branch>` using an in-memory `GIT_CONFIG_*` HTTP
   * Authorization header, and deletes the temporary staging copy immediately.
   * NEVER writes GitHub tokens to `.git/config`, disk, CLI arguments, or logs.
   */
  async pushDirectoryToRepo(options: {
    owner: string;
    repo: string;
    branch: string;
    sourceDir: string;
    commitMessage?: string;
  }): Promise<{ commitSha: string }> {
    const token = await this.getInstallationToken();
    const basicAuth = encodeBase64Utf8(`x-access-token:${token}`);
    const cleanUrl = `https://github.com/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.repo)}.git`;
    const branch = options.branch.trim() || "main";
    const commitMessage = options.commitMessage?.trim() || "init: scaffold Dockyard starter";

    const gitEnv: Record<string, string | undefined> = {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "Dockyard",
      GIT_AUTHOR_EMAIL: "dockyard@users.noreply.github.com",
      GIT_COMMITTER_NAME: "Dockyard",
      GIT_COMMITTER_EMAIL: "dockyard@users.noreply.github.com",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basicAuth}`,
    };

    const tempRepoDir = mkdtempSync(join(tmpdir(), "dockyard-git-push-"));
    try {
      cpSync(options.sourceDir, tempRepoDir, {
        recursive: true,
        force: true,
        filter: (src) =>
          src !== join(options.sourceDir, ".git") && !src.includes(`${sep}.git${sep}`),
      });

      const initRes = await this.gitRunner.run(["init", "-b", branch], {
        cwd: tempRepoDir,
        env: gitEnv,
      });
      if (initRes.exitCode !== 0) {
        throw new Error(
          `git init failed for ${options.owner}/${options.repo} (exit ${initRes.exitCode})`,
        );
      }

      const addRes = await this.gitRunner.run(["add", "-A"], {
        cwd: tempRepoDir,
        env: gitEnv,
      });
      if (addRes.exitCode !== 0) {
        throw new Error(
          `git add failed for ${options.owner}/${options.repo} (exit ${addRes.exitCode})`,
        );
      }

      const commitRes = await this.gitRunner.run(["commit", "-m", commitMessage], {
        cwd: tempRepoDir,
        env: gitEnv,
      });
      if (commitRes.exitCode !== 0) {
        throw new Error(
          `git commit failed for ${options.owner}/${options.repo} (exit ${commitRes.exitCode})`,
        );
      }

      const revRes = await this.gitRunner.run(["rev-parse", "HEAD"], {
        cwd: tempRepoDir,
        env: gitEnv,
      });
      if (revRes.exitCode !== 0) {
        throw new Error(
          `git rev-parse HEAD failed for ${options.owner}/${options.repo} (exit ${revRes.exitCode})`,
        );
      }
      const commitSha = revRes.stdout.trim();
      if (!commitSha) {
        throw new Error(
          `git rev-parse HEAD returned empty SHA for ${options.owner}/${options.repo}`,
        );
      }

      const pushRes = await this.gitRunner.run(["push", cleanUrl, `HEAD:refs/heads/${branch}`], {
        cwd: tempRepoDir,
        env: gitEnv,
      });
      if (pushRes.exitCode !== 0) {
        throw new Error(
          `git push failed for ${options.owner}/${options.repo} (exit ${pushRes.exitCode})`,
        );
      }

      return { commitSha };
    } finally {
      rmSync(tempRepoDir, { recursive: true, force: true });
    }
  }

  /**
   * Safely clones or fetches a repository into `targetDir` using an in-memory
   * `GIT_CONFIG_*` HTTP Authorization header.
   * NEVER writes access tokens to `.git/config`, disk, or CLI arguments.
   */
  async cloneOrFetchRepo(options: {
    owner: string;
    repo: string;
    targetDir: string;
    ref?: string;
    commitSha?: string;
    depth?: number;
  }): Promise<{ commitSha: string; dir: string }> {
    const token = await this.getInstallationToken();
    const basicAuth = encodeBase64Utf8(`x-access-token:${token}`);
    const cleanUrl = `https://github.com/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.repo)}.git`;

    const gitEnv: Record<string, string | undefined> = {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basicAuth}`,
    };

    const checkoutRef = options.commitSha ?? options.ref ?? "HEAD";

    if (!existsSync(`${options.targetDir}/.git`)) {
      mkdirSync(options.targetDir, { recursive: true });
      const cloneArgs = ["clone", "--no-checkout"];
      if (options.depth && !options.commitSha) {
        cloneArgs.push("--depth", String(options.depth));
      }
      if (options.ref) {
        cloneArgs.push("--branch", options.ref);
      }
      cloneArgs.push(cleanUrl, options.targetDir);

      const cloneRes = await this.gitRunner.run(cloneArgs, { env: gitEnv });
      if (cloneRes.exitCode !== 0) {
        throw new Error(
          `git clone failed for ${options.owner}/${options.repo} (exit ${cloneRes.exitCode})`,
        );
      }
    } else {
      const fetchArgs = ["fetch", "--prune", "origin"];
      if (options.ref) {
        fetchArgs.push(options.ref);
      }
      const fetchRes = await this.gitRunner.run(fetchArgs, {
        cwd: options.targetDir,
        env: gitEnv,
      });
      if (fetchRes.exitCode !== 0) {
        throw new Error(
          `git fetch failed for ${options.owner}/${options.repo} (exit ${fetchRes.exitCode})`,
        );
      }
    }

    const checkoutRes = await this.gitRunner.run(["checkout", "--force", checkoutRef], {
      cwd: options.targetDir,
      env: gitEnv,
    });
    if (checkoutRes.exitCode !== 0) {
      throw new Error(
        `git checkout "${checkoutRef}" failed for ${options.owner}/${options.repo} (exit ${checkoutRes.exitCode})`,
      );
    }

    const revRes = await this.gitRunner.run(["rev-parse", "HEAD"], {
      cwd: options.targetDir,
      env: gitEnv,
    });

    return {
      commitSha: revRes.stdout.trim() || options.commitSha || "",
      dir: options.targetDir,
    };
  }
}
