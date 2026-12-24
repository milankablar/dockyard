import { describe, expect, it } from "bun:test";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgeVault,
  apps,
  buildCloudflareDesiredState,
  diffCloudflareState,
  openDatabase,
} from "@dockyard/core";
import {
  CLOUDFLARE_TUNNEL_TOKEN_VAULT_KEY,
  CloudflaredManager,
  DeployEngine,
  GitHubSyncEngine,
  mintGitHubAppJwt,
  parseQuickTunnelUrl,
  RealCloudflareAdapter,
  RealGitHubAdapter,
  ResticBackupAdapter,
  verifyGitHubWebhookSignature,
  WebhookAlertAdapter,
} from "../src/index.ts";
import { FakeCaddyAdapter, FakeClock, FakeDockerAdapter } from "./fakes.ts";

function generateTestPemKeys() {
  const pair = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const pkcs1Pair = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
  });
  return {
    pkcs8Pem: String(pair.privateKey),
    pkcs1Pem: String(pkcs1Pair.privateKey),
  };
}

describe("RealGitHubAdapter & GitHubSyncEngine", () => {
  it("mints RS256 GitHub App JWTs for both PKCS#8 and PKCS#1 PEMs, caches installation tokens, and verifies HMAC webhooks", async () => {
    const { pkcs8Pem, pkcs1Pem } = generateTestPemKeys();
    const clock = new FakeClock("2026-12-23T12:00:00.000Z");

    const jwtPkcs8 = await mintGitHubAppJwt({
      appId: "12345",
      privateKeyPem: pkcs8Pem,
      nowSeconds: clock.nowSeconds(),
    });
    const jwtPkcs1 = await mintGitHubAppJwt({
      appId: "12345",
      privateKeyPem: pkcs1Pem,
      nowSeconds: clock.nowSeconds(),
    });
    expect(jwtPkcs8.split(".")).toHaveLength(3);
    expect(jwtPkcs1.split(".")).toHaveLength(3);

    let tokenMints = 0;
    const fakeFetch = (async (url: string | URL) => {
      const urlStr = String(url);
      if (urlStr.endsWith("/app/installations/99/access_tokens")) {
        tokenMints += 1;
        return new Response(
          JSON.stringify({
            token: `inst_token_${tokenMints}`,
            expires_at: new Date(clock.now().getTime() + 60 * 60 * 1000).toISOString(),
          }),
          { status: 201 },
        );
      }
      if (urlStr.endsWith("/repos/milan/private-app/branches/main/protection")) {
        // GitHub Free private repo 403 must be handled gracefully
        return new Response(JSON.stringify({ message: "Upgrade to GitHub Pro" }), { status: 403 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof fetch;

    const gitCalls: Array<{ args: string[]; env: Record<string, string | undefined> }> = [];
    const github = new RealGitHubAdapter({
      appId: "12345",
      privateKeyPem: pkcs1Pem,
      installationId: 99,
      fetchFn: fakeFetch,
      clock,
      gitRunner: {
        async run(args, opts) {
          gitCalls.push({ args, env: opts.env });
          return { exitCode: 0, stdout: "abcdef1234567890\n", stderr: "" };
        },
      },
    });

    // Cached 1-hour installation token
    const t1 = await github.getInstallationToken();
    const t2 = await github.getInstallationToken();
    expect(t1).toBe("inst_token_1");
    expect(t2).toBe("inst_token_1");
    expect(tokenMints).toBe(1);

    // Advance clock to <5m remaining -> refreshes automatically
    clock.advanceMs(56 * 60 * 1000);
    const t3 = await github.getInstallationToken();
    expect(t3).toBe("inst_token_2");
    expect(tokenMints).toBe(2);

    // Branch protection 403 on GitHub Free private repo does not throw
    await expect(
      github.ensureBranchProtection("milan", "private-app", "main"),
    ).resolves.toBeUndefined();

    // Safe git clone never puts token in CLI args or URL
    const tmpDir = mkdtempSync(join(tmpdir(), "dockyard-git-test-"));
    try {
      await github.cloneOrFetchRepo({
        owner: "milan",
        repo: "private-app",
        targetDir: join(tmpDir, "repo"),
        ref: "main",
      });
      const cloneCall = gitCalls[0];
      expect(cloneCall).toBeDefined();
      expect(cloneCall?.args.join(" ")).not.toContain("inst_token_2");
      expect(cloneCall?.args.join(" ")).toContain("https://github.com/milan/private-app.git");
      expect(cloneCall?.env.GIT_CONFIG_COUNT).toBe("1");
      expect(cloneCall?.env.GIT_CONFIG_KEY_0).toBe("http.https://github.com/.extraheader");
      expect(cloneCall?.env.GIT_CONFIG_VALUE_0).toContain("AUTHORIZATION: basic ");

      // pushDirectoryToRepo initializes a clean temporary repo, never embeds token in CLI args,
      // sets Dockyard author env, pushes HEAD:refs/heads/<branch>, and cleans up temp copy.
      const starterDir = join(tmpDir, "starter-src");
      mkdirSync(join(starterDir, ".github", "workflows"), { recursive: true });
      writeFileSync(join(starterDir, "app.yaml"), "schema: 1\nname: demo\n", "utf8");
      writeFileSync(join(starterDir, ".github", "workflows", "ci.yml"), "name: CI\n", "utf8");

      const pushStartIdx = gitCalls.length;
      const pushed = await github.pushDirectoryToRepo({
        owner: "milan",
        repo: "private-app",
        branch: "main",
        sourceDir: starterDir,
        commitMessage: "init: scaffold Dockyard starter",
      });
      expect(pushed.commitSha).toBe("abcdef1234567890");
      const pushCalls = gitCalls.slice(pushStartIdx);
      expect(pushCalls.map((c) => c.args[0])).toEqual([
        "init",
        "add",
        "commit",
        "rev-parse",
        "push",
      ]);
      const pushCmd = pushCalls[4];
      expect(pushCmd?.args).toEqual([
        "push",
        "https://github.com/milan/private-app.git",
        "HEAD:refs/heads/main",
      ]);
      expect(pushCmd?.args.join(" ")).not.toContain("inst_token_2");
      expect(pushCmd?.env.GIT_AUTHOR_NAME).toBe("Dockyard");
      expect(pushCmd?.env.GIT_AUTHOR_EMAIL).toBe("dockyard@users.noreply.github.com");
      expect(pushCmd?.env.GIT_CONFIG_KEY_0).toBe("http.https://github.com/.extraheader");
      expect(pushCmd?.env.GIT_CONFIG_VALUE_0).toContain("AUTHORIZATION: basic ");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }

    // Timing-safe HMAC-SHA256 webhook verification (valid & tampered)
    const secret = "whsec_unit_test_secret";
    const payload = JSON.stringify({ ref: "refs/heads/main" });
    const sig = `sha256=${createHmac("sha256", secret).update(payload).digest("hex")}`;
    expect(verifyGitHubWebhookSignature(payload, sig, secret)).toBe(true);
    expect(verifyGitHubWebhookSignature(`${payload} `, sig, secret)).toBe(false);
    expect(verifyGitHubWebhookSignature(payload, "sha256=deadbeef", secret)).toBe(false);
  });

  it("enforces protected-main on direct push, supports Maker draft->publish, and Pro PR previews->prod", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "dockyard-ghsync-"));
    try {
      const dbHandle = openDatabase(join(tempRoot, "factory.db"));
      const vault = new AgeVault({
        vaultPath: join(tempRoot, "secrets.enc"),
        masterKeyPath: join(tempRoot, "keys", "master.key"),
      });
      await vault.ensureInitialized();

      const docker = new FakeDockerAdapter();
      const caddy = new FakeCaddyAdapter();
      const clock = new FakeClock("2026-12-23T12:00:00.000Z");

      const engine = new DeployEngine({
        db: dbHandle.db,
        vault,
        docker,
        caddy,
        clock,
        config: {
          mode: "local",
          domain: "example.test",
          dataDir: join(tempRoot, "data"),
          dataMountMode: "bind",
          healthcheckFetcher: async () => new Response("ok", { status: 200 }),
        },
      });

      const appDir = join(tempRoot, "workspace");
      mkdirSync(appDir, { recursive: true });
      writeFileSync(
        join(appDir, "app.yaml"),
        `schema: 1
name: makerapp
runtime:
  port: 3000
  healthcheck: /healthz
  db: none
  memory: 256m
access:
  default: private
`,
      );

      const now = clock.nowIso();
      await dbHandle.db.insert(apps).values([
        {
          id: "app_maker",
          slug: "makerapp",
          repoOwner: "milan",
          repoName: "makerapp",
          defaultBranch: "main",
          visibility: "private",
          workflowMode: "maker",
          status: "pending",
          approvedExposureJson: JSON.stringify({
            default: "private",
            public_paths: [],
            protected_paths: [],
          }),
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "app_pro",
          slug: "proapp",
          repoOwner: "milan",
          repoName: "proapp",
          defaultBranch: "main",
          visibility: "private",
          workflowMode: "pro",
          status: "pending",
          approvedExposureJson: JSON.stringify({
            default: "private",
            public_paths: [],
            protected_paths: [],
          }),
          createdAt: now,
          updatedAt: now,
        },
      ]);

      const postedStatuses: Array<{ context: string; state: string; sha: string }> = [];
      const mergedPrs = new Set<string>(["prhead2222"]);

      const fakeFetch = (async (url: string | URL, init?: RequestInit) => {
        const u = String(url);
        const method = (init?.method ?? "GET").toUpperCase();
        if (u.includes("/statuses/") && method === "POST") {
          const sha = u.split("/statuses/")[1] ?? "";
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            context: string;
            state: string;
          };
          postedStatuses.push({ context: body.context, state: body.state, sha });
          return new Response(JSON.stringify({ id: 1 }), { status: 201 });
        }
        if (u.includes("/commits/directpush11/pulls")) {
          return new Response(JSON.stringify([]), { status: 200 });
        }
        if (u.includes("/commits/prhead2222/pulls")) {
          return new Response(
            JSON.stringify([
              {
                number: 7,
                merged_at: now,
                merge_commit_sha: "prhead2222",
                head: { sha: "prhead2222" },
                merged_by: { login: "milan" },
              },
            ]),
            { status: 200 },
          );
        }
        if (u.includes("/commits/") && u.endsWith("/status")) {
          return new Response(JSON.stringify({ state: "success", statuses: [] }), { status: 200 });
        }
        if (u.includes("/commits/") && u.endsWith("/check-runs")) {
          return new Response(JSON.stringify({ total_count: 0, check_runs: [] }), { status: 200 });
        }
        if (u.endsWith("/commits/draft")) {
          return new Response(
            JSON.stringify({
              sha: "draftsha9999",
              html_url: "https://github.com/milan/makerapp/commit/draftsha9999",
              commit: { message: "draft work" },
            }),
            { status: 200 },
          );
        }
        if (u.includes("/pulls?") && method === "GET") {
          return new Response(JSON.stringify([]), { status: 200 });
        }
        if (u.endsWith("/pulls") && method === "POST") {
          return new Response(
            JSON.stringify({
              number: 42,
              title: "Publish makerapp",
              body: "",
              state: "open",
              html_url: "https://github.com/milan/makerapp/pull/42",
              head: { ref: "draft", sha: "draftsha9999" },
              base: { ref: "main" },
              merged_at: null,
              merge_commit_sha: null,
            }),
            { status: 201 },
          );
        }
        if (u.endsWith("/pulls/42/merge") && method === "PUT") {
          mergedPrs.add("draftsha9999");
          return new Response(
            JSON.stringify({ merged: true, sha: "draftsha9999", message: "Merged" }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({}), { status: 200 });
      }) as typeof fetch;

      const github = new RealGitHubAdapter({
        personalAccessToken: "pat_sync_test",
        fetchFn: fakeFetch,
        clock,
      });

      const sync = new GitHubSyncEngine({
        db: dbHandle.db,
        github,
        deployEngine: engine,
        domain: "example.test",
        workspacesDir: join(tempRoot, "workspaces"),
        clock,
        workspaceResolver: {
          async prepareCheckout({ commitSha }) {
            return { contextDir: appDir, commitSha };
          },
        },
        fastGateRunner: {
          async runSecretScan() {
            return { passed: true };
          },
        },
      });

      // 1. Direct unverified push to main -> REFUSED with UNVERIFIED_MAIN_PUSH
      const blocked = await sync.handleWebhookEvent("push", {
        ref: "refs/heads/main",
        after: "directpush11",
        repository: { name: "makerapp", owner: { login: "milan" } },
      });
      expect(blocked.action).toBe("blocked");
      expect(blocked.reason).toBe("UNVERIFIED_MAIN_PUSH");
      const failedDeps = await dbHandle.db.query.deployments.findMany();
      expect(failedDeps.some((d) => d.errorCode === "UNVERIFIED_MAIN_PUSH")).toBe(true);
      const audits = await dbHandle.db.query.auditEvents.findMany();
      expect(audits.some((a) => a.action === "deploy.blocked.unverified_main_push")).toBe(true);
      expect(
        postedStatuses.some(
          (s) => s.context === "dockyard/gate" && s.state === "failure" && s.sha === "directpush11",
        ),
      ).toBe(true);

      // 2. Maker Mode: push to `draft` -> deploys preview, then Publish merges PR & promotes cached image!
      const draftRes = await sync.handleWebhookEvent("push", {
        ref: "refs/heads/draft",
        after: "draftsha9999",
        repository: { name: "makerapp", owner: { login: "milan" } },
      });
      expect(draftRes.action).toBe("preview_deployed");
      expect(draftRes.deployResult?.ok).toBe(true);

      const pubRes = await sync.publishMakerDraft("makerapp");
      expect(pubRes.ok).toBe(true);
      expect(pubRes.prNumber).toBe(42);
      expect(pubRes.deployResult?.reusedCachedImage).toBe(true);

      // 3. Pro Mode: open PR #7 -> deploys preview, then merge PR #7 -> deploys prod reusing cached SHA image!
      const prOpen = await sync.handleWebhookEvent("pull_request", {
        action: "opened",
        number: 7,
        pull_request: {
          number: 7,
          head: { ref: "feat/cool", sha: "prhead2222" },
          base: { ref: "main" },
        },
        repository: { name: "proapp", owner: { login: "milan" } },
      });
      expect(prOpen.action).toBe("preview_deployed");
      expect(prOpen.deployResult?.ok).toBe(true);
      expect(
        postedStatuses.some((s) => s.context === "dockyard/preview" && s.state === "success"),
      ).toBe(true);

      const prMerge = await sync.handleWebhookEvent("pull_request", {
        action: "closed",
        number: 7,
        pull_request: {
          number: 7,
          merged: true,
          merge_commit_sha: "prhead2222",
          head: { ref: "feat/cool", sha: "prhead2222" },
          base: { ref: "main" },
        },
        repository: { name: "proapp", owner: { login: "milan" } },
      });
      expect(prMerge.action).toBe("prod_deployed");
      expect(prMerge.deployResult?.ok).toBe(true);
      expect(prMerge.deployResult?.reusedCachedImage).toBe(true);

      dbHandle.close();
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});

describe("RealCloudflareAdapter & CloudflaredManager", () => {
  it("enforces managed-only DNS & Access diffs (NEVER touches ship-assets R2!) and caches JWKS", async () => {
    const calls: Array<{ method: string; url: string }> = [];
    let jwksFetches = 0;

    const fakeFetch = (async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      const method = (init?.method ?? "GET").toUpperCase();
      calls.push({ method, url: u });

      if (u.endsWith("/cdn-cgi/access/certs")) {
        jwksFetches += 1;
        return new Response(
          JSON.stringify({ keys: [{ kty: "RSA", kid: `k${jwksFetches}`, n: "a", e: "AQAB" }] }),
          {
            status: 200,
          },
        );
      }
      if (u.endsWith("/accounts/acc1/access/organizations")) {
        return new Response(
          JSON.stringify({ success: false, errors: [{ message: "not enabled" }] }),
          {
            status: 404,
          },
        );
      }
      if (u.includes("/dns_records") && method === "GET") {
        return new Response(
          JSON.stringify({
            success: true,
            result: [
              // Unmanaged R2 bucket record — MUST NEVER BE TOUCHED!
              {
                id: "dns_r2",
                type: "CNAME",
                name: "ship-assets.example.com",
                content: "r2.cloudflarestorage.com",
                proxied: true,
              },
              // Stale Dockyard-managed record — SHOULD be deleted
              {
                id: "dns_stale",
                type: "CNAME",
                name: "old.example.com",
                content: "tun_1.cfargotunnel.com",
                proxied: true,
                comment: "dockyard:managed",
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (u.includes("/access/policies") && method === "GET") {
        return new Response(
          JSON.stringify({
            success: true,
            result: [{ id: "pol_ext", name: "external-policy", decision: "allow", include: [] }],
          }),
          { status: 200 },
        );
      }
      if (u.includes("/access/apps") && method === "GET") {
        return new Response(
          JSON.stringify({
            success: true,
            result: [
              { id: "app_ext", name: "unmanaged-app", domain: "blog.example.com", policies: [] },
            ],
          }),
          { status: 200 },
        );
      }
      if (u.includes("/cfd_tunnel/tun_1/configurations") && method === "GET") {
        return new Response(
          JSON.stringify({ success: true, result: { config: { ingress: [] } } }),
          {
            status: 200,
          },
        );
      }
      return new Response(JSON.stringify({ success: true, result: { id: "created_1" } }), {
        status: 200,
      });
    }) as typeof fetch;

    const cf = new RealCloudflareAdapter({ apiToken: "cf_tok", fetchFn: fakeFetch });

    // Inactive Zero Trust returns 1-click activation URL
    const zt = await cf.checkZeroTrustStatus("acc1");
    expect(zt.active).toBe(false);
    expect(zt.activationUrl).toBe("https://one.dash.cloudflare.com/acc1/");

    // Diff & apply strictly preserves unmanaged `ship-assets` R2 and unmanaged Access resources
    const current = await cf.getCurrentState({
      accountId: "acc1",
      zoneId: "zone1",
      tunnelId: "tun_1",
    });
    const desired = buildCloudflareDesiredState({
      domain: "example.com",
      tunnelId: "tun_1",
      ownerEmail: "owner@example.com",
      groups: [],
      apps: [],
      previews: [],
    });
    const plan = diffCloudflareState(current, desired, "tun_1");
    await cf.applyDiffPlan({ accountId: "acc1", zoneId: "zone1", tunnelId: "tun_1", plan });

    // Verified: stale managed record deleted, unmanaged R2 `dns_r2` NEVER touched!
    expect(
      calls.some((c) => c.method === "DELETE" && c.url.endsWith("/dns_records/dns_stale")),
    ).toBe(true);
    expect(calls.some((c) => c.url.includes("dns_r2"))).toBe(false);
    expect(calls.some((c) => c.url.includes("pol_ext"))).toBe(false);
    expect(calls.some((c) => c.url.includes("app_ext"))).toBe(false);

    // Direct safety guard rejects deleting an unmanaged record even if manually passed
    await expect(
      cf.applyDnsDiff(
        "zone1",
        {
          create: [],
          update: [],
          delete: [
            {
              id: "dns_r2",
              type: "CNAME",
              name: "ship-assets.example.com",
              content: "r2.cloudflarestorage.com",
              proxied: true,
            },
          ],
        },
        "tun_1",
      ),
    ).rejects.toThrow("Refusing to delete unmanaged DNS record");

    // JWKS TTL cache + forceRefresh
    const j1 = await cf.fetchJwks("myteam");
    const j2 = await cf.fetchJwks("myteam");
    expect(j1.keys[0]?.kid).toBe("k1");
    expect(j2.keys[0]?.kid).toBe("k1");
    expect(jwksFetches).toBe(1);
    const j3 = await cf.fetchJwks("myteam", { forceRefresh: true });
    expect(j3.keys[0]?.kid).toBe("k2");
    expect(jwksFetches).toBe(2);
  });

  it("CloudflaredManager parses Quick Tunnel URL, swaps to permanent tunnel via env var (not CLI args), and skips in Local Mode", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "dockyard-cfd-"));
    try {
      const vault = new AgeVault({
        vaultPath: join(tempRoot, "secrets.enc"),
        masterKeyPath: join(tempRoot, "keys", "master.key"),
      });
      await vault.ensureInitialized();

      const docker = new FakeDockerAdapter();
      await docker.createAndStartContainer({
        name: "dockyard-caddy",
        imageTag: "caddy:2-alpine",
        networkName: "bridge",
        memoryBytes: 64 * 1024 * 1024,
      });

      docker.onContainerCreate = (record) => {
        if (record.labels["dockyard.tunnel_mode"] === "quick") {
          record.logs =
            "2026-12-23 INF +------------------------------------------------------------+\n" +
            "2026-12-23 INF |  https://quiet-harbor-42.trycloudflare.com                 |\n";
        }
      };

      expect(parseQuickTunnelUrl("Visit https://alpha-beta-1.trycloudflare.com now")).toBe(
        "https://alpha-beta-1.trycloudflare.com",
      );

      const manager = new CloudflaredManager({
        docker,
        vault,
        pollIntervalMs: 10,
      });

      // 1. Minute 0 Quick Tunnel (auto-pulls cloudflared image when absent locally)
      const qt = await manager.startQuickTunnel();
      expect(qt.quickTunnelUrl).toBe("https://quiet-harbor-42.trycloudflare.com");
      expect(docker.networks.has("net-tunnel")).toBe(true);
      expect(docker.pulledImages).toContain("cloudflare/cloudflared:2026.10.4");

      // 2. Permanent Tunnel Auto-Swap reading AgeVault -> TUNNEL_TOKEN in env, NEVER cmd!
      await vault.setSystemSecret(CLOUDFLARE_TUNNEL_TOKEN_VAULT_KEY, "perm_tunnel_secret_token");
      const swap = await manager.swapToPermanentTunnel();
      expect(swap.connected).toBe(true);

      const inspected = await docker.inspectContainer("dockyard-cloudflared");
      expect(inspected?.running).toBe(true);
      expect(inspected?.env.TUNNEL_TOKEN).toBe("perm_tunnel_secret_token");
      expect(inspected?.cmd).toEqual(["tunnel", "--no-autoupdate", "run"]);
      expect(inspected?.cmd.join(" ")).not.toContain("perm_tunnel_secret_token");
      expect(inspected?.restartPolicy).toBe("unless-stopped");

      // 3. Local Mode tears down cloudflared
      await manager.ensureLocalMode();
      expect(await docker.inspectContainer("dockyard-cloudflared")).toBeNull();
      const status = await manager.getStatus();
      expect(status.running).toBe(false);
      expect(status.mode).toBe("stopped");
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});

describe("ResticBackupAdapter & WebhookAlertAdapter", () => {
  it("injects Restic credentials strictly via env (never CLI args), excludes previews & master.key, and refuses keysDir", async () => {
    const invocations: Array<{ args: string[]; env: Record<string, string | undefined> }> = [];
    const resticSecretPass = ["super", "secret", "restic", "pass"].join("-");
    const awsSecret = ["aws", "secret", "key", "value"].join("-");

    const restic = new ResticBackupAdapter({
      keysDir: "/keys",
      config: {
        repository: "s3:https://r2.example.com/dockyard-backups",
        password: resticSecretPass,
        awsAccessKeyId: "AKIA_TEST_KEY_ID",
        awsSecretAccessKey: awsSecret,
      },
      runner: {
        async run(args, env) {
          invocations.push({ args, env });
          if (args[0] === "backup") {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                message_type: "summary",
                snapshot_id: "snap1234",
                total_bytes_processed: 4096,
              }),
              stderr: "",
            };
          }
          if (args[0] === "snapshots") {
            return {
              exitCode: 0,
              stdout: JSON.stringify([
                { short_id: "snap1234", time: "2026-12-23T03:00:00Z", tags: ["dockyard"] },
              ]),
              stderr: "",
            };
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
    });

    // Strictly refuses backing up keysDir
    await expect(restic.backupDataDir("/keys")).rejects.toThrow("Refusing to back up vault keys");
    await expect(restic.backupDataDir("/var/lib/dockyard_keys")).rejects.toThrow(
      "Refusing to back up vault keys",
    );

    const snap = await restic.backupDataDir("/data");
    expect(snap.id).toBe("snap1234");
    expect(snap.sizeBytes).toBe(4096);

    const backupCall = invocations[0];
    expect(backupCall).toBeDefined();
    expect(backupCall?.args.join(" ")).not.toContain(resticSecretPass);
    expect(backupCall?.args.join(" ")).not.toContain(awsSecret);
    expect(backupCall?.args).toContain("apps/*/previews/**");
    expect(backupCall?.args).toContain("master.key");
    expect(backupCall?.args).toContain("**/dockyard_keys/**");
    expect(backupCall?.env.RESTIC_PASSWORD).toBe(resticSecretPass);
    expect(backupCall?.env.AWS_SECRET_ACCESS_KEY).toBe(awsSecret);

    const list = await restic.listSnapshots();
    expect(list).toHaveLength(1);
    await restic.prune({ keepDaily: 7, keepWeekly: 4, keepMonthly: 3 });
    expect(invocations.at(-1)?.args).toContain("--keep-daily");
  });

  it("delivers alerts across Discord embeds, Telegram, ntfy, and generic JSON webhooks", async () => {
    const requests: Array<{ url: string; headers: Headers; body: string }> = [];
    const adapter = new WebhookAlertAdapter({
      channels: [
        { type: "discord", webhookUrl: "https://discord.com/api/webhooks/1/abc" },
        { type: "telegram", botToken: "bot_tok", chatId: "12345" },
        { type: "ntfy", url: "https://ntfy.sh/dockyard-test" },
        { type: "generic", webhookUrl: "https://hooks.example.com/alert" },
      ],
      fetchFn: (async (url: string | URL, init?: RequestInit) => {
        requests.push({
          url: String(url),
          headers: new Headers(init?.headers),
          body: String(init?.body ?? ""),
        });
        return new Response("ok", { status: 200 });
      }) as typeof fetch,
    });

    await adapter.sendAlert({
      severity: "critical",
      title: "App down",
      body: "Healthcheck failed",
      appSlug: "demo",
    });

    expect(requests).toHaveLength(4);
    expect(JSON.parse(requests[0]?.body ?? "{}").embeds[0].title).toContain("CRITICAL");
    expect(requests[1]?.url).toContain("/botbot_tok/sendMessage");
    expect(requests[2]?.headers.get("priority")).toBe("urgent");
    expect(JSON.parse(requests[3]?.body ?? "{}").source).toBe("dockyard");
  });
});
