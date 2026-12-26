import { type FormEvent, useState } from "react";
import { api } from "./api.ts";
import { CfTokenField, Field, INPUT_CLS, type Notify } from "./components.tsx";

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
  const [domain, setDomain] = useState("");
  const [ownerEmail, setOwnerEmail] = useState("");
  const [githubToken, setGithubToken] = useState("");
  const [cfToken, setCfToken] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      props.onComplete(await api.setup({ mode: "live", domain, ownerEmail, githubToken, cfToken }));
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
            Connect GitHub and Cloudflare to provision your Tunnel, wildcard DNS, and Access gate.
          </p>
        </div>

        {error && (
          <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3.5 py-2.5 text-sm text-rose-200">
            {error}
          </div>
        )}

        <form onSubmit={submit} className="space-y-4">
          <Field
            label="Root Domain"
            hint="HQ will live at hq.<domain>; apps deploy at <slug>.<domain>"
          >
            <input
              required
              value={domain}
              onChange={(e) => setDomain(e.target.value)}
              placeholder="yourdomain.dev"
              className={INPUT_CLS}
            />
          </Field>
          <Field
            label="Owner Email"
            hint="Authorized via Cloudflare Access for HQ and private apps"
          >
            <input
              required
              type="email"
              value={ownerEmail}
              onChange={(e) => setOwnerEmail(e.target.value)}
              placeholder="you@example.com"
              className={INPUT_CLS}
            />
          </Field>
          <Field
            label="GitHub Token (PAT)"
            hint="Needs repo + admin:repo_hook (or fine-grained Contents, Issues, Pull Requests, Webhooks)"
          >
            <input
              required
              type="password"
              value={githubToken}
              onChange={(e) => setGithubToken(e.target.value)}
              placeholder="ghp_... or github_pat_..."
              className={INPUT_CLS}
            />
          </Field>
          <CfTokenField
            required
            label="Cloudflare API Token"
            value={cfToken}
            onChange={setCfToken}
            placeholder="Cloudflare bearer token"
          />

          <button
            type="submit"
            disabled={submitting}
            className="w-full min-h-11 rounded-xl bg-emerald-500 hover:bg-emerald-400 disabled:opacity-50 text-zinc-950 font-semibold text-sm transition cursor-pointer"
          >
            {submitting ? "Provisioning…" : "Provision & Open HQ"}
          </button>
        </form>
      </div>
    </div>
  );
}
