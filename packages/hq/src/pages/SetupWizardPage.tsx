import type { DockyardMode, WorkflowMode } from "@dockyard/core";
import {
  Anchor,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Cloud,
  ExternalLink,
  Gamepad2,
  Github,
  Globe,
  KeyRound,
  Laptop,
  RefreshCw,
  Shield,
  Terminal,
  Wrench,
  XCircle,
  Zap,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Badge, Button, CopyButton, Input, Panel } from "../components/Ui.tsx";
import {
  ApiError,
  api,
  captureSetupTokenFromUrl,
  type PreflightProbe,
  type SetupStatusResponse,
  setStoredSetupToken,
} from "../lib/api.ts";
import { slugifyAppName } from "../lib/format.ts";
import { useRouter } from "../lib/router.tsx";

const CLOUDFLARE_TOKEN_PERMISSIONS = JSON.stringify([
  { key: "zone", type: "read" },
  { key: "dns", type: "edit" },
  { key: "argotunnel", type: "edit" },
  { key: "access", type: "edit" },
  { key: "access_acct", type: "read" },
]);
const CLOUDFLARE_TOKEN_TEMPLATE_URL = `https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=${encodeURIComponent(CLOUDFLARE_TOKEN_PERMISSIONS)}&accountId=*&zoneId=all&name=Dockyard+Control+Plane`;

type WizardStep = 1 | 2 | 3 | 4;

export function SetupWizardPage({
  setupStatus,
  onSetupCompleted,
}: {
  setupStatus: SetupStatusResponse | null;
  onSetupCompleted: () => Promise<void>;
}) {
  const { navigate } = useRouter();
  const [setupToken, setSetupToken] = useState<string>(() => captureSetupTokenFromUrl());
  const [step, setStep] = useState<WizardStep>(() =>
    setupStatus?.steps.recoveryKeyConfirmed
      ? 3
      : setupStatus?.steps.modeSelected && setupStatus?.mode === "cloudflare"
        ? 2
        : 1,
  );

  // Step 1: Local or Live
  const [mode, setMode] = useState<DockyardMode>(setupStatus?.mode ?? "local");
  const [ownerEmail, setOwnerEmail] = useState(
    setupStatus?.ownerEmail && setupStatus.ownerEmail !== "owner@localhost.invalid"
      ? setupStatus.ownerEmail
      : "owner@localhost.dev",
  );
  const [domain, setDomain] = useState(
    setupStatus?.domain && setupStatus.domain !== "localhost" ? setupStatus.domain : "",
  );

  // Step 2: Connect Accounts (Live Mode)
  const [githubConnected, setGithubConnected] = useState(
    Boolean(setupStatus?.steps.githubConfigured),
  );
  const [cfApiToken, setCfApiToken] = useState("");
  const [cfAccessAud, setCfAccessAud] = useState("");
  const [cfConnected, setCfConnected] = useState(Boolean(setupStatus?.steps.cloudflareConfigured));
  const [cfHandoffUrl, setCfHandoffUrl] = useState<string | null>(null);
  const [ztActivationUrl, setZtActivationUrl] = useState<string | null>(null);
  const [probes, setProbes] = useState<PreflightProbe[]>([]);
  const [preflightPassed, setPreflightPassed] = useState<boolean | null>(null);
  const ghFormRef = useRef<HTMLFormElement | null>(null);
  const [ghManifestPayload, setGhManifestPayload] = useState<{
    action: string;
    manifestJson: string;
  } | null>(null);

  // Step 3: Recovery Key & Style
  const [recoveryKey, setRecoveryKey] = useState<string | null>(null);
  const [recoveryAlreadyConfirmed, setRecoveryAlreadyConfirmed] = useState(
    Boolean(setupStatus?.steps.recoveryKeyConfirmed),
  );
  const [recoveryChecked, setRecoveryChecked] = useState(
    Boolean(setupStatus?.steps.recoveryKeyConfirmed),
  );
  const [workflowMode, setWorkflowMode] = useState<WorkflowMode>("maker");
  const [showOptionalExtras, setShowOptionalExtras] = useState(false);
  const [resticRepoUrl, setResticRepoUrl] = useState("");
  const [resticPassword, setResticPassword] = useState("");
  const [alertWebhookUrl, setAlertWebhookUrl] = useState("");

  // Step 4: First App
  const [firstAppName, setFirstAppName] = useState("");
  const [firstArchetype, setFirstArchetype] = useState<"game" | "tool" | "website">("game");
  const [firstDb, setFirstDb] = useState<"none" | "sqlite">("none");
  const [finishedAppSlug, setFinishedAppSlug] = useState<string | null>(null);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Detect GitHub callback return (?github=connected&step=2) and Quick Tunnel handoff (?step=2)
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const tokenParam = params.get("token")?.trim();
    if (tokenParam) {
      setStoredSetupToken(tokenParam);
      setSetupToken(tokenParam);
    }
    if (params.get("github") === "connected") {
      setGithubConnected(true);
      setMode("cloudflare");
      setStep(2);
      setNotice("GitHub App connected successfully!");
    } else if (params.get("step") === "2") {
      setMode("cloudflare");
      setStep(2);
    }
  }, []);

  // Auto-submit GitHub App Manifest form once payload is generated
  useEffect(() => {
    if (ghManifestPayload && ghFormRef.current) {
      ghFormRef.current.submit();
    }
  }, [ghManifestPayload]);

  const loadRecoveryKey = useCallback(async () => {
    setError(null);
    try {
      const res = await api.getRecoveryKey();
      setRecoveryKey(res.recoveryKey);
      setRecoveryAlreadyConfirmed(false);
    } catch (err) {
      if (err instanceof ApiError && err.status === 410) {
        setRecoveryKey(null);
        setRecoveryAlreadyConfirmed(true);
        setRecoveryChecked(true);
      } else {
        setError(err instanceof ApiError ? err.message : "Failed to load vault recovery key.");
      }
    }
  }, []);

  useEffect(() => {
    if (step === 3 && !recoveryAlreadyConfirmed) {
      void loadRecoveryKey();
    }
  }, [step, recoveryAlreadyConfirmed, loadRecoveryKey]);

  const handleSaveStep1 = async () => {
    if (!setupToken.trim()) {
      setError("Paste your 60-minute Dockyard setup token from the server logs first.");
      return;
    }
    setStoredSetupToken(setupToken);
    if (mode === "cloudflare" && (!domain.trim() || !domain.includes("."))) {
      setError("Enter a valid public domain (for example, yourdomain.dev).");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.setSetupMode({
        mode,
        domain: mode === "cloudflare" ? domain.trim() : "localhost",
        ownerEmail: ownerEmail.trim() || "owner@localhost.dev",
        defaultWorkflowMode: workflowMode,
      });
      setStep(mode === "local" ? 3 : 2);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not save setup mode.");
    } finally {
      setBusy(false);
    }
  };

  const handleConnectGitHub = async () => {
    setBusy(true);
    setError(null);
    try {
      // Prefer current HTTPS origin (Quick Tunnel or hq.<domain>) so GitHub redirects back
      // to the exact same origin where sessionStorage holds the setup token.
      const baseUrl =
        window.location.protocol === "https:"
          ? window.location.origin
          : setupStatus?.quickTunnelUrl || window.location.origin;
      const res = await api.createGitHubManifest({
        publicBaseUrl: baseUrl,
      });
      setGhManifestPayload({
        action: res.createUrl,
        manifestJson: JSON.stringify(res.manifest),
      });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to start GitHub App registration.");
      setBusy(false);
    }
  };

  const handleConnectCloudflare = async () => {
    if (!cfApiToken.trim()) {
      setError("Paste your Cloudflare API token.");
      return;
    }
    setBusy(true);
    setError(null);
    setZtActivationUrl(null);
    setCfHandoffUrl(null);
    try {
      const res = await api.connectCloudflare({
        apiToken: cfApiToken.trim(),
        domain: domain.trim() || undefined,
        accessAud: cfAccessAud.trim() || undefined,
      });
      if (res.ok && res.zeroTrustActive) {
        if (res.domain) {
          setDomain(res.domain);
        }
        setCfConnected(true);
        const hqBase = res.hqUrl ?? (res.domain ? `https://hq.${res.domain}` : null);
        const isQuickTunnelOrigin = window.location.hostname.endsWith(".trycloudflare.com");
        if (hqBase && (res.swapScheduled || isQuickTunnelOrigin)) {
          const nextSetupUrl = `${hqBase}/setup?token=${encodeURIComponent(setupToken)}&step=2`;
          setCfHandoffUrl(nextSetupUrl);
          setNotice(
            `Cloudflare Tunnel & Zero Trust connected! Switching off the temporary Quick Tunnel to ${hqBase}.`,
          );
        } else {
          setNotice("Cloudflare Tunnel & Zero Trust connected!");
        }
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.data?.zeroTrustActive === false) {
        const activation =
          typeof err.data?.activationUrl === "string"
            ? err.data.activationUrl
            : "https://one.dash.cloudflare.com/";
        setZtActivationUrl(activation);
        setError(err.message);
      } else {
        setZtActivationUrl(null);
        setError(err instanceof ApiError ? err.message : "Cloudflare connection failed.");
      }
    } finally {
      setBusy(false);
    }
  };

  const handleRunPreflight = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await api.runPreflight();
      setProbes(res.probes);
      setPreflightPassed(res.passed);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Preflight probe run failed.");
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmStep3 = async () => {
    if (!recoveryChecked) {
      setError("Confirm that you saved your recovery key safely before continuing.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      if (!recoveryAlreadyConfirmed) {
        await api.confirmRecoveryKey();
        setRecoveryAlreadyConfirmed(true);
        setRecoveryKey(null);
      }
      await api.setSetupMode({
        mode,
        domain: mode === "cloudflare" ? domain.trim() : "localhost",
        ownerEmail: ownerEmail.trim() || "owner@localhost.dev",
        defaultWorkflowMode: workflowMode,
      });
      setStep(4);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to confirm recovery key.");
    } finally {
      setBusy(false);
    }
  };

  const permanentDashboardUrl =
    mode === "cloudflare" && domain.trim() && domain.trim() !== "localhost"
      ? `https://hq.${domain.trim().toLowerCase()}/`
      : null;

  const shouldRedirectToPermanentDomain = Boolean(
    permanentDashboardUrl &&
      window.location.hostname.toLowerCase() !== `hq.${domain.trim().toLowerCase()}`,
  );

  const goToDashboard = () => {
    if (shouldRedirectToPermanentDomain && permanentDashboardUrl) {
      window.location.assign(permanentDashboardUrl);
      return;
    }
    navigate("/", { replace: true });
  };

  const handleFinishSetup = async (skipFirstApp = false) => {
    const cleanSlug = slugifyAppName(firstAppName);
    if (!skipFirstApp && !cleanSlug) {
      setError("Enter a name for your first app (or choose Skip to Dashboard).");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.completeSetup();

      // If completing Cloudflare setup from a temporary Quick Tunnel or localhost origin,
      // hand off cleanly to `https://hq.<domain>` so Cloudflare Access issues the owner JWT.
      if (shouldRedirectToPermanentDomain && permanentDashboardUrl) {
        setStoredSetupToken("");
        window.location.assign(permanentDashboardUrl);
        return;
      }

      // Save optional offsite backup / alert webhook settings now that HQ API is unlocked
      const settingsPayload: Record<string, unknown> = {
        defaultWorkflowMode: workflowMode,
      };
      const secretsPayload: Record<string, string> = {};
      if (resticRepoUrl.trim()) {
        settingsPayload.backupConfig = {
          enabled: true,
          provider: "s3",
          repositoryUrl: resticRepoUrl.trim(),
        };
        if (resticPassword.trim()) {
          secretsPayload.resticPassword = resticPassword.trim();
        }
      }
      if (alertWebhookUrl.trim()) {
        settingsPayload.alertConfig = {
          enabled: true,
          channels: ["webhook"],
          webhookUrl: alertWebhookUrl.trim(),
        };
      }
      if (Object.keys(secretsPayload).length > 0) {
        settingsPayload.secrets = secretsPayload;
      }
      if (Object.keys(settingsPayload).length > 1) {
        await api.updateSettings(settingsPayload).catch(() => {});
      }

      if (!skipFirstApp && cleanSlug) {
        await api.createApp({
          slug: cleanSlug,
          archetype: firstArchetype,
          templateId: firstDb === "sqlite" ? "app" : "web",
          db: firstDb,
          workflowMode,
          deployNow: true,
        });
        setFinishedAppSlug(cleanSlug);
        setStoredSetupToken("");
        await onSetupCompleted();
      } else {
        setStoredSetupToken("");
        await onSetupCompleted();
        goToDashboard();
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to finish setup.");
    } finally {
      setBusy(false);
    }
  };

  const visibleSteps =
    mode === "local"
      ? [
          { num: 1 as WizardStep, label: "Local or Live" },
          { num: 3 as WizardStep, label: "Recovery Key & Style" },
          { num: 4 as WizardStep, label: "First App" },
        ]
      : [
          { num: 1 as WizardStep, label: "Local or Live" },
          { num: 2 as WizardStep, label: "Connect Accounts" },
          { num: 3 as WizardStep, label: "Recovery Key & Style" },
          { num: 4 as WizardStep, label: "First App" },
        ];

  return (
    <div className="min-h-screen bg-[#090d16] px-4 py-8 text-slate-100 sm:py-12">
      <div className="mx-auto max-w-2xl">
        {/* Brand Header */}
        <div className="mb-8 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl border border-sky-500/30 bg-sky-500/10 text-sky-400">
              <Anchor className="h-5 w-5" />
            </div>
            <div>
              <h1 className="text-lg font-semibold tracking-tight text-white">Dockyard Setup</h1>
              <p className="text-xs text-slate-400">
                Your self-hosted Personal Software Factory control plane
              </p>
            </div>
          </div>
          <Badge tone={setupToken ? "emerald" : "amber"}>
            {setupToken ? "Setup Token Ready" : "Token Needed"}
          </Badge>
        </div>

        {/* Step Indicator */}
        <ol className="mb-6 flex flex-wrap items-center gap-2">
          {visibleSteps.map((s, idx) => {
            const active = step === s.num;
            const completed = step > s.num || Boolean(finishedAppSlug);
            return (
              <li
                key={s.num}
                className={`flex items-center gap-2 rounded-lg border px-3 py-1.5 text-xs font-medium ${
                  active
                    ? "border-sky-500/60 bg-sky-500/10 text-sky-200"
                    : completed
                      ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                      : "border-slate-800 bg-[#0f1623] text-slate-500"
                }`}
              >
                <span className="font-mono">{idx + 1}.</span>
                <span>{s.label}</span>
              </li>
            );
          })}
        </ol>

        {/* Hidden GitHub App Manifest Auto-Submit Form */}
        {ghManifestPayload && (
          <form ref={ghFormRef} method="post" action={ghManifestPayload.action} className="hidden">
            <input type="hidden" name="manifest" value={ghManifestPayload.manifestJson} />
          </form>
        )}

        <Panel className="p-6">
          {notice && (
            <div className="mb-4 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3.5 py-2.5 text-xs text-emerald-200">
              {notice}
            </div>
          )}
          {error && (
            <div className="mb-4 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-200">
              {error}
            </div>
          )}

          {/* Setup Token Input if missing from URL */}
          {!setupToken && !finishedAppSlug && (
            <div className="mb-5 rounded-lg border border-amber-500/30 bg-amber-500/10 p-4">
              <label
                htmlFor="setup-token-input"
                className="mb-1.5 block text-xs font-semibold text-amber-200"
              >
                Setup Token (from Dockyard container startup logs)
              </label>
              <Input
                id="setup-token-input"
                placeholder="dks_..."
                value={setupToken}
                onChange={(e) => {
                  setSetupToken(e.target.value);
                  setStoredSetupToken(e.target.value);
                }}
              />
            </div>
          )}

          {/* STEP 1: Local or Live */}
          {step === 1 && (
            <div className="space-y-5">
              <div>
                <h2 className="text-base font-semibold text-white">
                  Where do you want to run your apps?
                </h2>
                <p className="mt-1 text-xs text-slate-400">
                  Start locally in seconds with zero accounts, or go live on your own domain with
                  Cloudflare Tunnel &amp; Access. You can switch to a live domain anytime later.
                </p>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <button
                  type="button"
                  data-testid="setup-mode-local"
                  onClick={() => setMode("local")}
                  className={`flex flex-col items-start gap-2 rounded-xl border p-4 text-left transition-colors ${
                    mode === "local"
                      ? "border-sky-500 bg-sky-500/10"
                      : "border-slate-800 bg-[#090d16] hover:border-slate-700"
                  }`}
                >
                  <div className="flex w-full items-center justify-between">
                    <Laptop className="h-5 w-5 text-sky-400" />
                    <Badge tone="emerald">Fastest</Badge>
                  </div>
                  <div className="text-sm font-semibold text-white">
                    Just on this computer (*.localhost)
                  </div>
                  <p className="text-xs text-slate-400">
                    Zero accounts required. Apps run on{" "}
                    <span className="font-mono">*.localhost</span> with automatic local routing.
                  </p>
                </button>

                <button
                  type="button"
                  data-testid="setup-mode-cloudflare"
                  onClick={() => setMode("cloudflare")}
                  className={`flex flex-col items-start gap-2 rounded-xl border p-4 text-left transition-colors ${
                    mode === "cloudflare"
                      ? "border-sky-500 bg-sky-500/10"
                      : "border-slate-800 bg-[#090d16] hover:border-slate-700"
                  }`}
                >
                  <div className="flex w-full items-center justify-between">
                    <Cloud className="h-5 w-5 text-sky-400" />
                    <Badge tone="sky">Zero Open Ports</Badge>
                  </div>
                  <div className="text-sm font-semibold text-white">
                    Live on my domain (*.yourdomain.dev)
                  </div>
                  <p className="text-xs text-slate-400">
                    Connect GitHub + Cloudflare Tunnel &amp; Access for instant HTTPS, previews, and
                    family sharing.
                  </p>
                </button>
              </div>

              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <label
                    htmlFor="setup-owner-email"
                    className="mb-1 block text-xs font-medium text-slate-300"
                  >
                    Owner Email
                  </label>
                  <Input
                    id="setup-owner-email"
                    type="email"
                    value={ownerEmail}
                    onChange={(e) => setOwnerEmail(e.target.value)}
                    placeholder="you@example.com"
                  />
                </div>
                {mode === "cloudflare" && (
                  <div>
                    <label
                      htmlFor="setup-domain"
                      className="mb-1 block text-xs font-medium text-slate-300"
                    >
                      Root Domain
                    </label>
                    <Input
                      id="setup-domain"
                      value={domain}
                      onChange={(e) => setDomain(e.target.value)}
                      placeholder="yourdomain.dev"
                    />
                  </div>
                )}
              </div>

              <div className="flex justify-end pt-2">
                <Button
                  variant="primary"
                  onClick={handleSaveStep1}
                  disabled={busy}
                  data-testid="setup-step1-next"
                >
                  <span>{busy ? "Saving..." : "Continue"}</span>
                  <ArrowRight className="h-4 w-4" />
                </Button>
              </div>
            </div>
          )}

          {/* STEP 2: Connect Accounts (Live Mode) */}
          {step === 2 && (
            <div className="space-y-6">
              <div>
                <h2 className="text-base font-semibold text-white">
                  Connect GitHub &amp; Cloudflare
                </h2>
                <p className="mt-1 text-xs text-slate-400">
                  Dockyard creates a dedicated private GitHub App and configures your Cloudflare
                  Tunnel &amp; Access policies automatically.
                </p>
              </div>

              {/* GitHub App */}
              <div className="rounded-xl border border-slate-800 bg-[#090d16] p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-3">
                    <Github className="h-5 w-5 text-slate-200" />
                    <div>
                      <div className="text-sm font-semibold text-white">1. Connect GitHub App</div>
                      <div className="text-xs text-slate-400">
                        1-click manifest flow — pre-fills webhook URL &amp; minimal permissions.
                      </div>
                    </div>
                  </div>
                  {githubConnected ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge tone="emerald">
                        <CheckCircle2 className="h-3.5 w-3.5" /> Connected
                      </Badge>
                      {setupStatus?.githubInstallUrl && (
                        <a
                          href={setupStatus.githubInstallUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-800/80 px-2.5 py-1 text-xs font-medium text-sky-300 hover:bg-slate-800"
                        >
                          <ExternalLink className="h-3.5 w-3.5" />
                          <span>Install on Repos</span>
                        </a>
                      )}
                    </div>
                  ) : (
                    <Button
                      variant="primary"
                      size="sm"
                      onClick={handleConnectGitHub}
                      disabled={busy}
                    >
                      <Github className="h-3.5 w-3.5" />
                      <span>Connect GitHub</span>
                    </Button>
                  )}
                </div>
              </div>

              {/* Cloudflare & Domain */}
              <div className="space-y-3 rounded-xl border border-slate-800 bg-[#090d16] p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2.5">
                    <Cloud className="h-5 w-5 text-sky-400" />
                    <div>
                      <div className="text-sm font-semibold text-white">
                        2. Cloudflare Tunnel &amp; Zero Trust
                      </div>
                      <div className="text-xs text-slate-400">
                        Create a scoped API token, paste it below, and Dockyard wires DNS + Access.
                      </div>
                    </div>
                  </div>
                  {cfConnected && (
                    <Badge tone="emerald">
                      <CheckCircle2 className="h-3.5 w-3.5" /> Connected
                    </Badge>
                  )}
                </div>

                <a
                  href={CLOUDFLARE_TOKEN_TEMPLATE_URL}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1.5 text-xs font-medium text-sky-400 hover:text-sky-300"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                  <span>Open pre-filled Cloudflare API Token creator</span>
                </a>
                <p className="text-[11px] text-slate-400">
                  Required scopes:{" "}
                  <span className="text-slate-300">Cloudflare One / Zero Trust</span> (Cloudflare
                  Tunnel: Edit, Access: Apps and Policies: Edit, Access: Organizations, Identity
                  Providers, and Groups: Read) +{" "}
                  <span className="text-slate-300">DNS &amp; Zones</span> (Zone: Read, DNS: Edit).
                  Ensure Account/Zone resources are selected (
                  <span className="text-slate-300">All accounts</span> /{" "}
                  <span className="text-slate-300">All zones</span> or your target account +
                  domain). Account ID, Zone, Zero Trust Team Domain, and Access AUD are all
                  auto-discovered.
                </p>

                <div className="grid gap-3 sm:grid-cols-2">
                  <div>
                    <label
                      htmlFor="cf-api-token"
                      className="mb-1 block text-xs font-medium text-slate-300"
                    >
                      Cloudflare API Token
                    </label>
                    <Input
                      id="cf-api-token"
                      type="password"
                      placeholder="Paste API token"
                      value={cfApiToken}
                      onChange={(e) => setCfApiToken(e.target.value)}
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="cf-access-aud"
                      className="mb-1 block text-xs font-medium text-slate-300"
                    >
                      Access Application AUD (auto-discovered)
                    </label>
                    <Input
                      id="cf-access-aud"
                      placeholder="Leave blank to auto-discover"
                      value={cfAccessAud}
                      onChange={(e) => setCfAccessAud(e.target.value)}
                    />
                  </div>
                </div>

                {cfHandoffUrl && (
                  <div className="rounded-lg border border-sky-500/40 bg-sky-500/10 p-3 text-xs text-sky-100">
                    <p className="font-semibold">
                      Permanent Cloudflare Tunnel is starting on{" "}
                      <span className="font-mono">https://hq.{domain}</span>
                    </p>
                    <p className="mt-1 text-sky-200/80">
                      This temporary Quick Tunnel is swapping over to your permanent domain.
                      Continue setup on your live domain (Cloudflare Access will prompt you to sign
                      in once):
                    </p>
                    <div className="mt-2.5 flex flex-wrap items-center gap-2">
                      <a
                        href={cfHandoffUrl}
                        className="inline-flex items-center gap-1.5 rounded-md border border-sky-400/50 bg-sky-500/20 px-3 py-1.5 font-semibold text-white hover:bg-sky-500/30"
                      >
                        <span>Continue Setup on hq.{domain}</span>
                        <ArrowRight className="h-3.5 w-3.5" />
                      </a>
                    </div>
                  </div>
                )}

                {ztActivationUrl && (
                  <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-200">
                    <p className="font-medium">
                      Cloudflare Zero Trust Free needs 1-click activation.
                    </p>
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      <a
                        href={ztActivationUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 rounded-md border border-amber-400/40 bg-amber-500/20 px-2.5 py-1 font-medium text-amber-100 hover:bg-amber-500/30"
                      >
                        <ExternalLink className="h-3.5 w-3.5" />
                        <span>Activate Zero Trust Free</span>
                      </a>
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={handleConnectCloudflare}
                        disabled={busy}
                      >
                        <RefreshCw className="h-3.5 w-3.5" />
                        <span>Re-check</span>
                      </Button>
                    </div>
                  </div>
                )}

                <div className="flex justify-end">
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={handleConnectCloudflare}
                    disabled={busy}
                  >
                    {busy ? "Connecting..." : "Verify & Connect Cloudflare"}
                  </Button>
                </div>
              </div>

              {/* Live 6-Probe Preflight */}
              <div className="space-y-3 rounded-xl border border-slate-800 bg-[#090d16] p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="text-sm font-semibold text-white">
                      3. Live 6-Probe Preflight Verification
                    </div>
                    <div className="text-xs text-slate-400">
                      Verifies Docker subpath, Caddy Unix socket, Tunnel, Access JWT, GitHub App,
                      and age vault isolation.
                    </div>
                  </div>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={handleRunPreflight}
                    disabled={busy}
                    data-testid="setup-run-preflight"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    <span>{probes.length > 0 ? "Re-run Probes" : "Run 6 Probes"}</span>
                  </Button>
                </div>

                {probes.length > 0 && (
                  <div className="grid gap-2 sm:grid-cols-2">
                    {probes.map((probe) => (
                      <div
                        key={probe.id}
                        className={`rounded-lg border p-3 text-xs ${
                          probe.ok
                            ? "border-emerald-500/30 bg-emerald-500/5"
                            : "border-rose-500/40 bg-rose-500/10"
                        }`}
                      >
                        <div className="flex items-center gap-1.5 font-semibold text-slate-100">
                          {probe.ok ? (
                            <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
                          ) : (
                            <XCircle className="h-4 w-4 shrink-0 text-rose-400" />
                          )}
                          <span>{probe.name}</span>
                        </div>
                        <p className="mt-1 text-slate-400">{probe.message}</p>
                      </div>
                    ))}
                  </div>
                )}

                {preflightPassed !== null && (
                  <div className="text-xs">
                    <Badge tone={preflightPassed ? "emerald" : "amber"}>
                      {preflightPassed
                        ? "All 6 preflight probes passed"
                        : "Some probes need attention before going live"}
                    </Badge>
                  </div>
                )}
              </div>

              <div className="flex items-center justify-between pt-2">
                <Button variant="ghost" onClick={() => setStep(1)}>
                  <ArrowLeft className="h-4 w-4" />
                  <span>Back</span>
                </Button>
                <Button variant="primary" onClick={() => setStep(3)}>
                  <span>Continue to Recovery Key</span>
                  <ArrowRight className="h-4 w-4" />
                </Button>
              </div>
            </div>
          )}

          {/* STEP 3: Recovery Key & Style */}
          {step === 3 && (
            <div className="space-y-6">
              <div>
                <h2 className="text-base font-semibold text-white">
                  Save Your Vault Recovery Key &amp; Choose Your Style
                </h2>
                <p className="mt-1 text-xs text-slate-400">
                  Every secret you store in Dockyard is encrypted with{" "}
                  <span className="font-mono">age</span> using this key. It is shown exactly once.
                </p>
              </div>

              {/* Recovery Key Card */}
              <div className="rounded-xl border border-amber-500/30 bg-[#090d16] p-4">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-sm font-semibold text-amber-200">
                    <KeyRound className="h-4 w-4" />
                    <span>Master Vault Recovery Key</span>
                  </div>
                  {recoveryKey && <CopyButton text={recoveryKey} label="Copy Key" />}
                </div>

                {recoveryAlreadyConfirmed ? (
                  <div
                    data-testid="recovery-key-confirmed-banner"
                    className="mt-3 rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs text-emerald-200"
                  >
                    Recovery key has already been confirmed and permanently sealed from HTTP access
                    (<span className="font-mono">410 Gone</span>).
                  </div>
                ) : recoveryKey ? (
                  <pre
                    data-testid="recovery-key-value"
                    className="mt-3 overflow-x-auto rounded-lg border border-slate-800 bg-slate-950 p-3 font-mono text-xs text-emerald-300 select-all"
                  >
                    {recoveryKey}
                  </pre>
                ) : (
                  <div className="mt-3 text-xs text-slate-400">Loading recovery key...</div>
                )}

                <label className="mt-3 flex cursor-pointer items-center gap-2.5 text-xs text-slate-200">
                  <input
                    type="checkbox"
                    data-testid="recovery-key-checkbox"
                    checked={recoveryChecked}
                    disabled={recoveryAlreadyConfirmed}
                    onChange={(e) => setRecoveryChecked(e.target.checked)}
                    className="h-4 w-4 rounded border-slate-600 bg-slate-900 accent-emerald-500"
                  />
                  <span>
                    I saved my recovery key safely in my password manager or offline backup
                  </span>
                </label>
              </div>

              {/* Maker vs Pro Mode */}
              <div>
                <div className="mb-2 text-xs font-medium text-slate-300">
                  Default Workflow Style
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <button
                    type="button"
                    data-testid="setup-workflow-maker"
                    onClick={() => setWorkflowMode("maker")}
                    className={`rounded-xl border p-4 text-left transition-colors ${
                      workflowMode === "maker"
                        ? "border-sky-500 bg-sky-500/10"
                        : "border-slate-800 bg-[#090d16] hover:border-slate-700"
                    }`}
                  >
                    <div className="flex items-center gap-2 text-sm font-semibold text-white">
                      <Zap className="h-4 w-4 text-amber-400" />
                      <span>Maker Mode</span>
                    </div>
                    <p className="mt-1 text-xs text-slate-400">
                      Plain-English controls: Preview Draft, 1-click Publish, Undo, and AI-ready
                      error cards.
                    </p>
                  </button>

                  <button
                    type="button"
                    data-testid="setup-workflow-pro"
                    onClick={() => setWorkflowMode("pro")}
                    className={`rounded-xl border p-4 text-left transition-colors ${
                      workflowMode === "pro"
                        ? "border-sky-500 bg-sky-500/10"
                        : "border-slate-800 bg-[#090d16] hover:border-slate-700"
                    }`}
                  >
                    <div className="flex items-center gap-2 text-sm font-semibold text-white">
                      <Shield className="h-4 w-4 text-sky-400" />
                      <span>Pro Mode</span>
                    </div>
                    <p className="mt-1 text-xs text-slate-400">
                      Branch &amp; PR previews, protected main gate enforcement, commit SHAs, and
                      versioned rollbacks.
                    </p>
                  </button>
                </div>
              </div>

              {/* Collapsible Optional Offsite Backup & Alerts */}
              <div className="rounded-xl border border-slate-800 bg-[#090d16]">
                <button
                  type="button"
                  onClick={() => setShowOptionalExtras((v) => !v)}
                  className="flex w-full items-center justify-between px-4 py-3 text-left text-xs font-medium text-slate-300 hover:text-white"
                >
                  <span>Optional: Offsite Backup (restic) &amp; Alert Webhook</span>
                  {showOptionalExtras ? (
                    <ChevronUp className="h-4 w-4 text-slate-400" />
                  ) : (
                    <ChevronDown className="h-4 w-4 text-slate-400" />
                  )}
                </button>
                {showOptionalExtras && (
                  <div className="space-y-3 border-t border-slate-800 p-4">
                    <div className="grid gap-3 sm:grid-cols-2">
                      <div>
                        <label
                          htmlFor="setup-restic-url"
                          className="mb-1 block text-xs text-slate-400"
                        >
                          Restic Repository URL (S3 / R2 / B2)
                        </label>
                        <Input
                          id="setup-restic-url"
                          placeholder="s3:https://.../dockyard-backups"
                          value={resticRepoUrl}
                          onChange={(e) => setResticRepoUrl(e.target.value)}
                        />
                      </div>
                      <div>
                        <label
                          htmlFor="setup-restic-pw"
                          className="mb-1 block text-xs text-slate-400"
                        >
                          Restic Repository Password
                        </label>
                        <Input
                          id="setup-restic-pw"
                          type="password"
                          placeholder="Encrypted in age vault"
                          value={resticPassword}
                          onChange={(e) => setResticPassword(e.target.value)}
                        />
                      </div>
                    </div>
                    <div>
                      <label
                        htmlFor="setup-alert-webhook"
                        className="mb-1 block text-xs text-slate-400"
                      >
                        Alert Webhook URL (Discord / Telegram / ntfy / Slack)
                      </label>
                      <Input
                        id="setup-alert-webhook"
                        type="url"
                        placeholder="https://ntfy.sh/my-dockyard-alerts"
                        value={alertWebhookUrl}
                        onChange={(e) => setAlertWebhookUrl(e.target.value)}
                      />
                    </div>
                  </div>
                )}
              </div>

              <div className="flex items-center justify-between pt-2">
                <Button variant="ghost" onClick={() => setStep(mode === "local" ? 1 : 2)}>
                  <ArrowLeft className="h-4 w-4" />
                  <span>Back</span>
                </Button>
                <Button
                  variant="primary"
                  onClick={handleConfirmStep3}
                  disabled={busy || !recoveryChecked}
                  data-testid="setup-step3-next"
                >
                  <span>{busy ? "Confirming..." : "Confirm & Continue"}</span>
                  <ArrowRight className="h-4 w-4" />
                </Button>
              </div>
            </div>
          )}

          {/* STEP 4: Create First App */}
          {step === 4 && (
            <div className="space-y-5">
              {finishedAppSlug ? (
                <div className="space-y-5">
                  <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-4">
                    <div className="flex items-center gap-2 text-sm font-semibold text-emerald-200">
                      <CheckCircle2 className="h-4 w-4" />
                      <span>Dockyard is ready — &ldquo;{finishedAppSlug}&rdquo; created!</span>
                    </div>
                    <p className="mt-1 text-xs text-emerald-200/80">
                      Clone your starter locally or jump straight into the Apps Dashboard.
                    </p>
                  </div>

                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-xs text-slate-400">
                      <span className="flex items-center gap-1.5">
                        <Terminal className="h-3.5 w-3.5" /> Start editing locally
                      </span>
                      <CopyButton text={`dockyard clone ${finishedAppSlug}`} label="Copy Command" />
                    </div>
                    <pre className="overflow-x-auto rounded-lg border border-slate-800 bg-[#090d16] p-3 font-mono text-xs text-sky-300">
                      {`dockyard clone ${finishedAppSlug}`}
                    </pre>
                  </div>

                  <div className="flex justify-end">
                    <Button
                      variant="primary"
                      data-testid="setup-open-dashboard"
                      onClick={goToDashboard}
                    >
                      <span>
                        {shouldRedirectToPermanentDomain ? `Open hq.${domain}` : "Open Dashboard"}
                      </span>
                      <ArrowRight className="h-4 w-4" />
                    </Button>
                  </div>
                </div>
              ) : (
                <>
                  <div>
                    <h2 className="text-base font-semibold text-white">Create Your First App</h2>
                    <p className="mt-1 text-xs text-slate-400">
                      Pick a name and starter template. Dockyard scaffolds{" "}
                      <span className="font-mono">app.yaml</span>, a non-root Dockerfile, and
                      healthcheck automatically.
                    </p>
                  </div>

                  <div>
                    <label
                      htmlFor="setup-first-app"
                      className="mb-1 block text-xs font-medium text-slate-300"
                    >
                      App Name
                    </label>
                    <Input
                      id="setup-first-app"
                      data-testid="setup-first-app-input"
                      placeholder="e.g. pixel-arcade"
                      value={firstAppName}
                      onChange={(e) => setFirstAppName(e.target.value)}
                    />
                    {firstAppName && (
                      <p className="mt-1 font-mono text-[11px] text-slate-500">
                        URL: {mode === "local" ? "http://" : "https://"}
                        {slugifyAppName(firstAppName) || "..."}.
                        {mode === "local" ? "localhost" : domain}
                      </p>
                    )}
                  </div>

                  <div>
                    <div className="mb-1.5 text-xs font-medium text-slate-300">Starter</div>
                    <div className="grid grid-cols-3 gap-3">
                      {(
                        [
                          { id: "game", label: "Game", icon: Gamepad2 },
                          { id: "tool", label: "Tool", icon: Wrench },
                          { id: "website", label: "Website", icon: Globe },
                        ] as const
                      ).map(({ id, label, icon: Icon }) => (
                        <button
                          key={id}
                          type="button"
                          onClick={() => setFirstArchetype(id)}
                          className={`flex flex-col items-center gap-2 rounded-xl border p-3.5 text-xs font-medium transition-colors ${
                            firstArchetype === id
                              ? "border-sky-500 bg-sky-500/10 text-sky-200"
                              : "border-slate-800 bg-[#090d16] text-slate-400 hover:border-slate-700"
                          }`}
                        >
                          <Icon className="h-5 w-5" />
                          <span>{label}</span>
                        </button>
                      ))}
                    </div>
                  </div>

                  <label className="flex cursor-pointer items-center gap-2.5 rounded-lg border border-slate-800 bg-[#090d16] px-3.5 py-2.5 text-xs text-slate-300">
                    <input
                      type="checkbox"
                      checked={firstDb === "sqlite"}
                      onChange={(e) => setFirstDb(e.target.checked ? "sqlite" : "none")}
                      className="h-4 w-4 rounded border-slate-600 bg-slate-900 accent-sky-500"
                    />
                    <span>Include persistent SQLite database with Time Machine backups</span>
                  </label>

                  <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
                    <Button variant="ghost" onClick={() => setStep(3)}>
                      <ArrowLeft className="h-4 w-4" />
                      <span>Back</span>
                    </Button>
                    <div className="flex items-center gap-2">
                      <Button
                        variant="secondary"
                        onClick={() => handleFinishSetup(true)}
                        disabled={busy}
                      >
                        Skip to Dashboard
                      </Button>
                      <Button
                        variant="emerald"
                        onClick={() => handleFinishSetup(false)}
                        disabled={busy}
                        data-testid="setup-finish-create"
                      >
                        <span>{busy ? "Setting up..." : "Create App & Finish"}</span>
                        <ArrowRight className="h-4 w-4" />
                      </Button>
                    </div>
                  </div>
                </>
              )}
            </div>
          )}
        </Panel>
      </div>
    </div>
  );
}
