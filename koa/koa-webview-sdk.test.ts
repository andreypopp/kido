import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { createServer } from "node:http";
import net from "node:net";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { webview, type Webview } from "../webview/index.ts";
import { makeFixture, pollUntil } from "./koa-agent-fixture.ts";

function urlOf(view: Webview): string {
  assert.ok(view.url);
  return view.url;
}

test("bridge readiness expires and removes its directory", { timeout: 5000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "webview-ready-"));
  const ko = join(dir, "ko");
  writeFileSync(ko, `#!/bin/sh\nprintf '%s' "$4" > '${dir}/socket'\nexec /bin/cat\n`, { mode: 0o700 });
  try {
    await assert.rejects(webview(createServer(), { ko, timeoutMs: 1000 }), /timed out/);
    const socket = readFileSync(join(dir, "socket"), "utf8");
    assert.equal(existsSync(dirname(socket)), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("browser takes the given port, or another one when it is taken", { timeout: 5000 }, async () => {
  const open = (port?: number) => webview(createServer((_req, res) => { res.end("ok"); }), { target: "browser", port });
  const first = await open(), url = urlOf(first), port = Number(new URL(url).port);
  const second = await open(port);
  assert.notEqual(urlOf(second), url);
  assert.equal(await (await fetch(urlOf(second))).text(), "ok");
  await second.close();
  await first.close();
  const third = await open(port);
  assert.equal(urlOf(third), url);
  await third.close();
});

test("browser checks every request origin", { timeout: 5000 }, async () => {
  let calls = 0;
  const app = createServer((_req, res) => { calls++; res.end("ok"); });
  app.on("upgrade", (_req, socket) => { calls++; socket.destroy(); });
  const view = await webview(app, { target: "browser" });
  const url = new URL(urlOf(view));
  const raw = (request: string) => new Promise<string>((resolve, reject) => {
    const socket = net.connect(Number(url.port), "127.0.0.1", () => socket.end(request));
    let data = "";
    socket.on("data", bytes => { data += bytes; }); socket.on("end", () => resolve(data)); socket.on("error", reject);
  });
  try {
    for (const origin of ["null", "https://foreign.example", `http://localhost:${url.port}`, `${url.origin}/`, `${url.origin}\r\nOrigin: ${url.origin}`]) {
      assert.equal((await fetch(urlOf(view), { method: "POST", headers: { Origin: origin.includes("\r") ? "null" : origin }, body: "bad" })).status, 403);
      assert.match(await raw(`GET / HTTP/1.1\r\nHost: ${url.host}\r\nOrigin: ${origin}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`), /403/);
    }
    assert.equal(calls, 0);
    const pipelined = await raw(`GET / HTTP/1.1\r\nHost: ${url.host}\r\nOrigin: null\r\n\r\nPOST / HTTP/1.1\r\nHost: ${url.host}\r\nOrigin: null\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    assert.match(pipelined, /403/); assert.equal(calls, 0);
    const second = await raw(`GET / HTTP/1.1\r\nHost: ${url.host}\r\n\r\nPOST / HTTP/1.1\r\nHost: ${url.host}\r\nOrigin: null\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    assert.match(second, /200 OK/); assert.match(second, /403 Forbidden/); assert.equal(calls, 1);
    assert.equal((await fetch(urlOf(view), { headers: { Origin: url.origin } })).status, 200);
    assert.equal((await fetch(urlOf(view))).status, 200);
    assert.equal(calls, 3);
  } finally { await view.close(); }
});

test("browser preserves a write-side EOF and handles an absent app", { timeout: 15000 }, async () => {
  let received = "";
  const app = createServer((request, response) => {
    request.on("data", bytes => { received += bytes; });
    request.on("end", () => response.end("after EOF ok"));
  });
  const wv = await webview(app, { target: "browser" });
  const url = new URL(urlOf(wv));
  const expected = `POST /eof HTTP/1.1\r\nHost: 127.0.0.1:${url.port}\r\nContent-Length: 4\r\n\r\nbody`;
  try {
    const response = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(Number(url.port), "127.0.0.1", () => socket.end(expected));
      let bytes = "";
      socket.on("data", chunk => { bytes += chunk; });
      socket.on("end", () => resolve(bytes));
      socket.on("error", reject);
    });
    assert.equal(received, "body");
    assert.match(response, /after EOF ok$/);
    await new Promise<void>(resolve => app.close(() => resolve()));
    await new Promise<void>((resolve, reject) => {
      const socket = net.connect(Number(url.port), "127.0.0.1", () => socket.write(`GET / HTTP/1.1\r\nHost: localhost:${url.port}\r\n\r\n`));
      socket.on("data", () => reject(new Error("absent app sent data")));
      socket.on("error", error => { if (Reflect.get(error, "code") !== "ECONNRESET") reject(error); });
      socket.on("close", () => resolve());
    });
  } finally {
    await wv.close();
    if (app.listening) await new Promise<void>(resolve => app.close(() => resolve()));
  }
});

test("browser forwards a complete large Connection close response", { timeout: 5000 }, async () => {
  const body = "0123456789abcdef".repeat(256 * 1024);
  const server = createServer((_req, response) => {
    response.writeHead(200, { "Connection": "close", "Content-Length": Buffer.byteLength(body) });
    response.end(body);
  });
  const wv = await webview(server, { target: "browser" });
  try {
    assert.equal(await (await fetch(urlOf(wv))).text(), body);
  } finally {
    await wv.close();
  }
});

test("browser close drains an in-flight response to a slow reader", { timeout: 5000 }, async () => {
  const body = "0123456789abcdef".repeat(256 * 1024);
  let started: () => void = () => {};
  const requested = new Promise<void>(resolve => { started = resolve; });
  const server = createServer((_req, response) => { response.end(body); started(); });
  const wv = await webview(server, { target: "browser" });
  const url = new URL(urlOf(wv));
  const socket = net.connect(Number(url.port), "127.0.0.1", () => socket.write(`GET / HTTP/1.1\r\nHost: localhost:${url.port}\r\n\r\n`));
  socket.pause();
  let received = "";
  const ended = new Promise<void>((resolve, reject) => {
    socket.on("data", bytes => { received += bytes; });
    socket.on("end", resolve);
    socket.on("error", reject);
    socket.on("close", () => resolve());
  });
  try {
    await requested;
    const closing = wv.close();
    socket.resume();
    await ended;
    await closing;
    assert.equal(received.slice(received.indexOf("\r\n\r\n") + 4), body);
  } finally {
    socket.destroy();
    await wv.close();
  }
});

test("browser close does not wait for an opener", { timeout: 15000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "webview-blocked-open-"));
  const gate = join(dir, "gate");
  writeFileSync(join(dir, process.platform === "darwin" ? "open" : "xdg-open"), `#!${process.execPath}\nconst { connect } = require("node:net"); const socket = connect(process.env.OPEN_GATE); socket.on("data", () => socket.end());\n`, { mode: 0o700 });
  const script = `
    import assert from "node:assert/strict";
    import { existsSync } from "node:fs";
    import { dirname } from "node:path";
    import { createServer, connect } from "node:net";
    import { webview } from ${JSON.stringify(new URL("../webview/index.ts", import.meta.url).href)};
    const gate = createServer();
    await new Promise(resolve => gate.listen(process.env.OPEN_GATE, resolve));
    const started = new Promise(resolve => gate.once("connection", resolve));
    const app = (await import("node:http")).createServer();
    const wv = await webview(app, { target: "browser" });
    const socketPath = app.address();
    const port = Number(new URL(wv.url).port);
    const forwarded = connect(port, "127.0.0.1");
    await new Promise(resolve => forwarded.once("connect", resolve));
    const disconnected = new Promise(resolve => forwarded.once("close", resolve));
    const showing = assert.rejects(wv.show(), /closed/);
    const opener = await started;
    try {
      await wv.close();
      await disconnected;
      assert.equal(existsSync(dirname(socketPath)), false);
      await assert.rejects(fetch(wv.url));
      assert.equal(wv.shown, false);
    } finally { opener.end("release"); }
    await showing;
    assert.equal(wv.shown, false);
    await assert.rejects(wv.show(), /closed/);
    await new Promise(resolve => gate.close(resolve));
  `;
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, PATH: dir, OPEN_GATE: gate }, stdio: ["ignore", "ignore", "pipe"] });
      let error = "";
      child.stderr.on("data", bytes => { error += bytes; });
      child.once("error", reject);
      child.once("close", code => code === 0 ? resolve() : reject(new Error(error)));
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("webview SDK uses the supplied pane environment", { timeout: 5000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "webview-pane-"));
  const ko = join(dir, "ko");
  const log = join(dir, "calls");
  writeFileSync(ko, `#!/bin/sh
printf '%s %s\\n' "$KO_PANE" "$*" >> "$KO_TEST_LOG"
if [ "$1" = webview ]; then
  printf '%s\\n' '{"type":"surface","surface":{"type":"page","page":{"path":"/"},"serving":true}}' '{"type":"supported","supported":true}'
fi
exec /bin/cat >/dev/null
`, { mode: 0o700 });
  const script = `
    import assert from "node:assert/strict";
    import { readFileSync } from "node:fs";
    import { createServer } from "node:http";
    import { webview } from ${JSON.stringify(new URL("../webview/index.ts", import.meta.url).href)};
    const server = createServer();
    const view = await webview(server, { ko: process.env.KO_TEST_BIN, env: { ...process.env, KO_PANE: "pane_9" } });
    try {
      assert.ok(view);
      assert.equal(view.surface.type, "page");
      view.on("close", () => {});
      const log = () => readFileSync(process.env.KO_TEST_LOG, "utf8").trim().split("\\n");
      const deadline = Date.now() + 2000;
      while (log().length < 2 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
      assert.deepEqual(log(), ["pane_9 webview serve --socket " + server.address(), "pane_9 api --stream /panes/pane_9/messages"]);
    } finally { await view?.close(); }
  `;
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
        env: { ...process.env, KO_PANE: "pane_1", KO_TEST_BIN: ko, KO_TEST_LOG: log },
        stdio: ["pipe", "ignore", "pipe"], timeout: 4000,
      });
      let error = "";
      child.stderr.on("data", bytes => { error += bytes; });
      child.once("error", reject);
      child.once("close", (code, signal) => code === 0 ? resolve() : reject(new Error(error || `child exited with ${code ?? signal}`)));
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("webview SDK serves a remote pane and uses its lifetime", { timeout: 5000 }, async () => {
  const app = createServer();
  const surface = { type: "terminal" } as const;
  const actions: (string | undefined)[] = [];
  let status: (line: { type: "surface"; surface: typeof surface } | { type: "supported"; supported: boolean }) => void;
  const lifetime = Promise.withResolvers<() => void>();
  const view = await webview(app, { ko: join(tmpdir(), "missing-remote-ko", "ko"), target: {
    serve(socket: string) {
      assert.equal(app.address(), socket);
      status({ type: "surface", surface });
      status({ type: "supported", supported: true });
    },
    onStatus(listener: typeof status) { status = listener; },
    onEnd(listener: () => void) { lifetime.resolve(listener); },
    show(path: string) { actions.push(path); },
    hide() { actions.push(undefined); },
  } });
  try {
    assert.ok(view);
    assert.deepEqual(view.surface, surface);
    assert.equal(view.supported, true);
    await view.show("/remote");
    await view.hide();
    await view.show();
    assert.deepEqual(actions, ["/remote", undefined, "/"]);
    assert.equal(view.ended, false);
    const ended = new Promise<void>(resolve => view.on("end", resolve));
    (await lifetime.promise)();
    await ended;
    assert.equal(view.ended, true);
  } finally { await view?.close(); }
});

test("webview SDK support events, TTY, arguments, restart and close", async () => {
  const fx = makeFixture();
  const tty = process.stdout.isTTY;
  let wv: Webview | null = null;
  const app = createServer();
  try {
    delete process.env.KO_PANE;
    assert.equal(await webview(app), null);
    assert.match(readFileSync(join(fx.dir, "ko.jsonl"), "utf8"), /"webview","serve","--socket"/);
    process.env.KO_PANE = "pane_1";
    assert.equal(await webview(app, { ko: join(fx.dir, "missing") }), null);
    const refused = join(fx.dir, "refused");
    writeFileSync(refused, "#!/bin/sh\nprintf 'bridge refused\\n' >&2\nexit 1\n", { mode: 0o700 });
    await assert.rejects(webview(app, { ko: refused }), /bridge refused/);
    const flowing = process.stdin.readableFlowing;
    wv = await webview(app, { ko: join(fx.binDir, "ko") });
    assert.ok(wv);
    assert.deepEqual(wv.surface, { type: "terminal" });
    assert.equal(wv.ended, false);
    assert.equal(process.stdin.readableFlowing, flowing);
    assert.equal(wv.supported, false);
    const privateSocket = app.address(); assert.ok(typeof privateSocket === "string");
    assert.equal(statSync(dirname(privateSocket)).mode & 0o777, 0o700);
    const changes: boolean[] = [];
    const listener = (value: boolean) => { changes.push(value); };
    wv.on("supported", listener);
    fx.serve({ type: "supported", supported: true });
    await pollUntil(() => changes.length === 1);
    assert.equal(wv.supported, true);
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: false });
    await assert.rejects(wv.show(), /TTY/);
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
    assert.equal(wv.shown, false);
    await wv.hide();
    await Promise.all([wv.show("/page?q=1"), wv.show("/page?q=1")]);
    assert.equal(wv.shown, true);
    await wv.show("/a");
    await wv.show("/b");
    assert.equal(fx.webviewActions().length, 3);
    await wv.show("/b");
    assert.equal(fx.webviewActions().length, 3);
    await Promise.all([wv.hide(), wv.hide()]);
    assert.equal(wv.shown, false);
    await wv.show("/b");
    await wv.show();
    await wv.show();
    assert.deepEqual(fx.webviewActions(), ["enter", "enter", "enter", "leave", "enter", "enter"]);
    const args = readFileSync(join(fx.dir, "ko.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(args.filter(argv => argv[0] === "webview" && argv[1] === "enter"), [
      ["webview", "enter", "--path", "/page?q=1"],
      ["webview", "enter", "--path", "/a"],
      ["webview", "enter", "--path", "/b"],
      ["webview", "enter", "--path", "/b"],
      ["webview", "enter"],
    ]);
    process.env.KO_FAKE_SERVE_DROP = join(fx.dir, "serve-drop");
    const closingView = wv;
    let shutdownNotifications = 0;
    wv.on("supported", value => { if (!value) { shutdownNotifications++; void closingView.hide(); } });
    assert.equal(wv.supported, true);
    await wv.close();
    assert.equal(shutdownNotifications, 0);
    assert.equal(wv.shown, false);
    wv = await webview(app, { ko: join(fx.binDir, "ko") });
    assert.ok(wv);
    wv.on("supported", listener);
    changes.length = 0;
    writeFileSync(process.env.KO_FAKE_SERVE_DROP, "");
    await pollUntil(() => changes.includes(false) && changes.at(-1) === true);
    const socket = app.address(); assert.ok(typeof socket === "string");
    wv.off("supported", listener);
    await wv.close();
    assert.equal(existsSync(dirname(socket)), false);
    assert.equal(fx.webviewActions().at(-1), "leave");
    await wv.close();
  } finally {
    await wv?.close();
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: tty });
    await fx.restore();
  }
});
