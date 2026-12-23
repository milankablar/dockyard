import type { MetricBucket } from "../lib/api.ts";
import { formatNumber } from "../lib/format.ts";

export function RequestsBarChart({ buckets }: { buckets: MetricBucket[] }) {
  const sorted = [...buckets].sort((a, b) => a.bucketHour.localeCompare(b.bucketHour)).slice(-24);

  if (sorted.length === 0) {
    return (
      <div className="flex h-44 items-center justify-center rounded-lg border border-dashed border-slate-800 bg-[#090d16] text-xs text-slate-500">
        No traffic recorded in this window yet.
      </div>
    );
  }

  const maxReq = Math.max(1, ...sorted.map((b) => b.requests));
  const width = 600;
  const height = 160;
  const padX = 12;
  const padY = 14;
  const plotW = width - padX * 2;
  const plotH = height - padY * 2;
  const barGap = 4;
  const barW = Math.max(4, plotW / sorted.length - barGap);

  return (
    <div className="w-full overflow-hidden">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="h-44 w-full"
        role="img"
        aria-label="Requests over time"
      >
        {[0.25, 0.5, 0.75, 1].map((frac) => {
          const y = padY + plotH * (1 - frac);
          return (
            <line
              key={frac}
              x1={padX}
              y1={y}
              x2={width - padX}
              y2={y}
              stroke="#1e293b"
              strokeDasharray="3 3"
              strokeWidth="1"
            />
          );
        })}
        {sorted.map((b, idx) => {
          const x = padX + idx * (barW + barGap);
          const totalH = (b.requests / maxReq) * plotH;
          const h5xx = b.requests > 0 ? (b.status5xx / b.requests) * totalH : 0;
          const h4xx = b.requests > 0 ? (b.status4xx / b.requests) * totalH : 0;
          const h2xx = Math.max(0, totalH - h5xx - h4xx);
          const y2xx = padY + plotH - h2xx;
          const y4xx = y2xx - h4xx;
          const y5xx = y4xx - h5xx;
          return (
            <g key={b.bucketHour}>
              <title>
                {`${b.bucketHour}: ${b.requests} req (2xx: ${b.status2xx}, 4xx: ${b.status4xx}, 5xx: ${b.status5xx})`}
              </title>
              {h2xx > 0 && <rect x={x} y={y2xx} width={barW} height={h2xx} rx="2" fill="#38bdf8" />}
              {h4xx > 0 && <rect x={x} y={y4xx} width={barW} height={h4xx} rx="1" fill="#f59e0b" />}
              {h5xx > 0 && <rect x={x} y={y5xx} width={barW} height={h5xx} rx="1" fill="#f43f5e" />}
            </g>
          );
        })}
      </svg>
      <div className="mt-1 flex items-center justify-between text-[11px] font-mono text-slate-500">
        <span>{sorted[0]?.bucketHour.slice(5, 16).replace("T", " ") ?? ""}</span>
        <span>Peak: {formatNumber(maxReq)} req/hr</span>
        <span>{sorted[sorted.length - 1]?.bucketHour.slice(5, 16).replace("T", " ") ?? ""}</span>
      </div>
    </div>
  );
}

export function LatencyLineChart({ buckets }: { buckets: MetricBucket[] }) {
  const sorted = [...buckets].sort((a, b) => a.bucketHour.localeCompare(b.bucketHour)).slice(-24);

  if (sorted.length === 0) {
    return (
      <div className="flex h-36 items-center justify-center rounded-lg border border-dashed border-slate-800 bg-[#090d16] text-xs text-slate-500">
        No latency samples recorded yet.
      </div>
    );
  }

  const maxP95 = Math.max(10, ...sorted.map((b) => b.p95Ms));
  const width = 600;
  const height = 130;
  const padX = 12;
  const padY = 14;
  const plotW = width - padX * 2;
  const plotH = height - padY * 2;

  const points = sorted.map((b, i) => {
    const x = sorted.length === 1 ? padX + plotW / 2 : padX + (i / (sorted.length - 1)) * plotW;
    const y = padY + plotH - (b.p95Ms / maxP95) * plotH;
    return { x, y, p95: b.p95Ms, hour: b.bucketHour };
  });

  const polyline = points.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");

  return (
    <div className="w-full overflow-hidden">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="h-36 w-full"
        role="img"
        aria-label="p95 latency over time"
      >
        <polyline
          fill="none"
          stroke="#10b981"
          strokeWidth="2.25"
          strokeLinecap="round"
          strokeLinejoin="round"
          points={polyline}
        />
        {points.map((p) => (
          <circle key={p.hour} cx={p.x} cy={p.y} r="3" fill="#10b981">
            <title>{`${p.hour}: p95 ${p.p95.toFixed(1)} ms`}</title>
          </circle>
        ))}
      </svg>
      <div className="mt-1 flex items-center justify-between text-[11px] font-mono text-slate-500">
        <span>0 ms</span>
        <span>Peak p95: {maxP95.toFixed(0)} ms</span>
      </div>
    </div>
  );
}

export function StatusDistributionBar({
  status2xx,
  status4xx,
  status5xx,
}: {
  status2xx: number;
  status4xx: number;
  status5xx: number;
}) {
  const total = status2xx + status4xx + status5xx;
  const pct2 = total > 0 ? (status2xx / total) * 100 : 100;
  const pct4 = total > 0 ? (status4xx / total) * 100 : 0;
  const pct5 = total > 0 ? (status5xx / total) * 100 : 0;

  return (
    <div>
      <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-slate-800">
        <div style={{ width: `${pct2}%` }} className="bg-emerald-400" />
        <div style={{ width: `${pct4}%` }} className="bg-amber-400" />
        <div style={{ width: `${pct5}%` }} className="bg-rose-500" />
      </div>
      <div className="mt-2.5 flex flex-wrap gap-4 text-xs text-slate-400">
        <span className="flex items-center gap-1.5">
          <span className="h-2 w-2 rounded-full bg-emerald-400" />
          2xx: <strong className="font-mono text-slate-200">{formatNumber(status2xx)}</strong>
        </span>
        <span className="flex items-center gap-1.5">
          <span className="h-2 w-2 rounded-full bg-amber-400" />
          4xx: <strong className="font-mono text-slate-200">{formatNumber(status4xx)}</strong>
        </span>
        <span className="flex items-center gap-1.5">
          <span className="h-2 w-2 rounded-full bg-rose-500" />
          5xx: <strong className="font-mono text-slate-200">{formatNumber(status5xx)}</strong>
        </span>
      </div>
    </div>
  );
}
