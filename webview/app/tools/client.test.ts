import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { createServer, Socket } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { serviceHost } from "../dashboard-services/host.ts";
import { authorize } from "../dashboard-trust.ts";
import { hostTools } from "./client.ts";
import { decodeFrame, encodeFrame, PRE_AUTH_BYTES, type ClientHello, type Reply, type Request, type ServerHello } from "./wire.ts";

const identity = { id: "00000000-0000-4000-8000-000000000001", name: "example" };
const pins = { instance: "a".repeat(32), session: "session_2", database: "00000000-0000-4000-8000-000000000002" };
const grant = "b".repeat(64);
const connectedAt = "2026-03-04T12:30:45.123Z";
const peerSecret = "do not show this remote detail";

type Peer = {
  socket: Socket;
  connection: string;
  closed: Promise<void>;
  send(reply: Reply): void;
};

async function fixture(t: TestContext) {
  const root = mkdtempSync(join(realpathSync("/tmp"), "kt-"));
  const servers: ReturnType<typeof createServer>[] = [];
  const peers: Peer[] = [];
  const controller = new AbortController();
  const disposers: (() => Promise<void>)[] = [];
  const scope = { signal: controller.signal, onDispose(fn: () => Promise<void>) { disposers.push(fn); } };
  const stateHome = join(root, "state");
  t.after(async () => {
    controller.abort();
    for (const peer of peers) peer.socket.destroy();
    await Promise.all(disposers.map(fn => fn()));
    await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
    rmSync(root, { force: true, recursive: true });
  });
  async function broker({
    hello, request, welcome = pins,
  }: {
    hello?: (frame: ClientHello, peer: Peer, line: Uint8Array) => void;
    request?: (frame: Request, peer: Peer) => boolean;
    welcome?: typeof pins;
  } = {}) {
    const binding = { ...pins, grant, stateHome, socket: join(root, `s${servers.length}`) };
    const frames: (ClientHello | Request)[][] = [];
    let savedSecret: string | undefined;
    const server = createServer(socket => {
      socket.on("error", () => {});
      const closed = new Promise<void>(resolve => socket.once("close", resolve));
      const connection = (peers.length + 1).toString(16).padStart(32, "0");
      let authenticated = false;
      let ready = false;
      const peer: Peer = { socket, connection, closed, send(reply) {
        socket.write(encodeFrame("reply", reply, authenticated ? "established" : "pre_auth"));
      } };
      peers.push(peer);
      const received: (ClientHello | Request)[] = [];
      frames.push(received);
      createInterface({ input: socket }).on("error", () => {}).on("line", text => {
        const line = Buffer.from(`${text}\n`);
        if (!received.length) {
          const frame = decodeFrame("clientHello", line);
          received.push(frame);
          assert.deepEqual(frame, { type: "host_hello", version: 1, grant });
          const reply: ServerHello = { type: "welcome", version: 1, connection, ...welcome };
          const bytes = encodeFrame("serverHello", reply);
          if (hello) hello(frame, peer, bytes);
          else socket.write(bytes);
          return;
        }
        const frame = decodeFrame("request", line, authenticated ? "established" : "pre_auth");
        assert.equal(frame.id, received.length);
        received.push(frame);
        if (request?.(frame, peer)) return;
        const { id } = frame;
        switch (frame.type) {
          case "enroll":
            savedSecret ??= frame.secret;
            assert.equal(frame.secret, savedSecret);
            peer.send({ type: "enrolled", id, service: identity });
            break;
          case "auth":
            assert.deepEqual(frame.credential.service, identity);
            if (savedSecret) assert.equal(frame.credential.secret, savedSecret);
            peer.send({ type: "authenticated", id, service: identity });
            authenticated = true;
            break;
          case "ready":
            ready = true;
            peer.send({ type: "ready", id });
            break;
          case "cancel":
            peer.send({ type: "cancel_ack", id });
            break;
          case "list_services":
            peer.send({ type: "services", id, rows: [connection, "f".repeat(32)].map(connection => ({
              ...identity, connection, ready, connected_at: connectedAt, title: "", description: "", tools: [],
            })) });
            break;
        }
      });
    });
    servers.push(server);
    server.listen(binding.socket);
    await once(server, "listening");
    return { binding, frames, tools: () => hostTools(binding, scope) };
  }
  return { root, stateHome, broker, controller, scope, peers, disposers };
}

const connect = (tools: ReturnType<typeof hostTools>) => tools.enrollAndConnect(identity.name);

function blockNextWrite(t: TestContext) {
  const write = Socket.prototype.write;
  const blocked = Promise.withResolvers<Socket>();
  const mock = t.mock.method(Socket.prototype, "write", function (this: Socket, bytes: Uint8Array) {
    mock.mock.restore();
    write.call(this, bytes);
    blocked.resolve(this);
    return false;
  });
  return blocked.promise;
}

test("host pins precede credential access, and socket paths cannot be truncated", async t => {
  const f = await fixture(t);
  for (const welcome of [{ ...pins, instance: "c".repeat(32) }, { ...pins, session: "session_3" }, { ...pins, database: identity.id }]) {
    const b = await f.broker({ welcome });
    await assert.rejects(connect(b.tools()), /welcome does not match/);
    await f.peers.at(-1)!.closed;
    assert.deepEqual(b.frames.map(frames => frames.map(frame => frame.type)), [["host_hello"]]);
    assert.equal(existsSync(f.stateHome), false);
  }
  const b = await f.broker();
  for (const socket of ["relative", b.binding.socket + "\0other", b.binding.socket + "x".repeat(108)]) {
    assert.throws(() => hostTools({ ...b.binding, socket }, f.scope), /^Error: Invalid service host paths\.$/);
  }
  assert.equal(f.peers.length, 3);
});

test("enroll, authenticate, explicitly ready and list; restart on a different socket with the saved credential", async t => {
  const f = await fixture(t);
  const b = await f.broker();
  const tools = b.tools();
  b.binding.grant = "c".repeat(64);
  const initial = await connect(tools);
  assert.deepEqual(initial.identity, identity);
  const before = await initial.listServices();
  assert.deepEqual(before.map(({ connection, id, connectedAt, ready }) => ({ connection, id, connectedAt, ready })),
    [f.peers[0].connection, "f".repeat(32)].map(connection => ({ connection, id: identity.id, connectedAt, ready: false })));
  await initial.ready();
  assert.equal((await initial.listServices())[0].ready, true);
  const other = await tools.enrollAndConnect(identity.name, { title: "", description: "" });
  assert.deepEqual(other.identity, identity);
  assert.notEqual((await other.listServices())[0].connection, before[0].connection);
  assert.deepEqual(b.frames[0].map(frame => frame.type), ["host_hello", "enroll", "auth", "list_services", "ready", "list_services"]);
  for (const frame of b.frames[0].slice(1, 3)) {
    assert.equal(Object.hasOwn(frame, "title"), false);
    assert.equal(Object.hasOwn(frame, "description"), false);
  }
  assert.deepEqual(b.frames[1][1], { ...b.frames[0][2], id: 1, title: "", description: "" });
  await Promise.all([initial.close(), initial.close(), other.close()]);
  const restarted = await f.broker({ welcome: { ...pins, session: "session_3" } });
  restarted.binding.session = "session_3";
  const service = await connect(restarted.tools());
  assert.deepEqual(restarted.frames[0], [b.frames[0][0], { ...b.frames[0][2], id: 1 }]);
  await service.close();
  await Promise.all(f.peers.map(peer => peer.closed));
});

test("lost enrollment reply preserves the pending secret for the next explicit call", async t => {
  const f = await fixture(t);
  let first = true;
  const b = await f.broker({ request(frame, peer) {
    if (frame.type !== "enroll" || !first) return false;
    first = false;
    peer.socket.end();
    return true;
  } });
  const tools = b.tools();
  await assert.rejects(connect(tools), /disconnected/);
  assert.equal(b.frames.length, 1);
  await (await connect(tools)).close();
  assert.deepEqual(b.frames[0][1], b.frames[1][1]);
  assert.equal(f.disposers.length, 1);
});

test("refusal and authentication errors are redacted; saved credentials are not replaced", async t => {
  const f = await fixture(t);
  const initial = await f.broker();
  await (await connect(initial.tools())).close();
  const refused = await f.broker({ hello(_frame, peer) {
    peer.socket.write(encodeFrame("serverHello", { type: "refused", kind: "refused", message: peerSecret }));
  } });
  await assert.rejects(connect(refused.tools()), /^Error: Service broker rejected the operation \(refused\)\.$/);
  for (const service of [undefined, { ...identity, id: pins.database }, { ...identity, name: "other" }]) {
    const b = await f.broker({ request(frame, peer) {
      assert.equal(frame.type, "auth");
      peer.send(service ? { type: "authenticated", id: frame.id, service }
        : { type: "error", id: frame.id, kind: "credential", message: peerSecret });
      return true;
    } });
    await assert.rejects(connect(b.tools()), service ? /^Error: Invalid service authentication identity\.$/
      : /^Error: Service broker rejected the operation \(credential\)\.$/);
    await f.peers.at(-1)!.closed;
    assert.deepEqual(b.frames.map(frames => frames.map(frame => frame.type)), [["host_hello", "auth"]]);
  }
  const missing = hostTools({ ...initial.binding, socket: join(f.root, "missing-secret-path") }, f.scope);
  await assert.rejects(connect(missing), /^Error: Service broker disconnected\.$/);
});

test("fragmented welcome completes; oversized, invalid UTF-8 and unsolicited input close the connection", async t => {
  const f = await fixture(t);
  const fragmented = await f.broker({ hello(_frame, peer, line) {
    peer.socket.write(line.subarray(0, 3), () => setImmediate(() => peer.socket.write(line.subarray(3))));
  } });
  await (await connect(fragmented.tools())).close();
  for (const output of [Buffer.alloc(PRE_AUTH_BYTES, 65), Buffer.from([255, 10]), Buffer.from("{}\n")]) {
    const b = await f.broker({ hello(_frame, peer) { peer.socket.write(output); } });
    await assert.rejects(connect(b.tools()), /^Error: Invalid service broker response\.$/);
    await f.peers.at(-1)!.closed;
  }
  const doubleWelcome = await f.broker({ hello(_frame, peer, line) { peer.socket.write(Buffer.concat([line, line])); } });
  await assert.rejects(connect(doubleWelcome.tools()), /^Error: Invalid service broker response\.$/);
  await f.peers.at(-1)!.closed;
  const idle = await f.broker();
  const idleService = await connect(idle.tools());
  f.peers.at(-1)!.send({ type: "ready", id: 3 });
  await f.peers.at(-1)!.closed;
  await assert.rejects(idleService.ready(), /^Error: Invalid service broker response\.$/);
  for (const kind of ["id", "type", "duplicate"]) {
    const b = await f.broker({ request(frame, peer) {
      if (frame.type !== "list_services") return false;
      const reply: Reply = kind === "id" ? { type: "services", id: frame.id + 1, rows: [] }
        : kind === "type" ? { type: "ready", id: frame.id } : { type: "services", id: frame.id, rows: [] };
      const bytes = encodeFrame("reply", reply, "established");
      peer.socket.write(kind === "duplicate" ? Buffer.concat([bytes, bytes]) : bytes);
      return true;
    } });
    const service = await connect(b.tools());
    if (kind === "duplicate") {
      await service.listServices().then(rows => assert.deepEqual(rows, []), error => {
        assert.match(String(error), /^Error: Invalid service broker response\.$/);
      });
    } else await assert.rejects(service.listServices(), /^Error: Invalid service broker response\.$/);
    await f.peers.at(-1)!.closed;
    await assert.rejects(service.ready(), /^Error: Invalid service broker response\.$/);
  }
});

test("abort of a completed acquisition or a new operation does not close the service", async t => {
  const f = await fixture(t);
  const b = await f.broker();
  const caller = new AbortController();
  const service = await b.tools().enrollAndConnect(identity.name, { signal: caller.signal });
  caller.abort(peerSecret);
  await assert.rejects(service.listServices({ signal: caller.signal }), /^Error: Service operation cancelled\.$/);
  await service.ready();
  await assert.rejects(service.ready({ signal: caller.signal }), /^Error: Service operation cancelled\.$/);
  assert.equal(service.signal.aborted, false);
  assert.deepEqual(b.frames[0].map(frame => frame.type), ["host_hello", "enroll", "auth", "ready"]);
});

test("caller and scope abort close pending handshakes without cancel frames", async t => {
  const f = await fixture(t);
  const hello = Promise.withResolvers<void>();
  const callerHello = Promise.withResolvers<void>();
  const callerBroker = await f.broker({ hello() { callerHello.resolve(); } });
  const stopped = new AbortController();
  const aborted = assert.rejects(callerBroker.tools().enrollAndConnect(identity.name, { signal: stopped.signal }),
    /^Error: Service connection closed\.$/);
  await callerHello.promise;
  stopped.abort(peerSecret);
  await aborted;
  await f.peers.at(-1)!.closed;
  const stalled = await f.broker({ hello() { hello.resolve(); } });
  const tools = stalled.tools();
  const connecting = assert.rejects(connect(tools), /^Error: Service connection closed\.$/);
  await hello.promise;
  f.controller.abort(peerSecret);
  await connecting;
  await Promise.all(f.disposers.map(fn => fn()));
  await Promise.all(f.peers.map(peer => peer.closed));
  await assert.rejects(connect(tools), /scope closed/);
  assert.deepEqual(callerBroker.frames[0].map(frame => frame.type), ["host_hello"]);
  assert.deepEqual(stalled.frames[0].map(frame => frame.type), ["host_hello"]);
});

test("a repeated Ready rejection does not retire the socket or reject a concurrent list", async t => {
  const f = await fixture(t);
  let ready = false;
  const b = await f.broker({ request(frame, peer) {
    if (frame.type !== "ready") return false;
    if (!ready) {
      ready = true;
      return false;
    }
    peer.send({ type: "error", id: frame.id, kind: "invalid", message: peerSecret });
    return true;
  } });
  const service = await connect(b.tools());
  await service.ready();
  const [, rows] = await Promise.all([
    assert.rejects(service.ready(), /^Error: Service broker rejected the operation \(invalid\)\.$/),
    service.listServices(),
  ]);
  assert.equal(rows[0].ready, true);
  assert.equal(service.signal.aborted, false);
  assert.equal(b.frames.length, 1);
});

test("one socket matches out-of-order replies across coalesced frames and split UTF-8", async t => {
  const f = await fixture(t);
  let readyId = 0;
  const b = await f.broker({ request(frame, peer) {
    if (frame.type === "ready") {
      readyId = frame.id;
      return true;
    }
    if (frame.type !== "list_services") return false;
    assert.ok(readyId);
    const bytes = Buffer.concat([
      encodeFrame("reply", { type: "services", id: frame.id, rows: [{
        ...identity, connection: peer.connection, connected_at: connectedAt,
        title: "筆記", description: "", ready: false, tools: [],
      }] }, "established"),
      encodeFrame("reply", { type: "ready", id: readyId }, "established"),
    ]);
    const cut = bytes.indexOf("筆") + 1;
    peer.socket.write(bytes.subarray(0, cut), () => setImmediate(() => peer.socket.write(bytes.subarray(cut))));
    return true;
  } });
  const service = await connect(b.tools());
  const [, rows] = await Promise.all([service.ready(), service.listServices()]);
  assert.deepEqual(rows.map(row => [row.connection, row.title]), [[f.peers[0].connection, "筆記"]]);
  assert.equal(f.peers.length, 1);
});

test("aborted lists settle locally but hold credit until their reply and acknowledgement", async t => {
  const f = await fixture(t);
  const full = Promise.withResolvers<void>();
  const cancellation = Promise.withResolvers<Extract<Request, { type: "cancel" }>>();
  const lists: number[] = [];
  const b = await f.broker({ request(frame) {
    if (frame.type === "cancel") {
      cancellation.resolve(frame);
      return true;
    }
    if (frame.type !== "list_services") return false;
    lists.push(frame.id);
    if (lists.length === 32) full.resolve();
    return true;
  } });
  const service = await connect(b.tools());
  const caller = new AbortController();
  const listing = assert.rejects(service.listServices({ signal: caller.signal }), /^Error: Service operation cancelled\.$/);
  const remaining = Array.from({ length: 31 }, () => service.listServices());
  const peer = f.peers[0];
  await full.promise;
  await assert.rejects(service.ready(), /connection is busy/);
  caller.abort(peerSecret);
  await listing;
  const cancel = await cancellation.promise;
  assert.equal(cancel.target, lists[0]);
  assert.equal(cancel.id, lists[31] + 1);
  const original = encodeFrame("reply", { type: "services", id: lists[0], rows: [] }, "established");
  const ack = encodeFrame("reply", { type: "cancel_ack", id: cancel.id }, "established");
  const completed = (id: number) => encodeFrame("reply", { type: "services", id, rows: [] }, "established");
  peer.socket.write(Buffer.concat([original, completed(lists[1]), ack.subarray(0, -1)]));
  assert.deepEqual(await remaining[0], []);
  const replacement = service.listServices();
  await assert.rejects(service.ready(), /connection is busy/);
  peer.socket.write(Buffer.concat([ack.subarray(-1), completed(lists[2])]));
  assert.deepEqual(await remaining[1], []);
  await Promise.all([service.ready(), service.ready()]);
  for (const id of lists.slice(3)) peer.send({ type: "services", id, rows: [] });
  assert.deepEqual(await Promise.all([...remaining, replacement]), Array.from({ length: 32 }, () => []));
  assert.equal(service.signal.aborted, false);
});

test("writer backpressure preserves FIFO and an unsent abort consumes no ID", async t => {
  const f = await fixture(t);
  const listing = Promise.withResolvers<number>();
  const b = await f.broker({ request(frame, peer) {
    if (frame.type === "list_services") {
      listing.resolve(frame.id);
      return true;
    }
    if (frame.type !== "cancel") return false;
    peer.send({ type: "cancel_ack", id: frame.id });
    peer.send({ type: "error", id: frame.target, kind: "cancelled", message: peerSecret });
    return true;
  } });
  const service = await connect(b.tools());
  const blocked = blockNextWrite(t);
  const first = new AbortController();
  const unsent = new AbortController();
  const current = assert.rejects(service.listServices({ signal: first.signal }), /operation cancelled/);
  const dropped = assert.rejects(service.ready({ signal: unsent.signal }), /operation cancelled/);
  const queued = service.ready();
  const id = await listing.promise;
  first.abort(peerSecret);
  unsent.abort(peerSecret);
  await Promise.all([current, dropped]);
  assert.deepEqual(b.frames[0].slice(3), [{ type: "list_services", id }]);
  (await blocked).emit("drain");
  await queued;
  await service.ready();
  assert.deepEqual(b.frames[0].slice(4), [
    { type: "ready", id: id + 1 }, { type: "cancel", id: id + 2, target: id }, { type: "ready", id: id + 3 },
  ]);
});

test("a queued timeout does not retire the socket or consume an ID", async t => {
  const f = await fixture(t);
  const b = await f.broker();
  const service = await connect(b.tools());
  const blocked = blockNextWrite(t);
  await service.ready();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = assert.rejects(service.ready(), /^Error: Service broker operation timed out\.$/);
  t.mock.timers.tick(10_000);
  await pending;
  assert.equal(service.signal.aborted, false);
  (await blocked).emit("drain");
  await service.ready();
  assert.deepEqual(b.frames[0].slice(3), [{ type: "ready", id: 3 }, { type: "ready", id: 4 }]);
});

test("Ready uses its original terminal outcome, not the abort or acknowledgement", async t => {
  const f = await fixture(t);
  for (const kind of ["success", "busy", "cancelled", "unknown_outcome", "lost"] as const) {
    const request = Promise.withResolvers<number>();
    const b = await f.broker({ request(frame, peer) {
      if (frame.type === "ready") {
        request.resolve(frame.id);
        return true;
      }
      if (frame.type !== "cancel") return false;
      peer.send({ type: "cancel_ack", id: frame.id });
      if (kind === "lost") peer.socket.end();
      else if (kind === "success") peer.send({ type: "ready", id: frame.target });
      else peer.send({ type: "error", id: frame.target, kind, message: peerSecret });
      return true;
    } });
    const service = await connect(b.tools());
    const caller = new AbortController();
    const result = service.ready({ signal: caller.signal });
    const outcome = kind === "success" ? result : assert.rejects(result, kind === "cancelled"
      ? /^Error: Service operation cancelled\.$/ : kind === "busy"
        ? /^Error: Service broker rejected the operation \(busy\)\.$/
        : { kind: "unknown_outcome", message: "Service operation outcome is unknown." });
    const id = await request.promise;
    caller.abort(peerSecret);
    await outcome;
    assert.equal(service.signal.aborted, kind === "lost");
    assert.deepEqual(b.frames[0].at(-1), { type: "cancel", id: id + 1, target: id });
    assert.equal(b.frames.length, 1);
    if (kind !== "lost") assert.equal((await service.listServices()).length, 2);
    await service.close();
  }
});

test("an acknowledgement mismatch retires only its connection and leaves Ready unconfirmed", async t => {
  const f = await fixture(t);
  const received = Promise.withResolvers<void>();
  const b = await f.broker({ request(frame, peer) {
    if (frame.type === "ready") {
      received.resolve();
      return true;
    }
    if (frame.type !== "cancel") return false;
    peer.send({ type: "cancel_ack", id: frame.target });
    return true;
  } });
  const tools = b.tools();
  const service = await connect(tools);
  const other = await connect(tools);
  const caller = new AbortController();
  const pending = assert.rejects(service.ready({ signal: caller.signal }), { kind: "unknown_outcome" });
  await received.promise;
  caller.abort(peerSecret);
  await pending;
  assert.match(String(service.signal.reason), /Invalid service broker response/);
  assert.equal((await other.listServices()).length, 2);
  assert.equal(b.frames.length, 2);
});

test("scope disposal closes a connection with an unconfirmed Ready and waits for its close", async t => {
  const f = await fixture(t);
  const received = Promise.withResolvers<void>();
  const b = await f.broker({ request(frame) {
    if (frame.type !== "ready") return false;
    received.resolve();
    return true;
  } });
  const service = await connect(b.tools());
  const pending = assert.rejects(service.ready(), { kind: "unknown_outcome" });
  await received.promise;
  await Promise.all(f.disposers.map(fn => fn()));
  await pending;
  await f.peers[0].closed;
  assert.equal(service.signal.aborted, true);
  assert.deepEqual(b.frames[0].map(frame => frame.type), ["host_hello", "enroll", "auth", "ready"]);
});

test("a lost acknowledgement retires the socket without replacing known Ready success", async t => {
  const f = await fixture(t);
  const request = Promise.withResolvers<void>();
  const b = await f.broker({ request(frame, peer) {
    if (frame.type === "ready") {
      request.resolve();
      return true;
    }
    if (frame.type !== "cancel") return false;
    peer.send({ type: "ready", id: frame.target });
    return true;
  } });
  const service = await connect(b.tools());
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const caller = new AbortController();
  const pending = service.ready({ signal: caller.signal });
  await request.promise;
  caller.abort(peerSecret);
  await pending;
  assert.equal(service.signal.aborted, false);
  t.mock.timers.tick(10_000);
  await assert.rejects(service.listServices(), /timed out/);
  await f.peers[0].closed;
  assert.equal(b.frames.length, 1);
});

test("a partial response expires at the request deadline and cannot become a later reply", async t => {
  const f = await fixture(t);
  const response = Promise.withResolvers<() => void>();
  const b = await f.broker({ request(frame, peer) {
    if (frame.type !== "list_services") return false;
    const reply = encodeFrame("reply", { type: "services", id: frame.id, rows: [] }, "established");
    peer.socket.write(reply.subarray(0, -1), () => response.resolve(() => { peer.socket.write(reply.subarray(-1)); }));
    return true;
  } });
  const service = await connect(b.tools());
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = assert.rejects(service.listServices(), /^Error: Service broker operation timed out\.$/);
  const late = await response.promise;
  t.mock.timers.tick(10_000);
  late();
  await pending;
  await assert.rejects(service.ready(), /timed out/);
  await f.peers[0].closed;
});

test("an unterminated welcome expires within the handshake deadline", async t => {
  const f = await fixture(t);
  const received = Promise.withResolvers<void>();
  const b = await f.broker({ hello(_frame, peer, bytes) {
    peer.socket.write(bytes.subarray(0, -1), () => received.resolve());
  } });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = assert.rejects(connect(b.tools()), /^Error: Service broker operation timed out\.$/);
  await received.promise;
  t.mock.timers.tick(5000);
  await pending;
  await f.peers[0].closed;
  assert.equal(existsSync(f.stateHome), false);
});

test("invalid JS signals do not open a socket or reserve a request", async t => {
  const f = await fixture(t);
  const b = await f.broker();
  const tools = b.tools();
  const signal = {} as AbortSignal;
  await assert.rejects(tools.enrollAndConnect(identity.name, { signal }), /^Error: Invalid service abort signal\.$/);
  const service = await connect(tools);
  await assert.rejects(service.listServices({ signal }), /^Error: Invalid service abort signal\.$/);
  await service.ready();
  await service.close();
  await f.peers[0].closed;
  assert.deepEqual(b.frames.map(frames => frames.map(frame => frame.type)), [["host_hello", "enroll", "auth", "ready"]]);
});

test("an expired dispatched request prevents a new write before the timer callback runs", async t => {
  const f = await fixture(t);
  let advance = 0;
  const clock = performance.now.bind(performance);
  t.mock.method(performance, "now", () => clock() + advance);
  for (const waitForDrain of [false, true]) {
    const received = Promise.withResolvers<void>();
    const b = await f.broker({ request(frame) {
      if (frame.type !== "list_services") return false;
      received.resolve();
      return true;
    } });
    const service = await connect(b.tools());
    const blocked = waitForDrain ? blockNextWrite(t) : undefined;
    const list = assert.rejects(service.listServices(), /timed out/);
    await received.promise;
    if (!waitForDrain) advance += 10_001;
    const ready = assert.rejects(service.ready(), /timed out/);
    if (blocked) {
      advance += 10_001;
      (await blocked).emit("drain");
    }
    await Promise.all([list, ready]);
    await f.peers.at(-1)!.closed;
    assert.deepEqual(b.frames[0].slice(-1).map(frame => frame.type), ["list_services"]);
  }
});

test("a partial reply cannot predict a request ID that has not been sent", async t => {
  const f = await fixture(t);
  const b = await f.broker({ request(frame, peer) {
    if (frame.type === "list_services") {
      const future = encodeFrame("reply", { type: "ready", id: frame.id + 1 }, "established");
      peer.socket.write(future.subarray(0, -1));
      return true;
    }
    if (frame.type !== "ready") return false;
    peer.socket.write("\n");
    return true;
  } });
  const service = await connect(b.tools());
  const blocked = blockNextWrite(t);
  const list = assert.rejects(service.listServices(), /Invalid service broker response/);
  const socket = await blocked;
  await once(socket, "data");
  const ready = assert.rejects(service.ready(), { kind: "unknown_outcome" });
  socket.emit("drain");
  await Promise.all([list, ready]);
  await f.peers[0].closed;
  assert.equal(b.frames[0].at(-1)?.type, "ready");
});

test("a reply cannot pass an expired monotonic deadline before the timer callback runs", async t => {
  const f = await fixture(t);
  let advance = 0;
  const clock = performance.now.bind(performance);
  t.mock.method(performance, "now", () => clock() + advance);
  const b = await f.broker({ request(frame, peer) {
    if (frame.type !== "list_services") return false;
    advance = 10_001;
    peer.send({ type: "services", id: frame.id, rows: [] });
    return true;
  } });
  const service = await connect(b.tools());
  await assert.rejects(service.listServices(), /^Error: Service broker operation timed out\.$/);
  await f.peers[0].closed;
});

test("scope disposal waits for a started credential write after the socket closes", async t => {
  const f = await fixture(t);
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
  const b = await f.broker({ request(frame) {
    if (frame.type === "enroll") enrolled = true;
    return false;
  } });
  const connecting = assert.rejects(connect(b.tools()), /^Error: Service connection closed\.$/);
  try {
    await writing.promise;
    f.controller.abort();
    let disposed = false;
    const closing = f.disposers[0]().then(() => { disposed = true; });
    await connecting;
    await f.peers[0].closed;
    assert.equal(disposed, false);
    release.resolve();
    await closing;
    assert.equal(disposed, true);
    assert.deepEqual(b.frames[0].map(frame => frame.type), ["host_hello", "enroll"]);
  } finally { release.resolve(); }
});

test("serviceHost disposes a real client connection when main fails", async t => {
  const f = await fixture(t);
  const b = await f.broker();
  const root = join(f.root, "project");
  const directory = join(root, ".koapp", "services");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "fail.ts"), `
    import { enrollAndConnect } from "ko:app/tools";
    export async function main() {
      const service = await enrollAndConnect("example");
      await service.ready();
      throw new Error("Startup failed after ready.");
    }
  `);
  const project = await authorize(root, { stateHome: f.stateHome, interactive: true,
    ask: async () => "once", handoff: async () => {} });
  assert.equal(project.type, "approved");
  let failures: string[] = [];
  const host = serviceHost(project, {
    tools: scope => hostTools(b.binding, scope),
    report(value) { failures = value.map(item => item.error); },
  });
  try {
    await host.scan();
    assert.deepEqual(failures, ["Startup failed after ready."]);
    assert.deepEqual(b.frames[0].map(frame => frame.type), ["host_hello", "enroll", "auth", "ready"]);
    await f.peers[0].closed;
  } finally { await host.close(); }
});
