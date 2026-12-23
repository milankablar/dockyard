import type { DeployGate } from "@dockyard/core";
import {
  CheckCircle2,
  Database,
  Download,
  KeyRound,
  RotateCcw,
  Shield,
  Trash2,
  Zap,
} from "lucide-react";
import { useState } from "react";
import type { AppDetailResponse, BackupRow } from "../../lib/api.ts";
import { formatBytes, formatRelativeTime } from "../../lib/format.ts";
import { Badge, Button, Input, Modal, Panel } from "../Ui.tsx";

export function SettingsTab({
  detail,
  busy,
  onSaveEnv,
  onDeleteEnv,
  onChangeDeployGate,
  onTakeSnapshot,
  onRestoreBackup,
  onDeleteApp,
}: {
  detail: AppDetailResponse;
  busy: boolean;
  onSaveEnv: (key: string, value: string, redeploy: boolean) => Promise<void>;
  onDeleteEnv: (key: string) => Promise<void>;
  onChangeDeployGate: (gate: DeployGate) => Promise<void>;
  onTakeSnapshot: () => Promise<void>;
  onRestoreBackup: (backupId: string) => Promise<void>;
  onDeleteApp: () => Promise<void>;
}) {
  // Write-only Env Vars state
  const [envKey, setEnvKey] = useState("");
  const [envValue, setEnvValue] = useState("");
  const [redeployOnSave, setRedeployOnSave] = useState(true);

  // SQLite restore modal state
  const [restoreTarget, setRestoreTarget] = useState<BackupRow | null>(null);

  // Danger Zone delete confirmation
  const [confirmDelete, setConfirmDelete] = useState("");

  const hasSqlite = detail.appYaml?.runtime.db === "sqlite";
  const requiredEnv = detail.appYaml?.env.required ?? [];
  const storedKeySet = new Set(detail.envKeys.map((k) => k.key));

  const handleEnvSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!envKey.trim() || !envValue) {
      return;
    }
    await onSaveEnv(envKey.trim().toUpperCase(), envValue, redeployOnSave);
    setEnvKey("");
    setEnvValue("");
  };

  return (
    <div className="space-y-6">
      {/* Write-Only Environment Variables */}
      <Panel className="space-y-4 p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <KeyRound className="h-4 w-4 text-sky-400" />
            <h2 className="text-sm font-semibold text-white">Environment Variables (Write-Only)</h2>
          </div>
          <Badge tone="emerald">Encrypted with age</Badge>
        </div>
        <p className="text-xs text-slate-400">
          Values are encrypted at rest and injected directly into the container at runtime.
          Plaintext secrets can never be read back over the API.
        </p>

        {requiredEnv.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            <span className="text-slate-400">Declared required in app.yaml:</span>
            {requiredEnv.map((k) => (
              <Badge key={k} tone={storedKeySet.has(k) ? "emerald" : "amber"}>
                {k} {storedKeySet.has(k) ? "✓" : "(missing)"}
              </Badge>
            ))}
          </div>
        )}

        <form
          onSubmit={handleEnvSubmit}
          className="space-y-3 rounded-lg border border-slate-800 bg-[#090d16] p-4"
        >
          <div className="grid gap-3 sm:grid-cols-2">
            <Input
              data-testid="env-key-input"
              placeholder="KEY_NAME (e.g. OPENAI_API_KEY)"
              value={envKey}
              onChange={(e) => setEnvKey(e.target.value)}
              className="font-mono text-xs"
              required
            />
            <Input
              data-testid="env-value-input"
              type="password"
              placeholder="Secret value (write-only)"
              value={envValue}
              onChange={(e) => setEnvValue(e.target.value)}
              className="font-mono text-xs"
              required
            />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="flex cursor-pointer items-center gap-2 text-xs text-slate-300">
              <input
                type="checkbox"
                checked={redeployOnSave}
                onChange={(e) => setRedeployOnSave(e.target.checked)}
                className="h-4 w-4 rounded border-slate-600 accent-sky-500"
              />
              <span>Redeploy app immediately after saving</span>
            </label>
            <Button
              type="submit"
              size="sm"
              variant="primary"
              disabled={busy}
              data-testid="env-save-button"
            >
              Save Secret
            </Button>
          </div>
        </form>

        {detail.envKeys.length > 0 && (
          <div className="divide-y divide-slate-800 rounded-lg border border-slate-800 bg-[#090d16]">
            {detail.envKeys.map((meta) => (
              <div
                key={meta.key}
                className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-xs"
              >
                <div>
                  <div className="font-mono font-medium text-slate-100">{meta.key}</div>
                  <div className="font-mono text-[11px] text-slate-500">
                    {meta.fingerprint} · updated {formatRelativeTime(meta.updatedAt)}
                  </div>
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => void onDeleteEnv(meta.key)}
                >
                  <Trash2 className="h-3.5 w-3.5 text-rose-400" />
                </Button>
              </div>
            ))}
          </div>
        )}
      </Panel>

      {/* Deploy Gate (Fast vs Proper) */}
      <Panel className="space-y-4 p-5">
        <div>
          <h2 className="text-sm font-semibold text-white">Deploy Gate</h2>
          <p className="mt-0.5 text-xs text-slate-400">
            Choose how production deployments are gated. Header actions stay identical either way.
          </p>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <button
            type="button"
            disabled={busy}
            data-testid="gate-option-fast"
            onClick={() => void onChangeDeployGate("fast")}
            className={`rounded-xl border p-4 text-left transition-colors ${
              detail.app.deployGate === "fast"
                ? "border-sky-500 bg-sky-500/10 text-white"
                : "border-slate-800 bg-[#090d16] text-slate-400 hover:border-slate-700"
            }`}
          >
            <div className="flex items-center gap-2 text-sm font-semibold">
              <Zap className="h-4 w-4 text-amber-400" />
              <span>Fast Gate</span>
            </div>
            <p className="mt-1 text-xs text-slate-400">
              1-click Deploy and quick draft previews for rapid iteration.
            </p>
          </button>

          <button
            type="button"
            disabled={busy}
            data-testid="gate-option-proper"
            onClick={() => void onChangeDeployGate("proper")}
            className={`rounded-xl border p-4 text-left transition-colors ${
              detail.app.deployGate === "proper"
                ? "border-sky-500 bg-sky-500/10 text-white"
                : "border-slate-800 bg-[#090d16] text-slate-400 hover:border-slate-700"
            }`}
          >
            <div className="flex items-center gap-2 text-sm font-semibold">
              <Shield className="h-4 w-4 text-sky-400" />
              <span>Proper Gate</span>
            </div>
            <p className="mt-1 text-xs text-slate-400">
              Require Pull Request previews and passing CI checks before promoting to main.
            </p>
          </button>
        </div>
      </Panel>

      {/* SQLite Backups / Time Machine — rendered ONLY when app.db === "sqlite" */}
      {hasSqlite && (
        <Panel className="space-y-4 p-5" data-testid="sqlite-backups-section">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <div className="flex items-center gap-2">
                <Database className="h-4 w-4 text-sky-400" />
                <h2 className="text-sm font-semibold text-white">SQLite Backups / Time Machine</h2>
              </div>
              <p className="mt-0.5 text-xs text-slate-400">
                Online WAL-safe snapshots verified with{" "}
                <span className="font-mono">PRAGMA quick_check</span>.
              </p>
            </div>
            <Button
              size="sm"
              variant="primary"
              disabled={busy}
              onClick={() => void onTakeSnapshot()}
              data-testid="take-snapshot-button"
            >
              <Database className="h-3.5 w-3.5" />
              <span>Take Snapshot Now</span>
            </Button>
          </div>

          {detail.backups.length === 0 ? (
            <p className="text-xs text-slate-500">No snapshots recorded yet.</p>
          ) : (
            <div className="divide-y divide-slate-800 rounded-lg border border-slate-800 bg-[#090d16]">
              {detail.backups.map((b) => (
                <div
                  key={b.id}
                  className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-xs"
                >
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="font-mono font-medium text-slate-100">{b.filename}</span>
                      <Badge tone={b.integrityOk ? "emerald" : "rose"}>
                        <CheckCircle2 className="h-3 w-3" />
                        <span>{b.integrityOk ? "quick_check OK" : "Corrupt"}</span>
                      </Badge>
                    </div>
                    <div className="mt-0.5 font-mono text-[11px] text-slate-500">
                      {formatBytes(b.sizeBytes)} · {b.kind} · {formatRelativeTime(b.createdAt)}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <a
                      href={`/api/apps/${encodeURIComponent(detail.app.slug)}/backups/${encodeURIComponent(b.id)}/download`}
                      className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-800/80 px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800"
                    >
                      <Download className="h-3.5 w-3.5" />
                      <span>Download</span>
                    </a>
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={busy}
                      data-testid={`restore-backup-${b.id}`}
                      onClick={() => setRestoreTarget(b)}
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                      <span>Restore</span>
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </Panel>
      )}

      {/* Danger Zone */}
      <Panel className="space-y-3 border-rose-500/30 p-5">
        <h2 className="text-sm font-semibold text-rose-300">Danger Zone</h2>
        <p className="text-xs text-slate-400">
          Stops and removes all containers, networks, secrets, and routes for{" "}
          <span className="font-mono text-slate-200">{detail.app.slug}</span>. Type the app slug to
          confirm.
        </p>
        <div className="flex flex-wrap gap-2">
          <Input
            placeholder={detail.app.slug}
            value={confirmDelete}
            onChange={(e) => setConfirmDelete(e.target.value)}
            className="max-w-xs font-mono text-xs"
          />
          <Button
            size="sm"
            variant="danger"
            disabled={busy || confirmDelete.trim() !== detail.app.slug}
            onClick={() => void onDeleteApp()}
          >
            <Trash2 className="h-3.5 w-3.5" />
            <span>Delete App</span>
          </Button>
        </div>
      </Panel>

      {/* Confirm SQLite Restore Modal */}
      <Modal
        open={Boolean(restoreTarget)}
        title="Restore SQLite Snapshot?"
        subtitle="Dockyard will stop the container, replace the database safely, and restart it."
        onClose={() => setRestoreTarget(null)}
      >
        <div className="space-y-4 text-xs text-slate-300">
          <p>
            Restore <span className="font-mono text-white">{restoreTarget?.filename}</span>? Any
            writes made after this snapshot will be replaced.
          </p>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setRestoreTarget(null)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              disabled={busy}
              data-testid="confirm-restore-button"
              onClick={async () => {
                if (!restoreTarget) return;
                const id = restoreTarget.id;
                setRestoreTarget(null);
                await onRestoreBackup(id);
              }}
            >
              Confirm Restore
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
