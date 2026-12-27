import { useCallback, useEffect, useRef, useState } from "react";
import type { PublicFeedbackRecord } from "../src/types.ts";
import { AppDetailView, type AppTab } from "./AppDetail.tsx";
import {
  ApiError,
  type AppDetailResponse,
  type AppSummary,
  api,
  type StatusResponse,
} from "./api.ts";
import { AddAppModal, BoardView } from "./components.tsx";
import { SettingsView } from "./Settings.tsx";
import { LiveHandoffView, SetupView } from "./Setup.tsx";

type View = "board" | "app" | "settings";

export function App() {
  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [apps, setApps] = useState<AppSummary[]>([]);
  const [feedback, setFeedback] = useState<PublicFeedbackRecord[]>([]);
  const [view, setView] = useState<View>("board");
  const [selectedSlug, setSelectedSlug] = useState<string | null>(null);
  const [detail, setDetail] = useState<AppDetailResponse | null>(null);
  const [appTab, setAppTab] = useState<AppTab>("overview");
  const [showAddModal, setShowAddModal] = useState(false);
  const [toast, setToast] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [loading, setLoading] = useState(true);
  const [authBlocked, setAuthBlocked] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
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
          const [res, fb] = await Promise.all([
            api.apps(withPulse && s.hasGithub),
            api.publicFeedback().catch(() => ({ items: [] })),
          ]);
          setApps(res.apps);
          setFeedback(fb.items);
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

  const syncGithub = async () => {
    setSyncing(true);
    try {
      const r = await api.syncApps();
      const detail =
        r.deploying.length && r.needsEnv.length
          ? `${r.deploying.length} deploying, ${r.needsEnv.length} needs env`
          : r.deploying.length
            ? "deploying"
            : "needs env";
      const parts = [
        r.added.length ? `${r.added.length} added (${detail})` : "",
        r.webhooksWired?.length ? `${r.webhooksWired.length} webhook(s) wired` : "",
      ].filter(Boolean);
      notify(
        "ok",
        parts.length ? `Synced: ${parts.join(", ")}` : "All dockyard-tagged repos are synced",
      );
      await refreshBoard(true);
    } catch (err) {
      notify("err", err instanceof Error ? err.message : "GitHub sync failed");
    } finally {
      setSyncing(false);
    }
  };

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center text-sm text-zinc-400">
        Loading Dockyard HQ…
      </div>
    );
  }
  if (liveHandoff) return <LiveHandoffView handoff={liveHandoff} />;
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
  if (!status) {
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
  }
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
            {(
              [
                ["board", "Apps"],
                ["settings", "Settings"],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setView(id)}
                className={`px-3 py-1.5 rounded-lg text-sm font-medium transition cursor-pointer ${
                  view === id
                    ? "bg-zinc-800 text-white"
                    : "text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900"
                }`}
              >
                {label}
              </button>
            ))}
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
            feedback={feedback}
            busy={busy}
            syncing={syncing}
            onSync={() => void syncGithub()}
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
            notify={notify}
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
            status={status}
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
          onCreated={(slug, warning) => {
            setShowAddModal(false);
            notify("ok", warning ? `Added ${slug} (webhook: ${warning})` : `Added ${slug}`);
            void refreshBoard(true);
          }}
          notify={notify}
        />
      )}
    </div>
  );
}
