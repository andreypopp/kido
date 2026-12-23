import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type AssistantMessage, type FauxResponseFactory } from '@earendil-works/pi-ai';
import { AgentDoc, CompactionEntry, CompactionTask, defineDoc, defineExtension, defineTool, hook, InboxDoc, ToolTask, type Extension } from '@earendil-works/pi-durable';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream';
import { createSyntheticSourceInfo, ModelRuntime, type SessionEntry } from '@earendil-works/pi-coding-agent';
import { obj, str } from '@earendil-works/pi-schema';
import type { MemoryHost, Session, SessionEvent, Store } from './koa-contract.ts';
import { bare, gate, notice, prompt, sessionFixture, viewOf, type Bare, type FixtureOptions } from './koa-session-fixture.ts';
import { koaDirs } from './koa-sdk.ts';
import { saveDrafts, sentFiles } from './koa-drafts.ts';
import { attachRun, startRun } from './koa-job-run.ts';
import { endRuns } from './koa-run-fixture.ts';
import { importSession } from './koa-import.ts';
import { isClosing, loggedIn } from './koa-session.ts';
import { copyFile, openStore, Self } from './koa-store.ts';
import { fromPi } from './koa-tools.ts';
import { eventually } from './koa-tree-fixture.ts';
import { contentText } from './text.ts';

const tool = (name: string, execute: (text: string, signal: AbortSignal | undefined) => Promise<string> | string, replay: 'safe' | 'unsafe' = 'unsafe') => defineExtension({ name: `test.${name}`, tools: [defineTool({
  name, description: name, parameters: obj({ text: str() }), replay, execute: async ({ text }, _api, { abortSignal }) => ({ output: [{ type: 'text', text: await execute(text, abortSignal) }] }),
})] });
const echo = tool('echo', text => text);
const call = (name = 'echo', text = 'hello', stopReason: AssistantMessage['stopReason'] = 'toolUse') => fauxAssistantMessage(fauxToolCall(name, { text }), { stopReason });
const settled = (event: SessionEvent) => event.type === 'agent_settled';
const rows = async (store: Store) => (await store.since(0)).flatMap(entry => entry.type === 'custom_message' ? [`custom: ${contentText(entry.content)}`]
  : entry.type === 'message' && 'content' in entry.message && entry.message.role !== 'system' ? [`${entry.message.role}: ${contentText(entry.message.content)}`] : []);
const seen = (into: string[][], reply: AssistantMessage): FauxResponseFactory => context => { into.push(context.messages.flatMap(message => message.role === 'user' ? [contentText(message.content)] : [])); return reply; };
const signalled = () => { const { promise, resolve } = Promise.withResolvers<void>(); return { promise, resolve }; };

test('a prompt runs a tool and gets its answer', async t => {
  const { session, store, until, reopen } = await sessionFixture(t, { extensions: [echo], replies: [call(), fauxAssistantMessage('done')] });
  assert.equal(await session.submit(prompt('p1', 'say hello')), 'accepted');
  await until(settled);
  assert.deepEqual(await rows(store), ['user: say hello', 'assistant: ', 'toolResult: hello', 'assistant: done']);
  const next = await reopen();
  assert.equal(await next.session.submit(prompt('p1', 'say hello')), 'duplicate');
});

const modes = async ({ harness }: Session) => { const root = await harness.root(BACKGROUND_CONTEXT); return (await harness.snapshot(InboxDoc, root.id, BACKGROUND_CONTEXT))?.items.map(({ mode }): string => mode) ?? []; };
const ONE = 'one-at-a-time' as const, ALL = 'all' as const, steer = (id: string) => prompt(id, id, { mode: 'steer' }), later = (id: string) => prompt(id, id, { mode: 'followUp' });
for (const [name, mode, inputs, expected] of [
  ['one user prompt', ONE, [prompt('a')], ['a']],
  ['one report', ONE, [notice('a')], ['a']],
  ['three prompts one at a time', ONE, [later('a'), prompt('b'), later('c')], ['a', 'b', 'c']],
  ['three prompts, the first alone', ALL, [later('a'), later('b'), later('c')], ['a', 'b c']],
  ['a report before a prompt', ONE, [notice('a'), prompt('b')], ['a', 'b']],
  ['a steer before an older follow-up', ONE, [later('a'), steer('b')], ['b', 'a']],
  ['a steer before a follow-up, also with all', ALL, [later('a'), steer('b')], ['b', 'a']],
  ['a report that steers before two prompts', ONE, [later('b'), notice('a', 'a', { mode: 'steer' }), later('c')], ['a', 'b', 'c']],
  ['a report that steers before two prompts, with all', ALL, [notice('a', 'a', { mode: 'steer' }), later('b'), later('c')], ['a', 'b c']],
  ['each steer before the follow-up', ONE, [steer('a'), later('b'), steer('c')], ['a', 'c', 'b']],
  ['each steer before the follow-ups, with all', ALL, [steer('a'), later('b'), steer('c'), later('d')], ['a', 'c', 'b d']],
] as const) for (const at of ['abort', 'reopen'] as const) test(`after ${at === 'abort' ? 'a Stop' : 'a close by stop'} the first input runs alone, the others follow: ${name}`, async t => {
  const held = gate(fauxAssistantMessage('never')), requests: string[][] = [];
  let run = await sessionFixture(t, { settings: { steeringMode: mode, followUpMode: mode }, replies: [held.reply, ...expected.map(ids => seen(requests, fauxAssistantMessage(`answer ${ids}`)))] }), from = 0;
  await run.session.submit(prompt('first'));
  await held.entered;
  for (const input of inputs) await run.session.submit(input);
  assert.deepEqual(run.session.queued.map(({ id }) => id), inputs.map(({ id }) => id));
  if (at === 'abort') { await run.session.abort(); from = run.events.findIndex(settled) + 1; } else run = await run.reopen('stop');
  const { session, store, until, faux } = run;
  await until(event => settled(event) && faux.state.callCount > expected.length, from);
  let sent = ['first'];
  assert.deepEqual(requests, expected.map(ids => sent = [...sent, ...ids.split(' ')]));
  assert.deepEqual([session.queued, session.working, await modes(session)], [[], false, []]);
  assert.deepEqual((await rows(store)).filter(row => row.startsWith('assistant: answer')), expected.map(ids => `assistant: answer ${ids}`));
  for (const input of inputs) assert.equal(await session.submit(input), 'duplicate');
});

test('a reload between two waiting prompts loses none and sends none twice', async t => {
  const held = gate(fauxAssistantMessage('never')), second = gate(fauxAssistantMessage('never')), requests: string[][] = [], inputs = [later('a'), later('b'), later('c')];
  const { session, reopen } = await sessionFixture(t, { settings: { followUpMode: ONE }, replies: [held.reply, fauxAssistantMessage('answer a'), second.reply, ...['b', 'c'].map(id => seen(requests, fauxAssistantMessage(`answer ${id}`)))] });
  await session.submit(prompt('first'));
  await held.entered;
  for (const input of inputs) await session.submit(input);
  await session.abort();
  await second.entered;
  const next = await reopen('reload');
  for (const input of inputs) assert.equal(await next.session.submit(input), 'duplicate');
  await next.until(event => settled(event) && !next.session.queued.length);
  assert.deepEqual(requests, [['first', 'a', 'b'], ['first', 'a', 'b', 'c']]);
  assert.deepEqual((await rows(next.store)).filter(row => row !== 'assistant: '), ['user: first', 'user: a', 'assistant: answer a', 'user: b', 'assistant: answer b', 'user: c', 'assistant: answer c']);
});

for (const first of ['an input', 'a command']) test(`${first} that comes after a close by stop does not change the order`, async t => {
  const held = gate(fauxAssistantMessage('never')), requests: string[][] = [];
  const { session, reopen } = await sessionFixture(t, { waits: true, settings: { steeringMode: ALL, followUpMode: ALL }, replies: [held.reply, ...['a', 'b', 'c'].map(text => seen(requests, fauxAssistantMessage(text)))] });
  session.resume();
  await session.submit(prompt('first'));
  await held.entered;
  for (const input of [later('a'), later('b')]) await session.submit(input);
  const next = await reopen('stop');
  if (first === 'a command') await next.session.recordCommand({ id: 'c', role: 'bashExecution', command: 'ls', output: 'files', exitCode: 0, cancelled: false, truncated: false, timestamp: 1 });
  await next.session.submit(later('new'));
  assert.deepEqual(next.session.queued.map(({ id }) => id), ['b', 'new']);
  next.session.resume();
  await next.until(event => settled(event) && !next.session.queued.length);
  assert.deepEqual(requests.map(texts => texts.filter(text => !text.includes('files'))), [['first', 'a'], ['first', 'a', 'b', 'new']]);
});

test('no queued input joins a prompt that goes on without its compaction', async t => {
  const summary = gate(fauxAssistantMessage([], { stopReason: 'error', errorMessage: 'no summary' })), requests: string[][] = [];
  let due = false;
  const { session, until, events, faux, notices } = await twoAnswers(t, { parts: { idleCompactionDue: async () => due } });
  due = true;
  faux.setResponses([summary.reply, ...['p', 'a', 'b'].map(text => seen(requests, fauxAssistantMessage(text)))]);
  const from = events.length;
  await session.submit(prompt('p'));
  await summary.entered;
  for (const input of [later('a'), later('b')]) await session.submit(input);
  summary.open();
  await until(event => settled(event) && !session.queued.length, from);
  assert.deepEqual(requests.map(texts => texts.slice(texts.indexOf('p'))), [['p'], ['p', 'a'], ['p', 'a', 'b']]);
  assert.equal(notices.length, 1);
});

for (const [mode, expected] of [[ONE, [['s1'], ['s2'], ['f1'], ['f2']]], [ALL, [['s1', 's2'], ['f1', 'f2']]]] as const) test(`follow-ups wait for the answers of the steers: ${mode}`, async t => {
  const held = gate(fauxAssistantMessage('one')), requests: string[][] = [];
  const { session, until, events } = await sessionFixture(t, { settings: { steeringMode: mode, followUpMode: mode }, replies: [held.reply, ...expected.map(() => seen(requests, fauxAssistantMessage('next')))] });
  await session.submit(prompt('p'));
  await held.entered;
  const queues: string[][] = [], inputs = [later('f1'), steer('s1'), later('f2'), steer('s2')];
  session.subscribe(event => { if (event.type === 'queue') queues.push(event.inputs.map(({ id, mode }) => `${mode} ${id}`)); });
  for (const input of inputs) await session.submit(input);
  assert.deepEqual(await modes(session), ['held', 'steer', 'held', 'steer']);
  assert.deepEqual(session.queued, inputs);
  held.open();
  await until(event => settled(event) && !session.queued.length);
  let sent = ['p'];
  assert.deepEqual(requests, expected.map(ids => sent = [...sent, ...ids]));
  // One event for each change that the page can see.
  const shown = ['followUp f1', 'steer s1', 'followUp f2', 'steer s2'];
  let left: string[] = shown;
  assert.deepEqual(queues, [...shown.map((_, at) => shown.slice(0, at + 1)), ...expected.map(ids => left = left.filter(name => !ids.some(id => name.endsWith(` ${id}`))))]);
  assert.equal(events.filter(settled).length, 1);
});

test('durable stores and reads back an input with the mode that holds it', async t => {
  const held = gate(fauxAssistantMessage('never')), requests: string[][] = [];
  const { session, reopen } = await sessionFixture(t, { waits: true, replies: [held.reply, ...['b', 'a'].map(text => seen(requests, fauxAssistantMessage(text)))] });
  session.resume();
  await session.submit(prompt('p'));
  await held.entered;
  for (const input of [later('a'), steer('b')]) await session.submit(input);
  const next = await reopen('stop');
  assert.deepEqual(await modes(next.session), ['held', 'steer']);
  assert.deepEqual(next.session.queued, [later('a'), steer('b')]);
  assert.deepEqual([next.session.running, next.session.working], [false, true]);
  next.session.resume();
  await next.until(event => settled(event) && !next.session.queued.length);
  assert.deepEqual(requests, [['p', 'b'], ['p', 'b', 'a']]);
});

test('a steer that is taken back frees the follow-ups, and a held one comes back with its mode', async t => {
  const held = gate(fauxAssistantMessage('one')), requests: string[][] = [];
  const { session, until } = await sessionFixture(t, { replies: [held.reply, seen(requests, fauxAssistantMessage('two'))] });
  await session.submit(prompt('p'));
  await held.entered;
  for (const input of [later('a'), later('b'), steer('c')]) await session.submit(input);
  assert.deepEqual(await session.withdraw(['a']), [later('a')]);
  assert.deepEqual(await modes(session), ['held', 'steer']);
  assert.deepEqual(await session.withdraw(['c']), [steer('c')]);
  assert.deepEqual(await modes(session), ['followUp']);
  held.open();
  await until(event => settled(event) && !session.queued.length);
  assert.deepEqual(requests, [['p', 'b']]);
});

test('follow-ups go on after a run that fails', async t => {
  const requests: string[][] = [], failure = () => fauxAssistantMessage([], { stopReason: 'error', errorMessage: 'bad request' });
  for (const [replies, expected] of [[[failure()], [['p', 'b', 'a']]], [[failure(), failure()], []]] as const) {
    requests.length = 0;
    const first = gate(fauxAssistantMessage('one')), { session, until, events } = await sessionFixture(t, { settings: { retry: { enabled: false } }, replies: [first.reply, ...replies, seen(requests, fauxAssistantMessage('done'))] });
    await session.submit(prompt('p'));
    await first.entered;
    for (const input of [later('a'), steer('b')]) await session.submit(input);
    first.open();
    await until(event => settled(event) && !session.queued.length);
    assert.deepEqual([requests, session.working, await modes(session)], [expected, false, []]);
    assert.deepEqual(events.filter(settled), [{ type: 'agent_settled', aborted: false, ...(expected.length ? {} : { failure: { reason: 'model_error', text: 'bad request' } }) }]);
  }
});

test('a failed run says why, also when its last held prompt is withdrawn before it starts', async t => {
  const first = gate(fauxAssistantMessage('one')), failure = () => fauxAssistantMessage([], { stopReason: 'error', errorMessage: 'bad request' });
  const { session, until, events, faux } = await sessionFixture(t, { settings: { retry: { enabled: false } }, replies: [first.reply, failure(), fauxAssistantMessage('no')] });
  await session.submit(prompt('p'));
  await first.entered;
  for (const input of [later('a'), steer('b')]) await session.submit(input);
  session.subscribe(event => { if (event.type === 'turn_end' && event.message.role === 'assistant' && event.message.stopReason === 'error') void session.withdraw(['a']); });
  first.open();
  await until(settled);
  assert.deepEqual([events.filter(settled), session.queued, faux.getPendingResponseCount()], [[{ type: 'agent_settled', aborted: false, failure: { reason: 'model_error', text: 'bad request' } }], [], 1]);
});

for (const stops of [false, true]) test(`follow-ups do not stay behind runs that make no request${stops ? ', also after a Stop' : ''}`, async t => {
  const held = gate(fauxAssistantMessage('one')), { session, store, until, models, faux } = await sessionFixture(t, { replies: [held.reply] });
  await session.submit(prompt('p'));
  await held.entered;
  for (const input of [later('a'), steer('b')]) await session.submit(input);
  models.unregisterProvider(faux.provider);
  if (stops) await session.abort(); else held.open();
  await until(event => settled(event) && !session.queued.length);
  assert.deepEqual([faux.state.callCount, session.working, await modes(session)], [1, false, []]);
  assert.deepEqual((await rows(store)).filter(row => row.startsWith('user')), ['user: p', 'user: b', 'user: a']);
});

for (const fails of [false, true]) test(`a compaction with a queue starts the first input alone${fails ? ', also when it fails' : ''}`, async t => {
  const held = gate(fauxAssistantMessage('never')), summary = gate(fails ? fauxAssistantMessage([], { stopReason: 'error', errorMessage: 'no summary' }) : fauxAssistantMessage('the summary')), requests: string[][] = [];
  const { session, until, events, faux } = await twoAnswers(t);
  faux.setResponses([held.reply, summary.reply, ...['c', 'a', 'b'].map(text => seen(requests, fauxAssistantMessage(text)))]);
  await session.submit(prompt('p'));
  await held.entered;
  const inputs = [later('a'), later('b'), steer('c')];
  for (const input of inputs) await session.submit(input);
  const from = events.length, compacted = fails ? assert.rejects(session.compact(), /no summary/) : session.compact();
  await summary.entered;
  assert.deepEqual([session.queued, await modes(session)], [inputs, ['held', 'held', 'held']]);
  summary.open();
  await compacted;
  await until(event => settled(event) && !session.queued.length, from);
  assert.deepEqual(requests.map(texts => texts.slice(texts.indexOf('p') + 1)), [['c'], ['c', 'a'], ['c', 'a', 'b']]);
  assert.deepEqual([session.working, await modes(session)], [false, []]);
});

test('withdraw gives back typed text and the same id stays withdrawn', async t => {
  const held = gate(fauxAssistantMessage('one'));
  const { session, store, until, events } = await sessionFixture(t, { replies: [held.reply], parts: { loadContext: async () => ({ files: [], skills: [], templates: [], problems: [], expand: text => text.replace('/x', 'expanded') }) } });
  await session.submit(prompt('first', '/x', { literal: true }));
  await held.entered;
  await session.submit(prompt('second', '/x', { topic: 't', attachments: ['f'] }));
  const [back] = await session.withdraw(['second', 'first', 'none']);
  assert.deepEqual(back, { type: 'user', id: 'second', mode: 'followUp', text: '/x', modelText: 'expanded', images: [], topic: 't', attachments: ['f'] });
  assert.deepEqual(await session.withdraw(['second']), []);
  assert.equal(await session.submit(prompt('second')), 'duplicate');
  held.open();
  await until(settled);
  assert.deepEqual(await rows(store), ['user: /x', 'assistant: one']);
  assert.deepEqual(events.filter(event => event.type === 'queue').map(event => event.inputs.length), [1, 0]);
});

test('commit, append and a command write entries and start no run', async t => {
  const requests: string[][] = [];
  const { session, store, until, events, faux } = await sessionFixture(t, { replies: [seen(requests, fauxAssistantMessage('ok'))] });
  const ids = await session.commit([{ type: 'koa.a', data: 1 }, { type: 'koa.b', data: { x: 2 } }]);
  assert.equal(ids.length, 2);
  const note = await session.append('koa.note', null, 'for the model');
  assert.equal('details' in ((await store.entries([note]))[0] ?? {}), false);
  await session.recordCommand({ id: 'c', role: 'bashExecution', command: 'ls', output: 'files', exitCode: 0, cancelled: false, truncated: false, timestamp: 1, topic: 't' });
  await session.setName('new name');
  assert.equal(events.filter(event => event.type === 'entry').length, 5);
  assert.ok(events.some(event => event.type === 'session_info_changed' && event.name === 'new name'));
  assert.equal(faux.state.callCount, 0);
  await session.submit(prompt('p'));
  await until(settled);
  assert.deepEqual(requests, [['for the model', 'Ran `ls`\n```\nfiles\n```', 'p']]);
  assert.deepEqual((await store.entries(ids)).map(entry => entry.type === 'custom' && entry.data), [1, { x: 2 }]);
});

test('model text appended in a run is placed by an abort and survives a reload', async t => {
  const held = gate(fauxAssistantMessage('never')), again = gate(fauxAssistantMessage('done'));
  const { session, reopen, faux } = await sessionFixture(t, { replies: [held.reply] });
  await session.submit(prompt('p'));
  await held.entered;
  const placed = session.append('koa.note', null, 'one');
  await session.abort();
  assert.ok(await placed > 0);
  faux.appendResponses([again.reply, fauxAssistantMessage('done')]);
  await session.submit(prompt('q'));
  await again.entered;
  const cut = assert.rejects(session.append('koa.note', null, 'two'));
  const next = await reopen();
  await cut;
  await next.until(settled);
  assert.equal((await next.store.since(0)).filter(entry => entry.type === 'custom_message' && entry.customType === 'koa.note').length, 2);
});

test('close with reload goes on with the run; stop does not', async t => {
  const signals: boolean[] = [], started = signalled();
  const slow = tool('slow', (_text, signal) => new Promise((resolve, reject) => {
    if (signals.length) return resolve('second try');
    started.resolve();
    signal?.addEventListener('abort', () => { signals.push(isClosing(signal)); reject(Error('cut')); });
  }), 'safe');
  const { session, reopen } = await sessionFixture(t, { extensions: [slow], replies: [call('slow'), fauxAssistantMessage('done')] });
  await session.submit(prompt('p'));
  await started.promise;
  const next = await reopen('reload');
  await next.until(settled);
  assert.deepEqual(signals, [true]);
  assert.deepEqual(await rows(next.store), ['user: p', 'assistant: ', 'toolResult: second try', 'assistant: done']);
  const held = gate(fauxAssistantMessage('never'));
  next.faux.setResponses([held.reply]);
  await next.session.submit(prompt('q'));
  await held.entered;
  const last = await next.reopen('stop');
  assert.equal(last.session.working, false);
  assert.equal(last.faux.state.callCount, 3);
});

test('a plugin that ends its stream at the shutdown does not end a reloaded run', async t => {
  const stream = new AbortController(), entered = signalled(), order: string[] = [];
  const { session, reopen } = await sessionFixture(t, {
    replies: [async (_context, options) => {
      entered.resolve();
      const error = await new Promise<string>(resolve => { stream.signal.addEventListener('abort', () => resolve('bridge ended')); options?.signal?.addEventListener('abort', () => resolve('closed')); });
      order.push(error);
      return fauxAssistantMessage([], { stopReason: 'error', errorMessage: error });
    }, fauxAssistantMessage('done')],
    plugins: { bind: () => ({ ...bare(), shutdown: async () => { order.push('shutdown'); stream.abort(); } }) },
  });
  await session.submit(prompt('p'));
  await entered.promise;
  const next = await reopen('reload');
  assert.deepEqual(order.slice(0, 2), ['closed', 'shutdown']);
  assert.equal(await next.session.submit(prompt('p')), 'duplicate');
  await next.until(settled);
  assert.deepEqual(await rows(next.store), ['user: p', 'assistant: done']);
});

test('a failed open leaves the file free and the work stored', async t => {
  const held = gate(fauxAssistantMessage('never')), order: string[] = [];
  let fails = false;
  const one = await sessionFixture(t, { replies: [held.reply, fauxAssistantMessage('done')], plugins: { bind: () => ({ ...bare(), start: async () => { if (fails) throw Error('bad plugin'); }, shutdown: async reason => { order.push(reason); } }) } });
  await one.session.submit(prompt('p'));
  await held.entered;
  fails = true;
  await assert.rejects(one.reopen('reload'), /bad plugin/);
  fails = false;
  assert.deepEqual(order, ['reload', 'stop']);
  const next = await one.reopen('reload');
  await next.until(settled);
  assert.deepEqual(await rows(next.store), ['user: p', 'assistant: done']);
});

test('a drain waits for the running tool, holds the next request and lets it go', async t => {
  const started = signalled(), finish = signalled();
  const { session, until, faux, events } = await sessionFixture(t, { extensions: [tool('slow', async () => { started.resolve(); await finish.promise; return 'ok'; })], replies: [call('slow'), fauxAssistantMessage('done')] });
  await session.submit(prompt('p'));
  await started.promise;
  const drain = session.drain();
  assert.deepEqual(drain.holds(), ['slow']);
  finish.resolve();
  await drain.safe;
  assert.deepEqual(drain.holds(), []);
  assert.equal(faux.state.callCount, 1);
  assert.equal(events.some(settled), false);
  assert.equal(await session.submit(prompt('q')), 'accepted');
  faux.appendResponses([fauxAssistantMessage('again')]);
  drain.release();
  await until(settled);
  assert.equal(faux.state.callCount, 3);
});

test('a drained session closes and goes on after the reload', async t => {
  const { session, reopen, faux } = await sessionFixture(t, { replies: [fauxAssistantMessage('done')] });
  const drain = session.drain();
  await drain.safe;
  await session.submit(prompt('p'));
  const next = await reopen('reload');
  await next.until(settled);
  assert.equal(faux.state.callCount, 1);
  assert.deepEqual(await rows(next.store), ['user: p', 'assistant: done']);
});

test('an answer cut in a tool call goes on with one settled event', async t => {
  const { session, until, events, store, notices } = await sessionFixture(t, { extensions: [echo], replies: [call('echo', 'x', 'length'), fauxAssistantMessage('done')] });
  await session.submit(prompt('p'));
  await until(settled);
  assert.deepEqual((await rows(store)).at(-1), 'assistant: done');
  assert.match((await rows(store))[2] ?? '', /toolResult: .*output token limit/);
  assert.deepEqual([events.filter(settled).length, events.filter(event => event.type === 'agent_start').length], [1, 1]);
  assert.deepEqual(notices, []);
});

test('a cut answer goes on before a queued follow-up and in the run after a stop', async t => {
  const first = gate(fauxAssistantMessage(fauxToolCall('echo', {}), { stopReason: 'length' })), requests: string[][] = [], never = gate(fauxAssistantMessage('never'));
  const { session, until, events, faux, store } = await sessionFixture(t, { extensions: [echo], replies: [first.reply, seen(requests, fauxAssistantMessage('a done')), fauxAssistantMessage('b done')] });
  await session.submit(prompt('a'));
  await first.entered;
  await session.submit(prompt('b', 'b', { mode: 'followUp' }));
  first.open();
  await until(settled);
  assert.deepEqual(requests, [['a']]);
  assert.match((await rows(store))[2] ?? '', /toolResult: .*output token limit/);
  faux.setResponses([never.reply, call('echo', 'x', 'length'), fauxAssistantMessage('d done')]);
  const from = events.length;
  await session.submit(prompt('c'));
  await never.entered;
  await session.submit(prompt('d'));
  await session.abort();
  await until(event => settled(event) && 'aborted' in event && !event.aborted, from);
  assert.equal((await rows(store)).at(-1), 'assistant: d done');
});

test('three cut answers in a row stop with a notice', async t => {
  const { session, until, faux, notices, reopen } = await sessionFixture(t, { extensions: [echo], replies: [1, 2, 3, 4].map(() => call('echo', 'x', 'length')) });
  await session.submit(prompt('p'));
  await until(settled);
  assert.equal(faux.state.callCount, 3);
  assert.match(notices[0]?.message ?? '', /output limit/);
  await reopen();
  assert.equal(faux.state.callCount, 3);
});

test('compact reports nothing to compact, a summary and a stop', async t => {
  const { session, until, events, faux } = await sessionFixture(t, { settings: { compaction: { keepRecentTokens: 1 } }, replies: [fauxAssistantMessage('one')] });
  await session.submit(prompt('p', 'words '.repeat(200)));
  await until(settled);
  faux.setResponses([fauxAssistantMessage('two')]);
  const from = events.length;
  await session.submit(prompt('q', 'words '.repeat(200)));
  await until(settled, from);
  faux.setResponses([fauxAssistantMessage('the summary')]);
  await session.compact('short');
  assert.ok(events.some(event => event.type === 'entry' && event.entry.type === 'compaction' && event.entry.summary.includes('the summary')));
});

test('a compaction with nothing to do is an error, and a stop or a plugin cancels one', async t => {
  let declines = false;
  const plugin = defineExtension({ name: 'plugin', hooks: [hook(CompactionTask, { beforeCompact: async () => declines ? { kind: 'decline' } : undefined })] });
  const { session, until, events, faux, notices } = await sessionFixture(t, { extensions: [plugin], settings: { compaction: { keepRecentTokens: 5000 } }, replies: [fauxAssistantMessage('one')] });
  const compact = async () => {
    const from = events.length;
    let error = '';
    await session.compact().catch((failed: Error) => { error = failed.message; });
    // The event comes before compact() settles.
    return { error, events: events.slice(from).flatMap(event => event.type === 'compaction_start' ? [event.reason] : event.type === 'compaction_end' ? [[event.aborted, event.errorMessage, !!event.result]] : []) };
  };
  await session.submit(prompt('p'));
  await until(settled);
  assert.deepEqual(await compact(), { error: 'Nothing to compact (session too small)', events: ['manual', [false, 'Compaction failed: Nothing to compact (session too small)', false]] });
  const from = events.length;
  faux.setResponses([fauxAssistantMessage('two')]);
  await session.submit(prompt('q', 'words '.repeat(5000)));
  await until(settled, from);
  declines = true;
  assert.deepEqual(await compact(), { error: 'Compaction cancelled', events: ['manual', [true, undefined, false]] });
  declines = false;
  const summary = gate(fauxAssistantMessage('the summary'));
  faux.setResponses([summary.reply]);
  const stopped = compact();
  await summary.entered;
  await session.abort();
  assert.deepEqual(await stopped, { error: 'Compaction cancelled', events: ['manual', [true, undefined, false]] });
  faux.setResponses([fauxAssistantMessage('the summary')]);
  assert.deepEqual(await compact(), { error: '', events: ['manual', [false, undefined, true]] });
  assert.deepEqual(await compact(), { error: 'Already compacted', events: ['manual', [false, 'Compaction failed: Already compacted', false]] });
  assert.deepEqual(notices, []);
});

test('a stop of a compaction that a reload continued is no error', async t => {
  const first = gate(fauxAssistantMessage('cut')), second = gate(fauxAssistantMessage('the summary'));
  const { session, until, faux, reopen } = await sessionFixture(t, { settings: { compaction: { keepRecentTokens: 1 } }, replies: [fauxAssistantMessage('one'), first.reply] });
  await session.submit(prompt('p'));
  await until(settled);
  const compacted = session.compact().catch(() => {});
  await first.entered;
  faux.setResponses([second.reply]);
  const next = await reopen();
  await compacted;
  await second.entered;
  await next.session.abort();
  const end = await next.until(event => event.type === 'compaction_end');
  assert.ok(end.type === 'compaction_end' && end.aborted && !end.errorMessage);
});

test('an automatic compaction with nothing to do gives no event', async t => {
  let asked = 0;
  const { session, until, events, notices } = await sessionFixture(t, { replies: [fauxAssistantMessage('one'), fauxAssistantMessage('two')], parts: { idleCompactionDue: async () => { asked++; return true; } } });
  for (const id of ['p', 'q']) { const from = events.length; await session.submit(prompt(id)); await until(settled, from); }
  assert.ok(asked);
  assert.deepEqual(events.filter(({ type }) => type.startsWith('compaction')), []);
  assert.deepEqual(notices, []);
});

test('an idle session compacts after the prompt is stored and before its request', async t => {
  let due = false;
  const requests: string[][] = [];
  const { session, until, events, faux } = await sessionFixture(t, { settings: { compaction: { keepRecentTokens: 1, enabled: false } }, replies: [fauxAssistantMessage('one')], parts: { idleCompactionDue: async ({ lastAssistant }) => { assert.equal(typeof lastAssistant, due ? 'number' : 'undefined'); return due; } } });
  await session.submit(prompt('p', 'old '.repeat(200)));
  await until(settled);
  due = true;
  faux.setResponses([fauxAssistantMessage('the summary'), seen(requests, fauxAssistantMessage('two'))]);
  const from = events.length;
  await session.submit(prompt('q'));
  await until(settled, from);
  const order = events.slice(from).flatMap(event => event.type === 'entry' ? [event.entry.type] : []);
  assert.deepEqual(order.filter(type => type !== 'message'), ['compaction']);
  assert.equal(requests[0]?.at(-1), 'q');
  assert.equal(requests[0]?.some(text => text.startsWith('old')), false);
});

test('counts reads only what is new at each call', async t => {
  const { session, until, events, faux } = await sessionFixture(t, { extensions: [echo], replies: [call(), fauxAssistantMessage('done')] });
  await session.submit(prompt('p'));
  await until(settled);
  const [first, same] = await Promise.all([session.counts(), session.counts()]);
  assert.deepEqual(first, { user: 1, assistant: 2, toolCalls: 1, toolResults: 1, total: 4 });
  assert.deepEqual(same, first);
  const usage = await session.usage();
  assert.ok(usage.total.total > 0 && usage.tokens);
  faux.setResponses([fauxAssistantMessage('more')]);
  const from = events.length;
  await session.submit(prompt('q'));
  await until(settled, from);
  assert.equal((await session.counts()).total, 6);
});

test('the model and thinking level are stored in the session only', async t => {
  const models = [{ id: 'one' }, { id: 'two', reasoning: true }], settings = { defaultProvider: 'faux', defaultModel: 'one', defaultThinkingLevel: 'medium' };
  const { session, models: runtime, events, reopen, faux, dirs } = await sessionFixture(t, { models, settings });
  const files = async () => [await readFile(join(dirs.config, 'settings.json'), 'utf8'), await readdir(dirs.config)];
  const before = await files();
  assert.equal(session.model?.id, 'one');
  const two = runtime.getModel(faux.provider ?? '', 'two');
  assert.ok(two);
  await session.setModel(two);
  assert.equal(session.thinking, 'medium');
  await session.setThinking('high');
  assert.deepEqual(events.flatMap(event => event.type === 'model_changed' ? [[event.previous?.id, event.model.id]] : []), [['one', 'two']]);
  assert.deepEqual([session.model?.id, session.thinking], ['two', 'high']);
  assert.ok(events.some(event => event.type === 'thinking_level_changed' && event.level === 'high'));
  const next = await reopen('stop');
  assert.deepEqual([next.session.model?.id, next.session.thinking, next.notices], ['two', 'high', []]);
  assert.deepEqual(await files(), before);
});

test('a model change takes the level of the model, then the default, then the present one', async t => {
  const models = [{ id: 'one', reasoning: true }, { id: 'two', reasoning: true }, { id: 'plain' }];
  for (const [settings, expected] of [
    [{ defaultThinkingLevel: 'low', modelThinkingLevels: { 'faux/two': 'medium' } }, ['medium', 'low', 'off']],
    [{ defaultThinkingLevel: 'low' }, ['low', 'low', 'off']],
    [{}, ['high', 'high', 'off']],
  ] as const) {
    const { session, models: runtime } = await sessionFixture(t, { models, settings }), levels: string[] = [];
    await session.setThinking('high');
    for (const id of ['two', 'one', 'plain']) {
      const next = runtime.getModel('faux', id);
      assert.ok(next);
      await session.setModel(next);
      levels.push(session.thinking);
    }
    assert.deepEqual(levels, expected);
  }
});

test('a model that is missing gives a notice with the reason and the model in use', async t => {
  for (const [settings, plan, reason] of [
    [{ defaultProvider: 'claude-bridge', defaultModel: 'opus' }, {}, /claude-bridge\/opus was not available: its provider claude-bridge was not registered.*opened with faux\//],
    [{ defaultProvider: 'faux', defaultModel: 'gone' }, {}, /faux\/gone was not available: the model was unknown.*opened with faux\//],
    [{}, { model: 'claude-bridge/opus' }, /claude-bridge\/opus was not available: its provider claude-bridge was not registered/],
  ] as const) {
    const { notices, dirs } = await sessionFixture(t, { settings, plan });
    assert.equal(notices.length, 1);
    assert.match(notices[0]?.message ?? '', reason);
    if (/registered/.test(reason.source)) assert.ok(notices[0]?.message.includes(join(dirs.config, 'settings.json')));
  }
});

test('memory gets the session and ends before the harness', async t => {
  const order: string[] = [];
  const { session } = await sessionFixture(t, { plugins: {
    memory: async host => { assert.deepEqual(await host.ledger(), []); return { extensions: [], commands: [{ name: 'om', description: '', run: async () => {} }], shutdown: async () => { await host.append('om.last', 1); order.push('memory'); } }; },
    bind: () => ({ ...bare(), shutdown: async () => { order.push('plugins'); } }),
  } });
  assert.deepEqual(session.commands.map(({ name }) => name), ['om']);
  await session.close('reload');
  assert.deepEqual(order, ['memory', 'plugins']);
});

const kinds = async (store: Store) => (await store.since(0)).flatMap(entry => entry.type === 'message' ? entry.message.role === 'system' ? [] : [entry.message.role === 'assistant' && !entry.message.model ? 'mark' : entry.message.role] : entry.type === 'custom_message' ? ['custom'] : entry.type === 'custom' ? [entry.customType] : [entry.type]);

test('an abort in two tools is marked after their results and before the queue', async t => {
  const started = [signalled(), signalled()], late = signalled();
  const quick = tool('quick', (_text, signal) => new Promise((_resolve, reject) => { signal?.addEventListener('abort', () => reject(Error('cut'))); started[0]?.resolve(); }));
  const slow = tool('slow', (_text, signal) => new Promise(resolve => { signal?.addEventListener('abort', () => { void late.promise.then(() => resolve('late')); setImmediate(late.resolve); }); started[1]?.resolve(); }));
  const { session, store, until, events } = await sessionFixture(t, { extensions: [quick, slow], replies: [
    fauxAssistantMessage([fauxToolCall('quick', { text: '' }), fauxToolCall('slow', { text: '' })], { stopReason: 'toolUse' }), fauxAssistantMessage('done')] });
  await session.submit(prompt('p'));
  await Promise.all(started.map(({ promise }) => promise));
  await session.submit(notice('report', 'report', { topic: 'aaaaaaaa' }));
  await session.abort();
  await until(settled, events.findIndex(event => event.type === 'entry' && event.entry.type === 'custom_message'));
  assert.deepEqual(events.filter(settled).length, 2);
  assert.equal((await store.items()).find(({ kind }) => kind === 'notice')?.starts, true);
  assert.deepEqual(await kinds(store), ['user', 'assistant', 'toolResult', 'toolResult', 'mark', 'custom', 'assistant']);
  await session.abort();
  assert.equal((await kinds(store)).filter(kind => kind === 'mark').length, 1);
});

test('an abort in a stream with a stored partial needs no mark', async t => {
  const { session, store, until } = await sessionFixture(t, { tokensPerSecond: 200, replies: [fauxAssistantMessage('word '.repeat(2000))] });
  await session.submit(prompt('p'));
  await until(event => event.type === 'message_update');
  await session.abort();
  assert.deepEqual(await kinds(store), ['user', 'assistant']);
});

test('a stop in a tool is marked once over a reopen', async t => {
  const started = signalled();
  const { session, reopen } = await sessionFixture(t, { extensions: [tool('wait', (_text, signal) => new Promise((_resolve, reject) => { signal?.addEventListener('abort', () => reject(Error('cut'))); started.resolve(); }))], replies: [call('wait'), fauxAssistantMessage('done')] });
  await session.submit(prompt('p'));
  await started.promise;
  const next = await reopen('stop');
  await next.session.submit(prompt('q'));
  await next.until(settled);
  assert.deepEqual(await kinds(next.store), ['user', 'assistant', 'toolResult', 'mark', 'user', 'assistant']);
});

test('a storage fault rejects each call and is told once', async t => {
  const { session, store, events } = await sessionFixture(t);
  store.storage.commit = () => Promise.reject(Error('disk full'));
  await assert.rejects(session.commit([{ type: 'koa.a', data: 1 }]), /disk full/);
  await assert.rejects(session.append('koa.a', 1));
  await assert.rejects(session.submit(prompt('p')));
  assert.deepEqual(events.filter(event => event.type === 'failed').map(event => event.message), ['disk full']);
});

const EXITS = { unsent: ['p'], submitted: ['p'], request: ['p'], stream: ['p'], safe: ['p'], unsafe: ['p'], cut: ['p'], compaction: ['old', 'p'], summary: ['old', 'p'], uncompacted: ['old', 'p'], queued: ['p', 'q', 'r'], stopped: ['p', 'q', 'r', 's'], held: ['p', 'q', 'r'], steered: ['p', 'q', 'r'], compacting: ['old', 'p', 'q', 'r'] };
for (const [at, ids] of Object.entries(EXITS)) {
  test(`an exit loses and doubles no input: ${at}`, async t => {
    const dir = await mkdtemp('/tmp/koa-session-exit-');
    const code = await new Promise(resolve => { execFile(process.execPath, ['--experimental-import-text', join(import.meta.dirname, 'testdata/session-exit.ts'), dir, at], error => resolve(error?.code ?? 0)); });
    assert.equal(code, 9);
    const { session, store, until, events, notices } = await sessionFixture(t, {
      dir, waits: true, settings: { compaction: { keepRecentTokens: 1 }, retry: { enabled: false } }, extensions: [tool('safe', () => 'again', 'safe'), tool('unsafe', () => 'again')], replies: [...at === 'summary' ? [fauxAssistantMessage([], { stopReason: 'error', errorMessage: 'no summary' })] : [], ...Array.from({ length: 6 }, () => fauxAssistantMessage('done'))],
    });
    assert.equal(session.running, at !== 'unsent' && at !== 'compacting');
    session.resume();
    const answers = await Promise.all(ids.map(id => session.submit(prompt(id))));
    assert.deepEqual(answers, ids.map(() => at === 'unsent' ? 'accepted' : 'duplicate'));
    if (session.working || session.queued.length || !events.some(settled)) await until(event => settled(event) && !session.working && !session.queued.length);
    if (at === 'compacting') {
      const done = await until(event => event.type === 'entry' && event.entry.type === 'compaction');
      assert.ok(done.type === 'entry' && done.entry.type === 'compaction');
      assert.equal(done.entry.summary, 'done\n\n<read-files>\na.txt\n</read-files>');
    }
    const entries = await rows(store);
    for (const id of ids) assert.equal(entries.filter(row => row === `user: ${id}`).length, 1);
    assert.equal(entries.at(-1), 'assistant: done');
    if (at === 'stopped') assert.deepEqual(entries.filter(row => row !== 'assistant: '), ['user: p', 'user: r', 'assistant: done', 'user: q', 'assistant: done', 'user: s', 'assistant: done']);
    if (['held', 'steered', 'compacting'].includes(at)) assert.deepEqual([entries.filter(row => /user: [qr]/.test(row)), await modes(session)], [['user: r', 'user: q'], []]);
    assert.deepEqual(events.filter(settled), [{ type: 'agent_settled', aborted: false }]);
    assert.deepEqual(events.filter(({ type }) => type === 'failed'), []);
    assert.deepEqual(notices.map(({ message }) => message.replace(/: .*/, '')), at === 'summary' || at === 'uncompacted' ? ['The session was not compacted'] : []);
    const results = entries.filter(row => row.startsWith('toolResult'));
    if (at === 'safe') assert.deepEqual([results, await readFile(join(dir, 'effects'), 'utf8')], [['toolResult: again'], 'safe\n']);
    if (at === 'unsafe') { assert.equal(results.length, 1); assert.doesNotMatch(results[0] ?? '', /again/); }
  });
}

const INTERRUPTS = { called: ['q followUp'], request: [], stream: [], compaction: [], compacting: ['q followUp', 'r steer'], queued: ['q followUp', 'r steer'], stopped: ['q followUp', 's followUp'], held: ['q followUp', 'r steer'] };
const PlaceDoc = defineDoc<{ at?: string }>({ kind: 'test.place', version: 1, scope: 'conversation', history: 'latest', fork: 'initial', initial: () => ({}), checkpointWhen: () => true });
const queue = ({ queued }: Session) => queued.map(({ id, mode }) => `${id} ${mode}`);
for (const [at, waiting] of Object.entries(INTERRUPTS)) test(`interrupt() ends the stored work of an exit, and the queue waits for the user: ${at}`, async t => {
  const dir = await mkdtemp('/tmp/koa-session-exit-'), requests: string[][] = [];
  let ran = 0;
  const options = (): FixtureOptions => ({ waits: true, settings: { compaction: { keepRecentTokens: 1 } }, extensions: [tool('safe', () => { ran++; return 'again'; }, 'safe')], replies: Array.from({ length: 6 }, () => seen(requests, fauxAssistantMessage('done'))) });
  const code = await new Promise(resolve => { execFile(process.execPath, ['--experimental-import-text', join(import.meta.dirname, 'testdata/session-exit.ts'), dir, at], error => resolve(error?.code ?? 0)); });
  assert.equal(code, 9);
  const one = await sessionFixture(t, { dir, ...options() }), { session, store, events, notices } = one, stored = session.running, root = await session.harness.root(BACKGROUND_CONTEXT);
  // The file after each commit is one that an exit can leave: the first has the mark and the stored work.
  const files: string[] = [], commit = session.harness.commit.bind(session.harness);
  session.harness.commit = async (...args) => { const done = await commit(...args), file = join(dir, `cut-${files.length}.sqlite`); files.push(file); await copyFile(one.file, file); return done; };
  assert.equal(await session.interrupt(async (tx, conversation) => { (await tx.doc(PlaceDoc, conversation)).at = 'new'; }), true);
  session.harness.commit = commit;
  session.resume();
  await assert.rejects(session.interrupt(async () => {}), /has started/);
  await turns();
  const entries = await rows(store), quiet = async (of: Session) => [requests.length, ran, of.waits, of.working, of.running, queue(of), (await of.harness.inspect(BACKGROUND_CONTEXT)).tasks.length];
  assert.deepEqual(await quiet(session), [0, 0, true, false, false, waiting, 0]);
  assert.deepEqual([events.filter(settled), events.flatMap(event => event.type === 'queue' ? [event.inputs.length] : []), notices], [stored ? [{ type: 'agent_settled', aborted: true }] : [], [waiting.length], []]);
  assert.deepEqual(events.flatMap(event => event.type === 'compaction_end' ? [event.aborted] : []), at === 'compacting' || at === 'compaction' ? [true] : []);
  if (at === 'called') assert.match(entries.find(row => row.startsWith('toolResult')) ?? '', /^toolResult: Tool safe was interrupted/);
  assert.ok(files.length);
  for (const file of files) {
    const cut = await sessionFixture(t, { ...options(), file });
    cut.session.resume();
    await turns();
    assert.deepEqual([await quiet(cut.session), await rows(cut.store), await cut.session.harness.snapshot(PlaceDoc, root.id, BACKGROUND_CONTEXT)], [[0, 0, true, false, false, waiting, 0], entries, { at: 'new' }]);
  }
  // A report waits too, also over a new start. The user takes the old prompts back, and the report goes first.
  assert.equal(await session.submit(notice('n')), 'accepted');
  assert.equal(await session.submit(notice('n')), 'duplicate');
  assert.equal(await session.submit(notice('now', 'now', { mode: 'steer' })), 'accepted');
  const next = await one.reopen();
  assert.deepEqual([queue(next.session), next.session.running], [[...waiting, 'n followUp', 'now steer'], false]);
  assert.deepEqual((await next.session.withdraw(['p', 'q', 'r', 's'])).map(({ id }) => id), waiting.map(row => row[0]));
  next.session.resume();
  await turns();
  assert.deepEqual(await quiet(next.session), [0, 0, true, false, false, ['n followUp', 'now steer'], 0]);
  assert.equal(await next.session.submit(prompt('next')), 'accepted');
  await next.until(event => settled(event) && !next.session.working);
  assert.deepEqual([(await rows(next.store)).slice(entries.length), requests.length, ran, next.session.waits], [['custom: now', 'assistant: done', 'custom: n', 'assistant: done', 'user: next', 'assistant: done'], 3, 0, false]);
  const last = await next.reopen();
  assert.equal(last.session.waits, false);
});

for (const wake of ['a prompt', 'a literal steer', 'a message'] as const) test(`${wake} wakes an interrupted session, and the old prompts wait for withdraw()`, async t => {
  const held = gate(fauxAssistantMessage('never')), all = { steeringMode: 'all', followUpMode: 'all' }, done = () => Array.from({ length: 6 }, () => fauxAssistantMessage('done'));
  const one = await sessionFixture(t, { replies: [held.reply] });
  await one.session.submit(prompt('p'));
  await held.entered;
  for (const input of [prompt('q'), notice('n'), prompt('r', 'r', { mode: 'steer', literal: true })]) await one.session.submit(input);
  const next = await crash(t, one, { settings: all, waits: true, replies: done() }), { session } = next, old = ['q followUp', 'r steer'];
  assert.equal(await session.interrupt(async () => {}), true);
  session.resume();
  await session.submit(notice('m'));
  await turns();
  assert.deepEqual([next.faux.state.callCount, queue(session), session.working], [0, ['q followUp', 'n followUp', 'r steer', 'm followUp'], false]);
  const input = wake === 'a prompt' ? prompt('w') : wake === 'a message' ? notice('w', 'w', { wakes: true }) : prompt('w', 'w', { literal: true, mode: 'steer' });
  assert.equal(await session.submit(input), 'accepted');
  if (session.working) await next.until(event => settled(event) && !session.working);
  const inputs = async (of: Store) => (await rows(of)).filter(row => /^(user|custom)/.test(row));
  // The interrupted run and one more: none is spent on an old prompt. The notice that waits first is alone, and a steer goes before the others.
  assert.deepEqual([next.faux.state.callCount, next.events.filter(({ type }) => type === 'agent_start').length], [wake === 'a literal steer' ? 3 : 2, 2]);
  const first = ['user: p', 'custom: n', 'custom: m', wake === 'a message' ? 'custom: w' : 'user: w'];
  assert.deepEqual([(await inputs(next.store)).toSorted(), queue(session), session.waits, session.working, session.running], [first.toSorted(), old, false, false, false]);
  // A run that fails, a stop, text and a compaction leave them too.
  next.faux.setResponses([fauxAssistantMessage([], { stopReason: 'error', errorMessage: 'bad' }), ...done()]);
  let from = next.events.length;
  await session.submit(prompt('fails'));
  await next.until(settled, from);
  await session.append('koa.note', null, 'text');
  await session.abort();
  await session.compact().catch(() => {});
  await turns();
  assert.deepEqual([queue(session), session.working, session.running], [old, false, false]);
  const again = await next.reopen('quit'), calls = again.faux.state.callCount;
  again.session.resume();
  await turns();
  assert.deepEqual([again.faux.state.callCount, queue(again.session), again.session.waits, again.session.working], [calls, old, false, false]);
  from = again.events.length;
  await again.session.submit(prompt('x'));
  await again.until(settled, from);
  assert.deepEqual([(await inputs(again.store)).slice(-1), queue(again.session)], [['user: x'], old]);
  from = again.events.length;
  assert.deepEqual((await again.session.withdraw(['q', 'r'])).map(({ id, mode }) => `${id} ${mode}`), old);
  assert.deepEqual([again.session.waits, again.events.slice(from).filter(({ type }) => type === 'queue')], [false, [{ type: 'queue', inputs: [] }]]);
  assert.equal((await again.reopen()).session.waits, false);
});

test('the wake of an interrupted session with an empty queue gives a queue event', async t => {
  const held = gate(fauxAssistantMessage('never')), one = await sessionFixture(t, { replies: [held.reply] });
  await one.session.submit(prompt('p')); await held.entered;
  const { session, until, events } = await crash(t, one, { waits: true, replies: [fauxAssistantMessage('done')] }), changes: [boolean, number][] = [];
  session.subscribe(event => { if (event.type === 'queue') changes.push([session.waits, event.inputs.length]); });
  assert.equal(await session.interrupt(async () => {}), true);
  session.resume();
  const from = events.length;
  await session.submit(prompt('w'));
  await until(settled, from);
  assert.deepEqual(changes, [[true, 0], [false, 0]]);
});

test('an interrupted session stores, compacts and takes text without a run', async t => {
  const one = await twoAnswers(t, { settings: { compaction: { keepRecentTokens: 1 } } }), summary = gate(fauxAssistantMessage('never'));
  one.faux.setResponses([summary.reply]);
  void one.session.compact().catch(() => {});
  await summary.entered;
  // A compaction without a run is work to stop.
  const next = await crash(t, one, { settings: { compaction: { keepRecentTokens: 1 } }, waits: true, replies: [fauxAssistantMessage('the summary'), fauxAssistantMessage('done')] }), { session } = next;
  assert.equal(await session.interrupt(async () => {}), true);
  await session.submit(notice('n'));
  session.resume();
  const command = { id: 'c', role: 'bashExecution' as const, command: 'ls', output: 'files', exitCode: 0, cancelled: false, truncated: false, timestamp: 1 }, entry = await session.recordCommand(command);
  assert.equal(await session.recordCommand(command), entry);
  await session.append('koa.note', null, 'text');
  await session.append('koa.data', 1);
  await session.setName('name');
  await session.compact();
  await turns();
  assert.deepEqual([next.faux.state.callCount, session.waits, session.working, queue(session)], [1, true, false, ['n followUp']]);
  await session.submit(prompt('next'));
  await next.until(event => settled(event) && !session.working);
  assert.deepEqual((await rows(next.store)).filter(row => row === 'custom: n' || row === 'user: next'), ['custom: n', 'user: next']);
});

test('interrupt() with nothing to stop writes only its edit, and an edit that fails writes nothing', async t => {
  const held = gate(fauxAssistantMessage('never')), one = await sessionFixture(t, { waits: true }), root = await one.session.harness.root(BACKGROUND_CONTEXT), place = (of: typeof one) => of.session.harness.snapshot(PlaceDoc, root.id, BACKGROUND_CONTEXT);
  assert.equal(await one.session.interrupt(async (tx, conversation) => { (await tx.doc(PlaceDoc, conversation)).at = 'new'; }), false);
  assert.deepEqual([await place(one), one.session.waits, await rows(one.store), one.events, (await one.session.harness.inspect(BACKGROUND_CONTEXT)).scheduling], [{ at: 'new' }, false, [], [], 'paused']);
  one.session.resume();
  one.faux.setResponses([held.reply]);
  await one.session.submit(prompt('p'));
  await held.entered;
  const next = await crash(t, one, { waits: true, replies: [fauxAssistantMessage('done')] });
  await assert.rejects(next.session.interrupt(async (tx, conversation) => { (await tx.doc(PlaceDoc, conversation)).at = 'bad'; throw Error('no place'); }), /no place/);
  assert.deepEqual([await place(next), next.session.waits, next.session.running], [{ at: 'new' }, false, true]);
  next.session.resume();
  await next.until(settled);
  assert.equal((await rows(next.store)).at(-1), 'assistant: done');
});

test('interrupt() before the plugins start leaves the prompt that a plugin sends there', async t => {
  const found: boolean[] = [], { session, store, until, events } = await sessionFixture(t, {
    waits: true, replies: [fauxAssistantMessage('done')], plan: { opened: async session => { found.push(await session.interrupt(async () => {})); } },
    plugins: { bind: ({ session }) => ({ ...bare(), start: async () => { await session().submit(prompt('p')); } }) },
  });
  assert.deepEqual([found, session.waits, session.working], [[false], false, true]);
  session.resume();
  await until(settled);
  assert.deepEqual([await rows(store), events.filter(settled)], [['user: p', 'assistant: done'], [{ type: 'agent_settled', aborted: false }]]);
});

test('interrupt() before the plugins start ends the stored work, and the prompt of a plugin wakes the session', async t => {
  const entered = signalled(), hangs = tool('safe', async (_text, signal) => { entered.resolve(); await new Promise<void>(done => { signal?.addEventListener('abort', () => done(), { once: true }); }); return 'cut'; }, 'safe');
  const one = await sessionFixture(t, { extensions: [hangs], replies: [call('safe')] });
  await one.session.submit(prompt('p')); await entered.promise;
  await one.session.submit(prompt('q'));
  let ran = 0, reached: unknown[] = [];
  const requests: string[][] = [], root = await one.session.harness.root(BACKGROUND_CONTEXT);
  const { session, store, until, events } = await crash(t, one, {
    waits: true, extensions: [tool('safe', () => { ran++; return 'again'; }, 'safe')], replies: [seen(requests, fauxAssistantMessage('done'))],
    plan: { async opened(session) {
      const before = [session.running, queue(session), session.waits];
      const found = await session.interrupt(async (tx, conversation) => { (await tx.doc(PlaceDoc, conversation)).at = 'new'; });
      reached = [...before, found, session.running, session.working, queue(session), session.waits, await session.harness.snapshot(PlaceDoc, root.id, BACKGROUND_CONTEXT), (await session.harness.inspect(BACKGROUND_CONTEXT)).tasks.length];
    } },
    plugins: { bind: ({ session }) => ({ ...bare(), start: async () => { await session().submit(prompt('new')); } }) },
  });
  assert.deepEqual(reached, [true, ['q followUp'], false, true, false, false, ['q followUp'], true, { at: 'new' }, 0]);
  session.resume();
  await until(settled);
  assert.deepEqual([ran, requests, queue(session), session.waits, session.working, (await rows(store)).slice(-2)], [0, [['p', 'new']], ['q followUp'], false, false, ['user: new', 'assistant: done']]);
  assert.deepEqual(events.filter(settled), [{ type: 'agent_settled', aborted: false }]);
});

test('an open whose opened() throws lets go of the file and leaves the work stored', async t => {
  const held = gate(fauxAssistantMessage('never')), order: string[] = [];
  let fails = false;
  const one = await sessionFixture(t, {
    replies: [held.reply, fauxAssistantMessage('done')], plan: { opened: async () => { if (fails) throw Error('no place'); } },
    plugins: { bind: () => ({ ...bare(), start: async () => { order.push('start'); }, shutdown: async reason => { order.push(reason); } }) },
  });
  await one.session.submit(prompt('p')); await held.entered;
  fails = true;
  await assert.rejects(one.reopen(), /no place/);
  fails = false;
  assert.deepEqual(order, ['start', 'reload', 'stop']);
  // This process can open the file again, which an open session refuses.
  const next = await one.reopen();
  assert.ok('type' in await openStore(one.file));
  await next.until(settled);
  assert.deepEqual(await rows(next.store), ['user: p', 'assistant: done']);
});

test('interrupt() ends the call of a script', async t => {
  const started = signalled(), settings = { defaultTools: ['codemode'] };
  let ran = 0;
  const one = await sessionFixture(t, {
    settings, extensions: [tool('safe', (_text, signal) => { ran++; started.resolve(); return new Promise((_resolve, reject) => { signal?.addEventListener('abort', () => reject(Error('cut'))); }); }, 'safe')],
    replies: [fauxAssistantMessage(fauxToolCall('codemode', { code: 'return await tools.safe({ text: "x" });' }), { stopReason: 'toolUse' })],
  });
  await one.session.submit(prompt('p'));
  await started.promise;
  const next = await crash(t, one, { settings, waits: true, extensions: [tool('safe', () => { ran++; return 'again'; }, 'safe')] });
  assert.equal(await next.session.interrupt(async () => {}), true);
  next.session.resume();
  await turns();
  assert.deepEqual([ran, next.faux.state.callCount, next.session.working], [1, 0, false]);
  assert.match((await rows(next.store)).find(row => row.startsWith('toolResult')) ?? '', /was interrupted/);
  // The queue is empty.
  const from = next.events.length;
  next.faux.setResponses([fauxAssistantMessage('done')]);
  await next.session.submit(prompt('q'));
  await next.until(settled, from);
  assert.deepEqual([(await rows(next.store)).slice(-2), next.session.waits], [['user: q', 'assistant: done'], false]);
});

for (const how of ['throws', 'throws in a script'] as const) for (const end of ['reload', 'a released drain', 'a stop', 'halt()'] as const) test(`a safe tool that ${how} while its host closes: ${end}`, async t => {
  const nested = how === 'throws in a script', settings = nested ? { defaultTools: ['codemode'] } : {}, started = signalled(), release = signalled(), failed = signalled();
  let runs = 0;
  const own = defineExtension({ name: 'own', tools: [defineTool({ name: 'own', description: 'own', parameters: obj({}), replay: 'safe', execute: async () => {
    if (++runs > 1) return { output: [{ type: 'text', text: 'good' }] };
    started.resolve();
    await release.promise;
    setImmediate(failed.resolve);
    throw Error('koa is stopping');
  } })] });
  // The harness stays open until the failure had its time to settle.
  const plugins: FixtureOptions['plugins'] = { memory: async () => ({ extensions: [], commands: [], shutdown: async () => { release.resolve(); await failed.promise; await turns(); } }) };
  const { session, store, until, reopen } = await sessionFixture(t, { settings, extensions: [own], plugins, replies: [fauxAssistantMessage(nested ? fauxToolCall('codemode', { code: 'return await tools.own({});' }) : fauxToolCall('own', {}), { stopReason: 'toolUse' }), fauxAssistantMessage('done'), fauxAssistantMessage('done')] });
  const results = async (of: Store) => (await rows(of)).filter(row => row.startsWith('toolResult'));
  await session.submit(prompt('p'));
  await started.promise;
  const drain = session.drain();
  await drain.safe;
  if (end === 'reload') {
    const next = await reopen();
    await next.until(settled);
    const [result, ...more] = await results(next.store);
    assert.match(result ?? '', /good/);
    assert.deepEqual([more, runs], [[], 2]);
    return;
  }
  release.resolve();
  await failed.promise;
  await turns();
  assert.deepEqual([await results(store), drain.holds()], [[], []]);
  if (end === 'halt()') { await session.halt(); await until(settled); assert.equal((await results(store)).length, 1); return; }
  if (end === 'a stop') { await session.close('stop'); assert.equal((await results((await reopen()).store)).length, 1); return; }
  drain.release();
  await until(settled);
  assert.match((await results(store)).join(), /koa is stopping/);
  assert.equal(runs, 1);
});

// away: the command ends while no process is there. unstored: the exit comes after its end and before its result is stored.
for (const at of ['away', 'unstored']) test(`a command of bash runs once and gives its output after an exit: ${at}`, async t => {
  const { entriesOf, eventually, open, treeFixture } = await import('./koa-tree-fixture.ts');
  const dir = await realpath(await mkdtemp('/tmp/koa-session-exit-')), gate = join(dir, 'gate'), command = `echo run >> '${dir}/ran'; echo before; cat '${gate}'`, asked: string[][] = [];
  t.after(() => endRuns(dir));
  const { start, said } = await treeFixture(t, { dir, answer: ({ role, text }) => { asked.push([role, text]); return 'done'; } });
  execFileSync('mkfifo', [gate]);
  const code = await new Promise(resolve => { execFile(process.execPath, ['--experimental-import-text', join(import.meta.dirname, 'testdata/bash-exit.ts'), dir, at, command], error => resolve(error?.code ?? 0)); });
  assert.equal(code, 9);
  if (at === 'away') {
    await writeFile(gate, 'after\n');
    const socket = (await readdir(dir, { recursive: true })).find(file => basename(file) === 'socket');
    assert.ok(socket);
    const run = await attachRun(join(dir, dirname(socket)));
    assert.deepEqual(await run?.ended, { type: 'exit', code: 0 });
    run?.detach();
  }
  const { tree } = await start();
  await eventually(() => asked.length && !open(tree.root).working, 'the answer');
  const messages = (await entriesOf(tree.root)).flatMap(entry => entry.type === 'message' && entry.message.role !== 'system' ? [entry.message] : []);
  assert.deepEqual(messages.map(message => [message.role, 'content' in message && contentText(message.content), message.role === 'toolResult' && message.isError]), [['user', 'go', false], ['assistant', '', false], ['toolResult', 'before\nafter\n', false], ['assistant', 'done', false]]);
  assert.deepEqual([asked, said, await readFile(join(dir, 'ran'), 'utf8')], [[['toolResult', 'before\nafter\n']], [], 'run\n']);
});

test('a steer comes after the running tools and a follow-up after the answer', async t => {
  const started = signalled(), finish = signalled(), requests: string[][] = [];
  const { session, until } = await sessionFixture(t, { extensions: [tool('slow', async () => { started.resolve(); await finish.promise; return 'ok'; })], replies: [call('slow'), seen(requests, fauxAssistantMessage('one')), seen(requests, fauxAssistantMessage('two'))] });
  await session.submit(prompt('p'));
  await started.promise;
  await session.submit(prompt('later', 'later', { mode: 'followUp' }));
  await session.submit(prompt('now', 'now', { mode: 'steer' }));
  finish.resolve();
  await until(event => settled(event) && !session.queued.length);
  assert.deepEqual(requests, [['p', 'now'], ['p', 'now', 'later']]);
});

test('a prompt during a compaction is stored and answered once', async t => {
  const summary = gate(fauxAssistantMessage('the summary'));
  const { session, store, until, events, faux } = await sessionFixture(t, { settings: { compaction: { keepRecentTokens: 1 } }, replies: [fauxAssistantMessage('one')] });
  await session.submit(prompt('p'));
  await until(settled);
  faux.setResponses([fauxAssistantMessage('two')]);
  let from = events.length;
  await session.submit(prompt('q'));
  await until(settled, from);
  faux.setResponses([summary.reply, fauxAssistantMessage('three')]);
  from = events.length;
  const compacted = session.compact();
  await summary.entered;
  assert.equal(await session.submit(prompt('r')), 'accepted');
  summary.open();
  await compacted;
  await until(settled, from);
  assert.deepEqual((await rows(store)).filter(row => row === 'user: r' || row === 'assistant: three'), ['user: r', 'assistant: three']);
});

const twoAnswers = async (t: TestContext, more: FixtureOptions = {}) => {
  const fixture = await sessionFixture(t, { ...more, settings: { compaction: { keepRecentTokens: 1 }, retry: { enabled: false } }, replies: [fauxAssistantMessage('one'), fauxAssistantMessage('two')] });
  for (const id of ['old', 'older']) {
    const from = fixture.events.length;
    await fixture.session.submit(prompt(id));
    await fixture.until(settled, from);
  }
  return fixture;
};

test('a command that is recorded again after a reload has one entry', async t => {
  const answer = gate(fauxAssistantMessage('never'));
  const { session, reopen, faux } = await sessionFixture(t, { replies: [answer.reply] });
  const command = { id: 'c', role: 'bashExecution' as const, command: 'ls', output: 'files', exitCode: 0, cancelled: false, truncated: false, timestamp: 1 };
  await session.submit(prompt('p'));
  await answer.entered;
  const waiting = session.recordCommand(command).then(() => 'done', () => 'rejected');
  await session.harness.commit(async () => {}, BACKGROUND_CONTEXT);
  faux.setResponses([fauxAssistantMessage('done'), fauxAssistantMessage('more')]);
  const next = await reopen('reload');
  assert.equal(await waiting, 'rejected');
  const entry = await next.session.recordCommand(command);
  assert.equal(await next.session.recordCommand(command), entry);
  const stored = (await next.store.since(0)).filter(({ type, ...rest }) => type === 'message' && 'message' in rest && rest.message.role === 'bashExecution');
  assert.deepEqual(stored.map(({ id }) => id), [String(entry)]);
  assert.ok(!JSON.stringify(stored).includes('"c"'));
});

test('a stop places the summary of a compaction that ended in a run', async t => {
  const summary = gate(fauxAssistantMessage('the summary')), answer = gate(fauxAssistantMessage('never'));
  const { session, until, events, faux } = await twoAnswers(t);
  faux.setResponses([summary.reply, answer.reply]);
  const from = events.length, compacted = session.compact();
  await summary.entered;
  await session.submit(prompt('p'));
  await answer.entered;
  const placed = events.length;
  summary.open();
  await until(({ type }) => type === 'queue', placed);
  await session.abort();
  await compacted;
  const end = await until(({ type }) => type === 'compaction_end', from);
  assert.ok(end.type === 'compaction_end' && end.result && !end.aborted);
});

test('a failed compaction of an idle session costs no answer', async t => {
  const { session, until, events, faux, store, notices } = await twoAnswers(t, { parts: { idleCompactionDue: async () => true } });
  faux.setResponses([fauxAssistantMessage([], { stopReason: 'error', errorMessage: 'no summary' }), fauxAssistantMessage('done')]);
  const from = events.length;
  await session.submit(prompt('p'));
  await until(settled, from);
  assert.equal((await rows(store)).at(-1), 'assistant: done');
  assert.deepEqual(events.slice(from).filter(settled), [{ type: 'agent_settled', aborted: false }]);
  assert.match(notices.map(({ message }) => message).join(), /not compacted: .*no summary/);
});

test('a call that sleeps before it runs does not hold a drain', async t => {
  const asked = signalled();
  const gated = defineExtension({ name: 'test.gate', hooks: [hook(ToolTask, { beforeTool: () => { asked.resolve(); return { sleep: { until: Date.now() + 60_000 } }; } })] });
  const { session } = await sessionFixture(t, { extensions: [echo, gated], replies: [call()] });
  await session.submit(prompt('p'));
  await asked.promise;
  await session.drain().safe;
});

test('a plugin changes, takes or never sees an input', async t => {
  const asked: unknown[] = [], requests: string[][] = [];
  const { session, store, until, faux } = await sessionFixture(t, { replies: [seen(requests, fauxAssistantMessage('one'))], plugins: { bind: () => ({ ...bare(), input: async event => {
    asked.push(event);
    return event.text === 'take' ? { action: 'handled' } : { action: 'transform', text: event.text.toUpperCase() };
  } }) } });
  assert.equal(await session.submit(prompt('a', 'take')), 'handled');
  assert.equal((await store.since(0)).some(entry => entry.input), false);
  assert.equal(await session.submit(prompt('b', 'typed')), 'accepted');
  assert.equal(await session.submit(prompt('b', 'typed')), 'duplicate');
  await until(settled);
  assert.deepEqual(requests, [['TYPED']]);
  assert.equal((await store.since(0)).find(entry => entry.input)?.input?.text, 'typed');
  faux.setResponses([fauxAssistantMessage('two')]);
  await session.submit(prompt('c', 'take', { literal: true }));
  assert.deepEqual(asked, ['take', 'typed'].map(text => ({ text, images: [], source: 'interactive' })));
});

test('an appended message stays out of the marks of an abort', async t => {
  const started = signalled();
  const { session, store } = await sessionFixture(t, { extensions: [tool('wait', (_text, signal) => new Promise((_resolve, reject) => { signal?.addEventListener('abort', () => reject(Error('cut'))); started.resolve(); }))], replies: [call('wait')] });
  await session.submit(prompt('p'));
  await started.promise;
  await session.abort();
  await session.append('koa.note', { x: 1 }, 'hidden', false);
  await session.abort();
  assert.deepEqual(await kinds(store), ['user', 'assistant', 'toolResult', 'mark', 'custom']);
  const note = (await store.since(0)).at(-1);
  assert.ok(note?.type === 'custom_message' && !note.display && note.customType === 'koa.note');
});

test('codemode comes when an installed source asks for it', async t => {
  let codemode = false, changed: ((extension: Extension) => void) | undefined;
  const offered: string[][] = [];
  const names: FauxResponseFactory = context => { offered.push(context.messages.flatMap(message => message.role === 'system' ? (message.toolsAdded ?? []).map(({ name }) => name) : [])); return fauxAssistantMessage('ok'); };
  const { session, until, events } = await sessionFixture(t, { replies: [names, names], plan: { installed: [{ extensions: [], get codemode() { return codemode; }, onExtension(listener) { changed = listener; return () => {}; } }] } });
  await session.submit(prompt('p'));
  await until(settled);
  codemode = true;
  changed?.(echo);
  const from = events.length;
  await session.submit(prompt('q'));
  await until(settled, from);
  assert.deepEqual(offered.map(names => names.includes('codemode')), [false, true]);
});

// The copy is what a crash leaves: the request is stored as running.
async function crash(t: TestContext, from: { file: string; dir: string }, options: FixtureOptions) {
  const file = join(from.dir, `${options.replies?.length ?? 0}-${Math.random()}.sqlite`);
  await copyFile(from.file, file);
  return sessionFixture(t, { ...options, file });
}
const overloaded = () => fauxAssistantMessage([], { stopReason: 'error', errorMessage: 'overloaded_error' });

const failed = (errorMessage: string) => fauxAssistantMessage([], { stopReason: 'error', errorMessage });
// The threshold is below zero, so each request after the first answer asks for a compaction.
const SMALL: FixtureOptions = { models: [{ id: 'small', contextWindow: 1000, maxTokens: 100 }], settings: { compaction: { keepRecentTokens: 1 }, retry: { enabled: false } } };
const ends = (events: readonly SessionEvent[]) => events.flatMap(event => event.type === 'agent_start' ? ['start'] : event.type === 'compaction_end' ? [event.aborted ? 'cancelled' : event.errorMessage ?? 'compacted'] : event.type === 'agent_settled' ? [event.aborted ? 'aborted' : event.failure ?? 'done'] : event.type === 'entry' && event.entry.type === 'message' && event.entry.message.role === 'assistant' ? [event.entry.message.stopReason] : []);
const AUTO = 'Auto-compaction failed: Summarization failed: no summary', WARNING = 'The session was not compacted: Summarization failed: no summary';

test('a failed automatic compaction costs no answer, at a prompt and between tool rounds', async t => {
  const requests: string[][] = [], { session, until, events, faux, store, notices } = await sessionFixture(t, { ...SMALL, extensions: [echo], replies: [fauxAssistantMessage('one')] });
  await session.submit(prompt('p')); await until(settled);
  const from = events.length;
  faux.setResponses([failed('no summary'), call(), failed('no summary'), seen(requests, fauxAssistantMessage('done'))]);
  await session.submit(prompt('q')); await until(settled, from);
  assert.deepEqual(ends(events.slice(from)), ['start', AUTO, 'toolUse', AUTO, 'stop', 'done']);
  assert.deepEqual([requests, notices.map(({ message }) => message), session.working], [[['p', 'q']], [WARNING, WARNING], false]);
  assert.deepEqual((await rows(store)).slice(-4), ['user: q', 'assistant: ', 'toolResult: hello', 'assistant: done']);
  const again = events.length;
  faux.setResponses([fauxAssistantMessage('the summary'), fauxAssistantMessage('three')]);
  await session.submit(prompt('r')); await until(settled, again);
  assert.deepEqual(ends(events.slice(again)), ['start', 'compacted', 'stop', 'done']);
});

test('a request that is too long after a failed compaction ends the run with its error', async t => {
  const { session, until, events, faux } = await sessionFixture(t, { ...SMALL, replies: [fauxAssistantMessage('one')] });
  await session.submit(prompt('p')); await until(settled);
  const from = events.length;
  faux.setResponses([failed('no summary'), failed('prompt is too long'), fauxAssistantMessage('no')]);
  await session.submit(prompt('q')); await until(settled, from);
  assert.deepEqual(ends(events.slice(from)), ['start', AUTO, 'error', { reason: 'model_error', text: 'prompt is too long' }]);
  assert.equal(faux.getPendingResponseCount(), 1);
});

test('a failed compaction after an overflow ends the run, and its error is shown once', async t => {
  const { session, until, events, faux, notices } = await twoAnswers(t);
  const from = events.length;
  faux.setResponses([failed('prompt is too long'), failed('no summary')]);
  await session.submit(prompt('q')); await until(settled, from);
  const text = 'Context overflow recovery failed: Summarization failed: no summary';
  assert.deepEqual([ends(events.slice(from)), notices], [['start', 'error', text, { reason: 'model_error', text, compaction: true }], []]);
});

for (const over of ['the threshold', 'an overflow']) test(`a run whose compaction the user cancels is aborted: ${over}`, async t => {
  const summary = gate(fauxAssistantMessage('no')), one = over === 'an overflow' ? await twoAnswers(t) : await sessionFixture(t, { ...SMALL, replies: [fauxAssistantMessage('one')] }), { session, until, events, faux, store, reopen } = one;
  if (over === 'the threshold') { await session.submit(prompt('p')); await until(settled); }
  const from = events.length;
  faux.setResponses([...over === 'an overflow' ? [failed('prompt is too long')] : [], summary.reply, fauxAssistantMessage('no')]);
  await session.submit(prompt('q')); await summary.entered;
  const { tasks } = await session.harness.inspect(BACKGROUND_CONTEXT), task = tasks.find(({ record }) => record.kind === CompactionTask.definition.name);
  assert.ok(task);
  await session.harness.abortTask(task.record.id, BACKGROUND_CONTEXT);
  await until(settled, from);
  assert.deepEqual(ends(events.slice(from)), ['start', ...over === 'an overflow' ? ['error'] : [], 'cancelled', 'aborted']);
  const next = await reopen();
  await turns();
  assert.deepEqual([next.events.filter(settled), next.faux.getPendingResponseCount(), (await rows(store).catch(() => rows(next.store))).at(-1)], [[], 1, over === 'an overflow' ? 'assistant: ' : 'user: q']);
});

for (const then of ['goes on', 'is interrupted', 'is stopped', 'is halted'] as const) test(`a run that an exit cut after its failed compaction ${then}`, async t => {
  const one = await sessionFixture(t, { ...SMALL, replies: [fauxAssistantMessage('one')] }), file = join(one.dir, 'cut.sqlite'), copied = signalled();
  await one.session.submit(prompt('p')); await one.until(settled);
  const { storage } = one.store, commit = storage.commit.bind(storage);
  storage.commit = async (...args) => { const done = await commit(...args); if (JSON.stringify(args).includes('"runFailure"') && !existsSync(file)) { await copyFile(one.file, file); copied.resolve(); } return done; };
  one.faux.setResponses([failed('no summary'), fauxAssistantMessage('done')]);
  await one.session.submit(prompt('q')); await copied.promise;
  const next = await sessionFixture(t, { ...SMALL, file, waits: true, replies: [fauxAssistantMessage('done')] });
  assert.equal(next.session.running, true);
  if (then === 'is interrupted') assert.equal(await next.session.interrupt(async () => {}), true);
  if (then === 'is stopped') await next.session.close('stop');
  if (then === 'is halted') await next.session.halt();
  const last = then === 'goes on' ? next : await next.reopen('lost');
  last.session.resume();
  if (then === 'goes on') await last.until(settled); else await turns();
  const goes = then === 'goes on';
  assert.deepEqual([last.events.filter(settled), last.session.running, (await rows(last.store)).at(-1), next.notices.map(({ message }) => message)], [goes ? [{ type: 'agent_settled', aborted: false }] : [], false, goes ? 'assistant: done' : 'assistant: ', goes ? [WARNING] : []]);
});

test('a prompt without a usable model is refused when the session is idle, and a run that loses its model says so', async t => {
  const held = gate(call()), { session, store, until, events, models, faux } = await sessionFixture(t, { extensions: [echo], replies: [held.reply] }), { provider, id } = faux.getModel();
  await session.submit(prompt('p')); await held.entered;
  models.unregisterProvider(provider);
  assert.equal(await session.submit(prompt('q')), 'accepted');
  held.open();
  const text = `Model ${provider}/${id} is not available`, failure = { type: 'agent_settled', aborted: false, failure: { reason: 'no_model', text } };
  await until(event => settled(event) && !session.queued.length);
  assert.deepEqual(events.filter(settled).at(-1), failure);
  const entries = await rows(store), from = events.length;
  await assert.rejects(session.submit(prompt('r')), { message: text });
  await turns();
  assert.deepEqual([await rows(store), events.length, session.working], [entries, from, false]);
  assert.equal(await session.submit(notice('n')), 'accepted');
  assert.deepEqual(await until(settled, from), failure);
});

test('a prompt without a key for the model is refused after input() of the plugins and before before_agent_start', async t => {
  const asked: string[] = [], bind = (): Bare => ({ ...bare(), input: async () => { asked.push('input'); return { action: 'continue' }; }, beforePrompt: async () => { asked.push('before'); return []; } });
  const { session, models, faux, store } = await sessionFixture(t, { plugins: { bind } });
  models.hasConfiguredAuth = () => false; models.checkAuth = async () => undefined;
  await assert.rejects(session.submit(prompt('p')), new RegExp(`No API key found for ${faux.getModel().provider}`));
  assert.deepEqual([asked, await rows(store)], [['input'], []]);
});

for (const maxRetries of [1, 6]) test(`a crash goes on when the attempts are used up: ${maxRetries}`, async t => {
  const held = gate(fauxAssistantMessage('never')), settings = { retry: { maxRetries, baseDelayMs: 0 } };
  const one = await sessionFixture(t, { settings, replies: [...Array.from({ length: maxRetries }, overloaded), held.reply] });
  await one.session.submit(prompt('p'));
  await held.entered;
  const next = await crash(t, one, { settings, replies: [fauxAssistantMessage('done')] });
  await next.until(settled);
  assert.deepEqual((await rows(next.store)).filter(row => row !== 'assistant: '), ['user: p', 'assistant: done']);
  assert.deepEqual(next.notices, []);
});

test('the recovery of a crash does not change the retry of a provider error', async t => {
  const held = gate(fauxAssistantMessage('never')), settings = { retry: { enabled: false } };
  const one = await sessionFixture(t, { settings, replies: [held.reply] });
  await one.session.submit(prompt('p'));
  await held.entered;
  const next = await crash(t, one, { settings, replies: [overloaded(), fauxAssistantMessage('no')] });
  await next.session.submit(prompt('p'));
  await next.until(settled);
  assert.equal(next.faux.state.callCount, 1);
});

test('a reload in a stream goes on and keeps the retry of a provider error', async t => {
  const { session, until, reopen, faux } = await sessionFixture(t, { settings: { retry: { enabled: false } }, tokensPerSecond: 200, replies: [fauxAssistantMessage('word '.repeat(2000)), overloaded(), fauxAssistantMessage('no')] });
  await session.submit(prompt('p'));
  await until(event => event.type === 'message_update');
  const next = await reopen('reload');
  await next.until(settled);
  assert.equal(faux.state.callCount, 2);
});

test('a session that crashes in each answer stops after five recoveries', async t => {
  const settings = { retry: { enabled: false } };
  let last = gate(fauxAssistantMessage('never')), one = await sessionFixture(t, { settings, replies: [last.reply] });
  await one.session.submit(prompt('p'));
  for (let recovery = 0; recovery < 5; recovery++) {
    await last.entered;
    last = gate(fauxAssistantMessage('never'));
    one = await crash(t, one, { settings, replies: [last.reply] });
  }
  await last.entered;
  const next = await crash(t, one, { settings, replies: [fauxAssistantMessage('no')] });
  await next.until(settled);
  assert.equal(next.faux.state.callCount, 0);
  await next.session.close('stop');
  assert.deepEqual([next.events.filter(settled), next.notices], [[{ type: 'agent_settled', aborted: false, failure: { reason: 'interrupted', text: 'koa stopped while the model answered, and no attempt is left' } }], []]);
});

test('memory does not compact while a prompt arrives, waits for its compaction or runs', async t => {
  let host: MemoryHost | undefined, due = false;
  const compactions: string[] = [], usages: unknown[] = [];
  const compact = async (at: string) => {
    if (!host || host.working()) return;
    compactions.push(at);
    await host.compact().catch(() => {});
  };
  const { session, store, until, events, faux } = await sessionFixture(t, {
    settings: { compaction: { keepRecentTokens: 1, enabled: false } }, replies: [fauxAssistantMessage('one')],
    plugins: { memory: async given => { host = given; return { extensions: [], commands: [], shutdown: async () => {} }; }, },
    parts: { idleCompactionDue: async () => { if (due) void compact('due'); return due; } },
  });
  await session.submit(prompt('p', 'old '.repeat(200)));
  await until(settled);
  assert.equal(host?.working(), false);
  usages.push(await host?.usage());
  assert.deepEqual(usages.map(usage => Object.keys(usage ?? {})), [['tokens', 'window']]);
  due = true;
  const from = events.length, working: boolean[] = [];
  store.follow(() => { if (due) void compact('commit'); });
  session.subscribe(event => { if (settled(event)) { due = false; working.push(session.working); } else void compact(event.type); });
  faux.setResponses([fauxAssistantMessage('the summary'), fauxAssistantMessage('two')]);
  assert.equal(await session.submit(prompt('q')), 'accepted');
  await until(settled, from);
  assert.deepEqual([compactions, working], [[], [false]]);
  assert.equal((await rows(store)).filter(row => row === 'assistant: two').length, 1);
  assert.equal(await session.submit(prompt('q')), 'duplicate');
  assert.equal(session.working, false);
});

test('read gives an image to the model', async t => {
  const { session, store, until, dir } = await sessionFixture(t, { replies: [context => fauxAssistantMessage(fauxToolCall('read', { path: join(dir, 'dot.png') }), { stopReason: context.messages.length ? 'toolUse' : 'stop' }), fauxAssistantMessage('done')] });
  await writeFile(join(dir, 'dot.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
  await session.submit(prompt('p'));
  await until(settled);
  assert.ok((await store.since(0)).some(entry => entry.type === 'message' && entry.message.role === 'toolResult' && entry.message.content.some(({ type }) => type === 'image')));
});

for (const [name, first, close] of [['a queued input', gate(fauxAssistantMessage('never')), 'stop'], ['a cut run', gate(fauxAssistantMessage('never')), 'reload']] as const) {
  test(`an open starts nothing before resume(): ${name}`, async t => {
    const one = await sessionFixture(t, { replies: [first.reply, fauxAssistantMessage('done')] });
    await one.session.submit(prompt('p'));
    await first.entered;
    if (close === 'stop') await one.session.submit(prompt('q'));
    await one.session.close(close);
    const next = await sessionFixture(t, { file: one.file, waits: true, replies: [fauxAssistantMessage('done')], plugins: { bind: ({ session }) => ({ ...bare(), start: async () => { await session().append('koa.start', 1); } }) } });
    assert.deepEqual([next.session.running, next.session.working], [close === 'reload', true]);
    await next.session.append('koa.idle', 1);
    await new Promise(setImmediate);
    assert.equal(next.faux.state.callCount, 0);
    assert.equal((await next.session.harness.inspect(BACKGROUND_CONTEXT)).scheduling, 'paused');
    next.session.resume();
    next.session.resume();
    assert.equal(next.session.working, true);
    await next.until(settled);
    assert.deepEqual([next.session.running, next.session.working], [false, false]);
    assert.equal(next.faux.state.callCount, 1);
    assert.equal(next.events.filter(settled).length, 1);
    assert.equal(next.events.filter(({ type }) => type === 'agent_start').length, 1);
    assert.equal((await rows(next.store)).at(-1), 'assistant: done');
  });
}

test('model text appended before resume() starts nothing', async t => {
  const { session, store } = await sessionFixture(t, { waits: true });
  await session.append('koa.note', null, 'text');
  assert.deepEqual(await rows(store), ['custom: text']);
  assert.equal((await session.harness.inspect(BACKGROUND_CONTEXT)).scheduling, 'paused');
});

test('a running safe tool does not hold a drain, also in its second run', async t => {
  const signals: AbortSignal[] = [], started = [signalled(), signalled()];
  const wait = tool('wait', (_text, signal) => new Promise((_resolve, reject) => { if (signal) signals.push(signal); signal?.addEventListener('abort', () => reject(Error('cut'))); started[signals.length - 1]?.resolve(); }), 'safe');
  const { session, reopen } = await sessionFixture(t, { extensions: [wait], replies: [call('wait')] });
  await session.submit(prompt('p'));
  await started[0]?.promise;
  const drain = session.drain();
  assert.deepEqual(drain.holds(), []);
  await drain.safe;
  const next = await reopen('reload');
  await started[1]?.promise;
  assert.deepEqual(next.session.drain().holds(), []);
  await next.session.close('reload');
  assert.deepEqual(signals.map(isClosing), [true, true]);
});

test('an unsafe tool in a codemode script holds a drain', async t => {
  const started = signalled(), finish = signalled();
  const slow = tool('slow', async () => { started.resolve(); await finish.promise; return 'ok'; });
  const { session, faux } = await sessionFixture(t, {
    extensions: [slow], replies: [fauxAssistantMessage(fauxToolCall('codemode', { code: 'return await tools.slow({ text: "x" });' }), { stopReason: 'toolUse' }), fauxAssistantMessage('no')],
    plan: { installed: [{ extensions: [], codemode: true, onExtension: () => () => {} }] },
  });
  await session.submit(prompt('p'));
  await started.promise;
  const drain = session.drain();
  assert.deepEqual(drain.holds(), ['slow']);
  finish.resolve();
  await drain.safe;
  assert.equal(faux.state.callCount, 1);
});

test('a model that was missing comes back at the next open', async t => {
  const { session, faux, models, notices, reopen } = await sessionFixture(t, { models: [{ id: 'one' }, { id: 'two', reasoning: true }] });
  const offer = async (ids: string[]) => {
    models.registerProvider(faux.provider, { api: faux.api, baseUrl: 'http://127.0.0.1:1', apiKey: 'faux', streamSimple: faux.streamSimple, models: faux.models.filter(({ id }) => ids.includes(id)).map(({ id, name, reasoning, input, cost, contextWindow, maxTokens }) => ({ id, name, reasoning, input, cost, contextWindow, maxTokens })) });
    await models.getAvailable();
  };
  const two = models.getModel(faux.provider, 'two');
  assert.ok(two);
  await session.setModel(two);
  await session.setThinking('high');
  await offer(['one']);
  const fallback = await reopen(), again = await fallback.reopen();
  assert.deepEqual([fallback.session.model?.id, again.session.model?.id, notices.length], ['one', 'one', 2]);
  await offer(['one', 'two']);
  const back = await again.reopen();
  assert.deepEqual([back.session.model?.id, back.session.thinking, notices.length], ['two', 'high', 2]);
  await offer(['one']);
  const last = await back.reopen(), one = models.getModel(faux.provider, 'one');
  assert.ok(one);
  await last.session.setModel(one);
  await offer(['one', 'two']);
  assert.equal((await last.reopen()).session.model?.id, 'one');
});

test('a login gives a model to a session that has no usable one, takes a wanted one back and keeps every other', async t => {
  const { session, faux, models, notices, reopen } = await sessionFixture(t, { models: [{ id: 'one' }, { id: 'two', reasoning: true }] }), { provider } = faux;
  const offer = async (ids: string[]) => {
    models.registerProvider(provider, { api: faux.api, baseUrl: 'http://127.0.0.1:1', apiKey: 'faux', streamSimple: faux.streamSimple, models: faux.models.filter(({ id }) => ids.includes(id)).map(({ id, name, reasoning, input, cost, contextWindow, maxTokens }) => ({ id, name, reasoning, input, cost, contextWindow, maxTokens })) });
    await models.getAvailable();
  };
  const [one, two] = ['one', 'two'].map(id => models.getModel(provider, id));
  assert.ok(one && two);
  await session.setModel(two);
  await session.setThinking('high');
  await offer(['one']);
  const next = await reopen(), shown = () => [next.session.model?.provider, next.session.model?.id, next.session.thinking], noticed = notices.length;
  lateModels(models); await models.getAvailable();
  await loggedIn('late');
  assert.deepEqual(shown(), [provider, 'one', 'off'], 'a working model stays while the wanted one is missing');
  models.unregisterProvider(provider); await models.getAvailable();
  await loggedIn('late');
  assert.deepEqual(shown(), ['late', 'agent-3', 'high']);
  await offer(['one', 'two']);
  await loggedIn(provider);
  assert.deepEqual(shown(), [provider, 'two', 'high']);
  assert.deepEqual(next.events.flatMap(event => event.type === 'model_changed' ? [event.model.id] : []), ['agent-3', 'two']);
  await next.session.setModel(one);
  await loggedIn(provider);
  assert.deepEqual(shown(), [provider, 'one', 'off'], 'the choice of the user stays');
  assert.equal(notices.length, noticed);
});

test('a commit of many entries gives an event for each', async t => {
  const { session, events } = await sessionFixture(t);
  const ids = await session.commit(Array.from({ length: 120 }, (_, data) => ({ type: 'koa.note', data })));
  assert.deepEqual(events.flatMap(event => event.type === 'entry' && event.entry.type === 'custom' ? [event.entry.id] : []), ids.map(String));
});

test('a plugin that never answers holds only the prompts of the user', async t => {
  const asked: string[] = [], first = signalled();
  const { session, store, until } = await sessionFixture(t, { replies: [fauxAssistantMessage('done')], plugins: { bind: () => ({ ...bare(), input: async ({ text }) => { asked.push(text); first.resolve(); return new Promise(() => {}); } }) } });
  const waiting = ['p', 'q'].map(id => session.submit(prompt(id)).then(() => 'done', () => 'rejected'));
  await first.promise;
  assert.equal(session.working, false);
  assert.equal(await session.submit(notice('n')), 'accepted');
  await until(settled);
  assert.equal(await session.submit(prompt('l', 'l', { literal: true })), 'accepted');
  assert.deepEqual([asked, (await rows(store)).slice(0, 3)], [['p'], ['custom: n', 'assistant: done', 'user: l']]);
  await session.close('stop');
  assert.deepEqual(await Promise.all(waiting), ['rejected', 'rejected']);
  await assert.rejects(session.submit(prompt('r')));
});

test('an idle session with nothing to compact does not compact later in the run', async t => {
  const { session, store, until, faux } = await sessionFixture(t, {
    settings: { compaction: { keepRecentTokens: 1 } }, extensions: [tool('large', () => 'word '.repeat(5000))], replies: [call('large'), fauxAssistantMessage('done')], parts: { idleCompactionDue: async () => true },
  });
  await session.submit(prompt('p'));
  await until(settled);
  assert.equal(faux.state.callCount, 2);
  assert.ok((await store.since(0)).every(({ type }) => type !== 'compaction'));
});

test('a failed bind leaves the file free, and a warning about the model is shown', async t => {
  let fails = true;
  const dir = await mkdtemp('/tmp/koa-session-bind-'), options: FixtureOptions = { dir, plan: { model: 'faux/faux-1:huge' }, plugins: { bind: () => { if (fails) throw Error('bad bind'); return bare(); } } };
  await assert.rejects(sessionFixture(t, options), /bad bind/);
  fails = false;
  assert.match((await sessionFixture(t, options)).notices.map(({ message }) => message).join(), /huge/);
});

test('a stop settles a summary that is older than the newest one', async t => {
  const answer = gate(fauxAssistantMessage('never'));
  const { session, faux } = await twoAnswers(t), root = await session.harness.root(BACKGROUND_CONTEXT);
  const [old, newer] = (await root.entries({ order: 'ascending' }, 50, undefined, BACKGROUND_CONTEXT)).items.filter(({ kind }) => kind === 'koa.user').map(({ id }) => id);
  assert.ok(old && newer);
  faux.setResponses([answer.reply]);
  await session.submit(prompt('p'));
  await answer.entered;
  const write = (head: typeof old) => root.submit({ type: 'write', entry: { kind: CompactionEntry.kind, head, model: [{ role: 'user', content: `summary ${head}`, timestamp: 1 }], data: { reason: 'manual' } } }, BACKGROUND_CONTEXT);
  const summaries = [await write(newer), await write(old)];
  await session.abort();
  assert.deepEqual((await Promise.all(summaries.map(summary => summary.wait(BACKGROUND_CONTEXT)))).map(({ status }) => status), ['done', 'unanswered']);
  assert.deepEqual(session.working, false);
});

test('a plugin decides to keep the cache of an idle session warm', async t => {
  const warmed = signalled(), asked = [signalled(), signalled()];
  let count = 0;
  const { session, store, until, faux } = await sessionFixture(t, {
    promptCache: { short: 10.05 }, replies: [fauxAssistantMessage('done'), () => { warmed.resolve(); return fauxAssistantMessage('w'); }],
    plugins: { bind: () => ({ ...bare(), cacheWarming: async () => { asked[count]?.resolve(); return count++ ? 'stop' : 'warm'; } }) },
  });
  await session.submit(prompt('p'));
  await until(settled);
  await warmed.promise;
  await asked[1]?.promise;
  assert.equal(faux.state.callCount, 2);
  assert.deepEqual(await rows(store), ['user: p', 'assistant: done']);
});

const lateModels = (models: ModelRuntime) => {
  models.registerProvider('late', { api: 'late', baseUrl: 'http://127.0.0.1:1', apiKey: 'late', streamSimple: () => { throw Error('No request'); }, models: [3, 4, 5, 6].map(n => ({ id: `agent-${n}`, name: `agent-${n}`, reasoning: true, input: ['text' as const], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 100 })) });
};
test('a plugin can send a prompt at the start before the open takes the model that it brings', async t => {
  const { session, store, until } = await sessionFixture(t, { waits: true, plan: { model: 'late/agent-3' }, plugins: { bind: ({ session }) => ({ ...bare(), start: async () => { lateModels(session().models); await session().submit(prompt('p')); } }) } });
  assert.equal(session.model?.id, 'agent-3');
  session.resume();
  await until(settled);
  assert.deepEqual((await rows(store)).filter(row => row.startsWith('user')), ['user: p']);
});

for (const [name, stored, model, expected] of [
  ['stored with a level', { modelId: 'agent-4', thinkingLevel: 'high' }, undefined, ['agent-4', 'high']],
  ['stored without a level', { modelId: 'agent-6' }, undefined, ['agent-6', 'medium']],
  ['named, with a stored level', { modelId: 'agent-3', thinkingLevel: 'low' }, 'late/agent-5', ['agent-5', 'low']],
  ['named with a level', undefined, 'late/agent-3:high', ['agent-3', 'high']],
  ['chosen by the plugin', { modelId: 'gone', thinkingLevel: 'low' }, undefined, ['agent-4', 'low']],
] as const) for (const when of ['before', 'in']) test(`a model whose provider comes ${when} session_start: ${name}`, async t => {
  const events: SessionEvent[] = [], before: (string | undefined)[] = [], usages: unknown[] = [];
  let host: MemoryHost | undefined, session: Session | undefined;
  const plan = model ? { model } : {}, file = join(await mkdtemp('/tmp/koa-session-late-'), 'session.sqlite');
  t.after(() => rm(join(file, '..'), { recursive: true, force: true }));
  if (stored) {
    const first = await sessionFixture(t, { file }), root = await first.session.harness.root(BACKGROUND_CONTEXT);
    await root.commit(async tx => {
      const agent = await tx.doc(AgentDoc, root.id);
      agent.model = { provider: 'late', modelId: stored.modelId };
      if ('thinkingLevel' in stored) agent.thinkingLevel = stored.thinkingLevel; else delete agent.thinkingLevel;
    }, BACKGROUND_CONTEXT);
    await first.session.close('quit');
  }
  const runtime = await ModelRuntime.create({ authPath: `${file}.auth`, modelsPath: null, refreshOnCreate: false });
  if (when === 'before') lateModels(runtime);
  const next = await sessionFixture(t, { file, plan: { ...plan, models: runtime }, plugins: {
    memory: async given => { host = given; return { extensions: [], commands: [], shutdown: async () => {} }; },
    bind: ({ session: get }) => ({ ...bare(), start: async () => {
      session = get();
      session.subscribe(event => events.push(event));
      before.push(session.model?.id); usages.push(await host?.usage());
      lateModels(runtime);
      const chosen = runtime.getModel('late', 'agent-4');
      if (name === 'chosen by the plugin' && chosen) await session.setModel(chosen);
    } }),
  } });
  assert.deepEqual([next.session.model?.id, next.session.thinking, next.notices], [...expected, []]);
  assert.equal(before[0], when === 'in' || name === 'chosen by the plugin' ? undefined : expected[0]);
  assert.equal(usages.length, 1);
  if (when === 'in') assert.deepEqual(events.flatMap(event => event.type === 'model_changed' ? [event.model.id] : []), [expected[0]]);
});

test('a provider that never comes gives one notice after the start, and its model stays the wanted one', async t => {
  const { session, notices, reopen, models } = await sessionFixture(t, { plan: { model: 'late/agent-3:high' }, plugins: { bind: ({ ui }) => ({ ...bare(), start: async () => { ui.notify('started'); } }) } });
  assert.equal(session.model?.provider, 'faux');
  assert.deepEqual(notices.map(({ message }) => message.replace(/ was not available.*/, '')), ['started', 'The model late/agent-3:high']);
  lateModels(models);
  const { session: next } = await reopen();
  assert.deepEqual([next.model?.id, next.thinking], ['agent-3', 'high']);
});

test('the model that was missing at a named open comes back without the name', async t => {
  const plan: FixtureOptions['plan'] = { model: 'late/agent-3:high' }, { reopen, models } = await sessionFixture(t, { plan });
  delete plan.model;
  lateModels(models);
  const { session } = await reopen();
  assert.deepEqual([session.model?.id, session.thinking], ['agent-3', 'high']);
});

// Work that starts too early gets its turns here.
const turns = async () => { for (let turn = 0; turn < 50; turn++) await new Promise(resolve => setImmediate(resolve)); };
for (const at of ['a new session', 'a cut run', 'a running safe tool', 'an idle compaction', 'a cut compaction'] as const) for (const reloads of [false, true]) {
  test(`a submit before resume() is stored and starts nothing: ${at}${reloads ? ', closed and opened again' : ''}`, async t => {
    const held = gate(fauxAssistantMessage('never')), started = signalled(), command = { id: 'c', role: 'bashExecution' as const, command: 'ls', output: 'files', exitCode: 0, cancelled: false, truncated: false, timestamp: 1 };
    let runs = 0, due = false;
    const options: FixtureOptions = {
      settings: { compaction: { keepRecentTokens: 1 } }, parts: { idleCompactionDue: async () => due },
      extensions: [tool('wait', (_text, signal) => { runs++; started.resolve(); return due ? 'ran' : new Promise((_resolve, reject) => { signal?.addEventListener('abort', () => reject(Error('cut'))); }); }, 'safe')],
    };
    const one = at === 'an idle compaction' || at === 'a cut compaction' ? await twoAnswers(t, options) : await sessionFixture(t, options);
    if (at === 'a cut run') { one.faux.setResponses([held.reply]); await one.session.submit(prompt('p')); await held.entered; }
    if (at === 'a running safe tool') { one.faux.setResponses([call('wait')]); await one.session.submit(prompt('p')); await started.promise; }
    if (at === 'a cut compaction') { due = true; one.faux.setResponses([held.reply]); await one.session.submit(prompt('p')); await held.entered; }
    await one.session.close('reload');
    due = at !== 'a cut run' && at !== 'a new session';
    const before = runs, open = async () => sessionFixture(t, { ...options, file: one.file, waits: true, replies: ['done', 'done', 'done', 'done'].map(text => fauxAssistantMessage(text)) });
    let next = await open();
    assert.equal(await next.session.submit(notice('n')), 'accepted');
    await next.session.append('koa.note', null, 'text');
    const entry = await next.session.recordCommand(command);
    assert.equal(await next.session.recordCommand(command), entry);
    await turns();
    assert.deepEqual([next.faux.state.callCount, runs, next.session.running], [0, before, true]);
    const drain = next.session.drain();
    assert.deepEqual(drain.holds(), []);
    await drain.safe;
    drain.release();
    if (reloads) {
      await next.session.close('reload');
      assert.deepEqual([next.faux.state.callCount, runs], [0, before]);
      next = await open();
      assert.equal(await next.session.submit(notice('n')), 'duplicate');
      await turns();
      assert.deepEqual([next.faux.state.callCount, runs], [0, before]);
    }
    next.session.resume();
    await next.until(event => settled(event) && !next.session.working);
    const stored = await rows(next.store);
    assert.deepEqual([stored.filter(row => row === 'custom: n').length, stored.filter(row => row === 'custom: text').length, stored.at(-1)], [1, 1, 'assistant: done']);
    assert.equal(runs, at === 'a running safe tool' ? before + 1 : before);
    assert.equal(next.events.filter(settled).length, 1);
    if (at === 'a running safe tool') assert.deepEqual(next.events.flatMap(({ type }) => type === 'tool_execution_end' || type === 'turn_end' ? [type] : []).slice(0, 2), ['tool_execution_end', 'turn_end']);
    assert.deepEqual(next.notices, []);
    assert.equal((await next.store.since(0)).some(({ type }) => type === 'compaction'), at === 'an idle compaction' || at === 'a cut compaction');
  });
}

test('a stop before resume() aborts the work of a submit', async t => {
  const { session, faux, reopen } = await sessionFixture(t, { waits: true, replies: [fauxAssistantMessage('done')] });
  await session.submit(prompt('p'));
  await turns();
  const next = await reopen('stop');
  next.session.resume();
  await turns();
  assert.deepEqual([faux.state.callCount, next.session.working], [0, false]);
});

test('a crash is recovered when a submit before resume() starts the scheduler', async t => {
  const held = gate(fauxAssistantMessage('never')), settings = { retry: { enabled: false } };
  const one = await sessionFixture(t, { settings, replies: [held.reply] });
  await one.session.submit(prompt('p'));
  await held.entered;
  const next = await crash(t, one, { settings, waits: true, replies: [fauxAssistantMessage('done'), fauxAssistantMessage('done')] });
  await next.session.submit(prompt('q'));
  await turns();
  assert.equal(next.faux.state.callCount, 0);
  next.session.resume();
  await next.until(event => settled(event) && !next.session.working);
  assert.deepEqual((await rows(next.store)).filter(row => row !== 'assistant: '), ['user: p', 'assistant: done', 'user: q', 'assistant: done']);
  assert.deepEqual(next.notices, []);
});

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const image = (data = png) => ({ type: 'image' as const, data, mimeType: 'image/png' });

test('the model and its requests go by the view of the plugins, and Session.models is the plain runtime', async t => {
  const asked: string[] = [], models = await ModelRuntime.create({ authPath: '/tmp/koa-session-none/auth.json', modelsPath: null, refreshOnCreate: false });
  lateModels(models);
  const view = viewOf(models, {
    getModel(provider, id) { const model = models.getModel(provider, id); return model && { ...model, contextWindow: 77 }; },
    streamSimple(model) {
      asked.push(model.id);
      const out = createAssistantMessageEventStream();
      out.push({ type: 'done', reason: 'stop', message: { ...fauxAssistantMessage('routed'), stopReason: 'stop' } }); out.end();
      return out;
    },
  });
  const { session, store, until } = await sessionFixture(t, { plan: { models, model: 'late/agent-3' }, plugins: { bind: () => ({ ...bare(), models: view }) } });
  assert.equal(session.models, models);
  assert.deepEqual([session.model?.contextWindow, (await session.usage()).window], [77, 77]);
  await session.submit(prompt('p'));
  await until(settled);
  assert.deepEqual([asked, (await rows(store)).at(-1)], [['agent-3'], 'assistant: routed']);
});

test('a plugin adds messages to a prompt that starts a run', async t => {
  const asked: unknown[] = [], held = gate(fauxAssistantMessage('one')), requests: string[][] = [];
  const { session, store, until, faux, reopen } = await sessionFixture(t, {
    replies: [held.reply, fauxAssistantMessage('two'), seen(requests, fauxAssistantMessage('three'))], parts: { loadContext: async () => ({ files: [], skills: [], templates: [], problems: [], expand: text => text.replace('/t', 'template') }) },
    plugins: { bind: () => ({ ...bare(), beforePrompt: async event => { asked.push(event); return [{ customType: 'hint', content: `for ${event.prompt}`, display: false, details: { a: 1 } }]; } }) },
  });
  await session.submit(prompt('p', '/t'));
  await held.entered;
  await session.submit(prompt('q'));
  held.open();
  await until(event => settled(event) && !session.working);
  assert.equal(await session.submit(prompt('p', '/t')), 'duplicate');
  await session.submit(prompt('l', 'l', { literal: true }));
  await until(event => settled(event) && !session.working && faux.state.callCount === 3);
  await session.submit(prompt('l', 'l', { literal: true }));
  assert.deepEqual(asked, [{ prompt: 'template', images: [] }, { prompt: 'l', images: [] }]);
  assert.deepEqual(await rows(store), ['user: template', 'custom: for template', 'assistant: one', 'user: q', 'assistant: two', 'user: l', 'custom: for l', 'assistant: three']);
  const next = await reopen();
  assert.equal(await next.session.submit(prompt('p', '/t')), 'duplicate');
  assert.equal(asked.length, 2);
});

test('the messages of a plugin are dropped when a run starts first, and only user prompts wait for it', async t => {
  const asked = signalled(), answer = signalled(), held = gate(fauxAssistantMessage('one'));
  let hangs = false;
  const { session, store, until } = await sessionFixture(t, { replies: [held.reply, fauxAssistantMessage('two')], plugins: { bind: () => ({ ...bare(), beforePrompt: async () => {
    asked.resolve();
    if (hangs) return new Promise(() => {});
    await answer.promise;
    return [{ customType: 'hint', content: 'hint', display: true }];
  } }) } });
  const sent = session.submit(prompt('p'));
  await asked.promise;
  assert.equal(await session.submit(notice('n')), 'accepted');
  await held.entered;
  answer.resolve();
  assert.equal(await sent, 'accepted');
  held.open();
  await until(event => settled(event) && !session.working);
  assert.deepEqual(await rows(store), ['custom: n', 'assistant: one', 'user: p', 'assistant: two']);
  hangs = true;
  const waits = assert.rejects(session.submit(prompt('q')), /closed/);
  await session.close('stop');
  await waits;
});

test('the resources of the plugins come into the context before the open ends', async t => {
  const loads: unknown[] = [], reasons: string[] = [], requests: string[] = [];
  const skill = (name: string) => ({ name, description: `About ${name}`, filePath: `/skills/${name}/SKILL.md`, baseDir: `/skills/${name}`, disableModelInvocation: false, sourceInfo: createSyntheticSourceInfo(`/skills/${name}`, { source: 'test' }) });
  const { session, notices, until, reopen } = await sessionFixture(t, {
    replies: [context => { requests.push(JSON.stringify(context.messages)); return fauxAssistantMessage('done'); }], plan: { skillPaths: ['/own'] },
    parts: { loadContext: async ({ skillPaths, promptPaths = [] }) => {
      loads.push([skillPaths, promptPaths]);
      return { files: [], skills: skillPaths.map(path => skill(path.slice(1))), templates: promptPaths.map(path => ({ name: path.slice(1), description: '', content: '', filePath: path, sourceInfo: createSyntheticSourceInfo(path, { source: 'test' }) })), problems: skillPaths.map(path => ({ path, message: 'bad' })), expand: text => `${promptPaths.length} ${text}` };
    } },
    plugins: { bind: () => ({ ...bare(), start: async () => { reasons.push('start'); }, resources: async reason => { reasons.push(reason); return { skillPaths: ['/more'], promptPaths: ['/t'] }; } }) },
  });
  assert.deepEqual([loads, reasons], [[[['/own'], []], [['/own', '/more'], ['/t']]], ['start', 'startup']]);
  assert.deepEqual([session.skills.map(({ name }) => name), session.prompts.map(({ name }) => name), notices.map(({ message }) => message)], [['own', 'more'], ['t'], ['/own: bad', '/more: bad']]);
  assert.match(session.systemPrompt().text, /About more/);
  await session.submit(prompt('p'));
  await until(settled);
  assert.match(requests[0] ?? '', /About more.*1 p/);
  await reopen('reload');
  assert.deepEqual(reasons.slice(2), ['start', 'reload']);
});

test('the actions of the host reach the plugins', async t => {
  const refuse = async () => { throw Error('no'); }, host = { shutdown() {}, newSession: refuse, fork: refuse, switchSession: refuse, reload: refuse };
  let given: unknown;
  await sessionFixture(t, { plan: { host }, plugins: { bind: plan => { given = plan.host; return bare(); } } });
  assert.equal(given, host);
});

test('images of a plugin reach the model by the rules of a user\'s image, and the queue gives them back', async t => {
  const held = gate(fauxAssistantMessage('one')), requests: string[][] = [], blocks = [{ type: 'text' as const, text: 'look' }, image(), image('bm8gaW1hZ2U='), { type: 'text' as const, text: 'end' }];
  const kinds: FauxResponseFactory = context => { requests.push(context.messages.flatMap(({ role, content }) => role === 'user' && typeof content !== 'string' ? content.map(block => block.type === 'text' ? block.text : block.type) : [])); return fauxAssistantMessage('two'); };
  const { session, store, until, faux } = await sessionFixture(t, { replies: [kinds, held.reply, kinds], models: [{ id: 'one', input: ['text', 'image'] }] });
  await session.append('koa.shot', { a: 1 }, blocks);
  const [shot] = await store.since(0);
  assert.ok(shot?.type === 'custom_message' && typeof shot.content !== 'string');
  assert.deepEqual([shot.content.map(({ type }) => type), shot.details], [['text', 'image', 'text', 'text'], { a: 1 }]);
  await session.submit({ ...notice('n'), content: blocks });
  await until(settled);
  const [request = []] = requests;
  assert.deepEqual(request.map(text => ['look', 'image', 'end'].includes(text) ? text : 'hint'), ['look', 'image', 'hint', 'end', 'look', 'image', 'hint', 'end']);
  await session.submit(prompt('p'));
  await held.entered;
  await session.submit({ ...notice('w'), content: blocks });
  const [queued] = session.queued, [withdrawn] = await session.withdraw(['w']);
  assert.ok(queued?.type === 'custom' && typeof queued.content !== 'string');
  assert.deepEqual(queued.content.map(({ type }) => type), ['text', 'image', 'text', 'text']);
  assert.deepEqual(withdrawn, queued);
  held.open();
  await until(event => settled(event) && faux.state.callCount === 2);
});

test('a run that a plugin continues starts and settles', async t => {
  const { session, store, events, until } = await sessionFixture(t, { replies: [fauxAssistantMessage('one'), fauxAssistantMessage('two')] });
  await session.submit(prompt('p'));
  await until(settled);
  const root = await session.harness.root(BACKGROUND_CONTEXT), from = events.length, states: boolean[][] = [];
  session.subscribe(event => { if (event.type === 'agent_start' || settled(event)) states.push([session.running, session.working]); });
  await session.append('koa.note', null, 'more');
  await root.submit({ type: 'continue' }, BACKGROUND_CONTEXT);
  await until(settled, from);
  assert.deepEqual(events.slice(from).flatMap(({ type }) => type === 'agent_start' || type === 'agent_settled' ? [type] : []), ['agent_start', 'agent_settled']);
  assert.deepEqual([states, (await rows(store)).at(-1)], [[[true, true], [false, false]], 'assistant: two']);
});

test('the active tools are of this process, and the prompt text is the one of the request', async t => {
  const requests: { tools: string[]; prompt: string }[] = [];
  const look: FauxResponseFactory = context => {
    const tools = new Set<string>(), sections = new Map<string, string>();
    for (const message of context.messages) if (message.role === 'system') {
      for (const { name } of message.toolsAdded ?? []) tools.add(name);
      for (const { name } of message.toolsRemoved ?? []) tools.delete(name);
      for (const [key, text] of Object.entries(message.sections ?? {})) if (text === null) sections.delete(key); else sections.set(key, text);
    }
    requests.push({ tools: [...tools].toSorted(), prompt: [...sections.values()].join('\n\n') });
    return fauxAssistantMessage('done');
  };
  const { session, until, events, reopen } = await sessionFixture(t, { extensions: [echo], replies: [look, look], settings: { defaultTools: ['read'] } });
  assert.deepEqual(session.tools.map(({ name, active }) => [name, active]), [['read', true], ['echo', true]]);
  await session.setActiveTools(['read', 'nothing']);
  assert.deepEqual(session.tools.map(({ name, active }) => [name, active]), [['read', true], ['echo', false]]);
  const text = session.systemPrompt().text;
  await session.submit(prompt('p'));
  await until(settled);
  assert.deepEqual(requests[0]?.tools, ['read']);
  assert.ok(text && requests[0]?.prompt.includes(text));
  assert.equal(events.filter(settled).length, 1);
  // As in pi, a reload opens the tool of an extension again.
  const next = await reopen();
  assert.deepEqual(next.session.tools.map(({ active }) => active), [true, true]);
  await next.session.submit(prompt('q'));
  await next.until(settled);
  assert.deepEqual(requests[1]?.tools, ['echo', 'read']);
});

test('setActiveTools forgets a loaded tool that it leaves out, and keeps the others', async t => {
  const waits = (name: string) => defineTool({ name, description: name, parameters: obj({ text: str() }), deferred: true, execute: async () => ({}) });
  const { session, reopen } = await sessionFixture(t, { extensions: [defineExtension({ name: 'later', tools: [waits('one'), waits('two')] })] }), root = await session.harness.root(BACKGROUND_CONTEXT);
  await root.commit(async tx => { (await tx.doc(AgentDoc, root.id)).modelTools = { remove: ['x'], add: ['one', 'two'] }; }, BACKGROUND_CONTEXT);
  await session.setActiveTools(['two']);
  assert.deepEqual((await session.harness.snapshot(AgentDoc, root.id, BACKGROUND_CONTEXT))?.modelTools, { remove: ['x'], add: ['two'] });
  assert.deepEqual(session.tools.flatMap(({ name, active, deferred }) => deferred ? [[name, active]] : []), [['one', false], ['two', true]]);
  assert.deepEqual((await reopen()).session.tools.flatMap(({ name, active, deferred }) => deferred ? [[name, active]] : []), [['one', false], ['two', true]]);
});

test('a reload keeps a built-in tool off and an opened tool open, also for the request that it cut', async t => {
  const small = (name: string, more: object = {}) => defineExtension({ name, tools: [{ ...defineTool({ name, description: name, parameters: obj({}), execute: async () => ({}) }), ...more }] });
  const late = [small('found', { deferred: true }), small('quiet', { defaultActive: false })], extensions = [...late];
  const held = gate(fauxAssistantMessage('cut')), offered: string[][] = [];
  const look: FauxResponseFactory = ({ messages }) => { offered.push(messages.flatMap(message => message.role === 'system' ? message.toolsAdded?.map(({ name }) => name) ?? [] : []).toSorted()); return fauxAssistantMessage('done'); };
  const { session, faux, reopen } = await sessionFixture(t, { extensions, settings: { defaultTools: ['read', 'write'] } });
  const active = (at: typeof session) => at.tools.flatMap(({ name, active }) => active ? [name] : []);
  assert.deepEqual(active(session), ['read', 'write']);
  await session.setActiveTools(['read', 'found', 'quiet']);
  const text = session.systemPrompt().text;
  faux.setResponses([held.reply]);
  await session.submit(prompt('p'));
  await held.entered;
  faux.setResponses([look]);
  const cut = await reopen();
  await cut.until(settled);
  assert.deepEqual([active(cut.session), cut.session.systemPrompt().text, offered], [['read', 'found', 'quiet'], text, [['found', 'quiet', 'read']]]);
  // A tool that is gone opens when it registers, and a new tool is open.
  extensions.length = 0;
  const without = await cut.reopen();
  await without.session.setActiveTools(['read']);
  extensions.push(...late, small('fresh'));
  const back = await without.reopen();
  assert.deepEqual(active(back.session), ['read', 'found', 'quiet', 'fresh']);
  // A new start has the default set, and forgets the switch.
  const started = await back.reopen('lost');
  assert.deepEqual(active(started.session), ['read', 'write', 'fresh']);
  assert.deepEqual(active((await started.reopen()).session), ['read', 'write', 'fresh']);
});

test('a real plugin routes a virtual model, adds a message to a prompt and switches a tool off', async t => {
  const dir = await mkdtemp('/tmp/koa-session-'), dirs = koaDirs({}, dir);
  await mkdir(dirs.config, { recursive: true });
  await mkdir(join(dir, '.pi/extensions'), { recursive: true });
  await writeFile(join(dirs.config, 'settings.json'), '{"koa":{"memory":false}}');
  await writeFile(join(dir, '.pi/extensions/plan.ts'), `export default pi => {
    pi.registerVirtualModel({ provider: 'auto', id: 'pick', name: 'Pick', thinkingLevels: ['off'], route: (_request, ctx) => ({ model: ctx.modelRegistry.find('faux', 'faux-1'), thinkingLevel: 'off' }) });
    pi.on('before_agent_start', ({ prompt }) => ({ message: { customType: 'fact', content: 'about ' + prompt, display: true } }));
    pi.registerCommand('plan', { handler: async () => { pi.setActiveTools(pi.getActiveTools().filter(name => name !== 'write')); } });
  };`);
  const { loadPlugins } = await import('./koa-extensions.ts'), { loadSdk } = await import('./koa-sdk.ts');
  const faux = fauxProvider(), offered: string[][] = [];
  (await (await loadSdk()).modelRuntime()).registerNativeProvider(faux.provider);
  const plugins = await loadPlugins({ dirs, cwd: dir, trusted: true, projects: [] });
  assert.deepEqual(plugins.problems, []);
  const { session, store, until, notices, events } = await sessionFixture(t, { dir, plan: { plugins, models: plugins.models, model: 'auto/pick' } });
  assert.equal(session.model?.id, 'pick');
  const look: FauxResponseFactory = context => {
    const tools = new Set<string>();
    for (const message of context.messages) if (message.role === 'system') {
      for (const { name } of message.toolsAdded ?? []) tools.add(name);
      for (const { name } of message.toolsRemoved ?? []) tools.delete(name);
    }
    offered.push([...tools]);
    return fauxAssistantMessage('done');
  };
  faux.setResponses([look, look]);
  await session.submit(prompt('p'));
  await until(settled);
  await session.commands.find(({ name }) => name === 'plan')?.run('', { select: async () => undefined, input: async () => undefined, confirm: async () => false, editor: async () => undefined, notify() {}, setStatus() {}, setEditorText() {} });
  const from = events.length;
  await session.submit(prompt('task', 'task', { literal: true }));
  await until(settled, from);
  assert.deepEqual(offered.map(tools => tools.includes('write')), [true, false]);
  assert.deepEqual(await rows(store), ['user: p', 'custom: about p', 'assistant: done', 'user: task', 'custom: about task', 'assistant: done']);
  assert.deepEqual(notices, []);
});

test('a child\'s task before resume() asks the plugins and does not wait for resume()', async t => {
  const asked: string[] = [];
  const { session, store, until, faux } = await sessionFixture(t, { waits: true, replies: [fauxAssistantMessage('done')], plugins: { bind: () => ({ ...bare(), beforePrompt: async ({ prompt }) => { asked.push(prompt); return [{ customType: 'hint', content: 'hint', display: true }]; } }) } });
  assert.equal(await session.submit(prompt('t', 'task', { literal: true })), 'accepted');
  assert.deepEqual([asked, faux.state.callCount], [['task'], 0]);
  session.resume();
  await until(settled);
  assert.deepEqual(await rows(store), ['user: task', 'custom: hint', 'assistant: done']);
});

test('a session finds its conversation among more than a thousand', async t => {
  const { session, reopen } = await sessionFixture(t), { harness } = session, last = await harness.commit(async tx => {
    for (let made = 0; made < 1001; made++) await tx.createConversation({ ownership: { kind: 'ownerless' } });
  }, BACKGROUND_CONTEXT).then(() => harness.createConversation({ ownership: { kind: 'ownerless' } }, BACKGROUND_CONTEXT));
  await last.commit(async tx => { (await tx.doc(Self)).conversation = last.id; }, BACKGROUND_CONTEXT);
  const next = await reopen();
  await next.session.append('koa.note', null, 'mine');
  const own = await next.session.harness.conversation(last.id, BACKGROUND_CONTEXT);
  assert.deepEqual((await own?.entries({ order: 'ascending' }, 9, undefined, BACKGROUND_CONTEXT))?.items.map(({ kind }) => kind), ['koa.custom']);
});

test('the fixture stops a command that a test left, after the session closed', async () => {
  const hooks: (() => unknown)[] = [], { dir, session } = await sessionFixture({ after: hook => hooks.push(hook) });
  execFileSync('mkfifo', [join(dir, 'gate')]);
  const run = await startRun({ dir: join(dir, 'runs', 'left'), argv: ['/bin/cat', 'gate'], cwd: dir, env: { PATH: '/usr/bin:/bin' } });
  for (const hook of hooks) await hook();
  assert.equal((await run.ended).type, 'signal');
  await assert.rejects(readFile(join(dir, 'session.sqlite')), { code: 'ENOENT' });
  await assert.rejects(session.submit(prompt('p')), /closed/);
});

test('a summary asks for the output limit of pi and ends with the files of the messages, as pi does', async t => {
  type Compaction = typeof import('./node_modules/@earendil-works/pi-coding-agent/dist/core/compaction/compaction.js');
  const { prepareCompaction, compact } = await fromPi<Compaction>('core/compaction/compaction.js');
  const limits: unknown[] = [], file = (name: string, path: string) => fauxToolCall(name, { path, ...(name === 'write' ? { content: 'x'.repeat(500) } : name === 'edit' ? { edits: [{ oldText: 'x', newText: 'y' }] } : {}) });
  const summary: FauxResponseFactory = (_context, options) => { limits.push(options?.maxTokens); return fauxAssistantMessage('the summary'); };
  const { session, store, until, events, faux, dir, models } = await sessionFixture(t, { settings: { compaction: { keepRecentTokens: 1 } } });
  await writeFile(join(dir, 'a.txt'), 'a');
  await writeFile(join(dir, 'b.txt'), 'b');
  const entries: SessionEntry[] = [], own = async () => (await store.since(0)).flatMap(entry => entry.type === 'compaction' ? [entry.summary] : []);
  const turn = async (id: string, calls: ReturnType<typeof fauxToolCall>[]) => {
    faux.setResponses([fauxAssistantMessage(calls, { stopReason: 'toolUse' }), fauxAssistantMessage(`did ${id}`)]);
    const from = events.length;
    await session.submit(prompt(id));
    await until(settled, from);
  };
  const model = session.model;
  assert.ok(model);
  let seenTo = 0;
  const inPi = async () => {
    for (const entry of await store.since(seenTo)) if (entry.type === 'message' && Number(entry.id) > seenTo) entries.push({ type: 'message', id: entry.id, parentId: entries.at(-1)?.id ?? null, timestamp: entry.timestamp, message: entry.message });
    seenTo = Number((await store.since(0)).at(-1)?.id);
    const plan = prepareCompaction(entries, { enabled: true, reserveTokens: 16384, keepRecentTokens: 1 });
    assert.ok(plan);
    const made = await compact(plan, model, undefined, undefined, undefined, undefined, undefined, (...args) => models.streamSimple(...args));
    entries.push({ type: 'compaction', id: `c${entries.length}`, parentId: entries.at(-1)?.id ?? null, timestamp: '', ...made });
    return made.summary.slice(made.summary.indexOf('\n\n<read-files>'));
  };
  await turn('p', [file('read', 'b.txt'), file('read', 'a.txt'), file('write', 'new.txt')]);
  await turn('q', []);
  const lists = [];
  for (const step of [1, 2]) {
    if (step === 2) { await turn('r', [file('edit', 'a.txt'), file('read', 'new.txt')]); await turn('s', []); }
    faux.setResponses([summary, summary, summary]);
    lists.push(await inPi());
    faux.setResponses([summary]);
    await session.compact();
  }
  assert.deepEqual(lists, ['\n\n<read-files>\na.txt\nb.txt\n</read-files>\n\n<modified-files>\nnew.txt\n</modified-files>', '\n\n<read-files>\nb.txt\n</read-files>\n\n<modified-files>\na.txt\nnew.txt\n</modified-files>']);
  assert.deepEqual(await own(), lists.map(text => `the summary${text}`));
  assert.ok(limits.length >= 4 && limits.every(limit => limit === undefined));
});

test('the files of a script are in the summary, and a summary of a plugin has no list', async t => {
  const long = `${'./'.repeat(120)}a.txt`;
  let own = false;
  const { session, store, faux, dir } = await sessionFixture(t, {
    settings: { compaction: { keepRecentTokens: 1 } }, plan: { installed: [{ extensions: [], codemode: true, onExtension: () => () => {} }] },
    extensions: [defineExtension({ name: 'own', hooks: [hook(CompactionTask, { beforeCompact: () => own ? { kind: 'summary', summary: 'of the plugin' } : undefined })] })],
    replies: [fauxAssistantMessage(fauxToolCall('codemode', { code: `await tools.read({ path: "${long}" }); await tools.write({ path: "b.txt", content: "x".repeat(500) });` }), { stopReason: 'toolUse' }), fauxAssistantMessage('one')],
  });
  await writeFile(join(dir, 'a.txt'), 'a');
  const turn = async (id: string) => { const done = signalled(), off = session.subscribe(event => { if (settled(event)) done.resolve(); }); await session.submit(prompt(id)); await done.promise; off(); };
  await turn('p');
  faux.setResponses([fauxAssistantMessage('two'), fauxAssistantMessage('the summary'), fauxAssistantMessage('three')]);
  await turn('q');
  await session.compact();
  await turn('r');
  own = true;
  await session.compact();
  assert.deepEqual((await store.since(0)).flatMap(entry => entry.type === 'compaction' ? [entry.summary] : []), [`the summary\n\n<read-files>\n${long}\n</read-files>\n\n<modified-files>\nb.txt\n</modified-files>`, 'of the plugin']);
});

test('the files of an imported summary go on in the next one', async t => {
  const dir = await mkdtemp('/tmp/koa-session-'), source = join(dir, 'old.jsonl'), file = join(dir, 'new.sqlite'), at = new Date(1).toISOString();
  const user = (text: string) => ({ type: 'message', message: { role: 'user', content: text, timestamp: 1 } });
  const bodies = [user('old'), user('kept'), { type: 'compaction', summary: 'of pi\n\n<read-files>\na.txt\nb.txt\n</read-files>\n\n<modified-files>\nc.txt\n</modified-files>', firstKeptEntryId: '2', tokensBefore: 9, details: { readFiles: ['a.txt', 'b.txt'], modifiedFiles: ['c.txt'] } }];
  await writeFile(source, [{ type: 'session', version: 3, id: 'old', timestamp: at, cwd: dir }, ...bodies.map((body, index) => ({ ...body, id: String(index + 1), parentId: index ? String(index) : null, timestamp: at }))].map(line => JSON.stringify(line)).join('\n'));
  await importSession({ source, target: file, id: 'new' });
  const { session, store, until } = await sessionFixture(t, { dir, file, settings: { compaction: { keepRecentTokens: 1 } }, replies: [fauxAssistantMessage(fauxToolCall('write', { path: 'a.txt', content: 'a' }), { stopReason: 'toolUse' }), fauxAssistantMessage('done'), fauxAssistantMessage('the summary')] });
  await session.submit(prompt('p'));
  await until(settled);
  await session.compact();
  const last = (await store.since(0)).findLast(entry => entry.type === 'compaction');
  assert.equal(last?.type === 'compaction' && last.summary, 'the summary\n\n<read-files>\nb.txt\n</read-files>\n\n<modified-files>\na.txt\nc.txt\n</modified-files>');
});

const userCommand = { id: 'c', role: 'bashExecution' as const, command: 'ls', output: 'files', exitCode: 0, cancelled: true, truncated: false, timestamp: 1 };
const queuedIds = (session: Session) => session.queued.map(({ id }) => id);
test('halt() stores the end of a run before its tool ends, and the next open goes on only with the queue', async t => {
  const started = signalled(), late = signalled(), asked: string[][] = [];
  let runs = 0;
  const deaf = tool('deaf', async () => { runs++; started.resolve(); await late.promise; return 'late'; }, 'safe');
  t.after(() => late.resolve());
  const one = await sessionFixture(t, { extensions: [deaf], replies: [call('deaf'), fauxAssistantMessage('never')] });
  await one.session.submit(prompt('p'));
  await started.promise;
  await one.session.submit(later('q'));
  await one.session.halt();
  await assert.rejects(one.session.submit(notice('n', 'n', { mode: 'steer' })), /The session is closed/);
  await assert.rejects(one.session.append('note', null, 'text for the model'), /The session is closed/);
  assert.deepEqual(queuedIds(one.session), ['q']);
  const next = await crash(t, one, { extensions: [deaf], replies: [seen(asked, fauxAssistantMessage('done'))] });
  await next.until(event => event.type === 'entry' && event.entry.type === 'message' && event.entry.message.role === 'assistant' && contentText(event.entry.message.content) === 'done');
  assert.deepEqual([asked, runs, queuedIds(next.session)], [[['p', 'q']], 1, []]);
});

test('after halt() an idle session starts no run for an input that is past its check, and records a user command', async t => {
  const fitted = signalled(), { session, store, faux } = await sessionFixture(t, { replies: [fauxAssistantMessage('never')], parts: { idleCompactionDue: async () => { await fitted.promise; return false; } } });
  const late = assert.rejects(session.submit(notice('n')), /The session is closed/);
  await turns();
  await session.halt();
  fitted.resolve();
  await late;
  await session.recordCommand(userCommand);
  await turns();
  assert.deepEqual([faux.state.callCount, session.working, queuedIds(session), (await store.since(0)).filter(entry => entry.type === 'message').map(({ message }) => message.role)], [0, false, [], ['bashExecution']]);
});

// A compaction during a run ends the run, so the input behind it waits in an idle session.
async function compacting(t: TestContext) {
  const run = gate(fauxAssistantMessage('cut')), summary = gate(fauxAssistantMessage('cut'));
  const one = await sessionFixture(t, { settings: { compaction: { keepRecentTokens: 1 } }, replies: [fauxAssistantMessage('one'), run.reply, summary.reply, fauxAssistantMessage('never')] });
  await one.session.submit(prompt('p'));
  await one.until(settled);
  await one.session.submit(prompt('r'));
  await run.entered;
  await one.session.submit(later('q'));
  const work = one.session.compact();
  work.catch(() => {});
  await summary.entered;
  return { ...one, work };
}
for (const at of ['a run', 'a compaction'] as const) test(`a user command that ends after halt() in ${at} has one row, also when the next open records it again`, async t => {
  const started = signalled(), late = signalled(), deaf = tool('deaf', async () => { started.resolve(); await late.promise; return 'late'; });
  t.after(() => late.resolve());
  const one = at === 'a compaction' ? await compacting(t) : await sessionFixture(t, { extensions: [deaf], replies: [call('deaf'), fauxAssistantMessage('never')] }), { session, store, faux } = one;
  if (at === 'a run') { await session.submit(prompt('p')); await started.promise; await session.submit(later('q')); }
  const asked = faux.state.callCount;
  await session.halt();
  const recorded = session.recordCommand(userCommand);
  late.resolve();
  const entry = await recorded, commands = async (from: Store) => (await from.since(0)).filter(entry => entry.type === 'message' && entry.message.role === 'bashExecution').length;
  assert.equal(await session.recordCommand(userCommand), entry);
  assert.deepEqual([queuedIds(session), session.running, faux.state.callCount, await commands(store)], [['q'], false, asked, 1]);
  if (at === 'a run') assert.deepEqual((await kinds(store)).slice(0, 3), ['user', 'assistant', 'toolResult']);
  await session.close('quit');
  const next = await crash(t, one, { waits: true, extensions: [deaf], replies: [] });
  assert.deepEqual(queuedIds(next.session), ['q']);
  assert.equal(await next.session.recordCommand(userCommand), entry);
  assert.equal(await commands(next.store), 1);
});

for (const way of ['a user abort', 'a compaction'] as const) test(`halt() during ${way} starts no run for the queue, and the next open does`, async t => {
  const started = signalled(), late = signalled(), asked: string[][] = [], deaf = tool('deaf', async () => { started.resolve(); await late.promise; return 'late'; });
  t.after(() => late.resolve());
  const one = way === 'a compaction' ? await compacting(t) : { ...await sessionFixture(t, { extensions: [deaf], replies: [call('deaf'), fauxAssistantMessage('never')] }), work: undefined }, { session, faux } = one;
  if (!one.work) { await session.submit(prompt('p')); await started.promise; await session.submit(later('q')); }
  const calls = faux.state.callCount, under = one.work ? assert.rejects(one.work, /Compaction cancelled/) : session.abort();
  await session.halt();
  const next = await crash(t, one, { extensions: [deaf], replies: [seen(asked, fauxAssistantMessage('done'))] });
  await next.until(event => event.type === 'entry' && event.entry.type === 'message' && event.entry.message.role === 'assistant' && contentText(event.entry.message.content) === 'done');
  assert.deepEqual([asked.length, asked[0]?.at(-1), queuedIds(next.session)], [1, 'q', []]);
  late.resolve();
  await under;
  await turns();
  assert.deepEqual([faux.state.callCount, session.running, queuedIds(session)], [calls, false, ['q']]);
  await session.halt();
  await session.close('quit');
  await session.halt();
});

test('halt() leaves the wait after interrupt() and the old prompts, and the next open goes on with the rest', async t => {
  const held = gate(fauxAssistantMessage('never')), report = gate(fauxAssistantMessage('never')), requests: string[][] = [], old = ['q followUp', 'r steer'];
  const one = await sessionFixture(t, { replies: [held.reply] });
  await one.session.submit(prompt('p'));
  await held.entered;
  for (const input of [later('q'), notice('n'), steer('r')]) await one.session.submit(input);
  const waiting = await crash(t, one, { waits: true, replies: [fauxAssistantMessage('never')] });
  assert.equal(await waiting.session.interrupt(async () => {}), true);
  waiting.session.resume();
  await waiting.session.halt();
  await assert.rejects(waiting.session.submit(prompt('late')), /The session is closed/);
  await assert.rejects(waiting.session.submit(notice('late', 'late', { wakes: true })), /The session is closed/);
  const entry = await waiting.session.recordCommand(userCommand);
  assert.equal(await waiting.session.recordCommand(userCommand), entry);
  const woken = await waiting.reopen('quit');
  woken.faux.setResponses([report.reply]);
  woken.session.resume();
  await turns();
  assert.deepEqual([woken.session.waits, queue(woken.session), woken.session.working, (await rows(woken.store)).filter(row => row.startsWith('bash')).length], [true, ['q followUp', 'n followUp', 'r steer'], false, 0]);
  assert.equal(await woken.session.recordCommand(userCommand), entry);
  await woken.session.submit(prompt('w'));
  await report.entered;
  await woken.session.halt();
  assert.deepEqual(queue(woken.session), ['q followUp', 'r steer', 'w followUp']);
  const next = await crash(t, woken, { replies: [seen(requests, fauxAssistantMessage('done'))] });
  await next.until(event => settled(event) && !next.session.working);
  assert.deepEqual([requests.length, requests[0]?.at(-1), queue(next.session), next.session.waits], [1, 'w', old, false]);
  assert.deepEqual((await next.session.withdraw(['q', 'r'])).map(({ id, mode }) => `${id} ${mode}`), old);
});

test('a prompt that is refused does not wake an interrupted session', async t => {
  const held = gate(fauxAssistantMessage('never')), one = await sessionFixture(t, { replies: [held.reply] });
  await one.session.submit(prompt('p'));
  await held.entered;
  const { session, faux } = await crash(t, one, { waits: true, replies: [fauxAssistantMessage('never')],
    plugins: { bind: () => ({ ...bare(), beforePrompt: async () => [{ customType: 'hint', content: 'hint', display: true, details: { a: NaN } }] }) } });
  assert.equal(await session.interrupt(async () => {}), true);
  session.resume();
  await assert.rejects(session.submit(prompt('w')));
  await session.submit(notice('n'));
  await turns();
  assert.deepEqual([session.waits, session.working, queue(session), faux.state.callCount], [true, false, ['n followUp'], 0]);
});

for (const name of ['spawn_agent', 'message_agent', 'post_message']) test(`${name} that fails because koa reloads runs again in the next koa`, async t => {
  const { call: ask, children, entriesOf, eventually, open, prompt: say, treeFixture } = await import('./koa-tree-fixture.ts'), started = signalled(), release = signalled(), failed = signalled(), failures: string[] = [];
  const args: Record<string, Record<string, string>> = { spawn_agent: { topic: 'Work', name: 'kid', task: 'do the work' }, message_agent: { to: 'kid', message: 'hello' }, post_message: { topic: 'Work', message: 'hello' } };
  let held = false;
  const { start, kit } = await treeFixture(t, { answer: ({ text }) => text === 'set up' ? ask('spawn_agent', { topic: 'Work', name: 'kid', task: 'wait' }) : text === 'go' ? ask(name, args[name] ?? {}) : 'done' });
  const { loadPlugins } = kit;
  kit.loadPlugins = async (...given) => ({ ...await loadPlugins(...given), memory: async () => ({ extensions: [], commands: [], shutdown: async () => { if (!held) return; release.resolve(); await failed.promise; await turns(); } }) });
  // The tool starts its work only when koa closes.
  kit.openSession = (make => async plan => make({ ...plan, extensions: plan.extensions.map(extension => ({ ...extension, tools: (extension.tools ?? []).map(tool => ({ ...tool, execute: async (...given: Parameters<typeof tool.execute>) => {
    if (!held || tool.name !== name || failures.length) return tool.execute(...given);
    started.resolve();
    await release.promise;
    try { const result = await tool.execute(...given); failures.push(JSON.stringify(result)); return result; }
    catch (error) { failures.push(String(error)); throw error; }
    finally { setImmediate(failed.resolve); }
  } })) })) }))(kit.openSession);
  let { tree } = await start();
  if (name !== 'spawn_agent') { await open(tree.root).submit(say('set up')); await eventually(() => children(tree).length === 1 && !open(tree.root).working, 'the subagent'); }
  held = true;
  await open(tree.root).submit(say('go'));
  await started.promise;
  await tree.close('reload');
  assert.match(failures.join(), /stopping|session changed|moves to a new host/);
  ({ tree } = await start(undefined, { KOA_RELOAD: 'reload' }));
  const results = async () => (await entriesOf(tree.root)).flatMap(entry => entry.type === 'message' && entry.message.role === 'toolResult' && entry.message.toolName === name ? [entry.message] : []).slice(-1);
  await eventually(async () => (await results()).length && !open(tree.root).working, 'the result');
  const [result] = await results();
  assert.doesNotMatch(JSON.stringify(result), /stopping|session changed|could not|"isError":true/);
  assert.equal(children(tree).length, 1);
});

const stops = async (store: Store) => (await store.since(0)).flatMap(entry => entry.type !== 'message' ? [] : entry.message.role === 'user' ? [contentText(entry.message.content)] : entry.message.role === 'assistant' ? [`${contentText(entry.message.content)} ${entry.message.stopReason}`] : []);
test('an input that aborts is stored before the run ends: a copy from between has it and answers it once', async t => {
  const held = gate(fauxAssistantMessage('never')), asked: string[][] = [], one = await sessionFixture(t, { replies: [held.reply, fauxAssistantMessage('one')] }), { session } = one;
  await session.submit(prompt('p'));
  await held.entered;
  const asks = signalled(), goes = signalled(), abortTask = session.harness.abortTask.bind(session.harness);
  session.harness.abortTask = async (...given) => { asks.resolve(); await goes.promise; return abortTask(...given); };
  assert.equal(await session.submit(later('m'), { aborts: true }), 'accepted');
  await asks.promise;
  const next = await crash(t, one, { replies: [seen(asked, fauxAssistantMessage('first')), seen(asked, fauxAssistantMessage('second')), seen(asked, fauxAssistantMessage('never'))] });
  await next.until(settled);
  assert.deepEqual([(await stops(next.store)).filter(row => !/^ /.test(row)), asked.length, asked.at(-1)?.at(-1), queue(next.session)], [['p', 'first stop', 'm', 'second stop'], 2, 'm', []]);
  goes.resolve();
  await one.until(event => event.type === 'entry' && event.entry.type === 'message' && event.entry.message.role === 'assistant' && contentText(event.entry.message.content) === 'one');
  assert.deepEqual((await stops(one.store)).map(row => row.trim()), ['p', 'aborted', 'm', 'one stop']);
});

for (const mode of ['steer', 'followUp'] as const) test(`an input that aborts a run at its last boundary is always answered: ${mode}`, async t => {
  const rounds = 24, gates = Array.from({ length: rounds }, (_, at) => gate(fauxAssistantMessage(`p${at} done`)));
  const one = await sessionFixture(t, { replies: gates.map(({ reply }) => reply) }), { session, store, faux } = one;
  for (const [at, held] of gates.entries()) {
    faux.setResponses([held.reply, fauxAssistantMessage(`m${at} done`), fauxAssistantMessage('one too many')]);
    await session.submit({ ...prompt(`p${at}`) });
    await held.entered;
    held.open();
    for (let turn = 0; turn < at; turn++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(await session.submit({ ...later(`m${at}`), mode }, { aborts: true }), 'accepted');
    await eventually(() => !session.working, 'the end of the run');
    const rows = await stops(store), from = rows.lastIndexOf(`m${at}`);
    assert.deepEqual(rows.slice(from), [`m${at}`, `m${at} done stop`], `${at} turns after the answer`);
  }
});

test('an input that aborts ends a manual compaction and is answered once, and a duplicate of it ends no later compaction', async t => {
  const first = gate(fauxAssistantMessage('never')), second = gate(fauxAssistantMessage('the summary'));
  const one = await sessionFixture(t, { settings: { compaction: { keepRecentTokens: 1 } }, replies: [fauxAssistantMessage('one'), first.reply, fauxAssistantMessage('two'), second.reply] }), { session, store } = one;
  await session.submit(prompt('p'));
  await one.until(settled);
  const cut = assert.rejects(session.compact(), /^Error: Compaction cancelled$/);
  await first.entered;
  assert.equal(await session.submit(later('m'), { aborts: true }), 'accepted');
  await cut;
  await eventually(() => !session.working, 'the answer');
  assert.deepEqual([await stops(store), queue(session)], [['p', 'one stop', 'm', 'two stop'], []]);
  const whole = session.compact();
  await second.entered;
  assert.equal(await session.submit(later('m'), { aborts: true }), 'duplicate');
  second.open();
  await whole;
  assert.equal((await store.since(0)).filter(entry => entry.type === 'compaction').length, 1);
});

test('an input that aborts ends a manual compaction also when an older prompt waits, and each is answered once', async t => {
  const { session, store, faux, work } = await compacting(t);
  faux.setResponses([fauxAssistantMessage('q done'), fauxAssistantMessage('m done'), fauxAssistantMessage('never')]);
  const cut = assert.rejects(work, /^Error: Compaction cancelled$/);
  assert.equal(await session.submit(later('m'), { aborts: true }), 'accepted');
  await cut;
  await eventually(() => !session.working, 'the answers');
  assert.deepEqual([(await stops(store)).slice(-4), queue(session)], [['q', 'q done stop', 'm', 'm done stop'], []]);
});

test('an input that aborts starts an idle session, and a duplicate of it ends no run', async t => {
  const held = gate(fauxAssistantMessage('whole')), one = await sessionFixture(t, { replies: [fauxAssistantMessage('one'), held.reply] }), { session, store } = one;
  assert.equal(await session.submit(later('m'), { aborts: true }), 'accepted');
  await one.until(settled);
  await session.submit(prompt('p'));
  await held.entered;
  assert.equal(await session.submit(later('m'), { aborts: true }), 'duplicate');
  held.open();
  await eventually(() => !session.working, 'the end of the run');
  assert.deepEqual(await stops(store), ['m', 'one stop', 'p', 'whole stop']);
  await session.halt();
  await assert.rejects(session.submit(later('n'), { aborts: true }), /The session is closed/);
});

test('the save of a second page gives back the draft of the first with its file, and stores nothing', async t => {
  const { session } = await sessionFixture(t), file = { id: 'file', name: 'note.txt', path: '/tmp/file/note.txt', kind: 'file' as const, size: 1 };
  const draft = (text: string, attachments: typeof file[] = []) => ({ text, selection: { anchor: 0, head: 0 }, attachments });
  const save = (page: string, text: string, attachments?: typeof file[]) => saveDrafts(session, { page, revision: 1 }, [{ key: 'new', draft: draft(text, attachments), base: undefined }]);
  assert.deepEqual((await save('one', 'from one', [file])).others, {});
  assert.deepEqual(await save('two', 'from two'), { others: { new: { ...draft('from one', [file]), page: 'one', revision: 1 } }, kept: [file], dropped: [] });
});

test('the files of an entry and of a queued prompt count as sent', { timeout: 20_000 }, async t => {
  const held = gate(fauxAssistantMessage('done')), { session, until } = await sessionFixture(t, { replies: [held.reply, fauxAssistantMessage('next')] });
  const file = (id: string) => ({ id, name: id, path: `/tmp/${id}`, kind: 'file' as const, size: 1 }), started = Date.now();
  await session.submit(prompt('one', 'one', { attachments: [file('entry')] })); await held.entered;
  await session.submit(prompt('two', 'two', { mode: 'followUp', attachments: [file('waits')] }));
  assert.deepEqual(await sentFiles(session, started), { queued: new Set(['waits']), used: new Set(['entry']) });
  held.open(); await until(settled);
});
