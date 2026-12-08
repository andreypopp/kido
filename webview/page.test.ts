import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createServer } from "node:http";
import { webview } from "./index.ts";

test("browser surface is absent and stdin stays unread", { timeout: 5000 }, async () => {
  const flowing = process.stdin.readableFlowing;
  const view = await webview(createServer(), { target: "browser" });
  try {
    assert.equal(view.surface, undefined);
    assert.equal(view.ended, false);
    assert.equal(process.stdin.readableFlowing, flowing);
  } finally { await view.close(); }
});

test("page handshake precedes readiness and stdin end is one event", { timeout: 10000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "webview-page-"));
  const ko = join(dir, "ko");
  const calls = join(dir, "calls");
  writeFileSync(ko, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\nprintf '%s\\n' '{"type":"surface","surface":{"type":"page","serving":true}}' '{"type":"supported","supported":false}'\nexec /bin/cat >/dev/null\n`, { mode: 0o700 });
  const script = `
    import assert from "node:assert/strict";
    import { createServer } from "node:http";
    import { webview } from ${JSON.stringify(new URL("./index.ts", import.meta.url).href)};
    const view = await webview(createServer(), { ko: ${JSON.stringify(ko)} });
    assert.deepEqual(view.surface, { type: "page", serving: true });
    assert.equal(view.ended, false);
    assert.equal(view.shown, true);
    assert.equal(process.stdout.isTTY, undefined);
    await view.show("/ignored");
    await view.hide();
    assert.equal(view.shown, true);
    let ends = 0;
    view.on("end", () => { ends++; });
    const ended = new Promise(resolve => view.on("end", resolve));
    process.stdout.write("ready\\n");
    await ended;
    assert.equal(view.ended, true);
    assert.equal(ends, 1);
    let replayed = false;
    view.on("end", () => { replayed = true; });
    await Promise.resolve();
    assert.equal(replayed, false);
    await view.show();
    await view.close();
  `;
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: "pipe" });
      let stdout = "", stderr = "";
      child.stdout.on("data", bytes => { stdout += bytes; if (stdout.includes("ready\n")) child.stdin.end(); });
      child.stderr.on("data", bytes => { stderr += bytes; });
      child.once("error", reject);
      child.once("close", code => code === 0 ? resolve() : reject(new Error(stderr)));
    });
    const logged = readFileSync(calls, "utf8").trim().split("\n");
    assert.equal(logged.length, 1);
    assert.match(logged[0]!, /^webview serve --socket /);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
