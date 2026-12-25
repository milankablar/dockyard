import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = mkdtempSync(join(tmpdir(), "dockyard-cli-"));
const binary = resolve("dist/dockyard");
try {
  assert.notEqual(
    Bun.spawnSync([binary, "new", "hq"], { cwd: root, stderr: "ignore" }).exitCode,
    0,
  );
  for (const kind of ["web", "app"]) {
    const slug = `test-${kind}`;
    const cwd = join(root, slug);
    assert.equal(
      Bun.spawnSync([binary, "new", slug, `--${kind}`, ...(kind === "app" ? ["--db"] : [])], {
        cwd: root,
      }).exitCode,
      0,
    );
    assert.equal(JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")).name, slug);
    assert.match(readFileSync(join(cwd, "app.yaml"), "utf8"), new RegExp(`name: ${slug}\\n`));
    if (kind === "app") {
      assert.match(readFileSync(join(cwd, "app.yaml"), "utf8"), /db: sqlite/);
      assert.match(
        readFileSync(join(cwd, "Dockerfile"), "utf8"),
        /DOCKYARD_DATABASE_PATH=\/data\/app.db/,
      );
    }
    for (const args of [["install"], ["run", "verify"], ["run", "test:e2e"]]) {
      const p = Bun.spawn(["bun", ...args], { cwd, stdout: "inherit", stderr: "inherit" });
      assert.equal(await p.exited, 0);
    }
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
