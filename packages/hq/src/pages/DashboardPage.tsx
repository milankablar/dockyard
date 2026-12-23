import type { DeployGate } from "@dockyard/core";
import {
  Activity,
  AlertTriangle,
  ExternalLink,
  Globe,
  HardDrive,
  Lock,
  Plus,
  ShieldAlert,
  Sparkles,
  Users,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { AddAppModal } from "../components/AddAppModal.tsx";
import { Badge, Button, EmptyState, Panel, StatusDot } from "../components/Ui.tsx";
import { ApiError, type AppSummary, api, type DoctorResponse } from "../lib/api.ts";
import { formatNumber, formatRelativeTime, shortSha } from "../lib/format.ts";
import { Link, useRouter } from "../lib/router.tsx";

export function DashboardPage({ defaultDeployGate }: { defaultDeployGate: DeployGate }) {
  const { navigate } = useRouter();
  const [apps, setApps] = useState<AppSummary[]>([]);
  const [doctor, setDoctor] = useState<DoctorResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showAddModal, setShowAddModal] = useState(false);
  const [addModalTab, setAddModalTab] = useState<"starter" | "existing">("starter");

  const loadAll = useCallback(async () => {
    setError(null);
    try {
      const [appsRes, doctorRes] = await Promise.all([
        api.listApps(),
        api.getDoctor().catch(() => null),
      ]);
      setApps(appsRes.apps);
      setDoctor(doctorRes);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to load dashboard.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const openAddModal = (tab: "starter" | "existing" = "starter") => {
    setAddModalTab(tab);
    setShowAddModal(true);
  };

  const liveCount = apps.filter((a) => a.status === "live").length;
  const total24hReqs = apps.reduce((sum, a) => sum + a.metrics24h.requests, 0);
  const total24h5xx = apps.reduce((sum, a) => sum + a.metrics24h.status5xx, 0);
  const errRate5xx =
    total24hReqs > 0 ? `${((total24h5xx / total24hReqs) * 100).toFixed(2)}%` : "0.00%";
  const diskPct = doctor?.diskUsage ? `${doctor.diskUsage.usedPercent.toFixed(1)}%` : "—";

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-white">Apps</h1>
          <p className="mt-0.5 text-xs text-slate-400">
            Build, preview, and ship personal apps with zero open ports.
          </p>
        </div>
        <Button
          variant="primary"
          onClick={() => openAddModal("starter")}
          data-testid="add-app-button"
        >
          <Plus className="h-4 w-4" />
          <span>Add App</span>
        </Button>
      </div>

      {/* Compact KPI Bar */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Panel className="p-4">
          <div className="text-[11px] font-medium uppercase tracking-wider text-slate-400">
            Live Apps
          </div>
          <div className="mt-1.5 flex items-baseline gap-2">
            <span className="font-mono text-2xl font-semibold text-white">{liveCount}</span>
            <span className="text-xs text-slate-500">/ {apps.length} total</span>
          </div>
        </Panel>

        <Panel className="p-4">
          <div className="text-[11px] font-medium uppercase tracking-wider text-slate-400">
            24h Requests
          </div>
          <div className="mt-1.5 font-mono text-2xl font-semibold text-white">
            {formatNumber(total24hReqs)}
          </div>
          <div className="mt-0.5 text-[11px] text-slate-500">
            5xx rate:{" "}
            <span className={total24h5xx > 0 ? "text-rose-400" : "text-emerald-400"}>
              {errRate5xx}
            </span>
          </div>
        </Panel>

        <Panel className="p-4">
          <div className="flex items-center justify-between text-[11px] font-medium uppercase tracking-wider text-slate-400">
            <span>Disk Usage</span>
            <HardDrive className="h-3.5 w-3.5 text-slate-500" />
          </div>
          <div className="mt-1.5 font-mono text-2xl font-semibold text-white">{diskPct}</div>
          <div className="mt-0.5 text-[11px] text-slate-500">Docker + data volume</div>
        </Panel>

        <Link to="/settings#health" className="block">
          <Panel className="h-full p-4 transition-colors hover:border-slate-700">
            <div className="flex items-center justify-between text-[11px] font-medium uppercase tracking-wider text-slate-400">
              <span>System Health</span>
              <Activity className="h-3.5 w-3.5 text-slate-500" />
            </div>
            <div className="mt-2 flex items-center gap-2">
              <StatusDot tone={doctor === null ? "slate" : doctor.ok ? "emerald" : "amber"} />
              <span className="text-sm font-semibold text-white">
                {doctor === null ? "Checking..." : doctor.ok ? "All Systems Go" : "Needs Attention"}
              </span>
            </div>
            <div className="mt-1 text-[11px] text-slate-500">
              {doctor
                ? `${doctor.checks.filter((c) => c.ok).length}/${doctor.checks.length} checks`
                : "View diagnostics"}
            </div>
          </Panel>
        </Link>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-4 py-2.5 text-xs text-rose-200">
          {error}
        </div>
      )}

      {/* Apps Grid */}
      {loading ? (
        <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
          {[1, 2, 3].map((i) => (
            <Panel key={i} className="h-48 animate-pulse p-5">
              <div className="h-4 w-32 rounded bg-slate-800" />
              <div className="mt-3 h-3 w-48 rounded bg-slate-800/70" />
            </Panel>
          ))}
        </div>
      ) : apps.length === 0 ? (
        <EmptyState
          icon={<Sparkles className="h-5 w-5 text-sky-400" />}
          title="No apps yet"
          description="Create your first app from a starter template or connect an existing GitHub repository."
          action={
            <div className="flex flex-wrap justify-center gap-2">
              <Button variant="secondary" onClick={() => openAddModal("existing")}>
                Connect Existing Repo
              </Button>
              <Button variant="primary" onClick={() => openAddModal("starter")}>
                <Plus className="h-4 w-4" />
                <span>Create First App</span>
              </Button>
            </div>
          }
        />
      ) : (
        <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
          {apps.map((app) => {
            const isLive = app.status === "live";
            const isFailed = app.latestDeployment?.status === "failed";
            return (
              <Panel
                key={app.id}
                className="flex flex-col justify-between p-5 transition-colors hover:border-slate-700"
              >
                <div className="space-y-3">
                  <div className="flex items-start justify-between gap-2">
                    <Link
                      to={`/apps/${app.slug}`}
                      data-testid={`app-card-${app.slug}`}
                      className="group min-w-0"
                    >
                      <div className="flex items-center gap-2">
                        <StatusDot tone={isLive ? "emerald" : isFailed ? "rose" : "amber"} />
                        <h2 className="truncate text-base font-semibold text-white group-hover:text-sky-300">
                          {app.slug}
                        </h2>
                      </div>
                      <div className="mt-0.5 truncate font-mono text-[11px] text-slate-500">
                        {app.repoOwner}/{app.repoName} · {shortSha(app.liveSha)}
                      </div>
                    </Link>

                    <VisibilityPill visibility={app.visibility} />
                  </div>

                  {/* Clickable Live URL */}
                  <a
                    href={app.appUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex max-w-full items-center gap-1.5 truncate rounded-md border border-slate-800 bg-[#090d16] px-2.5 py-1 font-mono text-xs text-sky-300 hover:border-sky-500/40"
                  >
                    <span className="truncate">{app.domain}</span>
                    <ExternalLink className="h-3 w-3 shrink-0 text-slate-500" />
                  </a>

                  {/* Alerts & Metadata Badges */}
                  {(app.pendingExposure || app.openPentestCount > 0 || app.db === "sqlite") && (
                    <div className="flex flex-wrap gap-1.5">
                      {app.pendingExposure && (
                        <Badge tone="amber">
                          <AlertTriangle className="h-3 w-3" />
                          <span>Exposure approval needed</span>
                        </Badge>
                      )}
                      {app.openPentestCount > 0 && (
                        <Badge tone="rose">
                          <ShieldAlert className="h-3 w-3" />
                          <span>
                            {app.openPentestCount} finding{app.openPentestCount === 1 ? "" : "s"}
                          </span>
                        </Badge>
                      )}
                      {app.db === "sqlite" && <Badge tone="neutral">SQLite</Badge>}
                    </div>
                  )}

                  {/* Compact 24h Stats */}
                  <div className="grid grid-cols-3 gap-2 rounded-lg border border-slate-800/80 bg-[#090d16] px-3 py-2 text-xs">
                    <div>
                      <div className="text-[10px] text-slate-500">24h Req</div>
                      <div className="font-mono font-medium text-slate-200">
                        {formatNumber(app.metrics24h.requests)}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] text-slate-500">24h Errors</div>
                      <div
                        className={`font-mono font-medium ${
                          app.metrics24h.status5xx > 0 ? "text-rose-400" : "text-emerald-300"
                        }`}
                      >
                        {app.metrics24h.status5xx}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] text-slate-500">Deployed</div>
                      <div className="truncate text-slate-300">
                        {formatRelativeTime(app.lastDeployedAt)}
                      </div>
                    </div>
                  </div>
                </div>

                <div className="mt-4 flex items-center justify-between border-t border-slate-800/80 pt-3">
                  <Link
                    to={`/apps/${app.slug}`}
                    className="text-xs font-medium text-slate-300 hover:text-sky-300"
                  >
                    Manage App →
                  </Link>
                  <span className="font-mono text-[11px] text-slate-500">
                    {app.metrics24h.uptimePercent}% up
                  </span>
                </div>
              </Panel>
            );
          })}
        </div>
      )}

      <AddAppModal
        key={`${addModalTab}-${showAddModal ? "open" : "closed"}`}
        open={showAddModal}
        defaultDeployGate={defaultDeployGate}
        initialTab={addModalTab}
        onClose={() => setShowAddModal(false)}
        onCreated={(slug, source) => {
          void loadAll();
          if (source === "existing") {
            navigate(`/apps/${slug}`);
          }
        }}
      />
    </div>
  );
}

export function VisibilityPill({ visibility }: { visibility: "private" | "gated" | "public" }) {
  if (visibility === "public") {
    return (
      <Badge tone="emerald">
        <Globe className="h-3 w-3" />
        <span>Public</span>
      </Badge>
    );
  }
  if (visibility === "gated") {
    return (
      <Badge tone="sky">
        <Users className="h-3 w-3" />
        <span>People</span>
      </Badge>
    );
  }
  return (
    <Badge tone="neutral">
      <Lock className="h-3 w-3" />
      <span>Private</span>
    </Badge>
  );
}
