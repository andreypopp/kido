import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agentFixture, at, get, movedId, pollUntil, text } from './koa-agent-fixture.ts';
import { deriveRecords } from './koa-status.ts';
import { allTopics } from './koa-topics.ts';
import { call } from './koa-tree-fixture.ts';

for (const mode of ['one', 'empty', 'choose', 'off', 'timeout', 'failure', 'invalid'] as const) test(`a moved root bash takes its turn topic (${mode})`, async t => {
  const s = await agentFixture(t, { env: { KO_JOB_MOVE_MS: '50' } }), { view } = s.root, end = s.gate('end'), prompts: string[] = [], chosen = Promise.withResolvers<string>();
  const A = await view.workTopic('Alpha'), B = await view.workTopic('Beta');
  if (mode === 'timeout') s.models.namingDeadlineMs = 5;
  if (mode !== 'off') s.models.small = { async complete(context, signal) {
    prompts.push(JSON.stringify(context));
    switch (mode) {
      case 'choose': return chosen.promise;
      case 'timeout': return new Promise((_resolve, reject) => { signal.addEventListener('abort', () => { reject(signal.reason); }, { once: true }); });
      case 'failure': throw Error('small model failed');
      case 'invalid': return '3';
      default: throw Error('one topic does not need a model');
    }
  } };
  const bash = call('bash', { command: end.wait }, 'move');
  if (mode === 'one' || mode === 'empty') s.on('Start in Alpha', ...(mode === 'one' ? [bash] : [call('post_message', { topic: A, message: 'Done' })]));
  else s.on('Start in Alpha', call('post_message', { topic: B, message: 'A post in Beta' }), bash);
  await s.say(s.root, 'Start in Alpha', { topic: A });
  if (mode === 'empty') {
    await s.idle(s.root);
    s.on('No topic on this turn', bash);
    await s.root.extension?.receive({ kind: 'system', text: 'No topic on this turn' }, 'm1');
  }
  const moved = async () => (await s.entries(s.root)).flatMap(entry => entry.type === 'message' && entry.message.role === 'toolResult' && entry.message.toolCallId === 'move' ? [entry.message] : []);
  await pollUntil(async () => (await moved()).length === 1, 5000, 'the move');
  const id = movedId(at(await moved(), 0)), topic = () => s.root.host.jobs.jobs.get(id)?.topic, record = () => deriveRecords(s.root, 99).records.find(row => row.id.endsWith(`/j/${id}`))?.id ?? '';
  if (mode === 'choose') {
    await pollUntil(() => prompts.length === 1, 2000, 'classifier request');
    assert.equal(topic(), A);
    assert.match(record(), new RegExp(`^topic/${A}/j/`));
    assert.match(at(prompts, 0), /Start in Alpha.*A post in Beta/);
    assert.match(at(prompts, 0), /shell command runs in the background/);
    await view.archiveTopic(B, true);
    chosen.resolve('2');
    await pollUntil(() => topic() === B, 2000, 'chosen job topic');
    await pollUntil(() => allTopics(view.topics).find(row => row.id === B)?.archived === false, 2000, 'the topic to leave the archive');
    assert.match(record(), new RegExp(`^topic/${B}/j/`));
  } else {
    if (mode === 'timeout' || mode === 'failure' || mode === 'invalid') await pollUntil(() => s.warnings.length === 1, 2000, 'classifier warning');
    else assert.deepEqual(prompts, []);
    assert.equal(topic(), A);
  }
  assert.equal(s.warnings.length, mode === 'timeout' || mode === 'failure' || mode === 'invalid' ? 1 : 0);
  await end.open('done\n');
  await pollUntil(async () => (await s.custom(s.root, 'ko-notice')).some(({ text }) => text.includes(id)), 5000, 'job notice');
  assert.equal(get((await s.custom(s.root, 'ko-notice')).at(-1)?.details, 'topic'), mode === 'choose' ? B : A);
});

test('a first moved bash with no turn topic still sends its notice', async t => {
  const s = await agentFixture(t, { env: { KO_JOB_MOVE_MS: '50' } }), end = s.gate('end');
  s.on('No topic yet', call('bash', { command: end.wait }, 'move'));
  await s.root.extension?.receive({ kind: 'user', text: 'No topic yet' }, 'first');
  const moved = async () => (await s.entries(s.root)).flatMap(entry => entry.type === 'message' && entry.message.role === 'toolResult' && entry.message.toolCallId === 'move' ? [entry.message] : []);
  await pollUntil(async () => (await moved()).length === 1, 5000, 'the move');
  const id = movedId(at(await moved(), 0));
  assert.equal(s.root.host.jobs.jobs.get(id)?.topic, undefined);
  await end.open('done\n');
  await pollUntil(async () => (await s.custom(s.root, 'ko-notice')).some(({ text }) => text.includes(id)), 5000, 'job notice');
  assert.equal(get((await s.custom(s.root, 'ko-notice')).at(-1)?.details, 'topic'), undefined);
  assert.deepEqual(allTopics(s.root.view.topics), []);
});

test("the bash of a user's extension is not replaced, and the tools for jobs stay", async t => {
  const s = await agentFixture(t, { env: { KO_JOB_MOVE_MS: '50' }, plugins: () => [{ name: 'their-bash', tools: [{
    name: 'bash', description: 'Their bash.', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] }, replay: 'safe',
    async execute() { return { output: [{ type: 'text', text: 'from the plugin' }] }; },
  }] }] });
  assert.equal(text(await s.run(s.root, 'bash', { command: 'echo from koa' })), 'from the plugin');
  assert.match(text(await s.run(s.root, 'async_bash', { topic: 'work', name: 'build', command: 'true' })), /^started job/);
});

test('a session whose settings leave bash out has no bash and keeps async_bash', async t => {
  const s = await agentFixture(t, { settings: { defaultTools: ['-bash'] } });
  assert.match(text(await s.run(s.root, 'bash', { command: 'echo here' })), /bash/);
  assert.equal((await s.run(s.root, 'bash', { command: 'echo here' })).isError, true);
  assert.match(text(await s.run(s.root, 'async_bash', { topic: 'work', name: 'build', command: 'true' })), /^started job/);
});
