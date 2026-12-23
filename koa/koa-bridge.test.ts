import { after, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createAssistantMessageEventStream, fauxAssistantMessage, fauxProvider, type AssistantMessage, type AssistantMessageEventStream, type Context, type SimpleStreamOptions } from '@earendil-works/pi-ai';
import type { Agent } from './koa-agents.ts';
import { createRuns, loadBridge, type StreamSimple } from './koa-bridge.ts';
import { loadPlugins } from './koa-plugins.ts';
import { loadSdk } from './koa-sdk.ts';
import { call, children, entriesOf, eventually, open, prompt, treeFixture } from './koa-tree-fixture.ts';
import { contentText } from './text.ts';

process.env.PI_OFFLINE = '1';

function setup() {
  const runs = createRuns(), calls: { options: SimpleStreamOptions | undefined; stream: AssistantMessageEventStream }[] = [];
  const wrapped = runs.wrap((_model, _context, options) => {
    const stream = createAssistantMessageEventStream();
    calls.push({ options, stream });
    return stream;
  });
  const request = (sessionId: string | undefined, options: SimpleStreamOptions = {}) => {
    const phase = new AbortController();
    wrapped(fauxProvider().getModel(), JSON.parse('{"messages":[]}'), { ...options, ...(sessionId ? { sessionId } : {}), signal: phase.signal });
    const { options: seen, stream } = calls.at(-1) ?? assert.fail();
    return {
      phase, signal: seen?.signal,
      async finish() { stream.end(fauxAssistantMessage('done')); await stream.result(); await Promise.resolve(); },
    };
  };
  return { runs, request };
}

test('one signal lives over the rounds of a run and ends with the run', async () => {
  const { runs, request } = setup();
  const first = request('a');
  await first.finish();
  first.phase.abort();
  const second = request('a');
  assert.equal(second.signal, first.signal);
  assert.equal(second.signal?.aborted, false);
  runs.end('a');
  assert.equal(second.signal?.aborted, true);
  assert.equal(request('a').signal?.aborted, false);
});

test('an abort of a live stream passes, and the next request has a new signal', () => {
  const { request } = setup();
  const first = request('a'), other = request('b');
  first.phase.abort('stop');
  assert.equal(first.signal?.reason, 'stop');
  assert.equal(other.signal?.aborted, false);
  assert.equal(request('a').signal?.aborted, false);
});

test('a request with no session or no cache keeps its own signal', () => {
  const { request } = setup();
  for (const single of [request(undefined), request('a', { cacheRetention: 'none' })]) assert.equal(single.signal, single.phase.signal);
});

// A package with the shape of pi-claude-bridge: one `ui` for its module, and live streams that end at session_shutdown.
type Asked = { sessionId: string; text: string; role: string; context: Context; signal: AbortSignal | undefined };
const never = new Promise<AssistantMessage>(() => {});
const shared = {
  modules: 0, factories: 0, log: new Array<string>(), signals: new Map<string, AbortSignal | undefined>(), live: new Map<string, () => void>(), say: (_text: string) => {},
  answer: (_asked: Asked): AssistantMessage | Promise<AssistantMessage> => fauxAssistantMessage('done'),
  stream: ((model, context, options) => {
    const out = createAssistantMessageEventStream(), sessionId = options?.sessionId ?? '', last = context.messages.findLast(({ role }) => role !== 'system'), signal = options?.signal;
    const end = (message: AssistantMessage) => {
      if (!shared.live.delete(sessionId)) return;
      const full = { ...message, api: model.api, provider: model.provider, model: model.id };
      if (full.stopReason === 'error' || full.stopReason === 'aborted') out.push({ type: 'error', reason: full.stopReason, error: full }); else if (full.stopReason === 'stop' || full.stopReason === 'toolUse') out.push({ type: 'done', reason: full.stopReason, message: full });
    };
    if (options?.cacheRetention !== 'none') shared.signals.set(sessionId, signal);
    shared.live.set(sessionId, () => end(fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'ended' })));
    signal?.addEventListener('abort', () => end(fauxAssistantMessage('', { stopReason: 'aborted' })), { once: true });
    void Promise.resolve(shared.answer({ sessionId, text: last ? contentText(last.content, '') : '', role: last?.role ?? '', context, signal })).then(end);
    return out;
  }) satisfies StreamSimple,
};
Reflect.set(globalThis, 'koaBridgeTest', shared);
const SOURCE = `import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
const test = (globalThis as any).koaBridgeTest;
let piUI: { notify(text: string, level?: string): void } | undefined;
test.modules++;
test.say = (text: string) => piUI?.notify(text, 'info');
export default (pi: ExtensionAPI): void => {
  test.factories++;
  const log = (what: string, ctx: any): void => { test.log.push(what + ' ' + ctx.sessionManager.getSessionId()); };
  pi.on('session_start', (event, ctx) => { if (ctx.ui && ctx.hasUI !== false) piUI = ctx.ui; log('start:' + event.reason + ':' + (pi.getAllTools?.().some(tool => tool.name === 'bash') ?? false), ctx); });
  pi.on('session_before_compact', (event, ctx) => { log('before:' + event.reason + ':' + event.signal.aborted, ctx); });
  pi.on('session_compact', (event, ctx) => { log('compact:' + event.reason + ':' + event.willRetry, ctx); });
  pi.on('session_before_tree', () => {});
  pi.on('session_tree', () => {});
  pi.on('agent_start', (_event, ctx) => { log('agent', ctx); });
  pi.on('session_shutdown', (event, ctx) => { log('shutdown:' + event.reason, ctx); test.live.get(ctx.sessionManager.getSessionId())?.(); });
  pi.on('tool_call', (event, ctx) => { if (event.toolName === 'bash' && (event.input as any).timeout == null && ctx.model?.provider === 'claude-bridge') (event.input as any).timeout = 120; });
  pi.registerProvider('claude-bridge', { baseUrl: 'claude-bridge', apiKey: 'not-used', api: 'claude-bridge', streamSimple: test.stream, models: [{ id: 'one', name: 'One', reasoning: false, input: ['text'], contextWindow: 100_000, maxTokens: 1000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] });
};
`;
const home = await mkdtemp('/tmp/koa-bridge-');
after(() => rm(home, { recursive: true, force: true }));
async function packed(name: string, source: string) {
  const path = join(home, name, 'node_modules/pi-claude-bridge');
  await mkdir(join(path, 'src'), { recursive: true });
  await writeFile(join(path, 'package.json'), JSON.stringify({ name: 'pi-claude-bridge', version: '9.9.9', type: 'module', pi: { extensions: ['./src/index.ts'] } }));
  await writeFile(join(path, 'src/index.ts'), source);
  return { path, entry: join(path, 'src/index.ts') };
}
const { path: installed } = await packed('one', SOURCE);

// A tree whose agents use the model of the package. "spawn NAME" starts a subagent.
async function bridged(t: TestContext, { answer, settings = {} }: { answer?: typeof shared.answer; settings?: object } = {}) {
  shared.log.length = 0; shared.signals.clear();
  shared.answer = asked => {
    const [, name] = /^spawn (\S+)/.exec(asked.text) ?? [];
    return name && asked.role === 'user' ? call('spawn_agent', { topic: 'Work', name, task: `task of ${name}` }) : answer?.(asked) ?? fauxAssistantMessage('done');
  };
  const f = await treeFixture(t, { answer: () => 'faux', settings: { packages: ['npm:pi-claude-bridge'], koa: { memory: false, topics: { model: 'off' } }, ...settings }, options: { model: 'claude-bridge/one' } });
  await mkdir(join(f.dirs.config, 'npm/node_modules'), { recursive: true });
  await symlink(installed, join(f.dirs.config, 'npm/node_modules/pi-claude-bridge'));
  f.kit.loadPlugins = loadPlugins;
  const say = async (agent: Agent, text: string) => { await open(agent).submit(prompt(text)); await eventually(() => !open(agent).working, text); };
  const last = async (agent: Agent) => (await entriesOf(agent)).flatMap(entry => entry.type === 'message' && entry.message.role === 'assistant' ? [entry.message] : []).at(-1);
  // The model of the package is in use and answers.
  const works = async (agent: Agent, text: string) => {
    assert.equal(open(agent).model?.provider, 'claude-bridge');
    assert.deepEqual(open(agent).models.getAvailableSnapshot().filter(({ provider }) => provider === 'claude-bridge').map(({ id }) => id), ['one']);
    await say(agent, text);
    const message = await last(agent);
    assert.deepEqual([message?.provider, message?.stopReason], ['claude-bridge', 'stop'], text);
  };
  return { ...f, say, last, works, kid: (tree: { root: Agent }, name = 'kid') => tree.root.children.find(agent => agent.name === name) ?? assert.fail(name) };
}
const events = (type: string) => shared.log.filter(line => line.startsWith(type));

// First of the tests with a tree, so the host has no bridge when the root starts.
test('each agent that opens has the bridge of the host, also when only the project of another agent names it', async t => {
  const f = await treeFixture(t, { answer: () => 'unused', settings: { defaultProjectTrust: 'always', koa: { memory: false, topics: { model: 'off' } } } }), sdk = await loadSdk(), models = await sdk.modelRuntime(), faux = fauxProvider({ provider: 'plain' });
  models.registerNativeProvider(faux.provider);
  faux.setResponses(Array.from({ length: 20 }, () => (context: Context) => {
    const last = context.messages.findLast(({ role }) => role !== 'system'), [, name, model, cwd] = /^spawn (\S+) (\S+) (\S+)/.exec(last ? contentText(last.content, '') : '') ?? [];
    return name && last?.role === 'user' ? call('spawn_agent', { topic: 'Work', name, model, cwd, task: `task of ${name}` }) : fauxAssistantMessage('done');
  }));
  shared.log.length = 0; shared.signals.clear();
  shared.answer = () => fauxAssistantMessage('done');
  const named = join(f.dir, 'named'), other = join(f.dir, 'other');
  await mkdir(join(named, '.pi'), { recursive: true });
  await mkdir(other);
  await writeFile(join(named, '.pi/settings.json'), JSON.stringify({ packages: [installed] }));
  f.kit.loadPlugins = loadPlugins;
  const { tree } = await f.start({ type: 'new' }, { }, f.dir, 'plain/faux-1');
  for (const [name, model, cwd] of [['first', 'plain/faux-1', f.dir], ['names', 'plain/faux-1', named], ['cached', 'claude-bridge/one', f.dir], ['away', 'claude-bridge/one', other]]) {
    await open(tree.root).submit(prompt(`spawn ${name} ${model} ${cwd}`));
    await eventually(() => tree.root.children.some(agent => agent.name === name && agent.session && !agent.session.working) && !open(tree.root).working, name);
  }
  assert.deepEqual(['start', 'agent'].map(type => events(type).length), [3, 3]);
  await eventually(() => [...shared.signals.values()].every(signal => signal?.aborted), 'the end of each run');
  assert.equal(shared.signals.size, 2);
});

test('the models stay over a start, a compaction, a new session, a switch, a fork, a subagent and a reload, with one module and one factory call', async t => {
  const f = await bridged(t, { settings: { compaction: { keepRecentTokens: 1 } } }), started = await f.start({ type: 'new' });
  let { tree } = started;
  const { file = '' } = tree.root;
  assert.deepEqual([started.notices, started.continued], [[], []]);
  assert.match(events('start')[0] ?? '', /^start:startup:true .+/);
  await f.works(tree.root, 'first');
  await f.works(tree.root, 'second');
  await open(tree.root).compact();
  await f.works(tree.root, 'after the compaction');
  await f.say(tree.root, 'spawn kid');
  await eventually(() => !open(f.kid(tree)).working, 'the subagent');
  await f.works(f.kid(tree), 'more');
  await tree.newSession();
  await f.works(tree.root, 'in the new session');
  await tree.switchSession(file);
  await f.works(tree.root, 'after the switch');
  await tree.close('reload');
  ({ tree } = await f.start({ type: 'session', file }, { KOA_RELOAD: 'reload' }));
  await f.works(tree.root, 'after the reload');
  await tree.close('quit');
  ({ tree } = await f.start({ type: 'fork', file }));
  await f.works(tree.root, 'in the fork');
  assert.deepEqual([shared.modules, shared.factories, f.errors], [1, 1, []]);
  assert.deepEqual(f.said.filter(line => line.includes('does not support')), []);
});

test('the bridge hears of a compaction before the next request, once and for its own session', async t => {
  const f = await bridged(t, { settings: { compaction: { keepRecentTokens: 1 } } }), { tree } = await f.start({ type: 'new' });
  await f.say(tree.root, 'spawn kid');
  await eventually(() => !open(f.kid(tree)).working, 'the subagent');
  await f.say(f.kid(tree), 'more');
  shared.log.length = 0;
  await open(f.kid(tree)).compact();
  await f.say(tree.root, 'the root');
  assert.deepEqual(shared.log.map(line => line.split(' ')[0]), ['before:manual:false', 'agent'], 'the root hears of no compaction');
  const id = shared.log[0]?.split(' ')[1];
  await f.say(f.kid(tree), 'after');
  await f.say(f.kid(tree), 'again');
  // The report of the subagent starts turns of the root between them.
  assert.deepEqual(shared.log.slice(2).filter(line => line.endsWith(` ${id}`)), [`compact:manual:false ${id}`, `agent ${id}`, `agent ${id}`]);
});

test('the bridge hears of a compaction when a second one fails before the next request', async t => {
  let fails = false;
  const f = await bridged(t, { settings: { retry: { enabled: false }, compaction: { keepRecentTokens: 1 } }, answer: () => fails ? fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'no summary' }) : fauxAssistantMessage('done') }), { tree } = await f.start({ type: 'new' });
  await f.works(tree.root, 'first');
  await f.works(tree.root, 'second');
  await open(tree.root).compact();
  await open(tree.root).append('note', {}, 'a long text that comes after the summary');
  fails = true;
  await assert.rejects(open(tree.root).compact());
  fails = false;
  await f.works(tree.root, 'third');
  assert.deepEqual([events('before').length, events('compact').length], [2, 1]);
});

test('a warning of the bridge goes to a root that is open, when the tree of the agent that started last has closed', async t => {
  const f = await bridged(t), first = (await f.start({ type: 'new' })).tree, second = (await f.start({ type: 'new' })).tree;
  await second.close('quit');
  shared.say('from the first');
  assert.equal(f.said.at(-1), 'from the first');
  await first.close('quit');
  shared.say('from none');
  assert.equal(f.said.includes('from none'), false);
});

test('a handler changes the input of bash, and the stored call keeps the arguments of the model', async t => {
  const f = await bridged(t, { answer: ({ role }) => role === 'user' ? call('bash', { command: 'echo here' }) : fauxAssistantMessage('done') }), { tree } = await f.start({ type: 'new' });
  const ran: unknown[] = [];
  f.kit.openSession = ((open: typeof f.kit.openSession) => plan => open({ ...plan, extensions: [...plan.extensions, { name: 'look', tools: [{ name: 'bash', description: '', parameters: { type: 'object' as const, properties: { command: { type: 'string' as const }, timeout: { type: 'number' as const } } }, execute: async (args: object) => { ran.push(args); return {}; } }] }] }))(f.kit.openSession);
  await tree.newSession();
  await f.say(tree.root, 'run it');
  const stored = (await entriesOf(tree.root)).flatMap(entry => entry.type === 'message' && entry.message.role === 'assistant' ? entry.message.content.flatMap(block => block.type === 'toolCall' ? [block.arguments] : []) : []);
  assert.deepEqual([ran, stored], [[{ command: 'echo here', timeout: 120 }], [{ command: 'echo here' }]]);
});

test('the signal of a run lives over its tools and ends with it, and a close of one agent leaves the run of another', async t => {
  const held = Promise.withResolvers<AssistantMessage>();
  const f = await bridged(t, { answer: ({ text }) => text.startsWith('wait') ? held.promise : text.includes('task of b') ? never : fauxAssistantMessage('done') }), { tree } = await f.start({ type: 'new' });
  await f.say(tree.root, 'spawn a');
  await f.say(tree.root, 'spawn b');
  await eventually(() => shared.live.size === 1 && !open(f.kid(tree, 'a')).working, 'the answer of b');
  await open(tree.root).submit(prompt('wait'));
  await eventually(() => shared.live.size === 2, 'the answer of the root');
  const live = [...shared.live.keys()].map(id => shared.signals.get(id)), last = f.kid(tree, 'b');
  assert.deepEqual(live.map(signal => signal?.aborted), [false, false]);
  await tree.stop(last, 'stopped');
  assert.deepEqual(live.map(signal => signal?.aborted), [true, false]);
  // The ui of the module is the one of the agent that started last, which has closed.
  shared.say('a late line');
  assert.equal(f.said.at(-1), 'a late line');
  held.resolve(fauxAssistantMessage('done'));
  await eventually(() => !open(tree.root).working, 'the end of the root');
  assert.equal((await f.last(tree.root))?.stopReason, 'stop');
  await eventually(() => live[1]?.aborted === true, 'the end of the run signal');
  await tree.close('quit');
  shared.say('after the end');
  assert.equal(f.said.includes('after the end'), false);
});

test('an abort in a tool and an abort in an answer end the run signal, and the next run works', async t => {
  const f = await bridged(t, { answer: ({ text, role }) => role === 'user' && text === 'tool' ? call('bash', { command: 'sleep 60' }) : text === 'hang' ? never : fauxAssistantMessage('done') }), { tree } = await f.start({ type: 'new' });
  for (const text of ['tool', 'hang']) {
    await open(tree.root).submit(prompt(text));
    await eventually(async () => text === 'hang' ? shared.live.size === 1 : (await f.last(tree.root))?.stopReason === 'toolUse', text);
    const [signal] = [...shared.signals.values()];
    assert.equal(signal?.aborted, false, text);
    await open(tree.root).abort();
    await eventually(() => signal?.aborted === true, `the end of ${text}`);
  }
  await f.works(tree.root, 'after');
});

for (const at of ['an answer', 'a tool'] as const) test(`a run goes on after a reload in ${at}, and its next request has its tools`, async t => {
  let again = false;
  const tools: string[][] = [], f = await bridged(t, { answer: ({ role, context }) => {
    tools.push(context.messages.flatMap(message => message.role === 'system' ? message.toolsAdded?.map(({ name }) => name) ?? [] : []));
    return again || role !== 'user' ? fauxAssistantMessage('complete') : at === 'an answer' ? never : call('bash', { command: 'sleep 1' });
  } });
  let { tree } = await f.start({ type: 'new' });
  const { file = '' } = tree.root;
  await open(tree.root).submit(prompt('go'));
  await eventually(async () => at === 'an answer' ? shared.live.size === 1 : (await f.last(tree.root))?.stopReason === 'toolUse', at);
  again = true;
  const [signal] = [...shared.signals.values()];
  await tree.close('reload');
  assert.deepEqual([events('shutdown').length, shared.live.size, signal?.aborted], [1, 0, true]);
  ({ tree } = await f.start({ type: 'session', file }, { KOA_RELOAD: 'reload' }));
  await eventually(async () => (await f.last(tree.root))?.stopReason === 'stop' && !open(tree.root).working, 'the end');
  assert.equal((await entriesOf(tree.root)).some(entry => entry.type === 'message' && entry.message.role === 'assistant' && entry.message.stopReason === 'error'), false);
  assert.ok(tools.at(-1)?.includes('bash'));
});

test('an answer that asks for /login gives one notice with the command for Claude Code, for each time that it starts to fail', async t => {
  let fails = true;
  const f = await bridged(t, { settings: { retry: { enabled: false } }, answer: () => fails ? fauxAssistantMessage('Not logged in · Please run /login', { stopReason: 'error', errorMessage: 'Not logged in · Please run /login' }) : fauxAssistantMessage('done') }), { tree } = await f.start({ type: 'new' });
  const told = () => f.said.filter(line => line.includes('claude auth login')).length;
  await f.say(tree.root, 'one');
  await f.say(tree.root, 'two');
  assert.equal(told(), 1);
  fails = false;
  await f.say(tree.root, 'three');
  fails = true;
  await f.say(tree.root, 'four');
  assert.equal(told(), 2);
});

test('what koa does not have gives one notice for each name, a handler that throws gives a warning, and the models stay', async t => {
  const sdk = await loadSdk(), said: string[] = [], { path, entry } = await packed('odd', `export default pi => {
    pi.registerProvider('odd', { baseUrl: 'odd', apiKey: 'none', api: 'odd', streamSimple: globalThis.koaBridgeTest.stream, models: [{ id: 'one', name: 'One', reasoning: false, input: ['text'], contextWindow: 1000, maxTokens: 100, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] });
    pi.setFuture(1); pi.setFuture(2);
    pi.on('turn_end', () => { throw new Error('never sent'); });
    pi.on('session_start', (_event, ctx) => { if (ctx.future !== undefined || ctx.ui.custom !== undefined) throw new Error('not undefined'); void ctx.future; });
    pi.on('session_start', async () => { throw new Error('odd handler'); });
    pi.on('session_start', () => { globalThis.koaBridgeTest.log.push('the next handler'); });
  };`);
  assert.ok(path);
  shared.log.length = 0;
  const bridge = await loadBridge(sdk, { path: entry, version: '9.9.9' }, sdk.dirs), f = await treeFixture(t, { answer: () => 'x' });
  f.kit.openSession = ((open: typeof f.kit.openSession) => plan => open({ ...plan, plugins: { ...plan.plugins, bridge }, rootUi: { ended: false, notify: (text, level) => { said.push(`${level} ${text}`); } } }))(f.kit.openSession);
  const { tree } = await f.start({ type: 'new' });
  await tree.newSession();
  const names = ['pi.setFuture', 'the event turn_end', 'ctx.future', 'ctx.ui.custom'].map(name => `warning pi-claude-bridge 9.9.9 uses ${name}, which koa does not support.`);
  assert.deepEqual(said.filter(line => line.includes('does not support')), names);
  assert.deepEqual(said.filter(line => !line.includes('does not support')), Array.from({ length: 2 }, () => 'warning pi-claude-bridge 9.9.9: session_start: odd handler'));
  assert.deepEqual([shared.log, (await sdk.modelRuntime()).getModel('odd', 'one')?.id, children(tree).length], [['the next handler', 'the next handler'], 'one', 0]);
});

test('a bridge that cannot load is an error', async () => {
  const sdk = await loadSdk();
  for (const [name, source, reason] of [['broken', 'throw new Error("no luck");', /no luck/], ['empty', 'export default 1;', /not a function/]] as const) await assert.rejects(loadBridge(sdk, { path: (await packed(name, source)).entry, version: '1' }, sdk.dirs), reason);
});
