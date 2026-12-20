import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { request } from "node:http";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { buildId, fakeBrowserPath, scratch, stub } from "./app-fixture.ts";
import { assemble, buildApp, checkApp, installApp, type AppOptions } from "./build.ts";

const exec = promisify(execFile);

async function lifecycle(t: TestContext) {
  const root = import.meta.dirname;
  const out = await scratch(t);
  const options = { root, entry: "testdata/app/lifecycle-page.ts", external: [], plugins: [], runtime: "bundled" } satisfies AppOptions;
  const built = await buildApp(options);
  assert.deepEqual(await checkApp(options, built), []);
  const build = await installApp({ out, name: "lifecycle" }, await assemble(options, built));
  const command = join(out, "bin/lifecycle");
  const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: out, PATH: `${out}:${fakeBrowserPath(out)}` };
  delete env.KO_PANE;
  delete env.KO_PANE_TOKEN;
  return { out, command, env, build };
}

test("the runtime starts and stops an app", { timeout: 30000, concurrency: 2 }, async t => {
  const { out, command, env, build } = await lifecycle(t);
  await writeFile(join(out, "ko"), `#!/bin/sh
case "$2" in
  serve) printf '%s\\n' "{\\"type\\":\\"surface\\",\\"surface\\":{\\"type\\":\\"$KO_TEST_SURFACE\\"}}" '{"type":"supported","supported":true}'; read -r line ;;
  leave) echo 'webview leave' ;;
esac
`, { mode: 0o755 });
  const hook = join(out, "hook.mjs");
  await writeFile(hook, `import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
if (process.env.KO_TEST_SURFACE === "terminal") Object.defineProperty(process.stdout, "isTTY", { value: true });
const create = http.createServer;
http.createServer = (...args) => {
  const server = create(...args);
  server.prependListener("request", req => {
    if (!req.socket.localAddress && req.url.startsWith("/@rpc/")) console.log("arrived", req.url.split("?")[0].split("/").at(-1));
  });
  return server;
};
syncBuiltinESMExports();
`);
  function start(t: TestContext, args: string[], { surface, openLog }: { surface?: "page" | "terminal"; openLog?: string } = {}) {
    const child = spawn(command, args, { env: { ...env, KO_PANE: surface ? "test-pane" : undefined,
      X: "1", APP_FAULT_MARK: join(out, "fault"), KO_TEST_SURFACE: surface, APP_OPEN_LOG: openLog, NODE_OPTIONS: `--import=${hook}` }, stdio: ["pipe", "pipe", "pipe"] });
    let output = "", errors = "";
    child.stdout.setEncoding("utf8").on("data", part => { output += part; });
    child.stderr.setEncoding("utf8").on("data", part => { errors += part; });
    const closed = once(child, "close");
    t.after(async () => { child.kill("SIGKILL"); await closed; });
    async function wait(pattern: RegExp) {
      const limit = AbortSignal.timeout(2000);
      while (!pattern.test(output)) {
        await Promise.race([once(child.stdout, "data", { signal: limit }), closed.then(() => {
          throw new Error(`Exited before ${pattern}: ${errors}`);
        })]);
      }
      return output.match(pattern)![0];
    }
    return { child, closed, wait, output: () => output, errors: () => errors };
  }
  await writeFile(join(out, 'lifecycle'), '#!/bin/sh\nprintf "replacement: %s %s\\n" "$1" "$APP_REPLACEMENT"\n', { mode: 0o755 });
  const deadline = t.test("restart survives the teardown deadline without leaving webview mode", async t => {
    const app = start(t, ['--mode=restart', 'first'], { surface: 'terminal' });
    await app.wait(/first restart/);
    app.child.kill("SIGINT");
    assert.deepEqual(await app.closed, [0, null], app.errors());
    assert.match(app.errors(), /timed out/i);
    assert.match(app.output(), /restart answer\nsecond restart\nfirst restart\nreplacement: first exec only/);
    assert.doesNotMatch(app.output(), /webview leave|replacement environment leaked/);
  });
  for (const [args, error] of [
    [["--unknown"], /unknown/i], [["--ko-unknown"], /ko-unknown/],
    [["--ko-watch"], /ko-watch/], [["--text"], /text/],
    [["--text", "-x"], /text/], [["-t", "-x"], /-t/], [["--text=a", "--text=b"], /text/],
    [["--flag=x"], /flag/], [["-fl"], /-fl/],
    [["-ttext"], /-ttext/], [["-t=text"], /-t=text/], [[], /first/],
  ] as const) await t.test(`refuses ${args.join(" ") || "missing positional"} before serving`, async () => {
    await assert.rejects(exec(command, args, { env, timeout: 2000 }), { code: 124, stdout: "", stderr: error });
  });
  for (const [name, error] of [
    ...["flag", "f", "help", "h", "ko-reserved", "first", "ab"].map(name => [name, new RegExp(`argument name: ${name}\\b`)] as const),
    ["two-positionals", /more than one argument spec/], ["order", /out of order/],
  ] as const) {
    await t.test(`refuses the conflicting name ${name} before serving`, async () => {
      await assert.rejects(exec(command, ["first"], { env: { ...env, APP_CONFLICT: name }, timeout: 2000 }),
        { code: 1, stdout: "", stderr: error });
    });
  }
  const help = await exec(command, ["--help"], { env, timeout: 2000 });
  for (const word of ["Flag", "Alias", "Text", "List", "Mode", "First", "Next", "Tail", "Other"]) assert.match(help.stdout, new RegExp(`${word} help`));
  assert.doesNotMatch(help.stdout, /http:\/\/|init-only|first init|\bX\b|\btake\b|--ko-host/);
  assert.equal((await exec(command, ["-h"], { env, timeout: 2000 })).stdout, help.stdout);

  await t.test("gives a taken variable only to the declaring init", async t => {
    const app = start(t, ["--mode=take", "first"], { surface: "page" });
    await app.wait(/second init/);
    assert.match(app.output(), /^taken \["1",null,"undefined"\]$/m);
    assert.match(app.output(), /^other taken \[\]$/m);
    app.child.stdin.end();
    assert.deepEqual(await app.closed, [0, null], app.errors());
  });

  const call = (url: string, name: string, args: string[] = []) => fetch(`${url}@rpc/testdata/app/lifecycle/${name}`, {
    method: "POST", headers: { "Content-Type": "application/json", "X-App-Build": build },
    body: JSON.stringify(args), signal: AbortSignal.timeout(2000),
  });
  await t.test("an init accessor reads the call owner and refuses a foreign signal", async t => {
    const app = start(t, ["--ko-browser", "first"]);
    const url = await app.wait(/http:\/\/127\.0\.0\.1:\d+\//);
    const result = await call(url, "access");
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), { value: "first", foreign: "refused" });
    await call(url, "quit");
    assert.deepEqual(await app.closed, [0, null]);
  });
  await t.test("shows the page before initializing and holds RPCs", async t => {
    const argv = ["--mode=wait", "--text=-x", "-f", "-a", "--a", "--list", "a", "-l", "b", "first", "--", "-next", "tail"];
    const app = start(t, ["--ko-browser", ...argv], { surface: "page", openLog: join(out, "opened") });
    const url = await app.wait(/http:\/\/127\.0\.0\.1:\d+\//);
    const request = (path: string, init?: RequestInit) => fetch(new URL(path, url), { ...init, signal: AbortSignal.timeout(2000) });
    await app.wait(/second init/);
    assert.equal(buildId(await (await request("/")).text()), build);
    const pending = call(url, "read");
    const stream = request(`/@rpc/testdata/app/lifecycle/events?a=[]&b=${build}`);
    await Promise.all([app.wait(/arrived read/), app.wait(/arrived events/)]);
    app.child.stdin.write("ready\n");
    const expected = { flag: true, a: true, text: "-x", list: ["a", "b"], first: "first", next: "-next", tail: ["tail"], argv };
    assert.deepEqual(JSON.parse(await (await pending).json()), expected);
    assert.equal(await (await stream).text(), `data: ${JSON.stringify(JSON.stringify(expected))}\n\nevent: end\ndata:\n\n`);
    assert.match(await (await call(url, "late")).text(), /onInit/);
    await call(url, "quit");
    assert.deepEqual(await app.closed, [0, null]);
    assert.deepEqual(app.output().split("\n").filter(line => /^(init-only|first |second )/.test(line)),
      ["init-only", "first init", "second init", "second user", "first user"]);
  });
  for (const [event, reason] of [["SIGTERM", "shutdown"], ["SIGINT", "user"], ["SIGHUP", "shutdown"], ["end", "shutdown"]] as const) {
    await t.test(event, async t => {
      const app = start(t, ["first"], { surface: event === "end" ? "page" : "terminal" });
      await app.wait(/second init/);
      if (event === "end") app.child.stdin.end(); else app.child.kill(event);
      assert.deepEqual(await app.closed, [0, null]);
      assert.match(app.output(), new RegExp(`second ${reason}\\nfirst ${reason}`));
      if (event !== "end") assert.match(app.output(), /webview leave/);
    });
  }
  await t.test('rejects a second init with a restart callback', async t => {
    const app = start(t, ['--mode=duplicate', 'first'], { surface: 'terminal' });
    assert.deepEqual(await app.closed, [1, null]);
    assert.match(app.errors(), /restart.*already registered/i);
    assert.match(app.output(), /second init\nfirst failed/);
    assert.doesNotMatch(app.output(), /second failed|restart answer|replacement:/);
  });
  await t.test("restart checks the command before waiting and cancels on rejection", async t => {
    const app = start(t, ["first"]);
    const url = await app.wait(/http:\/\/127\.0\.0\.1:\d+\//);
    assert.match(await (await call(url, "requestRestart", ["missing"])).json(), /lifecycle was not found on PATH/);
    assert.equal(await (await call(url, "requestRestart", ["cancel"])).json(), "queued");
    const read = await call(url, "read");
    assert.equal(read.status, 200);
    assert.equal(await (await call(url, "requestRestart", ["go"])).json(), "queued");
    assert.equal((await call(url, "read")).status, 200);
    assert.doesNotMatch(app.output(), /restart answer|first restart/);
    await call(url, "releaseRestart");
    assert.deepEqual(await app.closed, [0, null], app.errors());
    assert.match(app.output(), /restart answer\nsecond restart\nfirst restart\nreplacement: first exec only/);
  });
  await t.test("runs the fault hook for an uncaught own app fault", async t => {
    const app = start(t, ["--mode=fault", "first"]);
    assert.deepEqual(await app.closed, [1, null]);
    assert.match(app.errors(), /Error: Own app fault\n\s+at /);
    assert.equal(await readFile(join(out, "fault"), "utf8"), String(app.child.pid));
  });
  await t.test("reports a throwing restart callback without stopping", async t => {
    const app = start(t, ["--mode=throw-restart", "first"]);
    const url = await app.wait(/http:\/\/127\.0\.0\.1:\d+\//);
    const error = once(app.child.stderr, "data", { signal: AbortSignal.timeout(2000) });
    await call(url, "restartReady");
    await error;
    assert.equal(app.errors(), "Restart callback failed\n");
    assert.equal((await call(url, "read")).status, 200);
    await call(url, "quit");
    assert.deepEqual(await app.closed, [0, null], app.errors());
    assert.match(app.output(), /second user\nfirst user/);
  });
  for (const [mode, code, error] of [["fail", 1, /Init failed/], ["usage", 124, /Invalid combination/]] as const) {
    await t.test(`init rejects: ${mode}`, async t => {
      const app = start(t, [`--mode=${mode}`, "first"], { surface: "terminal" });
      assert.deepEqual(await app.closed, [code, null]);
      assert.match(app.output(), /first init\nfirst failed/);
      assert.match(app.errors(), error);
      assert.match(app.output(), /webview leave/);
    });
  }
  for (const mode of ["teardown", "held-fail"] as const) await t.test(`refuses RPC during ${mode}`, async t => {
    const app = start(t, [`--mode=${mode}`, "first"]);
    const url = await app.wait(/http:\/\/127\.0\.0\.1:\d+\//);
    await app.wait(/second init/);
    if (mode === "teardown") {
      app.child.kill("SIGTERM");
      await app.wait(/first shutdown/);
    }
    const response = call(url, "read");
    await app.wait(/arrived read/);
    if (mode === "held-fail") app.child.stdin.write("fail\n");
    assert.equal((await response).status, 503);
    if (mode === "teardown") app.child.stdin.write("done\n");
    assert.deepEqual(await app.closed, [mode === "held-fail" ? 1 : 0, null]);
  });
  await deadline;
});

test("attached trees clean up after the deadline and after a pending init", { timeout: 30000 }, async t => {
  const { command, env, build } = await lifecycle(t);
  const dir = await mkdtemp("/tmp/app-held-stop-");
  const socket = join(dir, "host.sock"), marker = join(dir, "exit");
  const host = spawn(command, [`--ko-host=${socket}`], { env: { ...env, TMPDIR: dir }, stdio: ["ignore", "ignore", "pipe"] });
  const closed = once(host, "close");
  let stderr = "";
  host.stderr.setEncoding("utf8").on("data", part => { stderr += part; });
  t.after(async () => { host.kill(); await closed; await rm(dir, { recursive: true, force: true }); });
  const listen = Date.now() + 5000;
  while (!(await stat(socket).catch(() => undefined))?.isSocket()) {
    assert.ok(host.exitCode === null && Date.now() < listen, stderr);
    await delay(10);
  }
  async function attach(pid: number, args: string[], env: Record<string, string>) {
    const link = stub(t, socket, { pid, args, env, cwd: dir });
    const opened = await link.read();
    assert.ok(opened?.type === "socket");
    link.send({ type: "surface", surface: { type: "page", page: { path: "/" }, serving: true } });
    link.send({ type: "supported", supported: true });
    return { ...link, path: opened.path };
  }
  const stopped = await attach(1001, ["--mode=attached-hang", "first"], { APP_EXIT_MARK: marker });
  const held = await attach(1002, ["other"], {});
  assert.deepEqual(await stopped.read(), { type: "output", data: "attached ready" });
  stopped.close();
  const end = Date.now() + 6500;
  while (!(await stat(marker).catch(() => undefined))) {
    assert.ok(Date.now() < end, `Exit hook did not run: ${stderr}`);
    await delay(20);
  }
  assert.equal(await readFile(marker, "utf8"), "cleaned");
  assert.equal(host.exitCode, null);
  const gate = join(dir, "gate"), lateStop = join(dir, "late-stop"), lateExit = join(dir, "late-exit");
  const late = await attach(1003, ["--mode=attached-init", "first"], { APP_INIT_GATE: gate, APP_STOP_MARK: lateStop, APP_EXIT_MARK: lateExit });
  assert.deepEqual(await late.read(), { type: "output", data: "init pending" });
  late.close();
  await late.closed;
  await writeFile(gate, "go");
  const lateDeadline = Date.now() + 5000;
  while (!(await stat(lateExit).catch(() => undefined))) {
    assert.ok(Date.now() < lateDeadline, `Pending init cleanup did not run: ${stderr}`);
    await delay(20);
  }
  assert.equal(await readFile(lateStop, "utf8"), "shutdown");
  assert.equal(await readFile(lateExit, "utf8"), "cleaned");
  const restartGate = join(dir, "restart-gate");
  const restarting = await attach(1004, ["--mode=attached-init", "first"], { APP_INIT_GATE: restartGate, X: "pending-value" });
  assert.deepEqual(await restarting.read(), { type: "output", data: "init pending" });
  await new Promise<void>((resolve, reject) => {
    const req = request({ socketPath: held.path, method: "POST", path: "/@rpc/testdata/app/lifecycle/restartReady",
      headers: { "Content-Type": "application/json", "X-App-Build": build }, signal: AbortSignal.timeout(2000) }, response => {
      response.resume().on("end", resolve).on("error", reject);
    });
    req.on("error", reject).end("[]");
  });
  const restartDeadline = Date.now() + 2000;
  while (await stat(socket).then(() => true, () => false)) {
    assert.ok(Date.now() < restartDeadline, stderr);
    await delay(10);
  }
  await writeFile(restartGate, "go");
  assert.equal((await held.read())?.type, "restart");
  const replacement = await restarting.read();
  assert.ok(replacement?.type === "restart");
  assert.deepEqual(replacement.args, ["first"]);
  assert.equal(replacement.env.X, "pending-value");
  assert.deepEqual(await closed, [0, null], stderr);
});
