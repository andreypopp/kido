import { test } from "node:test";
import assert from "node:assert/strict";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { contentText, isRecord } from "./text.ts";
import { appendFile, readdir, readFile, mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { sse, ofType, selfPane, agentPane, pollUntil, gatedCommand } from "./koa-agent-fixture.ts";
import type { PageRecord, RunsReply, WireItem } from "./koa-records.ts";
import { postTool, realFixture } from "./koa-program-fixture.ts";
import { topicKids } from './page/topics.ts';
import { parseTopicId } from './records.ts';

type App = Awaited<ReturnType<typeof realFixture>>;
type Listing = { agents: { name: string; target: { type: string; id?: string } }[] };
const send = (app: App, text: string) => app.post("prompt", { text, mode: "prompt", attachments: [] });
const state = (app: App) => {
  const found = app.records().filter(ofType("state")).at(-1);
  assert.ok(found);
  return found;
};
const viewOf = (record: Listing, name: string): string => {
  const found = record.agents.find(agent => agent.name === name)?.target;
  assert.ok(found?.type === "view" && found.id !== undefined);
  return found.id;
};
const listed = (name: string) => ofType("state", record => record.agents.some(agent => agent.name === name));
const sidebarId = (app: App, name: string): string => app.records().flatMap(record => record.type === 'state' && 'children' in record ? record.children ?? [] : []).findLast(child => child.name === name)?.id ?? `unpublished/${name}`;
const items = (record: { items: object[] }) => JSON.stringify(record.items);
const spawn = (name: string, task: string) => ({ tools: [postTool("Work", "Started"), { name: "spawn_agent", args: { topic: 'Work', name, task } }], when: "spawn" });
const kidScript = [spawn("kid", "work"), { when: "spawn", text: "spawned" }, { when: "work", text: "kid done" }, { when: "notice from kid", text: "noted" }];
const posted = async (app: App) => (await app.apiCalls()).filter(call => call.method === "POST" && call.path === "/panes");

const inheritedChild = `export default function(pi) { pi.on('session_start', (_event, ctx) => { pi.appendEntry('koa.agent', {owner:ctx.sessionManager.getSessionId(),role:'subagent',name:'kid',session:'child-session',model:'fake/fake-model',cwd:ctx.cwd,fork:false}); }); }`;


test('two custom deliveries waiting for one settled event both send exactly once', async t => {
  const app = await realFixture(t, { panes: [selfPane()], extensions: { 'child.ts': inheritedChild, 'settled-gate.ts': `import { watch, existsSync, writeFileSync } from 'node:fs'; import { join } from 'node:path'; export default function(pi) { let held=false; pi.on('agent_settled', async (_event, ctx) => { if(held)return; held=true; await new Promise((resolve,reject) => { const path=join(ctx.cwd,'release-settled'); const finish=error=>{clearTimeout(timer);watcher.close();error?reject(error):resolve()}; const check=()=>{if(existsSync(path))finish()}; const watcher=watch(ctx.cwd,check); const timer=setTimeout(()=>finish(new Error('settled gate timed out')),5000); writeFileSync(join(ctx.cwd,'entered-settled'),'entered'); check(); }); }); }` }, replies: [
    { when: 'initial A', gate: 'initial', text: 'aborted' }, { when: 'first waiter', gate: 'first', text: 'one' }, { when: 'second waiter', gate: 'second', text: 'two' }, { when: 'held B', text: 'B done' },
  ] });
  await app.post('prompt', { topic: 'aaaaaaaa', text: 'initial A', mode: 'prompt', attachments: [] });
  await pollUntil(() => app.provider.requests.length === 1, 5000, 'initial run');
  await app.post('prompt', { topic: 'bbbbbbbb', text: 'held B', mode: 'prompt', attachments: [] });
  const cursor = app.count(), from = { type: 'pane', pane: 'pane_2', session: 'child-session', name: 'kid' };
  try {
    await app.feed({ id: 'first-waiter', kind: 'interrupt', text: 'first waiter', from });
    await pollUntil(() => existsSync(join(app.cwd, 'entered-settled')), 5000, 'paused settled emission');
    await app.feed({ id: 'second-waiter', kind: 'steer', text: 'second waiter', from });
    await pollUntil(async () => (await app.acks()).some(row => row.id === 'second-waiter' && row.type === 'ack'), 5000, 'second delivery accepted');
    await app.post('complete', { text: '', pos: 0 });
    await writeFile(join(app.cwd, 'release-settled'), 'release');
    app.provider.release('first'); app.provider.release('second');
    await app.until(ofType('item', record => record.item.kind === 'agent' && record.item.text.text === 'first waiter'), cursor);
    await app.until(ofType('item', record => record.item.kind === 'agent' && record.item.text.text === 'second waiter'), cursor);
    const records = app.records().slice(cursor);
    const indices = ['first waiter', 'second waiter'].map(text => {
      const matching = records.flatMap((record, index) => record.type === 'item' && record.item.kind === 'agent' && record.item.text.text === text ? [index] : []);
      assert.deepEqual(matching.length, 1); return matching[0];
    }).sort((a,b) => a-b);
    assert.ok(records.slice(0, indices[0]).some(ofType('state', record => !record.turn)));
    assert.deepEqual(records.slice(indices[0] + 1, indices[1]).filter(ofType('state', record => !record.turn)), []);
  } finally { app.provider.release('initial'); app.provider.release('first'); app.provider.release('second'); await writeFile(join(app.cwd, 'release-settled'), 'release').catch(() => undefined); }
});
test('a settled parent and its working child keep their topic rows until the parent stops', async t => {
  const app = await realFixture(t, { panes: [selfPane()], replies: [
    { when: 'spawn parent', tools: [{ name: 'spawn_agent', args: { topic: 'aaaaaaaa', name: 'parent', task: 'spawn kid', model: 'fake/fake-model' } }] },
    { when: 'spawn parent', text: 'parent started' },
    { when: 'spawn kid', tools: [{ name: 'spawn_agent', args: { name: 'kid', task: 'wait here', model: 'fake/fake-model' } }] },
    { when: 'spawn kid', text: 'kid started' },
    { when: 'wait here', gate: 'kid', text: 'done' },
    { when: 'notice from', text: 'noted' },
  ] });
  const root = state(app).view.id, topic = parseTopicId('aaaaaaaa'); assert.ok(topic);
  await app.post('prompt', { topic, text: 'spawn parent', mode: 'prompt', attachments: [] });
  await pollUntil(() => sidebarId(app, 'parent').startsWith('topic/') && sidebarId(app, 'kid').startsWith('topic/'));
  const recordId = sidebarId(app, 'parent'), childRecord = sidebarId(app, 'kid');
  await pollUntil(async () => {
    const records = (await app.statusRevisions()).at(-1)?.status.records ?? [];
    return records.some(record => record.id === recordId && record.state === 'done') && records.some(record => record.id === childRecord && record.state === 'working');
  });
  const rootView = await app.subscribe(root), current = await rootView.until(ofType('state'));
  assert.ok('children' in current);
  const parent = current.children?.find(child => child.name === 'parent'), child = current.children?.find(child => child.name === 'kid');
  assert.ok(parent && child);
  const kid = child.view, named = await app.subscribe(kid), parentView = await app.subscribe(parent.view);
  const childState = await named.until(ofType('state')), parentState = await parentView.until(ofType('state'));
  assert.equal(parentState.turn !== undefined, false);
  assert.equal(childState.turn !== undefined, true);
  assert.deepEqual([parent.view, kid], [parentState.view.id, childState.view.id]);
  for (const [row, view] of [[parent, parentState], [child, childState]] as const) {
    assert.ok(view.sessionFile);
    const header = JSON.parse((await readFile(view.sessionFile, 'utf8')).split('\n')[0] ?? '{}');
    assert.equal(row.started, Date.parse(header.timestamp));
  }
  assert.deepEqual(current.children?.map(row => [row.id, row.name, row.topic, row.parent, row.state]), [[recordId, 'parent', topic, undefined, 'done'], [childRecord, 'kid', topic, recordId, 'working']]);
  const published = (await app.statusRevisions()).at(-1)?.status.records.filter(record => record.id.includes('/a/')) ?? [];
  assert.deepEqual(current.children?.map(row => [row.id, row.state]).sort(), published.map(record => [record.id, record.state]).sort());
  assert.deepEqual(topicKids(current.children ?? [], id => id, () => '').get(topic)?.map(row => [row.id, row.name, row.depth, row.status, row.clock]), [[parent.view, '@parent', 0, 'ended', undefined], [kid, '@kid', 1, 'works', child.started]]);
  assert.equal((await app.post('view', { type: 'root', selection: { type: 'topic', topic } })).status, 200);
  await app.until(ofType('state', record => record.view.type === 'root' && record.view.selection.type === 'topic' && record.view.selection.topic === topic));
  const departure = app.count();
  assert.equal((await app.post('view', { type: 'record', id: kid })).status, 200);
  const arrived = await app.until(ofType('state', record => record.view.id === childState.view.id), departure);
  const outgoing = app.records().slice(departure, app.records().indexOf(arrived)).filter(ofType('state'));
  assert.ok(outgoing.every(record => record.view.type === 'root' && record.view.selection.type === 'topic' && record.view.selection.topic === topic), 'the selected stream must not render an outgoing all-topics state before the child');
  const cursor = app.count(), revisions = (await app.statusRevisions()).length;
  await app.feed({ id: 'close-nested-kid', kind: 'close', text: recordId });
  const back = await app.until(ofType('state', record => 'children' in record && record.view.type === 'root' && !record.children?.some(child => child.view === kid || child.view === parent.view)), cursor);
  assert.equal(back.view.id, root);
  assert.deepEqual(await named.until(ofType('view_gone')), { type: 'view_gone', view: kid, parent: root });
  await pollUntil(async () => !(await app.statusRevisions()).at(-1)?.status.records.some(record => record.id === recordId));
  const changes = (await app.statusRevisions()).slice(revisions);
  const removal = changes.findIndex(revision => !revision.status.records.some(record => record.id === recordId));
  assert.ok(removal >= 0);
  assert.ok(changes.every(revision => revision.status.records.some(record => record.id === recordId) === revision.status.records.some(record => record.id === childRecord)));
  assert.ok(changes.slice(removal).every(revision => !revision.status.records.some(record => record.id === recordId || record.id === childRecord)));
  assert.ok('children' in back);
  assert.deepEqual(back.children?.map(row => row.id).sort(), changes.at(-1)?.status.records.filter(record => record.id.includes('/a/')).map(record => record.id).sort());
  assert.equal((await app.post('view', { type: 'record', id: kid })).status, 409);
});

test("a peer name from the client feed updates the page's agent links", async t => {
  let feed = "";
  const env = { KO_FAKE_CLIENT_FEED: "", KO_FAKE_INSTANCE: "a".repeat(32) };
  const peer = agentPane({ pane: "pane_2", session: "0123456789abcdef0123456789abcdef" });
  delete peer.vars?.["koa.name"];
  const app = await realFixture(t, {
    panes: [selfPane(), peer, agentPane({ pane: "pane_3", session: "fedcba9876543210fedcba9876543210", name: "existing" })], replies: [],
    env,
    setup: async ({ dir }) => {
      feed = env.KO_FAKE_CLIENT_FEED = join(dir, "client-feed");
      await writeFile(feed, "");
      return [];
    },
  });
  await app.until(listed("existing"));
  assert.deepEqual(state(app).agents, [{ name: "existing", target: { type: "pane", pane: "pane_3" } }]);
  await pollUntil(async () => (await app.apiCalls()).some(call => call.path === "/client"), 5000, "the client stream to open");
  const panes = JSON.parse(await readFile(join(app.dir, "panes.json"), "utf8"));
  panes.find((row: { id: string }) => row.id === "pane_2").vars["koa.name"] = "late-peer";
  await writeFile(join(app.dir, "panes.json"), JSON.stringify(panes));
  await appendFile(feed, JSON.stringify({ type: "var", pane: "pane_2", name: "koa.name", value: "late-peer" }) + "\n");
  await pollUntil(() => state(app).agents.some(agent => agent.name === "late-peer"), 5000, "the named peer in page state.agents");
  assert.deepEqual(state(app).agents.find(agent => agent.name === "late-peer"), { name: "late-peer", target: { type: "pane", pane: "pane_2" } });
});

test('a failed pane query keeps agent links and retries without another peer change', async t => {
  const rows = (name: string) => [selfPane(), agentPane({ pane: 'pane_2', session: '0123456789abcdef0123456789abcdef', name })];
  const env = { KO_RECEIVER_BACKOFF_MS: '5' }, fake = process.env.KO_FAKE_KO;
  assert.ok(fake);
  let wrapper = '';
  const app = await realFixture(t, { panes: rows('Before'), replies: [], env, get ko() { return wrapper; }, setup: async ({ dir }) => {
    wrapper = join(dir, 'ko-wrapper');
    await writeFile(join(dir, 'retry-panes'), JSON.stringify(rows('After')));
    await writeFile(wrapper, `#!/bin/sh
if [ "$*" = "api --stream /client" ]; then exec cat >/dev/null; fi
if [ "$*" = "api /layout" ]; then
  if mv "${dir}/fail-query" "${dir}/failed-query" 2>/dev/null; then exit 1; fi
  if [ -e "${dir}/failed-query" ]; then export KO_FAKE_PANES="${dir}/retry-panes"; fi
fi
exec "${fake}" "$@"
`, { mode: 0o700 });
  } });
  await app.until(listed('Before'));
  const cursor = app.count();
  await writeFile(join(app.dir, 'fail-query'), '');
  await send(app, '/name Discovery retry');
  await pollUntil(() => existsSync(join(app.dir, 'failed-query')), 5000, 'the rejected layout request');
  await app.until(ofType('state', record => record.agents.some(row => row.name === 'After')), cursor);
  assert.ok(app.records().slice(cursor).filter(ofType('state')).every(record => record.agents.some(row => row.name === 'Before' || row.name === 'After')));
});

test("an ordinary spawn is an agent of koa's own process: no pane, a view of its own, a report to the parent", async t => {
  const app = await realFixture(t, { panes: [selfPane()], replies: [...kidScript, { when: "more kid work", text: "kid again", gate: "next-turn" }, { when: "notice from kid", text: "noted again" }] });
  await send(app, "spawn one");
  const kid = viewOf(await app.until(listed("kid")), "kid");
  assert.deepEqual(await posted(app), []);
  const rootId = state(app).view.id;
  const [directory] = await readdir(join(app.agentDir, "ko-subagents"));
  const file = (await readdir(join(app.agentDir, "ko-subagents", directory ?? ""))).find(name => name.endsWith(`${kid}.jsonl`));
  assert.ok(file, "the child's session lives outside pi's own tree");
  const edges = (await readFile(join(app.agentDir, "ko-subagents", directory ?? "", file ?? ""), "utf8")).split("\n").filter(line => line.includes('"koa.edge"')).map(line => JSON.parse(line).data);
  assert.deepEqual(edges.map(edge => [edge.owner, edge.parent]), [[kid, rootId]]);
  assert.deepEqual(state(app).view.path.map(node => node.id), [rootId]);
  await app.until(ofType("item", record => record.item.kind === "agent" && record.item.inbound.form === "report"));
  assert.match(JSON.stringify(app.provider.requests.find(request => request.body.messages.at(-1)?.role === "tool")?.body.messages.at(-1)), /spawned kid \(session [0-9a-f]{32}\)/);
  const cursor = app.count();
  assert.equal((await app.post("view", { type: 'record', id: kid })).status, 200);
  const switched = await app.until(ofType("state", record => record.view.id === kid), cursor);
  assert.deepEqual(switched.view.path.map(node => node.name), ["koa", "kid"]);
  const reset = await app.until(ofType("reset", record => items(record).includes("kid done")), cursor);
  assert.ok(!items(reset).includes("spawn one"));
  const idleReturn = app.count();
  assert.equal((await app.post('view', { type: 'record', id: rootId })).status, 200);
  await app.until(ofType('resume'), idleReturn);
  assert.deepEqual(app.records().slice(idleReturn).filter(record => record.type === 'reset' || record.type === 'item'), []);
  const again = app.count();
  assert.equal((await app.post('view', { type: 'record', id: kid })).status, 200);
  await app.until(ofType('reset'), again);
  await pollUntil(async () => (await app.statusRevisions()).some(revision => revision.status.records.some(record => record.id === sidebarId(app, 'kid') && record.state === "done")), 5000, "the child's first done record");
  await send(app, "more kid work");
  await pollUntil(async () => (await app.statusRevisions()).at(-1)?.status.records.some(record => record.id === sidebarId(app, 'kid') && record.state === "working") ?? false, 5000, "the same child's next working record");
  app.provider.release("next-turn");
  await pollUntil(async () => (await app.statusRevisions()).at(-1)?.status.records.some(record => record.id === sidebarId(app, 'kid') && record.state === "done" && record.msg?.includes("kid again")) ?? false, 5000, "the child's next done record");
  await statusPosts(app);
  const back = app.count();
  assert.equal((await app.post("view", { type: 'record', id: rootId })).status, 200);
  await app.until(ofType("state", record => record.view.id === rootId), back);
  await app.until(ofType("resume"), back);
  assert.deepEqual(app.records().slice(back).filter(record => record.type === "reset"), []);
  assert.deepEqual(app.provider.violations, []);
});

test("a request of the old view is refused after a switch, and a fresh page follows the selection", async t => {
  const app = await realFixture(t, { replies: kidScript });
  await send(app, "spawn one");
  const kid = viewOf(await app.until(listed("kid")), "kid");
  await app.until(ofType("item", record => record.item.kind === "agent" && record.item.inbound.form === "report"));
  const rootSession = state(app).sessionId;
  assert.equal((await app.post("view", { type: 'record', id: kid })).status, 200);
  await app.until(ofType("state", record => record.view.id === kid));
  const late = await fetch(app.base + "abort", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sessionId: rootSession }) });
  assert.equal(late.status, 409);
  const controller = new AbortController();
  t.after(() => controller.abort());
  const fresh = await sse(Readable.from((await fetch(app.base + "events", { signal: controller.signal })).body ?? [])).until(ofType("state"));
  assert.equal(fresh.view.id, kid);
  assert.equal((await fetch(app.base + "history?sessionId=" + rootSession)).status, 409);
  assert.equal((await fetch(app.base + "history?sessionId=" + fresh.sessionId)).status, 200);
});

test("root-only commands are refused in a subagent's view with a warning line", async t => {
  const app = await realFixture(t, { replies: kidScript });
  await send(app, "spawn one");
  const kid = viewOf(await app.until(listed("kid")), "kid");
  await app.post("view", { type: 'record', id: kid });
  await app.until(ofType("state", record => record.view.id === kid));
  assert.equal((await send(app, "/new")).status, 200);
  await app.until(ofType("item", record => record.item.kind === "notify" && record.item.text.text === "/new: only in @koa's view"));
  assert.equal((await app.post("sessions/new")).status, 409);
  assert.equal((await app.post("quit")).status, 409);
});

const acked = (app: App, id: string) => app.acks().then(list => list.filter(entry => entry.id === id).map(entry => entry.type));

test("the pane's one queue reaches the agent that data.to names; a select switches only for the user and a known record", async t => {
  const replies = [...kidScript, { when: "hello kid", text: "hi" }, { when: "message from @external", text: "reply" }];
  const app = await realFixture(t, { panes: [selfPane()], replies });
  await send(app, "spawn one");
  const kid = viewOf(await app.until(listed("kid")), "kid");
  const rootId = state(app).view.id;
  const view = () => state(app).view.id;
  await pollUntil(async () => (await statusRecords(app)).some(post => post.id === sidebarId(app, 'kid') && post.selection === "offered" && post.promptable === true), 5000, "the promptable child record before selection");
  await app.feed({ id: "select-user-1", kind: "select", text: sidebarId(app, 'kid') });
  await pollUntil(() => view() === kid, 5000, "the select of the kid");
  await pollUntil(async () => (await statusRecords(app)).some(post => post.id === sidebarId(app, 'kid') && post.selection === "selected" && post.promptable === true), 5000, "the selected promptable child record");
  const posts = await statusRecords(app);
  await app.feed({ id: "select-user-2", kind: "select", text: "" });
  await pollUntil(() => view() === rootId, 5000, "the select of the root");
  await pollUntil(async () => (await statusRecords(app)).slice(posts.length).some(post => post.id === sidebarId(app, 'kid') && post.selection === "offered"), 5000, "the former child record to be offered again");
  await app.feed({ id: "select-pane-3", kind: "select", text: sidebarId(app, 'kid'), from: { type: "pane", pane: "pane_2", session: "other", name: "other" } });
  await app.feed({ id: "select-none-4", kind: "select", text: "agents/nobody" });
  await pollUntil(async () => (await acked(app, "select-none-4")).length > 0, 5000, "the last select ack");
  assert.equal(view(), rootId);
  assert.deepEqual(await acked(app, "select-pane-3"), ["ack"]);
  await app.feed({ id: "user-to-kid-5", kind: "user", text: "hello kid", record: sidebarId(app, 'kid') });
  await app.feed({ id: "message-kid-6", kind: "message", text: "ping", data: { to: kid, from: { session: "0123456789abcdef", name: "external" } }, from: { type: "pane", pane: "pane_2", session: "other", name: "root-of-pane-2" } });
  await app.feed({ id: "unknown-to-7", kind: "message", text: "lost", data: { to: "no-such-session" }, from: { type: "pane", pane: "pane_2", session: "other", name: "x" } });
  await app.feed({ id: "stop-to-8", kind: "stop", text: "", data: { to: kid } });
  await pollUntil(async () => (await app.acks()).length >= 8, 5000, "all acks");
  assert.deepEqual(await acked(app, "unknown-to-7"), ["refuse"]);
  assert.deepEqual(await acked(app, "stop-to-8"), ["refuse"]);
  assert.deepEqual(await acked(app, "user-to-kid-5"), ["ack"]);
  const headers = () => app.provider.requests.map(request => JSON.stringify(request.body.messages.at(-1)));
  await pollUntil(() => headers().some(text => text.includes("message from @external")), 5000, "the message that names its sender");
  assert.ok(headers().some(text => text.includes("message from @external (session 0123456789abcdef in pane_2; another agent in this session, not the user):")), headers().join("\n"));
  assert.ok(!headers().some(text => text.includes("lost")));
  const childPrompt = app.provider.requests.find(request => JSON.stringify(request.body.messages.at(-1)).includes("hello kid"));
  assert.ok(childPrompt, "the child received the user's text");
  assert.ok(!JSON.stringify(childPrompt.body.messages).includes("spawn one"), "the prompt did not reach the root's conversation");
});

test("a close of a record stops that subagent for the user only, with a notice to its parent", async t => {
  const replies = [...kidScript, { when: "the user stopped subagent @kid", text: "close noted" }];
  const app = await realFixture(t, { panes: [selfPane()], replies });
  await send(app, "spawn one");
  await app.until(listed("kid"));
  await pollUntil(async () => (await statusRecords(app)).some(post => post.id === sidebarId(app, 'kid') && post.closeable === true), 10000, "the closeable record");
  await app.feed({ id: "close-pane-1", kind: "close", text: sidebarId(app, 'kid'), from: { type: "pane", pane: "pane_2", session: "other", name: "other" } });
  await app.feed({ id: "close-none-2", kind: "close", text: "agents/nobody" });
  await app.feed({ id: "close-root-3", kind: "close", text: "" });
  await pollUntil(async () => (await app.acks()).length >= 3, 5000, "the first acks");
  assert.ok((await statusPosts(app)).every(post => !post.records.some((record: { id: string }) => record.id === "agents/nobody")));
  assert.ok(!(await statusRecords(app)).some(post => post.type === "clear" && post.id === ""), "the root record stays");
  assert.deepEqual(await acked(app, "close-pane-1"), ["refuse"]);
  assert.deepEqual(await acked(app, "close-root-3"), ["refuse"]);
  assert.ok(state(app).agents.some(agent => agent.name === "kid"));
  await app.feed({ id: "close-user-4", kind: "close", text: sidebarId(app, 'kid') });
  await pollUntil(() => !state(app).agents.some(agent => agent.name === "kid"), 10000, "the kid to go");
  await pollUntil(async () => !(await statusPosts(app)).at(-1)?.records.some((record: { id: string }) => record.id.startsWith(sidebarId(app, 'kid'))), 5000, "the empty subtree");
  await pollUntil(() => app.provider.requests.some(request => JSON.stringify(request.body.messages.at(-1)).includes("the user stopped subagent @kid")), 10000, "the notice to the parent");
  assert.deepEqual(await acked(app, "close-user-4"), ["ack"]);
  await app.feed({ id: "user-stopped-5", kind: "user", text: "lost", record: sidebarId(app, 'kid') });
  await pollUntil(async () => (await acked(app, "user-stopped-5")).length > 0, 5000, "the stopped record refusal");
  assert.deepEqual(await acked(app, "user-stopped-5"), ["refuse"]);
});

test("koa replaces both owned subtrees in its first publication", async t => {
  const app = await realFixture(t, { panes: [selfPane()], replies: kidScript });
  await send(app, "spawn one");
  await app.until(listed("kid"));
  await pollUntil(async () => (await statusRecords(app)).some(post => post.id === sidebarId(app, 'kid') && post.id !== ""), 10000, "the record of the kid");
  const posts = await statusPosts(app);
  assert.deepEqual(posts[0], { type: "replace_subtrees", roots: ["topic", "z"], records: [] });
});

test("a submitted prompt warns about each @name that is no agent and no path, and goes to the model unchanged", async t => {
  const app = await realFixture(t, { panes: [selfPane()], replies: [...kidScript, { when: "look at", text: "looked" }], setup: ({ cwd }) => writeFile(join(cwd, "real.txt"), "x") });
  await send(app, "spawn one");
  await app.until(listed("kid"));
  const text = "look at @kid, @real.txt, @typo and @ghost.";
  await send(app, text);
  const warn = ofType("item", record => record.item.kind === "notify" && record.item.text.text === "@typo, @ghost match no agent");
  await app.until(warn);
  const items = app.records().filter(ofType("item")).map(record => record.item.kind);
  const at = items.indexOf("notify");
  assert.deepEqual(items.slice(at - 1, at + 1), ["user", "notify"], items.join());
  await pollUntil(() => app.provider.requests.some(request => JSON.stringify(request.body.messages.at(-1)).includes(text)), 10000, "the unchanged prompt");
});

const tool = (name: string, args: object) => ({ name, args });
const assertClosed = (ids: string[]) => {
  const unique = new Set(ids);
  assert.equal(unique.size, ids.length);
  assert.ok(!unique.has(""));
  for (const id of unique) {
    const end = Math.max(id.lastIndexOf('/a/'), id.lastIndexOf('/j/'));
    if (end >= 0) { const parent = id.slice(0, end); if (parent !== 'z') assert.ok(unique.has(parent), id); }
  }
};
const statusPosts = async (app: App) => {
  const posts = (await app.apiCalls()).filter(call => call.method === "POST" && call.path === "/panes/pane_1/status").map(call => JSON.parse(call.body));
  for (const post of posts) {
    assert.equal(post.type, "replace_subtrees");
    assert.deepEqual(post.roots, ["topic", "z"]);
    assertClosed(post.records.map((record: { id: string }) => record.id));
  }
  for (const revision of await app.statusRevisions()) assertClosed(revision.status.records.filter(record => record.id !== "").map(record => record.id));
  return posts;
};
const statusRecords = async (app: App) => (await statusPosts(app)).flatMap(post => post.records);

test("a tree of three levels refuses a fourth, writes a record for each agent with its selection, and a stop takes the subtree", async t => {
  const app = await realFixture(t, {
    panes: [selfPane()],
    replies: [
      { when: "spawn one", tools: [postTool("Work", "Started"), tool("spawn_agent", { topic: "Work", name: "kid", task: "kidwork" })] },
      { when: "spawn one", text: "spawned" },
      { when: "kidwork", tools: [tool("spawn_agent", { name: "gk", task: "gkwork" })] },
      { when: "kidwork", text: "kid waits" },
      { when: "gkwork", tools: [tool("spawn_agent", { name: "deep", task: "deepwork" })] },
      { when: "gkwork", text: "gk done" },
      { when: "notice from gk", text: "kid got it" },
      { when: "notice from kid", text: "root noted" },
      { when: "stop it", tools: [tool("stop_agent", { agent: "kid" })] },
      { when: "stop it", text: "stopped" },
    ],
  });
  await send(app, "spawn one");
  await pollUntil(() => app.provider.requests.some(request => JSON.stringify(request.body.messages.at(-1)).includes("root noted")) || app.provider.requests.length >= 8, 15000, "the whole tree to settle");
  await pollUntil(async () => (await statusRecords(app)).some(post => post.id === sidebarId(app, 'kid') && post.state === "done"), 10000, "the kid's record to settle");
  const posts = await statusRecords(app);
  assert.ok(posts.some(post => post.id === sidebarId(app, 'gk') && post.title === "gk"));
  assert.ok(posts.every(post => post.selection === "offered"), "no record is selected while the root is viewed");
  assert.ok(app.provider.requests.some(request => JSON.stringify(request.body.messages.at(-1)).includes("refusing to spawn at depth 3: maximum nesting is 2")));
  const kid = viewOf(state(app), "kid");
  const before = (await statusRecords(app)).length;
  await app.feed({ id: "select-user-1", kind: "select", text: sidebarId(app, 'kid') });
  await pollUntil(() => state(app).view.id === kid, 5000, "the select");
  await pollUntil(async () => (await statusRecords(app)).slice(before).some(post => post.id === sidebarId(app, 'kid') && post.selection === "selected"), 5000, "the selected record");
  await app.feed({ id: "user-stop-2", kind: "user", text: "stop it", record: "" });
  await pollUntil(() => state(app).view.path.length === 1 && !state(app).agents.some(agent => agent.name === "kid"), 10000, "the stop to select the root and drop the kid");
  await pollUntil(async () => !(await statusPosts(app)).at(-1)?.records.some((record: { id: string }) => record.id.startsWith(sidebarId(app, 'kid'))), 5000, "the empty subtree");
  await pollUntil(() => app.provider.requests.some(request => JSON.stringify(request.body.messages.at(-1)).includes("stopped kid")), 5000, "the stop_agent result to reach the model");
  assert.deepEqual(app.provider.violations, []);
});

test("after an execve restart the children list as ended with 'koa restarted' and a message resumes one under its name, with its history", async t => {
  const app = await realFixture(t, {
    replies: [
      { when: "spawn one", tools: [postTool("Work", "Started"), tool("spawn_agent", { topic: "Work", name: "kid", task: "kidwork" })] },
      { when: "spawn one", text: "spawned" },
      { when: "kidwork", text: "kid done" },
      { when: "notice from kid", text: "root noted" },
      { when: "list them", tools: [postTool("aaaaaaaa", "Listed"), tool("list_agents", {})] },
      { when: "list them", text: "listed" },
      { when: "continue kid", tools: [postTool("aaaaaaaa", "Sent"), tool("message_agent", { to: "kid", message: "carry on" })] },
      { when: "continue kid", text: "sent" },
      { when: "carry on", text: "kid again" },
      { when: "notice from kid", text: "noted again" },
    ],
  });
  await send(app, "spawn one");
  await app.until(ofType("item", record => record.item.kind === "agent" && record.item.inbound.form === "report"));
  const urls = () => [...app.stderr().matchAll(/koa: (http:\/\/127\.0\.0\.1:\d+\/)/g)].map(match => match[1] ?? "");
  assert.equal((await send(app, "/restart")).status, 200);
  await pollUntil(() => urls().length === 2, 15000, "the new koa incarnation");
  const base = urls()[1] ?? "";
  const controller = new AbortController();
  t.after(() => controller.abort());
  const page = sse(Readable.from((await fetch(base + "events", { signal: controller.signal })).body ?? []));
  const ready = await page.until(ofType("state", record => record.life.type === "ready"));
  assert.deepEqual(ready.agents, [], "no agent lives after the restart");
  await page.until(ofType("item", record => record.item.kind === "notify" && record.item.text.text === "restarted · 1 subagent ended"));
  const prompt = (text: string) => fetch(base + "prompt", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sessionId: ready.sessionId, topic: 'aaaaaaaa', text, mode: "prompt", attachments: [] }) });
  assert.equal((await prompt("list them")).status, 200);
  await pollUntil(() => app.provider.requests.some(request => JSON.stringify(request.body.messages.at(-1)).includes("koa restarted")), 10000, "the list result");
  assert.equal((await prompt("continue kid")).status, 200);
  await pollUntil(() => app.provider.requests.some(request => JSON.stringify(request.body.messages.at(-1)).includes("carry on")), 10000, "the resumed child's turn");
  const resumed = app.provider.requests.findLast(request => JSON.stringify(request.body.messages.at(-1)).includes("carry on"));
  assert.ok(JSON.stringify(resumed?.body.messages).includes("kid done"), "the child continues its own saved history");
  await page.until(listed("kid"));
  assert.deepEqual(app.provider.violations, []);
});

test("a request whose body arrives after a view switch is refused", async t => {
  const app = await realFixture(t, { replies: kidScript });
  await send(app, "spawn one");
  const kid = viewOf(await app.until(listed("kid")), "kid");
  await app.until(ofType("item", record => record.item.kind === "agent" && record.item.inbound.form === "report"));
  const rootSession = state(app).sessionId;
  const url = new URL(app.base);
  const body = JSON.stringify({ sessionId: rootSession });
  const socket = connect(Number(url.port), "127.0.0.1");
  t.after(() => socket.destroy());
  let answer = "";
  socket.on("data", bytes => { answer += bytes; });
  socket.write(`POST /abort HTTP/1.1\r\nHost: ${url.host}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n`);
  assert.equal((await app.post("view", { type: 'record', id: kid })).status, 200);
  await app.until(ofType("state", record => record.view.id === kid));
  socket.write(body);
  await pollUntil(() => answer.includes("\r\n\r\n"), 5000, "the answer");
  assert.match(answer, /^HTTP\/1\.1 409/);
});

// Children discover extensions as any pi does, from the agent directory; the root of these tests loads none.
const inChildren = (source: string) => async ({ dir }: { dir: string }) => { await mkdir(join(dir, "agent", "extensions"), { recursive: true }); await writeFile(join(dir, "agent", "extensions", "probe.ts"), source); };
const holdsSecond = (gate: string) => `export default async function () {
  const n = globalThis.__loads = (globalThis.__loads ?? 0) + 1;
  if (n !== 2) return;
  const fs = await import("node:fs");
  fs.writeFileSync(${JSON.stringify(gate + ".held")}, "");
  while (!fs.existsSync(${JSON.stringify(gate)})) await new Promise(resolve => setTimeout(resolve, 10));
}\n`;
const failsFirstStart = `export default function (pi) {
  pi.on("resources_discover", () => {
    if (globalThis.__failed) return undefined;
    globalThis.__failed = true;
    return { skillPaths: [123] };
  });
}\n`;

test("a creation that is pending while its parent is stopped does not survive the stop", async t => {
  const gate = join(await mkdtemp(join(tmpdir(), "koa-gate-")), "gate");
  const app = await realFixture(t, {
    panes: [selfPane()],
    setup: inChildren(holdsSecond(gate)),
    replies: [
      { when: "spawn one", tools: [postTool("Work", "Started"), tool("spawn_agent", { topic: "Work", name: "kid", task: "kidwork" })] },
      { when: "spawn one", text: "spawned" },
      { when: "kidwork", tools: [tool("spawn_agent", { name: "gk", task: "gkwork" })] },
      { when: "kidwork", text: "kid ends" },
      { when: "stop it", tools: [tool("stop_agent", { agent: "kid" })] },
      { when: "stop it", text: "stopped" },
    ],
  });
  await send(app, "spawn one");
  await pollUntil(() => app.provider.requests.some(request => JSON.stringify(request.body.messages.at(-1)).includes("spawned kid")), 10000, "the kid");
  const kidView = await app.subscribe(viewOf(await app.until(listed("kid")), "kid"));
  await pollUntil(() => existsSync(gate + ".held"), 10000, "the gated creation of gk");
  await app.feed({ id: "user-stop-1", kind: "user", text: "stop it", record: "" });
  await kidView.until(ofType("view_gone"));
  await writeFile(gate, "");
  await pollUntil(() => app.provider.requests.some(request => JSON.stringify(request.body.messages.at(-1)).includes("stopped kid")), 15000, "the stop to finish");
  await pollUntil(() => state(app).agents.length === 0, 5000, "the kid to leave the list");
  assert.ok(!(await statusRecords(app)).some(post => post.id !== "" && post.title === "gk"), "the pending child was never published");
});

test("a child whose start failed starts again alone, from its saved session", async t => {
  const app = await realFixture(t, {
    setup: inChildren(failsFirstStart),
    replies: [spawn("kid", "kidwork"), { when: "spawn", text: "spawned" }, { when: "kidwork", text: "kid done" }, { when: "notice from kid", text: "noted" }],
  });
  await send(app, "spawn one");
  const kid = viewOf(await app.until(listed("kid")), "kid");
  assert.equal((await app.post("view", { type: 'record', id: kid })).status, 200);
  const failed = await app.until(ofType("state", record => record.view.id === kid && record.life.type === "failed"));
  assert.equal(failed.life.type, "failed");
  assert.equal((await app.post("agent/start")).status, 200);
  await app.until(ofType("state", record => record.view.id === kid && record.life.type === "ready"), app.count() - 1);
  assert.equal(state(app).view.id, kid);
});

const pingScript = [...kidScript, { when: "ping kid", text: "pong" }];
const seen = (records: object[], text: string) => JSON.stringify(records).includes(text);

test("a named view streams and serves its own agent, and no request of it moves the pane's selection", async t => {
  const app = await realFixture(t, { panes: [selfPane()], replies: pingScript });
  await send(app, "spawn one");
  const kid = viewOf(await app.until(listed("kid")), "kid");
  await app.until(ofType("item", record => record.item.kind === "agent" && record.item.inbound.form === "report"));
  const rootId = state(app).view.id;
  const rootView = await app.subscribe(rootId), kidView = await app.subscribe(kid);
  assert.deepEqual([rootView.status, kidView.status], [200, 200]);
  const kidReset = await kidView.until(ofType("reset", record => items(record).includes("kid done")));
  assert.ok(!items(kidReset).includes("spawn one"));
  assert.ok(items(await rootView.until(ofType("reset"))).includes("spawn one"));
  assert.equal((await kidView.until(ofType("state"))).view.id, kid);
  assert.equal((await rootView.until(ofType("state"))).view.id, rootId);
  const before = app.count();
  assert.equal((await kidView.post("prompt", { text: "ping kid", mode: "prompt", attachments: [] })).status, 200);
  await pollUntil(() => seen(kidView.records(), "pong"), 10000, "the reply in the kid's view");
  assert.ok(!seen(rootView.records(), "ping kid"));
  assert.ok(!seen(app.records().slice(before), "ping kid"));
  assert.equal(state(app).view.id, rootId);
  const kidHistory: { entries: string[] } = await (await kidView.get("history")).json();
  const rootHistory: { entries: string[] } = await (await rootView.get("history")).json();
  assert.ok(kidHistory.entries.includes("ping kid") && !rootHistory.entries.includes("ping kid"));
  const kidItems: { items: object[] } = await (await kidView.get("items?before=100")).json();
  assert.ok(seen(kidItems.items, "pong"));
  const mark = rootView.records().length;
  assert.equal((await app.post("view", { type: 'record', id: kid })).status, 200);
  await app.until(ofType("state", record => record.view.id === kid));
  assert.equal((await app.post("view", { type: 'record', id: rootId })).status, 200);
  await app.until(ofType("state", record => record.view.id === rootId), app.count() - 1);
  await pollUntil(() => rootView.records().length > mark, 5000, "a state after the switch");
  assert.deepEqual(rootView.records().slice(mark).filter(record => record.type === "reset"), []);
  assert.equal(kidView.records().filter(ofType("state")).at(-1)?.view.id, kid);
  assert.equal(kidView.records().filter(record => record.type === "state" && "edit" in record).length, 0);
});

test("a named subagent view refuses root-only routes, and a stopped subtree ends its streams and its requests with view_gone", async t => {
  const app = await realFixture(t, { panes: [selfPane()], replies: kidScript });
  await send(app, "spawn one");
  const kid = viewOf(await app.until(listed("kid")), "kid");
  const rootId = state(app).view.id;
  const kidView = await app.subscribe(kid);
  await kidView.until(ofType("state"));
  for (const [path, body] of [["sessions/new", {}], ["sessions/list", { scope: "current" }], ["sessions/switch", { path: "/x" }], ["quit", {}]] as const) {
    const refused = await kidView.post(path, body);
    assert.equal(refused.status, 409, path);
    assert.match((await refused.json()).error, /only in @/);
  }
  assert.equal((await kidView.get("models")).status, 200);
  await pollUntil(async () => (await statusRecords(app)).some(post => post.id === sidebarId(app, 'kid') && post.closeable === true), 10000, "the closeable record");
  await app.feed({ id: "close-user-1", kind: "close", text: sidebarId(app, 'kid') });
  const gone = await kidView.until(ofType("view_gone"));
  assert.deepEqual([gone.view, gone.parent], [kid, rootId]);
  await pollUntil(() => kidView.ended(), 5000, "the end of the stream");
  const reopened = await app.subscribe(kid);
  assert.deepEqual([reopened.status, reopened.error?.kind, reopened.error?.view], [404, "view_gone", kid]);
  const late = await kidView.post("prompt", { text: "late", mode: "prompt", attachments: [] });
  assert.equal(late.status, 404);
  assert.equal((await late.json()).kind, "view_gone");
  assert.equal((await kidView.get("history")).status, 404);
});

const jobIdIn = (records: PageRecord[]): string | undefined => {
  for (const record of records) {
    const blocks = record.type === "patch" ? record.blocks.flatMap(entry => "block" in entry ? [entry.block] : []) : (record.type === "reset" ? record.items : record.type === "item" ? [record.item] : []).flatMap(item => item.kind === "assistant" ? item.blocks : []);
    for (const block of blocks) if (block.type === "tool" && block.job) return block.job.id;
  }
};

test("stopping an agent ends the named streams of its grandchild and its job with view_gone naming the surviving parent", async t => {
  const app = await realFixture(t, { panes: [selfPane()], replies: [
    { when: "spawn one", tools: [tool("spawn_agent", { topic: "Work", name: "kid", task: "kidwork" })] },
    { when: "spawn one", text: "spawned" },
    { when: "kidwork", tools: [tool("spawn_agent", { name: "gk", task: "gkwork" })] },
    { when: "kidwork", tools: [tool("async_bash", { command: "sleep 30", name: "nap" })] },
    { when: "kidwork", text: "kid waits" },
    { when: "gkwork", text: "gk done" },
    { when: "notice from gk", text: "kid got it" },
    { when: "notice from kid", text: "root noted" },
  ] });
  await send(app, "spawn one");
  const kid = viewOf(await app.until(listed("kid")), "kid");
  const rootId = state(app).view.id;
  const kidView = await app.subscribe(kid);
  const gk = viewOf(await kidView.until(listed("gk")), "gk");
  await pollUntil(() => jobIdIn(kidView.records()) !== undefined, 15000, "the kid's job");
  const job = jobIdIn(kidView.records()) ?? "";
  const gkView = await app.subscribe(gk), jobStream = await app.subscribe(job);
  assert.deepEqual([gkView.status, jobStream.status], [200, 200]);
  await jobStream.until(ofType("job-reset"));
  await pollUntil(async () => (await statusRecords(app)).some(post => post.id === sidebarId(app, 'kid') && post.closeable === true), 10000, "the closeable record");
  await app.feed({ id: "close-user-1", kind: "close", text: sidebarId(app, 'kid') });
  for (const [stream, id] of [[kidView, kid], [gkView, gk], [jobStream, job]] as const) {
    const gone = await stream.until(ofType("view_gone"));
    assert.deepEqual([gone.view, gone.parent], [id, rootId]);
    await pollUntil(() => stream.ended(), 5000, "the end of the stream");
  }
});

const requestText = (content: unknown): string => { assert.ok(typeof content === 'string' || Array.isArray(content)); return contentText(content); };
test('two jobs and a child arriving together each arrive once with their explicit topic labels', async t => {
  const command = gatedCommand('release-jobs');
  const app = await realFixture(t, { replies: [
    { when: 'start A', tools: [postTool('aaaaaaaa', 'Started'), { name: 'async_bash', args: { topic: 'aaaaaaaa', name: 'job-A', command } }] }, { when: 'start A', text: 'A ready' },
    { when: 'start B', tools: [postTool('bbbbbbbb', 'Started'), { name: 'async_bash', args: { topic: 'bbbbbbbb', name: 'job-B', command } }] }, { when: 'start B', text: 'B ready' },
    { when: 'start C', tools: [postTool('cccccccc', 'Started'), { name: 'spawn_agent', args: { topic: 'cccccccc', name: 'kid', task: 'wait child', model: 'fake/fake-model' } }] }, { when: 'start C', text: 'C ready' },
    { when: 'wait child', gate: 'child', text: 'child report' },
    { when: 'notice from', gate: 'notice1', text: 'notice one' }, { when: 'notice from', gate: 'notice2', text: 'notice two' }, { when: 'notice from', gate: 'notice3', text: 'notice three' },
  ] });
  const ids = ['aaaaaaaa', 'bbbbbbbb', 'cccccccc'], jobs: string[] = [];
  for (const [index, topic] of ids.entries()) {
    const cursor = app.count();
    await app.post('prompt', { topic, text: `start ${String.fromCharCode(65 + index)}`, mode: 'prompt', attachments: [] });
    await app.until(ofType('state', record => !record.turn && 'topics' in record && record.topics.some(row => row.id === topic && row.at !== undefined)), cursor);
    if (index < 2) { const job = state(app).jobs.find(id => !jobs.includes(id)); assert.ok(job); jobs.push(job); }
  }
  const jobViews = await Promise.all(jobs.map(job => app.subscribe(job)));
  const child = await app.subscribe(viewOf(await app.until(listed('kid')), 'kid'));
  await pollUntil(() => app.provider.requests.some(request => JSON.stringify(request.body.messages.at(-1)).includes('wait child')), 5000, 'waiting child');
  const baseline = app.provider.requests.findLast(request => JSON.stringify(request.body.messages.filter(message => message.role === 'user').at(-1)?.content).includes('start C'));
  assert.ok(baseline);
  let previous = baseline;
  const first = app.provider.requests.length;
  try {
    await writeFile(join(app.cwd, 'release-jobs'), ''); app.provider.release('child');
    await Promise.all([...jobViews.map(view => view.until(ofType('view_gone'))), child.until(ofType('state', record => !record.turn))]);
    await pollUntil(() => app.provider.requests.length === first + 1, 5000, 'only the first notice runs');
    for (let index = 0; index < 3; index++) {
      await pollUntil(() => app.provider.requests.length > first + index, 5000, `notice run ${index}`);
      const request = app.provider.requests[first + index]; assert.ok(request);
      assert.deepEqual(request.body.messages.slice(0, previous.body.messages.length), previous.body.messages);
      const added = request.body.messages.slice(previous.body.messages.length);
      assert.deepEqual(added.length, 3, JSON.stringify(added));
      assert.deepEqual(added[0]?.role, 'assistant');
      assert.deepEqual(requestText(added[0]?.content), index === 0 ? 'C ready' : index === 1 ? 'notice one' : 'notice two');
      const notice = /^notice from (kid|job-[AB])/.exec(requestText(added[2]?.content)); assert.ok(notice);
      const topic = notice[1] === 'kid' ? ids[2] : notice[1] === 'job-A' ? ids[0] : ids[1];
      assert.equal(requestText(added[1]?.content), `[topic ${topic}: New topic]`);
      assert.match(requestText(added[2]?.content), /^notice from (kid|job-[AB])/);
      previous = request;
      if (index < 2) app.provider.release(`notice${index + 1}`);
    }
    const cursor = app.count();
    app.provider.release('notice3');
    const { sessionFile: file } = await app.until(ofType('state', record => !record.turn), cursor);
    assert.ok(file);
    const markers = SessionManager.open(file).getBranch().filter(entry => entry.type === 'custom' && entry.customType === 'koa.message' && isRecord(entry.data) && entry.data.type === 'user');
    assert.deepEqual(markers.length, 3);
    const deliveries = SessionManager.open(file).getBranch().flatMap(entry => entry.type === 'custom_message' && isRecord(entry.details) && typeof entry.content === 'string' && /^notice from (kid|job-[AB])/.test(entry.content) ? [[entry.content.match(/^notice from (kid|job-[AB])/u)?.[1], entry.details.topic]] : []);
    assert.deepEqual(deliveries.sort(), [['job-A', ids[0]], ['job-B', ids[1]], ['kid', ids[2]]]);
    const response = await fetch(app.url(`items?topic=all&before=${Number.MAX_SAFE_INTEGER}`));
    assert.equal(response.status, 200);
    const { epoch, items }: { epoch: string; items: WireItem[] } = await response.json();
    const refs = items.flatMap(item => item.kind === 'work' && item.role === 'report' ? [{ seq: item.seq, revision: item.revision }] : []);
    const hydrated = await app.post('runs', { type: 'details', topic: 'all', epoch, view: state(app).view.id, refs });
    assert.equal(hydrated.status, 200);
    const detail: RunsReply = await hydrated.json(); assert.equal(detail.type, 'details');
    const notices = detail.groups.flatMap(group => group.items.flatMap(item => item.kind === 'agent' && item.inbound.form === 'report'
      ? [[item.from.name, item.topic]] : item.kind === 'job' && item.event.type === 'ended' ? [[item.job.name, item.topic]] : []));
    assert.deepEqual(notices.sort(), [['job-A', ids[0]], ['job-B', ids[1]], ['kid', ids[2]]], 'each notice row shows in the topic of its work');
  } finally { app.provider.release('child'); app.provider.release('notice1'); app.provider.release('notice2'); app.provider.release('notice3'); }
});
