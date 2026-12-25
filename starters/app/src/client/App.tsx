import { type FormEvent, useCallback, useEffect, useState } from "react";

interface UserInfo {
  email: string;
  role: string;
}

interface Item {
  id: string;
  title: string;
  createdAt: string;
}

export function App() {
  const [user, setUser] = useState<UserInfo | null>(null);
  const [items, setItems] = useState<Item[]>([]);
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);

  const loadData = useCallback(async () => {
    const [meRes, itemsRes] = await Promise.all([fetch("/api/me"), fetch("/api/items")]);
    if (meRes.ok) {
      setUser((await meRes.json()) as UserInfo);
    }
    if (itemsRes.ok) {
      const data = (await itemsRes.json()) as { items: Item[] };
      setItems(data.items);
    }
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const handleCreate = async (e: FormEvent) => {
    e.preventDefault();
    const clean = title.trim();
    if (!clean) {
      return;
    }
    setBusy(true);
    try {
      const res = await fetch("/api/items", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: clean }),
      });
      if (res.ok) {
        setTitle("");
        await loadData();
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="mx-auto flex min-h-dvh max-w-2xl flex-col gap-6 px-4 py-10">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-4">
        <div>
          <span className="inline-block rounded-full border border-sky-500/30 bg-sky-500/10 px-3 py-0.5 text-xs font-medium text-sky-400">
            Dockyard App Starter
          </span>
          <h1 className="mt-2 text-2xl font-semibold tracking-tight text-white">
            Full-Stack Workspace
          </h1>
        </div>
        {user && (
          <div className="rounded-lg border border-slate-800 bg-slate-900 px-3 py-2 text-right text-xs">
            <div className="font-medium text-slate-200">{user.email}</div>
            <div className="uppercase tracking-wider text-slate-400">{user.role}</div>
          </div>
        )}
      </header>

      <form onSubmit={handleCreate} className="flex gap-2">
        <input
          type="text"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="Add an item..."
          className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-white placeholder:text-slate-500 focus:border-sky-500 focus:outline-none"
        />
        <button
          type="submit"
          disabled={busy}
          className="min-h-11 rounded-lg bg-sky-600 px-4 py-2 text-sm font-medium text-white hover:bg-sky-500 disabled:opacity-50"
        >
          {busy ? "Saving..." : "Add"}
        </button>
      </form>

      <section className="space-y-2">
        {items.length === 0 ? (
          <p className="rounded-lg border border-dashed border-slate-800 p-6 text-center text-sm text-slate-400">
            No items yet. Add one above to test the API.
          </p>
        ) : (
          items.map((item) => (
            <div
              key={item.id}
              className="flex items-center justify-between rounded-lg border border-slate-800 bg-slate-900/60 px-4 py-3 text-sm"
            >
              <span className="text-slate-100">{item.title}</span>
              <span className="font-mono text-xs text-slate-500">
                {new Date(item.createdAt).toLocaleTimeString()}
              </span>
            </div>
          ))
        )}
      </section>
    </main>
  );
}
