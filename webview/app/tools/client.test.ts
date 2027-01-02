import { setTimeout } from "node:timers/promises";
import { tableFunction } from "./functions.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { createServer, Socket } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { runInNewContext } from "node:vm";
import { serviceHost } from "../dashboard-services/host.ts";
import { authorize } from "../dashboard-trust.ts";
import { hostTools } from "./client.ts";
import type { DataResult, Definition } from "./data-wire.ts";
import { id, newId, obj, str, tool } from "./definitions.ts";
import { decodeFrame, encodeFrame, PRE_AUTH_BYTES, type ClientHello, type Reply, type Request, type ServerFrame, type ServerHello } from "./wire.ts";

const identity = { id: "00000000-0000-4000-8000-000000000001", name: "example" };
const pins = { instance: "a".repeat(32), session: "session_2", database: "00000000-0000-4000-8000-000000000002" };
const grant = "b".repeat(64);
const connectedAt = "2026-03-04T12:30:45.123Z";
const peerSecret = "do not show this remote detail";

type Peer = {
  socket: Socket;
  connection: string;
  closed: Promise<void>;
  send(reply: ServerFrame): void;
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
      let unrecorded = 0;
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
        assert.equal(frame.id, received.length + unrecorded);
        // Each start of a service defines its table functions, so the frames of a test leave it out.
        if (frame.type === "data" && frame.op.type === "functions") {
          unrecorded++;
          peer.send({ type: "data", id: frame.id, outcome: { type: "defined" } });
          return;
        }
        received.push(frame);
        if (request?.(frame, peer)) return;
        const { id } = frame;
        switch (frame.type) {
          case "invoke":
            assert.equal(frame.op.type, "register");
            peer.send({ type: "invoke", id, outcome: { type: "registered" } });
            break;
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

const reported = { onSecret() {} };
const connect = (tools: ReturnType<typeof hostTools>) => tools.connect(identity.name, reported);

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
  const other = await tools.connect(identity.name, { ...reported, title: "", description: "" });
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

test("refusal and authentication errors have the text of the broker; saved credentials are not replaced", async t => {
  const f = await fixture(t);
  const initial = await f.broker();
  await (await connect(initial.tools())).close();
  const refused = await f.broker({ hello(_frame, peer) {
    peer.socket.write(encodeFrame("serverHello", { type: "refused", kind: "refused", message: peerSecret }));
  } });
  await assert.rejects(connect(refused.tools()), /^Error: do not show this remote detail$/);
  for (const service of [undefined, { ...identity, id: pins.database }, { ...identity, name: "other" }]) {
    const b = await f.broker({ request(frame, peer) {
      assert.equal(frame.type, "auth");
      peer.send(service ? { type: "authenticated", id: frame.id, service }
        : { type: "error", id: frame.id, kind: "credential", message: peerSecret });
      return true;
    } });
    await assert.rejects(connect(b.tools()), service ? /^Error: Invalid service authentication identity\.$/
      : /^Error: do not show this remote detail$/);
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
  const service = await b.tools().connect(identity.name, { ...reported, signal: caller.signal });
  caller.abort(peerSecret);
  await assert.rejects(service.listServices({ signal: caller.signal }), /^Error: Service operation cancelled\.$/);
  await service.ready();
  await assert.rejects(service.ready({ signal: caller.signal }), /^Error: Service operation cancelled\.$/);
  assert.equal(service.signal.aborted, false);
  assert.deepEqual(b.frames[0].map(frame => frame.type), ["host_hello", "enroll", "auth", "ready"]);
});

test("after ready the service says that all its table functions can have other rows", async t => {
  const f = await fixture(t);
  const b = await f.broker({ request(frame, peer) {
    if (frame.type !== "data") return false;
    peer.send({ type: "data", id: frame.id, outcome: { type: "changed" } });
    return true;
  } });
  const service = await connect(b.tools());
  const none = () => tableFunction({ description: "", input: obj({}), output: obj({ n: str() }), run: () => [] });
  await service.defineFunctions({ issues: none(), pulls: none() });
  await service.ready();
  const [, , , ready, changed] = b.frames[0];
  assert.equal(ready!.type, "ready");
  assert.deepEqual(changed!.type === "data" && changed!.op, { type: "changed", functions: ["issues", "pulls"] });
  await service.close();
});

test("changed is sent while the writes of the window wait", async t => {
  const f = await fixture(t);
  const sent = Promise.withResolvers<void>();
  const b = await f.broker({ request(frame) {
    if (frame.type !== "data") return false;
    if (frame.op.type === "changed") sent.resolve();
    return true;
  } });
  const service = await connect(b.tools());
  await service.defineFunctions({ issues: tableFunction({ description: "", input: obj({}), output: obj({ n: str() }), run: () => [] }) });
  const waiting = Array.from({ length: 32 }, () => service.execute("SELECT 1").catch(() => {}));
  const changed = service.changed("issues").catch(() => {});
  await Promise.race([sent.promise, setTimeout(2000, undefined, { ref: false }).then(() => assert.fail("changed waits"))]);
  await service.close();
  await Promise.all([changed, ...waiting]);
});

test("caller and scope abort close pending handshakes without cancel frames", async t => {
  const f = await fixture(t);
  const hello = Promise.withResolvers<void>();
  const callerHello = Promise.withResolvers<void>();
  const callerBroker = await f.broker({ hello() { callerHello.resolve(); } });
  const stopped = new AbortController();
  const aborted = assert.rejects(callerBroker.tools().connect(identity.name, { ...reported, signal: stopped.signal }),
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

test("a refused Ready permits an explicit retry and does not reject a concurrent list", async t => {
  const f = await fixture(t);
  let refused = false;
  const b = await f.broker({ request(frame, peer) {
    if (frame.type !== "ready" || refused) return false;
    refused = true;
    peer.send({ type: "error", id: frame.id, kind: "invalid", message: peerSecret });
    return true;
  } });
  const service = await connect(b.tools());
  const [, rows] = await Promise.all([
    assert.rejects(service.ready(), /^Error: do not show this remote detail$/),
    service.listServices(),
  ]);
  assert.equal(rows[0].ready, false);
  await service.ready();
  await assert.rejects(service.ready(), /readiness once/);
  assert.equal((await service.listServices())[0].ready, true);
  assert.equal(b.frames[0].filter(frame => frame.type === "ready").length, 2);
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

test("aborted lists settle locally but hold their place until their reply and acknowledgement", async t => {
  const f = await fixture(t);
  const full = Promise.withResolvers<void>();
  const next = Promise.withResolvers<void>();
  const replaced = Promise.withResolvers<number>();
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
    if (lists.length === 33) next.resolve();
    if (lists.length === 34) replaced.resolve(frame.id);
    return true;
  } });
  const service = await connect(b.tools());
  const caller = new AbortController();
  const listing = assert.rejects(service.listServices({ signal: caller.signal }), /^Error: Service operation cancelled\.$/);
  const remaining = Array.from({ length: 31 }, () => service.listServices());
  const peer = f.peers[0];
  await full.promise;
  const queued = [service.listServices(), service.listServices()];
  caller.abort(peerSecret);
  await listing;
  const cancel = await cancellation.promise;
  assert.equal(cancel.target, lists[0]);
  assert.equal(cancel.id, lists[31]! + 1);
  const original = encodeFrame("reply", { type: "services", id: lists[0]!, rows: [] }, "established");
  const ack = encodeFrame("reply", { type: "cancel_ack", id: cancel.id }, "established");
  const completed = (id: number) => encodeFrame("reply", { type: "services", id, rows: [] }, "established");
  peer.socket.write(Buffer.concat([original, completed(lists[1]!), ack.subarray(0, -1)]));
  assert.deepEqual(await remaining[0], []);
  await next.promise;
  assert.equal(lists.length, 33);
  peer.socket.write(ack.subarray(-1));
  await replaced.promise;
  for (const id of lists.slice(2)) peer.send({ type: "services", id, rows: [] });
  assert.deepEqual(await Promise.all([...remaining, ...queued]), Array.from({ length: 33 }, () => []));
  assert.equal(service.signal.aborted, false);
});

test("an abort of a sent tables() rejects early and keeps the connection", async t => {
  const f = await fixture(t);
  const listed = Promise.withResolvers<number>();
  const cancelled = Promise.withResolvers<Extract<Request, { type: "cancel" }>>();
  let lists = 0;
  const b = await f.broker({ request(frame, peer) {
    if (frame.type === "cancel") cancelled.resolve(frame);
    else if (frame.type === "data" && frame.op.type === "tables") {
      if (lists++) peer.send({ type: "data", id: frame.id, outcome: { type: "tables", tables: [] } });
      else listed.resolve(frame.id);
    } else return false;
    return true;
  } });
  const service = await connect(b.tools());
  const caller = new AbortController();
  const rejected = assert.rejects(service.tables("", { signal: caller.signal }), /operation cancelled/);
  const id = await listed.promise;
  caller.abort();
  await rejected;
  const cancel = await cancelled.promise;
  assert.equal(cancel.target, id);
  f.peers[0].send({ type: "cancel_ack", id: cancel.id });
  f.peers[0].send({ type: "data", id, outcome: { type: "tables", tables: [] } });
  assert.deepEqual(await service.tables(), []);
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
    if (frame.type === "data") {
      assert.equal(frame.op.type, "execute");
      peer.send({ type: "data", id: frame.id, outcome: { type: "executed", result: emptyQuery } });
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
  const queued = service.execute("SELECT 1");
  const id = await listing.promise;
  first.abort(peerSecret);
  unsent.abort(peerSecret);
  await Promise.all([current, dropped]);
  assert.deepEqual(b.frames[0].slice(3), [{ type: "list_services", id }]);
  (await blocked).emit("drain");
  await queued;
  await service.ready();
  assert.deepEqual(b.frames[0].slice(4).map(frame => frame.type !== "host_hello" && frame.type !== "hello" && [frame.type, frame.id]), [
    ["data", id + 1], ["cancel", id + 2], ["ready", id + 3],
  ]);
});

test("a queued request waits for the socket without a time limit", async t => {
  const f = await fixture(t);
  const b = await f.broker();
  const service = await connect(b.tools());
  const blocked = blockNextWrite(t);
  await service.listServices();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = service.ready();
  t.mock.timers.tick(600_000);
  assert.equal(service.signal.aborted, false);
  (await blocked).emit("drain");
  await pending;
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
        ? /^Error: do not show this remote detail$/
        : { kind: "unknown_outcome", message: "Service operation outcome is unknown." });
    const id = await request.promise;
    caller.abort(peerSecret);
    await outcome;
    const retired = kind === "lost" || kind === "unknown_outcome";
    assert.equal(service.signal.aborted, retired);
    assert.deepEqual(b.frames[0].at(-1), { type: "cancel", id: id + 1, target: id });
    assert.equal(b.frames.length, 1);
    if (retired) await f.peers.at(-1)!.closed;
    else assert.equal((await service.listServices()).length, 2);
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
  t.mock.timers.tick(14_999);
  assert.equal(service.signal.aborted, false);
  t.mock.timers.tick(1);
  await assert.rejects(service.listServices(), /timed out/);
  await f.peers[0].closed;
  assert.equal(b.frames.length, 1);
});

test("a partial response waits without a time limit", async t => {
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
  const pending = service.listServices();
  const late = await response.promise;
  t.mock.timers.tick(600_000);
  late();
  assert.deepEqual(await pending, []);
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
  await assert.rejects(tools.connect(identity.name, { ...reported, signal }), /^Error: Invalid service abort signal\.$/);
  const service = await connect(tools);
  await assert.rejects(service.listServices({ signal }), /^Error: Invalid service abort signal\.$/);
  await service.ready();
  await service.close();
  await f.peers[0].closed;
  assert.deepEqual(b.frames.map(frames => frames.map(frame => frame.type)), [["host_hello", "enroll", "auth", "ready"]]);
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

test("serviceHost disposes a real client connection when start() fails", async t => {
  const f = await fixture(t);
  const b = await f.broker();
  const root = join(f.root, "project");
  const directory = join(root, ".koapp", "services");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "fail.ts"), `
    import { service } from "ko:app/data";
    export default service("example", { start() { throw new Error("Startup failed."); } });
  `);
  const project = await authorize(root, { stateHome: f.stateHome, interactive: true, platform: process.platform,
    ask: async () => "y", notify() {}, handoff: async () => {} });
  assert.equal(project.type, "approved");
  let failures: string[] = [];
  const host = serviceHost(project, {
    tools: scope => hostTools(b.binding, scope),
    report(value) { failures = value.map(row => row.kind === "failed" ? row.error : row.step); },
  });
  try {
    await host.scan();
    await host.idle();
    assert.deepEqual(failures, ["start(): Startup failed."]);
    assert.deepEqual(b.frames[0].map(frame => frame.type), ["host_hello", "enroll", "auth", "invoke"]);
    await f.peers[0].closed;
  } finally { await host.close(); }
});

const emptyQuery = { columns: [], rows: [], row_count: "0" };
const watchReset = (): Extract<DataResult, { type: "reset" }> => ({
  type: "reset", watch: "1", version: "1", columns: ["value"],
  items: [{ key: "1", row: [{ type: "integer", value: "42" }] }],
});

test("service data uses the SDK and snapshots a queued definition without invoking its serialization hooks on write", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const b = await f.broker({ request(frame, peer) {
    if (frame.type !== "data") return false;
    switch (frame.op.type) {
      case "define":
        assert.deepEqual(frame.op.definition.schema.properties, { id: JSON.parse(JSON.stringify(id("notes"))) });
        peer.send({ type: "data", id: frame.id, outcome: { type: "defined" } });
        return true;
      case "execute":
        assert.deepEqual(frame.op.statement.params, [{ type: "integer", value: "42" }]);
        peer.send({ type: "data", id: frame.id, outcome: { type: "executed", result: {
          columns: ["value"], rows: [[{ type: "integer", value: "42" }]], row_count: "1",
        } } });
        return true;
      case "execute_batch":
        peer.send({ type: "data", id: frame.id, outcome: { type: "batch", results: [emptyQuery, emptyQuery] } });
        return true;
      default: assert.fail("Unexpected data operation.");
    }
  } });
  const hosted = b.tools();
  assert.deepEqual([hosted.module.id, hosted.module.newId], [id, newId]);
  const service = await connect(hosted);
  assert.deepEqual(Object.keys(service).filter(key => ["define", "execute", "executeBatch", "watch", "data"].includes(key)).sort(),
    ["define", "execute", "executeBatch", "watch"]);
  const blocked = blockNextWrite(t);
  await service.ready();
  const schema: Definition["schema"] = runInNewContext(`({ type: "object", required: ["id"],
    additionalProperties: false, properties: { id: { type: "string", pattern: "^notes_[0-9a-hjkmnp-tv-z]{20}$", description: ${JSON.stringify(id("notes").description)} } } })`);
  const withToJson = runInNewContext(`(() => {
    const properties = { id: { type: "integer" } };
    Object.defineProperty(properties, "toJSON", { value() { throw new Error("Do not call toJSON."); } });
    return { type: "object", properties, required: ["id"], additionalProperties: false };
  })()`);
  const withAccessor = runInNewContext(`({ get type() { throw new Error("Do not call the accessor."); } })`);
  const withClass = runInNewContext(`({ type: "object", required: [], additionalProperties: false,
    properties: { id: new (class { type = "integer"; })() } })`);
  const unsupported = runInNewContext(`({ type: "object", required: [], additionalProperties: false,
    properties: { id: { type: "integer", extra: true } } })`);
  const plain = "Table: the schema must be plain JSON data.";
  for (const [invalid, message] of [[withToJson, plain], [withAccessor, plain], [withClass, plain],
    [unsupported, 'Field "id": keyword "extra" is not supported.'],
    [{ type: "object", properties: {}, required: [], additionalProperties: false },
      'Field "id": must be the required row id of the table: id: id("unsafe").']]) {
    await assert.rejects(service.define("unsafe", invalid), { name: "TypeError", message });
  }
  const definition = service.define("notes", schema);
  schema.properties.id = { type: "string" };
  const execution = service.execute("SELECT ? AS value", [42]);
  (await blocked).emit("drain");
  await definition;
  const result = await execution;
  assert.equal(result.rowCount, 1);
  assert.equal(result.rows[0]?.value, 42);
  assert.deepEqual(await service.executeBatch([{ sql: "DELETE FROM notes" }, { sql: "DELETE FROM notes" }]), [
    { columns: [], rows: [], rowCount: 0 }, { columns: [], rows: [], rowCount: 0 },
  ]);
  assert.deepEqual(b.frames[0].slice(4).map(frame => frame.type === "data" && frame.op.type), ["define", "execute", "execute_batch"]);
});

test("compiled service routes coalesced and idle invokes, nested calls, and data on one socket", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const started = Promise.withResolvers<void>();
  const returned = Promise.withResolvers<void>();
  const interrupted = Promise.withResolvers<void>();
  const readyCall = "1".repeat(32);
  const reverseCall = "2".repeat(32);
  const idleCall = "3".repeat(32);
  let nested: number | undefined;
  const event = (invocation: string, name: string, args: string): ServerFrame => ({
    type: "event", event: { type: "invoke", invocation, name, args, caller: identity },
  });
  const b = await f.broker({ request(frame, peer) {
    const { id } = frame;
    if (frame.type === "ready") {
      peer.socket.write(Buffer.concat([
        encodeFrame("reply", { type: "ready", id }, "established"),
        encodeFrame("reply", event(readyCall, "add", '{"title":"Meeting","dueTo":"2026-03-04T12:30:45Z"}'), "established"),
      ]));
    } else if (frame.type === "list_services") {
      peer.send({ type: "services", id, rows: [] });
    } else if (frame.type === "data" && frame.op.type === "execute") {
      assert.deepEqual(frame.op.statement.params, [{ type: "text", value: "Meeting" }]);
      peer.send({ type: "data", id, outcome: { type: "executed", result: emptyQuery } });
    } else if (frame.type === "invoke") switch (frame.op.type) {
      case "register":
        assert.deepEqual(frame.op.tools.map(tool => tool.name), ["add", "schedule", "wait"]);
        peer.send({ type: "invoke", id, outcome: { type: "registered" } });
        break;
      case "call":
        if (frame.op.name === "example.schedule") {
          nested = id;
          assert.deepEqual(JSON.parse(frame.op.args), { title: "Meeting", startsAt: "2026-03-04T12:30:45Z" });
          peer.send(event(reverseCall, "schedule", frame.op.args));
        } else {
          assert.equal(frame.op.name, "example.wait");
          started.resolve();
        }
        break;
      case "return":
        if (frame.op.invocation === reverseCall) {
          assert.deepEqual(frame.op.outcome, { type: "success", result: JSON.stringify(identity.id) });
          assert.equal(frame.op.outcome.type, "success");
          assert.ok(nested);
          peer.send({ type: "invoke", id, outcome: { type: "returned" } });
          peer.send({ type: "invoke", id: nested, outcome: { type: "called", result: frame.op.outcome.result } });
        } else {
          assert.equal(frame.op.invocation, readyCall);
          assert.deepEqual(frame.op.outcome, { type: "success", result: JSON.stringify(identity.id) });
          peer.send({ type: "invoke", id, outcome: { type: "returned" } });
          returned.resolve();
        }
        break;
      default: assert.fail("Unexpected invocation operation.");
    } else if (frame.type === "cancel") {
      peer.send({ type: "cancel_ack", id });
      peer.send({ type: "error", id: frame.target, kind: "unknown_outcome", message: peerSecret });
      interrupted.resolve();
    } else return false;
    return true;
  } });
  const root = join(f.root, "project");
  const directory = join(root, ".koapp", "services");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "todo.ts"), `
    import { service, tool, obj, opt, map, nullable, str } from "ko:app/data";
    let self;
    const title = str({ minLength: 1 });
    const time = str({ format: "date-time" });
    export default service("example", { start(started) { self = started; }, tools: {
        add: tool({ description: "Add a todo and schedule its due date.",
          input: obj({ title, dueTo: opt(nullable(time)) }), output: nullable(str()),
          async run({ title, dueTo }, ctx) {
            await self.listServices();
            const event = dueTo ? await ctx.client("example").schedule({ title, startsAt: dueTo }) : null;
            await self.execute("INSERT INTO todo (title) VALUES (?)", [title]);
            return event;
          } }),
        schedule: tool({ description: "Schedule an event.", input: obj({ title, startsAt: time, notes: opt(map(str())) }), output: str(),
          async run(_, ctx) { return ctx.caller.id; } }),
        wait: tool({ description: "Wait on a nested call.", input: obj({}), output: str(),
          async run(_, ctx) { return await ctx.call("example.wait", {}); } }),
    } });
  `);
  const project = await authorize(root, { stateHome: f.stateHome, interactive: true, platform: process.platform,
    ask: async () => "y", notify() {}, handoff: async () => {} });
  assert.equal(project.type, "approved");
  const host = serviceHost(project, {
    tools: scope => hostTools(b.binding, scope),
    report(value) { assert.deepEqual(value.filter(row => row.kind === "failed"), []); },
  });
  try {
    await host.scan();
    await returned.promise;
    const peer = f.peers[0];
    peer.send(event(idleCall, "wait", "{}"));
    await started.promise;
    peer.send({ type: "event", event: { type: "interrupt", invocation: idleCall } });
    await interrupted.promise;
    assert.equal(f.peers.length, 1);
  } finally { await host.close(); }
  assert.deepEqual(b.frames[0].slice(3).map(frame => frame.type === "invoke" ? frame.op.type : frame.type),
    ["register", "ready", "list_services", "call", "return", "data", "return", "call", "cancel"]);
});

test("a write event can be larger than an invoke event", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const returned = Promise.withResolvers<unknown>();
  const text = "x".repeat(3 << 20);
  const b = await f.broker({ request(frame, peer) {
    const { id } = frame;
    if (frame.type === "ready") {
      peer.send({ type: "ready", id });
      peer.send({ type: "event", event: { type: "write", invocation: "1".repeat(32),
        change: { table: "Note", columns: ["id"], rows: [{ after: [{ type: "text", value: text }] }] } } });
    } else if (frame.type === "invoke" && frame.op.type === "return") {
      peer.send({ type: "invoke", id, outcome: { type: "returned" } });
      returned.resolve(frame.op.outcome);
    } else return false;
    return true;
  } });
  const service = await hostTools(b.binding, f.scope).connect("example", { signal: f.scope.signal, onSecret() {} });
  await service.ready();
  assert.deepEqual(await returned.promise, { type: "failure", kind: "failed",
    message: '"example.Note" gets its rows from its service, so SQL cannot write it' });
  assert.equal(service.signal.aborted, false);
  // The same length of line for an invoke event is refused.
  const invoke = encodeFrame("reply", { type: "event", event: { type: "invoke", invocation: "2".repeat(32), name: "add",
    args: "{}", caller: identity } }, "established");
  f.peers[0].socket.write(Buffer.concat([Buffer.from("{"), Buffer.alloc(3 << 20, " "), invoke.subarray(1)]));
  await once(service.signal, "abort");
});

test("Call stays authoritative after abort; eight calls retain credit until both replies drain", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  for (const kind of ["success", "unknown_outcome", "lost"] as const) {
    const calls: number[] = [];
    const full = Promise.withResolvers<void>();
    const cancel = Promise.withResolvers<number>();
    const b = await f.broker({ request(frame) {
      if (frame.type === "invoke" && frame.op.type === "call") {
        calls.push(frame.id);
        if (calls.length === 8) full.resolve();
      } else if (frame.type === "cancel") {
        assert.equal(frame.target, calls[0]);
        cancel.resolve(frame.id);
      } else return false;
      return true;
    } });
    const service = await connect(b.tools());
    const caller = new AbortController();
    const first = service.call("calendar.list", {}, { signal: caller.signal });
    const result = kind === "success" ? first : assert.rejects(first, { kind: "unknown_outcome" });
    const remaining = Promise.allSettled(Array.from({ length: 7 }, () => service.call("calendar.list", {})));
    await full.promise;
    await assert.rejects(service.call("calendar.list", {}), /connection is busy/);
    caller.abort(peerSecret);
    const cancelId = await cancel.promise;
    const peer = f.peers.at(-1)!;
    if (kind === "lost") peer.socket.end();
    else if (kind === "success") peer.send({ type: "invoke", id: calls[0], outcome: { type: "called", result: "[]" } });
    else peer.send({ type: "error", id: calls[0], kind, message: peerSecret });
    const actual = await result;
    if (kind !== "lost") {
      if (kind === "success") assert.deepEqual(actual, []);
      await assert.rejects(service.call("calendar.list", {}), /connection is busy/);
      peer.send({ type: "cancel_ack", id: cancelId });
      assert.equal((await service.listServices()).length, 2);
    }
    await service.close();
    await remaining;
    assert.equal(b.frames[0].filter(frame => frame.type === "invoke").length, 8);
  }
});

test("1,000 watches open in a window of their own, which holds back no write, then update and close", async t => {
  const f = await fixture(t);
  const full = Promise.withResolvers<void>();
  const held: (() => void)[] = [];
  let holding = true;
  let opened = 0;
  let unwatched = 0;
  const b = await f.broker({ request(frame, peer) {
    if (frame.type !== "data") return false;
    const { id, op } = frame;
    if (op.type === "watch") {
      const watch = String(++opened);
      const open = () => peer.send({ type: "data", id, outcome: { ...watchReset(), watch } });
      if (!holding) open();
      else if (held.push(open) === 32) full.resolve();
    } else if (op.type === "next") {
      peer.send({ type: "data", id, outcome: { ...watchReset(), watch: op.watch, version: "2",
        items: [{ key: "1", row: [{ type: "integer", value: "43" }] }] } });
    } else if (op.type === "unwatch") {
      unwatched++;
      peer.send({ type: "data", id, outcome: { type: "unwatched", watch: op.watch } });
    } else peer.send({ type: "data", id, outcome: { type: "executed", result: emptyQuery } });
    return true;
  } });
  const service = await connect(b.tools());
  const watches = Array.from({ length: 1000 }, () => service.watch("SELECT 42"));
  const iterators = watches.map(watch => watch[Symbol.asyncIterator]());
  const first = Promise.all(iterators.map(iterator => iterator.next()));
  await full.promise;
  await service.execute("SELECT 1");
  assert.equal(held.length, 32);
  holding = false;
  for (const open of held) open();
  await first;
  const updates = await Promise.all(iterators.map(iterator => iterator.next()));
  assert.deepEqual(updates.map(update => update.value), watches.map(() => [{ value: 43 }]));
  await Promise.all(watches.map(watch => watch.close()));
  assert.equal(unwatched, 1000);
});

test("eight Returns drain independently of full ordinary and watch cleanup slots", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const full = Promise.withResolvers<void>();
  const cleaning = Promise.withResolvers<number>();
  const drained = Promise.withResolvers<void>();
  const replacementRan = Promise.withResolvers<void>();
  const replacementSent = Promise.withResolvers<number>();
  const lists: number[] = [];
  const returns: { id: number; invocation: string }[] = [];
  let runs = 0;
  let saturated = false;
  const b = await f.broker({ request(frame, peer) {
    const { id } = frame;
    if (frame.type === "data" && frame.op.type === "watch") peer.send({ type: "data", id, outcome: watchReset() });
    else if (frame.type === "data" && frame.op.type === "unwatch") cleaning.resolve(id);
    else if (frame.type === "list_services" && saturated) {
      lists.push(id);
      if (lists.length === 31) full.resolve();
    } else if (frame.type === "invoke" && frame.op.type === "register") {
      peer.send({ type: "invoke", id, outcome: { type: "registered" } });
    } else if (frame.type === "invoke" && frame.op.type === "return") {
      assert.deepEqual(frame.op.outcome, { type: "success", result: '"ok"' });
      returns.push({ id, invocation: frame.op.invocation });
      if (returns.length === 8) drained.resolve();
      if (returns.length === 9) replacementSent.resolve(id);
    } else return false;
    return true;
  } });
  const tools = b.tools();
  const service = await connect(tools);
  await service.register({ echo: tools.module.tool({ description: "Echo.", input: tools.module.obj({}), output: tools.module.str(),
    async run() {
      if (++runs === 10) replacementRan.resolve();
      return "ok";
    } }) });
  await service.ready();
  const watch = service.watch("SELECT 42");
  await watch[Symbol.asyncIterator]().next();
  saturated = true;
  const outstanding = Array.from({ length: 31 }, () => service.listServices());
  await full.promise;
  const closing = watch.close();
  const unwatch = await cleaning.promise;
  const peer = f.peers[0];
  const invocations = Array.from({ length: 8 }, (_, i) => String(i + 1).repeat(32));
  const invoke = (invocation: string): ServerFrame => ({ type: "event", event: {
    type: "invoke", invocation, caller: identity, name: "echo", args: "{}",
  } });
  const interrupt = (invocation: string): ServerFrame => ({ type: "event", event: { type: "interrupt", invocation } });
  for (const invocation of invocations) peer.send(invoke(invocation));
  await drained.promise;
  assert.deepEqual(returns, invocations.map((invocation, i) => ({ invocation, id: unwatch + i + 1 })));
  for (const invocation of invocations) peer.send(interrupt(invocation));
  const replacement = "9".repeat(32);
  const interrupted = "a".repeat(32);
  peer.send(invoke(replacement));
  peer.send(invoke(interrupted));
  await replacementRan.promise;
  peer.socket.write(Buffer.concat([
    encodeFrame("reply", interrupt(interrupted), "established"),
    encodeFrame("reply", { type: "error", id: returns[0].id, kind: "refused", message: peerSecret }, "established"),
  ]));
  const replacementId = await replacementSent.promise;
  assert.deepEqual(returns.at(-1), { invocation: replacement, id: unwatch + 9 });
  for (const { id } of returns.slice(1, 8)) peer.send({ type: "error", id, kind: "refused", message: peerSecret });
  peer.send({ type: "invoke", id: replacementId, outcome: { type: "returned" } });
  peer.send({ type: "data", id: unwatch, outcome: { type: "unwatched", watch: "1" } });
  for (const id of lists) peer.send({ type: "services", id, rows: [] });
  await Promise.all([closing, ...outstanding]);
  saturated = false;
  assert.equal((await service.listServices()).length, 2);
  assert.equal(returns.length, 9);
  assert.equal(service.signal.aborted, false);
});

test("Invoke cannot start before Ready is dispatched and finish after it", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const bytes = encodeFrame("reply", { type: "event", event: {
    type: "invoke", invocation: "a".repeat(32), caller: identity, name: "echo", args: "{}",
  } }, "established");
  const b = await f.broker({ request(frame, peer) {
    if (frame.type === "list_services") peer.socket.write(bytes.subarray(0, -1));
    else if (frame.type === "ready") peer.socket.write(bytes.subarray(-1));
    else return false;
    return true;
  } });
  const service = await connect(b.tools());
  const blocked = blockNextWrite(t);
  const listing = assert.rejects(service.listServices(), /Invalid service broker response/);
  const socket = await blocked;
  await once(socket, "data");
  const ready = assert.rejects(service.ready(), { kind: "unknown_outcome" });
  socket.emit("drain");
  await Promise.all([listing, ready]);
  await f.peers[0].closed;
  assert.deepEqual(b.frames[0].slice(3).map(frame => frame.type), ["list_services", "ready"]);
});

test("invocation protocol faults and uncertain registration close only their socket", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  for (const fault of ["before auth", "before ready", "refused ready", "duplicate event", "wrong outcome", "unknown register", "return error"] as const) {
    const b = await f.broker({ request(frame, peer) {
      const { id } = frame;
      const event: ServerFrame = { type: "event", event: {
        type: "invoke", invocation: "a".repeat(32), caller: identity, name: "echo", args: "{}",
      } };
      if (fault === "before auth" && frame.type === "auth") peer.send(event);
      else if (frame.type === "ready" && (fault === "return error" || fault === "duplicate event" || fault === "refused ready")) {
        const ready: ServerFrame = fault === "refused ready"
          ? { type: "error", id, kind: "refused", message: peerSecret } : { type: "ready", id };
        const frames: ServerFrame[] = [ready, event];
        if (fault === "duplicate event") frames.push(event);
        peer.socket.write(Buffer.concat(frames.map(frame => encodeFrame("reply", frame, "established"))));
      } else if (frame.type === "invoke" && frame.op.type === "register") {
        if (fault === "unknown register") peer.send({ type: "error", id, kind: "unknown_outcome", message: peerSecret });
        else peer.send({ type: "invoke", id, outcome: { type: "registered" } });
      } else if (frame.type === "invoke" && frame.op.type === "search") {
        peer.send({ type: "invoke", id, outcome: { type: "returned" } });
      } else if (frame.type === "invoke" && frame.op.type === "return") {
        peer.send({ type: "error", id, kind: "unavailable", message: peerSecret });
      } else return false;
      return true;
    } });
    const tools = b.tools();
    if (fault === "before auth") {
      await assert.rejects(connect(tools), /Invalid service broker response/);
      await f.peers.at(-1)!.closed;
      continue;
    }
    const service = await connect(tools);
    const peer = f.peers.at(-1)!;
    const echo = tools.module.tool({ description: "Echo.", input: tools.module.obj({}), output: tools.module.str(),
      async run() { return "ok"; } });
    if (fault === "before ready") peer.send({ type: "event", event: {
      type: "invoke", invocation: "b".repeat(32), caller: identity, name: "echo", args: "{}",
    } });
    else if (fault === "wrong outcome") await assert.rejects(service.search(), /Invalid service broker response/);
    else if (fault === "unknown register") {
      await assert.rejects(service.register({ echo }), { kind: "unknown_outcome" });
      assert.equal(service.signal.aborted, true);
    } else {
      await service.register({ echo });
      if (fault === "refused ready") await assert.rejects(service.ready(), { kind: "refused" });
      else await service.ready();
    }
    await peer.closed;
    assert.equal(service.signal.aborted, true);
    if (fault === "duplicate event" || fault === "refused ready") assert.equal(b.frames[0].at(-1)?.type, "ready");
    const other = await connect(tools);
    assert.equal((await other.listServices()).length, 2);
    await other.close();
  }
});

test("a dispatched mutation keeps its authoritative result after abort and is not replayed", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  for (const kind of ["success", "unknown_outcome", "lost"] as const) {
    const received = Promise.withResolvers<number>();
    const b = await f.broker({ request(frame, peer) {
      if (frame.type === "data" && frame.op.type === "execute") {
        received.resolve(frame.id);
        return true;
      }
      if (frame.type !== "cancel") return false;
      peer.send({ type: "cancel_ack", id: frame.id });
      if (kind === "lost") peer.socket.end();
      else if (kind === "success") peer.send({ type: "data", id: frame.target, outcome: { type: "executed", result: emptyQuery } });
      else peer.send({ type: "error", id: frame.target, kind, message: peerSecret });
      return true;
    } });
    const service = await connect(b.tools());
    const caller = new AbortController();
    const pending = service.execute("DELETE FROM notes", [], { signal: caller.signal });
    const outcome = kind === "success" ? pending : assert.rejects(pending, { kind: "unknown_outcome" });
    const id = await received.promise;
    caller.abort(peerSecret);
    await outcome;
    assert.deepEqual(b.frames[0].at(-1), { type: "cancel", id: id + 1, target: id });
    assert.equal(b.frames[0].filter(frame => frame.type === "data").length, 1);
    assert.equal(service.signal.aborted, kind === "lost");
    await service.close();
  }
});

test("malformed and wrongly correlated data replies retire only their connection", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  for (const fault of ["malformed", "kind", "batch length", "next token", "unconfirmed watch"] as const) {
    const b = await f.broker({ request(frame, peer) {
      if (frame.type !== "data") return false;
      const { id } = frame;
      if (fault === "unconfirmed watch") peer.send({ type: "error", id, kind: "unknown_outcome", message: peerSecret });
      else if (frame.op.type === "watch") peer.send({ type: "data", id, outcome: watchReset() });
      else if (fault === "malformed") peer.socket.write(`${JSON.stringify({ type: "data", id, outcome: {
        type: "executed", result: { ...emptyQuery, row_count: 0 },
      } })}\n`);
      else if (fault === "kind") peer.send({ type: "data", id, outcome: { type: "defined" } });
      else if (fault === "batch length") peer.send({ type: "data", id, outcome: { type: "batch", results: [emptyQuery] } });
      else peer.send({ type: "data", id, outcome: { ...watchReset(), watch: "2" } });
      return true;
    } });
    const tools = b.tools();
    const service = await connect(tools);
    const other = await connect(tools);
    if (fault === "next token") {
      const watch = service.watch("SELECT 42");
      const iterator = watch[Symbol.asyncIterator]();
      assert.equal((await iterator.next()).value?.[0]?.value, 42);
      await assert.rejects(iterator.next(), /Invalid service broker response/);
    } else if (fault === "unconfirmed watch") {
      await assert.rejects(service.watch("SELECT 42")[Symbol.asyncIterator]().next(), { kind: "unknown_outcome" });
    } else await assert.rejects(fault === "batch length"
      ? service.executeBatch([{ sql: "SELECT 1" }, { sql: "SELECT 2" }])
      : service.execute("SELECT 1"), { kind: "unknown_outcome" });
    assert.match(String(service.signal.reason), fault === "unconfirmed watch"
      ? /Service watch allocation is unconfirmed/ : /Invalid service broker response/);
    assert.equal((await other.listServices()).length, 2);
    await other.close();
  }
});

test("aborted Watch waits for Reset and the SDK requires an independent Unwatch reply", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  for (const disposition of ["success", "invalid", "wrong token"] as const) {
    const opened = Promise.withResolvers<number>();
    const cancelled = Promise.withResolvers<number>();
    const unwatch = Promise.withResolvers<number>();
    const b = await f.broker({ request(frame) {
      if (frame.type === "cancel") cancelled.resolve(frame.id);
      else if (frame.type === "data" && frame.op.type === "watch") opened.resolve(frame.id);
      else if (frame.type === "data" && frame.op.type === "unwatch") {
        assert.equal(frame.op.watch, "1");
        unwatch.resolve(frame.id);
      } else return false;
      return true;
    } });
    const tools = b.tools();
    const service = await connect(tools);
    const other = await connect(tools);
    const caller = new AbortController();
    const watch = service.watch("SELECT 42", [], { signal: caller.signal });
    let settled = false;
    const read = assert.rejects(watch[Symbol.asyncIterator]().next(), { name: "AbortError" })
      .then(() => { settled = true; });
    const original = await opened.promise;
    caller.abort();
    const cancelId = await cancelled.promise;
    assert.equal(settled, false);
    // A bad reply ends the connection, and a watch ends with its connection.
    const closing = watch.close();
    const peer = f.peers.at(-2)!;
    peer.send({ type: "cancel_ack", id: cancelId });
    peer.send({ type: "data", id: original, outcome: watchReset() });
    const id = await unwatch.promise;
    assert.equal(id, original + 2);
    assert.equal(settled, false);
    const retirement = disposition === "success" ? undefined : once(service.signal, "abort");
    if (disposition === "invalid") peer.send({ type: "error", id, kind: "invalid", message: peerSecret });
    else peer.send({ type: "data", id, outcome: { type: "unwatched", watch: disposition === "success" ? "1" : "2" } });
    await retirement;
    await Promise.all([closing, read]);
    if (disposition === "success") assert.equal((await service.listServices()).length, 2);
    assert.equal(service.signal.aborted, disposition !== "success");
    assert.equal((await other.listServices()).length, 2);
    assert.deepEqual(b.frames[0].filter(frame => frame.type === "data").map(frame => frame.op.type), ["watch", "unwatch"]);
    await Promise.all([service.close(), other.close()]);
  }
});

test("one Unwatch writes at full ordinary pressure while a cancelled Next still drains", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const full = Promise.withResolvers<void>();
  const next = Promise.withResolvers<number>();
  const cancel = Promise.withResolvers<number>();
  const cleanup = Promise.withResolvers<number>();
  const lists: number[] = [];
  const b = await f.broker({ request(frame, peer) {
    if (frame.type === "list_services") {
      lists.push(frame.id);
      if (lists.length === 30) full.resolve();
    } else if (frame.type === "cancel") cancel.resolve(frame.id);
    else if (frame.type === "data" && frame.op.type === "watch") peer.send({ type: "data", id: frame.id, outcome: watchReset() });
    else if (frame.type === "data" && frame.op.type === "next") next.resolve(frame.id);
    else if (frame.type === "data" && frame.op.type === "unwatch") cleanup.resolve(frame.id);
    else return false;
    return true;
  } });
  const service = await connect(b.tools());
  const watch = service.watch("SELECT 42");
  const iterator = watch[Symbol.asyncIterator]();
  assert.equal((await iterator.next()).value?.[0]?.value, 42);
  const demand = iterator.next();
  const nextId = await next.promise;
  const pending = Array.from({ length: 30 }, () => service.listServices());
  await full.promise;
  const closing = watch.close();
  assert.equal((await demand).done, true);
  const cancelId = await cancel.promise;
  const cleanupId = await cleanup.promise;
  assert.equal(cleanupId, cancelId + 1);
  const peer = f.peers[0];
  peer.send({ type: "data", id: nextId, outcome: watchReset() });
  peer.send({ type: "cancel_ack", id: cancelId });
  peer.send({ type: "data", id: cleanupId, outcome: { type: "unwatched", watch: "1" } });
  for (const id of lists) peer.send({ type: "services", id, rows: [] });
  await closing;
  await Promise.all(pending);
  await service.ready();
  assert.deepEqual(b.frames[0].filter(frame => frame.type === "data").map(frame => frame.op.type), ["watch", "next", "unwatch"]);
});

test("sixteen closes share one reserved slot at ordinary saturation", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const cleanups = Array.from({ length: 16 }, () => Promise.withResolvers<number>());
  const cancel = Promise.withResolvers<Extract<Request, { type: "cancel" }>>();
  const full = Promise.withResolvers<void>();
  const lists: number[] = [];
  let token = 0;
  let sent = 0;
  let permitted = 1;
  const b = await f.broker({ request(frame, peer) {
    if (frame.type === "list_services") {
      lists.push(frame.id);
      if (lists.length === 31) full.resolve();
    } else if (frame.type === "cancel") cancel.resolve(frame);
    else if (frame.type === "data" && frame.op.type === "watch") {
      peer.send({ type: "data", id: frame.id, outcome: { ...watchReset(), watch: String(++token) } });
    } else if (frame.type === "data" && frame.op.type === "unwatch") {
      assert.ok(sent < permitted);
      assert.equal(frame.op.watch, String(sent + 1));
      cleanups[sent++].resolve(frame.id);
    } else return false;
    return true;
  } });
  const service = await connect(b.tools());
  const watches = Array.from({ length: 16 }, () => service.watch("SELECT 42"));
  await Promise.all(watches.map(watch => watch[Symbol.asyncIterator]().next()));
  const abort = new AbortController();
  const listing = assert.rejects(service.listServices({ signal: abort.signal }), /operation cancelled/);
  const pending = Array.from({ length: 30 }, () => service.listServices());
  await full.promise;
  const closing = watches.map(watch => watch.close());
  const peer = f.peers[0];
  await cleanups[0].promise;
  abort.abort();
  await listing;
  const cancellation = await cancel.promise;
  assert.equal(cancellation.target, lists[0]);
  peer.send({ type: "cancel_ack", id: cancellation.id });
  for (const [i, cleanup] of cleanups.entries()) {
    const id = await cleanup.promise;
    permitted++;
    peer.send({ type: "data", id, outcome: { type: "unwatched", watch: String(i + 1) } });
    await closing[i];
  }
  await service.ready();
  for (const id of lists) peer.send({ type: "services", id, rows: [] });
  await Promise.all(pending);
  assert.equal(sent, 16);
});

test("requests above 8 MiB wait for a reply, in the order of their calls", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const first = Promise.withResolvers<number>();
  const outcome = { type: "batch", results: [emptyQuery, emptyQuery] } as const;
  const reply = (peer: Peer, id: number) => peer.send({ type: "data", id, outcome: { ...outcome, results: [...outcome.results] } });
  let held = true;
  const b = await f.broker({ request(frame, peer) {
    if (frame.type !== "data") return false;
    if (held) first.resolve(frame.id);
    else reply(peer, frame.id);
    held = false;
    return true;
  } });
  const service = await connect(b.tools());
  const statement = { sql: "SELECT ?", params: ["\0".repeat(1024 * 1024 - 32)] };
  const execute = () => service.executeBatch([statement, statement]);
  const all = [execute(), execute(), service.ready()];
  const id = await first.promise;
  // A request of another window passes them.
  await service.listServices();
  assert.deepEqual(b.frames[0].slice(3).map(frame => frame.type), ["data", "list_services"]);
  reply(f.peers[0]!, id);
  await Promise.all(all);
  assert.deepEqual(b.frames[0].slice(5).map(frame => frame.type), ["data", "ready"]);
});

test("abort after the port resolves Watch Reset leaves exactly one cleanup to the SDK", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const opening = Promise.withResolvers<number>();
  const cleanup = Promise.withResolvers<number>();
  const b = await f.broker({ request(frame) {
    if (frame.type !== "data") return false;
    if (frame.op.type === "watch") opening.resolve(frame.id);
    else if (frame.op.type === "unwatch") cleanup.resolve(frame.id);
    else assert.fail("Unexpected data operation.");
    return true;
  } });
  const service = await connect(b.tools());
  const blocked = blockNextWrite(t);
  const controller = new AbortController();
  const watch = service.watch("SELECT 42", [], { signal: controller.signal });
  const next = assert.rejects(watch[Symbol.asyncIterator]().next(), { name: "AbortError" });
  const id = await opening.promise;
  const socket = await blocked;
  socket.once("data", () => controller.abort());
  socket.emit("drain");
  const peer = f.peers[0];
  peer.send({ type: "data", id, outcome: watchReset() });
  const cleanupId = await cleanup.promise;
  peer.send({ type: "data", id: cleanupId, outcome: { type: "unwatched", watch: "1" } });
  await next;
  await watch.close();
  await service.ready();
  assert.deepEqual(b.frames[0].slice(3).map(frame => frame.type === "data" ? frame.op.type : frame.type),
    ["watch", "unwatch", "ready"]);
});

test("data execute and Next have no time limit", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  for (const operation of ["execute", "next"] as const) {
    const received = Promise.withResolvers<void>();
    const b = await f.broker({ request(frame, peer) {
      if (frame.type !== "data") return false;
      if (frame.op.type === "watch") peer.send({ type: "data", id: frame.id, outcome: watchReset() });
      else {
        assert.equal(frame.op.type, operation);
        received.resolve();
      }
      return true;
    } });
    const service = await connect(b.tools());
    const iterator = service.watch("SELECT 42")[Symbol.asyncIterator]();
    if (operation === "next") await iterator.next();
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let settled = false;
    const result = assert.rejects(operation === "execute" ? service.execute("SELECT 1") : iterator.next())
      .then(() => { settled = true; });
    await received.promise;
    t.mock.timers.tick(600_000);
    assert.equal(service.signal.aborted, false);
    assert.equal(settled, false);
    t.mock.timers.reset();
    await service.close();
    await result;
  }
});

test("Cancel has a bounded queue wait and a new 15s ACK window after flush", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  for (const flush of [false, true]) {
    const started = Promise.withResolvers<number>();
    const b = await f.broker({ request(frame) {
      if (frame.type === "data" && frame.op.type === "execute") started.resolve(frame.id);
      else if (frame.type !== "cancel") return false;
      return true;
    } });
    const service = await connect(b.tools());
    const blocked = blockNextWrite(t);
    const caller = new AbortController();
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const result = assert.rejects(service.execute("SELECT 1", [], { signal: caller.signal }), { kind: "unknown_outcome" });
    const id = await started.promise;
    const socket = await blocked;
    const flushed = Promise.withResolvers<void>();
    if (flush) {
      const write = socket.write.bind(socket);
      t.mock.method(socket, "write", (bytes: Uint8Array, callback: (error?: Error | null) => void) =>
        write(bytes, error => { callback(error); flushed.resolve(); }));
    }
    caller.abort();
    t.mock.timers.tick(9_999);
    assert.equal(service.signal.aborted, false);
    if (flush) {
      socket.emit("drain");
      await flushed.promise;
      t.mock.timers.tick(14_999);
      assert.equal(service.signal.aborted, false);
    }
    t.mock.timers.tick(1);
    await result;
    const peer = f.peers.at(-1)!;
    await peer.closed;
    if (flush) assert.deepEqual(b.frames[0].at(-1), { type: "cancel", id: id + 1, target: id });
    else assert.equal(b.frames[0].at(-1)?.type, "data");
    t.mock.timers.reset();
  }
});

const rootTx = "a".repeat(32);
const childTx = "b".repeat(32);
const childInvocation = "c".repeat(32);

test("transaction scopes Execute and Call, forwards a child frame, and keeps a late Commit result", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const caller = new AbortController();
  const execute = new AbortController();
  let call: number | undefined;
  const b = await f.broker({ request(frame, peer) {
    const { id } = frame;
    if (frame.type === "transaction") {
      if (frame.op.type === "begin") {
        assert.deepEqual(frame.op, { type: "begin" });
        peer.send({ type: "transaction", id, outcome: { type: "begun", tx: rootTx } });
      } else {
        assert.deepEqual(frame.op, { type: "commit", tx: rootTx });
        caller.abort();
        peer.send({ type: "transaction", id, outcome: { type: "committed" } });
      }
    } else if (frame.type === "data" && frame.op.type === "execute") {
      assert.equal(frame.tx, frame.op.statement.sql === "SELECT 1" ? rootTx : childTx);
      if (frame.tx === rootTx) execute.abort();
      else peer.send({ type: "data", id, outcome: { type: "executed", result: emptyQuery } });
    } else if (frame.type === "cancel") {
      peer.send({ type: "cancel_ack", id });
      peer.send({ type: "data", id: frame.target, outcome: { type: "executed", result: emptyQuery } });
    } else if (frame.type === "invoke") {
      switch (frame.op.type) {
        case "register":
          peer.send({ type: "invoke", id, outcome: { type: "registered" } });
          break;
        case "call":
          assert.equal(frame.tx, rootTx);
          call = id;
          peer.send({ type: "event", tx: childTx, event: { type: "invoke", invocation: childInvocation,
            name: "child", args: frame.op.args, caller: identity } });
          break;
        case "return":
          assert.equal(frame.tx, undefined);
          assert.equal(frame.op.invocation, childInvocation);
          assert.deepEqual(frame.op.outcome, { type: "success", result: '"ok"' });
          assert.ok(call);
          peer.send({ type: "invoke", id, outcome: { type: "returned" } });
          peer.send({ type: "invoke", id: call, outcome: { type: "called", result: '"ok"' } });
          break;
        default: assert.fail("Unexpected invocation operation.");
      }
    } else return false;
    return true;
  } });
  const service = await connect(b.tools());
  const tools = { child: tool({ description: "Use the caller transaction.", input: obj({}), output: str(),
    run: (_, ctx) => ctx.transact(async tx => {
      await tx.execute("SELECT 2");
      return "ok";
    }),
  }) };
  await service.register(tools);
  await service.ready();
  const result = await service.transact(async tx => {
    await tx.execute("SELECT 1", [], { signal: execute.signal });
    return await tx.client<typeof tools>("example").child();
  }, { signal: caller.signal });
  assert.equal(result, "ok");
  await service.listServices();
  assert.deepEqual(b.frames[0].slice(5).map(frame => frame.type === "transaction" || frame.type === "invoke" ? frame.op.type : frame.type),
    ["begin", "data", "cancel", "call", "data", "return", "commit", "list_services"]);
});

test("transaction rolls back a late successful Begin after cancellation", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const caller = new AbortController();
  const reason = new Error("Stop the transaction.");
  const b = await f.broker({ request(frame, peer) {
    if (frame.type === "transaction" && frame.op.type === "begin") caller.abort(reason);
    else if (frame.type === "cancel") {
      peer.send({ type: "transaction", id: frame.target, outcome: { type: "begun", tx: rootTx } });
      peer.send({ type: "cancel_ack", id: frame.id });
    } else if (frame.type === "transaction") {
      assert.deepEqual(frame.op, { type: "rollback", tx: rootTx });
      peer.send({ type: "transaction", id: frame.id, outcome: { type: "rolled_back" } });
    } else return false;
    return true;
  } });
  const service = await connect(b.tools());
  await assert.rejects(service.transact(async () => assert.fail("Cancelled callback ran."), { signal: caller.signal }),
    error => error === reason);
  await service.listServices();
  assert.deepEqual(b.frames[0].slice(3).map(frame => frame.type === "transaction" ? frame.op.type : frame.type),
    ["begin", "cancel", "rollback", "list_services"]);
});

test("transaction closes the connection only on an unknown or impossible reply", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  for (const fault of ["lost begin", "wrong begin", "cancelled begin", "wrong commit", "lost commit", "ambiguous commit", "refused commit",
    "busy commit", "cancelled commit", "check failed", "wrong rollback", "refused rollback"] as const) {
    const kind = fault === "check failed" ? "invalid" : fault === "refused commit" ? "refused"
      : fault === "busy commit" ? "busy" : fault.startsWith("cancelled") ? "cancelled" : "unknown_outcome";
    const b = await f.broker({ request(frame, peer) {
      if (frame.type !== "transaction") return false;
      const { id, op } = frame;
      if (op.type === "begin") {
        if (fault === "lost begin") peer.socket.end();
        else if (fault === "wrong begin") peer.send({ type: "transaction", id, outcome: { type: "committed" } });
        else if (fault === "cancelled begin") peer.send({ type: "error", id, kind: "cancelled", message: peerSecret });
        else peer.send({ type: "transaction", id, outcome: { type: "begun", tx: rootTx } });
      } else if (op.type === "rollback") {
        if (fault === "refused rollback") peer.send({ type: "error", id, kind: "refused", message: peerSecret });
        else {
          assert.equal(fault, "wrong rollback");
          peer.send({ type: "transaction", id, outcome: { type: "committed" } });
        }
      } else if (fault === "lost commit") peer.socket.end();
      else if (fault === "wrong commit") peer.send({ type: "transaction", id, outcome: { type: "rolled_back" } });
      else peer.send({ type: "error", id, kind, message: peerSecret });
      return true;
    } });
    const service = await connect(b.tools());
    const reason = new Error("Rollback must not replace this error.");
    const rollsBack = fault.endsWith("rollback");
    await assert.rejects(service.transact(async () => { if (rollsBack) throw reason; }), error => {
      if (rollsBack) return error === reason;
      assert.ok(error instanceof Error);
      return "kind" in error && error.kind === kind;
    });
    if (kind !== "unknown_outcome" || fault === "refused rollback") await service.listServices();
    else {
      assert.equal(service.signal.aborted, true);
      await f.peers.at(-1)!.closed;
    }
    const end = rollsBack ? ["rollback"] : fault.endsWith("begin") ? [] : ["commit"];
    assert.deepEqual(b.frames[0].filter(frame => frame.type === "transaction").map(frame => frame.op.type), ["begin", ...end]);
  }
});

test("transaction sends its one end after a rejected Execute and keeps the first error", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  for (const kind of ["invalid", "conflict", "expired"] as const) for (const caught of [false, true]) {
    const b = await f.broker({ request(frame, peer) {
      const { id } = frame;
      if (frame.type === "transaction") {
        if (frame.op.type === "begin") peer.send({ type: "transaction", id, outcome: { type: "begun", tx: rootTx } });
        else if (frame.op.type === "rollback") peer.send({ type: "transaction", id, outcome: { type: "rolled_back" } });
        else peer.send({ type: "error", id, kind, message: peerSecret });
      } else if (frame.type === "data" && frame.op.type === "execute") {
        assert.equal(frame.tx, rootTx);
        if (frame.op.statement.sql === "UPDATE notes SET n = 1") {
          peer.send({ type: "data", id, outcome: { type: "executed", result: emptyQuery } });
        } else {
          peer.send({ type: "error", id, kind, message: peerSecret });
        }
      } else return false;
      return true;
    } });
    const service = await connect(b.tools());
    let statementError: unknown;
    await assert.rejects(service.transact(async tx => {
      await tx.execute("UPDATE notes SET n = 1");
      try { await tx.execute("UPDATE notes SET n = -1"); }
      catch (error) {
        assert.ok(error instanceof Error && error.message === peerSecret);
        statementError = error;
        if (!caught) throw error;
      }
    }), error => error === statementError && (error as { kind?: string }).kind === kind);
    await service.listServices();
    const ops = b.frames[0].filter(frame => frame.type === "transaction" || frame.type === "data" || frame.type === "list_services");
    assert.deepEqual(ops.map(frame => frame.type === "transaction" ? frame.op.type : frame.type),
      ["begin", "data", "data", "rollback", "list_services"]);
  }
});

test("transaction ends and Unwatch pass ordinary saturation", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const saturated = Promise.withResolvers<void>();
  const rollback = Promise.withResolvers<{ id: number }>();
  const commit = Promise.withResolvers<{ id: number }>();
  const unwatch = Promise.withResolvers<{ id: number; watch: typeof childTx }>();
  const held: number[] = [];
  let begun = 0;
  const b = await f.broker({ request(frame, peer) {
    const { id } = frame;
    if (frame.type === "enroll" || frame.type === "auth") return false;
    const answer = (reply: Extract<Reply, { id: number }>) => peer.send(reply);
    if (frame.type === "transaction") {
      if (frame.op.type === "begin") answer({ type: "transaction", id, outcome: { type: "begun", tx: begun++ ? childTx : rootTx } });
      else if (frame.op.type === "rollback") {
        assert.equal(frame.op.tx, rootTx);
        rollback.resolve({ id });
      } else {
        assert.equal(frame.op.tx, childTx);
        commit.resolve({ id });
      }
    } else if (frame.type === "list_services") {
      held.push(id);
      if (held.length === 30) saturated.resolve();
    } else if (frame.type === "data" && frame.op.type === "watch") {
      answer({ type: "data", id, outcome: watchReset() });
    } else if (frame.type === "data" && frame.op.type === "unwatch") {
      unwatch.resolve({ id, watch: frame.op.watch });
    } else return false;
    return true;
  } });
  const service = await connect(b.tools());
  const watch = service.watch("SELECT 1");
  await watch[Symbol.asyncIterator]().next();
  const entered = Promise.withResolvers<void>();
  const enteredSecond = Promise.withResolvers<void>();
  const fail = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const reason = new Error("Roll back.");
  const first = assert.rejects(service.transact(async () => { entered.resolve(); await fail.promise; throw reason; }),
    error => error === reason);
  await entered.promise;
  const second = service.transact(async () => { enteredSecond.resolve(); await finish.promise; });
  await enteredSecond.promise;
  const ordinary = Array.from({ length: 30 }, () => service.listServices());
  await saturated.promise;
  fail.resolve();
  const rolled = await rollback.promise;
  finish.resolve();
  const committed = await commit.promise;
  const closed = watch.close();
  const unwatched = await unwatch.promise;
  const peer = f.peers[0]!;
  peer.send({ type: "data", id: unwatched.id, outcome: { type: "unwatched", watch: unwatched.watch } });
  peer.send({ type: "transaction", id: rolled.id, outcome: { type: "rolled_back" } });
  peer.send({ type: "transaction", id: committed.id, outcome: { type: "committed" } });
  await Promise.all([first, second, closed]);
  for (const id of held) peer.send({ type: "services", id, rows: [] });
  await Promise.all(ordinary);
});

test("transaction allows Commit settlement beyond the broker root lifetime", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const commit = Promise.withResolvers<{ peer: Peer; id: number }>();
  const b = await f.broker({ request(frame, peer) {
    if (frame.type !== "transaction") return false;
    if (frame.op.type === "begin") peer.send({ type: "transaction", id: frame.id, outcome: { type: "begun", tx: rootTx } });
    else {
      assert.deepEqual(frame.op, { type: "commit", tx: rootTx });
      commit.resolve({ peer, id: frame.id });
    }
    return true;
  } });
  const service = await connect(b.tools());
  const now = performance.now();
  const clock = t.mock.method(performance, "now", () => now);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const result = service.transact(async () => 1);
  const { peer, id } = await commit.promise;
  clock.mock.mockImplementation(() => now + 45_000);
  t.mock.timers.tick(45_000);
  peer.send({ type: "transaction", id, outcome: { type: "committed" } });
  assert.equal(await result, 1);
  t.mock.timers.reset();
});

test("transaction rejects an Interrupt with a scoped handle at the connection edge", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const b = await f.broker({ request(frame, peer) {
    if (frame.type !== "transaction") return false;
    peer.socket.write(`${JSON.stringify({ type: "event", event: { type: "interrupt", invocation: childInvocation }, tx: childTx })}\n`);
    return true;
  } });
  const service = await connect(b.tools());
  await service.ready();
  await assert.rejects(service.transact(async () => assert.fail("Invalid Begin must not run the callback.")), { kind: "unknown_outcome" });
  assert.equal(service.signal.aborted, true);
  await f.peers[0].closed;
});

test("enrollment, authentication and begin wait for the write lock without a time limit", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  let held = Promise.withResolvers<() => void>();
  const b = await f.broker({ request(frame, peer) {
    const { id } = frame;
    if (frame.type === "enroll") {
      held.resolve(() => peer.send({ type: "enrolled", id, service: identity }));
    } else if (frame.type === "auth") {
      held.resolve(() => { peer.send({ type: "authenticated", id, service: identity }); });
    } else if (frame.type === "transaction") {
      if (frame.op.type === "begin") held.resolve(() => peer.send({ type: "transaction", id, outcome: { type: "begun", tx: rootTx } }));
      else peer.send({ type: "transaction", id, outcome: { type: "committed" } });
    } else return false;
    return true;
  } });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const release = async () => {
    const reply = await held.promise;
    held = Promise.withResolvers();
    t.mock.timers.tick(600_000);
    reply();
  };
  const connecting = connect(b.tools());
  await release();
  await release();
  const service = await connecting;
  const done = service.transact(async () => "done");
  await release();
  assert.equal(await done, "done");
  assert.equal(service.signal.aborted, false);
});

test("the end of one transaction does not hold back the end of another", { timeout: 2000 }, async t => {
  const f = await fixture(t);
  for (const commits of [true, false]) {
    const held = Promise.withResolvers<() => void>();
    let begun = 0;
    const b = await f.broker({ request(frame, peer) {
      if (frame.type !== "transaction") return false;
      const { id, op } = frame;
      const end = () => peer.send({ type: "transaction", id, outcome: { type: op.type === "commit" ? "committed" : "rolled_back" } });
      if (op.type === "begin") peer.send({ type: "transaction", id, outcome: { type: "begun", tx: begun++ ? childTx : rootTx } });
      else if (op.tx === rootTx) held.resolve(end);
      else end();
      return true;
    } });
    const service = await connect(b.tools());
    const work = async () => { if (!commits) throw new Error("Roll back."); };
    const first = Promise.allSettled([service.transact(work)]);
    const release = await held.promise;
    await Promise.allSettled([service.transact(work)]);
    release();
    await first;
  }
});

/** A broker which closes, as the real one would, if it gets more than the SDK may send. */
function counting(hold: (frame: Extract<Request, { type: "data" }>) => boolean = () => false) {
  /** The open requests of the window, under "", and of each handle. */
  const active = new Map<string, number>();
  const held: (() => void)[] = [];
  const sent: string[] = [];
  let transactions = 0;
  const request = (frame: Request, peer: Peer) => {
    const { id } = frame;
    if (frame.type === "transaction") {
      sent.push(frame.op.type);
      // The broker refuses an end or a call while a statement of the handle runs.
      if (frame.op.type === "commit" && active.get(frame.op.tx)) { peer.socket.destroy(); return true; }
      const outcome = frame.op.type === "begin"
        ? { type: "begun" as const, tx: (++transactions).toString(16).padStart(32, "0") }
        : { type: frame.op.type === "commit" ? "committed" as const : "rolled_back" as const };
      setImmediate(() => peer.send({ type: "transaction", id, outcome }));
      return true;
    }
    if (frame.type !== "data" || frame.op.type !== "execute") return false;
    const place = frame.tx ?? "";
    const open = (active.get(place) ?? 0) + 1;
    sent.push(frame.op.statement.sql);
    if (open > (place ? 1 : 32)) { peer.socket.destroy(); return true; }
    active.set(place, open);
    const answer = () => {
      active.set(place, active.get(place)! - 1);
      peer.send({ type: "data", id, outcome: { type: "executed", result: emptyQuery } });
    };
    if (hold(frame)) held.push(answer);
    else setImmediate(answer);
    return true;
  };
  return { request, held, sent, active };
}

test("concurrent requests wait in the SDK for the window and are sent in order", { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const fake = counting();
  const b = await f.broker({ request: fake.request });
  const service = await connect(b.tools());
  const names = Array.from({ length: 1000 }, (_, i) => `SELECT ${i}`);
  await Promise.all(names.map(sql => service.execute(sql)));
  assert.deepEqual(fake.sent, names);
  await Promise.all(Array.from({ length: 100 }, () => service.transact(async tx => { await tx.execute("INSERT"); })));
  assert.equal(fake.sent.filter(name => name === "commit").length, 100);
});

test("a transaction runs and commits beside a full window, one statement of its handle at a time", { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const fake = counting(frame => frame.tx === undefined);
  const b = await f.broker({ request: fake.request });
  const service = await connect(b.tools());
  const entered = Promise.withResolvers<void>();
  const queued = Promise.withResolvers<void>();
  const transaction = service.transact(async tx => {
    entered.resolve();
    await queued.promise;
    await Promise.all(Array.from({ length: 50 }, (_, i) => tx.execute(`inside ${i}`)));
  });
  await entered.promise;
  const outside = Promise.all(Array.from({ length: 100 }, () => service.execute("outside")));
  queued.resolve();
  await transaction;
  assert.equal(fake.active.get(""), 32);
  assert.equal(fake.sent.filter(name => name.startsWith("inside")).length, 50);
  assert.equal(fake.sent.at(-1), "commit");
  const released = setInterval(() => fake.held.splice(0).forEach(answer => answer()), 1);
  await outside.finally(() => clearInterval(released));
});

test("an aborted request in the queue is never sent, and a close rejects the others as not sent", { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const full = Promise.withResolvers<void>();
  const fake = counting(() => { if (fake.active.get("") === 32) full.resolve(); return true; });
  const b = await f.broker({ request: fake.request });
  const service = await connect(b.tools());
  const sent = Array.from({ length: 32 }, () => assert.rejects(service.execute("sent"), { kind: "unknown_outcome" }));
  const stop = new AbortController();
  const aborted = assert.rejects(service.execute("aborted", [], { signal: stop.signal }), /operation cancelled/);
  const queued = Array.from({ length: 100_000 }, () => service.execute("queued"));
  const rejected = Promise.all(queued.map(one => assert.rejects(one, /^Error: Service connection closed\.$/)));
  await full.promise;
  stop.abort();
  await aborted;
  await service.close();
  await Promise.all([...sent, rejected]);
  assert.equal(fake.sent.length, 32);
  assert.equal(b.frames[0].filter(frame => frame.type === "cancel").length, 0);
});

const table = {
  name: "example.Item", owner: identity,
  definition: { name: "Item", schema: { type: "object" as const, properties: { id: { type: "string" as const } }, required: ["id"], additionalProperties: false as const } },
};

test("discovery and a called tool pass a window full of writes which wait for the transaction", { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const fake = counting(frame => !frame.tx);
  const invocation = "1".repeat(32);
  let callId = 0;
  const b = await f.broker({ request(frame, peer) {
    const { id } = frame;
    if (frame.type === "transaction" && frame.op.type === "begin") {
      peer.send({ type: "transaction", id, outcome: { type: "begun", tx: rootTx } });
    } else if (frame.type === "invoke" && frame.op.type === "register") {
      peer.send({ type: "invoke", id, outcome: { type: "registered" } });
    } else if (frame.type === "invoke" && frame.op.type === "search") {
      peer.send({ type: "invoke", id, outcome: { type: "found", tools: [] } });
    } else if (frame.type === "data" && frame.op.type === "tables") {
      peer.send({ type: "data", id, outcome: { type: "tables", tables: [] } });
    } else if (frame.type === "data" && frame.op.type === "describe_table") {
      peer.send({ type: "data", id, outcome: { type: "table", table } });
    } else if (frame.type === "invoke" && frame.op.type === "call") {
      callId = id;
      peer.send({ type: "event", tx: childTx, event: { type: "invoke", invocation, caller: identity, name: "echo", args: "{}" } });
    } else if (frame.type === "invoke" && frame.op.type === "return") {
      peer.send({ type: "invoke", id, outcome: { type: "returned" } });
      peer.send({ type: "invoke", id: callId, outcome: { type: "called", result: '"ok"' } });
    } else return fake.request(frame, peer);
    return true;
  } });
  const tools = b.tools();
  const service = await connect(tools);
  await service.register({ echo: tools.module.tool({ description: "Echo.", input: tools.module.obj({}), output: tools.module.str(),
    async run(_args, ctx) {
      await Promise.all(Array.from({ length: 10 }, () => ctx.execute("child")));
      return "ok";
    } }) });
  await service.ready();
  const entered = Promise.withResolvers<void>();
  const queued = Promise.withResolvers<void>();
  const transaction = service.transact(async tx => {
    entered.resolve();
    await queued.promise;
    assert.deepEqual(await service.search("x"), []);
    assert.deepEqual(await service.tables(), []);
    assert.deepEqual(await service.describeTable("example.item"), { name: table.name, owner: identity, schema: table.definition.schema, indexes: [] });
    // The call follows the queued statements of its handle.
    const parent = Array.from({ length: 8 }, () => tx.execute("parent"));
    assert.equal(await tx.call("example.echo", {}), "ok");
    await Promise.all(parent);
    assert.equal(fake.sent.filter(name => name === "parent").length, 8);
  });
  await entered.promise;
  const outside = Promise.all(Array.from({ length: 40 }, () => service.execute("outside")));
  queued.resolve();
  const released = setInterval(() => {
    if (fake.sent.includes("commit")) fake.held.splice(0).forEach(answer => answer());
  }, 1);
  await Promise.all([transaction, outside]).finally(() => clearInterval(released));
  assert.equal(fake.sent.filter(name => name === "child").length, 10);
});

test("a failed statement or callback ends the queue of its transaction before the rollback", { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const fake = counting();
  let fail = true;
  const b = await f.broker({ request(frame, peer) {
    if (frame.type !== "data" || frame.op.type !== "execute" || !fail) return fake.request(frame, peer);
    fake.sent.push(frame.op.statement.sql);
    setImmediate(() => peer.send({ type: "error", id: frame.id, kind: "conflict", message: "first" }));
    return true;
  } });
  const service = await connect(b.tools());
  let queued!: Promise<PromiseSettledResult<unknown>[]>;
  await assert.rejects(service.transact(async tx => {
    const statements = ["a", "b", "c"].map(sql => tx.execute(sql));
    queued = Promise.allSettled(statements);
    await Promise.all(statements);
  }), { kind: "conflict", message: "first" });
  assert.deepEqual((await queued).map(one => one.status), ["rejected", "rejected", "rejected"]);
  // The reply to "a" lets "b" go before the app sees the error. "c" is not sent.
  assert.deepEqual(fake.sent, ["begin", "a", "b", "rollback"]);
  fail = false;
  fake.sent.length = 0;
  const thrown = new Error("stop");
  await assert.rejects(service.transact(async tx => {
    queued = Promise.allSettled(["d", "e"].map(sql => tx.execute(sql)));
    throw thrown;
  }), error => error === thrown);
  // "d" was sent, so it keeps its own outcome.
  assert.deepEqual((await queued).map(one => one.status), ["fulfilled", "rejected"]);
  await service.listServices();
  assert.deepEqual(fake.sent, ["begin", "d", "rollback"]);
});

test("a commit waits for statements which the callback did not await, and an aborted one fails it", { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const fake = counting();
  const b = await f.broker({ request: fake.request });
  const service = await connect(b.tools());
  let last!: Promise<unknown>;
  await service.transact(async tx => {
    last = tx.execute("a");
  });
  await last;
  assert.deepEqual(fake.sent, ["begin", "a", "commit"]);
  fake.sent.length = 0;
  await assert.rejects(service.transact(async tx => {
    const stop = new AbortController();
    void tx.execute("a");
    void tx.execute("b", [], { signal: stop.signal });
    void tx.execute("c");
    stop.abort();
  }), /operation cancelled/);
  await service.listServices();
  assert.equal(fake.sent.includes("b") || fake.sent.includes("commit"), false);
});

test("a failure of a statement or call which the callback did not await or caught fails the transaction", { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const fake = counting();
  let conflict = true;
  const b = await f.broker({ request(frame, peer) {
    if (frame.type !== "invoke" || frame.op.type !== "call") return fake.request(frame, peer);
    const { id } = frame;
    fake.sent.push("call");
    setImmediate(() => peer.send(conflict ? { type: "error", id, kind: "conflict", message: "no" }
      : { type: "invoke", id, outcome: { type: "called", result: '"ok"' } }));
    return true;
  } });
  const service = await connect(b.tools());
  const end = async () => {
    await service.listServices();
    const last = fake.sent.at(-1);
    fake.sent.length = 0;
    return last;
  };
  await assert.rejects(service.transact(async tx => { void tx.execute("a", [undefined as never]); }), TypeError);
  assert.equal(await end(), "rollback");
  await assert.rejects(service.transact(async tx => { await tx.execute("x".repeat(65 * 1024)).catch(() => {}); }));
  assert.equal(await end(), "rollback");
  for (const use of ["call", "client"] as const) {
    await assert.rejects(service.transact(async tx => {
      if (use === "call") void tx.call("example.echo", {});
      else void (tx.client("example") as unknown as { echo(): Promise<string> }).echo();
    }), { kind: "conflict" });
    assert.equal(await end(), "rollback");
  }
  await assert.rejects(service.transact(async tx => { await tx.call("example.echo", {}).catch(() => {}); }), { kind: "conflict" });
  assert.equal(await end(), "rollback");
  const thrown = new Error("stop");
  await assert.rejects(service.transact(async tx => {
    await tx.call("example.echo", {}).catch(() => {});
    throw thrown;
  }), error => error === thrown);
  assert.equal(await end(), "rollback");
  conflict = false;
  await service.transact(async tx => { void tx.call("example.echo", {}); });
  assert.deepEqual(fake.sent, ["begin", "call", "commit"]);
});

test("a commit waits for a statement which unawaited code starts after an earlier one", { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const fake = counting();
  const b = await f.broker({ request(frame, peer) {
    if (frame.type !== "data" || frame.op.type !== "execute" || frame.op.statement.sql !== "bad") return fake.request(frame, peer);
    const { id } = frame;
    fake.sent.push("bad");
    setImmediate(() => peer.send({ type: "error", id, kind: "conflict", message: "no" }));
    return true;
  } });
  const service = await connect(b.tools());
  const chain = (second: string) => service.transact(async tx => {
    void (async () => {
      await tx.execute("a");
      await tx.execute(second);
    })().catch(() => {});
  });
  await chain("b");
  assert.deepEqual(fake.sent, ["begin", "a", "b", "commit"]);
  fake.sent.length = 0;
  await assert.rejects(chain("bad"), { kind: "conflict" });
  await service.listServices();
  assert.deepEqual(fake.sent, ["begin", "a", "bad", "rollback"]);
});

test("a service whose cleanup closes a watch starts again after an edit and after a dropped connection", { timeout: 10_000 }, async t => {
  const f = await fixture(t);
  const b = await f.broker({ request(frame, peer) {
    if (frame.type !== "data") return false;
    const { id } = frame;
    if (frame.op.type === "watch") peer.send({ type: "data", id, outcome: watchReset() });
    else if (frame.op.type === "unwatch") peer.send({ type: "data", id, outcome: { type: "unwatched", watch: frame.op.watch } });
    return true;
  } });
  const root = join(f.root, "project");
  const directory = join(root, ".koapp", "services");
  mkdirSync(directory, { recursive: true });
  const source = (title: string) => `
    import { service } from "ko:app/data";
    export default service("example", { title: "${title}", async start(self) {
      const watch = self.watch("SELECT 42");
      await watch[Symbol.asyncIterator]().next();
      return () => watch.close();
    } });
  `;
  const path = join(directory, "watch.ts");
  writeFileSync(path, source("first"));
  const project = await authorize(root, { stateHome: f.stateHome, interactive: true, platform: process.platform,
    ask: async () => "y", notify() {}, handoff: async () => {} });
  assert.equal(project.type, "approved");
  let failures: string[] = [];
  let time = 0;
  const lost = Promise.withResolvers<void>();
  const host = serviceHost(project, {
    tools: scope => hostTools(b.binding, scope),
    now: () => time,
    report(value) {
      failures = value.map(row => row.kind === "failed" ? row.error : row.step);
      if (failures[0]?.startsWith("Connection lost")) lost.resolve();
    },
  });
  const ready = () => b.frames.filter(frames => frames.some(frame => frame.type === "ready")).length;
  const started = async () => { await host.scan(); await host.idle(); };
  try {
    await started();
    assert.equal(ready(), 1);
    writeFileSync(path, source("second"));
    await started();
    assert.deepEqual(failures, []);
    assert.equal(ready(), 2);
    f.peers.at(-1)!.socket.destroy();
    await lost.promise;
    await host.idle();
    assert.deepEqual(failures, ["Connection lost: Service broker disconnected. The service starts again."]);
    time += 1000;
    await started();
    assert.deepEqual(failures, []);
    assert.equal(ready(), 3);
  } finally { await host.close(); }
});
