import { randomUUID } from "node:crypto";
import { addressBookGroups } from "@dockyard/core";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { parseJsonOrNull, type ServerContext, zJson } from "../context.ts";

const CreateGroupSchema = z.object({
  slug: z
    .string()
    .trim()
    .regex(/^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$/),
  name: z.string().trim().min(1).max(100),
  emails: z.array(z.string().trim().toLowerCase().email()).default([]),
});

const UpdateGroupSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  emails: z.array(z.string().trim().toLowerCase().email()).optional(),
});

export function createGroupsRoutes(ctx: ServerContext) {
  const { deps, clock } = ctx;

  return new Hono()
    .get("/", async (c) => {
      const auth = await ctx.requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const [rows, allBindings, allApps] = await Promise.all([
        deps.db.query.addressBookGroups.findMany(),
        deps.db.query.appGroupAccess.findMany(),
        deps.db.query.apps.findMany(),
      ]);
      const appSlugById = new Map(allApps.map((a) => [a.id, a.slug]));
      return c.json(
        {
          groups: rows.map((r) => ({
            ...r,
            emails: parseJsonOrNull<string[]>(r.emailsJson) ?? [],
            appSlugs: allBindings
              .filter((b) => b.groupId === r.id)
              .map((b) => appSlugById.get(b.appId))
              .filter((s): s is string => Boolean(s)),
          })),
        },
        200,
      );
    })
    .post("/", zJson(CreateGroupSchema), async (c) => {
      const auth = await ctx.requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const body = c.req.valid("json");
      const id = `grp_${randomUUID().slice(0, 12)}`;
      const nowIso = clock.nowIso();
      const dedupEmails = Array.from(new Set(body.emails)).sort();

      await deps.db.insert(addressBookGroups).values({
        id,
        slug: body.slug,
        name: body.name,
        emailsJson: JSON.stringify(dedupEmails),
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      await ctx.syncCloudflareIfEnabled().catch(() => {});
      await ctx.recordAudit(auth.principal.email, "group.created", body.slug);

      return c.json(
        { ok: true, group: { id, slug: body.slug, name: body.name, emails: dedupEmails } },
        201,
      );
    })
    .patch("/:id", zJson(UpdateGroupSchema), async (c) => {
      const auth = await ctx.requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const id = c.req.param("id");
      const existing = await deps.db.query.addressBookGroups.findFirst({
        where: eq(addressBookGroups.id, id),
      });
      if (!existing) {
        return c.json({ error: "Group not found" }, 404);
      }
      const body = c.req.valid("json");
      const nextEmails =
        body.emails !== undefined
          ? Array.from(new Set(body.emails)).sort()
          : (parseJsonOrNull<string[]>(existing.emailsJson) ?? []);

      await deps.db
        .update(addressBookGroups)
        .set({
          name: body.name ?? existing.name,
          emailsJson: JSON.stringify(nextEmails),
          updatedAt: clock.nowIso(),
        })
        .where(eq(addressBookGroups.id, id));
      await ctx.syncCloudflareIfEnabled().catch(() => {});
      await ctx.recordAudit(auth.principal.email, "group.updated", existing.slug);

      return c.json(
        {
          ok: true,
          group: { id, slug: existing.slug, name: body.name ?? existing.name, emails: nextEmails },
        },
        200,
      );
    })
    .delete("/:id", async (c) => {
      const auth = await ctx.requireAuth(c.req.raw.headers, "hq");
      if (!auth.ok) {
        return c.json({ error: auth.error }, auth.status);
      }
      const id = c.req.param("id");
      await deps.db.delete(addressBookGroups).where(eq(addressBookGroups.id, id));
      await ctx.syncCloudflareIfEnabled().catch(() => {});
      await ctx.recordAudit(auth.principal.email, "group.deleted", id);
      return c.json({ ok: true, deletedId: id }, 200);
    });
}
