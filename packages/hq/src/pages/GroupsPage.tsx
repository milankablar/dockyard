import { Mail, Pencil, Plus, Trash2, Users, X } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { Badge, Button, EmptyState, Input, Modal, Panel } from "../components/Ui.tsx";
import { type AddressBookGroup, ApiError, api } from "../lib/api.ts";
import { slugifyAppName } from "../lib/format.ts";
import { Link } from "../lib/router.tsx";

export function GroupsPage() {
  const [groups, setGroups] = useState<AddressBookGroup[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [modalOpen, setModalOpen] = useState(false);
  const [editingGroup, setEditingGroup] = useState<AddressBookGroup | null>(null);
  const [nameInput, setNameInput] = useState("");
  const [slugInput, setSlugInput] = useState("");
  const [emails, setEmails] = useState<string[]>([]);
  const [emailDraft, setEmailDraft] = useState("");

  const loadGroups = useCallback(async () => {
    setError(null);
    try {
      const res = await api.listGroups();
      setGroups(res.groups);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to load Address Book groups.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadGroups();
  }, [loadGroups]);

  const openCreateModal = () => {
    setEditingGroup(null);
    setNameInput("");
    setSlugInput("");
    setEmails([]);
    setEmailDraft("");
    setModalOpen(true);
  };

  const openEditModal = (grp: AddressBookGroup) => {
    setEditingGroup(grp);
    setNameInput(grp.name);
    setSlugInput(grp.slug);
    setEmails([...grp.emails]);
    setEmailDraft("");
    setModalOpen(true);
  };

  const addEmailChip = () => {
    const cleaned = emailDraft.trim().toLowerCase();
    if (!cleaned.includes("@")) {
      return;
    }
    if (!emails.includes(cleaned)) {
      setEmails((prev) => [...prev, cleaned]);
    }
    setEmailDraft("");
  };

  const removeEmailChip = (target: string) => {
    setEmails((prev) => prev.filter((e) => e !== target));
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    const finalEmails = [...emails];
    const pending = emailDraft.trim().toLowerCase();
    if (pending?.includes("@") && !finalEmails.includes(pending)) {
      finalEmails.push(pending);
    }

    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      if (editingGroup) {
        await api.updateGroup(editingGroup.id, {
          name: nameInput.trim(),
          emails: finalEmails,
        });
        setNotice(`Updated group "${nameInput.trim()}".`);
      } else {
        const slug = slugifyAppName(slugInput || nameInput);
        if (!slug) {
          setError("Enter a valid group name or slug.");
          setBusy(false);
          return;
        }
        await api.createGroup({
          slug,
          name: nameInput.trim() || slug,
          emails: finalEmails,
        });
        setNotice(`Created group "${nameInput.trim() || slug}".`);
      }
      setModalOpen(false);
      await loadGroups();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to save group.");
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (grp: AddressBookGroup) => {
    setBusy(true);
    setError(null);
    try {
      await api.deleteGroup(grp.id);
      setNotice(`Deleted group "${grp.name}".`);
      await loadGroups();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to delete group.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-white">Address Book</h1>
          <p className="mt-0.5 text-xs text-slate-400">
            Named sharing groups synced to Cloudflare Access — zero raw email addresses ever stored
            in Git.
          </p>
        </div>
        <Button variant="primary" onClick={openCreateModal} data-testid="new-group-button">
          <Plus className="h-4 w-4" />
          <span>New Group</span>
        </Button>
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
        <Panel className="h-40 animate-pulse p-6" />
      ) : groups.length === 0 ? (
        <EmptyState
          icon={<Users className="h-5 w-5 text-sky-400" />}
          title="No sharing groups yet"
          description="Create groups like Family or Friends so you can share Gated apps with one toggle."
          action={
            <Button variant="primary" onClick={openCreateModal}>
              <Plus className="h-4 w-4" />
              <span>Create First Group</span>
            </Button>
          }
        />
      ) : (
        <div className="grid gap-4 md:grid-cols-2">
          {groups.map((grp) => (
            <Panel key={grp.id} className="p-5" data-testid={`group-card-${grp.slug}`}>
              <div className="flex items-start justify-between gap-3">
                <div>
                  <div className="flex items-center gap-2">
                    <h2 className="text-base font-semibold text-white">{grp.name}</h2>
                    <Badge tone="neutral" className="font-mono">
                      {grp.slug}
                    </Badge>
                  </div>
                  <p className="mt-0.5 text-xs text-slate-400">
                    {grp.emails.length} member{grp.emails.length === 1 ? "" : "s"}
                  </p>
                </div>
                <div className="flex items-center gap-1.5">
                  <Button size="sm" variant="secondary" onClick={() => openEditModal(grp)}>
                    <Pencil className="h-3.5 w-3.5" />
                    <span>Edit</span>
                  </Button>
                  <Button
                    size="sm"
                    variant="danger"
                    disabled={busy}
                    onClick={() => handleDelete(grp)}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </div>

              {/* Member Emails */}
              <div className="mt-3 flex flex-wrap gap-1.5">
                {grp.emails.length === 0 ? (
                  <span className="text-xs text-slate-500">No members added yet.</span>
                ) : (
                  grp.emails.map((email) => (
                    <span
                      key={email}
                      className="inline-flex items-center gap-1 rounded-md border border-slate-800 bg-[#090d16] px-2 py-0.5 font-mono text-xs text-slate-300"
                    >
                      <Mail className="h-3 w-3 text-slate-500" />
                      {email}
                    </span>
                  ))
                )}
              </div>

              {/* Assigned Apps */}
              <div className="mt-4 border-t border-slate-800/80 pt-3 text-xs">
                <span className="text-slate-500">Assigned apps: </span>
                {grp.appSlugs && grp.appSlugs.length > 0 ? (
                  <span className="inline-flex flex-wrap gap-1.5 align-middle">
                    {grp.appSlugs.map((appSlug) => (
                      <Link
                        key={appSlug}
                        to={`/apps/${appSlug}`}
                        className="rounded border border-sky-500/30 bg-sky-500/10 px-1.5 py-0.5 font-mono text-[11px] text-sky-300 hover:bg-sky-500/20"
                      >
                        {appSlug}
                      </Link>
                    ))}
                  </span>
                ) : (
                  <span className="text-slate-500">None yet</span>
                )}
              </div>
            </Panel>
          ))}
        </div>
      )}

      <Modal
        open={modalOpen}
        title={editingGroup ? `Edit Group "${editingGroup.name}"` : "Create Address Book Group"}
        subtitle="Add email addresses for family, friends, or testers."
        onClose={() => setModalOpen(false)}
      >
        <form onSubmit={handleSave} className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="group-name-input" className="mb-1 block text-xs text-slate-300">
                Group Name
              </label>
              <Input
                id="group-name-input"
                data-testid="group-name-input"
                placeholder="Family"
                value={nameInput}
                onChange={(e) => setNameInput(e.target.value)}
                required
              />
            </div>
            {!editingGroup && (
              <div>
                <label htmlFor="group-slug-input" className="mb-1 block text-xs text-slate-300">
                  Slug
                </label>
                <Input
                  id="group-slug-input"
                  data-testid="group-slug-input"
                  placeholder="family"
                  className="font-mono"
                  value={slugInput}
                  onChange={(e) => setSlugInput(e.target.value)}
                />
              </div>
            )}
          </div>

          <div>
            <label htmlFor="group-email-input" className="mb-1 block text-xs text-slate-300">
              Member Emails
            </label>
            <div className="flex gap-2">
              <Input
                id="group-email-input"
                data-testid="group-email-input"
                type="email"
                placeholder="alice@example.com"
                value={emailDraft}
                onChange={(e) => setEmailDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === ",") {
                    e.preventDefault();
                    addEmailChip();
                  }
                }}
              />
              <Button variant="secondary" onClick={addEmailChip} data-testid="group-add-email">
                Add
              </Button>
            </div>

            {emails.length > 0 && (
              <div className="mt-2.5 flex flex-wrap gap-1.5">
                {emails.map((email) => (
                  <span
                    key={email}
                    className="inline-flex items-center gap-1 rounded-md border border-sky-500/30 bg-sky-500/10 px-2 py-0.5 font-mono text-xs text-sky-200"
                  >
                    {email}
                    <button
                      type="button"
                      onClick={() => removeEmailChip(email)}
                      aria-label={`Remove ${email}`}
                      className="text-sky-300 hover:text-white"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <Button variant="ghost" onClick={() => setModalOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={busy} data-testid="group-save-button">
              {busy ? "Saving..." : editingGroup ? "Save Changes" : "Create Group"}
            </Button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
