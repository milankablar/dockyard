import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import {
  type AppYaml,
  apps,
  DOCKYARD_APP_HOST_HEADER,
  DOCKYARD_USER_EMAIL_HEADER,
  feedbackItems,
  pentestFindings,
} from "@dockyard/core";
import { and, desc, eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { getSystemConfig } from "../auth.ts";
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

export const PUBLIC_FEEDBACK_MAX_BYTES = 16 * 1024;
export const PUBLIC_FEEDBACK_MAX_OPEN_PER_APP = 500;
const PUBLIC_FEEDBACK_IP_LIMIT = 5;
const PUBLIC_FEEDBACK_IP_WINDOW_MS = 15 * 60 * 1000;
const PUBLIC_FEEDBACK_APP_LIMIT = 30;
const PUBLIC_FEEDBACK_APP_WINDOW_MS = 60 * 60 * 1000;

export interface PublicFeedbackRateLimiterOptions {
  maxPerIp?: number;
  ipWindowMs?: number;
  maxPerApp?: number;
  appWindowMs?: number;
}

export class PublicFeedbackRateLimiter {
  private readonly maxPerIp: number;
  private readonly ipWindowMs: number;
  private readonly maxPerApp: number;
  private readonly appWindowMs: number;
  private readonly ipHits = new Map<string, number[]>();
  private readonly appHits = new Map<string, number[]>();

  constructor(opts: PublicFeedbackRateLimiterOptions = {}) {
    this.maxPerIp = opts.maxPerIp ?? PUBLIC_FEEDBACK_IP_LIMIT;
    this.ipWindowMs = opts.ipWindowMs ?? PUBLIC_FEEDBACK_IP_WINDOW_MS;
    this.maxPerApp = opts.maxPerApp ?? PUBLIC_FEEDBACK_APP_LIMIT;
    this.appWindowMs = opts.appWindowMs ?? PUBLIC_FEEDBACK_APP_WINDOW_MS;
  }

  private prune(map: Map<string, number[]>, key: string, cutoffMs: number): number[] {
    const entries = map.get(key);
    if (!entries || entries.length === 0) {
      return [];
    }
    const kept = entries.filter((ts) => ts > cutoffMs);
    if (kept.length === 0) {
      map.delete(key);
    } else if (kept.length !== entries.length) {
      map.set(key, kept);
    }
    return kept;
  }

  checkAndRecord(
    ip: string,
    appId: string,
    nowMs: number,
  ): { allowed: true } | { allowed: false; reason: string; retryAfterSec: number } {
    const ipWindow = this.prune(this.ipHits, ip, nowMs - this.ipWindowMs);
    if (ipWindow.length >= this.maxPerIp) {
      const oldest = ipWindow[0] ?? nowMs;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + this.ipWindowMs - nowMs) / 1000));
      return {
        allowed: false,
        reason: "Too many feedback submissions from this IP. Please try again later.",
        retryAfterSec,
      };
    }

    const appWindow = this.prune(this.appHits, appId, nowMs - this.appWindowMs);
    if (appWindow.length >= this.maxPerApp) {
      const oldest = appWindow[0] ?? nowMs;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + this.appWindowMs - nowMs) / 1000));
      return {
        allowed: false,
        reason: "Feedback rate limit reached for this app. Please try again later.",
        retryAfterSec,
      };
    }

    ipWindow.push(nowMs);
    this.ipHits.set(ip, ipWindow);
    appWindow.push(nowMs);
    this.appHits.set(appId, appWindow);

    return { allowed: true };
  }
}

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
  sendToAgent: z.boolean().default(false),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

const UpdateFeedbackSchema = z.object({
  status: z.enum(["open", "in_progress", "resolved", "closed", "done", "dismissed"]).optional(),
  reply: z.string().trim().min(1).max(4000).optional(),
  createGitHubIssue: z.boolean().optional(),
  sendToAgent: z.boolean().optional(),
});

const PublicFeedbackBodySchema = z.object({
  title: z.string().trim().min(1, "Title is required").max(120, "Title must be 120 chars or fewer"),
  body: z
    .string()
    .trim()
    .min(1, "Message is required")
    .max(2000, "Message must be 2000 chars or fewer"),
  pageUrl: z.string().trim().max(2048).optional(),
  website: z.string().max(200).optional(),
});

function normalizeRequestHost(raw: string | null | undefined): string {
  if (!raw) {
    return "";
  }
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) {
    return "";
  }
  if (trimmed.startsWith("[")) {
    const endBracket = trimmed.indexOf("]");
    return endBracket > 0 ? trimmed.slice(0, endBracket + 1) : trimmed;
  }
  const colonIdx = trimmed.indexOf(":");
  return colonIdx >= 0 ? trimmed.slice(0, colonIdx) : trimmed;
}

function extractClientIp(headers: Headers): string {
  const cfIp = headers.get("cf-connecting-ip")?.trim();
  if (cfIp) {
    return cfIp;
  }
  const xff = headers.get("x-forwarded-for");
  if (xff) {
    const first = xff.split(",")[0]?.trim();
    if (first) {
      return first;
    }
  }
  return "unknown";
}

function validatePublicPageUrl(
  rawUrl: string | undefined,
  allowedHosts: ReadonlySet<string>,
): { ok: true; value: string | null } | { ok: false; error: string } {
  if (!rawUrl || rawUrl.trim() === "") {
    return { ok: true, value: null };
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, error: "Invalid pageUrl" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: "pageUrl must use http or https protocol" };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: "pageUrl must not contain credentials" };
  }
  if (!allowedHosts.has(parsed.hostname.toLowerCase())) {
    return { ok: false, error: "pageUrl hostname must match this app" };
  }
  return { ok: true, value: parsed.toString() };
}

function sanitizeAlertText(input: string, maxLen: number): string {
  return input
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[<>]/g, "")
    .trim()
    .slice(0, maxLen);
}

const PUBLIC_FEEDBACK_WIDGET_JS = `(() => {
  if (window.dockyardFeedback) return;
  const script = document.currentScript;
  const mode = (script && script.getAttribute("data-mode")) || "button";
  let mounted = false;
  let backdrop = null;
  let titleInput = null;
  let bodyInput = null;
  let hpInput = null;
  let submitBtn = null;
  let statusEl = null;

  function setStatus(msg, isError) {
    if (!statusEl) return;
    statusEl.textContent = msg || "";
    statusEl.className = msg ? (isError ? "dy-status dy-err" : "dy-status dy-ok") : "dy-status";
  }

  function close() {
    if (!backdrop) return;
    backdrop.hidden = true;
    setStatus("", false);
  }

  function open() {
    if (!mounted) mount();
    if (!backdrop) return;
    setStatus("", false);
    backdrop.hidden = false;
    if (titleInput) titleInput.focus();
  }

  function mount() {
    if (mounted || !document.body) return;
    mounted = true;
    const host = document.createElement("div");
    host.setAttribute("data-dockyard-feedback", "1");
    const root = host.attachShadow({ mode: "closed" });

    const style = document.createElement("style");
    style.textContent = \`
      :host { all: initial; font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
      * { box-sizing: border-box; }
      .dy-pill {
        position: fixed; right: 16px; bottom: 16px; z-index: 2147483000;
        border: 1px solid rgba(15,23,42,.15); background: #ffffff; color: #0f172a;
        border-radius: 999px; padding: 8px 14px; font-size: 13px; font-weight: 600;
        cursor: pointer; box-shadow: 0 4px 16px rgba(15,23,42,.14); transition: transform .12s ease;
      }
      .dy-pill:hover { transform: translateY(-1px); }
      .dy-backdrop[hidden] { display: none; }
      .dy-backdrop {
        position: fixed; inset: 0; z-index: 2147483001; background: rgba(2,6,23,.55);
        display: flex; align-items: center; justify-content: center; padding: 16px;
      }
      .dy-modal {
        width: min(100%, 420px); background: #ffffff; color: #0f172a;
        border: 1px solid rgba(15,23,42,.12); border-radius: 14px;
        box-shadow: 0 20px 50px rgba(2,6,23,.3); padding: 18px;
      }
      .dy-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 12px; }
      .dy-title { margin: 0; font-size: 15px; font-weight: 600; }
      .dy-x {
        border: 0; background: transparent; color: #64748b; font-size: 18px;
        line-height: 1; cursor: pointer; padding: 4px 6px; border-radius: 6px;
      }
      .dy-x:hover { background: rgba(100,116,139,.12); }
      .dy-field { margin-bottom: 10px; }
      .dy-label { display: block; font-size: 12px; font-weight: 500; margin-bottom: 4px; color: #475569; }
      .dy-input, .dy-textarea {
        width: 100%; border: 1px solid #cbd5e1; border-radius: 8px; padding: 8px 10px;
        font: inherit; font-size: 13px; background: #f8fafc; color: #0f172a;
      }
      .dy-textarea { min-height: 92px; resize: vertical; }
      .dy-hp { position: absolute; left: -9999px; width: 1px; height: 1px; opacity: 0; pointer-events: none; }
      .dy-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 12px; }
      .dy-btn {
        border: 1px solid #cbd5e1; background: transparent; color: #334155;
        border-radius: 8px; padding: 7px 12px; font-size: 13px; font-weight: 500; cursor: pointer;
      }
      .dy-btn-primary { border-color: #0284c7; background: #0284c7; color: #ffffff; font-weight: 600; }
      .dy-btn-primary:disabled { opacity: .6; cursor: not-allowed; }
      .dy-status { min-height: 18px; font-size: 12px; margin-top: 8px; }
      .dy-ok { color: #059669; }
      .dy-err { color: #dc2626; }
      @media (prefers-color-scheme: dark) {
        .dy-pill { background: #0f172a; color: #f8fafc; border-color: #334155; box-shadow: 0 4px 16px rgba(0,0,0,.45); }
        .dy-modal { background: #0f172a; color: #f8fafc; border-color: #1e293b; }
        .dy-label { color: #94a3b8; }
        .dy-input, .dy-textarea { background: #020617; color: #f8fafc; border-color: #334155; }
        .dy-btn { border-color: #334155; color: #cbd5e1; }
        .dy-btn-primary { border-color: #38bdf8; background: #0284c7; color: #ffffff; }
        .dy-ok { color: #34d399; }
        .dy-err { color: #f87171; }
      }
    \`;
    root.appendChild(style);

    if (mode !== "manual") {
      const pill = document.createElement("button");
      pill.type = "button";
      pill.className = "dy-pill";
      pill.textContent = "Feedback";
      pill.addEventListener("click", open);
      root.appendChild(pill);
    }

    backdrop = document.createElement("div");
    backdrop.className = "dy-backdrop";
    backdrop.hidden = true;
    backdrop.addEventListener("click", (e) => {
      if (e.target === backdrop) close();
    });

    const modal = document.createElement("div");
    modal.className = "dy-modal";
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    modal.setAttribute("aria-label", "Send Feedback");

    const head = document.createElement("div");
    head.className = "dy-head";
    const heading = document.createElement("h2");
    heading.className = "dy-title";
    heading.textContent = "Send Feedback";
    const closeX = document.createElement("button");
    closeX.type = "button";
    closeX.className = "dy-x";
    closeX.setAttribute("aria-label", "Close");
    closeX.textContent = "\\u00d7";
    closeX.addEventListener("click", close);
    head.append(heading, closeX);

    const form = document.createElement("form");
    const f1 = document.createElement("div");
    f1.className = "dy-field";
    const l1 = document.createElement("label");
    l1.className = "dy-label";
    l1.textContent = "Title";
    titleInput = document.createElement("input");
    titleInput.className = "dy-input";
    titleInput.type = "text";
    titleInput.required = true;
    titleInput.maxLength = 120;
    titleInput.placeholder = "Short summary";
    f1.append(l1, titleInput);

    const f2 = document.createElement("div");
    f2.className = "dy-field";
    const l2 = document.createElement("label");
    l2.className = "dy-label";
    l2.textContent = "Message";
    bodyInput = document.createElement("textarea");
    bodyInput.className = "dy-textarea";
    bodyInput.required = true;
    bodyInput.maxLength = 2000;
    bodyInput.placeholder = "Share a bug report, idea, or note...";
    f2.append(l2, bodyInput);

    hpInput = document.createElement("input");
    hpInput.type = "text";
    hpInput.name = "website";
    hpInput.className = "dy-hp";
    hpInput.tabIndex = -1;
    hpInput.autocomplete = "off";
    hpInput.setAttribute("aria-hidden", "true");

    statusEl = document.createElement("div");
    statusEl.className = "dy-status";
    statusEl.setAttribute("aria-live", "polite");

    const actions = document.createElement("div");
    actions.className = "dy-actions";
    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "dy-btn";
    cancelBtn.textContent = "Cancel";
    cancelBtn.addEventListener("click", close);
    submitBtn = document.createElement("button");
    submitBtn.type = "submit";
    submitBtn.className = "dy-btn dy-btn-primary";
    submitBtn.textContent = "Send";
    actions.append(cancelBtn, submitBtn);

    form.append(f1, f2, hpInput, statusEl, actions);
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!titleInput || !bodyInput || !hpInput || !submitBtn) return;
      const title = titleInput.value.trim();
      const body = bodyInput.value.trim();
      if (!title || !body) return;
      submitBtn.disabled = true;
      setStatus("", false);
      try {
        const res = await fetch("/__dockyard/feedback", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            title,
            body,
            pageUrl: window.location.href,
            website: hpInput.value,
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          setStatus(data.error || "Could not send feedback.", true);
          return;
        }
        titleInput.value = "";
        bodyInput.value = "";
        hpInput.value = "";
        setStatus("Thanks! Your feedback was sent.", false);
        window.setTimeout(close, 1200);
      } catch {
        setStatus("Network error. Please try again.", true);
      } finally {
        submitBtn.disabled = false;
      }
    });

    modal.append(head, form);
    backdrop.appendChild(modal);
    root.appendChild(backdrop);
    document.body.appendChild(host);

    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && backdrop && !backdrop.hidden) close();
    });
  }

  window.dockyardFeedback = { open, close };
  if (document.body) {
    mount();
  } else {
    document.addEventListener("DOMContentLoaded", mount, { once: true });
  }
})();
`;

export function createPublicFeedbackRoutes(ctx: ServerContext) {
  const { deps, clock } = ctx;
  const rateLimiter = deps.publicFeedbackRateLimiter ?? new PublicFeedbackRateLimiter();
  const maxOpenPerApp = deps.publicFeedbackMaxOpenPerApp ?? PUBLIC_FEEDBACK_MAX_OPEN_PER_APP;

  return new Hono()
    .get("/feedback.js", () => {
      return new Response(PUBLIC_FEEDBACK_WIDGET_JS, {
        status: 200,
        headers: {
          "Content-Type": "application/javascript; charset=utf-8",
          "Cache-Control": "public, max-age=300",
          "X-Content-Type-Options": "nosniff",
        },
      });
    })
    .post("/feedback", async (c) => {
      // 1. Strict Host resolution ONLY via X-Dockyard-App-Host (or Host) — NEVER accept appSlug in body!
      const rawHost = c.req.header(DOCKYARD_APP_HOST_HEADER) ?? c.req.header("host");
      const normalizedHost = normalizeRequestHost(rawHost);
      if (!normalizedHost) {
        return c.json({ error: "Feedback is not enabled for this host" }, 404);
      }

      const [sysCfg, allApps] = await Promise.all([
        getSystemConfig(deps.db),
        deps.db.query.apps.findMany(),
      ]);
      const domain = sysCfg.mode === "local" ? "localhost" : sysCfg.domain.trim().toLowerCase();

      const appRow = allApps.find(
        (a) =>
          `${a.slug}.${domain}` === normalizedHost ||
          (a.customDomain && a.customDomain.trim().toLowerCase() === normalizedHost),
      );
      if (!appRow) {
        return c.json({ error: "Feedback is not enabled for this app" }, 404);
      }

      const parsedYaml = parseJsonOrNull<AppYaml>(appRow.appYamlJson);
      if (parsedYaml?.feedback !== true) {
        return c.json({ error: "Feedback is not enabled for this app" }, 404);
      }

      // 2. Text-only JSON — reject multipart / non-JSON uploads
      const contentType = (c.req.header("content-type") ?? "").toLowerCase();
      if (contentType && !contentType.includes("application/json")) {
        return c.json({ error: "Content-Type must be application/json" }, 415);
      }

      // 3. Strict 16 KB payload cap
      const contentLengthHeader = c.req.header("content-length");
      if (contentLengthHeader) {
        const declaredLength = Number.parseInt(contentLengthHeader, 10);
        if (!Number.isNaN(declaredLength) && declaredLength > PUBLIC_FEEDBACK_MAX_BYTES) {
          return c.json({ error: "Payload too large (max 16 KB)" }, 413);
        }
      }

      const rawBytes = new Uint8Array(await c.req.arrayBuffer());
      if (rawBytes.byteLength > PUBLIC_FEEDBACK_MAX_BYTES) {
        return c.json({ error: "Payload too large (max 16 KB)" }, 413);
      }

      let rawJson: unknown;
      try {
        rawJson = JSON.parse(new TextDecoder("utf-8").decode(rawBytes));
      } catch {
        return c.json({ error: "Invalid JSON payload" }, 400);
      }

      if (!rawJson || typeof rawJson !== "object" || Array.isArray(rawJson)) {
        return c.json({ error: "Request body must be a JSON object" }, 400);
      }

      // 4. Honeypot silent drop — return 200 without writing to SQLite!
      const rawRecord = rawJson as Record<string, unknown>;
      if (typeof rawRecord.website === "string" && rawRecord.website.trim().length > 0) {
        return c.json({ ok: true }, 200);
      }

      // 5. Strict validation of title, body, and same-origin pageUrl
      const validated = PublicFeedbackBodySchema.safeParse(rawJson);
      if (!validated.success) {
        return c.json(
          {
            error: validated.error.issues[0]?.message ?? "Validation failed",
            issues: validated.error.issues.map((i) => ({
              path: i.path.join("."),
              message: i.message,
            })),
          },
          400,
        );
      }

      const allowedHosts = new Set<string>([`${appRow.slug}.${domain}`]);
      if (appRow.customDomain) {
        allowedHosts.add(appRow.customDomain.trim().toLowerCase());
      }
      const pageUrlCheck = validatePublicPageUrl(validated.data.pageUrl, allowedHosts);
      if (!pageUrlCheck.ok) {
        return c.json({ error: pageUrlCheck.error }, 400);
      }

      // 6. Sliding-window rate limit (5/15m per IP, 30/hr per app)
      const clientIp = extractClientIp(c.req.raw.headers);
      const rateCheck = rateLimiter.checkAndRecord(clientIp, appRow.id, clock.now().getTime());
      if (!rateCheck.allowed) {
        c.header("Retry-After", String(rateCheck.retryAfterSec));
        return c.json({ error: rateCheck.reason }, 429);
      }

      // 7. Storage cap (max 500 open public feedback items per app)
      const existingOpenPublic = await deps.db.query.feedbackItems.findMany({
        where: and(
          eq(feedbackItems.appId, appRow.id),
          eq(feedbackItems.kind, "public"),
          eq(feedbackItems.status, "open"),
        ),
        columns: { id: true },
      });
      if (existingOpenPublic.length >= maxOpenPerApp) {
        return c.json({ error: "Feedback inbox is currently full for this app" }, 429);
      }

      // 8. HARD SECURITY WALL: ALWAYS kind="public", status="open", githubIssueNumber=null.
      // NEVER calls GitHub createIssue or triggers any coding agent!
      const verifiedHeaderEmail =
        appRow.visibility !== "public"
          ? c.req.header(DOCKYARD_USER_EMAIL_HEADER)?.trim().toLowerCase() || null
          : null;
      const authorEmail = verifiedHeaderEmail ?? "anonymous@public";

      const id = `fb_${randomUUID().slice(0, 12)}`;
      const nowIso = clock.nowIso();

      await deps.db.insert(feedbackItems).values({
        id,
        appId: appRow.id,
        kind: "public",
        title: validated.data.title,
        body: validated.data.body,
        pageUrl: pageUrlCheck.value,
        screenshotUrl: null,
        authorEmail,
        status: "open",
        githubIssueNumber: null,
        metadataJson: JSON.stringify({
          source: "public-widget",
          host: normalizedHost,
        }),
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      // 9. Optional non-blocking plain-text alert notification
      if (deps.alertAdapter && sysCfg.alertConfig.enabled) {
        const safeTitle = sanitizeAlertText(validated.data.title, 120);
        const safeAuthor = sanitizeAlertText(authorEmail, 120);
        void deps.alertAdapter
          .sendAlert({
            severity: "info",
            title: `New public feedback for ${appRow.slug}`,
            body: `${safeTitle}\nFrom: ${safeAuthor}`,
          })
          .catch(() => {});
      }

      return c.json({ ok: true, id }, 201);
    });
}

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

      const [sysCfg, allApps, items] = await Promise.all([
        getSystemConfig(deps.db),
        deps.db.query.apps.findMany(),
        deps.db.query.feedbackItems.findMany({
          orderBy: [desc(feedbackItems.createdAt)],
        }),
      ]);
      const appById = new Map(allApps.map((a) => [a.id, a]));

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

      return c.json({ items: filtered, agentIssueLabel: sysCfg.agentIssueLabel }, 200);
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
      if (
        (body.createGitHubIssue || body.sendToAgent) &&
        deps.github &&
        appRow.repoOwner !== "local"
      ) {
        const sysCfg = await getSystemConfig(deps.db);
        const labels = body.sendToAgent
          ? Array.from(new Set([body.kind, sysCfg.agentIssueLabel]))
          : [body.kind];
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
          labels,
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
        status: body.sendToAgent ? "in_progress" : "open",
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

      if ((body.createGitHubIssue || body.sendToAgent) && !githubIssueNumber && deps.github) {
        const [appRow, sysCfg] = await Promise.all([
          deps.db.query.apps.findFirst({ where: eq(apps.id, existing.appId) }),
          getSystemConfig(deps.db),
        ]);
        if (appRow && appRow.repoOwner !== "local") {
          const labels = body.sendToAgent
            ? Array.from(new Set([existing.kind, sysCfg.agentIssueLabel]))
            : [existing.kind];
          const issue = await deps.github.createIssue({
            owner: appRow.repoOwner,
            repo: appRow.repoName,
            title: existing.title,
            body: [
              existing.body,
              existing.pageUrl ? `\nPage: ${existing.pageUrl}` : "",
              existing.screenshotUrl ? `\n![Screenshot](${existing.screenshotUrl})` : "",
            ]
              .filter(Boolean)
              .join("\n"),
            labels,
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

      const nextStatus =
        body.status ??
        (body.sendToAgent && existing.status === "open" ? "in_progress" : existing.status);

      await deps.db
        .update(feedbackItems)
        .set({
          status: nextStatus,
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
