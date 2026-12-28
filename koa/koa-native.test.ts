import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, cp, mkdir, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import { setTimeout } from 'node:timers/promises';
import { dirname, join } from 'node:path';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { defineTool, hook, obj, section, ToolTask, type JsonValue } from './extension/index.ts';
import type { Agent, TreeOptions } from './koa-agents.ts';
import { askTrust } from './koa-context.ts';
import type { Dialogs } from './koa-contract.ts';
import { withInvocation } from './koa-native.ts';
import { loadPlugins } from './koa-plugins.ts';
import { nativeOf, sessionFixture } from './koa-session-fixture.ts';
import { call, children, eventually, open, prompt, treeFixture } from './koa-tree-fixture.ts';
import { contentText } from './text.ts';

process.env.PI_OFFLINE = '1';
const log: string[] = [];
Reflect.set(globalThis, 'koaNativeTest', log);

const code = (parts: string, options = '') => `import { defineTool, extension, hook, obj, ToolTask } from 'koa:extension';
const log = globalThis.koaNativeTest;
export default extension(koa => (${parts})${options});`;
const tool = (name: string, more = "replay: 'safe', ") => `defineTool({ name: '${name}', description: '', parameters: obj({}), ${more}execute: async () => ({ output: [{ type: 'text', text: '${name} of ' + (koa.parent ? 'kid' : 'root') }] }) })`;

// The root starts one child on 'go'. A prompt "use NAME" makes an agent call that tool.
async function hosted(t: TestContext, files: Record<string, string>, settings: object = {}) {
  const results: string[] = [], prompts: string[] = [], options: Partial<TreeOptions> = {};
  const f = await treeFixture(t, { options, settings: { koa: { memory: false, topics: { model: 'off' } }, ...settings }, answer: ({ text, role, context }) => {
    prompts.push(JSON.stringify(context.messages.filter(({ role }) => role === 'system')));
    if (role === 'toolResult') { results.push(text); return 'done'; }
    const [, source] = /^resume (\S+)/.exec(text) ?? [];
    if (source) return call('spawn_agent', { topic: 'Work', name: 'kid', task: 'wait', resume_from: source });
    const [, kind, child, cwd] = /^(spawn|nest) (\S+) ?(.*)/.exec(text) ?? [];
    if (child) return call('spawn_agent', { ...(kind === 'spawn' ? { topic: 'Work' } : {}), name: child, task: 'wait', ...(cwd ? { cwd } : {}) });
    if (text.startsWith('script ')) return call('codemode', { code: text.slice(7) });
    const [, name, command] = /^use (\S+) ?(.*)/.exec(text) ?? [];
    return name ? call(name, command ? { command, ...(name === 'async_bash' ? { name: 'job' } : {}) } : {}) : 'done';
  } });
  const faux = f.kit.loadPlugins;
  f.kit.loadPlugins = async plan => {
    const loaded = await loadPlugins(plan), { models } = await faux(plan);
    return { ...loaded, models };
  };
  for (const [name, text] of Object.entries(files)) {
    const file = join(f.dir, name.replace('CONFIG', f.dirs.config.slice(f.dir.length + 1)));
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, text);
  }
  const start = async (cwd = f.dir, reload = false, file = '') => {
    log.length = 0; results.length = 0;
    const started = await f.start(reload ? { type: 'continue' } : file ? { type: 'session', file } : { type: 'new' }, reload ? { KOA_RELOAD: '1' } : {}, cwd), { tree } = started;
    const say = async (agent: Agent, text: string) => {
      const before = results.length;
      await open(agent).submit(prompt(randomUUID(), text));
      await eventually(() => !open(agent).working && results.length > before, text);
      return results.at(-1);
    };
    const find = (name: string) => children(tree).find(agent => agent.name === name) ?? assert.fail(`no agent ${name}`);
    const spawn = async (name = 'kid', cwd = '', by = tree.root) => { await say(by, `${by === tree.root ? 'spawn' : 'nest'} ${name} ${cwd}`); await eventually(() => !open(find(name)).working, 'the child'); return find(name); };
    return { ...started, say, spawn, find };
  };
  return { ...f, prompts, start, options };
}

test('only the root gets -e, before the project guard, including when a child opens again', async t => {
  const f = await hosted(t, {
    '.koa/extensions/guard.ts': code(`{ tools: [${tool('guarded')}], hooks: [hook(ToolTask, { beforeTool({ name }) { if (name === 'one') log.push('guard'); } })] }`),
    'one.ts': code(`{ tools: [${tool('one')}], hooks: [hook(ToolTask, { beforeTool({ name }) { if (name === 'one') log.push('one'); } })] }`),
    'conflict.ts': code(`{ tools: [${tool('guarded')}, ${tool('extra')}] }`),
  }, { defaultProjectTrust: 'always' });
  const one = join(f.dir, 'one.ts'), conflict = join(f.dir, 'conflict.ts');
  f.options.invocation = { named: one, target: one };
  const first = await f.start();
  assert.equal(await first.say(first.tree.root, 'use one'), 'one of root');
  assert.deepEqual(log, ['one', 'guard']);
  const check = (child: Agent) => assert.deepEqual(['guarded', 'one'].map(name => toolsOf(child).includes(name)), [true, false]);
  check(await first.spawn());
  await first.tree.close('reload');
  const next = await f.start(f.dir, true);
  check(next.find('kid'));
  assert.ok(toolsOf(next.tree.root).includes('one'));
  await next.tree.close('quit');
  f.options.invocation = { named: conflict, target: conflict };
  const last = await f.start();
  assert.deepEqual(['guarded', 'extra'].map(name => toolsOf(last.tree.root).includes(name)), [true, false]);
  assert.ok(f.said.includes('The extension --extension did not load: the tool guarded exists already.'));
});

test('-e checks the source and its target independently of cwd, and gives no trust to a project', async t => {
  const marker = `${code('{}')}\nlog.push(import.meta.filename);`;
  const f = await hosted(t, {
    'project/.koa/extensions/guard.ts': marker, 'project/nested/code.ts': marker, 'other/.pi/settings.json': '{}', 'other/deep/file.ts': marker,
    'outside.ts': marker, 'sibling.ts': marker, 'CONFIG/extensions/user.ts': code('{}'),
    'provider.ts': code('{}', ', { providers: { forbidden: {} } }'),
  });
  const project = join(f.dir, 'project'), outside = join(f.dir, 'outside.ts'), sdk = f.kit.library;
  await symlink(outside, join(project, 'link.ts'));
  await symlink('project/link.ts', join(f.dir, 'chain.ts'));
  await symlink('..', join(project, 'back'));
  await symlink('project/back', join(f.dir, 'chain-dir'));
  await symlink(outside, join(project, 'nested/alias.ts'));
  await symlink(join(project, 'nested'), join(f.dir, 'through'));
  await symlink(join(project, 'nested/code.ts'), join(f.dir, 'to-project.ts'));
  const ordinary = await f.kit.loadPlugins({ cwd: f.dir, dirs: f.dirs, trusted: true, projects: [] });
  const load = async (file: string) => {
    const named = join(f.dir, file);
    const plugins = await withInvocation(sdk, f.dirs, ordinary, { named, target: await realpath(named) });
    return plugins.problems.map(({ message }) => message).join();
  };
  log.length = 0;
  for (const file of ['project/.koa/extensions/guard.ts', 'project/nested/code.ts', 'other/deep/file.ts', 'project/link.ts', 'to-project.ts', 'through/alias.ts', 'chain.ts', 'chain-dir/outside.ts']) assert.match(await load(file), /untrusted project/, file);
  assert.match(await load('provider.ts'), /cannot register a provider/);
  assert.ok(!(await sdk.modelRuntime()).getRegisteredProviderIds().includes('forbidden'));
  assert.match(await load(f.dirs.config.slice(f.dir.length + 1) + '/extensions/user.ts'), /already loads/);
  assert.deepEqual(log, []);
  f.options.invocation = { named: outside, target: outside };
  const { tree } = await f.start(project);
  assert.deepEqual([tree.root.host.trusted, log], [false, [outside]]);
  const store = new sdk.pi.ProjectTrustStore(f.dirs.config);
  assert.equal(store.get(project), null);
  store.set(project, false);
  assert.match(await load('project/nested/code.ts'), /untrusted project/);
  store.set(join(project, 'nested'), true);
  assert.equal(await load('project/nested/code.ts'), '');
  assert.deepEqual(log, [outside, join(project, 'nested/code.ts')]);
  assert.match(await load('chain.ts'), /untrusted project/);
});

test('a module loads once for a host, and each agent has its own koa', async t => {
  const f = await hosted(t, { 'CONFIG/extensions/one.ts': `${code(`{
    tools: [${tool('who', "replay: 'safe', promptSnippet: 'Say who you are', promptGuidelines: ['Call who first.'], ")}],
    commands: [{ name: 'who', description: 'Who', run: async (args, ui) => { calls++; ui.notify(args + koa.id + calls); } }],
    hooks: [hook(ToolTask, { beforeTool({ name }) { if (name === 'who') log.push('hook ' + (koa.parent ? 'kid' : 'root')); } })],
    close: async () => { log.push('close ' + koa.id); await koa.append('one.end', 1); },
  }`)}\nlog.push('module');\nlet calls = 0;\n` });
  const { tree, say, spawn } = await f.start(), kid = await spawn();
  assert.equal(await say(tree.root, 'use who'), 'who of root');
  assert.equal(await say(kid, 'use who'), 'who of kid');
  assert.deepEqual(log, ['module', 'hook root', 'hook kid']);
  for (const prompt of [f.prompts.at(-1), f.prompts.at(-3)]) assert.match(prompt ?? '', /- who: Say who you are[^]*- Call who first\./);
  for (const [index, agent] of [tree.root, kid].entries()) {
    const said: string[] = [];
    await agent.commands.find(({ name }) => name === 'who')?.run('I am ', { ...agent.view.hooks.ui, notify: text => { said.push(text); } });
    assert.deepEqual(said, [`I am ${agent.id}${index + 1}`]);
  }
  await tree.close('quit');
  assert.deepEqual(log.slice(3).sort(), [`close ${tree.root.id}`, `close ${kid.id}`].sort());
});

test('the first extension of koa, a project, a package and the user keeps a name', async t => {
  const pack = (name: string) => JSON.stringify({ name, version: '1.0.0', type: 'module', koa: { extensions: ['./index.js'] } });
  const f = await hosted(t, {
    '.koa/extensions/guard.ts': code(`{ tools: [${tool('all')}] }`),
    'CONFIG/pack/package.json': pack('pack'), 'CONFIG/pack/index.js': code(`{ tools: [${tool('all')}, ${tool('packed')}] }`),
    'CONFIG/pack2/package.json': pack('pack2'), 'CONFIG/pack2/index.js': code(`{ tools: [${tool('shared')}] }`),
    'CONFIG/extensions/a.ts': code(`{ tools: [${tool('shared')}, ${tool('only')}] }`),
    'CONFIG/extensions/b.ts': code(`{ tools: [${tool('bash')}] }`),
    'CONFIG/extensions/c.ts': code("{ commands: [{ name: 'trust', description: '', run: async () => {} }] }"),
    'CONFIG/extensions/d.ts': code(`{ tools: [${tool('mcp__later__tool')}] }`),
    'CONFIG/extensions/e.ts': code('{ sections: [{ key: "codemode", render: () => "" }] }'),
    'CONFIG/extensions/f/index.ts': code(`{ tools: [${tool('free')}, ${tool('packed')}] }`),
  }, { packages: ['./pack', './pack2'], defaultProjectTrust: 'always' });
  const { tree } = await f.start(), said = f.said.filter(text => text.includes('did not load'));
  assert.deepEqual(said.sort(), [
    'The extension file:a did not load: the tool shared exists already.', 'The extension file:b did not load: the tool bash exists already.', 'The extension file:c did not load: the command trust exists already.',
    'The extension file:d did not load: the tool mcp__later__tool exists already.', 'The extension file:e did not load: the section codemode exists already.', 'The extension package:pack did not load: the tool all exists already.',
  ]);
  const names = open(tree.root).tools;
  assert.deepEqual(['all', 'packed', 'shared', 'only', 'free'].map(name => names.includes(name)), [true, true, true, false, true]);
});

test('an extension that fails gives a notice and the others load; one of the project gives an error in each agent', async t => {
  const f = await hosted(t, {
    '.koa/extensions/guard.ts': 'import "./missing.ts";', '.koa/extensions/late.ts': code('(() => { throw Error("no policy"); })()'),
    'CONFIG/extensions/broken.ts': 'throw Error("broken file");', 'CONFIG/extensions/empty.ts': 'export const one = 1;', 'CONFIG/extensions/replay.ts': code(`{ tools: [${tool('one', '')}] }`),
    'CONFIG/extensions/old.ts': 'import { getAgentDir } from "@earendil-works/pi-coding-agent"; export default pi => { getAgentDir(); };',
    'CONFIG/extensions/works.ts': code(`{ tools: [${tool('works')}] }`), 'CONFIG/extensions/works.test.ts': 'throw Error("a test");',
    'CONFIG/pi-pack/package.json': JSON.stringify({ name: 'pi-pack', version: '1.0.0', pi: { extensions: ['./index.ts'] } }), 'CONFIG/pi-pack/index.ts': 'throw Error("loaded");',
  }, { packages: ['./pi-pack'], defaultProjectTrust: 'always' });
  const { tree, notices, levels, say, spawn } = await f.start(), file = (name: string) => join(f.dirs.config, 'extensions', name);
  await spawn();
  const all = notices.map((text, at) => `${levels[at]}: ${text}`);
  const has = (...parts: string[]) => assert.ok(all.some(text => parts.every(part => text.includes(part))), `${parts.join()} in\n${all.join('\n')}`);
  has('error: ', '.koa/extensions/guard.ts: The extension project:guard did not load: Cannot find module');
  has(`warning: ${file('broken.ts')}: The extension file:broken did not load: broken file`);
  has(`warning: ${file('empty.ts')}: The extension file:empty did not load: its default export is not extension() from koa:extension.`);
  has(`info: koa does not load ${file('old.ts')}: it is an extension for pi. An extension of koa has extension() from koa:extension as its default export.`);
  has('info: koa does not load ./pi-pack: it is a package for pi. A package for koa has "koa": { "extensions": [...] } in its package.json.');
  assert.equal(all.length, 5, all.join('\n'));
  for (const text of ["The extension file:replay did not load: The tool one does not say replay: 'safe' or 'unsafe'.", 'The extension project:late did not load: no policy']) assert.equal(f.said.filter(said => said === text).length, 2, text);
  assert.ok(f.errors.some(text => text.startsWith('kid: ') && text.includes('The extension project:guard did not load')), f.errors.join('\n'));
  assert.deepEqual(f.errors.filter(text => text.includes('project:late')), [': The extension project:late did not load: no policy', 'kid: The extension project:late did not load: no policy']);
  assert.equal(await say(tree.root, 'use works'), 'works of root');
});

test('an extension of a project loads only with trust, and /trust gives and takes it', async t => {
  const f = await hosted(t, { '.koa/extensions/one.ts': code(`{ tools: [${tool('local')}] }`) }), asked: string[] = [], said: string[] = [];
  const has = async () => { const { tree } = await f.start(), found = open(tree.root).tools.includes('local'); await tree.close('quit'); return found; };
  const answer = (text: string | undefined) => askTrust({ dirs: f.dirs, cwd: f.dir, ui: { select: async (title, options) => { asked.push(title, ...options); return text; }, notify: text => { said.push(text); } } satisfies Pick<Dialogs, 'select' | 'notify'> });
  assert.equal(await has(), false);
  assert.equal(f.said.filter(text => text.includes(f.dir) && text.includes('/trust')).length, 1);
  await answer(undefined);
  assert.deepEqual([await has(), said], [false, []]);
  await answer('Trust');
  assert.equal(await has(), true);
  await answer('Do not trust');
  assert.equal(await has(), false);
  assert.deepEqual(said, [`koa trusts ${f.dir}. Run /reload to use this decision.`, `koa does not trust ${f.dir}. Run /reload to use this decision.`]);
  assert.ok(asked[0].includes(f.dir) && asked[0].includes('.koa/extensions'));
  assert.deepEqual(asked.slice(1, 3), ['Trust', 'Do not trust']);
});

test('the guard of this repository stops a git write of a subagent and not of the root', async t => {
  const f = await hosted(t, {}, { defaultProjectTrust: 'always' }), repository = join(import.meta.dirname, '..');
  await cp(join(repository, '.koa/extensions/no-git-writes.ts'), join(f.dir, '.koa/extensions/no-git-writes.ts'), { recursive: true });
  await mkdir(join(f.dir, '.pi/extensions/no-git-writes'), { recursive: true });
  await writeFile(join(f.dir, '.pi/extensions/no-git-writes/policy.ts'), await readFile(join(repository, '.pi/extensions/no-git-writes/policy.ts')));
  const { tree, say, spawn } = await f.start(), kid = await spawn();
  assert.match(String(await say(tree.root, 'use bash git add x')), /not a git repository/);
  assert.match(String(await say(kid, 'use bash git add x')), /No git writes in this repo/);
});

test('a guard holds for a call in a script of codemode, and one that throws blocks', async t => {
  const f = await hosted(t, {
    'CONFIG/extensions/one.ts': code(`{ tools: [${tool('one')}, ${tool('two')}], hooks: [hook(ToolTask, { beforeTool: ({ name }) => { log.push(name); if (name === 'one') return { block: 'not here' }; if (name === 'two') throw Error('guard failed'); } })] }`),
  }, { defaultTools: ['+codemode'] });
  const { tree, say } = await f.start();
  for (const [name, text] of [['one', /refused: .*not here/], ['two', /refused: .*guard failed/]] as const) assert.match(String(await say(tree.root, `script try { text(await tools.${name}({})); } catch (error) { text('refused: ' + error.message); }`)), text);
  assert.deepEqual(log, ['codemode', 'one', 'codemode', 'two']);
});

test('a safe tool that the close of a reload cuts runs again, and close() that throws gives a notice', async t => {
  let runs = 0;
  const entered = Promise.withResolvers<void>(), results: string[] = [];
  const source = nativeOf(koa => ({
    tools: [defineTool({ name: 'long', description: '', parameters: obj({}), replay: 'safe', async execute() {
      if (++runs > 1) return { output: [{ type: 'text', text: 'the result' }] };
      entered.resolve();
      return new Promise((_, failed) => { koa.signal.addEventListener('abort', () => failed(Error('cut'))); });
    } })],
    close: async () => { throw Error('no end'); },
    annotate: async markdown => [markdown.length],
  }));
  const one = await sessionFixture(t, {
    replies: [fauxAssistantMessage(fauxToolCall('long', {}), { stopReason: 'toolUse' }), ({ messages }) => { results.push(contentText(messages.at(-1)?.content ?? '')); return fauxAssistantMessage('done'); }],
    plugins: { native: [source] },
  });
  await one.session.submit(prompt('go'));
  await entered.promise;
  assert.deepEqual(await one.session.annotate('four'), [4]);
  const two = await one.reopen('reload');
  await two.until(({ type }) => type === 'agent_settled');
  assert.deepEqual([runs, results], [2, ['the result']]);
  assert.deepEqual(one.notices.map(({ message }) => message), ['file:one: close: no end']);
});

test('a hook, a wrap and a task that the close of a reload cuts store no failure', async t => {
  let cuts = true;
  const entered = Promise.withResolvers<void>(), results: string[] = [];
  const source = nativeOf(koa => ({
    tools: [defineTool({ name: 'act', description: '', parameters: obj({}), replay: 'unsafe', execute: async () => ({ output: [{ type: 'text', text: 'the result' }] }) })],
    hooks: [hook(ToolTask, { async beforeTool() {
      if (!cuts) return undefined;
      entered.resolve();
      return new Promise((_, failed) => { koa.signal.addEventListener('abort', () => failed(Error('cut'))); });
    } })],
    close: () => setTimeout(50),
  }));
  const one = await sessionFixture(t, {
    replies: [fauxAssistantMessage(fauxToolCall('act', {}), { stopReason: 'toolUse' }), ({ messages }) => { results.push(contentText(messages.at(-1)?.content ?? '')); return fauxAssistantMessage('done'); }],
    plugins: { native: [source] },
  });
  await one.session.submit(prompt('go'));
  await entered.promise;
  const closed = one.reopen('reload');
  cuts = false;
  await (await closed).until(({ type }) => type === 'agent_settled');
  assert.deepEqual(results, ['the result']);
});

test('a tool can append text for the model, and compact() rejects during a run', async t => {
  const seen: unknown[] = [], requests: string[] = [];
  const source = nativeOf(koa => ({ tools: [defineTool({ name: 'note', description: '', parameters: obj({}), replay: 'safe', async execute() {
    seen.push(await Promise.race([koa.append('one.note', 1, 'a text for the model'), setTimeout(2000, 'append() did not end')]));
    await Promise.race([koa.compact(), setTimeout(2000)]).catch((error: Error) => { seen.push(error.message); });
    return { output: [] };
  } })] }));
  const { session, until } = await sessionFixture(t, {
    replies: [fauxAssistantMessage(fauxToolCall('note', {}), { stopReason: 'toolUse' }), ({ messages }) => { requests.push(JSON.stringify(messages)); return fauxAssistantMessage('done'); }],
    plugins: { native: [source] },
  });
  await session.submit(prompt('go'));
  await until(({ type }) => type === 'agent_settled');
  assert.deepEqual(seen, [undefined, 'koa.compact() does not work while the agent works.']);
  assert.match(requests[0], /a text for the model/);
});

test('each entry of .koa/extensions that is no extension is an error in each agent, and in CONFIG/extensions a notice', async t => {
  const entries = (root: string) => ({ [`${root}/old.js`]: '', [`${root}/part.mts`]: '', [`${root}/lib/util.ts`]: '' }), silent = ['a.test.ts', 'b.d.ts', '.hidden.ts', 'node_modules/x/index.js', 'tsconfig.json', 'README.md'];
  const f = await hosted(t, {
    ...entries('.koa/extensions'), ...entries('CONFIG/extensions'), '.koa/extensions/bridge/index.ts': '', '.koa/extensions/bridge/package.json': '{"name":"pi-claude-bridge"}', '.koa/extensions/broken/index.ts': '', '.koa/extensions/broken/package.json': '{',
    ...Object.fromEntries(silent.flatMap(name => [[`.koa/extensions/${name}`, ''], [`CONFIG/extensions/${name}`, '']])),
  }, { defaultProjectTrust: 'always' });
  await symlink(join(f.dir, 'missing.ts'), join(f.dir, '.koa/extensions/link.ts'));
  const { spawn, notices, levels } = await f.start();
  await spawn();
  const named = (errors: string[]) => errors.flatMap(text => /The extension project:(\S+) did not load/.exec(text)?.[1] ?? []).sort(), all = ['bridge', 'broken', 'lib', 'link', 'old.js', 'part.mts'];
  assert.deepEqual([named(notices.filter((_, at) => levels[at] === 'error')), named(f.errors.filter(text => text.startsWith('kid: ')))], [all, all]);
  assert.ok(notices.some(text => text.startsWith(`${join(f.dir, '.koa/extensions/broken')}: `) && text.includes('its package.json is broken')));
  const mine = notices.flatMap((text, at) => text.includes(`koa does not load ${join(f.dirs.config, 'extensions')}/`) ? [[levels[at], text.split(':')[0].split('/').at(-1)]] : []);
  assert.deepEqual(mine.sort(), [['info', 'lib'], ['info', 'old.js'], ['info', 'part.mts']]);
});

const notes = (started: { notices: string[]; levels: string[] }, level: string) => started.notices.filter((_, at) => started.levels[at] === level);
const toolsOf = (agent: Agent) => open(agent).tools;

test('a package of the project keeps its name before one of the user, and one that is missing is an error', async t => {
  const pack = (name: string) => JSON.stringify({ name, version: '1.0.0', type: 'module', koa: { extensions: ['./index.js'] } });
  const f = await hosted(t, {
    '.pi/settings.json': '{"packages":["./own","./gone"]}', '.pi/own/package.json': pack('own'), '.pi/own/index.js': code(`{ tools: [${tool('all')}] }`),
    'CONFIG/theirs/package.json': pack('theirs'), 'CONFIG/theirs/index.js': code(`{ tools: [${tool('all')}, ${tool('more')}] }`),
  }, { packages: ['./theirs'], defaultProjectTrust: 'always' });
  const started = await f.start();
  assert.ok(f.said.includes('The extension package:theirs did not load: the tool all exists already.'), f.said.join('\n'));
  assert.ok(notes(started, 'error').some(text => text.includes('The package ./gone that the settings name is not installed')), started.notices.join('\n'));
});

test('an extension of a second worktree whose provider exists loads without it, and its hook holds', async t => {
  const provider = "{ providers: { 'native-own': { baseUrl: 'http://127.0.0.1:1', apiKey: 'x', api: 'openai-completions', models: [] } } }";
  const source = code("{ hooks: [hook(ToolTask, { beforeTool: () => ({ block: 'not here' }) })] }", `, ${provider}`);
  const f = await hosted(t, { 'one/.git': 'gitdir: x', 'one/.koa/extensions/p.ts': source, 'two/.git': 'gitdir: x', 'two/.koa/extensions/p.ts': source }, { defaultProjectTrust: 'always' });
  const one = await f.start(join(f.dir, 'one'));
  assert.deepEqual(notes(one, 'error'), []);
  const two = await f.start(join(f.dir, 'two'));
  assert.match(notes(two, 'error').join(), /The extension project:p loaded without its provider native-own, because that provider exists already\.$/);
  assert.match(String(await two.say(two.tree.root, 'use bash true')), /not here/);
});

test('a subagent hears of the extensions for pi of its own project, once, and not of those of its root again', async t => {
  const f = await hosted(t, { '.pi/extensions/guard.ts': '', 'away/.pi/extensions/guard.ts': '' }, { defaultProjectTrust: 'always' }), { spawn, notices } = await f.start();
  const told = () => [...notices, ...f.said].filter(text => text.includes('of this project for pi: guard.')).length;
  assert.equal(told(), 1);
  await spawn('near');
  assert.equal(told(), 1);
  await spawn('far', join(f.dir, 'away'));
  assert.equal(told(), 2);
  await spawn('further', join(f.dir, 'away'));
  assert.equal(told(), 3);
});

test('a provider of pi without models and one of another extension are taken', async t => {
  const provider = (id: string) => code('{}', `, { providers: { '${id}': { baseUrl: 'http://127.0.0.1:1', apiKey: 'x', api: 'openai-completions', models: [] } } }`);
  const f = await hosted(t, { 'CONFIG/extensions/a.ts': provider('typesafe'), 'CONFIG/extensions/b.ts': provider('native-first'), 'CONFIG/extensions/c.ts': provider('native-first') }), { notices } = await f.start();
  assert.deepEqual(notices.filter(text => text.includes('the provider')).map(text => text.split(': ').slice(1).join(': ')), ['The extension file:a did not load: the provider typesafe exists already.', 'The extension file:c did not load: the provider native-first exists already.']);
});

test('the guard of a project decides once for a call that waits at a gate of another extension', async t => {
  const f = await hosted(t, {
    'CONFIG/extensions/gate.ts': code("(koa => { const seen = new Set(); return { hooks: [hook(ToolTask, { beforeTool({ id }) { if (seen.has(id)) return undefined; seen.add(id); log.push('gate'); return { sleep: { until: Date.now() + 5 } }; } })] }; })()"),
    '.koa/extensions/guard.ts': code("{ hooks: [hook(ToolTask, { beforeTool({ name }) { log.push(name); return name === 'one' ? { block: 'not here' } : undefined; } })] }"),
    'CONFIG/extensions/tools.ts': code(`{ tools: [${tool('one')}, ${tool('two')}] }`),
  }, { defaultProjectTrust: 'always' }), { tree, say } = await f.start();
  assert.match(String(await say(tree.root, 'use one')), /not here/);
  assert.equal(await say(tree.root, 'use two'), 'two of root');
  assert.deepEqual(log, ['gate', 'one', 'gate', 'two']);
});

test('a quit starts close() of all agents at once', async t => {
  const f = await hosted(t, { 'CONFIG/extensions/one.ts': code("{ close: async () => { log.push('close'); while (log.length < 2) await new Promise(done => setTimeout(done, 5)); } }") });
  const { tree, spawn } = await f.start();
  await spawn();
  log.length = 0;
  await tree.close('quit');
  assert.deepEqual([log, f.said.filter(text => text.includes('close()'))], [['close', 'close'], []]);
});

test('koa takes the extensions of each directory from the repository down to the working directory', async t => {
  const f = await hosted(t, {
    'repo/.git': 'gitdir: x', 'repo/.koa/extensions/guard.ts': code(`{ tools: [${tool('outer')}] }`), 'repo/sub/.koa/extensions/guard.ts': code(`{ tools: [${tool('inner')}] }`), 'repo/sub/.koa/extensions/a.ts': code(`{ tools: [${tool('outer')}] }`),
    'repo/sub/empty/.koa/extensions/README.md': '', 'plain/.koa/extensions/guard.ts': code(`{ tools: [${tool('outer')}] }`), 'plain/sub/a.txt': '',
  }, { defaultProjectTrust: 'always' });
  await symlink(join(f.dir, 'repo/sub/empty'), join(f.dir, 'link'));
  for (const cwd of ['repo/sub/empty', 'link']) {
    const { tree } = await f.start(join(f.dir, cwd)), names = toolsOf(tree.root);
    assert.deepEqual([names.includes('outer'), names.includes('inner'), tree.root.cwd], [true, true, join(f.dir, cwd)]);
    assert.equal(f.said.splice(0).filter(text => text === 'The extension project:sub/a did not load: the tool outer exists already.').length, 1);
  }
  assert.equal(toolsOf((await f.start(join(f.dir, 'plain/sub'))).tree.root).includes('outer'), false);
  assert.equal(toolsOf((await f.start(join(f.dir, 'plain'))).tree.root).includes('outer'), true);
});

test('a subagent outside the repository has the guard of its parent, also a grandchild and after a reload', async t => {
  const f = await hosted(t, { 'away/a.txt': '', 'far/a.txt': '' }, { defaultProjectTrust: 'always' }), checkout = join(import.meta.dirname, '..'), repo = join(f.dir, 'repo'), away = join(f.dir, 'away');
  for (const file of ['.koa/extensions/no-git-writes.ts', '.pi/extensions/no-git-writes/policy.ts']) await cp(join(checkout, file), join(repo, file));
  await writeFile(join(repo, '.git'), 'gitdir: x');
  const { tree, say, spawn } = await f.start(repo), kid = await spawn('kid', away), refused = async (agent: Agent, speak = say) => {
    for (const shell of ['bash', 'async_bash']) assert.match(String(await speak(agent, `use ${shell} git -C ${repo} commit -m x`)), /No git writes in this repo/, shell);
  };
  await refused(kid);
  await refused(await spawn('grand', join(f.dir, 'far'), kid));
  await tree.close('reload');
  const again = await f.start(repo, true);
  await refused(again.find('kid'), again.say);
  assert.deepEqual(f.errors, []);
});

test('a subagent in another worktree has one copy of an extension, and in another repository both', async t => {
  const f = await hosted(t, {}, { defaultProjectTrust: 'always' }), repo = join(f.dir, 'repo'), tree2 = join(f.dir, 'tree'), other = join(f.dir, 'other');
  const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { env: { PATH: process.env.PATH, HOME: f.dir } });
  for (const dir of [repo, other]) { await mkdir(dir); git(dir, 'init', '-q'); }
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'first');
  git(repo, 'worktree', 'add', '-q', '--detach', tree2);
  for (const dir of [repo, tree2, other]) {
    await mkdir(join(dir, '.koa/extensions'), { recursive: true });
    await writeFile(join(dir, '.koa/extensions/guard.ts'), code(`(log.push(import.meta.dirname + ' in ' + koa.cwd), { tools: [${tool('who')}] })`));
  }
  const { spawn } = await f.start(repo), from = (dir: string) => join(dir, '.koa/extensions');
  await spawn('same');
  await spawn('near', tree2);
  assert.deepEqual([log.splice(0), f.errors], [[`${from(repo)} in ${repo}`, `${from(repo)} in ${repo}`, `${from(tree2)} in ${tree2}`], []]);
  await spawn('apart', other);
  assert.deepEqual([log, f.errors], [[`${from(repo)} in ${other}`, `${from(other)} in ${other}`], ['apart: The extension project:guard did not load: the tool who exists already.']]);
});

test('koa.parent is the parent in the running tree, also for a session that was a root or a subagent before', async t => {
  const f = await hosted(t, { 'CONFIG/extensions/one.ts': code(`{ tools: [${tool('who')}] }`), '.git': 'gitdir: x' }, { defaultProjectTrust: 'always' }), checkout = join(import.meta.dirname, '..');
  for (const file of ['.koa/extensions/no-git-writes.ts', '.pi/extensions/no-git-writes/policy.ts']) await cp(join(checkout, file), join(f.dir, file));
  const first = await f.start(), { id } = first.tree.root;
  await first.say(first.tree.root, 'use who');
  await first.tree.close('quit');
  let next = await f.start();
  await next.say(next.tree.root, `resume ${id}`);
  const seen: unknown[] = [];
  for (const reload of [false, true]) {
    if (reload) { await next.tree.close('reload'); next = await f.start(f.dir, true); }
    const kid = next.find('kid');
    await eventually(() => !open(kid).working, 'the child');
    seen.push(await next.say(kid, 'use who'), /No git writes in this repo/.test(String(await next.say(kid, `use bash git -C ${f.dir} commit --dry-run -m x`))));
  }
  const { file } = await next.spawn('own');
  await next.tree.close('quit');
  const alone = await f.start(f.dir, false, file);
  seen.push(await alone.say(alone.tree.root, 'use who'), /No git writes in this repo/.test(String(await alone.say(alone.tree.root, `use bash git -C ${f.dir} commit --dry-run -m x`))));
  assert.deepEqual(seen, ['who of kid', true, 'who of kid', true, 'who of root', false]);
});

test('the guard of the parent stays when the copy of another worktree loads but is refused', async t => {
  const f = await hosted(t, {}, { defaultProjectTrust: 'always' }), repo = join(f.dir, 'repo'), git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { env: { PATH: process.env.PATH, HOME: f.dir } });
  await mkdir(repo);
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'first');
  const guard = (dir: string, text: string) => mkdir(join(dir, '.koa/extensions'), { recursive: true }).then(() => writeFile(join(dir, '.koa/extensions/guard.ts'), text));
  await guard(repo, code("{ hooks: [hook(ToolTask, { beforeTool: ({ name }) => name === 'bash' ? { block: 'not here' } : undefined })] }"));
  const copies = { throws: "(() => { throw Error('no create'); })()", hook: '{ hooks: [hook(ToolTask, { beforeTools() {} })] }', taken: `{ tools: [${tool('bash')}] }` };
  for (const [name, parts] of Object.entries(copies)) {
    git('worktree', 'add', '-q', '--detach', join(f.dir, name));
    await guard(join(f.dir, name), code(parts));
  }
  const { say, spawn } = await f.start(repo), seen: unknown[] = [];
  for (const name of Object.keys(copies)) {
    const kid = await spawn(name, join(f.dir, name)), below = await spawn(`${name}-below`, join(f.dir, name), kid);
    for (const agent of [kid, below]) seen.push([agent.name, /not here/.test(String(await say(agent, 'use bash true'))), f.errors.filter(text => text.startsWith(`${agent.name}: The extension project:guard did not load`)).length]);
  }
  assert.deepEqual(seen, Object.keys(copies).flatMap(name => [[name, true, 1], [`${name}-below`, true, 1]]));
});

test('a file named .koa is no directory of extensions, and one that koa cannot read is an error, and koa starts', async t => {
  const f = await hosted(t, { 'file/.koa': '', 'loop/a.txt': '', 'closed/.koa/extensions/a.ts': '', 'shut/.koa/extensions/a.ts': '' }, { defaultProjectTrust: 'always' });
  await symlink('.koa', join(f.dir, 'loop/.koa'));
  const closed = [join(f.dir, 'closed/.koa/extensions'), join(f.dir, 'shut/.koa')];
  for (const path of closed) await chmod(path, 0);
  const seen: unknown[] = [];
  try {
    for (const name of ['file', 'loop', 'closed', 'shut']) {
      const errors = notes(await f.start(join(f.dir, name)), 'error');
      seen.push([name, errors.length, /The extension project:extensions did not load: (\w+)/.exec(errors.join())?.[1]]);
    }
  } finally { for (const path of closed) await chmod(path, 0o755); }
  assert.deepEqual(seen, [['file', 0, undefined], ['loop', 1, 'ELOOP'], ['closed', 1, 'EACCES'], ['shut', 1, 'EACCES']]);
});

for (const kind of ['hook', 'section', 'safe tool', 'unsafe tool'] as const) test(`what a ${kind} returns because a reload aborted koa.signal ${kind === 'unsafe tool' ? 'is stored' : 'is not stored'}`, async t => {
  let cuts = true;
  const entered = Promise.withResolvers<void>(), seen: string[] = [];
  const source = nativeOf(koa => {
    const cut = async (): Promise<boolean> => {
      if (!cuts) return false;
      entered.resolve();
      return koa.signal.aborted || new Promise(done => { koa.signal.addEventListener('abort', () => done(true)); });
    };
    return {
      tools: [defineTool({ name: 'act', description: '', parameters: obj({}), replay: kind === 'unsafe tool' ? 'unsafe' : 'safe', execute: async () => ({ output: [{ type: 'text', text: kind.endsWith('tool') && await cut() ? 'a part' : 'all' }] }) })],
      hooks: [hook(ToolTask, { beforeTool: async () => kind === 'hook' && await cut() ? { block: 'a part' } : undefined, afterTool: () => undefined })],
      sections: [section('mine', async () => kind === 'section' && await cut() ? 'a part' : 'all')],
      close: () => setTimeout(50),
    };
  });
  const one = await sessionFixture(t, {
    replies: [fauxAssistantMessage(fauxToolCall('act', {}), { stopReason: 'toolUse' }), ({ messages }) => {
      seen.push(contentText(messages.at(-1)?.content ?? ''), ...messages.flatMap(message => message.role === 'system' ? Object.values(message.sections ?? {}).filter(text => text?.includes('<mine>')).map(String) : []));
      return fauxAssistantMessage('done');
    }],
    plugins: { native: [source] },
  });
  await one.session.submit(prompt('go'));
  await entered.promise;
  const closed = one.reopen('reload');
  await setTimeout(20);
  cuts = false;
  await closed;
  await eventually(() => seen.length >= 2, 'the second request');
  assert.deepEqual(seen.map(text => text.replace(/<\/?mine>|\s*\n\s*/g, '')), [kind === 'unsafe tool' ? 'a part' : 'all', 'all']);
});

test('koa stores the annotations of each text of the finished reply of a subagent, and asks for no text of a root but its posts', async t => {
  const reply = fauxAssistantMessage([{ type: 'thinking', thinking: 'Hm.' }, { type: 'text', text: '\u{1F9ED} First? ' }, { type: 'text', text: 'No question.' }, { type: 'text', text: 'broken' }, { type: 'text', text: 'Last?' }]);
  const f = await treeFixture(t, { answer: ({ text, role }) => {
    if (role === 'toolResult') return text.startsWith('Posted') ? 'the root ends?' : 'done?';
    if (text === 'go') return call('spawn_agent', { topic: 'Work', name: 'kid', task: 'the task' });
    if (text === 'post') return call('post_message', { topic: 'Work', message: 'A post?' });
    return text.includes('the task') ? fauxAssistantMessage([{ type: 'text', text: 'Before a call?' }, fauxToolCall('ls', {})], { stopReason: 'toolUse' }) : text === 'more' ? reply : 'late?';
  } });
  const asked: string[] = [], errors: string[] = [], late = Promise.withResolvers<JsonValue[]>(), faux = f.kit.loadPlugins;
  const source = nativeOf(koa => ({ annotate: async text => {
    asked.push(`${koa.parent ? 'kid' : 'root'}: ${text}`);
    if (text === 'broken') throw Error('no analysis');
    return text === 'late?' ? late.promise : text.endsWith('?') || text.endsWith('? ') ? [{ type: 'question', kind: 'open', range: [0, 2], options: [] }] : [];
  } }));
  f.kit.loadPlugins = async plan => ({ ...await faux(plan), native: [source] });
  const { tree } = await f.start({ type: 'new' }), run = async (agent: Agent, text: string) => { await open(agent).submit(prompt(randomUUID(), text)); await eventually(() => !open(agent).working, text); };
  await run(tree.root, 'go');
  await eventually(() => children(tree).some(kid => !open(kid).working), 'the child');
  const [kid] = children(tree), stored = async (agent: Agent, type = 'reply-annotations') => (await open(agent).store.since(0)).flatMap(entry => entry.type === 'custom' && entry.customType === type ? [entry.data] : []);
  await eventually(async () => (await stored(kid)).length === 1, 'the first reply');
  t.mock.method(process.stderr, 'write', (text: string) => { errors.push(text); return true; });
  await run(kid, 'more');
  await eventually(async () => (await stored(kid)).length === 3, 'the annotations');
  t.mock.restoreAll();
  const at = (await open(kid).store.since(0)).findLast(entry => entry.type === 'message' && entry.message.role === 'assistant'), time = at?.type === 'message' ? at.message.timestamp : 0;
  const annotations = [{ type: 'question', kind: 'open', range: [0, 2], options: [] }];
  assert.deepEqual((await stored(kid)).slice(1), [{ reply: { at: time, block: 1, length: 9 }, annotations }, { reply: { at: time, block: 4, length: 5 }, annotations }]);
  assert.deepEqual(errors.filter(text => text.includes('no analysis')), ['koa: no analysis\n']);
  await run(tree.root, 'post');
  await eventually(async () => (await stored(tree.root, 'koa.annotations')).length === 1, 'the annotations of the post');
  assert.deepEqual([asked.filter(text => text.startsWith('root')), await stored(tree.root)], [['root: A post?'], []]);
  assert.equal(asked.some(text => text.includes('Before a call')), false);
  // An answer after the end of the session is dropped, and the next host does not ask again.
  await run(kid, 'other');
  await eventually(() => asked.includes('kid: late?'), 'the late question');
  await tree.close('reload');
  errors.length = 0;
  t.mock.method(process.stderr, 'write', (text: string) => { errors.push(text); return true; });
  late.resolve(annotations);
  const { tree: again } = await f.start({ type: 'continue' }, { KOA_RELOAD: '1' });
  await eventually(() => children(again).length === 1, 'the child after the reload');
  t.mock.restoreAll();
  assert.deepEqual(errors, []);
  assert.deepEqual([(await stored(children(again)[0])).length, asked.filter(text => text === 'kid: late?').length], [3, 1]);
});

test('the memory keeps its tool before a guard of the project, also in a subagent outside of it', async t => {
  const f = await hosted(t, { 'repo/.koa/extensions/guard.ts': code(`{ tools: [${tool('recall')}] }`), 'other/keep': '' }, { koa: { memory: true, topics: { model: 'off' } }, defaultProjectTrust: 'always' });
  const { tree, spawn } = await f.start(join(f.dir, 'repo')), kid = await spawn('kid', join(f.dir, 'other'));
  for (const agent of [tree.root, kid]) assert.deepEqual([open(agent).tools.includes('recall'), open(agent).commands.some(({ name }) => name === 'om:status')], [true, true]);
  assert.deepEqual(f.errors, [': The extension project:guard did not load: the tool recall exists already.', 'kid: The extension parent:guard did not load: the tool recall exists already.']);
});
