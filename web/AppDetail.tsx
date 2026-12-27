import { useCallback, useEffect, useState } from "react";
import type { AccessMode, PublicFeedbackRecord } from "../src/types.ts";
import { type AppDetailResponse, api, type StatusResponse } from "./api.ts";
import {
  ACCESS_LABEL,
  BTN_PRI,
  BTN_SEC,
  CARD_CLS,
  INPUT_CLS,
  type Notify,
  PublicFeedbackPanel,
  STATUS_STYLE,
} from "./components.tsx";

export type AppTab = "overview" | "access" | "pentest" | "logs";

export function AppDetailView(props: {
  status: StatusResponse;
  detail: AppDetailResponse;
  tab: AppTab;
  onTabChange: (t: AppTab) => void;
  onBack: () => void;
  onRefresh: () => void;
  notify: Notify;
}) {
  const { app, deploys, scans, pulse } = props.detail;
  const [accessMode, setAccessMode] = useState<AccessMode>(app.accessMode);
  const [emails, setEmails] = useState<string[]>(app.allowlistEmails);
  const [emailInput, setEmailInput] = useState("");
  const [envKey, setEnvKey] = useState("");
  const [envVal, setEnvVal] = useState("");
  const [branch, setBranch] = useState(app.branch);
  const [issueTitle, setIssueTitle] = useState("");
  const [issueBody, setIssueBody] = useState("");
  const [issueLabel, setIssueLabel] = useState<"feedback" | "scope" | "build">("build");
  const [autoShip, setAutoShip] = useState(false);
  const [logs, setLogs] = useState("");
  const [publicFeedback, setPublicFeedback] = useState<PublicFeedbackRecord[]>([]);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    setAccessMode(app.accessMode);
    setEmails(app.allowlistEmails);
  }, [app.accessMode, app.allowlistEmails]);

  const loadFeedback = useCallback(async () => {
    try {
      setPublicFeedback((await api.publicFeedback(app.slug)).items);
    } catch {}
  }, [app.slug]);

  const loadLogs = useCallback(async () => {
    try {
      setLogs((await api.logs(app.slug)).logs);
    } catch (err) {
      setLogs(err instanceof Error ? err.message : "Unable to load logs");
    }
  }, [app.slug]);

  useEffect(() => {
    void loadFeedback();
  }, [loadFeedback]);

  useEffect(() => {
    if (props.tab === "logs") void loadLogs();
  }, [props.tab, loadLogs]);

  const runAction = async (label: string, fn: () => Promise<void>) => {
    setBusy(label);
    try {
      await fn();
      if (label !== "delete") props.onRefresh();
    } catch (err) {
      props.notify("err", err instanceof Error ? err.message : `${label} failed`);
      if (["deploy", "preview", "rollback"].includes(label)) props.onRefresh();
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <button
            type="button"
            onClick={props.onBack}
            className="min-h-11 px-3 rounded-lg border border-zinc-800 bg-zinc-900 hover:bg-zinc-800 text-sm text-zinc-300 cursor-pointer"
          >
            ← Back
          </button>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h1 className="text-xl font-semibold text-white truncate">{app.slug}</h1>
              <span
                className={`text-xs px-2.5 py-0.5 rounded-full border ${STATUS_STYLE[app.status]}`}
              >
                {app.status}
              </span>
            </div>
            <div className="text-xs text-zinc-400 truncate">
              {app.repo} ({app.branch})
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {app.activeSha && (
            <a
              href={app.liveUrl}
              target="_blank"
              rel="noreferrer"
              className={`${BTN_SEC} flex items-center`}
            >
              Open Live ↗
            </a>
          )}
          {app.dbMode === "sqlite" && (
            <a
              href={`/api/apps/${encodeURIComponent(app.slug)}/backup`}
              download={`${app.slug}-backup.tar`}
              className={`${BTN_SEC} flex items-center`}
            >
              Download Backup
            </a>
          )}
          {props.status.mode === "live" && (
            <button
              type="button"
              disabled={busy !== null}
              onClick={() =>
                void runAction("webhook", async () => {
                  const r = await api.wireWebhook(app.slug);
                  props.notify(
                    "ok",
                    r.created ? "GitHub webhook wired" : "GitHub webhook already active",
                  );
                })
              }
              className={BTN_SEC}
            >
              {busy === "webhook" ? "Wiring…" : "Wire Webhook"}
            </button>
          )}
          <button
            type="button"
            disabled={busy !== null}
            onClick={() =>
              void runAction("deploy", async () => {
                await api.deploy(app.slug, "prod");
                props.notify("ok", `Deployed ${app.slug}`);
              })
            }
            className={BTN_PRI}
          >
            {busy === "deploy" ? "Deploying…" : "Deploy"}
          </button>
          <button
            type="button"
            disabled={busy !== null || !props.detail.canRollback}
            onClick={() =>
              void runAction("rollback", async () => {
                await api.rollback(app.slug);
                props.notify("ok", `Rolled back ${app.slug}`);
              })
            }
            className={BTN_SEC}
          >
            Rollback
          </button>
        </div>
      </div>

      <div className="flex gap-1 border-b border-zinc-800 overflow-x-auto">
        {(
          [
            ["overview", "Overview"],
            ["access", "Access"],
            ["pentest", "Pentest"],
            ["logs", "Logs"],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            onClick={() => props.onTabChange(id)}
            className={`min-h-11 px-3 sm:px-4 text-sm font-medium border-b-2 transition whitespace-nowrap cursor-pointer ${
              props.tab === id
                ? "border-emerald-400 text-white"
                : "border-transparent text-zinc-400 hover:text-zinc-200"
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {props.tab === "overview" && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
          {publicFeedback.length > 0 && (
            <div className="lg:col-span-2">
              <PublicFeedbackPanel
                items={publicFeedback}
                onChanged={() => {
                  void loadFeedback();
                  props.onRefresh();
                }}
                notify={props.notify}
              />
            </div>
          )}

          <div className={`lg:col-span-2 ${CARD_CLS}`}>
            <h2 className="font-semibold text-white">Recent Deploys & Previews</h2>
            <form
              className="flex flex-wrap gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                void runAction("preview", async () => {
                  await api.deploy(app.slug, "preview", branch.trim());
                  props.notify("ok", "Preview is ready");
                });
              }}
            >
              <input
                aria-label="Preview branch"
                required
                value={branch}
                onChange={(e) => setBranch(e.target.value)}
                className="min-h-11 flex-1 min-w-0 rounded-lg bg-zinc-950 border border-zinc-800 px-3 text-sm"
              />
              <button
                disabled={busy !== null}
                type="submit"
                className="min-h-11 rounded-lg px-4 bg-zinc-800 hover:bg-zinc-700 text-sm font-medium"
              >
                {busy === "preview" ? "Building…" : "Preview"}
              </button>
            </form>
            {deploys.length === 0 ? (
              <p className="text-sm text-zinc-400">
                Preview a branch with placeholder secrets, or deploy {app.branch} to production.
              </p>
            ) : (
              <div className="space-y-2">
                {deploys.map((d) => (
                  <div
                    key={d.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-zinc-950 border border-zinc-800 px-3 py-2.5 text-sm"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="text-xs uppercase px-2 py-0.5 rounded bg-zinc-800 text-zinc-300">
                        {d.kind}
                      </span>
                      <span className="font-mono text-xs text-zinc-300">{d.sha.slice(0, 8)}</span>
                      <span className="text-xs text-zinc-400 truncate">
                        {d.ref === d.sha ? "Rollback" : d.ref}
                      </span>
                    </div>
                    <div className="flex items-center gap-3 text-xs">
                      <span
                        className={
                          d.status === "failed"
                            ? "text-rose-300"
                            : d.status === "running"
                              ? "text-emerald-300"
                              : "text-zinc-400"
                        }
                      >
                        {d.status}
                      </span>
                      {d.status === "running" && d.url && (
                        <a
                          href={d.url}
                          target="_blank"
                          rel="noreferrer"
                          className="text-emerald-400 hover:underline"
                        >
                          Open ↗
                        </a>
                      )}
                    </div>
                    {d.log && (
                      <details className="w-full text-xs text-zinc-400">
                        <summary className="min-h-11 leading-[44px] cursor-pointer">
                          Release log{" "}
                          <time className="ml-2 text-zinc-400" dateTime={d.createdAt}>
                            {new Date(d.createdAt).toLocaleString(undefined, {
                              dateStyle: "medium",
                              timeStyle: "short",
                            })}
                          </time>
                        </summary>
                        <pre className="whitespace-pre-wrap break-words">{d.log}</pre>
                      </details>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              void runAction("issue", async () => {
                const res = await api.createIssue(app.slug, {
                  title: issueTitle,
                  body: issueBody,
                  label: issueLabel,
                  autoShip,
                });
                setIssueTitle("");
                setIssueBody("");
                props.notify("ok", `Opened GitHub Issue #${res.issue.number}`);
              });
            }}
            className={CARD_CLS}
          >
            <h2 className="font-semibold text-white">Send Feedback / Trigger Agent</h2>
            <input
              required
              value={issueTitle}
              onChange={(e) => setIssueTitle(e.target.value)}
              placeholder="What should change or be fixed?"
              className={INPUT_CLS}
            />
            <textarea
              rows={3}
              value={issueBody}
              onChange={(e) => setIssueBody(e.target.value)}
              placeholder="Context, expected behavior, or repro steps…"
              className="w-full rounded-lg bg-zinc-950 border border-zinc-800 p-3 text-sm text-white focus:border-emerald-500 focus:outline-none"
            />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <select
                  value={issueLabel}
                  onChange={(e) => setIssueLabel(e.target.value as "feedback" | "scope" | "build")}
                  className="min-h-11 rounded-lg bg-zinc-950 border border-zinc-800 px-3 text-sm text-zinc-200"
                >
                  <option value="feedback">feedback (log only)</option>
                  <option value="scope">scope (plan + questions)</option>
                  <option value="build">build (agent PR)</option>
                </select>
                {issueLabel === "build" && (
                  <label className="flex items-center gap-1.5 text-xs text-zinc-300 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={autoShip}
                      onChange={(e) => setAutoShip(e.target.checked)}
                    />
                    auto-ship
                  </label>
                )}
              </div>
              <button
                type="submit"
                disabled={busy !== null}
                className="min-h-11 px-4 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-zinc-950 font-semibold text-sm cursor-pointer"
              >
                Create Issue
              </button>
            </div>
          </form>

          <div className={CARD_CLS}>
            <h2 className="font-semibold text-white">GitHub Pulse</h2>
            {!pulse ? (
              <p className="text-sm text-zinc-400">
                Add a GitHub token in Settings to see open issues, PRs, and CI check status.
              </p>
            ) : pulse.error ? (
              <p className="text-sm text-rose-300">{pulse.error}</p>
            ) : (
              <div className="space-y-3 text-sm">
                {pulse.openPrs.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="text-xs font-medium uppercase text-zinc-400">Open PRs</div>
                    {pulse.openPrs.map((pr) => (
                      <a
                        key={pr.number}
                        href={pr.url}
                        target="_blank"
                        rel="noreferrer"
                        className="flex items-center justify-between gap-2 rounded-lg bg-zinc-950 border border-zinc-800 px-3 py-2 hover:border-zinc-700"
                      >
                        <span className="truncate text-zinc-200">
                          #{pr.number} {pr.title}
                        </span>
                        <span
                          className={`text-xs shrink-0 ${
                            pr.checks === "passing"
                              ? "text-emerald-400"
                              : pr.checks === "failing"
                                ? "text-rose-400"
                                : "text-amber-300"
                          }`}
                        >
                          {pr.checks}
                        </span>
                      </a>
                    ))}
                  </div>
                )}

                <div className="space-y-1.5">
                  <div className="text-xs font-medium uppercase text-zinc-400">
                    Open Issues ({pulse.openIssues})
                  </div>
                  {pulse.recentIssues.length === 0 ? (
                    <div className="text-zinc-500 text-xs">All clear — no open issues.</div>
                  ) : (
                    pulse.recentIssues.map((i) => (
                      <a
                        key={i.number}
                        href={i.url}
                        target="_blank"
                        rel="noreferrer"
                        className="flex items-center justify-between gap-2 rounded-lg bg-zinc-950 border border-zinc-800 px-3 py-2 hover:border-zinc-700"
                      >
                        <span className="truncate text-zinc-200">
                          #{i.number} {i.title}
                        </span>
                        <div className="flex gap-1 shrink-0">
                          {i.labels.slice(0, 2).map((l) => (
                            <span
                              key={l}
                              className="text-[11px] px-1.5 py-0.5 rounded bg-zinc-800 text-zinc-300"
                            >
                              {l}
                            </span>
                          ))}
                        </div>
                      </a>
                    ))
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {props.tab === "access" && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
          <div className="rounded-2xl border border-zinc-800 bg-zinc-900/50 p-5 space-y-4">
            <div>
              <h2 className="font-semibold text-white">Cloudflare Access Policy</h2>
              <p className="text-xs text-zinc-400 mt-0.5">
                Enforced at the Cloudflare edge — zero auth code needed in your app.
              </p>
            </div>

            <div className="grid grid-cols-3 gap-2">
              {(["private", "allowlist", "public"] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => setAccessMode(m)}
                  className={`min-h-11 rounded-lg border text-sm font-medium cursor-pointer ${
                    accessMode === m
                      ? "border-emerald-500 bg-emerald-500/15 text-emerald-200"
                      : "border-zinc-800 bg-zinc-950 text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  {ACCESS_LABEL[m]}
                </button>
              ))}
            </div>

            {accessMode === "allowlist" && (
              <div className="space-y-2">
                <div className="flex gap-2">
                  <input
                    type="email"
                    value={emailInput}
                    onChange={(e) => setEmailInput(e.target.value)}
                    placeholder="friend@example.com"
                    className="flex-1 min-h-11 rounded-lg bg-zinc-950 border border-zinc-800 px-3 text-sm text-white"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      const clean = emailInput.trim().toLowerCase();
                      if (clean && !emails.includes(clean)) setEmails([...emails, clean]);
                      setEmailInput("");
                    }}
                    className="min-h-11 px-4 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-sm text-white cursor-pointer"
                  >
                    Add
                  </button>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {emails.map((email) => (
                    <span
                      key={email}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-zinc-950 border border-zinc-800 text-xs text-zinc-200"
                    >
                      {email}
                      <button
                        type="button"
                        onClick={() => setEmails(emails.filter((e) => e !== email))}
                        className="min-h-11 min-w-11 text-zinc-400 hover:text-rose-400 cursor-pointer"
                      >
                        ×
                      </button>
                    </span>
                  ))}
                </div>
              </div>
            )}

            {app.publicPaths && app.publicPaths.length > 0 && (
              <div className="text-xs text-zinc-400 space-y-1">
                <div className="font-medium text-zinc-300">Public bypass paths (from app.yaml)</div>
                <div className="flex flex-wrap gap-1">
                  {app.publicPaths.map((p) => (
                    <span
                      key={p}
                      className="font-mono px-2 py-0.5 rounded bg-zinc-950 border border-zinc-800 text-zinc-300"
                    >
                      {p}
                    </span>
                  ))}
                </div>
              </div>
            )}

            <button
              type="button"
              disabled={busy !== null}
              onClick={() =>
                void runAction("access", async () => {
                  if (
                    accessMode !== "private" &&
                    !window.confirm(
                      accessMode === "public"
                        ? "Allow anyone to open this app?"
                        : "Allow the listed people to open this app?",
                    )
                  )
                    return;
                  await api.setAccess(app.slug, accessMode, emails);
                  props.notify("ok", `Access updated to ${ACCESS_LABEL[accessMode]}`);
                })
              }
              className="min-h-11 px-4 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-zinc-950 font-semibold text-sm cursor-pointer"
            >
              Save Access Policy
            </button>
          </div>

          <div className="rounded-2xl border border-zinc-800 bg-zinc-900/50 p-5 space-y-4">
            <div>
              <h2 className="font-semibold text-white">Encrypted Secrets</h2>
              <p className="text-xs text-zinc-400 mt-0.5">
                AES-256-GCM at rest. Write-only — plaintext values are never returned.
              </p>
            </div>

            {app.missingEnv && app.missingEnv.length > 0 && (
              <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200 flex flex-wrap items-center gap-1.5">
                <span>Missing required env:</span>
                {app.missingEnv.map((key) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setEnvKey(key)}
                    className="px-2 py-0.5 rounded-md border border-amber-500/40 bg-amber-500/15 hover:bg-amber-500/25 font-mono text-amber-200 cursor-pointer"
                  >
                    {key}
                  </button>
                ))}
              </div>
            )}

            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (!envKey.trim()) return;
                void runAction("env", async () => {
                  await api.setEnv(app.slug, { [envKey.trim()]: envVal }, []);
                  setEnvKey("");
                  setEnvVal("");
                  props.notify("ok", `Saved secret ${envKey.trim()}`);
                });
              }}
              className="flex flex-col sm:flex-row gap-2"
            >
              <input
                required
                value={envKey}
                onChange={(e) => setEnvKey(e.target.value)}
                placeholder="KEY_NAME"
                className="sm:w-44 min-h-11 rounded-lg bg-zinc-950 border border-zinc-800 px-3 text-sm font-mono text-white"
              />
              <input
                required
                type="password"
                value={envVal}
                onChange={(e) => setEnvVal(e.target.value)}
                placeholder="secret value"
                className="flex-1 min-h-11 rounded-lg bg-zinc-950 border border-zinc-800 px-3 text-sm text-white"
              />
              <button
                type="submit"
                className="min-h-11 px-4 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-sm font-medium text-white cursor-pointer"
              >
                Set
              </button>
            </form>

            <div className="space-y-1.5">
              {app.envKeys.length === 0 ? (
                <div className="text-xs text-zinc-500">No secrets stored for this app.</div>
              ) : (
                app.envKeys.map((k) => (
                  <div
                    key={k}
                    className="flex items-center justify-between rounded-lg bg-zinc-950 border border-zinc-800 px-3 py-2 text-xs font-mono"
                  >
                    <span className="text-zinc-200">{k}</span>
                    <button
                      type="button"
                      onClick={() =>
                        void runAction("unset", async () => {
                          await api.setEnv(app.slug, {}, [k]);
                          props.notify("ok", `Removed ${k}`);
                        })
                      }
                      className="text-rose-400 hover:text-rose-300 cursor-pointer"
                    >
                      Remove
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>

          <div className="lg:col-span-2 flex justify-end">
            <button
              type="button"
              onClick={() => {
                if (!window.confirm(`Delete "${app.slug}" and stop its container?`)) return;
                void runAction("delete", async () => {
                  await api.deleteApp(app.slug);
                  props.notify("ok", `Deleted ${app.slug}`);
                  props.onBack();
                });
              }}
              className="min-h-11 px-4 rounded-lg border border-rose-500/40 bg-rose-500/10 hover:bg-rose-500/20 text-sm text-rose-300 cursor-pointer"
            >
              Delete App
            </button>
          </div>
        </div>
      )}

      {props.tab === "pentest" && (
        <div className="space-y-4">
          <div className="rounded-2xl border border-zinc-800 bg-zinc-900/50 p-5 flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="font-semibold text-white">Isolated Kali + LLM Pentest</h2>
              <p className="text-xs text-zinc-400 mt-0.5">
                Runs deterministic header + offline nuclei baseline and optional LLM probing on a
                zero-egress internal Docker network.
              </p>
            </div>
            <button
              type="button"
              disabled={busy !== null}
              onClick={() =>
                void runAction("pentest", async () => {
                  const { scan } = await api.pentest(app.slug);
                  if (scan.status === "failed") throw new Error("Scan failed. Check scan history.");
                  props.notify("ok", `Pentest complete for ${app.slug}`);
                })
              }
              className="min-h-11 px-4 rounded-lg bg-emerald-500 hover:bg-emerald-400 disabled:opacity-50 text-zinc-950 font-semibold text-sm cursor-pointer"
            >
              {busy === "pentest" ? "Scanning…" : "Run Pentest"}
            </button>
          </div>

          {scans.length === 0 ? (
            <div className="rounded-2xl border border-zinc-800 bg-zinc-900/30 p-8 text-center text-sm text-zinc-400">
              No pentest scans yet. Run a deterministic baseline scan anytime or add an
              OpenAI-compatible LLM in Settings for deeper probing.
            </div>
          ) : (
            scans.map((scan) => (
              <div
                key={scan.id}
                className="rounded-2xl border border-zinc-800 bg-zinc-900/50 p-5 space-y-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-xs text-zinc-400">{scan.id}</span>
                    <span className="font-medium text-white">{scan.model}</span>
                  </div>
                  <span className="text-xs px-2.5 py-0.5 rounded-full bg-zinc-950 border border-zinc-800 text-zinc-300">
                    {scan.status} · {scan.findings.length} findings
                  </span>
                </div>

                {scan.findings.map((f, idx) => (
                  <div
                    key={`${scan.id}-${f.severity}-${f.title}`}
                    className="rounded-xl bg-zinc-950 border border-zinc-800 p-4 space-y-2 text-sm"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="font-medium text-white">
                        <span className="uppercase text-xs mr-2 px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300">
                          {f.severity}
                        </span>
                        {f.title}
                      </div>
                      {f.issueUrl ? (
                        <a
                          href={f.issueUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="text-xs text-emerald-400 hover:underline"
                        >
                          Issue Opened ↗
                        </a>
                      ) : (
                        <div className="flex gap-2">
                          <button
                            type="button"
                            onClick={() =>
                              void runAction("finding-issue", async () => {
                                await api.scanFindingIssue(app.slug, scan.id, idx, false);
                                props.notify("ok", "Opened security issue");
                              })
                            }
                            className="min-h-9 px-3 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-xs text-zinc-200 cursor-pointer"
                          >
                            Open Issue
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              void runAction("finding-build", async () => {
                                await api.scanFindingIssue(app.slug, scan.id, idx, true);
                                props.notify("ok", "Opened security issue with build label");
                              })
                            }
                            className="min-h-9 px-3 rounded-lg bg-emerald-500/20 border border-emerald-500/40 text-xs text-emerald-300 cursor-pointer"
                          >
                            Auto-Fix Issue
                          </button>
                        </div>
                      )}
                    </div>
                    {f.summary && <p className="text-xs text-zinc-300">{f.summary}</p>}
                    {f.repro && (
                      <pre className="text-xs font-mono bg-zinc-900 rounded-lg p-2.5 overflow-x-auto text-zinc-300">
                        {f.repro}
                      </pre>
                    )}
                    {f.fix && <p className="text-xs text-emerald-300/90">Fix: {f.fix}</p>}
                  </div>
                ))}
              </div>
            ))
          )}
        </div>
      )}

      {props.tab === "logs" && (
        <div className="rounded-2xl border border-zinc-800 bg-zinc-900/50 p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="font-semibold text-white text-sm">Container Logs</h2>
            <button
              type="button"
              onClick={() => void loadLogs()}
              className="min-h-10 px-3 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-xs text-zinc-200 cursor-pointer"
            >
              Refresh
            </button>
          </div>
          <pre className="rounded-xl bg-zinc-950 border border-zinc-800 p-4 text-xs font-mono text-zinc-300 overflow-x-auto max-h-[60vh] whitespace-pre-wrap">
            {logs || "No logs available."}
          </pre>
        </div>
      )}
    </div>
  );
}
