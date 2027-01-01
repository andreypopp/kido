import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

for (const change of ["replaced in place", "removed"]) {
  test(`an installation which is ${change} is reported`, async t => {
    const root = await mkdtemp(join(tmpdir(), "koapp-installation-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const app = join(root, "app");
    const copy = async () => {
      await mkdir(app);
      await copyFile(join(import.meta.dirname, "installation.ts"), join(app, "installation.ts"));
    };
    await copy();
    const { checkInstallation } = await import(pathToFileURL(join(app, "installation.ts")).href) as typeof import("./installation.ts");
    checkInstallation();
    // The old directory stays until the new one exists, so the new one cannot take its inode.
    await rename(app, join(root, "old"));
    if (change === "replaced in place") await copy();
    await rm(join(root, "old"), { recursive: true });
    assert.throws(checkInstallation, /updated or removed: stop the dashboard with Control-D/);
  });
}
