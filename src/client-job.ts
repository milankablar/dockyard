export async function waitForJob<T>(
  id: string,
  path: string,
  get: (url: string) => Promise<{ state: string; error?: string; value?: T }>,
): Promise<T> {
  const deadline = Date.now() + 30 * 60000;
  const base = path === "/api/setup" ? "/api/setup/jobs/" : "/api/jobs/";
  let retries = 0;
  while (Date.now() < deadline) {
    let job: Awaited<ReturnType<typeof get>>;
    try {
      job = await get(base + encodeURIComponent(id));
      retries = 0;
    } catch (error) {
      if (!(error instanceof TypeError) || ++retries > 4) throw error;
      await new Promise((resolve) => setTimeout(resolve, 500 * retries));
      continue;
    }
    if (job.state === "done" && job.value !== undefined) return job.value;
    if (job.state !== "pending") throw new Error(job.error ?? "Operation failed");
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error("Still running. Check history before retrying.");
}
