import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { makeFixture, selfPane, startSession, createChannel, stubAgent, entriesOf, gatedCommand, jobId, jobOf, pollUntil, assistant, savedSession } from './koa-agent-fixture.ts';
import { isRecord } from './text.ts';
import { parseTurnId } from './records.ts';

const P = parseTurnId('11111111');
assert.ok(P);

test('a child records its spawn turn and its reports and notices inherit it', async () => {
  const fx = makeFixture();
  try {
    fx.setPanes([selfPane()]);
    const channel = createChannel(); channel.turn = P;
    Object.assign(channel.host, { spawn: async (plan: { id: string }) => stubAgent({ id: plan.id, extension: { receive: async () => {} } }) });
    const s = await startSession(fx, { channel });
    const spawned=await s.tool('spawn_agent').execute('spawn', { name: 'kid', task: 'work', model: 'acme/m' });
    const child = entriesOf(s, 'koa.agent').find(entry => entry.role === 'subagent');
    assert.ok(child);
    assert.deepEqual(child.turn, P);
    assert.ok(isRecord(spawned.details));assert.deepEqual(spawned.details.agent,{name:'kid',session:child.session});
    const extension = channel.host.extension; assert.ok(extension);
    channel.turn = parseTurnId('22222222');
    extension.receiveReport({ name: 'kid', session: String(child.session) }, 'done', false);
    await extension.receive({ kind: 'notice', agent: { name: 'kid', session: String(child.session) }, text: 'kid stopped' });
    await extension.receive({ kind: 'system', child: String(child.session), text: 'the user stopped subagent @kid' });
    assert.deepEqual(channel.deliveries.slice(-3).map(entry => entry.source), [{ type: 'turn', turn: P }, { type: 'turn', turn: P }, { type: 'turn', turn: P }]);
  } finally { await fx.restore(); }
});
for (const resume of ['message_agent', 'spawn_agent'] as const) test(`a child resumed by ${resume} keeps its spawn turn for reports`, async () => {
  const fx = makeFixture();
  try {
    fx.setPanes([selfPane()]);
    const channel = createChannel(); channel.turn = P;
    let starts = 0;
    Object.assign(channel.host, {
      spawn: async (plan: { id: string }) => { starts++; return stubAgent({ id: plan.id, extension: { receive: async () => {} } }); },
      find: () => undefined,
    });
    const s = await startSession(fx, { channel });
    await s.tool('spawn_agent').execute('spawn', { name: 'kid', task: 'work', model: 'acme/m' });
    const child = entriesOf(s, 'koa.agent').find(entry => entry.role === 'subagent');
    assert.ok(child);
    savedSession(join(fx.dir, 'sessions', 'caller'), process.cwd(), String(child.session));
    channel.turn = parseTurnId('22222222');
    if (resume === 'message_agent') await s.tool(resume).execute('resume', { to: 'kid', message: 'continue' });
    else await s.tool(resume).execute('resume', { resume_from: String(child.session), name: 'kid', task: 'continue' });
    assert.equal(starts, 2);
    const extension = channel.host.extension; assert.ok(extension);
    extension.receiveReport({ name: 'kid', session: String(child.session) }, 'done', false);
    assert.deepEqual(channel.deliveries.at(-1)?.source, { type: 'turn', turn: P });
  } finally { await fx.restore(); }
});
test('users stay current while peer messages carry classification context', async () => {
  const fx = makeFixture();
  try {
    fx.setPanes([selfPane()]);
    const channel = createChannel(); channel.turn = P;
    const s = await startSession(fx, { channel });
    const extension = s.channel.host.extension; assert.ok(extension);
    await extension.receive({ kind: 'user', text: 'typed' });
    await extension.receive({ kind: 'message', agent: { name: 'peer', session: 'peer-session' }, relation: 'sibling', text: 'hello' });
    assert.deepEqual(channel.deliveries.slice(-2).map(entry => entry.source), [{ type: 'current' }, { type: 'peer', from: {name:'peer',session:'peer-session'}, relation:'sibling',text:'hello',steer:false }]);
  } finally { await fx.restore(); }
});
test('held parent work changes bookkeeping only when sent runs', async () => {
  const fx = makeFixture();
  try {
    fx.setPanes([selfPane()]);
    const reports: boolean[] = [];
    const channel = createChannel();
    Object.assign(channel.host.self, { parent: stubAgent({ id: 'parent', children: [], extension: { markWork() {}, childState: () => ({ reported: false }), receiveReport: (_child: unknown, _text: string, interim: boolean) => { reports.push(interim); } } }), name: 'worker' });
    const s = await startSession(fx, { channel, name: 'worker' });
    await s.emit('agent_start');
    await s.emit('message_start', { message: { role: 'user', content: 'task' } });
    const send = channel.host.deliver, held: (() => void)[] = [];
    channel.host.deliver = (source, delivery, sent) => { held.push(() => send(source, delivery, sent)); };
    const extension = channel.host.extension; assert.ok(extension);
    await extension.receive({ kind: 'message', agent: { name: 'parent', session: 'parent' }, relation: 'parent', text: 'next' });
    assert.deepEqual(held.length, 1);
    assert.deepEqual(s.messages, []);
    await s.emit('turn_end', { message: assistant('stop', 'answer'), toolResults: [] });
    assert.deepEqual(reports, []);
    const deliver = held[0]; assert.ok(deliver); deliver();
    await s.emit('turn_end', { message: assistant('stop', 'answer'), toolResults: [] });
    assert.deepEqual(reports, [true]);
  } finally { await fx.restore(); }
});
test('a job keeps its creation turn for stream batches and its end notice', async () => {
  const fx = makeFixture();
  try {
    fx.setPanes([selfPane()]);
    const channel = createChannel(); channel.turn = P;
    const s = await startSession(fx, { channel });
    const gate = join(fx.dir, 'release');
    const result = await s.tool('async_bash').execute('job', { name: 'build', stream: true, command: gatedCommand(gate, 'before\n', 'after\n') });
    const job = jobOf(jobId(result));
    assert.deepEqual(job.turn, P);
    channel.turn = parseTurnId('22222222');
    writeFileSync(gate, '');
    await pollUntil(() => channel.deliveries.some(entry => entry.delivery.type === 'custom' && entry.delivery.message.customType === 'ko-notice'), 5000, 'job notice');
    const inputs = channel.deliveries.filter(entry => entry.delivery.type === 'custom' && ['ko-stream', 'ko-notice'].includes(entry.delivery.message.customType));
    assert.ok(inputs.some(entry => entry.delivery.type === 'custom' && entry.delivery.message.customType === 'ko-stream'));
    assert.deepEqual(inputs.map(entry => entry.source), inputs.map(() => ({ type: 'turn', turn: P })));
  } finally { await fx.restore(); }
});
