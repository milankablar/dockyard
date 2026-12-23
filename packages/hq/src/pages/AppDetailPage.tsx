import type { AppAccessLevel, DeployGate } from "@dockyard/core";
import { ArrowLeft, ExternalLink, Rocket, RotateCcw, ShieldAlert, Zap } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { AccessSecurityTab } from "../components/app-detail/AccessSecurityTab.tsx";
import { LogsTab } from "../components/app-detail/LogsTab.tsx";
import { OverviewTab } from "../components/app-detail/OverviewTab.tsx";
import { SettingsTab } from "../components/app-detail/SettingsTab.tsx";
import { Button, Modal, Panel, StatusDot } from "../components/Ui.tsx";
import { type AddressBookGroup, ApiError, type AppDetailResponse, api } from "../lib/api.ts";
import { Link, useRouter } from "../lib/router.tsx";
import { VisibilityPill } from "./DashboardPage.tsx";

type AppTab = "overview" | "logs" | "access" | "settings";

export function AppDetailPage({ slug }: { slug: string }) {
  const { navigate } = useRouter();
  const [detail, setDetail] = useState<AppDetailResponse | null>(null);
  const [groups, setGroups] = useState<AddressBookGroup[]>([]);
  const [tab, setTab] = useState<AppTab>("overview");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [gateBlockers, setGateBlockers] = useState<string[] | null>(null);

  const loadAll = useCallback(async () => {
    setError(null);
    try {
      const [appRes, grpRes] = await Promise.all([
        api.getApp(slug),
        api.listGroups().catch(() => ({ groups: [] })),
      ]);
      setDetail(appRes);
      setGroups(grpRes.groups);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to load app details.");
    } finally {
      setLoading(false);
    }
  }, [slug]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleDeploy = async (target: "prod" | "preview") => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.triggerDeploy(slug, {
        target,
        ...(target === "preview" ? { branch: "draft" } : {}),
      });
      setNotice(
        target === "preview"
          ? `Preview deployed for ${slug}.`
          : `Deployed ${slug} to live production.`,
      );
      await loadAll();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Deploy failed.");
      await loadAll();
    } finally {
      setBusy(false);
    }
  };

  const handleRollback = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.rollbackDeploy(slug);
      setNotice(`Rolled back ${slug} to previous release.`);
      await loadAll();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Rollback failed.");
    } finally {
      setBusy(false);
    }
  };

  const handleChangeVisibility = async (level: AppAccessLevel) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.updateApp(slug, { visibility: level });
      setNotice(`Visibility updated to ${level}.`);
      await loadAll();
    } catch (err) {
      if (err instanceof ApiError && err.status === 412) {
        const blockers = Array.isArray(err.data?.blockers)
          ? (err.data.blockers as string[])
          : [err.message];
        setGateBlockers(blockers);
      } else {
        setError(err instanceof ApiError ? err.message : "Failed to update visibility.");
      }
    } finally {
      setBusy(false);
    }
  };

  const handleToggleGroup = async (groupId: string) => {
    if (!detail) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const next = detail.groupIds.includes(groupId)
        ? detail.groupIds.filter((id) => id !== groupId)
        : [...detail.groupIds, groupId];
      await api.bindAppGroups(slug, next);
      setNotice("People sharing groups updated.");
      await loadAll();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to update sharing groups.");
    } finally {
      setBusy(false);
    }
  };

  if (loading || !detail) {
    return <Panel className="h-64 animate-pulse p-6" />;
  }

  const openPentestCount = detail.pentestFindings.filter((f) => f.status === "open").length;

  return (
    <div className="space-y-5">
      {/* Header + Identical Action Bar for EVERY app (Fast or Proper) */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <Link
            to="/"
            className="inline-flex items-center gap-1 text-xs text-slate-400 hover:text-slate-200"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            <span>Back to Apps</span>
          </Link>
          <div className="flex flex-wrap items-center gap-2.5">
            <StatusDot tone={detail.app.status === "live" ? "emerald" : "amber"} />
            <h1 className="text-xl font-semibold tracking-tight text-white">{detail.app.slug}</h1>
            <VisibilityPill visibility={detail.app.visibility} />
          </div>
          <div className="font-mono text-xs text-slate-500">
            {detail.app.repoOwner}/{detail.app.repoName} · {detail.app.defaultBranch}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2" data-testid="app-action-bar">
          <a
            href={detail.primaryUrl}
            target="_blank"
            rel="noreferrer"
            data-testid="action-open-live"
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/80 px-3 py-2 text-xs font-medium text-slate-100 hover:bg-slate-800"
          >
            <ExternalLink className="h-3.5 w-3.5 text-sky-400" />
            <span>Open Live</span>
          </a>
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={() => void handleDeploy("preview")}
            data-testid="action-preview"
          >
            <Zap className="h-3.5 w-3.5 text-amber-400" />
            <span>Preview</span>
          </Button>
          <Button
            size="sm"
            variant="primary"
            disabled={busy}
            onClick={() => void handleDeploy("prod")}
            data-testid="action-deploy"
          >
            <Rocket className="h-3.5 w-3.5" />
            <span>Deploy</span>
          </Button>
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={() => void handleRollback()}
            data-testid="action-rollback"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            <span>Rollback</span>
          </Button>
        </div>
      </div>

      {notice && (
        <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-4 py-2.5 text-xs text-emerald-200">
          {notice}
        </div>
      )}
      {error && (
        <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-4 py-2.5 text-xs text-rose-200">
          {error}
        </div>
      )}

      {/* 4 Crisp Tabs */}
      <div className="flex flex-wrap gap-1 border-b border-slate-800 pb-2" role="tablist">
        {(
          [
            { id: "overview" as const, label: "Overview" },
            { id: "logs" as const, label: "Logs" },
            {
              id: "access" as const,
              label:
                openPentestCount > 0
                  ? `Access & Security (${openPentestCount})`
                  : "Access & Security",
            },
            { id: "settings" as const, label: "Settings" },
          ] as const
        ).map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            data-testid={`tab-${t.id}`}
            onClick={() => setTab(t.id)}
            className={`rounded-lg px-3.5 py-2 text-xs font-medium transition-colors ${
              tab === t.id
                ? "border border-slate-700 bg-slate-800 text-white"
                : "border border-transparent text-slate-400 hover:bg-slate-800/40 hover:text-slate-200"
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {/* Tab Content */}
      {tab === "overview" && (
        <OverviewTab
          detail={detail}
          busy={busy}
          onWakePreview={async (id) => {
            setBusy(true);
            try {
              await api.wakePreview(slug, id);
              setNotice("Preview woken.");
              await loadAll();
            } catch (err) {
              setError(err instanceof ApiError ? err.message : "Failed to wake preview.");
            } finally {
              setBusy(false);
            }
          }}
          onSleepPreview={async (id) => {
            setBusy(true);
            try {
              await api.sleepPreview(slug, id);
              setNotice("Preview put to sleep.");
              await loadAll();
            } catch (err) {
              setError(err instanceof ApiError ? err.message : "Failed to sleep preview.");
            } finally {
              setBusy(false);
            }
          }}
          onJumpToEnv={() => setTab("settings")}
        />
      )}

      {tab === "logs" && <LogsTab slug={slug} />}

      {tab === "access" && (
        <AccessSecurityTab
          detail={detail}
          groups={groups}
          busy={busy}
          onChangeVisibility={handleChangeVisibility}
          onToggleGroup={handleToggleGroup}
          onSaveCustomDomain={async (customDomain) => {
            setBusy(true);
            try {
              await api.updateApp(slug, { customDomain });
              setNotice("Custom domain updated.");
              await loadAll();
            } catch (err) {
              setError(err instanceof ApiError ? err.message : "Failed to save custom domain.");
            } finally {
              setBusy(false);
            }
          }}
          onApproveExposure={async () => {
            setBusy(true);
            try {
              await api.approveExposure(slug);
              setNotice("Exposure widening approved.");
              await loadAll();
            } catch (err) {
              if (err instanceof ApiError && err.status === 412) {
                setGateBlockers(
                  Array.isArray(err.data?.blockers)
                    ? (err.data.blockers as string[])
                    : [err.message],
                );
              } else {
                setError(err instanceof ApiError ? err.message : "Failed to approve exposure.");
              }
            } finally {
              setBusy(false);
            }
          }}
          onRejectExposure={async () => {
            setBusy(true);
            try {
              await api.rejectExposure(slug);
              setNotice("Pending exposure widening rejected.");
              await loadAll();
            } catch (err) {
              setError(err instanceof ApiError ? err.message : "Failed to reject exposure.");
            } finally {
              setBusy(false);
            }
          }}
          onRunScan={async () => {
            setBusy(true);
            setError(null);
            setNotice(null);
            try {
              const res = await api.triggerPentest(slug);
              setNotice(`Security scan completed (${res.mode}).`);
              await loadAll();
            } catch (err) {
              setError(err instanceof ApiError ? err.message : "Security scan failed.");
            } finally {
              setBusy(false);
            }
          }}
          onSuppressFinding={async (findingId, reason) => {
            setBusy(true);
            setError(null);
            try {
              await api.suppressFinding(slug, findingId, reason);
              setNotice("Finding suppressed with audit reason.");
              await loadAll();
            } catch (err) {
              setError(err instanceof ApiError ? err.message : "Failed to suppress finding.");
            } finally {
              setBusy(false);
            }
          }}
        />
      )}

      {tab === "settings" && (
        <SettingsTab
          detail={detail}
          busy={busy}
          onSaveEnv={async (key, value, redeploy) => {
            setBusy(true);
            setError(null);
            setNotice(null);
            try {
              await api.setEnvVar(slug, key, value, redeploy);
              setNotice(
                redeploy ? `Saved ${key} and triggered redeploy.` : `Saved ${key} (write-only).`,
              );
              await loadAll();
            } catch (err) {
              setError(err instanceof ApiError ? err.message : "Failed to save env var.");
            } finally {
              setBusy(false);
            }
          }}
          onDeleteEnv={async (key) => {
            setBusy(true);
            try {
              await api.deleteEnvVar(slug, key);
              setNotice(`Deleted ${key}.`);
              await loadAll();
            } catch (err) {
              setError(err instanceof ApiError ? err.message : "Failed to delete env var.");
            } finally {
              setBusy(false);
            }
          }}
          onChangeDeployGate={async (gate: DeployGate) => {
            setBusy(true);
            setError(null);
            try {
              await api.updateApp(slug, { deployGate: gate });
              setNotice(`Deploy gate switched to ${gate === "proper" ? "Proper" : "Fast"}.`);
              await loadAll();
            } catch (err) {
              setError(err instanceof ApiError ? err.message : "Failed to update deploy gate.");
            } finally {
              setBusy(false);
            }
          }}
          onTakeSnapshot={async () => {
            setBusy(true);
            setError(null);
            try {
              await api.createBackup(slug);
              setNotice("SQLite snapshot created and verified.");
              await loadAll();
            } catch (err) {
              setError(err instanceof ApiError ? err.message : "Failed to create snapshot.");
            } finally {
              setBusy(false);
            }
          }}
          onRestoreBackup={async (backupId) => {
            setBusy(true);
            setError(null);
            try {
              await api.restoreBackup(slug, backupId);
              setNotice("Restored SQLite backup cleanly.");
              await loadAll();
            } catch (err) {
              setError(err instanceof ApiError ? err.message : "Failed to restore backup.");
            } finally {
              setBusy(false);
            }
          }}
          onDeleteApp={async () => {
            setBusy(true);
            try {
              await api.deleteApp(slug);
              navigate("/", { replace: true });
            } catch (err) {
              setError(err instanceof ApiError ? err.message : "Failed to delete app.");
              setBusy(false);
            }
          }}
        />
      )}

      {/* Pre-Public Pentest Gate Blocker Modal */}
      <Modal
        open={Boolean(gateBlockers)}
        title="Pre-Public Security Gate Blocked"
        subtitle="Resolve or suppress high/critical findings before exposing this app publicly."
        onClose={() => setGateBlockers(null)}
      >
        <div className="space-y-4" data-testid="pre-public-gate-modal">
          <div className="space-y-2">
            {(gateBlockers ?? []).map((b) => (
              <div
                key={b}
                className="flex items-start gap-2 rounded-lg border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-100"
              >
                <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                <span>{b}</span>
              </div>
            ))}
          </div>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setGateBlockers(null)}>
              Close
            </Button>
            <Button
              variant="primary"
              data-testid="gate-jump-security"
              onClick={() => {
                setGateBlockers(null);
                setTab("access");
              }}
            >
              Review Findings
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
