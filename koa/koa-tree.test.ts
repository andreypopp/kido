import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFile, mkdir, mkdtemp, realpath, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { conversationOf, openStore } from './koa-store.ts';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { children, entriesOf, eventually, open, prompt, settled, shownReports, spawning, treeFixture } from './koa-tree-fixture.ts';
import { isRecord } from './text.ts';
import { scheduler } from 'node:timers/promises';
import { sessionRows, type Agent, type Tree } from './koa-agents.ts';

const reportsIn = async (agent: Agent): Promise<number> => (await entriesOf(agent)).filter(entry => JSON.stringify(entry).includes('"form":"report"')).length;
const tasksIn = async (agent: Agent): Promise<number> => (await entriesOf(agent)).filter(entry => entry.type === 'message' && entry.message.role === 'user' && JSON.stringify(entry.message.content).includes('do the work')).length;
const child = (tree: Tree): Agent => { const [one] = children(tree); assert.ok(one); return one; };

test('a subagent does its task and its report reaches the parent once', async t => {
  const reported = Promise.withResolvers<void>(), { start } = await treeFixture(t, { answer: spawning(async () => 'the result', reported.resolve) });
  const { tree } = await start();
  await open(tree.root).submit(prompt('go'));
  await reported.promise;
  const kid = child(tree);
  await eventually(() => tree.root.extension?.childState(kid.id)?.owes === false, 'the report');
  assert.equal(await reportsIn(tree.root), 1);
  assert.equal(await tasksIn(kid), 1);
});

for (const deaf of [false, true]) test(`a reload while a subagent works continues it and loses and repeats nothing${deaf ? ', also when the provider ignores the abort' : ''}`, async t => {
  const working = Promise.withResolvers<void>(), reported = Promise.withResolvers<void>();
  let runs = 0;
  const { start } = await treeFixture(t, { deaf, answer: spawning(async () => {
    if (++runs > 1) return 'the result';
    working.resolve();
    return new Promise<string>(() => {});
  }, reported.resolve) });
  const first = await start(), root = open(first.tree.root), idle = settled(root);
  await root.submit(prompt('go'));
  await Promise.all([working.promise, idle]);
  const { id } = child(first.tree), closing = first.tree.close('reload'), lives = () => first.tree.all().map(agent => agent.view.life.type);
  assert.deepEqual(lives(), ['reloading', 'reloading']);
  await closing;
  assert.deepEqual(lives(), ['reloading', 'reloading']);
  const { tree, continued } = await start(undefined, { KOA_RELOAD: '1' });
  assert.deepEqual(continued, ['kid']);
  assert.equal(child(tree).id, id);
  await reported.promise;
  await eventually(() => tree.root.extension?.childState(id)?.owes === false, 'the report');
  assert.equal(await reportsIn(tree.root), 1);
  assert.equal(await tasksIn(child(tree)), 1);
  assert.equal(children(tree).length, 1);
  await eventually(() => shownReports(tree.root), 'the report in the view');
  assert.equal(shownReports(tree.root), 1);
  assert.ok(!(await entriesOf(tree.root)).some(entry => entry.type === 'custom_message' && entry.customType === 'koa.continued'));
});

test('a stopped subagent makes no report and does not open again', async t => {
  const working = Promise.withResolvers<void>(), { start } = await treeFixture(t, { answer: spawning(async () => { working.resolve(); return new Promise<string>(() => {}); }) });
  const first = await start(), root = open(first.tree.root), idle = settled(root);
  await root.submit(prompt('go'));
  await Promise.all([working.promise, idle]);
  await first.tree.stop(child(first.tree), 'stopped');
  assert.equal(await reportsIn(first.tree.root), 0);
  await first.tree.close('reload');
  const { tree, continued } = await start(undefined, { KOA_RELOAD: '1' });
  assert.deepEqual([continued, children(tree)], [[], []]);
});

for (const [name, close] of [['fails', () => Promise.reject(Error('no close'))], ['hangs', () => new Promise<void>(() => {})]] as const) test(`a subagent whose close ${name} leaves no session file locked`, async t => {
  const working = Promise.withResolvers<void>(), { start } = await treeFixture(t, { answer: spawning(async () => { working.resolve(); return new Promise<string>(() => {}); }) });
  const { tree } = await start(), root = open(tree.root), idle = settled(root);
  await root.submit(prompt('go'));
  await Promise.all([working.promise, idle]);
  const files = tree.all().map(agent => agent.file);
  open(child(tree)).close = close;
  await tree.close('reload');
  for (const file of files) {
    assert.ok(file);
    const store = await openStore(file);
    assert.ok(!('type' in store), `${file} is locked`);
    await store.storage.close(BACKGROUND_CONTEXT);
  }
});

for (const at of ['child-file', 'child-open', 'child-resume', 'task-sent', 'child-works', 'child-streams', 'report-before', 'report-sent', 'parent-answers']) test(`koa exits at ${at}: one child, one task, one report`, async t => {
  const dir = await realpath(await mkdtemp('/tmp/koa-tree-'));
  const first = spawn(process.execPath, ['--experimental-import-text', fileURLToPath(new URL('testdata/tree-exit.ts', import.meta.url)), dir, at], { stdio: ['ignore', 'ignore', 'pipe'], timeout: 15_000 });
  let errors = '';
  first.stderr.on('data', data => { errors += String(data); });
  const [code] = await once(first, 'close');
  assert.equal(code, 9, errors);
  let asked = 0;
  const early: number[] = [], queued: number[] = [], reply = spawning(async () => 'the result');
  const { start, said, kit } = await treeFixture(t, { dir, ...(at === 'child-streams' ? { settings: { retry: { enabled: false } } } : {}), answer: request => { asked++; return reply(request); } });
  // Gives each commit of the subagent's open the time to start work, which must wait for resume() or the task.
  kit.openSession = (make => async plan => {
    const session = await make(plan), commit = session.harness.commit.bind(session.harness), { resume } = session;
    let started = false;
    if (!plan.root) queued.push(session.queued.length + Number(session.working));
    session.resume = () => { started = true; resume(); };
    session.harness.commit = async (...given) => {
      const before = asked, done = await commit(...given);
      if (!plan.root && !started) { await scheduler.wait(100); early.push(asked - before); }
      return done;
    };
    return session;
  })(kit.openSession);
  const { tree } = await start();
  await eventually(async () => {
    const [kid] = children(tree);
    return kid && tree.root.extension?.childState(kid.id)?.owes === false && !open(tree.root).working && !open(tree.root).queued.length;
  }, `the report (${said.join('; ')})`);
  const spawned = (await entriesOf(tree.root)).filter(entry => entry.type === 'custom' && entry.customType === 'koa.agent').length;
  assert.deepEqual({ children: children(tree).length, spawned, tasks: await tasksIn(child(tree)), reports: await reportsIn(tree.root) }, { children: 1, spawned: 1, tasks: 1, reports: 1 });
  const edges = (await entriesOf(child(tree))).flatMap(entry => entry.type === 'custom' && entry.customType === 'koa.edge' && isRecord(entry.data) ? [[entry.data.owner, entry.data.parent]] : []);
  assert.deepEqual(edges, [[child(tree).id, tree.root.id]]);
  assert.ok(early.length && early.every(count => count === 0), early.join());
  if (at === 'task-sent') assert.deepEqual(queued, [1]);
  if (at === 'child-works') assert.equal((await entriesOf(tree.root)).filter(entry => entry.type === 'custom_message' && entry.customType === 'koa.continued' && JSON.stringify(entry.content).includes('@kid')).length, 1);
});

test('an open that fails, and then fails to clear its view, lets go of the session file', async t => {
  const f = await treeFixture(t, { answer: () => 'done' }), { openSession } = f.kit;
  const { tree } = await f.start({ type: 'new' }), { view, file = '' } = tree.root, { detach } = view;
  f.kit.openSession = async () => { throw Error('no session'); };
  view.detach = () => { throw Error('no space left'); };
  await assert.rejects(tree.start({ type: 'session', file }, f.dir));
  f.kit.openSession = openSession;
  view.detach = detach;
  await tree.start({ type: 'session', file }, f.dir);
  assert.equal(view.life.type, 'ready');
});

test('a session that nobody used is not continued and not in the list, but its id and its file open it', async t => {
  const f = await treeFixture(t, { answer: () => 'done' }), listed = async () => (await sessionRows(f.kit, { agentDir: f.agentDir, cwd: f.dir, sessionDirectory: undefined }, 'all', AbortSignal.timeout(5000))).map(({ id }) => id);
  const used = (await f.start({ type: 'new' })).tree, idle = settled(open(used.root)), { id } = used.root;
  await open(used.root).submit(prompt('hello'));
  await idle;
  await used.close('quit');
  const closed = (await f.start({ type: 'new' })).tree, unused = { id: closed.root.id, file: closed.root.file ?? '' };
  await closed.close('quit');
  // Another pane, or a koa that crashed: its file has no close.
  await f.start({ type: 'new' });
  assert.deepEqual(await listed(), [id]);
  const continued = (await f.start({ type: 'continue' })).tree;
  assert.equal(continued.root.id, id);
  await continued.close('quit');
  for (const selection of [{ type: 'session', file: unused.file }, { type: 'session', file: unused.id }, { type: 'new', id: unused.id }] as const) {
    const again = (await f.start(selection)).tree;
    assert.deepEqual([again.root.id, again.root.file], [unused.id, unused.file]);
    await again.close('quit');
  }
  const last = (await f.start({ type: 'session', file: unused.file })).tree, end = settled(open(last.root));
  await open(last.root).submit(prompt('now used'));
  await end;
  await last.close('quit');
  assert.deepEqual(await listed(), [unused.id, id]);
});

test('a switch to a session whose directory is gone is refused before anything stops, and a start there too', async t => {
  const f = await treeFixture(t, { answer: spawning(() => new Promise<string>(() => {})) }), gone = join(f.dir, 'gone');
  await mkdir(gone);
  const other = (await f.start({ type: 'new' }, {}, gone)).tree, { file = '' } = other.root;
  await other.close('quit');
  await rm(gone, { recursive: true });
  const { tree } = await f.start({ type: 'new' }), { id } = tree.root;
  await open(tree.root).submit(prompt('go'));
  await eventually(() => children(tree).some(kid => open(kid).working), 'the subagent');
  await assert.rejects(tree.switchSession(file), { message: `Stored session working directory does not exist: ${gone}\nSession file: ${file}\nCurrent working directory: ${f.dir}` });
  assert.deepEqual([tree.root.id, tree.root.view.life.type, children(tree).map(({ stopping }) => stopping)], [id, 'ready', [false]]);
  await assert.rejects(f.start({ type: 'continue' }, {}, gone), { message: `The working directory of koa does not exist: ${gone}` });
  const here = (await f.start({ type: 'session', file })).tree;
  assert.equal(here.root.cwd, f.dir);
});

test('a second import of a file opens the first copy, not a newer fork of it, and imports again after the copy is deleted', async t => {
  const f = await treeFixture(t, { answer: () => 'done' }), source = join(f.dir, 'old.jsonl'), moved = join(f.dir, 'moved.jsonl');
  const line = (value: object) => `${JSON.stringify({ timestamp: '2026-01-01T00:00:00.000Z', ...value })}\n`;
  await writeFile(source, line({ type: 'session', version: 3, id: 'old', cwd: f.dir }) + line({ type: 'message', id: 'a', parentId: null, message: { role: 'user', content: 'old question', timestamp: 1 } }));
  await utimes(source, 1, 1);
  const first = await f.start({ type: 'import', file: source }), { id, file = '' } = first.tree.root;
  assert.deepEqual(first.notices, []);
  await assert.rejects(f.start({ type: 'import', file: source }), /This session is open in another koa\./);
  await open(first.tree.root).setName('renamed');
  const idle = settled(open(first.tree.root));
  await open(first.tree.root).submit(prompt('new question'));
  await idle;
  await first.tree.close('quit');
  await (await f.start({ type: 'fork', file })).tree.close('quit');
  await rename(source, moved);
  const again = async () => {
    const { tree, notices } = await f.start({ type: 'import', file: moved }), root = { id: tree.root.id, file: tree.root.file };
    await tree.close('quit');
    return { ...root, notices };
  };
  const second = await again();
  assert.deepEqual([second.id, second.file, second.notices.length], [id, file, 1]);
  assert.match(second.notices[0], new RegExp(`^This session was imported on \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d\\. Opened that copy: ${file}$`));
  await appendFile(moved, line({ type: 'message', id: 'b', parentId: 'a', message: { role: 'user', content: 'newer question', timestamp: 2 } }));
  assert.match((await again()).notices.join(), /The old file has changed since then; its newer messages are not in the copy\. To import it again, delete the copy first\.$/);
  await rm(file);
  const third = await f.start({ type: 'import', file: moved });
  assert.notEqual(third.tree.root.id, id);
  assert.deepEqual([third.notices, JSON.stringify(await entriesOf(third.tree.root)).includes('newer question')], [[], true]);
});

test('a repair of the index that leaves out entries gives one warning in the session of the file, at an open and live, and the model does not get it', async t => {
  const seen: string[] = [], answer = spawning(async () => 'the result');
  const f = await treeFixture(t, { answer: asked => { seen.push(JSON.stringify(asked.context.messages)); return answer(asked); } });
  const first = (await f.start()).tree, ended = settled(open(first.root));
  await open(first.root).submit(prompt('go'));
  await ended;
  await eventually(() => first.root.extension?.childState(child(first).id)?.owes === false, 'the report');
  const { root } = first, kid = child(first), files = [root.file, kid.file], texts = () => f.said.filter(line => line.includes('could not be read')).toSorted();
  const missing = (file: string | undefined, count: number) => `${count === 1 ? '1 entry' : `${count} entries`} of this session could not be read, so parts of it can be missing here. ${count === 1 ? 'It is' : 'They are'} still in the session's file: ${file}`;
  // An entry of the system has no row and no part in the request.
  const fault = async (agent: Agent) => { const conversation = await conversationOf(open(agent)); await conversation.commit(async tx => { await tx.appendEntry(conversation.id, JSON.parse('{"kind":"pi.system","model":[{"role":"system","content":"x"}]}')); }, BACKGROUND_CONTEXT); };
  const warnings = (agent: Agent) => agent.view.feed.items().filter(({ kind }) => kind === 'notify').length;
  const next = async (tree: Tree, change = () => {}) => {
    await tree.close('reload');
    change();
    f.said.length = 0;
    return (await f.start(undefined, { KOA_RELOAD: '1' })).tree;
  };
  const rebuild = (tree: Tree) => next(tree, () => {
    for (const file of files) { assert.ok(file); const database = new DatabaseSync(file); database.exec('UPDATE koa_index SET version = 0'); database.close(); }
  });

  const whole = await rebuild(first);
  assert.deepEqual([open(whole.root).store.repair()?.left, open(child(whole)).store.repair()?.left, texts()], [[], [], []]);

  await fault(whole.root);
  await eventually(() => texts().length, 'the warning of the live repair');
  await fault(child(whole)); await fault(child(whole));
  await eventually(() => texts().includes(missing(kid.file, 2)), 'the warning of the second live repair');
  assert.deepEqual(texts().filter(line => line.endsWith(`${root.file}`)), [missing(root.file, 1)]);

  const reloaded = await next(whole);
  assert.deepEqual(texts(), []);

  const again = await rebuild(reloaded);
  assert.deepEqual(texts(), [missing(root.file, 1), missing(kid.file, 2)].toSorted());
  assert.deepEqual([warnings(again.root), warnings(child(again))], [1, 1]);
  const answered = settled(open(again.root));
  await open(again.root).submit(prompt('and now'));
  await answered;
  assert.ok(seen.at(-1)?.includes('and now'));
  assert.equal(seen.some(request => request.includes('could not be read')), false);
});
