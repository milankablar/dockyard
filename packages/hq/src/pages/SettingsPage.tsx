import type { DeployGate, SystemConfig } from "@dockyard/core";
import {
  Activity,
  ArrowUpCircle,
  Bell,
  CheckCircle2,
  Cloud,
  Database,
  ExternalLink,
  Github,
  HardDrive,
  KeyRound,
  RefreshCw,
  Shield,
  Terminal,
  Trash2,
  XCircle,
  Zap,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { Badge, Button, CopyButton, Input, Modal, Panel, Select } from "../components/Ui.tsx";
import {
  ApiError,
  api,
  type CliTokenSummary,
  type DoctorResponse,
  type SystemSettingsResponse,
} from "../lib/api.ts";
import { formatBytes, formatRelativeTime } from "../lib/format.ts";

const DEFAULT_SCANNER_IMAGE = "ghcr.io/milankablar/dockyard-scanner:latest";

export function SettingsPage({ onConfigUpdated }: { onConfigUpdated: () => Promise<void> }) {
  const [settingsData, setSettingsData] = useState<SystemSettingsResponse | null>(null);
  const [doctor, setDoctor] = useState<DoctorResponse | null>(null);
  const [cliTokens, setCliTokens] = useState<CliTokenSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Section 1: Connections & Defaults
  const [ownerEmail, setOwnerEmail] = useState("");
  const [defaultDeployGate, setDefaultDeployGate] = useState<DeployGate>("fast");
  const [agentIssueLabel, setAgentIssueLabel] = useState("agent");
  const [lanDirect, setLanDirect] = useState(false);

  // Section 2: Security Scanner (Kali + LLM API)
  const [llmEnabled, setLlmEnabled] = useState(false);
  const [llmBaseUrl, setLlmBaseUrl] = useState("");
  const [llmModel, setLlmModel] = useState("");
  const [llmKaliImage, setLlmKaliImage] = useState(DEFAULT_SCANNER_IMAGE);
  const [llmApiKey, setLlmApiKey] = useState("");

  // Section 3: Operations (Backups, Alerts, Extension Token, Upgrade)
  const [backupEnabled, setBackupEnabled] = useState(false);
  const [backupProvider, setBackupProvider] =
    useState<SystemConfig["backupConfig"]["provider"]>("s3");
  const [backupRepoUrl, setBackupRepoUrl] = useState("");
  const [backupRetentionDays, setBackupRetentionDays] = useState("30");
  const [resticPassword, setResticPassword] = useState("");
  const [resticAwsKeyId, setResticAwsKeyId] = useState("");
  const [resticAwsSecret, setResticAwsSecret] = useState("");
  const [alertEnabled, setAlertEnabled] = useState(false);
  const [alertWebhookUrl, setAlertWebhookUrl] = useState("");
  const [feedbackApiToken, setFeedbackApiToken] = useState("");
  const [targetImage, setTargetImage] = useState("ghcr.io/milankablar/dockyard:latest");

  // Go Live Modal (1 single Cloudflare API token input — NO AUD field!)
  const [showGoLiveModal, setShowGoLiveModal] = useState(false);
  const [goLiveDomain, setGoLiveDomain] = useState("");
  const [goLiveCfToken, setGoLiveCfToken] = useState("");
  const [ztActivationUrl, setZtActivationUrl] = useState<string | null>(null);

  // One-time Recovery Key Modal
  const [showRecoveryModal, setShowRecoveryModal] = useState(false);
  const [recoveryKey, setRecoveryKey] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    setError(null);
    try {
      const [sRes, docRes, tokRes] = await Promise.all([
        api.getSettings(),
        api.getDoctor().catch(() => null),
        api.listCliTokens().catch(() => ({ tokens: [] })),
      ]);
      setSettingsData(sRes);
      setDoctor(docRes);
      setCliTokens(tokRes.tokens);

      const cfg = sRes.config;
      setOwnerEmail(cfg.ownerEmail);
      setDefaultDeployGate(cfg.defaultDeployGate);
      setAgentIssueLabel(cfg.agentIssueLabel ?? "agent");
      setLanDirect(cfg.lanDirect);

      setLlmEnabled(cfg.pentestLlmConfig.enabled);
      setLlmBaseUrl(cfg.pentestLlmConfig.baseUrl ?? "");
      setLlmModel(cfg.pentestLlmConfig.model ?? "");
      setLlmKaliImage(cfg.pentestLlmConfig.kaliImage ?? DEFAULT_SCANNER_IMAGE);

      setBackupEnabled(cfg.backupConfig.enabled);
      setBackupProvider(cfg.backupConfig.provider);
      setBackupRepoUrl(cfg.backupConfig.repositoryUrl ?? "");
      setBackupRetentionDays(String(cfg.backupConfig.retentionDays));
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

  // Smooth scroll to #health when navigated via /doctor or sidebar status dot
  useEffect(() => {
    if (!loading && window.location.hash === "#health") {
      document.getElementById("health")?.scrollIntoView({ behavior: "smooth" });
    }
  }, [loading]);

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const secrets: Record<string, string> = {};
      if (resticPassword.trim()) secrets.resticPassword = resticPassword.trim();
      if (resticAwsKeyId.trim()) secrets.resticAwsAccessKeyId = resticAwsKeyId.trim();
      if (resticAwsSecret.trim()) secrets.resticAwsSecretAccessKey = resticAwsSecret.trim();
      if (llmApiKey.trim()) secrets.pentestLlmApiKey = llmApiKey.trim();
      if (feedbackApiToken.trim()) secrets.feedbackApiToken = feedbackApiToken.trim();

      await api.updateSettings({
        ownerEmail: ownerEmail.trim(),
        defaultDeployGate,
        agentIssueLabel: agentIssueLabel.trim() || "agent",
        lanDirect,
        pentestLlmConfig: {
          enabled: llmEnabled,
          baseUrl: llmBaseUrl.trim() || undefined,
          model: llmModel.trim() || undefined,
          kaliImage: llmKaliImage.trim() || DEFAULT_SCANNER_IMAGE,
        },
        backupConfig: {
          enabled: backupEnabled,
          provider: backupProvider,
          repositoryUrl: backupRepoUrl.trim() || undefined,
          retentionDays: Number.parseInt(backupRetentionDays, 10) || 30,
        },
        alertConfig: {
          enabled: alertEnabled,
          channels: alertEnabled && alertWebhookUrl.trim() ? ["webhook"] : [],
          webhookUrl: alertWebhookUrl.trim() || undefined,
        },
        ...(Object.keys(secrets).length > 0 ? { secrets } : {}),
      });

      setResticPassword("");
      setResticAwsKeyId("");
      setResticAwsSecret("");
      setLlmApiKey("");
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

  const handleOpenRecoveryKey = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await api.getRecoveryKey();
      setRecoveryKey(res.recoveryKey);
      setShowRecoveryModal(true);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to load recovery key.");
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmRecoveryKey = async () => {
    setBusy(true);
    try {
      await api.confirmRecoveryKey();
      setRecoveryKey(null);
      setShowRecoveryModal(false);
      setNotice("Vault recovery key confirmed and permanently sealed (410 Gone).");
      await loadAll();
      await onConfigUpdated();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to confirm recovery key.");
    } finally {
      setBusy(false);
    }
  };

  const handleRunJanitor = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.runJanitor();
      setNotice(
        `Janitor finished: removed ${res.result.removedImages.length} old image(s), reclaimed ${formatBytes(res.result.reclaimedBuildCacheBytes)} build cache.`,
      );
      await loadAll();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to run janitor.");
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

  const handleUpgrade = async () => {
    if (!targetImage.trim()) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.triggerUpgrade(targetImage.trim());
      setNotice(`Control-plane upgrade triggered for ${targetImage.trim()}.`);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to trigger self-upgrade.");
    } finally {
      setBusy(false);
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
            Connections, security scanner (Kali + LLM), and live system health.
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

      <form onSubmit={handleSaveSettings} className="space-y-6">
        {/* SECTION 1: Connections & Recovery Key */}
        <Panel className="space-y-5 p-5" data-testid="settings-section-connections">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Cloud className="h-4 w-4 text-sky-400" />
              <h2 className="text-sm font-semibold text-white">
                1. Connections &amp; Recovery Key
              </h2>
            </div>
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
              <label htmlFor="settings-deploy-gate" className="mb-1 block text-xs text-slate-300">
                Default Deploy Gate for New Apps
              </label>
              <Select
                id="settings-deploy-gate"
                value={defaultDeployGate}
                onChange={(e) => setDefaultDeployGate(e.target.value as DeployGate)}
              >
                <option value="fast">Fast (1-click Deploy &amp; quick previews)</option>
                <option value="proper">Proper (PR previews + green CI required)</option>
              </Select>
            </div>
          </div>

          <div className="max-w-md">
            <label
              htmlFor="settings-agent-issue-label"
              className="mb-1 block text-xs text-slate-300"
            >
              Agent Issue Label
            </label>
            <Input
              id="settings-agent-issue-label"
              data-testid="settings-agent-issue-label"
              value={agentIssueLabel}
              onChange={(e) => setAgentIssueLabel(e.target.value)}
              placeholder="agent"
              maxLength={40}
              className="font-mono text-xs"
            />
            <p className="mt-1 text-[11px] text-slate-500">
              GitHub Issue label applied when clicking &apos;Send to Agent&apos; in Feedback
              (watched by your coding agent on any dev machine).
            </p>
          </div>

          {/* GitHub App & Recovery Key Status Row */}
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="flex items-center justify-between rounded-lg border border-slate-800 bg-[#090d16] px-3.5 py-3 text-xs">
              <div className="flex items-center gap-2">
                <Github className="h-4 w-4 text-slate-300" />
                <div>
                  <div className="font-medium text-slate-200">GitHub App</div>
                  <div className="text-[11px] text-slate-500">
                    {settingsData.githubAppSlug ? settingsData.githubAppSlug : "Not connected"}
                  </div>
                </div>
              </div>
              {settingsData.githubInstallUrl ? (
                <a
                  href={settingsData.githubInstallUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-800 px-2.5 py-1 text-xs font-medium text-sky-300 hover:bg-slate-700"
                >
                  <ExternalLink className="h-3 w-3" />
                  <span>Install on Repos</span>
                </a>
              ) : (
                <Badge tone="neutral">Optional</Badge>
              )}
            </div>

            <div className="flex items-center justify-between rounded-lg border border-slate-800 bg-[#090d16] px-3.5 py-3 text-xs">
              <div className="flex items-center gap-2">
                <KeyRound className="h-4 w-4 text-amber-300" />
                <div>
                  <div className="font-medium text-slate-200">Vault Recovery Key</div>
                  <div className="text-[11px] text-slate-500">
                    {settingsData.recoveryKeyConfirmed
                      ? "Backed up & sealed (410 Gone)"
                      : "Waiting for one-time backup"}
                  </div>
                </div>
              </div>
              {settingsData.recoveryKeyConfirmed ? (
                <Badge tone="emerald">Sealed</Badge>
              ) : (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={busy}
                  onClick={() => void handleOpenRecoveryKey()}
                >
                  Back Up Key
                </Button>
              )}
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

        {/* SECTION 2: Security Scanner (Kali + LLM API) */}
        <Panel className="space-y-4 p-5" data-testid="settings-section-scanner">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Shield className="h-4 w-4 text-sky-400" />
              <h2 className="text-sm font-semibold text-white">
                2. Security Scanner (Kali + LLM API)
              </h2>
            </div>
            <Badge tone={configuredSet.has("pentest_llm_api_key") ? "emerald" : "neutral"}>
              {configuredSet.has("pentest_llm_api_key") ? "API Key Stored" : "API Key Optional"}
            </Badge>
          </div>
          <p className="text-xs text-slate-400">
            Built-in deterministic checks always run. Optionally attach an ephemeral offline scanner
            container (default{" "}
            <span className="font-mono text-slate-300">{DEFAULT_SCANNER_IMAGE}</span>) driven by any
            OpenAI-compatible LLM (Ollama, vLLM, OpenAI, OpenRouter) against isolated zero-egress
            staging containers.
          </p>

          <label className="flex cursor-pointer items-center gap-2 text-xs text-slate-300">
            <input
              type="checkbox"
              data-testid="pentest-llm-toggle"
              checked={llmEnabled}
              onChange={(e) => setLlmEnabled(e.target.checked)}
              className="h-4 w-4 rounded border-slate-600 accent-sky-500"
            />
            <span>Enable ephemeral Kali + LLM API security audit alongside built-in checks</span>
          </label>

          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="llm-base-url" className="mb-1 block text-xs text-slate-400">
                OpenAI-Compatible Base URL
              </label>
              <Input
                id="llm-base-url"
                placeholder="http://192.168.3.20:11434/v1 or https://api.openai.com/v1"
                value={llmBaseUrl}
                onChange={(e) => setLlmBaseUrl(e.target.value)}
              />
            </div>
            <div>
              <label htmlFor="llm-model" className="mb-1 block text-xs text-slate-400">
                Model Name
              </label>
              <Input
                id="llm-model"
                placeholder="e.g. qwen3-coder or gpt-4.1-mini"
                value={llmModel}
                onChange={(e) => setLlmModel(e.target.value)}
              />
            </div>
            <div>
              <label htmlFor="llm-api-key" className="mb-1 block text-xs text-slate-400">
                API Key (optional, write-only in AgeVault)
              </label>
              <Input
                id="llm-api-key"
                type="password"
                placeholder="Leave blank for local Ollama / unchanged"
                value={llmApiKey}
                onChange={(e) => setLlmApiKey(e.target.value)}
              />
            </div>
            <div>
              <label htmlFor="llm-kali-image" className="mb-1 block text-xs text-slate-400">
                Ephemeral Scanner Image
              </label>
              <Input
                id="llm-kali-image"
                placeholder={DEFAULT_SCANNER_IMAGE}
                value={llmKaliImage}
                onChange={(e) => setLlmKaliImage(e.target.value)}
                className="font-mono text-xs"
              />
            </div>
          </div>
        </Panel>

        {/* SECTION 3: Operations & System Health */}
        <div id="health" className="space-y-5 scroll-mt-6" data-testid="settings-section-ops">
          {/* Live System Health & Janitor */}
          <Panel className="space-y-4 p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <Activity className="h-4 w-4 text-emerald-400" />
                <div>
                  <h2 className="text-sm font-semibold text-white">
                    3. Operations &amp; System Health
                  </h2>
                  {doctor && (
                    <div className="font-mono text-[11px] text-slate-500">
                      v{doctor.version} ({doctor.commitSha}) · {doctor.appsSummary.live}/
                      {doctor.appsSummary.total} apps live
                    </div>
                  )}
                </div>
              </div>
              <div className="flex items-center gap-2">
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={busy}
                  onClick={() => void loadAll()}
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  <span>Refresh</span>
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={busy}
                  onClick={() => void handleRunJanitor()}
                  data-testid="run-janitor-button"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>Run Janitor</span>
                </Button>
              </div>
            </div>

            {doctor && (
              <>
                <div
                  className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3"
                  data-testid="health-checks-grid"
                >
                  {doctor.checks.map((check) => (
                    <div
                      key={check.id}
                      className={`rounded-lg border p-3 text-xs ${
                        check.ok
                          ? "border-slate-800 bg-[#090d16]"
                          : "border-rose-500/40 bg-rose-500/5"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="flex items-center gap-1.5 font-semibold capitalize text-white">
                          {check.ok ? (
                            <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
                          ) : (
                            <XCircle className="h-3.5 w-3.5 text-rose-400" />
                          )}
                          {check.id}
                        </span>
                        <Badge tone={check.ok ? "emerald" : "rose"}>
                          {check.ok ? "OK" : "FAIL"}
                        </Badge>
                      </div>
                      <p className="mt-1 text-[11px] text-slate-400">{check.summary}</p>
                    </div>
                  ))}
                </div>

                {doctor.diskUsage && (
                  <div className="rounded-lg border border-slate-800 bg-[#090d16] p-3.5">
                    <div className="mb-2 flex items-center justify-between text-xs">
                      <span className="flex items-center gap-1.5 font-medium text-slate-200">
                        <HardDrive className="h-3.5 w-3.5 text-sky-400" /> Disk &amp; Docker Storage
                      </span>
                      <span className="font-mono text-slate-300">
                        {doctor.diskUsage.usedPercent.toFixed(1)}% used (
                        {formatBytes(doctor.diskUsage.freeDiskBytes)} free)
                      </span>
                    </div>
                    <div className="h-2 w-full overflow-hidden rounded-full bg-slate-800">
                      <div
                        style={{ width: `${Math.min(100, doctor.diskUsage.usedPercent)}%` }}
                        className={
                          doctor.diskUsage.usedPercent >= 80
                            ? "h-full bg-amber-400"
                            : "h-full bg-sky-400"
                        }
                      />
                    </div>
                  </div>
                )}
              </>
            )}
          </Panel>

          {/* Offsite Backups (restic) & Alert Webhooks */}
          <Panel className="space-y-5 p-5">
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2 text-sm font-semibold text-white">
                  <Database className="h-4 w-4 text-sky-400" />
                  <span>Offsite Backups (restic)</span>
                </div>
                <Badge tone={configuredSet.has("restic_password") ? "emerald" : "neutral"}>
                  {configuredSet.has("restic_password") ? "Password Set" : "Not Set"}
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
                <Select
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
                <Input
                  placeholder="Repository URL (s3:https://...)"
                  value={backupRepoUrl}
                  onChange={(e) => setBackupRepoUrl(e.target.value)}
                />
                <Input
                  type="number"
                  min={1}
                  max={3650}
                  placeholder="Retention days"
                  value={backupRetentionDays}
                  onChange={(e) => setBackupRetentionDays(e.target.value)}
                />
              </div>
              <div className="grid gap-3 sm:grid-cols-3">
                <Input
                  type="password"
                  placeholder="Restic password (write-only)"
                  value={resticPassword}
                  onChange={(e) => setResticPassword(e.target.value)}
                />
                <Input
                  type="password"
                  placeholder="S3/R2 Access Key ID"
                  value={resticAwsKeyId}
                  onChange={(e) => setResticAwsKeyId(e.target.value)}
                />
                <Input
                  type="password"
                  placeholder="S3/R2 Secret Access Key"
                  value={resticAwsSecret}
                  onChange={(e) => setResticAwsSecret(e.target.value)}
                />
              </div>
            </div>

            <div className="space-y-3 border-t border-slate-800 pt-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-sm font-semibold text-white">
                  <Bell className="h-4 w-4 text-amber-400" />
                  <span>Alert Webhooks &amp; Extension Token</span>
                </div>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={busy}
                  onClick={() => void handleSendTestAlert()}
                >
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
                  Notify on deploy failures, backup failures, 5xx bursts, and security findings
                </span>
              </label>
              <div className="grid gap-3 sm:grid-cols-2">
                <Input
                  type="url"
                  placeholder="Discord, Telegram, ntfy, or JSON webhook URL"
                  value={alertWebhookUrl}
                  onChange={(e) => setAlertWebhookUrl(e.target.value)}
                />
                <Input
                  type="password"
                  placeholder="Ship Chrome Extension feedback token (write-only)"
                  value={feedbackApiToken}
                  onChange={(e) => setFeedbackApiToken(e.target.value)}
                />
              </div>
            </div>

            <div className="flex justify-end border-t border-slate-800 pt-4">
              <Button
                type="submit"
                variant="primary"
                disabled={busy}
                data-testid="save-settings-button"
              >
                <KeyRound className="h-4 w-4" />
                <span>{busy ? "Saving..." : "Save Settings"}</span>
              </Button>
            </div>
          </Panel>

          {/* Authorized CLI Devices + Self-Upgrade */}
          <div className="grid gap-5 lg:grid-cols-2">
            <Panel className="p-5">
              <div className="mb-3 flex items-center gap-2">
                <Terminal className="h-4 w-4 text-sky-400" />
                <h3 className="text-sm font-semibold text-white">Authorized CLI Devices</h3>
              </div>
              {cliTokens.length === 0 ? (
                <p className="text-xs text-slate-500">
                  No CLI devices authorized yet. Run{" "}
                  <span className="font-mono">dockyard init</span> on your workstation to pair via{" "}
                  <span className="font-mono">/cli-auth</span>.
                </p>
              ) : (
                <div className="divide-y divide-slate-800 rounded-lg border border-slate-800 bg-[#090d16]">
                  {cliTokens.map((tok) => (
                    <div
                      key={tok.id}
                      className="flex items-center justify-between px-3.5 py-2.5 text-xs"
                    >
                      <div>
                        <div className="font-medium text-slate-200">{tok.name}</div>
                        <div className="font-mono text-[11px] text-slate-500">
                          used {formatRelativeTime(tok.lastUsedAt)}
                        </div>
                      </div>
                      <Button
                        size="sm"
                        variant="danger"
                        disabled={busy}
                        onClick={() => void handleRevokeCliToken(tok.id)}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </Panel>

            <Panel className="p-5">
              <div className="mb-2 flex items-center gap-2">
                <ArrowUpCircle className="h-4 w-4 text-sky-400" />
                <h3 className="text-sm font-semibold text-white">Control-Plane Self-Upgrade</h3>
              </div>
              <p className="text-xs text-slate-400">
                Backs up <span className="font-mono">factory.db</span>, pulls the target image,
                checks <span className="font-mono">/healthz</span>, and rolls back on failure.
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
                <Input
                  value={targetImage}
                  onChange={(e) => setTargetImage(e.target.value)}
                  className="flex-1 font-mono text-xs"
                />
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={busy}
                  onClick={() => void handleUpgrade()}
                >
                  Upgrade
                </Button>
              </div>
            </Panel>
          </div>
        </div>
      </form>

      {/* Go Live on a Domain Modal (1 single CF API token input) */}
      <Modal
        open={showGoLiveModal}
        title="Go Live on Your Domain"
        subtitle="Upgrade from Local Mode (*.localhost) to Cloudflare Tunnel & Zero Trust Access."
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

      {/* Recovery Key Modal */}
      <Modal
        open={showRecoveryModal}
        title="Vault Recovery Key"
        subtitle="Save this key offline now; it is permanently sealed once confirmed."
        onClose={() => setShowRecoveryModal(false)}
      >
        <div className="space-y-4">
          {recoveryKey && (
            <>
              <div className="flex items-center justify-between text-xs text-slate-400">
                <span>Master age private key</span>
                <CopyButton text={recoveryKey} label="Copy Key" />
              </div>
              <pre className="overflow-x-auto rounded-lg border border-slate-800 bg-slate-950 p-3 font-mono text-xs text-emerald-300 select-all">
                {recoveryKey}
              </pre>
            </>
          )}
          <div className="flex justify-end gap-2 pt-2">
            <Button variant="ghost" onClick={() => setShowRecoveryModal(false)}>
              Later
            </Button>
            <Button
              variant="emerald"
              disabled={busy}
              onClick={() => void handleConfirmRecoveryKey()}
            >
              I saved it safely
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
