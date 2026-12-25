import { type FormEvent, useState } from "react";
import { api } from "./api.ts";
import { Field, INPUT_CLS, type Notify } from "./components.tsx";

export function LiveHandoffView(props: {
  handoff: { hqUrl: string; webhookUrl: string; apiToken: string; webhookSecret: string };
}) {
  return (
    <div className="min-h-screen bg-zinc-950 flex items-center justify-center px-4 py-10">
      <div className="w-full max-w-lg rounded-2xl border border-emerald-500/30 bg-zinc-900/70 p-6 sm:p-8 space-y-5">
        <div className="space-y-1.5">
          <div className="inline-flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-emerald-400">
            <span className="h-2 w-2 rounded-full bg-emerald-400" />
            Tunnel & Access Provisioned
          </div>
          <h1 className="text-2xl font-semibold tracking-tight text-white">
            Save credentials & open Live HQ
          </h1>
          <p className="text-sm text-zinc-400">
            Local unauthenticated access is now closed. Copy your one-time CLI token and GitHub
            webhook secret, then continue at your Cloudflare Access protected HQ URL.
          </p>
        </div>

        <div className="rounded-xl bg-zinc-950 border border-zinc-800 p-4 font-mono text-xs text-zinc-200 space-y-2 overflow-x-auto">
          <div>
            <span className="text-zinc-500">HQ URL: </span>
            {props.handoff.hqUrl}
          </div>
          <div>
            <span className="text-zinc-500">CLI Init: </span>
            dockyard init {props.handoff.hqUrl} {props.handoff.apiToken}
          </div>
          <div>
            <span className="text-zinc-500">Webhook URL: </span>
            {props.handoff.webhookUrl}
          </div>
          <div>
            <span className="text-zinc-500">Webhook Secret: </span>
            {props.handoff.webhookSecret}
          </div>
        </div>

        <a
          href={props.handoff.hqUrl}
          className="w-full min-h-11 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-zinc-950 font-semibold text-sm flex items-center justify-center transition"
        >
          Open Live HQ ({props.handoff.hqUrl}) ↗
        </a>
      </div>
    </div>
  );
}

export function SetupView(props: {
  onComplete: (res: {
    mode: "local" | "live";
    apiToken: string;
    webhookSecret: string;
    hqUrl?: string;
    webhookUrl?: string;
  }) => void;
  notify: Notify;
}) {
  const [mode, setMode] = useState<"local" | "live">("local");
  const [domain, setDomain] = useState("");
  const [ownerEmail, setOwnerEmail] = useState("local@localhost");
  const [githubToken, setGithubToken] = useState("");
  const [cfToken, setCfToken] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      const res = await api.setup(
        mode === "local"
          ? { mode: "local", ownerEmail: ownerEmail || "local@localhost", githubToken }
          : { mode: "live", domain, ownerEmail, githubToken, cfToken },
      );
      props.onComplete(res);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Setup failed";
      setError(msg);
      props.notify("err", msg);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-zinc-950 flex items-center justify-center px-4 py-10">
      <div className="w-full max-w-lg rounded-2xl border border-zinc-800 bg-zinc-900/60 p-6 sm:p-8 space-y-6">
        <div className="space-y-1.5">
          <div className="inline-flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-emerald-400">
            <span className="h-2 w-2 rounded-full bg-emerald-400" />
            Dockyard v2 Setup
          </div>
          <h1 className="text-2xl font-semibold tracking-tight text-white">
            Start your software factory
          </h1>
          <p className="text-sm text-zinc-400">
            Run locally in 1 click or connect GitHub + Cloudflare for live domains and Access
            allow-lists.
          </p>
        </div>

        <div className="grid grid-cols-2 gap-2 p-1 rounded-xl bg-zinc-950 border border-zinc-800">
          <button
            type="button"
            onClick={() => setMode("local")}
            className={`min-h-11 rounded-lg text-sm font-medium transition cursor-pointer ${
              mode === "local" ? "bg-zinc-800 text-white" : "text-zinc-400 hover:text-zinc-200"
            }`}
          >
            Local (*.localhost)
          </button>
          <button
            type="button"
            onClick={() => {
              setMode("live");
              if (ownerEmail === "local@localhost") setOwnerEmail("");
            }}
            className={`min-h-11 rounded-lg text-sm font-medium transition cursor-pointer ${
              mode === "live" ? "bg-zinc-800 text-white" : "text-zinc-400 hover:text-zinc-200"
            }`}
          >
            Live Domain
          </button>
        </div>

        {error && (
          <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3.5 py-2.5 text-sm text-rose-200">
            {error}
          </div>
        )}

        <form onSubmit={submit} className="space-y-4">
          {mode === "live" && (
            <>
              <Field label="Root Domain" hint="Apps will deploy at <slug>.yourdomain.dev">
                <input
                  required
                  value={domain}
                  onChange={(e) => setDomain(e.target.value)}
                  placeholder="yourdomain.dev"
                  className={INPUT_CLS}
                />
              </Field>
              <Field label="Owner Email">
                <input
                  required
                  type="email"
                  value={ownerEmail}
                  onChange={(e) => setOwnerEmail(e.target.value)}
                  placeholder="you@example.com"
                  className={INPUT_CLS}
                />
              </Field>
            </>
          )}

          <Field
            label={mode === "live" ? "GitHub Token (PAT)" : "GitHub Token (optional)"}
            hint="Used to read repo pulse, open feedback/pentest issues, and clone private repos."
          >
            <input
              required={mode === "live"}
              type="password"
              value={githubToken}
              onChange={(e) => setGithubToken(e.target.value)}
              placeholder="ghp_... or github_pat_..."
              className={INPUT_CLS}
            />
          </Field>

          {mode === "live" && (
            <Field
              label="Cloudflare API Token"
              hint="Scoped to Tunnel, DNS, and Access Apps for your domain."
            >
              <input
                required
                type="password"
                value={cfToken}
                onChange={(e) => setCfToken(e.target.value)}
                placeholder="Cloudflare bearer token"
                className={INPUT_CLS}
              />
            </Field>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="w-full min-h-11 rounded-xl bg-emerald-500 hover:bg-emerald-400 disabled:opacity-50 text-zinc-950 font-semibold text-sm transition cursor-pointer"
          >
            {submitting
              ? "Configuring…"
              : mode === "local"
                ? "Enter Local HQ"
                : "Provision Tunnel & Open HQ"}
          </button>
        </form>
      </div>
    </div>
  );
}
