import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { NO_DASHBOARD } from './extension/host.ts';
import { defineDoc, defineTool, extension, hook, obj, section, str, ToolTask, type Koa, type Parts, type SqlRow } from './extension/index.ts';
import { call, openTest } from './extension/test.ts';
import './extension/hooks.ts';

const { default: countLines } = await import('./skills/koa-extension/examples/count-lines.ts');
const { default: guard } = await import('./skills/koa-extension/examples/guard.ts');
const { default: todo } = await import('./skills/koa-extension/examples/todo.ts');
const { default: watchTodos } = await import('./skills/koa-extension/examples/watch-todos.ts');

const empty = (name: string) => defineTool({ name, description: '', parameters: obj({}), replay: 'safe', execute: async () => ({ output: [] }) });
const directory = (t: { after(hook: () => void): void }): string => {
  const dir = mkdtempSync('/tmp/koa-extension-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const lastResult = (requests: readonly { messages: readonly unknown[] }[]): string => JSON.stringify(requests.at(-1)?.messages.at(-1));

test('the example of a tool gives its result to the model', async t => {
  const cwd = directory(t);
  writeFileSync(join(cwd, 'a.txt'), 'one\ntwo\nthree');
  const { prompt, requests, close, notices } = await openTest(countLines, { cwd, replies: [call('count_lines', { path: 'a.txt' }), 'It has 3 lines.'] });
  assert.equal(await prompt('How long is a.txt?'), 'It has 3 lines.');
  assert.match(lastResult(requests), /3 lines/);
  await close();
  assert.deepEqual(notices, []);
});

test('run gives what one tool gives, without the model', async () => {
  const end = new AbortController(), tool = defineTool({ name: 'act', description: '', parameters: obj({ how: str() }), replay: 'safe', async execute({ how }, api, { abortSignal }) {
    api.output('a part\n');
    if (how === 'throw') throw Error('no luck');
    if (how === 'wait') { end.abort(); await new Promise((_, failed) => { abortSignal?.throwIfAborted(); abortSignal?.addEventListener('abort', () => failed(abortSignal.reason)); }); }
    return { output: [{ type: 'text', text: how }], details: { how } };
  } });
  const { run, requests, close, notices } = await openTest(extension(() => ({ tools: [tool], hooks: [hook(ToolTask, { beforeTool: ({ arguments: { how } }) => how === 'block' ? { block: 'not now' } : undefined })] })));
  assert.deepEqual(await run('act', { how: 'well' }), { text: 'well', isError: false, details: { how: 'well' }, shown: ['a part\n'] });
  const failures: unknown[] = [];
  for (const how of ['throw', 'block', 'wait']) { const { text, isError, shown } = await run('act', { how }, { signal: end.signal }); failures.push([isError, /no luck|not now|was aborted/.exec(text)?.[0], text.includes('a part'), shown.length]); }
  assert.deepEqual(failures, [[true, 'no luck', true, 1], [true, 'not now', false, 0], [true, 'was aborted', false, 1]]);
  await assert.rejects(run('bash', {}), /The extension has no tool bash/);
  await close();
  assert.deepEqual([requests, notices], [[], []]);
});

test('the example of a command keeps its document after a restart, and a fork starts with the initial one', async () => {
  const first = await openTest(todo, { dialogs: ['milk', undefined] });
  await first.command('todo', 'milk');
  await first.command('todo', 'bread');
  const again = await first.reopen();
  await again.command('todo');
  await again.command('todo');
  const items = async ({ koa }: { koa: Koa }) => {
    const Todo = defineDoc<{ items: string[] }>({ kind: 'todo.items', version: 1, scope: 'conversation', history: 'latest', fork: 'initial', initial: () => ({ items: [] }), checkpointWhen: () => true });
    return koa.commit(async (tx, id) => [...(await tx.doc(Todo, id)).items]);
  };
  assert.deepEqual(await items(again), ['bread']);
  const fork = await again.fork();
  assert.deepEqual(await items(fork), []);
  await fork.close();
  assert.deepEqual(fork.notices, []);
});

test('the example of a guard stops a push of a subagent only, by each tool that runs commands', async t => {
  const cwd = directory(t), shell = defineTool({ name: 'async_bash', description: '', parameters: obj({ command: str() }), replay: 'safe', execute: async () => ({ output: [{ type: 'text', text: 'it ran' }] }) });
  const both = extension(async koa => ({ ...await guard.create(koa), tools: [shell] })), blocks = async (tool: string, command: string, parent?: string) => {
    const { prompt, requests, close } = await openTest(both, { cwd, ...(parent ? { parent } : {}), replies: [call(tool, { command }), 'done'] });
    await prompt('go');
    await close();
    return /Only the root agent pushes/.test(lastResult(requests));
  };
  const pushes = ['git push', 'git -C /tmp push', 'cd /tmp && git --no-pager -c a=b push origin'];
  for (const tool of ['bash', 'async_bash']) for (const command of pushes) assert.equal(await blocks(tool, command, 'root'), true, `${tool} ${command}`);
  assert.deepEqual([await blocks('bash', 'git push'), await blocks('bash', 'git -C /tmp log push', 'root')], [false, false]);
});

test('create reads before the session is open, and a write there rejects', async () => {
  const seen: unknown[] = [];
  const probe = extension(async koa => {
    seen.push(koa.parent, koa.settings('probe'), await koa.entries({ type: 'stored' }), await koa.secret('none'), koa.models.getProviders().length > 0);
    for (const write of [koa.commit(() => 1), koa.append('probe', 1), koa.compact(), koa.usage()]) await write.catch((error: Error) => { seen.push(error.message.split(' ')[0]); });
    return { close: async () => { seen.push(koa.signal.aborted, await koa.append('probe.end', 'last'), await koa.append('probe.end', 1, 'text').catch((error: Error) => error.message)); } };
  });
  const one = await openTest(probe, { settings: { probe: { on: true } }, replies: ['hello', Error('the provider is down')] });
  assert.deepEqual(seen.splice(0), [undefined, { on: true }, [], undefined, true, 'koa.commit()', 'koa.append()', 'koa.compact()', 'koa.usage()']);
  const entry = await one.koa.append('probe.note', { n: 1 });
  assert.equal(await one.koa.append('probe.text', null, 'for the model'), undefined);
  for (const type of ['koa.note', 'pi.note', 'ko-note', 'branch_summary']) await assert.rejects(one.koa.append(type, 1), /belongs to koa/);
  assert.equal(await one.prompt('hi'), 'hello');
  assert.match(JSON.stringify(one.requests[0].messages), /for the model/);
  await one.prompt('again');
  assert.deepEqual(one.notices, [{ text: 'the provider is down', level: 'error' }]);
  const two = await one.reopen();
  assert.deepEqual([seen[0], seen[2]], [true, 'koa.append() stores no text for the model after koa.signal aborted. Data without a text works.']);
  const types = (await two.koa.entries({ type: 'stored' })).map(stored => 'customType' in stored ? [stored.customType, 'data' in stored ? stored.data : 'details' in stored ? stored.details : undefined] : stored.type);
  assert.deepEqual(types, [['probe.note', { n: 1 }], ['probe.text', undefined], ['probe.end', 'last']]);
  assert.equal((await two.koa.entries({ type: 'ids', ids: [entry] })).length, 1);
  assert.ok((await two.koa.entries({ type: 'after', entry })).length > 2);
  await two.close();
});

test('the example of a watch notifies about a new row, and its command calls the tool of the service', async () => {
  const more = Promise.withResolvers<void>(), told = Promise.withResolvers<void>(), calls: unknown[] = [];
  const { notices, command, close } = await openTest(watchTodos, { data: {
    async *watch() {
      yield [{ id: '1', title: 'old' }];
      await more.promise;
      yield [{ id: '1', title: 'old' }, { id: '2', title: 'milk' }];
      told.resolve();
    },
    call: (name, args) => { calls.push([name, args]); return null; },
  } });
  more.resolve();
  await told.promise;
  await command('add-todo', 'bread');
  assert.deepEqual(notices, [{ text: 'New todo: milk', level: 'info' }]);
  assert.deepEqual(calls, [['todo.add', { list: 'inbox', title: 'bread' }]]);
  await close();
  assert.equal(notices.length, 1);
});

test('a watch ends quietly at its close and at the close of koa, and throws for the signal of its caller', async () => {
  let made: Koa | undefined;
  const source = extension(koa => { made = koa; return {}; });
  const without = await openTest(source), { data } = made ?? assert.fail();
  await assert.rejects(data.execute('select 1'), { message: NO_DASHBOARD });
  await assert.rejects(data.call('a.b', {}), { message: NO_DASHBOARD });
  const closed = data.watch('select 1'), first = closed[Symbol.asyncIterator]().next();
  await closed.close();
  assert.equal((await first).done, true);
  const stop = new AbortController(), stopped = assert.rejects(data.watch('select 1', [], { signal: stop.signal })[Symbol.asyncIterator]().next(), { name: 'AbortError' });
  stop.abort();
  await stopped;
  const waiting = data.watch('select 1')[Symbol.asyncIterator]().next();
  await without.close();
  assert.equal((await waiting).done, true);
  await assert.rejects(data.execute('select 1'), { kind: 'cancelled', message: 'Service operation cancelled.' });
  assert.deepEqual(without.notices, []);

  // A watch of the test which ends does not end the watch of koa.
  const seen: SqlRow[] = [], gives = await openTest(source, { data: { async *watch() { yield [{ n: 1 }]; } } });
  const rows = (made ?? assert.fail()).data.watch('select n')[Symbol.asyncIterator]();
  seen.push(...(await rows.next()).value ?? []);
  let ended = false;
  const end = rows.next().finally(() => { ended = true; });
  await new Promise(setImmediate);
  assert.equal(ended, false);
  await gives.close();
  assert.deepEqual([seen, (await end).done], [[{ n: 1 }], true]);
});

test('a dialog without an answer and a guard that throws are errors', async () => {
  const asks = await openTest(extension(koa => ({ commands: [{ name: 'ask', description: '', run: async () => { await koa.ui.confirm('Sure?', ''); } }] })));
  await assert.rejects(asks.command('ask'), /no answer for the dialog "Sure\?"/);
  await asks.close();
  const broken = await openTest(extension(() => ({ tools: [empty('one')], hooks: [hook(ToolTask, { beforeTool() { throw Error('the guard broke'); } })] })), { replies: [call('one', {}), 'done'] });
  await broken.prompt('go');
  assert.match(lastResult(broken.requests), /the guard broke/);
  await broken.close();
});

test('parts that koa cannot take are refused and get their close()', async () => {
  let closed = 0;
  const close = async () => { closed++; }, wrong = (parts: object) => openTest(extension(() => Object.assign({ close }, parts)));
  await assert.rejects(wrong({ tool: [] }), /There is no part tool\. The names are .*tools/);
  await assert.rejects(wrong({ hooks: [{ task: ToolTask.definition.name, handlers: { beforeTools() {} } }] }), /There is no hook of \S+ beforeTools\. The names are beforeTool, afterTool/);
  await assert.rejects(wrong({ tools: [empty('bash')] }), /the tool bash exists already/);
  await assert.rejects(wrong({ tools: [empty('mcp__a__b')] }), /the tool mcp__a__b exists already/);
  assert.equal(closed, 4);
  await assert.rejects(openTest(extension(() => Object.assign([], { close }))), /returned no object/);
});

test('a create() that does not end is refused, and its late parts are closed', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const made = Promise.withResolvers<Parts>(), closed = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
  const refused = assert.rejects(openTest(extension(() => { started.resolve(); return made.promise; })), /The function of extension\(\) did not end in 10 s/);
  await started.promise;
  await new Promise(setImmediate);
  t.mock.timers.tick(10_000);
  await refused;
  made.resolve({ close: async () => { closed.resolve(); } });
  await closed.promise;
});

test('the test kit gives a section of the last request', async () => {
  let text: string | undefined = 'one';
  const { prompt, section: read, close } = await openTest(extension(() => ({ sections: [section('mine', () => text)] })), { replies: ['a', 'b', 'c'] });
  const seen = [read('mine')];
  for (const next of ['one', 'two', undefined]) { text = next; await prompt('go'); seen.push(read('mine')); }
  assert.deepEqual(seen.map(one => one?.replace(/<\/?mine>/g, '').trim()), [undefined, 'one', 'two', undefined]);
  await close();
});

test('a file outside koa gets the packages of koa, and one of its own that koa does not have', async t => {
  const dir = directory(t), own = join(dir, 'node_modules/@earendil-works/other');
  mkdirSync(own, { recursive: true });
  writeFileSync(join(own, 'package.json'), '{"name":"@earendil-works/other","type":"module","exports":"./index.js"}');
  writeFileSync(join(own, 'index.js'), 'export default "own";');
  writeFileSync(join(dir, 'a.mjs'), 'export { default } from "@earendil-works/other"; export { ToolTask } from "@earendil-works/pi-durable";');
  const found = await import(join(dir, 'a.mjs'));
  assert.deepEqual([found.default, found.ToolTask === ToolTask], ['own', true]);
  writeFileSync(join(dir, 'b.mjs'), 'import "@earendil-works/none";');
  await assert.rejects(import(join(dir, 'b.mjs')), /Cannot find package '@earendil-works\/none'/);
});
