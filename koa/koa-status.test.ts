import { test } from "node:test";
import assert from "node:assert/strict";
import { createPublisher, deriveRecords, agentPath, liveRecords } from "./koa-status.ts";
import type { Agent } from "./koa-agents.ts";
import type { BackgroundJob } from "./koa-jobs.ts";
import type { Reply } from "./runtime-exec.ts";
import { stubAgent, at } from "./koa-agent-fixture.ts";
import { applyTopics, noTopics, topicSnapshot, setWorkTopics, type Topics } from './koa-topics.ts';
import type { TopicRow } from './koa-contract.ts';
import { parseTopicId, type TopicId } from './records.ts';

const rows = new WeakMap<Topics, Map<string, TopicRow>>();
function edit(topics: Topics, id: TopicId, change: Partial<TopicRow>): void {
  const known = rows.get(topics) ?? new Map<string, TopicRow>();
  rows.set(topics, known);
  const row = { ...known.get(id) ?? { id, entry: known.size + 1, archived: false, dropped: false }, ...change };
  known.set(id, row);
  applyTopics(topics, { items: [], topics: [row], floors: [] });
}

test('only visible topics get sidebar records', () => {
  const topics = noTopics(), root = member(''), child = member('kid', root);
  const empty = parseTopicId('00000000'), held = parseTopicId('00000001'), parent = parseTopicId('00000002');
  assert.ok(empty && held && parent);
  for (const topic of [empty, held, parent]) edit(topics, topic, {});
  Object.assign(root.view, { topics, topicsState: () => topicSnapshot(topics, new Map([[held, 100]])) });
  Object.assign(root, { extension: { childTopic: () => parent } });
  const topicIds = () => deriveRecords(root, 20).records.filter(record => !record.id.includes('/a/')).map(record => record.id);
  setWorkTopics(topics, [parent]);
  assert.deepEqual(topicIds(), ['topic/00000001', 'topic/00000002']);
  child.stopping = true;
  setWorkTopics(topics, []);
  assert.deepEqual(topicIds(), ['topic/00000001']);
});

test('the total unread label counts only listed topics and caps their sum', () => {
  const topics = noTopics(), root = member('');
  const first = parseTopicId('00000000'), second = parseTopicId('00000001'), unlisted = parseTopicId('00000002');
  assert.ok(first && second && unlisted);
  for (const topic of [first, second, unlisted]) edit(topics, topic, {});
  const counts = new Map([[first, 6], [second, 5], [unlisted, 99]]);
  Object.assign(root.view, { topics, unreadCounts: () => counts, topicsState: () => topicSnapshot(topics, new Map([[first, 100], [second, 200]])) });
  assert.equal(liveRecords(root).totalLabel, '11');
  counts.set(first, 60); counts.set(second, 50);
  assert.deepEqual(deriveRecords(root, 20).records.map(record => record.label), ['50', '60']);
  assert.equal(liveRecords(root).totalLabel, '99+');
  assert.ok(deriveRecords(root, 20).records.every(record => !('labels' in record)));
  const theirs = new Map([[first, 2]]);
  Object.assign(root.view, { readers: ['__proto__'], unreadCounts: (reader?: string) => reader === undefined ? counts : theirs });
  const { records } = deriveRecords(root, 20), { labels } = liveRecords(root);
  assert.deepEqual([records.map(record => [record.label, Object.entries(record.labels ?? {})]), Object.entries(labels ?? {})], [[['50', [['__proto__', null]]], ['60', [['__proto__', '2']]]], [['__proto__', '2']]]);
  // The root's labels are not in the listing of the pane, so they count here.
  assert.deepEqual([deriveRecords(root, 20, 345).records.length, deriveRecords(root, 20, 346).records.length], [1, 2]);
  counts.delete(first); counts.delete(second);
  assert.equal(liveRecords(root).totalLabel, undefined);
});

test('topic records are offered, retain unread labels and have stable child addresses', () => {
  const topics = noTopics(), first = parseTopicId('11111111-1111-4111-8111-111111111111'), second = parseTopicId('22222222-2222-4222-8222-222222222222');
  assert.ok(first && second);
  for (const topic of [first, second]) edit(topics, topic, {});
  const root = member(''), child = member('kid', root);
  Object.assign(root.view, { topics, unreadCounts: () => new Map([[first, 100], [second, 3]]), topicsState: () => topicSnapshot(topics, new Map([[first, 100], [second, 100]])) });
  Object.assign(root, { extension: { childTopic: () => first } });
  Object.assign(child, { id: '00000000-0000-4000-8000-000000000001' });
  const records = deriveRecords(root, 200).records;
  const prefix = 'topic/uERERERERQRGBEREREREREQ';
  assert.deepEqual(records.filter(record => !record.id.includes('/a/')).map(record => [record.id, record.state, record.colour, record.label, record.selectable]), [[prefix, 'idle', 0, '99+', true], ['topic/uIiIiIiIiQiKCIiIiIiIiIg', 'idle', 1, '3', true]]);
  assert.equal(agentPath(child), `${prefix}/a/AAAAAAAAQACAAAAAAAAAAQ`);
  assert.ok(records.some(record => record.id === agentPath(child)));
  const grandchild = member('grandchild', child);
  Object.assign(grandchild, { id: '00000000000040008000000000000001' });
  job(grandchild, 'j1234567');
  const native = deriveRecords(root, 200).records;
  assert.equal(native.find(record => record.id === agentPath(child))?.selectable, true);
  const jobRecord = native.find(record => record.id.endsWith('/j/j1234567'));
  assert.equal(jobRecord?.selectable, true);
  Object.assign(root.host, { browser: true });
  assert.deepEqual(deriveRecords(root, 200).records, native.map(({ selectable, ...record }) => record));
  Object.assign(root.host, { browser: false });
  const longest = jobRecord?.id;
  assert.equal(longest, `${prefix}/a/AAAAAAAAQACAAAAAAAAAAQ/a/AAAAAAAAQACAAAAAAAAAAQ/j/j1234567`);
  assert.ok(longest.length <= 128); assert.equal(longest.split('/').length, 8); assert.ok(longest.split('/').every(segment => segment.length <= 32));
  assert.equal(deriveRecords(root, 2).records.length, 1, 'an oversized whole subtree is skipped before admitting a childless topic');
  assert.deepEqual(deriveRecords(root, 200, 0).records, []);
  const change = (next: Partial<TopicRow>) => edit(topics, first, next);
  change({ archived: true });
  assert.ok(agentPath(child).startsWith('z/a/')); assert.ok(agentPath(grandchild).startsWith(agentPath(child) + '/a/'));
  assert.ok(!deriveRecords(root, 200).records.some(record => record.id === prefix), 'an archived topic has no record');
  assert.equal(liveRecords(root).topics.has(first), false);
  change({ archived: false }); assert.ok(agentPath(child).startsWith(prefix + '/a/'));
  assert.ok(deriveRecords(root, 200).records.some(record => record.id === prefix), 'a restored topic has its old id');
  change({ into: second }); assert.ok(agentPath(child).startsWith('topic/uIiIiIiIiQiKCIiIiIiIiIg/a/'));
  assert.ok(!deriveRecords(root, 200).records.some(record => record.id === prefix));
  const unsupported = parseTopicId('c'.repeat(33)); assert.ok(unsupported);
  edit(topics, unsupported, {});
  Object.assign(root, { extension: { childTopic: () => unsupported } });
  assert.ok(agentPath(child).startsWith('z/a/'));
  assert.ok(!deriveRecords(root, 200).records.some(record => record.id.includes(unsupported)));
});

test('a topic of 32 characters that is no UUID has its id as the key', () => {
  const topics = noTopics(), root = member(''), long = parseTopicId('c'.repeat(31) + '-');
  assert.ok(long);
  edit(topics, long, {});
  Object.assign(root.view, { topics, topicsState: () => topicSnapshot(topics, new Map([[long, 100]])) });
  assert.deepEqual(deriveRecords(root, 20).records.map(record => record.id), [`topic/${long}`]);
});

test('a topic record has its name without control characters', () => {
  const topics = noTopics(), root = member(''), tabbed = parseTopicId('00000000'), blank = parseTopicId('00000001');
  assert.ok(tabbed && blank);
  edit(topics, tabbed, { name: 'fix\tx\ud83d\r' });
  edit(topics, blank, { name: '\t' });
  Object.assign(root.view, { topics, topicsState: () => topicSnapshot(topics, new Map([[tabbed, 200], [blank, 100]])) });
  assert.deepEqual(deriveRecords(root, 20).records.map(record => record.title), ['fix x\ufffd', 'New topic']);
});

test('topic records follow settled activity while child addresses stay fixed', () => {
  const topics = noTopics(), first = parseTopicId('11111111-1111-4111-8111-111111111111'), second = parseTopicId('22222222-2222-4222-8222-222222222222');
  assert.ok(first && second);
  for (const topic of [first, second]) edit(topics, topic, {});
  const root = member(''), child = member('kid', root);
  let firstAt = 10;
  Object.assign(root.view, { topics, topicsState: () => topicSnapshot(topics, new Map([[first, firstAt], [second, 20]])) });
  Object.assign(root, { extension: { childTopic: () => second } });
  job(root, 'unfiled');
  const records = deriveRecords(root, 200).records;
  const firstAddress = 'topic/uERERERERQRGBEREREREREQ', secondAddress = 'topic/uIiIiIiIiQiKCIiIiIiIiIg';
  assert.deepEqual(records.map(record => record.id), [secondAddress, agentPath(child), firstAddress, 'z/j/unfiled']);
  firstAt = 30;
  assert.deepEqual(deriveRecords(root, 200).records.map(record => record.id), [firstAddress, secondAddress, agentPath(child), 'z/j/unfiled']);
  edit(topics, first, { archived: true });
  assert.deepEqual(deriveRecords(root, 200).records.map(record => record.id), [secondAddress, agentPath(child), 'z/j/unfiled']);
});

test('more than64 topics keep their child subtree and obey the byte allowance', () => {
  const root = member(''), child = member('kid', root), topics = noTopics();
  const activity = new Map<TopicId, number>();
  for (let index = 0; index < 100; index++) {
    const topic = parseTopicId(index.toString(16).padStart(8, '0')); assert.ok(topic);
    edit(topics, topic, {});
    activity.set(topic, 100);
  }
  Object.assign(root.view, { topics, topicsState: () => topicSnapshot(topics, activity) });
  Object.assign(root, { extension: { childTopic: () => parseTopicId('00000000') } }); job(child, 'j1234567');
  const records = deriveRecords(root, 1000).records;
  assert.equal(records.length, 102); closedTree(records.map(record => record.id));
  const reserved = Buffer.byteLength(JSON.stringify(records.map(record => ({ ...record, started: '18446744073709551615' })))) - 2 * records.length;
  assert.equal(deriveRecords(root, 1000, reserved - 1).records.length, 102);
  assert.equal(deriveRecords(root, 1000, reserved - 2).records.length, 101);
  const limited = deriveRecords(root, 2).records;
  assert.equal(limited.length, 2); assert.ok(limited.every(record => record.id !== agentPath(child))); closedTree(limited.map(record => record.id));
});

test("a failed parent publication never publishes a job alone and a lost response is retried", async () => {
  const revisions: string[][] = [];
  let jobs = false;
  let posts = 0, serial = 0;
  let committed = "";
  const serials: number[] = [];
  const logs: string[] = [];
  const publisher = createPublisher({
    env: process.env, cwd: process.cwd(),
    active: true, pane: "pane_1",
    derive: () => ({ type: "replace_subtrees", roots: ["agents", "jobs"], records: [
      { id: "agents/a", state: "working" },
      ...(jobs ? [{ id: "agents/a/jobs/b", state: "working" as const }] : []),
    ] }),
    log: message => logs.push(message),
    retry: async () => { jobs = true; publisher.changed(); },
    transport: async (method, path, body): Promise<Reply> => {
      if (path === "/version") return { status: 200, body: JSON.stringify({ status_record_limit: 64, status_record_byte_limit: 262144 }) };
      if (method === "GET") return { status: 200, body: JSON.stringify({ status: { program_status: { records: [] } } }) };
      assert.equal(body?.type, "replace_subtrees");
      const ids = body?.records.map(record => record.id) ?? [];
      for (const id of ids) if (id.includes("/jobs/")) assert.ok(ids.includes(id.slice(0, id.indexOf("/jobs/"))));
      posts++;
      if (posts === 1) return { error: "parent write failed" };
      revisions.push(ids);
      const canonical = JSON.stringify(body);
      if (canonical !== committed) { committed = canonical; serial++; }
      serials.push(serial);
      if (posts === 2) return { error: "response lost after apply" };
      return { status: 200, body: "{}" };
    },
  });
  publisher.changed();
  assert.equal(await publisher.drain(), true);
  assert.ok(revisions.length >= 2);
  assert.ok(revisions.every(ids => ids.includes("agents/a")));
  assert.deepEqual(serials, [1, 1]);
  assert.ok(logs.some(message => message.includes("response lost")));
});

test("a lost response cannot suppress a return to the acknowledged empty tree", async () => {
  let live = false;
  let committed: string[] = [];
  const sent: string[][] = [];
  const applied = Promise.withResolvers<void>(), lost = Promise.withResolvers<void>();
  const publisher = createPublisher({ env: process.env, cwd: process.cwd(), active: true, pane: "pane_1", log: () => {}, derive: () => ({ type: "replace_subtrees", roots: ["agents", "jobs"], records: live ? [{ id: "agents/a", state: "working" }] : [] }), transport: async (method, path, body) => {
    if (path === "/version") return { status: 200, body: JSON.stringify({ status_record_limit: 64, status_record_byte_limit: 262144 }) };
    if (method === "GET") return { status: 200, body: "{}" };
    committed = body?.records.map(record => record.id) ?? [];
    sent.push(committed);
    if (committed.length) { applied.resolve(); await lost.promise; return { error: "response lost after commit" }; }
    return { status: 200, body: "{}" };
  } });
  publisher.changed(); assert.equal(await publisher.drain(), true);
  live = true; publisher.changed(); await applied.promise;
  live = false; publisher.changed(); lost.resolve();
  assert.equal(await publisher.drain(), true);
  assert.deepEqual(committed, []);
  assert.deepEqual(sent, [[], ["agents/a"], []]);
});

test("changes coalesce while a request is gated and supersede its failed retry", async () => {
  let name = "a";
  const sent: string[] = [];
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const publisher = createPublisher({ env: process.env, cwd: process.cwd(), active: true, pane: "pane_1", log: () => {}, derive: () => ({ type: "replace_subtrees", roots: ["agents", "jobs"], records: [{ id: `jobs/${name}`, state: "working" }] }), transport: async (method, path, body) => {
    if (path === "/version") return { status: 200, body: JSON.stringify({ status_record_limit: 64, status_record_byte_limit: 262144 }) };
    if (method === "GET") return { status: 200, body: "{}" };
    const id = body?.records.at(0)?.id;
    assert.ok(id); sent.push(id);
    if (sent.length === 1) { entered.resolve(); await release.promise; return { error: "lost" }; }
    return { status: 200, body: "{}" };
  } });
  publisher.changed(); await entered.promise;
  name = "b"; publisher.changed(); name = "c"; publisher.changed();
  release.resolve();
  assert.equal(await publisher.drain(), true);
  assert.deepEqual(sent, ["jobs/a", "jobs/c"]);
});

test("capacity refusal refreshes preserved records and inactive mode makes no calls", async () => {
  const budgets: number[] = [];
  let outside = 1, posts = 0, calls = 0;
  let live = false;
  const publisher = createPublisher({ env: process.env, cwd: process.cwd(), active: true, pane: "pane_1", retry: async () => {}, log: () => {}, derive: budget => { budgets.push(budget); return { type: "replace_subtrees", roots: ["agents", "jobs"], records: live ? [{ id: "jobs/a", state: "working" }] : [] }; }, transport: async (method, path) => {
    calls++;
    if (path === "/version") return { status: 200, body: JSON.stringify({ status_record_limit: 4, status_record_byte_limit: 262144 }) };
    if (method === "GET") return { status: 200, body: JSON.stringify({ status: { program_status: { records: Array.from({ length: outside }, (_, id) => ({ id: `outside/${id}` })) } } }) };
    posts++;
    if (posts === 1) { outside++; return { status: 409, body: "capacity" }; }
    return { status: 200, body: "{}" };
  } });
  publisher.changed(); assert.equal(await publisher.drain(), true);
  const before = calls;
  publisher.changed(); assert.equal(await publisher.drain(), true);
  assert.equal(calls, before, "an unchanged projection makes no requests");
  outside = 0; live = true; publisher.changed(); assert.equal(await publisher.drain(), true);
  assert.deepEqual(budgets.slice(0, 2), [2, 1]);
  assert.equal(budgets.at(-1), 3, "a changed projection refreshes the preserved capacity");
  const reconciled = calls;
  publisher.changed(true); assert.equal(await publisher.drain(), true);
  assert.equal(calls, reconciled + 2, "forced reconciliation reads and posts an equal body");
  const inactive = createPublisher({ env: process.env, cwd: process.cwd(), active: false, pane: "", derive: () => { throw Error("inactive derivation"); }, transport: async () => { throw Error("inactive request"); } });
  inactive.changed(); assert.equal(await inactive.drain(), true); inactive.close();
});

function member(name: string, parent?: Agent): Agent {
  const agent = stubAgent({ name, parent, children: [], stopping: false, view: { life: { type: "ready" }, state: { dialogs: [] }, root: { value: "done", message: name } }, host: { browser: false, jobs: { selectable: true, jobs: new Map<string, BackgroundJob>() } } });
  parent?.children.push(agent);
  return agent;
}

function job(agent: Agent, id: string, at?: number): void {
  Reflect.apply(Map.prototype.set, agent.host.jobs.jobs, [id, Object.assign(Object.create(null), { id, name: id, command: id, service: false, origin: 'async_bash', ...(at === undefined ? {} : { endedAt: at, end: { type: 'exit', code: 0 } }) })]);
}

function closedTree(ids: string[]): void {
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(!ids.includes(""));
  for (const id of ids) {
    const end = Math.max(id.lastIndexOf('/a/'), id.lastIndexOf('/j/'));
    if (end >= 0) { const parent = id.slice(0, end); if (parent !== 'z') assert.ok(ids.includes(parent), id); }
  }
}


test("child records omit a message equal to their cleaned title", () => {
  const root = member(""), child = member("  build  ", root);
  child.view.root.message = "build";
  job(child, "build");
  const records = deriveRecords(root, 20).records;
  assert.deepEqual(records.map(record => [record.title, record.msg]), [["build", undefined], ["build", undefined]]);
  child.view.root.message = "Reading the plan";
  assert.equal(deriveRecords(root, 20).records.find(record => record.id === agentPath(child))?.msg, "Reading the plan");
});

test("stop marking excludes a whole subtree before teardown and late job endings cannot restore it", () => {
  const root = member(""), child = member("a", root), grandchild = member("b", child);
  job(grandchild, "build");
  const revisions = [deriveRecords(root, 20)];
  child.stopping = true;
  revisions.push(deriveRecords(root, 20));
  job(grandchild, "build", 3);
  revisions.push(deriveRecords(root, 20));
  assert.ok(at(revisions, 0).records.some(record => record.id.endsWith("/j/build")));
  for (const body of revisions.slice(1)) assert.deepEqual(body.records, []);
  for (const body of revisions) closedTree(body.records.map(record => record.id));
});

test("report state does not remove a live member and the next turn changes the same record", () => {
  const root = member(""), child = member("a", root);
  job(child, "build");
  const id = agentPath(child);
  const revisions = [deriveRecords(root, 20)];
  child.view.root.value = "working";
  revisions.push(deriveRecords(root, 20));
  child.view.root.value = "done";
  revisions.push(deriveRecords(root, 20));
  assert.deepEqual(revisions.map(body => body.records.find(record => record.id === id)?.state), ["done", "working", "done"]);
  for (const body of revisions) closedTree(body.records.map(record => record.id));
});

test("publication exhaustion is bounded and the next change recovers", async () => {
  for (const failure of [{ error: "offline" }, { status: 404, body: "pane not found" }]) {
    let fail = true;
    let attempts = 0;
    const publisher = createPublisher({ env: process.env, cwd: process.cwd(), active: true, pane: "pane_1", derive: () => ({ type: "replace_subtrees", roots: ["agents", "jobs"], records: [] }), log: () => {}, retry: async () => {}, transport: async () => {
      attempts++;
      return fail ? failure : { status: 200, body: JSON.stringify({ status_record_limit: 64, status_record_byte_limit: 262144, status: { program_status: { records: [] } } }) };
    } });
    publisher.changed();
    assert.equal(await publisher.drain(), false);
    assert.equal(attempts, 3);
    fail = false;
    publisher.changed();
    assert.equal(await publisher.drain(), true);
    publisher.close();
    publisher.changed();
    assert.equal(await publisher.drain(), true);
  }
});
