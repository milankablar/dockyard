import type { AppAccessLevel } from "@dockyard/core";
import {
  AlertTriangle,
  CheckCircle2,
  Globe,
  Lock,
  Shield,
  ShieldAlert,
  Sparkles,
  Users,
} from "lucide-react";
import { useState } from "react";
import type { AddressBookGroup, AppDetailResponse, PentestFindingRow } from "../../lib/api.ts";
import { formatRelativeTime } from "../../lib/format.ts";
import { Badge, Button, CopyButton, Input, Modal, Panel, Textarea } from "../Ui.tsx";

const SEVERITY_TONE: Record<PentestFindingRow["severity"], "rose" | "amber" | "sky" | "neutral"> = {
  critical: "rose",
  high: "rose",
  medium: "amber",
  low: "sky",
  info: "neutral",
};

export function AccessSecurityTab({
  detail,
  groups,
  busy,
  onChangeVisibility,
  onToggleGroup,
  onSaveCustomDomain,
  onApproveExposure,
  onRejectExposure,
  onRunScan,
  onSuppressFinding,
}: {
  detail: AppDetailResponse;
  groups: AddressBookGroup[];
  busy: boolean;
  onChangeVisibility: (level: AppAccessLevel) => void;
  onToggleGroup: (groupId: string) => void;
  onSaveCustomDomain: (domain: string | null) => void;
  onApproveExposure: () => void;
  onRejectExposure: () => void;
  onRunScan: () => void;
  onSuppressFinding: (findingId: string, reason: string) => Promise<void>;
}) {
  const [customDomain, setCustomDomain] = useState(detail.app.customDomain ?? "");
  const [suppressTarget, setSuppressTarget] = useState<PentestFindingRow | null>(null);
  const [suppressReason, setSuppressReason] = useState("");

  const openFindings = detail.pentestFindings.filter((f) => f.status === "open");
  const otherFindings = detail.pentestFindings.filter((f) => f.status !== "open");
  const latestRun = detail.pentestRuns[0];

  const handleConfirmSuppress = async () => {
    if (!suppressTarget || !suppressReason.trim()) {
      return;
    }
    await onSuppressFinding(suppressTarget.id, suppressReason.trim());
    setSuppressTarget(null);
    setSuppressReason("");
  };

  return (
    <div className="space-y-6">
      {/* Pending Exposure Widening Approval Banner */}
      {detail.pendingExposure && (
        <Panel className="border-amber-500/40 bg-amber-500/10 p-5">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div>
              <div className="flex items-center gap-2 text-sm font-semibold text-amber-200">
                <AlertTriangle className="h-4 w-4 text-amber-400" />
                <span>Exposure Widening Pending Approval</span>
              </div>
              <p className="mt-1 text-xs text-amber-100/90">
                Incoming <span className="font-mono">app.yaml</span> requests visibility{" "}
                <strong className="font-mono">{detail.pendingExposure.default}</strong>
                {detail.pendingExposure.public_paths.length > 0
                  ? ` with public paths: ${detail.pendingExposure.public_paths.join(", ")}`
                  : ""}
                .
              </p>
            </div>
            <div className="flex items-center gap-2">
              <Button size="sm" variant="ghost" disabled={busy} onClick={onRejectExposure}>
                Reject
              </Button>
              <Button size="sm" variant="primary" disabled={busy} onClick={onApproveExposure}>
                Approve Exposure
              </Button>
            </div>
          </div>
        </Panel>
      )}

      {/* Visibility Selector */}
      <Panel className="space-y-4 p-5">
        <div>
          <h2 className="text-sm font-semibold text-white">Access &amp; Visibility</h2>
          <p className="mt-0.5 text-xs text-slate-400">
            Control who can reach this app. Switching to Public requires a passing security scan.
          </p>
        </div>

        <div className="grid gap-3 sm:grid-cols-3">
          {(
            [
              {
                id: "private" as const,
                label: "Private",
                desc: "Owner only",
                icon: Lock,
              },
              {
                id: "gated" as const,
                label: "People",
                desc: "Selected People groups",
                icon: Users,
              },
              {
                id: "public" as const,
                label: "Public",
                desc: "Open to everyone",
                icon: Globe,
              },
            ] as const
          ).map(({ id, label, desc, icon: Icon }) => {
            const active = detail.app.visibility === id;
            return (
              <button
                key={id}
                type="button"
                disabled={busy}
                data-testid={`visibility-${id}`}
                onClick={() => onChangeVisibility(id)}
                className={`flex flex-col items-start gap-1.5 rounded-xl border p-4 text-left transition-colors ${
                  active
                    ? "border-sky-500 bg-sky-500/10 text-white"
                    : "border-slate-800 bg-[#090d16] text-slate-400 hover:border-slate-700"
                }`}
              >
                <Icon className={`h-4 w-4 ${active ? "text-sky-400" : "text-slate-500"}`} />
                <div className="text-sm font-semibold">{label}</div>
                <div className="text-xs text-slate-400">{desc}</div>
              </button>
            );
          })}
        </div>

        {/* People Group Bindings */}
        {detail.app.visibility === "gated" && (
          <div className="space-y-2 border-t border-slate-800 pt-4">
            <div className="text-xs font-medium text-slate-300">Allowed People Groups</div>
            {groups.length === 0 ? (
              <p className="text-xs text-slate-500">
                No People groups yet. Create one in the <strong>People</strong> tab.
              </p>
            ) : (
              <div className="flex flex-wrap gap-2">
                {groups.map((grp) => {
                  const selected = detail.groupIds.includes(grp.id);
                  return (
                    <button
                      key={grp.id}
                      type="button"
                      disabled={busy}
                      data-testid={`group-toggle-${grp.slug}`}
                      onClick={() => onToggleGroup(grp.id)}
                      className={`inline-flex items-center gap-2 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors ${
                        selected
                          ? "border-sky-500/60 bg-sky-500/15 text-sky-200"
                          : "border-slate-800 bg-[#090d16] text-slate-400 hover:border-slate-700"
                      }`}
                    >
                      <Users className="h-3.5 w-3.5" />
                      <span>{grp.name}</span>
                      <span className="text-[10px] text-slate-500">({grp.emails.length})</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* Custom Domain */}
        <div className="border-t border-slate-800 pt-4">
          <label
            htmlFor="app-custom-domain"
            className="mb-1.5 block text-xs font-medium text-slate-300"
          >
            Custom Domain (optional)
          </label>
          <div className="flex flex-wrap gap-2">
            <Input
              id="app-custom-domain"
              value={customDomain}
              onChange={(e) => setCustomDomain(e.target.value)}
              placeholder="app.example.com"
              className="max-w-sm font-mono text-xs"
            />
            <Button
              size="sm"
              variant="secondary"
              disabled={busy}
              onClick={() => onSaveCustomDomain(customDomain.trim() || null)}
            >
              Save Domain
            </Button>
          </div>
        </div>
      </Panel>

      {/* Security Scan Section */}
      <Panel className="space-y-4 p-5" id="security">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <Shield className="h-4 w-4 text-sky-400" />
              <h2 className="text-sm font-semibold text-white">Security Scan</h2>
              <Badge tone={detail.pentestLlmEnabled ? "sky" : "neutral"}>
                {detail.pentestLlmEnabled
                  ? `Built-in + Kali/LLM (${detail.pentestLlmModel})`
                  : "Built-in Scanner"}
              </Badge>
            </div>
            <p className="mt-0.5 text-xs text-slate-400">
              Runs against a throwaway staging container on an isolated zero-egress network with
              dummy env stubs — never touches production data or secrets.
            </p>
          </div>
          <Button
            size="sm"
            variant="primary"
            disabled={busy}
            onClick={onRunScan}
            data-testid="run-security-scan"
          >
            <Sparkles className="h-3.5 w-3.5" />
            <span>{busy ? "Scanning..." : "Run Scan"}</span>
          </Button>
        </div>

        {latestRun && (
          <div className="flex flex-wrap items-center gap-3 rounded-lg border border-slate-800 bg-[#090d16] px-3.5 py-2.5 text-xs text-slate-300">
            <span>
              Last scan: <strong>{latestRun.status}</strong> ({latestRun.adapter})
            </span>
            <span className="text-slate-500">·</span>
            <span className="text-slate-400">{formatRelativeTime(latestRun.createdAt)}</span>
          </div>
        )}

        {openFindings.length === 0 ? (
          <div className="flex items-center gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/5 px-4 py-3 text-xs text-emerald-200">
            <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
            <span>No open security findings.</span>
          </div>
        ) : (
          <div className="space-y-3">
            {openFindings.map((finding) => (
              <div key={finding.id} className="rounded-lg border border-slate-800 bg-[#090d16] p-4">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge tone={SEVERITY_TONE[finding.severity]}>
                        {finding.severity.toUpperCase()}
                      </Badge>
                      <span className="text-sm font-semibold text-white">{finding.title}</span>
                    </div>
                    <div className="font-mono text-[11px] text-slate-400">
                      {finding.method} {finding.path} · {finding.rule}
                    </div>
                    <p className="text-xs text-slate-300">{finding.description}</p>
                  </div>
                  <div className="flex items-center gap-2">
                    <CopyButton text={finding.fixPrompt} label="Copy Fix" />
                    <Button
                      size="sm"
                      variant="ghost"
                      data-testid={`suppress-finding-${finding.id}`}
                      onClick={() => setSuppressTarget(finding)}
                    >
                      Suppress
                    </Button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}

        {otherFindings.length > 0 && (
          <div className="space-y-1.5 border-t border-slate-800 pt-3">
            <div className="text-[11px] font-medium uppercase tracking-wider text-slate-500">
              Resolved &amp; Suppressed ({otherFindings.length})
            </div>
            {otherFindings.map((f) => (
              <div
                key={f.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-slate-800/70 bg-[#090d16] px-3 py-2 text-xs text-slate-400"
              >
                <div className="flex items-center gap-2">
                  <ShieldAlert className="h-3.5 w-3.5 text-slate-500" />
                  <span>{f.title}</span>
                </div>
                <div className="flex items-center gap-2">
                  <Badge tone="neutral">{f.status}</Badge>
                  {f.suppressReason && (
                    <span className="text-[11px] text-slate-500">{f.suppressReason}</span>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </Panel>

      {/* Suppress Finding Modal */}
      <Modal
        open={Boolean(suppressTarget)}
        title="Suppress Security Finding"
        subtitle="Record an audited reason why this finding is accepted or mitigated externally."
        onClose={() => {
          setSuppressTarget(null);
          setSuppressReason("");
        }}
      >
        <div className="space-y-4">
          <div className="text-xs text-slate-300">{suppressTarget?.title}</div>
          <Textarea
            rows={3}
            data-testid="suppress-reason-input"
            placeholder="e.g. Mitigated at Cloudflare Access edge policy"
            value={suppressReason}
            onChange={(e) => setSuppressReason(e.target.value)}
          />
          <div className="flex justify-end gap-2">
            <Button
              variant="ghost"
              onClick={() => {
                setSuppressTarget(null);
                setSuppressReason("");
              }}
            >
              Cancel
            </Button>
            <Button
              variant="primary"
              disabled={busy || !suppressReason.trim()}
              onClick={() => void handleConfirmSuppress()}
              data-testid="confirm-suppress-button"
            >
              Confirm Suppression
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
