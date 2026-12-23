import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { obj } from '@earendil-works/pi-schema';
import { gate, prompt, sessionFixture, type FixtureReply } from '../koa-session-fixture.ts';

const [dir = '', at = ''] = process.argv.slice(2);
const exit = (): never => process.exit(9);
const tool = (name: string, replay: 'safe' | 'unsafe') => defineTool({ name, description: name, parameters: obj({}), replay, execute: async () => { appendFileSync(join(dir, 'effects'), `${name}\n`); return exit(); } });
const held = gate(fauxAssistantMessage('never')), calls = gate(fauxAssistantMessage(fauxToolCall('safe', {}), { stopReason: 'toolUse' }));
const replies: Record<string, FixtureReply[]> = {
  called: [calls.reply], submitted: [held.reply], queued: [held.reply], stopped: [held.reply, held.reply], held: [held.reply], steered: [held.reply, held.reply], compacting: [fauxAssistantMessage(fauxToolCall('read', { path: 'a.txt' }), { stopReason: 'toolUse' }), fauxAssistantMessage('first'), held.reply, exit], request: [exit], stream: [fauxAssistantMessage('word '.repeat(2000))],
  safe: [fauxAssistantMessage(fauxToolCall('safe', {}), { stopReason: 'toolUse' })], unsafe: [fauxAssistantMessage(fauxToolCall('unsafe', {}), { stopReason: 'toolUse' })],
  cut: [fauxAssistantMessage(fauxToolCall('safe', {}), { stopReason: 'length' })], compaction: [fauxAssistantMessage('first'), exit], summary: [fauxAssistantMessage('first'), exit],
  uncompacted: [fauxAssistantMessage('first'), fauxAssistantMessage([], { stopReason: 'error', errorMessage: 'no summary' })],
};
let due = false;
const { session, store, until } = await sessionFixture({ after() {} }, {
  dir, replies: replies[at] ?? [], settings: { compaction: { keepRecentTokens: 1 }, retry: { enabled: at !== 'uncompacted' } }, extensions: [defineExtension({ name: 'exit', tools: [tool('safe', 'safe'), tool('unsafe', 'unsafe')] })],
  ...(at === 'stream' ? { tokensPerSecond: 200 } : {}), parts: { idleCompactionDue: async () => due },
});
if (at === 'unsent') store.storage.commit = async () => exit();
if (at === 'stream') session.subscribe(event => { if (event.type === 'message_update') exit(); });
if (at === 'cut') session.subscribe(event => { if (event.type === 'turn_end') exit(); });
if (at === 'uncompacted') session.subscribe(event => { if (event.type === 'compaction_end') exit(); });
if (['compaction', 'summary', 'uncompacted', 'compacting'].includes(at)) { await session.submit(prompt('old')); await until(event => event.type === 'agent_settled'); due = at !== 'compacting'; }
await session.submit(prompt('p'));
if (at === 'submitted') exit();
if (at === 'called') { await calls.entered; await session.submit(prompt('q')); calls.open(); }
if (at === 'queued') { await held.entered; await session.submit(prompt('q')); await session.submit(prompt('r', 'r', { mode: 'steer' })); exit(); }
const exitAfter = (text: string) => {
  const { storage } = store, commit = storage.commit.bind(storage);
  storage.commit = async (...args) => { const done = await commit(...args); return JSON.stringify(args).includes(text) ? exit() : done; };
};
if (['held', 'steered', 'compacting'].includes(at)) {
  await held.entered;
  for (const input of [prompt('q'), prompt('r', 'r', { mode: 'steer' })]) await session.submit(input);
  if (at === 'held') exit();
  if (at === 'steered') { exitAfter('"koa.user"'); held.open(); }
  else await session.compact();
}
if (at === 'stopped') {
  await held.entered;
  for (const input of [prompt('q'), prompt('r', 'r', { mode: 'steer' }), prompt('s')]) await session.submit(input);
  exitAfter('"continue"');
  await session.abort();
}
await new Promise(() => { setInterval(() => {}, 1000); });
