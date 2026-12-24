import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFile, copyFile, cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { browserChild, buildId, sse } from "./app-fixture.ts";
import { bytes, call, upload } from "./client.ts";

test("the installed shelf lists, watches and transfers an image", async t => {
  const dir = await mkdtemp("/tmp/koapp-shelf-");
  const shelf = "app/examples/shelf";
  const out = join(dir, "out");
  t.after(() => rm(dir, { recursive: true, force: true }));
  await cp(join(import.meta.dirname, "examples/shelf"), join(dir, shelf), { recursive: true });
  await copyFile(join(import.meta.dirname, "../theme.css"), join(dir, "theme.css"));
  await writeFile(join(dir, "package.json"), '{"type":"module"}');
  const cli = (args: string[]) => promisify(execFile)(process.execPath, [join(import.meta.dirname, "cli.ts"), ...args], { cwd: dir, timeout: 5000 });
  await cli(["build", `${shelf}/page.ts`, "--name", "shelf", "--out", out]);
  const launcher = join(out, "bin/shelf");
  await assert.rejects(promisify(execFile)(launcher, ["extra"], { cwd: dir, timeout: 5000 }),
    { code: 124, stdout: "", stderr: /Extra positional argument: extra/ });
  await using child = browserChild(launcher, [], { cwd: dir, env: { SHELF_DIR: join(dir, "images") } });
  const origin = await child.address();
  const native = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (path: string, init?: RequestInit) => native(new URL(path, origin), {
    ...init, signal: AbortSignal.any([AbortSignal.timeout(5000), ...(init?.signal ? [init.signal] : [])]),
  }));
  const id = buildId(await (await fetch("/")).text());
  Object.defineProperty(globalThis, "__APP_BUILD__", { configurable: true, value: id });
  t.after(() => Reflect.deleteProperty(globalThis, "__APP_BUILD__"));
  const module = `${shelf}/shelf`;
  const list = call(module, "list");
  assert.deepEqual(await list(), []);
  const stream = sse(await fetch(`/@rpc/${module}/changes?a=[]&b=${id}`));
  try {
    assert.equal(await stream.frame(), 'data: {"count":0}');
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAIAAAUAAen63NgAAAAASUVORK5CYII=", "base64");
    const added = await upload(module, "add", [0])(new File([png], "one.png", { type: "image/png" }), AbortSignal.timeout(5000)) as { id: string };
    assert.equal(await stream.frame(), 'data: {"count":1}');
    assert.deepEqual(await list(), [{ id: added.id, name: "one.png", size: png.length }]);
    const blob = await bytes(module, "image")(added.id);
    assert.equal(blob.type, "image/png");
    assert.deepEqual(Buffer.from(await blob.arrayBuffer()), png);
    const context = sse(await fetch("/@rpc/@voice/context?location=/"));
    try {
      assert.equal(await context.frame(), 'data: "Images on the shelf: 1. one.png"');
      const request = await fetch("/@rpc/@voice/request", { method: "POST", headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({ location: "/", text: "Remove one.png" }) });
      assert.equal(await request.text(), [
        'data: {"type":"note","text":"The removal of one.png starts."}',
        'data: {"type":"say","text":"one.png is removed."}', "event: end\ndata:", "",
      ].join("\n\n"));
      assert.equal(await context.frame(), 'data: "Images on the shelf: 0."');
    } finally { await context.close(); }
  } finally { await stream.close(); }
  await appendFile(join(dir, `${shelf}/shelf.ts`), '\nconst count: number = "wrong";\n');
  await assert.rejects(cli(["check", `${shelf}/page.ts`]), { code: 1, stderr: /shelf\.ts.*Type 'string' is not assignable to type 'number'/ });
});
