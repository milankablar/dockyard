import type { DockyardMode } from "@dockyard/core";
import {
  Anchor,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  Cloud,
  ExternalLink,
  Github,
  Laptop,
  Lock,
  RefreshCw,
  Terminal,
  XCircle,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Badge, Button, CopyButton, Input, Panel } from "../components/Ui.tsx";
import { ApiError, api, type PreflightProbe, type SetupStatusResponse } from "../lib/api.ts";
import { useRouter } from "../lib/router.tsx";

const CLOUDFLARE_TOKEN_PERMISSIONS = JSON.stringify([
  { key: "zone", type: "read" },
  { key: "dns", type: "edit" },
  { key: "argotunnel", type: "edit" },
  { key: "access", type: "edit" },
  { key: "access_acct", type: "read" },
]);
const CLOUDFLARE_TOKEN_TEMPLATE_URL = `https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=${encodeURIComponent(CLOUDFLARE_TOKEN_PERMISSIONS)}&accountId=*&zoneId=all&name=Dockyard+Control+Plane`;

const SETUP_TOKEN_COMMAND = "docker exec dockyard dockyard --setup-token";

type WizardStep = 1 | 2;

export function SetupWizardPage({
  setupStatus,
  onSetupCompleted,
}: {
  setupStatus: SetupStatusResponse | null;
  onSetupCompleted: () => Promise<void>;
}) {
  const { navigate } = useRouter();
  const isAuthenticated = Boolean(setupStatus?.setupAuthenticated);

  const [step, setStep] = useState<WizardStep>(() =>
    setupStatus?.steps.modeSelected && setupStatus?.mode === "cloudflare" ? 2 : 1,
  );

  // Step 1: Local or Live Domain
  const [mode, setMode] = useState<DockyardMode>(setupStatus?.mode ?? "local");
  const [ownerEmail, setOwnerEmail] = useState(
    setupStatus?.ownerEmail && setupStatus.ownerEmail !== "owner@localhost.invalid"
      ? setupStatus.ownerEmail
      : "owner@localhost.dev",
  );
  const [domain, setDomain] = useState(
    setupStatus?.domain && setupStatus.domain !== "localhost" ? setupStatus.domain : "",
  );

  // Step 2: Connect GitHub & Cloudflare (Live mode only)
  const [githubConnected, setGithubConnected] = useState(
    Boolean(setupStatus?.steps.githubConfigured),
  );
  const [cfApiToken, setCfApiToken] = useState("");
  const [cfConnected, setCfConnected] = useState(Boolean(setupStatus?.steps.cloudflareConfigured));
  const [cfHandoffUrl, setCfHandoffUrl] = useState<string | null>(null);
  const [ztActivationUrl, setZtActivationUrl] = useState<string | null>(null);

  // Automatic health check state
  const [probes, setProbes] = useState<PreflightProbe[]>([]);
  const [checkingHealth, setCheckingHealth] = useState(false);
  const [preflightPassed, setPreflightPassed] = useState<boolean | null>(null);
  const autoCheckedRef = useRef(false);

  const ghFormRef = useRef<HTMLFormElement | null>(null);
  const [ghManifestPayload, setGhManifestPayload] = useState<{
    action: string;
    manifestJson: string;
  } | null>(null);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Detect GitHub callback return (?github=connected&step=2) and handoff (?step=2)
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get("github") === "connected") {
      setGithubConnected(true);
      setMode("cloudflare");
      setStep(2);
      setNotice("GitHub App created! Don't forget to install it on your repositories below.");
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

  const runHealthChecks = useCallback(async () => {
    setCheckingHealth(true);
    setError(null);
    try {
      const res = await api.runPreflight();
      setProbes(res.probes);
      setPreflightPassed(res.passed);
      return res;
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Health checks failed.");
      return null;
    } finally {
      setCheckingHealth(false);
    }
  }, []);

  // On https://hq.<domain> with both GitHub & Cloudflare connected, auto-run the 6 health checks
  const isQuickTunnelOrigin = window.location.hostname.endsWith(".trycloudflare.com");
  useEffect(() => {
    if (
      isAuthenticated &&
      step === 2 &&
      githubConnected &&
      cfConnected &&
      !cfHandoffUrl &&
      !isQuickTunnelOrigin &&
      !autoCheckedRef.current
    ) {
      autoCheckedRef.current = true;
      void runHealthChecks();
    }
  }, [
    isAuthenticated,
    step,
    githubConnected,
    cfConnected,
    cfHandoffUrl,
    isQuickTunnelOrigin,
    runHealthChecks,
  ]);

  const handleStep1Submit = async () => {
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
      });

      if (mode === "local") {
        // Local mode: silently run health checks, complete setup, and jump straight into HQ!
        const health = await api.runPreflight();
        setProbes(health.probes);
        setPreflightPassed(health.passed);
        if (!health.passed) {
          setError("One or more local health checks failed. Fix the issue below and retry.");
          return;
        }
        await api.completeSetup();
        await onSetupCompleted();
        navigate("/", { replace: true });
        return;
      }

      setStep(2);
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
      const baseUrl =
        window.location.protocol === "https:"
          ? window.location.origin
          : setupStatus?.quickTunnelUrl || window.location.origin;
      const res = await api.createGitHubManifest({ publicBaseUrl: baseUrl });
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
    try {
      const res = await api.connectCloudflare({
        apiToken: cfApiToken.trim(),
        domain: domain.trim() || undefined,
      });
      if (res.ok && res.zeroTrustActive) {
        if (res.domain) {
          setDomain(res.domain);
        }
        setCfApiToken("");
        setCfConnected(true);
        const hqBase = res.hqUrl ?? (res.domain ? `https://hq.${res.domain}` : null);
        if (hqBase && (res.swapScheduled || isQuickTunnelOrigin)) {
          // Immediately replace wizard body with clean handoff screen — zero 530 trap!
          setCfHandoffUrl(`${hqBase}/setup?step=2`);
        } else {
          setNotice("Cloudflare Tunnel & Zero Trust connected!");
          if (githubConnected) {
            autoCheckedRef.current = true;
            await runHealthChecks();
          }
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
        // 403 missing scope or other error — NEVER show "Activate Zero Trust Free" banner
        setZtActivationUrl(null);
        setError(err instanceof ApiError ? err.message : "Cloudflare connection failed.");
      }
    } finally {
      setBusy(false);
    }
  };

  const handleEnterHq = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.completeSetup();
      await onSetupCompleted();
      const targetDomain = domain.trim().toLowerCase();
      if (
        mode === "cloudflare" &&
        targetDomain &&
        targetDomain !== "localhost" &&
        window.location.hostname.toLowerCase() !== `hq.${targetDomain}`
      ) {
        window.location.assign(`https://hq.${targetDomain}/`);
        return;
      }
      navigate("/", { replace: true });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to complete setup.");
    } finally {
      setBusy(false);
    }
  };

  // Locked state: never render a floating dks_... input box!
  if (!isAuthenticated) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#090d16] px-4 py-12 text-slate-100">
        <Panel
          className="w-full max-w-md space-y-5 p-6 text-center"
          data-testid="setup-locked-card"
        >
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl border border-amber-500/30 bg-amber-500/10 text-amber-300">
            <Lock className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-lg font-semibold text-white">Setup Locked</h1>
            <p className="mt-1.5 text-xs text-slate-400">
              Open the one-time setup link printed in your Dockyard container logs, or mint a fresh
              60-minute link on your host:
            </p>
          </div>
          <div className="space-y-2 text-left">
            <div className="flex items-center justify-between text-[11px] text-slate-400">
              <span className="flex items-center gap-1.5">
                <Terminal className="h-3.5 w-3.5" /> Mint fresh setup link
              </span>
              <CopyButton text={SETUP_TOKEN_COMMAND} label="Copy" />
            </div>
            <pre className="overflow-x-auto rounded-lg border border-slate-800 bg-slate-950 p-3 font-mono text-xs text-sky-300">
              {SETUP_TOKEN_COMMAND}
            </pre>
          </div>
        </Panel>
      </div>
    );
  }

  // Clean Quick Tunnel handoff screen: replaces entire wizard body so user never hits a 530 trap!
  if (cfHandoffUrl) {
    const cleanHost = domain.trim() ? `hq.${domain.trim()}` : "your domain";
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#090d16] px-4 py-12 text-slate-100">
        <Panel
          className="w-full max-w-lg space-y-5 p-7 text-center"
          data-testid="cf-handoff-screen"
        >
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl border border-emerald-500/30 bg-emerald-500/10 text-emerald-400">
            <Cloud className="h-6 w-6" />
          </div>
          <div>
            <h1 className="text-xl font-semibold text-white">
              Switching to <span className="font-mono text-sky-300">https://{cleanHost}</span>
            </h1>
            <p className="mt-2 text-xs text-slate-400">
              Your permanent Cloudflare Tunnel &amp; Zero Trust Access policy are live. Sign in once
              with your owner email on your domain to finish setup automatically.
            </p>
          </div>
          <div className="pt-2">
            <a
              href={cfHandoffUrl}
              data-testid="cf-handoff-continue"
              className="inline-flex w-full items-center justify-center gap-2 rounded-lg border border-sky-400/30 bg-sky-500 px-5 py-3 text-sm font-semibold text-slate-950 transition-colors hover:bg-sky-400"
            >
              <span>Continue on {cleanHost}</span>
              <ArrowRight className="h-4 w-4" />
            </a>
          </div>
        </Panel>
      </div>
    );
  }

  const failingProbes = probes.filter((p) => !p.ok);
  const liveReadyToEnter = step === 2 && githubConnected && cfConnected && preflightPassed === true;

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
          <Badge tone="emerald">Authenticated</Badge>
        </div>

        {/* Crisp 2-Step Indicator */}
        {mode === "cloudflare" && (
          <ol className="mb-6 flex items-center gap-2">
            {(
              [
                { num: 1 as WizardStep, label: "1. Domain & Mode" },
                { num: 2 as WizardStep, label: "2. GitHub & Cloudflare" },
              ] as const
            ).map((s) => (
              <li
                key={s.num}
                className={`rounded-lg border px-3 py-1.5 text-xs font-medium ${
                  step === s.num
                    ? "border-sky-500/60 bg-sky-500/10 text-sky-200"
                    : step > s.num
                      ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                      : "border-slate-800 bg-[#0f1623] text-slate-500"
                }`}
              >
                {s.label}
              </li>
            ))}
          </ol>
        )}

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

          {/* STEP 1: Local or Live Domain */}
          {step === 1 && (
            <div className="space-y-5">
              <div>
                <h2 className="text-base font-semibold text-white">
                  Where do you want to run your apps?
                </h2>
                <p className="mt-1 text-xs text-slate-400">
                  Start locally in one click with zero accounts, or go live on your own domain with
                  Cloudflare Tunnel &amp; Zero Trust Access.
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
                    <Badge tone="emerald">Instant</Badge>
                  </div>
                  <div className="text-sm font-semibold text-white">Local only (*.localhost)</div>
                  <p className="text-xs text-slate-400">
                    Zero accounts required. Jump straight into Dockyard HQ.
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
                    Connect GitHub + Cloudflare Tunnel &amp; Access for instant HTTPS &amp; sharing.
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

              {failingProbes.length > 0 && (
                <div className="space-y-2 rounded-xl border border-rose-500/40 bg-rose-500/10 p-4">
                  <div className="text-xs font-semibold text-rose-200">
                    Health checks needing attention
                  </div>
                  {failingProbes.map((probe) => (
                    <div key={probe.id} className="flex items-start gap-2 text-xs text-rose-100">
                      <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" />
                      <div>
                        <span className="font-semibold">{probe.name}:</span> {probe.message}
                      </div>
                    </div>
                  ))}
                </div>
              )}

              <div className="flex justify-end pt-2">
                <Button
                  variant={mode === "local" ? "emerald" : "primary"}
                  onClick={() => void handleStep1Submit()}
                  disabled={busy}
                  data-testid="setup-step1-next"
                >
                  <span>
                    {busy
                      ? mode === "local"
                        ? "Finishing Setup..."
                        : "Saving..."
                      : mode === "local"
                        ? "Finish Local Setup"
                        : "Continue"}
                  </span>
                  <ArrowRight className="h-4 w-4" />
                </Button>
              </div>
            </div>
          )}

          {/* STEP 2: Connect GitHub & Cloudflare (Live Mode) */}
          {step === 2 && (
            <div className="space-y-5">
              <div>
                <h2 className="text-base font-semibold text-white">
                  Connect GitHub &amp; Cloudflare
                </h2>
                <p className="mt-1 text-xs text-slate-400">
                  Link your GitHub App and paste one scoped Cloudflare API token. Everything else is
                  auto-configured.
                </p>
              </div>

              {/* Card 1: GitHub App */}
              <div className="space-y-3 rounded-xl border border-slate-800 bg-[#090d16] p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-3">
                    <Github className="h-5 w-5 text-slate-200" />
                    <div>
                      <div className="text-sm font-semibold text-white">GitHub App</div>
                      <div className="text-xs text-slate-400">
                        1. Create GitHub App → 2. Install on your repositories
                      </div>
                    </div>
                  </div>
                  {githubConnected ? (
                    <Badge tone="emerald">
                      <CheckCircle2 className="h-3.5 w-3.5" /> Connected
                    </Badge>
                  ) : (
                    <Button
                      variant="primary"
                      size="sm"
                      onClick={() => void handleConnectGitHub()}
                      disabled={busy}
                    >
                      <Github className="h-3.5 w-3.5" />
                      <span>1. Create GitHub App</span>
                    </Button>
                  )}
                </div>

                {githubConnected && setupStatus?.githubInstallUrl && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-sky-500/30 bg-sky-500/10 px-3 py-2 text-xs text-sky-100">
                    <span>Grant repo access so webhooks &amp; auto-deploys work:</span>
                    <a
                      href={setupStatus.githubInstallUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 rounded-md border border-sky-400/40 bg-sky-500/20 px-2.5 py-1 font-semibold text-white hover:bg-sky-500/30"
                    >
                      <ExternalLink className="h-3.5 w-3.5" />
                      <span>2. Install on Repos</span>
                    </a>
                  </div>
                )}
              </div>

              {/* Card 2: Cloudflare Tunnel & Zero Trust (1 single input, NO AUD field) */}
              <div className="space-y-3 rounded-xl border border-slate-800 bg-[#090d16] p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2.5">
                    <Cloud className="h-5 w-5 text-sky-400" />
                    <div>
                      <div className="text-sm font-semibold text-white">
                        Cloudflare Tunnel &amp; Zero Trust
                      </div>
                      <div className="text-xs text-slate-400">
                        Account, Zone, Tunnel, DNS, and Access AUD are all auto-discovered.
                      </div>
                    </div>
                  </div>
                  {cfConnected && (
                    <Badge tone="emerald">
                      <CheckCircle2 className="h-3.5 w-3.5" /> Connected
                    </Badge>
                  )}
                </div>

                {!cfConnected && (
                  <>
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
                      Scopes: Tunnel:Edit, Access Apps &amp; Policies:Edit, Access Orgs:Read,
                      Zone:Read, DNS:Edit (All accounts / All zones).
                    </p>

                    <div className="flex flex-wrap gap-2">
                      <Input
                        id="cf-api-token"
                        type="password"
                        placeholder="Paste Cloudflare API Token"
                        value={cfApiToken}
                        onChange={(e) => setCfApiToken(e.target.value)}
                        className="flex-1"
                      />
                      <Button
                        variant="primary"
                        size="sm"
                        onClick={() => void handleConnectCloudflare()}
                        disabled={busy}
                      >
                        {busy ? "Connecting..." : "Connect Cloudflare"}
                      </Button>
                    </div>
                  </>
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
                        onClick={() => void handleConnectCloudflare()}
                        disabled={busy}
                      >
                        <RefreshCw className="h-3.5 w-3.5" />
                        <span>Re-check</span>
                      </Button>
                    </div>
                  </div>
                )}
              </div>

              {/* Automatic Health Verification Summary */}
              {checkingHealth && (
                <div className="flex items-center gap-2 rounded-xl border border-slate-800 bg-[#090d16] p-4 text-xs text-slate-300">
                  <RefreshCw className="h-4 w-4 animate-spin text-sky-400" />
                  <span>
                    Verifying Docker, Caddy, Tunnel, Access JWT, GitHub App &amp; Vault...
                  </span>
                </div>
              )}

              {!checkingHealth && failingProbes.length > 0 && (
                <div className="space-y-3 rounded-xl border border-rose-500/40 bg-rose-500/10 p-4">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-rose-200">
                      {failingProbes.length} check{failingProbes.length === 1 ? "" : "s"} failed
                    </span>
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => void runHealthChecks()}
                      disabled={busy}
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                      <span>Retry</span>
                    </Button>
                  </div>
                  {failingProbes.map((probe) => (
                    <div key={probe.id} className="flex items-start gap-2 text-xs text-rose-100">
                      <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" />
                      <div>
                        <span className="font-semibold">{probe.name}:</span> {probe.message}
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {liveReadyToEnter && (
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-4">
                  <div className="flex items-center gap-2 text-xs font-medium text-emerald-200">
                    <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
                    <span>All 6 system health checks passed! Dockyard is ready.</span>
                  </div>
                  <Button
                    variant="emerald"
                    onClick={() => void handleEnterHq()}
                    disabled={busy}
                    data-testid="setup-enter-hq"
                  >
                    <span>{busy ? "Opening..." : "Open Dockyard HQ"}</span>
                    <ArrowRight className="h-4 w-4" />
                  </Button>
                </div>
              )}

              <div className="flex items-center justify-between pt-2">
                <Button variant="ghost" onClick={() => setStep(1)}>
                  <ArrowLeft className="h-4 w-4" />
                  <span>Back</span>
                </Button>
                {!liveReadyToEnter && cfConnected && (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => void runHealthChecks()}
                    disabled={checkingHealth}
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    <span>Verify System Health</span>
                  </Button>
                )}
              </div>
            </div>
          )}
        </Panel>
      </div>
    </div>
  );
}
