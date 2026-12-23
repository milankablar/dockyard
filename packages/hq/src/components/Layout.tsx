import type { DockyardMode } from "@dockyard/core";
import { Activity, Anchor, Inbox, LayoutGrid, Settings, Users } from "lucide-react";
import type { ReactNode } from "react";
import { Link, useRouter } from "../lib/router.tsx";
import { Badge, StatusDot } from "./Ui.tsx";

const NAV_ITEMS = [
  { to: "/", label: "Apps", icon: LayoutGrid },
  { to: "/groups", label: "Address Book", icon: Users },
  { to: "/feedback", label: "Feedback", icon: Inbox },
  { to: "/doctor", label: "Doctor", icon: Activity },
  { to: "/settings", label: "Settings", icon: Settings },
] as const;

export function Layout({
  mode,
  domain,
  doctorHealthy,
  children,
}: {
  mode: DockyardMode;
  domain: string;
  doctorHealthy: boolean | null;
  children: ReactNode;
}) {
  const { pathname } = useRouter();

  const isActive = (to: string) => {
    if (to === "/") {
      return pathname === "/" || pathname.startsWith("/apps/");
    }
    return pathname === to || pathname.startsWith(`${to}/`);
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
              to="/doctor"
              className="inline-flex items-center gap-1.5 text-xs text-slate-400 hover:text-slate-200"
            >
              <StatusDot
                tone={doctorHealthy === null ? "slate" : doctorHealthy ? "emerald" : "amber"}
              />
              <span>{doctorHealthy === false ? "Check Doctor" : "Healthy"}</span>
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
        <div className="mx-auto max-w-6xl px-4 py-6 sm:px-6 lg:px-8">{children}</div>
      </main>

      {/* Mobile Bottom Navigation */}
      <nav
        aria-label="Mobile navigation"
        className="fixed inset-x-0 bottom-0 z-30 grid grid-cols-5 border-t border-slate-800/90 bg-[#0b101b]/95 px-1 py-1.5 backdrop-blur-sm md:hidden"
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
              <span className="truncate">{label.split(" ")[0]}</span>
            </Link>
          );
        })}
      </nav>
    </div>
  );
}
