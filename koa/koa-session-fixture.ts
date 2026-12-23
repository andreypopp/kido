import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createFauxCore, type AssistantMessage, type FauxModelDefinition, type FauxResponseFactory } from '@earendil-works/pi-ai';
import { ModelRuntime, SettingsManager, type SessionStartEvent } from '@earendil-works/pi-coding-agent';
import { CodemodeSandbox } from '@earendil-works/pi-codemode';
import type { Extension } from '@earendil-works/pi-durable';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import type { Bound, CloseReason, Input, OpenSession, Plugins, SessionEvent } from './koa-contract.ts';
import { findInitialModel } from './node_modules/@earendil-works/pi-coding-agent/dist/core/model-resolver.js';
import { processImage } from './node_modules/@earendil-works/pi-coding-agent/dist/utils/image-process.js';
import { openSession, type SessionParts } from './koa-session.ts';
import { openStore } from './koa-store.ts';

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
  models, problems: [], memory: undefined, mcpServers: { list: () => [], onChange: () => () => {}, onCall: () => () => {} },
  bind: () => ({ models, ...bare() }),
});

export async function sessionFixture(t: { after(hook: () => unknown): void }, options: FixtureOptions = {}) {
  const dir = options.dir ?? await mkdtemp('/tmp/koa-session-'), agentDir = join(dir, 'agent'), file = options.file ?? join(dir, 'session.sqlite');
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(agentDir, { recursive: true });
  await writeFile(join(agentDir, 'settings.json'), JSON.stringify({ retry: { baseDelayMs: 1 }, ...options.settings }));
  const faux = createFauxCore({ ...(options.models ? { models: options.models } : {}), ...(options.tokensPerSecond ? { tokensPerSecond: options.tokensPerSecond } : {}) });
  faux.setResponses(options.replies ?? []);
  const models = await ModelRuntime.create({ authPath: join(agentDir, 'auth.json'), modelsPath: null, refreshOnCreate: false });
  models.registerProvider(faux.provider, { api: faux.api, baseUrl: 'http://127.0.0.1:1', apiKey: 'faux', streamSimple: faux.streamSimple, models: faux.models.map(({ id, name, reasoning, input, cost, contextWindow, maxTokens }) => ({ id, name, reasoning, input, cost, contextWindow, maxTokens, ...(options.promptCache ? { promptCache: options.promptCache } : {}) })) });
  await models.getAvailable();
  const sandbox = new CodemodeSandbox(), pi = await import('@earendil-works/pi-coding-agent');
  const notices: { message: string; level: string }[] = [];

  const start = async (reason: SessionStartEvent['reason']) => {
    const events: SessionEvent[] = [], watchers = new Set<(event: SessionEvent) => void>();
    const store = await openStore(file, existsSync(file) ? undefined : { id: 'session-1', cwd: dir });
    if ('type' in store) throw Error(`The file ${file} is in use`);
    const session = await openSession({
      store, models, plugins: { ...noPlugins(models), ...options.plugins, bind: plan => ({ models: options.plan?.models ?? models, ...(options.plugins?.bind ?? bare)(plan) }) }, extensions: options.extensions ?? [], root: options.root ?? true, agentDir, trusted: false, reason, sandbox, env: new NodeExecutionEnv({ cwd: dir }), skillPaths: [], prompt: { guidelines: [] },
      ui: { select: async () => undefined, input: async () => undefined, confirm: async () => false, editor: async () => undefined, notify: (message, level = 'info') => { notices.push({ message, level }); }, setStatus() {}, setEditorText() {} },
      ...options.plan,
    }, {
      sdk: { pi, findInitialModel, processImage, settings: ({ cwd, agentDir, trusted }) => SettingsManager.create(cwd, agentDir, { projectTrusted: trusted }) },
      loadContext: async () => ({ files: [], skills: [], templates: [], problems: [], expand: text => text }), idleCompactionDue: async () => false, ...options.parts,
    });
    t.after(() => session.close('quit'));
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
  type Running = Awaited<ReturnType<typeof start>> & { faux: typeof faux; models: ModelRuntime; notices: typeof notices; dir: string; agentDir: string; file: string; reopen(close?: CloseReason): Promise<Running> };
  const running = async (reason: SessionStartEvent['reason']): Promise<Running> => {
    const one = await start(reason);
    return { ...one, faux, models, notices, dir, agentDir, file, reopen: async (close = 'reload') => { await one.session.close(close); return running(close === 'reload' ? 'reload' : 'resume'); } };
  };
  return running('startup');
}

export const prompt = (id: string, text = id, more: Partial<Extract<Input, { type: 'user' }>> = {}) => ({ type: 'user' as const, id, mode: 'prompt' as const, text, images: [], ...more });
export const notice = (id: string, content = id, more: Partial<Extract<Input, { type: 'custom' }>> = {}) => ({ type: 'custom' as const, id, mode: 'followUp' as const, customType: 'koa.notice', content, display: true, ...more });
