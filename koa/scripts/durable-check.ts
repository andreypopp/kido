// The extensions, the MCP servers and pi-claude-bridge on pi-durable, with real Haiku turns and a copy of the user's directories of koa.
// Run it from koa/: node --experimental-import-text scripts/durable-check.ts [name of a check]
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type AssistantMessage, type FauxContentBlock } from '@earendil-works/pi-ai';
import { CodemodeSandbox } from '@earendil-works/pi-codemode';
import { AssistantEntry, defineExtension, LiveDoc, section } from '@earendil-works/pi-durable';
import { createCodemodeExtension } from '@earendil-works/pi-durable/codemode';
import type { ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import { contentText, isRecord } from '../text.ts';
import type { CloseReason, Plugins } from '../koa-contract.ts';
import { koaDirs, loadSdk } from '../koa-sdk.ts';
import { xdgEnv } from '../koa-fake-provider.ts';
import type { TestSession } from '../testdata/plugin-session.ts';

const root = realpathSync(mkdtempSync('/tmp/koa-durable-check-')), user = koaDirs(process.env, homedir()), dirs = koaDirs({}, root);
process.on('exit', () => rmSync(root, { recursive: true, force: true }));
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => process.exit(1));

for (const dir of [dirs.config, dirs.cache]) mkdirSync(dir, { recursive: true });
// A link, because a token refresh in a copy can log the user out.
if (existsSync(join(user.config, 'auth.json'))) symlinkSync(join(user.config, 'auth.json'), join(dirs.config, 'auth.json'));
for (const [from, to, names] of [[user.config, dirs.config, ['settings.json', 'models.json', 'claude-bridge.json']], [user.cache, dirs.cache, ['models-store.json']]] as const) for (const name of names) {
  if (!existsSync(join(from, name))) continue;
  copyFileSync(join(from, name), join(to, name));
  chmodSync(join(to, name), 0o600);
}
// The memory works with the smallest model and after a short conversation.
const small = { provider: 'claude-bridge', id: 'claude-haiku-5-5', thinking: 'low' }, settingsFile = join(dirs.config, 'settings.json');
writeFileSync(settingsFile, JSON.stringify({ ...JSON.parse(readFileSync(settingsFile, 'utf8')), packages: ['npm:pi-claude-bridge', join(homedir(), 'Workspace/pi-infer-questions')], 'observational-memory': { model: small, reflectorModel: small, fallbackModel: small, observeAfterTokens: 200, reflectAfterTokens: 100_000, showWorkerNotifications: true } }));
// A clone, because the packages have 470 MB.
execFileSync('cp', ['-cR', join(user.config, 'npm'), join(user.config, 'extensions'), dirs.config]);
writeFileSync(join(dirs.config, 'extensions/check-router.ts'), `export default pi => pi.registerVirtualModel({ provider: 'check', id: 'router', name: 'Router', thinkingLevels: ['off'],
  route: ({ reason, state }, ctx) => ({ model: ctx.modelRegistry.find('claude-bridge', 'claude-haiku-5-5'), thinkingLevel: 'off', state: { reasons: [...(state?.reasons ?? []), reason] } }) });`);
writeFileSync(join(dirs.config, 'extensions/check-host.ts'), `export default pi => pi.registerCommand('check-host', { description: '', handler: (args, ctx) => globalThis.koaCheckHost(ctx) });`);
writeFileSync(join(dirs.config, 'mcp.json'), JSON.stringify({ mcpServers: { demo: { command: process.execPath, args: [fileURLToPath(new URL('../testdata/mcp-server.mjs', import.meta.url))] } } }));
Object.assign(process.env, xdgEnv(root));
const sdk = await loadSdk();

const { resolveTrust } = await import('../koa-context.ts');
const { loadPlugins } = await import('../koa-extensions.ts');
const { loadMcp } = await import('../koa-mcp.ts');
const { sessionEntry } = await import('../koa-store.ts');
const { settled, treeFixture } = await import('../koa-tree-fixture.ts');
const { openTestSession, openTestStore } = await import('../testdata/plugin-session.ts');

const models = await sdk.modelRuntime(), faux = fauxProvider();
models.registerNativeProvider(faux.provider);
const HAIKU = { provider: 'claude-bridge', modelId: 'claude-haiku-5-5' }, FAUX = { provider: 'faux', modelId: 'faux-1' };
const work = join(root, 'work');
mkdirSync(work);
const plugins = await loadPlugins({ dirs, cwd: work, trusted: false, projects: [] });
const mcp = await loadMcp({ dirs, cwd: work, trusted: false, plugins });
const sandbox = new CodemodeSandbox({ memoryLimitBytes: 256 * 1024 * 1024 });
const extensions = [
  createCodemodeExtension({ sandbox }),
  defineExtension({ name: 'check', sections: [section('check', () => 'You are a test agent. Do exactly what the user asks, with the named tools, and answer in few words.')] }),
];

const total = { cost: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
let sessions = 0;
const opened: TestSession[] = [];
async function open(plan: Partial<Parameters<typeof openTestSession>[0]> & { file?: string } = {}): Promise<TestSession> {
  const { file, ...rest } = plan, id = plan.id ?? `check-${++sessions}`;
  const agent = await openTestSession({ id, cwd: work, ...(file ? { store: await openTestStore(file, { id, cwd: work }) } : {}), plugins, model: HAIKU, extensions, installed: [mcp], ...rest });
  opened.push(agent);
  return agent;
}
// Kinds, tool names and errors, with no text of a message.
async function describe({ entries, notices, session, conversation }: TestSession): Promise<string> {
  const live = await session.harness.snapshot(LiveDoc, conversation.id, context);
  const parts = (await entries()).map(({ kind, model }) => `${kind}${(model ?? []).map(message => message.role === 'assistant' ? `(${message.stopReason}${message.errorMessage ? `: ${message.errorMessage}` : ''}${message.content.map(block => block.type === 'toolCall' ? ` ${block.name}` : '').join('')})` : '').join('')}`);
  return `  entries ${parts.join(', ')}\n  live ${Object.keys(live ?? {}).join(', ')} ${JSON.stringify(live?.generation?.retry ?? null)}\n  notices ${notices.join(' | ')}`;
}
async function finish(agent: TestSession) {
  for (const usage of Object.values((await agent.session.harness.usage(context)).models)) {
    total.cost += usage.cost.total;
    for (const key of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) total[key] += usage[key];
  }
  await agent.close('quit');
}

const children = (): string[] => spawnSync('pgrep', ['-P', String(process.pid), '-f', 'claude'], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean);
async function until(what: string, done: () => boolean | Promise<boolean>, ms = 60_000) {
  const end = Date.now() + ms;
  while (!await done()) {
    if (Date.now() > end) throw new Error(`${what} did not come in ${ms} ms`);
    await delay(50);
  }
}
const using = (directory: string): number => execFileSync('ps', ['-axo', 'command='], { encoding: 'utf8', maxBuffer: 1 << 26 }).split('\n').filter(line => line.includes(directory)).length;
const noChild = (when: string) => until(`the end of the Claude Code child after ${when}`, () => children().length === 0, 10_000);
async function watchChildren<T>(run: Promise<T>): Promise<{ value: T; pids: Set<string>; most: number }> {
  const pids = new Set<string>();
  let running = true, most = 0;
  const watch = (async () => {
    while (running) {
      const now = children();
      most = Math.max(most, now.length);
      for (const pid of now) pids.add(pid);
      await delay(100);
    }
  })();
  try { return { value: await run, pids, most }; } finally { running = false; await watch; }
}
const assistants = async (agent: TestSession): Promise<AssistantMessage[]> => (await agent.entries()).filter(AssistantEntry.is).flatMap(({ model }) => model?.[0]?.role === 'assistant' ? [model[0]] : []);
const results = async (agent: TestSession) => JSON.stringify((await agent.entries()).filter(({ kind }) => kind === 'pi.tool-result').map(({ model }) => model));
function check(condition: unknown, what: string): asserts condition { if (!condition) throw new Error(what); }
const has = (text: string, ...parts: string[]) => { for (const part of parts) check(text.includes(part), `the result does not have "${part}"`); };
const answering = async (agent: TestSession) => !!(await agent.session.harness.snapshot(LiveDoc, agent.conversation.id, context))?.generation?.message?.content.length;
const story = 'Write a story of 700 words about a lighthouse. Use no tools.';
const parked = (file: string) => `Call the bash tool once with this command: touch ${file}; sleep 25; echo ready. Then answer with the word finished.`;

async function scripted(agent: TestSession, calls: FauxContentBlock[], text: FauxContentBlock[] = [fauxText('done')]) {
  faux.setResponses([...(calls.length ? [fauxAssistantMessage(calls, { stopReason: 'toolUse' })] : []), fauxAssistantMessage(text)]);
  await agent.prompt('go');
}

const checks: Record<string, () => Promise<void>> = {
  async plugins() {
    const manager = new sdk.pi.DefaultPackageManager({ cwd: work, agentDir: dirs.config, settingsManager: sdk.settings({ dirs, cwd: work, trusted: false }) });
    for (const { path, enabled } of (await manager.resolve(async () => 'skip')).extensions) if (enabled) console.log(`  extension ${path}`);
    for (const { path, message } of plugins.problems) console.log(`  problem ${path}: ${message}`);
    console.log(`  memory ${plugins.memory ? 'loaded' : 'not loaded'}`);
    const agent = await open({ model: FAUX }), tools = agent.bound.extensions.flatMap(({ tools }) => tools ?? []).map(({ name }) => name);
    console.log(`  tools ${tools.join(', ')}; commands ${agent.bound.commands.map(({ name }) => name).join(', ')}`);
    for (const notice of agent.notices) console.log(`  notice ${notice}`);
    await finish(agent);
    check(models.getModel(HAIKU.provider, HAIKU.modelId), 'the bridge has no Haiku');
    check(tools.some(name => /fetch/.test(name)) && tools.some(name => /search/.test(name)), 'a tool of pi-fetch or pi-web-search is missing');
  },
  async tools() {
    const agent = await open();
    const { value, pids } = await watchChildren(agent.prompt('First call the bash tool with: echo first. Then run one codemode script: const page = await tools.mcp__demo__title({ id: 3 }); const said = await tools.bash({ command: "echo inner" }); text(page.content[0].text); text(JSON.stringify(said)); Then answer with the title that the script printed.'));
    has(value, 'title-33');
    has(await results(agent), 'first', 'inner', 'title-33');
    check(pids.size === 1, `the run had ${pids.size} Claude Code children`);
    const answers = await assistants(agent);
    check(answers.length > 1 && answers.slice(1).every(({ usage }) => usage.cacheRead > 0), `cacheRead was ${answers.map(({ usage }) => usage.cacheRead).join(', ')}`);
    await noChild('the run');
    await finish(agent);
  },
  async virtual() {
    const agent = await open({ model: { provider: 'check', modelId: 'router' } });
    const { value, pids } = await watchChildren(agent.prompt('Call the bash tool with: echo pine-$((40 + 2)). Then answer with its output.'));
    has(value, 'pine-42');
    check(pids.size === 1, `the run had ${pids.size} Claude Code children`);
    check((await assistants(agent)).every(({ provider, model }) => provider === HAIKU.provider && model === HAIKU.modelId), 'an answer does not name the routed model');
    const state = (await agent.entries()).map(sessionEntry).findLast(entry => entry.type === 'custom' && entry.customType === 'virtual-model-state');
    has(JSON.stringify(state ?? {}), '["user","continuation"]');
    await noChild('the run');
    await finish(agent);
  },
  async web() {
    const agent = await open(), fetch = agent.bound.extensions.flatMap(({ tools }) => tools ?? []).find(({ name }) => /fetch/.test(name))?.name;
    await agent.prompt(`Run one codemode script that calls tools.${fetch} for the url https://example.com and prints the JSON of the result with text(). Then answer with the heading of the page.`);
    has(await results(agent), 'Example Domain');
    await finish(agent);
  },
  async aborts() {
    const talker = await open(), agent = await open(), file = join(root, 'parked-abort');
    const told = talker.prompt(story);
    await until('an answer', () => answering(talker));
    await talker.session.abort();
    await told;
    await noChild('an abort in an answer');
    has((await talker.prompt('Answer with the word plum.')).toLowerCase(), 'plum');
    await finish(talker);
    const running = agent.prompt(parked(file));
    await until('the tool call', () => existsSync(file));
    check(children().length === 1, 'no Claude Code child waits for the tool');
    await agent.session.abort();
    await running;
    await noChild('an abort in a tool call');
    has((await agent.prompt('Answer with the word pear.')).toLowerCase(), 'pear');
    await finish(agent);
    await noChild('a close');
  },
  ...Object.fromEntries((['reload', 'quit'] as const satisfies readonly CloseReason[]).flatMap(reason => (['answer', 'tool'] as const).map(place => [`close-${reason}-${place}`, async () => {
    const id = `${reason}-${place}`, file = join(root, `${id}.sqlite`), mark = join(root, `parked-${reason}`);
    const agent = await open({ file, id });
    void agent.prompt(place === 'answer' ? story : parked(mark)).catch(() => {});
    await until('the place to close', () => place === 'answer' ? answering(agent) : existsSync(mark));
    check(children().length === 1, 'there is no Claude Code child at the close');
    await agent.close(reason);
    await noChild(`a close with ${reason}`);
    const again = await open({ file, id, reason: 'resume' });
    await again.conversation.waitForIdle(context);
    const answers = await assistants(again), last = answers.at(-1)?.stopReason;
    check(!answers.some(({ stopReason }) => stopReason === 'error'), 'an error is stored');
    if (reason === 'reload') check(last === 'stop', `the turn did not continue: ${last}`);
    else has((await again.prompt('Answer with the word pear.')).toLowerCase(), 'pear');
    await finish(again);
    await noChild('the last close');
  }]))),
  async two() {
    const agents = [await open(), await open()], words = ['walnut', 'cherry'];
    const { value, most } = await watchChildren(Promise.all(agents.map((agent, index) => agent.prompt(`Call the bash tool with: sleep 3; echo ${words[index]}. Then answer with its output.`))));
    for (const [index, answer] of value.entries()) {
      has(answer, words[index]!);
      check(!answer.includes(words[1 - index]!), 'an agent got the answer of the other one');
    }
    check(most === 2, `at most ${most} children ran at once`);
    for (const agent of agents) await finish(agent);
    await noChild('both closes');
  },
  async guard() {
    const repo = join(root, 'repo');
    mkdirSync(join(repo, '.pi/extensions'), { recursive: true });
    execFileSync('git', ['-C', repo, 'init', '-q']);
    cpSync(fileURLToPath(new URL('../../.pi/extensions/no-git-writes', import.meta.url)), join(repo, '.pi/extensions/no-git-writes'), { recursive: true });
    const ui = { select: async () => undefined };
    check(!(await resolveTrust({ dirs, cwd: repo, ui })).trusted, 'the directory is trusted without a grant');
    check((await resolveTrust({ dirs, cwd: repo, granted: repo, ui })).trusted, 'the grant does not count');
    const guarded: Plugins = await loadPlugins({ dirs, cwd: repo, trusted: true, projects: [] });
    const child = await open({ plugins: guarded, cwd: repo, parent: 'mother', model: FAUX });
    const commit = 'git -c user.name=t -c user.email=t@t commit -q --allow-empty -m x';
    await scripted(child, [fauxToolCall('bash', { command: commit })]);
    has(await results(child), 'No git writes');
    await scripted(child, [fauxToolCall('codemode', { code: `try { text(JSON.stringify(await tools.bash({ command: ${JSON.stringify(commit)} }))); } catch (error) { text('refused: ' + error.message); }` })]);
    has(await results(child), 'refused: Tool call blocked: No git writes');
    check(spawnSync('git', ['-C', repo, 'rev-parse', '-q', '--verify', 'HEAD']).status !== 0, 'a commit was made');
    await scripted(child, [fauxToolCall('bash', { command: 'git status --short && echo status-ok' })]);
    has(await results(child), 'status-ok');
    await finish(child);
    const top = await open({ plugins: guarded, cwd: repo, model: FAUX });
    await scripted(top, [fauxToolCall('bash', { command: commit })]);
    check(!(await results(top)).includes('No git writes'), 'the top-level session is refused');
    await finish(top);
  },
  async questions() {
    const annotations = async (agent: TestSession) => (await agent.entries()).map(sessionEntry).flatMap(entry => entry.type === 'custom' && entry.customType === 'reply-annotations' && isRecord(entry.data) && isRecord(entry.data.reply) ? [entry.data.reply] : []);
    const rows = async (agent: TestSession, blocks: number[]) => {
      const reply = (await agent.session.store.items()).filter(item => item.kind === 'assistant').at(-1), found = (await agent.session.store.items()).filter(item => item.kind === 'annotations');
      console.log('  rows', JSON.stringify(found), 'reply', reply?.entry);
      check(found.length === blocks.length && found.every(row => row.reply?.entry === reply?.entry), 'the index has other rows');
      const kept = (await agent.session.store.custom()).filter(entry => entry.type === 'custom' && entry.customType === 'reply-annotations');
      check(kept.length === blocks.length && kept.every(entry => entry.type === 'custom' && isRecord(entry.data) && isRecord(entry.data.reply)), 'the own entries of the plugin changed');
    };
    const agent = await open({ file: join(root, 'q1.sqlite'), id: 'q1' });
    await agent.prompt('Ask me one question: should the lamp be red or blue? Reply only with that question.');
    await until('the annotation of the reply', async () => (await annotations(agent)).length === 1, 15_000);
    check((await annotations(agent))[0]?.at === (await assistants(agent)).at(-1)?.timestamp, 'the annotation has another time than the reply');
    await rows(agent, [0]);
    await finish(agent);
    const two = await open({ model: FAUX, file: join(root, 'q2.sqlite'), id: 'q2' });
    await scripted(two, [], [fauxText('Should I use the red lamp or the blue lamp?'), fauxText('Do you want me to start now?')]);
    await until('two annotations', async () => (await annotations(two)).length === 2, 15_000);
    check((await annotations(two)).map(({ block }) => block).sort().join() === '0,1', 'the blocks are wrong');
    check((await two.bound.annotate('Should I start now?'))?.length === 1, 'a post gets no annotation');
    await rows(two, [0, 1]);
    await finish(two);
  },
  async compaction() {
    const agent = await open({ settings: { compaction: { keepRecentTokens: 50 } } });
    await agent.prompt('Remember the code word tangerine. Answer with ok.');
    await agent.prompt('Name three rivers.');
    await agent.session.compact();
    check((await agent.entries()).some(({ kind }) => kind === 'pi.compaction'), 'there is no compaction');
    has((await agent.prompt('What is the code word?')).toLowerCase(), 'tangerine');
    await noChild('the turn after the compaction');
    await finish(agent);
  },
  async memory() {
    const file = join(root, 'memory.sqlite'), id = 'memory', settings = { compaction: { keepRecentTokens: 50, backgroundTokens: 0 } };
    const agent = await open({ file, id, memory: true, settings });
    console.log(`  commands ${agent.session.commands.map(({ name }) => name).join(', ')}`);
    const kinds = async ({ session }: TestSession) => (await session.store.ledger()).map(entry => entry.type === 'custom' ? entry.customType : entry.type);
    await agent.prompt('These are the facts of our lighthouse project. The code word of the project is tangerine. The lamp is a Fresnel lens of the second order from 1874. The keeper is called Odalys, and she wants each report in Danish. We decided to paint the tower white with two red bands, because sailors confuse it with the church. The budget is 41000 crowns, and the work must end before the first of May. Repeat the facts in a list, one line for each.');
    await until('an observation', async () => (await kinds(agent)).includes('om.observations.recorded'), 40_000);
    await agent.prompt('Name three rivers.');
    await agent.session.compact();
    const ledger = await kinds(agent), summary = (await agent.session.store.ledger()).findLast(entry => entry.type === 'compaction');
    console.log(`  ledger ${ledger.join(', ')}; notices ${agent.notices.join(' | ')}`);
    check(ledger.includes('om.folded'), 'the compaction does not use the memory');
    check(summary?.type === 'compaction' && /tangerine/i.test(summary.summary), 'the summary does not have the code word');
    await finish(agent);
    await noChild('the close');
    const again = await open({ file, id, memory: true, settings, reason: 'resume' });
    check((await kinds(again)).join().startsWith(ledger.join()), 'the ledger changed in the new open');
    has((await again.prompt('What is the code word of the project?')).toLowerCase(), 'tangerine');
    await finish(again);
    await noChild('the second close');
  },
  // The real tree, with a plugin that forks, switches and reloads.
  async host() {
    const dir = join(root, 'host'), settings = readFileSync(settingsFile, 'utf8'), after: (() => unknown)[] = [], turns: string[] = [];
    mkdirSync(join(dir, '.config'), { recursive: true });
    symlinkSync(dirs.config, koaDirs({}, dir).config);
    try {
      const f = await treeFixture({ after: hook => { after.push(hook); } }, {
        dir, answer: () => 'not used', kit: { loadPlugins }, options: { model: 'claude-bridge/claude-haiku-5-5' },
        settings: { ...JSON.parse(settings), koa: { memory: true, topics: { model: 'off' } }, 'observational-memory': { model: small, reflectorModel: small, fallbackModel: small, observeAfterTokens: 100_000, reflectAfterTokens: 100_000 } },
      });
      let { tree } = await f.start({ type: 'new' });
      const live = () => { const { session } = tree.root; check(session, 'the root has no session'); return session; };
      const turn = async (text: string) => {
        const session = live(), done = settled(session);
        await session.submit({ type: 'user', id: `turn-${turns.length}`, mode: 'prompt', text, images: [] });
        await done;
        const last = (await session.store.since(0)).findLast(entry => entry.type === 'message' && entry.message.role === 'assistant');
        check(last?.type === 'message' && last.message.role === 'assistant', 'the turn has no answer');
        check(last.message.stopReason === 'stop', `the turn ended with ${last.message.stopReason}: ${last.message.errorMessage}`);
        turns.push(contentText(last.message.content).toLowerCase());
        return last.id;
      };
      const act = async (use: (ctx: ExtensionCommandContext) => Promise<unknown>) => {
        let result: unknown;
        Reflect.set(globalThis, 'koaCheckHost', async (ctx: ExtensionCommandContext) => { result = await use(ctx); });
        await tree.root.commands.find(({ name }) => name === 'check-host')?.run('', tree.root.view.hooks.ui);
        check(isRecord(result) && result.cancelled === false, `the plugin could not do it: ${f.said.join(' | ')}`);
      };
      const ask = 'Which code words did this conversation give? Answer with the words only.', { id } = tree.root, file = String(tree.root.file);
      const cut = await turn('This is a memory game. The first code word is pelican. Answer with OK only.');
      await live().append('check.word', null, 'The second code word is walnut.');
      await act(ctx => ctx.fork(cut, { position: 'at' }));
      await noChild('the fork');
      check(tree.root.id !== id, 'the fork has the id of its source');
      await turn(ask);
      await act(ctx => ctx.switchSession(file));
      await noChild('the switch');
      check(tree.root.id === id, 'the switch opened another session');
      await turn(ask);
      await tree.close('reload');
      await noChild('the reload');
      ({ tree } = await f.start({ type: 'session', file }, { KOA_RELOAD: '1' }));
      await turn(ask);
      const known = turns.slice(1).map(text => ['pelican', 'walnut'].filter(word => text.includes(word)).join('+'));
      console.log(`  known in the fork, after the switch and after the reload: ${known.join(', ')}; notices ${f.said.join(' | ')}`);
      check(known.join() === 'pelican,pelican+walnut,pelican+walnut', 'a session does not know what it must know');
    } finally {
      for (const hook of after) await hook();
      writeFileSync(settingsFile, settings);
    }
    await noChild('the end');
  },
  async search() {
    const agent = await open();
    await agent.prompt('Call the tool web_search exactly once with query "What is the latest LTS release line of Node.js?" and max_searches 1. Then answer with the version number.');
    const found = (await agent.entries()).filter(({ kind }) => kind === 'pi.tool-result').flatMap(({ model }) => model?.[0]?.role === 'toolResult' ? [model[0]] : []);
    check(found.length === 1 && found[0]?.toolName === 'web_search' && !found[0].isError, 'there is not one good web_search call');
    has(await results(agent), 'https://');
    await finish(agent);
  },
  // A headless Chrome of its own, never the user's.
  async devtools() {
    const dir = join(root, 'devtools'), page = join(dir, 'page.html');
    mkdirSync(dir);
    writeFileSync(page, '<title>none</title><script>document.title = "lamp-" + 6 * 7;</script>');
    writeFileSync(join(dir, 'mcp.json'), JSON.stringify({ mcpServers: { 'chrome-devtools': {
      command: 'npx', args: ['-y', 'chrome-devtools-mcp@latest', '--headless', '--isolated', '--no-usage-statistics', '--no-performance-crux'], env: { npm_config_cache: join(dir, 'npm'), TMPDIR: dir },
    } } }));
    const chrome = await loadMcp({ dirs: { ...dirs, config: dir }, cwd: dir, trusted: false, plugins });
    try {
      const agent = await open({ model: FAUX, installed: [chrome] }), started = Date.now();
      await scripted(agent, [fauxToolCall('codemode', { code: `const opened = JSON.stringify(await tools.mcp__chrome_devtools__new_page({ url: ${JSON.stringify(`file://${page}`)} })); const id = /(\\d+): [^\\\\]*page\\.html/.exec(opened); text(opened); text(JSON.stringify(await tools.mcp__chrome_devtools__evaluate_script({ ...(id ? { pageId: Number(id[1]) } : {}), function: '() => document.title' })));` })]);
      console.log(`  first script ${Date.now() - started} ms`);
      console.log(`  ${(await results(agent)).slice(0, 900)}`);
      has(await results(agent), 'lamp-42');
      check(using(dir) > 0, 'no process of the server was seen');
      await finish(agent);
    } finally { await chrome.close(); }
    await until('the end of the server and its Chrome', () => using(dir) === 0, 10_000);
  },
};
const NAMED = new Set(['search', 'devtools']);

let failures = 0;
const only = process.argv.slice(2);
for (const [name, run] of Object.entries(checks)) {
  if (only.length ? !only.includes(name) : NAMED.has(name)) continue;
  const started = Date.now(), before = opened.length;
  try {
    await Promise.race([run(), delay(55_000, undefined, { ref: false }).then(() => { throw new Error('no end in 55 s'); })]);
    console.log(`PASS ${name} (${((Date.now() - started) / 1000).toFixed(1)} s)`);
  } catch (error) {
    failures++;
    console.log(`FAIL ${name}: ${error instanceof Error ? error.message : error}`);
    for (const agent of opened.slice(before)) {
      console.log(await describe(agent).catch(() => '  closed'));
      await agent.close('quit');
    }
  }
}
await mcp.close();
await sandbox.close();
console.log(`tokens: input ${total.input}, output ${total.output}, cache read ${total.cacheRead}, cache write ${total.cacheWrite}; $${total.cost.toFixed(4)}`);
if (failures) process.exitCode = 1;
const stuck = setTimeout(() => {
  console.log(`FAIL end: the process does not end: ${process.getActiveResourcesInfo().join(', ')}`);
  process.exit(1);
}, 15_000).unref();
process.once('beforeExit', () => {
  clearTimeout(stuck);
  const left = children().length;
  console.log(left ? `FAIL end: ${left} children are left` : 'PASS end');
  if (left) process.exitCode = 1;
});
