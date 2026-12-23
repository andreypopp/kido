import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { agentFixture, agentPane, at, get, jsonRows, pollUntil, selfPane, text, type AgentFixture } from "./koa-agent-fixture.ts";
import { programName } from "./koa-sdk.ts";

const ID = "0123456789abcdef";
const peerPane = (more: Partial<Parameters<typeof agentPane>[0]> = {}) => agentPane({ pane: "pane_2", session: ID, name: "Peer", ...more });
const listed = async (s: AgentFixture) => jsonRows(await s.run(s.root, "list_agents", { which: "peers" }));
const message = async (s: AgentFixture, to: string, mode?: string) => text(await s.run(s.root, "message_agent", { to, message: "continue", ...(mode ? { mode } : {}) }));
const spawnPeer = async (s: AgentFixture, more: { resume_from?: string; toplevel?: boolean; runtime?: string }) => text(await s.run(s.root, "spawn_agent", { topic: "work", name: "Routed", task: "go", ...more }));

// The record of a peer that the root saw in a layout of /client.
const recorded = (s: AgentFixture, id: string, holds: (peer: Record<string, unknown>) => boolean = () => true) => pollUntil(async () => (await s.peers()).some(peer => peer.session === id && holds(peer)), 3000, `the record of peer ${id}`);

function scratch(t: TestContext): string {
  const path = `/tmp/koa-gate-${randomUUID()}`;
  t.after(() => rmSync(path, { force: true }));
  return path;
}

test("peers observed only on /client can end and resume as independent peers", async t => {
  const s = await agentFixture(t), { fx } = s, file = await s.saved(ID), other = join(s.dir, "other");
  mkdirSync(other);
  fx.setClientPanes([selfPane(), peerPane({ cwd: s.dir })]);
  await recorded(s, ID, peer => peer.name === "Peer" && peer.cwd === s.dir);
  fx.clientEvent({ type: "pwd", pane: "pane_2", pwd: other });
  await recorded(s, ID, peer => peer.cwd === other);
  fx.dropClient();
  await pollUntil(() => fx.streamOpens("/client") === 2);
  await recorded(s, ID, peer => peer.cwd === s.dir);
  fx.clientEvent({ type: "pwd", pane: "pane_2", pwd: other });
  await recorded(s, ID, peer => peer.cwd === other);
  const live = agentPane({ pane: "pane_3", session: "0123456789abcdee", name: "PeerLive" });
  fx.setPanes([selfPane(), live]);
  fx.setClientPanes([selfPane(), live]);
  assert.ok((await listed(s)).some(row => row.id === ID && row.state === "ended" && row.cwd === other));
  const calls = fx.apiCalls().length;
  assert.match(text(await s.run(s.root, "stop_agent", { agent: "Peer" })), /had already ended/);
  assert.ok(fx.apiCalls().slice(calls).every(call => call.method !== "POST" || call.path.endsWith("/status")));
  assert.match(await message(s, `@Peer (session ${ID})`), /restarted Peer/);
  const body = at(fx.posts("/panes"), 0);
  assert.deepEqual([body.session, body.parent, body.close, body.env], ["session_1", undefined, undefined, undefined]);
  assert.equal(body.cwd, s.dir, "resume uses the cwd of the session, not the observed peer cwd");
  assert.deepEqual(body.command, { type: "argv", argv: [join(fx.dir, "bin/ko"), "shell", "--", programName, `--session=${file}`] });
  assert.equal(get(body.vars, "koa.task", "text"), "continue");
  fx.setPanes([selfPane()]);
  assert.match(text(await s.run(s.root, "spawn_agent", { topic: "work", name: "Peer", resume_from: ID, task: "again" })), /independent peer/);
  assert.equal(at(fx.posts("/panes"), 1).parent, undefined);
  assert.equal(s.tree.all().length, 1);
  assert.deepEqual(await s.data(s.root, "koa.agent"), [], "a peer is no child");
});

test("a message to an ended peer opens only the file of its session", async t => {
  const s = await agentFixture(t), other = "0123456789abcdee", read = new Set<string>();
  await s.saved(ID);
  await s.saved(other);
  s.fx.setClientPanes([selfPane(), peerPane()]);
  await recorded(s, ID);
  const { prepare } = DatabaseSync.prototype;
  t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
    read.add(basename(this.location() ?? ""));
    return prepare.call(this, sql);
  });
  assert.match(await message(s, ID), /restarted Peer/);
  assert.deepEqual([ID, other].map(id => read.has(`${id}.sqlite`)), [true, false]);
});

test("a recorded peer whose saved session is an old pi file restarts with a resume command", async t => {
  const s = await agentFixture(t), directory = join(s.agentDir, "sessions", "old"), file = join(directory, `2026-01-01T00-00-00_${ID}.jsonl`);
  mkdirSync(directory, { recursive: true });
  writeFileSync(file, `${JSON.stringify({ type: "session", version: 3, id: ID, timestamp: new Date(0).toISOString(), cwd: s.dir })}\n`);
  s.fx.setClientPanes([selfPane(), peerPane()]);
  await recorded(s, ID);
  assert.match(await message(s, ID), /restarted Peer/);
  const body = at(s.fx.posts("/panes"), 0);
  assert.equal(body.cwd, s.dir);
  assert.deepEqual(body.command, { type: "koa", start: { type: "resume", session: file }, browser: false });
});

test("peer discovery ignores a cwd change but refreshes a renamed link", async t => {
  const table = (name: string) => [selfPane(), peerPane({ name })];
  let changes = 0;
  const s = await agentFixture(t, { panes: table("Peer"), options: { changed() { changes++; } } });
  await recorded(s, ID);
  await pollUntil(() => s.root.extension?.paneScopeLive() === true && changes > 0);
  const before = changes, links = async () => (await s.root.extension?.scope(0))?.rows.map(row => ({ id: row.id, name: row.name, where: row.where }));
  s.fx.setPanes(table("Renamed"));
  s.fx.clientEvent({ type: "pwd", pane: "pane_2", pwd: s.dir });
  s.fx.clientEvent({ type: "var", pane: "pane_2", name: "koa.name", value: "Renamed" });
  await recorded(s, ID, peer => peer.name === "Renamed" && peer.cwd === s.dir);
  assert.equal(changes - before, 1);
  assert.deepEqual(await links(), [{ id: ID, name: "Renamed", where: { type: "pane", pane: "pane_2", window: "window_2" } }]);
});

test("a restarted toplevel peer keeps its runtime", async t => {
  const s = await agentFixture(t, { runtimes: { dev: { paths: [], koa: "host" } } });
  await pollUntil(() => s.fx.clientLayouts().length > 0, 2000, "client snapshot before spawning the peer");
  s.fx.setClientPanes([selfPane()]);
  assert.match(await spawnPeer(s, { toplevel: true, runtime: "dev" }), /^spawned/);
  const id = String(at(await s.peers(), 0).session);
  await s.saved(id);
  s.fx.setClientPanes([selfPane(), agentPane({ pane: "pane_10", session: id, name: "Renamed", vars: { "koa.runtime": { name: "dev", cwd: s.dir } } })]);
  await recorded(s, id, peer => peer.name === "Renamed");
  s.fx.setClientPanes([selfPane()]);
  s.fx.setPanes([selfPane()]);
  assert.match(await message(s, id), /restarted/);
  assert.match(JSON.stringify(at(s.fx.posts("/panes"), 1).command), /"--runtime=dev"/);
});

test("spawn_agent resumes a recorded peer in its runtime unless explicitly changed", async t => {
  const s = await agentFixture(t, { runtimes: { dev: { paths: [], koa: "host" }, other: { paths: [], koa: "host" } } });
  assert.match(await spawnPeer(s, { toplevel: true, runtime: "dev" }), /^spawned/);
  const id = String(at(await s.peers(), 0).session);
  await s.saved(id);
  for (const runtime of [undefined, "other"]) {
    s.fx.setPanes([selfPane()]);
    assert.match(await spawnPeer(s, { resume_from: id, ...(runtime ? { runtime } : {}) }), /^spawned/);
  }
  assert.deepEqual(s.fx.posts("/panes").map(body => /"--runtime=(\w+)"/.exec(JSON.stringify(body.command))?.[1]), ["dev", "dev", "other"]);
});

test("an observed inside-runtime peer has no recorded tool route", async t => {
  const s = await agentFixture(t);
  await s.saved(ID);
  s.fx.setClientPanes([selfPane(), { ...peerPane({ name: "Inside" }), runtime: "dev", status: { kind: { type: "runtime", pane: { type: "koa_agent", session: ID, status: { since: 0, state: { type: "idle" } } } } } }]);
  await recorded(s, ID);
  assert.equal(at(await s.peers(), 0).runtime, undefined);
  s.fx.setClientPanes([selfPane()]);
  assert.match(await message(s, ID), /restarted/);
  const body = at(s.fx.posts("/panes"), 0);
  assert.deepEqual([body.runtime, JSON.stringify(body.command).includes("--runtime")], [undefined, false]);
});

test("ended peers use session ids when names collide and omit missing files", async t => {
  const s = await agentFixture(t), ids = ["11111111abcdef01", "22222222abcdef02"], files: string[] = [];
  for (const id of ids) files.push(await s.saved(id));
  s.fx.setClientPanes([selfPane(), ...ids.map((id, i) => agentPane({ pane: `pane_${i + 2}`, session: id, name: "Same" }))]);
  await pollUntil(async () => (await s.peers()).length === 2);
  s.fx.setClientPanes([selfPane()]);
  assert.equal((await listed(s)).length, 2);
  assert.match(await message(s, "Same"), /matches several by name/);
  assert.match(await message(s, at(ids, 0), "steer"), /no longer running/);
  unlinkSync(at(files, 0));
  assert.deepEqual((await listed(s)).map(row => row.id), [ids[1]]);
  assert.equal((await s.peers()).length, 2);
  assert.equal(s.fx.posts("/panes").length, 0);
});

test("sparse layouts retain existing rows and unchanged reconnects write nothing", async t => {
  const s = await agentFixture(t), { fx } = s, commits = async () => JSON.stringify(await s.peers());
  await pollUntil(() => fx.clientLayouts().length === 1);
  fx.setClientPanes([selfPane({ title: "changed" })]);
  await pollUntil(() => fx.clientLayouts().some(event => event.panes.length === 0));
  fx.setClientPanes([selfPane(), peerPane({ name: "Sparse" })]);
  await recorded(s, ID);
  const before = await commits(), second = "44444444abcdef04";
  fx.dropClient();
  await pollUntil(() => fx.clientLayouts().filter(event => event.panes.length === 2).length === 1);
  fx.setClientPanes([selfPane(), peerPane({ name: "Sparse" }), agentPane({ pane: "pane_3", session: second, name: "After" })]);
  await recorded(s, second);
  assert.equal(JSON.stringify((await s.peers()).slice(0, 1)), before, "a new write would move the peer behind the second one");
});

test("an untrusted stale koa.session does not hide an ended peer", async t => {
  const s = await agentFixture(t);
  await s.saved(ID);
  s.fx.setClientPanes([selfPane(), peerPane()]);
  await recorded(s, ID);
  s.fx.setPanes([selfPane(), { id: "pane_2", vars: { "koa.session": ID } }]);
  assert.equal((await listed(s)).find(row => row.id === ID)?.state, "ended");
});

test("concurrent peer messages reuse a pane before pi publishes its identity", async t => {
  const gate = scratch(t), s = await agentFixture(t, { env: { KO_FAKE_PEER_IDENTITY_GATE: gate } });
  await s.saved(ID);
  s.fx.setClientPanes([selfPane(), peerPane({ name: "Pending" })]);
  await recorded(s, ID);
  s.fx.setClientPanes([selfPane()]);
  s.on("message it twice", fauxAssistantMessage(["first", "second"].map(message => fauxToolCall("message_agent", { to: "Pending", message }, { id: message })), { stopReason: "toolUse" }));
  await s.say(s.root, "message it twice");
  await s.idle(s.root);
  assert.equal(s.fx.posts("/panes").length, 1);
  assert.equal(s.fx.posts("/panes/pane_10/messages").length, 1);
  writeFileSync(gate, "");
  assert.equal((await listed(s)).find(row => row.id === ID)?.state, "running");
});

test("a subagent opens no peer observer", async t => {
  const s = await agentFixture(t);
  await s.spawn("kid", "the task");
  await pollUntil(async () => (await s.data(s.root, "koa.report")).length === 1);
  await pollUntil(() => s.fx.streamOpens("/client") > 0);
  assert.equal(s.fx.streamOpens("/client"), 1, "the one of the root");
});

test("a koa inside a runtime opens no peer observer", async t => {
  const s = await agentFixture(t, { env: { KO_RUNTIME: "dev" } });
  await s.run(s.root, "list_agents", {});
  assert.equal(s.fx.streamOpens("/client"), 0);
});

test("an ended peer resumes without --name, whatever name its record has", async t => {
  const s = await agentFixture(t), named = "44444444abcdef04";
  for (const [index, { id, name, title, record }] of [{ id: ID, name: undefined, title: "", record: "" }, { id: named, name: "kido-app-design", title: "koa - Old - kido", record: "koa - Old - kido" }].entries()) {
    await s.saved(id, name);
    s.fx.setClientPanes([selfPane(), agentPane({ pane: `pane_${index + 2}`, session: id, name: "", title })]);
    await recorded(s, id, peer => peer.name === record);
    s.fx.setClientPanes([selfPane()]);
    assert.match(await message(s, id), /restarted/);
    const body = at(s.fx.posts("/panes"), index);
    assert.equal(JSON.stringify(body.command).includes("--name"), false);
    assert.equal(body.name, name);
  }
});

test("a peer's koa.name replaces its title-derived name, on arrival, on rename and on the next layout, and stays when the peer ends", async t => {
  const s = await agentFixture(t), { fx } = s, titled = peerPane({ name: "", title: "koa - Real - kido" });
  await s.saved(ID);
  const named = (name: string) => recorded(s, ID, peer => peer.name === name), name = async () => (await listed(s)).find(row => row.id === ID)?.name;
  fx.setClientPanes([selfPane(), titled]);
  await named("koa - Real - kido");
  for (const value of ["Real", "Renamed"]) {
    fx.clientEvent({ type: "var", pane: "pane_2", name: "koa.name", value });
    await named(value);
  }
  const before = fx.clientLayouts().length;
  fx.setClientPanes([selfPane()]);
  await pollUntil(() => fx.clientLayouts().length > before, 2000, "layout without the peer");
  assert.equal(await name(), "Renamed");
  const snapshots = fx.clientLayouts().length;
  fx.dropClient();
  await pollUntil(() => fx.streamOpens("/client") === 2 && fx.clientLayouts().length > snapshots, 2000, "snapshot of the reconnect");
  fx.setClientPanes([selfPane(), peerPane({ name: "Final", title: "koa - Real - kido" })]);
  await named("Final");
  assert.equal(await name(), "Final");
  assert.equal(readFileSync(join(fx.dir, "client-fed.jsonl"), "utf8").trim().split("\n").length, 2, "the reconnect replays no event from before its snapshot");
  fx.clientEvent({ type: "var_deleted", pane: "pane_2", name: "koa.name" });
  fx.clientEvent({ type: "title", pane: "pane_2", title: "koa - Later - kido" });
  await pollUntil(() => readFileSync(join(fx.dir, "client-fed.jsonl"), "utf8").trim().split("\n").length === 4, 2000, "the events of the end");
  const last = fx.clientLayouts().length;
  fx.setClientPanes([selfPane()]);
  await pollUntil(() => fx.clientLayouts().length > last, 2000, "layout after the end");
  assert.equal(await name(), "Final", "a peer that ends deletes its name and keeps its record");
});

test("a refused koa.name write is retried until koa.name is set", async t => {
  const fail = scratch(t);
  writeFileSync(fail, "");
  const s = await agentFixture(t, { panes: [selfPane({ vars: { "koa.name": "" } })], env: { KO_FAKE_VAR_FAIL: fail } });
  await pollUntil(() => get(s.fx.row("pane_1"), "vars", "koa.name") === "Self", 3000, "koa.name written after the refusal");
});
