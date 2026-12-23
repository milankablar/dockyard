import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import {
  type AlertAdapter,
  type AppYaml,
  apps,
  type Clock,
  type DockyardDb,
  deployments,
  getPreviewHostname,
  type Logger,
  metricsHourly,
  settings,
} from "@dockyard/core";
import { and, eq, inArray, lt } from "drizzle-orm";
import type { EngineDockerAdapter } from "../adapters/docker.ts";
import { createNoopLogger, createSystemClock } from "./defaults.ts";
import type { HealthcheckFetcher, HealthcheckTarget } from "./deploy-machine.ts";

const LOG_CURSOR_SETTINGS_KEY = "metrics.caddy_log_cursor";
const UPTIME_STATE_SETTINGS_KEY = "metrics.uptime_state";

export interface LogCursor {
  inode: number;
  offset: number;
}

export interface MetricsIngestReport {
  linesRead: number;
  matchedAppRequests: number;
  matchedPreviewRequests: number;
  bucketsUpdated: number;
  burstAlertsTriggered: number;
  cursor: LogCursor | null;
}

export interface UptimeCheckEntry {
  appId: string;
  slug: string;
  ok: boolean;
  transitioned: "down" | "recovered" | null;
}

export interface MetricsCollectorOptions {
  db: DockyardDb;
  docker?: EngineDockerAdapter;
  alertAdapter?: AlertAdapter;
  clock?: Clock;
  logger?: Logger;
  domain: string;
  getDomain?: () => Promise<string>;
  accessLogPath: string;
  burst5xxThreshold?: number;
  healthcheckFetcher?: HealthcheckFetcher;
  resolveHealthcheckUrl?: (target: HealthcheckTarget) => string;
}

interface BucketDelta {
  appId: string;
  slug: string;
  bucketHour: string;
  requests: number;
  status2xx: number;
  status4xx: number;
  status5xx: number;
  latencySumMs: number;
  latenciesMs: number[];
}

interface RawCaddyAccessLog {
  ts?: number;
  status?: number;
  duration?: number;
  request?: {
    host?: string;
    uri?: string;
    method?: string;
  };
}

export function toUtcHourBucket(date: Date): string {
  const iso = date.toISOString();
  return `${iso.slice(0, 13)}:00:00Z`;
}

export function computeP95(values: readonly number[]): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
  return Number((sorted[Math.max(0, index)] ?? 0).toFixed(2));
}

function normalizeHost(rawHost: string | undefined): string {
  if (!rawHost) {
    return "";
  }
  const trimmed = rawHost.trim().toLowerCase();
  const colonIdx = trimmed.indexOf(":");
  return colonIdx >= 0 ? trimmed.slice(0, colonIdx) : trimmed;
}

function parseAppYamlPortAndHealth(rawJson: string | null): { port: number; path: string } {
  if (!rawJson) {
    return { port: 3000, path: "/healthz" };
  }
  try {
    const parsed = JSON.parse(rawJson) as AppYaml;
    return {
      port: parsed.runtime?.port ?? 3000,
      path: parsed.runtime?.healthcheck ?? "/healthz",
    };
  } catch {
    return { port: 3000, path: "/healthz" };
  }
}

/**
 * Incrementally tails Caddy's rolled JSON access log into `metrics_hourly`,
 * prunes metrics older than 30 days, and runs lightweight `/healthz` uptime
 * checks with state-transition & 5xx-burst alerting.
 */
export class MetricsCollector {
  private readonly db: DockyardDb;
  private readonly docker?: EngineDockerAdapter;
  private readonly alertAdapter?: AlertAdapter;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly domain: string;
  private readonly getDomainFn?: () => Promise<string>;
  private readonly accessLogPath: string;
  private readonly burst5xxThreshold: number;
  private readonly healthcheckFetcher: HealthcheckFetcher;
  private readonly resolveHealthcheckUrl: (target: HealthcheckTarget) => string;

  constructor(options: MetricsCollectorOptions) {
    this.db = options.db;
    this.docker = options.docker;
    this.alertAdapter = options.alertAdapter;
    this.clock = options.clock ?? createSystemClock();
    this.logger = options.logger ?? createNoopLogger();
    this.domain = options.domain.trim().toLowerCase();
    this.getDomainFn = options.getDomain;
    this.accessLogPath = options.accessLogPath;
    this.burst5xxThreshold = options.burst5xxThreshold ?? 5;
    this.healthcheckFetcher = options.healthcheckFetcher ?? ((url, init) => fetch(url, init));
    this.resolveHealthcheckUrl =
      options.resolveHealthcheckUrl ??
      ((target) =>
        `http://${target.ipAddress ?? target.containerName}:${target.port}${target.path}`);
  }

  private async getSettingJson<T>(key: string): Promise<T | null> {
    const row = await this.db.query.settings.findFirst({
      where: eq(settings.key, key),
    });
    if (!row) {
      return null;
    }
    try {
      return JSON.parse(row.valueJson) as T;
    } catch {
      return null;
    }
  }

  private async setSettingJson(key: string, value: unknown): Promise<void> {
    const nowIso = this.clock.nowIso();
    const valueJson = JSON.stringify(value);
    await this.db
      .insert(settings)
      .values({ key, valueJson, updatedAt: nowIso })
      .onConflictDoUpdate({
        target: settings.key,
        set: { valueJson, updatedAt: nowIso },
      });
  }

  async ingestAccessLogs(overridePath?: string): Promise<MetricsIngestReport> {
    const logPath = overridePath ?? this.accessLogPath;
    if (!existsSync(logPath)) {
      return {
        linesRead: 0,
        matchedAppRequests: 0,
        matchedPreviewRequests: 0,
        bucketsUpdated: 0,
        burstAlertsTriggered: 0,
        cursor: null,
      };
    }

    const fileStat = statSync(logPath);
    const savedCursor = await this.getSettingJson<LogCursor>(LOG_CURSOR_SETTINGS_KEY);

    // Detect log rotation or truncation via inode + file size check
    let offset = 0;
    if (savedCursor && savedCursor.inode === fileStat.ino && fileStat.size >= savedCursor.offset) {
      offset = savedCursor.offset;
    }

    const bytesToRead = fileStat.size - offset;
    if (bytesToRead <= 0) {
      const cursor: LogCursor = { inode: fileStat.ino, offset };
      await this.setSettingJson(LOG_CURSOR_SETTINGS_KEY, cursor);
      return {
        linesRead: 0,
        matchedAppRequests: 0,
        matchedPreviewRequests: 0,
        bucketsUpdated: 0,
        burstAlertsTriggered: 0,
        cursor,
      };
    }

    const buffer = Buffer.alloc(bytesToRead);
    const fd = openSync(logPath, "r");
    let bytesRead = 0;
    try {
      bytesRead = readSync(fd, buffer, 0, bytesToRead, offset);
    } finally {
      closeSync(fd);
    }

    const slice = buffer.subarray(0, bytesRead);
    const lastNewlineIndex = slice.lastIndexOf(0x0a); // '\n'
    if (lastNewlineIndex < 0) {
      // Only a partial line has been written so far; keep offset unchanged
      return {
        linesRead: 0,
        matchedAppRequests: 0,
        matchedPreviewRequests: 0,
        bucketsUpdated: 0,
        burstAlertsTriggered: 0,
        cursor: { inode: fileStat.ino, offset },
      };
    }

    const completeChunk = slice.subarray(0, lastNewlineIndex + 1).toString("utf8");
    const newOffset = offset + lastNewlineIndex + 1;

    const activeDomain = this.getDomainFn
      ? (await this.getDomainFn()).trim().toLowerCase()
      : this.domain;

    // Build hostname lookup tables for prod apps and active previews
    const allApps = await this.db.query.apps.findMany();
    const appByHost = new Map<string, { id: string; slug: string }>();
    const appById = new Map(allApps.map((row) => [row.id, row]));

    for (const appRow of allApps) {
      appByHost.set(`${appRow.slug}.${activeDomain}`, { id: appRow.id, slug: appRow.slug });
      if (appRow.customDomain) {
        appByHost.set(appRow.customDomain.trim().toLowerCase(), {
          id: appRow.id,
          slug: appRow.slug,
        });
      }
    }

    const activePreviews = await this.db.query.deployments.findMany({
      where: and(
        eq(deployments.kind, "preview"),
        inArray(deployments.status, ["live", "sleeping"]),
      ),
    });
    const previewByHost = new Map<string, string>();
    for (const preview of activePreviews) {
      const appRow = appById.get(preview.appId);
      if (!appRow) {
        continue;
      }
      const previewHost = getPreviewHostname(
        {
          slug: appRow.slug,
          kind: typeof preview.prNumber === "number" ? "pr" : "draft",
          prNumber: preview.prNumber,
        },
        activeDomain,
      );
      previewByHost.set(previewHost.toLowerCase(), preview.id);
    }

    const deltas = new Map<string, BucketDelta>();
    const previewLastActive = new Map<string, number>();
    const app5xxCounts = new Map<string, { slug: string; count: number }>();

    let linesRead = 0;
    let matchedAppRequests = 0;
    let matchedPreviewRequests = 0;

    for (const rawLine of completeChunk.split("\n")) {
      const line = rawLine.trim();
      if (!line) {
        continue;
      }
      linesRead += 1;

      let parsed: RawCaddyAccessLog;
      try {
        parsed = JSON.parse(line) as RawCaddyAccessLog;
      } catch {
        continue;
      }

      const host = normalizeHost(parsed.request?.host);
      if (!host) {
        continue;
      }

      const tsMs =
        typeof parsed.ts === "number" && Number.isFinite(parsed.ts)
          ? Math.floor(parsed.ts * 1000)
          : this.clock.now().getTime();

      const previewDepId = previewByHost.get(host);
      if (previewDepId) {
        matchedPreviewRequests += 1;
        const prevTs = previewLastActive.get(previewDepId) ?? 0;
        if (tsMs > prevTs) {
          previewLastActive.set(previewDepId, tsMs);
        }
        continue;
      }

      const matchedApp = appByHost.get(host);
      if (!matchedApp) {
        continue;
      }

      matchedAppRequests += 1;
      const bucketHour = toUtcHourBucket(new Date(tsMs));
      const key = `${matchedApp.id}::${bucketHour}`;
      const delta = deltas.get(key) ?? {
        appId: matchedApp.id,
        slug: matchedApp.slug,
        bucketHour,
        requests: 0,
        status2xx: 0,
        status4xx: 0,
        status5xx: 0,
        latencySumMs: 0,
        latenciesMs: [],
      };

      const status = typeof parsed.status === "number" ? parsed.status : 0;
      const latencyMs =
        typeof parsed.duration === "number" && Number.isFinite(parsed.duration)
          ? parsed.duration * 1000
          : 0;

      delta.requests += 1;
      if (status >= 200 && status < 300) {
        delta.status2xx += 1;
      } else if (status >= 400 && status < 500) {
        delta.status4xx += 1;
      } else if (status >= 500 && status < 600) {
        delta.status5xx += 1;
        const curr5xx = app5xxCounts.get(matchedApp.id) ?? { slug: matchedApp.slug, count: 0 };
        curr5xx.count += 1;
        app5xxCounts.set(matchedApp.id, curr5xx);
      }

      delta.latencySumMs += latencyMs;
      delta.latenciesMs.push(latencyMs);
      deltas.set(key, delta);
    }

    // Upsert aggregated hourly buckets into metrics_hourly
    for (const delta of deltas.values()) {
      const existing = await this.db.query.metricsHourly.findFirst({
        where: and(
          eq(metricsHourly.appId, delta.appId),
          eq(metricsHourly.bucketHour, delta.bucketHour),
        ),
      });

      const batchP95 = computeP95(delta.latenciesMs);
      if (!existing) {
        await this.db.insert(metricsHourly).values({
          appId: delta.appId,
          bucketHour: delta.bucketHour,
          requests: delta.requests,
          status2xx: delta.status2xx,
          status4xx: delta.status4xx,
          status5xx: delta.status5xx,
          latencySumMs: Number(delta.latencySumMs.toFixed(2)),
          p95Ms: batchP95,
          uptimeChecks: 0,
          uptimeOk: 0,
        });
      } else {
        await this.db
          .update(metricsHourly)
          .set({
            requests: existing.requests + delta.requests,
            status2xx: existing.status2xx + delta.status2xx,
            status4xx: existing.status4xx + delta.status4xx,
            status5xx: existing.status5xx + delta.status5xx,
            latencySumMs: Number((existing.latencySumMs + delta.latencySumMs).toFixed(2)),
            p95Ms: Math.max(existing.p95Ms, batchP95),
          })
          .where(
            and(
              eq(metricsHourly.appId, delta.appId),
              eq(metricsHourly.bucketHour, delta.bucketHour),
            ),
          );
      }
    }

    // Update lastActiveAt on previews that received traffic
    for (const [depId, tsMs] of previewLastActive.entries()) {
      await this.db
        .update(deployments)
        .set({ lastActiveAt: new Date(tsMs).toISOString() })
        .where(eq(deployments.id, depId));
    }

    // Persist incremental file cursor
    const cursor: LogCursor = { inode: fileStat.ino, offset: newOffset };
    await this.setSettingJson(LOG_CURSOR_SETTINGS_KEY, cursor);

    // Trigger 5xx burst alerts when threshold exceeded
    let burstAlertsTriggered = 0;
    if (this.alertAdapter) {
      for (const info of app5xxCounts.values()) {
        if (info.count >= this.burst5xxThreshold) {
          burstAlertsTriggered += 1;
          await this.alertAdapter.sendAlert({
            severity: "warning",
            title: `5xx error burst detected on ${info.slug}`,
            body: `Observed ${info.count} HTTP 5xx responses for "${info.slug}" in the latest access log window.`,
            appSlug: info.slug,
          });
        }
      }
    }

    return {
      linesRead,
      matchedAppRequests,
      matchedPreviewRequests,
      bucketsUpdated: deltas.size,
      burstAlertsTriggered,
      cursor,
    };
  }

  /**
   * Prunes `metrics_hourly` rows older than `retentionDays` (default 30 days).
   */
  async pruneOldMetrics(retentionDays = 30): Promise<number> {
    const cutoffDate = new Date(this.clock.now().getTime() - retentionDays * 24 * 60 * 60 * 1000);
    const cutoffBucket = toUtcHourBucket(cutoffDate);
    const deleted = await this.db
      .delete(metricsHourly)
      .where(lt(metricsHourly.bucketHour, cutoffBucket))
      .returning({ appId: metricsHourly.appId });
    return deleted.length;
  }

  /**
   * Runs lightweight `/healthz` checks against all live apps, records results
   * in `metrics_hourly`, and alerts on `healthy -> down` / `down -> healthy` transitions.
   */
  async runUptimeChecks(): Promise<UptimeCheckEntry[]> {
    const liveApps = await this.db.query.apps.findMany({
      where: eq(apps.status, "live"),
    });

    const previousStates =
      (await this.getSettingJson<Record<string, "up" | "down">>(UPTIME_STATE_SETTINGS_KEY)) ?? {};
    const nextStates: Record<string, "up" | "down"> = { ...previousStates };

    const bucketHour = toUtcHourBucket(this.clock.now());
    const results: UptimeCheckEntry[] = [];

    for (const appRow of liveApps) {
      const { port, path } = parseAppYamlPortAndHealth(appRow.appYamlJson);
      let containerName = appRow.liveContainerId ?? `dockyard-${appRow.slug}`;
      let ipAddress: string | null = null;
      let isRunning = true;

      if (this.docker && appRow.liveContainerId) {
        const inspected = await this.docker.inspectContainer(appRow.liveContainerId);
        if (!inspected?.running) {
          isRunning = false;
        } else {
          containerName = inspected.name;
          ipAddress = inspected.ipAddress;
        }
      }

      let ok = false;
      if (isRunning) {
        const url = this.resolveHealthcheckUrl({
          containerId: appRow.liveContainerId ?? appRow.id,
          containerName,
          ipAddress,
          port,
          path,
        });
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 3_000);
        try {
          const response = await this.healthcheckFetcher(url, {
            method: "GET",
            signal: controller.signal,
          });
          ok = response.status >= 200 && response.status < 300;
        } catch {
          ok = false;
        } finally {
          clearTimeout(timer);
        }
      }

      // Upsert uptime counters into metrics_hourly
      const existing = await this.db.query.metricsHourly.findFirst({
        where: and(eq(metricsHourly.appId, appRow.id), eq(metricsHourly.bucketHour, bucketHour)),
      });

      if (!existing) {
        await this.db.insert(metricsHourly).values({
          appId: appRow.id,
          bucketHour,
          requests: 0,
          status2xx: 0,
          status4xx: 0,
          status5xx: 0,
          latencySumMs: 0,
          p95Ms: 0,
          uptimeChecks: 1,
          uptimeOk: ok ? 1 : 0,
        });
      } else {
        await this.db
          .update(metricsHourly)
          .set({
            uptimeChecks: existing.uptimeChecks + 1,
            uptimeOk: existing.uptimeOk + (ok ? 1 : 0),
          })
          .where(and(eq(metricsHourly.appId, appRow.id), eq(metricsHourly.bucketHour, bucketHour)));
      }

      const prevState = previousStates[appRow.id] ?? "up";
      const currState: "up" | "down" = ok ? "up" : "down";
      nextStates[appRow.id] = currState;

      let transitioned: "down" | "recovered" | null = null;
      if (prevState === "up" && currState === "down") {
        transitioned = "down";
        if (this.alertAdapter) {
          await this.alertAdapter.sendAlert({
            severity: "critical",
            title: `App "${appRow.slug}" is DOWN`,
            body: `Healthcheck ${path} failed for live app "${appRow.slug}".`,
            appSlug: appRow.slug,
          });
        }
      } else if (prevState === "down" && currState === "up") {
        transitioned = "recovered";
        if (this.alertAdapter) {
          await this.alertAdapter.sendAlert({
            severity: "info",
            title: `App "${appRow.slug}" recovered`,
            body: `Healthcheck ${path} is returning HTTP 2xx again for "${appRow.slug}".`,
            appSlug: appRow.slug,
          });
        }
      }

      results.push({
        appId: appRow.id,
        slug: appRow.slug,
        ok,
        transitioned,
      });
    }

    await this.setSettingJson(UPTIME_STATE_SETTINGS_KEY, nextStates);
    return results;
  }
}
