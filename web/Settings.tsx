import { type FormEvent, useState } from "react";
import { api, type StatusResponse } from "./api.ts";
import { CfTokenField, Field, INPUT_CLS, type Notify } from "./components.tsx";

export function SettingsView(props: {
  status: StatusResponse;
  onSaved: () => void;
  onNewCreds: (creds: { apiToken: string; webhookSecret: string }) => void;
  notify: Notify;
}) {
  const [baseUrl, setBaseUrl] = useState(props.status.pentest.baseUrl);
  const [model, setModel] = useState(props.status.pentest.model);
  const [image, setImage] = useState(props.status.pentest.image);
  const [apiKey, setApiKey] = useState("");
  const [githubToken, setGithubToken] = useState("");
  const [cfToken, setCfToken] = useState("");
  const [saving, setSaving] = useState(false);
  const [resyncing, setResyncing] = useState(false);

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      await api.saveSettings({
        pentestBaseUrl: baseUrl,
        pentestModel: model,
        pentestImage: image,
        pentestApiKey: apiKey || undefined,
        githubToken: githubToken || undefined,
        cfToken: cfToken || undefined,
      });
      setApiKey("");
      setGithubToken("");
      setCfToken("");
      props.notify("ok", "Settings saved");
      props.onSaved();
    } catch (err) {
      props.notify("err", err instanceof Error ? err.message : "Failed to save settings");
    } finally {
      setSaving(false);
    }
  };

  const resync = async () => {
    setResyncing(true);
    try {
      const res = await api.resyncCloudflare();
      props.notify(
        "ok",
        `Cloudflare Tunnel & Access re-synced (${res.appsSynced} ${res.appsSynced === 1 ? "app" : "apps"})`,
      );
      props.onSaved();
    } catch (err) {
      props.notify("err", err instanceof Error ? err.message : "Cloudflare re-sync failed");
    } finally {
      setResyncing(false);
    }
  };

  const rotate = async (kind: "api" | "webhook") => {
    if (!window.confirm("Rotate this credential? The old value will stop working immediately."))
      return;
    try {
      const res = await api.saveSettings(
        kind === "api" ? { rotateApiToken: true } : { rotateWebhookSecret: true },
      );
      if (kind === "api" && res.apiToken)
        props.onNewCreds({ apiToken: res.apiToken, webhookSecret: "(unchanged)" });
      if (kind === "webhook" && res.webhookSecret)
        props.onNewCreds({ apiToken: "(unchanged)", webhookSecret: res.webhookSecret });
    } catch (err) {
      props.notify("err", err instanceof Error ? err.message : "Rotation failed");
    }
  };

  return (
    <div className="max-w-2xl space-y-5">
      <h1 className="text-xl font-semibold text-white">Settings</h1>
      <form
        onSubmit={save}
        className="rounded-2xl border border-zinc-800 bg-zinc-900/50 p-5 space-y-4"
      >
        <h2 className="font-semibold text-white">Pentest LLM (OpenAI-Compatible)</h2>
        <Field
          label="API Base URL"
          hint="Optional. Works with Ollama, vLLM, OpenRouter, or any OpenAI-compatible server."
        >
          <input
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
            placeholder="http://host.docker.internal:11434/v1"
            className={INPUT_CLS}
          />
        </Field>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <Field label="Model ID">
            <input
              value={model}
              onChange={(e) => setModel(e.target.value)}
              placeholder="qwen4-uncensored"
              className={INPUT_CLS}
            />
          </Field>
          <Field label="Scanner Docker Image">
            <input
              value={image}
              onChange={(e) => setImage(e.target.value)}
              className={`${INPUT_CLS} font-mono`}
            />
          </Field>
        </div>
        <Field label={`API Key ${props.status.pentest.hasApiKey ? "(configured)" : "(optional)"}`}>
          <input
            type="password"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            placeholder="Leave blank to keep existing"
            className={INPUT_CLS}
          />
        </Field>
        <p className="text-xs text-zinc-400">
          Live access changes check the running container and release health before widening access.
          Run scans anytime from the app page (deterministic baseline runs even without an LLM).
        </p>

        <div className="pt-3 border-t border-zinc-800 space-y-3">
          <h2 className="font-semibold text-white">GitHub Integration</h2>
          <Field
            label={`GitHub PAT ${props.status.hasGithub ? "(connected)" : "(not connected)"}`}
            hint={`Webhook endpoint: ${props.status.mode === "live" ? `https://hq.${props.status.domain}` : window.location.origin}/api/webhooks/github (events: push, pull_request)`}
          >
            <input
              type="password"
              value={githubToken}
              onChange={(e) => setGithubToken(e.target.value)}
              placeholder="Paste new token to update"
              className={INPUT_CLS}
            />
          </Field>
        </div>

        <div className="pt-3 border-t border-zinc-800 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="font-semibold text-white">Cloudflare Integration</h2>
              <p className="text-xs text-zinc-400">
                Domain: <span className="font-mono text-zinc-300">{props.status.domain}</span>
              </p>
            </div>
            <button
              type="button"
              disabled={resyncing || props.status.mode !== "live" || !props.status.hasCloudflare}
              onClick={() => void resync()}
              className="min-h-11 px-3.5 rounded-lg border border-zinc-800 bg-zinc-950 hover:bg-zinc-800 disabled:opacity-50 text-sm text-zinc-200 cursor-pointer"
            >
              {resyncing ? "Re-syncing…" : "Re-sync Tunnel & Access"}
            </button>
          </div>
          <CfTokenField
            label={`Cloudflare API Token ${props.status.hasCloudflare ? "(connected)" : "(not connected)"}`}
            value={cfToken}
            onChange={setCfToken}
            placeholder="Paste new token to update"
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => void rotate("api")}
              className="min-h-11 px-4 rounded-lg border border-zinc-800 bg-zinc-950 hover:bg-zinc-800 text-sm text-zinc-300 cursor-pointer"
            >
              Rotate CLI Token
            </button>
            <button
              type="button"
              onClick={() => void rotate("webhook")}
              className="min-h-11 px-4 rounded-lg border border-zinc-800 bg-zinc-950 hover:bg-zinc-800 text-sm text-zinc-300 cursor-pointer"
            >
              Rotate Webhook Secret
            </button>
          </div>
          <button
            type="submit"
            disabled={saving}
            className="min-h-11 px-5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-zinc-950 font-semibold text-sm cursor-pointer"
          >
            {saving ? "Saving…" : "Save Settings"}
          </button>
        </div>
      </form>
    </div>
  );
}
