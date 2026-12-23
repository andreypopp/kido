import assert from 'node:assert/strict';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { defineDoc, ProviderDoc, UsageDoc } from '@earendil-works/pi-durable';
import { forkSession } from './koa-fork.ts';
import { buildSession, customDraft, openStore } from './koa-store.ts';
import { A, B, context, directory, dump, facts, fullStep, harness, isFull, open, sameAsNewBuild, topic } from './koa-store-fixture.ts';

const Children = defineDoc<{ names: string[] }>({ kind: 'test.children', version: 1, scope: 'conversation', history: 'latest', fork: 'initial', initial: () => ({ names: [] }), checkpointWhen: () => true });
const texts = async (agent: Awaited<ReturnType<typeof harness>>) => (await agent.root.context(context)).messages.flatMap(message =>
  message.role === 'system' ? [] : [typeof message.content === 'string' ? message.content : message.content.map(block => block.type === 'text' ? block.text : block.type).join()]);

test('a fork in a running tool takes the history, and neither the turn nor the queue', async t => {
  const dir = directory(t), source = join(dir, 'source.sqlite'), target = join(dir, 'agents', 'fork.sqlite'), second = join(dir, 'agents', 'second.sqlite');
  const fork = { id: 'fork', cwd: '/other', parent: 'session-1', name: 'Child' };
  const store = await open(source, facts), agent = await harness(store, [
    fauxAssistantMessage([fauxToolCall('hold', {}, { id: 'h1' })], { stopReason: 'toolUse' }), fauxAssistantMessage('source is done'), fauxAssistantMessage('the queue is done'),
  ], async () => {
    const queued = await agent.root.submit({ type: 'input', content: 'kept', whenBusy: 'followUp', onAbort: 'keep' }, context);
    kept = queued.wait(context);
    await agent.root.submit({ type: 'input', content: 'withdrawn', whenBusy: 'followUp' }, context).then(input => input.abort(context));
    await forkSession({ source, target, facts: fork });
  });
  let kept: Promise<{ status: string }> | undefined;
  await agent.add(topic(A, { type: 'made' }));
  await agent.root.commit(async tx => { (await tx.doc(Children, agent.root.id)).names.push('worker'); }, context);
  assert.equal(await agent.turn('start'), 'done');
  assert.equal((await kept)?.status, 'done');
  assert.deepEqual(await texts(agent), ['start', 'toolCall', 'held', 'source is done', 'kept', 'the queue is done']);
  const provider = await agent.host.snapshot(ProviderDoc, agent.root.id, context);
  assert.equal(store.facts().id, 'session-1');
  await agent.close();

  const copy = await open(target);
  let ran = 0;
  const child = await harness(copy, [fauxAssistantMessage('in the fork')], async () => { ran++; });
  const { id, cwd, parent, name, first } = copy.facts();
  assert.deepEqual({ id, cwd, parent, name, first }, { ...fork, first: 'start' });
  assert.equal(copy.repair(), undefined);
  assert.notEqual(copy.epoch(), store.epoch());
  assert.equal(await copy.conversation(), child.root.id);
  const before = await copy.since(0);
  child.host.resume();
  await child.host.waitForIdle(context);
  assert.deepEqual([ran, await copy.since(0)], [0, before]);
  assert.deepEqual((await child.host.snapshot(Children, child.root.id, context))?.names ?? [], []);
  assert.equal(await child.turn('task'), 'done');
  const history = await texts(child);
  assert.deepEqual(history.filter((_, index) => index !== 2), ['start', 'toolCall', 'task', 'in the fork']);
  assert.match(history[2], /Tool hold was aborted/);
  assert(provider);
  assert.notEqual((await child.host.snapshot(ProviderDoc, child.root.id, context))?.sessionId, provider.sessionId);

  for (const suffix of ['.new', '.new-wal', '.new.lock']) writeFileSync(second + suffix, 'stale');
  await forkSession({ source: target, target: second, facts: { id: 'second', cwd: '/work' } });
  const live = await dump(copy);
  await child.close();
  await sameAsNewBuild(target, live);
  const last = await open(second), grandchild = await harness(last, [fauxAssistantMessage('again')]);
  assert.deepEqual([last.facts().name, last.facts().parent], ['Child', undefined]);
  assert.notEqual(grandchild.root.id, child.root.id);
  assert.equal(await grandchild.turn('more'), 'done');
  assert.deepEqual((await texts(grandchild)).slice(3), ['task', 'in the fork', 'more', 'again']);
  const forked = await dump(last);
  await grandchild.close();
  await sameAsNewBuild(second, forked);
  assert.deepEqual(readdirSync(join(dir, 'agents')).sort(), ['fork.sqlite', 'fork.sqlite.lock', 'second.sqlite', 'second.sqlite.lock']);
});

test('a report starts a turn in a fork that was made in a turn', async t => {
  const dir = directory(t), source = join(dir, 'source.sqlite'), paths = ['turn', 'fork', 'idle'].map(name => join(dir, `${name}.sqlite`)), [inTurn, ofFork, idle] = paths;
  const agent = await harness(await open(source, facts), [fauxAssistantMessage([fauxToolCall('hold', {}, { id: 'h1' })], { stopReason: 'toolUse' }), fauxAssistantMessage('done')], () => forkSession({ source, target: inTurn, facts }));
  await agent.add(topic(A, { type: 'made' }));
  assert.equal(await agent.turn('go'), 'done');
  await forkSession({ source: inTurn, target: ofFork, facts });
  await forkSession({ source, target: idle, facts });
  await agent.close();
  for (const [file, aborted] of [[inTurn, 1], [ofFork, 1], [idle, 0]] as const) {
    const store = await open(file), fork = await harness(store);
    await fork.add({ kind: 'koa.custom', data: { customType: 'ko-message', display: true, details: { topic: A, agent: { name: 'Child' }, body: 'x', inbound: { form: 'report' } } }, model: [{ role: 'user', content: 'x', timestamp: 1 }] });
    const rows = await store.items();
    assert.deepEqual([rows.at(-1)?.starts, rows.filter(row => row.aborted).length], [true, aborted]);
    await fork.close();
  }
});

test('a fork at an earlier entry has nothing of the entries after it', async t => {
  const dir = directory(t), source = join(dir, 'source.sqlite'), target = (name: string) => join(dir, `${name}.sqlite`), plugin = (kind: string) => customDraft(kind, 1, 1);
  const moment = async () => ({ ...await dump(store), entries: await store.since(0), context: (await agent.root.context(context)).messages });
  const inTool = Promise.withResolvers<Awaited<ReturnType<typeof moment>>>();
  const store = await open(source, facts), agent = await harness(store, [fauxAssistantMessage([fauxToolCall('hold', {}, { id: 'h1' })], { stopReason: 'toolUse' }), fauxAssistantMessage('one is done'), fauxAssistantMessage('two is done')], async () => inTool.resolve(await moment()));
  await agent.add(topic(A, { type: 'made' }), topic(A, { type: 'name', name: 'First', by: 'user' }), plugin('om.one'), plugin('plugin'));
  assert.equal(await agent.turn('one'), 'done');
  const idle = await moment(), user = idle.items.find(row => row.kind === 'user');
  assert(user);
  await agent.add(topic(B, { type: 'made' }), customDraft('koa.message', { type: 'entry', entry: user.entry, topic: B }, 2), topic(A, { type: 'name', name: 'Later', by: 'user' }), topic(A, { type: 'archive', archived: true }),
    customDraft('koa.session', { name: 'Later' }, 2), customDraft('koa.seen', { type: 'topics', times: [{ topic: A, at: 9 }] }, 2), customDraft('koa.seen', { type: 'floor', at: 9 }, 2), customDraft('koa.job', { job: 'j', topic: A }, 2), plugin('om.two'), plugin('plugin'));
  assert.equal(await agent.turn('two'), 'done');
  const after = await moment(), last = (entries: { id: string }[]) => Number(entries.at(-1)?.id), hidden = Number(after.entries[idle.entries.length].id);

  for (const [name, at, then, aborted] of [
    ['idle', { entry: last(idle.entries), position: 'at' }, idle, 0], ['before', { entry: hidden, position: 'before' }, idle, 0], ['tool', { entry: last((await inTool.promise).entries), position: 'at' }, await inTool.promise, 1],
  ] as const) {
    await forkSession({ source, target: target(name), facts: { id: name, cwd: '/other' }, at });
    const copy = await open(target(name)), child = await harness(copy, [fauxAssistantMessage('goes on')]), { items, facts: row, ...rest } = await dump(copy);
    assert.equal(copy.repair(), undefined);
    assert.deepEqual(items.slice(0, then.items.length), then.items);
    assert.deepEqual(items.slice(then.items.length).map(row => [row.role, row.aborted]), Array.from({ length: aborted }, () => ['terminal', true]));
    assert.deepEqual(rest, { rows: then.rows, ledger: then.ledger, custom: then.custom, imported: [] });
    assert.deepEqual([row.id, row.name, row.first, row.messages], [name, 'Given', 'one', then.facts.messages + aborted]);
    assert.deepEqual((await copy.since(0)).slice(0, then.entries.length), then.entries);
    assert.deepEqual((await copy.since(last(then.entries))).map(entry => entry.type), [...Array.from({ length: aborted }, () => 'message'), 'session_info']);
    assert.deepEqual(await copy.entries([hidden, last(after.entries), last(then.entries)]), then.entries.slice(-1));
    assert.deepEqual((await child.root.context(context)).messages, then.context);
    assert.deepEqual(await child.host.snapshot(UsageDoc, child.root.id, context), { models: {}, tools: {} });
    assert.equal(await child.turn('next'), 'done');
    assert.deepEqual((await texts(child)).slice(-2), ['next', 'goes on']);
    const live = await dump(copy);
    await child.close();
    await sameAsNewBuild(target(name), live);
  }

  const middle = await open(target('tool')), entries = await middle.since(0), next = (await middle.items()).findLast(row => row.kind === 'user');
  assert(next);
  await middle.storage.close(context);
  await assert.rejects(forkSession({ source: target('tool'), target: target('none'), facts, at: { entry: hidden, position: 'at' } }), /has no entry/);
  await assert.rejects(forkSession({ source, target: target('none'), facts, at: { entry: 999_999, position: 'before' } }), /has no entry/);
  await forkSession({ source: target('tool'), target: target('second'), facts, at: { entry: next.entry, position: 'at' } });
  const second = await open(target('second')), grandchild = await harness(second, [fauxAssistantMessage('again')]);
  assert.deepEqual((await second.since(0)).slice(0, -2), entries.filter(entry => Number(entry.id) <= next.entry));
  assert.deepEqual((await texts(grandchild)).filter((_, index) => index !== 2), ['one', 'toolCall', 'next']);
  assert.equal(await grandchild.turn('more'), 'done');
  const live = await dump(second);
  await grandchild.close();
  await sameAsNewBuild(target('second'), live);

  await forkSession({ source, target: target('empty'), facts: { id: 'empty', cwd: '/work' }, at: { entry: Number(after.entries[0].id), position: 'before' } });
  const empty = await open(target('empty')), fresh = await harness(empty, [fauxAssistantMessage('hello')]);
  assert.deepEqual([await empty.items(), await empty.topics(), (await empty.since(0)).map(entry => entry.type), empty.facts().first], [[], { rows: [] }, ['session_info'], '']);
  assert.equal(await fresh.turn('start'), 'done');
  assert.deepEqual(await texts(fresh), ['start', 'hello']);
  await fresh.close();
  assert.deepEqual(await moment(), after);
  await agent.close();
  assert.deepEqual(readdirSync(dir).filter(file => file.includes('.new') || file.startsWith('none') && !file.endsWith('.lock')), []);
});

test('a build removes the temporary files of a dead process and none of a build in work', async t => {
  const dir = directory(t), source = join(dir, 'source.sqlite'), agent = await harness(await open(source, facts));
  await agent.add(topic(A, { type: 'made' }));
  for (const suffix of ['', '-wal', '-shm', '.lock']) writeFileSync(join(dir, `dead.sqlite.new${suffix}`), 'stale');
  writeFileSync(join(dir, 'moved.sqlite.new.lock'), 'stale');
  await buildSession(join(dir, 'first.sqlite'), async part => {
    assert.deepEqual(readdirSync(dir).filter(file => file.includes('.new')), []);
    writeFileSync(part, 'in work');
    await Promise.all(['second', 'third'].map(id => forkSession({ source, target: join(dir, `${id}.sqlite`), facts: { id, cwd: '/work' } })));
    assert(existsSync(part));
  });
  await agent.close();
  assert.deepEqual(readdirSync(dir).filter(file => file.endsWith('.sqlite') || file.includes('.new')).sort(), ['first.sqlite', 'second.sqlite', 'source.sqlite', 'third.sqlite']);
});

test('a refused fork leaves no temporary file and no target', async t => {
  const dir = directory(t), source = join(dir, 'source.sqlite'), target = join(dir, 'target.sqlite'), plan = { source, target, facts };
  await assert.rejects(forkSession(plan), /no session file/);
  writeFileSync(source, 'no database');
  await assert.rejects(forkSession(plan), /cannot be read/);
  const agent = await harness(await open(join(dir, 'empty.sqlite'), facts));
  await forkSession({ ...plan, source: join(dir, 'empty.sqlite') });
  await agent.close();
  assert.deepEqual(await openStore(target).then(async store => 'type' in store ? store : (await harness(store)).close()), undefined);
  await assert.rejects(forkSession({ ...plan, source: join(dir, 'empty.sqlite') }), /exists/);
  const holder = await harness(await open(target));
  await holder.add(customDraft('plugin', 1, 1));
  await assert.rejects(forkSession({ ...plan, source: join(dir, 'empty.sqlite') }), /in use/);
  await holder.close();
  assert.deepEqual(readdirSync(dir).filter(file => file.includes('.new')), []);
});

test('a fork on a full disk names the target and leaves no part of it', async t => {
  const dir = directory(t), source = join(dir, 'source.sqlite'), target = join(dir, 'fork.sqlite'), agent = await harness(await open(source, facts));
  await agent.add(topic(A, { type: 'made' }));
  await agent.close();
  const full = fullStep(t, 'BEGIN IMMEDIATE');
  await assert.rejects(forkSession({ source, target, facts: { id: 'fork', cwd: '/work', name: 'x'.repeat(1_000_000) } }), isFull(target));
  full.mock.restore();
  assert.deepEqual(readdirSync(dir).filter(name => name.startsWith('fork')), ['fork.sqlite.lock']);
  await forkSession({ source, target, facts: { id: 'fork', cwd: '/work' } });
});
