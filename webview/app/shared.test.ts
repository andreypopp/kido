import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { connect } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { promisify } from "node:util";
import type { components } from "../ko-api.d.ts";
import { buildId, fakeBrowserPath } from "./app-fixture.ts";
import { upload } from "./client.ts";

type Stub = components["schemas"]["AttachStub"];
type Host = components["schemas"]["AttachHost"];
const exec = promisify(execFile);

test("a shared shelf launcher and host serve independent trees", { timeout: 35000 }, async t => {
  const dir = await mkdtemp("/tmp/koapp-shared-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = "examples/shelf", module = `${source}/shelf`;
  await exec(process.execPath, [join(import.meta.dirname, "cli.ts"), "build", `${source}/page.ts`, "--name", "shelf", "--out", dir, "--ko-shared=SHELF_KEY"], { cwd: import.meta.dirname, timeout: 7000 });
  const launcher = join(dir, "bin/shelf"), socket = join(dir, "host.sock");
  const { server: hash } = JSON.parse(await readFile(join(dir, "share/shelf/build.json"), "utf8"));
  await writeFile(join(dir, "ko"), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o700 });
  const env = { PATH: `${dir}/bin:${dir}:${fakeBrowserPath(dir)}`, HOME: dir, TMPDIR: dir, SHELF_KEY: "v", KO_PANE: "pane_1" };
  assert.deepEqual((await exec(launcher, ["x"], { env, timeout: 5000 })).stdout.trim().split("\n"),
    ["webview", "attach", "--key", `${hash}:SHELF_KEY=v`, "--program", "shelf", "--", "x"]);
  for (const [args, pane] of [[[], undefined], [["--ko-browser"], env.KO_PANE]] as const) {
    const child = spawn(launcher, [...args], { cwd: dir, env: { ...env, KO_PANE: pane }, stdio: ["ignore", "pipe", "pipe"] });
    const closed = once(child, "close");
    t.after(async () => { child.kill(); await closed; });
    const stdout = createInterface({ input: child.stdout });
    const [url] = await once(stdout, "line", { signal: AbortSignal.timeout(5000) });
    assert.match(url, /^http:\/\/127\.0\.0\.1:/);
    child.kill();
    assert.deepEqual(await closed, [0, null]);
  }
  async function boot() {
    const child = spawn(launcher, [`--ko-host=${socket}`], { env, stdio: ["ignore", "ignore", "pipe"] });
    const closed = once(child, "close");
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", part => { stderr += part; });
    t.after(async () => { child.kill(); await closed; });
    const until = Date.now() + 5000;
    while (true) {
      const mode = await stat(socket).then(info => info.mode & 0o777, () => undefined);
      if (mode === 0o600) return { closed, stderr: () => stderr };
      if (child.exitCode !== null || Date.now() >= until) throw Error(`Host did not listen: ${stderr}`);
      await setTimeout(10);
    }
  }
  async function link(name: string, args: string[] = []) {
    const conn = connect(socket);
    t.after(() => { conn.destroy(); });
    const closed = once(conn, "close");
    const lines = createInterface({ input: conn })[Symbol.asyncIterator]();
    const send = (record: Stub) => conn.write(JSON.stringify(record) + "\n");
    const read = async (): Promise<Host | undefined> => {
      const timeout = new AbortController();
      try {
        return await Promise.race([lines.next().then(result => result.done ? undefined : JSON.parse(result.value)),
          setTimeout(5000, undefined, { signal: timeout.signal }).then(() => { throw Error(`No record for ${name}`); })]);
      } finally { timeout.abort(); }
    };
    const facts = { SHELF_DIR: `images-${name}`, LABEL: name };
    const cwd = join(dir, name);
    await mkdir(cwd, { recursive: true });
    send({ type: "attach", args, cwd, env: facts });
    return { facts, args, closed, close: () => conn.end(), read, send };
  }
  async function rpc(socketPath: string, path: string, init?: RequestInit): Promise<Response> {
    const body = init?.body == null ? undefined : Buffer.from(await new Response(init.body).arrayBuffer());
    const headers = Object.fromEntries(new Headers(init?.headers));
    if (body) headers["content-length"] = String(body.length);
    return new Promise((resolve, reject) => {
      const req = request({ socketPath, path, method: init?.method, signal: AbortSignal.timeout(5000), headers }, res => {
        const chunks: Buffer[] = [];
        res.on("data", chunk => chunks.push(chunk));
        res.on("error", reject).on("end", () => resolve(new Response(chunks.length ? Buffer.concat(chunks) : null, { status: res.statusCode! })));
      });
      req.on("error", reject).end(body);
    });
  }
  let build = "";
  async function tree(name: string, args: string[] = []) {
    const stub = await link(name, args);
    const ready = await stub.read();
    assert.equal(ready?.type, "socket");
    assert.ok(ready?.type === "socket");
    stub.send({ type: "surface", surface: { type: "page", page: { path: "/" }, serving: true } });
    stub.send({ type: "supported", supported: true });
    const page = await rpc(ready.path, "/");
    assert.equal(page.status, 200);
    build = buildId(await page.text());
    return { ...stub, path: ready.path, call: (name: string) => rpc(ready.path, `/@rpc/${module}/${name}`, {
      method: "POST", headers: { "Content-Type": "application/json", "X-App-Build": build }, body: "[]",
    }) };
  }
  const host = await boot();
  const first = await tree("first"), second = await tree("second", ["--"]);
  const fetchMock = t.mock.method(globalThis, "fetch", (path: string, init?: RequestInit) => rpc(first.path, path, init));
  Object.defineProperty(globalThis, "__APP_BUILD__", { configurable: true, value: build });
  t.after(() => Reflect.deleteProperty(globalThis, "__APP_BUILD__"));
  const { id } = await upload(module, "add", [0])(new File(["shelf image"], "one.png", { type: "image/png" })) as { id: string };
  fetchMock.mock.restore();
  assert.deepEqual(await (await first.call("list")).json(), [{ id, name: "one.png", size: 11 }]);
  assert.deepEqual(await (await second.call("list")).json(), []);
  assert.equal(await readFile(join(dir, "first", first.facts.SHELF_DIR, id, "image"), "utf8"), "shelf image");
  const bad = await link("bad", ["bad"]);
  const error = await bad.read();
  assert.equal(error?.type, "exit");
  assert.ok(error?.type === "exit" && error.code === 124);
  assert.match(error.message, /Extra positional argument/);
  const nested = await link("nested", ["--ko-host=/tmp/nested.sock"]);
  assert.deepEqual(await nested.read(), { type: "exit", code: 124, message: "Unknown runtime option: --ko-host" });
  const help = await link("help", ["--help"]);
  const output = await help.read();
  assert.ok(output?.type === "output");
  assert.match(output.data, /Usage:/);
  assert.deepEqual(await help.read(), { type: "exit", code: 0, message: "" });
  first.close();
  await first.closed;
  const until = Date.now() + 5000;
  while (await rpc(first.path, "/").then(() => true, () => false)) {
    assert.ok(Date.now() < until, "the first HTTP listener did not close");
    await setTimeout(10);
  }
  assert.equal((await second.call("list")).status, 200);
  const third = await tree("third");
  await second.call("reopen").catch(() => undefined);
  for (const stub of [second, third]) {
    assert.deepEqual(await stub.read(), { type: "restart", args: stub.args, env: stub.facts });
    await assert.rejects(stat(socket), { code: "ENOENT" });
  }
  assert.deepEqual(await host.closed, [0, null], host.stderr());
  const failing = await boot();
  const a = await tree("first"), b = await tree("second");
  await a.call("fault").catch(() => undefined);
  assert.deepEqual(await Promise.all([a.read(), b.read()]), [undefined, undefined]);
  assert.deepEqual(await failing.closed, [1, null]);
  assert.match(failing.stderr(), /Error: .*\n\s+at /);
  const last = await boot();
  const only = await tree("first");
  only.close();
  assert.deepEqual(await last.closed, [0, null], last.stderr());
});
