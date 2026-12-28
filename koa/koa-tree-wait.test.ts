import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, cp, mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { scheduler, setImmediate } from 'node:timers/promises';
import type { Agent, Kit, Tree } from './koa-agents.ts';
import type { CloseReason } from './koa-contract.ts';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { LiveDoc } from '@earendil-works/pi-durable';
import { fauxAssistantMessage } from '@earendil-works/pi-ai';
import { loadPlugins } from './koa-plugins.ts';
import { forkSession } from './koa-fork.ts';
import { conversationOf, openStore } from './koa-store.ts';
import { queueFeed } from './koa-feed.ts';
import { Agents } from './koa-agent.ts';
import { agentFixture, text } from './koa-agent-fixture.ts';
import { bridgeOf } from './koa-session-fixture.ts';
import { call, children, entriesOf, eventually, open, prompt, settled, treeFixture, type Answer } from './koa-tree-fixture.ts';
import { contentText, isRecord } from './text.ts';

const kidOf = (tree: Tree, name = 'kid'): Agent => { const found = children(tree).find(agent => agent.name === name); assert.ok(found, `no ${name}`); return found; };
const owes = (parent: Agent, child: Agent): boolean | undefined => parent.extension?.childState(child.id)?.owes;
const reports = async (agent: Agent): Promise<unknown[]> => (await entriesOf(agent)).flatMap(entry => entry.type === 'custom' && entry.customType === 'koa.report' && isRecord(entry.data) ? [entry.data.text] : []);
const texts = async (agent: Agent, part: string): Promise<number> => (await entriesOf(agent)).filter(entry => (entry.type === 'message' || entry.type === 'custom_message') && JSON.stringify(entry).includes(part)).length;
const tasks = async (agent: Agent): Promise<number> => (await entriesOf(agent)).filter(entry => entry.type === 'message' && entry.message.role === 'user' && JSON.stringify(entry.message.content).includes('do the work')).length;
const reload = { KOA_RELOAD: '1' };

for (const reloads of [false, true]) test(`a subagent whose job runs reports only after the job${reloads ? ', also across a reload' : ''}`, async t => {
  let gate = '';
  const { dir, start } = await treeFixture(t, { answer: ({ role, text }) => {
    if (text === 'go') return call('spawn_agent', { topic: 'Work', name: 'kid', task: 'do the work' });
    if (text.includes('do the work')) return call('async_bash', { name: 'build', command: `cat '${gate}'` });
    if (role === 'user' && text.includes('job "build"')) return 'the result';
    return 'waiting';
  } });
  gate = join(dir, 'gate');
  execFileSync('mkfifo', [gate]);
  let { tree } = await start();
  await open(tree.root).submit(prompt('go'));
  await eventually(async () => children(tree).length && !open(kidOf(tree)).working && await texts(kidOf(tree), 'started job'), 'the job');
  assert.deepEqual([owes(tree.root, kidOf(tree)), await reports(tree.root)], [true, []]);
  if (reloads) {
    await tree.close('reload');
    ({ tree } = await start(undefined, reload));
    assert.equal(kidOf(tree).view.root.value, 'done');
    assert.deepEqual([owes(tree.root, kidOf(tree)), await reports(tree.root)], [true, []]);
  }
  await writeFile(gate, 'built\n');
  await eventually(() => owes(tree.root, kidOf(tree)) === false, 'the report');
  assert.deepEqual(await reports(tree.root), ['the result']);
  assert.equal(await texts(kidOf(tree), 'notice from build'), 1);
});

test('a start opens each agent before a prompt or the notice of a job starts work', async t => {
  let gate = '', asked = 0;
  const { dir, start, kit } = await treeFixture(t, { answer: ({ role, text }) => {
    asked++;
    if (text === 'go') return call('spawn_agent', { topic: 'Work', name: 'kid', task: 'do the work' });
    if (text === 'build') return call('async_bash', { topic: 'Work', name: 'build', command: `cat '${gate}'` });
    if (text === 'tell') return call('message_agent', { to: 'kid', message: 'one more thing' });
    return role === 'user' && text.includes('do the work') ? 'the result' : 'waiting';
  } });
  gate = join(dir, 'gate');
  execFileSync('mkfifo', [gate]);
  const first = (await start()).tree;
  const idle = () => !open(first.root).working && !open(first.root).queued.length;
  await open(first.root).submit(prompt('go'));
  await eventually(() => children(first).length && owes(first.root, kidOf(first)) === false && idle(), 'the report');
  await open(first.root).submit(prompt('build'));
  await eventually(async () => await texts(first.root, 'started job') && idle(), 'the job');
  await first.close('reload');
  await writeFile(gate, 'built\n');
  let atLastOpen: number | undefined;
  const before = asked, held = Promise.withResolvers<void>(), root = Promise.withResolvers<ReturnType<typeof open>>();
  kit.openSession = (make => async plan => {
    if (!plan.root) await held.promise;
    const session = await make(plan);
    if (plan.root) root.resolve(session); else atLastOpen = asked;
    return session;
  })(kit.openSession);
  const starting = start(undefined, reload), session = await root.promise;
  assert.deepEqual([session.working, session.queued, asked], [false, [], before]);
  await session.submit(prompt('tell'));
  await eventually(async () => (await session.harness.inspect(BACKGROUND_CONTEXT)).tasks.some(({ record: { state } }) => state.status === 'running' && isRecord(state.checkpoint) && state.checkpoint.phase === 'request'), 'the run that waits before its request');
  held.resolve();
  const { tree } = await starting;
  assert.equal(atLastOpen, before);
  await eventually(async () => await texts(kidOf(tree), 'one more thing') && await texts(tree.root, 'notice from build'), 'the message and the notice');
  assert.deepEqual([await texts(kidOf(tree), 'one more thing'), await texts(tree.root, 'notice from build'), children(tree).length], [1, 1, 1]);
});

for (const reloads of [false, true]) test(`a subagent whose own subagent works reports only after it${reloads ? ', also across a reload' : ''}`, async t => {
  let finish = Promise.withResolvers<string>();
  const answer: Answer = ({ role, text }) => {
    if (text === 'go') return call('spawn_agent', { topic: 'Work', name: 'kid', task: 'do the work' });
    if (text.includes('do the work')) return call('spawn_agent', { name: 'sub', task: 'do a part' });
    if (text.includes('do a part')) return finish.promise;
    if (role === 'user' && text.includes('notice from sub')) return 'the result';
    return 'waiting';
  };
  const { start } = await treeFixture(t, { answer });
  let { tree } = await start();
  await open(tree.root).submit(prompt('go'));
  await eventually(async () => children(tree).length === 2 && !open(kidOf(tree)).working && await texts(kidOf(tree), 'waiting'), 'the second subagent');
  assert.deepEqual([owes(tree.root, kidOf(tree)), await reports(tree.root)], [true, []]);
  if (reloads) {
    await tree.close('reload');
    finish = Promise.withResolvers<string>();
    const again = await start(undefined, reload);
    ({ tree } = again);
    assert.deepEqual(again.continued.sort(), ['kid', 'sub']);
    assert.equal(kidOf(tree, 'sub').parent, kidOf(tree));
    assert.deepEqual([kidOf(tree).view.root.value, kidOf(tree, 'sub').view.root.value], ['done', 'working']);
    assert.deepEqual(await reports(tree.root), []);
  }
  finish.resolve('a part');
  await eventually(() => owes(tree.root, kidOf(tree)) === false, 'the report');
  assert.deepEqual([await reports(kidOf(tree)), await reports(tree.root)], [['a part'], ['the result']]);
});

test('an agent answers after each way to open it', async t => {
  const { dir, start } = await treeFixture(t, { answer: ({ text }) => text === 'go' ? call('spawn_agent', { topic: 'Work', name: 'kid', task: 'do the work' }) : text.startsWith('hello') ? `answer to ${text}` : 'waiting' });
  let { tree } = await start({ type: 'new' });
  const answers = async (way: string, agent = tree.root) => {
    await open(agent).submit(prompt(`hello ${way}`));
    await eventually(async () => await texts(agent, `answer to hello ${way}`) && !open(agent).working && !open(agent).queued.length, `an answer after ${way}`);
  };
  await answers('the start');
  await open(tree.root).submit(prompt('go'));
  await eventually(() => children(tree).length && owes(tree.root, kidOf(tree)) === false && !open(tree.root).working && !open(tree.root).queued.length, 'the report');
  await tree.retry(kidOf(tree));
  await answers('a retry', kidOf(tree));
  const { file } = tree.root;
  assert.ok(file);
  await tree.newSession();
  await answers('/new');
  await tree.switchSession(file);
  await answers('a switch');
  await tree.close('quit');
  ({ tree } = await start({ type: 'fork', file }));
  await answers('a fork');
  await tree.close('quit');
  const missing = join(dir, 'missing.sqlite');
  await assert.rejects(start({ type: 'session', file: missing }));
  await rename(file, missing);
  ({ tree } = await start({ type: 'session', file: missing }));
  await answers('a second start');
});

async function guardIn(dir: string) {
  for (const file of ['.koa/extensions/no-git-writes.ts', '.pi/extensions/no-git-writes/policy.ts']) await cp(new URL(`../${file}`, import.meta.url), join(dir, file));
}
// The last step of the close of each session.
function closing(kit: Kit, shutdown: (plan: Parameters<Kit['openSession']>[0], reason: CloseReason) => Promise<void>) {
  const { openSession } = kit;
  kit.openSession = plan => openSession({ ...plan, plugins: { ...plan.plugins, bridge: bridgeOf({ shutdown: reason => shutdown(plan, reason) }) } });
}
// Jobs that are slow to end keep the session open after the tool has failed.
const slowJobs = (agent: Agent) => Object.assign(agent.host.jobs, { close: () => new Promise(() => {}) });

test('a root session that resumes as a subagent is refused a git write by the real extension, also after a reload', async t => {
  let id = '';
  const { dir, start, kit } = await treeFixture(t, { settings: { defaultProjectTrust: 'always' }, answer: ({ text }) => {
    if (text === 'go') return call('spawn_agent', { topic: 'Work', name: 'kid', resume_from: id, task: 'commit it' });
    return text.includes('commit it') ? call('bash', { command: 'git commit --dry-run -m x' }) : 'done';
  } });
  await guardIn(dir);
  const faux = kit.loadPlugins;
  kit.loadPlugins = async plan => {
    const loaded = await loadPlugins(plan), { models } = await faux(plan);
    return { ...loaded, models };
  };
  const first = (await start({ type: 'new' })).tree;
  ({ id } = first.root);
  await first.close('quit');
  let { tree } = await start({ type: 'new' });
  const results = async () => (await entriesOf(kidOf(tree))).flatMap(entry => entry.type === 'message' && entry.message.role === 'toolResult' ? [JSON.stringify(entry.message.content)] : []);
  await open(tree.root).submit(prompt('go'));
  await eventually(async () => children(tree).length && (await results()).length === 1, 'the first bash');
  assert.match((await results())[0] ?? '', /No git writes in this repo/);
  await eventually(() => owes(tree.root, kidOf(tree)) === false, 'the report');
  await tree.close('reload');
  ({ tree } = await start(undefined, reload));
  await kidOf(tree).extension?.receive({ kind: 'user', text: 'commit it again' }, 'again-0001');
  await eventually(async () => (await results()).length === 2, 'the second bash');
  assert.match((await results())[1] ?? '', /No git writes in this repo/);
});

test('a start shows the rows before the extensions load, runs nothing until they are bound, and the git guard refuses the first tool', async t => {
  let requests = 0;
  const f = await treeFixture(t, { settings: { defaultProjectTrust: 'always' }, answer: ({ text }) => {
    requests++;
    return text === 'commit it' ? call('bash', { command: 'git commit --dry-run -m x' }) : 'done';
  } }), { kit, dir } = f, faux = kit.loadPlugins;
  await guardIn(dir);
  const first = (await f.start({ type: 'new' })).tree;
  await open(first.root).submit(prompt('hello'));
  await eventually(() => requests > 0 && !open(first.root).working, 'the first answer');
  const file = String(first.root.file), { id } = first.root;
  await first.close('lost');
  const gate = Promise.withResolvers<void>(), loading = Promise.withResolvers<void>();
  kit.loadPlugins = async plan => {
    loading.resolve();
    await gate.promise;
    const loaded = await loadPlugins(plan), { models } = await faux(plan);
    return { ...loaded, models };
  };
  const { openSession } = kit;
  kit.openSession = plan => openSession({ ...plan, parent: 'an-agent' });
  requests = 0;
  const started = f.start({ type: 'session', file });
  await loading.promise;
  const { root } = f.trees[1];
  await eventually(() => root.view.feed.items().some(({ kind }) => kind === 'user'), 'the rows');
  assert.deepEqual([root.id, root.session, root.commands, root.view.state.sessionId, requests], [id, undefined, [], id, 0]);
  gate.resolve();
  const { tree } = await started;
  await open(tree.root).submit(prompt('commit it'));
  const results = async () => (await entriesOf(tree.root)).flatMap(entry => entry.type === 'message' && entry.message.role === 'toolResult' ? [JSON.stringify(entry.message.content)] : []);
  await eventually(async () => (await results()).length === 1, 'the tool');
  assert.match((await results())[0] ?? '', /No git writes in this repo/);
});

for (const how of ['a quit', 'stop_agent'] as const) test(`${how} stops the runs and the jobs of ${how === 'a quit' ? 'the root' : 'a subagent'} also when a subagent below hangs`, async t => {
  const hang = Promise.withResolvers<void>(), loop = 'while :; do :; done';
  t.after(() => hang.resolve());
  const { start, kit } = await treeFixture(t, { answer: ({ role, text }) => {
    if (text === 'go') return call('spawn_agent', { topic: 'Work', name: 'kid', task: 'do the work' });
    if (text.includes('do the work')) return call('spawn_agent', { name: 'below', task: 'hang later' });
    if (text === 'serve') return call('async_bash', { ...(how === 'a quit' ? { topic: 'Work' } : {}), name: 'server', command: loop, service: true });
    return role === 'toolResult' && text.includes('started job') ? call('bash', { command: loop }) : 'waiting';
  } });
  closing(kit, ({ parent }) => parent && parent !== tree.root.id ? hang.promise : Promise.resolve());
  const { tree } = await start();
  await open(tree.root).submit(prompt('go'));
  await eventually(() => children(tree).length === 2 && !open(kidOf(tree)).working, 'both subagents');
  const agent = how === 'a quit' ? tree.root : kidOf(tree), session = open(agent);
  await session.submit(prompt('serve'));
  await eventually(async () => await texts(agent, 'started job'), 'the job');
  await eventually(() => session.running, 'the command');
  const [job] = agent.host.jobs.jobs.values();
  let ended = false;
  const end = (how === 'a quit' ? tree.close('quit') : tree.stop(agent, 'stopped')).then(() => { ended = true; });
  await eventually(async () => job?.end && (await entriesOf(agent)).some(entry => entry.type === 'message' && entry.message.role === 'toolResult' && entry.message.toolName === 'bash'), 'the end of the job and of the run');
  assert.deepEqual([ended, job?.end], [false, { type: 'stopped' }]);
  hang.resolve();
  await end;
});

for (const page of ['is there before the rows', 'comes during the wait', 'never asks', 'asks and never opens', 'cannot show', 'stops'] as const) test(`a start and its first page: ${page}`, async t => {
  const f = await treeFixture(t, { answer: () => 'done', options: { pageAsked: () => page === 'cannot show' ? undefined : page === 'never asks' || page === 'stops' ? new Promise(() => {}) : Promise.resolve() } }), { kit } = f, load = kit.loadPlugins;
  const first = (await f.start({ type: 'new' })).tree, file = String(first.root.file);
  await open(first.root).submit(prompt('hello'));
  await eventually(() => !open(first.root).working && first.root.view.feed.items().length > 1, 'the first answer');
  await first.close('lost');
  let loads = 0;
  kit.loadPlugins = plan => { loads++; return load(plan); };
  const from = performance.now(), started = f.start({ type: 'session', file }), { root } = f.trees[1];
  const feed = queueFeed(new AbortController().signal);
  t.after(() => { feed.close(); });
  if (page === 'is there before the rows') { await root.view.feed.openRows(feed.subscriber, root.id); assert.equal(root.view.feed.items().length, 0); }
  const shows = () => root.view.feed.items().some(({ kind }) => kind === 'user');
  if (page === 'cannot show') { await started; assert.ok(performance.now() - from < 1000); return; }
  await eventually(shows, 'the rows');
  assert.equal(loads, 0);
  if (page === 'stops') {
    const refused = assert.rejects(started, /koa is stopping/);
    await f.trees[1].close('quit');
    await refused;
    assert.equal(loads, 0);
    return;
  }
  if (page === 'never asks' || page === 'asks and never opens') {
    await started;
    const ms = performance.now() - from;
    assert.ok(page === 'never asks' ? ms >= 245 && ms < 1000 : ms >= 990, `${ms} ms`);
    return;
  }
  if (page === 'comes during the wait') await root.view.feed.openRows(feed.subscriber, root.id);
  await scheduler.wait(50);
  assert.equal(loads, 0, 'the page has not taken its records');
  const reader = feed[Symbol.asyncIterator](), records: string[] = [];
  const reading = (async () => { for (let next = await reader.next(); !next.done; next = await reader.next()) { if (!loads) records.push(next.value); } })();
  await started;
  const through = records.map(record => JSON.parse(record)).filter(({ type }) => type === 'reset').map(reset => reset.through);
  assert.ok(through.at(-1) >= 1, `the stored rows came before the plugins: ${through}`);
  if (page === 'is there before the rows') assert.ok(through[0] < 1, `no rows before the store is open: ${through}`);
  await f.trees[1].close('quit');
  feed.close(); feed.subscriber.wake?.();
  await reading;
});

for (const reason of ['reload', 'lost'] as const) for (const name of ['spawn_agent', 'message_agent'] as const) test(`a ${name} that a close by ${reason} cuts runs once after the next start and has its result`, async t => {
  const entered = Promise.withResolvers<void>(), opened = Promise.withResolvers<void>();
  let holds = name === 'spawn_agent';
  const { start, kit } = await treeFixture(t, { answer: ({ text }) => {
    if (text === 'go') return call('spawn_agent', { topic: 'Work', name: 'kid', task: 'do the work' });
    if (text === 'tell') return call('message_agent', { to: 'kid', message: 'the second task' });
    return text.includes('do the work') || text.includes('the second task') ? 'the result' : 'waiting';
  } });
  const { openSession } = kit;
  kit.openSession = async plan => {
    const session = await openSession(plan);
    if (plan.root) return session;
    if (name === 'spawn_agent' && holds) { holds = false; entered.resolve(); await opened.promise; }
    const { submit } = session;
    session.submit = async input => { if (holds) { holds = false; entered.resolve(); await opened.promise; } return submit(input); };
    return session;
  };
  let { tree } = await start();
  await open(tree.root).submit(prompt('go'));
  if (name === 'message_agent') {
    await eventually(() => children(tree).length && owes(tree.root, kidOf(tree)) === false, 'the first report');
    holds = true;
    await open(tree.root).submit(prompt('tell'));
  }
  await entered.promise;
  slowJobs(tree.root);
  const closed = tree.close(reason);
  opened.resolve();
  await closed;
  ({ tree } = await start(undefined, reason === 'reload' ? reload : {}));
  const count = name === 'spawn_agent' ? 1 : 2, results = async () => (await entriesOf(tree.root)).flatMap(entry => entry.type === 'message' && entry.message.role === 'toolResult' && entry.message.toolName === name ? [contentText(entry.message.content)] : []);
  await eventually(async () => (await reports(tree.root)).length === count, 'the report');
  assert.equal((await results()).length, 1);
  assert.match((await results())[0] ?? '', name === 'spawn_agent' ? /^spawned kid/ : /kid/);
  assert.doesNotMatch((await results())[0] ?? '', /could not|stopping/);
  assert.equal(children(tree).length, 1);
  assert.deepEqual([await tasks(kidOf(tree)), await texts(kidOf(tree), 'the second task')], [1, count - 1]);
});

for (const reason of ['reload', 'lost'] as const) test(`a post_message that a close by ${reason} cuts posts once after the next start`, async t => {
  const entered = Promise.withResolvers<void>(), opened = Promise.withResolvers<void>();
  let holds = true;
  const { start, kit } = await treeFixture(t, { answer: ({ text }) => text === 'go' ? call('post_message', { topic: 'Work', message: 'the answer' }) : 'waiting' });
  const { openSession } = kit, isPost = ({ type, data }: { type: string; data: unknown }) => type === 'koa.message' && isRecord(data) && data.type === 'post';
  kit.openSession = async plan => {
    const session = await openSession(plan), { commit } = session;
    session.commit = async edits => {
      if (holds && edits.some(isPost)) { holds = false; entered.resolve(); await opened.promise; throw Error('The session is closed'); }
      return commit(edits);
    };
    return session;
  };
  let { tree } = await start();
  await open(tree.root).submit(prompt('go'));
  await entered.promise;
  slowJobs(tree.root);
  const closed = tree.close(reason);
  opened.resolve();
  await closed;
  ({ tree } = await start(undefined, reason === 'reload' ? reload : {}));
  const entries = () => entriesOf(tree.root), results = async () => (await entries()).flatMap(entry => entry.type === 'message' && entry.message.role === 'toolResult' ? [contentText(entry.message.content)] : []);
  await eventually(async () => (await entries()).some(entry => entry.type === 'message' && entry.message.role === 'assistant' && contentText(entry.message.content) === 'waiting'), 'the end of the run');
  assert.deepEqual((await results()).map(text => /^Posted to new topic \w+: Work\.$/.test(text) || text), [true]);
  assert.equal((await entries()).filter(entry => entry.type === 'custom' && isPost({ type: entry.customType, data: entry.data })).length, 1);
});

test('a stop of a subagent that starts its own subagent leaves neither of them open', async t => {
  const { start, kit } = await treeFixture(t, { answer: ({ text }) => {
    if (text === 'go') return call('spawn_agent', { topic: 'Work', name: 'kid', task: 'do the work' });
    if (text.includes('do the work')) return call('spawn_agent', { name: 'sub', task: 'do a part' });
    return text.includes('do a part') ? new Promise<string>(() => {}) : 'waiting';
  } });
  let stopping: Promise<unknown> | undefined, file: string | undefined, opened = 0;
  kit.openSession = (make => async plan => {
    const session = await make(plan);
    if (plan.root) return session;
    if (++opened === 2) { file = plan.store.facts().file; return session; }
    const commit = session.harness.commit.bind(session.harness);
    session.harness.commit = async (...given) => {
      const done = await commit(...given);
      if (file && !stopping && children(tree).length && (await session.store.since(0)).some(entry => entry.type === 'custom' && entry.customType === 'koa.agent')) stopping = tree.stop(kidOf(tree), 'stopped');
      return done;
    };
    return session;
  })(kit.openSession);
  const { tree } = await start();
  await open(tree.root).submit(prompt('go'));
  await eventually(() => !!stopping, 'the stop');
  await stopping;
  await eventually(async () => {
    assert.ok(file);
    const store = await openStore(file);
    if ('type' in store) return false;
    await store.storage.close(BACKGROUND_CONTEXT);
    return true;
  }, 'the close of the second subagent');
  assert.deepEqual(children(tree), []);
});

test('/new while the session starts a subagent takes none into the new session', async t => {
  let gate = '';
  const more = Promise.withResolvers<void>();
  const { dir, start } = await treeFixture(t, { env: { KO_JOB_KILL_MS: '1000' }, answer: async ({ role, text }) => {
    if (text === 'go') return call('spawn_agent', { topic: 'Work', name: 'one', task: 'stop slowly' });
    if (text.includes('stop slowly')) return call('async_bash', { name: 'build', command: `trap '' TERM; cat '${gate}'` });
    if (role === 'toolResult' && text.includes('spawned one')) { await more.promise; return call('spawn_agent', { topic: 'Work', name: 'two', task: 'other work' }); }
    return text.includes('other work') ? new Promise<string>(() => {}) : 'waiting';
  } });
  gate = join(dir, 'gate');
  execFileSync('mkfifo', [gate]);
  const { tree } = await start({ type: 'new' }), { id } = tree.root;
  await open(tree.root).submit(prompt('go'));
  await eventually(() => children(tree).length && kidOf(tree, 'one').host.jobs.jobs.size, 'the job');
  const fresh = tree.newSession();
  await eventually(() => kidOf(tree, 'one').stopping, 'the stop of the first subagent');
  more.resolve();
  await fresh;
  assert.notEqual(tree.root.id, id);
  assert.deepEqual(children(tree).map(({ name }) => name), []);
});

test('a reload keeps the name and the model of the session, and --model applies to the next new one', async t => {
  const { dir, dirs, start, kit } = await treeFixture(t, { answer: () => 'x', options: { name: 'first' } });
  const { models } = await kit.loadPlugins({ dirs, cwd: dir, trusted: true, projects: [] }), [one] = await models.getAvailable();
  assert.ok(one);
  const { reasoning, input, cost, contextWindow, maxTokens } = one;
  models.registerProvider('second', { api: one.api, baseUrl: 'http://127.0.0.1:1', apiKey: 'x', streamSimple: () => { throw Error('no request is expected'); }, models: [{ id: 'chosen', name: 'chosen', reasoning, input, cost, contextWindow, maxTokens }] });
  const other = (await models.getAvailable()).find(({ id }) => id === 'chosen');
  assert.ok(other);
  let { tree } = await start({ type: 'new' });
  const now = () => [open(tree.root).store.facts().name, open(tree.root).model?.id];
  assert.deepEqual(now(), ['first', one.id]);
  await open(tree.root).setModel(other);
  await open(tree.root).setName('renamed');
  const { file } = tree.root;
  assert.ok(file);
  await tree.close('reload');
  ({ tree } = await start({ type: 'session', file }, reload));
  assert.deepEqual(now(), ['renamed', 'chosen']);
  await tree.newSession();
  assert.deepEqual(now(), [undefined, one.id]);
});

test('/new keeps the extensions that the pane loaded', async t => {
  const { dirs, start, kit } = await treeFixture(t, { answer: () => 'x' }), faux = kit.loadPlugins, file = join(dirs.config, 'extensions/probe.ts');
  kit.loadPlugins = async plan => ({ ...await loadPlugins(plan), models: (await faux(plan)).models });
  const plugin = (name: string) => writeFile(file, `import { extension } from 'koa:extension';\nexport default extension(() => ({ commands: [{ name: '${name}', description: '', run: async () => {} }] }));\n`);
  await mkdir(join(dirs.config, 'extensions'));
  await plugin('before');
  const { tree } = await start({ type: 'new' });
  const names = () => tree.root.commands.flatMap(({ name }) => name === 'before' || name === 'after' ? [name] : []);
  assert.deepEqual(names(), ['before']);
  await plugin('after');
  await tree.newSession();
  assert.deepEqual(names(), ['before']);
});

test('a problem that a new session finds shows below its line, and a problem of a subagent in its own view', async t => {
  const { dirs, said, start, kit } = await treeFixture(t, { answer: ({ text }) => text === 'go' ? call('spawn_agent', { topic: 'Work', name: 'kid', task: 'the task' }) : 'x' }), faux = kit.loadPlugins;
  kit.loadPlugins = async plan => ({ ...await faux(plan), problems: [{ path: 'odd.ts', message: 'no such luck' }] });
  const { tree, notices } = await start({ type: 'new' });
  assert.deepEqual([notices, said], [['odd.ts: no such luck'], []]);
  await open(tree.root).submit(prompt('go'));
  await eventually(() => said.length > 0, 'the notice of the subagent');
  assert.deepEqual(said.splice(0), ['odd.ts: no such luck']);
  await writeFile(join(dirs.config, 'models.json'), '{');
  await tree.newSession();
  assert.deepEqual([said[0], said[1]?.startsWith('models.json error: '), said.slice(2)], ['new session', true, ['odd.ts: no such luck']]);
});

test('a problem that a new session finds shows below its line, and a problem of a subagent in its own view', async t => {
  const { dirs, said, start, kit } = await treeFixture(t, { answer: ({ text }) => text === 'go' ? call('spawn_agent', { topic: 'Work', name: 'kid', task: 'the task' }) : 'x' }), faux = kit.loadPlugins;
  kit.loadPlugins = async plan => ({ ...await faux(plan), problems: [{ path: 'odd.ts', message: 'no such luck' }] });
  const { tree, notices } = await start({ type: 'new' });
  assert.deepEqual([notices, said], [['odd.ts: no such luck'], []]);
  await open(tree.root).submit(prompt('go'));
  await eventually(() => said.length > 0, 'the notice of the subagent');
  assert.deepEqual(said.splice(0), ['odd.ts: no such luck']);
  await writeFile(join(dirs.config, 'models.json'), '{');
  await tree.newSession();
  assert.deepEqual([said[0], said[1]?.startsWith('models.json error: '), said.slice(2)], ['new session', true, ['odd.ts: no such luck']]);
});

test('a notice of the extensions is information in the root, once for each session, and not in a subagent', async t => {
  const { said, start, kit } = await treeFixture(t, { answer: ({ text }) => text === 'go' ? call('spawn_agent', { topic: 'Work', name: 'kid', task: 'the task' }) : 'x' }), faux = kit.loadPlugins;
  kit.loadPlugins = async plan => ({ ...await faux(plan), notices: [{ text: 'a line', level: 'info' }] });
  const { tree, notices, levels } = await start({ type: 'new' });
  assert.deepEqual([notices, levels], [['a line'], ['info']]);
  await open(tree.root).submit(prompt('go'));
  await eventually(() => children(tree).some(kid => !open(kid).working && kid.view.feed.items().some(({ kind }) => kind === 'assistant')), 'the answer of the subagent');
  assert.equal(said.includes('a line'), false);
  const shown: unknown[] = [], { feed } = tree.root.view, { notice } = feed;
  feed.notice = (message, level, ...rest) => { shown.push([message, level]); return notice(message, level, ...rest); };
  await tree.newSession();
  assert.deepEqual(shown, [['new session', 'info'], ['a line', 'info']]);
});

test('each session reads models.json again and keeps the providers of the extensions', async t => {
  const { dirs, said, start } = await treeFixture(t, { answer: () => 'x' }), { tree } = await start({ type: 'new' }), first = open(tree.root).model;
  const file = join(dirs.config, 'models.json'), late = () => open(tree.root).models.getModel('late', 'm')?.name;
  assert.ok(first);
  assert.equal(late(), undefined);
  await writeFile(file, JSON.stringify({ providers: { late: { baseUrl: 'http://127.0.0.1:1', apiKey: 'x', api: 'openai-completions', models: [{ id: 'm', name: 'Late' }] } } }));
  await tree.newSession();
  assert.deepEqual([late(), open(tree.root).model?.id], ['Late', first.id]);
  await writeFile(file, '{');
  await tree.newSession();
  assert.deepEqual([late(), open(tree.root).model?.id, said.filter(line => line.startsWith('models.json error: ')).length], [undefined, first.id, 1]);
});

test('a report whose parent does not answer holds no close, and the next start sends it once', async t => {
  const { start, kit } = await treeFixture(t, { env: { KO_REPORT_TIMEOUT_MS: '100' }, answer: ({ text }) => text === 'go' ? call('spawn_agent', { topic: 'Work', name: 'kid', task: 'do the work' }) : text.includes('do the work') ? 'the result' : 'waiting' });
  let held = 0;
  const make = kit.openSession;
  kit.openSession = async plan => {
    const session = await make(plan), { submit } = session;
    if (plan.root) session.submit = input => { if (!input.id.startsWith('report:')) return submit(input); held++; return new Promise(() => {}); };
    return session;
  };
  let { tree } = await start();
  await open(tree.root).submit(prompt('go'));
  await eventually(() => held, 'the report');
  const from = performance.now();
  await tree.close('reload');
  assert.ok(performance.now() - from < 2000, 'the close waits for the parent');
  kit.openSession = make;
  ({ tree } = await start(undefined, reload));
  await eventually(() => owes(tree.root, kidOf(tree)) === false, 'the report after the reload');
  assert.deepEqual([await reports(tree.root), await texts(tree.root, 'notice from kid')], [['the result'], 1]);
});

test('a steer and a message through ko to a subagent that starts again wait for it', async t => {
  const s = await agentFixture(t), kid = await s.spawn('kid', 'the task', 'done'), entered = Promise.withResolvers<void>(), opened = Promise.withResolvers<void>();
  await eventually(() => owes(s.root, kid) === false, 'the report');
  const { openStore } = s.kit;
  s.kit.openStore = async (file, create) => { entered.resolve(); await opened.promise; return openStore(file, create); };
  s.tree.openInbox();
  const starting = s.tree.retry(kid);
  await entered.promise;
  s.fx.feed({ id: 'from-ko-0001', kind: 'message', text: 'look right', data: { to: kid.id }, from: { type: 'pane', pane: 'pane_2', session: 'boss-session', name: 'boss' }, relation: 'sibling' });
  const sent = s.run(s.root, 'message_agent', { to: 'kid', message: 'turn left', mode: 'steer' });
  await eventually(async () => await texts(s.root, '"name":"message_agent"'), 'the call');
  await scheduler.wait(100);
  opened.resolve();
  await starting;
  assert.match(text(await sent), /^delivered to kid/);
  await eventually(() => s.fx.acks().length, 'the answer to ko');
  assert.deepEqual([await texts(kid, 'turn left'), await texts(kid, 'look right'), s.fx.acks()], [1, 1, [{ type: 'ack', id: 'from-ko-0001' }]]);
});

test('a reload leaves the status records of the pane to the next koa', async t => {
  const s = await agentFixture(t), posts = () => s.fx.posts('/panes/pane_1/status');
  await eventually(() => posts().length, 'the first records');
  await s.idle(s.root);
  await s.root.host.records.drain();
  const before = posts().length;
  await s.tree.close('reload');
  assert.equal(posts().length, before);
  await s.reopen();
  await eventually(() => posts().length > before, 'the records of the next koa');
  await s.tree.close('quit');
  assert.deepEqual(posts().at(-1)?.records, []);
});

test('the reports of a subagent are read by their entries, also of a row that names none', async t => {
  const s = await agentFixture(t), kid = await s.spawn('kid', 'first task', 'first result'), { id } = kid;
  await eventually(() => owes(s.root, kid) === false, 'the first report');
  const more = async (task: string, result: string) => {
    s.on(task, result);
    await s.run(s.root, 'message_agent', { to: 'kid', message: task });
    await eventually(async () => (await reports(s.root)).includes(result) && owes(s.root, s.agent('kid')) === false, result);
    await s.idle(s.root);
  };
  await more('second task', 'second result');
  let scans = 0;
  const { openStore } = s.kit;
  s.kit.openStore = async (file, create) => {
    const store = await openStore(file, create);
    return 'type' in store || file !== s.root.file ? store : Object.create(store, { since: { value: (entry: number) => { if (entry === 0) scans++; return store.since(entry); } } });
  };
  const read = async () => text(await s.run(s.root, 'read_report', { agent: 'kid', which: 'all' }));
  await s.reopen();
  scans = 0;
  const rows = await s.root.extension?.scope(0, true);
  assert.deepEqual([rows?.rows.find(row => row.id === id)?.report, scans], ['second result', 0]);
  assert.match(await read(), /report 1 of 2[^]*first result[^]*report 2 of 2[^]*second result/);
  const conversation = await conversationOf(open(s.root));
  await open(s.root).harness.commit(async tx => { const row = (await tx.doc(Agents, conversation.id)).children[id]; assert.ok(row); delete row.reports; }, BACKGROUND_CONTEXT);
  await s.reopen();
  assert.match(await read(), /report 1 of 2[^]*first result[^]*report 2 of 2[^]*second result/);
  await more('third task', 'third result');
  assert.match(await read(), /report 1 of 3[^]*first result[^]*report 3 of 3[^]*third result/);
});

for (const end of ['an answer', 'a stop', '/new', 'a quit'] as const) test(`a subagent that asks a question at its start is in the tree, and ${end} ends the wait`, async t => {
  const s = await agentFixture(t), answers: boolean[] = [], { openSession } = s.kit;
  s.kit.openSession = async plan => {
    if (!plan.root) answers.push(await plan.ui.confirm('Model', 'Register the model?'));
    return openSession(plan);
  };
  s.on('go', call('spawn_agent', { topic: 'work', name: 'kid', task: 'the task' }));
  s.on('the task', 'done');
  await s.say(s.root, 'go');
  await eventually(() => s.root.children[0]?.view.state.dialogs.length, 'the question in the tree');
  const kid = s.agent('kid'), [dialog] = kid.view.state.dialogs;
  assert.ok(dialog);
  assert.equal(s.tree.resolveView(kid.id)?.agent.name, 'kid');
  assert.deepEqual(s.tree.dialogs(), ['kid']);
  assert.ok(s.root.extension?.childTopic(kid.id));
  assert.ok(kid.started !== undefined);
  assert.deepEqual((await s.root.extension?.scope(0, true))?.rows.map(({ name, state }) => [name, state]), [['kid', 'running']]);
  if (end === 'an answer') {
    kid.view.removeDialog(dialog.id, { type: 'confirmed', confirmed: true });
    await eventually(async () => (await reports(s.root)).includes('done'), 'the report');
  } else if (end === 'a stop') await s.tree.stop(kid, 'stopped');
  else if (end === '/new') await s.tree.newSession();
  else await s.tree.close('quit');
  assert.deepEqual([answers, s.root.children.map(({ name }) => name)], [[end === 'an answer'], end === 'an answer' ? ['kid'] : []]);
});

test('resume_from continues a stopped subagent in its own session', async t => {
  let id = '';
  const { start } = await treeFixture(t, { answer: ({ text, context }) => {
    if (text === 'go') return call('spawn_agent', { topic: 'Work', name: 'kid', task: 'do the work' });
    if (text === 'again') return call('spawn_agent', { name: 'kid', resume_from: id, task: 'do more' });
    if (text.includes('do the work')) return 'the result';
    if (text.includes('do more')) return JSON.stringify(context.messages).includes('do the work') ? 'more, with the history' : 'more, with no history';
    return 'waiting';
  } });
  const { tree } = await start(), root = tree.root;
  await open(root).submit(prompt('go'));
  await eventually(() => children(tree).length && owes(root, kidOf(tree)) === false, 'the first report');
  ({ id } = kidOf(tree));
  await tree.stop(kidOf(tree), 'stopped');
  assert.deepEqual(children(tree), []);
  await open(root).submit(prompt('again'));
  await eventually(async () => (await reports(root)).length === 2 && owes(root, kidOf(tree)) === false, 'the second report');
  assert.equal(kidOf(tree).id, id);
  assert.deepEqual(await reports(root), ['the result', 'more, with the history']);
});

test('a forked subagent has the history of its caller and does only its own task', async t => {
  const { start, kit } = await treeFixture(t, { answer: ({ text, context }) => {
    if (text === 'the secret is blue') return 'noted';
    if (text === 'go') return call('spawn_agent', { topic: 'Work', name: 'kid', fork: true, task: 'do the work' });
    if (text.includes('do the work')) return JSON.stringify(context.messages).includes('the secret is blue') ? 'blue' : 'unknown';
    return 'waiting';
  } });
  const { tree } = await start(), root = tree.root, idle = settled(open(root));
  let beforeTask: string | undefined;
  kit.openSession = (make => async plan => {
    const session = await make(plan), { submit } = session;
    session.submit = input => { beforeTask = kidOf(tree).view.root.value; return submit(input); };
    return session;
  })(kit.openSession);
  await open(root).submit(prompt('the secret is blue'));
  await idle;
  await open(root).submit(prompt('go'));
  await eventually(() => children(tree).length && owes(root, kidOf(tree)) === false, 'the report');
  const edge = (await entriesOf(kidOf(tree))).filter(entry => entry.type === 'custom' && entry.customType === 'koa.edge').at(-1);
  assert.equal(beforeTask, 'idle');
  assert.deepEqual([await reports(root), children(tree).length], [['blue'], 1]);
  assert.equal(edge?.type === 'custom' && isRecord(edge.data) && edge.data.owner, kidOf(tree).id);
});

test('an agent message sent again with its id arrives once, also after a reload', async t => {
  const { start } = await treeFixture(t, { answer: () => 'read' });
  const message = { kind: 'message' as const, text: 'hello there', agent: { name: 'peer', session: 'peer-session' }, relation: 'sibling' as const };
  let { tree } = await start();
  const idle = settled(open(tree.root));
  await tree.root.extension?.receive(message, 'message-0001');
  await tree.root.extension?.receive(message, 'message-0001');
  await idle;
  await tree.close('reload');
  ({ tree } = await start(undefined, reload));
  await tree.root.extension?.receive(message, 'message-0001');
  assert.equal(await texts(tree.root, 'hello there'), 1);
});

test('a reload while a fork is made waits for it and leaves one subagent with one task', async t => {
  const entered = Promise.withResolvers<void>(), opened = Promise.withResolvers<void>();
  const { dirs, start } = await treeFixture(t, {
    answer: ({ text }) => text === 'go' ? call('spawn_agent', { topic: 'Work', name: 'kid', fork: true, task: 'do the work' }) : text.includes('do the work') ? 'the result' : 'waiting',
    kit: { forkSession: async plan => { entered.resolve(); await opened.promise; await forkSession(plan); } },
  });
  let { tree } = await start();
  await open(tree.root).submit(prompt('go'));
  await entered.promise;
  const drain = tree.drain(), order: string[] = [], safe = drain.safe.then(() => { order.push('safe'); });
  assert.ok(drain.holds().includes('@kid is starting'), drain.holds().join(', '));
  for (let turn = 0; turn < 50; turn++) await setImmediate();
  order.push('fork');
  opened.resolve();
  await safe;
  assert.deepEqual([order, children(tree).length], [['fork', 'safe'], 1]);
  await tree.close('reload');
  ({ tree } = await start(undefined, reload));
  await eventually(() => children(tree).length === 1 && owes(tree.root, kidOf(tree)) === false, 'the report');
  assert.deepEqual([await reports(tree.root), await tasks(kidOf(tree))], [['the result'], 1]);
  assert.deepEqual((await readdir(dirs.state, { recursive: true })).filter(file => file.includes('.sqlite.new')), []);
});

test('a fork that outlasts the close of a reload leaves one subagent with one task', async t => {
  const entered = Promise.withResolvers<void>(), opened = Promise.withResolvers<void>(), made = Promise.withResolvers<void>();
  let forks = 0;
  const { start } = await treeFixture(t, {
    answer: ({ text }) => text === 'go' ? call('spawn_agent', { topic: 'Work', name: 'kid', fork: true, task: 'do the work' }) : text.includes('do the work') ? 'the result' : 'waiting',
    kit: { forkSession: async plan => { forks++; entered.resolve(); await opened.promise; await forkSession(plan); made.resolve(); } },
  });
  let { tree } = await start();
  const before = tree;
  await open(tree.root).submit(prompt('go'));
  await entered.promise;
  await tree.close('reload');
  opened.resolve();
  await made.promise;
  ({ tree } = await start(undefined, reload));
  await eventually(() => children(tree).length === 1 && owes(tree.root, kidOf(tree)) === false, 'the report');
  assert.deepEqual([await reports(tree.root), await tasks(kidOf(tree)), forks, children(before)], [['the result'], 1, 1, []]);
});

for (const [name, leave, cause] of [['/new', (tree: Tree) => tree.newSession(), 'stopped'], ['a quit', (tree: Tree) => tree.close('quit'), 'koa restarted']] as const) test(`${name} ends the running subagents and jobs of the session`, async t => {
  let gate = '';
  const { dir, start } = await treeFixture(t, { answer: ({ text }) => {
    if (text === 'go') return call('spawn_agent', { topic: 'Work', name: 'kid', task: 'do the work' });
    if (text.includes('do the work')) return call('async_bash', { name: 'build', command: `cat '${gate}'` });
    return 'waiting';
  } });
  gate = join(dir, 'gate');
  execFileSync('mkfifo', [gate]);
  let { tree } = await start();
  const file = tree.root.file;
  await open(tree.root).submit(prompt('go'));
  await eventually(async () => children(tree).length && !open(kidOf(tree)).working && await texts(kidOf(tree), 'started job'), 'the job');
  const kid = kidOf(tree), [job] = kid.host.jobs.jobs.values();
  await leave(tree);
  assert.ok(file && job?.end, 'the job still runs');
  if (name === '/new') { assert.notEqual(tree.root.file, file); await tree.switchSession(file); } else ({ tree } = await start({ type: 'session', file }));
  assert.deepEqual([tree.root.file, children(tree), await reports(tree.root)], [file, [], []]);
  const rows = (await tree.root.extension?.scope(0, true))?.rows.filter(row => row.id === kid.id).map(row => [row.state, row.ended]);
  assert.deepEqual(rows, [['ended', cause]]);
});

test('a session that the user names at the start runs in the launch directory', async t => {
  const { dir, start } = await treeFixture(t, { answer: () => 'done' }), launched = join(dir, 'project');
  await mkdir(launched);
  const first = await start(), { file } = first.tree.root;
  assert.ok(file);
  await first.tree.close('quit');
  const { tree } = await start({ type: 'session', file }, {}, launched);
  assert.deepEqual([tree.root.file, tree.root.cwd, tree.root.view.state.cwd], [file, launched, launched]);
});

for (const [known, search] of [[true, true], [true, false], [false, true]]) test(`a routed agent has the tools of the runtime ${search ? 'with' : 'without'} the search tools in the settings and tells each problem as it is${known ? '' : ', and a runtime that ko does not know refuses bash'}`, async t => {
  let offered: string[] = [], result = '', runtime = '';
  const { dir, said, start } = await treeFixture(t, {
    options: { runtime: 'box' },
    settings: search ? { defaultTools: ['+grep', '+find', '+ls'] } : {},
    answer: ({ role, text, context }) => {
      const systems = context.messages.flatMap(message => message.role === 'system' ? [message] : []);
      offered = systems.flatMap(message => (message.toolsAdded ?? []).map(({ name }) => name));
      runtime = systems.map(message => message.sections?.runtime ?? '').join('');
      if (text === 'go') return call('bash', { command: 'echo on the host' });
      if (role === 'toolResult') result = text;
      return 'done';
    },
  });
  const bin = join(dir, 'bin'), ko = join(bin, 'ko'), info = JSON.stringify({ name: 'box', koa: 'host', paths: [], cwd: '/work', source: { type: 'config' }, state: {} });
  await mkdir(bin);
  await writeFile(ko, `#!/bin/sh\ncase "$*" in *runtimes/box*) ${known ? `echo '${info}'` : `echo '{"kind":"not_found","message":"no runtime box"}'; exit 1`};; *) echo 'box is broken' >&2; exit 1;; esac\n`);
  await chmod(ko, 0o755);
  const { tree } = await start(undefined, { PATH: `${bin}:${process.env.PATH ?? ''}` }), idle = settled(open(tree.root));
  await open(tree.root).submit(prompt('go'));
  await idle;
  if (known) {
    const names = ['async_bash', 'bash', 'edit', 'read', 'write', ...(search ? ['find', 'grep', 'ls'] : [])].sort(), routed = ['async_bash', 'bash', 'edit', 'find', 'grep', 'ls', 'read', 'write'];
    assert.deepEqual(offered.filter(name => routed.includes(name)).sort(), names);
    assert.deepEqual(/The tools (.*) and the user's/.exec(runtime)?.[1]?.split(', ').sort(), names);
    assert.match(runtime, /run in runtime box, at \/work\. Every other tool \([^)]*post_message[^)]*spawn_agent[^)]*\) runs on the host/);
  }
  else assert.ok(said.includes('no runtime box'), said.join('\n'));
  assert.ok(!said.some(line => /^runtime box: runtime box:/.test(line)), said.join('\n'));
  assert.ok(result && !result.includes('on the host'), result);
});

for (const end of ['quit', 'lost'] as const) test(`a ${end} during the close of a reload ${end === 'quit' ? 'ends' : 'leaves'} the jobs of all agents`, async t => {
  const { start } = await treeFixture(t, { answer: ({ role, text }) => {
    if (text === 'go') return call('spawn_agent', { topic: 'Work', name: 'kid', task: 'do the work' });
    if (text.includes('do the work') || text === 'serve') return call('async_bash', { ...(text === 'serve' ? { topic: 'Work' } : {}), name: 'server', command: 'exec /bin/sleep 30', service: true });
    return role === 'toolResult' ? 'waiting' : 'done';
  } });
  let { tree } = await start();
  const jobs = () => tree.all().flatMap(agent => [...agent.host.jobs.jobs.values()]);
  await open(tree.root).submit(prompt('go'));
  await open(tree.root).submit(prompt('serve'));
  await eventually(() => jobs().length === 2, 'both jobs');
  await Promise.all([tree.close('reload'), tree.close(end)]);
  ({ tree } = await start());
  if (end === 'quit') await eventually(() => jobs().every(job => job.end), 'the end of both jobs');
  assert.deepEqual(jobs().map(job => job.end), Array(2).fill(end === 'quit' ? { type: 'signal', signal: 'SIGTERM' } : undefined));
});

test('a long report reaches the parent cut, and read_report gives all of it', async t => {
  const long = `${'é'.repeat(4000)} the last words`;
  let notice = '', read = '';
  const { start } = await treeFixture(t, { answer: ({ role, text }) => {
    if (text === 'go') return call('spawn_agent', { topic: 'Work', name: 'kid', task: 'do the work' });
    if (text.includes('do the work')) return long;
    if (role === 'user' && text.includes('notice from kid')) { notice = text; return call('read_report', { agent: 'kid' }); }
    if (role === 'toolResult' && text.includes('the last words')) read = text;
    return 'waiting';
  } });
  const { tree } = await start();
  await open(tree.root).submit(prompt('go'));
  await eventually(() => read, 'the whole report');
  const size = Buffer.byteLength(notice.slice(notice.indexOf('\n') + 1));   // without the header
  assert.ok(size > 3900 && size <= 4000, String(size));
  assert.match(notice, /é\n\nfull report: read_report\("kid"\)/);
  assert.ok(!notice.includes('the last words') && !notice.includes('\ufffd'));
  assert.ok(read.includes(long));
  assert.deepEqual(await reports(tree.root), [long]);
});

test('resume_from refuses a session that is live here or open in another koa, and continues it later', async t => {
  let id = '', result = '';
  const { start } = await treeFixture(t, { answer: ({ role, text }) => {
    if (text === 'go') return call('spawn_agent', { topic: 'Work', name: 'kid', task: 'do the work' });
    if (text.includes('do the work')) return 'the result';
    if (text.includes('do more')) return 'more results';
    if (text.startsWith('again')) return call('spawn_agent', { topic: 'Work', name: text === 'again as twin' ? 'twin' : 'kid', resume_from: id, task: 'do more' });
    if (role === 'toolResult') result = text;
    return 'waiting';
  } });
  const { tree } = await start();
  const ask = async (text: string): Promise<string> => { const idle = settled(open(tree.root)); await open(tree.root).submit(prompt(text)); await idle; return result; };
  await open(tree.root).submit(prompt('go'));
  await eventually(async () => (await reports(tree.root)).length, 'the report');
  await eventually(() => !open(tree.root).working, 'the end of the turn');
  const kid = kidOf(tree);
  ({ id } = kid);
  assert.match(await ask('again as twin'), new RegExp(`session ${id} is live in this process or in a pane`));

  await tree.stop(kid, 'stopped');
  const other = spawn(process.execPath, ['--experimental-import-text', '--input-type=module', '-e', "const { openStore } = await import('./koa-store.ts'); const store = await openStore(process.argv[1]); process.stdin.on('end', () => process.exit()).resume(); console.log(store.type ?? 'open');", String(kid.file)], { cwd: import.meta.dirname, stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => other.stdin.end());
  const [said] = await once(other.stdout, 'data');
  assert.equal(String(said).trim(), 'open');
  assert.match(await ask('again'), /This session is open in another koa\./);
  assert.deepEqual([children(tree).length, await reports(tree.root)], [0, ['the result']]);
  const gone = once(other, 'exit');
  other.stdin.end();
  await gone;

  await open(tree.root).submit(prompt('again later'));
  await eventually(async () => (await reports(tree.root)).length === 2, 'the second report');
  assert.deepEqual([await reports(tree.root), kidOf(tree).id], [['the result', 'more results'], id]);
});

test('a reload does not wait for the bash of a subagent, which runs once and gives its result after it', async t => {
  let command = '';
  const { dir, start } = await treeFixture(t, { answer: ({ role, text }) => {
    if (text === 'go') return call('spawn_agent', { topic: 'Work', name: 'kid', task: 'do the work' });
    if (text.includes('do the work')) return call('bash', { command });
    if (text.includes('built')) return 'the result';
    return role === 'toolResult' ? 'waiting' : 'done';
  } });
  const gate = join(dir, 'gate'), runs = join(dir, 'runs');
  command = `echo run >> '${runs}'; cat '${gate}'`;
  execFileSync('mkfifo', [gate]);
  let { tree } = await start();
  await open(tree.root).submit(prompt('go'));
  await eventually(() => readFile(runs, 'utf8').catch(() => ''), 'the bash');
  const drain = tree.drain();
  await drain.safe;
  assert.deepEqual(drain.holds(), []);
  await tree.close('reload');
  ({ tree } = await start(undefined, reload));
  assert.deepEqual([owes(tree.root, kidOf(tree)), await reports(tree.root)], [true, []]);
  await writeFile(gate, 'built\n');
  await eventually(() => owes(tree.root, kidOf(tree)) === false, 'the report');
  assert.deepEqual([await reports(tree.root), await readFile(runs, 'utf8'), await tasks(kidOf(tree))], [['the result'], 'run\n', 1]);
});

for (const reloads of [false, true]) test(`a question that gets no post is reminded of once, after the input that waited at its end${reloads ? ', also across a reload' : ''}`, async t => {
  const asked = Promise.withResolvers<void>(), first = Promise.withResolvers<string>(), told = Promise.withResolvers<void>();
  let second = Promise.withResolvers<string>();
  const { start } = await treeFixture(t, { answer: ({ text }) => {
    if (text.includes('the question')) { asked.resolve(); return first.promise; }
    if (text.includes('for your information')) { told.resolve(); return second.promise; }
    return 'done';
  } });
  let { tree } = await start();
  const reminders = async () => (await entriesOf(tree.root)).filter(entry => entry.type === 'custom_message' && entry.customType === 'koa.post-reminder').length;
  await open(tree.root).submit({ ...prompt('the question'), topic: await tree.root.view.workTopic('Alpha') });
  await asked.promise;
  await tree.root.extension?.receive({ kind: 'system', text: 'for your information' }, 'information');
  first.resolve('plain text');
  await told.promise;
  assert.equal(await reminders(), 0);
  if (reloads) {
    await tree.close('reload');
    second = Promise.withResolvers<string>();
    ({ tree } = await start(undefined, reload));
  }
  second.resolve('more plain text');
  await eventually(reminders, 'the reminder');
  await eventually(() => !open(tree.root).working && !open(tree.root).queued.length, 'the end');
  assert.equal(await reminders(), 1);
});

test('an import names what it left out in one notice', async t => {
  const { dir, start } = await treeFixture(t, { answer: () => 'done', kit: { importSession: async ({ target, id }) => {
    const store = await openStore(target, { id, cwd: '/tmp' });
    assert.ok(!('type' in store));
    await store.storage.close(BACKGROUND_CONTEXT);
    return { entries: 0, left: ['missing parent: 1', 'broken line: 2', 'note: 1', 'x: y: 3'] };
  } } });
  await writeFile(join(dir, 'old.jsonl'), `${JSON.stringify({ type: 'session', version: 3, id: 'old', cwd: dir })}\n`);
  const { notices } = await start({ type: 'import', file: 'old.jsonl' });
  assert.deepEqual(notices, ['Some parts of the file were not imported: the history before a gap in the file, 2 lines that are not valid JSON, 1 entry of the type note, 3 entries of the type x: y.']);
});

// Each request after a long answer is above the limit, and no summary comes.
const lostCompactions = async (t: TestContext, reply: Answer) => {
  const texts: string[] = [], fixture = await treeFixture(t, { settings: { compaction: { enabled: true, reserveTokens: 127_900, keepRecentTokens: 1 }, retry: { enabled: false } }, answer: request => {
    if (request.text.includes('<conversation>')) return fauxAssistantMessage([], { stopReason: 'error', errorMessage: 'no summary' });
    texts.push(`${request.role}:${request.text}`);
    return request.text === 'go' ? call('spawn_agent', { topic: 'Work', name: 'kid', task: 'do the work' }) : reply(request);
  } });
  return { ...fixture, texts };
};
const long = 'word '.repeat(400);
const more = (tree: Tree) => kidOf(tree).extension?.receive({ kind: 'message', text: 'more work', relation: 'parent', agent: { name: tree.root.name, session: tree.root.id } }, 'more');
const noticesOf = async (agent: Agent, part: string): Promise<number> => (await entriesOf(agent)).filter(entry => entry.type === 'custom_message' && JSON.stringify(entry.content).includes(part)).length;
const LOST = 'The session was not compacted: ';

for (const end of ['answers', 'fails', 'answers after an exit'] as const) test(`a subagent that lost its compaction ${end}: ${end === 'fails' ? 'one error notice' : 'one report and no error notice'}`, async t => {
  const f = await lostCompactions(t, ({ text }) => text.includes('do the work') ? `first ${long}`
    : text.includes('more work') ? end === 'fails' ? fauxAssistantMessage([], { stopReason: 'error', errorMessage: 'no answer' }) : 'second answer' : 'ok');
  const { openSession } = f.kit, held = Promise.withResolvers<void>();
  let lost = false;
  // The exit comes at the commit that starts the next run.
  if (end === 'answers after an exit') f.kit.openSession = async plan => {
    const session = await openSession(plan), { harness } = session, commit = harness.commit.bind(harness);
    if (!plan.root) harness.commit = async (...args) => {
      const live = await harness.snapshot(LiveDoc, (await conversationOf(session)).id, BACKGROUND_CONTEXT);
      if (live?.runFailure && live.compactionFailure && !live.run) { lost = true; await held.promise; throw Error('koa ends here'); }
      return commit(...args);
    };
    return session;
  };
  let { tree } = await f.start({ type: 'new' });
  await open(tree.root).submit(prompt('go'));
  await eventually(() => noticesOf(tree.root, 'first word'), 'the first report');
  await more(tree);
  if (end === 'answers after an exit') {
    await eventually(() => lost, 'the failure');
    const { file = '' } = tree.root;
    f.kit.openSession = openSession;
    const closed = tree.close('lost');
    held.resolve();
    await closed;
    ({ tree } = await f.start({ type: 'session', file }));
  }
  await eventually(() => noticesOf(tree.root, end === 'fails' ? 'no answer' : 'second answer'), 'the end of the work');
  await eventually(() => !open(tree.root).working && !open(tree.root).queued.length, 'the answer of the parent');
  assert.ok(f.said.some(line => line.startsWith(LOST)), 'the compaction failed');
  assert.deepEqual([await noticesOf(tree.root, 'stopped on an error'), await noticesOf(tree.root, 'second answer')], end === 'fails' ? [1, 0] : [0, 1]);
});

for (const end of ['goes on', 'is aborted'] as const) test(`a question whose next run lost its compaction and ${end} is reminded of ${end === 'goes on' ? 'once' : 'never'}`, async t => {
  const asked = Promise.withResolvers<void>(), first = Promise.withResolvers<string>(), REMINDER = 'You ended your turn without post_message';
  const f = await lostCompactions(t, ({ text }) => { if (text.includes('the question')) { asked.resolve(); return first.promise; } return 'plain text'; }), { openSession } = f.kit;
  let aborted: Promise<void> | undefined;
  // The abort comes at the commit that starts the next run.
  if (end === 'is aborted') f.kit.openSession = async plan => {
    const session = await openSession(plan), { harness } = session, commit = harness.commit.bind(harness);
    harness.commit = async (...args) => {
      const live = aborted ? undefined : await harness.snapshot(LiveDoc, (await conversationOf(session)).id, BACKGROUND_CONTEXT);
      if (live?.runFailure && live.compactionFailure && !live.run) aborted ??= session.abort();
      return commit(...args);
    };
    return session;
  };
  const { tree } = await f.start({ type: 'new' }), idle = () => !open(tree.root).working && !open(tree.root).queued.length;
  await open(tree.root).submit({ ...prompt('the question'), topic: await tree.root.view.workTopic('Alpha') });
  await asked.promise;
  await tree.root.extension?.receive({ kind: 'system', text: 'for your information' }, 'information');
  first.resolve(long);
  if (end === 'is aborted') {
    await eventually(() => aborted !== undefined, 'the abort');
    await aborted;
    await eventually(idle, 'the end of the abort');
    await tree.root.extension?.receive({ kind: 'system', text: 'one more' }, 'more');
    await eventually(() => f.texts.some(text => text.includes('one more')), 'the next run');
  } else {
    await eventually(() => f.said.some(line => line.startsWith(LOST)), 'the failed compaction');
    await eventually(() => noticesOf(tree.root, REMINDER), 'the reminder');
  }
  await eventually(idle, 'the end');
  assert.equal(await noticesOf(tree.root, REMINDER), end === 'goes on' ? 1 : 0);
});

test('a subagent that the user stopped does not come back when koa ends before its close', async t => {
  const hang = Promise.withResolvers<void>();
  t.after(() => hang.resolve());
  const { start, kit } = await treeFixture(t, { answer: ({ text }) => text === 'go' ? call('spawn_agent', { topic: 'Work', name: 'kid', task: 'do the work' })
    : text.includes('do the work') ? call('spawn_agent', { name: 'below', task: 'wait' }) : 'waiting' });
  closing(kit, ({ parent }, reason) => parent && reason === 'stop' ? hang.promise : Promise.resolve());
  const { tree } = await start(), { root } = tree, { file = '' } = root;
  await open(root).submit(prompt('go'));
  await eventually(() => children(tree).length === 2 && !children(tree).some(agent => open(agent).working) && !open(root).working, 'both subagents');
  const kid = kidOf(tree), stopped = tree.stop(kid, 'stopped');
  const row = async () => (await open(root).harness.snapshot(Agents, (await conversationOf(open(root))).id, BACKGROUND_CONTEXT))?.children[kid.id];
  await eventually(async () => (await row())?.ended === 'stopped', 'the stored end', 2000);
  await tree.close('reload');
  hang.resolve();
  await stopped;
  const { tree: next } = await start({ type: 'session', file }, reload);
  assert.deepEqual([children(next).length, await noticesOf(next.root, 'continue their work')], [0, 0]);
});
