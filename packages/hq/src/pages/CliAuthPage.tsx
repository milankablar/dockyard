import { CheckCircle2, ShieldCheck, Terminal } from "lucide-react";
import { useState } from "react";
import { Button, Input, Panel } from "../components/Ui.tsx";
import { ApiError, api } from "../lib/api.ts";
import { Link } from "../lib/router.tsx";

export function CliAuthPage() {
  const initialCode = new URLSearchParams(window.location.search).get("code")?.trim() ?? "";
  const [code, setCode] = useState(initialCode.toUpperCase());
  const [busy, setBusy] = useState(false);
  const [approvedTokenId, setApprovedTokenId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleApprove = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!code.trim()) {
      setError("Enter the 8-character device code displayed by dockyard init.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await api.approveCliCode(code.trim().toUpperCase());
      setApprovedTokenId(res.tokenId);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to approve CLI code.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mx-auto max-w-md py-8">
      <Panel className="p-6">
        <div className="mb-4 flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl border border-sky-500/30 bg-sky-500/10 text-sky-400">
            <Terminal className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-base font-semibold text-white">Authorize Dockyard CLI</h1>
            <p className="text-xs text-slate-400">
              Approve a workstation running <span className="font-mono">dockyard init</span>.
            </p>
          </div>
        </div>

        {error && (
          <div className="mb-4 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
            {error}
          </div>
        )}

        {approvedTokenId ? (
          <div className="space-y-4">
            <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-4 text-xs text-emerald-200">
              <div className="flex items-center gap-2 font-semibold">
                <CheckCircle2 className="h-4 w-4" />
                <span>CLI Device Approved</span>
              </div>
              <p className="mt-1">
                Token ID <span className="font-mono">{approvedTokenId}</span> has been issued. You
                can return to your terminal now.
              </p>
            </div>
            <Link to="/" className="block text-center text-xs text-sky-400 hover:underline">
              Return to Dashboard
            </Link>
          </div>
        ) : (
          <form onSubmit={handleApprove} className="space-y-4">
            <div>
              <label htmlFor="cli-code-input" className="mb-1 block text-xs text-slate-300">
                Verification Code
              </label>
              <Input
                id="cli-code-input"
                placeholder="A1B2C3D4"
                className="text-center font-mono text-lg tracking-widest uppercase"
                value={code}
                onChange={(e) => setCode(e.target.value.toUpperCase())}
                required
              />
            </div>
            <Button type="submit" variant="primary" className="w-full" disabled={busy}>
              <ShieldCheck className="h-4 w-4" />
              <span>{busy ? "Approving..." : "Approve CLI Device"}</span>
            </Button>
          </form>
        )}
      </Panel>
    </div>
  );
}
