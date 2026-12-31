import { appsFeed } from "./dashboard/apps-feed.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { dashboardCalls, supervisor } from "./dashboard-host.ts";
import { appLauncher } from "./dashboard-place.ts";

const init = { type: "init", project: { type: "approved", root: "/project", device: "1", inode: "2" }, owner: "pane_1", session: "session_1", services: true };
const body = { parent: init.owner, session: init.session, name: "Todo" };
const placement = { pane: "pane_2", window: "window_2", session: init.session };
const line = (value: unknown) => JSON.stringify(value) + "\n";
const launches = (edge: ReturnType<typeof supervisor>) => appLauncher(edge, {
  name: () => "Todo", open: async (_id, signal) => (await edge.open(body, signal)).pane,
});

async function pair(t: TestContext, deadlines?: Parameters<typeof supervisor>[2], owner = init.owner) {
  const dir = await mkdtemp("/tmp/ko-dash-test-");
  const path = join(dir, "s");
  const server = createServer({ allowHalfOpen: true });
  t.after(async () => { server.close(); await rm(dir, { recursive: true, force: true }); });
  server.listen(path);
  await once(server, "listening");
  const connected = once(server, "connection");
  const peer = createConnection({ path, allowHalfOpen: true });
  const [socket] = await connected;
  t.after(() => { peer.destroy(); socket.destroy(); });
  return { peer, edge: supervisor(socket, owner, deadlines) };
}

test("dashboard sends one exchange at a time and does not retry refusals", async t => {
  const { peer, edge } = await pair(t);
  peer.write(line(init).slice(0, -1));
  peer.write("\n");
  assert.deepEqual(await edge.ready, init);
  const cancelled = AbortSignal.abort();
  await assert.rejects(edge.open(body, cancelled), error => error === cancelled.reason);
  const request = once(peer, "data");
  const first = edge.open(body, new AbortController().signal);
  const second = edge.open(body, new AbortController().signal);
  const [bytes] = await request;
  assert.equal(bytes.toString(), line({ type: "open", body }));
  const next = once(peer, "data");
  peer.write(line({ type: "error" }));
  await assert.rejects(first, { message: "Cannot open this app." });
  assert.equal((await next)[0].toString(), line({ type: "open", body }));
  peer.write(line({ type: "opened", placement }));
  assert.deepEqual(await second, placement);
});

test("the checkout launcher refuses a missing or stale Node pin without using PATH", async t => {
  const dir = await mkdtemp("/tmp/ko-dash-launch-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const app = join(dir, "webview/app/bin");
  const assets = join(dir, "build/koapp/share/koapp-dashboard");
  const ko = join(dir, "build/ko/bin");
  const broker = join(dir, "build/koapp/bin");
  await Promise.all([app, assets, ko, broker].map(path => mkdir(path, { recursive: true })));
  const launcher = join(app, "koapp");
  await copyFile(join(import.meta.dirname, "bin/koapp"), launcher);
  const marker = "#!/bin/sh\n: > executed\n";
  for (const path of [join(ko, "ko"), join(broker, "koapp-broker"), join(dir, "node")]) {
    await writeFile(path, marker, { mode: 0o700 });
  }
  const html = join(assets, "index.html");
  const pin = join(assets, "node-path");
  await writeFile(html, "original dashboard document");
  const run = () => promisify(execFile)("/bin/sh", [launcher, "dashboard"], { cwd: dir, env: { PATH: dir }, timeout: 1000 });
  const refused = () => assert.rejects(run(), { code: 1, stderr: "koapp dashboard: run make -C webview/app dashboard in the checkout\n" });
  await refused();
  const stale = join(dir, "no-node") + "\n";
  await writeFile(pin, stale);
  await refused();
  assert.equal(await readFile(html, "utf8"), "original dashboard document");
  assert.equal(await readFile(pin, "utf8"), stale);
  await assert.rejects(readFile(join(dir, "executed")), { code: "ENOENT" });
});

test("dashboard requires the service feed", async t => {
  for (const services of [undefined, false]) {
    const { peer, edge } = await pair(t);
    peer.write(line({ ...init, services }));
    await assert.rejects(edge.ready, /authorization ended/);
  }
});

test("dashboard rejects an incomplete init at EOF", async t => {
  const { peer, edge } = await pair(t);
  peer.end(line(init).slice(0, -1));
  await assert.rejects(edge.ready, /authorization ended/);
  assert.equal(edge.signal.aborted, true);
});

test("dashboard revokes a pending launch on EOF", async t => {
  const { peer, edge } = await pair(t);
  peer.write(line(init));
  await edge.ready;
  const request = once(peer, "data");
  const opened = edge.open(body, new AbortController().signal);
  await request;
  peer.end();
  await assert.rejects(opened, /authorization ended/);
  await assert.rejects(edge.open(body, new AbortController().signal), /authorization ended/);
});

const serviceRequest = line({ type: "services" });
const serviceRow = {
  connection: "a".repeat(32), id: "ba81fb1a-7fff-4bd0-8f25-f2796f002c23", name: "todo", title: "Todo",
  description: "Track tasks.", connected_at: "2025-03-19T13:15:00.000Z", ready: false, tools: ["todo.list"],
};
const failure = { kind: "failed", path: ".koapp/services/tasks.ts", error: "Cannot load the service." };
const stacked = { ...failure, stack: "Error: x\n    at .koapp/services/tasks.ts:1:1" };
const starting = { kind: "starting", path: ".koapp/services/mail.ts", step: "Connect" };
const feed = { type: "services", rows: [serviceRow], failures: [failure] };

async function live(t: TestContext, deadlines?: Parameters<typeof supervisor>[2]) {
  const { peer, edge } = await pair(t, deadlines);
  peer.write(line(init));
  await edge.ready;
  return { peer, edge };
}

test("service snapshots use the larger bound and preserve producer order and duplicate names", async t => {
  const { peer, edge } = await live(t);
  const rows = Array.from({ length: 20 }, (_, i) => ({
    ...serviceRow, connection: i.toString(16).padStart(32, "0"), description: "×".repeat(2048), ready: i === 1,
  }));
  const request = once(peer, "data");
  const reading = edge.services();
  assert.equal((await request)[0].toString(), serviceRequest);
  const bytes = Buffer.from(line({ ...feed, rows, failures: [stacked, starting] }));
  assert.ok(bytes.length > 65536);
  peer.write(bytes.subarray(0, 511));
  peer.write(bytes.subarray(511, 65536));
  peer.write(bytes.subarray(65536));
  assert.deepEqual(await reading, { kind: "live", rows: [
    ...rows.map(row => ({ kind: row.ready ? "ready" : "connected", key: row.connection, id: row.id,
      name: row.name, title: row.title, description: row.description, connectedAt: Date.parse(row.connected_at), tools: row.tools })),
    stacked, starting,
  ] });
  const oversize = edge.services();
  peer.write(line({ type: "services_unavailable" }));
  assert.deepEqual(await oversize, { kind: "unavailable", reason: "The service snapshot is too large." });
  const empty = edge.services();
  const emptyFeed = JSON.stringify({ ...feed, rows: [], failures: [] });
  peer.write(emptyFeed.padEnd(4194303) + "\n");
  assert.deepEqual(await empty, { kind: "live", rows: [] });
});

test("open reply keeps the original response bound after a large service read", async t => {
  const { peer, edge } = await live(t);
  const readRequest = once(peer, "data");
  const reading = edge.services();
  assert.equal((await readRequest)[0].toString(), serviceRequest);
  peer.write(line(feed));
  assert.equal((await reading).kind, "live");
  const opening = edge.open(body);
  peer.write(JSON.stringify({ type: "opened", placement }).padEnd(65536) + "\n");
  await assert.rejects(opening, /authorization ended/);
});

test("private pane, session, and window IDs fit in u64", async t => {
  const max = "18446744073709551615";
  const overflow = "18446744073709551616";
  const admitted = { ...init, owner: `pane_${max}`, session: `session_${max}` };
  const { peer, edge } = await pair(t, undefined, admitted.owner);
  peer.write(line(admitted));
  assert.deepEqual(await edge.ready, admitted);
  const placed = { session: admitted.session, window: `window_${max}`, pane: `pane_${max}` };
  const opening = edge.open({ ...body, session: admitted.session });
  peer.write(line({ type: "opened", placement: placed }));
  assert.deepEqual(await opening, placed);
  const invalid = edge.open({ ...body, session: admitted.session });
  peer.write(line({ type: "opened", placement: { ...placed, window: `window_${overflow}` } }));
  await assert.rejects(invalid, /authorization ended/);
  for (const bad of [
    { ...admitted, owner: `pane_${overflow}` },
    { ...admitted, session: `session_${overflow}` },
  ]) {
    const { peer, edge } = await pair(t, undefined, bad.owner);
    peer.write(line(bad));
    await assert.rejects(edge.ready, /authorization ended/);
  }
});

test("invalid service replies end authorization", async t => {
  for (const [name, reply] of Object.entries({
    oversized: JSON.stringify(feed).padEnd(4194304) + "\n",
    oversizedRefusal: JSON.stringify({ type: "services_unavailable" }).padEnd(65536) + "\n",
    malformed: "{\n",
    extra: line({ ...feed, token: "token" }),
    mixed: line(feed) + line({ type: "services_unavailable" }),
    duplicate: line({ ...feed, rows: [serviceRow, serviceRow] }),
    tooManyRows: line({ ...feed, rows: Array.from({ length: 129 }, (_, i) => ({ ...serviceRow, connection: i.toString(16).padStart(32, "0") })) }),
    rowToken: line({ ...feed, rows: [{ ...serviceRow, token: "token" }] }),
    invalidTool: line({ ...feed, rows: [{ ...serviceRow, tools: ["other.list"] }] }),
    unsafePath: line({ ...feed, failures: [{ ...failure, path: ".koapp/services/../private.ts" }] }),
    rawPath: line({ ...feed, failures: [{ ...failure, path: "/project/.koapp/services/tasks.ts" }] }),
    control: line({ ...feed, failures: [{ ...failure, error: "Cannot load.\n" }] }),
    longError: line({ ...feed, failures: [{ ...failure, error: "×".repeat(513) }] }),
    longReport: line({ ...feed, failures: Array(65).fill({ ...failure, error: "x".repeat(1024) }) }),
    opened: line({ type: "opened", placement }),
  })) await t.test(name, async t => {
    const { peer, edge } = await live(t);
    const reading = edge.services();
    peer.write(reply);
    await assert.rejects(reading, /authorization ended/);
    assert.equal(edge.signal.aborted, true);
  });
});

test("a service read runs between two steps of a launch, and one launch runs at a time", async t => {
  const { peer, edge } = await live(t);
  const calls = dashboardCalls(edge, { project: "/project", apps: [], issues: [], services: { kind: "connecting" } }, {
    apps: [], issues: [], list: async () => ({ apps: [], issues: [] }), name: () => "Todo", open: async () => "pane_2",
  }, launches(edge));
  const signal = new AbortController().signal;
  let next = once(peer, "data");
  const opening = calls.open.run("todo", "beside", signal);
  await assert.rejects(calls.open.run("todo", "beside", signal), /already opening/);
  assert.equal((await next)[0].toString(), line({ type: "open", body }));
  const reading = calls.services.run(signal);
  next = once(peer, "data");
  peer.write(line({ type: "opened", placement }));
  assert.equal((await next)[0].toString(), serviceRequest);
  next = once(peer, "data");
  peer.write(line(feed));
  assert.equal((await reading).kind, "live");
  assert.equal((await next)[0].toString(), line({ type: "place", pane: "pane_2" }));
  peer.write(line({ type: "done" }));
  assert.deepEqual(await opening, { pane: "pane_2" });
  next = once(peer, "data");
  const shown = calls.place.run(signal);
  assert.equal((await next)[0].toString(), line({ type: "panes" }));
  peer.write(line({ type: "panes", panes: [{ pane: "pane_2", state: "live", beside: true, serving: true, closeable: false, children: false }] }));
  assert.deepEqual(await shown, { open: "todo" });
});

test("a queued read goes only if it still has a subscriber", async t => {
  const { peer, edge } = await live(t);
  const calls = dashboardCalls(edge, { project: "/project", apps: [], issues: [], services: { kind: "connecting" } }, {
    apps: [], issues: [], list: async () => ({ apps: [], issues: [] }), name: () => "Todo", open: async () => "pane_2",
  }, launches(edge));
  const signal = new AbortController().signal;
  for (const keepSubscriber of [true, false]) {
    const outgoing = once(peer, "data");
    const opening = calls.open.run("todo", "tab", signal);
    assert.equal((await outgoing)[0].toString(), line({ type: "open", body }));
    const first = new AbortController(), second = new AbortController();
    const one = calls.services.run(first.signal), two = calls.services.run(second.signal);
    first.abort();
    if (!keepSubscriber) second.abort();
    let next = once(peer, "data");
    peer.write(line({ type: "opened", placement }));
    await opening;
    if (keepSubscriber) {
      assert.equal((await next)[0].toString(), serviceRequest);
      peer.write(line(feed));
      assert.equal((await two).kind, "live");
      await one;
    } else {
      assert.equal((await one).kind, "disconnected");
      await two;
      const final = calls.open.run("todo", "tab", signal);
      assert.equal((await next)[0].toString(), line({ type: "open", body }));
      peer.write(line({ type: "opened", placement }));
      await final;
    }
  }
});

test("invalid pane replies end authorization", async t => {
  const row = { pane: "pane_2", state: "live", beside: true, serving: true, closeable: false, children: false };
  for (const reply of [{ type: "panes", panes: [{ ...row, state: "dead" }] }, { type: "panes", panes: [{ ...row, extra: 1 }] },
    { type: "panes", panes: [{ ...row, pane: "2" }] }, { type: "done" }]) {
    const { peer, edge } = await live(t);
    const request = once(peer, "data");
    const reading = edge.panes();
    await request;
    peer.write(line(reply));
    await assert.rejects(reading, /authorization ended/);
  }
});

test("a service reply without a request ends authorization", async t => {
  const { peer, edge } = await live(t);
  const ended = once(edge.signal, "abort");
  peer.write(line(feed));
  await ended;
  await assert.rejects(edge.services(), /authorization ended/);
});

test("cancellation skips an unsent read and drains a sent read", async t => {
  const { peer, edge } = await live(t);
  const canceled = AbortSignal.abort();
  await assert.rejects(edge.services(canceled), error => error === canceled.reason);
  const outgoing = once(peer, "data");
  const late = new AbortController();
  const reading = edge.services(late.signal);
  assert.equal((await outgoing)[0].toString(), serviceRequest);
  late.abort();
  const next = once(peer, "data");
  const opening = edge.open(body);
  peer.write(line(feed));
  assert.equal((await reading).kind, "live");
  assert.equal((await next)[0].toString(), line({ type: "open", body }));
  peer.write(line({ type: "opened", placement }));
  assert.deepEqual(await opening, placement);
});

test("a service read with no reply ends at the whole-read deadline", async t => {
  const { edge } = await live(t, { init: 1000, partial: 1000, open: 1000, services: 25 });
  await assert.rejects(edge.services(), /authorization ended/);
});

test("dashboard ends a partial reply within its deadline", async t => {
  const { peer, edge } = await pair(t, { init: 1000, partial: 25, open: 1000 });
  peer.write(line(init));
  await edge.ready;
  const request = once(peer, "data");
  const opened = edge.open(body, new AbortController().signal);
  await request;
  peer.write('{"type":"opened"');
  await assert.rejects(opened, /authorization ended/);
});

test("the tables call shares one read, and a refusal does not end the authorization", async t => {
  const { peer, edge } = await live(t);
  const calls = dashboardCalls(edge, { project: "/project", apps: [], issues: [], services: { kind: "connecting" } }, {
    apps: [], issues: [], list: async () => ({ apps: [], issues: [] }), name: () => "Todo", open: async () => "pane_2",
  }, launches(edge));
  const signal = new AbortController().signal;
  let next = once(peer, "data");
  const first = calls.tables.run(signal), second = calls.tables.run(signal);
  assert.equal((await next)[0].toString(), line({ type: "tables" }));
  // Larger than the bound of the other replies.
  const tables = Array.from({ length: 2000 }, (_, i) => ({ service: "todo", name: `task_${i}` }));
  peer.write(line({ type: "tables", tables }));
  assert.deepEqual(await first, tables);
  assert.deepEqual(await second, tables);
  next = once(peer, "data");
  const refused = calls.tables.run(signal);
  await next;
  peer.write(line({ type: "error" }));
  await assert.rejects(refused, { message: "Cannot read the tables." });
  assert.equal(edge.signal.aborted, false);
});

test("an invalid tables reply ends authorization", async t => {
  const table = { service: "todo", name: "task" };
  for (const [name, reply] of Object.entries({
    extra: { type: "tables", tables: [], token: "token" },
    extraField: { type: "tables", tables: [{ ...table, title: "Tasks" }] },
    missing: { type: "tables", tables: [{ service: "todo" }] },
    control: { type: "tables", tables: [{ ...table, name: "a\nb" }] },
    empty: { type: "tables", tables: [{ ...table, name: "" }] },
    services: feed,
  })) await t.test(name, async t => {
    const { peer, edge } = await live(t);
    const reading = edge.tables();
    peer.write(line(reply));
    await assert.rejects(reading, /authorization ended/);
    assert.equal(edge.signal.aborted, true);
  });
});

test("the log call takes one target and reads one at a time", async t => {
  const { edge } = await live(t);
  const gate = Promise.withResolvers<[]>();
  const asked: unknown[] = [];
  const calls = dashboardCalls(edge, { project: "/project", apps: [], issues: [], services: { kind: "connecting" } }, {
    apps: [], issues: [], list: async () => ({ apps: [], issues: [] }), name: () => "Todo", open: async () => "pane_2",
  }, launches(edge), target => { asked.push(target); return asked.length === 1 ? gate.promise : Promise.reject(new Error("PRIVATE")); });
  const signal = new AbortController().signal;
  for (const target of [null, "a", {}, { file: 1 }, { file: "a", name: "b" }]) {
    await assert.rejects(calls.logs.run(target, signal), /Cannot read the log/);
  }
  const first = calls.logs.run({ file: "a.ts" }, signal);
  const second = assert.rejects(calls.logs.run({ name: "a" }, signal), /^Error: Cannot read the log\.$/);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(asked.length, 1);
  gate.resolve([]);
  assert.deepEqual(await first, []);
  await second;
  assert.deepEqual(asked, [{ file: "a.ts" }, { name: "a" }]);
});

test("the apps call reads one list at a time and gives the reason of a failed read", async t => {
  const { edge } = await live(t);
  const gate = Promise.withResolvers<{ apps: []; issues: [] }>();
  let reads = 0;
  const calls = dashboardCalls(edge, { project: "/project", apps: [], issues: [], services: { kind: "connecting" } }, {
    apps: [], issues: [], name: () => "Todo", open: async () => "pane_2",
    list: () => ++reads === 1 ? gate.promise : Promise.reject(new Error("Cannot list the apps directory.")),
  }, launches(edge));
  const both = [calls.apps.run(), calls.apps.run()];
  gate.resolve({ apps: [], issues: [] });
  assert.deepEqual(await Promise.all(both), [{ apps: [], issues: [] }, { apps: [], issues: [] }]);
  assert.equal(reads, 1);
  assert.deepEqual(await calls.apps.run(), { error: "Cannot list the apps directory." });
});

test("the page shows a new apps list only when it differs, and keeps the last one over a failed read", () => {
  const app = { kind: "file", id: "a.ts", name: "a", description: "" } as const;
  const issue = { id: "b.ts", message: "Invalid app entry." };
  const next = appsFeed({ apps: [app], issues: [issue] });
  assert.equal(next({ apps: [app], issues: [issue] }), undefined);
  const added = { apps: [app, { ...app, id: "c.ts", name: "c" }], issues: [] };
  assert.deepEqual(next(added), added);
  const changed = { apps: [{ ...app, name: "renamed" }], issues: [] };
  assert.deepEqual(next(changed), changed);
  const failed = { apps: changed.apps, issues: [{ id: ".koapp/apps", message: "No access." }] };
  assert.deepEqual(next({ error: "No access." }), failed);
  assert.equal(next({ error: "No access." }), undefined);
  assert.deepEqual(next(changed), changed);
  assert.deepEqual(next({ apps: [], issues: [] }), { apps: [], issues: [] });
});

test("the snapshot gives the apps of the last good list", async t => {
  const { edge } = await live(t);
  const app = { kind: "file", id: "a.ts", name: "a", description: "" } as const;
  const lists = [Promise.resolve({ apps: [app], issues: [] }), Promise.reject(new Error("No access."))];
  lists[1]!.catch(() => {});
  const calls = dashboardCalls(edge, { project: "/project", apps: [], issues: [], services: { kind: "connecting" } }, {
    apps: [], issues: [], name: () => "Todo", open: async () => "pane_2", list: () => lists.shift()!,
  }, launches(edge));
  for (let n = 0; n < 2; n++) {
    await calls.apps.run();
    assert.deepEqual((await calls.snapshot.run()).apps, [app]);
  }
});

test("a launch whose page goes away during the layout edit still takes the place", async t => {
  const { peer, edge } = await live(t);
  const calls = dashboardCalls(edge, { project: "/project", apps: [], issues: [], services: { kind: "connecting" } }, {
    apps: [], issues: [], list: async () => ({ apps: [], issues: [] }), name: () => "Todo", open: async () => "pane_2",
  }, launches(edge));
  const signal = new AbortController().signal;
  await assert.rejects(calls.open.run("todo", "beside", AbortSignal.abort()));
  const page = new AbortController();
  let next = once(peer, "data");
  const opening = calls.open.run("todo", "beside", page.signal);
  opening.catch(() => {});
  assert.equal((await next)[0].toString(), line({ type: "open", body }));
  next = once(peer, "data");
  peer.write(line({ type: "opened", placement }));
  assert.equal((await next)[0].toString(), line({ type: "place", pane: "pane_2" }));
  page.abort();
  const row = { pane: "pane_2", state: "live", beside: true, serving: true, closeable: false, children: false };
  // The page which loads again sees the launch, and then its result.
  assert.deepEqual(await calls.place.run(signal), { starting: "todo" });
  peer.write(line({ type: "done" }));
  assert.deepEqual(await opening, { pane: "pane_2" });
  next = once(peer, "data");
  const shown = calls.place.run(signal);
  assert.equal((await next)[0].toString(), line({ type: "panes" }));
  peer.write(line({ type: "panes", panes: [row] }));
  assert.deepEqual(await shown, { open: "todo" });
});
