import type { WorkflowMode } from "@dockyard/core";
import { Database, Gamepad2, GitFork, Globe, Plus, Terminal, Wrench } from "lucide-react";
import { useState } from "react";
import { ApiError, api } from "../lib/api.ts";
import { slugifyAppName } from "../lib/format.ts";
import { Badge, Button, CopyButton, Input, Modal, Select } from "./Ui.tsx";

export function NewAppModal({
  open,
  defaultWorkflowMode,
  onClose,
  onCreated,
}: {
  open: boolean;
  defaultWorkflowMode: WorkflowMode;
  onClose: () => void;
  onCreated: (slug: string) => void;
}) {
  const [slug, setSlug] = useState("");
  const [templateId, setTemplateId] = useState<"web" | "app">("web");
  const [archetype, setArchetype] = useState<"game" | "tool" | "website">("tool");
  const [db, setDb] = useState<"none" | "sqlite">("none");
  const [visibility, setVisibility] = useState<"private" | "gated">("private");
  const [workflowMode, setWorkflowMode] = useState<WorkflowMode>(defaultWorkflowMode);
  const [deployNow, setDeployNow] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [createdSlug, setCreatedSlug] = useState<string | null>(null);

  const resetAndClose = () => {
    setSlug("");
    setError(null);
    setCreatedSlug(null);
    onClose();
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanSlug = slugifyAppName(slug);
    if (!cleanSlug) {
      setError("Enter a valid lowercase app slug (letters, numbers, hyphens).");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.createApp({
        slug: cleanSlug,
        templateId,
        archetype,
        db,
        visibility,
        workflowMode,
        deployNow,
      });
      setCreatedSlug(cleanSlug);
      onCreated(cleanSlug);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to create app.");
    } finally {
      setBusy(false);
    }
  };

  const cliCommand = createdSlug ? `dockyard clone ${createdSlug}` : "";

  return (
    <Modal
      open={open}
      title={createdSlug ? `App "${createdSlug}" Created` : "Create New App"}
      subtitle={
        createdSlug
          ? "Ready to edit locally with your favorite coding agent or editor."
          : "Starts private by default with zero exposed secrets and automatic HTTPS."
      }
      onClose={resetAndClose}
    >
      {createdSlug ? (
        <div className="space-y-4">
          <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-3.5 text-sm text-emerald-200">
            <strong>{createdSlug}</strong> is registered in Dockyard HQ
            {deployNow ? " and initial deploy was queued." : "."}
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs text-slate-400">
              <span className="flex items-center gap-1.5">
                <Terminal className="h-3.5 w-3.5" /> Clone &amp; start building locally
              </span>
              <CopyButton text={cliCommand} label="Copy Command" />
            </div>
            <pre className="overflow-x-auto rounded-lg border border-slate-800 bg-[#090d16] p-3 font-mono text-xs text-sky-300">
              {cliCommand}
            </pre>
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <Button variant="primary" onClick={resetAndClose}>
              Done
            </Button>
          </div>
        </div>
      ) : (
        <form onSubmit={handleSubmit} className="space-y-4">
          {error && (
            <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
              {error}
            </div>
          )}

          <div>
            <label htmlFor="new-app-slug" className="mb-1 block text-xs font-medium text-slate-300">
              App Name / Slug
            </label>
            <Input
              id="new-app-slug"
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
              <label htmlFor="new-app-db" className="mb-1 block text-xs font-medium text-slate-300">
                Database
              </label>
              <Select
                id="new-app-db"
                value={db}
                onChange={(e) => setDb(e.target.value as "none" | "sqlite")}
              >
                <option value="none">None (Stateless)</option>
                <option value="sqlite">SQLite (Time Machine)</option>
              </Select>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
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
                <option value="gated">Gated (Address Book)</option>
              </Select>
            </div>

            <div>
              <label
                htmlFor="new-app-workflow"
                className="mb-1 block text-xs font-medium text-slate-300"
              >
                Workflow Mode
              </label>
              <Select
                id="new-app-workflow"
                value={workflowMode}
                onChange={(e) => setWorkflowMode(e.target.value as WorkflowMode)}
              >
                <option value="maker">Maker Mode (Preview + Publish)</option>
                <option value="pro">Pro Mode (PRs + Protected Main)</option>
              </Select>
            </div>
          </div>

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

          <div className="flex justify-end gap-2 pt-2">
            <Button variant="ghost" onClick={resetAndClose}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={busy}>
              <Plus className="h-4 w-4" />
              <span>{busy ? "Creating..." : "Create App"}</span>
            </Button>
          </div>
        </form>
      )}
    </Modal>
  );
}

export function ImportAppModal({
  open,
  defaultWorkflowMode,
  onClose,
  onImported,
}: {
  open: boolean;
  defaultWorkflowMode: WorkflowMode;
  onClose: () => void;
  onImported: (slug: string) => void;
}) {
  const [repoInput, setRepoInput] = useState("");
  const [customSlug, setCustomSlug] = useState("");
  const [defaultBranch, setDefaultBranch] = useState("main");
  const [workflowMode, setWorkflowMode] = useState<WorkflowMode>(defaultWorkflowMode);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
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
    const slug = slugifyAppName(customSlug || repoName);
    if (!slug) {
      setError("Enter a valid app slug.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.importApp({
        slug,
        repoOwner,
        repoName,
        defaultBranch: defaultBranch.trim() || "main",
        workflowMode,
      });
      setRepoInput("");
      setCustomSlug("");
      onImported(slug);
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to import repository.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      title="Import or Remix Repository"
      subtitle="Connect an existing GitHub repository. Imported apps start private until you approve any public exposure."
      onClose={onClose}
    >
      <form onSubmit={handleSubmit} className="space-y-4">
        {error && (
          <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
            {error}
          </div>
        )}

        <div>
          <label htmlFor="import-repo" className="mb-1 block text-xs font-medium text-slate-300">
            GitHub Repository (owner/repo)
          </label>
          <Input
            id="import-repo"
            placeholder="e.g. milankablar/my-game"
            value={repoInput}
            onChange={(e) => setRepoInput(e.target.value)}
            required
          />
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <label htmlFor="import-slug" className="mb-1 block text-xs font-medium text-slate-300">
              Custom App Slug (optional)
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

        <div>
          <label
            htmlFor="import-workflow"
            className="mb-1 block text-xs font-medium text-slate-300"
          >
            Workflow Mode
          </label>
          <Select
            id="import-workflow"
            value={workflowMode}
            onChange={(e) => setWorkflowMode(e.target.value as WorkflowMode)}
          >
            <option value="maker">Maker Mode</option>
            <option value="pro">Pro Mode</option>
          </Select>
        </div>

        <div className="flex items-center gap-2 text-xs text-slate-400">
          <Badge tone="emerald">Fail-Closed Import</Badge>
          <span>Always imported as Private until exposure is approved.</span>
        </div>

        <div className="flex justify-end gap-2 pt-2">
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" disabled={busy}>
            <GitFork className="h-4 w-4" />
            <span>{busy ? "Importing..." : "Import App"}</span>
          </Button>
        </div>
      </form>
    </Modal>
  );
}
