import { test } from "node:test";
import assert from "node:assert/strict";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { contentText, isRecord } from "./text.ts";
import { appendFile, readdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";

import { ofType, selfPane, agentPane, exited, pollUntil, gatedCommand } from "./koa-agent-fixture.ts";
import type { RowFeedRecord, RowsPage, RunsReply, Step, WireRow } from "./koa-records.ts";
import type { RowModel } from "./row-client.ts";
import { buildId } from './koa-build-fixture.ts';
import { rpc, fresh, postTool, realFixture, writeSession } from "./koa-program-fixture.ts";
import { parseTopicId } from './records.ts';

type App = Awaited<ReturnType<typeof realFixture>>;
type Listing = { agents: { name: string; target: { type: string; id?: string } }[] };
const send = (app: App, text: string) => app.call("prompt", { text, mode: "prompt", attachments: [] });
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
type Viewer = Pick<App, 'call' | 'readRows'>;
const allRows = (model: RowModel) => [...model.scopes.values()].flatMap(({ list }) => list.rows);
const partsOf = (rows: WireRow[]) => rows.flatMap(row => row.kind === 'run' ? row.parts : []);

async function stepsIn(view: Viewer, topic?: ReturnType<typeof parseTopicId>, changing = false): Promise<Step[]> {
  const model = view.readRows(), parts = partsOf(topic ? model.scopes.get(topic)?.list.rows ?? [] : allRows(model));
  const refs = [...new Map(parts.flatMap(part => part.type === 'ref' ? [[part.ref.seq + ':' + (part.ref.part ?? 'all'), part.ref] as const] : [])).values()];
  const inline = parts.flatMap(part => part.type === 'step' ? [part.step] : []);
  if (!refs.length) return inline;
  const response = await view.call('runs', { type: 'details', topic: topic ?? (model.scopes.has('agent') ? undefined : 'all'), epoch: model.epoch, refs });
  const detail = await response.json();
  if (changing && !response.ok && isRecord(detail) && isRecord(detail.data) && detail.data.kind === 'stale') return [];
  assert.equal(response.status, 200, JSON.stringify(detail));
  const reply: RunsReply = detail; assert.equal(reply.type, 'details');
  return [...new Map([...inline, ...reply.groups.flatMap(group => group.steps)].map(step => [step.key, step])).values()];
}

async function waitForReport(app: App) {
  await pollUntil(async () => {
    for (const [topic] of app.readRows().scopes) {
      if ((await stepsIn(app, topic === 'agent' ? undefined : topic, true)).some(step => step.kind === 'agent' && step.label.startsWith('report from @'))) return true;
    }
    return false;
  }, 5000, 'report row');
}

const notice = (model: RowModel, text: string) => allRows(model).find(row =>
  row.kind === 'notice' && row.notice.name === 'notify' && row.notice.content.type === 'text' && row.notice.content.text === text);
const spawn = (name: string, task: string) => ({ tools: [postTool("Work", "Started"), { name: "spawn_agent", args: { topic: 'Work', name, task } }], when: "spawn" });
const kidScript = [spawn("kid", "work"), { when: "spawn", text: "spawned" }, { when: "work", text: "kid done" }, { when: "notice from kid", text: "noted" }];
const posted = async (app: App) => (await app.apiCalls()).filter(call => call.method === "POST" && call.path === "/panes");

const inheritedChild = `export default function(pi) { pi.on('session_start', (_event, ctx) => { pi.appendEntry('koa.agent', {owner:ctx.sessionManager.getSessionId(),role:'subagent',name:'kid',session:'child-session',model:'fake/fake-model',cwd:ctx.cwd,fork:false}); }); }`;

test('two custom deliveries waiting for one settled event both send exactly once', async t => {
  const app = await realFixture(t, { panes: [selfPane()], extensions: { 'child.ts': inheritedChild, 'settled-gate.ts': `import { watch, existsSync, writeFileSync } from 'node:fs'; import { join } from 'node:path'; export default function(pi) { let held=false; pi.on('agent_settled', async (_event, ctx) => { if(held)return; held=true; await new Promise((resolve,reject) => { const path=join(ctx.cwd,'release-settled'); const finish=error=>{clearTimeout(timer);watcher.close();error?reject(error):resolve()}; const check=()=>{if(existsSync(path))finish()}; const watcher=watch(ctx.cwd,check); const timer=setTimeout(()=>finish(new Error('settled gate timed out')),5000); writeFileSync(join(ctx.cwd,'entered-settled'),'entered'); check(); }); }); }` }, replies: [
    { when: 'initial A', gate: 'initial', text: 'aborted' }, { when: 'first waiter', gate: 'first', text: 'one' }, { when: 'second waiter', gate: 'second', text: 'two' }, { when: 'held B', text: 'B done' },
  ] });
  await app.call('prompt', { topic: 'aaaaaaaa', text: 'initial A', mode: 'prompt', attachments: [] });
  await pollUntil(() => app.provider.requests.length === 1, 5000, 'initial run');
  await app.call('prompt', { topic: 'bbbbbbbb', text: 'held B', mode: 'prompt', attachments: [] });
  const cursor = app.count(), from = { type: 'pane', pane: 'pane_2', session: 'child-session', name: 'kid' };
  try {
    await app.feed({ id: 'first-waiter', kind: 'interrupt', text: 'first waiter', from });
    await pollUntil(() => existsSync(join(app.cwd, 'entered-settled')), 5000, 'paused settled emission');
    await app.feed({ id: 'second-waiter', kind: 'steer', text: 'second waiter', from });
    await pollUntil(async () => (await app.acks()).some(row => row.id === 'second-waiter' && row.type === 'ack'), 5000, 'second delivery accepted');
    await app.call('complete', { text: '', pos: 0 });
    await writeFile(join(app.cwd, 'release-settled'), 'release');
    app.provider.release('first'); app.provider.release('second');
    const deliveries = (steps: Step[], text: string) => steps.filter(step => step.agent?.direction === 'in' && step.parts.some(part => part.kind === 'agent' && part.text === text));
    const texts = ['first waiter', 'second waiter'];
    let steps: Step[] = [];
    await pollUntil(async () => {
      steps = await stepsIn(app, undefined, true);
      return texts.every(text => deliveries(steps, text).length);
    }, 5000, 'both delivery rows');
    const records = app.records().slice(cursor);
    const indices = texts.map(text => {
      const matching = deliveries(steps, text);
      assert.equal(matching.length, 1);
      const seq = matching[0].source.seq;
      const index = records.findIndex(record => record.type === 'rows' && record.through >= seq);
      assert.ok(index >= 0);
      return index;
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
  await app.call('prompt', { topic, text: 'spawn parent', mode: 'prompt', attachments: [] });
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
  const byRecord = await app.subscribe(childRecord);
  await byRecord.until(ofType('reset'));
  const cursor = app.count(), revisions = (await app.statusRevisions()).length;
  await app.feed({ id: 'close-nested-kid', kind: 'close', text: recordId });
  const back = await app.until(ofType('state', record => 'children' in record && record.view.type === 'root' && !record.children?.some(child => child.view === kid || child.view === parent.view)), cursor);
  assert.equal(back.view.id, root);
  for (const [stream, view] of [[named, kid], [byRecord, childRecord]] as const) {
    assert.deepEqual(await stream.until(ofType('view_gone')), { type: 'view_gone', view, parent: root });
    await pollUntil(() => stream.ended(), 5000, 'the expired stream ends');
  }
  assert.deepEqual(app.records().slice(cursor).filter(ofType('reset')), []);
  await pollUntil(async () => !(await app.statusRevisions()).at(-1)?.status.records.some(record => record.id === recordId));
  const changes = (await app.statusRevisions()).slice(revisions);
  const removal = changes.findIndex(revision => !revision.status.records.some(record => record.id === recordId));
  assert.ok(removal >= 0);
  assert.ok(changes.every(revision => revision.status.records.some(record => record.id === recordId) === revision.status.records.some(record => record.id === childRecord)));
  assert.ok(changes.slice(removal).every(revision => !revision.status.records.some(record => record.id === recordId || record.id === childRecord)));
  assert.ok('children' in back);
  assert.deepEqual(back.children?.map(row => row.id).sort(), changes.at(-1)?.status.records.filter(record => record.id.includes('/a/')).map(record => record.id).sort());
});

test("a peer name from the client feed updates the page's agent links", async t => {
  let feed = "";
  const env = { KO_FAKE_CLIENT_FEED: "", KO_FAKE_INSTANCE: "a".repeat(32) };
  const peer = agentPane({ pane: "pane_2", session: "0123456789abcdef0123456789abcdef" });
  delete peer.vars?.["koa.name"];
  const app = await realFixture(t, {
    panes: [
      selfPane(), peer, agentPane({ pane: "pane_3", session: "fedcba9876543210fedcba9876543210", name: "existing" }),
      agentPane({ pane: "pane_4", session: "beta-session", name: "beta", koSession: "session_2" }),
      agentPane({ pane: "pane_5", session: "gone-session", name: "gone", dead: exited(0) }),
    ], replies: [],
    env,
    setup: async ({ dir }) => {
      feed = env.KO_FAKE_CLIENT_FEED = join(dir, "client-feed");
      await writeFile(feed, "");
      return [];
    },
  });
  await app.until(listed("existing"));
  const labels = async () => {
    const body: { options: { kind: string; label: string }[] } = await (await app.call("complete", { text: "@", pos: 1 })).json();
    return body.options.filter(option => option.kind === "agent").map(option => option.label);
  };
  await pollUntil(async () => (await labels()).length > 0, 5000, "agent discovery");
  assert.deepEqual(await labels(), ["@existing"]);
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
  await waitForReport(app);
  assert.match(JSON.stringify(app.provider.requests.find(request => request.body.messages.at(-1)?.role === "tool")?.body.messages.at(-1)), /spawned kid \(session [0-9a-f]{32}\)/);
  const child = await app.subscribe(kid);
  const switched = await child.until(ofType('state'));
  assert.deepEqual(switched.view.path.map(node => node.name), ["koa", "kid"]);
  const rows = await child.untilRows(model => seen(allRows(model), 'kid done') ? allRows(model) : undefined);
  assert.ok(!seen(rows, "spawn one"));
  await pollUntil(async () => (await app.statusRevisions()).some(revision => revision.status.records.some(record => record.id === sidebarId(app, 'kid') && record.state === "done")), 5000, "the child's first done record");
  const posts = await statusPosts(app);
  assert.deepEqual(posts[0], { type: "replace_subtrees", roots: ["topic", "z"], records: [] });
  assert.equal((await child.call('prompt', { text: 'more kid work', mode: 'prompt', attachments: [] })).status, 200);
  await pollUntil(async () => (await app.statusRevisions()).at(-1)?.status.records.some(record => record.id === sidebarId(app, 'kid') && record.state === "working") ?? false, 5000, "the same child's next working record");
  app.provider.release("next-turn");
  await pollUntil(async () => (await app.statusRevisions()).at(-1)?.status.records.some(record => record.id === sidebarId(app, 'kid') && record.state === "done" && record.msg?.includes("kid again")) ?? false, 5000, "the child's next done record");
  assert.equal(state(app).view.id, rootId);
  assert.deepEqual(app.provider.violations, []);
});

const acked = (app: App, id: string) => app.acks().then(list => list.filter(entry => entry.id === id).map(entry => entry.type));

test("the pane's one queue reaches the agent that data.to names", async t => {
  const replies = [...kidScript, { when: "hello kid", text: "hi" }, { when: "message from @external", text: "reply" }];
  const app = await realFixture(t, { panes: [selfPane()], replies });
  await send(app, "spawn one");
  const kid = viewOf(await app.until(listed("kid")), "kid");
  const recordId = sidebarId(app, 'kid');
  await pollUntil(async () => (await statusRecords(app)).some(post => post.id === recordId && post.promptable === true), 5000, "the promptable child record");
  await app.feed({ id: "user-to-kid-5", kind: "user", text: "hello kid", record: recordId });
  await app.feed({ id: "message-kid-6", kind: "message", text: "ping", data: { to: kid, from: { session: "0123456789abcdef", name: "external" } }, from: { type: "pane", pane: "pane_2", session: "other", name: "root-of-pane-2" } });
  await app.feed({ id: "unknown-to-7", kind: "message", text: "lost", data: { to: "no-such-session" }, from: { type: "pane", pane: "pane_2", session: "other", name: "x" } });
  await app.feed({ id: "stop-to-8", kind: "stop", text: "", data: { to: kid } });
  await pollUntil(async () => (await acked(app, "stop-to-8")).length > 0, 5000, "the last inbox reply");
  assert.deepEqual(await app.acks(), [
    { type: "ack", id: "user-to-kid-5" },
    { type: "ack", id: "message-kid-6" },
    { type: "refuse", id: "unknown-to-7" },
    { type: "refuse", id: "stop-to-8" },
  ]);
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
  const kid = viewOf(await app.until(listed("kid")), "kid");
  const rootId = state(app).view.id;
  const kidView = await app.subscribe(kid);
  await kidView.until(ofType("state"));
  for (const [path, body] of [["sessionsNew", {}], ["sessionsList", { scope: "current" }], ["sessionsSwitch", { path: "/x" }], ["quit", {}]] as const) {
    const refused = await kidView.call(path, body);
    assert.equal(refused.status, 500, path);
    assert.match((await refused.json()).message, /only in @/);
  }
  assert.equal((await kidView.call("models")).status, 200);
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
  const gone = await kidView.until(ofType("view_gone"));
  assert.deepEqual([gone.view, gone.parent], [kid, rootId]);
  await pollUntil(() => kidView.ended(), 5000, "the end of the stream");
  for (const view of [kid, 'unknown-view']) {
    const reopened = await app.subscribe(view);
    assert.equal(reopened.status, 200);
    await pollUntil(() => reopened.ended(), 5000, 'the end of the stale stream');
    assert.deepEqual(reopened.records(), [app.records()[0], { type: 'view_gone', view, parent: rootId }]);
  }
  const late = await kidView.call("prompt", { text: "late", mode: "prompt", attachments: [] });
  assert.equal(late.status, 500);
  assert.equal((await late.json()).data.kind, "view_gone");
  assert.equal((await kidView.call('history')).status, 500);
});

test("a submitted prompt warns about each @name that is no agent and no path, and goes to the model unchanged", async t => {
  const app = await realFixture(t, { panes: [selfPane()], replies: [...kidScript, { when: "look at", text: "looked" }], setup: ({ cwd }) => writeFile(join(cwd, "real.txt"), "x") });
  await send(app, "spawn one");
  await app.until(listed("kid"));
  const text = "look at @kid, @real.txt, @typo and @ghost.";
  await send(app, text);
  const warning = await app.untilRows(model => notice(model, "@typo, @ghost match no agent"));
  const rows = allRows(app.readRows()), at = rows.indexOf(warning);
  assert.deepEqual(rows.slice(at - 1, at + 1).map(row => row.kind), ["user", "notice"]);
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

test("a tree of three levels refuses a fourth, offers a record for each agent, and a stop takes the subtree", async t => {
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
  assert.ok(posts.every(post => post.selectable === undefined), "browser records offer no selection");
  assert.ok(app.provider.requests.some(request => JSON.stringify(request.body.messages.at(-1)).includes("refusing to spawn at depth 3: maximum nesting is 2")));
  await app.feed({ id: "user-stop-2", kind: "user", text: "stop it", record: "" });
  await pollUntil(() => state(app).view.path.length === 1 && !state(app).agents.some(agent => agent.name === "kid"), 10000, "the root to drop the kid");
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
  await waitForReport(app);
  const urls = () => app.urls();
  assert.equal((await send(app, '/restart')).status, 200);
  await pollUntil(() => urls().length === 2, 15000, "the new koa incarnation");
  const base = urls()[1] ?? "";


  const page = await fresh({ base }, t);
  const ready = await page.until(ofType("state", record => record.life.type === "ready"));
  assert.deepEqual(ready.agents, [], "no agent lives after the restart");
  const restarted = "restarted · 1 subagent ended";
  const view = { readRows: page.readRows, call: (name: string, body: object = {}) => rpc(base, 'koa-api/' + name, { sessionId: ready.sessionId, ...body }) };
  await pollUntil(async () => !!notice(page.readRows(), restarted) || (await stepsIn(view, undefined, true)).some(step =>
    step.parts.some(part => part.kind === 'notice' && part.row.name === 'notify' && part.row.content.type === 'text' && part.row.content.text === restarted)), 5000, 'restart notice row');
  const prompt = (text: string) => rpc(base, 'koa-api/prompt', { sessionId: ready.sessionId, topic: 'aaaaaaaa', text, mode: 'prompt', attachments: [] });
  assert.equal((await prompt("list them")).status, 200);
  await pollUntil(() => app.provider.requests.some(request => JSON.stringify(request.body.messages.at(-1)).includes("koa restarted")), 10000, "the list result");
  assert.equal((await prompt("continue kid")).status, 200);
  await pollUntil(() => app.provider.requests.some(request => JSON.stringify(request.body.messages.at(-1)).includes("carry on")), 10000, "the resumed child's turn");
  const resumed = app.provider.requests.findLast(request => JSON.stringify(request.body.messages.at(-1)).includes("carry on"));
  assert.ok(JSON.stringify(resumed?.body.messages).includes("kid done"), "the child continues its own saved history");
  await page.until(listed("kid"));
  assert.deepEqual(app.provider.violations, []);
});

test("opening a child cannot change a delayed root request", async t => {
  const app = await realFixture(t, { replies: kidScript });
  await send(app, "spawn one");
  const kid = viewOf(await app.until(listed("kid")), "kid");
  await waitForReport(app);
  const rootSession = state(app).sessionId;
  const url = new URL(app.base);
  const body = JSON.stringify([{ sessionId: rootSession, text: '/he', pos: 3 }]);
  const socket = connect(Number(url.port), "127.0.0.1");
  t.after(() => socket.destroy());
  let answer = "";
  socket.on("data", bytes => { answer += bytes; });
  socket.write(`POST /@rpc/koa-api/complete HTTP/1.1\r\nHost: ${url.host}\r\nContent-Type: application/json\r\nX-App-Build: ${buildId()}\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n`);
  const child = await app.subscribe(kid);
  const selected = await child.until(ofType('state'));
  assert.equal(selected.view.id, kid);
  socket.write(body);
  await pollUntil(() => answer.includes("\r\n\r\n"), 5000, "the answer");
  assert.match(answer, /^HTTP\/1\.1 200/);
  assert.equal((await app.call('history', { sessionId: rootSession, topic: 'all' })).status, 200);
  assert.equal((await child.call('history')).status, 200);
  assert.equal((await child.call('prompt', { text: '/new', mode: 'prompt', attachments: [] })).status, 200);
  await child.untilRows(model => notice(model, "/new: only in @koa's view"));
  assert.equal((await child.call('sessionsNew')).status, 500);
  assert.equal((await child.call('quit')).status, 500);
});

const failsChildStart = `export default function (pi) {
  pi.on("resources_discover", () => {
    const n = globalThis.__starts = (globalThis.__starts ?? 0) + 1;
    if (n !== 2) return undefined;
    return { skillPaths: [123] };
  });
}\n`;

test("a child whose start failed starts again alone, from its saved session", async t => {
  const app = await realFixture(t, {
    extensions: { "probe.ts": failsChildStart },
    replies: [spawn("kid", "kidwork"), { when: "spawn", text: "spawned" }, { when: "kidwork", text: "kid done" }, { when: "notice from kid", text: "noted" }],
  });
  await send(app, "spawn one");
  const kid = viewOf(await app.until(listed("kid")), "kid");
  const child = await app.subscribe(kid);
  const failed = await child.until(ofType('state', record => record.life.type === 'failed'));
  assert.equal(failed.life.type, "failed");
  const cursor = child.records().length;
  assert.equal((await child.call('agentStart')).status, 200);
  assert.equal((await child.until(ofType('state', record => record.life.type === 'ready'), cursor)).view.id, kid);
});

test('a child can answer a startup dialog before it selects a deferred model', async t => {
  const id = 'c93aef54-114c-4b1f-bcc9-5beec36b2c21';
  const app = await realFixture(t, {
    setup: async ({ cwd, sessions }) => {
      const source = await writeSession(cwd, sessions, 1, 'source');
      const child = SessionManager.forkFrom(source, cwd, sessions, { id });
      child.appendModelChange('deferred', 'late-model');
      child.appendThinkingLevelChange('high');
    },
    extensions: { 'deferred.ts': `export default pi => pi.on('session_start', async (_event, ctx) => {
      if (ctx.sessionManager.getSessionId() !== ${JSON.stringify(id)} || !await ctx.ui.confirm('Model', 'Register the child model?')) return;
      pi.registerProvider('deferred', { baseUrl: 'http://127.0.0.1', apiKey: 'test-key', api: 'openai-completions',
        models: [{ id: 'late-model', name: 'Late model', reasoning: true, input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024 }] });
    });` },
    replies: [
      { when: 'spawn', tools: [{ name: 'spawn_agent', args: { topic: 'Work', name: 'kid', task: '', resume_from: id } }] },
      { when: 'spawn', text: 'spawned' },
    ],
  });
  assert.equal((await send(app, 'spawn')).status, 200);
  const child = await app.subscribe(viewOf(await app.until(listed('kid')), 'kid'));
  const dialog = (await child.until(ofType('state', record => record.dialogs.some(dialog => dialog.method === 'confirm')))).dialogs[0];
  assert.ok(dialog);
  assert.equal((await child.call('dialog', { id: dialog.id, type: 'confirmed', confirmed: true })).status, 200);
  const ready = await child.until(ofType('state', record => record.life.type === 'ready'));
  assert.deepEqual([ready.model?.provider, ready.model?.id, ready.thinking], ['deferred', 'late-model', 'high']);
});

const pingScript = [...kidScript, { when: 'ping kid', text: 'pong' }, { when: 'root barrier', text: 'root reply' }];
const seen = (records: object[], text: string) => JSON.stringify(records).includes(text);

test("a view request cannot move a root subscriber", async t => {
  const app = await realFixture(t, { panes: [selfPane()], replies: pingScript });
  await send(app, "spawn one");
  const kid = viewOf(await app.until(listed("kid")), "kid");
  await waitForReport(app);
  const rootId = state(app).view.id;
  const rootView = await app.subscribe(rootId), kidView = await app.subscribe(kid);
  assert.deepEqual([rootView.status, kidView.status], [200, 200]);
  const kidRows = await kidView.untilRows(model => seen(allRows(model), "kid done") ? allRows(model) : undefined);
  assert.ok(!seen(kidRows, "spawn one"));
  assert.ok(seen(allRows(rootView.readRows()), "spawn one"));
  assert.equal((await kidView.until(ofType("state"))).view.id, kid);
  assert.equal((await rootView.until(ofType("state"))).view.id, rootId);
  const before = app.count();
  assert.equal((await kidView.call("prompt", { text: "ping kid", mode: "prompt", attachments: [] })).status, 200);
  await pollUntil(() => seen(kidView.records(), "pong"), 10000, "the reply in the kid's view");
  assert.ok(!seen(rootView.records(), "ping kid"));
  assert.ok(!seen(app.records().slice(before), "ping kid"));
  assert.equal(state(app).view.id, rootId);
  const kidHistory: { entries: string[] } = await (await kidView.call('history')).json();
  const rootHistory: { entries: string[] } = await (await rootView.call('history', { topic: 'all' })).json();
  assert.ok(kidHistory.entries.includes("ping kid") && !rootHistory.entries.includes("ping kid"));
  const response = await kidView.call('rows', { type: 'page', scope: { type: 'agent' }, before: Number.MAX_SAFE_INTEGER });
  assert.equal(response.status, 200);
  const page: RowsPage = await response.json();
  assert.ok(seen(page.change.rows, "pong"));
  const mark = rootView.records().length, rootMark = app.count();
  assert.equal((await app.post('view', { type: 'record', id: kid })).status, 404);
  await send(app, 'root barrier');
  for (const [until, records, cursor] of [[rootView.until, rootView.records, mark], [app.until, app.records, rootMark]] as const) {
    await until(ofType('state', record => !!record.turn), cursor);
    assert.ok(records().slice(cursor).filter(ofType('state')).every(record => record.view.id === rootId));
    assert.deepEqual(records().slice(cursor).filter(ofType('reset')), []);
  }
  assert.equal(kidView.records().filter(ofType("state")).at(-1)?.view.id, kid);
  assert.equal(kidView.records().filter(record => record.type === "state" && "edit" in record).length, 0);
});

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
  const job = await kidView.until(ofType('state', record => record.jobs.length)).then(record => record.jobs[0]);
  await pollUntil(async () => (await stepsIn(kidView, undefined, true)).some(step => step.tool === 'async_bash' && step.job?.id === job), 5000, 'the job row');
  const gkView = await app.subscribe(gk), jobStream = await app.subscribeJob(job);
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
    await app.call('prompt', { topic, text: `start ${String.fromCharCode(65 + index)}`, mode: 'prompt', attachments: [] });
    await app.until(ofType('state', record => !record.turn && 'topics' in record && record.topics.some(row => row.id === topic && row.at !== undefined)), cursor);
    if (index < 2) { const job = state(app).jobs.find(id => !jobs.includes(id)); assert.ok(job); jobs.push(job); }
  }
  const jobViews = await Promise.all(jobs.map(job => app.subscribeJob(job)));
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
    const notices = (await Promise.all(ids.map(async topic => (await stepsIn(app, parseTopicId(topic))).flatMap(step =>
      step.kind === 'agent' && step.agent?.direction === 'in' && step.label.startsWith('report from @') ? [[step.agent.ref.name, topic]]
        : step.kind === 'job' && step.job && !step.detail.endsWith(' lines') ? [[step.job.name, topic]] : [])))).flat();
    assert.deepEqual(notices.sort(), [['job-A', ids[0]], ['job-B', ids[1]], ['kid', ids[2]]], 'each notice row shows in the topic of its work');
  } finally { app.provider.release('child'); app.provider.release('notice1'); app.provider.release('notice2'); app.provider.release('notice3'); }
});

test("a topic's time is its latest message or the latest start of root work filed in it, also after a restart", async t => {
  const command = gatedCommand('release-times');
  const app = await realFixture(t, { env: { KO_JOB_MOVE_MS: '1500' }, replies: [
    { when: 'hello', text: 'hi' },
    { when: 'start work', tools: [
      { name: 'spawn_agent', args: { topic: 'aaaaaaaa', name: 'kid', task: 'wait child', model: 'fake/fake-model' } },
      { name: 'spawn_agent', args: { topic: 'Kid only', name: 'lone', task: 'wait child', model: 'fake/fake-model' } },
      { name: 'async_bash', args: { topic: 'bbbbbbbb', name: 'job-B', command } },
      { name: 'async_bash', args: { topic: 'Job only', name: 'job-only', command } },
    ] },
    { when: 'start work', text: 'started' },
    { when: 'wait child', gate: 'child', text: 'child report' },
    { when: 'wait child', gate: 'child', text: 'child report' },
    { when: 'move work', tools: [{ name: 'bash', args: { command } }] },
    { when: 'move work', text: 'moved' },
  ] });
  const at = (record: Extract<RowFeedRecord, { type: 'state' }>, topic: string | undefined) => 'topics' in record ? record.topics.find(row => row.id === topic)?.at : undefined;
  const prompt = async (topic: string, text: string) => { const cursor = app.count(); await app.call('prompt', { topic, text, mode: 'prompt', attachments: [] }); return cursor; };
  const greeted = await app.until(ofType('state', record => !record.turn && at(record, 'aaaaaaaa') !== undefined), await prompt('aaaaaaaa', 'hello'));
  const before = at(greeted, 'aaaaaaaa');
  const names = ['kid', 'lone', 'job-B', 'job-only', 'moved'], jobs = new Set(['job-B', 'job-only', 'moved']);
  await app.until(ofType('state', record => !record.turn && 'children' in record && record.children?.length === 4), await prompt('bbbbbbbb', 'start work'));
  const started = await app.until(ofType('state', record => !record.turn && 'children' in record && names.every(name => record.children?.some(child => (child.name === name || name === 'moved' && child.kind === 'job' && child.topic === 'cccccccc') && child.started !== undefined))), await prompt('cccccccc', 'move work'));
  assert.ok('children' in started);
  const work = (name: string) => { const child = started.children?.find(row => row.name === name || name === 'moved' && row.kind === 'job' && row.topic === 'cccccccc'); assert.ok(child?.topic && child.started !== undefined); return { topic: child.topic, started: child.started }; };
  assert.ok(before !== undefined && work('kid').started > before);
  const shown = (record: Extract<RowFeedRecord, { type: 'state' }>, name: string) => at(record, work(name).topic);
  const matches = (name: string, value: number | undefined) => value !== undefined && (jobs.has(name) ? value === work(name).started : Math.abs(value - work(name).started) < 1000);
  assert.deepEqual(names.map(name => [name, matches(name, shown(started, name))]), names.map(name => [name, true]),
    'each topic shows the start of its work: alone, after its last message, and a moved bash from its own start ' + JSON.stringify(names.map(name => [name, work(name).started, shown(started, name)])));
  const filed = ['kid', 'job-B', 'moved'], kept = new Map(filed.map(name => [name, shown(started, name)]));
  const urls = () => app.urls();
  assert.equal((await app.call('prompt', { text: '/restart', mode: 'prompt', attachments: [] })).status, 200);
  await pollUntil(() => urls().length === 2, 15000, 'the new koa incarnation');
  const page = await fresh({ base: urls()[1] ?? '' }, t);
  const ready = await page.until(ofType('state', record => record.life.type === 'ready'));
  assert.deepEqual(filed.map(name => [name, (shown(ready, name) ?? 0) >= (kept.get(name) ?? Infinity)]), filed.map(name => [name, true]), 'a restart, which ends the work, keeps each start time');
});
