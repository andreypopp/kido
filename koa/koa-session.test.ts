import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fauxAssistantMessage, fauxToolCall, type AssistantMessage, type FauxResponseFactory } from '@earendil-works/pi-ai';
import { defineExtension, defineTool, hook, ToolTask, type Extension } from '@earendil-works/pi-durable';
import { obj, str } from '@earendil-works/pi-schema';
import type { SessionEvent, Store } from './koa-contract.ts';
import { bare, gate, notice, prompt, sessionFixture } from './koa-session-fixture.ts';
import { isClosing, ownSettingsPath } from './koa-session.ts';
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

for (const [name, inputs] of [['one user prompt', [prompt('a')]], ['one report', [notice('a')]], ['several, one at a time', [prompt('a'), notice('b'), prompt('c', 'c', { mode: 'steer' }), prompt('d', 'd', { mode: 'steer' })]]] as const) {
  test(`abort keeps the queue and one run answers it: ${name}`, async t => {
    const held = gate(fauxAssistantMessage('never')), requests: string[][] = [];
    const { session, store, until, events } = await sessionFixture(t, { settings: { steeringMode: 'one-at-a-time', followUpMode: 'one-at-a-time' }, replies: [held.reply, seen(requests, fauxAssistantMessage('all'))] });
    await session.submit(prompt('first'));
    await held.entered;
    for (const input of inputs) await session.submit(input);
    assert.deepEqual(session.queued.map(({ id }) => id), inputs.map(({ id }) => id));
    await session.abort();
    const from = events.findIndex(settled) + 1;
    await until(settled, from);
    assert.deepEqual(requests, [['first', ...inputs.map(({ id }) => id)]]);
    assert.deepEqual(session.queued, []);
    assert.equal((await rows(store)).filter(row => row.endsWith(': all')).length, 1);
    for (const input of inputs) assert.equal(await session.submit(input), 'duplicate');
  });
}

test('an open answers inputs that were queued without a run', async t => {
  const held = gate(fauxAssistantMessage('never')), requests: string[][] = [];
  const { session, reopen } = await sessionFixture(t, { replies: [held.reply, seen(requests, fauxAssistantMessage('later'))] });
  await session.submit(prompt('first'));
  await held.entered;
  await session.submit(prompt('second'));
  const next = await reopen('stop');
  await next.until(settled);
  assert.deepEqual(requests, [['first', 'second']]);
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
  await session.recordCommand({ role: 'bashExecution', command: 'ls', output: 'files', exitCode: 0, cancelled: false, truncated: false, timestamp: 1, topic: 't' });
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
  await assert.rejects(session.compact(), /Nothing to compact/);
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

test('usage counts only what is new at each call', async t => {
  const { session, until, events, faux } = await sessionFixture(t, { extensions: [echo], replies: [call(), fauxAssistantMessage('done')] });
  await session.submit(prompt('p'));
  await until(settled);
  const [first, same] = await Promise.all([session.usage(), session.usage()]);
  assert.deepEqual(first.messages, { user: 1, assistant: 2, toolCalls: 1, toolResults: 1, total: 4 });
  assert.deepEqual(same.messages, first.messages);
  assert.ok(first.total.total > 0 && first.tokens);
  faux.setResponses([fauxAssistantMessage('more')]);
  const from = events.length;
  await session.submit(prompt('q'));
  await until(settled, from);
  assert.equal((await session.usage()).messages.total, 6);
});

test('the model and thinking level are stored in the session and as the default', async t => {
  const models = [{ id: 'one' }, { id: 'two', reasoning: true }];
  const { session, models: runtime, events, reopen, faux } = await sessionFixture(t, { models });
  assert.equal(session.model?.id, 'one');
  const two = runtime.getModel(faux.provider ?? '', 'two');
  assert.ok(two);
  await session.setModel(two);
  await session.setThinking('high');
  assert.deepEqual(events.flatMap(event => event.type === 'model_changed' ? [[event.previous?.id, event.model.id]] : []), [['one', 'two']]);
  assert.deepEqual([session.model?.id, session.thinking], ['two', 'high']);
  assert.ok(events.some(event => event.type === 'thinking_level_changed' && event.level === 'high'));
  const next = await reopen('stop');
  assert.deepEqual([next.session.model?.id, next.session.thinking, next.notices], ['two', 'high', []]);
});

test('a model that is missing gives a notice with the reason and the model in use', async t => {
  for (const [settings, plan, reason] of [
    [{ defaultProvider: 'claude-bridge', defaultModel: 'opus' }, {}, /claude-bridge\/opus is not available: its provider claude-bridge is not registered.*uses faux\//],
    [{ defaultProvider: 'faux', defaultModel: 'gone' }, {}, /faux\/gone is not available: the model is unknown.*uses faux\//],
    [{}, { model: 'claude-bridge/opus' }, /claude-bridge\/opus is not available: its provider claude-bridge is not registered/],
  ] as const) {
    const { notices, agentDir } = await sessionFixture(t, { settings, plan });
    assert.equal(notices.length, 1);
    assert.match(notices[0]?.message ?? '', reason);
    if (/registered/.test(reason.source)) assert.ok(notices[0]?.message.includes(ownSettingsPath(agentDir)));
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

const EXITS = { unsent: ['p'], submitted: ['p'], request: ['p'], stream: ['p'], safe: ['p'], unsafe: ['p'], cut: ['p'], compaction: ['old', 'p'], queued: ['p', 'q', 'r'] };
for (const [at, ids] of Object.entries(EXITS)) {
  test(`an exit loses and doubles no input: ${at}`, async t => {
    const dir = await mkdtemp('/tmp/koa-session-exit-');
    const code = await new Promise(resolve => { execFile(process.execPath, ['--experimental-import-text', join(import.meta.dirname, 'testdata/session-exit.ts'), dir, at], error => resolve(error?.code ?? 0)); });
    assert.equal(code, 9);
    const { session, store, until, events } = await sessionFixture(t, {
      dir, settings: { compaction: { keepRecentTokens: 1 } }, extensions: [tool('safe', () => 'again', 'safe'), tool('unsafe', () => 'again')], replies: Array.from({ length: 6 }, () => fauxAssistantMessage('done')),
    });
    const answers = await Promise.all(ids.map(id => session.submit(prompt(id))));
    assert.deepEqual(answers, ids.map(() => at === 'unsent' ? 'accepted' : 'duplicate'));
    if (session.working || session.queued.length || !events.some(settled)) await until(event => settled(event) && !session.working && !session.queued.length);
    const entries = await rows(store);
    for (const id of ids) assert.equal(entries.filter(row => row === `user: ${id}`).length, 1);
    assert.equal(entries.at(-1), 'assistant: done');
    assert.equal(events.filter(settled).length, 1);
    const results = entries.filter(row => row.startsWith('toolResult'));
    if (at === 'safe') assert.deepEqual([results, await readFile(join(dir, 'effects'), 'utf8')], [['toolResult: again'], 'safe\n']);
    if (at === 'unsafe') { assert.equal(results.length, 1); assert.doesNotMatch(results[0] ?? '', /again/); }
  });
}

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
