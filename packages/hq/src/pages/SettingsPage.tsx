import type { SystemConfig, WorkflowMode } from "@dockyard/core";
import {
  Bell,
  Cloud,
  Database,
  Download,
  ExternalLink,
  KeyRound,
  Shield,
  Terminal,
  Trash2,
  Upload,
  Zap,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { Badge, Button, Input, Modal, Panel, Select } from "../components/Ui.tsx";
import { ApiError, api, type CliTokenSummary, type SystemSettingsResponse } from "../lib/api.ts";
import { formatRelativeTime } from "../lib/format.ts";

export function SettingsPage({ onConfigUpdated }: { onConfigUpdated: () => Promise<void> }) {
  const [settingsData, setSettingsData] = useState<SystemSettingsResponse | null>(null);
  const [cliTokens, setCliTokens] = useState<CliTokenSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Editable System Config fields
  const [ownerEmail, setOwnerEmail] = useState("");
  const [defaultWorkflowMode, setDefaultWorkflowMode] = useState<WorkflowMode>("maker");
  const [lanDirect, setLanDirect] = useState(false);
  const [remotePentestEnabled, setRemotePentestEnabled] = useState(false);

  // Offsite Restic Backup
  const [backupEnabled, setBackupEnabled] = useState(false);
  const [backupProvider, setBackupProvider] =
    useState<SystemConfig["backupConfig"]["provider"]>("s3");
  const [backupRepoUrl, setBackupRepoUrl] = useState("");
  const [backupRetentionDays, setBackupRetentionDays] = useState("30");
  const [resticPassword, setResticPassword] = useState("");
  const [resticAwsKeyId, setResticAwsKeyId] = useState("");
  const [resticAwsSecret, setResticAwsSecret] = useState("");

  // R2 Uploads (ship-assets)
  const [r2Enabled, setR2Enabled] = useState(false);
  const [r2AccountId, setR2AccountId] = useState("");
  const [r2BucketName, setR2BucketName] = useState("ship-assets");
  const [r2PublicBaseUrl, setR2PublicBaseUrl] = useState("");

  // Alerts
  const [alertEnabled, setAlertEnabled] = useState(false);
  const [alertWebhookUrl, setAlertWebhookUrl] = useState("");

  // Tokens (Write-Only)
  const [remotePentestToken, setRemotePentestToken] = useState("");
  const [feedbackApiToken, setFeedbackApiToken] = useState("");

  // Go Live on a Domain Modal
  const [showGoLiveModal, setShowGoLiveModal] = useState(false);
  const [goLiveDomain, setGoLiveDomain] = useState("");
  const [goLiveCfToken, setGoLiveCfToken] = useState("");
  const [goLiveAccessAud, setGoLiveAccessAud] = useState("");
  const [ztActivationUrl, setZtActivationUrl] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    setError(null);
    try {
      const [sRes, tokRes] = await Promise.all([
        api.getSettings(),
        api.listCliTokens().catch(() => ({ tokens: [] })),
      ]);
      setSettingsData(sRes);
      setCliTokens(tokRes.tokens);
      const cfg = sRes.config;
      setOwnerEmail(cfg.ownerEmail);
      setDefaultWorkflowMode(cfg.defaultWorkflowMode);
      setLanDirect(cfg.lanDirect);
      setRemotePentestEnabled(cfg.remotePentestEnabled);
      setBackupEnabled(cfg.backupConfig.enabled);
      setBackupProvider(cfg.backupConfig.provider);
      setBackupRepoUrl(cfg.backupConfig.repositoryUrl ?? "");
      setBackupRetentionDays(String(cfg.backupConfig.retentionDays));
      setR2Enabled(cfg.r2Config.enabled);
      setR2AccountId(cfg.r2Config.accountId ?? "");
      setR2BucketName(cfg.r2Config.bucketName ?? "ship-assets");
      setR2PublicBaseUrl(cfg.r2Config.publicBaseUrl ?? "");
      setAlertEnabled(cfg.alertConfig.enabled);
      setAlertWebhookUrl(cfg.alertConfig.webhookUrl ?? "");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to load settings.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const secrets: Record<string, string> = {};
      if (resticPassword.trim()) {
        secrets.resticPassword = resticPassword.trim();
      }
      if (resticAwsKeyId.trim()) {
        secrets.resticAwsAccessKeyId = resticAwsKeyId.trim();
      }
      if (resticAwsSecret.trim()) {
        secrets.resticAwsSecretAccessKey = resticAwsSecret.trim();
      }
      if (remotePentestToken.trim()) {
        secrets.remotePentestToken = remotePentestToken.trim();
      }
      if (feedbackApiToken.trim()) {
        secrets.feedbackApiToken = feedbackApiToken.trim();
      }

      await api.updateSettings({
        ownerEmail: ownerEmail.trim(),
        defaultWorkflowMode,
        lanDirect,
        remotePentestEnabled,
        backupConfig: {
          enabled: backupEnabled,
          provider: backupProvider,
          repositoryUrl: backupRepoUrl.trim() || undefined,
          retentionDays: Number.parseInt(backupRetentionDays, 10) || 30,
        },
        r2Config: {
          enabled: r2Enabled,
          accountId: r2AccountId.trim() || undefined,
          bucketName: r2BucketName.trim() || undefined,
          publicBaseUrl: r2PublicBaseUrl.trim() || undefined,
        },
        alertConfig: {
          enabled: alertEnabled,
          channels: alertEnabled && alertWebhookUrl.trim() ? ["webhook"] : [],
          webhookUrl: alertWebhookUrl.trim() || undefined,
        },
        ...(Object.keys(secrets).length > 0 ? { secrets } : {}),
      });

      // Immediately clear write-only secret inputs
      setResticPassword("");
      setResticAwsKeyId("");
      setResticAwsSecret("");
      setRemotePentestToken("");
      setFeedbackApiToken("");

      setNotice("Settings saved.");
      await loadAll();
      await onConfigUpdated();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to save settings.");
    } finally {
      setBusy(false);
    }
  };

  const handleSendTestAlert = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.sendTestAlert();
      setNotice(res.message);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to send test alert.");
    } finally {
      setBusy(false);
    }
  };

  const handleExportConfig = async () => {
    setBusy(true);
    setError(null);
    try {
      const snapshot = await api.exportConfig();
      const blob = new Blob([JSON.stringify(snapshot, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `dockyard-config-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      setNotice("Exported portable IaC config JSON (zero plaintext secrets included).");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to export config.");
    } finally {
      setBusy(false);
    }
  };

  const handleImportConfig = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) {
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const text = await file.text();
      const parsed: unknown = JSON.parse(text);
      const res = await api.importConfig(parsed);
      setNotice(
        `Imported IaC snapshot (${res.importedApps} app(s), ${res.importedGroups} group(s)).`,
      );
      await loadAll();
      await onConfigUpdated();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to import config snapshot.");
    } finally {
      setBusy(false);
      e.target.value = "";
    }
  };

  const handleGoLiveSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setZtActivationUrl(null);
    try {
      await api.connectCloudflare({
        apiToken: goLiveCfToken.trim(),
        domain: goLiveDomain.trim(),
        accessAud: goLiveAccessAud.trim() || undefined,
      });
      setGoLiveCfToken("");
      setShowGoLiveModal(false);
      setNotice(`Connected to live domain ${goLiveDomain.trim()}!`);
      await loadAll();
      await onConfigUpdated();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setZtActivationUrl(
          typeof err.data?.activationUrl === "string"
            ? err.data.activationUrl
            : "https://one.dash.cloudflare.com/",
        );
      }
      setError(err instanceof ApiError ? err.message : "Failed to connect Cloudflare.");
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeCliToken = async (id: string) => {
    setBusy(true);
    try {
      await api.revokeCliToken(id);
      setNotice("Revoked CLI token.");
      await loadAll();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to revoke CLI token.");
    } finally {
      setBusy(false);
    }
  };

  if (loading || !settingsData) {
    return <Panel className="h-56 animate-pulse p-6" />;
  }

  const configuredSet = new Set(settingsData.configuredSecrets);
  const isLocal = settingsData.config.mode === "local";

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-white">Settings</h1>
          <p className="mt-0.5 text-xs text-slate-400">
            Control-plane mode, offsite backups, alerts, remote pentest tokens, and portable IaC
            config.
          </p>
        </div>
        {isLocal && (
          <Button
            variant="primary"
            onClick={() => setShowGoLiveModal(true)}
            data-testid="go-live-button"
          >
            <Cloud className="h-4 w-4" />
            <span>Go Live on a Domain</span>
          </Button>
        )}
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

      <form onSubmit={handleSaveSettings} className="space-y-5">
        {/* General & Workflow */}
        <Panel className="space-y-4 p-5">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-white">General &amp; Workflow Defaults</h2>
            <Badge tone={isLocal ? "neutral" : "sky"}>
              {isLocal ? "Local Mode (*.localhost)" : `Cloudflare (${settingsData.config.domain})`}
            </Badge>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="settings-owner-email" className="mb-1 block text-xs text-slate-300">
                Owner Email (Break-Glass Protected)
              </label>
              <Input
                id="settings-owner-email"
                type="email"
                value={ownerEmail}
                onChange={(e) => setOwnerEmail(e.target.value)}
                required
              />
            </div>

            <div>
              <label htmlFor="settings-workflow" className="mb-1 block text-xs text-slate-300">
                Default Workflow Mode for New Apps
              </label>
              <Select
                id="settings-workflow"
                value={defaultWorkflowMode}
                onChange={(e) => setDefaultWorkflowMode(e.target.value as WorkflowMode)}
              >
                <option value="maker">Maker Mode (Plain-English Publish &amp; Undo)</option>
                <option value="pro">Pro Mode (PR Previews &amp; Protected Main)</option>
              </Select>
            </div>
          </div>

          <label className="flex cursor-pointer items-center gap-2 text-xs text-slate-300">
            <input
              type="checkbox"
              checked={lanDirect}
              onChange={(e) => setLanDirect(e.target.checked)}
              className="h-4 w-4 rounded border-slate-600 accent-sky-500"
            />
            <span>Enable LAN direct HTTP access on local network</span>
          </label>
        </Panel>

        {/* Offsite Restic Backups */}
        <Panel className="space-y-4 p-5">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Database className="h-4 w-4 text-sky-400" />
              <h2 className="text-sm font-semibold text-white">Offsite Backups (restic)</h2>
            </div>
            <Badge tone={configuredSet.has("restic_password") ? "emerald" : "neutral"}>
              {configuredSet.has("restic_password") ? "Vault Password Set" : "No Password Set"}
            </Badge>
          </div>

          <label className="flex cursor-pointer items-center gap-2 text-xs text-slate-300">
            <input
              type="checkbox"
              checked={backupEnabled}
              onChange={(e) => setBackupEnabled(e.target.checked)}
              className="h-4 w-4 rounded border-slate-600 accent-sky-500"
            />
            <span>
              Enable nightly encrypted restic backups (excludes previews &amp; master.key)
            </span>
          </label>

          <div className="grid gap-3 sm:grid-cols-3">
            <div>
              <label htmlFor="backup-provider" className="mb-1 block text-xs text-slate-400">
                Provider
              </label>
              <Select
                id="backup-provider"
                value={backupProvider}
                onChange={(e) =>
                  setBackupProvider(e.target.value as SystemConfig["backupConfig"]["provider"])
                }
              >
                <option value="local">Local</option>
                <option value="s3">S3</option>
                <option value="r2">Cloudflare R2</option>
                <option value="b2">Backblaze B2</option>
                <option value="sftp">SFTP</option>
              </Select>
            </div>
            <div>
              <label htmlFor="backup-repo-url" className="mb-1 block text-xs text-slate-400">
                Repository URL
              </label>
              <Input
                id="backup-repo-url"
                placeholder="s3:https://.../dockyard"
                value={backupRepoUrl}
                onChange={(e) => setBackupRepoUrl(e.target.value)}
              />
            </div>
            <div>
              <label htmlFor="backup-retention" className="mb-1 block text-xs text-slate-400">
                Retention (days)
              </label>
              <Input
                id="backup-retention"
                type="number"
                min={1}
                max={3650}
                value={backupRetentionDays}
                onChange={(e) => setBackupRetentionDays(e.target.value)}
              />
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-3">
            <Input
              type="password"
              placeholder="New restic password (write-only)"
              value={resticPassword}
              onChange={(e) => setResticPassword(e.target.value)}
            />
            <Input
              type="password"
              placeholder="AWS/R2 Access Key ID (write-only)"
              value={resticAwsKeyId}
              onChange={(e) => setResticAwsKeyId(e.target.value)}
            />
            <Input
              type="password"
              placeholder="AWS/R2 Secret Access Key (write-only)"
              value={resticAwsSecret}
              onChange={(e) => setResticAwsSecret(e.target.value)}
            />
          </div>
        </Panel>

        {/* R2 Upload Settings (ship-assets) */}
        <Panel className="space-y-4 p-5">
          <div className="flex items-center gap-2">
            <Upload className="h-4 w-4 text-sky-400" />
            <h2 className="text-sm font-semibold text-white">
              R2 Screenshot Storage (<span className="font-mono">ship-assets</span>)
            </h2>
          </div>
          <label className="flex cursor-pointer items-center gap-2 text-xs text-slate-300">
            <input
              type="checkbox"
              checked={r2Enabled}
              onChange={(e) => setR2Enabled(e.target.checked)}
              className="h-4 w-4 rounded border-slate-600 accent-sky-500"
            />
            <span>Store feedback &amp; ship extension screenshots in Cloudflare R2</span>
          </label>
          <div className="grid gap-3 sm:grid-cols-3">
            <Input
              placeholder="Cloudflare Account ID"
              value={r2AccountId}
              onChange={(e) => setR2AccountId(e.target.value)}
            />
            <Input
              placeholder="Bucket name (e.g. ship-assets)"
              value={r2BucketName}
              onChange={(e) => setR2BucketName(e.target.value)}
            />
            <Input
              type="url"
              placeholder="Public Base URL (https://assets...)"
              value={r2PublicBaseUrl}
              onChange={(e) => setR2PublicBaseUrl(e.target.value)}
            />
          </div>
        </Panel>

        {/* Alert Webhooks */}
        <Panel className="space-y-4 p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Bell className="h-4 w-4 text-amber-400" />
              <h2 className="text-sm font-semibold text-white">Alert Webhooks</h2>
            </div>
            <Button size="sm" variant="secondary" disabled={busy} onClick={handleSendTestAlert}>
              <Zap className="h-3.5 w-3.5" />
              <span>Send Test Alert</span>
            </Button>
          </div>

          <label className="flex cursor-pointer items-center gap-2 text-xs text-slate-300">
            <input
              type="checkbox"
              checked={alertEnabled}
              onChange={(e) => setAlertEnabled(e.target.checked)}
              className="h-4 w-4 rounded border-slate-600 accent-sky-500"
            />
            <span>
              Notify on deploy failures, backup failures, 5xx bursts, and high-severity findings
            </span>
          </label>

          <Input
            type="url"
            placeholder="Discord, Telegram, ntfy, or generic JSON webhook URL"
            value={alertWebhookUrl}
            onChange={(e) => setAlertWebhookUrl(e.target.value)}
          />
        </Panel>

        {/* Remote Pentest (blackbox) & Feedback Tokens */}
        <Panel className="space-y-4 p-5">
          <div className="flex items-center gap-2">
            <Shield className="h-4 w-4 text-sky-400" />
            <h2 className="text-sm font-semibold text-white">
              Remote Pentest (<span className="font-mono">blackbox</span>) &amp; Extension Tokens
            </h2>
          </div>

          <label className="flex cursor-pointer items-center gap-2 text-xs text-slate-300">
            <input
              type="checkbox"
              checked={remotePentestEnabled}
              onChange={(e) => setRemotePentestEnabled(e.target.checked)}
              className="h-4 w-4 rounded border-slate-600 accent-sky-500"
            />
            <span>Enable remote blackbox pentest worker queue (/api/pentest/jobs/next)</span>
          </label>

          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <div className="mb-1 flex items-center justify-between text-xs text-slate-400">
                <span>Remote Pentest Worker Token</span>
                <Badge tone={configuredSet.has("remote_pentest_token") ? "emerald" : "neutral"}>
                  {configuredSet.has("remote_pentest_token") ? "Configured" : "Not set"}
                </Badge>
              </div>
              <Input
                type="password"
                placeholder="Set or rotate pentest bearer token"
                value={remotePentestToken}
                onChange={(e) => setRemotePentestToken(e.target.value)}
              />
            </div>

            <div>
              <div className="mb-1 flex items-center justify-between text-xs text-slate-400">
                <span>Ship Chrome Extension Feedback Token</span>
                <Badge tone={configuredSet.has("feedback_api_token") ? "emerald" : "neutral"}>
                  {configuredSet.has("feedback_api_token") ? "Configured" : "Not set"}
                </Badge>
              </div>
              <Input
                type="password"
                placeholder="Set or rotate feedback bearer token"
                value={feedbackApiToken}
                onChange={(e) => setFeedbackApiToken(e.target.value)}
              />
            </div>
          </div>
        </Panel>

        <div className="flex justify-end">
          <Button type="submit" variant="primary" disabled={busy}>
            <KeyRound className="h-4 w-4" />
            <span>{busy ? "Saving..." : "Save Settings"}</span>
          </Button>
        </div>
      </form>

      {/* Portable Config IaC Export & Import */}
      <Panel className="p-5">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="text-sm font-semibold text-white">Config-as-Code (Portable Snapshot)</h2>
            <p className="mt-0.5 text-xs text-slate-400">
              Export or restore system config, Address Book groups, and app definitions. Secret key
              names are included; plaintext values are strictly excluded.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="secondary" size="sm" disabled={busy} onClick={handleExportConfig}>
              <Download className="h-3.5 w-3.5" />
              <span>Export JSON</span>
            </Button>
            <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/80 px-2.5 py-1.5 text-xs font-medium text-slate-100 hover:bg-slate-800">
              <Upload className="h-3.5 w-3.5" />
              <span>Import JSON</span>
              <input
                type="file"
                accept="application/json"
                className="hidden"
                onChange={handleImportConfig}
              />
            </label>
          </div>
        </div>
      </Panel>

      {/* Authorized CLI Tokens */}
      <Panel className="p-5">
        <div className="mb-3 flex items-center gap-2">
          <Terminal className="h-4 w-4 text-sky-400" />
          <h2 className="text-sm font-semibold text-white">Authorized CLI Devices</h2>
        </div>
        {cliTokens.length === 0 ? (
          <p className="text-xs text-slate-500">
            No CLI devices authorized yet. Run <span className="font-mono">dockyard init</span> on
            your workstation to pair via <span className="font-mono">/cli-auth</span>.
          </p>
        ) : (
          <div className="divide-y divide-slate-800 rounded-lg border border-slate-800 bg-[#090d16]">
            {cliTokens.map((tok) => (
              <div key={tok.id} className="flex items-center justify-between px-4 py-2.5 text-xs">
                <div>
                  <div className="font-medium text-slate-200">{tok.name}</div>
                  <div className="font-mono text-[11px] text-slate-500">
                    created {formatRelativeTime(tok.createdAt)} · last used{" "}
                    {formatRelativeTime(tok.lastUsedAt)}
                  </div>
                </div>
                <Button
                  size="sm"
                  variant="danger"
                  disabled={busy}
                  onClick={() => handleRevokeCliToken(tok.id)}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>Revoke</span>
                </Button>
              </div>
            ))}
          </div>
        )}
      </Panel>

      {/* Go Live on a Domain Modal */}
      <Modal
        open={showGoLiveModal}
        title="Go Live on Your Domain"
        subtitle="Upgrade from Local Mode (*.localhost) to Cloudflare Tunnel & Zero Trust Access without losing any apps."
        onClose={() => setShowGoLiveModal(false)}
      >
        <form onSubmit={handleGoLiveSubmit} className="space-y-4">
          <div>
            <label htmlFor="golive-domain" className="mb-1 block text-xs text-slate-300">
              Domain Name
            </label>
            <Input
              id="golive-domain"
              placeholder="yourdomain.dev"
              value={goLiveDomain}
              onChange={(e) => setGoLiveDomain(e.target.value)}
              required
            />
          </div>
          <div>
            <label htmlFor="golive-token" className="mb-1 block text-xs text-slate-300">
              Cloudflare API Token
            </label>
            <Input
              id="golive-token"
              type="password"
              placeholder="Scoped Zone DNS + Tunnel + Access token"
              value={goLiveCfToken}
              onChange={(e) => setGoLiveCfToken(e.target.value)}
              required
            />
          </div>
          <div>
            <label htmlFor="golive-aud" className="mb-1 block text-xs text-slate-300">
              Cloudflare Access AUD (optional)
            </label>
            <Input
              id="golive-aud"
              placeholder="Optional Access Application Audience Tag"
              value={goLiveAccessAud}
              onChange={(e) => setGoLiveAccessAud(e.target.value)}
            />
          </div>

          {ztActivationUrl && (
            <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-200">
              Zero Trust is not active yet.{" "}
              <a
                href={ztActivationUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 underline"
              >
                Activate Zero Trust Free <ExternalLink className="h-3 w-3" />
              </a>
            </div>
          )}

          <div className="flex justify-end gap-2 pt-2">
            <Button variant="ghost" onClick={() => setShowGoLiveModal(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={busy}>
              <Cloud className="h-4 w-4" />
              <span>{busy ? "Connecting..." : "Connect & Go Live"}</span>
            </Button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
