import fs from "node:fs";
import { z } from "zod";

export const Repo = z
  .string()
  .regex(/^[\w-]+\/[\w.-]+$/)
  .refine((v) => !v.includes("..") && !v.endsWith("/."));
export const Ref = z
  .string()
  .max(200)
  .regex(/^[\w][\w./-]*$/)
  .refine((v) => !v.includes("..") && !v.includes("//") && !v.endsWith("/") && !v.endsWith("."));
export const Sha = z.string().regex(/^[a-f0-9]{40}$/);

async function git(cwd: string, args: string[], token = "") {
  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: token ? "1" : "0",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0: token
      ? `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`
      : "",
  };
  const p = Bun.spawn(["git", ...args], {
    cwd,
    env,
    stdout: "pipe",
    stderr: "ignore",
    timeout: 90000,
  });
  const [result, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
  if (code !== 0) throw new Error(`Git ${args[0]} failed. Check repository permissions and ref.`);
  return result.trim();
}

export async function cloneRepo(
  repo: string,
  ref: string,
  dest: string,
  token: string,
  remote = `https://github.com/${Repo.parse(repo)}.git`,
) {
  Ref.parse(ref);
  await git(dest, ["init", "-q"]);
  await git(dest, ["fetch", "--no-tags", "--depth=1", remote, ref], token);
  await git(dest, ["checkout", "--detach", "-q", "FETCH_HEAD"]);
  const sha = Sha.parse(await git(dest, ["rev-parse", "HEAD"]));
  fs.rmSync(`${dest}/.git`, { recursive: true });
  return { sha, cloneLog: `Checked out ${repo}@${sha}` };
}
