import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { createFauxCore, type AssistantMessage, type FauxModelDefinition, type FauxResponseFactory } from '@earendil-works/pi-ai';
import { ModelRuntime, type SessionStartEvent } from '@earendil-works/pi-coding-agent';
import { CodemodeSandbox } from '@earendil-works/pi-codemode';
import type { Extension } from '@earendil-works/pi-durable';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import type { Bound, CloseReason, Dirs, Input, OpenSession, Plugins, Session, SessionEvent } from './koa-contract.ts';
import { attachRun } from './koa-job-run.ts';
import { openSession, type SessionParts } from './koa-session.ts';
import { openStore } from './koa-store.ts';
import { xdgEnv } from './koa-fake-provider.ts';
import { koaDirs } from './koa-sdk.ts';

// loadSdk() takes the directories of its model runtime from the environment, one time for a process.
const home = mkdtempSync('/tmp/koa-home-');
process.on('exit', () => rmSync(home, { recursive: true, force: true }));
Object.assign(process.env, xdgEnv(home));

export type FixtureReply = AssistantMessage | FauxResponseFactory;
export type FixtureOptions = {
  replies?: FixtureReply[]; dir?: string; file?: string; extensions?: Extension[]; plugins?: Partial<Omit<Plugins, 'bind'>> & { bind?(plan: Parameters<Plugins['bind']>[0]): Bare }; root?: boolean; settings?: object; models?: FauxModelDefinition[]; tokensPerSecond?: number; promptCache?: { short: number }; waits?: boolean; plan?: Partial<Parameters<OpenSession>[0]>; parts?: Partial<SessionParts>;
};

// A reply that waits until the test opens it. An abort ends the wait.
export function gate(reply: AssistantMessage) {
  const entered = Promise.withResolvers<void>(), opened = Promise.withResolvers<void>();
  const step: FauxResponseFactory = async (_context, options) => {
    entered.resolve();
    options?.signal?.addEventListener('abort', () => opened.resolve(), { once: true });
    await opened.promise;
    return reply;
  };
  return { reply: step, entered: entered.promise, open: () => opened.resolve() };
}

// A runtime with some members replaced, as Bound.models.
export const viewOf = (models: ModelRuntime, over: Partial<ModelRuntime>): ModelRuntime => new Proxy(models, {
  get(target, key) {
    const value: unknown = Reflect.get(key in over ? over : target, key, target);
    return typeof value === 'function' ? value.bind(target) : value;
  },
});

// The fixture adds `models`.
export type Bare = Omit<Bound, 'models'> & Partial<Pick<Bound, 'models'>>;
export const bare = (): Bare => ({
  extensions: [], commands: [], onExtension: () => () => {}, start: async () => {}, shutdown: async () => {}, input: async () => ({ action: 'continue' }), userBash: async () => undefined, cacheWarming: async ({ action }) => action, annotate: () => undefined,
  resources: async () => ({ skillPaths: [], promptPaths: [] }), beforePrompt: async () => [], beforeSwitch: async () => true, beforeFork: async () => true,
});

export const noPlugins = (models: ModelRuntime): Plugins => ({
  models, problems: [], notices: [], memory: undefined, native: [], mcpServers: { list: () => [], onChange: () => () => {}, onCall: () => () => {} },
  bind: () => ({ models, ...bare() }),
});

// The commands that a failed test left. A run does not keep the process alive.
async function stopRuns(root: string) {
  if (!existsSync(root)) return;
  const alive = setInterval(() => {}, 1000);
  try {
    for (const file of await readdir(root, { recursive: true })) {
      if (basename(file) !== 'socket') continue;
      const run = await attachRun(join(root, dirname(file)));
      run?.stop(0);
      await run?.ended;
    }
  } finally { clearInterval(alive); }
}

export async function sessionFixture(t: { after(hook: () => unknown): void }, options: FixtureOptions = {}) {
  const dir = options.dir ?? await mkdtemp('/tmp/koa-session-'), dirs = koaDirs({}, dir), file = options.file ?? join(dir, 'session.sqlite');
  const sessions: Session[] = [];
  t.after(async () => {
    try { for (const session of sessions) await session.close('quit'); }
    finally { await stopRuns(dir); await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }); }
  });
  await mkdir(dirs.config, { recursive: true });
  await writeFile(join(dirs.config, 'settings.json'), JSON.stringify({ retry: { baseDelayMs: 1 }, ...options.settings }));
  const faux = createFauxCore({ ...(options.models ? { models: options.models } : {}), ...(options.tokensPerSecond ? { tokensPerSecond: options.tokensPerSecond } : {}) });
  faux.setResponses(options.replies ?? []);
  const models = await ModelRuntime.create({ authPath: join(dirs.config, 'auth.json'), modelsPath: null, refreshOnCreate: false });
  models.registerProvider(faux.provider, { api: faux.api, baseUrl: 'http://127.0.0.1:1', apiKey: 'faux', streamSimple: faux.streamSimple, models: faux.models.map(({ id, name, reasoning, input, cost, contextWindow, maxTokens }) => ({ id, name, reasoning, input, cost, contextWindow, maxTokens, ...(options.promptCache ? { promptCache: options.promptCache } : {}) })) });
  await models.getAvailable();
  const sandbox = new CodemodeSandbox();
  const notices: { message: string; level: string }[] = [];

  const start = async (reason: SessionStartEvent['reason']) => {
    const events: SessionEvent[] = [], watchers = new Set<(event: SessionEvent) => void>();
    const store = await openStore(file, existsSync(file) ? undefined : { id: 'session-1', cwd: dir });
    if ('type' in store) throw Error(`The file ${file} is in use`);
    const session = await openSession({
      store, models, plugins: { ...noPlugins(models), ...options.plugins, bind: plan => ({ models: options.plan?.models ?? models, ...(options.plugins?.bind ?? bare)(plan) }) }, extensions: options.extensions ?? [], root: options.root ?? true, dirs, trusted: false, reason, sandbox, env: new NodeExecutionEnv({ cwd: dir }), skillPaths: [], prompt: { guidelines: [] },
      ui: { select: async () => undefined, input: async () => undefined, confirm: async () => false, editor: async () => undefined, notify: (message, level = 'info') => { notices.push({ message, level }); }, setStatus() {}, setEditorText() {} },
      ...options.plan,
    }, {
      loadContext: async () => ({ files: [], skills: [], templates: [], problems: [], expand: text => text }), idleCompactionDue: async () => false, ...options.parts,
    });
    sessions.push(session);
    session.subscribe(event => { events.push(event); for (const watch of [...watchers]) watch(event); });
    if (!options.waits) session.resume();
    // The first event since `from` that matches, also one that came already.
    const until = (matches: (event: SessionEvent) => boolean, from = 0) => new Promise<SessionEvent>(resolve => {
      const found = events.slice(from).find(matches);
      if (found) return resolve(found);
      const watch = (event: SessionEvent) => { if (matches(event)) { watchers.delete(watch); resolve(event); } };
      watchers.add(watch);
    });
    return { session, store, events, until };
  };
  type Running = Awaited<ReturnType<typeof start>> & { faux: typeof faux; models: ModelRuntime; notices: typeof notices; dir: string; dirs: Dirs; file: string; reopen(close?: CloseReason): Promise<Running> };
  const running = async (reason: SessionStartEvent['reason']): Promise<Running> => {
    const one = await start(reason);
    return { ...one, faux, models, notices, dir, dirs, file, reopen: async (close = 'reload') => { await one.session.close(close); return running(close === 'reload' ? 'reload' : 'resume'); } };
  };
  return running('startup');
}

export const prompt = (id: string, text = id, more: Partial<Extract<Input, { type: 'user' }>> = {}) => ({ type: 'user' as const, id, mode: 'prompt' as const, text, images: [], ...more });
export const notice = (id: string, content = id, more: Partial<Extract<Input, { type: 'custom' }>> = {}) => ({ type: 'custom' as const, id, mode: 'followUp' as const, customType: 'koa.notice', content, display: true, ...more });
