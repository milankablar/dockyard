import { randomBytes } from "node:crypto";

type Job = { state: "pending" | "done" | "failed"; value?: unknown; error?: string };
export class Jobs {
  private entries = new Map<string, Job>();
  start(work: () => Promise<unknown>) {
    if (this.entries.size >= 500) throw new Error("Job capacity reached");
    const id = randomBytes(24).toString("hex");
    this.entries.set(id, { state: "pending" });
    void Promise.resolve()
      .then(work)
      .then(
        (value) => this.entries.set(id, { state: "done", value }),
        (error) =>
          this.entries.set(id, {
            state: "failed",
            error: error instanceof Error ? error.message : "Job failed",
          }),
      )
      .finally(() => setTimeout(() => this.entries.delete(id), 300000).unref());
    return { job: id };
  }
  read(id: string, consume = false) {
    const entry = this.entries.get(id);
    if (consume && entry?.state !== "pending") this.entries.delete(id);
    return entry;
  }
}
