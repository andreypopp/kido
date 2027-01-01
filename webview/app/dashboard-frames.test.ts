import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createControl } from "node:net";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { appEnvironment, frames, NotStarted } from "./dashboard-frames.ts";
import { eventParser, frameStreams } from "./dashboard/streams.ts";

// A child of a frame: it serves a socket, and `/drop` lets it go as a restart does.
const child = `
const { createConnection } = require("node:net");
const { createServer } = require("node:http");
const { existsSync, mkdtempSync } = require("node:fs");
const { join } = require("node:path");
if (process.argv[2] === "broken") { process.stderr.write("no such module\\n"); process.exit(1); }
const gate = process.argv[2];
let control, streams = [], cancelled;
const feeds = new Map();
const closed = new Promise(resolve => { cancelled = resolve; });
function connect(generation) {
  const socket = join(mkdtempSync(join(__dirname, "s-")), "s");
  const server = createServer(async (request, response) => {
    if (request.url === "/restart") {
      // A restart tells the host, and closes the server before the control connection.
      control.write(JSON.stringify({ restarting: true }) + "\\n");
      server.close();
      response.end("restarting");
      const poll = setInterval(() => { if (existsSync(gate + "-2")) { clearInterval(poll); connect(generation + 1); } }, 10);
    } else if (request.url === "/drop") {
      for (const stream of streams.splice(0)) stream.end();
      control.once("close", () => {
        response.end("dropped");
        const poll = setInterval(() => { if (existsSync(gate)) { clearInterval(poll); connect(generation + 1); } }, 10);
      });
      control.end();
    } else if (request.url.startsWith("/@rpc/@dev?")) {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write("data: open\\n\\n");
      streams.push(response);
    } else if (request.url.startsWith("/sse")) {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.flushHeaders();
      streams.push(response);
      if (request.headers["ko-person"]) response.write("data: " + request.headers["ko-person"] + "\\n\\n");
      feeds.set(request.url, { response, closed: new Promise(resolve => response.once("close", resolve)) });
    } else if (request.url.startsWith("/feed")) {
      const parts = [];
      for await (const part of request) parts.push(part);
      feeds.get(request.url.slice(5)).response.write(Buffer.concat(parts), () => response.end("fed"));
    } else if (request.url.startsWith("/closed")) {
      await feeds.get(request.url.slice(7)).closed;
      response.end("closed");
    } else if (request.url === "/hang") {
      response.writeHead(200);
      response.write("begun");
      response.once("close", cancelled);
    } else if (request.url === "/cancelled") {
      await closed;
      response.end("cancelled");
    } else if (request.url === "/exit") {
      process.stderr.write("the app broke\\n");
      response.end("bye", () => process.exit(1));
    } else {
      let body = "";
      for await (const chunk of request) body += chunk;
      response.end(JSON.stringify({ generation, method: request.method, url: request.url, pane: request.headers["ko-pane"], person: request.headers["ko-person"], hop: request.headers.upgrade, body }));
    }
  });
  server.listen(socket, () => {
    control = createConnection(process.env.KO_APP_EMBED, () => control.write(JSON.stringify({ socket }) + "\\n"));
    control.resume();
  });
}
connect(1);
`;

async function fixture(t: TestContext) {
  const dir = await mkdtemp("/tmp/koapp-frames-test-");
  const script = join(dir, "child.cjs");
  await writeFile(script, child);
  const gate = join(dir, "gate");
  const app = frames({
    command: async id => ({ name: id, argv: [process.execPath, script, id === "broken" ? "broken" : gate], cwd: dir }),
    env: process.env,
    build: "b",
  });
  const server = createServer((incoming, response) => { if (!app.proxy(incoming, response)) response.writeHead(418).end(); });
  const path = join(dir, "s");
  server.listen(path);
  await once(server, "listening");
  t.after(async () => {
    await app.stopAll();
    server.closeAllConnections();
    server.close();
    await rm(dir, { recursive: true, force: true });
  });
  function open(url: string, method = "GET", headers: Record<string, string> = {}, body?: string | Buffer) {
    const sent = request({ socketPath: path, path: url, method, headers, agent: false });
    sent.on("error", () => {});
    // With a string body, Node writes the latin1 bytes of the headers as UTF-8.
    sent.end(typeof body === "string" ? Buffer.from(body) : body);
    return once(sent, "response").then(([response]) => response as IncomingMessage);
  }
  async function text(response: Promise<IncomingMessage>) {
    let all = "";
    for await (const chunk of await response) all += chunk;
    return all;
  }
  /** The shared stream of a page, one message at a time. */
  async function listen(page: string) {
    const response = await open(`/@app/@streams?page=${page}`);
    const found: unknown[] = [];
    let wake = () => {};
    const parse = eventParser((_type, data) => { found.push(JSON.parse(data)); wake(); });
    response.setEncoding("utf8").on("data", parse);
    return async () => {
      while (!found.length) await new Promise<void>(resolve => { wake = resolve; });
      return found.shift();
    };
  }
  const control = async (page: string, ops: object[], build = "b", headers: Record<string, string> = {}) => (await open(`/@app/@streams?page=${page}`, "POST",
    { "x-app-build": build, "content-type": "application/json", ...headers }, JSON.stringify(ops))).statusCode;
  return { app, gate, open, text, listen, control };
}

test("a launch serves through the proxy, waits over a restart and tells the page to load again", async t => {
  const { app, gate, open, text, listen, control } = await fixture(t);
  const id = await app.show("todo");
  assert.equal(await app.show("todo"), id);
  const base = `/@app/${id}`;
  const echo = JSON.parse(await text(open(`${base}/@rpc/a?b=1`, "POST", { "ko-pane": "pane_1", upgrade: "x", connection: "upgrade" }, "hello")));
  assert.deepEqual(echo, { generation: 1, method: "POST", url: "/@rpc/a?b=1", pane: "pane_1", body: "hello" });
  assert.equal((await open("/@app/none/")).statusCode, 404);

  const hang = await open(`${base}/hang`);
  await once(hang, "data");
  hang.destroy();
  assert.equal(await text(open(`${base}/cancelled`)), "cancelled");

  assert.equal(await text(open(`${base}/drop`)), "dropped");
  const waiting = text(open(`${base}/`));
  await writeFile(gate, "");
  assert.equal(JSON.parse(await waiting).generation, 2);
  const next = await listen("p");
  await control("p", [{ open: 1, path: `${base}/@rpc/@dev?b=1` }]);
  await next();
  await next();
  assert.equal(await text(open(`${base}/exit`)), "bye");
  // The app has ended when its build stream tells the page to load again.
  assert.deepEqual(await next(), { id: 1, text: "event: reload\ndata:\n\n" });
  const dead = await open(`${base}/`);
  assert.equal(dead.statusCode, 502);
  assert.equal(await text(Promise.resolve(dead)), "the app broke");
  // A build stream which opens after the end gets the reload too, and does not close for good.
  assert.deepEqual(await next(), { id: 1, end: true });
  await control("p", [{ open: 2, path: `${base}/@rpc/@dev?b=1` }]);
  assert.deepEqual(await next(), { id: 2, status: 200 });
  assert.deepEqual(await next(), { id: 2, text: "event: reload\ndata:\n\n" });
  assert.deepEqual(await next(), { id: 2, end: true });
  assert.notEqual(await app.show("todo"), id);
});

test("a request between the restart of an app and its close waits for the next process", async t => {
  const { app, gate, open, text } = await fixture(t);
  const base = `/@app/${await app.show("todo")}`;
  assert.equal(await text(open(`${base}/restart`)), "restarting");
  const waiting = text(open(`${base}/`));
  await writeFile(`${gate}-2`, "");
  assert.equal(JSON.parse(await waiting).generation, 2);
});

test("one stream carries the streams of the frames in order, and closes and ends them", async t => {
  const { app, gate, open, text, listen, control } = await fixture(t);
  const base = `/@app/${await app.show("todo")}`;
  const next = await listen("p");
  assert.equal(await control("p", [], "old"), 409);
  assert.equal(await control("gone", []), 404);
  assert.equal(await control("p", [{ open: 1, path: `${base}/sse1` }, { open: 2, path: `${base}/sse2` }, { open: 3, path: "/@app/none/sse" }]), 204);
  const opened = [await next(), await next(), await next(), await next()] as { id: number }[];
  assert.deepEqual(opened.sort((a, b) => a.id - b.id),
    [{ id: 1, status: 200 }, { id: 2, status: 200 }, { id: 3, status: 404 }, { id: 3, end: true }]);
  const feed = async (to: string, bytes: string | Buffer) => assert.equal(await text(open(`${base}/feed/${to}`, "POST", {}, bytes)), "fed");
  for (const [id, data] of [[1, "a"], [2, "b"], [1, "c"]] as const) {
    await feed(`sse${id}`, data);
    assert.deepEqual(await next(), { id, text: data });
  }
  const letter = Buffer.from("é");
  await feed("sse1", letter.subarray(0, 1));
  await feed("sse1", letter.subarray(1));
  assert.deepEqual(await next(), { id: 1, text: "é" });
  assert.equal(await control("p", [{ close: 2 }]), 204);
  assert.equal(await text(open(`${base}/closed/sse2`)), "closed");

  assert.equal(await control("p", [{ open: 4, path: `${base}/@rpc/@dev?b=1` }]), 204);
  assert.deepEqual(await next(), { id: 4, status: 200 });
  assert.deepEqual(await next(), { id: 4, text: "data: open\n\n" });
  assert.equal(await text(open(`${base}/drop`)), "dropped");
  assert.deepEqual(await next(), { id: 1, end: true });
  await writeFile(gate, "");
  assert.deepEqual(await next(), { id: 4, text: "event: reload\ndata:\n\n" });
  assert.deepEqual(await next(), { id: 4, end: true });
});

test("the app of a frame gets the person of the dashboard's page", async t => {
  const { app, open, text, listen, control } = await fixture(t);
  const base = `/@app/${await app.show("todo")}`;
  const person = Buffer.from('{"login":"ana","name":"Ana Lindström","owner":false}').toString("latin1");
  const echo = JSON.parse(await text(open(`${base}/@rpc/a`, "POST", { "ko-person": person })));
  assert.equal(echo.person, person);
  const next = await listen("p");
  assert.equal(await control("p", [{ open: 1, path: `${base}/sse1` }], "b", { "ko-person": person }), 204);
  assert.deepEqual(await next(), { id: 1, status: 200 });
  assert.deepEqual(await next(), { id: 1, text: `data: ${person}\n\n` });
});

test("a page which reads slowly holds its upstreams", async t => {
  const { app, open, text, control } = await fixture(t);
  const base = `/@app/${await app.show("todo")}`;
  const written: string[] = [];
  let wake = () => {};
  const page = Object.assign(new EventEmitter(), {
    writeHead() {}, flushHeaders() {}, destroy() {},
    write(message: string) { written.push(message); wake(); return !message.includes("first"); },
  });
  app.proxy({ url: "/@app/@streams?page=slow", method: "GET" } as IncomingMessage, page as unknown as ServerResponse);
  const has = async (part: string) => {
    while (!written.some(message => message.includes(part))) await new Promise<void>(resolve => { wake = resolve; });
  };
  await control("slow", [{ open: 1, path: `${base}/sse1` }]);
  await has("200");
  const feed = (data: string) => text(open(`${base}/feed/sse1`, "POST", {}, data));
  await feed("first");
  await has("first");
  await feed("second");
  await text(open(`${base}/`));
  assert.equal(written.some(message => message.includes("second")), false);
  page.emit("drain");
  await has("second");
  page.emit("close");
  assert.equal(await text(open(`${base}/closed/sse1`)), "closed");
});

test("the page reads the events of a stream in any parts", () => {
  const events: string[][] = [];
  const parse = eventParser((type, data) => events.push([type, data]));
  for (const part of ["event: x\r", "\ndata: a\r", "data:b\n\n: note\nid: 1\nretry: 5\nda", "ta:  c\r\r\n", "event: none\n\ndata\n\n"]) parse(part);
  assert.deepEqual(events, [["x", "a\nb"], ["message", " c"], ["message", ""]]);
});

test("an app which ends before it serves gives its error text", async t => {
  const { app } = await fixture(t);
  await assert.rejects(app.show("broken"), error => error instanceof NotStarted && error.message === "no such module");
});

test("an app of a frame ends when its control connection ends", { timeout: 20_000 }, async t => {
  const dir = await mkdtemp("/tmp/koapp-frames-test-");
  await writeFile(join(dir, "app.ts"), "document.body.textContent = 'APP';");
  const path = join(dir, "control.sock");
  const control = createControl().listen(path);
  await once(control, "listening");
  const connected = once(control, "connection");
  const child = spawn(process.execPath, [join(import.meta.dirname, "cli.ts"), "run", join(dir, "app.ts"), "--ko-page-only", "--ko-watch"],
    { cwd: dir, env: { HOME: dir, PATH: process.env.PATH, KO_APP_EMBED: path }, stdio: "ignore" });
  const exited = once(child, "exit");
  t.after(async () => {
    child.kill("SIGKILL");
    await exited;
    control.close();
    await rm(dir, { recursive: true, force: true });
  });
  const [socket] = await connected;
  // The app serves, so its view is there to end it.
  await once(socket, "data");
  socket.destroy();
  assert.deepEqual(await exited, [0, null]);
});

test("the children get the user's environment and the pane of the dashboard", () => {
  const user = Object.fromEntries(Object.entries({ PATH: "/usr/bin", NODE_OPTIONS: "-x", NODE_PATH: "/n", KO_APP_PORT: "1", KO_DASHBOARD_KO: "/ko",
    XDG_STATE_HOME: "/state/", EDITOR: "vi" }).map(([name, value]) => [`KO_DASHBOARD_ENV_${name}`, value]));
  Object.assign(user, { HOME: "/host" });
  assert.deepEqual(appEnvironment(user, { KO_SOCKET: "/s", KO_PANE: "pane_1", KO_PANE_TOKEN: "t", path: "/ko/bin" }),
    { EDITOR: "vi", XDG_STATE_HOME: "/state", PATH: "/ko/bin:/usr/bin", KO_SOCKET: "/s", KO_PANE: "pane_1", KO_PANE_TOKEN: "t" });
});

test("the streams which open again after a break go in parts below the host's limit", async t => {
  const bodies: string[] = [];
  const posted = new EventEmitter();
  let shared!: { onopen(): void };
  const location = { protocol: "ko:", host: "app", href: "ko://app/" };
  const globals = { location, __APP_BUILD__: "b",
    EventSource: class { constructor() { shared = this as never; } close() {} },
    fetch: async (_url: string, { body }: { body: string }) => { bodies.push(body); posted.emit("body"); return { ok: true }; } };
  const old = Object.fromEntries(Object.keys(globals).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  t.after(() => { for (const [name, value] of Object.entries(old)) value ? Object.defineProperty(globalThis, name, value) : delete (globalThis as Record<string, unknown>)[name]; });
  for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { value, configurable: true });
  const frame = frameStreams({ EventTarget, Event, MessageEvent, URL, DOMException, location } as never, "/@app/x");
  for (let i = 0; i < 40; i++) new frame.EventSource(`/@app/x/feed?${i}${"q".repeat(4000)}`);
  const ops = () => bodies.flatMap(body => JSON.parse(body) as { open: number }[]);
  shared.onopen();
  while (ops().length < 40) await once(posted, "body");
  assert.ok(bodies.every(body => body.length <= 65536), `${bodies.map(body => body.length)}`);
  assert.deepEqual(ops().map(op => op.open), ops().map(op => op.open).toSorted((a, b) => a - b));
  frame.close();
});
