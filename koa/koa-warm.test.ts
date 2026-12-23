import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { ModelRuntime, SettingsManager } from '@earendil-works/pi-coding-agent';
import type { AssistantMessage, SimpleStreamOptions } from '@earendil-works/pi-ai';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream';
import { createRegistry, defineExtension, GenerationTask, Harness, hook, MemoryStorage } from '@earendil-works/pi-durable';
import { CacheWarmer } from './node_modules/@earendil-works/pi-coding-agent/dist/core/cache-warmer.js';
import { viewOf } from './koa-session-fixture.ts';
import { cacheWarming } from './koa-warm.ts';
import { isRecord } from './text.ts';

const ctx = BACKGROUND_CONTEXT, DELAY = 270_000;
const usage = { input: 0, output: 1, cacheRead: 10_000, cacheWrite: 0, totalTokens: 10_001, cost: { input: 0, output: 0, cacheRead: 1, cacheWrite: 0, total: 1 } };
type Request = { model: string; messages: string; options: SimpleStreamOptions };

async function fixture(t: TestContext, { mode = 'idle', promptCache = true, free = false, virtual = false, decide }: { virtual?: boolean; decide?: Parameters<typeof cacheWarming>[0]['decide']; mode?: 'off' | 'streaming' | 'idle'; promptCache?: boolean; free?: boolean } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const requests: Request[] = [], payloads: unknown[] = [], dir = await mkdtemp('/tmp/koa-warm-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const models = await ModelRuntime.create({ authPath: `${dir}/auth.json`, modelsPath: null, refreshOnCreate: false });
  const definition = (id: string) => ({
    id, name: id, reasoning: false, input: ['text' as const], contextWindow: 200_000, maxTokens: 1000,
    cost: free ? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } : { input: 300, output: 1, cacheRead: 1, cacheWrite: 300 }, ...(promptCache ? { promptCache: { short: DELAY / 900 } } : {}),
  });
  models.registerProvider('warm', { api: 'warm', baseUrl: 'http://127.0.0.1:1', apiKey: 'faux', models: [definition('one'), definition('two')], streamSimple(model, request, options = {}) {
    requests.push({ model: model.id, messages: JSON.stringify(request.messages), options });
    const answer: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: 'Done' }], api: model.api, provider: model.provider, model: model.id, usage, stopReason: 'stop', timestamp: Date.now() };
    const out = createAssistantMessageEventStream();
    void (async () => { payloads.push(await options.onPayload?.({ max: options.maxTokens, messages: 'given', extra: 1 }, model)); out.push({ type: 'done', reason: 'stop', message: answer }); out.end(); })();
    return out;
  } });
  await models.getAvailable();
  const viewed: string[] = [], view = viewOf(models, {
    getModel(provider, id) { const model = models.getModel(provider, id); return model && virtual ? { ...model, api: 'pi-virtual' } : model; },
    streamSimple(model, ...rest) { viewed.push(model.api); return models.streamSimple(models.getModel(model.provider, model.id) ?? model, ...rest); },
  });
  const warm = cacheWarming({ CacheWarmer, models: view, plain: models, settings: SettingsManager.inMemory({ cacheWarming: mode }), ...(decide ? { decide } : {}) }), registry = createRegistry(), reports: unknown[] = [];
  registry.install(defineExtension({ name: 'payload', hooks: [hook(GenerationTask, { beforeProviderRequest: ({ payload }) => isRecord(payload) ? { payload: { max: payload.max, messages: 'changed' } } : undefined })] }));
  const harness = await Harness.open(new MemoryStorage(), { models: warm.models, registry, onReport: ({ error }) => reports.push(error), settings: { compaction: { keepRecentTokens: 1 } } }, ctx);
  const root = await harness.root(ctx, { agent: { model: { provider: 'warm', modelId: 'one' } } }), detach = await warm.follow(harness, root.id);
  let entries = 0;
  const observation = await harness.observeConversation(root.id, { advance: call => { if (call.kind === 'value') entries = call.value.entries.length; }, end() {} }, ctx);
  t.after(async () => { observation.detach(); detach(); await warm.close(); await harness.close(ctx); assert.deepEqual(reports, []); });
  return {
    warm, harness, root, requests, payloads, viewed, entries: () => entries,
    ask: async (content: string) => { await (await root.submit({ type: 'input', content }, ctx)).wait(ctx); await root.waitForIdle(ctx); },
    cost: async () => Object.values((await harness.usage(ctx)).models).reduce((sum, { cost }) => sum + cost.total, 0),
    // Lets the timers of `ms` run, and then all work that they started.
    async pass(ms: number) { t.mock.timers.tick(ms); for (let turn = 0; turn < 20; turn++) await new Promise(resolve => setImmediate(resolve)); },
  };
}

test('an idle agent sends its last request again before the cache ends, and the cost counts it', async t => {
  const { ask, pass, requests, payloads, viewed, cost, entries } = await fixture(t);
  await ask('Go');
  const before = entries();
  await pass(DELAY - 1);
  assert.equal(requests.length, 1);
  await pass(1);
  assert.equal(requests.length, 2);
  assert.equal(requests[1]?.messages, requests[0]?.messages);
  assert.deepEqual([requests[1]?.options.maxTokens, requests[1]?.options.maxRetries, requests[1]?.options.sessionId], [1, 0, requests[0]?.options.sessionId]);
  assert.deepEqual(payloads, [{ max: undefined, messages: 'changed' }, { max: 1, messages: 'changed' }]);
  assert.deepEqual(viewed, ['warm']);
  assert.equal(await cost(), 2);
  assert.equal(entries(), before);
  // pi's limit for an idle agent is 30 minutes.
  for (let at = 0; at < 20; at++) await pass(DELAY);
  assert.equal(requests.length, 7);
});

test('a new request replaces the warm request of the old one', async t => {
  const { ask, pass, requests } = await fixture(t);
  await ask('One');
  await pass(DELAY / 2);
  await ask('Two');
  await pass(DELAY / 2);
  assert.equal(requests.length, 2);
  await pass(DELAY / 2);
  assert.equal(requests.length, 3);
  assert.equal(requests[2]?.messages, requests[1]?.messages);
});

for (const [name, change] of [
  ['another model', async ({ root }) => { await root.configure({ model: { provider: 'warm', modelId: 'two' } }, ctx); }],
  ['a compaction', async ({ harness, root }) => { await harness.waitForTask(await root.compact(undefined, ctx), ctx); await root.waitForIdle(ctx); }],
  ['a close', async ({ warm }) => { await warm.close(); }],
] satisfies [string, (one: Awaited<ReturnType<typeof fixture>>) => Promise<void>][]) test(`${name} ends the warming`, async t => {
  const one = await fixture(t);
  await one.ask('One'); await one.ask('Two');
  await change(one);
  const before = one.requests.length;
  await one.pass(DELAY);
  assert.equal(one.requests.length, before);
});

test('a plugin decides over a warm request', async t => {
  const asked: string[] = [], { ask, pass, requests } = await fixture(t, { free: true, decide: async ({ type, action }) => { asked.push(`${type} ${action}`); return asked.length === 1 ? 'warm' : 'stop'; } });
  await ask('Go');
  for (let at = 0; at < 3; at++) await pass(DELAY);
  assert.equal(requests.length, 2);
  assert.deepEqual(asked, ['cache_warming_decision stop', 'cache_warming_decision stop']);
});

test('pi decides when the plugin fails', async t => {
  const { ask, pass, requests } = await fixture(t, { decide: async () => { throw Error('broken'); } });
  await ask('Go');
  await pass(DELAY);
  assert.equal(requests.length, 2);
});

for (const [name, options] of [
  ['the mode off', { mode: 'off' }], ['the mode streaming after the run', { mode: 'streaming' }], ['a model without a cache lifetime, as of pi-claude-bridge', { promptCache: false, free: true }], ['a model without a price', { free: true }],
] satisfies [string, Parameters<typeof fixture>[1]][]) test(`no warm request: ${name}`, async t => {
  const { ask, pass, requests } = await fixture(t, options);
  await ask('Go');
  await pass(DELAY);
  assert.equal(requests.length, 1);
});

test('a virtual model asks for no warm request', async t => {
  const asked: string[] = [], { ask, pass, requests } = await fixture(t, { virtual: true, decide: async ({ action }) => { asked.push(action); return 'warm'; } });
  await ask('Go');
  await pass(DELAY);
  assert.deepEqual([requests.length, asked], [1, []]);
});
