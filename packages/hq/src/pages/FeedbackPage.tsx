import {
  Bot,
  Code2,
  ExternalLink,
  Globe,
  Image as ImageIcon,
  Inbox,
  MessageSquare,
  Plus,
  Send,
  Upload,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import {
  Badge,
  Button,
  EmptyState,
  Input,
  Modal,
  Panel,
  Select,
  Textarea,
} from "../components/Ui.tsx";
import { ApiError, type AppSummary, api, type FeedbackItem } from "../lib/api.ts";
import { formatRelativeTime } from "../lib/format.ts";
import { Link } from "../lib/router.tsx";

const STATUS_FILTERS = [
  { id: "all", label: "All" },
  { id: "open", label: "Open" },
  { id: "in_progress", label: "In Progress" },
  { id: "done", label: "Done" },
  { id: "dismissed", label: "Dismissed" },
] as const;

export function FeedbackPage() {
  const [items, setItems] = useState<FeedbackItem[]>([]);
  const [agentIssueLabel, setAgentIssueLabel] = useState<string>("agent");
  const [apps, setApps] = useState<AppSummary[]>([]);
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Lightbox & context viewer
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);
  const [expandedContextId, setExpandedContextId] = useState<string | null>(null);
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({});

  // New Feedback Modal
  const [showNewModal, setShowNewModal] = useState(false);
  const [newAppSlug, setNewAppSlug] = useState("");
  const [newKind, setNewKind] = useState("feedback");
  const [newTitle, setNewTitle] = useState("");
  const [newBody, setNewBody] = useState("");
  const [newPageUrl, setNewPageUrl] = useState("");
  const [newSendToAgent, setNewSendToAgent] = useState(false);
  const [newScreenshotDataUrl, setNewScreenshotDataUrl] = useState<string | undefined>(undefined);
  const [newScreenshotName, setNewScreenshotName] = useState<string | null>(null);

  const loadData = useCallback(async () => {
    setError(null);
    try {
      const [fbRes, appsRes] = await Promise.all([
        api.listFeedback({ status: statusFilter }),
        api.listApps().catch(() => ({ fetchedAt: "", apps: [] })),
      ]);
      setItems(fbRes.items);
      if (fbRes.agentIssueLabel) {
        setAgentIssueLabel(fbRes.agentIssueLabel);
      }
      setApps(appsRes.apps);
      if (!newAppSlug && appsRes.apps[0]) {
        setNewAppSlug(appsRes.apps[0].slug);
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to load feedback inbox.");
    } finally {
      setLoading(false);
    }
  }, [statusFilter, newAppSlug]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) {
      setNewScreenshotDataUrl(undefined);
      setNewScreenshotName(null);
      return;
    }
    setNewScreenshotName(file.name);
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        setNewScreenshotDataUrl(reader.result);
      }
    };
    reader.readAsDataURL(file);
  };

  const handleCreateFeedback = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newAppSlug) {
      setError("Select an app first.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.createFeedback({
        appSlug: newAppSlug,
        kind: newKind,
        title: newTitle.trim(),
        body: newBody.trim(),
        pageUrl: newPageUrl.trim() || undefined,
        screenshotDataUrl: newScreenshotDataUrl,
        createGitHubIssue: newSendToAgent,
        sendToAgent: newSendToAgent,
      });
      setNewTitle("");
      setNewBody("");
      setNewPageUrl("");
      setNewSendToAgent(false);
      setNewScreenshotDataUrl(undefined);
      setNewScreenshotName(null);
      setShowNewModal(false);
      setNotice(
        newSendToAgent
          ? `Feedback submitted and sent to agent (label: ${agentIssueLabel}).`
          : "Feedback submitted to inbox.",
      );
      await loadData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to submit feedback.");
    } finally {
      setBusy(false);
    }
  };

  const handleUpdateStatus = async (
    id: string,
    status: "open" | "in_progress" | "done" | "dismissed",
  ) => {
    setBusy(true);
    setError(null);
    try {
      await api.updateFeedback(id, { status });
      setNotice(`Feedback marked as ${status.replace("_", " ")}.`);
      await loadData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to update status.");
    } finally {
      setBusy(false);
    }
  };

  const handleSendToAgent = async (id: string) => {
    setBusy(true);
    setError(null);
    try {
      await api.updateFeedback(id, { sendToAgent: true });
      setNotice(`Sent to agent (label: ${agentIssueLabel}).`);
      await loadData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to send feedback to agent.");
    } finally {
      setBusy(false);
    }
  };

  const handleReply = async (id: string) => {
    const reply = replyDrafts[id]?.trim();
    if (!reply) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.updateFeedback(id, { reply });
      setReplyDrafts((prev) => ({ ...prev, [id]: "" }));
      setNotice("Reply posted.");
      await loadData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to send reply.");
    } finally {
      setBusy(false);
    }
  };

  const appBySlug = new Map(apps.map((a) => [a.slug, a]));

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-white">Feedback Inbox</h1>
          <p className="mt-0.5 text-xs text-slate-400">
            Unified triage for Dockyard HQ feedback and <span className="font-mono">ship</span>{" "}
            Chrome extension captures.
          </p>
        </div>
        <Button
          variant="primary"
          onClick={() => setShowNewModal(true)}
          data-testid="new-feedback-button"
        >
          <Plus className="h-4 w-4" />
          <span>New Feedback</span>
        </Button>
      </div>

      {/* Status Filter Pills */}
      <div className="flex flex-wrap gap-2">
        {STATUS_FILTERS.map((f) => {
          const active = statusFilter === f.id;
          return (
            <button
              key={f.id}
              type="button"
              data-testid={`feedback-filter-${f.id}`}
              onClick={() => setStatusFilter(f.id)}
              className={`cursor-pointer rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors ${
                active
                  ? "border-sky-500/60 bg-sky-500/15 text-sky-200"
                  : "border-slate-800 bg-[#0f1623] text-slate-400 hover:border-slate-700 hover:text-slate-200"
              }`}
            >
              {f.label}
            </button>
          );
        })}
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

      {loading ? (
        <Panel className="h-44 animate-pulse p-6" />
      ) : items.length === 0 ? (
        <EmptyState
          icon={<Inbox className="h-5 w-5 text-sky-400" />}
          title="Inbox is clear"
          description="Submit feedback directly here or capture annotated screenshots via the ship Chrome extension."
          action={
            <Button variant="primary" onClick={() => setShowNewModal(true)}>
              <Plus className="h-4 w-4" />
              <span>Submit Feedback</span>
            </Button>
          }
        />
      ) : (
        <div className="space-y-4">
          {items.map((item) => {
            const matchedApp = item.appSlug ? appBySlug.get(item.appSlug) : null;
            const replies = item.metadata?.replies ?? [];
            const contextObj = item.metadata?.context ?? null;
            const statusTone =
              item.status === "open"
                ? "sky"
                : item.status === "in_progress"
                  ? "amber"
                  : item.status === "done" || item.status === "resolved"
                    ? "emerald"
                    : "neutral";

            return (
              <Panel key={item.id} className="p-5" data-testid={`feedback-item-${item.id}`}>
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge tone={statusTone}>{item.status.replace("_", " ")}</Badge>
                      {item.kind === "public" ? (
                        <Badge tone="indigo">
                          <Globe className="h-3 w-3" />
                          <span>public</span>
                        </Badge>
                      ) : (
                        <Badge tone="neutral">{item.kind}</Badge>
                      )}
                      {item.appSlug && (
                        <Link
                          to={`/apps/${item.appSlug}`}
                          className="font-mono text-xs text-sky-300 hover:underline"
                        >
                          {item.appSlug}
                        </Link>
                      )}
                      {item.githubIssueNumber && matchedApp && (
                        <a
                          href={`https://github.com/${matchedApp.repoOwner}/${matchedApp.repoName}/issues/${item.githubIssueNumber}`}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 font-mono text-xs text-slate-300 hover:text-sky-300"
                        >
                          <span>Issue #{item.githubIssueNumber}</span>
                          <ExternalLink className="h-3 w-3" />
                        </a>
                      )}
                    </div>
                    <h2 className="text-base font-semibold text-white">{item.title}</h2>
                    <div className="text-xs text-slate-500">
                      {item.authorEmail ?? "anonymous"} · {formatRelativeTime(item.createdAt)}
                      {item.pageUrl && (
                        <>
                          {" "}
                          · <span className="font-mono text-slate-400">{item.pageUrl}</span>
                        </>
                      )}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    {item.status === "open" && !item.githubIssueNumber && (
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={busy}
                        title={`Open GitHub Issue labeled "${agentIssueLabel}"`}
                        data-testid={`feedback-send-to-agent-${item.id}`}
                        onClick={() => void handleSendToAgent(item.id)}
                      >
                        <Bot className="h-3.5 w-3.5 text-sky-400" />
                        <span>Send to Agent</span>
                      </Button>
                    )}
                    <Select
                      aria-label={`Status for ${item.title}`}
                      data-testid={`feedback-status-${item.id}`}
                      value={item.status}
                      disabled={busy}
                      onChange={(e) =>
                        handleUpdateStatus(
                          item.id,
                          e.target.value as "open" | "in_progress" | "done" | "dismissed",
                        )
                      }
                      className="w-36 py-1 text-xs"
                    >
                      <option value="open">Open</option>
                      <option value="in_progress">In Progress</option>
                      <option value="done">Done</option>
                      <option value="dismissed">Dismissed</option>
                    </Select>
                  </div>
                </div>

                <p className="mt-3 whitespace-pre-wrap text-sm text-slate-200">{item.body}</p>

                {/* Screenshot Thumbnail */}
                {item.screenshotUrl && (
                  <div className="mt-3">
                    <button
                      type="button"
                      onClick={() => setLightboxUrl(item.screenshotUrl)}
                      className="group relative inline-flex overflow-hidden rounded-lg border border-slate-700 bg-[#090d16]"
                    >
                      <img
                        src={item.screenshotUrl}
                        alt={`Screenshot for ${item.title}`}
                        className="h-28 w-auto object-cover transition-opacity group-hover:opacity-85"
                      />
                      <span className="absolute right-2 bottom-2 inline-flex items-center gap-1 rounded bg-slate-950/80 px-2 py-0.5 text-[10px] text-slate-200">
                        <ImageIcon className="h-3 w-3" /> Preview
                      </span>
                    </button>
                  </div>
                )}

                {/* DOM / Console / Network Context Viewer */}
                {contextObj && (
                  <div className="mt-3">
                    <button
                      type="button"
                      onClick={() =>
                        setExpandedContextId((cur) => (cur === item.id ? null : item.id))
                      }
                      className="inline-flex items-center gap-1.5 text-xs text-sky-400 hover:text-sky-300"
                    >
                      <Code2 className="h-3.5 w-3.5" />
                      <span>
                        {expandedContextId === item.id
                          ? "Hide DOM / Console / Network Context"
                          : "Inspect DOM / Console / Network Context"}
                      </span>
                    </button>
                    {expandedContextId === item.id && (
                      <pre className="mt-2 max-h-56 overflow-auto rounded-lg border border-slate-800 bg-slate-950 p-3 font-mono text-[11px] text-slate-300">
                        {JSON.stringify(contextObj, null, 2)}
                      </pre>
                    )}
                  </div>
                )}

                {/* Replies & Reply Box */}
                <div className="mt-4 space-y-2 border-t border-slate-800/80 pt-3">
                  {replies.length > 0 && (
                    <div className="space-y-1.5">
                      {replies.map((r) => (
                        <div
                          key={`${r.createdAt}-${r.author}-${r.body.slice(0, 24)}`}
                          className="rounded-lg border border-slate-800 bg-[#090d16] px-3 py-2 text-xs"
                        >
                          <div className="flex items-center justify-between text-[11px] text-slate-500">
                            <span className="font-mono text-slate-300">{r.author}</span>
                            <span>{formatRelativeTime(r.createdAt)}</span>
                          </div>
                          <p className="mt-1 text-slate-200">{r.body}</p>
                        </div>
                      ))}
                    </div>
                  )}

                  <div className="flex gap-2">
                    <Input
                      placeholder="Write a reply or triage note..."
                      value={replyDrafts[item.id] ?? ""}
                      onChange={(e) =>
                        setReplyDrafts((prev) => ({ ...prev, [item.id]: e.target.value }))
                      }
                      className="py-1.5 text-xs"
                    />
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={busy || !replyDrafts[item.id]?.trim()}
                      onClick={() => handleReply(item.id)}
                    >
                      <Send className="h-3.5 w-3.5" />
                      <span>Reply</span>
                    </Button>
                  </div>
                </div>
              </Panel>
            );
          })}
        </div>
      )}

      {/* New Feedback Modal */}
      <Modal
        open={showNewModal}
        title="Submit New Feedback"
        subtitle="Log a bug, feature request, or annotated screenshot for any app."
        onClose={() => setShowNewModal(false)}
      >
        <form onSubmit={handleCreateFeedback} className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="fb-app-select" className="mb-1 block text-xs text-slate-300">
                App
              </label>
              <Select
                id="fb-app-select"
                data-testid="feedback-app-select"
                value={newAppSlug}
                onChange={(e) => setNewAppSlug(e.target.value)}
                required
              >
                {apps.map((a) => (
                  <option key={a.id} value={a.slug}>
                    {a.slug}
                  </option>
                ))}
              </Select>
            </div>
            <div>
              <label htmlFor="fb-kind-select" className="mb-1 block text-xs text-slate-300">
                Category
              </label>
              <Select
                id="fb-kind-select"
                value={newKind}
                onChange={(e) => setNewKind(e.target.value)}
              >
                <option value="feedback">Feedback</option>
                <option value="bug">Bug Report</option>
                <option value="feature">Feature Idea</option>
              </Select>
            </div>
          </div>

          <div>
            <label htmlFor="fb-title-input" className="mb-1 block text-xs text-slate-300">
              Title
            </label>
            <Input
              id="fb-title-input"
              data-testid="feedback-title-input"
              placeholder="e.g. Scoreboard button overlaps on mobile"
              value={newTitle}
              onChange={(e) => setNewTitle(e.target.value)}
              required
            />
          </div>

          <div>
            <label htmlFor="fb-body-input" className="mb-1 block text-xs text-slate-300">
              Details
            </label>
            <Textarea
              id="fb-body-input"
              data-testid="feedback-body-input"
              rows={4}
              placeholder="Describe what happened or what you want to improve..."
              value={newBody}
              onChange={(e) => setNewBody(e.target.value)}
              required
            />
          </div>

          <div>
            <label htmlFor="fb-page-url" className="mb-1 block text-xs text-slate-300">
              Page URL (optional)
            </label>
            <Input
              id="fb-page-url"
              placeholder="https://..."
              value={newPageUrl}
              onChange={(e) => setNewPageUrl(e.target.value)}
            />
          </div>

          <div>
            <div className="mb-1 block text-xs text-slate-300">
              Screenshot Attachment (PNG / JPEG / WebP, optional)
            </div>
            <label className="flex cursor-pointer items-center justify-center gap-2 rounded-lg border border-dashed border-slate-700 bg-[#090d16] px-4 py-3 text-xs text-slate-400 hover:border-sky-500/50 hover:text-slate-200">
              <Upload className="h-4 w-4" />
              <span>{newScreenshotName ?? "Choose screenshot file"}</span>
              <input
                type="file"
                accept="image/png,image/jpeg,image/webp"
                className="hidden"
                onChange={handleFileChange}
              />
            </label>
          </div>

          <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-slate-800 bg-[#090d16] px-3 py-2.5 text-xs text-slate-300">
            <input
              type="checkbox"
              data-testid="feedback-send-to-agent-checkbox"
              checked={newSendToAgent}
              onChange={(e) => setNewSendToAgent(e.target.checked)}
              className="h-4 w-4 rounded border-slate-600 accent-sky-500"
            />
            <span>
              Create GitHub Issue &amp; Send to Agent (
              <span className="font-mono text-sky-300">{agentIssueLabel}</span>)
            </span>
          </label>

          <div className="flex justify-end gap-2 pt-2">
            <Button variant="ghost" onClick={() => setShowNewModal(false)}>
              Cancel
            </Button>
            <Button
              type="submit"
              variant="primary"
              disabled={busy}
              data-testid="feedback-submit-button"
            >
              <MessageSquare className="h-4 w-4" />
              <span>{busy ? "Submitting..." : "Submit Feedback"}</span>
            </Button>
          </div>
        </form>
      </Modal>

      {/* Screenshot Lightbox */}
      <Modal
        open={lightboxUrl !== null}
        title="Screenshot Preview"
        onClose={() => setLightboxUrl(null)}
        maxWidth="max-w-4xl"
      >
        {lightboxUrl && (
          <img
            src={lightboxUrl}
            alt="Feedback screenshot full view"
            className="max-h-[75vh] w-full rounded-lg border border-slate-800 object-contain"
          />
        )}
      </Modal>
    </div>
  );
}
