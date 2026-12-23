import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import { Hono } from "hono";

interface Item {
  id: string;
  title: string;
  createdAt: string;
}

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
};

const items: Item[] = [];
const commitSha = process.env.DOCKYARD_COMMIT ?? process.env.SOURCE_COMMIT ?? "dev";
const staticDir = resolve(process.env.DOCKYARD_STATIC_DIR ?? join(process.cwd(), "dist"));

function isInsideDir(candidate: string, parent: string): boolean {
  return candidate === parent || candidate.startsWith(`${parent}${sep}`);
}

const app = new Hono();

app.use("*", async (c, next) => {
  await next();
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Referrer-Policy", "strict-origin-when-cross-origin");
  c.header("X-Frame-Options", "SAMEORIGIN");
});

app.get("/healthz", (c) => {
  return c.json({ ok: true, sha: commitSha }, 200);
});

app.get("/api/me", (c) => {
  const email = c.req.header("x-dockyard-user-email") ?? "local@localhost";
  const role = c.req.header("x-dockyard-user-role") ?? "owner";
  return c.json({ email, role }, 200);
});

app.get("/api/items", (c) => {
  return c.json({ items }, 200);
});

app.post("/api/items", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { title?: unknown } | null;
  const title = typeof body?.title === "string" ? body.title.trim() : "";
  if (!title || title.length > 200) {
    return c.json({ error: "Title must be 1-200 characters" }, 400);
  }
  const entry: Item = {
    id: crypto.randomUUID(),
    title,
    createdAt: new Date().toISOString(),
  };
  items.unshift(entry);
  return c.json({ ok: true, item: entry }, 201);
});

app.all("/api/*", (c) => c.json({ error: "Not found" }, 404));

app.get("*", (c) => {
  if (existsSync(staticDir)) {
    const cleanRel = c.req.path.replace(/^\/+/, "");
    if (cleanRel && !cleanRel.includes("..")) {
      const candidate = resolve(staticDir, cleanRel);
      if (
        isInsideDir(candidate, staticDir) &&
        existsSync(candidate) &&
        statSync(candidate).isFile()
      ) {
        const ext = extname(candidate).toLowerCase();
        return new Response(readFileSync(candidate), {
          status: 200,
          headers: {
            "Content-Type": MIME_BY_EXT[ext] ?? "application/octet-stream",
            "Cache-Control": cleanRel.startsWith("assets/")
              ? "public, max-age=31536000, immutable"
              : "no-cache",
          },
        });
      }
    }
    const indexPath = join(staticDir, "index.html");
    if (existsSync(indexPath)) {
      return c.html(readFileSync(indexPath, "utf8"), 200);
    }
  }
  return c.text("Dockyard App Server", 200);
});

const port = Number.parseInt(process.env.PORT ?? "3000", 10) || 3000;

const server = Bun.serve({
  hostname: "0.0.0.0",
  port,
  fetch: app.fetch,
});

process.on("SIGTERM", () => {
  server.stop(true);
  process.exit(0);
});

console.log(`[app] Listening on http://0.0.0.0:${server.port} (sha: ${commitSha})`);
