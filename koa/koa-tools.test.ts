import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { AssistantMessage, Message, Model, SystemMessage, ToolCall } from '@earendil-works/pi-ai';
import { createProvider } from '@earendil-works/pi-ai/models';
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream';
import { CodemodeSandbox } from '@earendil-works/pi-codemode';
import { createAgentSession, createCodemodeExtension, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import { createRegistry, defineExtension, Harness, MemoryStorage, type Conversation, type Extension } from '@earendil-works/pi-durable';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { createNodePhotonImages } from '@earendil-works/pi-durable/images/node';
import { imageInfo } from './koa-image.ts';
import { agentTools, codemodeInstaller, promptExtension, type PromptedTool } from './koa-tools.ts';
import { contentText } from './text.ts';
import { koaDirs } from './koa-sdk.ts';

type Settings = Parameters<typeof SettingsManager.inMemory>[0];
type Remote = NonNullable<Parameters<typeof promptExtension>[0]['prompt']['context']>;
type Call = { name: string; arguments: ToolCall['arguments'] };
const ctx = BACKGROUND_CONTEXT;
const images = await createNodePhotonImages({ worker: false });
const bash = { name: 'bash', description: 'Run a command', parameters: { type: 'object' as const, properties: { command: { type: 'string' } } }, promptSnippet: 'Execute\n bash commands', promptGuidelines: ['Never sleep.', 'Rule of a tool.'] };
const extra = { name: 'extra', description: 'More', parameters: { type: 'object' as const, properties: {} }, promptSnippet: 'Do more', promptGuidelines: ['Rule of a tool.', 'Use extra.'] };
const prompt = { guidelines: ['Never sleep.', 'Rule of koa.'], sections: { runtime: 'The runtime is a fake.' } };

function scripted(calls: Call[]) {
  const requests: Message[][] = [];
  const stream = (model: Model<string>, { messages }: { messages: Message[] }) => {
    const out = createAssistantMessageEventStream(), call = calls[requests.length];
    requests.push(structuredClone(messages));
    const message: AssistantMessage = {
      role: 'assistant', api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), stopReason: call ? 'toolUse' : 'stop',
      content: call ? [{ type: 'toolCall', id: `call-${requests.length}`, ...call }] : [{ type: 'text', text: 'Done' }],
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    };
    out.push({ type: 'start', partial: message }); out.push({ type: 'done', reason: call ? 'toolUse' : 'stop', message }); out.end();
    return out;
  };
  const model = (id: string, name: string) => ({ id, name, api: 'script', provider: 'script', baseUrl: 'http://localhost:0', reasoning: false, input: ['text' as const, 'image' as const], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: 1000 });
  return { requests, provider: createProvider({
    id: 'script', auth: { apiKey: { name: 'script', resolve: async () => ({ auth: { apiKey: 'none' } }) } }, api: { stream, streamSimple: stream }, models: [model('one', 'Model One'), model('two', 'two')],
  }) };
}

async function place(t: TestContext, files: Record<string, string | Buffer> = {}) {
  const dir = await realpath(await mkdtemp('/tmp/koa-tools-')), dirs = koaDirs({}, dir), cwd = join(dir, 'work');
  t.after(() => rm(dir, { recursive: true, force: true }));
  await Promise.all([mkdir(dirs.config, { recursive: true }), mkdir(cwd)]);
  for (const [path, content] of Object.entries(files)) { await mkdir(dirname(join(dir, path)), { recursive: true }); await writeFile(join(dir, path), content); }
  return { dirs, cwd };
}
type Place = Awaited<ReturnType<typeof place>>;

async function start({ dirs, cwd }: Place, settings: Settings, calls: Call[]) {
  const { requests, provider } = scripted(calls), models = await ModelRuntime.create({ authPath: join(dirs.config, 'auth.json'), modelsPath: join(dirs.config, 'models.json') });
  models.registerNativeProvider(provider);
  const settingsManager = SettingsManager.inMemory(settings);
  const loader = new DefaultResourceLoader({ cwd, agentDir: dirs.config, settingsManager, noExtensions: true, extensionFactories: [createCodemodeExtension(), pi => {
    for (const tool of [bash, extra]) pi.registerTool({ ...tool, label: tool.name, execute: async () => ({ content: [], details: undefined }) });
    pi.on('before_agent_start', ({ systemPromptOptions }) => { systemPromptOptions.promptGuidelines.push(...prompt.guidelines); Object.assign(systemPromptOptions.sections, prompt.sections); });
  }] });
  await loader.reload();
  return { requests, models, settingsManager, loader };
}

async function onPi(t: TestContext, at: Place, settings: Settings, calls: Call[] = []) {
  const { requests, models, settingsManager, loader } = await start(at, settings, calls);
  const { session } = await createAgentSession({ cwd: at.cwd, agentDir: at.dirs.config, model: models.getModel('script', 'one'), modelRuntime: models, sessionManager: SessionManager.inMemory(at.cwd), settingsManager, resourceLoader: loader });
  t.after(() => session.dispose());
  await session.bindExtensions({ mode: 'rpc' });
  await session.prompt('Go');
  return requests;
}

async function onDurable(t: TestContext, at: Place, settings: Settings, calls: Call[] = [], { routed, codemode, models: names = ['one'], context, play, extensions = [] }: { routed?: Extension[]; codemode?: boolean | 'late'; models?: string[]; context?: Remote; extensions?: Extension[]; play?(root: Conversation, requests: Message[][]): Promise<void> } = {}) {
  const { requests, models, settingsManager, loader } = await start(at, settings, calls), registry = createRegistry(), sandbox = new CodemodeSandbox(), reports: unknown[] = [];
  const append = loader.getAppendSystemPrompt().join('\n\n'), system = loader.getSystemPrompt();
  const { install, offer } = await codemodeInstaller({ registry, settings: settingsManager, sandbox });
  const files = { files: loader.getAgentsFiles().agentsFiles, skills: loader.getSkills().skills, append, ...(system ? { system } : {}) };
  install(await promptExtension({ ...at, settings: settingsManager, prompt: { ...prompt, ...(context ? { context } : {}) }, models, context: () => files }));
  const tools: PromptedTool[] = [bash, extra].map(tool => ({ ...tool, execute: async () => ({}) }));
  for (const extension of [...agentTools({ cwd: at.cwd, settings: settingsManager, images, routed }), defineExtension({ name: 'test', tools }), ...extensions]) install(extension);
  offer(codemode === true);
  const harness = await Harness.open(new MemoryStorage(), { models, registry, env: () => new NodeExecutionEnv({ cwd: at.cwd }), onReport: ({ error }) => reports.push(error) }, ctx);
  t.after(async () => { await harness.close(ctx); assert.deepEqual(reports, []); });
  const root = await harness.root(ctx);
  if (play) { await root.configure({ model: { provider: 'script', modelId: 'one' } }, ctx); await play(root, requests); return requests; }
  for (const [at, modelId] of names.entries()) {
    if (at && codemode === 'late') { offer(true); install(defineExtension({ name: 'test', tools: [...tools, { ...tools[1], name: 'later' }] })); }
    await root.configure({ model: { provider: 'script', modelId } }, ctx);
    await (await root.submit({ type: 'input', content: 'Go' }, ctx)).wait(ctx);
  }
  return requests;
}

const systems = (messages: Message[] | undefined): SystemMessage[] => (messages ?? []).filter(message => message.role === 'system');
const sections = (messages: Message[] | undefined) => systems(messages).flatMap(message => Object.entries(message.sections ?? {}));
const offered = (messages: Message[] | undefined) => systems(messages).flatMap(message => message.toolsAdded ?? []);
const results = (messages: Message[] | undefined) => (messages ?? []).filter(message => message.role === 'toolResult');

const FILES = {
  '.config/koa/AGENTS.md': 'Global rules', 'work/AGENTS.md': 'Rules of the project',
  '.config/koa/skills/dive/SKILL.md': '---\nname: dive\ndescription: Dive deep\n---\nHold your breath.',
};

for (const [name, files, settings] of [
  ['the default tools', FILES, {}],
  ['SYSTEM.md and APPEND_SYSTEM.md', { ...FILES, '.config/koa/SYSTEM.md': 'You are a fish.', '.config/koa/APPEND_SYSTEM.md': 'Swim.' }, {}],
  ['other default tools', FILES, { defaultTools: ['+ls', '+grep', '+find', '-write', '-read'] }],
] satisfies [string, Record<string, string>, Settings][]) test(`the prompt and the tools are those of pi: ${name}`, async t => {
  const at = await place(t, files), [pi] = await onPi(t, at, settings), [durable] = await onDurable(t, at, settings);
  assert.ok(sections(pi).some(([key]) => key === 'skills'));
  // koa does not name the documents of pi.
  assert.deepEqual(sections(durable), sections(pi).filter(([key]) => key !== 'docs'));
  const shape = (messages: Message[] | undefined) => offered(messages).map(({ name, description }) => ({ name, description })).toSorted((a, b) => a.name.localeCompare(b.name));
  assert.deepEqual(shape(durable), shape(pi));
});

for (const [name, defaultTools] of [['read', ['+codemode', '+ls']], ['no reader', ['+codemode', '-read', '-bash']]] satisfies [string, string[]][]) test(`codemode.mode "only" gives the prompt and the tools of pi: ${name}`, async t => {
  const at = await place(t, FILES), settings = { defaultTools, codemode: { mode: 'only' as const } };
  const script = [{ name: 'codemode', arguments: { code: 'return await tools.write({ path: "a.txt", content: "a" })' } }];
  const pi = await onPi(t, at, settings, script), durable = await onDurable(t, at, settings, script);
  const others = (messages: Message[] | undefined) => sections(messages).filter(([key]) => key !== 'codemode' && key !== 'docs');
  assert.deepEqual(others(durable[0]), others(pi[0]));
  assert.deepEqual([offered(durable[0]), offered(pi[0])].map(tools => tools.map(({ name }) => name)), [['codemode'], ['codemode']]);
  // read resolves to an image without a note in durable.
  const listed = (messages: Message[] | undefined) => (sections(messages).find(([key]) => key === 'codemode')?.[1] ?? '').replace(/<\/?codemode>/g, '').split(/^(?=### )/m).map(part => part.replace(/; note: string|; "?note"?: string/, '').trim()).filter(Boolean).toSorted();
  assert.deepEqual(listed(durable[0]), listed(pi[0]));
  for (const requests of [pi, durable]) assert.match(contentText(results(requests[1])[0]?.content ?? '', '\n'), /Successfully wrote to a\.txt/);
});

test('codemode comes when a server needs it, and in the mode "only" it takes the other tools from the model', async t => {
  const at = await place(t), names = (tools: { name: string }[]) => tools.map(({ name }) => name).toSorted().join();
  for (const [mode, declared] of [['on', 'bash,codemode,edit,extra,later,read,write'], ['only', 'codemode']] as const) {
    const requests = await onDurable(t, at, { codemode: { mode } }, [], { codemode: 'late', models: ['one', 'one'] });
    assert.equal(names(getCurrentTools(requests[0] ?? [])), 'bash,edit,extra,read,write');
    assert.equal(names(getCurrentTools(requests[1] ?? [])), declared);
    assert.equal(/### `later`\nMore\n\n- Rule of a tool\.\n- Use extra\./.test(sections(requests[1]).findLast(([key]) => key === 'codemode')?.[1] ?? ''), mode === 'only');
  }
});

test('another model changes only the model section', async t => {
  const requests = await onDurable(t, await place(t, FILES), {}, [], { models: ['one', 'two'] });
  assert.deepEqual(systems(requests[1]).slice(systems(requests[0]).length).map(({ sections, toolsAdded }) => ({ sections, toolsAdded })), [
    { sections: { model: '<model>\nYou are powered by the model two (provider: script).\n</model>' }, toolsAdded: undefined },
  ]);
});

test('the results of the tools are those of pi', async t => {
  const files = { 'work/a.txt': 'one\ntwo\nthree\n', 'work/long.txt': 'line\n'.repeat(3000) }, settings = { defaultTools: ['+ls', '+grep', '+find'] };
  const calls: Call[] = [
    { name: 'read', arguments: { path: 'a.txt' } }, { name: 'read', arguments: { path: 'long.txt' } }, { name: 'edit', arguments: { path: 'a.txt', edits: [{ oldText: 'two', newText: 'zwei' }] } },
    { name: 'write', arguments: { path: 'new/b.txt', content: 'b' } }, { name: 'ls', arguments: {} }, { name: 'ls', arguments: { path: 'none' } },
    // Without rg and fd both sides give the same error.
    { name: 'grep', arguments: { pattern: 'zwei' } }, { name: 'find', arguments: { pattern: '*.txt' } },
  ];
  const read = async (run: typeof onPi | typeof onDurable) => {
    const at = await place(t, files);
    return results((await run(t, at, settings, calls)).at(-1)).map(({ toolName, content, details, isError }) => ({
      toolName, isError, details, text: contentText(content, '\n').replaceAll(at.cwd, 'CWD').replace(/\n*<harness>\n\[\w+\] ([^]*)\n<\/harness>$/, '\n$1').replace(/\n+\[?(Showing lines [^\]]*?)\]?$/, '\n$1').trim(),
    }));
  };
  // pi keeps the cut text a second time in details.truncation.content, and gives an error empty details.
  const plain = (value: unknown) => JSON.parse(JSON.stringify(value, (key, value) => key === 'content' || key === 'details' && !Object.keys(value ?? {}).length ? undefined : value));
  const pi = await read(onPi);
  assert.equal(pi.length, calls.length);
  assert.deepEqual(plain(await read(onDurable)), plain(pi));
});

function png(width: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]), out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length); body.copy(out, 4); out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const header = Buffer.from([0, 0, 0, 0, 0, 0, 0, 1, 8, 0, 0, 0, 0]);
  header.writeUInt32BE(width);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(Buffer.alloc(width + 1))), chunk('IEND', Buffer.alloc(0))]);
}

for (const [name, images, width] of [['resized', {}, 2000], ['whole', { autoResize: false }, 3000], ['blocked', { blockImages: true }, undefined]] satisfies [string, NonNullable<Settings>['images'], number | undefined][])
  test(`an image of read is ${name}`, async t => {
    const requests = await onDurable(t, await place(t, { 'work/a.png': png(3000) }), { images }, [{ name: 'read', arguments: { path: 'a.png' } }]);
    const [result] = results(requests[1]), image = result?.content.find(block => block.type === 'image');
    assert.equal(image && imageInfo(Buffer.from(image.data, 'base64'))?.width, width);
    assert.equal(contentText(result?.content ?? '', '\n').includes('Image reading is disabled.'), width === undefined);
  });

test('scripts reach the offered tools, and codemode is offered only for MCP servers or by the settings', async t => {
  const script = [{ name: 'codemode', arguments: { code: 'return ALL_TOOLS.map(tool => tool.name).sort().join()' } }], at = await place(t);
  assert.ok(!offered((await onDurable(t, at, {}))[0]).some(({ name }) => name === 'codemode'));
  for (const [settings, codemode] of [[{}, true], [{ defaultTools: ['+codemode'] }, false]] as const) {
    const requests = await onDurable(t, at, { ...settings, defaultTools: 'defaultTools' in settings ? [...settings.defaultTools] : undefined }, script, { codemode });
    assert.match(contentText(results(requests[1])[0]?.content ?? '', '\n'), /bash,edit,extra,read,write/);
    assert.match(sections(requests[0]).find(([key]) => key === 'tools')?.[1] ?? '', /- codemode: Run JavaScript/);
  }
});

test('a runtime brings its own search tools, offered as on the host', async t => {
  const routed = [defineExtension({ name: 'koa.runtime', tools: ['grep', 'ls'].map(name => ({ name, description: `Remote ${name}`, parameters: { type: 'object' }, execute: async () => ({}) })) })];
  const [request] = await onDurable(t, await place(t), { defaultTools: ['+ls'] }, [], { routed });
  assert.deepEqual(offered(request).flatMap(({ name, description }) => ['grep', 'find', 'ls'].includes(name) ? [description] : []), ['Remote ls']);
  assert.match(sections(request).find(([key]) => key === 'tools')?.[1] ?? '', /- ls: List directory contents/);
});

for (const [name, routed] of [['no routed extension', []], ['a routed extension with only a hook', [defineExtension({ name: 'koa.refused', hooks: [] })]]] satisfies [string, Extension[]][]) test(`the host keeps its search tools: ${name}`, async t => {
  const at = await place(t, { 'work/a.txt': 'one' }), requests = await onDurable(t, at, { defaultTools: ['+grep', '+find', '+ls'] }, [{ name: 'ls', arguments: {} }], { routed });
  assert.deepEqual(offered(requests[0]).flatMap(({ name }) => ['grep', 'find', 'ls'].includes(name) ? [name] : []).toSorted(), ['find', 'grep', 'ls']);
  assert.equal(contentText(results(requests[1])[0]?.content ?? ''), 'a.txt');
});

const REMOTE = { contextFiles: [{ path: '/srv/AGENTS.md', content: 'Rules of the runtime' }], cwd: '/srv' };
const ask = async (root: Conversation) => (await root.submit({ type: 'input', content: 'Go' }, ctx)).wait(ctx);
const shownText = (messages: Message[] | undefined, wanted: string) => sections(messages).findLast(([key]) => key === wanted)?.[1] ?? '';

test('the context of a runtime is asked for at the first request, which waits for it, and is kept', async t => {
  const at = await place(t, FILES), late = Promise.withResolvers<typeof REMOTE>(), asked = Promise.withResolvers<void>();
  let calls = 0;
  const requests = await onDurable(t, at, {}, [], { context: () => { calls++; asked.resolve(); return late.promise; }, play: async (root, requests) => {
    assert.equal(calls, 0);
    const first = ask(root);
    await asked.promise;
    assert.equal(requests.length, 0);
    late.resolve(REMOTE);
    await first;
    await ask(root);
  } });
  assert.equal(calls, 1);
  assert.match(shownText(requests[0], 'project_context'), /Global rules[^]*Rules of the runtime/);
  assert.doesNotMatch(shownText(requests[0], 'project_context'), /Rules of the project/);
  assert.match(shownText(requests[0], 'cwd'), /\/srv/);
  assert.deepEqual(systems(requests[1]), systems(requests[0]));
});

test('without the context of the runtime a request has only the global files, and the next one asks again', async t => {
  const at = await place(t, FILES), answers: Remote[] = [() => { throw Error('no runtime'); }, async () => undefined, async () => REMOTE];
  const requests = await onDurable(t, at, {}, [], { context: signal => { const answer = answers.shift(); assert.ok(answer); return answer(signal); }, play: async root => { for (let turn = 0; turn < 4; turn++) await ask(root); } });
  assert.equal(answers.length, 0);
  for (const request of requests.slice(0, 2)) {
    assert.match(shownText(request, 'project_context'), /Global rules/);
    assert.doesNotMatch(shownText(request, 'project_context'), /Rules of the/);
    assert.ok(!sections(request).some(([key]) => key === 'cwd'));
  }
  for (const request of requests.slice(2)) {
    assert.match(shownText(request, 'project_context'), /Rules of the runtime/);
    assert.match(shownText(request, 'cwd'), /\/srv/);
  }
});

test('an abort ends the wait for the context of a runtime, and its late result serves the next request', async t => {
  const at = await place(t, FILES), late = Promise.withResolvers<typeof REMOTE>(), asked = Promise.withResolvers<AbortSignal>();
  let calls = 0;
  const requests = await onDurable(t, at, {}, [], { context: signal => { calls++; asked.resolve(signal); return late.promise; }, play: async (root, requests) => {
    const first = ask(root), signal = await asked.promise;
    await root.abort(ctx);
    await first;
    assert.ok(signal.aborted);
    assert.equal(requests.length, 0);
    const second = ask(root);
    late.resolve(REMOTE);
    await second;
  } });
  assert.equal(calls, 1);
  assert.equal(requests.length, 1);
  assert.match(shownText(requests[0], 'project_context'), /Rules of the runtime/);
});
