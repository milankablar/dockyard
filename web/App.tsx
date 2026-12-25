import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import type { AccessMode } from "../src/types.ts";
import {
  ApiError,
  type AppDetailResponse,
  type AppSummary,
  api,
  type StatusResponse,
} from "./api.ts";

type View = "board" | "app" | "settings";
type AppTab = "overview" | "access" | "pentest" | "logs";

const STATUS_STYLE: Record<AppSummary["status"], string> = {
  running: "bg-emerald-500/15 text-emerald-300 border-emerald-500/30",
  building: "bg-amber-500/15 text-amber-300 border-amber-500/30",
  idle: "bg-zinc-800 text-zinc-300 border-zinc-700",
  failed: "bg-rose-500/15 text-rose-300 border-rose-500/30",
};

const ACCESS_LABEL: Record<AccessMode, string> = {
  private: "Private",
  allowlist: "Allow-list",
  public: "Public",
};

export function App() {
  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [apps, setApps] = useState<AppSummary[]>([]);
  const [view, setView] = useState<View>("board");
  const [selectedSlug, setSelectedSlug] = useState<string | null>(null);
  const [detail, setDetail] = useState<AppDetailResponse | null>(null);
  const [appTab, setAppTab] = useState<AppTab>("overview");
  const [showAddModal, setShowAddModal] = useState(false);
  const [toast, setToast] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [loading, setLoading] = useState(true);
  const [authBlocked, setAuthBlocked] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [setupCreds, setSetupCreds] = useState<{ apiToken: string; webhookSecret: string } | null>(
    null,
  );
  const [liveHandoff, setLiveHandoff] = useState<{
    hqUrl: string;
    webhookUrl: string;
    apiToken: string;
    webhookSecret: string;
  } | null>(null);

  const notify = useCallback((kind: "ok" | "err", text: string) => {
    setToast({ kind, text });
    setTimeout(() => setToast((cur) => (cur?.text === text ? null : cur)), 5000);
  }, []);

  const refreshBoard = useCallback(
    async (withPulse = false) => {
      try {
        const s = await api.status();
        setAuthBlocked(null);
        setStatus(s);
        if (s.mode !== "unconfigured") {
          const res = await api.apps(withPulse && s.hasGithub);
          setApps(res.apps);
        }
      } catch (err) {
        if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
          setAuthBlocked(err.message);
        } else {
          notify("err", err instanceof Error ? err.message : "Failed to load Dockyard");
        }
      } finally {
        setLoading(false);
      }
    },
    [notify],
  );

  const selection = useRef(0);
  const openApp = useCallback(
    async (slug: string, tab: AppTab = "overview") => {
      const request = ++selection.current;
      setDetail((current) => (current?.app.slug === slug ? current : null));
      setSelectedSlug(slug);
      setAppTab(tab);
      setView("app");
      try {
        const d = await api.appDetail(slug);
        if (request === selection.current) setDetail(d);
      } catch (err) {
        if (request !== selection.current) return;
        setView("board");
        notify("err", err instanceof Error ? err.message : "Failed to load app");
      }
    },
    [notify],
  );

  useEffect(() => {
    void refreshBoard(true);
  }, [refreshBoard]);

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center text-sm text-zinc-400">
        Loading Dockyard HQ…
      </div>
    );
  }

  if (liveHandoff) {
    return <LiveHandoffView handoff={liveHandoff} />;
  }

  if (authBlocked) {
    return (
      <div className="min-h-screen bg-zinc-950 flex items-center justify-center px-4 py-10">
        <div className="w-full max-w-md rounded-2xl border border-zinc-800 bg-zinc-900/60 p-6 sm:p-8 space-y-4">
          <div className="text-xs font-semibold uppercase tracking-wider text-amber-400">
            Live Mode Active
          </div>
          <h1 className="text-xl font-semibold text-white">Cloudflare Access Required</h1>
          <p className="text-sm text-zinc-400">
            Dockyard HQ is configured in live mode and fails closed without a verified Cloudflare
            Access session ({authBlocked}). Open your live <span className="font-mono">hq.*</span>{" "}
            URL to sign in.
          </p>
          <button
            type="button"
            onClick={() => void refreshBoard(true)}
            className="w-full min-h-11 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-sm font-medium text-white cursor-pointer"
          >
            Retry
          </button>
        </div>
      </div>
    );
  }

  if (!status)
    return (
      <main className="mx-auto max-w-lg p-8">
        <h1 className="font-semibold text-xl">HQ is unavailable</h1>
        <p className="mt-2 text-zinc-400">{toast?.text}</p>
        <button
          type="button"
          className="mt-5 min-h-11 px-5 rounded-lg bg-emerald-500 text-black"
          onClick={() => void refreshBoard(true)}
        >
          Retry
        </button>
      </main>
    );
  if (status.mode === "unconfigured") {
    return (
      <SetupView
        onComplete={(res) => {
          if (res.mode === "live" && res.hqUrl) {
            setLiveHandoff({
              hqUrl: res.hqUrl,
              webhookUrl: res.webhookUrl ?? `${res.hqUrl}/api/webhooks/github`,
              apiToken: res.apiToken,
              webhookSecret: res.webhookSecret,
            });
            return;
          }
          setSetupCreds({ apiToken: res.apiToken, webhookSecret: res.webhookSecret });
          void refreshBoard(true);
        }}
        notify={notify}
      />
    );
  }

  return (
    <div className="h-dvh flex flex-col md:block md:h-auto md:min-h-screen bg-zinc-950 text-zinc-100 md:pb-10">
      {/* Top Bar */}
      <header className="sticky top-0 z-30 border-b border-zinc-800/80 bg-zinc-950/90 backdrop-blur">
        <div className="mx-auto max-w-6xl px-4 h-14 flex items-center justify-between gap-3">
          <button
            type="button"
            onClick={() => {
              setView("board");
              setSelectedSlug(null);
            }}
            className="flex items-center gap-2.5 min-h-11 text-left focus:outline-none cursor-pointer"
          >
            <span className="h-7 w-7 rounded-lg bg-emerald-500/15 border border-emerald-500/40 flex items-center justify-center text-emerald-300 font-bold text-xs">
              DY
            </span>
            <span className="font-semibold tracking-tight text-zinc-100">Dockyard</span>
            <span className="text-[11px] font-medium uppercase tracking-wider px-2 py-0.5 rounded-full bg-zinc-900 border border-zinc-800 text-zinc-400">
              {status.mode}
            </span>
          </button>

          <nav className="hidden md:flex items-center gap-2">
            <button
              type="button"
              onClick={() => setView("board")}
              className={`px-3 py-1.5 rounded-lg text-sm font-medium transition cursor-pointer ${
                view === "board"
                  ? "bg-zinc-800 text-white"
                  : "text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900"
              }`}
            >
              Apps
            </button>
            <button
              type="button"
              onClick={() => setView("settings")}
              className={`px-3 py-1.5 rounded-lg text-sm font-medium transition cursor-pointer ${
                view === "settings"
                  ? "bg-zinc-800 text-white"
                  : "text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900"
              }`}
            >
              Settings
            </button>
            <button
              type="button"
              onClick={() => setShowAddModal(true)}
              className="ml-2 px-3.5 py-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-zinc-950 font-semibold text-sm transition cursor-pointer"
            >
              + Add App
            </button>
          </nav>

          <button
            type="button"
            onClick={() => setShowAddModal(true)}
            className="md:hidden min-h-11 px-3.5 rounded-lg bg-emerald-500 text-zinc-950 font-semibold text-sm cursor-pointer"
          >
            + Add
          </button>
        </div>
      </header>

      <main className="mx-auto w-full flex-1 overflow-y-auto md:overflow-visible max-w-6xl px-4 py-6 space-y-5">
        {toast && (
          <div
            role="status"
            className={`rounded-xl border px-4 py-3 text-sm flex items-center justify-between gap-3 ${
              toast.kind === "ok"
                ? "bg-emerald-500/10 border-emerald-500/30 text-emerald-200"
                : "bg-rose-500/10 border-rose-500/30 text-rose-200"
            }`}
          >
            <span>{toast.text}</span>
            <button
              type="button"
              onClick={() => setToast(null)}
              className="text-xs opacity-70 hover:opacity-100 cursor-pointer"
            >
              Dismiss
            </button>
          </div>
        )}

        {setupCreds && (
          <div className="rounded-xl border border-emerald-500/30 bg-emerald-950/30 p-4 space-y-2 text-sm">
            <div className="flex items-center justify-between">
              <strong className="text-emerald-300">
                Save your one-time CLI & Webhook credentials
              </strong>
              <button
                type="button"
                onClick={() => setSetupCreds(null)}
                className="text-xs text-zinc-400 hover:text-zinc-200 cursor-pointer"
              >
                Done
              </button>
            </div>
            <div className="break-all font-mono text-xs bg-zinc-950/80 border border-zinc-800 rounded-lg p-3 overflow-x-auto space-y-1">
              <div>API Token: {setupCreds.apiToken}</div>
              <div>Webhook Secret: {setupCreds.webhookSecret}</div>
            </div>
          </div>
        )}

        {view === "board" && (
          <BoardView
            status={status}
            apps={apps}
            busy={busy}
            onRefresh={() => void refreshBoard(true)}
            onOpenApp={(slug) => void openApp(slug)}
            onAddApp={() => setShowAddModal(true)}
            onQuickDeploy={async (slug) => {
              setBusy(slug);
              try {
                await api.deploy(slug, "prod");
                notify("ok", `Deployed ${slug}`);
                await refreshBoard(true);
              } catch (err) {
                notify("err", err instanceof Error ? err.message : "Deploy failed");
              } finally {
                setBusy(null);
              }
            }}
          />
        )}

        {view === "app" && !detail && (
          <p role="status" className="text-zinc-400">
            Loading release history…
          </p>
        )}
        {view === "app" && selectedSlug && detail?.app.slug === selectedSlug && (
          <AppDetailView
            key={selectedSlug}
            detail={detail}
            tab={appTab}
            onTabChange={setAppTab}
            onBack={() => {
              setView("board");
              void refreshBoard(true);
            }}
            onRefresh={() => {
              const id = selection.current;
              void api
                .appDetail(selectedSlug)
                .then((d) => {
                  if (id === selection.current) setDetail(d);
                })
                .catch(() => notify("err", "Could not refresh app"));
            }}
            notify={notify}
          />
        )}

        {view === "settings" && (
          <SettingsView
            status={status}
            onSaved={() => void refreshBoard(false)}
            onNewCreds={(creds) => setSetupCreds(creds)}
            notify={notify}
          />
        )}
      </main>

      {/* Mobile Bottom Navigation */}
      <nav className="md:hidden shrink-0 z-30 border-t border-zinc-800 bg-zinc-950/95 backdrop-blur flex">
        <button
          type="button"
          onClick={() => setView("board")}
          className={`flex-1 min-h-14 text-sm font-medium cursor-pointer ${
            view === "board" || view === "app" ? "text-emerald-400" : "text-zinc-400"
          }`}
        >
          Apps
        </button>
        <button
          type="button"
          onClick={() => setView("settings")}
          className={`flex-1 min-h-14 text-sm font-medium cursor-pointer ${
            view === "settings" ? "text-emerald-400" : "text-zinc-400"
          }`}
        >
          Settings
        </button>
      </nav>

      {showAddModal && (
        <AddAppModal
          hasGithub={status.hasGithub}
          onClose={() => setShowAddModal(false)}
          onCreated={(slug) => {
            setShowAddModal(false);
            notify("ok", `Added ${slug}`);
            void refreshBoard(true);
          }}
          notify={notify}
        />
      )}
    </div>
  );
}

function LiveHandoffView(props: {
  handoff: {
    hqUrl: string;
    webhookUrl: string;
    apiToken: string;
    webhookSecret: string;
  };
}) {
  return (
    <div className="min-h-screen bg-zinc-950 flex items-center justify-center px-4 py-10">
      <div className="w-full max-w-lg rounded-2xl border border-emerald-500/30 bg-zinc-900/70 p-6 sm:p-8 space-y-5">
        <div className="space-y-1.5">
          <div className="inline-flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-emerald-400">
            <span className="h-2 w-2 rounded-full bg-emerald-400" />
            Tunnel & Access Provisioned
          </div>
          <h1 className="text-2xl font-semibold tracking-tight text-white">
            Save credentials & open Live HQ
          </h1>
          <p className="text-sm text-zinc-400">
            Local unauthenticated access is now closed. Copy your one-time CLI token and GitHub
            webhook secret, then continue at your Cloudflare Access protected HQ URL.
          </p>
        </div>

        <div className="rounded-xl bg-zinc-950 border border-zinc-800 p-4 font-mono text-xs text-zinc-200 space-y-2 overflow-x-auto">
          <div>
            <span className="text-zinc-500">HQ URL: </span>
            {props.handoff.hqUrl}
          </div>
          <div>
            <span className="text-zinc-500">CLI Init: </span>
            dockyard init {props.handoff.hqUrl} {props.handoff.apiToken}
          </div>
          <div>
            <span className="text-zinc-500">Webhook URL: </span>
            {props.handoff.webhookUrl}
          </div>
          <div>
            <span className="text-zinc-500">Webhook Secret: </span>
            {props.handoff.webhookSecret}
          </div>
        </div>

        <a
          href={props.handoff.hqUrl}
          className="w-full min-h-11 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-zinc-950 font-semibold text-sm flex items-center justify-center transition"
        >
          Open Live HQ ({props.handoff.hqUrl}) ↗
        </a>
      </div>
    </div>
  );
}

function SetupView(props: {
  onComplete: (res: {
    mode: "local" | "live";
    apiToken: string;
    webhookSecret: string;
    hqUrl?: string;
    webhookUrl?: string;
  }) => void;
  notify: (kind: "ok" | "err", text: string) => void;
}) {
  const [mode, setMode] = useState<"local" | "live">("local");
  const [domain, setDomain] = useState("");
  const [ownerEmail, setOwnerEmail] = useState("local@localhost");
  const [githubToken, setGithubToken] = useState("");
  const [cfToken, setCfToken] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      const res = await api.setup(
        mode === "local"
          ? { mode: "local", ownerEmail: ownerEmail || "local@localhost", githubToken }
          : { mode: "live", domain, ownerEmail, githubToken, cfToken },
      );
      props.onComplete(res);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Setup failed";
      setError(msg);
      props.notify("err", msg);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-zinc-950 flex items-center justify-center px-4 py-10">
      <div className="w-full max-w-lg rounded-2xl border border-zinc-800 bg-zinc-900/60 p-6 sm:p-8 space-y-6">
        <div className="space-y-1.5">
          <div className="inline-flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-emerald-400">
            <span className="h-2 w-2 rounded-full bg-emerald-400" />
            Dockyard v2 Setup
          </div>
          <h1 className="text-2xl font-semibold tracking-tight text-white">
            Start your software factory
          </h1>
          <p className="text-sm text-zinc-400">
            Run locally in 1 click or connect GitHub + Cloudflare for live domains and Access
            allow-lists.
          </p>
        </div>

        <div className="grid grid-cols-2 gap-2 p-1 rounded-xl bg-zinc-950 border border-zinc-800">
          <button
            type="button"
            onClick={() => setMode("local")}
            className={`min-h-11 rounded-lg text-sm font-medium transition cursor-pointer ${
              mode === "local" ? "bg-zinc-800 text-white" : "text-zinc-400 hover:text-zinc-200"
            }`}
          >
            Local (*.localhost)
          </button>
          <button
            type="button"
            onClick={() => {
              setMode("live");
              if (ownerEmail === "local@localhost") setOwnerEmail("");
            }}
            className={`min-h-11 rounded-lg text-sm font-medium transition cursor-pointer ${
              mode === "live" ? "bg-zinc-800 text-white" : "text-zinc-400 hover:text-zinc-200"
            }`}
          >
            Live Domain
          </button>
        </div>

        {error && (
          <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3.5 py-2.5 text-sm text-rose-200">
            {error}
          </div>
        )}

        <form onSubmit={submit} className="space-y-4">
          {mode === "live" && (
            <Field label="Root Domain" hint="Apps will deploy at <slug>.yourdomain.dev">
              <input
                required
                value={domain}
                onChange={(e) => setDomain(e.target.value)}
                placeholder="yourdomain.dev"
                className="w-full min-h-11 rounded-lg bg-zinc-950 border border-zinc-800 px-3 text-sm text-white focus:border-emerald-500 focus:outline-none"
              />
            </Field>
          )}

          {mode === "live" && (
            <Field label="Owner Email">
              <input
                required
                type="email"
                value={ownerEmail}
                onChange={(e) => setOwnerEmail(e.target.value)}
                placeholder="you@example.com"
                className="w-full min-h-11 rounded-lg bg-zinc-950 border border-zinc-800 px-3 text-sm text-white focus:border-emerald-500 focus:outline-none"
              />
            </Field>
          )}

          <Field
            label={mode === "live" ? "GitHub Token (PAT)" : "GitHub Token (optional)"}
            hint="Used to read repo pulse, open feedback/pentest issues, and clone private repos."
          >
            <input
              required={mode === "live"}
              type="password"
              value={githubToken}
              onChange={(e) => setGithubToken(e.target.value)}
              placeholder="ghp_... or github_pat_..."
              className="w-full min-h-11 rounded-lg bg-zinc-950 border border-zinc-800 px-3 text-sm text-white focus:border-emerald-500 focus:outline-none"
            />
          </Field>

          {mode === "live" && (
            <Field
              label="Cloudflare API Token"
              hint="Scoped to Tunnel, DNS, and Access Apps for your domain."
            >
              <input
                required
                type="password"
                value={cfToken}
                onChange={(e) => setCfToken(e.target.value)}
                placeholder="Cloudflare bearer token"
                className="w-full min-h-11 rounded-lg bg-zinc-950 border border-zinc-800 px-3 text-sm text-white focus:border-emerald-500 focus:outline-none"
              />
            </Field>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="w-full min-h-11 rounded-xl bg-emerald-500 hover:bg-emerald-400 disabled:opacity-50 text-zinc-950 font-semibold text-sm transition cursor-pointer"
          >
            {submitting
              ? "Configuring…"
              : mode === "local"
                ? "Enter Local HQ"
                : "Provision Tunnel & Open HQ"}
          </button>
        </form>
      </div>
    </div>
  );
}

function BoardView(props: {
  status: StatusResponse;
  apps: AppSummary[];
  busy: string | null;
  onRefresh: () => void;
  onOpenApp: (slug: string) => void;
  onAddApp: () => void;
  onQuickDeploy: (slug: string) => Promise<void>;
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
        <button
          type="button"
          onClick={props.onRefresh}
          className="min-h-11 px-3.5 rounded-lg border border-zinc-800 bg-zinc-900 hover:bg-zinc-800 text-sm text-zinc-200 transition cursor-pointer"
        >
          Refresh Pulse
        </button>
      </div>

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

function AppDetailView(props: {
  detail: AppDetailResponse;
  tab: AppTab;
  onTabChange: (t: AppTab) => void;
  onBack: () => void;
  onRefresh: () => void;
  notify: (kind: "ok" | "err", text: string) => void;
}) {
  const { app, deploys, scans, pulse } = props.detail;
  const [accessMode, setAccessMode] = useState<AccessMode>(app.accessMode);
  const [emails, setEmails] = useState<string[]>(app.allowlistEmails);
  const [emailInput, setEmailInput] = useState("");
  const [envKey, setEnvKey] = useState("");
  const [envVal, setEnvVal] = useState("");
  const [branch, setBranch] = useState(app.branch);
  const [issueTitle, setIssueTitle] = useState("");
  const [issueBody, setIssueBody] = useState("");
  const [issueLabel, setIssueLabel] = useState<"feedback" | "scope" | "build">("build");
  const [autoShip, setAutoShip] = useState(false);
  const [logs, setLogs] = useState<string>("");
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    setAccessMode(app.accessMode);
    setEmails(app.allowlistEmails);
  }, [app.accessMode, app.allowlistEmails]);

  const loadLogs = useCallback(async () => {
    try {
      const r = await api.logs(app.slug);
      setLogs(r.logs);
    } catch (err) {
      setLogs(err instanceof Error ? err.message : "Unable to load logs");
    }
  }, [app.slug]);

  useEffect(() => {
    if (props.tab === "logs") void loadLogs();
  }, [props.tab, loadLogs]);

  const runAction = async (label: string, fn: () => Promise<void>) => {
    setBusy(label);
    try {
      await fn();
      if (label !== "delete") props.onRefresh();
    } catch (err) {
      props.notify("err", err instanceof Error ? err.message : `${label} failed`);
      if (["deploy", "preview", "rollback"].includes(label)) props.onRefresh();
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <button
            type="button"
            onClick={props.onBack}
            className="min-h-11 px-3 rounded-lg border border-zinc-800 bg-zinc-900 hover:bg-zinc-800 text-sm text-zinc-300 cursor-pointer"
          >
            ← Back
          </button>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h1 className="text-xl font-semibold text-white truncate">{app.slug}</h1>
              <span
                className={`text-xs px-2.5 py-0.5 rounded-full border ${STATUS_STYLE[app.status]}`}
              >
                {app.status}
              </span>
            </div>
            <div className="text-xs text-zinc-400 truncate">
              {app.repo} ({app.branch})
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {app.activeSha && (
            <a
              href={app.liveUrl}
              target="_blank"
              rel="noreferrer"
              className="min-h-11 px-3.5 rounded-lg border border-zinc-800 bg-zinc-900 hover:bg-zinc-800 flex items-center text-sm text-zinc-200"
            >
              Open Live ↗
            </a>
          )}
          <button
            type="button"
            disabled={busy !== null}
            onClick={() =>
              void runAction("deploy", async () => {
                await api.deploy(app.slug, "prod");
                props.notify("ok", `Deployed ${app.slug}`);
              })
            }
            className="min-h-11 px-4 rounded-lg bg-emerald-500 hover:bg-emerald-400 disabled:opacity-50 text-zinc-950 font-semibold text-sm cursor-pointer"
          >
            {busy === "deploy" ? "Deploying…" : "Deploy"}
          </button>
          <button
            type="button"
            disabled={busy !== null || !props.detail.canRollback}
            onClick={() =>
              void runAction("rollback", async () => {
                await api.rollback(app.slug);
                props.notify("ok", `Rolled back ${app.slug}`);
              })
            }
            className="min-h-11 px-3.5 rounded-lg border border-zinc-800 bg-zinc-900 hover:bg-zinc-800 disabled:opacity-50 text-sm text-zinc-300 cursor-pointer"
          >
            Rollback
          </button>
        </div>
      </div>

      {/* Tabs */}
      <div className="flex gap-1 border-b border-zinc-800 overflow-x-auto">
        {(
          [
            ["overview", "Overview"],
            ["access", "Access"],
            ["pentest", "Pentest"],
            ["logs", "Logs"],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            onClick={() => props.onTabChange(id)}
            className={`min-h-11 px-3 sm:px-4 text-sm font-medium border-b-2 transition whitespace-nowrap cursor-pointer ${
              props.tab === id
                ? "border-emerald-400 text-white"
                : "border-transparent text-zinc-400 hover:text-zinc-200"
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {props.tab === "overview" && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
          {/* Deploys History */}
          <div className="lg:col-span-2 rounded-2xl border border-zinc-800 bg-zinc-900/50 p-5 space-y-3">
            <h2 className="font-semibold text-white">Recent Deploys & Previews</h2>
            <form
              className="flex flex-wrap gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                void runAction("preview", async () => {
                  await api.deploy(app.slug, "preview", branch.trim());
                  props.notify("ok", "Preview is ready");
                });
              }}
            >
              <input
                aria-label="Preview branch"
                required
                value={branch}
                onChange={(e) => setBranch(e.target.value)}
                className="min-h-11 flex-1 min-w-0 rounded-lg bg-zinc-950 border border-zinc-800 px-3 text-sm"
              />
              <button
                disabled={busy !== null}
                type="submit"
                className="min-h-11 rounded-lg px-4 bg-zinc-800 hover:bg-zinc-700 text-sm font-medium"
              >
                {busy === "preview" ? "Building…" : "Preview"}
              </button>
            </form>
            {deploys.length === 0 ? (
              <p className="text-sm text-zinc-400">
                Preview a branch with placeholder secrets, or deploy {app.branch} to production.
              </p>
            ) : (
              <div className="space-y-2">
                {deploys.map((d) => (
                  <div
                    key={d.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-zinc-950 border border-zinc-800 px-3 py-2.5 text-sm"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="text-xs uppercase px-2 py-0.5 rounded bg-zinc-800 text-zinc-300">
                        {d.kind}
                      </span>
                      <span className="font-mono text-xs text-zinc-300">{d.sha.slice(0, 8)}</span>
                      <span className="text-xs text-zinc-400 truncate">
                        {d.ref === d.sha ? "Rollback" : d.ref}
                      </span>
                    </div>
                    <div className="flex items-center gap-3 text-xs">
                      <span
                        className={
                          d.status === "failed"
                            ? "text-rose-300"
                            : d.status === "running"
                              ? "text-emerald-300"
                              : "text-zinc-400"
                        }
                      >
                        {d.status}
                      </span>
                      {d.status === "running" && d.url && (
                        <a
                          href={d.url}
                          target="_blank"
                          rel="noreferrer"
                          className="text-emerald-400 hover:underline"
                        >
                          Open ↗
                        </a>
                      )}
                    </div>
                    {d.log && (
                      <details className="w-full text-xs text-zinc-400">
                        <summary className="min-h-11 leading-[44px] cursor-pointer">
                          Release log{" "}
                          <time className="ml-2 text-zinc-400" dateTime={d.createdAt}>
                            {new Date(d.createdAt).toLocaleString(undefined, {
                              dateStyle: "medium",
                              timeStyle: "short",
                            })}
                          </time>
                        </summary>
                        <pre className="whitespace-pre-wrap break-words">{d.log}</pre>
                      </details>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
          {/* Trigger GitHub Issue / Agent Task */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void runAction("issue", async () => {
                const res = await api.createIssue(app.slug, {
                  title: issueTitle,
                  body: issueBody,
                  label: issueLabel,
                  autoShip,
                });
                setIssueTitle("");
                setIssueBody("");
                props.notify("ok", `Opened GitHub Issue #${res.issue.number}`);
              });
            }}
            className="rounded-2xl border border-zinc-800 bg-zinc-900/50 p-5 space-y-3"
          >
            <h2 className="font-semibold text-white">Send Feedback / Trigger Agent</h2>
            <input
              required
              value={issueTitle}
              onChange={(e) => setIssueTitle(e.target.value)}
              placeholder="What should change or be fixed?"
              className="w-full min-h-11 rounded-lg bg-zinc-950 border border-zinc-800 px-3 text-sm text-white focus:border-emerald-500 focus:outline-none"
            />
            <textarea
              rows={3}
              value={issueBody}
              onChange={(e) => setIssueBody(e.target.value)}
              placeholder="Context, expected behavior, or repro steps…"
              className="w-full rounded-lg bg-zinc-950 border border-zinc-800 p-3 text-sm text-white focus:border-emerald-500 focus:outline-none"
            />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <select
                  value={issueLabel}
                  onChange={(e) => setIssueLabel(e.target.value as "feedback" | "scope" | "build")}
                  className="min-h-11 rounded-lg bg-zinc-950 border border-zinc-800 px-3 text-sm text-zinc-200"
                >
                  <option value="feedback">feedback (log only)</option>
                  <option value="scope">scope (plan + questions)</option>
                  <option value="build">build (agent PR)</option>
                </select>
                {issueLabel === "build" && (
                  <label className="flex items-center gap-1.5 text-xs text-zinc-300 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={autoShip}
                      onChange={(e) => setAutoShip(e.target.checked)}
                    />
                    auto-ship
                  </label>
                )}
              </div>
              <button
                type="submit"
                disabled={busy !== null}
                className="min-h-11 px-4 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-zinc-950 font-semibold text-sm cursor-pointer"
              >
                Create Issue
              </button>
            </div>
          </form>

          {/* GitHub Pulse */}
          <div className="rounded-2xl border border-zinc-800 bg-zinc-900/50 p-5 space-y-3">
            <h2 className="font-semibold text-white">GitHub Pulse</h2>
            {!pulse ? (
              <p className="text-sm text-zinc-400">
                Add a GitHub token in Settings to see open issues, PRs, and CI check status.
              </p>
            ) : pulse.error ? (
              <p className="text-sm text-rose-300">{pulse.error}</p>
            ) : (
              <div className="space-y-3 text-sm">
                {pulse.openPrs.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="text-xs font-medium uppercase text-zinc-400">Open PRs</div>
                    {pulse.openPrs.map((pr) => (
                      <a
                        key={pr.number}
                        href={pr.url}
                        target="_blank"
                        rel="noreferrer"
                        className="flex items-center justify-between gap-2 rounded-lg bg-zinc-950 border border-zinc-800 px-3 py-2 hover:border-zinc-700"
                      >
                        <span className="truncate text-zinc-200">
                          #{pr.number} {pr.title}
                        </span>
                        <span
                          className={`text-xs shrink-0 ${
                            pr.checks === "passing"
                              ? "text-emerald-400"
                              : pr.checks === "failing"
                                ? "text-rose-400"
                                : "text-amber-300"
                          }`}
                        >
                          {pr.checks}
                        </span>
                      </a>
                    ))}
                  </div>
                )}

                <div className="space-y-1.5">
                  <div className="text-xs font-medium uppercase text-zinc-400">
                    Open Issues ({pulse.openIssues})
                  </div>
                  {pulse.recentIssues.length === 0 ? (
                    <div className="text-zinc-500 text-xs">All clear — no open issues.</div>
                  ) : (
                    pulse.recentIssues.map((i) => (
                      <a
                        key={i.number}
                        href={i.url}
                        target="_blank"
                        rel="noreferrer"
                        className="flex items-center justify-between gap-2 rounded-lg bg-zinc-950 border border-zinc-800 px-3 py-2 hover:border-zinc-700"
                      >
                        <span className="truncate text-zinc-200">
                          #{i.number} {i.title}
                        </span>
                        <div className="flex gap-1 shrink-0">
                          {i.labels.slice(0, 2).map((l) => (
                            <span
                              key={l}
                              className="text-[11px] px-1.5 py-0.5 rounded bg-zinc-800 text-zinc-300"
                            >
                              {l}
                            </span>
                          ))}
                        </div>
                      </a>
                    ))
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {props.tab === "access" && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
          {/* Cloudflare Access */}
          <div className="rounded-2xl border border-zinc-800 bg-zinc-900/50 p-5 space-y-4">
            <div>
              <h2 className="font-semibold text-white">Cloudflare Access Policy</h2>
              <p className="text-xs text-zinc-400 mt-0.5">
                Enforced at the Cloudflare edge — zero auth code needed in your app.
              </p>
            </div>

            <div className="grid grid-cols-3 gap-2">
              {(["private", "allowlist", "public"] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => setAccessMode(m)}
                  className={`min-h-11 rounded-lg border text-sm font-medium cursor-pointer ${
                    accessMode === m
                      ? "border-emerald-500 bg-emerald-500/15 text-emerald-200"
                      : "border-zinc-800 bg-zinc-950 text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  {ACCESS_LABEL[m]}
                </button>
              ))}
            </div>

            {accessMode === "allowlist" && (
              <div className="space-y-2">
                <div className="flex gap-2">
                  <input
                    type="email"
                    value={emailInput}
                    onChange={(e) => setEmailInput(e.target.value)}
                    placeholder="friend@example.com"
                    className="flex-1 min-h-11 rounded-lg bg-zinc-950 border border-zinc-800 px-3 text-sm text-white"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      const clean = emailInput.trim().toLowerCase();
                      if (clean && !emails.includes(clean)) setEmails([...emails, clean]);
                      setEmailInput("");
                    }}
                    className="min-h-11 px-4 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-sm text-white cursor-pointer"
                  >
                    Add
                  </button>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {emails.map((email) => (
                    <span
                      key={email}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-zinc-950 border border-zinc-800 text-xs text-zinc-200"
                    >
                      {email}
                      <button
                        type="button"
                        onClick={() => setEmails(emails.filter((e) => e !== email))}
                        className="min-h-11 min-w-11 text-zinc-400 hover:text-rose-400 cursor-pointer"
                      >
                        ×
                      </button>
                    </span>
                  ))}
                </div>
              </div>
            )}

            <button
              type="button"
              disabled={busy !== null}
              onClick={() =>
                void runAction("access", async () => {
                  if (
                    accessMode !== "private" &&
                    !window.confirm(
                      accessMode === "public"
                        ? "Allow anyone to open this app?"
                        : "Allow the listed people to open this app?",
                    )
                  )
                    return;
                  await api.setAccess(app.slug, accessMode, emails);
                  props.notify("ok", `Access updated to ${ACCESS_LABEL[accessMode]}`);
                })
              }
              className="min-h-11 px-4 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-zinc-950 font-semibold text-sm cursor-pointer"
            >
              Save Access Policy
            </button>
          </div>

          {/* Encrypted Secrets */}
          <div className="rounded-2xl border border-zinc-800 bg-zinc-900/50 p-5 space-y-4">
            <div>
              <h2 className="font-semibold text-white">Encrypted Secrets</h2>
              <p className="text-xs text-zinc-400 mt-0.5">
                AES-256-GCM at rest. Write-only — plaintext values are never returned.
              </p>
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (!envKey.trim()) return;
                void runAction("env", async () => {
                  await api.setEnv(app.slug, { [envKey.trim()]: envVal }, []);
                  setEnvKey("");
                  setEnvVal("");
                  props.notify("ok", `Saved secret ${envKey.trim()}`);
                });
              }}
              className="flex flex-col sm:flex-row gap-2"
            >
              <input
                required
                value={envKey}
                onChange={(e) => setEnvKey(e.target.value)}
                placeholder="KEY_NAME"
                className="sm:w-44 min-h-11 rounded-lg bg-zinc-950 border border-zinc-800 px-3 text-sm font-mono text-white"
              />
              <input
                required
                type="password"
                value={envVal}
                onChange={(e) => setEnvVal(e.target.value)}
                placeholder="secret value"
                className="flex-1 min-h-11 rounded-lg bg-zinc-950 border border-zinc-800 px-3 text-sm text-white"
              />
              <button
                type="submit"
                className="min-h-11 px-4 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-sm font-medium text-white cursor-pointer"
              >
                Set
              </button>
            </form>

            <div className="space-y-1.5">
              {app.envKeys.length === 0 ? (
                <div className="text-xs text-zinc-500">No secrets stored for this app.</div>
              ) : (
                app.envKeys.map((k) => (
                  <div
                    key={k}
                    className="flex items-center justify-between rounded-lg bg-zinc-950 border border-zinc-800 px-3 py-2 text-xs font-mono"
                  >
                    <span className="text-zinc-200">{k}</span>
                    <button
                      type="button"
                      onClick={() =>
                        void runAction("unset", async () => {
                          await api.setEnv(app.slug, {}, [k]);
                          props.notify("ok", `Removed ${k}`);
                        })
                      }
                      className="text-rose-400 hover:text-rose-300 cursor-pointer"
                    >
                      Remove
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>

          <div className="lg:col-span-2 flex justify-end">
            <button
              type="button"
              onClick={() => {
                if (!window.confirm(`Delete "${app.slug}" and stop its container?`)) return;
                void runAction("delete", async () => {
                  await api.deleteApp(app.slug);
                  props.notify("ok", `Deleted ${app.slug}`);
                  props.onBack();
                });
              }}
              className="min-h-11 px-4 rounded-lg border border-rose-500/40 bg-rose-500/10 hover:bg-rose-500/20 text-sm text-rose-300 cursor-pointer"
            >
              Delete App
            </button>
          </div>
        </div>
      )}

      {props.tab === "pentest" && (
        <div className="space-y-4">
          <div className="rounded-2xl border border-zinc-800 bg-zinc-900/50 p-5 flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="font-semibold text-white">Isolated Kali + LLM Pentest</h2>
              <p className="text-xs text-zinc-400 mt-0.5">
                Spins up a throwaway container + scanner on a zero-egress internal Docker network.
                Never touches prod data or real secrets.
              </p>
            </div>
            <button
              type="button"
              disabled={busy !== null}
              onClick={() =>
                void runAction("pentest", async () => {
                  const { scan } = await api.pentest(app.slug);
                  if (scan.status === "failed") throw new Error("Scan failed. Check scan history.");
                  props.notify("ok", `Pentest complete for ${app.slug}`);
                })
              }
              className="min-h-11 px-4 rounded-lg bg-emerald-500 hover:bg-emerald-400 disabled:opacity-50 text-zinc-950 font-semibold text-sm cursor-pointer"
            >
              {busy === "pentest" ? "Scanning…" : "Run Pentest"}
            </button>
          </div>

          {scans.length === 0 ? (
            <div className="rounded-2xl border border-zinc-800 bg-zinc-900/30 p-8 text-center text-sm text-zinc-400">
              No pentest scans yet. Configure your OpenAI-compatible model (e.g. Qwen4 uncensored)
              in Settings and run a scan.
            </div>
          ) : (
            scans.map((scan) => (
              <div
                key={scan.id}
                className="rounded-2xl border border-zinc-800 bg-zinc-900/50 p-5 space-y-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-xs text-zinc-400">{scan.id}</span>
                    <span className="font-medium text-white">{scan.model}</span>
                  </div>
                  <span className="text-xs px-2.5 py-0.5 rounded-full bg-zinc-950 border border-zinc-800 text-zinc-300">
                    {scan.status} · {scan.findings.length} findings
                  </span>
                </div>

                {scan.findings.map((f, idx) => (
                  <div
                    key={`${scan.id}-${f.severity}-${f.title}`}
                    className="rounded-xl bg-zinc-950 border border-zinc-800 p-4 space-y-2 text-sm"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="font-medium text-white">
                        <span className="uppercase text-xs mr-2 px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300">
                          {f.severity}
                        </span>
                        {f.title}
                      </div>
                      {f.issueUrl ? (
                        <a
                          href={f.issueUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="text-xs text-emerald-400 hover:underline"
                        >
                          Issue Opened ↗
                        </a>
                      ) : (
                        <div className="flex gap-2">
                          <button
                            type="button"
                            onClick={() =>
                              void runAction("finding-issue", async () => {
                                await api.scanFindingIssue(app.slug, scan.id, idx, false);
                                props.notify("ok", "Opened security issue");
                              })
                            }
                            className="min-h-9 px-3 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-xs text-zinc-200 cursor-pointer"
                          >
                            Open Issue
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              void runAction("finding-build", async () => {
                                await api.scanFindingIssue(app.slug, scan.id, idx, true);
                                props.notify("ok", "Opened security issue with build label");
                              })
                            }
                            className="min-h-9 px-3 rounded-lg bg-emerald-500/20 border border-emerald-500/40 text-xs text-emerald-300 cursor-pointer"
                          >
                            Auto-Fix Issue
                          </button>
                        </div>
                      )}
                    </div>
                    {f.summary && <p className="text-xs text-zinc-300">{f.summary}</p>}
                    {f.repro && (
                      <pre className="text-xs font-mono bg-zinc-900 rounded-lg p-2.5 overflow-x-auto text-zinc-300">
                        {f.repro}
                      </pre>
                    )}
                    {f.fix && <p className="text-xs text-emerald-300/90">Fix: {f.fix}</p>}
                  </div>
                ))}
              </div>
            ))
          )}
        </div>
      )}

      {props.tab === "logs" && (
        <div className="rounded-2xl border border-zinc-800 bg-zinc-900/50 p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="font-semibold text-white text-sm">Container Logs</h2>
            <button
              type="button"
              onClick={() => void loadLogs()}
              className="min-h-10 px-3 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-xs text-zinc-200 cursor-pointer"
            >
              Refresh
            </button>
          </div>
          <pre className="rounded-xl bg-zinc-950 border border-zinc-800 p-4 text-xs font-mono text-zinc-300 overflow-x-auto max-h-[60vh] whitespace-pre-wrap">
            {logs || "No logs available."}
          </pre>
        </div>
      )}
    </div>
  );
}

function SettingsView(props: {
  status: StatusResponse;
  onSaved: () => void;
  onNewCreds: (creds: { apiToken: string; webhookSecret: string }) => void;
  notify: (kind: "ok" | "err", text: string) => void;
}) {
  const [baseUrl, setBaseUrl] = useState(props.status.pentest.baseUrl);
  const [model, setModel] = useState(props.status.pentest.model);
  const [image, setImage] = useState(props.status.pentest.image);
  const [apiKey, setApiKey] = useState("");

  const [githubToken, setGithubToken] = useState("");
  const [saving, setSaving] = useState(false);

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      await api.saveSettings({
        pentestBaseUrl: baseUrl,
        pentestModel: model,
        pentestImage: image,
        pentestApiKey: apiKey || undefined,

        githubToken: githubToken || undefined,
      });
      setApiKey("");
      setGithubToken("");
      props.notify("ok", "Settings saved");
      props.onSaved();
    } catch (err) {
      props.notify("err", err instanceof Error ? err.message : "Failed to save settings");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="max-w-2xl space-y-5">
      <h1 className="text-xl font-semibold text-white">Settings</h1>
      <form
        onSubmit={save}
        className="rounded-2xl border border-zinc-800 bg-zinc-900/50 p-5 space-y-4"
      >
        <h2 className="font-semibold text-white">Pentest LLM (OpenAI-Compatible)</h2>
        <Field
          label="API Base URL"
          hint="Works with Ollama, vLLM, OpenRouter, or any OpenAI-compatible server."
        >
          <input
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
            placeholder="http://host.docker.internal:11434/v1"
            className="w-full min-h-11 rounded-lg bg-zinc-950 border border-zinc-800 px-3 text-sm text-white"
          />
        </Field>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <Field label="Model ID">
            <input
              value={model}
              onChange={(e) => setModel(e.target.value)}
              placeholder="qwen4-uncensored"
              className="w-full min-h-11 rounded-lg bg-zinc-950 border border-zinc-800 px-3 text-sm text-white"
            />
          </Field>
          <Field label="Scanner Docker Image">
            <input
              value={image}
              onChange={(e) => setImage(e.target.value)}
              className="w-full min-h-11 rounded-lg bg-zinc-950 border border-zinc-800 px-3 text-sm font-mono text-white"
            />
          </Field>
        </div>
        <Field label={`API Key ${props.status.pentest.hasApiKey ? "(configured)" : "(optional)"}`}>
          <input
            type="password"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            placeholder="Leave blank to keep existing"
            className="w-full min-h-11 rounded-lg bg-zinc-950 border border-zinc-800 px-3 text-sm text-white"
          />
        </Field>
        <p className="text-xs text-zinc-400">
          Live access changes check the running container and release health before widening access.
          Run optional scans from the app page.
        </p>
        <div className="pt-3 border-t border-zinc-800 space-y-3">
          <h2 className="font-semibold text-white">GitHub Integration</h2>
          <Field
            label={`GitHub PAT ${props.status.hasGithub ? "(connected)" : "(not connected)"}`}
            hint={`Webhook endpoint: ${props.status.mode === "live" ? `https://hq.${props.status.domain}` : `${window.location.origin}`}/api/webhooks/github (events: push, pull_request)`}
          >
            <input
              type="password"
              value={githubToken}
              onChange={(e) => setGithubToken(e.target.value)}
              placeholder="Paste new token to update"
              className="w-full min-h-11 rounded-lg bg-zinc-950 border border-zinc-800 px-3 text-sm text-white"
            />
          </Field>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={async () => {
                if (
                  !window.confirm(
                    "Rotate this credential? The old value will stop working immediately.",
                  )
                )
                  return;
                try {
                  const res = await api.saveSettings({ rotateApiToken: true });
                  if (res.apiToken) {
                    props.onNewCreds({ apiToken: res.apiToken, webhookSecret: "(unchanged)" });
                  }
                } catch (err) {
                  props.notify("err", err instanceof Error ? err.message : "Rotation failed");
                }
              }}
              className="min-h-11 px-4 rounded-lg border border-zinc-800 bg-zinc-950 hover:bg-zinc-800 text-sm text-zinc-300 cursor-pointer"
            >
              Rotate CLI Token
            </button>
            <button
              type="button"
              onClick={async () => {
                if (
                  !window.confirm(
                    "Rotate this credential? The old value will stop working immediately.",
                  )
                )
                  return;
                try {
                  const res = await api.saveSettings({ rotateWebhookSecret: true });
                  if (res.webhookSecret) {
                    props.onNewCreds({
                      apiToken: "(unchanged)",
                      webhookSecret: res.webhookSecret,
                    });
                  }
                } catch (err) {
                  props.notify("err", err instanceof Error ? err.message : "Rotation failed");
                }
              }}
              className="min-h-11 px-4 rounded-lg border border-zinc-800 bg-zinc-950 hover:bg-zinc-800 text-sm text-zinc-300 cursor-pointer"
            >
              Rotate Webhook Secret
            </button>
          </div>
          <button
            type="submit"
            disabled={saving}
            className="min-h-11 px-5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-zinc-950 font-semibold text-sm cursor-pointer"
          >
            {saving ? "Saving…" : "Save Settings"}
          </button>
        </div>
      </form>
    </div>
  );
}

function AddAppModal(props: {
  hasGithub: boolean;
  onClose: () => void;
  onCreated: (slug: string) => void;
  notify: (kind: "ok" | "err", text: string) => void;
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
      await api.createApp({ slug: slug.trim(), repo: repo.trim(), branch, port: Number(port) });
      props.onCreated(slug.trim());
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
                className="w-full min-h-11 rounded-lg bg-zinc-950 border border-zinc-800 px-3 text-sm text-white"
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
              className="w-full min-h-11 rounded-lg bg-zinc-950 border border-zinc-800 px-3 text-sm text-white"
            />
          </Field>
          <Field label="GitHub Repository">
            <input
              required
              value={repo}
              onChange={(e) => setRepo(e.target.value)}
              placeholder="owner/my-app"
              className="w-full min-h-11 rounded-lg bg-zinc-950 border border-zinc-800 px-3 text-sm text-white"
            />
          </Field>

          <div className="grid grid-cols-2 gap-3">
            <Field label="App Slug">
              <input
                required
                value={slug}
                onChange={(e) => setSlug(e.target.value)}
                placeholder="my-app"
                className="w-full min-h-11 rounded-lg bg-zinc-950 border border-zinc-800 px-3 text-sm text-white"
              />
            </Field>
            <Field label="Container Port">
              <input
                required
                type="number"
                value={port}
                onChange={(e) => setPort(e.target.value)}
                className="w-full min-h-11 rounded-lg bg-zinc-950 border border-zinc-800 px-3 text-sm text-white"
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

function Field(props: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="block space-y-1.5">
      <div className="text-xs font-medium text-zinc-300">{props.label}</div>
      {props.children}
      {props.hint && <div className="text-[11px] text-zinc-500">{props.hint}</div>}
    </div>
  );
}
