import { parseAppYaml } from "./app-yaml.ts";
import { type DeployContext, deployApp } from "./deploy.ts";
import type { GitHubClient } from "./github.ts";
import { serialize } from "./locks.ts";
import { Ref, Repo } from "./source.ts";

export interface SyncResult {
  added: string[];
  deploying: string[];
  needsEnv: string[];
  webhooksWired: string[];
  skipped: Array<{ repo: string; reason: string }>;
}

export type SyncDeps = DeployContext & {
  github: GitHubClient;
  deploy?: (
    ctx: DeployContext,
    opts: { slug: string; kind: "prod"; ref: string },
  ) => Promise<unknown>;
};

const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function syncGitHubApps(
  deps: SyncDeps,
  opts?: { autoDeploy?: boolean },
): Promise<SyncResult> {
  return serialize("github-sync", async () => {
    const res: SyncResult = {
      added: [],
      deploying: [],
      needsEnv: [],
      webhooksWired: [],
      skipped: [],
    };
    const cfg = deps.store.getConfig();
    if (cfg.mode === "unconfigured" || !cfg.githubTokenEnc) return res;
    const token = deps.secrets.decrypt(cfg.githubTokenEnc);
    const existing = deps.store.listApps();
    const known = new Set(existing.map((a) => a.repo.toLowerCase()));
    const webhookUrl = `https://hq.${cfg.domain}/api/webhooks/github`;
    const webhookSecret =
      cfg.mode === "live" && cfg.githubWebhookSecretEnc
        ? deps.secrets.decrypt(cfg.githubWebhookSecretEnc)
        : null;
    const wireWebhook = async (slug: string, repo: string) => {
      if (!webhookSecret) return false;
      try {
        await deps.github.ensureWebhook(token, repo, webhookUrl, webhookSecret);
        const cur = deps.store.getApp(slug);
        if (cur) deps.store.upsertApp({ ...cur, webhookWired: true });
        return true;
      } catch (e) {
        console.warn(`Auto-sync webhook failed for ${repo}:`, errMsg(e));
        return false;
      }
    };

    for (const repo of await deps.github.listDockyardRepos(token)) {
      if (known.has(repo.fullName.toLowerCase())) continue;
      let manifest: ReturnType<typeof parseAppYaml>;
      try {
        if (!Repo.safeParse(repo.fullName).success || !Ref.safeParse(repo.defaultBranch).success)
          throw new Error("Invalid repository or default branch");
        const raw = await deps.github.getFileText(
          token,
          repo.fullName,
          "app.yaml",
          repo.defaultBranch,
        );
        if (!raw) throw new Error("Missing app.yaml");
        manifest = parseAppYaml(raw);
        if (manifest.access.protected_paths.length)
          throw new Error("protected_paths is unsupported");
        if (deps.store.getApp(manifest.name))
          throw new Error(`Slug "${manifest.name}" already taken`);
      } catch (err) {
        res.skipped.push({ repo: repo.fullName, reason: errMsg(err) });
        continue;
      }

      deps.store.upsertApp({
        slug: manifest.name,
        repo: repo.fullName,
        branch: repo.defaultBranch,
        port: manifest.runtime.port,
        healthcheck: manifest.runtime.healthcheck,
        dbMode: manifest.runtime.db,
        memory: manifest.runtime.memory,
        accessMode: "private",
        allowlistEmails: [],
        publicPaths: Array.from(new Set(manifest.access.public_paths)),
        requiredEnv: [...manifest.env.required],
        webhookWired: false,
        feedbackEnabled: manifest.feedback,
        status: "idle",
        activeSha: null,
        activeContainer: null,
        cfAccessAppId: null,
        envEnc: {},
      });
      await wireWebhook(manifest.name, repo.fullName);

      known.add(repo.fullName.toLowerCase());
      res.added.push(manifest.name);
      if (manifest.env.required.length === 0) {
        if (opts?.autoDeploy !== false) {
          void (deps.deploy ?? deployApp)(deps, {
            slug: manifest.name,
            kind: "prod",
            ref: repo.defaultBranch,
          }).catch((e) => console.warn(`Auto-sync deploy failed for ${manifest.name}:`, errMsg(e)));
          res.deploying.push(manifest.name);
        }
      } else res.needsEnv.push(manifest.name);
    }
    for (const app of existing)
      if (!app.webhookWired && (await wireWebhook(app.slug, app.repo)))
        res.webhooksWired.push(app.slug);
    return res;
  });
}
