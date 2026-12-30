import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer, Socket } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { paneClient } from "./pane-client.ts";
import { NoBrokerError } from "./pane.ts";
import { decodeFrame, encodeFrame, type ClientHello, type Request } from "./wire.ts";

const instance = "a".repeat(32);
const token = "b".repeat(32);
const pane = "pane_1";
const session = "session_1";
const database = "00000000-0000-4000-8000-000000000001";
const identity = { id: "00000000-0000-4000-8000-000000000002", name: "example" };
const hello = { type: "hello", version: 1, instance, session, pane, token } as const;

async function fixture(t: TestContext) {
  const root = await fs.mkdtemp(join(await fs.realpath("/tmp"), "pc-"));
  const ko = join(root, "ko");
  const layout = join(root, "layout");
  const stateHome = join(root, "state");
  const path = join(root, "broker");
  const controller = new AbortController();
  const facts = { ko, KO_SOCKET: join(root, "socket"), KO_PANE: pane, KO_PANE_TOKEN: token };
  const options = { stateHome, name: identity.name, signal: controller.signal, title: "", description: "pane" };
  const scopes: ReturnType<typeof paneClient>[] = [];
  const scope = () => {
    const client = paneClient(facts, options);
    scopes.push(client);
    return client;
  };
  const place = (id = session) => fs.writeFile(layout, JSON.stringify({
    revision: 1, panes: [{ id: pane, dead: null }],
    layout: { sessions: [{ id, state: "open", windows: [{ tree: { pane } }], floats: [] }] },
  }));
  await place();
  await fs.writeFile(ko, `#!${process.execPath}
const fs = require('node:fs');
if (process.argv[2] !== 'api' || process.env.KO_SOCKET !== ${JSON.stringify(facts.KO_SOCKET)} ||
    process.env.KO_PANE !== '${pane}' || process.env.KO_PANE_TOKEN !== '${token}') process.exit(2);
if (process.argv[3] === '/version') process.stdout.write('${JSON.stringify({ instance })}');
else if (process.argv[3] === '/layout') process.stdout.write(fs.readFileSync(${JSON.stringify(layout)}));
else process.exit(2);
`, { mode: 0o700 });

  const directory = `/tmp/koapp-${process.getuid!()}`;
  const endpoint = `${directory}/${instance}-${session}.sock`;
  let beforeStat: (() => Promise<void>) | undefined;
  const lstat = fs.lstat.bind(fs);
  t.mock.method(fs, "lstat", async (name: string, ...args: unknown[]) => {
    if (name === directory) {
      await beforeStat?.();
      name = root;
    } else if (name.startsWith(`${directory}/`)) {
      assert.equal(name, endpoint);
      name = path;
    }
    return Reflect.apply(lstat, fs, [name, ...args]);
  });
  const connect = Socket.prototype.connect;
  t.mock.method(Socket.prototype, "connect", function (this: Socket, args: [{ path: string }]) {
    assert.equal(args[0]?.path, endpoint);
    return Reflect.apply(connect, this, [{ path }]);
  });

  const peers: { socket: Socket; closed: Promise<void>; frames: (ClientHello | Request)[] }[] = [];
  let welcomePins = { database, session };
  let helloHook: ((socket: Socket) => boolean) | undefined;
  let requestHook: ((frame: Request, socket: Socket) => boolean) | undefined;
  const broker = createServer(socket => {
    socket.on("error", () => {});
    const closed = new Promise<void>(resolve => socket.once("close", resolve));
    const frames: (ClientHello | Request)[] = [];
    const connection = (peers.length + 1).toString(16).padStart(32, "0");
    peers.push({ socket, closed, frames });
    let phase: "pre_auth" | "established" = "pre_auth";
    createInterface({ input: socket }).on("error", () => {}).on("line", text => {
      const line = Buffer.from(`${text}\n`);
      if (!frames.length) {
        frames.push(decodeFrame("clientHello", line));
        if (!helloHook?.(socket)) socket.write(encodeFrame("serverHello", {
          type: "welcome", version: 1, instance, connection, ...welcomePins,
        }));
        return;
      }
      const frame = decodeFrame("request", line, phase);
      frames.push(frame);
      if (requestHook?.(frame, socket)) return;
      const { id } = frame;
      if (frame.type === "enroll") socket.write(encodeFrame("reply", { type: "enrolled", id, service: identity }, phase));
      else if (frame.type === "auth") {
        socket.write(encodeFrame("reply", { type: "authenticated", id, service: identity }, phase));
        phase = "established";
      } else assert.fail(`Unexpected request: ${frame.type}`);
    });
  });
  broker.listen(path);
  await once(broker, "listening");
  t.after(async () => {
    controller.abort();
    for (const peer of peers) peer.socket.destroy();
    await Promise.all(scopes.map(client => client.close()));
    await new Promise<void>(resolve => broker.close(() => resolve()));
    await fs.rm(root, { force: true, recursive: true });
  });
  return {
    peers, stateHome, scope, place, controller, options,
    welcome(overrides: Partial<typeof welcomePins> = {}) { welcomePins = { database, session, ...overrides }; },
    onStat(hook?: typeof beforeStat) { beforeStat = hook; },
    async leaveStaleSocket() {
      // close() removes the path which it listened on, so move the socket away and back.
      await fs.rename(path, `${path}.stale`);
      await new Promise<void>(resolve => broker.close(() => resolve()));
      await fs.rename(`${path}.stale`, path);
    },
    onHello(hook?: typeof helloHook) { helloHook = hook; },
    onRequest(hook?: typeof requestHook) { requestHook = hook; },
  };
}

const bounded = { timeout: 5000 };
const cancelled = { message: "Service operation cancelled." };

test("single flight uses one pane handshake for enrollment and auth; another scope and an explicit reopen use saved credentials", bounded, async t => {
  const f = await fixture(t);
  const client = f.scope();
  f.options.title = "mutated";
  f.options.description = "mutated";
  const caller = new AbortController();
  const abandoned = assert.rejects(client.get(caller.signal), cancelled);
  const retained = new AbortController();
  const [a, b] = [client.get(retained.signal), client.get()];
  caller.abort(token);
  await abandoned;
  const first = await a;
  assert.equal(await b, first);
  retained.abort();
  assert.equal(first.signal.aborted, false);
  assert.equal(await client.get(), first);
  assert.deepEqual(first.identity, identity);
  const [initial, enrolled, auth] = f.peers[0].frames;
  assert.deepEqual(initial, hello);
  assert.ok(enrolled?.type === "enroll" && auth?.type === "auth");
  assert.deepEqual(auth.credential, { service: identity, secret: enrolled.secret });
  assert.equal(auth.title, "");
  assert.equal(auth.description, "pane");
  Object.assign(f.options, { title: "", description: "pane" });
  const separate = await f.scope().get();
  assert.notEqual(separate, first);
  assert.deepEqual(f.peers[1].frames, [hello, { ...auth, id: 1 }]);
  await first.close();
  assert.notEqual(await client.get(), first);
  assert.deepEqual(f.peers[2].frames, [{ ...hello, database }, { ...auth, id: 1 }]);
  assert.equal(separate.signal.aborted, false);
});

test("checks pane welcome pins before credential access, and an observed move retires the scope", bounded, async t => {
  const f = await fixture(t);
  const client = f.scope();
  f.welcome({ session: "session_2" });
  await assert.rejects(client.get(), /welcome does not match/);
  await f.peers[0].closed;
  await assert.rejects(fs.access(f.stateHome), { code: "ENOENT" });
  assert.deepEqual(f.peers[0].frames, [hello]);
  f.welcome();
  const service = await client.get();
  await service.close();
  await fs.rename(f.stateHome, `${f.stateHome}-saved`);
  f.welcome({ database: identity.id });
  await assert.rejects(client.get(), { message: "Service broker welcome does not match the pane binding." });
  await f.peers[2].closed;
  await assert.rejects(fs.access(f.stateHome), { code: "ENOENT" });
  assert.deepEqual(f.peers[2].frames, [{ ...hello, database }]);
  await f.place("session_2");
  await assert.rejects(client.get(), { message: "Ko pane discovery identity changed or is no longer live." });
  await f.place();
  await assert.rejects(client.get(), { message: "Ko pane discovery scope has ended." });
  await assert.rejects(fs.access(f.stateHome), { code: "ENOENT" });
});

test("last waiter cancels discovery and hello; a later get starts a new attempt", bounded, async t => {
  const f = await fixture(t);
  const client = f.scope();
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const caller = new AbortController();
  f.onStat(async () => { reached.resolve(); await release.promise; });
  try {
    const rejected = assert.rejects(client.get(caller.signal), cancelled);
    await reached.promise;
    caller.abort();
    f.onStat();
    const seenHello = Promise.withResolvers<void>();
    f.onHello(() => { seenHello.resolve(); return true; });
    const opening = new AbortController();
    const rejectedHello = assert.rejects(client.get(opening.signal), cancelled);
    await rejected;
    release.resolve();
    await seenHello.promise;
    opening.abort();
    await rejectedHello;
    await f.peers[0].closed;
    assert.deepEqual(f.peers[0].frames, [hello]);
    f.onHello();
    assert.deepEqual((await client.get()).identity, identity);
    assert.deepEqual(f.peers[1].frames.map(frame => frame.type), ["hello", "enroll", "auth"]);
  } finally { release.resolve(); }
});

test("scope abort closes a pending hello and rejects all waiters", bounded, async t => {
  const f = await fixture(t);
  const client = f.scope();
  const seen = Promise.withResolvers<void>();
  f.onHello(() => { seen.resolve(); return true; });
  const closed = { message: "Service pane scope closed." };
  const first = assert.rejects(client.get(), closed);
  const second = assert.rejects(client.get(new AbortController().signal), closed);
  await seen.promise;
  f.controller.abort(new Error(token));
  await Promise.all([first, second, client.close(), f.peers[0].closed]);
  await assert.rejects(client.get(), closed);
  await assert.rejects(fs.access(f.stateHome), { code: "ENOENT" });
  assert.deepEqual(f.peers.map(peer => peer.frames), [[hello]]);
});

test("close drains abandoned credential publication and stops a queued reopen", bounded, async t => {
  const f = await fixture(t);
  const client = f.scope();
  const writing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let enrolled = false;
  const open = fs.open;
  t.mock.method(fs, "open", async (...args: Parameters<typeof open>) => {
    if (enrolled && args[1] === "wx") {
      writing.resolve();
      await release.promise;
    }
    return open(...args);
  });
  f.onRequest(frame => {
    if (frame.type === "enroll") enrolled = true;
    return false;
  });
  const caller = new AbortController();
  const rejected = assert.rejects(client.get(caller.signal), cancelled);
  try {
    await writing.promise;
    caller.abort();
    await rejected;
    const reopen = assert.rejects(client.get(), /scope closed/);
    await f.peers[0].closed;
    f.controller.abort();
    const closing = client.close();
    assert.equal(client.close(), closing);
    let closed = false;
    void closing.then(() => { closed = true; });
    await reopen;
    assert.equal(closed, false);
    release.resolve();
    await closing;
    const records = await fs.readdir(join(f.stateHome, "koapp", "credentials"), { recursive: true });
    assert.ok(records.some(path => path.endsWith("/saved/record")));
    assert.ok(!records.some(path => path.split("/").some(name => name.startsWith(".publish-"))));
    await assert.rejects(client.get(), /scope closed/);
    assert.deepEqual(f.peers.map(peer => peer.frames.map(frame => frame.type)), [["hello", "enroll"]]);
  } finally { release.resolve(); }
});

test("lost enrollment and mutation replies do not replay requests", bounded, async t => {
  const f = await fixture(t);
  const client = f.scope();
  f.onRequest((frame, socket) => {
    if (frame.type !== "enroll") return false;
    socket.end();
    return true;
  });
  await assert.rejects(client.get(), /disconnected/);
  const enrollment = f.peers[0].frames[1];
  assert.ok(enrollment?.type === "enroll");
  f.onRequest((frame, socket) => {
    if (frame.type !== "data") return false;
    assert.equal(frame.op.type, "execute");
    socket.end();
    return true;
  });
  const service = await client.get();
  assert.deepEqual(f.peers[1].frames[1], enrollment);
  await assert.rejects(service.execute("DELETE FROM notes", []), { kind: "unknown_outcome" });
  const next = await client.get();
  assert.notEqual(service, next);
  assert.deepEqual(f.peers.map(peer => peer.frames.map(frame => frame.type)), [
    ["hello", "enroll"], ["hello", "enroll", "auth", "data"], ["hello", "auth"],
  ]);
});

test("a stale socket means that no broker runs, and a later get tries again", bounded, async t => {
  const f = await fixture(t);
  const client = f.scope();
  await f.leaveStaleSocket();
  await assert.rejects(client.get(), NoBrokerError);
  await assert.rejects(client.get(), NoBrokerError);
});

test("rejects invalid explicit state paths and service names before discovery", () => {
  const facts = { ko: "/missing", KO_SOCKET: "/missing/socket", KO_PANE: pane, KO_PANE_TOKEN: token };
  const options = { stateHome: "/state", name: identity.name, signal: new AbortController().signal };
  for (const stateHome of ["", "relative", "/bad\0path", "/bad\ud800"]) {
    assert.throws(() => paneClient(facts, { ...options, stateHome }), /state path/);
  }
  assert.throws(() => paneClient(facts, { ...options, name: "not a name" }), /service name/);
  assert.throws(() => paneClient(facts, { ...options, title: "\ud800" }), /metadata/);
  assert.throws(() => paneClient(facts, { ...options, description: {} as string }), /metadata/);
});
