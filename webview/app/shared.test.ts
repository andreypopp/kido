import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { promisify } from "node:util";
import { buildId, fakeBrowserPath, stub } from "./app-fixture.ts";
import { upload } from "./client.ts";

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
    ["webview", "attach", "--key", `${hash}:SHELF_KEY=v`, "--host-env", "SHELF_KEY", "--program", "shelf", "--", "x"]);
  const state = join(dir, ".local/state/shelf/generation");
  const key = async (extra: NodeJS.ProcessEnv = {}) =>
    (await exec(launcher, [], { env: { ...env, ...extra }, timeout: 5000 })).stdout.split("\n")[3]!.slice(`${hash}:SHELF_KEY=v`.length);
  assert.equal(await key({ KO_APP_GENERATION: "a.1" }), ":generation=a.1");
  await mkdir(join(state, ".."), { recursive: true });
  for (const [saved, expected] of [["b_2\n", ":generation=b_2"], ["b 2\n", ""], ["x".repeat(65), ""]] as const) {
    await writeFile(state, saved);
    assert.equal(await key(), expected);
  }
  await writeFile(state, "b_2");
  assert.equal(await key({ KO_APP_GENERATION: "a/1" }), ":generation=b_2");
  assert.equal(await key({ KO_APP_GENERATION: "a.1" }), ":generation=a.1");
  assert.equal(await key({ XDG_STATE_HOME: join(dir, "none") }), "");
  await rm(state);
  const pane = join(dir, "pane"), place = async (script: string, extra: NodeJS.ProcessEnv) => (await exec("/bin/sh", ["-c", `${script}; exec "$2"`, "sh", pane, launcher],
    { env: { ...env, ...extra, PATH: `${join(dir, "where")}:${env.PATH}` }, timeout: 5000 })).stdout.trim();
  await mkdir(join(dir, "where"));
  await writeFile(join(dir, "where/ko"), '#!/bin/sh\necho "$(/bin/pwd -P) ${KO_APP_CWD-unset}"\n', { mode: 0o700 });
  const real = await realpath(dir);
  for (const [script, to, expected] of [
    ['mkdir "$1"; cd "$1"; rm -r "$1"; mkdir "$1"', pane, join(real, "pane")], ['cd "$1"; rm -r "$1"', dir, real],
    ['mkdir "$1"; cd "$1"; rm -r "$1"', pane, "/"], ["cd /", dir, "/"],
  ] as const) assert.equal(await place(script, { KO_APP_CWD: to }), `${expected} unset`);
  await Promise.all(([ [[], undefined], [["--ko-browser"], env.KO_PANE] ] as const).map(async ([args, pane]) => {
    const child = spawn(launcher, [...args], { cwd: dir, env: { ...env, KO_PANE: pane }, stdio: ["ignore", "pipe", "pipe"] });
    const closed = once(child, "close");
    t.after(async () => { child.kill(); await closed; });
    const stdout = createInterface({ input: child.stdout });
    const [url] = await once(stdout, "line", { signal: AbortSignal.timeout(5000) });
    assert.match(url, /^http:\/\/127\.0\.0\.1:/);
    const build = buildId(await (await fetch(url)).text());
    const checked = await fetch(new URL(`/@rpc/${module}/prepare`, url), { method: "POST", body: '["own"]', signal: AbortSignal.timeout(5000),
      headers: { "Content-Type": "application/json", "X-App-Build": build } });
    assert.deepEqual(await checked.json(), []);
    child.kill();
    assert.deepEqual(await closed, [0, null]);
  }));
  async function boot(path = socket) {
    const child = spawn(launcher, [`--ko-host=${path}`], { cwd: dir, env: { ...env, PATH: fakeBrowserPath(dir) }, stdio: ["ignore", "ignore", "pipe"] });
    const closed = once(child, "close");
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", part => { stderr += part; });
    t.after(async () => { child.kill(); await closed; });
    const until = Date.now() + 5000;
    while (true) {
      const mode = await stat(path).then(info => info.mode & 0o777, () => undefined);
      if (mode === 0o600) return { closed, stderr: () => stderr };
      if (child.exitCode !== null || Date.now() >= until) throw Error(`Host did not listen: ${stderr}`);
      await setTimeout(10);
    }
  }
  let nextPid = 100;
  async function link(name: string, args: string[] = [], extra: Record<string, string> = {}, path = socket) {
    const pid = ++nextPid;
    const facts = { SHELF_DIR: `images-${name}`, LABEL: name, ...extra };
    const cwd = join(dir, name);
    await mkdir(cwd, { recursive: true });
    return { facts, args, pid, cwd, ...stub(t, path, { args, cwd, env: facts, pid }) };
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
  async function tree(name: string, args: string[] = [], extra: Record<string, string> = {}, path = socket) {
    const stub = await link(name, args, extra, path);
    const ready = await stub.read();
    assert.equal(ready?.type, "socket");
    assert.ok(ready?.type === "socket");
    stub.send({ type: "surface", surface: { type: "page", page: { path: "/" }, serving: true } });
    stub.send({ type: "supported", supported: true });
    const page = await rpc(ready.path, "/");
    assert.equal(page.status, 200);
    const build = buildId(await page.text());
    return { ...stub, build, path: ready.path, call: (name: string, ...args: string[]) => rpc(ready.path, `/@rpc/${module}/${name}`, {
      method: "POST", headers: { "Content-Type": "application/json", "X-App-Build": build }, body: JSON.stringify(args),
    }) };
  }
  const host = await boot();
  const [first, second] = await Promise.all([tree("first"), tree("second", ["--"])]);
  assert.equal(await (await first.call("pid")).json(), first.pid);
  assert.equal(await (await second.call("pid")).json(), second.pid);
  const fetchMock = t.mock.method(globalThis, "fetch", (path: string, init?: RequestInit) => rpc(first.path, path, init));
  Object.defineProperty(globalThis, "__APP_BUILD__", { configurable: true, value: first.build });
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
  const third = await tree("third"), leaving = await tree("leaving");
  assert.equal((await rpc(leaving.path, "/@rpc/@stop", { method: "POST", headers: { "Content-Type": "application/json", "X-App-Build": "any" } })).status, 204);
  assert.deepEqual(await leaving.read(), { type: "exit", code: 0, message: "" });
  await second.call("reopen").catch(() => undefined);
  for (const stub of [second, third]) {
    assert.deepEqual(await stub.read(), { type: "restart", args: stub.args, env: { ...stub.facts, KO_APP_CWD: stub.cwd } });
    await assert.rejects(stat(socket), { code: "ENOENT" });
  }
  assert.deepEqual(await host.closed, [0, null], host.stderr());
  const failing = await boot();
  const [a, b] = await Promise.all([tree("first"), tree("second")]);
  assert.equal(await (await b.call("pid")).json(), b.pid);
  await a.call("fault").catch(() => undefined);
  assert.deepEqual(await Promise.all([a.read(), b.read()]), [undefined, undefined]);
  assert.deepEqual(await failing.closed, [1, null]);
  assert.match(failing.stderr(), /Error: Shelf host fault\n\s+at /);
  for (const name of ["first", "second"]) {
    await assert.rejects(stat(join(dir, name, `images-${name}`, "fault")), { code: "ENOENT" });
  }
  const last = await boot();
  const only = await tree("first");
  only.close();
  assert.deepEqual(await last.closed, [0, null], last.stderr());

  const nextSocket = join(dir, "next.sock"), bin = join(dir, "next-bin");
  await mkdir(bin);
  await writeFile(join(bin, "ko"), `#!${process.execPath}
    if (process.argv[2] !== "webview") process.exit(0);
    const { NEXT_SOCKET, ...env } = process.env, args = process.argv.slice(process.argv.indexOf("--") + 1);
    if (!NEXT_SOCKET) { console.error("no host"); process.exit(1); }
    process.stdin.on("end", () => process.exit(0)).resume();
    const conn = require("node:net").connect(NEXT_SOCKET);
    conn.write(JSON.stringify({ type: "attach", args, cwd: process.cwd(), env, pid: process.pid }) + "\\n");
    require("node:readline").createInterface({ input: conn }).on("line", line => {
      const record = JSON.parse(line);
      if (record.type === "output") process.stdout.write(record.data);
      if (record.type === "exit") process.exit(record.code);
    });
  `, { mode: 0o700 });
  const [current, next] = await Promise.all([boot(), boot(nextSocket)]);
  const paneEnv = { KO_PANE: "pane_1", HOME: dir, PATH: `${bin}:${env.PATH}` };
  await symlink(join(dir, "bin"), join(dir, "first/tools"));
  const [moving, staying] = await Promise.all([tree("first", ["--"], { ...paneEnv, NEXT_SOCKET: nextSocket, PATH: `tools/../bin:${bin}:/usr/bin:/bin` }), tree("second", [], paneEnv)]);
  assert.deepEqual(await (await staying.call("prepare", "g2")).json(), [{ path: launcher, message: "no host" }]);
  assert.equal((await staying.call("prepare", "g 2")).status, 500);
  assert.deepEqual(await (await moving.call("prepare", "g2")).json(), []);
  for (const [args, facts, problem] of [
    [["extra"], {}, { path: join(dir, "share/shelf/server.js"), message: "Extra positional argument: extra" }],
    [[], { SHELF_DIR: launcher }, { path: launcher, message: "Not a directory" }],
  ] as const) {
    const check = await link("check", ["--ko-check", ...args], facts, nextSocket);
    const output = await check.read();
    assert.ok(output?.type === "output");
    assert.deepEqual(JSON.parse(output.data).map((found: { path: string; message: string }) => ({ ...found, path: found.path.replace("/bin/../", "/") })), [problem]);
    assert.deepEqual(await check.read(), { type: "exit", code: 1, message: "" });
  }
  const local = await tree("local", [], { ...paneEnv, PATH: `:${bin}:/usr/bin:/bin`, NEXT_SOCKET: nextSocket });
  await symlink(launcher, join(local.cwd, "shelf"));
  assert.deepEqual(await (await local.call("prepare", "g2")).json(), []);
  local.close();
  await local.closed;
  const deleted = await tree("deleted", [], { ...paneEnv, PATH: "bin:../bin" });
  await rm(deleted.cwd, { recursive: true });
  for (const method of ["prepare", "reload"]) assert.match(await (await deleted.call(method, "g2")).text(), /shelf was not found on PATH/);
  assert.equal(await (await deleted.call("pid")).json(), deleted.pid);
  deleted.close();
  await deleted.closed;
  await symlink(launcher, join(dir, "shelf"));
  const lost = await tree("lost", [], { ...paneEnv, PATH: ":bin" });
  assert.match(await (await lost.call("reload", "g2")).text(), /shelf was not found on PATH/);
  assert.equal((await lost.call("list")).status, 200);
  lost.close();
  await lost.closed;
  await moving.call("reload", "g2").catch(() => undefined);
  const moved = { type: "restart", args: ["--"], env: { ...moving.facts, KO_APP_CWD: moving.cwd, KO_APP_GENERATION: "g2" } } as const;
  assert.deepEqual(await moving.read(), moved);
  assert.equal(await readFile(state, "utf8"), "g2\n");
  assert.equal((await staying.call("list")).status, 200);
  const arrived = await tree("first", moved.args.slice(), moved.env, nextSocket);
  const attached = await link("check", ["--ko-check"], {}, nextSocket);
  assert.deepEqual(await attached.read(), { type: "output", data: "[]\n" });
  assert.deepEqual(await attached.read(), { type: "exit", code: 0, message: "" });
  await arrived.call("reopen").catch(() => undefined);
  assert.deepEqual(await arrived.read(), moved);
  assert.deepEqual(await next.closed, [0, null], next.stderr());
  await rm(staying.cwd, { recursive: true });
  await staying.call("reload", "g3").catch(() => undefined);
  assert.deepEqual(await staying.read(), { type: "restart", args: [], env: { ...staying.facts, KO_APP_CWD: dir, KO_APP_GENERATION: "g3" } });
  assert.deepEqual(await current.closed, [0, null], current.stderr());
});
