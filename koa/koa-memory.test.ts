import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fauxAssistantMessage, fauxToolCall, type FauxResponseFactory } from '@earendil-works/pi-ai';
import type { JsonValue } from './extension/index.ts';
import type { NativeSource, Store } from './koa-contract.ts';
import { loadPlugins } from './koa-plugins.ts';
import { loadSdk } from './koa-sdk.ts';
import { gate, prompt, sessionFixture } from './koa-session-fixture.ts';

process.env.PI_OFFLINE = '1';
const { dirs } = await loadSdk();
await mkdir(dirs.config, { recursive: true });

async function memory(settings: object): Promise<NativeSource> {
  // The memory reads its settings in the directory of the process.
  await writeFile(join(dirs.config, 'settings.json'), JSON.stringify({ 'observational-memory': settings }));
  const { native, problems } = await loadPlugins({ dirs, cwd: dirs.config, trusted: false, projects: [] });
  assert.deepEqual([problems, native.map(({ name }) => name)], [[], ['observational-memory']]);
  return native[0];
}
const stored = async (store: Store) => (await store.ledger()).map(entry => entry.type === 'custom' ? entry.customType : entry.type);
const observation = (text: string) => {
  const ids = [...text.matchAll(/\[Source entry id: (\d+)\]/g)].map(([, id]) => id);
  return fauxAssistantMessage(fauxToolCall('record_observations', { observations: [{ timestamp: '2026-12-23 10:00', content: 'the user said walrus', relevance: 'high', sourceEntryIds: ids }] }), { stopReason: 'toolUse' });
};

for (const how of ['abort', 'reload'] as const) test(`${how} in a compaction of the memory writes nothing more and asks the session's model for no summary`, async t => {
  // The model answers after the abort of its request too.
  const asked: string[] = [], held = gate(observation('[Source entry id: 1]'));
  let holds = true;
  const reply: FauxResponseFactory = (context, ...rest) => {
    const text = JSON.stringify(context.messages), kind = text.includes('NEW CONVERSATION CHUNK:') ? 'observer' : text.includes('<conversation>') ? 'summary' : 'answer';
    asked.push(kind);
    if (kind !== 'observer') return fauxAssistantMessage(kind);
    if (holds) return Reflect.apply(held.reply, undefined, [context, ...rest]);
    return context.messages.at(-1)?.role === 'toolResult' ? fauxAssistantMessage('done') : observation(text);
  };
  const one = await sessionFixture(t, { settings: { compaction: { keepRecentTokens: 1 } }, plugins: { native: [await memory({ passive: true })] }, replies: Array.from({ length: 20 }, () => reply) }), { session, notices } = one;
  for (const id of ['p', 'q']) {
    const from = one.events.length;
    await session.submit(prompt(id, 'walrus '.repeat(200)));
    await one.until(({ type }) => type === 'agent_settled', from);
  }
  const cut = session.compact().then(() => 'done', () => 'cut');
  await held.entered;
  holds = false;
  // Two guards cover the reload, and one is enough: the memory gives no answer after koa.signal aborts, and gates.watch() of koa/koa-session.ts holds one.
  if (how === 'reload') await session.close('reload'); else await session.abort();
  assert.equal(await cut, 'cut');
  for (let turn = 0; turn < 50; turn++) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([asked, notices.filter(({ level }) => level !== 'info')], [['answer', 'answer', 'observer'], []]);
  const next = await one.reopen('quit');
  if (how === 'reload') {
    // The next host goes on with it, and the memory makes the summary.
    while (!(await stored(next.store)).includes('compaction')) await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(await stored(next.store), ['om.observations.recorded', 'om.folded', 'compaction']);
    assert.match(JSON.stringify(await next.store.ledger()), /walrus/);
  } else assert.deepEqual(await stored(next.store), []);
  assert.equal(asked.includes('summary'), false);
});

test('a quit waits until the memory has stored what its worker found', async t => {
  const source = await memory({ observeAfterTokens: 50, reflectAfterTokens: 1_000_000, consolidateWhenIdle: true }), storing = Promise.withResolvers<void>(), goes = Promise.withResolvers<void>();
  const slow: NativeSource = { ...source, extension: { ...source.extension, create: koa => source.extension.create(Object.create(koa, { append: { value: async (type: string, data: JsonValue) => {
    storing.resolve();
    await goes.promise;
    return koa.append(type, data);
  } } })) } };
  const reply: FauxResponseFactory = ({ messages }) => {
    const text = JSON.stringify(messages);
    return !text.includes('NEW CONVERSATION CHUNK:') || messages.at(-1)?.role === 'toolResult' ? fauxAssistantMessage('done') : observation(text);
  };
  const one = await sessionFixture(t, { plugins: { native: [slow] }, replies: Array.from({ length: 5 }, () => reply) });
  await one.session.submit(prompt('p', 'walrus '.repeat(200)));
  await storing.promise;
  const closed = one.session.close('quit');
  // A session that does not wait has closed by then.
  await Promise.race([closed, setTimeout(200)]);
  goes.resolve();
  await closed;
  assert.deepEqual(await stored((await one.reopen('quit')).store), ['om.observations.recorded']);
});
