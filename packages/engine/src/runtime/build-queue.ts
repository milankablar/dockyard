import { randomUUID } from "node:crypto";
import type { Clock, Logger } from "@dockyard/core";
import { createNoopLogger, createSystemClock } from "./defaults.ts";

export interface BuildQueueJobInfo {
  id: string;
  key: string;
  enqueuedAt: string;
  startedAt: string | null;
  meta?: Record<string, unknown>;
}

export interface BuildQueueJobContext {
  jobId: string;
  key: string;
}

export type BuildQueueResult<T> =
  | {
      status: "completed";
      jobId: string;
      key: string;
      value: T;
    }
  | {
      status: "superseded";
      jobId: string;
      key: string;
      supersededByJobId: string;
    };

export interface BuildQueueSnapshot {
  active: BuildQueueJobInfo | null;
  pending: BuildQueueJobInfo[];
}

export interface BuildQueueOptions {
  clock?: Clock;
  logger?: Logger;
}

interface InternalQueueEntry {
  info: BuildQueueJobInfo;
  run: () => Promise<void>;
  markSuperseded: (supersededByJobId: string) => void;
}

/**
 * Serialized build/deploy queue (`concurrency = 1`) with per-key coalescing.
 *
 * If a new job arrives for the same key (e.g. `<slug>:prod:<ref>`) while an
 * older job for that key is still pending in the queue, the older pending job
 * is cleanly superseded and resolved with `{ status: "superseded" }`.
 *
 * Errors thrown by any job reject only that job's promise and never stall
 * subsequent queued jobs.
 */
export class BuildQueue {
  private readonly clock: Clock;
  private readonly logger: Logger;
  private active: BuildQueueJobInfo | null = null;
  private readonly pending: InternalQueueEntry[] = [];
  private pumping = false;
  private readonly idleWaiters: Array<() => void> = [];

  constructor(options: BuildQueueOptions = {}) {
    this.clock = options.clock ?? createSystemClock();
    this.logger = options.logger ?? createNoopLogger();
  }

  enqueue<T>(
    key: string,
    task: (ctx: BuildQueueJobContext) => Promise<T>,
    meta?: Record<string, unknown>,
  ): Promise<BuildQueueResult<T>> {
    const jobId = `job_${randomUUID().slice(0, 12)}`;
    const info: BuildQueueJobInfo = {
      id: jobId,
      key,
      enqueuedAt: this.clock.nowIso(),
      startedAt: null,
      meta,
    };

    // Coalesce: supersede any older pending (not yet running) jobs with the exact same key
    for (let i = this.pending.length - 1; i >= 0; i--) {
      const existing = this.pending[i];
      if (existing && existing.info.key === key) {
        this.pending.splice(i, 1);
        this.logger.info("Superseded queued build job", {
          supersededJobId: existing.info.id,
          supersededByJobId: jobId,
          key,
        });
        existing.markSuperseded(jobId);
      }
    }

    return new Promise<BuildQueueResult<T>>((resolve, reject) => {
      const entry: InternalQueueEntry = {
        info,
        markSuperseded: (supersededByJobId: string) => {
          resolve({
            status: "superseded",
            jobId,
            key,
            supersededByJobId,
          });
        },
        run: async () => {
          info.startedAt = this.clock.nowIso();
          try {
            const value = await task({ jobId, key });
            resolve({
              status: "completed",
              jobId,
              key,
              value,
            });
          } catch (error) {
            reject(error);
          }
        },
      };

      this.pending.push(entry);
      this.pump();
    });
  }

  getActiveJob(): BuildQueueJobInfo | null {
    return this.active ? { ...this.active } : null;
  }

  getPendingJobs(): BuildQueueJobInfo[] {
    return this.pending.map((entry) => ({ ...entry.info }));
  }

  getSnapshot(): BuildQueueSnapshot {
    return {
      active: this.getActiveJob(),
      pending: this.getPendingJobs(),
    };
  }

  waitForIdle(): Promise<void> {
    if (!this.active && this.pending.length === 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  private pump(): void {
    if (this.pumping) {
      return;
    }
    this.pumping = true;

    const drain = async (): Promise<void> => {
      try {
        while (this.pending.length > 0) {
          const next = this.pending.shift();
          if (!next) {
            break;
          }
          this.active = next.info;
          try {
            await next.run();
          } catch (error) {
            // Error is already forwarded to the job's promise; isolate queue from crashes
            this.logger.error("Unexpected build queue internal error", {
              jobId: next.info.id,
              key: next.info.key,
              error: error instanceof Error ? error.message : String(error),
            });
          } finally {
            this.active = null;
          }
        }
      } finally {
        this.pumping = false;
        if (this.pending.length > 0) {
          this.pump();
        } else {
          const waiters = this.idleWaiters.splice(0, this.idleWaiters.length);
          for (const resolve of waiters) {
            resolve();
          }
        }
      }
    };

    void drain();
  }
}
