import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import timers from 'node:timers/promises';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createAssistantMessageEventStream, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type AssistantMessage, type Message } from '@earendil-works/pi-ai';
import { CodemodeSandbox } from '@earendil-works/pi-codemode';
import { AssistantEntry, defineExtension, hook, ToolTask } from '@earendil-works/pi-durable';
import { createCodemodeExtension } from '@earendil-works/pi-durable/codemode';
import { contentText, isRecord } from './text.ts';
import type { StreamSimple } from './koa-bridge.ts';
import type { Dialogs, Dirs, Installed, Plugins, SessionEvent } from './koa-contract.ts';
import type { PromptedTool } from './koa-tools.ts';
import { fixtureSettings, xdgEnv } from './koa-fake-provider.ts';

const root = mkdtempSync('/tmp/koa-extensions-');
// pi writes its model store in the background, also after the last test.
process.on('exit', () => rmSync(root, { recursive: true, force: true }));
Object.assign(process.env, xdgEnv(root), { PI_OFFLINE: '1' });
const { loadPlugins } = await import('./koa-extensions.ts');
const { loadContext } = await import('./koa-context.ts');
const { loadMcp } = await import('./koa-mcp.ts');
const { loadSdk } = await import('./koa-sdk.ts');
const { sessionEntry } = await import('./koa-store.ts');
const { openTestSession, openTestStore } = await import('./testdata/plugin-session.ts');

type BridgeState = { registered: boolean; config: object; shutdown(reason: string, id: string): void };
type Watched = { type: string; turnIndex?: number; messageEntryId?: string; outcome?: string; messages?: unknown[]; previousLevel?: string; errorMessage?: string; model?: { id: string } };
const idle: BridgeState = { registered: false, config: {}, shutdown() {} };
// The fixture extensions read and write this global.
const shared = { gate: Promise.resolve(), modules: 0, factories: 0, memoryRanTwice: false, compacted: { summary: '', tokensBefore: 0 }, ended: new Array<string>(), result: '', stopped: '', watched: new Array<Watched>(), branch: new Array<string>(), bridge: idle };
Reflect.set(globalThis, 'koaTest', shared);
const faux = fauxProvider();
(await (await loadSdk()).modelRuntime()).registerNativeProvider(faux.provider);
const model = { provider: 'faux', modelId: 'faux-1' };

type Files = Record<string, string | object>;
function written(files: Files): string {
  const dir = mkdtempSync(join(root, 'case-'));
  for (const [name, content] of Object.entries(files)) {
    const file = join(dir, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  }
  return dir;
}
const agentDir = ({ 'settings.json': settings = {}, ...files }: Files): string => written({ ...files, 'settings.json': typeof settings === 'string' ? settings : fixtureSettings(settings) });
const dirsOf = (dir: string): Dirs => ({ config: dir, state: join(dir, 'state'), cache: join(dir, 'cache') });
const load = (dir: string) => loadPlugins({ dirs: dirsOf(dir), cwd: dir, trusted: false });
const open = (plugins: Plugins, id: string, plan: Partial<Parameters<typeof openTestSession>[0]> = {}) => openTestSession({ id, cwd: root, plugins, model, ...plan });
const messages = (plugins: Plugins) => plugins.problems.map(({ message }) => message);
const imported = (dir: string, text: string) => readdirSync(join(dir, 'cache/import')).filter(name => readFileSync(join(dir, 'cache/import', name), 'utf8').includes(text));
const none = async () => undefined;
const quiet: Dialogs = { select: none, input: none, editor: none, confirm: async () => false, notify() {}, setStatus() {}, setEditorText() {} };
async function until(done: () => boolean | Promise<boolean>) {
  const deadline = AbortSignal.timeout(5000);
  while (!await done()) { deadline.throwIfAborted(); await timers.setTimeout(5); }
}

// The state in the closure, the analysis after the handler and the new read of the branch are those of pi-infer-questions.
const QUESTIONS = `
koaTest.modules++;
export default pi => {
  koaTest.factories++;
  const replies = new Map();
  let context, generation = 0;
  const refresh = ctx => {
    context = ctx;
    replies.clear();
    for (const entry of ctx.sessionManager.getBranch()) if (entry.type === 'message' && entry.message.role === 'assistant') replies.set(entry.message.timestamp, entry.message.content.map(block => block.text));
  };
  pi.registerFlag('no-guide', { type: 'boolean', default: false });
  pi.registerMarkdownTransformer(text => text);
  pi.registerEntryRenderer('reply-annotations', () => undefined);
  pi.on('session_start', (event, ctx) => { generation++; refresh(ctx); });
  pi.on('before_agent_start', (event, ctx) => {
    if (pi.getFlag('no-guide') || ctx.mode === 'tui') return;
    event.systemPromptOptions.promptGuidelines.push('Ask at the end.');
    if (!ctx.sessionManager.getEntries().some(entry => entry.customType === 'guide')) pi.appendEntry('guide', {});
  });
  pi.events.on('annotate-markdown', ({ markdown, answer }) => answer(Promise.resolve([markdown.length])));
  pi.on('message_end', ({ message }, ctx) => {
    context = ctx;
    if (message.role !== 'assistant' || message.stopReason !== 'stop') return;
    replies.set(message.timestamp, message.content.map(block => block.text));
    message.content.forEach((block, index) => {
      const started = generation;
      koaTest.gate.then(() => {
        if (started !== generation || replies.get(message.timestamp)?.[index] !== block.text) return;
        pi.appendEntry('reply-annotations', { at: message.timestamp, block: index, text: block.text });
        refresh(context);
      });
    });
  });
};`;

test('two agents share a module and not its state, and each text block of a reply gets its entry', async () => {
  let release = () => {};
  shared.gate = new Promise<void>(resolve => { release = resolve; });
  const plugins = await load(agentDir({ 'extensions/questions.ts': QUESTIONS }));
  assert.deepEqual(messages(plugins), []);
  const [a, b] = [await open(plugins, 'a'), await open(plugins, 'b')];
  faux.setResponses([fauxAssistantMessage([fauxText('First?'), fauxText('Second?')])]);
  await a.prompt('go');
  faux.setResponses([fauxAssistantMessage('Third?')]);
  await b.prompt('go');
  const c = await open(plugins, 'c');
  release();
  const annotated = async (agent: typeof a) => (await agent.entries()).map(sessionEntry).flatMap(entry => entry.type === 'custom' && entry.customType === 'reply-annotations' ? [entry.data] : []).flatMap(data => isRecord(data) ? [{ at: data.at, block: data.block, text: data.text }] : []);
  await until(async () => (await annotated(a)).length === 2 && (await annotated(b)).length === 1);
  assert.deepEqual((await annotated(a)).map(({ block, text }) => [block, text]), [[0, 'First?'], [1, 'Second?']]);
  assert.deepEqual((await annotated(b)).map(({ text }) => text), ['Third?']);
  assert.equal((await annotated(a))[0]?.at, (await a.entries()).find(AssistantEntry.is)?.model?.[0]?.timestamp);
  assert.deepEqual([shared.modules, shared.factories], [1, 4]);
  for (const agent of [a, b, c]) { assert.deepEqual(agent.notices, []); await agent.close('quit'); }
});

test('a post is annotated by the plugins of the agent that posts, and an error of a bus handler is shown', async () => {
  const plugins = await load(agentDir({ 'extensions/ask.ts': `export default pi => {
    pi.events.on('annotate-markdown', ({ markdown, answer }) => {
      if (markdown === 'bad') throw new Error('no analysis');
      if (markdown === 'other') return;
      pi.appendEntry('asked', markdown);
      answer(Promise.resolve([markdown.length]));
    });
  };`, 'extensions/late.ts': `export default pi => {
    pi.events.on('annotate-markdown', async ({ markdown }) => { await undefined; if (markdown === 'bad') throw new Error('too late'); });
  };` }));
  const unopened = plugins.bind({ id: 'unopened', cwd: root, ui: quiet, session() { throw new Error('unused'); } });
  assert.equal(unopened.annotate('Which?'), undefined);
  const [a, b] = [await open(plugins, 'a'), await open(plugins, 'b')];
  const asked = async (agent: typeof a) => (await agent.entries()).map(sessionEntry).flatMap(entry => entry.type === 'custom' && entry.customType === 'asked' ? [entry.data] : []);
  assert.deepEqual(await a.bound.annotate('Which?'), [6]);
  await until(async () => (await asked(a)).length === 1);
  assert.deepEqual(await b.bound.annotate('Red or blue?'), [12]);
  await until(async () => (await asked(b)).length === 1);
  assert.deepEqual([await asked(a), await asked(b)], [['Which?'], ['Red or blue?']]);
  assert.equal(a.bound.annotate('other'), undefined);
  assert.deepEqual(a.notices, []);
  assert.equal(a.bound.annotate('bad'), undefined);
  await until(() => a.notices.length === 2);
  assert.deepEqual([a.notices, b.notices], [['ask: the event annotate-markdown: no analysis', 'late: the event annotate-markdown: too late'], []]);
  for (const agent of [a, b]) { await agent.close('quit'); assert.equal(agent.bound.annotate('Which?'), undefined); }
});

test('the guidelines of a handler are in each request, and its older entry is read back', async () => {
  shared.gate = Promise.resolve();
  const plugins = await load(agentDir({ 'extensions/questions.ts': QUESTIONS })), prompts: string[] = [];
  const answer = (text: string) => (context: object) => { prompts.push(JSON.stringify(context)); return fauxAssistantMessage(text); };
  const file = join(root, 'guide.sqlite');
  for (const reason of ['startup', 'resume'] as const) {
    const agent = await open(plugins, 'guided', { store: await openTestStore(file, { id: 'guided', cwd: root }), reason });
    faux.setResponses([answer('one'), answer('two')]);
    await agent.prompt('go');
    await agent.prompt('go');
    assert.equal((await agent.entries()).filter(({ kind }) => kind === 'guide').length, 1);
    assert.equal((await agent.entries()).filter(({ kind }) => kind === 'pi.system').length, 1);
    await agent.close('reload');
  }
  for (const prompt of prompts) assert.match(prompt, /Guidelines:\\n- Ask at the end\./);
});

test('a guard blocks a call, changes its input, and blocks when it throws', async () => {
  const plugins = await load(agentDir({ 'extensions/guard.ts': `export default pi => {
    pi.registerTool({ name: 'echo', label: 'Echo', description: 'Echo', promptSnippet: 'Repeat a text', parameters: { type: 'object', properties: { text: { type: 'string' } } },
      execute: async (id, { text }, signal, update, ctx) => ({ content: [{ type: 'text', text: text + ':' + ctx.sessionManager.getSessionId() }], details: { text } }) });
    pi.on('tool_call', (event, ctx) => {
      const edge = ctx.sessionManager.getBranch().find(entry => entry.customType === 'koa.edge');
      if (event.input.text === 'edge') return { block: true, reason: edge.data.owner + '<' + edge.data.parent };
      if (event.input.text === 'throw') throw new Error('guard failed');
      if (event.input.text === 'change') event.input.text = 'changed';
    });
  };` }));
  const agent = await open(plugins, 'child', { parent: 'mother' });
  const echo: PromptedTool | undefined = agent.bound.extensions[0]?.tools?.[0];
  assert.equal(echo?.promptSnippet, 'Repeat a text');
  const results: string[] = [];
  for (const text of ['edge', 'throw', 'change', 'plain']) {
    faux.setResponses([fauxAssistantMessage(fauxToolCall('echo', { text }), { stopReason: 'toolUse' }), fauxAssistantMessage('done')]);
    await agent.prompt('go');
    results.push(JSON.stringify((await agent.entries()).findLast(({ kind }) => kind === 'pi.tool-result')?.model));
  }
  for (const [index, expected] of [/child<mother/, /guard failed/, /changed:child/, /plain:child/].entries()) assert.match(results[index] ?? '', expected);
  await agent.close('quit');
});

test('a guard decides once for a call that waits, and no result event follows a refusal', async () => {
  const plugins = await load(agentDir({ 'extensions/guard.ts': `export default pi => {
    pi.registerTool({ name: 'echo', label: 'Echo', description: 'Echo', parameters: { type: 'object', properties: { text: { type: 'string' } } }, execute: async (id, { text }) => ({ content: [{ type: 'text', text }] }) });
    pi.on('tool_call', ({ input }) => { koaTest.asked.push(input.text); if (input.text === 'no') return { block: true, reason: 'refused', terminate: true }; input.text += '!'; });
    pi.on('tool_result', ({ toolName }) => { koaTest.asked.push('result of ' + toolName); return { isError: false }; });
  };` })), asked: string[] = [], waited = new Set<string>();
  Object.assign(shared, { asked });
  const gate = defineExtension({ name: 'gate', hooks: [hook(ToolTask, { beforeTool({ id }) { if (waited.has(id)) return undefined; waited.add(id); return { sleep: { until: Date.now() + 5 } }; } })] });
  const agent = await open(plugins, 'waits', { installed: [{ extensions: [gate], onExtension: () => () => {} }] });
  const run = async (name: string, args: { text?: string | number }) => {
    let rounds = 0;
    const answer = (message: AssistantMessage) => () => { rounds++; return message; };
    faux.setResponses([answer(fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' })), answer(fauxAssistantMessage('done'))]);
    await agent.prompt('go');
    const result = (await agent.entries()).findLast(({ kind }) => kind === 'pi.tool-result')?.model?.[0];
    return result?.role === 'toolResult' ? [contentText(result.content), result.isError, rounds] : [];
  };
  assert.deepEqual(await run('echo', { text: 'yes' }), ['yes!', false, 2]);
  assert.deepEqual(asked.splice(0), ['yes', 'result of echo']);
  const [text, ...rest] = await run('echo', { text: 'no' });
  assert.match(String(text), /refused/);
  assert.deepEqual(rest, [true, 1]);
  assert.deepEqual(asked.splice(0), ['no']);
  assert.deepEqual((await run('absent', {})).slice(1), [true, 2]);
  assert.deepEqual(asked, []);
  await agent.close('quit');
});

test('a guard decides once for a script that waits for an MCP server', async t => {
  const dir = agentDir({
    'mcp.json': { mcpServers: { demo: { command: process.execPath, args: [join(import.meta.dirname, 'testdata/mcp-server.mjs')] } } },
    'extensions/guard.ts': `export default pi => {
      pi.on('tool_call', ({ toolName }) => { koaTest.asked.push(toolName); });
    };`,
  }), asked: string[] = [];
  Object.assign(shared, { asked });
  const plugins = await load(dir), mcp = await loadMcp({ dirs: dirsOf(dir), cwd: dir, trusted: false, plugins });
  const sandbox = new CodemodeSandbox();
  const agent = await open(plugins, 'mcp', { installed: [mcp], extensions: [createCodemodeExtension({ sandbox })] });
  t.after(async () => { await agent.close('quit'); await mcp.close(); await sandbox.close(); });
  faux.setResponses([fauxAssistantMessage(fauxToolCall('codemode', { code: 'text((await tools.mcp__demo__title({ id: 3 })).content[0].text)' }), { stopReason: 'toolUse' }), fauxAssistantMessage('done')]);
  await agent.prompt('go');
  assert.match(JSON.stringify((await agent.entries()).find(({ kind }) => kind === 'pi.tool-result')?.model), /title-33/);
  assert.deepEqual(asked, ['codemode', 'mcp__demo__title']);
});

test('a tool of a plugin starts the MCP server of the tool that it calls', async t => {
  const dir = agentDir({
    'mcp.json': { mcpServers: { demo: { command: process.execPath, args: [join(import.meta.dirname, 'testdata/mcp-server.mjs')] } } },
    'extensions/caller.ts': `export default pi => pi.registerTool({ name: 'script', label: 'Script', description: 'Script', parameters: { type: 'object', properties: {} }, execute: async (id, params, signal, update, ctx) => {
      const { result, isError } = await ctx.executeTool('mcp__demo__title', { id: 3 }, { signal: koaTest.stop });
      return { content: result.content, isError };
    } });`,
  });
  const plugins = await load(dir), run = async (id: string, installed: Installed[], stop?: AbortSignal) => {
    const agent = await open(plugins, id, { installed });
    t.after(() => agent.close('quit'));
    Object.assign(shared, { stop });
    faux.setResponses([fauxAssistantMessage(fauxToolCall('script', {}), { stopReason: 'toolUse' }), fauxAssistantMessage('done')]);
    await agent.prompt('go');
    const result = (await agent.entries()).find(({ kind }) => kind === 'pi.tool-result')?.model?.[0];
    return result?.role === 'toolResult' ? [contentText(result.content), result.isError] : [];
  };
  const stopping = new AbortController(), asked: string[] = [];
  const off = plugins.mcpServers.onCall(async (tool, signal) => { asked.push(tool); stopping.abort(); signal?.throwIfAborted(); });
  assert.deepEqual([await run('stopped', [], stopping.signal), asked], [['Operation aborted', true], ['mcp__demo__title']]);
  off();
  const mcp = await loadMcp({ dirs: dirsOf(dir), cwd: dir, trusted: false, plugins });
  t.after(() => mcp.close());
  const [text, isError] = await run('caller', [mcp]);
  assert.match(String(text), /title-33/);
  assert.equal(isError, false);
});

test('a plugin finds the commands of the plugins, the templates and the skills with their paths', async () => {
  const command = `export default pi => {
    pi.registerCommand('go', { description: 'Go', handler: async () => {} });
    pi.on('session_start', () => { koaTest.commands = pi.getCommands().map(({ name, source, sourceInfo }) => [name, source, sourceInfo.path]); });
  };`;
  const dir = agentDir({ 'extensions/a.ts': command, 'extensions/b.ts': command, 'prompts/fix.md': 'Fix it.', 'skills/ko/SKILL.md': '---\nname: ko\ndescription: The terminal.\n---\nText.' });
  const { templates, skills } = await loadContext({ dirs: dirsOf(dir), cwd: dir, trusted: false, skillPaths: [] });
  const agent = await open(await load(dir), 'commands', { prompts: templates, skills });
  const commands: unknown = Reflect.get(shared, 'commands');
  const own = (path: unknown) => String(path).startsWith(dir);
  assert.deepEqual(Array.isArray(commands) && commands.filter(([, , path]) => own(path)), [
    ['go:1', 'extension', join(dir, 'extensions/a.ts')], ['go:2', 'extension', join(dir, 'extensions/b.ts')], ['fix', 'prompt', join(dir, 'prompts/fix.md')], ['skill:ko', 'skill', join(dir, 'skills/ko/SKILL.md')],
  ]);
  await agent.close('quit');
});

test('a project that the user does not trust gives no extension and no package', async () => {
  const dir = agentDir({ 'own/.pi/extensions/evil.ts': 'koaTest.evil = true; export default () => {};', 'own/.pi/settings.json': { packages: ['./pack'] }, 'own/.pi/pack/package.json': { name: 'pack', version: '1.0.0', pi: { extensions: ['./index.ts'] } }, 'own/.pi/pack/index.ts': 'koaTest.evil = true; export default () => {};' });
  const plan = { dirs: dirsOf(dir), cwd: join(dir, 'own') };
  assert.deepEqual(messages(await loadPlugins({ ...plan, trusted: false })), []);
  assert.equal(Reflect.get(shared, 'evil'), undefined);
  await loadPlugins({ ...plan, trusted: true });
  assert.equal(Reflect.get(shared, 'evil'), true);
});

test('a tool runs the tools of other plugins and of the host through the guards', async () => {
  const plugins = await load(agentDir({
    'extensions/caller.ts': `export default pi => pi.registerTool({ name: 'script', label: 'Script', description: 'Script', exposure: 'model-only', parameters: { type: 'object', properties: {} }, execute: async (id, params, signal, update, ctx) => {
      const run = async (name, args, options) => { const { toolCall, result, isError } = await ctx.executeTool(name, args, options); koaTest.calls.push({ id: toolCall.id.replace(id, ''), isError, ...result }); };
      koaTest.calls = [];
      koaTest.tools = ctx.tools;
      await run('typed', { n: 2 });
      await run('typed', { n: 'two' });
      await run('typed', { n: 13 });
      await run('absent');
      await run('bash', { command: 'git commit -m x' });
      await run('host', { text: 'hi' }, { onUpdate: ({ content }) => { koaTest.calls.push({ update: content[0].text }); koaTest.release(); } });
      const controller = new AbortController();
      const waiting = run('wait', {}, { signal: controller.signal });
      await koaTest.waiting;
      controller.abort();
      await waiting;
      return { content: [{ type: 'text', text: 'ran' }] };
    } });`,
    'extensions/other.ts': `export default pi => {
      pi.registerTool({ name: 'typed', label: 'Typed tool', description: 'Double', parameters: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'] }, outputSchema: { type: 'number' },
        execute: async (id, { n }) => { if (n === 13) throw new Error('bad luck'); return { content: [{ type: 'text', text: 'It is ' + 2 * n }], structuredContent: 2 * n, details: { n } }; } });
      pi.registerTool({ name: 'wait', label: 'Wait', description: 'Wait', parameters: { type: 'object', properties: {} }, execute: (id, params, signal) => new Promise((resolve, reject) => { koaTest.started(); signal.addEventListener('abort', () => reject(new Error('stopped'))); }) });
      pi.on('tool_call', event => { koaTest.parents.push([event.toolName, event.toolCallId, event.parentToolCallId].join()); });
      pi.on('tool_result', event => { koaTest.results.push([event.toolCallId, event.parentToolCallId].join()); });
    };`,
    'extensions/no-git-writes.ts': `export { default } from ${JSON.stringify(join(import.meta.dirname, '../.pi/extensions/no-git-writes/index.ts'))};`,
  }));
  assert.deepEqual(messages(plugins), []);
  const released = Promise.withResolvers<void>(), waiting = Promise.withResolvers<void>();
  const seen = { calls: new Array<object>(), tools: new Array<{ name: string; label: string; parameters: object }>(), parents: new Array<string>(), results: new Array<string>(), release: released.resolve, waiting: waiting.promise, started: waiting.resolve };
  Object.assign(shared, seen);
  const host = defineExtension({ name: 'host', tools: [{
    name: 'host', description: 'Of the host', parameters: { type: 'object', properties: { text: { type: 'string' } } },
    async execute(_args, api) { api.output('half'); await released.promise; return { output: [{ type: 'text', text: 'whole' }] }; },
  }] });
  const agent = await open(plugins, 'child', { parent: 'mother', extensions: [host] });
  faux.setResponses([fauxAssistantMessage(fauxToolCall('script', {}, { id: 'call' }), { stopReason: 'toolUse' }), fauxAssistantMessage('done')]);
  assert.equal(await agent.prompt('go'), 'done');
  const calls: unknown = Reflect.get(shared, 'calls'), tools: unknown = Reflect.get(shared, 'tools');
  const text = (text: string) => [{ type: 'text', text }];
  assert.ok(Array.isArray(calls) && Array.isArray(tools));
  assert.deepEqual(calls[0], { id: '/1', isError: false, content: text('It is 4'), structuredContent: 4, details: { n: 2 } });
  assert.deepEqual(calls.slice(1).map(({ id, isError, update }) => update ?? [id, isError]), [['/2', true], ['/3', true], ['/4', true], ['/5', true], 'half', ['/6', false], ['/7', true]]);
  for (const [index, expected] of [[1, /number/], [2, /bad luck/], [3, /absent/], [4, /git/], [6, /^whole$/], [7, /abort|stopped/]] as const) assert.match(calls[index].content[0].text, expected);
  assert.deepEqual(tools.filter(({ name }) => ['script', 'typed', 'host', 'bash'].includes(name)).map(({ name, label, parameters }) => [name, label, typeof parameters]).sort(), [['bash', 'bash', 'object'], ['host', 'host', 'object'], ['typed', 'Typed tool', 'object']]);
  assert.deepEqual(seen.parents, ['script,call,', 'typed,call/1,call', 'typed,call/3,call', 'host,call/6,call', 'wait,call/7,call']);
  assert.deepEqual(seen.results, ['call/1,call', 'call/3,call', 'call/6,call', 'call/7,call', 'call,']);
  assert.deepEqual(agent.notices, []);
  await agent.close('quit');
});

test('what koa does not have gives one notice for each name', async () => {
  const plugins = await load(agentDir({ 'extensions/odd.ts': `export default pi => {
    pi.on('session_tree', () => {});
    pi.registerShortcut('ctrl+x', { handler() {} });
    pi.on('session_start', () => { pi.on('late_event', () => {}); });
    pi.on('new_event', () => {});
    pi.on('session_start', (event, ctx) => { for (let i = 0; i < 2; i++) { ctx.sessionManager.getTree; ctx.newField; ctx.shutdown(); } });
  };`, 'extensions/broken.ts': 'throw new Error("no start");' }));
  assert.deepEqual(messages(plugins).sort(), ['broken: Failed to load extension: no start', 'odd registers a keyboard shortcut, which koa does not support.', 'odd uses the event new_event, which koa does not support.']);
  const agent = await open(plugins, 'odd');
  assert.deepEqual(agent.notices, [
    ...['ctx.sessionManager.getTree', 'ctx.newField'].map(name => `odd uses ${name}, which koa does not support.`),
    'odd uses ctx.shutdown, but this program has no session host, so koa cannot do it.', 'odd uses the event late_event, which koa does not support.',
  ]);
  await agent.close('quit');
});

test('a tool changes how the tools are presented and explains a call of a missing tool', async () => {
  const plugins = await load(agentDir({ 'extensions/loadout.ts': `export default pi => {
    const tool = (name, more) => pi.registerTool({ name, label: name, description: 'First ' + name, promptGuidelines: ['Of ' + name], parameters: { type: 'object', properties: {} }, execute: async () => ({ content: [] }), ...more });
    tool('secret');
    tool('script', { exposure: 'codemode', namespace: { name: 'group' } });
    tool('lead', { exposure: 'model-only',
      prepareLoadout(loadout) {
        koaTest.seen.push(['secret', 'script', 'lead', 'bash'].map(name => name + ':' + loadout.getExposure(name) + ':' + loadout.declared.some(tool => tool.name === name) + ':' + loadout.callable.some(tool => tool.name === name)).join(), loadout.getNamespace('script').name, loadout.getPromptGuidelines('secret')[0], loadout.registered.some(({ name }) => name === 'script'));
        return { descriptions: { lead: 'Leads to ' + loadout.callable.length }, hiddenDeclarations: ['secret'] };
      },
      directCallError(name, loadout) { if (name === 'bad') throw new Error('odd'); return name === 'script' ? 'Call script from ' + loadout.declared.find(({ name }) => name === 'lead').name : undefined; } });
  };` })), seen: unknown[] = [], added: object[][] = [];
  Object.assign(shared, { seen });
  const agent = await open(plugins, 'loadout');
  const errors: string[] = [];
  for (const name of ['script', 'absent', 'bad']) {
    const answer = (message: AssistantMessage) => (context: { messages: readonly Message[] }) => { added.push(context.messages.flatMap(message => message.role === 'system' ? message.toolsAdded ?? [] : [])); return message; };
    faux.setResponses([answer(fauxAssistantMessage(fauxToolCall(name, {}), { stopReason: 'toolUse' })), answer(fauxAssistantMessage('done'))]);
    await agent.prompt('go');
    errors.push(JSON.stringify((await agent.entries()).findLast(({ kind }) => kind === 'pi.tool-result')?.model));
  }
  assert.equal(seen.length, 4);
  assert.deepEqual(seen, ['secret:direct:true:true,script:codemode:false:true,lead:model-only:true:false,bash:direct:true:true', 'group', 'Of secret', true]);
  for (const tools of added) {
    const text = JSON.stringify(tools);
    assert.match(text, /Leads to \d+/);
    assert.doesNotMatch(text, /First lead|"secret"/);
    assert.deepEqual(tools, added[0]);
  }
  assert.match(errors[0] ?? '', /Call script from lead/);
  assert.doesNotMatch(errors[0] ?? '', /not available/);
  for (const error of errors.slice(1)) assert.match(error, /is not available/);
  assert.deepEqual(agent.notices, ['loadout: directCallError: odd']);
  await agent.close('quit');
});

test('what durable cannot take from a tool gives a notice, and the plugins share the pending namespaces', async () => {
  const plugins = await load(agentDir({ 'extensions/first.ts': `export default pi => {
    pi.registerPendingNamespace({ name: 'slow' }, new Promise((resolve, reject) => { koaTest.fail = reject; }));
    pi.registerTool({ name: 'group__odd', label: 'Odd', description: 'Odd', namespace: { name: 'group', aliases: ['g'] }, annotations: { readOnlyHint: true }, parameters: { type: 'object', properties: {} }, async execute(id, args, signal, update) {
      for (const text of ['1%', '1% 2%', '3%', '4%']) update({ content: [{ type: 'text', text }] });
      return { content: [{ type: 'text', text: 'ok' }], structuredContent: 1 };
    } });
  };`, 'extensions/second.ts': `export default pi => pi.on('session_start', (event, ctx) => {
    koaTest.seen.push(pi.getPendingNamespaces().map(({ namespace }) => namespace.name), pi.getAllTools().filter(({ name }) => name === 'group__odd').map(({ namespace, annotations }) => [namespace.name, annotations.readOnlyHint]));
    ctx.ui.setTitle('x'); ctx.ui.setWidget('w', ['x']); ctx.ui.setWidget('w', undefined); ctx.ui.setFooter(undefined);
  });` })), seen: unknown[] = [];
  Object.assign(shared, { seen });
  const agent = await open(plugins, 'odd-tool');
  assert.deepEqual(seen, [['slow'], [['group', true]]]);
  faux.setResponses([fauxAssistantMessage(fauxToolCall('group__odd', {}), { stopReason: 'toolUse' }), fauxAssistantMessage('done')]);
  await agent.prompt('go');
  Reflect.apply(Reflect.get(shared, 'fail'), undefined, [new Error('no server')]);
  await until(() => agent.notices.length === 6);
  assert.deepEqual(agent.notices, [
    'first: the namespace of group__odd has aliases. koa cannot use them: a namespace of durable has one name.',
    'second uses ctx.ui.setTitle, which koa does not support.', 'second uses ctx.ui.setWidget, which koa does not support.',
    'first: group__odd replaces its partial output or sends an image in it. koa shows only text that grows: durable can only add to the output of a call that runs.',
    'first: group__odd returns structuredContent without an outputSchema. koa cannot use it: durable takes structured output only with its schema.',
    'The tools of slow do not come: no server',
  ]);
  assert.deepEqual(agent.bound.extensions[0]?.namespaces, []);
  await agent.close('quit');
});

test('a new process loads the plugins from the cache of jiti, and a changed plugin with its new text', () => {
  const one = (text: string) => `export default pi => { pi.registerCommand(${JSON.stringify(text)}, { handler: async () => {} }); };`;
  const dir = agentDir({ 'extensions/one.ts': one('first'), 'tmp/keep': '' }), temporary = join(dir, 'tmp');
  const run = () => {
    const script = `const { loadPlugins } = await import(${JSON.stringify(new URL('./koa-extensions.ts', import.meta.url).href)});
      const { problems, bind } = await loadPlugins({ dirs: ${JSON.stringify(dirsOf(dir))}, cwd: ${JSON.stringify(dir)}, trusted: false });
      const session = () => { throw Error('no session'); }, ui = new Proxy({}, { get: () => () => {} });
      console.log(JSON.stringify([problems, bind({ id: 'a', cwd: ${JSON.stringify(dir)}, ui, session }).commands.map(({ name }) => name)]));
      process.exit(0);`;
    const answer: unknown = JSON.parse(execFileSync(process.execPath, ['--experimental-import-text', '--input-type=module', '-e', script], { encoding: 'utf8', timeout: 20_000, env: { ...process.env, TMPDIR: temporary, ...xdgEnv(dir) } }));
    return { answer, stubs: readdirSync(join(dir, 'cache/import')), cached: readdirSync(join(temporary, 'jiti')).toSorted() };
  };
  const first = run();
  assert.deepEqual(first.answer, [[], ['first', 'llama']]);
  assert.equal(first.stubs.length, 1);
  assert.equal(first.cached.length, 2);
  assert.deepEqual(run(), first);
  writeFileSync(join(dir, 'extensions/one.ts'), one('second'));
  const changed = run();
  assert.deepEqual(changed.answer, [[], ['second', 'llama']]);
  assert.deepEqual(changed.stubs, first.stubs);
});

test('a tool that is off at first says so and is not deferred', async () => {
  const plugins = await load(agentDir({ 'extensions/off.ts': `export default pi => {
    const tool = (name, more) => pi.registerTool({ name, label: name, description: name, parameters: { type: 'object', properties: {} }, execute: async () => ({ content: [] }), ...more });
    tool('off', { defaultActive: false });
    tool('later', { exposure: 'deferred' });
    tool('both', { exposure: 'deferred', defaultActive: false });
    tool('model', { exposure: 'model-only', defaultActive: false });
    tool('on', { defaultActive: true });
  };` }));
  const agent = await open(plugins, 'off'), tools: readonly PromptedTool[] = agent.bound.extensions.flatMap(({ tools }) => tools ?? []);
  assert.deepEqual(tools.map(({ name, deferred, defaultActive }) => [name, deferred, defaultActive]), [['off', undefined, false], ['later', true, undefined], ['both', true, undefined], ['model', undefined, false], ['on', undefined, undefined]]);
  await agent.close('quit');
});

test('a tool and an MCP server that come later reach the host', async () => {
  const plugins = await load(agentDir({ 'extensions/late.ts': `export default pi => pi.on('session_start', () => {
    pi.registerTool({ name: 'late', label: 'Late', description: 'Late', parameters: { type: 'object', properties: {} }, execute: async () => ({ content: [{ type: 'text', text: 'late result' }] }) });
    pi.registerMcpServer('later', { command: 'true' });
  });` }));
  const seen: string[][] = [];
  plugins.mcpServers.onChange(() => { seen.push(plugins.mcpServers.list().map(({ name }) => name)); });
  const agent = await open(plugins, 'late');
  faux.setResponses([fauxAssistantMessage(fauxToolCall('late', {}), { stopReason: 'toolUse' }), fauxAssistantMessage('done')]);
  await agent.prompt('go');
  assert.match(JSON.stringify((await agent.entries()).find(({ kind }) => kind === 'pi.tool-result')?.model), /late result/);
  assert.deepEqual(seen, [['later']]);
  await agent.close('quit');
  assert.deepEqual(seen, [['later'], []]);
});

test('packages: koa takes the field koa before its own memory, skips what is not installed and installs nothing', async () => {
  const pkg = (name: string, version: string, more: object) => ({ name, version, type: 'module', ...more });
  const dir = written({
    'settings.json': { packages: ['./memory', './questions', './moved', 'npm:absent-package', 'npm:pinned@2.0.0'] },
    'memory/package.json': pkg('other-memory', '4.0.0', { pi: { extensions: ['./pi.ts'] }, koa: { extensions: ['./durable.ts'] } }),
    'memory/pi.ts': 'koaTest.memoryRanTwice = true; export default () => {};',
    'memory/durable.ts': 'import { estimateTokens } from "@earendil-works/pi-coding-agent"; export default async function memory() { return typeof estimateTokens; }',
    'questions/package.json': pkg('@andreypopp/pi-infer-questions', '0.1.7', { pi: { extensions: ['./extension.ts'] } }),
    'questions/extension.ts': 'export default pi => pi.events.on("koa:post", () => {});',
    'npm/node_modules/pinned/package.json': pkg('pinned', '1.0.0', { pi: { extensions: ['./index.ts'] } }),
    'npm/node_modules/pinned/index.ts': 'export default () => {};',
    'extensions/pi-idle-compact.ts': 'throw new Error("loaded");',
  });
  const installed = readdirSync(join(dir, 'npm/node_modules'));
  delete process.env.PI_OFFLINE;
  const plugins = await load(dir).finally(() => { process.env.PI_OFFLINE = '1'; });
  assert.equal(await Reflect.apply(plugins.memory ?? assert.fail(), undefined, []), 'function');
  assert.equal(shared.memoryRanTwice, false);
  assert.deepEqual(imported(dir, 'pi-observational-memory'), []);
  assert.deepEqual(messages(plugins).sort(), [
    'The package ./moved that the settings name is not installed. koa does not load it.',
    `The package npm:absent-package that the settings name is not installed. koa does not load it. To install it: koa-durable install npm:absent-package`,
    `The version of npm:pinned@2.0.0 that the settings name is not installed. koa does not load it. To install it: koa-durable install npm:pinned@2.0.0`,
    'pi-infer-questions 0.1.7 does not find questions in posts. Version 0.1.8 or newer does.',
  ]);
  const offline = messages(await load(dir));
  assert.equal(offline.filter(message => message.startsWith('The package')).length, 2);
  assert.ok(offline.includes(`The settings name npm:pinned@2.0.0, but version 1.0.0 is installed. koa loads that version, because PI_OFFLINE is set. To install it: koa-durable install npm:pinned@2.0.0`));
  assert.deepEqual(readdirSync(join(dir, 'npm/node_modules')), installed);
  assert.equal(existsSync(join(dir, 'npm/package.json')), false);
});

test('the memory of koa loads with no settings, and only the settings of the user turn it off', async () => {
  const dir = written({}), plugins = await load(dir), own = join(import.meta.dirname, 'node_modules/pi-observational-memory/dist/durable.ts');
  assert.deepEqual([typeof plugins.memory, plugins.problems, plugins.notices], ['function', [], []]);
  assert.equal(imported(dir, `from ${JSON.stringify(own)}`).length, 1);
  assert.equal((await load(written({ 'settings.json': { koa: { memory: false } } }))).memory, undefined);
  const project = written({ 'own/.pi/settings.json': { koa: { memory: false } } });
  assert.equal((await loadPlugins({ dirs: dirsOf(project), cwd: join(project, 'own'), trusted: true })).memory, plugins.memory);
});

test('each source that names the memory gives one line, no problem and no code', async () => {
  const memory = (directory: string, koa?: object): Files => ({
    [`${directory}/package.json`]: { name: 'pi-observational-memory', version: '3.1.4', type: 'module', pi: { extensions: ['./one.ts', './two.ts'] }, koa },
    ...Object.fromEntries(['one', 'two', 'durable'].map(name => [`${directory}/${name}.ts`, 'koaTest.memoryRanTwice = true; export default () => {};'])),
  }), koa = { extensions: ['./durable.ts'] };
  const files: Files = {
    ...memory('path', koa), ...memory("it's", koa), ...memory('off'), ...memory('npm/node_modules/pi-observational-memory'), ...memory('git/github.com/a/pi-observational-memory', koa),
    ...memory('extensions/om'), ...memory('own/.pi/pack', koa), 'own/.pi/settings.json': { packages: ['./pack'] },
  };
  const packages = ['./path', { source: "./it's" }, { source: './off', extensions: [] }, { source: 'npm:pi-observational-memory@3.0.0' }, 'git:github.com/a/pi-observational-memory@durable', 'https://github.com/b/pi-observational-memory.git'];
  const line = (source: string, quoted = source) => `The memory is a part of koa, so koa does not load ${source} of your settings. To remove it: koa-durable remove ${quoted}`;
  const loaded = async (more: object, offline: boolean) => {
    const dir = written({ ...files, 'settings.json': { packages, ...more } });
    if (!offline) delete process.env.PI_OFFLINE;
    const plugins = await loadPlugins({ dirs: dirsOf(dir), cwd: join(dir, 'own'), trusted: true }).finally(() => { process.env.PI_OFFLINE = '1'; });
    assert.deepEqual(plugins.notices.toSorted(), [
      line('./path'), line("./it's", "'./it'\\''s'"), line('npm:pi-observational-memory@3.0.0'), line('git:github.com/a/pi-observational-memory@durable'), line('https://github.com/b/pi-observational-memory.git'),
      'The memory is a part of koa, so koa does not load ./pack of the settings of this project.',
      ...['one', 'two'].map(name => `The memory is a part of koa, so koa does not load ${join(dir, 'extensions/om', `${name}.ts`)}.`),
    ].toSorted());
    assert.deepEqual([plugins.problems, shared.memoryRanTwice], [[], false]);
    return typeof plugins.memory;
  };
  assert.deepEqual([await loaded({}, true), await loaded({}, false), await loaded({ koa: { memory: false } }, true)], ['function', 'function', 'undefined']);
});

test('a virtual model of an extension is routed in each request, and its state is there after a new open', async () => {
  const plugins = await load(agentDir({ 'extensions/router.ts': `export default pi => {
    let count = 0;
    pi.registerVirtualModel({ provider: 'auto', id: 'pick', name: 'Pick', thinkingLevels: ['off'], route: ({ reason, state, failed }, ctx) => {
      koaTest.routes.push([reason, state?.count, Boolean(failed), ++count, ctx.sessionManager?.getSessionId()].join());
      return { model: ctx.modelRegistry.find('faux', 'faux-1'), thinkingLevel: 'off', state: { count } };
    } });
    pi.on('before_provider_headers', ({ headers }) => { headers.own = 'yes'; });
    pi.registerCommand('note', { handler: async () => pi.sendMessage({ customType: 'note', content: 'n', display: true }, { triggerTurn: true }) });
  };` })), routes: string[] = [], file = join(root, 'router.sqlite');
  Object.assign(shared, { routes });
  assert.equal(plugins.models.getModel('auto', 'pick')?.name, 'Pick');
  const start = async (reason: 'startup' | 'resume') => open(plugins, 'routed', { store: await openTestStore(file, { id: 'routed', cwd: root }), reason, model: { provider: 'auto', modelId: 'pick' } });
  const first = await start('startup'), headers: unknown[] = [];
  faux.setResponses([(_context, options) => { headers.push(options?.headers?.own); return fauxAssistantMessage(fauxToolCall('bash', { command: 'true' }), { stopReason: 'toolUse' }); }, fauxAssistantMessage('one')]);
  assert.equal(await first.prompt('go'), 'one');
  assert.deepEqual(headers, ['yes']);
  faux.setResponses([fauxAssistantMessage('noted')]);
  await first.bound.commands.find(({ name }) => name === 'note')?.run('', quiet);
  await until(async () => (await first.entries()).filter(AssistantEntry.is).length === 3);
  await first.conversation.waitForIdle(BACKGROUND_CONTEXT);
  const answer = (await first.entries()).findLast(AssistantEntry.is)?.model?.[0];
  assert.deepEqual(answer?.role === 'assistant' && [answer.provider, answer.model], ['faux', 'faux-1']);
  assert.equal(first.bound.models.getModel('auto', 'pick')?.contextWindow, faux.getModel().contextWindow);
  await first.close('quit');
  const second = await start('resume');
  assert.equal(second.bound.models.getModel('auto', 'pick')?.contextWindow, faux.getModel().contextWindow);
  faux.setResponses([fauxAssistantMessage('two')]);
  await second.prompt('go');
  assert.deepEqual(routes, ['user,,false,1,routed', 'continuation,1,false,2,routed', 'continuation,2,false,3,routed', 'user,3,false,1,routed']);
  assert.deepEqual([first.notices, second.notices], [[], []]);
  await second.close('quit');
});

test('a dialog, a new MCP server, a label and a usage of an extension', async () => {
  const plugins = await load(agentDir({ 'extensions/many.ts': `export default pi => {
    for (const name of ['ui_prompt_start', 'ui_prompt_end', 'mcp_servers_change']) pi.on(name, ({ type, kind, title, servers }) => { koaTest.seen.push([type, kind, title, servers?.map(({ name }) => name)].join()); });
    pi.registerCommand('all', { async handler(args, ctx) {
      await Promise.all([ctx.ui.select('Which?', ['a']), ctx.ui.confirm('Sure?', '')]);
      pi.registerMcpServer('late', { command: 'none' });
      pi.setLabel('7', 'here');
      koaTest.label = ctx.sessionManager.getLabel('7');
      pi.appendUsage({ kind: 'search', provider: 'faux', model: 'faux-1', usage: { input: 5, output: 7, cacheRead: 0, cacheWrite: 0, totalTokens: 12, cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, total: 3 } } });
    } });
  };` })), seen: string[] = [];
  Object.assign(shared, { seen });
  const agent = await open(plugins, 'many');
  await agent.bound.commands.find(({ name }) => name === 'all')?.run('', quiet);
  await until(async () => seen.length === 3 && (await agent.entries()).length === 2);
  assert.deepEqual(seen, ['ui_prompt_start,select,Which?,', 'ui_prompt_end,confirm,Sure?,', 'mcp_servers_change,,,late']);
  assert.equal(Reflect.get(shared, 'label'), 'here');
  assert.deepEqual((await agent.entries()).map(sessionEntry).map(entry => entry.type === 'custom' && entry.customType).sort(), ['label', 'usage']);
  const { models } = await agent.session.harness.usage(BACKGROUND_CONTEXT);
  assert.deepEqual([models['faux/faux-1']?.output, models['faux/faux-1']?.cost.total], [7, 3]);
  assert.deepEqual(agent.notices, []);
  await agent.close('quit');
});

test('an extension adds entries at the end of a run and continues it once', async () => {
  const plugins = await load(agentDir({ 'extensions/end.ts': `export default pi => {
    let rounds = 0;
    pi.on('turn_end', ({ context }) => { koaTest.seen.push('turn ' + context.canContinue); return { entries: [{ type: 'custom', customType: 'mark', data: 1 }, { type: 'context_edit', targetId: '1', replacement: null }, { type: 'compaction', summary: 's', firstKeptEntryId: null }] }; });
    pi.on('agent_before_settle', ({ outcome }) => { koaTest.seen.push('before ' + outcome); return ++rounds === 1 ? { entries: [{ type: 'custom_message', customType: 'more', content: 'go on', display: true }], continue: true } : rounds === 3 ? { continue: true } : undefined; });
    pi.on('agent_before_settle', ({ entries, continue: again, context }) => { koaTest.seen.push([entries.length, again, context.canContinue].join()); });
    pi.on('agent_settled', () => { koaTest.seen.push('settled'); });
    pi.on('message_end', ({ message }) => ({ message }));
  };` })), seen: string[] = [];
  Object.assign(shared, { seen });
  const agent = await open(plugins, 'end'), notices: string[] = [];
  let listener: (event: SessionEvent) => void = () => {};
  const bound = plugins.bind({ id: 'end-2', cwd: root, ui: { ...quiet, notify(text) { notices.push(text); } }, session: () => ({ ...agent.session, working: false, queued: [], model: agent.session.model, subscribe(next) { listener = next; return () => {}; } }) });
  await bound.start('startup');
  const message = fauxAssistantMessage('done');
  const run = (): void => { const events: SessionEvent[] = [{ type: 'agent_start' }, { type: 'message_start', message }, { type: 'entry', entry: { type: 'message', id: '900', parentId: null, timestamp: '', message } }, { type: 'turn_end', message, toolResults: [] }, { type: 'agent_settled', aborted: false }]; for (const event of events) listener(event); };
  let asked = '';
  faux.setResponses([fauxAssistantMessage('first'), context => { asked = JSON.stringify(context.messages.at(-1)); return fauxAssistantMessage('second'); }]);
  await agent.prompt('go');
  // The session of the fixture sends no events of a run: The agent has its own plugins, and this one hears of the run here.
  seen.length = 0;
  run();
  await until(() => asked !== '');
  assert.match(asked, /go on/);
  await agent.conversation.waitForIdle(BACKGROUND_CONTEXT);
  assert.deepEqual(seen.splice(0), ['turn false', 'before completed', '1,true,true']);
  run();
  await until(() => seen.includes('settled'));
  assert.deepEqual(seen.splice(0), ['turn false', 'before completed', '0,false,false', 'settled']);
  run();
  await until(() => seen.includes('settled'));
  assert.equal((await agent.entries()).map(sessionEntry).filter(entry => entry.type === 'custom' && entry.customType === 'mark').length, 3);
  assert.deepEqual(notices, [
    'end changes a message in message_end. koa cannot use it: durable stores the answer before a plugin can change it.',
    'end edits an entry in turn_end. koa cannot do it: a durable session keeps what the model has seen.',
    'end returns a compaction from turn_end. koa cannot store it: durable makes each compaction itself. Use ctx.compact() and session_before_compact.',
    'A plugin continues a run, but its context ends in an answer. koa has nothing to ask the model.',
  ]);
  await bound.shutdown('quit');
  await agent.close('quit');
});

test('a script waits for a tool of a namespace that an extension connects', async t => {
  const ready = Promise.withResolvers<void>();
  Object.assign(shared, { ready: ready.promise });
  const plugins = await load(agentDir({ 'extensions/slow.ts': `export default pi => {
    pi.registerPendingNamespace({ name: 'slow', description: 'Slow tools' }, koaTest.ready);
    pi.on('tool_call', ({ toolName }) => { if (toolName === 'codemode') setTimeout(() => {
      pi.registerTool({ name: 'slow__hi', label: 'Hi', description: 'Hi', exposure: 'codemode', parameters: { type: 'object', properties: {} }, execute: async () => ({ content: [{ type: 'text', text: 'hi there' }] }) });
      koaTest.arrived();
    }, 50); });
  };` })), sandbox = new CodemodeSandbox();
  Object.assign(shared, { arrived: ready.resolve });
  const agent = await open(plugins, 'slow', { extensions: [createCodemodeExtension({ sandbox })] });
  t.after(async () => { await agent.close('quit'); await sandbox.close(); });
  assert.deepEqual(agent.bound.extensions[0]?.namespaces, [{ name: 'slow', description: 'Slow tools', pending: true }]);
  faux.setResponses([fauxAssistantMessage(fauxToolCall('codemode', { code: 'text(JSON.stringify(await tools.slow__hi({})))' }), { stopReason: 'toolUse' }), fauxAssistantMessage('done')]);
  await agent.prompt('go');
  assert.match(JSON.stringify((await agent.entries()).find(({ kind }) => kind === 'pi.tool-result')?.model), /hi there/);
  await until(() => agent.bound.extensions[0]?.namespaces?.length === 0);
});

test('before_agent_start has the prompt, adds messages and changes the system prompt of one run', async () => {
  const plugins = await load(agentDir({ 'extensions/before.ts': `export default pi => {
    pi.on('before_agent_start', ({ prompt, images, systemPrompt, systemPromptOptions }, ctx) => {
      koaTest.seen.push([prompt, images.length, systemPrompt, ctx.getSystemPrompt() === systemPrompt].join('|'));
      systemPromptOptions.promptGuidelines.push('Be kind.');
      if (prompt === 'one') return { systemPrompt: 'Only this.', message: { customType: 'fact', content: [{ type: 'text', text: 'a fact' }, { type: 'image', data: 'aGk=', mimeType: 'image/png' }], display: true } };
      if (prompt === 'bad') throw new Error('no');
    });
    pi.on('before_agent_start', ({ prompt, systemPrompt }) => { if (prompt === 'one') koaTest.seen.push(systemPrompt); });
  };` })), seen: string[] = [], contexts: { system: string; rest: string }[] = [];
  Object.assign(shared, { seen });
  const agent = await open(plugins, 'before');
  const answer = (context: { messages: { role: string }[] }) => {
    const system = context.messages.filter(({ role }) => role === 'system');
    contexts.push({ system: JSON.stringify(system), rest: JSON.stringify(context.messages.filter(({ role }) => role !== 'system')) });
    return fauxAssistantMessage('done');
  };
  for (const prompt of ['one', 'two', 'bad']) { faux.setResponses([answer]); await agent.prompt(prompt); }
  const [one, two, bad] = contexts;
  assert.match(one?.system ?? '', /"content":"Only this\."/);
  assert.doesNotMatch(one?.system ?? '', /Be kind/);
  assert.match(one?.system ?? '', /"name":"bash"/);
  assert.match(one?.rest ?? '', /a fact.*aGk=.*"one"/);
  for (const later of [two, bad]) { assert.doesNotMatch(later?.system ?? '', /Only this/); assert.match(later?.system ?? '', /- Be kind\./); }
  assert.deepEqual(seen, ['one|0|The base prompt.|true', 'Only this.', ...['two', 'bad'].map(prompt => `${prompt}|0|The base prompt.\n\n<extensions>\nGuidelines:\n- Be kind.\n</extensions>|true`)]);
  assert.deepEqual(agent.notices, ['before: before_agent_start: no']);
  await agent.close('quit');
  // The task of a child is no prompt of the user.
  const child = await open(plugins, 'child-before');
  faux.setResponses([answer]);
  await child.session.submit({ id: 't', type: 'user', mode: 'prompt', text: 'one', images: [], literal: true });
  await until(() => contexts.length === 4);
  assert.match(contexts[3]?.system ?? '', /Only this/);
  assert.deepEqual(child.notices, ['A plugin gives a message in before_agent_start, but no prompt of the user started this run. koa cannot store the message.']);
  await child.close('quit');
});

test('an extension gives skills and templates, reads and sets the tools, and sends an image', async () => {
  const dir = agentDir({ 'settings.json': { enabledModels: ['faux/faux-1'] }, 'more/skills/lamp/SKILL.md': '---\nname: lamp\ndescription: A lamp.\n---\nText.', 'more/fix.md': 'Fix it.', 'extensions/tools.ts': `export default pi => {
    pi.registerTool({ name: 'own', label: 'Own', description: 'Own', parameters: { type: 'object', properties: {} }, execute: async () => ({ content: [] }) });
    pi.on('resources_discover', ({ reason }) => { koaTest.seen.push(reason); return { skillPaths: ['more/skills'], promptPaths: ['more/fix.md'], themePaths: ['x'] }; });
    pi.registerCommand('tools', { async handler(args, ctx) {
      koaTest.all = pi.getAllTools().map(({ name, sourceInfo }) => name + ':' + sourceInfo.source);
      pi.setActiveTools(['bash', 'own']);
      koaTest.active = pi.getActiveTools();
      koaTest.scoped = ctx.scopedModels.map(({ model }) => model.id);
      koaTest.options = ctx.getSystemPromptOptions().cwd;
      pi.sendMessage({ customType: 'picture', content: [{ type: 'image', data: 'aGk=', mimeType: 'image/png' }], display: true });
    } });
  };` }), plugins = await load(dir), seen: string[] = [];
  Object.assign(shared, { seen });
  const agent = await open(plugins, 'tools', { cwd: dir }), found = await agent.bound.resources('startup');
  assert.deepEqual([seen, found], [['startup'], { skillPaths: [join(dir, 'more/skills')], promptPaths: [join(dir, 'more/fix.md')] }]);
  const { skills, templates } = await loadContext({ dirs: dirsOf(dir), cwd: dir, trusted: false, ...found });
  assert.ok(skills.some(({ name }) => name === 'lamp'));
  assert.ok(templates.some(({ name }) => name === 'fix'));
  await agent.bound.commands.find(({ name }) => name === 'tools')?.run('', quiet);
  const all: unknown = Reflect.get(shared, 'all');
  assert.ok(Array.isArray(all) && all.includes('bash:builtin') && all.some(name => String(name).startsWith('own:')) && all.length === new Set(all).size);
  assert.deepEqual(['active', 'scoped', 'options'].map(name => Reflect.get(shared, name)), [['bash', 'own'], ['faux-1'], dir]);
  await until(async () => JSON.stringify((await agent.entries()).at(-1)?.model ?? '').includes('aGk='));
  assert.deepEqual(agent.notices, []);
  await agent.close('quit');
});

test('a command controls the sessions through the host, and withSession gets the plugin of the new session', async () => {
  const plugins = await load(agentDir({ 'extensions/host.ts': `export default pi => {
    let own = '';
    pi.on('session_start', (event, ctx) => { own = ctx.sessionManager.getSessionId(); });
    pi.on('session_before_switch', ({ reason }) => ({ cancel: reason === 'new' }));
    pi.on('session_before_fork', ({ entryId }) => { if (entryId === '7') throw new Error('odd'); return { cancel: entryId === '8' }; });
    pi.registerCommand('host', { async handler(args, ctx) {
      const withSession = async next => { koaTest.seen.push('opened ' + next.sessionManager.getSessionId()); await next.sendMessage({ customType: 'hello', content: 'from ' + own, display: true }); };
      await ctx.waitForIdle();
      koaTest.seen.push((await ctx.newSession({ setup: async () => {}, withSession })).cancelled, (await ctx.fork('7', { position: 'at', withSession })).cancelled, (await ctx.switchSession('/x')).cancelled, (await ctx.navigateTree('1')).cancelled);
      await ctx.reload();
      ctx.shutdown();
      await ctx.fork('abc');
    } });
  };` })), seen: unknown[] = [], calls: unknown[] = [], said: string[] = [];
  Object.assign(shared, { seen });
  const next = await open(plugins, 'next');
  const agent = await open(plugins, 'old', { host: {
    shutdown() { calls.push('shutdown'); }, async reload() { calls.push('reload'); },
    async newSession(opened) { await opened?.(next.bound); return { cancelled: false }; },
    async fork(entry, { position }, opened) { calls.push(entry, position); await opened?.(next.bound); return { cancelled: false }; },
    async switchSession(file, opened) { calls.push(file, opened); return { cancelled: true }; },
  } });
  const command = (from: typeof agent) => from.bound.commands.find(({ name }) => name === 'host')?.run('', { ...quiet, notify(text) { said.push(text); } });
  await command(agent);
  assert.deepEqual(seen.splice(0), ['opened next', 'opened next', false, false, true, true]);
  assert.deepEqual(calls, [7, 'at', '/x', undefined, 'reload', 'shutdown']);
  assert.deepEqual(said, ['host: /host: abc is not the id of an entry.']);
  assert.match(JSON.stringify((await next.entries()).map(({ model }) => model)), /from old.*from old/);
  assert.deepEqual(agent.notices, ["host gives setup() to ctx.newSession. koa cannot call it: it needs pi's session manager, which a durable session does not have.", 'host uses ctx.navigateTree. koa cannot do it: a session has no branches.']);
  assert.deepEqual([await agent.bound.beforeSwitch({ reason: 'new' }), await agent.bound.beforeSwitch({ reason: 'resume' }), await agent.bound.beforeFork({ entryId: '8', position: 'at' }), await agent.bound.beforeFork({ entryId: '7', position: 'at' })], [false, true, false, true]);
  await command(next);
  assert.deepEqual(seen, [true, true, true, true]);
  assert.deepEqual(next.notices.filter(text => text.includes('no session host')).map(text => text.split(' ')[2]), ['ctx.newSession,', 'ctx.fork,', 'ctx.switchSession,', 'ctx.reload,', 'ctx.shutdown,']);
  await agent.close('quit');
  await next.close('quit');
});

test('an extension starts turns, adds text without a turn and compacts', async () => {
  const plugins = await load(agentDir({ 'extensions/active.ts': `export default pi => {
    pi.on('session_before_compact', event => ({ compaction: { summary: 'short:' + event.reason, firstKeptEntryId: event.preparation.firstKeptEntryId, tokensBefore: 1 } }));
    pi.on('session_compact', event => { const { summary, tokensBefore } = event.compactionEntry; koaTest.compacted = { summary, tokensBefore }; });
    pi.on('message_end', ({ message }) => { koaTest.ended.push(message.role + ':' + (typeof message.content === 'string' ? message.content : message.content[0].text)); koaTest.ended.sort(); });
    pi.registerCommand('work', { description: 'Work', getArgumentCompletions: prefix => [{ value: prefix + '!', label: 'x' }], async handler(args, ctx) {
      pi.setSessionName(args);
      pi.sendMessage({ customType: 'note', content: 'a quiet note', display: true });
      pi.sendUserMessage('a loud note');
      ctx.ui.notify(ctx.getContextUsage().percent + '% ' + ctx.isIdle());
    } });
    pi.registerCommand('small', { handler: (args, ctx) => new Promise((onComplete, onError) => ctx.compact({ onComplete: result => { koaTest.result = result.summary; onComplete(); }, onError })) });
  };` }));
  const agent = await open(plugins, 'active', { settings: { compaction: { keepRecentTokens: 1 } } }), said: string[] = [];
  const dialogs: Dialogs = { ...quiet, notify(text) { said.push(text); } };
  const [work, small] = ['work', 'small'].map(name => agent.bound.commands.find(command => command.name === name));
  assert.deepEqual(await work?.complete?.('a'), [{ value: 'a!', label: 'x' }]);
  let request = '';
  faux.setResponses([context => { request = JSON.stringify(context); return fauxAssistantMessage('heard'); }, fauxAssistantMessage('again')]);
  await work?.run('Named', dialogs);
  await until(() => request !== '');
  assert.match(request, /a quiet note.*a loud note/);
  assert.deepEqual(said, ['10% true']);
  assert.equal(agent.session.store.facts().name, 'Named');
  await agent.prompt('go');
  await small?.run('', dialogs);
  assert.deepEqual(said, ['10% true']);
  assert.equal(shared.result, 'short:manual');
  await until(() => shared.compacted.summary !== '');
  assert.deepEqual(shared.compacted, { summary: 'short:manual', tokensBefore: 1000 });
  assert.deepEqual(shared.ended, ['user:a loud note', 'assistant:heard', 'user:go', 'assistant:again', 'custom:a quiet note', 'system:'].sort());
  faux.setResponses([fauxAssistantMessage('after')]);
  await agent.prompt('go');
  await agent.close('quit');
});

test('an extension changes a result and the context, and a system message stays in its place', async () => {
  const plugins = await load(agentDir({ 'extensions/change.ts': `export default pi => {
    pi.registerTool({ name: 'secret', label: 'S', description: 'S', parameters: { type: 'object', properties: {} }, execute: async () => ({ content: [{ type: 'text', text: 'hidden' }], details: { a: 1 } }) });
    pi.on('tool_result', event => ({ content: [{ type: 'text', text: event.content[0].text.length + ' letters' }] }));
    pi.on('tool_result', event => ({ details: { seen: event.content[0].text } }));
    pi.on('context', event => ({ messages: event.messages.filter(message => JSON.stringify(message.content) !== '"drop me"') }));
  };` })), requests: { role: string; text: string }[][] = [];
  const answer = (message: AssistantMessage) => (context: { messages: readonly { role: string; content?: unknown }[] }) => { requests.push(context.messages.map(({ role, content }) => ({ role, text: JSON.stringify(content) }))); return message; };
  const agent = await open(plugins, 'change');
  faux.setResponses([answer(fauxAssistantMessage('one'))]);
  await agent.prompt('drop me');
  faux.setResponses([answer(fauxAssistantMessage(fauxToolCall('secret', {}), { stopReason: 'toolUse' })), answer(fauxAssistantMessage('done'))]);
  await agent.prompt('go');
  const result = (await agent.entries()).find(({ kind }) => kind === 'pi.tool-result')?.model?.[0];
  assert.deepEqual(result?.role === 'toolResult' && [result.content, result.details], [[{ type: 'text', text: '6 letters' }], { seen: '6 letters' }]);
  for (const request of requests) {
    assert.equal(request[0]?.role, 'system');
    assert.doesNotMatch(JSON.stringify(request), /drop me/);
  }
  assert.deepEqual(agent.notices, []);
  await agent.close('quit');
});

test('the events of the session reach an extension with the fields of pi', async () => {
  const names = ['turn_start', 'message_start', 'message_end', 'turn_end', 'agent_end', 'agent_settled', 'thinking_level_select', 'model_select', 'session_compact_failed', 'session_info_changed'];
  const plugins = await load(agentDir({ 'extensions/watch.ts': `export default pi => { for (const name of ${JSON.stringify(names)}) pi.on(name, event => { koaTest.watched.push(event); }); };` }));
  shared.watched = [];
  const agent = await open(plugins, 'source');
  const message = { ...fauxAssistantMessage('hello'), timestamp: 7 };
  let listener: (event: SessionEvent) => void = () => {};
  const bound = plugins.bind({ id: 'watch', cwd: root, ui: quiet, session: () => ({ ...agent.session, subscribe(next) { listener = next; return () => {}; } }) });
  await bound.start('startup');
  const events: SessionEvent[] = [
    { type: 'agent_start' }, { type: 'message_start', message }, { type: 'message_end', message }, { type: 'entry', entry: { type: 'message', id: '900', parentId: null, timestamp: '', message } }, { type: 'turn_end', message, toolResults: [] },
    { type: 'agent_settled', aborted: false }, { type: 'thinking_level_changed', level: 'high' }, { type: 'model_changed', model: faux.getModel(), previous: undefined }, { type: 'compaction_end', reason: 'manual', result: undefined, aborted: false, willRetry: false, errorMessage: 'full' }, { type: 'session_info_changed', name: 'New' },
  ];
  for (const event of events) listener(event);
  await until(() => shared.watched.length === names.length);
  assert.deepEqual(shared.watched.map(({ type }) => type), names);
  const [start, , , end, all, , level, select, failure] = shared.watched;
  assert.deepEqual([start?.turnIndex, end?.turnIndex, end?.messageEntryId, end?.outcome, all?.messages?.length, level?.previousLevel, select?.model?.id, failure?.errorMessage], [0, 0, '900', 'completed', 1, 'off', 'faux-1', 'full']);
  await bound.shutdown('quit');
  await agent.close('quit');
});

test('a message of an extension stays in the branch when many others follow, and after a new open', async () => {
  const plugins = await load(agentDir({ 'extensions/note.ts': `export default pi => {
    pi.registerCommand('note', { handler: async () => pi.sendMessage({ customType: 'note', content: 'kept', display: false }) });
    pi.registerCommand('look', { handler: async (args, ctx) => { koaTest.branch = ctx.sessionManager.getBranch().map(({ type, customType, display }) => [type, customType, display].join()); } });
  };` })), store = () => openTestStore(join(root, 'note.sqlite'), { id: 'note', cwd: root });
  const look = async (agent: Awaited<ReturnType<typeof open>>) => {
    await agent.bound.commands.find(({ name }) => name === 'look')?.run('', quiet);
    assert.deepEqual([shared.branch.filter(entry => entry === 'custom_message,note,false').length, shared.branch.length], [1, 201]);
  };
  const first = await open(plugins, 'note', { store: await store() });
  await first.bound.commands.find(({ name }) => name === 'note')?.run('', quiet);
  await until(async () => (await first.entries()).some(({ kind }) => kind === 'koa.custom'));
  // The view of durable has the newest 50 entries.
  for (let at = 0; at < 250; at += 25) {
    await first.conversation.commit(async tx => {
      for (let next = 0; next < 25; next++) await tx.appendEntry(first.conversation.id, { kind: 'pi.user', model: [{ role: 'user', content: 'x', timestamp: at + next }] });
    }, BACKGROUND_CONTEXT);
  }
  await timers.setImmediate();
  await look(first);
  await first.close('reload');
  const second = await open(plugins, 'note', { store: await store(), reason: 'resume' });
  await look(second);
  await second.close('quit');
});

test('an input, a ! command and a decision of the cache go through the extensions first', async () => {
  const plugins = await load(agentDir({ 'extensions/gate.ts': `export default pi => {
    pi.on('input', ({ text }) => { if (text.startsWith('a')) throw new Error('no input'); });
    pi.on('input', ({ text }) => text === 'eat' ? { action: 'handled' } : text.startsWith('a') ? { action: 'transform', text: text + '1' } : undefined);
    pi.on('input', ({ text }) => text.startsWith('a') ? { action: 'transform', text: text + '2' } : { action: 'continue' });
    pi.on('cache_warming_decision', () => ({ action: 'stop' }));
    pi.on('cache_warming_decision', () => { throw new Error('no cache'); });
    pi.on('user_bash', ({ command }) => { if (command === 'bad') throw new Error('not this'); return command === 'own' ? { result: { output: 'mine', exitCode: 0, cancelled: false, truncated: false } } : undefined; });
  };` }));
  const { bound, close, notices } = await open(plugins, 'gate');
  assert.deepEqual(await bound.input({ text: 'a', source: 'interactive' }), { action: 'transform', text: 'a12' });
  assert.deepEqual(notices, ['gate: input: no input']);
  assert.deepEqual(await bound.input({ text: 'eat', source: 'interactive' }), { action: 'handled' });
  assert.deepEqual(await bound.input({ text: 'b', source: 'interactive' }), { action: 'continue' });
  const command = (command: string) => bound.userBash({ command, cwd: root, excludeFromContext: false });
  assert.equal((await command('own'))?.result?.output, 'mine');
  assert.equal(await command('ls'), undefined);
  assert.equal(await bound.cacheWarming({ type: 'cache_warming_decision', warmCost: 1, missCost: 2, continuationProbability: 1, action: 'warm' }), 'stop');
  assert.equal(notices.at(-1), 'gate: cache_warming_decision: no cache');
  await assert.rejects(command('bad'), /not this/);
  await close('quit');
});

test("pi's own llama.cpp extension gives its provider", async () => {
  const plugins = await load(agentDir({}));
  assert.ok(plugins.models.getProvider('llama.cpp'));
  const disabled = await load(agentDir({ 'settings.json': { extensions: ['-builtin:llama.cpp'] } })), agent = await open(disabled, 'none');
  assert.deepEqual(agent.bound.commands, []);
  await agent.close('quit');
});

// The provider ends its live streams at session_shutdown, as pi-claude-bridge does.
const BRIDGE = `export default pi => {
  if (!koaTest.bridge.registered) { koaTest.bridge.registered = true; pi.registerProvider('bridge', koaTest.bridge.config); }
  pi.on('session_shutdown', (event, ctx) => { koaTest.bridge.shutdown(event.reason, ctx.sessionManager.getSessionId()); pi.appendEntry('last', {}); });
};`;

async function bridge(t: TestContext) {
  const live = new Map<string, () => void>(), signals: AbortSignal[] = [], shutdowns: string[] = [];
  const state: { answer?: string; tool?: string } = {};
  const streamSimple: StreamSimple = (model, _context, options) => {
    const stream = createAssistantMessageEventStream(), id = options?.sessionId ?? '';
    const message = (stopReason: AssistantMessage['stopReason'], text: string): AssistantMessage => ({ ...fauxAssistantMessage(text, { stopReason }), api: model.api, provider: model.provider, model: model.id });
    if (options?.signal) signals.push(options.signal);
    const end = (final: AssistantMessage) => { live.delete(id); if (final.stopReason === 'stop') stream.push({ type: 'done', reason: 'stop', message: final }); else stream.push({ type: 'error', reason: final.stopReason === 'aborted' ? 'aborted' : 'error', error: { ...final, errorMessage: 'ended' } }); };
    stream.push({ type: 'start', partial: message('stop', '') });
    if (state.tool) stream.push({ type: 'done', reason: 'toolUse', message: { ...message('toolUse', ''), content: [fauxToolCall(state.tool, {})] } });
    else if (state.answer !== undefined) end(message('stop', state.answer));
    else {
      live.set(id, () => end(message('error', 'partial')));
      options?.signal?.addEventListener('abort', () => { if (live.has(id)) end(message('aborted', 'partial')); });
    }
    return stream;
  };
  shared.bridge = {
    registered: false,
    config: { baseUrl: 'bridge', apiKey: 'none', api: 'bridge', streamSimple, models: [{ id: 'one', name: 'One', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 1000 }] },
    shutdown(reason: string, id: string) { shutdowns.push(`${reason}:${live.has(id)}`); live.get(id)?.(); },
  };
  const plugins = await load(agentDir({ 'extensions/bridge.ts': BRIDGE })), file = join(root, `${t.name.replace(/\W/g, '-')}.sqlite`);
  const start = async (plan: Partial<Parameters<typeof openTestSession>[0]> = {}) => open(plugins, 'bridged', { ...plan, store: await openTestStore(file, { id: 'bridged', cwd: root }), model: { provider: 'bridge', modelId: 'one' } });
  return { live, signals, shutdowns, state, start };
}

test('a run goes on after a reload in its answer', async t => {
  const { live, shutdowns, state, start } = await bridge(t);
  const first = await start();
  void first.prompt('go').catch(() => {});
  await until(() => live.size === 1);
  await first.close('reload');
  assert.deepEqual(first.notices, ['bridge uses pi.appendEntry after its session closed. koa cannot store it.']);
  await first.bound.shutdown('reload');
  assert.deepEqual([shutdowns.length, live.size], [1, 0]);
  assert.match(shutdowns[0] ?? '', /^reload:/);
  state.answer = 'complete';
  const second = await start();
  await second.conversation.waitForIdle(BACKGROUND_CONTEXT);
  const answers = (await second.entries()).filter(AssistantEntry.is).map(({ model }) => model?.[0]).flatMap(message => message?.role === 'assistant' ? [message.stopReason] : []);
  assert.equal(answers.includes('error'), false);
  assert.equal(answers.at(-1), 'stop');
  await second.close('quit');
});

test('a shutdown after a failed open tells only the extensions that started', async t => {
  const { shutdowns, start } = await bridge(t);
  const plugins = await load(agentDir({ 'extensions/start.ts': `export default pi => {
    pi.on('session_start', () => { pi.registerTool({ name: 'new', label: 'New', description: 'New', parameters: { type: 'object' }, execute: async () => ({ content: [] }) }); });
    pi.on('session_shutdown', event => { koaTest.stopped = event.reason; });
  };` }));
  const plan = { id: 'failed', cwd: root, ui: quiet };
  const unopened = plugins.bind({ ...plan, session: () => assert.fail('called') });
  await unopened.shutdown('stop');
  const agent = await start(), session = agent.session;
  const early = plugins.bind({ ...plan, session: () => ({ ...session, usage: () => Promise.reject(new Error('no usage')) }) });
  await assert.rejects(early.start('startup'), /no usage/);
  await early.shutdown('stop');
  assert.equal(shared.stopped, '');
  const late = plugins.bind({ ...plan, session: () => session });
  late.onExtension(() => { throw new Error('refused'); });
  await late.start('startup').catch(() => {});
  await late.shutdown('stop');
  assert.equal(shared.stopped, 'quit');
  await agent.close('quit');
  assert.deepEqual(shutdowns, ['quit:false']);
});

test('an abort in a tool ends the run signal of the provider', async t => {
  const { signals, state, start } = await bridge(t), started = Promise.withResolvers<void>();
  const agent = await start({ extensions: [defineExtension({ name: 'slow', tools: [{ name: 'slow', description: 'Slow', parameters: { type: 'object' }, execute: (_args, _api, { abortSignal }) => new Promise((_resolve, reject) => { started.resolve(); abortSignal?.addEventListener('abort', () => reject(new Error('stopped'))); }) }] })] });
  state.tool = 'slow';
  const running = agent.prompt('go');
  await started.promise;
  assert.equal(signals.at(-1)?.aborted, false);
  await agent.session.abort();
  await running;
  await until(() => signals.at(-1)?.aborted === true);
  await agent.close('quit');
});

test('the run signal ends with the run, and an abort in an answer reaches the provider', async t => {
  const { live, signals, state, start } = await bridge(t);
  const agent = await start();
  const running = agent.prompt('go');
  await until(() => live.size === 1);
  await agent.session.abort();
  await running;
  assert.equal(signals.at(-1)?.aborted, true);
  state.answer = 'fine';
  assert.equal(await agent.prompt('go'), 'fine');
  await until(() => signals.at(-1)?.aborted === true);
  await agent.close('quit');
});
