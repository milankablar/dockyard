import type { DeployGate } from "@dockyard/core";
import { Database, Gamepad2, GitFork, Globe, Plus, Sparkles, Terminal, Wrench } from "lucide-react";
import { useState } from "react";
import { ApiError, api } from "../lib/api.ts";
import { slugifyAppName } from "../lib/format.ts";
import { Badge, Button, CopyButton, Input, Modal, Select } from "./Ui.tsx";

export function AddAppModal({
  open,
  defaultDeployGate,
  initialTab = "starter",
  onClose,
  onCreated,
}: {
  open: boolean;
  defaultDeployGate: DeployGate;
  initialTab?: "starter" | "existing";
  onClose: () => void;
  onCreated: (slug: string, source: "starter" | "existing") => void;
}) {
  const [source, setSource] = useState<"starter" | "existing">(initialTab);

  // Starter fields
  const [slug, setSlug] = useState("");
  const [templateId, setTemplateId] = useState<"web" | "app">("web");
  const [archetype, setArchetype] = useState<"game" | "tool" | "website">("tool");
  const [db, setDb] = useState<"none" | "sqlite">("none");
  const [visibility, setVisibility] = useState<"private" | "gated">("private");
  const [deployNow, setDeployNow] = useState(true);

  // Existing repo fields
  const [repoInput, setRepoInput] = useState("");
  const [customSlug, setCustomSlug] = useState("");
  const [defaultBranch, setDefaultBranch] = useState("main");

  // Shared
  const [deployGate, setDeployGate] = useState<DeployGate>(defaultDeployGate);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [createdSlug, setCreatedSlug] = useState<string | null>(null);

  const resetAndClose = () => {
    setSlug("");
    setRepoInput("");
    setCustomSlug("");
    setError(null);
    setCreatedSlug(null);
    onClose();
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (source === "starter") {
      const cleanSlug = slugifyAppName(slug);
      if (!cleanSlug) {
        setError("Enter a valid lowercase app slug (letters, numbers, hyphens).");
        return;
      }
      setBusy(true);
      try {
        await api.createApp({
          source: "starter",
          slug: cleanSlug,
          templateId,
          archetype,
          db,
          visibility,
          deployGate,
          deployNow,
        });
        setCreatedSlug(cleanSlug);
        onCreated(cleanSlug, "starter");
      } catch (err) {
        setError(err instanceof ApiError ? err.message : "Failed to create app.");
      } finally {
        setBusy(false);
      }
      return;
    }

    const trimmed = repoInput
      .trim()
      .replace(/^https?:\/\/github\.com\//i, "")
      .replace(/\.git$/i, "");
    const parts = trimmed.split("/").filter(Boolean);
    const repoOwner = parts[0];
    const repoName = parts[1];
    if (!repoOwner || !repoName) {
      setError('Enter a GitHub repository in "owner/repo" format.');
      return;
    }
    const cleanSlug = slugifyAppName(customSlug || repoName);
    if (!cleanSlug) {
      setError("Enter a valid app slug.");
      return;
    }
    setBusy(true);
    try {
      await api.createApp({
        source: "existing",
        slug: cleanSlug,
        repoOwner,
        repoName,
        defaultBranch: defaultBranch.trim() || "main",
        deployGate,
      });
      onCreated(cleanSlug, "existing");
      resetAndClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to connect repository.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      title={createdSlug ? `App "${createdSlug}" Created` : "Add App"}
      subtitle={
        createdSlug
          ? "Ready to edit locally or manage directly in Dockyard HQ."
          : "Starts private by default with zero exposed secrets and automatic HTTPS."
      }
      onClose={resetAndClose}
    >
      {createdSlug ? (
        <div className="space-y-4">
          <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-3.5 text-sm text-emerald-200">
            <strong>{createdSlug}</strong> is registered in Dockyard HQ
            {deployNow ? " and initial deploy completed." : "."}
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs text-slate-400">
              <span className="flex items-center gap-1.5">
                <Terminal className="h-3.5 w-3.5" /> Check status or deploy from CLI
              </span>
              <CopyButton text={`dockyard status ${createdSlug}`} label="Copy Command" />
            </div>
            <pre className="overflow-x-auto rounded-lg border border-slate-800 bg-[#090d16] p-3 font-mono text-xs text-sky-300">
              {`dockyard status ${createdSlug}`}
            </pre>
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <Button variant="primary" onClick={resetAndClose} data-testid="add-app-done">
              Done
            </Button>
          </div>
        </div>
      ) : (
        <form onSubmit={handleSubmit} className="space-y-4">
          {/* 2-Tab Toggle */}
          <div className="grid grid-cols-2 gap-1.5 rounded-lg border border-slate-800 bg-[#090d16] p-1">
            <button
              type="button"
              data-testid="add-tab-starter"
              onClick={() => {
                setSource("starter");
                setError(null);
              }}
              className={`flex items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                source === "starter"
                  ? "bg-slate-800 text-white"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              <Sparkles className="h-3.5 w-3.5" />
              <span>New from Starter</span>
            </button>
            <button
              type="button"
              data-testid="add-tab-existing"
              onClick={() => {
                setSource("existing");
                setError(null);
              }}
              className={`flex items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                source === "existing"
                  ? "bg-slate-800 text-white"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              <GitFork className="h-3.5 w-3.5" />
              <span>Connect Existing Repo</span>
            </button>
          </div>

          {error && (
            <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
              {error}
            </div>
          )}

          {source === "starter" ? (
            <>
              <div>
                <label
                  htmlFor="new-app-slug"
                  className="mb-1 block text-xs font-medium text-slate-300"
                >
                  App Name / Slug
                </label>
                <Input
                  id="new-app-slug"
                  data-testid="new-app-slug-input"
                  placeholder="e.g. pixel-arcade"
                  value={slug}
                  onChange={(e) => setSlug(e.target.value)}
                  required
                />
                {slug && (
                  <p className="mt-1 font-mono text-[11px] text-slate-500">
                    Subdomain: {slugifyAppName(slug) || "..."}
                  </p>
                )}
              </div>

              <div>
                <div className="mb-1.5 text-xs font-medium text-slate-300">Starter Archetype</div>
                <div className="grid grid-cols-3 gap-2">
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
                      onClick={() => setArchetype(id)}
                      className={`flex flex-col items-center gap-1.5 rounded-lg border p-3 text-xs font-medium transition-colors ${
                        archetype === id
                          ? "border-sky-500/60 bg-sky-500/10 text-sky-200"
                          : "border-slate-800 bg-[#090d16] text-slate-400 hover:border-slate-700"
                      }`}
                    >
                      <Icon className="h-4 w-4" />
                      <span>{label}</span>
                    </button>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label
                    htmlFor="new-app-template"
                    className="mb-1 block text-xs font-medium text-slate-300"
                  >
                    Runtime Template
                  </label>
                  <Select
                    id="new-app-template"
                    value={templateId}
                    onChange={(e) => {
                      const next = e.target.value as "web" | "app";
                      setTemplateId(next);
                      if (next === "app") {
                        setDb("sqlite");
                      }
                    }}
                  >
                    <option value="web">web (Stateless HTTP)</option>
                    <option value="app">app (Fullstack + DB)</option>
                  </Select>
                </div>

                <div>
                  <label
                    htmlFor="new-app-db"
                    className="mb-1 block text-xs font-medium text-slate-300"
                  >
                    Database
                  </label>
                  <Select
                    id="new-app-db"
                    value={db}
                    onChange={(e) => setDb(e.target.value as "none" | "sqlite")}
                  >
                    <option value="none">None (Stateless)</option>
                    <option value="sqlite">SQLite (Backups)</option>
                  </Select>
                </div>
              </div>

              <div>
                <label
                  htmlFor="new-app-visibility"
                  className="mb-1 block text-xs font-medium text-slate-300"
                >
                  Initial Visibility
                </label>
                <Select
                  id="new-app-visibility"
                  value={visibility}
                  onChange={(e) => setVisibility(e.target.value as "private" | "gated")}
                >
                  <option value="private">Private (Owner only)</option>
                  <option value="gated">People (Shared groups)</option>
                </Select>
              </div>
            </>
          ) : (
            <>
              <div>
                <label
                  htmlFor="import-repo"
                  className="mb-1 block text-xs font-medium text-slate-300"
                >
                  GitHub Repository (owner/repo)
                </label>
                <Input
                  id="import-repo"
                  data-testid="existing-repo-input"
                  placeholder="e.g. milankablar/my-game"
                  value={repoInput}
                  onChange={(e) => setRepoInput(e.target.value)}
                  required
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label
                    htmlFor="import-slug"
                    className="mb-1 block text-xs font-medium text-slate-300"
                  >
                    App Slug (optional)
                  </label>
                  <Input
                    id="import-slug"
                    placeholder="Auto from repo name"
                    value={customSlug}
                    onChange={(e) => setCustomSlug(e.target.value)}
                  />
                </div>
                <div>
                  <label
                    htmlFor="import-branch"
                    className="mb-1 block text-xs font-medium text-slate-300"
                  >
                    Default Branch
                  </label>
                  <Input
                    id="import-branch"
                    value={defaultBranch}
                    onChange={(e) => setDefaultBranch(e.target.value)}
                  />
                </div>
              </div>

              <div className="flex items-center gap-2 text-xs text-slate-400">
                <Badge tone="emerald">Fail-Closed</Badge>
                <span>Always imported as Private until exposure is approved.</span>
              </div>
            </>
          )}

          {/* Deploy Gate Selector */}
          <div>
            <div className="mb-1.5 text-xs font-medium text-slate-300">Deploy Gate</div>
            <div className="grid grid-cols-2 gap-2">
              {(
                [
                  {
                    id: "fast",
                    label: "Fast",
                    desc: "1-click deploy & quick draft previews",
                  },
                  {
                    id: "proper",
                    label: "Proper",
                    desc: "Require PR previews + green CI checks",
                  },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  data-testid={`deploy-gate-${opt.id}`}
                  onClick={() => setDeployGate(opt.id)}
                  className={`rounded-lg border p-2.5 text-left transition-colors ${
                    deployGate === opt.id
                      ? "border-sky-500/60 bg-sky-500/10 text-white"
                      : "border-slate-800 bg-[#090d16] text-slate-400 hover:border-slate-700"
                  }`}
                >
                  <div className="text-xs font-semibold">{opt.label}</div>
                  <div className="mt-0.5 text-[11px] text-slate-400">{opt.desc}</div>
                </button>
              ))}
            </div>
          </div>

          {source === "starter" && (
            <label className="flex items-center gap-2 rounded-lg border border-slate-800 bg-[#090d16] px-3 py-2.5 text-xs text-slate-300">
              <input
                type="checkbox"
                checked={deployNow}
                onChange={(e) => setDeployNow(e.target.checked)}
                className="h-4 w-4 rounded border-slate-600 bg-slate-900 accent-sky-500"
              />
              <Database className="h-3.5 w-3.5 text-slate-400" />
              <span>Build &amp; deploy starter container immediately</span>
            </label>
          )}

          <div className="flex justify-end gap-2 pt-2">
            <Button variant="ghost" onClick={resetAndClose}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={busy} data-testid="add-app-submit">
              {source === "starter" ? (
                <Plus className="h-4 w-4" />
              ) : (
                <GitFork className="h-4 w-4" />
              )}
              <span>
                {busy
                  ? source === "starter"
                    ? "Creating..."
                    : "Connecting..."
                  : source === "starter"
                    ? "Create App"
                    : "Connect Repo"}
              </span>
            </Button>
          </div>
        </form>
      )}
    </Modal>
  );
}
