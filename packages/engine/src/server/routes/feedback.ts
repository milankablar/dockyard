import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { apps, feedbackItems, pentestFindings } from "@dockyard/core";
import { desc, eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import {
  ALLOWED_IMAGE_MIMES,
  isPathInsideDir,
  MAX_UPLOAD_BYTES,
  MIME_BY_EXT,
  parseImageDataUrl,
  parseJsonOrNull,
  type ServerContext,
  zJson,
} from "../context.ts";

const CreateFeedbackSchema = z.object({
  appSlug: z.string().trim().min(1),
  kind: z.string().trim().min(1).default("feedback"),
  title: z.string().trim().min(1).max(200),
  body: z.string().trim().min(1),
  pageUrl: z.string().trim().optional(),
  screenshotUrl: z.string().trim().optional(),
  screenshotDataUrl: z.string().trim().optional(),
  authorEmail: z.string().trim().email().optional(),
  createGitHubIssue: z.boolean().default(false),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

const UpdateFeedbackSchema = z.object({
  status: z.enum(["open", "in_progress", "resolved", "closed", "done", "dismissed"]).optional(),
  reply: z.string().trim().min(1).max(4000).optional(),
  createGitHubIssue: z.boolean().optional(),
});

const ShipCreateIssueSchema = z.object({
  repo: z.string().trim().min(1),
  title: z.string().trim().optional(),
  prompt: z.string().trim().min(1),
  mode: z.enum(["log", "build", "auto-ship"]).default("build"),
  screenshots: z.array(z.string()).optional(),
  context: z.record(z.string(), z.unknown()).optional(),
});

export function createFeedbackRoutes(ctx: ServerContext) {
  const { deps, clock } = ctx;

  return new Hono()
    .get("/", async (c) => {
      const auth = await ctx.requireAuth(c.req.raw.headers, "feedback");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const appSlugFilter = c.req.query("appSlug")?.trim();
      const statusFilter = c.req.query("status")?.trim();
      const kindFilter = c.req.query("kind")?.trim();

      const allApps = await deps.db.query.apps.findMany();
      const appById = new Map(allApps.map((a) => [a.id, a]));
      const items = await deps.db.query.feedbackItems.findMany({
        orderBy: [desc(feedbackItems.createdAt)],
      });

      const filtered = items
        .map((item) => ({
          ...item,
          appSlug: appById.get(item.appId)?.slug ?? null,
          metadata: parseJsonOrNull<Record<string, unknown>>(item.metadataJson),
        }))
        .filter((item) => {
          if (appSlugFilter && item.appSlug !== appSlugFilter) {
            return false;
          }
          if (statusFilter && item.status !== statusFilter) {
            return false;
          }
          if (kindFilter && item.kind !== kindFilter) {
            return false;
          }
          return true;
        });

      return c.json({ items: filtered }, 200);
    })
    .post("/", zJson(CreateFeedbackSchema), async (c) => {
      const auth = await ctx.requireAuth(c.req.raw.headers, "feedback");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const body = c.req.valid("json");
      const appRow = await deps.db.query.apps.findFirst({ where: eq(apps.slug, body.appSlug) });
      if (!appRow) {
        return c.json({ error: `App "${body.appSlug}" not found` }, 404);
      }

      let screenshotUrl = body.screenshotUrl ?? null;
      if (body.screenshotDataUrl) {
        const parsed = parseImageDataUrl(body.screenshotDataUrl);
        const saved = await ctx.saveUploadedImage(parsed.buffer, parsed.mimeType, parsed.ext);
        screenshotUrl = saved.url;
      }

      let githubIssueNumber: number | null = null;
      if (body.createGitHubIssue && deps.github && appRow.repoOwner !== "local") {
        const issue = await deps.github.createIssue({
          owner: appRow.repoOwner,
          repo: appRow.repoName,
          title: body.title,
          body: [
            body.body,
            body.pageUrl ? `\nPage: ${body.pageUrl}` : "",
            screenshotUrl ? `\n![Screenshot](${screenshotUrl})` : "",
          ]
            .filter(Boolean)
            .join("\n"),
          labels: [body.kind],
        });
        githubIssueNumber = issue.number;
      }

      const id = `fb_${randomUUID().slice(0, 12)}`;
      const nowIso = clock.nowIso();
      await deps.db.insert(feedbackItems).values({
        id,
        appId: appRow.id,
        kind: body.kind,
        title: body.title,
        body: body.body,
        pageUrl: body.pageUrl ?? null,
        screenshotUrl,
        authorEmail: body.authorEmail ?? auth.principal.email,
        status: "open",
        githubIssueNumber,
        metadataJson: body.metadata ? JSON.stringify(body.metadata) : null,
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      const created = await deps.db.query.feedbackItems.findFirst({
        where: eq(feedbackItems.id, id),
      });
      return c.json({ ok: true, item: created }, 201);
    })
    .patch("/:id", zJson(UpdateFeedbackSchema), async (c) => {
      const auth = await ctx.requireAuth(c.req.raw.headers, "feedback");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const id = c.req.param("id");
      const existing = await deps.db.query.feedbackItems.findFirst({
        where: eq(feedbackItems.id, id),
      });
      if (!existing) {
        return c.json({ error: "Feedback item not found" }, 404);
      }
      const body = c.req.valid("json");
      let githubIssueNumber = existing.githubIssueNumber;

      if (body.createGitHubIssue && !githubIssueNumber && deps.github) {
        const appRow = await deps.db.query.apps.findFirst({ where: eq(apps.id, existing.appId) });
        if (appRow && appRow.repoOwner !== "local") {
          const issue = await deps.github.createIssue({
            owner: appRow.repoOwner,
            repo: appRow.repoName,
            title: existing.title,
            body: existing.body,
            labels: [existing.kind],
          });
          githubIssueNumber = issue.number;
        }
      }

      const existingMeta = parseJsonOrNull<Record<string, unknown>>(existing.metadataJson) ?? {};
      let nextMetadataJson = existing.metadataJson;
      if (body.reply) {
        const existingReplies = Array.isArray(existingMeta.replies) ? existingMeta.replies : [];
        const nextReplies = [
          ...existingReplies,
          {
            author: auth.principal.email,
            body: body.reply,
            createdAt: clock.nowIso(),
          },
        ];
        nextMetadataJson = JSON.stringify({ ...existingMeta, replies: nextReplies });
        if (githubIssueNumber && deps.github) {
          const appRow = await deps.db.query.apps.findFirst({ where: eq(apps.id, existing.appId) });
          if (appRow && appRow.repoOwner !== "local") {
            await deps.github
              .commentOnIssue({
                owner: appRow.repoOwner,
                repo: appRow.repoName,
                issueNumber: githubIssueNumber,
                body: body.reply,
              })
              .catch(() => {});
          }
        }
      }

      await deps.db
        .update(feedbackItems)
        .set({
          status: body.status ?? existing.status,
          githubIssueNumber,
          metadataJson: nextMetadataJson,
          updatedAt: clock.nowIso(),
        })
        .where(eq(feedbackItems.id, id));

      const updated = await deps.db.query.feedbackItems.findFirst({
        where: eq(feedbackItems.id, id),
      });
      return c.json({ ok: true, item: updated }, 200);
    });
}

export function createShipCompatRoutes(ctx: ServerContext) {
  const { deps, clock, logger, uploadsDir } = ctx;

  return new Hono()
    .post("/uploads", async (c) => {
      const auth = await ctx.requireAuth(c.req.raw.headers, "feedback");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const ct = (c.req.header("content-type") ?? "").toLowerCase();
      if (ct.includes("multipart/form-data")) {
        const form = await c.req.formData();
        const file = form.get("file");
        if (!(file instanceof File)) {
          return c.json({ error: "Missing multipart 'file' field" }, 400);
        }
        const mimeType = (file.type || "image/png").toLowerCase();
        const ext = ALLOWED_IMAGE_MIMES[mimeType];
        if (!ext) {
          return c.json({ error: `Unsupported image type "${mimeType}"` }, 400);
        }
        const buffer = Buffer.from(await file.arrayBuffer());
        if (buffer.byteLength === 0 || buffer.byteLength > MAX_UPLOAD_BYTES) {
          return c.json({ error: "Image exceeds maximum 10 MiB limit" }, 400);
        }
        const saved = await ctx.saveUploadedImage(buffer, mimeType, ext);
        return c.json(saved, 201);
      }

      if (ct.includes("application/json")) {
        const body = (await c.req.json().catch(() => null)) as { dataUrl?: unknown } | null;
        if (!body || typeof body.dataUrl !== "string") {
          return c.json({ error: "Missing 'dataUrl' string field" }, 400);
        }
        try {
          const parsed = parseImageDataUrl(body.dataUrl);
          const saved = await ctx.saveUploadedImage(parsed.buffer, parsed.mimeType, parsed.ext);
          return c.json(saved, 201);
        } catch (error) {
          return c.json({ error: error instanceof Error ? error.message : "Invalid image" }, 400);
        }
      }

      return c.json({ error: "Expected multipart/form-data or application/json" }, 415);
    })
    .get("/uploads/:filename", async (c) => {
      const filename = c.req.param("filename");
      if (!/^[a-zA-Z0-9._-]+$/.test(filename)) {
        return c.json({ error: "Invalid filename" }, 400);
      }
      const filePath = join(uploadsDir, filename);
      if (!isPathInsideDir(filePath, uploadsDir) || !existsSync(filePath)) {
        return c.json({ error: "Upload not found" }, 404);
      }
      const ext = extname(filename).toLowerCase();
      return new Response(readFileSync(filePath), {
        status: 200,
        headers: {
          "Content-Type": MIME_BY_EXT[ext] ?? "application/octet-stream",
          "Cache-Control": "public, max-age=31536000, immutable",
          "X-Content-Type-Options": "nosniff",
        },
      });
    })
    .post("/issues", zJson(ShipCreateIssueSchema), async (c) => {
      const auth = await ctx.requireAuth(c.req.raw.headers, "feedback");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const body = c.req.valid("json");
      const allApps = await deps.db.query.apps.findMany();
      const targetRepoLower = body.repo.toLowerCase();
      const matchedApp = allApps.find(
        (a) =>
          `${a.repoOwner}/${a.repoName}`.toLowerCase() === targetRepoLower ||
          a.slug.toLowerCase() === targetRepoLower ||
          a.repoName.toLowerCase() === targetRepoLower,
      );
      if (!matchedApp) {
        return c.json({ error: `Unknown app/repository "${body.repo}"` }, 404);
      }

      const firstLine = body.prompt.split("\n")[0]?.trim() ?? "Feedback";
      const title = body.title?.trim() || firstLine.slice(0, 90);
      const labels =
        body.mode === "log"
          ? ["feedback"]
          : body.mode === "auto-ship"
            ? ["ship", "auto-ship"]
            : ["ship"];

      let githubIssueNumber: number | null = null;
      let htmlUrl = "/feedback";

      if (deps.github && matchedApp.repoOwner !== "local") {
        try {
          const contextBlock = body.context
            ? `\n\n### Debug Context\n\`\`\`json\n${JSON.stringify(body.context, null, 2)}\n\`\`\``
            : "";
          const shotBlock =
            body.screenshots && body.screenshots.length > 0
              ? `\n\n### Screenshots\n${body.screenshots.map((u) => `![](${u})`).join("\n")}`
              : "";
          const created = await deps.github.createIssue({
            owner: matchedApp.repoOwner,
            repo: matchedApp.repoName,
            title,
            body: `${body.prompt}${shotBlock}${contextBlock}`,
            labels,
          });
          githubIssueNumber = created.number;
          htmlUrl = created.url;
        } catch (error) {
          logger.warn(
            "GitHub issue creation failed for ship compat POST /api/issues; saved locally",
            {
              error: error instanceof Error ? error.message : String(error),
            },
          );
        }
      }

      const feedbackId = `fb_${randomUUID().slice(0, 12)}`;
      const nowIso = clock.nowIso();
      const contextUrl =
        body.context && typeof body.context.url === "string" ? body.context.url : null;

      await deps.db.insert(feedbackItems).values({
        id: feedbackId,
        appId: matchedApp.id,
        kind: body.mode === "log" ? "feedback" : body.mode,
        title,
        body: body.prompt,
        pageUrl: contextUrl,
        screenshotUrl: body.screenshots?.[0] ?? null,
        authorEmail: auth.principal.email,
        status: "open",
        githubIssueNumber,
        metadataJson: JSON.stringify({
          source: "ship-extension",
          mode: body.mode,
          screenshots: body.screenshots ?? [],
          context: body.context ?? null,
        }),
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      const localNumber = githubIssueNumber ?? Math.floor(Date.now() % 1_000_000);
      return c.json(
        {
          number: localNumber,
          htmlUrl: githubIssueNumber ? htmlUrl : `/apps/${matchedApp.slug}/feedback/${feedbackId}`,
          title,
          labels,
          feedbackId,
        },
        201,
      );
    })
    .get("/inbox", async (c) => {
      const auth = await ctx.requireAuth(c.req.raw.headers, "feedback");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const repoFilter = c.req.query("repo")?.trim().toLowerCase() || null;
      const allApps = await deps.db.query.apps.findMany();
      const matchingApps = repoFilter
        ? allApps.filter(
            (a) =>
              `${a.repoOwner}/${a.repoName}`.toLowerCase() === repoFilter ||
              a.slug.toLowerCase() === repoFilter,
          )
        : allApps;

      const appById = new Map(matchingApps.map((a) => [a.id, a]));
      const items = await deps.db.query.feedbackItems.findMany({
        orderBy: [desc(feedbackItems.createdAt)],
      });
      const openFindings = await deps.db.query.pentestFindings.findMany({
        where: eq(pentestFindings.status, "open"),
      });

      const feedback = items
        .filter((i) => appById.has(i.appId) && i.status === "open")
        .map((i, idx) => {
          const appRow = appById.get(i.appId);
          const owner = appRow?.repoOwner ?? "local";
          const repoName = appRow?.repoName ?? "app";
          return {
            kind: "issue" as const,
            repo: `${owner}/${repoName}`,
            owner,
            repoName,
            number: i.githubIssueNumber ?? idx + 1,
            title: i.title,
            body: i.body,
            excerpt: i.body.slice(0, 180),
            htmlUrl: i.githubIssueNumber
              ? `https://github.com/${owner}/${repoName}/issues/${i.githubIssueNumber}`
              : `/apps/${appRow?.slug ?? ""}/feedback/${i.id}`,
            author: i.authorEmail ?? "owner",
            commentsCount: 0,
            labels: [i.kind],
            createdAt: i.createdAt,
            updatedAt: i.updatedAt,
            images: i.screenshotUrl ? [i.screenshotUrl] : [],
            screenshots: i.screenshotUrl ? [i.screenshotUrl] : [],
          };
        });

      const securityAudits = openFindings
        .filter((f) => appById.has(f.appId))
        .map((f, idx) => {
          const appRow = appById.get(f.appId);
          const owner = appRow?.repoOwner ?? "local";
          const repoName = appRow?.repoName ?? "app";
          return {
            kind: "issue" as const,
            repo: `${owner}/${repoName}`,
            owner,
            repoName,
            number: f.githubIssueNumber ?? idx + 1,
            title: `[${f.severity.toUpperCase()}] ${f.title}`,
            body: f.description,
            excerpt: f.description.slice(0, 180),
            htmlUrl: `/apps/${appRow?.slug ?? ""}/security`,
            author: "dockyard-pentest",
            commentsCount: 0,
            labels: ["security-audit", `severity:${f.severity}`],
            createdAt: f.firstSeenAt,
            updatedAt: f.lastSeenAt,
            images: [],
            screenshots: [],
          };
        });

      return c.json(
        {
          fetchedAt: clock.nowIso(),
          scopeRepo: repoFilter,
          readyToMerge: [],
          needsInput: [],
          securityAudits,
          feedback,
          inFlight: [],
          recentlyMerged: [],
          warnings: [],
        },
        200,
      );
    })
    .post("/issues/:owner/:repo/:number/reply", async (c) => {
      const auth = await ctx.requireAuth(c.req.raw.headers, "feedback");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      if (!deps.github) {
        return c.json({ error: "GitHub adapter is not configured" }, 503);
      }
      const body = (await c.req.json().catch(() => null)) as { body?: string } | null;
      if (!body?.body?.trim()) {
        return c.json({ error: "Reply body cannot be empty" }, 400);
      }
      const res = await deps.github.commentOnIssue({
        owner: c.req.param("owner"),
        repo: c.req.param("repo"),
        issueNumber: Number.parseInt(c.req.param("number"), 10),
        body: body.body.trim(),
      });
      return c.json({ ok: true, comment: res }, 200);
    })
    .post("/pulls/:owner/:repo/:number/merge", async (c) => {
      const auth = await ctx.requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      if (!deps.github) {
        return c.json({ error: "GitHub adapter is not configured" }, 503);
      }
      const body = (await c.req.json().catch(() => null)) as {
        headSha?: string;
        commitTitle?: string;
      } | null;
      const res = await deps.github.mergePullRequest({
        owner: c.req.param("owner"),
        repo: c.req.param("repo"),
        pullNumber: Number.parseInt(c.req.param("number"), 10),
        sha: body?.headSha,
        commitTitle: body?.commitTitle,
      });
      return c.json(res, 200);
    });
}
