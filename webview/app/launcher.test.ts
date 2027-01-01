import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const node = realpathSync(process.execPath);

test("the installed launcher gives the dashboard programs which are not of the project", async t => {
  const root = realpathSync(await mkdtemp(join(tmpdir(), "koapp-launcher-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = join(root, "app"), tools = join(root, "tools"), old = join(root, "old"), broken = join(root, "broken");
  const project = join(root, "project");
  const shim = join(root, "shim");
  const script = async (path: string, body: string) => {
    await writeFile(path, `#!/bin/sh\n${body}\n`);
    await chmod(path, 0o755);
  };
  for (const dir of [join(app, "bin"), tools, old, broken, join(broken, "older"), join(project, "bin"), shim]) await mkdir(dir, { recursive: true });
  await copyFile(join(import.meta.dirname, "bin/koapp"), join(app, "bin/koapp"));
  await script(join(app, "bin/koapp-broker"), `printf '%s\\n' "$@"`);
  await script(join(tools, "ko"), "exit 0");
  // A shim of a version manager.
  await script(join(tools, "node"), `exec '${node}' "$@"`);
  await script(join(old, "node"), `echo "22 ${node}"`);
  await script(join(broken, "node"), "exit 1");
  await script(join(project, "bin/node"), "exit 0");
  await script(join(project, "bin/ko"), "exit 0");
  await symlink(join(project, "bin"), join(root, "link"));
  await symlink(join(tools, "ko"), join(shim, "ko"));

  const pane = { KO_SOCKET: "/s", KO_PANE: "pane_1", KO_PANE_TOKEN: "token" };
  for (const shell of ["/bin/sh", "/bin/dash"].filter(existsSync)) {
    const run = (path: string[], env: object = pane) => spawnSync(shell, [join(app, "bin/koapp"), "dashboard"],
      { cwd: project, env: { PATH: path.join(":"), ...env }, encoding: "utf8" });
    const ran = run([tools]);
    assert.equal(ran.stderr, "");
    assert.equal(ran.stdout, [join(tools, "ko"), node, join(app, "dashboard-gate.ts"), join(app, "dashboard-host.ts"), ""].join("\n"));
    const refused = (path: string[], text: RegExp, env?: object) => {
      const reply = run(path, env);
      assert.equal(reply.status, 1);
      assert.match(reply.stderr, text);
      assert.equal(reply.stderr.split("\n").length, 2, reply.stderr);
    };
    refused([tools], /in a pane of ko/, {});
    refused([old], /no ko on PATH/);
    await symlink(join(tools, "ko"), join(old, "ko"));
    await symlink(join(tools, "ko"), join(broken, "ko"));
    await script(join(broken, "older/ko"), "exit 124");
    refused([join(broken, "older"), tools], /older than ko 0\.7\.11/);
    refused([old], /is Node 22/);
    refused([broken], /did not run as Node/);
    await rm(join(old, "ko"));
    await rm(join(broken, "ko"));
    refused([join(project, "bin"), tools], /ko on PATH is inside the current directory/);
    refused([join(root, "link"), tools], /ko on PATH is inside the current directory/);
    refused(["bin", tools], /ko on PATH is (not an absolute path|inside the current directory)/);
    const home = run([join(project, "bin"), tools], { ...pane, HOME: project });
    assert.match(home.stderr, /did not run as Node|is not Node/);
    await rm(join(project, "bin/ko"));
    refused([join(project, "bin"), tools], /node on PATH is inside the current directory/);
    // A shim with `env bash` takes bash from PATH.
    const marker = join(root, "ran");
    await rm(marker, { force: true });
    await rm(join(project, "bin/node"));
    await script(join(project, "bin/bash"), `: > '${marker}'; exit 1`);
    await writeFile(join(shim, "node"), `#!/usr/bin/env bash\nexec '${node}' "$@"\n`, { mode: 0o755 });
    run([join(project, "bin"), shim, "/usr/bin", "/bin"]);
    assert.equal(existsSync(marker), false, "the bash of the project ran");
    await rm(join(project, "bin/bash"));
    await script(join(project, "bin/node"), "exit 0");
    await script(join(project, "bin/ko"), "exit 0");
  }
});
