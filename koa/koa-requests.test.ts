import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createAssistantMessageEventStream, fauxAssistantMessage, type AssistantMessage, type Message, type ProviderHeaders, type SimpleStreamOptions } from '@earendil-works/pi-ai';
import type { ModelRouteRequest, VirtualModelStateData } from '@earendil-works/pi-coding-agent';
import { agentRequests, registerRouter, routerKey } from './koa-requests.ts';
import { loadSdk } from './koa-sdk.ts';

const root = mkdtempSync('/tmp/koa-requests-');
process.on('exit', () => rmSync(root, { recursive: true, force: true }));
process.env.PI_OFFLINE = '1';
const { pi } = await loadSdk();

async function setup() {
  const models = await pi.ModelRuntime.create({ authPath: join(root, 'auth.json'), modelsPath: join(root, 'models.json') });
  const calls: { model: string; options: SimpleStreamOptions | undefined }[] = [], routes: ModelRouteRequest[] = [], stored: VirtualModelStateData[] = [], seen: unknown[] = [];
  const next: { stopReason: AssistantMessage['stopReason']; target: string } = { stopReason: 'stop', target: 'small' };
  const physical = (id: string, contextWindow: number, maxTokens: number) => ({ id, name: id, reasoning: true, input: ['text' as const], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow, maxTokens });
  models.registerProvider('real', { baseUrl: 'x', apiKey: 'key-of-real', api: 'real', models: [physical('small', 1000, 100), physical('large', 9000, 900)], streamSimple(model, _context, options) {
    calls.push({ model: model.id, options });
    const stream = createAssistantMessageEventStream(), message = { ...fauxAssistantMessage('hi', { stopReason: next.stopReason }), api: model.api, provider: model.provider, model: model.id, timestamp: calls.length };
    void (async () => {
      await options?.onResponse?.({ status: 200, headers: { a: 'b' } }, model);
      await options?.onProviderStreamEvent?.({ raw: 1 }, model);
      stream.push(message.stopReason === 'error' ? { type: 'error', reason: 'error', error: message } : { type: 'done', reason: 'stop', message });
    })();
    return stream;
  } });
  const router = (name: string) => (request: ModelRouteRequest) => {
    routes.push(request);
    return { model: models.getModel('real', next.target) ?? assert.fail(), thinkingLevel: 'high' as const, state: { name, turns: routes.length } };
  };
  registerRouter(models, { provider: 'auto', id: 'pick', name: 'Pick', thinkingLevels: ['off', 'low'], route: router('template') });
  const requests = agentRequests(models, {
    async headers(headers) { return { ...headers, own: 'yes' }; },
    async response({ status }) { seen.push(status); }, async event(data, model) { seen.push([data, model.id]); },
    wrote: ({ timestamp }) => timestamp !== 99, store(state) { stored.push(state); },
  });
  const virtual = () => requests.models.getModel('auto', 'pick') ?? assert.fail();
  return { models, requests, calls, routes, stored, seen, next, router, virtual };
}
const user = (timestamp: number): Message => ({ role: 'user', content: 'go', timestamp });

test('a virtual model is routed for each request with the reason, the state and the failure of pi', async () => {
  const { requests, calls, routes, stored, next, router, virtual } = await setup();
  requests.routers.set(routerKey('auto', 'pick'), router('agent'));
  requests.restore([{ provider: 'auto', modelId: 'pick', state: 'old' }], undefined);
  assert.equal(virtual().contextWindow, 0);
  const ask = (messages: Message[], options: SimpleStreamOptions = {}) => requests.models.streamSimple(virtual(), { messages }, { reasoning: 'low', ...options }).result();
  const first = await ask([user(1)], { maxTokens: 500, apiKey: 'key-of-auto' });
  assert.deepEqual([first.provider, first.model], ['real', 'small']);
  assert.deepEqual([calls[0]?.options?.maxTokens, calls[0]?.options?.reasoning, calls[0]?.options?.apiKey], [100, 'high', 'key-of-real']);
  assert.equal(virtual().contextWindow, 1000);
  next.stopReason = 'error';
  next.target = 'large';
  const stale = { ...first, thinkingLevel: 'low' as const };
  await ask([user(1), stale, user(99)]);
  next.stopReason = 'stop';
  await ask([user(1), stale]);
  await ask([user(1), stale, user(5)]);
  assert.deepEqual(routes.map(({ reason, state, thinkingLevel }) => [reason, state, thinkingLevel]), [
    ['user', 'old', 'low'], ['continuation', { name: 'agent', turns: 1 }, 'low'], ['retry', { name: 'agent', turns: 2 }, 'low'], ['user', { name: 'agent', turns: 3 }, 'low'],
  ]);
  assert.deepEqual(routes.map(({ previous, failed }) => [previous?.model.id, previous?.thinkingLevel, failed?.model.id]), [[undefined, undefined, undefined], ['small', 'high', undefined], ['small', 'high', 'large'], ['small', 'high', undefined]]);
  assert.deepEqual(stored.at(-1), { provider: 'auto', modelId: 'pick', state: { name: 'agent', turns: 4 } });
  assert.equal(virtual().contextWindow, 9000);
});

test('a failure is forgotten when the run ends, and a router that fails gives an answer with the error', async () => {
  const { requests, routes, next, virtual } = await setup();
  const ask = () => requests.models.streamSimple(virtual(), { messages: [user(1)] }).result();
  next.stopReason = 'error';
  await ask();
  requests.runEnded();
  await ask();
  assert.deepEqual(routes.map(({ reason }) => reason), ['user', 'user']);
  next.target = 'absent';
  requests.routers.set(routerKey('auto', 'pick'), () => { throw new Error('no route'); });
  const failed = await ask();
  assert.deepEqual([failed.stopReason, failed.errorMessage, failed.model], ['error', 'no route', 'pick']);
});

test('the provider events reach the agent, the callbacks of the request stay, and a summary has only the headers', async () => {
  const { models, requests, calls, routes, seen } = await setup(), kept: unknown[] = [];
  const small = requests.models.getModel('real', 'small') ?? assert.fail();
  assert.deepEqual(small, models.getModel('real', 'small'));
  const options = { transformHeaders: (headers: ProviderHeaders) => ({ ...headers, first: '1' }), onResponse: () => { kept.push('response'); }, onProviderStreamEvent: () => { kept.push('event'); } };
  await requests.models.streamSimple(small, { messages: [user(1)] }, options).result();
  const own = calls[0]?.options?.headers;
  assert.deepEqual([own?.first, own?.own], ['1', 'yes']);
  assert.deepEqual([seen, kept], [[200, [{ raw: 1 }, 'small']], ['response', 'event']]);
  await requests.models.completeSimple(requests.models.getModel('auto', 'pick') ?? assert.fail(), { messages: [user(1)] });
  assert.equal(routes[0]?.reason, 'direct');
  assert.equal(calls[1]?.options?.headers?.own, 'yes');
  assert.equal(seen.length, 2);
  await models.streamSimple(small, { messages: [user(1)] }).result();
  assert.equal(calls[2]?.options?.headers?.own, undefined);
});
