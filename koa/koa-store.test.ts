import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import { createModels, fauxAssistantMessage, fauxProvider, fauxThinking, fauxToolCall, type FauxResponseStep, type Message } from '@earendil-works/pi-ai';
import { createRegistry, defineExtension, defineTool, Harness, type EntryDraft } from '@earendil-works/pi-durable';
import type { IndexChange, SessionFacts, Store } from './koa-contract.ts';
import { bashDraft, customDraft, inputEntry, listSessions, openStore, sessionEntry, sessionFile } from './koa-store.ts';
import { isRecord } from './text.ts';

const context = BACKGROUND_CONTEXT;
const facts: SessionFacts = { id: 'session-1', cwd: '/work', name: 'Given' };
const A = 'aaaaaaaa', B = 'bbbbbbbb', C = 'cccccccc';

function directory(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'koa-store-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
async function open(file: string, create?: SessionFacts): Promise<Store> {
  const store = await openStore(file, create);
  assert(!('type' in store), 'the session is in use');
  return store;
}
const dump = async (store: Store) => ({ items: await store.items(), ...await store.topics(), facts: store.facts(), ledger: (await store.ledger()).map(entry => entry.id), custom: (await store.custom()).map(entry => entry.id), imported: await store.importedAgents() });

function followed(store: Store) {
  const items = new Map<string, unknown>(), topics = new Map<string, unknown>(), changes: IndexChange[] = [];
  store.follow(change => {
    changes.push(change);
    if (change.type === 'rebuilt') return;
    for (const row of change.items) items.set(`${row.entry}:${row.part}`, row);
    for (const row of change.topics) topics.set(row.id, row);
  });
  return { changes, async check() {
    const rows = await store.items();
    assert.deepEqual([...items.values()].sort((a, b) => key(a) - key(b)), rows);
    assert.deepEqual(new Map((await store.topics()).rows.map(row => [row.id, row])), topics);
  } };
}
const key = (row: unknown) => typeof row === 'object' && row && 'entry' in row && 'part' in row ? Number(row.entry) * 1000 + Number(row.part) : 0;

async function harness(store: Store, responses: FauxResponseStep[] = []) {
  const faux = fauxProvider(), models = createModels(), registry = createRegistry();
  faux.setResponses(responses); models.setProvider(faux.provider);
  const parameters = { type: 'object', properties: { topic: { type: 'string' }, message: { type: 'string' } }, required: ['topic', 'message'] };
  registry.install(defineExtension({ name: 'test', tools: [
    defineTool({ name: 'post_message', description: 'post', parameters, async execute(args, api) {
      const values = isRecord(args) ? args : {};
      if (values.topic === 'refused') return { output: [{ type: 'text', text: 'no topic' }], isError: true };
      await api.commit(tx => tx.appendEntry(api.conversationId, customDraft('koa.message', { type: 'post', call: api.callId, topic: String(values.topic), at: 5000 }, 5000)), context);
      return { output: [{ type: 'text', text: 'posted' }] };
    } }),
    defineTool({ name: 'work', description: 'work', parameters: { type: 'object', properties: {} }, async execute() { throw Error('failed work'); } }),
  ] }));
  const host = await Harness.open(store.storage, { models, registry }, context);
  const root = await host.root(context, { agent: { model: { provider: 'faux', modelId: 'faux-1' } } });
  return { host, root,
    add: (...drafts: EntryDraft[]) => root.commit(async tx => {
      const ids: number[] = [];
      for (const draft of drafts) ids.push((await tx.appendEntry(root.id, draft)).id);
      return ids;
    }, context),
    turn: async (text: string) => (await (await root.submit({ type: 'input', content: text }, context)).wait(context)).status,
    close: () => host.close(context) };
}

async function sameAsNewBuild(file: string, live: Awaited<ReturnType<typeof dump>>): Promise<void> {
  const database = new DatabaseSync(file);
  database.exec('UPDATE koa_index SET version = 0');
  database.close();
  const store = await open(file);
  assert.deepEqual(store.repair(), { reason: 'The index has another version', left: [] });
  assert.deepEqual(await dump(store), live);
  await (await harness(store)).close();
}

const user = (text: string, at: number, data?: JsonValue): EntryDraft => ({ kind: 'koa.user', ...(data !== undefined && { data }), model: [{ role: 'user', content: text, timestamp: at }] });
const assistant = (content: Parameters<typeof fauxAssistantMessage>[0], at: number, stopReason: 'stop' | 'toolUse' | 'aborted' | 'error' = 'stop', errorMessage?: string): EntryDraft =>
  ({ kind: 'pi.assistant', model: [fauxAssistantMessage(content, { stopReason, timestamp: at, ...(errorMessage && { errorMessage }) })] });
const result = (toolCallId: string, at: number, { isError = false, details }: { isError?: boolean; details?: JsonValue } = {}): EntryDraft => {
  const message: Message = { role: 'toolResult', toolCallId, toolName: 'tool', content: [{ type: 'text', text: 'done' }], isError, timestamp: at, ...(details !== undefined && { details }) };
  return { kind: 'pi.tool-result', data: { diagnostics: [] }, model: [message] };
};
const custom = (details: JsonValue, at: number, topic?: string): EntryDraft => ({ kind: 'koa.custom', data: { at, customType: 'ko-message', display: true, details, ...(topic && { topic }) }, model: [{ role: 'user', content: 'body', timestamp: at }] });
const topic = (id: string, change: JsonValue, at = 1): EntryDraft => customDraft('koa.topic', { topic: id, change }, at);
const post = (id: string, message: string, to = A) => fauxToolCall('post_message', { topic: to, message }, { id });

test('the rows of a session follow each commit and equal a new build', async t => {
  const file = join(directory(t), 'sessions', 'one.sqlite'), store = await open(file, facts), view = followed(store);
  const agent = await harness(store, [
    fauxAssistantMessage([post('p1', 'hello'), fauxToolCall('work', {}, { id: 'w1' })], { stopReason: 'toolUse' }), fauxAssistantMessage('done'),
    fauxAssistantMessage([post('p2', 'lost', 'refused')], { stopReason: 'toolUse' }), fauxAssistantMessage('done'),
  ]);
  await agent.add(topic(A, { type: 'made', claimed: 1 }), topic(B, { type: 'made' }), customDraft('koa.seen', { type: 'floor', at: 10 }, 10));
  assert.equal(await agent.turn('First line\nmore'), 'done');
  assert.equal(await agent.turn('again'), 'done');
  assert.deepEqual((await store.items()).filter(row => row.kind === 'post').map(({ call, topic, shown, failed, role }) => ({ call, topic, shown, failed, role })), [
    { call: 'p1', topic: A, shown: true, failed: false, role: 'post' }, { call: 'p2', topic: undefined, shown: false, failed: true, role: 'inert' },
  ]);
  assert.deepEqual((await store.items()).filter(row => row.kind === 'assistant').map(({ failed, role }) => ({ failed, role })), [
    { failed: true, role: 'work' }, { failed: false, role: 'terminal' }, { failed: true, role: 'work' }, { failed: false, role: 'terminal' },
  ]);
  const { first, messages, name } = store.facts();
  assert.deepEqual({ first, messages, name }, { first: 'First line', messages: 10, name: 'Given' });

  const changes = view.changes.length;
  await agent.add(customDraft('plugin-state', { a: 1 }, 20));
  assert.deepEqual(view.changes.slice(changes).map(change => change.type === 'rows' && [change.items, change.topics]), [[[], []]]);
  await agent.add(customDraft('koa.message', { type: 'post', call: 'p1', topic: B, at: 6000 }, 6000), topic(A, { type: 'name', name: 'Alpha', by: 'user' }), topic(A, { type: 'merge', into: B }),
    customDraft('koa.seen', { type: 'topics', times: [{ topic: B, at: 30 }] }, 30), customDraft('koa.session', { name: 'Renamed' }, 31), customDraft('om.note', { n: 1 }, 32),
    bashDraft({ role: 'bashExecution', command: 'ls', output: 'a', exitCode: 0, cancelled: false, truncated: false, timestamp: 33 }, { topic: B, sendId: 's1' }));
  const topics = (await store.topics()).rows;
  assert.deepEqual(topics.map(({ id, into, receiver, seen, aliases }) => ({ id, into, receiver, seen, aliases: aliases?.map(alias => alias.name) })), [
    { id: A, into: B, receiver: B, seen: undefined, aliases: ['given', 'alpha'] }, { id: B, into: undefined, receiver: undefined, seen: 30, aliases: undefined },
  ]);
  assert.equal(store.facts().name, 'Renamed');
  await view.check();
  const live = await dump(store);
  await agent.close();
  await sameAsNewBuild(file, live);
});

test('the rules of the rows', async t => {
  const store = await open(join(directory(t), 'rules.sqlite'), { id: 'rules', cwd: '/work' }), agent = await harness(store), view = followed(store);
  const report = { agent: { name: 'Child', session: 's9' }, body: 'All good', inbound: { form: 'report', relation: 'child' } };
  const message = { agent: { name: 'Peer' }, body: 'Please look\nnow', inbound: { form: 'message', relation: 'sibling' } };
  const job = { id: 'j1', name: 'build', log: '/log', service: false, command: 'make', startedAt: 1, place: { type: 'mac' } };
  const ids = await agent.add(
    user('  ', 100, { at: 100, id: 'i1', topic: A, sendId: 's1' }), user('again', 100),
    assistant([fauxThinking('hm'), fauxToolCall('spawn_agent', { name: 'Child', task: 'go' }, { id: 'c1' }), post('c2', 'x'), post('c3', 'y'), fauxToolCall('message_agent', { to: '@Peer', message: 'hi' }, { id: 'c4' })], 110, 'toolUse'),
    customDraft('koa.message', { type: 'post', call: 'c2', topic: A, at: 115, message: 'other' }, 115),
    result('c1', 120, { details: { outcome: { ok: true }, agent: { name: 'Child', session: 's9' } } }), result('c2', 300), result('c3', 125, { isError: true }), result('c4', 130, { details: { outcome: { ok: false, failure: 'gone', message: 'no' } } }),
    assistant('The end', 140), custom(report, 150), custom(message, 160), custom({ ...report, topic: B }, 170),
    custom({ kind: 'job', job: { ...job, end: { type: 'exit', code: 2 } }, tail: '' }, 180, B), custom({ note: 1 }, 190),
    assistant([fauxThinking('cut'), post('c5', 'never')], 200, 'aborted', 'aborted by the user'), assistant([], 210, 'error', 'overloaded'),
    customDraft('koa.annotations', { call: 'c2', annotations: [{}] }, 220), customDraft('koa.annotations', { call: 'c9', annotations: [{}] }, 220),
    customDraft('koa.message', { type: 'post', call: 'script', topic: B, at: 230, message: 'from a script' }, 230));
  const [first, , work] = ids;
  await agent.add(customDraft('koa.message', { type: 'entry', entry: ids[10], topic: B }, 240), customDraft('koa.message', { type: 'entry', entry: ids[9], topic: B }, 240));
  const base = { part: 0, shown: true, starts: false, movable: false, failed: false, aborted: false };
  assert.deepEqual(await store.items(), [
    { ...base, entry: first, kind: 'user', at: 100, role: 'input', shown: false, index: 0, topic: A, sendId: 's1' },
    { ...base, entry: ids[1], kind: 'user', at: 100, role: 'input', index: 1 },
    { ...base, entry: work, kind: 'assistant', at: 110, role: 'work', shown: false, failed: true, until: ids[7], start: 110, end: 130, sent: [{ name: 'Child', session: 's9', tool: 'spawn' }] },
    { ...base, entry: work, part: 3, kind: 'post', at: 115, role: 'post', call: 'c2', topic: A, text: ids[3], start: 110, end: 300 },
    { ...base, entry: work, part: 4, kind: 'post', at: 110, role: 'inert', call: 'c3', shown: false, failed: true, start: 110, end: 125 },
    { ...base, entry: ids[8], kind: 'assistant', at: 140, role: 'terminal', until: ids[8], start: 140, end: 140 },
    { ...base, entry: ids[9], kind: 'agent', at: 150, role: 'input', starts: true, peer: { name: 'Child', session: 's9' }, index: 0 },
    { ...base, entry: ids[10], kind: 'agent', at: 160, role: 'input', starts: true, movable: true, peer: { name: 'Peer' }, index: 0, topic: B },
    { ...base, entry: ids[11], kind: 'agent', at: 170, role: 'joins', peer: { name: 'Child', session: 's9' }, index: 0, topic: B },
    { ...base, entry: ids[12], kind: 'job', at: 180, role: 'joins', failed: true, topic: B },
    { ...base, entry: ids[13], kind: 'notice', at: 190, role: 'inert' },
    { ...base, entry: ids[14], kind: 'assistant', at: 200, role: 'terminal', shown: false, failed: true, aborted: true, until: ids[14], start: 200, end: 200 },
    { ...base, entry: ids[14], part: 2, kind: 'post', at: 200, role: 'inert', call: 'c5', shown: false, failed: true },
    { ...base, entry: ids[15], kind: 'assistant', at: 210, role: 'terminal', shown: false, failed: true, until: ids[15], error: 'overloaded' },
    { ...base, entry: ids[16], kind: 'annotations', at: 220, role: 'inert', shown: false, reply: { entry: work, part: 3 } },
    { ...base, entry: ids[18], kind: 'post', at: 230, role: 'post', call: 'script', topic: B, text: ids[18] },
  ]);
  await view.check();
  await agent.close();
});

test('topics fold as the topic entries of a session say', async t => {
  const store = await open(join(directory(t), 'topics.sqlite'), { id: 'topics', cwd: '/work' }), agent = await harness(store);
  await agent.add(topic(A, { type: 'made' }), topic(B, { type: 'made' }), topic(C, { type: 'made' }), user('hi', 1, { topic: A }), topic(A, { type: 'dropped' }), topic(C, { type: 'dropped' }),
    topic(A, { type: 'merge', into: C }), topic(C, { type: 'made' }), topic(A, { type: 'merge', into: B }), topic(A, { type: 'merge', into: C }), topic(B, { type: 'merge', into: C }), topic(A, { type: 'archive', archived: true }),
    customDraft('koa.job', { job: 'j1', topic: B }, 50), customDraft('koa.job', { job: 'j1', topic: C }, 60), topic(B, { type: 'name', name: 'bad\u0000name', by: 'user' }));
  assert.deepEqual((await store.topics()).rows.map(({ entry, ...row }) => row), [
    { id: A, archived: false, dropped: false, into: C }, { id: B, archived: false, dropped: false, into: C }, { id: C, archived: true, dropped: false, active: 50 },
  ]);
  await agent.close();
});

test('an entry with a fault does not stop the agent, and the repair ends with rebuilt', async t => {
  const file = join(directory(t), 'fault.sqlite'), store = await open(file, facts), agent = await harness(store), view = followed(store);
  await agent.add(user('one', 1));
  const [last] = await agent.add(user('two', 2)), other = new DatabaseSync(file);
  for (let entry = last + 1; entry < last + 50; entry++) other.prepare("INSERT INTO koa_item(entry, part, record) VALUES(?, 0, '{}')").run(entry);
  other.close();
  view.changes.length = 0;
  await Promise.all([agent.add(user('three', 3)), agent.add(user('four', 4))]);
  assert.equal((await store.items()).length, 4);
  assert.deepEqual(view.changes.map(change => change.type), ['rebuilt']);
  assert.match(store.repair()?.reason ?? '', /UNIQUE constraint/);
  assert.deepEqual(store.repair()?.left, []);

  const broken: EntryDraft = JSON.parse('{"kind":"pi.assistant","model":[{"role":"assistant","timestamp":5}]}');
  const [left] = await agent.add(broken);
  await agent.add(user('five', 6));
  assert.equal((await store.items()).length, 5);
  assert.deepEqual(store.repair()?.left, [left]);
  assert.deepEqual(view.changes.map(change => change.type).filter(type => type === 'rebuilt').length, 2);
  await agent.close();
});

test('a commit during a repair is in the index at rebuilt', async t => {
  const store = await open(join(directory(t), 'repair.sqlite'), facts), agent = await harness(store), view = followed(store), order: string[] = [];
  await agent.add(...Array.from({ length: 1200 }, (_, index) => user(`message ${index}`, index)));
  store.follow(change => order.push(change.type));
  await agent.add(JSON.parse('{"kind":"pi.assistant","model":[{"role":"assistant","timestamp":5}]}'));
  order.push('fault');
  await agent.add(user('during', 2000));
  order.push('commit');
  const items = await store.items();
  assert.deepEqual(order, ['fault', 'commit', 'rebuilt']);
  assert.deepEqual([items.length, items.at(-1)?.at, store.facts().messages], [1201, 2000, 1201]);
  assert.equal(view.changes.at(-1)?.type, 'rebuilt');
  await agent.close();
});

test('the session list reads the row of each file and leaves nothing beside it', async t => {
  const dir = directory(t), signal = new AbortController().signal;
  assert.throws(() => sessionFile(dir, 'root', '/work', '../x'), /not a file name/);
  assert.deepEqual(await listSessions(join(dir, 'none'), signal), []);
  const older = sessionFile(dir, 'root', '/work/a', 'one'), newer = sessionFile(dir, 'root', '/work/b', 'two'), sessions = join(dir, 'koa-durable', 'sessions');
  assert.equal(older, join(sessions, '--work-a--', 'one.sqlite'));
  for (const [file, id, at] of [[older, 'one', 5e12], [newer, 'two', 6e12]] as const) {
    const agent = await harness(await open(file, { id, cwd: '/work' }));
    await agent.add(user('hello\nthere', at));
    await agent.close();
  }
  writeFileSync(join(sessions, 'damaged.sqlite'), 'no database');
  const row = { cwd: '/work', first: 'hello', messages: 1 };
  assert.deepEqual(await listSessions(sessions, signal), [{ ...row, id: 'two', file: newer, at: 6e12 }, { ...row, id: 'one', file: older, at: 5e12 }]);
  assert.deepEqual(readdirSync(join(sessions, '--work-a--')).sort(), ['one.sqlite', 'one.sqlite.lock']);
});

test('one process at a time holds a session', async t => {
  const dir = directory(t), file = join(dir, 'lock.sqlite'), store = await open(file, facts), agent = await harness(store);
  assert.deepEqual(await openStore(file), { type: 'busy' });
  const script = `import { openStore } from ${JSON.stringify(import.meta.resolve('./koa-store.ts'))};
const store = await openStore(${JSON.stringify(file)});
console.log('type' in store ? store.type : 'open');
process.stdin.once('data', () => process.exit(7));`;
  const child = (stdin: 'pipe' | 'ignore') => spawn(process.execPath, ['--experimental-import-text', '--input-type=module', '-e', script], { stdio: [stdin, 'pipe', 'inherit'] });
  const said = async (process: ReturnType<typeof child>) => { for await (const line of process.stdout ?? []) return String(line).trim(); };
  assert.equal(await said(child('ignore')), 'busy');
  await agent.close();
  const holder = child('pipe'), ended = once(holder, 'exit');
  assert.equal(await said(holder), 'open');
  assert.deepEqual(await openStore(file), { type: 'busy' });
  holder.stdin?.write('x');
  await ended;
  await (await harness(await open(file))).close();
  await assert.rejects(async () => openStore(file, facts), /exists/);
  await assert.rejects(async () => openStore(join(dir, 'missing.sqlite')), /no session file/);
});

test('entries have the shape of pi', () => {
  const input = inputEntry({ type: 'user', id: 'r1', mode: 'prompt', text: '/plan', images: [], sendId: 'r1' }, 'expanded', 7);
  assert.deepEqual(input, { kind: 'koa.user', data: { at: 7, id: 'r1', sendId: 'r1', text: '/plan' } });
  const entry = (draft: EntryDraft) => sessionEntry(JSON.parse(JSON.stringify({ id: 3, conversationId: 1, ...draft })));
  const base = { id: '3', parentId: null, timestamp: '1970-01-01T00:00:00.007Z' };
  const model: Message = { role: 'user', content: 'expanded', timestamp: 7 };
  assert.deepEqual(entry({ ...input, model: [model] }), { ...base, type: 'message', message: model, input: { sendId: 'r1', text: '/plan' } });
  assert.deepEqual(entry(customDraft('koa.session', { name: 'N' }, 7)), { ...base, type: 'session_info', name: 'N' });
  assert.deepEqual(entry(customDraft('plugin', [1], 7)), { ...base, type: 'custom', customType: 'plugin', data: [1] });
  const summary = 'The conversation history before this point was compacted into the following summary:\n\n<summary>\nShort\n</summary>';
  assert.deepEqual(entry({ kind: 'pi.compaction', model: [{ ...model, content: summary }], data: { reason: 'manual' } }), { ...base, type: 'compaction', summary: 'Short', firstKeptEntryId: '3', tokensBefore: 0 });
  const branch = 'The following is a summary of a branch that this conversation came back from:\n\n<summary>\nTried</summary>';
  assert.deepEqual(entry({ kind: 'koa.custom', model: [{ ...model, content: branch }], data: { at: 7, customType: 'branch_summary', display: true } }), { ...base, type: 'branch_summary', fromId: 'root', summary: 'Tried' });
  const bash = { role: 'bashExecution' as const, command: 'x', output: '', exitCode: 2, cancelled: false, truncated: false, timestamp: 7 };
  const draft = bashDraft(bash, { sendId: 's' });
  assert.deepEqual(draft.model, [{ role: 'user', content: [{ type: 'text', text: 'Ran `x`\n(no output)\n\nCommand exited with code 2' }], timestamp: 7 }]);
  assert.deepEqual(entry(draft), { ...base, type: 'message', message: bash });
});
