import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { scheduler } from 'node:timers/promises';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createFauxCore, fauxAssistantMessage, type AssistantMessage, type Context } from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { agentFixture, failing, hold, pollUntil, text, type AgentFixture } from './koa-agent-fixture.ts';
import { Agents } from './koa-agent.ts';
import { conversationOf } from './koa-store.ts';
import type { Agent } from './koa-agents.ts';
import { call, open } from './koa-tree-fixture.ts';
import { contentText } from './text.ts';

const NO_KEY = /No API key found for faux/;

// A tree whose provider has no key while `gone` is true.
async function keyed(t: TestContext) {
  const s = await agentFixture(t), key = { gone: false }, { models } = open(s.root), { hasConfiguredAuth, checkAuth } = models;
  models.hasConfiguredAuth = (...args) => !key.gone && hasConfiguredAuth.apply(models, args);
  models.checkAuth = async (...args) => key.gone ? undefined : checkAuth.apply(models, args);
  let calls = 0;
  return {
    s, key,
    // The root asks for the tool, and then the key is gone.
    async runWithout(name: string, params: Parameters<typeof call>[1]) {
      const id = `without-${++calls}`;
      s.on(id, () => { key.gone = true; return call(name, params, id); });
      await s.say(s.root, id);
      const found = () => s.entries(s.root).then(entries => entries.flatMap(entry => entry.type === 'message' && entry.message.role === 'toolResult' && entry.message.toolCallId === id ? [text(entry.message)] : [])[0]);
      await pollUntil(async () => await found() !== undefined, 8000, `the result of ${name}`);
      await s.idle(s.root);
      key.gone = false;
      return String(await found());
    },
    async row(id: string) {
      const session = open(s.root), child = (await session.harness.snapshot(Agents, (await conversationOf(session)).id, BACKGROUND_CONTEXT))?.children[id];
      return child && { owes: child.owes, ended: child.ended };
    },
  };
}
const users = async (s: AgentFixture, agent: Agent, wanted: string) => (await s.entries(agent)).filter(entry => entry.type === 'message' && entry.message.role === 'user' && contentText(entry.message.content).includes(wanted)).length;
const reports = async (s: AgentFixture) => (await s.data(s.root, 'koa.report')).map(({ text }) => text);

for (const fork of [false, true]) test(`a ${fork ? 'forked' : 'fresh'} spawn without a key is refused with the reason, leaves no child and no file, and its name is free`, async t => {
  const { s, runWithout } = await keyed(t), params = { topic: 'work', name: 'kid', task: 'the task', fork };
  assert.match(await runWithout('spawn_agent', params), new RegExp(`^could not spawn agent: ${NO_KEY.source}`));
  assert.deepEqual([s.root.children, s.root.host.jobs.liveWork(), (await s.root.extension?.scope(0, true))?.rows.filter(row => row.relationship === 'own')], [[], false, []]);
  assert.deepEqual((await readdir(join(s.agentDir, 'koa-durable', 'agents'), { recursive: true })).filter(name => name.includes('.sqlite')), []);
  s.on('the task', 'done');
  assert.match(text(await s.run(s.root, 'spawn_agent', params)), /^spawned kid/);
  await pollUntil(async () => (await reports(s)).length === 1, 5000, 'the report');
});

for (const tool of ['spawn_agent', 'message_agent'] as const) test(`an ended subagent that ${tool} cannot resume without a key stays as it was`, async t => {
  const { s, row, runWithout } = await keyed(t), kid = await s.spawn('kid', 'the task', 'done');
  await pollUntil(async () => (await reports(s)).length === 1, 5000, 'the report');
  await s.run(s.root, 'stop_agent', { agent: 'kid' });
  const before = await row(kid.id), params: Parameters<typeof call>[1] = tool === 'spawn_agent' ? { name: 'kid', resume_from: kid.id, task: 'one more' } : { to: 'kid', message: 'one more' };
  assert.match(await runWithout(tool, params), new RegExp(`^could not ${tool === 'spawn_agent' ? 'spawn agent' : 'message kid'}: ${NO_KEY.source}`));
  assert.deepEqual([before, await row(kid.id), s.root.children], [{ owes: false, ended: 'stopped' }, before, []]);
  s.on('one more', 'more');
  assert.match(text(await s.run(s.root, tool, params)), /^(?:spawned|restarted) kid/);
  await pollUntil(async () => (await reports(s)).length === 2, 5000, 'the second report');
  assert.deepEqual([await reports(s), await users(s, s.agent('kid'), 'one more')], [['done', 'more'], 1]);
});

test('a failed subagent that opens again but gets no task without a key owes no report', async t => {
  const { s, row, runWithout } = await keyed(t), kid = await s.spawn('kid', 'the task', 'done'), { openStore } = s.kit;
  await pollUntil(async () => (await reports(s)).length === 1, 5000, 'the report');
  s.kit.openStore = async (file, create) => { if (file === kid.file) throw Error('the disk is away'); return openStore(file, create); };
  await s.tree.retry(kid);
  await pollUntil(() => kid.view.life.type === 'failed');
  s.kit.openStore = openStore;
  await s.idle(s.root);
  assert.match(await runWithout('spawn_agent', { name: 'kid', resume_from: kid.id, task: 'one more' }), NO_KEY);
  assert.deepEqual([await row(kid.id), kid.view.life.type], [{ owes: false, ended: undefined }, 'ready']);
  s.on('one more', 'more');
  await s.run(s.root, 'message_agent', { to: 'kid', message: 'one more' });
  await pollUntil(async () => (await reports(s)).length === 2, 5000, 'the second report');
  assert.deepEqual(await row(kid.id), { owes: false, ended: undefined });
});

test('without a key, a message of an agent is kept and its run tells the error, and a prompt of ko is refused with its text in the view', async t => {
  const { s, key, runWithout } = await keyed(t), kid = await s.spawn('kid', 'the task', 'done'), lines: string[] = [], { hooks } = s.root.view, { notify } = hooks;
  await pollUntil(async () => (await reports(s)).length === 1, 5000, 'the report');
  hooks.notify = (message, level) => { lines.push(message); notify(message, level); };
  assert.match(await runWithout('message_agent', { to: 'kid', message: 'between agents' }), /^delivered to kid/);
  assert.equal((await s.custom(kid, 'ko-message')).filter(({ text }) => text.includes('between agents')).length, 1);
  s.tree.openInbox();
  await s.idle(s.root);
  key.gone = true;
  s.fx.feed({ id: 'prompt-refused', kind: 'user', record: '', text: 'typed in a shell', from: { type: 'user' } });
  s.fx.feed({ id: 'from-a-pane', kind: 'message', text: 'from another pane', from: { type: 'pane', pane: 'pane_2', session: 'boss-session', name: 'boss' }, relation: 'sibling' });
  await pollUntil(() => s.fx.acks().length === 2);
  assert.deepEqual(s.fx.acks(), [{ type: 'refuse', id: 'prompt-refused' }, { type: 'ack', id: 'from-a-pane' }]);
  const [line = ''] = lines.filter(line => line.startsWith('koa did not take this prompt: '));
  assert.match(line, NO_KEY);
  assert.match(line, /\ntyped in a shell$/);
  assert.deepEqual([await users(s, s.root, 'typed in a shell'), (await s.custom(s.root, 'ko-message')).filter(({ text }) => text.includes('from another pane')).length], [0, 1]);
});

test('a report to a parent without a model is stored, shown and paid once', async t => {
  const { s, row } = await keyed(t), work = hold('the result'), kid = await s.spawn('kid', 'the task', work.step);
  await work.entered;
  await s.idle(s.root);
  const { models } = open(s.root), { getModel } = models;
  models.getModel = () => undefined;
  work.open();
  await pollUntil(async () => (await reports(s)).length === 1, 5000, 'the report');
  await s.idle(s.root);
  const stored = async () => (await s.custom(s.root, 'ko-notice')).filter(({ text }) => text.includes('the result')).length;
  const shown = () => s.root.view.feed.items().filter(({ kind, peer }) => kind === 'agent' && peer?.name === 'kid').length;
  assert.deepEqual([await stored(), shown(), await row(kid.id)], [1, 1, { owes: false, ended: undefined }]);
  models.getModel = getModel;
  await s.reopen();
  await s.idle(s.agent('kid'));
  await scheduler.wait(300);
  assert.deepEqual([await stored(), await reports(s), await row(kid.id)], [1, ['the result'], { owes: false, ended: undefined }]);
});

// The first koa is gone before its spawn has a result, and the next one has no key yet.
async function replayed(t: TestContext) {
  const { s, key } = await keyed(t), entered = Promise.withResolvers<void>(), { openStore } = s.kit;
  s.kit.openStore = async (file, create) => { if (create && file.includes('/agents/')) { entered.resolve(); return new Promise(() => {}); } return openStore(file, create); };
  s.on('go', call('spawn_agent', { topic: 'work', name: 'kid', task: 'the task' }));
  s.on('the task', 'done');
  await s.say(s.root, 'go');
  await entered.promise;
  await s.tree.close('lost');
  key.gone = true;
  let tries = 0;
  s.kit.openStore = async (file, create) => { if (file.includes('/agents/')) tries++; return openStore(file, create); };
  await s.reopen('lost');
  await pollUntil(() => tries > 1, 5000, 'the second try');
  return { s, key, tries: () => tries };
}
const results = async (s: AgentFixture) => (await s.entries(s.root)).flatMap(entry => entry.type === 'message' && entry.message.role === 'toolResult' ? [text(entry.message)] : []);

for (const cut of [false, true]) test(`a spawn that runs again after a start waits for the key of its model${cut ? ', also over a reload' : ''}`, async t => {
  const { s, key } = await replayed(t);
  if (cut) await s.reopen();
  key.gone = false;
  await pollUntil(async () => (await reports(s)).length === 1, 8000, 'the report');
  assert.deepEqual([s.root.children.length, await users(s, s.agent('kid'), 'the task'), (await results(s)).map(text => text.slice(0, 11))], [1, 1, ['spawned kid']]);
});

for (const how of ['an abort', 'a quit'] as const) test(`${how} ends the wait of a spawn that runs again`, async t => {
  const { s, tries } = await replayed(t), start = Date.now();
  if (how === 'an abort') { await open(s.root).abort(); await s.idle(s.root); } else await s.tree.close('quit');
  assert.ok(Date.now() - start < 2000, `${Date.now() - start} ms`);
  await scheduler.wait(300);
  const last = tries();
  await scheduler.wait(400);
  assert.deepEqual([tries(), s.root.children.length], [last, 0]);
});

test('a failed subagent that still owes its report owes it when a new task is refused', async t => {
  const { s, row, runWithout } = await keyed(t), gate = s.gate('job'), { openStore } = s.kit;
  s.on('job "build"', 'the first result');
  const kid = await s.spawn('kid', 'the task', call('async_bash', { name: 'build', command: gate.wait }), 'waiting');
  await s.idle(kid);
  s.kit.openStore = async (file, create) => { if (file === kid.file) throw Error('the disk is away'); return openStore(file, create); };
  await s.tree.retry(kid);
  await pollUntil(() => kid.view.life.type === 'failed');
  s.kit.openStore = openStore;
  await s.idle(s.root);
  assert.match(await runWithout('spawn_agent', { name: 'kid', resume_from: kid.id, task: 'one more' }), NO_KEY);
  assert.deepEqual([await row(kid.id), await reports(s)], [{ owes: true, ended: undefined }, []]);
  await gate.open();
  await pollUntil(async () => (await reports(s)).length === 1, 5000, 'the report');
  assert.deepEqual([await reports(s), await row(kid.id)], [['the first result'], { owes: false, ended: undefined }]);
});

// Another directory with its own models. Its plugin adds the provider `late` when a session starts, and can send a prompt then.
async function lateFixture(t: TestContext) {
  const { s, key, row } = await keyed(t), late = createFauxCore({}), { loadPlugins } = s.kit, cwd = join(s.dir, 'other'), asked: string[] = [];
  const own = await ModelRuntime.create({ authPath: join(s.dir, 'late-auth.json'), modelsPath: null, refreshOnCreate: false }), plugin = { registers: true, prompts: false, shared: false, answer: async (_context: Context): Promise<AssistantMessage> => fauxAssistantMessage('done by late') };
  await mkdir(cwd);
  late.setResponses(Array.from({ length: 8 }, () => (context: Context) => { asked.push('late'); return plugin.answer(context); }));
  const register = (models: ModelRuntime) => { models.registerProvider('late', { api: late.api, baseUrl: 'http://127.0.0.1:1', apiKey: 'late', streamSimple: late.streamSimple, models: late.models.map(({ id, name, reasoning, input, cost, contextWindow, maxTokens }) => ({ id, name, reasoning, input, cost, contextWindow, maxTokens })) }); };
  s.kit.loadPlugins = async plan => {
    const loaded = await loadPlugins(plan), models = plugin.shared ? loaded.models : own;
    return plan.cwd !== cwd ? loaded : { ...loaded, models, bind: given => ({ ...loaded.bind(given), models, start: async () => {
      await scheduler.wait(50);
      if (plugin.registers) register(own);
      if (plugin.prompts) await given.session().submit({ type: 'user', id: 'from-plugin', mode: 'prompt', text: 'from the plugin', images: [] });
    } }) };
  };
  register(open(s.root).models);
  return { s, key, row, cwd, own, plugin, asked, model: `late/${late.models[0].id}` };
}

test('a fresh and a resumed spawn take a model that a plugin registers at session_start', async t => {
  const { s, cwd, own, asked, model } = await lateFixture(t);
  assert.match(text(await s.run(s.root, 'spawn_agent', { topic: 'work', name: 'kid', task: 'the task', cwd, model })), /^spawned kid/);
  await pollUntil(async () => (await reports(s)).length === 1, 5000, 'the report');
  const { id } = s.agent('kid');
  await s.run(s.root, 'stop_agent', { agent: 'kid' });
  own.unregisterProvider('late');
  assert.match(text(await s.run(s.root, 'message_agent', { to: id, message: 'one more' })), /^restarted kid/);
  await pollUntil(async () => (await reports(s)).length === 2, 5000, 'the second report');
  assert.deepEqual([asked.length, open(s.agent('kid')).model?.provider, await reports(s)], [2, 'late', ['done by late', 'done by late']]);
});

test('a task that comes behind a prompt of a starting plugin, without a model, is refused with the reason, and the ended subagent stays as it was', async t => {
  const { s, row, cwd, own, plugin, model } = await lateFixture(t);
  assert.match(text(await s.run(s.root, 'spawn_agent', { topic: 'work', name: 'kid', task: 'the task', cwd, model })), /^spawned kid/);
  await pollUntil(async () => (await reports(s)).length === 1, 5000, 'the report');
  const { id } = s.agent('kid');
  await s.run(s.root, 'stop_agent', { agent: 'kid' });
  const before = await row(id);
  own.unregisterProvider('late');
  Object.assign(plugin, { registers: false, prompts: true });
  assert.match(text(await s.run(s.root, 'message_agent', { to: id, message: 'one more' })), new RegExp(`^could not message .*: Model ${model} is not available`));
  assert.deepEqual([before, await row(id), s.root.children], [{ owes: false, ended: 'stopped' }, before, []]);
});

test('a spawn that runs again keeps the file and the work of its child while its model does not come', async t => {
  const { s, cwd, own, plugin, model } = await lateFixture(t), ran = join(s.dir, 'ran'), entered = Promise.withResolvers<void>(), { harness } = open(s.root), commit = harness.commit.bind(harness);
  let gone = false;
  plugin.answer = ({ messages }) => !messages.some(({ role }) => role === 'toolResult') ? Promise.resolve(call('bash', { command: `echo ran >> ${ran}` }))
    : gone ? Promise.resolve(fauxAssistantMessage('done by late')) : new Promise(() => {});
  // The row of the child does not come into the document of the parent.
  harness.commit = (change, context, options) => { if (!s.root.children[0]?.session) return commit(change, context, options); entered.resolve(); return new Promise(() => {}); };
  s.on('go', call('spawn_agent', { topic: 'work', name: 'kid', task: 'the task', cwd, model }));
  await s.say(s.root, 'go');
  await entered.promise;
  open(s.agent('kid')).resume();
  await pollUntil(async () => (await s.entries(s.agent('kid'))).some(entry => entry.type === 'message' && entry.message.role === 'toolResult'), 5000, 'the command');
  await s.tree.close('lost');
  gone = true;
  own.unregisterProvider('late');
  plugin.registers = false;
  await s.reopen('lost');
  await scheduler.wait(700);
  assert.deepEqual(await reports(s), []);
  plugin.registers = true;
  await pollUntil(async () => (await reports(s)).length === 1, 8000, 'the report');
  await s.idle(s.root);
  assert.deepEqual([await readFile(ran, 'utf8'), await users(s, s.agent('kid'), 'the task'), await reports(s), s.root.children.length], ['ran\n', 1, ['done by late'], 1]);
});

test('a fresh spawn whose starting plugin sends a prompt without a key is refused, with no child and no file', async t => {
  const { s, key, cwd, plugin } = await lateFixture(t);
  Object.assign(plugin, { shared: true, prompts: true });
  s.on('go', () => { key.gone = true; return call('spawn_agent', { topic: 'work', name: 'kid', task: 'the task', cwd }); });
  await s.say(s.root, 'go');
  await pollUntil(async () => (await results(s)).length === 1, 8000, 'the result');
  assert.match((await results(s))[0] ?? '', new RegExp(`^could not spawn agent: ${NO_KEY.source}`));
  assert.deepEqual([s.root.children, (await readdir(join(s.agentDir, 'koa-durable', 'agents'), { recursive: true })).filter(name => name.includes('.sqlite'))], [[], []]);
});

test('a parent reads the same reason of a failed run as the user', async t => {
  const s = await agentFixture(t, { settings: { compaction: { keepRecentTokens: 1 }, retry: { enabled: false } } }), work = hold(call('list_agents', {}));
  const notices = async () => (await s.custom(s.root, 'ko-notice')).map(({ text }) => text.split('\n')[1]);
  const kid = await s.spawn('kid', 'the task', work.step), { models } = open(kid), { getModel } = models, { model } = open(kid);
  await work.entered;
  models.getModel = () => undefined;
  work.open();
  await pollUntil(async () => (await notices()).length === 1, 5000, 'the notice');
  models.getModel = getModel;
  assert.deepEqual(await notices(), [`subagent stopped on an error: Model ${model?.provider}/${model?.id} is not available`]);
  s.on('too long', failing('prompt is too long'));
  s.on('<conversation>', failing('bad request'));
  await s.idle(s.root);
  await s.say(kid, 'too long');
  await pollUntil(async () => (await notices()).length === 2, 5000, 'the notice of the compaction');
  assert.match(String((await notices())[1]), /^subagent stopped on an error: Context overflow recovery failed: .*bad request/);
});
