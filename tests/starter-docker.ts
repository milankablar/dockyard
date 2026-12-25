import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "dy-starter-"));
const cli = resolve("dist/dockyard");
try {
  for (const kind of ["web", "app"]) {
    const slug = `dystarter-${crypto.randomUUID().slice(0, 8)}`;
    const port = kind === "app" ? 3000 : 8080;
    const sha = "c".repeat(40);
    const docker = (...args: string[]) => {
      const p = Bun.spawnSync(["docker", ...args], { cwd: dir, timeout: 240000 });
      if (p.exitCode !== 0) throw new Error(p.stderr.toString().slice(-1200));
      return p.stdout.toString().trim();
    };
    try {
      assert.equal(
        Bun.spawnSync([cli, "new", slug, `--${kind}`, ...(kind === "app" ? ["--db"] : [])], {
          cwd: dir,
        }).exitCode,
        0,
      );
      docker("build", "-t", slug, "--build-arg", `SOURCE_COMMIT=${sha}`, slug);
      const start = async () => {
        docker(
          "run",
          "-d",
          "--name",
          slug,
          "--cap-drop=ALL",
          "--security-opt=no-new-privileges:true",
          "--pids-limit=256",
          "-v",
          `${slug}:/data`,
          "-p",
          `127.0.0.1::${port}`,
          slug,
        );
        const base = `http://${docker("port", slug, String(port))}`;
        for (let i = 0; i < 30; i++) {
          const r = await fetch(`${base}/healthz`).catch(() => null);
          if (r?.ok) {
            assert.deepEqual(await r.json(), { ok: true, sha });
            return base;
          }
          await Bun.sleep(300);
        }
        throw new Error("Starter failed its health check");
      };
      const base = await start();
      assert.equal(
        (await fetch(`${base}/__dockyard/feedback.js`)).headers
          .get("content-type")
          ?.includes("javascript"),
        true,
      );
      if (kind === "app") {
        const result = await fetch(`${base}/api/items`, {
          method: "POST",
          body: JSON.stringify({ title: "persistent" }),
        });
        assert.equal(result.status, 201);
        docker("rm", "-f", slug);
        const restarted = await start();
        const read = await fetch(`${restarted}/api/items`).then((r) => r.json());
        assert.equal(read.items[0].title, "persistent");
      }
      console.log("Passed generated Docker image", kind);
    } finally {
      for (const args of [
        ["rm", "-f", slug],
        ["image", "rm", slug],
        ["volume", "rm", slug],
      ])
        Bun.spawnSync(["docker", ...args]);
    }
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
