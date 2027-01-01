import type { TestContext } from "node:test";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { sse, ofType, pollUntil } from "./koa-agent-fixture.ts";
import { buildId } from './koa-build-fixture.ts';
import { bytesUrl, upload, eventsUrl, rpc, rpcUrl, serveChild } from "./koa-program-fixture.ts";
import type { RowFeedRecord, RowRecord, RowScope, RowsPage, RowsTop, WireItem, Work } from './koa-records.ts';
import { expect, next, sequence, type Scenarios, type Scenario } from "./testdata/scenario.ts";

import { singleTopicScenario, singleTopicTypedFixture, fixtureTopic } from './testdata/single-topic.ts';
import { stateIdle } from './testdata/scenario-parts.ts';
import { createRowHarness, type FixtureRecord } from './testdata/row-harness.ts';
import { trailingRows, trailingTopic, trailingOther } from './testdata/trailing.ts';

type VectorStep = { record: RowRecord } | { page: { request: { scope: RowScope; before: number }; answer: RowsPage } } | { top: RowsTop };

test('item fixtures produce the published row protocol vectors', async () => {
  const A = trailingTopic, B = trailingOther;
  const expected: { name: string; steps: VectorStep[] }[] = JSON.parse(await readFile(new URL('./testdata/rows-vectors.json', import.meta.url), 'utf8'));
  const state = { ...stateIdle('/tmp/rows-vectors'), topics: [{ id: A, archived: false, colour: 0 }, { id: B, archived: false, colour: 1 }], first: A } satisfies FixtureRecord;
  const [user, work, post, tail] = trailingRows('work');
  assert.equal(post.kind, 'assistant'); assert.equal(user.kind, 'user');
  const scope = { type: 'topic', topic: A } as const, epoch = 'rows-vectors';
  const snapshot = (items: WireItem[], more = false): FixtureRecord => ({ type: 'reset', epoch, items, more });
  const item = (item: WireItem): FixtureRecord => ({ type: 'item', item });
  const summary = { failed: false, aborted: false, span: { start: 1000, end: 2000 } };
  const sealed: Work = { kind: 'work', role: 'work', seq: 1, through: 1, id: 1, revision: 1, final: true, at: 1000, summary };
  const report: Work = { ...sealed, role: 'report', topic: A, summary };
  const onlyA = { ...state, topics: state.topics.filter(topic => topic.id === A) };
  const latest = { ...post, seq: 3, at: post.at + 1 };
  const annotation: WireItem = { kind: 'annotations', seq: 4, revision: 1, at: 4000, final: true, reply: { seq: 3, block: 0 },
    annotations: [{ type: 'question', kind: 'open', range: [0, 3] }] };
  const other = { ...user, seq: 5, revision: 1, at: 5000, text: 'Other topic', topic: B };
  const hidden = { ...user, seq: 2, at: 1700, topic: B }, nextUser = { ...user, seq: 4, at: 4000 };
  const laterWork: Work = { ...report, seq: 3, through: 3, at: 2100, summary: { ...summary, span: { start: 2000, end: 2600 } } };
  const stretch = (seq: number): WireItem => ({ kind: 'work', id: 900, through: seq, role: 'work', summary: { failed: false, aborted: false, span: { start: seq + 10, end: seq + 10 } }, seq, at: seq + 10, revision: 1, final: true });
  const current = { ...user, seq: 2, topic: B }, old = [{ ...user, seq: 0 }, stretch(1), current], appended = stretch(3);
  const compaction: WireItem = { kind: 'unshown', seq: 2, revision: 1, final: true, at: 1600 };
  const actual: typeof expected = [];
  function vector(name: string) {
    const harness = createRowHarness(), steps: VectorStep[] = [];
    actual.push({ name, steps });
    return {
      send(record: FixtureRecord, threads?: WireItem[], only?: RowRecord['type']) {
        for (const value of harness.apply(record, threads)) if (!only || value.type === only) steps.push({ record: value });
      },
      page(before: number, from: number, items: WireItem[]) {
        const request = { scope, before }, answer = harness.rows({ type: 'page', ...request }, { epoch, from, more: false, items });
        assert.equal(answer.type, 'page'); steps.push({ page: { request, answer } });
      },
      top(items: WireItem[]) {
        const top = harness.rows({ type: 'top', scope }, { epoch, from: 0, more: false, items });
        assert.equal(top.type, 'top'); steps.push({ top });
      },
    };
  }
  function add(name: string, ...records: FixtureRecord[]) {
    const out = vector(name);
    for (const record of [state, ...records]) out.send(record);
  }
  add('streamed post', snapshot([user, { ...post, final: false, blocks: [{ type: 'text', text: 'Ready' }] }]),
    { type: 'patch', seq: post.seq, baseRevision: 0, revision: 1, blocks: [{ index: 0, suffix: ' now.' }], final: false, stop: '', error: '' });
  add('run seals', { ...state, turn: { from: 0, since: 1000, topics: [A] } }, snapshot([user, work]), item(sealed), item(post));
  add('adjacent runs merge', snapshot([user, report, post]), item(tail));
  add('tail-only split', snapshot([user, report, post, tail]));
  add('a compaction inside a turn keeps one run', { ...state, turn: { from: 0, since: 1000, topics: [A] } }, snapshot([user, work]), item(compaction), item({ ...work, seq: 3 }), state);
  const moved = vector('retopic into a new list with history');
  for (const record of [onlyA, snapshot([report, post], true), state, item({ kind: 'retopic', seq: 3, at: 4000, final: true, revision: 1, topic: B, ranges: [[2, 2]] }),
    { ...onlyA, merged: [[B, A]] } satisfies FixtureRecord]) moved.send(record);
  const paging = vector('history restates a run');
  paging.send(state); paging.send(snapshot([report, post, tail], true), [user, post]); paging.page(4, 0, [user, report, post, tail]);
  const boundaries = vector('history elapsed across a hidden input');
  boundaries.send(state); boundaries.send(snapshot([nextUser], true), [hidden]); boundaries.page(4, 1, [report, hidden, laterWork, nextUser]);
  const pending = vector('pending read removes the older unread post'), inbox = [user, post, latest, annotation, other];
  pending.send(state); pending.send(snapshot([other], true), inbox);
  pending.send({ type: 'unread', epoch, topics: [{ topic: A, at: 0, count: 2, first: 2, newest: latest.at }] }, inbox);
  add('waiting prompt', snapshot([user]), { ...state, queue: { steering: [{ id: 'later', text: 'Later', topic: A, attachments: [] }], followUp: [] } });
  const people = [{ login: 'olga', name: 'Olga Öst', owner: true }, { login: 'ana', name: 'Ana Lind', owner: false }];
  assert.equal(user.kind, 'user');
  add('two people write', snapshot([{ ...user, person: people[1] }]),
    { ...state, people, queue: { steering: [{ id: 'later', text: 'Later', topic: A, attachments: [], person: people[1] }], followUp: [] } });
  const leading = vector('top extends the run in a scope with no cut');
  leading.send({ ...state, first: B }, undefined, 'reset'); leading.send(snapshot([current], true));
  leading.page(3, 0, old); leading.send(item(appended), undefined, 'rows'); leading.top([...old, appended]);
  assert.deepEqual(JSON.parse(JSON.stringify(actual)), expected.map(({ name, steps }) => ({ name, steps })));
});

test('a buffered retopic moves an item that lands at the same revision', () => {
  const harness = createRowHarness();
  const [user] = trailingRows('only');
  assert.equal(user.kind, 'user');
  const move: WireItem = { kind: 'retopic', seq: 4, revision: 1, at: 4, final: true, topic: trailingOther, ranges: [[user.seq, user.seq]] };
  harness.apply({ type: 'reset', epoch: 'history', items: [{ ...user, seq: 3 }], more: true });
  harness.apply({ type: 'item', item: move });
  harness.history({ epoch: 'history', from: 0, more: false, items: [user] });
  assert.equal(harness.store.items.get(user.seq), user);
  harness.accept(move, true);
  assert.deepEqual(harness.store.items.get(user.seq), { ...user, topic: trailingOther });
});

test('single-topic adapter scopes a reset before its first root state', () => {
  const scenario: Scenario = {open:[{type:'reset',epoch:'e',more:false,items:[{kind:'user',seq:0,revision:0,at:1,final:true,text:'First',images:[],attachments:[]}]},stateIdle('/tmp')],steps:[],files:{}};
  const reset=singleTopicScenario(scenario).open[0];assert.ok(reset.type==='reset');
  assert.deepEqual(reset.items[0].kind==='user'&&reset.items[0].topic,fixtureTopic);
  const fixture = singleTopicTypedFixture([stateIdle('/tmp')]);
  assert.deepEqual(fixture.response({ steering: [{ id: 'q1', text: 'Restored draft', attachments: [] }], followUp: [] }), { steering: [{ id: 'q1', text: 'Restored draft', attachments: [], topic: fixtureTopic }], followUp: [] });
});
const replay = fileURLToPath(new URL("./testdata/replay.ts", import.meta.url));

async function start(t: TestContext, name: string, module = 'selftest') {
  const dir = await mkdtemp(join(tmpdir(), "koa-replay-test-"));
  let shutdown: (() => unknown) | undefined;
  t.after(async () => { try { await shutdown?.(); } finally { await rm(dir, { recursive: true, force: true, maxRetries: 3 }); } });
  const scope = { after(hook: () => unknown) { shutdown = hook; } };
  const { base } = await serveChild(scope, dir, ["--experimental-import-text", replay, "--ko-browser", module, name, dir], { env: { HOME: dir, OPEN_LOG: join(dir, "urls") }, label: "replay" });
  const json = async (path: string, body?: object) => {
    const isCall = body !== undefined && !path.includes('/');
    const response = isCall ? await rpc(base, 'koa-api/' + path, body)
      : await fetch(base + path, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const events = async (view?: string) => {
    const controller = new AbortController();
    t.after(() => controller.abort());
    const response = await fetch(eventsUrl(base, view), { signal: controller.signal });
    assert.equal(response.status, 200);
    assert.ok(response.body);
    return { ...sse(Readable.from(response.body)), abort: () => controller.abort() };
  };
  const feed = async () => {
    const controller = new AbortController();
    t.after(() => controller.abort());
    const response = await fetch(rpcUrl(base, 'koa-events/feed', [null, null]), { signal: controller.signal });
    assert.equal(response.status, 200); assert.ok(response.body);
    return sse<RowFeedRecord>(Readable.from(response.body));
  };
  return { base, json, events, feed, status: () => json("replay/status"), dir };
}

test('row replay serves the boot window and projects an older fixture window', async t => {
  const app = await start(t, 'testKoaWebviewOlderHistoryKeepsTheReaderAnchor', 'scroll-follow');
  const events = await app.events();
  await events.until(ofType('state'));
  assert.deepEqual(events.state.records.map(record => record.type), ['hello', 'state']);
  const controller = new AbortController(); t.after(() => controller.abort());
  const response = await fetch(rpcUrl(app.base, 'koa-events/feed', [null, null]), { signal: controller.signal });
  assert.equal(response.status, 200); assert.ok(response.body);
  const feed = sse<RowFeedRecord>(Readable.from(response.body));
  const reset = await feed.until((record): record is Extract<RowFeedRecord, { type: 'reset' }> => record.type === 'reset');
  const list = reset.lists.find(list => list.scope.type === 'topic' && list.scope.topic === fixtureTopic);
  assert.equal(list?.from, 10); assert.equal(list.more, true);
  const page = await app.json('rows', { sessionId: 's1', type: 'page', scope: list.scope, before: list.from });
  assert.equal(page.status, 200);
  const answer: RowsPage = page.body;
  assert.deepEqual([answer.epoch, answer.before, answer.from, answer.more, answer.change.rows.map(row => row.seq)], ['e1', 10, 0, false, [8, 9]]);
  assert.deepEqual((await app.status()).body, { step: 1, total: 1, mismatches: 0, pending: [] });
});

test('topic side channels validate their scope without consuming replay steps', async t => {
  const app = await start(t, 'hold'), feed = await app.events();
  await feed.until(ofType('state'));
  const seen = { sessionId: 's1', topics: [{ topic: fixtureTopic, at: 3 }] };
  assert.equal((await app.json('seen', seen)).status, 200);
  assert.equal((await app.json('seen', { ...seen, sessionId: 'stale' })).status, 500);
  assert.equal((await app.json('seen', { ...seen, topics: [{ topic: fixtureTopic, at: -1 }] })).status, 500);
  const reconnect = await app.events(), root = await reconnect.until(ofType('state'));
  assert.equal(Object.hasOwn(root.view, 'selection'), false);
  assert.deepEqual((await app.status()).body, { step: 0, total: 2, mismatches: 0, pending: [] });
});

test('the replay keeps drafts as koa does and refuses what koa refuses', async t => {
  const app = await start(t, 'queue'), feed = await app.feed();
  await feed.until(record => record.type === 'state');
  const draft = { text: 'Later', selection: { anchor: 5, head: 5 }, attachments: [] }, save = { sessionId: 's1', page: 'p1', revision: 1 };
  const saved = async (body: object) => (await app.json('draftsSave', body)).status, mismatches = async () => (await app.status()).body.mismatches;
  assert.deepEqual((await app.json('draftsSave', { ...save, sessionId: 'stale', drafts: {} })).body.data, { kind: 'stale' });
  assert.equal(await mismatches(), 0);
  for (const bad of [{ ...save, revision: -1, drafts: {} }, { ...save, drafts: { new: { draft: { text: 'Later' } } } }, { ...save, drafts: { agent: { draft } } }]) assert.equal(await saved(bad), 500);
  const prompt = { topic: fixtureTopic, sessionId: 's1', text: 'Later', mode: 'prompt', attachments: [] };
  assert.equal((await app.json('prompt', { ...prompt, draft: { key: 'agent', page: 'p1', revision: 1 } })).status, 500);
  const status = (await app.status()).body;
  assert.deepEqual([status.step, status.mismatches], [0, 4]);
  assert.match(status.last, /invalid draft of a prompt/);
  const stored = async () => (await app.json('drafts', { sessionId: 's1' })).body;
  assert.deepEqual(await stored(), { drafts: {}, missing: [] });
  assert.equal(await saved({ ...save, drafts: { [fixtureTopic]: { draft } } }), 200);
  assert.deepEqual(await stored(), { drafts: { [fixtureTopic]: { ...draft, page: 'p1', revision: 1 } }, missing: [] });
  assert.equal((await app.json('prompt', { ...prompt, draft: { key: fixtureTopic, page: 'p1', revision: 1 } })).status, 200);
  assert.deepEqual(await stored(), { drafts: {}, missing: [] });
});

test('replay consumes a named subscription in order and sends its updates only to that view', async t => {
  const app = await start(t, 'SubagentView', 'views'), root = await app.events();
  const initial = await root.until(ofType('state'));
  const reviewer = initial.agents.find(agent => agent.name === 'reviewer');
  assert.ok(reviewer?.target.type === 'view');
  const unexpected = await fetch(eventsUrl(app.base, 'wrong'));
  assert.equal(unexpected.status, 200);
  assert.match(await unexpected.text(), /\nevent: fail\ndata: {"message":"expected events\(.+?\), got events\(wrong\)"}/);
  assert.equal((await app.status()).body.step, 0);
  const child = await app.events(reviewer.target.id);
  assert.equal((await child.until(ofType('state'))).view.id, reviewer.target.id);
  assert.equal((await app.json('replay/next', {})).status, 200);
  await child.until(ofType('state', record => !!record.turn));
  assert.equal((await app.status()).body.step, 2);
  assert.ok(root.state.records.filter(ofType('state')).every(record => record.view.id === initial.view.id && !record.turn));
});

test("a held reply waits for its release, then pushes its after records; a disconnect is no mismatch", async t => {
  const app = await start(t, "hold");
  const feed = await app.feed();
  await feed.until(record => record.type === 'state');
  const held = new AbortController();
  const pending = fetch(app.base + "@rpc/koa-api/sessionsList", { method: "POST", headers: { "Content-Type": "application/json", "X-App-Build": buildId() }, body: JSON.stringify([{ sessionId: "s1", scope: "all" }]), signal: held.signal });
  await pollUntil(async () => (await app.status()).body.pending.length === 1, 5000, "the held reply");
  assert.equal((await app.json("replay/release", { name: "other" })).status, 409);
  assert.deepEqual((await app.status()).body, { step: 1, total: 2, mismatches: 1, last: "no held reply named other", pending: ["rows"] });
  assert.equal(feed.state.records.some(record => record.type === 'rows'), false);
  held.abort();
  await assert.rejects(pending);
  assert.equal((await app.json("replay/release", { name: "rows" })).status, 200);
  await feed.until(record => record.type === 'rows' && record.changes.some(change => change.rows.some(row => 'item' in row && row.item === 1)));
  assert.deepEqual((await app.status()).body, { step: 1, total: 2, mismatches: 1, last: "no held reply named other", pending: [] });
  assert.equal((await app.json("abort", { target: "turn" })).status, 200);
  assert.equal((await app.status()).body.mismatches, 1);
});

test("a real upload goes through prompt, the queue and its take-back", async t => {
  const app = await start(t, "queue");
  const feed = await app.feed();
  await feed.until(record => record.type === 'state');
  const response = await upload(app.base, new File(['hello'], 'note.txt', { type: 'text/plain' }));
  assert.equal(response.status, 200);
  const created = await response.json();
  const detach = () => rpc(app.base, 'koa-api/detach', { id: created.id });
  const prompt = { topic: fixtureTopic, sessionId: "s1", text: "later", mode: "prompt", attachments: [created.id] };
  assert.equal((await app.json("prompt", prompt)).body.disposition, "queued");
  const queue = await feed.until((record): record is Extract<RowFeedRecord, { type: 'state' }> => record.type === 'state' && record.queue.steering.length === 1);
  assert.equal(queue.queue.steering[0]?.attachments[0]?.id, created.id);
  assert.equal(queue.queue.steering[0]?.attachments[0]?.path, created.path);
  assert.equal((await detach()).status, 500);
  assert.equal((await app.json("queueRemove", { topic: fixtureTopic, sessionId: "s1", id: "q1" })).status, 200);
  const back = await feed.until((record): record is Extract<RowFeedRecord, { type: 'rows' }> => record.type === 'rows'
    && record.changes.some(change => change.rows.some(row => row.kind === 'user' && row.item === 1)));
  const returned = back.changes.flatMap(change => change.rows).find(row => row.kind === 'user' && row.item === 1);
  assert.equal(returned?.kind === 'user' && returned.attachments[0]?.id, created.id);
  assert.equal((await app.json("prompt", prompt)).body.disposition, "started");
  assert.deepEqual((await app.status()).body, { step: 3, total: 3, mismatches: 0, pending: [] });
  assert.equal((await detach()).status, 500);
});

test("every scenario module builds its scenarios", async () => {
  const names = (await readdir(new URL("./testdata/scenarios/", import.meta.url))).filter(name => name.endsWith(".ts"));
  const keys = new Set<string>();
  for (const name of names) {
    const loaded: { scenarios: Scenarios } = await import(new URL(`./testdata/scenarios/${name}`, import.meta.url).href);
    for (const [method, build] of Object.entries(loaded.scenarios)) {
      const scenario = build("/tmp/koa-replay-dir");
      assert.ok(scenario.open.length, `${name} ${method}`);
      keys.add(method);
    }
  }
  const driver = await readFile(new URL('./visual/driver.ts', import.meta.url), 'utf8');
  const calls = [...driver.matchAll(/\bkoaWebview\("([^"]+)"|\bscrollPage\(\s*"[^"]+",\s*"([^"]+)"/g)];
  assert.equal(calls.length, 40);
  for (const match of calls) {
    const key = match[1] ?? match[2];
    assert.ok(keys.has(key), `No replay scenario for ${key}`);
  }
});

test('scenario sequences keep strict steps and give reset phases separate epochs', () => {
  const phase: Scenario = { open: [{ type: 'reset', epoch: 'same', items: [], more: false }], steps: [next([])], files: { 'a.txt': 'a' } };
  const combined = sequence([phase, phase]);
  assert.deepEqual(combined.open, [{ type: 'reset', epoch: '0:same', items: [], more: false }]);
  assert.deepEqual(combined.steps, [next([]), next([{ type: 'reset', epoch: '1:same', items: [], more: false }]), next([])]);
  assert.deepEqual(combined.files, { '0:a.txt': 'a', '1:a.txt': 'a' });
  assert.deepEqual(sequence([phase, { ...phase, files: { 'a.txt': 'b' } }]).files, { '0:a.txt': 'a', '1:a.txt': 'b' });
});

test('scenario sequences remap static and computed history replies without changing request predicates', () => {
  const matches = (value: unknown) => value === 'exact';
  const input = { body: 'exact', attachments: [] };
  const history = { epoch: 'same', from: 0, more: false, items: [] };
  const staticStep = expect({ on: { fn: 'rows', body: matches }, reply: { json: { window: history } } });
  const computedStep = expect({ on: { fn: 'rows', body: matches }, before: () => [{ type: 'reset', epoch: 'same', more: false, items: [] }], reply: { json: () => ({ window: history }) }, after: [{ type: 'reset', epoch: 'same', more: false, items: [] }] });
  const combined = sequence([{ open: [], steps: [staticStep], files: {} }, { open: [], steps: [computedStep], files: {} }]);
  const first = combined.steps[0], last = combined.steps[2];
  assert.ok(typeof first.on === 'object' && typeof last.on === 'object');
  assert.equal(first.on.body, matches);
  assert.equal(last.on.body, matches);
  assert.equal(last.on.body?.('wrong'), false);
  assert.ok('json' in first.reply && 'json' in last.reply);
  assert.deepEqual(first.reply.json, { window: { ...history, epoch: '0:same' } });
  assert.equal(typeof last.reply.json, 'function');
  if (typeof last.reply.json !== 'function') throw Error('Missing computed reply');
  assert.deepEqual(last.reply.json(input), { window: { ...history, epoch: '1:same' } });
  assert.equal(typeof last.before, 'function');
  if (typeof last.before !== 'function') throw Error('Missing computed records');
  assert.deepEqual(last.before(input), [{ type: 'reset', epoch: '1:same', more: false, items: [] }]);
  assert.deepEqual(last.after, [{ type: 'reset', epoch: '1:same', more: false, items: [] }]);
});

test("a step's file is served from the path in its block, and follows a patch", async t => {
  const app = await start(t, "file");
  await writeFile(join(app.dir, "a.txt"), "A");
  await writeFile(join(app.dir, "b.txt"), "B");
  const text = async (seq: number, index: number) => { const response = await fetch(bytesUrl(app.base, "stepFile", {}, seq, index)); return [response.status, await response.text()]; };
  assert.deepEqual(await text(0, 0), [200, "A"]);
  assert.equal((await app.json("replay/next", {})).status, 200);
  assert.deepEqual(await text(0, 0), [200, "B"]);
  assert.equal((await text(0, 1))[0], 500);
  assert.equal((await text(9, 0))[0], 500);
});

test("a next that arrives before the page's earlier request waits for it; a mismatch names itself in the status", async t => {
  const app = await start(t, "wait");
  const feed = await app.feed();
  await feed.until(record => record.type === 'state');
  const next = app.json("replay/next", {});
  assert.equal((await app.json("abort", { target: "turn" })).status, 200);
  assert.equal((await next).status, 200);
  await feed.until(record => record.type === 'rows' && record.through === 1);
  assert.equal((await app.json("abort", { target: "turn" })).status, 500);
  const status = (await app.status()).body;
  assert.equal(status.mismatches, 1);
  assert.match(status.last, /expected no request, got abort/);
});

test("a next that waits for a prompt with an upload pushes its records after the prompt's", async t => {
  const app = await start(t, "sequence");
  const feed = await app.feed();
  await feed.until(record => record.type === 'state');
  const response = await upload(app.base, new File(['hello'], 'note.txt', { type: 'text/plain' }));
  assert.equal(response.status, 200);
  const created = await response.json();
  const next = app.json("replay/next", {});
  assert.equal((await app.json("prompt", { topic: fixtureTopic, sessionId: "s1", text: "go", mode: "prompt", attachments: [created.id] })).status, 200);
  assert.equal((await next).status, 200);
  await feed.until(record => record.type === 'rows' && record.through === 12);
  assert.deepEqual(feed.state.records.flatMap(record => record.type === 'rows' ? [record.through] : []), [10, 11, 12]);
});
