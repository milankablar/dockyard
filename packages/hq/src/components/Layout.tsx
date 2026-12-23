import type { DockyardMode } from "@dockyard/core";
import { Anchor, Inbox, KeyRound, LayoutGrid, Settings, Users } from "lucide-react";
import { type ReactNode, useState } from "react";
import { ApiError, api } from "../lib/api.ts";
import { Link, useRouter } from "../lib/router.tsx";
import { Badge, Button, CopyButton, Modal, StatusDot } from "./Ui.tsx";

const NAV_ITEMS = [
  { to: "/", label: "Apps", icon: LayoutGrid },
  { to: "/groups", label: "People", icon: Users },
  { to: "/feedback", label: "Feedback", icon: Inbox },
  { to: "/settings", label: "Settings", icon: Settings },
] as const;

export function Layout({
  mode,
  domain,
  doctorHealthy,
  recoveryKeyConfirmed,
  onRecoveryKeyConfirmed,
  children,
}: {
  mode: DockyardMode;
  domain: string;
  doctorHealthy: boolean | null;
  recoveryKeyConfirmed: boolean;
  onRecoveryKeyConfirmed: () => Promise<void>;
  children: ReactNode;
}) {
  const { pathname } = useRouter();
  const [showKeyModal, setShowKeyModal] = useState(false);
  const [recoveryKey, setRecoveryKey] = useState<string | null>(null);
  const [keyBusy, setKeyBusy] = useState(false);
  const [keyError, setKeyError] = useState<string | null>(null);

  const isActive = (to: string) => {
    if (to === "/") {
      return pathname === "/" || pathname.startsWith("/apps/");
    }
    return pathname === to || pathname.startsWith(`${to}/`);
  };

  const openRecoveryModal = async () => {
    setShowKeyModal(true);
    setKeyError(null);
    setKeyBusy(true);
    try {
      const res = await api.getRecoveryKey();
      setRecoveryKey(res.recoveryKey);
    } catch (err) {
      if (err instanceof ApiError && err.status === 410) {
        setRecoveryKey(null);
        await onRecoveryKeyConfirmed();
        setShowKeyModal(false);
      } else {
        setKeyError(err instanceof ApiError ? err.message : "Failed to load recovery key.");
      }
    } finally {
      setKeyBusy(false);
    }
  };

  const confirmRecoveryKey = async () => {
    setKeyBusy(true);
    setKeyError(null);
    try {
      await api.confirmRecoveryKey();
      setRecoveryKey(null);
      setShowKeyModal(false);
      await onRecoveryKeyConfirmed();
    } catch (err) {
      setKeyError(err instanceof ApiError ? err.message : "Failed to seal recovery key.");
    } finally {
      setKeyBusy(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#090d16] text-slate-100">
      {/* Desktop Sidebar */}
      <aside className="fixed inset-y-0 left-0 z-30 hidden w-60 flex-col border-r border-slate-800/90 bg-[#0b101b] md:flex">
        <div className="flex items-center gap-2.5 border-b border-slate-800/80 px-5 py-4">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg border border-sky-500/30 bg-sky-500/10 text-sky-400">
            <Anchor className="h-4 w-4" />
          </div>
          <div className="min-w-0">
            <div className="text-sm font-semibold tracking-tight text-slate-100">Dockyard HQ</div>
            <div className="truncate font-mono text-[11px] text-slate-400">{domain}</div>
          </div>
        </div>

        <nav className="flex-1 space-y-1 p-3" aria-label="Primary navigation">
          {NAV_ITEMS.map(({ to, label, icon: Icon }) => {
            const active = isActive(to);
            return (
              <Link
                key={to}
                to={to}
                aria-current={active ? "page" : undefined}
                className={`flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm font-medium transition-colors ${
                  active
                    ? "border border-slate-700/80 bg-slate-800/80 text-white"
                    : "border border-transparent text-slate-400 hover:bg-slate-800/40 hover:text-slate-100"
                }`}
              >
                <Icon className={`h-4 w-4 ${active ? "text-sky-400" : "text-slate-500"}`} />
                <span>{label}</span>
              </Link>
            );
          })}
        </nav>

        <div className="border-t border-slate-800/80 p-4">
          <div className="flex items-center justify-between gap-2">
            <Badge tone={mode === "cloudflare" ? "sky" : "neutral"}>
              {mode === "cloudflare" ? "Live Domain" : "Local Mode"}
            </Badge>
            <Link
              to="/settings#health"
              className="inline-flex items-center gap-1.5 text-xs text-slate-400 hover:text-slate-200"
            >
              <StatusDot
                tone={doctorHealthy === null ? "slate" : doctorHealthy ? "emerald" : "amber"}
              />
              <span>{doctorHealthy === false ? "Check Health" : "Healthy"}</span>
            </Link>
          </div>
        </div>
      </aside>

      {/* Mobile Top Header */}
      <header className="sticky top-0 z-30 flex items-center justify-between border-b border-slate-800/90 bg-[#0b101b]/95 px-4 py-3 backdrop-blur-sm md:hidden">
        <Link to="/" className="flex items-center gap-2">
          <div className="flex h-7 w-7 items-center justify-center rounded-lg border border-sky-500/30 bg-sky-500/10 text-sky-400">
            <Anchor className="h-4 w-4" />
          </div>
          <span className="text-sm font-semibold text-slate-100">Dockyard HQ</span>
        </Link>
        <Badge tone={mode === "cloudflare" ? "sky" : "neutral"}>
          {mode === "cloudflare" ? domain : "*.localhost"}
        </Badge>
      </header>

      {/* Main Content */}
      <main className="min-h-screen pb-20 md:pb-8 md:pl-60">
        {!recoveryKeyConfirmed && (
          <div
            data-testid="recovery-key-banner"
            className="border-b border-amber-500/30 bg-amber-500/10 px-4 py-2.5 sm:px-6 lg:px-8"
          >
            <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2 text-xs text-amber-100">
                <KeyRound className="h-4 w-4 shrink-0 text-amber-300" />
                <span>
                  <strong>Back up your vault recovery key (shown once)</strong> — store it in your
                  password manager to recover encrypted app secrets.
                </span>
              </div>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => void openRecoveryModal()}
                data-testid="open-recovery-key-modal"
              >
                <KeyRound className="h-3.5 w-3.5 text-amber-300" />
                <span>Back Up Key</span>
              </Button>
            </div>
          </div>
        )}

        <div className="mx-auto max-w-6xl px-4 py-6 sm:px-6 lg:px-8">{children}</div>
      </main>

      {/* Mobile Bottom Navigation (4 items) */}
      <nav
        aria-label="Mobile navigation"
        className="fixed inset-x-0 bottom-0 z-30 grid grid-cols-4 border-t border-slate-800/90 bg-[#0b101b]/95 px-1 py-1.5 backdrop-blur-sm md:hidden"
      >
        {NAV_ITEMS.map(({ to, label, icon: Icon }) => {
          const active = isActive(to);
          return (
            <Link
              key={to}
              to={to}
              aria-current={active ? "page" : undefined}
              className={`flex flex-col items-center justify-center gap-0.5 rounded-lg py-1.5 text-[10px] font-medium ${
                active ? "text-sky-400" : "text-slate-400"
              }`}
            >
              <Icon className="h-4 w-4" />
              <span className="truncate">{label}</span>
            </Link>
          );
        })}
      </nav>

      {/* One-time Recovery Key Modal */}
      <Modal
        open={showKeyModal}
        title="Vault Recovery Key"
        subtitle="Save this age private key in your password manager. Once confirmed, it is permanently sealed from HTTP access."
        onClose={() => setShowKeyModal(false)}
      >
        <div className="space-y-4" data-testid="recovery-key-modal">
          {keyError && (
            <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
              {keyError}
            </div>
          )}
          {recoveryKey ? (
            <>
              <div className="flex items-center justify-between text-xs text-slate-400">
                <span>Master age private key</span>
                <CopyButton text={recoveryKey} label="Copy Key" />
              </div>
              <pre
                data-testid="recovery-key-value"
                className="overflow-x-auto rounded-lg border border-slate-800 bg-slate-950 p-3 font-mono text-xs text-emerald-300 select-all"
              >
                {recoveryKey}
              </pre>
            </>
          ) : (
            <div className="text-xs text-slate-400">
              {keyBusy ? "Loading recovery key..." : "Recovery key unavailable."}
            </div>
          )}
          <div className="flex justify-end gap-2 pt-2">
            <Button variant="ghost" onClick={() => setShowKeyModal(false)}>
              Later
            </Button>
            <Button
              variant="emerald"
              disabled={keyBusy || !recoveryKey}
              onClick={() => void confirmRecoveryKey()}
              data-testid="confirm-recovery-key-button"
            >
              <span>{keyBusy ? "Sealing..." : "I saved it safely"}</span>
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
