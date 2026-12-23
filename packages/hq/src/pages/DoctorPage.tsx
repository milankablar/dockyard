import {
  Activity,
  ArrowUpCircle,
  CheckCircle2,
  HardDrive,
  RefreshCw,
  Trash2,
  XCircle,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { Badge, Button, Input, Panel } from "../components/Ui.tsx";
import { ApiError, api, type DoctorResponse } from "../lib/api.ts";
import { formatBytes } from "../lib/format.ts";

export function DoctorPage() {
  const [doctor, setDoctor] = useState<DoctorResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [targetImage, setTargetImage] = useState("ghcr.io/milankablar/dockyard:latest");

  const loadDoctor = useCallback(async () => {
    setError(null);
    try {
      const res = await api.getDoctor();
      setDoctor(res);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to load diagnostics.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadDoctor();
  }, [loadDoctor]);

  const handleRunJanitor = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.runJanitor();
      setNotice(
        `Janitor finished: removed ${res.result.removedImages.length} old image(s), reclaimed ${formatBytes(res.result.reclaimedBuildCacheBytes)} build cache.`,
      );
      await loadDoctor();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to run janitor.");
    } finally {
      setBusy(false);
    }
  };

  const handleUpgrade = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!targetImage.trim()) {
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api.triggerUpgrade(targetImage.trim());
      setNotice(`Upgrade triggered for ${targetImage.trim()}.`);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to trigger self-upgrade.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-white">System Doctor</h1>
          <p className="mt-0.5 text-xs text-slate-400">
            Live health probes across Docker, Caddy, Tunnel, Vault, disk usage, and self-upgrades.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="secondary" size="sm" disabled={busy} onClick={() => void loadDoctor()}>
            <RefreshCw className="h-3.5 w-3.5" />
            <span>Refresh Checks</span>
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={busy}
            onClick={handleRunJanitor}
            data-testid="run-janitor-button"
          >
            <Trash2 className="h-3.5 w-3.5" />
            <span>Run Janitor Now</span>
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

      {loading || !doctor ? (
        <Panel className="h-48 animate-pulse p-6" />
      ) : (
        <>
          {/* Summary Banner */}
          <Panel className="p-5">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="flex items-center gap-3">
                <div
                  className={`flex h-10 w-10 items-center justify-center rounded-xl border ${
                    doctor.ok
                      ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-400"
                      : "border-amber-500/40 bg-amber-500/10 text-amber-300"
                  }`}
                >
                  <Activity className="h-5 w-5" />
                </div>
                <div>
                  <div className="text-base font-semibold text-white">
                    {doctor.ok ? "All Control-Plane Checks Passing" : "Attention Required"}
                  </div>
                  <div className="font-mono text-xs text-slate-400">
                    Dockyard v{doctor.version} ({doctor.commitSha}) · mode: {doctor.mode} ·{" "}
                    {doctor.appsSummary.live}/{doctor.appsSummary.total} apps live
                  </div>
                </div>
              </div>
              <Badge tone={doctor.ok ? "emerald" : "amber"}>
                {doctor.checks.filter((c) => c.ok).length} / {doctor.checks.length} healthy
              </Badge>
            </div>
          </Panel>

          {/* Checks Grid */}
          <div className="grid gap-3 md:grid-cols-2" data-testid="doctor-checks-grid">
            {doctor.checks.map((check) => (
              <Panel
                key={check.id}
                className={`p-4 ${
                  check.ok ? "border-slate-800/90" : "border-rose-500/40 bg-rose-500/5"
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-center gap-2">
                    {check.ok ? (
                      <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
                    ) : (
                      <XCircle className="h-4 w-4 shrink-0 text-rose-400" />
                    )}
                    <span className="text-sm font-semibold capitalize text-white">{check.id}</span>
                  </div>
                  <Badge tone={check.ok ? "emerald" : "rose"}>{check.ok ? "OK" : "FAIL"}</Badge>
                </div>
                <p className="mt-2 text-xs text-slate-400">{check.summary}</p>
              </Panel>
            ))}
          </div>

          {/* Disk & Docker Storage */}
          {doctor.diskUsage && (
            <Panel className="p-5">
              <div className="mb-3 flex items-center justify-between">
                <div className="flex items-center gap-2 text-sm font-semibold text-white">
                  <HardDrive className="h-4 w-4 text-sky-400" />
                  <span>Disk &amp; Docker Storage</span>
                </div>
                <span className="font-mono text-xs text-slate-300">
                  {doctor.diskUsage.usedPercent.toFixed(1)}% used
                </span>
              </div>
              <div className="h-2.5 w-full overflow-hidden rounded-full bg-slate-800">
                <div
                  style={{ width: `${Math.min(100, doctor.diskUsage.usedPercent)}%` }}
                  className={
                    doctor.diskUsage.usedPercent >= 80 ? "h-full bg-amber-400" : "h-full bg-sky-400"
                  }
                />
              </div>
              <div className="mt-4 grid grid-cols-2 gap-3 text-xs sm:grid-cols-4">
                <div className="rounded-lg border border-slate-800 bg-[#090d16] p-3">
                  <div className="text-slate-500">Images</div>
                  <div className="mt-0.5 font-mono text-slate-200">
                    {formatBytes(doctor.diskUsage.imagesBytes)}
                  </div>
                </div>
                <div className="rounded-lg border border-slate-800 bg-[#090d16] p-3">
                  <div className="text-slate-500">Build Cache</div>
                  <div className="mt-0.5 font-mono text-slate-200">
                    {formatBytes(doctor.diskUsage.buildCacheBytes)}
                  </div>
                </div>
                <div className="rounded-lg border border-slate-800 bg-[#090d16] p-3">
                  <div className="text-slate-500">Volumes</div>
                  <div className="mt-0.5 font-mono text-slate-200">
                    {formatBytes(doctor.diskUsage.volumesBytes)}
                  </div>
                </div>
                <div className="rounded-lg border border-slate-800 bg-[#090d16] p-3">
                  <div className="text-slate-500">Free Disk</div>
                  <div className="mt-0.5 font-mono text-emerald-300">
                    {formatBytes(doctor.diskUsage.freeDiskBytes)}
                  </div>
                </div>
              </div>
            </Panel>
          )}

          {/* Self-Upgrade */}
          <Panel className="p-5">
            <h2 className="text-sm font-semibold text-white">Control-Plane Self-Upgrade</h2>
            <p className="mt-0.5 text-xs text-slate-400">
              Backs up <span className="font-mono">factory.db</span>, pulls the new Dockyard image,
              verifies <span className="font-mono">/healthz</span>, and auto-rolls back on failure
              without interrupting running apps or Caddy.
            </p>
            <form onSubmit={handleUpgrade} className="mt-3 flex flex-wrap gap-2">
              <Input
                value={targetImage}
                onChange={(e) => setTargetImage(e.target.value)}
                className="max-w-md font-mono text-xs"
              />
              <Button type="submit" variant="secondary" disabled={busy}>
                <ArrowUpCircle className="h-4 w-4" />
                <span>Check / Trigger Upgrade</span>
              </Button>
            </form>
          </Panel>
        </>
      )}
    </div>
  );
}
