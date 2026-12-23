import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  KeyRound,
  Moon,
  Play,
  Sparkles,
} from "lucide-react";
import { useState } from "react";
import { type AppDetailResponse, parseDeploymentErrorCard } from "../../lib/api.ts";
import { formatNumber, formatRelativeTime, shortSha } from "../../lib/format.ts";
import { Badge, Button, CopyButton, Panel, StatusDot } from "../Ui.tsx";

export function OverviewTab({
  detail,
  busy,
  onWakePreview,
  onSleepPreview,
  onJumpToEnv,
}: {
  detail: AppDetailResponse;
  busy: boolean;
  onWakePreview: (deploymentId: string) => void;
  onSleepPreview: (deploymentId: string) => void;
  onJumpToEnv: () => void;
}) {
  const [showRawLogs, setShowRawLogs] = useState(false);

  const latestProd = detail.deployments.find((d) => d.kind === "prod") ?? detail.deployments[0];
  const latestErrorCard =
    latestProd && latestProd.status === "failed" ? parseDeploymentErrorCard(latestProd) : null;
  const previews = detail.deployments.filter((d) => d.kind === "preview" && d.status !== "deleted");
  const scheme = detail.mode === "local" ? "http" : "https";

  const previewUrl = (ref: string, prNumber: number | null) => {
    const prefix =
      typeof prNumber === "number" ? `pr-${prNumber}` : ref === "draft" ? "draft" : ref;
    return `${scheme}://${prefix}--${detail.app.slug}.${detail.domain}`;
  };

  return (
    <div className="space-y-5">
      {/* Compact Inline 24h Stats Bar */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Panel className="p-3.5">
          <div className="text-[11px] font-medium uppercase tracking-wider text-slate-500">
            Status
          </div>
          <div className="mt-1 flex items-center gap-2 text-sm font-semibold text-white">
            <StatusDot
              tone={
                detail.app.status === "live"
                  ? "emerald"
                  : latestProd?.status === "failed"
                    ? "rose"
                    : "amber"
              }
            />
            <span>{detail.app.status}</span>
          </div>
          <div className="mt-0.5 font-mono text-[11px] text-slate-500">
            sha {shortSha(detail.app.liveSha)}
          </div>
        </Panel>

        <Panel className="p-3.5">
          <div className="text-[11px] font-medium uppercase tracking-wider text-slate-500">
            24h Requests
          </div>
          <div className="mt-1 font-mono text-lg font-semibold text-white">
            {formatNumber(detail.metrics24h.requests)}
          </div>
          <div className="mt-0.5 text-[11px] text-slate-500">
            {detail.metrics24h.uptimePercent}% uptime
          </div>
        </Panel>

        <Panel className="p-3.5">
          <div className="text-[11px] font-medium uppercase tracking-wider text-slate-500">
            Error Rate (5xx)
          </div>
          <div
            className={`mt-1 font-mono text-lg font-semibold ${
              detail.metrics24h.status5xx > 0 ? "text-rose-400" : "text-emerald-400"
            }`}
          >
            {detail.metrics24h.errorRatePercent.toFixed(2)}%
          </div>
          <div className="mt-0.5 text-[11px] text-slate-500">
            {detail.metrics24h.status5xx} server error{detail.metrics24h.status5xx === 1 ? "" : "s"}
          </div>
        </Panel>

        <Panel className="p-3.5">
          <div className="text-[11px] font-medium uppercase tracking-wider text-slate-500">
            p95 Latency
          </div>
          <div className="mt-1 font-mono text-lg font-semibold text-white">
            {detail.metrics24h.p95Ms}ms
          </div>
          <div className="mt-0.5 text-[11px] text-slate-500">
            {formatRelativeTime(detail.app.lastDeployedAt)}
          </div>
        </Panel>
      </div>

      {/* Plain-English Error Card */}
      {latestErrorCard && (
        <Panel data-testid="error-card" className="border-rose-500/40 bg-rose-500/5 p-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="space-y-1">
              <div className="flex items-center gap-2 text-sm font-semibold text-rose-200">
                <AlertTriangle className="h-4 w-4 text-rose-400" />
                <span>{latestErrorCard.title}</span>
                <Badge tone="rose">{latestErrorCard.code}</Badge>
              </div>
              <p className="text-xs text-rose-100/90">{latestErrorCard.summary}</p>
              <p className="text-xs text-slate-300">{latestErrorCard.action}</p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {latestErrorCard.code === "MISSING_ENV_VARS" && (
                <Button
                  size="sm"
                  variant="primary"
                  onClick={onJumpToEnv}
                  data-testid="error-card-fix-env"
                >
                  <KeyRound className="h-3.5 w-3.5" />
                  <span>Add Env Vars</span>
                </Button>
              )}
              <CopyButton
                text={latestErrorCard.copyPromptForAi}
                label="Copy for AI"
                variant="secondary"
              />
            </div>
          </div>

          {latestErrorCard.rawExcerpt && (
            <div className="mt-3">
              <button
                type="button"
                onClick={() => setShowRawLogs((v) => !v)}
                className="inline-flex items-center gap-1 text-xs text-slate-400 hover:text-slate-200"
              >
                {showRawLogs ? (
                  <ChevronUp className="h-3.5 w-3.5" />
                ) : (
                  <ChevronDown className="h-3.5 w-3.5" />
                )}
                <span>{showRawLogs ? "Hide raw logs" : "Show raw logs"}</span>
              </button>
              {showRawLogs && (
                <pre className="mt-2 max-h-60 overflow-auto rounded-lg border border-slate-800 bg-slate-950 p-3 font-mono text-[11px] text-slate-300">
                  {latestErrorCard.rawExcerpt}
                </pre>
              )}
            </div>
          )}
        </Panel>
      )}

      {/* Active Previews */}
      <Panel className="p-5">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-white">Active Previews</h2>
          <Badge tone="neutral">{previews.length}</Badge>
        </div>
        {previews.length === 0 ? (
          <p className="text-xs text-slate-500">
            No active previews. Click <strong>Preview</strong> above or push a branch/PR to launch
            an isolated preview environment.
          </p>
        ) : (
          <div className="divide-y divide-slate-800 rounded-lg border border-slate-800 bg-[#090d16]">
            {previews.map((p) => {
              const url = previewUrl(p.ref, p.prNumber);
              const isSleeping = p.status === "sleeping";
              return (
                <div
                  key={p.id}
                  className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <StatusDot
                        tone={isSleeping ? "slate" : p.status === "live" ? "emerald" : "amber"}
                      />
                      <span className="font-mono font-medium text-slate-100">{p.ref}</span>
                      <Badge tone={isSleeping ? "neutral" : "sky"}>{p.status}</Badge>
                      <span className="font-mono text-[11px] text-slate-500">
                        {shortSha(p.commitSha)}
                      </span>
                    </div>
                    <a
                      href={url}
                      target="_blank"
                      rel="noreferrer"
                      className="mt-1 inline-flex items-center gap-1 font-mono text-[11px] text-sky-400 hover:text-sky-300"
                    >
                      <span>{url}</span>
                      <ExternalLink className="h-3 w-3" />
                    </a>
                  </div>
                  <div className="flex items-center gap-2">
                    {isSleeping ? (
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={busy}
                        onClick={() => onWakePreview(p.id)}
                      >
                        <Play className="h-3.5 w-3.5 text-emerald-400" />
                        <span>Wake</span>
                      </Button>
                    ) : (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        onClick={() => onSleepPreview(p.id)}
                      >
                        <Moon className="h-3.5 w-3.5 text-slate-400" />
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

      {/* Recent Deployments */}
      <Panel className="p-5">
        <div className="mb-3 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Sparkles className="h-4 w-4 text-sky-400" />
            <h2 className="text-sm font-semibold text-white">Recent Deployments</h2>
          </div>
          <Badge tone="neutral">
            Gate: {detail.app.deployGate === "proper" ? "Proper" : "Fast"}
          </Badge>
        </div>
        {detail.deployments.length === 0 ? (
          <p className="text-xs text-slate-500">No deployments yet.</p>
        ) : (
          <div className="divide-y divide-slate-800 rounded-lg border border-slate-800 bg-[#090d16]">
            {detail.deployments.slice(0, 12).map((dep) => (
              <div
                key={dep.id}
                className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-xs"
              >
                <div className="flex items-center gap-2.5">
                  <StatusDot
                    tone={
                      dep.status === "live"
                        ? "emerald"
                        : dep.status === "failed"
                          ? "rose"
                          : dep.status === "sleeping"
                            ? "slate"
                            : "amber"
                    }
                  />
                  <Badge tone={dep.kind === "prod" ? "sky" : "neutral"}>{dep.kind}</Badge>
                  <span className="font-mono text-slate-200">{dep.ref}</span>
                  <span className="font-mono text-[11px] text-slate-500">
                    {shortSha(dep.commitSha)}
                  </span>
                </div>
                <div className="flex items-center gap-3 text-[11px] text-slate-400">
                  <span className="capitalize">{dep.status}</span>
                  <span>{formatRelativeTime(dep.createdAt)}</span>
                </div>
              </div>
            ))}
          </div>
        )}
      </Panel>
    </div>
  );
}
