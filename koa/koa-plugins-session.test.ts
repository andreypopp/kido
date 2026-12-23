import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type AssistantMessage, type FauxResponseFactory, type Message } from '@earendil-works/pi-ai';
import type { Dialogs, SessionEvent } from './koa-contract.ts';
import { prompt, sessionFixture } from './koa-session-fixture.ts';
import { contentText } from './text.ts';
import { xdgEnv } from './koa-fake-provider.ts';
import { koaDirs } from './koa-sdk.ts';

process.env.PI_OFFLINE = '1';
const seen: unknown[] = [];
Reflect.set(globalThis, 'koaPluginsTest', seen);
const none = async () => undefined;
const quiet: Dialogs = { select: none, input: none, editor: none, confirm: async () => false, notify() {}, setStatus() {}, setEditorText() {} };
const settled = (event: SessionEvent) => event.type === 'agent_settled';

// The real loadPlugins(), loadContext() and openSession(), with one extension. `code` writes to `seen`.
async function open(t: TestContext, code: string, plan: { model?: string; files?: Record<string, string> } = {}) {
  const dir = await mkdtemp('/tmp/koa-plugins-'), dirs = koaDirs({}, dir);
  Object.assign(process.env, xdgEnv(dir));
  await mkdir(dirs.config, { recursive: true });
  await mkdir(join(dir, '.pi/extensions'), { recursive: true });
  await writeFile(join(dirs.config, 'settings.json'), '{"koa":{"memory":false}}');
  await writeFile(join(dir, '.pi/extensions/one.ts'), `const seen = globalThis.koaPluginsTest;\nexport default pi => {${code}};`);
  for (const [name, text] of Object.entries(plan.files ?? {})) { await mkdir(join(dir, name, '..'), { recursive: true }); await writeFile(join(dir, name), text); }
  const { loadPlugins } = await import('./koa-extensions.ts'), { loadContext } = await import('./koa-context.ts'), { loadSdk } = await import('./koa-sdk.ts');
  const faux = fauxProvider({ models: [{ id: 'faux-1', input: ['text', 'image'] }] });
  (await (await loadSdk()).modelRuntime()).registerNativeProvider(faux.provider);
  const plugins = await loadPlugins({ dirs, cwd: dir, trusted: true, projects: [] });
  assert.deepEqual(plugins.problems, []);
  seen.length = 0;
  const running = await sessionFixture(t, { dir, plan: { plugins, models: plugins.models, model: plan.model ?? 'faux/faux-1' }, parts: { loadContext } });
  const requests: Message[][] = [];
  const reply = (...messages: AssistantMessage[]) => faux.setResponses(messages.map((message): FauxResponseFactory => context => { requests.push([...context.messages]); return message; }));
  const run = async (text: string, ...messages: AssistantMessage[]) => {
    const from = running.events.length;
    reply(...messages);
    await running.session.submit(prompt(text));
    await running.until(settled, from);
  };
  const command = (name: string) => running.session.commands.find(command => command.name === name)?.run('', quiet);
  return { ...running, requests, reply, run, command };
}
const done = (text = 'done') => fauxAssistantMessage(text);
const calls = (name: string, args: object = {}) => fauxAssistantMessage(fauxToolCall(name, { ...args }), { stopReason: 'toolUse' });
const system = (messages: Message[] = []) => JSON.stringify(messages.filter(({ role }) => role === 'system'));

test('a virtual model gets its reasons, its state and the events of the provider', async t => {
  const { run, session, store, notices } = await open(t, `
    pi.registerVirtualModel({ provider: 'auto', id: 'pick', name: 'Pick', thinkingLevels: ['off'], route: ({ reason, state }, ctx) => { seen.push([reason, state ?? 0]); return { model: ctx.modelRegistry.find('faux', 'faux-1'), thinkingLevel: 'off', state: (state ?? 0) + 1 }; } });
    pi.on('before_provider_headers', ({ headers }) => { seen.push('headers'); headers.own = 'yes'; });
    pi.on('after_provider_response', ({ status }) => { seen.push(status); });
  `, { model: 'auto/pick' });
  await run('p', calls('bash', { command: 'true' }), done());
  await run('q', done());
  assert.deepEqual(seen.filter(Array.isArray), [['user', 0], ['continuation', 1], ['user', 2]]);
  assert.equal(seen.filter(item => item === 'headers').length, 3);
  assert.equal(seen.filter(item => item === 200).length, 3);
  assert.equal(session.model?.id, 'pick');
  assert.ok(session.model.contextWindow > 0);
  assert.deepEqual((await store.since(0)).flatMap(entry => entry.type === 'message' && entry.message.role === 'assistant' ? [entry.message.model] : []), ['faux-1', 'faux-1', 'faux-1']);
  assert.deepEqual(notices, []);
});

test('a plugin continues a run before it settles, and hears of the new run', async t => {
  const { session, events, until, reply, requests, notices } = await open(t, `
    let rounds = 0;
    for (const name of ['agent_start', 'turn_start', 'turn_end', 'agent_end', 'agent_settled']) pi.on(name, ({ type }) => { seen.push(type); });
    pi.on('agent_before_settle', () => { seen.push('before'); if (rounds++ === 0) return { continue: true, entries: [{ type: 'custom_message', customType: 'more', content: 'go on', display: true }] }; });
  `);
  reply(done('one'), done('two'));
  await session.submit(prompt('p'));
  await until(settled);
  await until(settled, events.findIndex(settled) + 1);
  for (let tries = 0; !seen.includes('agent_settled') && tries < 200; tries++) await new Promise(setImmediate);
  const round = ['agent_start', 'turn_start', 'turn_end', 'agent_end', 'before'];
  assert.deepEqual(seen, [...round, ...round, 'agent_settled']);
  assert.match(JSON.stringify(requests[1]), /go on/);
  assert.deepEqual(notices, []);
});

for (const [name, code] of Object.entries({
  'an agent_end handler waits': `pi.on('agent_end', wait); pi.on('agent_before_settle', () => { seen.push('late'); return { continue: true }; });`,
  'an agent_end handler waits after a turn_end that continues': `pi.on('turn_end', () => ({ continue: true })); pi.on('agent_end', wait);`,
  'an agent_before_settle handler waits and continues': `pi.on('agent_before_settle', async () => { await wait(); return { continue: true }; });`,
})) test(`a close while ${name} starts no run and gives no notice`, async t => {
  const gate = Promise.withResolvers<void>();
  Reflect.set(globalThis, 'koaPluginsGate', gate.promise);
  const { session, reply, requests, notices } = await open(t, `
    const wait = async () => { seen.push('waits'); await globalThis.koaPluginsGate; seen.push('goes on'); };
    pi.on('agent_settled', () => { seen.push('late'); });
    ${code}
  `);
  reply(done('one'), done('two'));
  await session.submit(prompt('p'));
  for (let tries = 0; !seen.includes('waits') && tries < 1000; tries++) await new Promise(setImmediate);
  await session.close('quit');
  gate.resolve();
  for (let tries = 0; tries < 50; tries++) await new Promise(setImmediate);
  assert.deepEqual([seen, notices, requests.length], [['waits', 'goes on'], [], 1]);
});

test('a tool that is off is closed for the model and for executeTool, until setActiveTools names it', async t => {
  const { run, command, requests, session, notices } = await open(t, `
    const tool = (name, more) => pi.registerTool({ name, label: name, description: 'The tool ' + name, parameters: { type: 'object', properties: {} }, execute: async () => ({ content: [{ type: 'text', text: 'ran ' + name }] }), ...more });
    tool('late', { defaultActive: false, promptSnippet: 'Snippet of late' });
    tool('other');
    tool('caller', { exposure: 'model-only', async execute(id, args, signal, update, ctx) {
      for (const name of ['late', 'other']) { const { isError, result } = await ctx.executeTool(name, {}); seen.push([name, isError, result.content[0]?.text]); }
      return { content: [{ type: 'text', text: 'called' }] };
    } });
    pi.registerCommand('swap', { handler: async () => { pi.setActiveTools([...pi.getActiveTools().filter(name => name !== 'other'), 'late']); } });
  `);
  await run('p', calls('caller'), done());
  assert.deepEqual(seen.map(item => Array.isArray(item) && item.slice(0, 2)), [['late', true], ['other', false]]);
  assert.doesNotMatch(system(requests[0]), /The tool late|Snippet of late/);
  await command('swap');
  for (let tries = 0; !session.tools.some(({ name, active }) => name === 'late' && active) && tries < 200; tries++) await new Promise(setImmediate);
  seen.length = 0;
  await run('q', calls('caller'), done());
  assert.deepEqual(seen.map(item => Array.isArray(item) && item.slice(0, 2)), [['late', false], ['other', true]]);
  assert.match(system(requests[2]), /The tool late/);
  assert.deepEqual(notices, []);
});

test('a changed system prompt counts for the run of its prompt only, and the message comes after the prompt', async t => {
  const { run, requests, store, notices } = await open(t, `
    pi.on('before_agent_start', ({ prompt, systemPrompt, systemPromptOptions }) => {
      seen.push(systemPrompt.length > 100);
      systemPromptOptions.promptGuidelines.push('Be kind.');
      if (prompt === 'one') return { systemPrompt: 'Only this.', message: { customType: 'fact', content: 'a fact', display: true } };
    });
  `);
  await run('one', calls('bash', { command: 'true' }), done());
  await run('two', done());
  assert.deepEqual(requests.map(messages => [system(messages).includes('Only this.'), system(messages).includes('Be kind.')]), [[true, false], [true, false], [false, true]]);
  assert.deepEqual(seen, [true, true]);
  assert.deepEqual((await store.since(0)).flatMap(entry => entry.type === 'custom_message' ? [contentText(entry.content)] : entry.type === 'message' && entry.message.role === 'user' ? [contentText(entry.message.content)] : []), ['one', 'a fact', 'two']);
  assert.deepEqual(notices, []);
});

test('a skill of resources_discover is in the prompt and in getCommands, and an image of sendMessage is in the request', async t => {
  const { run, command, requests, notices, until } = await open(t, `
    pi.on('resources_discover', () => ({ skillPaths: ['more/skills'] }));
    pi.registerCommand('show', { handler: async () => {
      seen.push(...pi.getCommands().filter(({ source }) => source === 'skill').map(({ name, sourceInfo }) => [name, sourceInfo.path]));
      pi.sendMessage({ customType: 'picture', content: [{ type: 'text', text: 'look' }, { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==' }], display: true });
    } });
  `, { files: { 'more/skills/lamp/SKILL.md': '---\nname: lamp\ndescription: About the lamp.\n---\nText.' } });
  await command('show');
  assert.ok(seen.some(item => Array.isArray(item) && item[0] === 'skill:lamp' && String(item[1]).endsWith('/more/skills/lamp/SKILL.md')));
  await until(event => event.type === 'entry' && event.entry.type === 'custom_message');
  await run('p', done());
  assert.match(system(requests[0]), /About the lamp\./);
  assert.ok(requests[0]?.some(({ role, content }) => role === 'user' && typeof content !== 'string' && content.some(({ type }) => type === 'image')));
  assert.deepEqual(notices, []);
});
