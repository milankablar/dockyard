import type { AppAccessLevel, ErrorCard, WorkflowMode } from "@dockyard/core";
import {
  AlertTriangle,
  ArrowLeft,
  BarChart3,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Database,
  Download,
  ExternalLink,
  GitBranch,
  Globe,
  KeyRound,
  Lock,
  Moon,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Rocket,
  RotateCcw,
  ScrollText,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Sun,
  Trash2,
  Users,
  Zap,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  LatencyLineChart,
  RequestsBarChart,
  StatusDistributionBar,
} from "../components/Charts.tsx";
import {
  Badge,
  Button,
  CopyButton,
  EmptyState,
  Input,
  Modal,
  Panel,
  StatusDot,
  Textarea,
} from "../components/Ui.tsx";
import {
  type AddressBookGroup,
  ApiError,
  type AppDetailResponse,
  api,
  type BackupRow,
  type MetricBucket,
  type PentestFindingRow,
  parseDeploymentErrorCard,
} from "../lib/api.ts";
import { formatBytes, formatNumber, formatRelativeTime, shortSha } from "../lib/format.ts";
import { Link, useRouter } from "../lib/router.tsx";
import { VisibilityPill } from "./DashboardPage.tsx";

type AppTab = "overview" | "logs" | "sharing" | "env" | "backups" | "security" | "metrics";

const TABS: Array<{ id: AppTab; label: string; icon: typeof Rocket }> = [
  { id: "overview", label: "Overview & Deploys", icon: Rocket },
  { id: "logs", label: "Live Logs", icon: ScrollText },
  { id: "sharing", label: "Sharing & Access", icon: Users },
  { id: "env", label: "Env Vars", icon: KeyRound },
  { id: "backups", label: "Time Machine", icon: Database },
  { id: "security", label: "Security Audit", icon: ShieldCheck },
  { id: "metrics", label: "Metrics", icon: BarChart3 },
];

export function AppDetailPage({ slug }: { slug: string }) {
  const { navigate } = useRouter();
  const [tab, setTab] = useState<AppTab>("overview");
  const [detail, setDetail] = useState<AppDetailResponse | null>(null);
  const [allGroups, setAllGroups] = useState<AddressBookGroup[]>([]);
  const [metricsBuckets, setMetricsBuckets] = useState<MetricBucket[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Sharing & Pre-Public Gate Modal state
  const [customDomain, setCustomDomain] = useState("");
  const [selectedGroups, setSelectedGroups] = useState<string[]>([]);
  const [gateBlockers, setGateBlockers] = useState<string[] | null>(null);

  // Env Vars form state
  const [envKeyInput, setEnvKeyInput] = useState("");
  const [envValueInput, setEnvValueInput] = useState("");
  const [envRetryDeploy, setEnvRetryDeploy] = useState(true);

  // Time Machine restore confirmation modal
  const [restoreTarget, setRestoreTarget] = useState<BackupRow | null>(null);

  // Security Suppress modal
  const [suppressTarget, setSuppressTarget] = useState<PentestFindingRow | null>(null);
  const [suppressReason, setSuppressReason] = useState("");

  // Live Logs state
  const [logLines, setLogLines] = useState<string[]>([]);
  const [logsPaused, setLogsPaused] = useState(false);
  const [logFilter, setLogFilter] = useState("");
  const [autoScroll, setAutoScroll] = useState(true);
  const [logsConnected, setLogsConnected] = useState(false);
  const logContainerRef = useRef<HTMLPreElement | null>(null);
  const logsPausedRef = useRef(false);
  logsPausedRef.current = logsPaused;

  const loadDetail = useCallback(async () => {
    setError(null);
    try {
      const [appData, groupsRes, metricsRes] = await Promise.all([
        api.getApp(slug),
        api.listGroups().catch(() => ({ groups: [] })),
        api.getAppMetrics(slug).catch(() => ({ slug, windowDays: 30, buckets: [] })),
      ]);
      setDetail(appData);
      setAllGroups(groupsRes.groups);
      setMetricsBuckets(metricsRes.buckets);
      setCustomDomain(appData.app.customDomain ?? "");
      setSelectedGroups(appData.groupIds);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : `Failed to load app "${slug}".`);
    } finally {
      setLoading(false);
    }
  }, [slug]);

  useEffect(() => {
    void loadDetail();
  }, [loadDetail]);

  // Live Logs initial fetch + SSE stream when Logs tab is active
  useEffect(() => {
    if (tab !== "logs") {
      return;
    }
    let cancelled = false;
    setLogsConnected(false);

    void api
      .getLogs(slug, 200)
      .then((res) => {
        if (!cancelled && res.logs) {
          setLogLines(res.logs.split("\n").filter((l) => l.length > 0));
        }
      })
      .catch(() => {});

    const es = new EventSource(`/api/apps/${encodeURIComponent(slug)}/logs/stream`);
    es.onopen = () => {
      if (!cancelled) {
        setLogsConnected(true);
      }
    };
    es.addEventListener("log", (ev) => {
      if (cancelled || logsPausedRef.current) {
        return;
      }
      const line = (ev as MessageEvent<string>).data;
      setLogLines((prev) => {
        const next = [...prev, line];
        return next.length > 1000 ? next.slice(-1000) : next;
      });
    });
    es.addEventListener("eof", () => {
      if (!cancelled) {
        setLogsConnected(false);
      }
      es.close();
    });
    es.onerror = () => {
      if (!cancelled) {
        setLogsConnected(false);
      }
      es.close();
    };

    return () => {
      cancelled = true;
      es.close();
    };
  }, [tab, slug]);

  const logLineCount = logLines.length;
  useEffect(() => {
    if (autoScroll && logLineCount > 0 && logContainerRef.current) {
      logContainerRef.current.scrollTop = logContainerRef.current.scrollHeight;
    }
  }, [logLineCount, autoScroll]);

  if (loading) {
    return (
      <div className="space-y-4">
        <div className="h-7 w-48 animate-pulse rounded bg-slate-800" />
        <Panel className="h-64 animate-pulse p-6">
          <div className="h-4 w-64 rounded bg-slate-800" />
        </Panel>
      </div>
    );
  }

  if (!detail) {
    return (
      <div className="space-y-4">
        <Link
          to="/"
          className="inline-flex items-center gap-1.5 text-xs text-slate-400 hover:text-white"
        >
          <ArrowLeft className="h-3.5 w-3.5" /> Back to Apps
        </Link>
        <Panel className="p-6 text-sm text-rose-300">{error ?? `App "${slug}" not found.`}</Panel>
      </div>
    );
  }

  const {
    app,
    appYaml,
    approvedExposure,
    pendingExposure,
    deployments,
    envKeys,
    pentestRuns,
    pentestFindings,
    backups,
  } = detail;
  const previews = deployments.filter(
    (d) => d.kind === "preview" && (d.status === "live" || d.status === "sleeping"),
  );
  const latestDeploy = deployments[0] ?? null;
  const latestErrorCard =
    latestDeploy && (latestDeploy.status === "failed" || latestDeploy.status === "rolled_back")
      ? parseDeploymentErrorCard(latestDeploy)
      : null;

  const requiredEnvVars = appYaml?.env.required ?? [];
  const presentKeySet = new Set(envKeys.map((k) => k.key));
  const missingRequiredKeys = requiredEnvVars.filter((k) => !presentKeySet.has(k));

  const addedPublicPaths = (pendingExposure?.public_paths ?? []).filter(
    (p) => !(approvedExposure?.public_paths ?? []).includes(p),
  );
  const removedProtectedPaths = (approvedExposure?.protected_paths ?? []).filter(
    (p) => !(pendingExposure?.protected_paths ?? []).includes(p),
  );

  // --- Handlers ---
  const runAction = async (fn: () => Promise<void>, successMessage?: string) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await fn();
      if (successMessage) {
        setNotice(successMessage);
      }
      await loadDetail();
    } catch (err) {
      if (err instanceof ApiError && err.status === 412 && Array.isArray(err.data?.blockers)) {
        setGateBlockers(err.data.blockers.map(String));
      } else {
        setError(err instanceof ApiError ? err.message : "Operation failed.");
      }
    } finally {
      setBusy(false);
    }
  };

  const handleDeploy = (kind: "prod" | "preview") =>
    runAction(
      async () => {
        await api.triggerDeploy(slug, {
          kind,
          ref: kind === "preview" ? "draft" : app.defaultBranch,
        });
      },
      kind === "preview" ? "Draft preview deployed." : "Production deployment succeeded!",
    );

  const handlePublishMaker = () =>
    runAction(async () => {
      try {
        await api.publishMakerDraft(slug);
      } catch (err) {
        if (err instanceof ApiError && err.status === 503) {
          // Local mode without GitHub sync: deploy directly
          await api.triggerDeploy(slug, { kind: "prod" });
          return;
        }
        throw err;
      }
    }, "Published to live production!");

  const handleVisibilityChange = (nextVisibility: AppAccessLevel) =>
    runAction(async () => {
      await api.updateApp(slug, { visibility: nextVisibility });
    }, `Visibility updated to ${nextVisibility}.`);

  const handleToggleGroup = async (groupId: string) => {
    const next = selectedGroups.includes(groupId)
      ? selectedGroups.filter((id) => id !== groupId)
      : [...selectedGroups, groupId];
    setSelectedGroups(next);
    await runAction(async () => {
      await api.bindAppGroups(slug, next);
    }, "Address Book sharing groups updated.");
  };

  const handleSaveDomain = () =>
    runAction(async () => {
      await api.updateApp(slug, { customDomain: customDomain.trim() || null });
    }, "Custom domain saved.");

  const handleWorkflowSwitch = (mode: WorkflowMode) =>
    runAction(
      async () => {
        await api.updateApp(slug, { workflowMode: mode });
      },
      `Switched to ${mode === "maker" ? "Maker" : "Pro"} Mode.`,
    );

  const handleSaveEnv = async (e: React.FormEvent) => {
    e.preventDefault();
    const key = envKeyInput.trim().toUpperCase();
    if (!key) {
      setError("Enter an environment variable name (e.g. OPENAI_API_KEY).");
      return;
    }
    const secretVal = envValueInput;
    // Clear value input immediately so plaintext never lingers in component state
    setEnvValueInput("");
    await runAction(
      async () => {
        await api.setEnvVar(slug, key, secretVal, envRetryDeploy);
        setEnvKeyInput("");
      },
      envRetryDeploy
        ? `Saved ${key} to vault and retried deploy.`
        : `Saved ${key} to vault (write-only).`,
    );
  };

  const handleDeleteEnv = (key: string) =>
    runAction(async () => {
      await api.deleteEnvVar(slug, key);
    }, `Deleted ${key} from vault.`);

  const handleTakeBackup = () =>
    runAction(async () => {
      await api.createBackup(slug);
    }, "SQLite snapshot created and verified.");

  const handleConfirmRestore = async () => {
    if (!restoreTarget) {
      return;
    }
    const targetId = restoreTarget.id;
    setRestoreTarget(null);
    await runAction(async () => {
      await api.restoreBackup(slug, targetId);
    }, `Restored SQLite backup ${targetId}.`);
  };

  const handleRunPentest = (adapter: "builtin" | "remote") =>
    runAction(
      async () => {
        await api.triggerPentest(slug, adapter);
      },
      adapter === "builtin"
        ? "Builtin isolated security scan completed."
        : "Remote pentest job queued.",
    );

  const handleConfirmSuppress = async () => {
    if (!suppressTarget || !suppressReason.trim()) {
      return;
    }
    const targetId = suppressTarget.id;
    const reason = suppressReason.trim();
    setSuppressTarget(null);
    setSuppressReason("");
    await runAction(async () => {
      await api.suppressFinding(slug, targetId, reason);
    }, "Finding suppressed with audit reason.");
  };

  const handleDeleteApp = () =>
    runAction(async () => {
      await api.deleteApp(slug);
      navigate("/", { replace: true });
    });

  // Metrics aggregates
  const totalReq = metricsBuckets.reduce((s, b) => s + b.requests, 0);
  const total2xx = metricsBuckets.reduce((s, b) => s + b.status2xx, 0);
  const total4xx = metricsBuckets.reduce((s, b) => s + b.status4xx, 0);
  const total5xx = metricsBuckets.reduce((s, b) => s + b.status5xx, 0);
  const maxP95 = metricsBuckets.reduce((m, b) => Math.max(m, b.p95Ms), 0);
  const uptimeChecks = metricsBuckets.reduce((s, b) => s + b.uptimeChecks, 0);
  const uptimeOk = metricsBuckets.reduce((s, b) => s + b.uptimeOk, 0);
  const uptimePct = uptimeChecks > 0 ? ((uptimeOk / uptimeChecks) * 100).toFixed(2) : "100.00";

  const filteredLogs = logFilter.trim()
    ? logLines.filter((l) => l.toLowerCase().includes(logFilter.trim().toLowerCase()))
    : logLines;

  return (
    <div className="space-y-6">
      {/* Breadcrumb & Header */}
      <div className="space-y-3">
        <Link
          to="/"
          className="inline-flex items-center gap-1.5 text-xs text-slate-400 hover:text-white"
        >
          <ArrowLeft className="h-3.5 w-3.5" /> Back to Apps
        </Link>

        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <div className="flex flex-wrap items-center gap-2.5">
              <StatusDot
                tone={
                  app.status === "live"
                    ? "emerald"
                    : latestDeploy?.status === "failed"
                      ? "rose"
                      : "amber"
                }
              />
              <h1 className="text-xl font-semibold tracking-tight text-white">{app.slug}</h1>
              <VisibilityPill visibility={app.visibility} />
              <Badge tone={app.workflowMode === "maker" ? "amber" : "indigo"}>
                {app.workflowMode === "maker" ? "Maker Mode" : "Pro Mode"}
              </Badge>
              {appYaml?.runtime.db === "sqlite" && <Badge tone="neutral">SQLite</Badge>}
            </div>

            <div className="mt-1.5 flex flex-wrap items-center gap-3 text-xs text-slate-400">
              <a
                href={detail.primaryUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 font-mono text-sky-300 hover:text-sky-200"
              >
                <span>{detail.primaryUrl}</span>
                <ExternalLink className="h-3 w-3" />
              </a>
              <span className="font-mono text-slate-500">
                {app.repoOwner}/{app.repoName} ({app.defaultBranch}) · {shortSha(app.liveSha)}
              </span>
            </div>
          </div>

          {/* Primary Controls (Maker vs Pro) */}
          <div className="flex flex-wrap items-center gap-2">
            {app.workflowMode === "maker" ? (
              <>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={busy}
                  onClick={() => handleDeploy("preview")}
                >
                  <Zap className="h-3.5 w-3.5 text-amber-400" />
                  <span>Preview Draft</span>
                </Button>
                <Button variant="emerald" size="sm" disabled={busy} onClick={handlePublishMaker}>
                  <Rocket className="h-3.5 w-3.5" />
                  <span>Publish</span>
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={busy || !app.prevImageTag}
                  onClick={() =>
                    runAction(async () => {
                      await api.undoDeploy(slug);
                    }, "Reverted to previous version.")
                  }
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  <span>Undo</span>
                </Button>
              </>
            ) : (
              <>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={busy}
                  onClick={() => handleDeploy("prod")}
                >
                  <Rocket className="h-3.5 w-3.5" />
                  <span>Deploy Main</span>
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={busy || !app.prevImageTag}
                  onClick={() =>
                    runAction(async () => {
                      await api.rollbackDeploy(slug);
                    }, "Rolled back to previous image.")
                  }
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  <span>Rollback to Previous</span>
                </Button>
              </>
            )}
          </div>
        </div>
      </div>

      {/* Tabs Bar */}
      <div className="flex gap-1 overflow-x-auto border-b border-slate-800 pb-px" role="tablist">
        {TABS.map(({ id, label, icon: Icon }) => {
          const active = tab === id;
          return (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={active}
              data-testid={`tab-${id}`}
              onClick={() => setTab(id)}
              className={`flex shrink-0 cursor-pointer items-center gap-1.5 border-b-2 px-3.5 py-2.5 text-xs font-medium transition-colors ${
                active
                  ? "border-sky-400 text-sky-300"
                  : "border-transparent text-slate-400 hover:border-slate-700 hover:text-slate-200"
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              <span>{label}</span>
              {id === "env" && missingRequiredKeys.length > 0 && (
                <span className="rounded-full bg-rose-500/20 px-1.5 py-0.5 font-mono text-[10px] text-rose-300">
                  {missingRequiredKeys.length}
                </span>
              )}
              {id === "security" &&
                pentestFindings.filter((f) => f.status === "open").length > 0 && (
                  <span className="rounded-full bg-rose-500/20 px-1.5 py-0.5 font-mono text-[10px] text-rose-300">
                    {pentestFindings.filter((f) => f.status === "open").length}
                  </span>
                )}
            </button>
          );
        })}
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

      {/* TAB 1: OVERVIEW & DEPLOYS */}
      {tab === "overview" && (
        <div className="space-y-5">
          {/* Exposure Widening Approval Banner */}
          {pendingExposure && (
            <div
              data-testid="exposure-widening-banner"
              className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-4"
            >
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div className="space-y-1.5">
                  <div className="flex items-center gap-2 text-sm font-semibold text-amber-200">
                    <AlertTriangle className="h-4 w-4" />
                    <span>Exposure Widening Approval Required</span>
                  </div>
                  <p className="text-xs text-amber-100/80">
                    <span className="font-mono">app.yaml</span> requested broader public access than
                    currently approved (
                    <span className="font-mono">{approvedExposure?.default ?? "private"}</span> →{" "}
                    <span className="font-mono">{pendingExposure.default}</span>).
                  </p>
                  {addedPublicPaths.length > 0 && (
                    <div className="text-xs text-amber-200">
                      Added <span className="font-mono">public_paths</span>:{" "}
                      <span className="font-mono">{addedPublicPaths.join(", ")}</span>
                    </div>
                  )}
                  {removedProtectedPaths.length > 0 && (
                    <div className="text-xs text-amber-200">
                      Removed <span className="font-mono">protected_paths</span>:{" "}
                      <span className="font-mono">{removedProtectedPaths.join(", ")}</span>
                    </div>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={busy}
                    onClick={() =>
                      runAction(async () => {
                        await api.rejectExposure(slug);
                      }, "Pending exposure widening rejected.")
                    }
                  >
                    Reject
                  </Button>
                  <Button
                    size="sm"
                    variant="emerald"
                    disabled={busy}
                    onClick={() =>
                      runAction(async () => {
                        await api.approveExposure(slug);
                        await api.triggerDeploy(slug, { kind: "prod", exposureApproved: true });
                      }, "Exposure approved and deployment triggered.")
                    }
                  >
                    Approve &amp; Deploy
                  </Button>
                </div>
              </div>
            </div>
          )}

          {/* Latest Failed Deployment Plain-English Maker Error Card */}
          {latestErrorCard && (
            <ErrorCardView
              card={latestErrorCard}
              onJumpToEnv={
                latestErrorCard.code === "MISSING_ENV_VARS"
                  ? () => {
                      if (missingRequiredKeys[0]) {
                        setEnvKeyInput(missingRequiredKeys[0]);
                      }
                      setTab("env");
                    }
                  : undefined
              }
            />
          )}

          {/* Previews List */}
          <Panel className="p-5">
            <div className="mb-3 flex items-center justify-between">
              <div>
                <h2 className="text-sm font-semibold text-white">Active Previews</h2>
                <p className="text-xs text-slate-400">
                  Owner-only preview environments auto-sleep after 30m idle and wake on first HTTP
                  hit.
                </p>
              </div>
              <Button
                size="sm"
                variant="secondary"
                disabled={busy}
                onClick={() => handleDeploy("preview")}
              >
                <GitBranch className="h-3.5 w-3.5" />
                <span>Deploy Draft Preview</span>
              </Button>
            </div>

            {previews.length === 0 ? (
              <div className="rounded-lg border border-dashed border-slate-800 bg-[#090d16] px-4 py-6 text-center text-xs text-slate-500">
                No active preview deployments. Deploy a draft or open a PR to spin up an isolated
                preview.
              </div>
            ) : (
              <div className="divide-y divide-slate-800/80 rounded-lg border border-slate-800 bg-[#090d16]">
                {previews.map((p) => {
                  const prefix = typeof p.prNumber === "number" ? `pr-${p.prNumber}` : "draft";
                  const scheme = detail.mode === "local" ? "http" : "https";
                  const previewUrl = `${scheme}://${prefix}--${app.slug}.${detail.domain}`;
                  const sleeping = p.status === "sleeping";
                  return (
                    <div
                      key={p.id}
                      className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <Badge tone={sleeping ? "neutral" : "emerald"}>
                            {sleeping ? <Moon className="h-3 w-3" /> : <Sun className="h-3 w-3" />}
                            <span>{sleeping ? "Sleeping" : "Awake"}</span>
                          </Badge>
                          <a
                            href={previewUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="truncate font-mono text-xs text-sky-300 hover:underline"
                          >
                            {previewUrl}
                          </a>
                        </div>
                        <div className="mt-1 font-mono text-[11px] text-slate-500">
                          ref: {p.ref} · {shortSha(p.commitSha)} · updated{" "}
                          {formatRelativeTime(p.createdAt)}
                        </div>
                      </div>
                      <div className="flex items-center gap-2">
                        {sleeping ? (
                          <Button
                            size="sm"
                            variant="secondary"
                            disabled={busy}
                            onClick={() =>
                              runAction(async () => {
                                await api.wakePreview(slug, p.id);
                              }, "Preview woken up.")
                            }
                          >
                            <Sun className="h-3.5 w-3.5 text-amber-400" />
                            <span>Wake</span>
                          </Button>
                        ) : (
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={busy}
                            onClick={() =>
                              runAction(async () => {
                                await api.sleepPreview(slug, p.id);
                              }, "Preview put to sleep.")
                            }
                          >
                            <Moon className="h-3.5 w-3.5" />
                            <span>Sleep</span>
                          </Button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </Panel>

          {/* Deployment History */}
          <Panel className="p-5">
            <h2 className="mb-3 text-sm font-semibold text-white">Deployment History</h2>
            {deployments.length === 0 ? (
              <div className="rounded-lg border border-dashed border-slate-800 bg-[#090d16] px-4 py-6 text-center text-xs text-slate-500">
                No deployments yet. Click {app.workflowMode === "maker" ? "Publish" : "Deploy Main"}{" "}
                to ship your first build.
              </div>
            ) : (
              <div className="space-y-2.5">
                {deployments.map((dep) => {
                  const card =
                    dep.status === "failed" || dep.status === "rolled_back"
                      ? parseDeploymentErrorCard(dep)
                      : null;
                  return (
                    <div
                      key={dep.id}
                      className="rounded-lg border border-slate-800 bg-[#090d16] p-3.5"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <Badge
                            tone={
                              dep.status === "live"
                                ? "emerald"
                                : dep.status === "failed" || dep.status === "rolled_back"
                                  ? "rose"
                                  : dep.status === "sleeping"
                                    ? "neutral"
                                    : "sky"
                            }
                          >
                            {dep.status}
                          </Badge>
                          <Badge tone="neutral">{dep.kind}</Badge>
                          <span className="font-mono text-xs text-slate-200">
                            {shortSha(dep.commitSha)}
                          </span>
                          <span className="font-mono text-xs text-slate-500">{dep.ref}</span>
                        </div>
                        <span className="flex items-center gap-1 text-xs text-slate-500">
                          <Clock className="h-3 w-3" />
                          {formatRelativeTime(dep.createdAt)}
                        </span>
                      </div>
                      {card && (
                        <div className="mt-2 text-xs text-rose-300">
                          <strong>{card.title}:</strong> {card.summary}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </Panel>
        </div>
      )}

      {/* TAB 2: LIVE LOGS */}
      {tab === "logs" && (
        <Panel className="p-5">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <StatusDot tone={logsConnected ? "emerald" : "slate"} />
              <h2 className="text-sm font-semibold text-white">Container Live Logs</h2>
              <Badge tone="neutral">{filteredLogs.length} lines</Badge>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Input
                placeholder="Filter logs..."
                value={logFilter}
                onChange={(e) => setLogFilter(e.target.value)}
                className="w-44 py-1 text-xs"
              />
              <Button size="sm" variant="secondary" onClick={() => setLogsPaused((p) => !p)}>
                {logsPaused ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
                <span>{logsPaused ? "Resume" : "Pause"}</span>
              </Button>
              <Button
                size="sm"
                variant={autoScroll ? "primary" : "secondary"}
                onClick={() => setAutoScroll((v) => !v)}
              >
                Auto-scroll
              </Button>
              <CopyButton text={filteredLogs.join("\n")} label="Copy" />
            </div>
          </div>

          <pre
            ref={logContainerRef}
            className="h-96 overflow-auto rounded-lg border border-slate-800 bg-slate-950 p-4 font-mono text-xs leading-relaxed text-slate-300"
          >
            {filteredLogs.length > 0
              ? filteredLogs.join("\n")
              : "No container logs yet. Logs stream automatically once the container is running."}
          </pre>
        </Panel>
      )}

      {/* TAB 3: SHARING & ACCESS */}
      {tab === "sharing" && (
        <div className="space-y-5">
          <Panel className="p-5">
            <h2 className="text-sm font-semibold text-white">App Visibility</h2>
            <p className="mt-0.5 text-xs text-slate-400">
              Switching an app to Public runs Dockyard&apos;s fail-closed Pre-Public Security Gate.
            </p>
            <div className="mt-4 grid gap-3 sm:grid-cols-3">
              {(
                [
                  {
                    id: "private",
                    label: "Private",
                    desc: "Only you (the Dockyard owner) can access this app.",
                    icon: Lock,
                  },
                  {
                    id: "gated",
                    label: "Gated",
                    desc: "Share with named Address Book groups (zero emails in Git).",
                    icon: Users,
                  },
                  {
                    id: "public",
                    label: "Public",
                    desc: "Open to anyone on the internet (requires clean security scan).",
                    icon: Globe,
                  },
                ] as const
              ).map(({ id, label, desc, icon: Icon }) => {
                const active = app.visibility === id;
                return (
                  <button
                    key={id}
                    type="button"
                    data-testid={`visibility-${id}`}
                    disabled={busy}
                    onClick={() => handleVisibilityChange(id)}
                    className={`flex flex-col items-start gap-1.5 rounded-xl border p-4 text-left transition-colors ${
                      active
                        ? "border-sky-500 bg-sky-500/10"
                        : "border-slate-800 bg-[#090d16] hover:border-slate-700"
                    }`}
                  >
                    <div className="flex w-full items-center justify-between">
                      <Icon className={`h-4 w-4 ${active ? "text-sky-400" : "text-slate-400"}`} />
                      {active && <Badge tone="sky">Active</Badge>}
                    </div>
                    <div className="text-sm font-semibold text-white">{label}</div>
                    <p className="text-xs text-slate-400">{desc}</p>
                  </button>
                );
              })}
            </div>
          </Panel>

          {/* Address Book Group Toggles */}
          <Panel className="p-5">
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-sm font-semibold text-white">Address Book Groups</h2>
                <p className="mt-0.5 text-xs text-slate-400">
                  Choose which groups can sign in when visibility is set to Gated.
                </p>
              </div>
              <Link to="/groups" className="text-xs font-medium text-sky-400 hover:text-sky-300">
                Manage Groups →
              </Link>
            </div>

            {allGroups.length === 0 ? (
              <div className="mt-3 rounded-lg border border-dashed border-slate-800 bg-[#090d16] p-4 text-xs text-slate-400">
                No Address Book groups yet.{" "}
                <Link to="/groups" className="text-sky-400 underline">
                  Create a group
                </Link>{" "}
                (like <span className="font-mono">family</span>) to share gated apps safely.
              </div>
            ) : (
              <div className="mt-3 space-y-2">
                {allGroups.map((grp) => {
                  const checked = selectedGroups.includes(grp.id);
                  return (
                    <label
                      key={grp.id}
                      data-testid={`group-toggle-${grp.slug}`}
                      className={`flex cursor-pointer items-center justify-between rounded-lg border px-4 py-3 text-sm transition-colors ${
                        checked
                          ? "border-sky-500/50 bg-sky-500/10"
                          : "border-slate-800 bg-[#090d16] hover:border-slate-700"
                      }`}
                    >
                      <div className="flex items-center gap-3">
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={busy}
                          onChange={() => handleToggleGroup(grp.id)}
                          className="h-4 w-4 rounded border-slate-600 accent-sky-500"
                        />
                        <div>
                          <div className="font-medium text-white">{grp.name}</div>
                          <div className="font-mono text-[11px] text-slate-400">
                            {grp.slug} · {grp.emails.length} member
                            {grp.emails.length === 1 ? "" : "s"}
                          </div>
                        </div>
                      </div>
                      <Badge tone={checked ? "sky" : "neutral"}>
                        {checked ? "Allowed" : "Not assigned"}
                      </Badge>
                    </label>
                  );
                })}
              </div>
            )}
          </Panel>

          {/* Custom Domain & Workflow Mode */}
          <div className="grid gap-5 md:grid-cols-2">
            <Panel className="p-5">
              <h2 className="text-sm font-semibold text-white">Custom Domain</h2>
              <p className="mt-0.5 text-xs text-slate-400">
                Optional custom hostname routed to this app via Caddy &amp; Cloudflare.
              </p>
              <div className="mt-3 flex gap-2">
                <Input
                  placeholder="app.example.com"
                  value={customDomain}
                  onChange={(e) => setCustomDomain(e.target.value)}
                />
                <Button variant="secondary" disabled={busy} onClick={handleSaveDomain}>
                  Save
                </Button>
              </div>
            </Panel>

            <Panel className="p-5">
              <h2 className="text-sm font-semibold text-white">Workflow Mode</h2>
              <p className="mt-0.5 text-xs text-slate-400">
                Switch seamlessly between plain-English Maker Mode and full Pro Mode.
              </p>
              <div className="mt-3 flex gap-2">
                <Button
                  variant={app.workflowMode === "maker" ? "primary" : "secondary"}
                  size="sm"
                  disabled={busy}
                  onClick={() => handleWorkflowSwitch("maker")}
                >
                  <Zap className="h-3.5 w-3.5" /> Maker Mode
                </Button>
                <Button
                  variant={app.workflowMode === "pro" ? "primary" : "secondary"}
                  size="sm"
                  disabled={busy}
                  onClick={() => handleWorkflowSwitch("pro")}
                >
                  <Shield className="h-3.5 w-3.5" /> Pro Mode
                </Button>
              </div>
            </Panel>
          </div>

          {/* Danger Zone */}
          <Panel className="border-rose-500/30 p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold text-rose-300">Danger Zone</h2>
                <p className="text-xs text-slate-400">
                  Stops containers, wipes encrypted vault secrets for this app, and removes it from
                  Dockyard.
                </p>
              </div>
              <Button variant="danger" size="sm" disabled={busy} onClick={handleDeleteApp}>
                <Trash2 className="h-3.5 w-3.5" />
                <span>Delete App</span>
              </Button>
            </div>
          </Panel>
        </div>
      )}

      {/* TAB 4: ENV VARS (WRITE-ONLY) */}
      {tab === "env" && (
        <div className="space-y-5">
          {/* Required Checklist from app.yaml */}
          {requiredEnvVars.length > 0 && (
            <Panel className="p-5">
              <h2 className="text-sm font-semibold text-white">Required by app.yaml</h2>
              <p className="mt-0.5 text-xs text-slate-400">
                Deployments fail closed until every required key is present in the encrypted age
                vault.
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
                {requiredEnvVars.map((key) => {
                  const isSet = presentKeySet.has(key);
                  return (
                    <button
                      key={key}
                      type="button"
                      onClick={() => setEnvKeyInput(key)}
                      className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 font-mono text-xs ${
                        isSet
                          ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                          : "border-rose-500/40 bg-rose-500/10 text-rose-200 hover:bg-rose-500/20"
                      }`}
                    >
                      {isSet ? (
                        <CheckCircle2 className="h-3.5 w-3.5" />
                      ) : (
                        <AlertTriangle className="h-3.5 w-3.5" />
                      )}
                      <span>{key}</span>
                      <span className="text-[10px] opacity-80">{isSet ? "Set" : "Missing"}</span>
                    </button>
                  );
                })}
              </div>
            </Panel>
          )}

          {/* Add / Update Secret Form */}
          <Panel className="p-5">
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-sm font-semibold text-white">
                  Add or Update Secret (Write-Only)
                </h2>
                <p className="mt-0.5 text-xs text-slate-400">
                  Values are encrypted immediately with <span className="font-mono">age</span> and
                  can never be read back in HQ.
                </p>
              </div>
              <Badge tone="emerald">Write-Only Vault</Badge>
            </div>

            <form onSubmit={handleSaveEnv} className="mt-4 space-y-3">
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label htmlFor="env-key-input" className="mb-1 block text-xs text-slate-300">
                    Variable Name
                  </label>
                  <Input
                    id="env-key-input"
                    data-testid="env-key-input"
                    placeholder="OPENAI_API_KEY"
                    className="font-mono"
                    value={envKeyInput}
                    onChange={(e) => setEnvKeyInput(e.target.value)}
                    required
                  />
                </div>
                <div>
                  <label htmlFor="env-value-input" className="mb-1 block text-xs text-slate-300">
                    Secret Value (never echoed back)
                  </label>
                  <Input
                    id="env-value-input"
                    data-testid="env-value-input"
                    type="password"
                    autoComplete="new-password"
                    placeholder="Paste secret value"
                    value={envValueInput}
                    onChange={(e) => setEnvValueInput(e.target.value)}
                    required
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3">
                <label className="flex cursor-pointer items-center gap-2 text-xs text-slate-300">
                  <input
                    type="checkbox"
                    data-testid="env-retry-deploy-checkbox"
                    checked={envRetryDeploy}
                    onChange={(e) => setEnvRetryDeploy(e.target.checked)}
                    className="h-4 w-4 rounded border-slate-600 accent-sky-500"
                  />
                  <span>Save &amp; Retry Deploy immediately</span>
                </label>

                <Button
                  type="submit"
                  variant="primary"
                  disabled={busy}
                  data-testid="env-save-button"
                >
                  <Plus className="h-4 w-4" />
                  <span>
                    {busy ? "Saving..." : envRetryDeploy ? "Save & Retry Deploy" : "Save Secret"}
                  </span>
                </Button>
              </div>
            </form>
          </Panel>

          {/* Stored Secrets Table (Metadata Only!) */}
          <Panel className="p-5">
            <h2 className="mb-3 text-sm font-semibold text-white">
              Stored Secrets ({envKeys.length})
            </h2>
            {envKeys.length === 0 ? (
              <div className="rounded-lg border border-dashed border-slate-800 bg-[#090d16] p-6 text-center text-xs text-slate-500">
                No secrets stored for {app.slug} yet.
              </div>
            ) : (
              <div className="overflow-x-auto rounded-lg border border-slate-800 bg-[#090d16]">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-slate-800 text-[11px] uppercase text-slate-500">
                    <tr>
                      <th className="px-4 py-2.5">Key</th>
                      <th className="px-4 py-2.5">Fingerprint</th>
                      <th className="px-4 py-2.5">Updated</th>
                      <th className="px-4 py-2.5 text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/80">
                    {envKeys.map((entry) => (
                      <tr key={entry.key}>
                        <td className="px-4 py-2.5 font-mono font-medium text-slate-100">
                          {entry.key}
                        </td>
                        <td className="px-4 py-2.5 font-mono text-slate-400">
                          {entry.fingerprint}
                        </td>
                        <td className="px-4 py-2.5 text-slate-400">
                          {formatRelativeTime(entry.updatedAt)}
                        </td>
                        <td className="px-4 py-2.5 text-right">
                          <Button
                            size="sm"
                            variant="danger"
                            disabled={busy}
                            onClick={() => handleDeleteEnv(entry.key)}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                            <span>Delete</span>
                          </Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Panel>
        </div>
      )}

      {/* TAB 5: TIME MACHINE (SQLITE BACKUPS) */}
      {tab === "backups" && (
        <Panel className="p-5">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-semibold text-white">SQLite Time Machine</h2>
              <p className="mt-0.5 text-xs text-slate-400">
                Online WAL-safe <span className="font-mono">VACUUM INTO</span> snapshots with
                integrity verification and 1-click restore.
              </p>
            </div>
            <Button
              variant="primary"
              size="sm"
              disabled={busy}
              onClick={handleTakeBackup}
              data-testid="take-snapshot-button"
            >
              <Database className="h-3.5 w-3.5" />
              <span>{busy ? "Snapshotting..." : "Take Snapshot Now"}</span>
            </Button>
          </div>

          {backups.length === 0 ? (
            <EmptyState
              icon={<Database className="h-5 w-5 text-slate-400" />}
              title="No SQLite backups yet"
              description="Take a manual snapshot or trigger a production deploy on a SQLite app to create an automatic pre-deploy backup."
            />
          ) : (
            <div className="overflow-x-auto rounded-lg border border-slate-800 bg-[#090d16]">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-800 text-[11px] uppercase text-slate-500">
                  <tr>
                    <th className="px-4 py-2.5">Created</th>
                    <th className="px-4 py-2.5">Kind</th>
                    <th className="px-4 py-2.5">Size</th>
                    <th className="px-4 py-2.5">Integrity</th>
                    <th className="px-4 py-2.5 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/80">
                  {backups.map((b) => (
                    <tr key={b.id} data-testid={`backup-row-${b.id}`}>
                      <td className="px-4 py-3 text-slate-200">
                        <div>{formatRelativeTime(b.createdAt)}</div>
                        <div className="font-mono text-[10px] text-slate-500">{b.filename}</div>
                      </td>
                      <td className="px-4 py-3">
                        <Badge tone="neutral">{b.kind}</Badge>
                      </td>
                      <td className="px-4 py-3 font-mono text-slate-300">
                        {formatBytes(b.sizeBytes)}
                      </td>
                      <td className="px-4 py-3">
                        <Badge tone={b.integrityOk ? "emerald" : "rose"}>
                          {b.integrityOk ? "quick_check OK" : "Failed"}
                        </Badge>
                      </td>
                      <td className="px-4 py-3 text-right">
                        <div className="inline-flex items-center gap-2">
                          <a
                            href={`/api/apps/${encodeURIComponent(slug)}/backups/${encodeURIComponent(b.id)}/download`}
                            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-800/80 px-2.5 py-1.5 text-xs text-slate-200 hover:bg-slate-800"
                          >
                            <Download className="h-3.5 w-3.5" />
                            <span>Download .db</span>
                          </a>
                          <Button
                            size="sm"
                            variant="secondary"
                            data-testid={`restore-backup-${b.id}`}
                            disabled={busy}
                            onClick={() => setRestoreTarget(b)}
                          >
                            <RotateCcw className="h-3.5 w-3.5" />
                            <span>Restore</span>
                          </Button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panel>
      )}

      {/* TAB 6: SECURITY AUDIT */}
      {tab === "security" && (
        <div className="space-y-5">
          <Panel className="p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold text-white">
                  Security Audit &amp; Pentest Gate
                </h2>
                <p className="mt-0.5 text-xs text-slate-400">
                  Runs in an isolated staging container with dummy stubs (never real vault secrets).
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  variant="primary"
                  disabled={busy}
                  onClick={() => handleRunPentest("builtin")}
                  data-testid="run-builtin-scan"
                >
                  <ShieldCheck className="h-3.5 w-3.5" />
                  <span>Run Builtin Scan</span>
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={busy}
                  onClick={() => handleRunPentest("remote")}
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  <span>Run Remote Scan</span>
                </Button>
              </div>
            </div>

            {pentestRuns.length > 0 && (
              <div className="mt-4 flex flex-wrap gap-2">
                {pentestRuns.slice(0, 5).map((run) => (
                  <div
                    key={run.id}
                    className="flex items-center gap-2 rounded-lg border border-slate-800 bg-[#090d16] px-3 py-1.5 text-xs"
                  >
                    <Badge
                      tone={
                        run.status === "passed"
                          ? "emerald"
                          : run.status === "failed"
                            ? "rose"
                            : "sky"
                      }
                    >
                      {run.status}
                    </Badge>
                    <span className="font-mono text-slate-300">{run.adapter}</span>
                    <span className="font-mono text-slate-500">{shortSha(run.commitSha)}</span>
                    <span className="text-slate-500">{formatRelativeTime(run.createdAt)}</span>
                  </div>
                ))}
              </div>
            )}
          </Panel>

          <Panel className="p-5">
            <h2 className="mb-3 text-sm font-semibold text-white">
              Deduplicated Findings ({pentestFindings.length})
            </h2>
            {pentestFindings.length === 0 ? (
              <EmptyState
                icon={<ShieldCheck className="h-5 w-5 text-emerald-400" />}
                title="No security findings"
                description="Run a Builtin Scan to check headers, leaked secrets, open redirects, CORS, and protected routes."
              />
            ) : (
              <div className="space-y-3">
                {pentestFindings.map((finding) => (
                  <div
                    key={finding.id}
                    data-testid={`finding-${finding.id}`}
                    className="rounded-xl border border-slate-800 bg-[#090d16] p-4"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <SeverityBadge severity={finding.severity} />
                          <Badge
                            tone={
                              finding.status === "open"
                                ? "rose"
                                : finding.status === "resolved"
                                  ? "emerald"
                                  : "neutral"
                            }
                          >
                            {finding.status}
                          </Badge>
                          <span className="font-mono text-xs text-sky-300">
                            {finding.method} {finding.path}
                          </span>
                        </div>
                        <div className="text-sm font-semibold text-white">{finding.title}</div>
                        <p className="text-xs text-slate-400">{finding.description}</p>
                        {finding.status === "suppressed" && finding.suppressReason && (
                          <p className="text-xs text-slate-500">
                            Suppressed reason:{" "}
                            <span className="text-slate-300">{finding.suppressReason}</span>
                          </p>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        <CopyButton text={finding.fixPrompt} label="Copy Fix Prompt for AI" />
                        {finding.githubIssueNumber && (
                          <a
                            href={`https://github.com/${app.repoOwner}/${app.repoName}/issues/${finding.githubIssueNumber}`}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 px-2.5 py-1.5 text-xs text-sky-300 hover:bg-slate-800"
                          >
                            <span>Issue #{finding.githubIssueNumber}</span>
                            <ExternalLink className="h-3 w-3" />
                          </a>
                        )}
                        {finding.status === "open" && (
                          <Button
                            size="sm"
                            variant="secondary"
                            data-testid={`suppress-finding-${finding.id}`}
                            onClick={() => {
                              setSuppressTarget(finding);
                              setSuppressReason("");
                            }}
                          >
                            Suppress
                          </Button>
                        )}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </Panel>
        </div>
      )}

      {/* TAB 7: METRICS */}
      {tab === "metrics" && (
        <div className="space-y-5">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <Panel className="p-4">
              <div className="text-[11px] uppercase text-slate-400">30d Requests</div>
              <div className="mt-1 font-mono text-xl font-semibold text-white">
                {formatNumber(totalReq)}
              </div>
            </Panel>
            <Panel className="p-4">
              <div className="text-[11px] uppercase text-slate-400">Uptime</div>
              <div className="mt-1 font-mono text-xl font-semibold text-emerald-400">
                {uptimePct}%
              </div>
            </Panel>
            <Panel className="p-4">
              <div className="text-[11px] uppercase text-slate-400">Peak p95 Latency</div>
              <div className="mt-1 font-mono text-xl font-semibold text-sky-300">
                {maxP95.toFixed(0)} ms
              </div>
            </Panel>
            <Panel className="p-4">
              <div className="text-[11px] uppercase text-slate-400">5xx Errors</div>
              <div
                className={`mt-1 font-mono text-xl font-semibold ${
                  total5xx > 0 ? "text-rose-400" : "text-slate-200"
                }`}
              >
                {formatNumber(total5xx)}
              </div>
            </Panel>
          </div>

          <Panel className="p-5">
            <h2 className="mb-3 text-sm font-semibold text-white">Requests Over Time (Hourly)</h2>
            <RequestsBarChart buckets={metricsBuckets} />
          </Panel>

          <div className="grid gap-5 md:grid-cols-2">
            <Panel className="p-5">
              <h2 className="mb-3 text-sm font-semibold text-white">
                Status Distribution (2xx / 4xx / 5xx)
              </h2>
              <StatusDistributionBar
                status2xx={total2xx}
                status4xx={total4xx}
                status5xx={total5xx}
              />
            </Panel>

            <Panel className="p-5">
              <h2 className="mb-3 text-sm font-semibold text-white">p95 Latency (ms)</h2>
              <LatencyLineChart buckets={metricsBuckets} />
            </Panel>
          </div>
        </div>
      )}

      {/* Pre-Public Security Gate Scorecard Modal */}
      <Modal
        open={gateBlockers !== null}
        title="Pre-Public Security Gate Blocked"
        subtitle="Resolve or suppress blocking security findings before exposing this app publicly."
        onClose={() => setGateBlockers(null)}
      >
        <div className="space-y-4" data-testid="pre-public-gate-modal">
          <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 p-3.5 text-xs text-rose-200">
            <div className="mb-2 flex items-center gap-1.5 font-semibold">
              <ShieldAlert className="h-4 w-4" />
              <span>Blocking Issues Found</span>
            </div>
            <ul className="list-disc space-y-1 pl-4">
              {(gateBlockers ?? []).map((b) => (
                <li key={b}>{b}</li>
              ))}
            </ul>
          </div>

          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="ghost" onClick={() => setGateBlockers(null)}>
              Close
            </Button>
            <Button
              variant="secondary"
              onClick={() => {
                setGateBlockers(null);
                setTab("security");
              }}
              data-testid="gate-jump-security"
            >
              Open Security Audit
            </Button>
            <Button
              variant="primary"
              onClick={() => {
                setGateBlockers(null);
                setTab("security");
                void handleRunPentest("builtin");
              }}
            >
              Run Fresh Scan
            </Button>
          </div>
        </div>
      </Modal>

      {/* Restore Backup Confirmation Modal */}
      <Modal
        open={restoreTarget !== null}
        title="Restore SQLite Snapshot?"
        subtitle="Dockyard will briefly stop the container, perform a WAL-safe restore, and restart it."
        onClose={() => setRestoreTarget(null)}
      >
        {restoreTarget && (
          <div className="space-y-4">
            <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-200">
              Restoring <span className="font-mono">{restoreTarget.filename}</span> (
              {formatBytes(restoreTarget.sizeBytes)}) will overwrite current live SQLite state.
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setRestoreTarget(null)}>
                Cancel
              </Button>
              <Button
                variant="danger"
                onClick={handleConfirmRestore}
                data-testid="confirm-restore-button"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                <span>Confirm Restore</span>
              </Button>
            </div>
          </div>
        )}
      </Modal>

      {/* Suppress Finding Modal */}
      <Modal
        open={suppressTarget !== null}
        title="Suppress Security Finding"
        subtitle="Suppressed findings are recorded in the audit log and won't block public deployment."
        onClose={() => setSuppressTarget(null)}
      >
        {suppressTarget && (
          <div className="space-y-4">
            <div className="rounded-lg border border-slate-800 bg-[#090d16] p-3 text-xs">
              <div className="font-semibold text-white">{suppressTarget.title}</div>
              <div className="mt-0.5 font-mono text-slate-400">
                {suppressTarget.method} {suppressTarget.path}
              </div>
            </div>
            <div>
              <label htmlFor="suppress-reason-input" className="mb-1 block text-xs text-slate-300">
                Suppression Reason (required)
              </label>
              <Textarea
                id="suppress-reason-input"
                data-testid="suppress-reason-input"
                rows={3}
                placeholder="e.g. Verified intentional behavior; mitigated at Cloudflare edge."
                value={suppressReason}
                onChange={(e) => setSuppressReason(e.target.value)}
              />
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setSuppressTarget(null)}>
                Cancel
              </Button>
              <Button
                variant="primary"
                disabled={!suppressReason.trim() || busy}
                onClick={handleConfirmSuppress}
                data-testid="confirm-suppress-button"
              >
                Suppress Finding
              </Button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}

function ErrorCardView({ card, onJumpToEnv }: { card: ErrorCard; onJumpToEnv?: () => void }) {
  const [showRaw, setShowRaw] = useState(false);

  return (
    <div
      data-testid="maker-error-card"
      className="rounded-xl border border-rose-500/40 bg-rose-500/10 p-5"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1.5">
          <div className="flex items-center gap-2">
            <Badge tone="rose">{card.code}</Badge>
            <h3 className="text-sm font-semibold text-rose-100">{card.title}</h3>
          </div>
          <p className="text-xs leading-relaxed text-rose-100/90">{card.summary}</p>
          <p className="text-xs text-rose-200/80">
            <strong>Suggested action:</strong> {card.action}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {onJumpToEnv && (
            <Button
              size="sm"
              variant="primary"
              onClick={onJumpToEnv}
              data-testid="error-card-fix-env"
            >
              <KeyRound className="h-3.5 w-3.5" />
              <span>Add Missing Env &amp; Retry</span>
            </Button>
          )}
          <CopyButton text={card.copyPromptForAi} label="Copy Error for AI" variant="secondary" />
        </div>
      </div>

      {card.rawExcerpt && (
        <div className="mt-3 border-t border-rose-500/20 pt-2.5">
          <button
            type="button"
            onClick={() => setShowRaw((v) => !v)}
            className="inline-flex items-center gap-1 text-xs text-rose-200/80 hover:text-rose-100"
          >
            {showRaw ? (
              <ChevronUp className="h-3.5 w-3.5" />
            ) : (
              <ChevronDown className="h-3.5 w-3.5" />
            )}
            <span>{showRaw ? "Hide raw log excerpt" : "Show raw log excerpt"}</span>
          </button>
          {showRaw && (
            <pre className="mt-2 max-h-48 overflow-auto rounded-lg border border-rose-500/20 bg-slate-950 p-3 font-mono text-[11px] text-slate-300">
              {card.rawExcerpt}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

function SeverityBadge({ severity }: { severity: PentestFindingRow["severity"] }) {
  const tone =
    severity === "critical" || severity === "high"
      ? "rose"
      : severity === "medium"
        ? "amber"
        : severity === "low"
          ? "sky"
          : "neutral";
  return <Badge tone={tone}>{severity.toUpperCase()}</Badge>;
}
