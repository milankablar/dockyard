import { z } from "zod";
import { type DeployContext, deployApp, stopPreview } from "./deploy.ts";
import { Sha } from "./source.ts";

const Delivery = z.object({
  repository: z.object({ full_name: z.string() }).optional(),
  ref: z.string().optional(),
  after: z.string().optional(),
  deleted: z.boolean().optional(),
  action: z.string().optional(),
  pull_request: z
    .object({
      number: z.number().int().positive(),
      head: z.object({ sha: Sha, repo: z.object({ full_name: z.string() }).nullish() }),
    })
    .optional(),
});
export function deliver(ctx: DeployContext, event: string, raw: string) {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return false;
  }
  const parsed = Delivery.safeParse(json);
  if (!parsed.success) return false;
  const data = parsed.data;
  const repo = data.repository?.full_name.toLowerCase();
  const pr = data.pull_request;
  for (const app of ctx.store.listApps()) {
    if (app.repo.toLowerCase() !== repo) continue;
    const slug = app.slug;
    const report = () => console.warn("Webhook operation failed for", slug);
    if (event === "push" && !data.deleted && data.ref === `refs/heads/${app.branch}`) {
      if (!Sha.safeParse(data.after).success) return false;
      void deployApp(ctx, { kind: "prod", slug, ref: app.branch, sha: data.after }).catch(report);
    }
    if (event === "pull_request" && pr) {
      const ref = `pr-${pr.number}`;
      if (data.action === "closed") void stopPreview(ctx, slug, ref).catch(report);
      // Never automatically execute code from another repository on the deployment host.
      else if (
        pr.head.repo?.full_name.toLowerCase() === repo &&
        ["opened", "synchronize", "reopened"].includes(data.action ?? "")
      ) {
        void deployApp(ctx, {
          kind: "preview",
          slug,
          ref,
          sourceRef: `refs/pull/${pr.number}/head`,
          sha: pr.head.sha,
        }).catch(report);
      }
    }
  }
  return true;
}
