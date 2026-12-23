import { Pause, Play, RefreshCw, Search, Terminal } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { api } from "../../lib/api.ts";
import { Button, CopyButton, Input, Panel } from "../Ui.tsx";

export function LogsTab({ slug }: { slug: string }) {
  const [lines, setLines] = useState<string[]>([]);
  const [paused, setPaused] = useState(false);
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(true);

  const loadTail = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.getLogs(slug, 200);
      setLines(res.logs ? res.logs.split("\n") : []);
    } catch {
      setLines([]);
    } finally {
      setLoading(false);
    }
  }, [slug]);

  useEffect(() => {
    void loadTail();
  }, [loadTail]);

  useEffect(() => {
    if (paused) {
      return;
    }
    const source = new EventSource(`/api/apps/${encodeURIComponent(slug)}/logs/stream`);
    const nextBuffer: string[] = [];
    let replaced = false;

    source.addEventListener("log", (ev) => {
      const data = (ev as MessageEvent<string>).data;
      if (!replaced) {
        replaced = true;
        nextBuffer.push(data);
        setLines([...nextBuffer]);
      } else {
        setLines((prev) => [...prev.slice(-499), data]);
      }
    });
    source.addEventListener("eof", () => {
      source.close();
    });
    source.onerror = () => {
      source.close();
    };

    return () => {
      source.close();
    };
  }, [slug, paused]);

  const filtered = search.trim()
    ? lines.filter((line) => line.toLowerCase().includes(search.trim().toLowerCase()))
    : lines;

  return (
    <Panel className="space-y-4 p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2 text-sm font-semibold text-white">
          <Terminal className="h-4 w-4 text-sky-400" />
          <span>Live Container Logs</span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="pointer-events-none absolute top-2.5 left-2.5 h-3.5 w-3.5 text-slate-500" />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter logs..."
              className="w-48 pl-8 py-1.5 text-xs"
            />
          </div>
          <Button size="sm" variant="secondary" onClick={() => setPaused((p) => !p)}>
            {paused ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
            <span>{paused ? "Resume" : "Pause"}</span>
          </Button>
          <Button size="sm" variant="secondary" onClick={() => void loadTail()}>
            <RefreshCw className="h-3.5 w-3.5" />
            <span>Refresh</span>
          </Button>
          <CopyButton text={filtered.join("\n")} label="Copy" />
        </div>
      </div>

      <pre
        data-testid="logs-viewer"
        className="max-h-[32rem] min-h-[16rem] overflow-auto rounded-lg border border-slate-800 bg-slate-950 p-4 font-mono text-xs leading-relaxed text-slate-200"
      >
        {loading
          ? "Loading container logs..."
          : filtered.length === 0
            ? "(no log output)"
            : filtered.join("\n")}
      </pre>
    </Panel>
  );
}
