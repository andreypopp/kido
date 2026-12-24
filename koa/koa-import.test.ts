import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import promises, { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import type { AssistantMessage, Message, ToolResultMessage } from '@earendil-works/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import { buildSessionContext, convertToLlm, type SessionEntry } from '@earendil-works/pi-coding-agent';
import { createRegistry, Harness, UsageDoc } from '@earendil-works/pi-durable';
import { importSession } from './koa-import.ts';
import { openStore } from './koa-store.ts';
import { dump, harness, open, sameAsNewBuild } from './koa-store-fixture.ts';
import { contentText, isRecord } from './text.ts';

const A = 'aaaaaaaa', B = 'bbbbbbbb', context = BACKGROUND_CONTEXT;
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.5 };
const usage = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 3, cost };
type Body = SessionEntry extends infer E ? E extends SessionEntry ? Omit<E, 'id' | 'parentId' | 'timestamp'> : never : never;

function session() {
  const lines: string[] = [JSON.stringify({ type: 'session', version: 3, id: 'old-session', timestamp: new Date(1).toISOString(), cwd: '/work' })];
  const branch: SessionEntry[] = [];
  let last: string | null = null, count = 0;
  const line = (body: Body, at: number): SessionEntry => {
    const entry = { ...body, id: String(++count).padStart(8, '0'), parentId: last, timestamp: new Date(at).toISOString() };
    lines.push(JSON.stringify(entry));
    return entry;
  };
  const add = (body: Body, at: number): string => {
    const entry = line(body, at);
    branch.push(entry); last = entry.id;
    return entry.id;
  };
  return {
    lines, branch, add,
    abandon: (body: Body, at: number) => { line(body, at); },
    custom: (customType: string, data: JsonValue, at: number) => add({ type: 'custom', customType, data }, at),
    user: (content: Extract<Message, { role: 'user' }>['content'], at: number) => add({ type: 'message', message: { role: 'user', content, timestamp: at } }, at),
    assistant: (content: AssistantMessage['content'], at: number, stopReason: AssistantMessage['stopReason'] = 'stop') => add({ type: 'message', message: { role: 'assistant', content, api: 'fake', provider: 'fake', model: 'one', usage, stopReason, timestamp: at } }, at),
    result: (call: string, toolName: string, at: number, more: Partial<ToolResultMessage> = {}) => add({ type: 'message', message: { role: 'toolResult', toolCallId: call, toolName, content: [{ type: 'text', text: 'done' }], isError: false, timestamp: at, ...more } }, at),
  };
}
const call = (id: string, name: string, args: Record<string, string> = {}) => ({ type: 'toolCall' as const, id, name, arguments: args });

async function imported(t: import('node:test').TestContext, text: string, mode = 0o444) {
  const dir = await mkdtemp(join(tmpdir(), 'koa-import-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = join(dir, 'old', 'old.jsonl'), target = join(dir, 'new', 'new.sqlite');
  await mkdir(join(dir, 'old'));
  await writeFile(source, text, { mode });
  return { dir, source, target, run: () => importSession({ source, target, id: 'new-session' }) };
}

async function openImported(t: import('node:test').TestContext, target: string) {
  const store = await openStore(target);
  assert.ok(!('type' in store));
  const harness = await Harness.open(store.storage, { models: createModels(), registry: createRegistry() }, context);
  t.after(() => harness.close(context));
  return { store, harness, conversation: await harness.root(context) };
}

test('an import keeps the rows, the topics, the memory and the model context of the current branch', async t => {
  const s = session();
  const first = s.user('First line\nmore', 10);
  s.assistant([{ type: 'text', text: 'Hello' }], 11);
  for (const [topic, name] of [[A, 'Alpha'], [B, 'Beta']]) {
    s.custom('koa.topic', { topic, change: { type: 'made' } }, 12);
    s.custom('koa.topic', { topic, change: { type: 'name', name, by: 'model' } }, 13);
  }
  s.custom('koa.message', { type: 'user', topic: A, at: 20, index: 0 }, 19);
  const pictured = s.user([{ type: 'text', text: 'Look' }, { type: 'image', data: 'AAAA', mimeType: 'image/png' }], 20);
  s.assistant([call('p1', 'post_message', { topic: A, message: 'Posted' }), call('p2', 'post_message', { topic: B, message: 'Lost' }), call('t1', 'bash', { command: 'true' })], 21, 'toolUse');
  s.custom('koa.message', { type: 'post', call: 'p1', topic: A, at: 22 }, 22);
  s.custom('koa.message', { type: 'post', call: 't1/1', topic: A, at: 23, message: 'From a script' }, 23);
  s.custom('koa.message', { type: 'post', call: 'p2', topic: B, at: 24 }, 24);
  s.custom('koa.job', { job: 'job', topic: B }, 25);
  s.result('p1', 'post_message', 25);
  s.result('p2', 'post_message', 26, { isError: true });
  s.result('t1', 'bash', 27, { details: { job: { id: 'job', startedAt: 70 } } });
  s.abandon({ type: 'message', message: { role: 'user', content: 'Abandoned', timestamp: 28 } }, 28);
  s.add({ type: 'custom_message', customType: 'ko-message', content: 'Hi', display: true, details: { agent: { name: 'peer' }, body: 'Hi', inbound: { form: 'message', relation: 'parent' } } }, 30);
  s.custom('koa.message', { type: 'delivery', topic: B, at: 30, index: 0 }, 31);
  s.custom('koa.message', { type: 'user', topic: B, at: 20, index: 0 }, 32);
  s.custom('koa.agent', { role: 'subagent', name: 'child', session: 'child-session', topic: A }, 33);
  s.custom('koa.agent', { role: 'peer', name: 'other', session: 'other-session' }, 34);
  const work = s.custom('koa.work', { at: 35 }, 35);
  s.add({ type: 'message', message: { role: 'bashExecution', command: 'false', output: 'no', exitCode: 1, cancelled: false, truncated: false, timestamp: 40 } }, 40);
  s.custom('koa.bash', { topic: B, sendId: 'send' }, 41);
  const observation = { id: '0123456789ab', content: 'Seen', timestamp: '2026-01-01 00:00', relevance: 'high', sourceEntryIds: [pictured, 'ffffffff'], tokenCount: 1 };
  s.custom('om.observations.recorded', { observations: [observation], coversUpToId: work }, 42);
  s.custom('other-plugin', { kept: true }, 43);
  const kept = s.add({ type: 'model_change', provider: 'fake', modelId: 'two' }, 44);
  const asked = s.assistant([{ type: 'text', text: 'Is 😀 fine?' }], 45);
  const annotated = [10, 11].map(length => ({ reply: { at: 45, block: 0, length }, annotations: [{ type: 'question', kind: 'open', range: [0, 10] }] }));
  for (const data of annotated) s.custom('reply-annotations', data, 46);
  s.add({ type: 'compaction', summary: 'Short', firstKeptEntryId: kept, tokensBefore: 9, details: { type: 'om.folded', version: 1, fullFold: true, observations: [observation], reflections: [], foldThroughEntryId: work } }, 50);
  const omitted = s.user('Forget this', 51);
  s.add({ type: 'context_edit', targetId: omitted, replacement: null }, 52);
  s.add({ type: 'context_edit', targetId: asked, replacement: { content: 'Shorter' } }, 53);
  s.custom('koa.topic', { topic: A, change: { type: 'merge', into: B } }, 54);
  s.custom('koa.seen', { type: 'floor', at: 5 }, 55);
  s.custom('koa.seen', { type: 'topics', times: [{ topic: B, at: 22 }] }, 56);
  s.add({ type: 'session_info', name: 'Named' }, 57);
  s.add({ type: 'thinking_level_change', thinkingLevel: 'high' }, 58);

  const { dir, source, target, run } = await imported(t, s.lines.join('\n') + '\n{"type":"mess');
  await mkdir(join(dir, 'new'));
  for (const suffix of ['', '-wal', '.lock']) await writeFile(join(dir, 'new', `killed.sqlite.new${suffix}`), 'stale');
  const before = { bytes: await readFile(source), modified: (await stat(source, { bigint: true })).mtimeNs };
  const result = await run();
  assert.deepEqual({ bytes: await readFile(source), modified: (await stat(source, { bigint: true })).mtimeNs }, before);
  assert.deepEqual(await readdir(join(dir, 'old')), ['old.jsonl']);
  assert.deepEqual(result.left.toSorted(), ['broken line: 1']);
  assert.deepEqual(await readdir(join(dir, 'new')), ['killed.sqlite.lock', 'new.sqlite', 'new.sqlite.lock']);

  await assert.rejects(run(), /new\.sqlite exists/);

  const { store, harness, conversation } = await openImported(t, target);
  const items = await store.items();
  assert.deepEqual(items.map(row => [row.kind, row.at, row.topic, row.role, row.shown]), [
    ['user', 10, undefined, 'input', true],
    ['assistant', 11, undefined, 'terminal', true],
    ['user', 20, B, 'input', true],
    ['assistant', 21, undefined, 'work', false],
    ['post', 22, A, 'post', true],
    ['post', 21, undefined, 'inert', false],
    ['post', 23, A, 'post', true],
    ['agent', 30, B, 'input', true],
    ['bash', 40, B, 'inert', true],
    ['assistant', 45, undefined, 'terminal', true],
    ['annotations', 46, undefined, 'inert', false],
    ['summary', 50, undefined, 'inert', true],
    ['user', 51, undefined, 'input', true],
  ]);
  const [reply, annotations] = [items[9], items[10]];
  assert.deepEqual(annotations.reply, { entry: reply.entry, part: 0 });
  assert.deepEqual(items.filter(row => row.input).map(({ kind, at, movable, peer }) => ({ kind, at, movable, peer })), [{ kind: 'agent', at: 30, movable: true, peer: { name: 'peer' } }]);

  const { rows, floor } = await store.topics();
  assert.equal(floor, 5);
  assert.deepEqual(rows.map(({ id, name, into, seen, claimed, active }) => ({ id, name, into, seen, claimed, active })), [
    { id: first, name: undefined, into: undefined, seen: undefined, claimed: 11, active: undefined },
    { id: A, name: 'Alpha', into: B, seen: undefined, claimed: undefined, active: 33 },
    { id: B, name: 'Beta', into: undefined, seen: 22, claimed: undefined, active: 70 },
  ]);
  const { id, cwd, name, first: line } = store.facts();
  assert.deepEqual({ id, cwd, name, line }, { id: 'new-session', cwd: '/work', name: 'Named', line: 'First line' });
  assert.deepEqual(await store.importedAgents(), [{ name: 'child', session: 'child-session' }]);
  assert.deepEqual((await store.custom()).map(entry => entry.type === 'custom' && [entry.customType, entry.data]), [['other-plugin', { kept: true }], ...annotated.map(data => ['reply-annotations', data])]);

  const entries = await store.since(0), found = (type: string) => entries.find(entry => entry.type === 'custom' && entry.customType === type);
  const picturedNow = String(items[2].entry), covered = entries[entries.findIndex(entry => entry.type === 'custom' && entry.customType === 'om.observations.recorded') - 2].id;
  const recorded = found('om.observations.recorded'), fold = found('om.folded');
  assert.ok(recorded?.type === 'custom' && fold?.type === 'custom');
  assert.deepEqual(recorded.data, { observations: [{ ...observation, sourceEntryIds: [picturedNow, 'ffffffff'] }], coversUpToId: covered });
  assert.deepEqual(fold.data, { firstKeptEntryId: String(reply.entry), fullFold: true, observationIds: [observation.id], reflectionIds: [], foldThroughEntryId: covered });
  const compaction = entries.find(entry => entry.type === 'compaction');
  assert.ok(compaction?.type === 'compaction');
  assert.deepEqual([compaction.summary, compaction.firstKeptEntryId], ['Short', String(reply.entry)]);

  const pi = convertToLlm(buildSessionContext(s.branch).messages);
  assert.deepEqual((await conversation.context(context)).messages, pi);
  assert.equal(pi.length, 2);
  const agent = await conversation.agent(context);
  assert.deepEqual([agent.model, agent.thinkingLevel], [{ provider: 'fake', modelId: 'one' }, 'high']);
  assert.equal((await harness.snapshot(UsageDoc, conversation.id, context))?.models['fake/one'].cost.total, 1.5);
});

test('the model context of a session with no compaction is the same, and a wrong line leaves no file', async t => {
  const s = session();
  s.user('Question', 10);
  s.assistant([call('t1', 'read', { path: 'a' })], 11, 'toolUse');
  s.result('t1', 'read', 12);
  s.add({ type: 'message', message: { role: 'bashExecution', command: 'seq 9', output: '1', exitCode: 3, cancelled: false, truncated: true, fullOutputPath: '/tmp/out', timestamp: 13 } }, 13);
  s.add({ type: 'message', message: { role: 'bashExecution', command: 'secret', output: '', exitCode: 0, cancelled: false, truncated: false, excludeFromContext: true, timestamp: 14 } }, 14);
  s.add({ type: 'custom_message', customType: 'note', content: 'Hidden', display: false }, 15);
  s.add({ type: 'branch_summary', fromId: 'root', summary: 'Tried' }, 16);
  const good = await imported(t, s.lines.join('\n'));
  assert.deepEqual((await good.run()).left, []);
  const { conversation } = await openImported(t, good.target);
  assert.deepEqual((await conversation.context(context)).messages, convertToLlm(buildSessionContext(s.branch).messages));

  const bad = await imported(t, [...s.lines.slice(0, 4), '{"type":"message"}', ...s.lines.slice(4)].join('\n'));
  await assert.rejects(bad.run(), /old\.jsonl:5: The line is not a session record/);
  assert.deepEqual(await readdir(bad.dir), ['old']);
});

test('an import goes past a line that a crash cut, and starts after a missing parent', async t => {
  const s = session();
  s.user('Before the gap', 10);
  s.user('In the gap', 11);
  s.user('One', 12);
  s.user('Two', 13);
  const cut = await imported(t, [...s.lines.slice(0, 4), '{"type":"message","id":"cut', ...s.lines.slice(4)].join('\n'));
  assert.deepEqual((await cut.run()).left, ['broken line: 1']);
  assert.equal((await (await openImported(t, cut.target)).store.items()).length, 4);

  const gap = await imported(t, s.lines.toSpliced(2, 1).join('\n'));
  assert.deepEqual((await gap.run()).left, ['missing parent: 1']);
  assert.deepEqual((await (await openImported(t, gap.target)).conversation.context(context)).messages, convertToLlm(buildSessionContext(s.branch.toSpliced(1, 1)).messages));
});

test('an import takes the source as it is at the start, also when the source grows', async t => {
  const s = session();
  s.user('Question', 10);
  s.abandon({ type: 'message', message: { role: 'user', content: 'Abandoned', timestamp: 11 } }, 11);
  s.assistant([{ type: 'text', text: 'Answer' }], 12);
  const { source, target, run } = await imported(t, s.lines.join('\n') + '\n', 0o644);
  const messages = convertToLlm(buildSessionContext(s.branch).messages), { open } = promises;
  let passes = 0;
  const mock = t.mock.method(promises, 'open', (...args: Parameters<typeof open>) => {
    if (args[0] === source && ++passes > 1) {
      s.assistant([{ type: 'text', text: 'Late' }], 20 + passes);
      appendFileSync(source, s.lines.at(-1) + '\n{"type":"mess');
    }
    return open(...args);
  });
  syncBuiltinESMExports();
  try { assert.deepEqual((await run()).left, []); } finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(passes, 3);
  const { harness, conversation } = await openImported(t, target);
  const { items } = await conversation.entries({ order: 'ascending' }, 100, undefined, context), data = items.find(({ kind }) => kind === 'koa.import')?.data;
  assert.ok(isRecord(data) && typeof data.at === 'number');
  assert.ok((await stat(source)).mtimeMs > data.at, 'the source is newer than its import');
  assert.deepEqual((await conversation.context(context)).messages, messages);
  assert.equal((await harness.snapshot(UsageDoc, conversation.id, context))?.models['fake/one'].cost.total, 0.5);
});

test('a post that a crash cut has failed', async t => {
  const s = session();
  s.user('Question', 10);
  const cut = s.assistant([call('p', 'post_message', { topic: 'New', message: 'Lost' })], 11, 'toolUse');
  s.user('Again', 12);
  s.add({ type: 'context_edit', targetId: cut, replacement: { content: 'Shorter' } }, 13);
  const { target, run } = await imported(t, s.lines.join('\n'));
  await run();
  const { store, conversation } = await openImported(t, target), items = await store.items();
  assert.deepEqual((await conversation.context(context)).messages, convertToLlm(buildSessionContext(s.branch).messages));
  assert.deepEqual(items.map(({ kind, failed, start, end }) => ({ kind, failed, start, end })), [
    { kind: 'user', failed: false, start: undefined, end: undefined },
    { kind: 'assistant', failed: true, start: 11, end: 11 },
    { kind: 'post', failed: true, start: 11, end: 11 },
    { kind: 'user', failed: false, start: undefined, end: undefined },
  ]);
});

test('a drop of a topic with a command, before a merge of it, has no effect', async t => {
  const s = session();
  s.user('Question', 10);
  for (const topic of [A, B]) s.custom('koa.topic', { topic, change: { type: 'made' } }, 11);
  s.add({ type: 'message', message: { role: 'bashExecution', command: 'true', output: '', exitCode: 0, cancelled: false, truncated: false, timestamp: 12 } }, 12);
  s.custom('koa.bash', { topic: A }, 13);
  s.custom('koa.topic', { topic: A, change: { type: 'dropped' } }, 14);
  s.custom('koa.topic', { topic: A, change: { type: 'merge', into: B } }, 15);
  const { target, run } = await imported(t, s.lines.join('\n'));
  await run();
  const { store } = await openImported(t, target);
  assert.deepEqual((await store.topics()).rows.slice(1).map(({ id, dropped, into }) => ({ id, dropped, into })), [{ id: A, dropped: false, into: B }, { id: B, dropped: false, into: undefined }]);
});

test('an import names what the user can lose, and no record of koa itself', async t => {
  const s = session();
  s.user('In the gap', 10);
  s.user('Question', 11);
  s.custom('koa.agent', { role: 'peer', name: 'other', session: 'other-session' }, 12);
  s.custom('koa.work', { at: 13 }, 13);
  s.custom('ko-pi.work', { at: 14 }, 14);
  s.custom('koa.message', { type: 'user', topic: A, at: 99, index: 0 }, 15);
  for (const at of [16, 17]) s.add({ type: 'label', targetId: 'none', label: 'later' }, at);
  s.add({ type: 'context_edit', targetId: 'none', replacement: null }, 18);
  const { run } = await imported(t, [s.lines[0], '{"type":', ...s.lines.slice(2)].join('\n').replaceAll('"type":"label"', '"type":"future"'));
  assert.deepEqual((await run()).left.toSorted(), ['broken line: 1', 'context_edit: 1', 'future: 2', 'missing parent: 1']);
});

test('a message with a topic keeps the line with the names at the end of the file', async t => {
  const C = 'cccccccc', D = 'dddddddd', E = 'eeeeeeee', agent = { agent: { name: 'peer' }, body: 'Hi' };
  for (const named of [false, true]) {
    const s = session(), made = (topic: string) => s.custom('koa.topic', { topic, change: { type: 'made' } }, 11);
    const change = (topic: string, value: JsonValue) => s.custom('koa.topic', { topic, change: value }, 40);
    const place = (type: string, at: number, topic: string, more: { spoken?: true } = {}) => s.custom('koa.message', { type, topic, at, index: 0, ...more }, at);
    const first = s.user('First line\nmore', 10);
    for (const topic of [A, B, C, D, E]) made(topic);
    for (const [topic, name] of [[A, 'Alpha'], [B, 'Beta'], [C, 'Gamma'], [D, 'Done']]) change(topic, { type: 'name', name, by: 'model' });
    place('user', 10, first);
    for (const [at, text, topic] of [[20, 'renamed', A], [21, 'merged', C], [22, 'archived', D], [23, 'unnamed', E], [24, 'retagged', A]] as const) { place('user', at, topic, at === 20 || at === 24 ? { spoken: true } : {}); s.user(text, at); }
    place('user', 24, B, { spoken: true });
    const custom = (customType: string, content: string, at: number, display: boolean, details?: JsonValue) => s.add({ type: 'custom_message', customType, content, display, ...(details !== undefined && { details }) }, at);
    custom('ko-message', 'report', 25, true, { ...agent, inbound: { form: 'report', relation: 'child' }, topic: A });
    custom('ko-message', 'peer', 26, true, { ...agent, inbound: { form: 'message', relation: 'parent' } });
    place('delivery', 26, B);
    custom('ko-notice', 'hidden', 27, false, { topic: C });
    custom('koa.topic-notice', 'notice', 28, false, { topic: A });
    custom('note', 'no topic', 29, true);
    s.user('no topic', 30);
    change(A, { type: 'name', name: 'Renamed', by: 'user' });
    change(C, { type: 'merge', into: B });
    change(D, { type: 'archive', archived: true });
    made(A); made(D);
    if (named) s.add({ type: 'session_info', name: 'Session' }, 41);

    const { target, run } = await imported(t, s.lines.join('\n'));
    await run();
    const store = await open(target), opened = await harness(store), built = await dump(store);
    const { items } = await opened.root.entries({ order: 'ascending' }, 100, undefined, context);
    const messages = items.flatMap(({ kind, data, model }) => model?.[0].role === 'user' ? [{ kind, at: isRecord(data) ? data.at : undefined, text: contentText(model[0].content), line: isRecord(data) ? data.line : undefined, ...(isRecord(data) && data.spoken !== undefined && { spoken: data.spoken }) }] : []);
    assert.deepEqual(messages.flatMap(({ spoken, text }) => spoken === true ? [text] : []), ['renamed', 'retagged']);
    assert.deepEqual(messages.map(({ kind, at, text, line }) => [kind, at, text, line]), [
      ['koa.user', 10, 'First line\nmore', `[topic ${first}: ${named ? 'Session' : 'First line'}]`],
      ['koa.user', 20, 'renamed', `[topic ${A}: Renamed (spoken)]`],
      ['koa.user', 21, 'merged', `[topic ${B}: Beta]`],
      ['koa.user', 22, 'archived', `[topic ${D}: Done]`],
      ['koa.user', 23, 'unnamed', `[topic ${E}: New topic]`],
      ['koa.user', 24, 'retagged', `[topic ${B}: Beta (spoken)]`],
      ['koa.custom', 25, 'report', `[topic ${A}: Renamed]`],
      ['koa.custom', 26, 'peer', `[topic ${B}: Beta]`],
      ['koa.custom', 27, 'hidden', `[topic ${B}: Beta]`],
      ['koa.custom', 28, 'notice', undefined],
      ['koa.custom', 29, 'no topic', undefined],
      ['koa.user', 30, 'no topic', undefined],
    ]);
    assert.deepEqual((await opened.root.context(context)).messages, convertToLlm(buildSessionContext(s.branch).messages));
    await opened.close();
    await sameAsNewBuild(target, built);
  }
});
