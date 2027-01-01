import assert from 'node:assert/strict';
import { customDraft, messageDraft, sessionEntry } from './extension/entries.ts';
import { DraftsDoc } from './koa-drafts.ts';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import promises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { JsonValue } from '@earendil-works/chord/json';
import { fauxAssistantMessage, fauxThinking, fauxToolCall, type ImageContent, type Message, type TextContent } from '@earendil-works/pi-ai';
import { defineDoc, type EntryDraft, type JsonObject } from '@earendil-works/pi-durable';
import type { IndexChange, ItemRow, SessionFacts, Store } from './koa-contract.ts';
import { forkSession } from './koa-fork.ts';
import { bashDraft, buildSession, checkFile, copyFile, inputEntry, listSessions, openStore, sessionFile } from './koa-store.ts';
import { A, atPartial, B, C, D, context, directory, dump, facts, freeSpace, fullStep, harness, isFull, open, post, sameAsNewBuild, topic } from './koa-store-fixture.ts';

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

const user = (text: string, at: number, data?: JsonValue): EntryDraft => ({ kind: 'koa.user', ...(data !== undefined && { data }), model: [{ role: 'user', content: text, timestamp: at }] });
const assistant = (content: Parameters<typeof fauxAssistantMessage>[0], at: number, stopReason: 'stop' | 'toolUse' | 'aborted' | 'error' = 'stop', errorMessage?: string): EntryDraft =>
  ({ kind: 'pi.assistant', model: [fauxAssistantMessage(content, { stopReason, timestamp: at, ...(errorMessage && { errorMessage }) })] });
const result = (toolCallId: string, at: number, { isError = false, details }: { isError?: boolean; details?: JsonValue } = {}): EntryDraft => {
  const message: Message = { role: 'toolResult', toolCallId, toolName: 'tool', content: [{ type: 'text', text: 'done' }], isError, timestamp: at, ...(details !== undefined && { details }) };
  return { kind: 'pi.tool-result', data: { diagnostics: [] }, model: [message] };
};
const custom = (details: JsonValue, at: number, topic?: string): EntryDraft => ({ kind: 'koa.custom', data: { at, customType: 'ko-message', display: true, details, ...(topic && { topic }) }, model: [{ role: 'user', content: 'body', timestamp: at }] });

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
    assistant('The end', 140), custom(report, 150), custom(message, 160), custom({ ...message, topic: B }, 170),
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
    { ...base, entry: work, kind: 'assistant', at: 110, role: 'work', shown: false, failed: true, until: ids[7], start: 110, end: 130 },
    { ...base, entry: work, part: 3, kind: 'post', at: 115, role: 'post', call: 'c2', topic: A, text: ids[3], start: 110, end: 300 },
    { ...base, entry: work, part: 4, kind: 'post', at: 110, role: 'inert', call: 'c3', shown: false, failed: true, start: 110, end: 125 },
    { ...base, entry: ids[8], kind: 'assistant', at: 140, role: 'terminal', until: ids[8], start: 140, end: 140 },
    { ...base, entry: ids[9], kind: 'agent', at: 150, role: 'input', starts: true, index: 0 },
    { ...base, entry: ids[10], kind: 'agent', at: 160, role: 'input', starts: true, movable: true, input: true, index: 0, topic: B },
    { ...base, entry: ids[11], kind: 'agent', at: 170, role: 'joins', input: true, index: 0, topic: B },
    { ...base, entry: ids[12], kind: 'job', at: 180, role: 'joins', failed: true, topic: B },
    { ...base, entry: ids[13], kind: 'notice', at: 190, role: 'inert' },
    { ...base, entry: ids[14], kind: 'assistant', at: 200, role: 'terminal', shown: false, aborted: true, until: ids[14], start: 200, end: 200 },
    { ...base, entry: ids[14], part: 2, kind: 'post', at: 200, role: 'inert', call: 'c5', shown: false },
    { ...base, entry: ids[15], kind: 'assistant', at: 210, role: 'terminal', shown: false, failed: true, until: ids[15], error: 'overloaded' },
    { ...base, entry: ids[16], kind: 'annotations', at: 220, role: 'inert', shown: false, reply: { entry: work, part: 3 } },
    { ...base, entry: ids[18], kind: 'post', at: 230, role: 'post', call: 'script', topic: B, text: ids[18] },
  ]);
  await view.check();
  await agent.close();
});

test('an abort in a tool ends the turn, and a delivery after it starts one', async t => {
  const held = Promise.withResolvers<void>(), store = await open(join(directory(t), 'abort.sqlite'), { id: 'abort', cwd: '/work' }), view = followed(store);
  const agent = await harness(store, [fauxAssistantMessage([fauxToolCall('hold', {}, { id: 'h1' })], { stopReason: 'toolUse' })], async ({ abortSignal }) => {
    const stopped = Promise.withResolvers<void>();
    abortSignal?.addEventListener('abort', () => stopped.resolve());
    held.resolve();
    await stopped.promise;
  });
  const turn = agent.turn('go');
  await held.promise;
  await agent.root.abort(context);
  assert.equal(await turn, 'unanswered');
  const [aborted] = await agent.add({ kind: 'koa.aborted', data: { at: 700 } });
  await agent.add(custom({ agent: { name: 'Child' }, body: 'x', inbound: { form: 'report' } }, 800));
  const [, tool, end, report] = await store.items();
  assert.deepEqual([tool.role, tool.aborted, tool.failed, report.starts], ['work', false, true, true]);
  assert.deepEqual(end, { entry: aborted, part: 0, kind: 'assistant', at: 700, role: 'terminal', shown: false, starts: false, movable: false, failed: false, aborted: true, until: aborted });
  const messages = (await store.since(0)).flatMap(entry => entry.type === 'message' ? [entry.message] : []), stop = messages.at(-1), result = messages.at(-2);
  assert.deepEqual(result?.role === 'toolResult' && result.content, [{ type: 'text', text: 'Tool hold was aborted' }]);
  assert.deepEqual(stop?.role === 'assistant' && [stop.stopReason, stop.content, stop.timestamp], ['aborted', [], 700]);
  assert.equal(store.facts().messages, messages.length);
  assert.deepEqual(await store.custom(), []);
  await view.check();
  await agent.close();
});

test('a custom message of an extension makes a row only when it is displayed', async t => {
  const file = join(directory(t), 'custom.sqlite'), store = await open(file, { id: 'custom', cwd: '/work' }), agent = await harness(store), message = { customType: 'plugin', content: 'for the model' };
  const [hidden, shown] = await agent.add(messageDraft({ ...message, display: false }, 10), messageDraft({ ...message, display: true, details: { n: 1 } }, 20));
  assert.deepEqual((await store.items()).map(({ entry, kind }) => ({ entry, kind })), [{ entry: shown, kind: 'notice' }]);
  assert.deepEqual((await store.entries([hidden, shown])).map(entry => entry.type === 'custom_message' && [entry.customType, entry.content, entry.display, entry.details]),
    [['plugin', [{ type: 'text', text: 'for the model' }], false, undefined], ['plugin', [{ type: 'text', text: 'for the model' }], true, { n: 1 }]]);
  await agent.add(custom({ agent: { name: 'Child' }, body: 'x', inbound: { form: 'report' } }, 30));
  assert.deepEqual((await store.items()).map(row => row.starts), [false, true]);
  const [inferred] = await agent.add(messageDraft({ ...message, customType: 'pi-infer-questions', display: false }, 40), ...['ko-notice', 'kido-x', 'koa.topic-label', 'branch_summary'].map(customType => messageDraft({ ...message, customType, display: false }, 50)));
  assert.deepEqual((await store.custom()).map(entry => [entry.id, entry.type]), [hidden, shown, inferred].map(id => [String(id), 'custom_message']));
  assert.deepEqual(await store.ledger(), []);
  const live = await dump(store);
  await agent.close();
  await sameAsNewBuild(file, live);
});

test('the blocks of a custom message come back through a reopen', async t => {
  const file = join(directory(t), 'blocks.sqlite'), agent = await harness(await open(file, facts), [fauxAssistantMessage('seen')]), message = { customType: 'plugin', display: true };
  const content: (TextContent | ImageContent)[] = [{ type: 'text', text: 'look' }, { type: 'image', data: 'aGk=', mimeType: 'image/png' }];
  await agent.add(messageDraft({ ...message, content }, 10));
  const entry = inputEntry({ ...message, type: 'custom', id: 'i1', mode: 'prompt', content: 'look' }, 'look', 20);
  assert.equal((await (await agent.root.submit({ type: 'input', content, entry }, context)).wait(context)).status, 'done');
  await agent.close();
  const store = await open(file), next = await harness(store);
  assert.deepEqual((await store.custom()).map(entry => entry.type === 'custom_message' && entry.content), [content, content]);
  await next.close();
});

test('a queued input has the time when it was sent, and its place in the order of the entries', async t => {
  const file = join(directory(t), 'queued.sqlite'), store = await open(file, facts), report = { agent: { name: 'Child' }, body: 'x', inbound: { form: 'report' } };
  const queued: Promise<{ status: string }>[] = [];
  const agent = await harness(store, [fauxAssistantMessage([fauxToolCall('hold', {}, { id: 'h1' })], { stopReason: 'toolUse' }), ...['one', 'two', 'three'].map(text => fauxAssistantMessage(text))], async () => {
    for (const entry of [inputEntry({ type: 'user', id: 'u1', mode: 'followUp', text: 'later', images: [] }, 'later', 1000), inputEntry({ type: 'custom', id: 'c1', mode: 'followUp', customType: 'ko-message', content: 'later', display: true, details: report }, 'later', 500)])
      queued.push((await agent.root.submit({ type: 'input', content: 'later', whenBusy: 'followUp', entry }, context)).wait(context));
  });
  assert.equal(await agent.turn('go'), 'done');
  assert.deepEqual((await Promise.all(queued)).map(input => input.status), ['done', 'done']);
  const inputs = (await store.items()).filter(row => row.kind !== 'assistant').slice(1), answer = (await store.items()).find(row => row.kind === 'assistant' && row.role === 'terminal');
  assert.deepEqual(inputs.map(row => [row.kind, row.at, row.index]), [['user', 1000, 0], ['agent', 500, 0]]);
  assert(answer && answer.entry < inputs[0].entry && answer.at > inputs[0].at);
  assert.equal(inputs[1].starts, true);
  assert.deepEqual((await store.entries(inputs.map(row => row.entry))).map(entry => [Date.parse(entry.timestamp), entry.type === 'message' && entry.message.timestamp]), [[1000, 1000], [500, false]]);
  assert(store.facts().at >= answer.at);
  const live = await dump(store);
  await agent.close();
  await sameAsNewBuild(file, live);
});

test('the annotations of a reply belong to the newest message with its time, block and length', async t => {
  const file = join(directory(t), 'annotations.sqlite'), store = await open(file, facts), view = followed(store), agent = await harness(store), question = { type: 'question', kind: 'open', range: [0, 3] };
  const annotated = (at: number, block: number, length: number, annotations: JsonValue[] = [question]) => customDraft('reply-annotations', { reply: { at, block, length }, annotations }, 900);
  const [first] = await agent.add(assistant([fauxThinking('hm'), { type: 'text', text: 'Go 👍?' }], 100), user('no', 150));
  const live = await agent.add(annotated(100, 1, 5));
  const [, second] = await agent.add(assistant('Go on?', 200), assistant('Go up?', 200));
  const refused = await agent.add(annotated(100, 1, 6), annotated(100, 0, 2), annotated(100, 2, 5), annotated(150, 0, 2), annotated(300, 0, 6), annotated(100, 1, 5, []), customDraft('reply-annotations', { annotations: [question] }, 900));
  const [newest, early, late] = await agent.add(annotated(200, 0, 6), annotated(400, 0, 4), assistant('Late', 400));
  const row = (entry: number, reply: { entry: number; part: number }) => ({ entry, part: 0, kind: 'annotations', at: 900, role: 'inert', shown: false, starts: false, movable: false, failed: false, aborted: false, reply });
  assert.deepEqual((await store.items()).filter(item => item.kind === 'annotations'), [row(live[0], { entry: first, part: 0 }), row(newest, { entry: second, part: 0 })]);
  assert.deepEqual((await store.custom()).map(entry => Number(entry.id)), [...live, ...refused, newest, early]);
  assert(late > early);
  const [kept] = await store.custom();
  assert.deepEqual(kept.type === 'custom' && [kept.customType, kept.data], ['reply-annotations', { reply: { at: 100, block: 1, length: 5 }, annotations: [question] }]);
  await view.check();
  const rows = await dump(store);
  await agent.close();
  await sameAsNewBuild(file, rows);
});

test('a job has a failed row for its end only, not for a part of its output', async t => {
  const store = await open(join(directory(t), 'jobs.sqlite'), facts), agent = await harness(store), job = { id: 'j', name: 'build', log: '/l', service: false, command: 'make', startedAt: 1, place: { type: 'mac' } };
  const ended = (end: JsonValue) => ({ kind: 'job', job: { ...job, end }, tail: '' }), batch = { job, batch: 'out', omitted: 0, cut: false };
  await agent.add(...[ended({ type: 'exit', code: 0 }), ended({ type: 'exit', code: 1 }), ended({ type: 'stopped' }), ended({ type: 'timeout', seconds: 5 }), batch, { ...batch, job: { ...job, end: { type: 'exit', code: 1 } } }, ended({ type: 'unknown' })].map((details, at) => custom(details, at)));
  assert.deepEqual((await store.items()).map(row => [row.kind, row.failed]), [['job', false], ['job', true], ['job', false], ['job', true], ['job', false], ['job', false], ['notice', false]]);
  await agent.close();
});

test('the old name of the first topic is the first line when the session has only the default name', async t => {
  const store = await open(join(directory(t), 'default.sqlite'), { id: 'default', cwd: '/work', name: 'koa' }), agent = await harness(store);
  await agent.add(topic(A, { type: 'made', claimed: 1 }), user('First  line\nmore', 1), topic(A, { type: 'name', name: 'Renamed', by: 'user' }));
  assert.deepEqual((await store.topics()).rows.map(row => row.aliases?.map(alias => alias.name)), [['first line']]);
  assert.equal(store.facts().name, undefined);
  await agent.add(customDraft('koa.session', { name: 'Named' }, 2));
  assert.equal(store.facts().name, 'Named');
  await agent.add(customDraft('koa.session', { name: 'koa' }, 3));
  assert.equal(store.facts().name, undefined);
  await agent.close();
});

test('topics fold as the topic entries of a session say', async t => {
  const store = await open(join(directory(t), 'topics.sqlite'), { id: 'topics', cwd: '/work' }), agent = await harness(store);
  await agent.add(topic(A, { type: 'made' }), topic(B, { type: 'made' }), topic(C, { type: 'made' }), user('hi', 1, { topic: A }), topic(A, { type: 'dropped' }), topic(C, { type: 'dropped' }),
    topic(A, { type: 'merge', into: C }), topic(C, { type: 'made' }), topic(A, { type: 'merge', into: B }), topic(A, { type: 'merge', into: C }), topic(B, { type: 'merge', into: C }), topic(A, { type: 'archive', archived: true }),
    customDraft('koa.job', { job: 'j1', topic: B }, 50), customDraft('koa.job', { job: 'j1', topic: C }, 60), topic(D, { type: 'made' }), customDraft('koa.message', { type: 'post', call: 'old', topic: D, at: 70 }, 71), topic(D, { type: 'dropped' }), topic(B, { type: 'name', name: 'bad\u0000name', by: 'user' }));
  assert.deepEqual((await store.topics()).rows.map(({ entry, ...row }) => row), [
    { id: A, archived: false, dropped: false, into: C }, { id: B, archived: false, dropped: false, into: C }, { id: C, archived: true, dropped: false, active: 50 }, { id: D, archived: false, dropped: false },
  ]);
  const [, lost] = await store.items();
  assert.deepEqual(lost, { entry: lost.entry, part: 0, kind: 'post', at: 70, role: 'post', shown: false, starts: false, movable: false, failed: false, aborted: false, call: 'old', topic: D });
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

test('an exit at each phase of a commit keeps the index equal to a new build', async t => {
  const dir = directory(t), url = (file: string) => JSON.stringify(import.meta.resolve(file));
  await Promise.all(['SAVEPOINT koa_step', 'COMMIT', 'after'].flatMap(phase => [3, 9].map(async count => {
    const file = join(dir, `${phase}-${count}.sqlite`);
    const child = spawn(process.execPath, ['--experimental-import-text', '--input-type=module', '-e', `import { DatabaseSync } from 'node:sqlite';
import { fauxAssistantMessage } from '@earendil-works/pi-ai';
import { A, facts, harness, open, post, topic } from ${url('./koa-store-fixture.ts')};
const agent = await harness(await open(${JSON.stringify(file)}, facts), [1, 2].flatMap(turn => [fauxAssistantMessage([post('p' + turn, 'hello')], { stopReason: 'toolUse' }), fauxAssistantMessage('done')]));
await agent.add(topic(A, { type: 'made' }));
const { exec } = DatabaseSync.prototype, phase = ${JSON.stringify(phase)};
let steps = 0;
DatabaseSync.prototype.exec = function (sql) {
  if (sql === 'SAVEPOINT koa_step') steps++;
  if (steps === ${count} && sql === phase) process.exit(7);
  exec.call(this, sql);
  if (steps === ${count} && sql === 'COMMIT') process.exit(7);
};
await agent.turn('one'); await agent.turn('two');`], { stdio: ['ignore', 'inherit', 'inherit'] });
    assert.deepEqual(await once(child, 'exit'), [7, null]);
    const store = await open(file), live = await dump(store);
    assert.equal(store.repair(), undefined);
    assert(live.items.length > 0);
    await (await harness(store)).close();
    await sameAsNewBuild(file, live);
  })));
});

async function stopInAnswer(file: string, text: string, create?: SessionFacts) {
  const partial = Promise.withResolvers<void>(), agent = await harness(await open(file, create), [fauxAssistantMessage(`${text} `.repeat(9000))], undefined, 2000);
  atPartial(`${text} ${text}`, partial.resolve);
  if (create) await agent.root.submit({ type: 'input', content: 'go' }, context); else agent.host.resume();
  await partial.promise;
  await agent.close();
}
const attempts = (rows: ItemRow[]) => rows.flatMap(({ kind, cut, role, shown, aborted, error }) => kind === 'assistant' ? [{ cut, role, shown, aborted, error }] : []);
const PART = { cut: undefined, role: 'terminal', shown: true, aborted: true, error: undefined }, CUT = { ...PART, cut: true, role: 'inert', shown: false, aborted: false };
const WHOLE = { ...PART, aborted: false }, failed = (error: string) => ({ ...WHOLE, shown: false, error });

test('only a full answer cuts the parts of its task', async t => {
  const dir = directory(t), failure = (errorMessage: string) => fauxAssistantMessage([], { stopReason: 'error', errorMessage });
  for (const [name, responses, expected] of [
    ['failed', [failure('bad request')], [PART, failed('bad request')]],
    ['retried', [failure('overloaded'), fauxAssistantMessage('whole')], [CUT, failed('overloaded'), WHOLE]],
  ] as const) {
    const file = join(dir, `${name}.sqlite`);
    await stopInAnswer(file, name, facts);
    const store = await open(file), agent = await harness(store, [...responses]);
    agent.host.resume();
    await agent.root.waitForIdle(context);
    assert.deepEqual(attempts(await store.items()), expected);
    const live = await dump(store);
    await agent.close();
    await sameAsNewBuild(file, live);
  }

  const file = join(dir, 'stopped.sqlite'), partial = Promise.withResolvers<void>();
  await stopInAnswer(file, 'alpha', facts);
  await stopInAnswer(file, 'beta');
  const store = await open(file), agent = await harness(store, [fauxAssistantMessage('gamma '.repeat(9000)), fauxAssistantMessage('next')], undefined, 2000);
  atPartial('gamma gamma', partial.resolve);
  agent.host.resume();
  await partial.promise;
  await agent.root.abort(context);
  assert.deepEqual(attempts(await store.items()), [PART, PART, PART]);
  assert.equal(await agent.turn('more'), 'done');
  assert.deepEqual(attempts(await store.items()), [PART, PART, PART, WHOLE]);
  const live = await dump(store);
  await agent.close();
  await sameAsNewBuild(file, live);
});

test('an answer that a restart cut is not shown when its task stores the next one', async t => {
  const file = join(directory(t), 'cut.sqlite'), url = JSON.stringify(import.meta.resolve('./koa-store-fixture.ts'));
  for (const [text, create, start] of [['alpha', 'facts', "agent.turn('go')"], ['beta', 'undefined', 'agent.host.resume()']]) {
    const child = spawn(process.execPath, ['--experimental-import-text', '--input-type=module', '-e', `import { fauxAssistantMessage, fauxText } from '@earendil-works/pi-ai';
import { atPartial, facts, harness, open, post } from ${url};
const agent = await harness(await open(${JSON.stringify(file)}, ${create}), [fauxAssistantMessage([post('${text}', 'hello'), fauxText('${text} '.repeat(9000))])], undefined, 2000);
atPartial('${text} ${text}', () => process.exit(7));
await ${start};
await agent.root.waitForIdle((await import(${url})).context);`], { stdio: ['ignore', 'inherit', 'inherit'] });
    assert.deepEqual(await once(child, 'exit'), [7, null]);
  }
  await stopInAnswer(file, 'gamma');

  const store = await open(file), view = followed(store), agent = await harness(store, [fauxAssistantMessage('whole')]);
  assert.deepEqual(attempts(await store.items()), [PART, PART]);
  agent.host.resume();
  await agent.root.waitForIdle(context);
  const rows = await store.items(), answers = rows.filter(row => row.kind === 'assistant'), database = new DatabaseSync(file, { readOnly: true });
  assert.equal(database.prepare("SELECT count(DISTINCT record ->> 'byTaskId') AS tasks FROM entries WHERE record ->> 'kind' = 'pi.assistant'").get()?.tasks, 1);
  database.close();
  assert.deepEqual(answers.map(({ cut, role, shown, aborted, failed, start }) => ({ cut, role, shown, aborted, failed, span: start !== undefined })), [
    ...Array.from({ length: 3 }, () => ({ cut: true, role: 'inert', shown: false, aborted: false, failed: false, span: false })),
    { cut: undefined, role: 'terminal', shown: true, aborted: false, failed: false, span: true },
  ]);
  assert.deepEqual(rows.filter(row => row.kind === 'post').map(row => [row.call, row.shown]), [['alpha', false], ['beta', false]]);
  assert.deepEqual(view.changes.flatMap(change => change.type === 'rows' && change.items.length ? [change.items.map(row => row.entry)] : []).at(-1)?.sort((a, b) => a - b), answers.map(row => row.entry));
  assert.equal((await store.entries(answers.map(row => row.entry))).length, 4);
  const live = await dump(store);
  await agent.close();
  await sameAsNewBuild(file, live);
});

test('an answer that the user aborted keeps its row after a later turn', async t => {
  const store = await open(join(directory(t), 'aborted.sqlite'), facts), agent = await harness(store, [fauxAssistantMessage('delta '.repeat(9000)), fauxAssistantMessage('next')], undefined, 2000), partial = Promise.withResolvers<void>();
  atPartial('delta delta', partial.resolve);
  const turn = agent.turn('go');
  await partial.promise;
  await agent.root.abort(context);
  assert.equal(await turn, 'unanswered');
  assert.equal(await agent.turn('more'), 'done');
  assert.deepEqual((await store.items()).filter(row => row.kind === 'assistant').map(({ cut, role, shown, aborted }) => ({ cut, role, shown, aborted })), [
    { cut: undefined, role: 'terminal', shown: true, aborted: true }, { cut: undefined, role: 'terminal', shown: true, aborted: false }]);
  await agent.close();
});

test('a post that a stop cut in its arguments is no failed post', async t => {
  const file = join(directory(t), 'half.sqlite'), store = await open(file, facts), agent = await harness(store, [fauxAssistantMessage([post('half', 'delta '.repeat(9000))])], undefined, 2000), partial = Promise.withResolvers<void>();
  atPartial('delta delta', partial.resolve);
  const turn = agent.turn('go');
  await partial.promise;
  await agent.root.abort(context);
  assert.equal(await turn, 'unanswered');
  const [stopped] = (await store.since(0)).flatMap(entry => entry.type === 'message' && entry.message.role === 'assistant' ? [entry.message] : []), call = stopped.content.at(-1);
  assert(stopped.stopReason === 'aborted' && call?.type === 'toolCall' && typeof call.arguments.topic === 'string');
  await agent.add(assistant([post('whole', 'hello'), post('last', 'hel')], 10, 'aborted'), assistant([post('error', 'hel')], 20, 'error', 'overloaded'));
  assert.deepEqual((await store.items()).filter(row => row.kind !== 'user').map(row => [row.call ?? row.kind, row.failed, row.shown]), [
    ['assistant', false, false], ['half', false, false], ['assistant', true, false], ['whole', true, false], ['last', false, false], ['assistant', true, false], ['error', true, false]]);
  const live = await dump(store);
  await agent.close();
  await sameAsNewBuild(file, live);
});

test('a link to a session file has the owner of the file', async t => {
  const dir = directory(t), file = join(dir, 'real.sqlite'), links = join(dir, 'links'), link = join(links, 'link.sqlite'), agent = await harness(await open(file, facts));
  await agent.add(user('one', 1));
  mkdirSync(links); symlinkSync(file, link); symlinkSync(dir, join(dir, 'self'));
  const second = await openStore(link);
  if (!('type' in second)) await second.storage.close(context);
  assert.deepEqual(second, { type: 'busy' });
  assert.deepEqual(await checkFile(link), []);
  assert.deepEqual((await listSessions(links, new AbortController().signal)).map(row => [row.file, row.first]), [[link, 'one']]);
  await assert.rejects(buildSession(join(dir, 'self', 'real.sqlite'), async () => {}), /in use/);
  const order: string[] = [], copy = copyFile(link, join(dir, 'copy.sqlite')).then(() => order.push('copy'));
  await agent.close().then(() => order.push('close'));
  await copy;
  assert.deepEqual(order, ['copy', 'close']);
});

test('only the outcome of an agent call fails its message', async t => {
  const store = await open(join(directory(t), 'outcome.sqlite'), facts), agent = await harness(store);
  for (const [name, args] of [['plugin', {}], ['message_agent', { to: 'Child', message: 'x' }]] as const) await agent.add(assistant([fauxToolCall(name, args, { id: name })], 1, 'toolUse'),
    { kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: name, toolName: name, content: [], isError: false, timestamp: 2, details: { outcome: { ok: false } } }] });
  assert.deepEqual((await store.items()).map(row => row.failed), [false, true]);
  await agent.close();
});

test('a full disk in a build of the index gives its reason', async t => {
  const file = join(directory(t), 'build.sqlite'), agent = await harness(await open(file, facts));
  await agent.add(...Array.from({ length: 300 }, (_, at) => user('text', at)));
  await agent.close();
  const database = new DatabaseSync(file);
  database.exec('UPDATE koa_index SET version = 0; DELETE FROM koa_item; VACUUM');
  database.close();
  const full = fullStep(t, 'SAVEPOINT koa_step');
  await assert.rejects(openStore(file), isFull(file));
  full.mock.restore();
  await (await harness(await open(file))).close();
});

test('a full disk in the step is a fault of the storage, and nothing of the commit stays', async t => {
  const file = join(directory(t), 'full.sqlite'), store = await open(file, facts), agent = await harness(store);
  await agent.add(user('one', 1));
  const live = await dump(store);
  const full = fullStep(t, 'SAVEPOINT koa_step');
  await assert.rejects(agent.add(assistant([], 2, 'error', 'x'.repeat(1_000_000))), isFull(file));
  full.mock.restore();
  await assert.rejects(agent.add(user('two', 3)), { name: 'SessionFailed' });
  await agent.close();
  const next = await open(file);
  assert.deepEqual([await dump(next), next.repair()], [live, undefined]);
  await (await harness(next)).close();
});

test('an open that fails for want of space says so, and an open that fails with free space keeps its text', async t => {
  const dir = directory(t), file = join(dir, 'closed.sqlite'), blocked = join(dir, 'blocked.sqlite'), plain = join(dir, 'plain'), { exec } = DatabaseSync.prototype;
  await (await harness(await open(file, facts))).close();
  mkdirSync(blocked + '.lock');
  writeFileSync(plain, '');
  freeSpace(t, 100_000_000);
  await assert.rejects(openStore(blocked, facts), { message: 'unable to open database file' });
  freeSpace(t, 0);
  await assert.rejects(openStore(blocked, facts), isFull(blocked));
  await assert.rejects(openStore(join(plain, 'new.sqlite'), facts), /mkdir/);
  assert.deepEqual(await checkFile(blocked + '.lock'), [{ path: blocked + '.lock', message: `The disk is full: ${blocked}.lock` }]);
  t.mock.method(DatabaseSync.prototype, 'exec', function (this: DatabaseSync, sql: string) {
    if (sql.startsWith('BEGIN IMMEDIATE')) throw Object.assign(Error('disk I/O error'), { code: 'ERR_SQLITE_ERROR', errcode: 4874 });
    exec.call(this, sql);
  });
  await assert.rejects(openStore(file), isFull(file));
  freeSpace(t, 100_000_000);
  await assert.rejects(openStore(file), { message: 'disk I/O error' });
});

test('a file that is no database gives the error of SQLite and releases its lock when its first line cannot be read', async t => {
  const file = join(directory(t), 'other.sqlite');
  writeFileSync(file, 'no database'.repeat(100));
  const blocked = t.mock.method(promises, 'open', async () => { throw Error('EMFILE: too many open files'); });
  syncBuiltinESMExports();
  t.after(() => { blocked.mock.restore(); syncBuiltinESMExports(); });
  for (let time = 0; time < 2; time++) await assert.rejects(openStore(file), { message: 'file is not a database' });
  assert.deepEqual(await checkFile(file), [{ path: file, message: `The session file ${file} cannot be read: file is not a database` }]);
  assert.equal(blocked.mock.callCount(), 3);
});

test('a create that fails removes only the files that it made', async t => {
  const dir = directory(t), made = join(dir, 'made.sqlite'), empty = join(dir, 'empty.sqlite'), used = join(dir, 'used.sqlite');
  await (await harness(await open(used, facts))).close();
  writeFileSync(empty, '');
  const before = readFileSync(used), full = fullStep(t, 'CREATE TABLE koa_');
  for (const file of [made, empty]) await assert.rejects(openStore(file, facts), isFull(file));
  full.mock.restore();
  await assert.rejects(openStore(used, facts), /exists/);
  assert.deepEqual(readFileSync(used), before);
  assert.deepEqual(readdirSync(dir).filter(name => name.startsWith('made')), ['made.sqlite.lock']);
  assert(existsSync(empty));
  for (const file of [made, empty]) await (await harness(await open(file, facts))).close();
});

test('a repair that fails ends the store with the reason', async t => {
  const file = join(directory(t), 'failed.sqlite'), store = await open(file, facts), agent = await harness(store), [last] = await agent.add(user('one', 1)), other = new DatabaseSync(file);
  for (let entry = last + 1; entry < last + 50; entry++) other.prepare("INSERT INTO koa_item(entry, part, record) VALUES(?, 0, '{}')").run(entry);
  other.exec('DELETE FROM koa_session');
  other.close();
  await agent.add(user('two', 2));
  await assert.rejects(store.items(), /The repair of the session index failed: .* is not a koa session/);
  await assert.rejects(agent.add(user('three', 3)), /The repair of the session index failed/);
  await agent.close();
});

test('a close of the source waits for its copy', async t => {
  const dir = directory(t), file = join(dir, 'source.sqlite'), agent = await harness(await open(file, facts)), order: string[] = [];
  await agent.add(user('one', 1));
  const copy = copyFile(file, join(dir, 'copy.sqlite')).then(() => order.push('copy'));
  await Promise.all([copy, agent.close().then(() => order.push('close'))]);
  assert.deepEqual(order, ['copy', 'close']);
  const copied = await open(join(dir, 'copy.sqlite'));
  assert.deepEqual((await copied.items()).map(row => row.at), [1]);
  await (await harness(copied)).close();
});

test('the check of a file neither writes it nor needs its lock', async t => {
  const dir = directory(t), file = join(dir, 'open.sqlite'), agent = await harness(await open(file, facts)), other = join(dir, 'other.sqlite');
  await agent.add(user('in the wal', 1));
  const bytes = () => [readFileSync(file), readFileSync(file + '-wal')], before = bytes();
  assert.deepEqual(await checkFile(file), []);
  assert.deepEqual(bytes(), before);
  await agent.close();
  assert.deepEqual(await checkFile(file), []);
  assert.deepEqual(readdirSync(dir).sort(), ['open.sqlite', 'open.sqlite.lock']);
  const database = new DatabaseSync(file);
  database.exec('UPDATE koa_index SET version = 99');
  assert.deepEqual(await checkFile(file), []);
  database.exec('UPDATE durable_schema SET version = 99');
  database.close();
  const message = async (path: string) => (await checkFile(path)).map(problem => [problem.path === path, problem.message]);
  assert.match(JSON.stringify(await message(file)), /^\[\[true,".* has the format 99\. This koa reads up to \d+\."\]\]$/);
  assert.match(JSON.stringify(await message(other)), /no session file/);
  writeFileSync(other, '{"type":"session","version":3,"id":"old"}\n{"type":"message"}\n');
  const old = `${other} is a session of an older koa or of pi. To bring it over: koa --import ${other}`;
  assert.deepEqual(await message(other), [[true, old]]);
  await assert.rejects(openStore(other), { message: old });
  assert.equal(existsSync(`${other}.lock`), false);
  writeFileSync(other, 'no database');
  assert.match(JSON.stringify(await message(other)), /cannot be read/);
  writeFileSync(other, '');
  assert.match(JSON.stringify(await message(other)), /not a koa session/);
});

test('the session list tells which sessions nobody used', async t => {
  const dir = directory(t), Jobs = defineDoc<{ jobs: JsonObject; commands: JsonObject }>({ kind: 'koa.jobs', version: 1, scope: 'conversation', history: 'latest', fork: 'initial', initial: () => ({ jobs: {}, commands: {} }), checkpointWhen: () => true });
  type Agent = Awaited<ReturnType<typeof harness>>;
  const save = (agent: Agent, text: string | undefined) => agent.root.commit(async tx => {
    const doc = await tx.doc(DraftsDoc, agent.root.id);
    if (text === undefined) delete doc.new; else doc.new = { text, selection: { anchor: 0, head: 0 }, attachments: [], page: 'page', revision: 1 };
  }, context);
  const cases: Record<string, [empty: true | undefined, use: (agent: Agent) => Promise<unknown>]> = {
    unused: [true, async () => {}],
    unnamed: [true, agent => agent.add(customDraft('koa.session', { name: null }, 1))],
    plugin: [true, agent => agent.add(customDraft('some.plugin', { state: 1 }, 1))],
    dropped: [true, agent => agent.add(topic(A, { type: 'made' }), topic(A, { type: 'dropped' }))],
    named: [undefined, agent => agent.add(customDraft('koa.session', { name: 'mine' }, 1))],
    message: [undefined, agent => agent.add(user('hello', 1))],
    command: [undefined, agent => agent.add(bashDraft({ role: 'bashExecution', command: 'true', output: '', exitCode: 0, cancelled: false, truncated: false, timestamp: 1, excludeFromContext: true }))],
    imported: [undefined, agent => agent.add(customDraft('koa.import', { source: '/old.jsonl', session: 'old', agents: [], left: {} }, 1))],
    waiting: [undefined, async () => {}],
    topic: [undefined, agent => agent.add(topic(A, { type: 'made' }))],
    delivery: [undefined, agent => agent.add(custom({ agent: { name: 'Peer' }, body: 'x', inbound: { form: 'message', relation: 'sibling' } }, 1))],
    draft: [undefined, agent => save(agent, 'half a prompt')],
    'dropped draft': [true, async agent => { await save(agent, 'half a prompt'); await save(agent, undefined); }],
    job: [undefined, agent => agent.root.commit(async tx => { (await tx.doc(Jobs, agent.root.id)).commands.one = { command: 'sleep 9' }; }, context)],
  };
  for (const [id, [, use]] of Object.entries(cases)) {
    const agent = await harness(await open(join(dir, `${id}.sqlite`), { id, cwd: '/work' }));
    await use(agent);
    await agent.close();
  }
  const waiting = new DatabaseSync(join(dir, 'waiting.sqlite'));
  waiting.exec("INSERT INTO submissions(id, conversation_id, status, record) VALUES(99, 1, 'queued', '{}')");
  waiting.close();
  assert.deepEqual(Object.fromEntries((await listSessions(dir, new AbortController().signal)).map(row => [row.id, row.empty])), Object.fromEntries(Object.entries(cases).map(([id, [empty]]) => [id, empty])));
});

test('the floor of a second person leaves an empty session empty, at its time', async t => {
  const dir = directory(t), file = join(dir, 'opened.sqlite'), listed = () => listSessions(dir, new AbortController().signal);
  await (await harness(await open(file, { id: 'opened', cwd: '/work' }))).close();
  const before = await listed(), store = await open(file), agent = await harness(store);
  await agent.add(customDraft('koa.seen', { type: 'floor', at: 0, person: 'ana' }, Date.now() + 60000));
  assert.deepEqual((await store.topics()).floors, [['ana', 0]]);
  await agent.close();
  assert.deepEqual([await listed(), before.map(row => row.empty)], [before, [true]]);
});

// An earlier koa could fork at an entry. Its file has all entries of the source and the ranges that the fork left out.
test('a session with a hidden range shows nothing of it, also after a new build of the index', async t => {
  const file = join(directory(t), 'cut.sqlite'), agent = await harness(await open(file, { id: 'cut', cwd: '/work' }));
  const ids = await agent.add(user('kept', 1), user('left out', 2), customDraft('om.note', {}, 3), user('after', 4));
  await agent.close();
  // As that koa wrote it: the next open builds the index again.
  const database = new DatabaseSync(file);
  database.prepare('UPDATE koa_session SET hidden = ?').run(JSON.stringify([[ids[1], ids[2]]]));
  database.exec("UPDATE koa_index SET state = 'broken', reason = 'The session starts at an earlier entry of its source'");
  database.close();
  for (const at of ['the first open', 'the next open']) {
    const store = await open(file), shown = [ids[0], ids[3]];
    assert.deepEqual([(await store.since(0)).map(({ id }) => id), (await store.entries(ids)).map(({ id }) => id), (await store.items()).map(({ entry }) => entry)], [shown.map(String), shown.map(String), shown], at);
    assert.deepEqual([await store.ledger(), store.facts().messages], [[], 2], at);
    await store.storage.close(context);
  }
});

test('an import is in the list with its source, and a newer fork of it is not', async t => {
  const dir = directory(t), source = join(dir, 'copy.sqlite'), agent = await harness(await open(source, { id: 'copy', cwd: '/work' }));
  await agent.add(user('hello', 1), customDraft('koa.import', { source: '/old.jsonl', session: 'old', agents: [], left: {} }, 7));
  await agent.close();
  await forkSession({ source, target: join(dir, 'whole.sqlite'), facts: { id: 'whole', cwd: '/work' } });
  assert.deepEqual(Object.fromEntries((await listSessions(dir, new AbortController().signal)).map(({ id, imported }) => [id, imported])), { copy: { session: 'old', at: 7 }, whole: undefined });
});

test('the session list reads the row of each file and leaves nothing beside it', async t => {
  const dir = directory(t), signal = new AbortController().signal;
  assert.throws(() => sessionFile(dir, 'root', '/work', '../x'), /not a file name/);
  assert.deepEqual(await listSessions(join(dir, 'none'), signal), []);
  const older = sessionFile(dir, 'root', '/work/a', 'one'), newer = sessionFile(dir, 'root', '/work/b', 'two'), sessions = join(dir, 'sessions');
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
const asked = process.stdin[Symbol.asyncIterator]();
for (;;) {
  await asked.next();
  const store = await openStore(${JSON.stringify(file)});
  console.log('type' in store ? store.type : 'open');
  if (!('type' in store)) { await asked.next(); break; }
}
process.exit(7);`;
  const child = spawn(process.execPath, ['--experimental-import-text', '--input-type=module', '-e', script], { stdio: ['pipe', 'pipe', 'inherit'] }), ended = once(child, 'exit');
  const said = async () => String((await once(child.stdout, 'data'))[0]).trim();
  child.stdin.write('x');
  assert.equal(await said(), 'busy');
  await agent.close();
  child.stdin.write('x');
  assert.equal(await said(), 'open');
  assert.deepEqual(await openStore(file), { type: 'busy' });
  child.stdin.write('x');
  assert.deepEqual(await ended, [7, null]);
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

test('an index of version 9 is built again with the marks of each reader', async t => {
  const file = join(directory(t), 'old.sqlite'), agent = await harness(await open(file, facts));
  const floor = (at: number, person?: string) => customDraft('koa.seen', { type: 'floor', at, ...(person && { person }) }, at);
  const seen = (at: number, person?: string) => customDraft('koa.seen', { type: 'topics', times: [{ topic: A, at }], ...(person && { person }) }, at);
  await agent.add(topic(A, { type: 'made' }), floor(10), seen(30), floor(20, '__proto__'), seen(25, '__proto__'));
  await agent.close();
  const database = new DatabaseSync(file);
  database.exec('UPDATE koa_index SET version = 9; DROP TABLE koa_seen; CREATE TABLE koa_seen(one INTEGER PRIMARY KEY CHECK(one = 1), floor INTEGER NOT NULL) STRICT; INSERT INTO koa_seen VALUES(1, 10)');
  database.close();
  const store = await open(file), { rows, floors } = await store.topics();
  assert.deepEqual([floors, rows.map(row => [row.seen, Object.entries(row.seenBy ?? {})])], [[[undefined, 10], ['__proto__', 20]], [[30, [['__proto__', 25]]]]]);
  await store.storage.close(context);
});
