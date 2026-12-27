import { type FormEvent, type ReactNode, useEffect, useState } from "react";
import type { AccessMode, PublicFeedbackRecord } from "../src/types.ts";
import { type AppSummary, api, type StatusResponse } from "./api.ts";

export type Notify = (kind: "ok" | "err", text: string) => void;

export const STATUS_STYLE: Record<AppSummary["status"], string> = {
  running: "bg-emerald-500/15 text-emerald-300 border-emerald-500/30",
  building: "bg-amber-500/15 text-amber-300 border-amber-500/30",
  idle: "bg-zinc-800 text-zinc-300 border-zinc-700",
  failed: "bg-rose-500/15 text-rose-300 border-rose-500/30",
};

export const ACCESS_LABEL: Record<AccessMode, string> = {
  private: "Private",
  allowlist: "Allow-list",
  public: "Public",
};

export const INPUT_CLS =
  "w-full min-h-11 rounded-lg bg-zinc-950 border border-zinc-800 px-3 text-sm text-white focus:border-emerald-500 focus:outline-none";
export const CARD_CLS = "rounded-2xl border border-zinc-800 bg-zinc-900/50 p-5 space-y-3";
export const BTN_SEC =
  "min-h-11 px-3.5 rounded-lg border border-zinc-800 bg-zinc-900 hover:bg-zinc-800 disabled:opacity-50 text-sm text-zinc-200 cursor-pointer";
export const BTN_PRI =
  "min-h-11 px-4 rounded-lg bg-emerald-500 hover:bg-emerald-400 disabled:opacity-50 text-zinc-950 font-semibold text-sm cursor-pointer";

export const CF_TOKEN_URL = `https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=${encodeURIComponent(
  JSON.stringify([
    { key: "zone", type: "read" },
    { key: "dns", type: "edit" },
    { key: "argotunnel", type: "edit" },
    { key: "access", type: "edit" },
    { key: "access_acct", type: "read" },
  ]),
)}&accountId=*&zoneId=all&name=Dockyard+Control+Plane`;

export function Field(props: {
  label: string;
  action?: ReactNode;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <div className="block space-y-1.5">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-medium text-zinc-300">
        <span>{props.label}</span>
        {props.action}
      </div>
      {props.children}
      {props.hint && <div className="text-[11px] text-zinc-500">{props.hint}</div>}
    </div>
  );
}

export function CfTokenField(props: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  required?: boolean;
}) {
  return (
    <Field
      label={props.label}
      action={
        <a
          href={CF_TOKEN_URL}
          target="_blank"
          rel="noreferrer"
          className="text-emerald-400 hover:text-emerald-300 underline"
        >
          Create scoped token ↗
        </a>
      }
      hint="Zone: Read, DNS: Edit, Cloudflare Tunnel: Edit, Access: Apps & Policies: Edit, Access: Organizations: Read"
    >
      <input
        required={props.required}
        type="password"
        value={props.value}
        onChange={(e) => props.onChange(e.target.value)}
        placeholder={props.placeholder}
        className={INPUT_CLS}
      />
    </Field>
  );
}

export function PublicFeedbackPanel(props: {
  items: PublicFeedbackRecord[];
  showSlug?: boolean;
  onChanged: () => void;
  notify: Notify;
}) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [labels, setLabels] = useState<Record<string, "feedback" | "scope" | "build">>({});
  if (props.items.length === 0) return null;

  const act = async (id: string, fn: () => Promise<string>) => {
    setBusyId(id);
    try {
      props.notify("ok", await fn());
      props.onChanged();
    } catch (err) {
      props.notify("err", err instanceof Error ? err.message : "Action failed");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="rounded-2xl border border-amber-500/30 bg-zinc-900/50 p-4 space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <h2 className="font-semibold text-white">Public Feedback Inbox ({props.items.length})</h2>
        <span className="text-xs text-zinc-400">Anonymous submissions awaiting triage</span>
      </div>
      <div className="space-y-2">
        {props.items.map((item) => (
          <div
            key={item.id}
            className="rounded-xl bg-zinc-950 border border-zinc-800 p-3 space-y-1.5 text-sm"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                {props.showSlug && (
                  <span className="text-xs font-mono mr-2 px-1.5 py-0.5 rounded bg-zinc-800 text-zinc-300">
                    {item.slug}
                  </span>
                )}
                <span className="font-medium text-white">{item.title}</span>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <select
                  aria-label="Promote label"
                  value={labels[item.id] ?? "feedback"}
                  onChange={(e) =>
                    setLabels({
                      ...labels,
                      [item.id]: e.target.value as "feedback" | "scope" | "build",
                    })
                  }
                  className="min-h-9 rounded-lg bg-zinc-900 border border-zinc-800 px-2 text-xs text-zinc-200"
                >
                  <option value="feedback">feedback</option>
                  <option value="scope">scope</option>
                  <option value="build">build</option>
                </select>
                <button
                  type="button"
                  disabled={busyId === item.id}
                  onClick={() =>
                    void act(item.id, async () => {
                      const r = await api.promoteFeedback(item.id, labels[item.id] ?? "feedback");
                      return `Promoted to GitHub Issue #${r.issue.number}`;
                    })
                  }
                  className="min-h-9 px-3 rounded-lg bg-emerald-500/20 border border-emerald-500/40 text-xs text-emerald-300 cursor-pointer"
                >
                  Promote
                </button>
                <button
                  type="button"
                  disabled={busyId === item.id}
                  onClick={() =>
                    void act(item.id, async () => {
                      await api.dismissFeedback(item.id);
                      return "Dismissed public feedback";
                    })
                  }
                  className="min-h-9 px-3 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-xs text-zinc-300 cursor-pointer"
                >
                  Dismiss
                </button>
              </div>
            </div>
            {item.body && <p className="text-xs text-zinc-300 whitespace-pre-wrap">{item.body}</p>}
            {item.pageUrl && <div className="text-[11px] text-zinc-500">{item.pageUrl}</div>}
          </div>
        ))}
      </div>
    </div>
  );
}

export function BoardView(props: {
  status: StatusResponse;
  apps: AppSummary[];
  feedback: PublicFeedbackRecord[];
  busy: string | null;
  syncing: boolean;
  onSync: () => void;
  onRefresh: () => void;
  onOpenApp: (slug: string) => void;
  onAddApp: () => void;
  onQuickDeploy: (slug: string) => Promise<void>;
  notify: Notify;
}) {
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-white">Factory Board</h1>
          <p className="text-sm text-zinc-400">
            {props.status.domain} · {props.apps.length} {props.apps.length === 1 ? "app" : "apps"}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={props.syncing || !props.status.hasGithub}
            onClick={props.onSync}
            className={BTN_SEC}
          >
            {props.syncing ? "Syncing…" : "Sync GitHub"}
          </button>
          <button type="button" onClick={props.onRefresh} className={BTN_SEC}>
            Refresh Pulse
          </button>
        </div>
      </div>

      <PublicFeedbackPanel
        items={props.feedback}
        showSlug
        onChanged={props.onRefresh}
        notify={props.notify}
      />

      {props.apps.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-zinc-800 bg-zinc-900/30 p-10 text-center space-y-4">
          <div className="text-base font-medium text-zinc-200">No apps in your factory yet</div>
          <p className="text-sm text-zinc-400 max-w-md mx-auto">
            Connect any GitHub repository with a Dockerfile to preview PRs, track agent issues,
            manage Cloudflare Access, and run isolated pentests.
          </p>
          <button
            type="button"
            onClick={props.onAddApp}
            className="min-h-11 px-5 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-zinc-950 font-semibold text-sm transition cursor-pointer"
          >
            + Add Your First App
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {props.apps.map((app) => (
            <div
              key={app.slug}
              className="rounded-2xl border border-zinc-800 bg-zinc-900/50 hover:border-zinc-700 transition p-4 flex flex-col justify-between gap-4"
            >
              <div className="space-y-3">
                <div className="flex items-start justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => props.onOpenApp(app.slug)}
                    className="text-left min-w-0 cursor-pointer"
                  >
                    <div className="font-semibold text-base text-white truncate">{app.slug}</div>
                    <div className="text-xs text-zinc-400 truncate">{app.repo}</div>
                  </button>
                  <span
                    className={`shrink-0 text-xs font-medium px-2.5 py-0.5 rounded-full border ${STATUS_STYLE[app.status]}`}
                  >
                    {app.status}
                  </span>
                </div>

                <div className="flex flex-wrap gap-1.5 text-xs">
                  <span className="px-2 py-0.5 rounded-md bg-zinc-950 border border-zinc-800 text-zinc-300">
                    {ACCESS_LABEL[app.accessMode]}
                    {app.accessMode === "allowlist" ? ` (${app.allowlistEmails.length})` : ""}
                  </span>
                  {app.activeSha && (
                    <span className="px-2 py-0.5 rounded-md bg-zinc-950 border border-zinc-800 text-zinc-400 font-mono">
                      {app.activeSha.slice(0, 7)}
                    </span>
                  )}
                  {app.latestScan && (
                    <span
                      className={`px-2 py-0.5 rounded-md border ${
                        app.latestScan.status === "passed"
                          ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                          : app.latestScan.status === "findings"
                            ? "border-amber-500/30 bg-amber-500/10 text-amber-300"
                            : "border-zinc-800 bg-zinc-950 text-zinc-400"
                      }`}
                    >
                      scan: {app.latestScan.status}
                    </span>
                  )}
                  {app.missingEnv && app.missingEnv.length > 0 && (
                    <span className="px-2 py-0.5 rounded-md border border-amber-500/30 bg-amber-500/15 text-amber-300">
                      Needs env: {app.missingEnv.join(", ")}
                    </span>
                  )}
                </div>

                {app.pulse && !app.pulse.error && (
                  <div className="flex flex-wrap gap-1.5 text-xs pt-1 border-t border-zinc-800/70">
                    {app.pulse.working > 0 && (
                      <span className="px-2 py-0.5 rounded-md bg-sky-500/15 text-sky-300">
                        {app.pulse.working} working
                      </span>
                    )}
                    {app.pulse.needsInput > 0 && (
                      <span className="px-2 py-0.5 rounded-md bg-rose-500/15 text-rose-300">
                        {app.pulse.needsInput} needs-input
                      </span>
                    )}
                    {app.pulse.prOpen > 0 && (
                      <span className="px-2 py-0.5 rounded-md bg-violet-500/15 text-violet-300">
                        {app.pulse.prOpen} pr-open
                      </span>
                    )}
                    <span className="px-2 py-0.5 rounded-md bg-zinc-950 text-zinc-400">
                      {app.pulse.openPrs.length} PRs · {app.pulse.openIssues} issues
                    </span>
                  </div>
                )}
              </div>

              <div className="flex items-center gap-2 pt-2 border-t border-zinc-800/70">
                <button
                  type="button"
                  onClick={() => props.onOpenApp(app.slug)}
                  className="flex-1 min-h-11 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-sm font-medium text-white transition cursor-pointer"
                >
                  Manage
                </button>
                <button
                  type="button"
                  disabled={props.busy === app.slug}
                  onClick={() => void props.onQuickDeploy(app.slug)}
                  className="min-h-11 px-3.5 rounded-lg border border-emerald-500/40 bg-emerald-500/10 hover:bg-emerald-500/20 disabled:opacity-50 text-sm font-medium text-emerald-300 transition cursor-pointer"
                >
                  {props.busy === app.slug ? "…" : "Deploy"}
                </button>
                {app.status === "running" && (
                  <a
                    href={app.liveUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="min-h-11 px-3 rounded-lg border border-zinc-800 hover:bg-zinc-800 flex items-center text-sm text-zinc-300"
                  >
                    ↗
                  </a>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function AddAppModal(props: {
  hasGithub: boolean;
  onClose: () => void;
  onCreated: (slug: string, warning?: string) => void;
  notify: Notify;
}) {
  const [slug, setSlug] = useState("");
  const [repo, setRepo] = useState("");
  const [branch, setBranch] = useState("main");
  const [port, setPort] = useState("3000");
  const [repos, setRepos] = useState<Array<{ fullName: string; defaultBranch: string }>>([]);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!props.hasGithub) return;
    void api
      .repos()
      .then((r) => setRepos(r.repos))
      .catch(() => {});
  }, [props.hasGithub]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    try {
      const res = await api.createApp({
        slug: slug.trim(),
        repo: repo.trim(),
        branch,
        port: Number(port),
      });
      props.onCreated(slug.trim(), res.webhookWarning);
    } catch (err) {
      props.notify("err", err instanceof Error ? err.message : "Failed to add app");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-xs flex items-center justify-center p-4">
      <div className="w-full max-w-md rounded-2xl border border-zinc-800 bg-zinc-900 p-6 space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="font-semibold text-white text-lg">Add App</h2>
          <button
            type="button"
            onClick={props.onClose}
            className="min-h-11 min-w-11 text-zinc-400 hover:text-white cursor-pointer"
          >
            ✕
          </button>
        </div>

        <form onSubmit={submit} className="space-y-3">
          {repos.length > 0 && (
            <Field label="Pick from GitHub">
              <select
                value={repo}
                onChange={(e) => {
                  const chosen = repos.find((r) => r.fullName === e.target.value);
                  setRepo(e.target.value);
                  if (chosen) {
                    setBranch(chosen.defaultBranch);
                    if (!slug) {
                      const name = chosen.fullName.split("/")[1] ?? "";
                      setSlug(
                        name
                          .toLowerCase()
                          .replace(/[^a-z0-9-]+/g, "-")
                          .replace(/-+/g, "-")
                          .replace(/^-+|-+$/g, "")
                          .slice(0, 40),
                      );
                    }
                  }
                }}
                className={INPUT_CLS}
              >
                <option value="">Select repository…</option>
                {repos.map((r) => (
                  <option key={r.fullName} value={r.fullName}>
                    {r.fullName}
                  </option>
                ))}
              </select>
            </Field>
          )}

          <Field label="Branch">
            <input
              required
              value={branch}
              onChange={(e) => setBranch(e.target.value)}
              className={INPUT_CLS}
            />
          </Field>
          <Field label="GitHub Repository">
            <input
              required
              value={repo}
              onChange={(e) => setRepo(e.target.value)}
              placeholder="owner/my-app"
              className={INPUT_CLS}
            />
          </Field>

          <div className="grid grid-cols-2 gap-3">
            <Field label="App Slug">
              <input
                required
                value={slug}
                onChange={(e) => setSlug(e.target.value)}
                placeholder="my-app"
                className={INPUT_CLS}
              />
            </Field>
            <Field label="Container Port">
              <input
                required
                type="number"
                value={port}
                onChange={(e) => setPort(e.target.value)}
                className={INPUT_CLS}
              />
            </Field>
          </div>

          <button
            type="submit"
            disabled={submitting}
            className="w-full min-h-11 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-zinc-950 font-semibold text-sm cursor-pointer"
          >
            {submitting ? "Adding…" : "Add App"}
          </button>
        </form>
      </div>
    </div>
  );
}
