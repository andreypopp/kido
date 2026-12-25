import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { createFauxCore, fauxAssistantMessage, fauxToolCall, type AssistantMessage, type Context } from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { CodemodeSandbox } from '@earendil-works/pi-codemode';
import { createTree, hostFacts, type Agent, type Kit, type RootStart, type Tree, type TreeOptions } from './koa-agents.ts';
import { resolveTrust } from './koa-context.ts';
import { fixtureSettings } from './koa-fake-provider.ts';
import { endRuns } from './koa-run-fixture.ts';
import type { Input, Session, SessionEvent } from './koa-contract.ts';
import { createHostEnv, openEnv, runtimePrompt, shellRun } from './koa-env.ts';
import { forkSession } from './koa-fork.ts';
import { attachRun, runDir, startRun } from './koa-job-run.ts';
import { koaDirs, loadSdk } from './koa-sdk.ts';
import { noPlugins } from './koa-session-fixture.ts';
import { openSession } from './koa-session.ts';
import { importSession } from './koa-import.ts';
import { listSessions, openStore } from './koa-store.ts';
import { attachments } from './koa-attach.ts';
import { createView, type AgentView, type TopicModels } from './koa-view.ts';
import { contentText } from './text.ts';

export type Asked = { text: string; role: string; context: Context };
export type Answer = (asked: Asked) => AssistantMessage | string | Promise<AssistantMessage | string>;
export type TreeFixture = { answer: Answer; dir?: string; kit?: Partial<Kit>; options?: Partial<TreeOptions>; env?: NodeJS.ProcessEnv; deaf?: boolean; settings?: object; tokensPerSecond?: number };   // deaf: the provider does not hear an abort

export const call = (name: string, args: Parameters<typeof fauxToolCall>[1], id: string = randomUUID()): AssistantMessage => fauxAssistantMessage(fauxToolCall(name, args, { id }), { stopReason: 'toolUse' });
export const prompt = (id: string, text = id): Input => ({ type: 'user', id, mode: 'prompt', text, images: [] });

// The root spawns one child on 'go'. The child answers when `work` does.
export const spawning = (work: () => Promise<string>, reported: () => void = () => {}): Answer => async ({ role, text }) => {
  if (text === 'go') return call('spawn_agent', { topic: 'Work', name: 'kid', task: 'do the work' });
  if (text.includes('do the work')) return work();
  if (role === 'user' && text.includes('notice from kid') && text.includes('the result')) { reported(); return 'thanks'; }
  return 'waiting';
};

export async function eventually(holds: () => unknown, what: string, ms = 5000): Promise<void> {
  for (const end = Date.now() + ms; !await holds();) {
    if (Date.now() > end) throw Error(`${what} did not happen in ${ms} ms`);
    await new Promise(resolve => { setTimeout(resolve, 5); });
  }
}

export function settled(session: Session): Promise<void> {
  return new Promise(resolve => { const stop = session.subscribe((event: SessionEvent) => { if (event.type === 'agent_settled') { stop(); resolve(); } }); });
}

export const open = (agent: Agent): Session => { if (!agent.session) throw Error(`${agent.name} is not open`); return agent.session; };

function treeView(name: string, cwd: string, dir: string, said: string[], errors: string[], models?: () => TopicModels | undefined): AgentView {
  const view = createView({
    ...(models ? { root: models } : {}), dir: join(dir, 'views', randomUUID()), metrics: false, attached: attachments(() => dir), name, cwd, home: dir,
    compose: own => ({ ...own, jobs: [], agents: [], pathEditor: false, topics: [], merged: [], children: [], view: { type: 'root', id: '', path: [] } }),
    status() {}, title() {}, closed: () => false, abortCommand() {}, cancelEditor() {}, shutdown() {}, changed() {},
  });
  const { answer, failed, notice } = view.feed, say = (message: string, level: string) => { said.push(message); if (level === 'error') errors.push(`${name}: ${message}`); };
  view.feed.answer = (result, ...rest) => { if (result.type === 'text') say(result.text.text, result.level); return answer(result, ...rest); };
  view.feed.failed = (message, topic) => { say(message, 'error'); failed(message, topic); };
  view.feed.notice = (message, level, ...rest) => { say(message, level); return notice(message, level, ...rest); };
  return view;
}

export async function treeFixture(t: { after(hook: () => unknown): void }, { answer, dir: given, kit: parts, options, env = {}, deaf = false, settings, tokensPerSecond }: TreeFixture) {
  const dir = given ?? await realpath(await mkdtemp('/tmp/koa-tree-')), dirs = koaDirs({}, dir);
  const trees: Tree[] = [];
  t.after(async () => { await Promise.all(trees.map(tree => tree.close('quit'))); if (!given) await endRuns(dir); await rm(dir, { recursive: true, force: true }); });
  await mkdir(dirs.config, { recursive: true });
  await writeFile(join(dirs.config, 'settings.json'), JSON.stringify(fixtureSettings({ retry: { baseDelayMs: 1 }, koa: { topics: { model: 'off' } }, ...settings })));
  const faux = createFauxCore(tokensPerSecond ? { tokensPerSecond } : {}), library = await loadSdk(), said: string[] = [], errors: string[] = [];
  faux.setResponses(Array.from({ length: 200 }, () => async (context: Context, call?: { signal?: AbortSignal }) => {
    const cut = new Promise<string>(resolve => { if (!deaf) call?.signal?.addEventListener('abort', () => { resolve('cut'); }, { once: true }); });
    const last = context.messages.findLast(({ role }) => role !== 'system'), reply = await Promise.race([answer({ text: last ? contentText(last.content, '') : '', role: last?.role ?? '', context }), cut]);
    return typeof reply === 'string' ? fauxAssistantMessage(reply) : reply;
  }));
  const models = await ModelRuntime.create({ authPath: join(dirs.config, 'auth.json'), modelsPath: join(dirs.config, 'models.json'), refreshOnCreate: false });
  models.registerProvider(faux.provider, { api: faux.api, baseUrl: 'http://127.0.0.1:1', apiKey: 'faux', streamSimple: faux.streamSimple, models: faux.models.map(({ id, name, reasoning, input, cost, contextWindow, maxTokens }) => ({ id, name, reasoning, input, cost, contextWindow, maxTokens })) });
  await models.getAvailable();
  const kit: Kit = {
    library, sandbox: new CodemodeSandbox(), openStore, listSessions, forkSession, importSession, resolveTrust, openEnv, createHostEnv, shellRun, runtimePrompt, startRun, attachRun, runDir,
    openSession,
    loadPlugins: async () => noPlugins(models),
    loadMcp: async () => ({ extensions: [], onExtension: () => () => {}, command: { name: 'mcp', description: '', run: async () => {} }, problems: [], close: async () => {} }),
    ...parts,
  };
  const start = async (selection: RootStart = { type: 'continue' }, { KOA_RELOAD: reload, ...more }: NodeJS.ProcessEnv = {}, cwd = dir, model = `${faux.models[0].provider}/${faux.models[0].id}`) => {
    let built: Tree | undefined;
    const tree: Tree = built = createTree({
      kit, dirs, sessionDirectory: undefined, name: undefined, model, runtime: undefined, browser: false, pathEditor: false, skills: { ko: join(import.meta.dirname, 'skills/ko'), app: join(import.meta.dirname, 'skills/ko-app'), extension: join(import.meta.dirname, 'skills/koa-extension') }, reloaded: reload !== undefined,
      facts: hostFacts({ PATH: process.env.PATH, HOME: dir, ...env, ...more }, cwd), rootView: treeView('', dir, dir, said, errors, () => built?.topicModels), makeView: (_agent, name, cwd) => treeView(name, cwd, dir, said, errors),
      jobOutput() {}, jobChanged() {}, editors: () => [], pageAsked: () => undefined, beforeStop() {}, changed() {}, delivered() {}, shutdown() {}, resumed() {}, closeRoot: () => 'ack', ...options,
    });
    trees.push(tree);
    const { continued, notices } = await tree.start(selection, cwd);
    return { tree, continued, notices: notices.map(({ text }) => text), levels: notices.map(({ level }) => level) };
  };
  return { dir, dirs, said, errors, kit, start, trees };
}

export const children = (tree: Tree): Agent[] => tree.all().filter(agent => agent.parent && agent.session);
export const entriesOf = async (agent: Agent) => open(agent).store.since(0);
export const shownReports = (agent: Agent): number => agent.view.feed.items().filter(({ kind, peer }) => kind === 'agent' && peer?.name === 'kid').length;
