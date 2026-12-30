import assert from "node:assert/strict";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { NoBrokerError, paneDiscovery } from "./pane.ts";

const instance = "a".repeat(32);
const otherInstance = "b".repeat(32);
const token = "c".repeat(32);
const pane = "pane_18446744073709551615";
const session = "session_1";
const database = "00000000-0000-4000-8000-000000000001";
const otherDatabase = "00000000-0000-4000-8000-000000000002";
const welcome = { type: "welcome", version: 1, instance, session, database, connection: "d".repeat(32) } as const;
const leaf = { pane, cols: 80, rows: 24 };
const window = { id: "window_1", name: "test", focus: pane, ...leaf, tree: leaf, vars: {} };
const listing = { id: pane, dead: null, command: [], cwd: "/tmp", started: 0, surface: "terminal", title: "test", vars: {} };
const opened = { state: "open", id: session, name: "test", windows: [window], floats: [], vars: {} };
const layout = (sessions: object[] = [opened], panes: object[] = [listing]) => ({ layout: { sessions }, panes, revision: 1 });

async function fixture(t: TestContext) {
  const dir = await fs.mkdtemp("/tmp/ko-pane-test-");
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const ko = join(dir, "ko");
  const log = join(dir, "log");
  const state = join(dir, "state");
  const facts = { ko, KO_SOCKET: join(dir, "socket"), KO_PANE: pane, KO_PANE_TOKEN: token };
  await fs.writeFile(ko, `#!${process.execPath}
const fs = require('node:fs');
const env = { ...process.env };
if (process.platform === 'darwin') delete env.__CF_USER_TEXT_ENCODING;
const argv = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv, env }) + '\\n');
const state = JSON.parse(fs.readFileSync(${JSON.stringify(state)}, 'utf8'));
const second = argv[1] === '/version' && fs.readFileSync(${JSON.stringify(log)}, 'utf8').trimEnd().split('\\n').at(-2)?.includes('/layout');
if (state.stall) setInterval(() => {}, 1000);
else if (state.oversize) process.stdout.write('x'.repeat(65_537));
else if (state.utf8) process.stdout.write(Buffer.from([0xff]));
else if (state.refuse === argv[1] || (second && state.refuseFinal)) {
  process.stdout.write(JSON.stringify({ kind: 'refused', message: env.KO_PANE_TOKEN }));
  process.exitCode = 1;
} else if (state.fail || (second && state.failFinal)) {
  process.stderr.write(env.KO_PANE_TOKEN);
  process.stdout.write(env.KO_SOCKET);
  process.exitCode = 1;
} else if (state.bad) process.stdout.write(env.KO_PANE_TOKEN);
else {
  process.stdout.write(JSON.stringify(argv[1] === '/version' ? { instance: second && state.after ? state.after : state.instance } : state.layout));
}
`, { mode: 0o700 });
  const calls = async () => (await fs.readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  const set = (override: object = {}) => fs.writeFile(state, JSON.stringify({ instance, layout: layout(), ...override }));
  await set();
  const uid = process.getuid!();
  const directory = `/tmp/koapp-${uid}`;
  const socket = `${directory}/${instance}-${session}.sock`;
  const node = { kind: constants.S_IFDIR, dirUid: uid, mode: 0o700, sockKind: constants.S_IFSOCK, sockUid: uid, missing: false };
  const stat = t.mock.method(fs, "lstat", async (path: string) => {
    if (path === directory) return { uid: node.dirUid, mode: node.mode, isDirectory: () => node.kind === constants.S_IFDIR };
    assert.equal(path, socket);
    if (node.missing) throw new Error(token);
    return { uid: node.sockUid, isSocket: () => node.sockKind === constants.S_IFSOCK };
  });
  return { facts, log, calls, set, socket, uid, node, stat };
}

test("launches only the explicit executable with fixed argv and copied pane environment", async t => {
  const { facts, calls, socket } = await fixture(t);
  const { ko, ...env } = facts;
  const scope = paneDiscovery(facts);
  Object.assign(facts, { ko: "/missing", KO_SOCKET: "/missing/socket", KO_PANE: "pane_1", KO_PANE_TOKEN: instance });
  const attempt = await scope.discover();
  assert.equal(attempt.socket, socket);
  assert.deepEqual(attempt.hello, { type: "hello", version: 1, instance, pane, session, token });
  assert.deepEqual(await calls(), ["/version", "/layout", "/version"].map(route => ({ argv: ["api", route], env })));
  assert.throws(() => paneDiscovery({ ...facts, ko: "ko" }), /facts/);
});

test("preserves explicit server directory spelling in the child environment", async t => {
  const { facts, calls } = await fixture(t);
  const endpoints = ["/tmp/a/../state/socket", "/tmp/a/./state/socket", "/tmp/a//state/socket", "/socket"];
  for (const KO_SOCKET of endpoints) await paneDiscovery({ ...facts, KO_SOCKET }).discover();
  assert.deepEqual((await calls()).map(({ env }) => env.KO_SOCKET), endpoints.flatMap(path => [path, path, path]));
});

test("rejects malformed or inexact facts before execution", async t => {
  const { facts, log } = await fixture(t);
  for (const patch of [
    { ko: "ko" }, { ko: `${facts.ko}\0` }, { KO_SOCKET: undefined }, { KO_SOCKET: "relative/socket" },
    { KO_SOCKET: "/tmp/" }, { KO_SOCKET: "/tmp/not-socket" }, { KO_SOCKET: "/tmp/server/socket/" },
    { KO_SOCKET: "/tmp/server//socket" }, { KO_SOCKET: "/tmp/server/./socket" },
    { KO_SOCKET: "/tmp/bad,dir/socket" }, { KO_SOCKET: "/tmp/bad\0dir/socket" },
    { KO_SOCKET: `/tmp/${"é".repeat(46)}/socket` }, { KO_SOCKET: "/tmp/\ud800/socket" },
    { KO_PANE: "pane_18446744073709551616" }, { KO_PANE: "pane_01" }, { KO_PANE: "pane_+1" },
    { KO_PANE: "pane_1\n" }, { KO_PANE_TOKEN: token.toUpperCase() }, { KO_PANE_TOKEN: `${token}\n` },
  ]) assert.throws(() => paneDiscovery({ ...facts, ...patch } as typeof facts), /facts/);
  await assert.rejects(fs.access(log), { code: "ENOENT" });
});

test("accepts float and split membership but rejects duplicate or malformed identity records", async t => {
  const { facts, set } = await fixture(t);
  const split = { split: "v", children: [leaf, { ...leaf, pane: "pane_1" }] };
  for (const membership of [{ windows: [], floats: [leaf] }, { windows: [{ ...window, tree: split }] }]) {
    await set({ layout: layout([{ ...opened, ...membership }]) });
    assert.equal((await paneDiscovery(facts).discover()).hello.session, session);
  }
  for (const bad of [
    layout([opened, { ...opened, id: "session_2" }]), layout([opened, opened]),
    layout([{ ...opened, floats: [leaf] }]), layout([opened], [listing, listing]),
    layout([{ ...opened, id: "session_18446744073709551616" }]), layout([opened], [{ ...listing, id: "pane_01" }]),
    layout([{ ...opened, windows: [{ tree: { ...leaf, children: [] } }] }]),
  ]) {
    await set({ layout: bad });
    await assert.rejects(paneDiscovery(facts).discover(), /Invalid ko pane discovery response/);
  }
});

test("retirement rejects outstanding accepts and a return to the original binding", async t => {
  const { facts, set } = await fixture(t);
  for (const changed of [
    { layout: layout([{ ...opened, id: "session_2" }]) },
    { layout: layout([], []) },
    { layout: layout([{ ...opened, state: "closed", windows: ["test"] }], []) },
    { layout: layout([opened], [{ ...listing, runtime: "test" }]) },
    { layout: layout([opened], [{ ...listing, dead: { exit: 0 } }]) },
    { instance: otherInstance }, { after: otherInstance },
  ]) {
    await set();
    const scope = paneDiscovery(facts);
    const first = await scope.discover();
    await set(changed);
    await assert.rejects(scope.discover(), /identity changed/);
    assert.throws(() => first.accept(welcome), /scope has ended/);
    await set();
    await assert.rejects(scope.discover(), /scope has ended/);
  }
});

test("an observed move retires pending accepts even if the final probe would fail", async t => {
  const { facts, calls, set } = await fixture(t);
  const scope = paneDiscovery(facts);
  const pending = await scope.discover();
  await set({ layout: layout([{ ...opened, id: "session_2" }]), failFinal: true });
  await assert.rejects(scope.discover(), /identity changed/);
  assert.throws(() => pending.accept(welcome), /scope has ended/);
  assert.deepEqual((await calls()).slice(3).map(({ argv }) => argv), [["api", "/version"], ["api", "/layout"]]);
});

test("a structured pane refusal retires the scope and redacts the refusal body", async t => {
  const { facts, set } = await fixture(t);
  for (const refusal of [{ refuse: "/version" }, { refuse: "/layout" }, { refuseFinal: true }]) {
    await set();
    const scope = paneDiscovery(facts);
    const pending = await scope.discover();
    await set(refusal);
    await assert.rejects(scope.discover(), { message: "Ko pane discovery identity changed or is no longer live." });
    assert.throws(() => pending.accept(welcome), /scope has ended/);
    await set();
    await assert.rejects(scope.discover(), /scope has ended/);
  }
});

test("only a valid welcome pins the database; a conflict does not retire the scope", async t => {
  const { facts } = await fixture(t);
  const scope = paneDiscovery(facts);
  const [wrong, malformed, first, conflict, same] = await Promise.all(Array.from({ length: 5 }, () => scope.discover()));
  assert.throws(() => wrong.accept({ ...welcome, session: "session_2" }), /binding/);
  assert.throws(() => wrong.accept(welcome), /attempt has ended/);
  assert.throws(() => malformed.accept({ ...welcome, database: token }), /invalid service frame/);
  assert.equal(Reflect.set(first.hello, "instance", otherInstance), false);
  assert.equal(Reflect.set(first.hello, "database", otherDatabase), false);
  first.accept(welcome);
  assert.throws(() => conflict.accept({ ...welcome, database: otherDatabase }), /binding/);
  same.accept(welcome);
  assert.equal((await scope.discover()).hello.database, database);
});

test("requires a private owned directory and an owned socket without following symlinks", async t => {
  const { facts, stat, node, uid } = await fixture(t);
  const scope = paneDiscovery(facts);
  for (const patch of [
    { kind: constants.S_IFLNK }, { dirUid: uid + 1 }, { mode: 0o710 },
    { sockKind: constants.S_IFLNK }, { sockKind: constants.S_IFREG }, { sockUid: uid + 1 }, { missing: true },
  ]) {
    const original = { ...node };
    Object.assign(node, patch);
    const before = stat.mock.callCount();
    await assert.rejects(scope.discover(), { message: "Service broker socket is not available in a private directory." });
    assert.equal(stat.mock.callCount() - before, "kind" in patch || "dirUid" in patch || "mode" in patch ? 1 : 2);
    Object.assign(node, original);
  }
  stat.mock.mockImplementationOnce(async () => { throw Object.assign(new Error(token), { code: "ENOENT" }); });
  await assert.rejects(scope.discover(), NoBrokerError);
  assert.equal((await scope.discover()).hello.token, token);
});

test("bounds command execution and redacts output and abort reasons", async t => {
  const { facts, set } = await fixture(t);
  const scope = paneDiscovery(facts);
  const pending = await scope.discover();
  for (const [state, message] of [
    [{ fail: true }, "Ko pane discovery request failed."],
    [{ bad: true }, "Invalid ko pane discovery response."],
    [{ utf8: true }, "Invalid ko pane discovery response."],
    [{ instance: instance.toUpperCase() }, "Invalid ko pane discovery response."],
    [{ oversize: true }, "Ko pane discovery response exceeds the byte limit."],
  ] as const) {
    await set(state);
    await assert.rejects(scope.discover(), { message });
  }
  await set({ stall: true });
  const stop = new AbortController();
  const cancelled = scope.discover(stop.signal);
  stop.abort(new Error(token));
  await assert.rejects(cancelled, { message: "Service operation cancelled." });
  await assert.rejects(scope.discover(stop.signal), { message: "Service operation cancelled." });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const stalled = scope.discover();
    t.mock.timers.tick(5000);
    await assert.rejects(stalled, { message: "Ko pane discovery timed out." });
  } finally { t.mock.timers.reset(); }
  await set();
  const abortAccept = new AbortController();
  const abandoned = await scope.discover(abortAccept.signal);
  abortAccept.abort(new Error(token));
  assert.throws(() => abandoned.accept({ ...welcome, database: otherDatabase }), { message: "Service operation cancelled." });
  pending.accept(welcome);
  assert.equal((await scope.discover()).hello.database, database);
});
