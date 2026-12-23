import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SystemMessage } from '@earendil-works/pi-ai';
import { senderHeader } from './koa-agent.ts';
import { agentFixture, agentPane, at, get, getList, getRows, jsonRows, pollUntil, selfPane, text, type AgentFixture } from './koa-agent-fixture.ts';
import { call } from './koa-tree-fixture.ts';
import { contentText } from './text.ts';

// koa-env.test.ts has the tests of the tools in a runtime. These are of the agents in one.

function place(t: TestContext) {
  const dir = realpathSync(mkdtempSync('/tmp/koa-rt-')), cwd = join(dir, 'proj');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(cwd);
  writeFileSync(join(dir, 'CLAUDE.md'), 'outer claude');
  writeFileSync(join(cwd, 'AGENTS.md'), 'inner agents');
  const dev = { cwd, paths: [], koa: 'host', source: { type: 'session', id: 'session_3' } };
  return { dir, cwd, dev };
}
const routed = (t: TestContext, runtimes: Record<string, Record<string, unknown>>, plan: Parameters<typeof agentFixture>[1] = {}) => agentFixture(t, { runtimes, ...plan, options: { runtime: 'dev', ...plan.options } });

async function request(s: AgentFixture): Promise<{ prompt: string; tools: string[] }> {
  let system: SystemMessage[] = [];
  s.on('show', ({ context }) => { system = context.messages.filter(message => message.role === 'system'); return 'ok'; });
  await s.say(s.root, 'show');
  await s.idle(s.root);
  return {
    prompt: system.flatMap(message => [contentText(message.content), ...Object.values(message.sections ?? {})]).join('\n'),
    tools: system.flatMap(message => (message.toolsAdded ?? []).map(({ name }) => name)),
  };
}
const ROUTED = ['bash', 'read', 'write', 'edit', 'ls', 'find', 'grep', 'async_bash'];
const SEARCH = ['ls', 'find', 'grep'];
const vars = (s: AgentFixture) => ['koa.runtime', 'ko.runtime', 'koa.session'].map(name => s.fx.row('pane_1')?.vars?.[name]);
const context = (s: AgentFixture) => s.root.extension?.completionContext(new AbortController().signal);

test('a routed root has the runtime in its prompt, its pane variables and its completion context', async t => {
  const { cwd, dev } = place(t), s = await routed(t, { dev });
  const { prompt, tools } = await request(s), section = /The tools bash, read, write, edit, async_bash and the user's ! commands run in runtime dev, at (\S+)\. Every other tool \((.*)\) runs on the host, at (\S+), not in the runtime\./.exec(prompt);
  assert.ok(section, prompt);
  assert.deepEqual([section[1], section[3]], [cwd, s.root.cwd]);
  assert.match(section[2] ?? '', /spawn_agent/);
  assert.doesNotMatch(section[2] ?? '', /\bbash\b|\basync_bash\b/);
  assert.deepEqual(ROUTED.filter(name => !tools.includes(name)), SEARCH, 'the default tools have no search tools');
  assert.ok(prompt.indexOf('outer claude') > 0 && prompt.indexOf('outer claude') < prompt.indexOf('inner agents'), 'the context files of the runtime, outermost first');
  assert.doesNotMatch(prompt, /read the ko skill first/);
  await pollUntil(() => vars(s)[1] !== undefined, 5000, 'the pane variables');
  assert.deepEqual(vars(s), [{ name: 'dev', cwd }, 'dev', 'self-session']);
  assert.deepEqual(await context(s), { type: 'runtime', name: 'dev', cwd });
  await s.tree.close('quit');
  assert.deepEqual(vars(s), [undefined, undefined, undefined]);
});

test('a session on the host has no ls, find or grep, and its completion has the cwd of the host', async t => {
  const s = await agentFixture(t), { tools } = await request(s);
  assert.deepEqual(ROUTED.filter(name => !tools.includes(name)), SEARCH);
  assert.deepEqual(await context(s), { type: 'host', cwd: s.root.cwd });
});

test('the settings give a routed agent ls, find and grep, which run in the runtime', async t => {
  const { cwd, dev } = place(t), s = await routed(t, { dev }, { settings: { defaultTools: SEARCH.map(name => `+${name}`) } }), { prompt, tools } = await request(s);
  assert.match(prompt, /The tools bash, read, write, edit, ls, find, grep, async_bash and the user's ! commands run in runtime dev/);
  assert.deepEqual(ROUTED.filter(name => tools.filter(tool => tool === name).length !== 1), [], 'each routed tool is there once');
  writeFileSync(join(cwd, 'only-there.txt'), 'a needle');
  writeFileSync(join(s.root.cwd, 'only-here.txt'), 'a needle');
  for (const [tool, params] of [['ls', {}], ['find', { pattern: 'only-*' }], ['grep', { pattern: 'needle' }]] as const) {
    const said = text(await s.run(s.root, tool, params));
    assert.match(said, /only-there\.txt/, tool);
    assert.doesNotMatch(said, /only-here/, tool);
  }
});

for (const [name, runtimes, refusal] of [
  ['is missing', () => ({}), /no runtime dev in the fake/],
  ['has an error from the server', () => ({ dev: { not_found: 'no runtime dev in session_3 or in /config.yaml' } }), /no runtime dev in session_3 or in \/config.yaml/],
  ['runs koa itself', (dev: Record<string, unknown>) => ({ dev: { ...dev, koa: 'runtime' } }), /runtime dev.*runs koa inside it/],
] as const) test(`a runtime that ${name} refuses every routed tool and !, and keeps koa running`, async t => {
  const s = await routed(t, runtimes(place(t).dev));
  for (const [tool, params] of [['bash', { command: 'pwd' }], ['read', { path: 'x' }], ['write', { path: 'x', content: 'y' }], ['edit', { path: 'x', edits: [{ oldText: 'a', newText: 'b' }] }], ['async_bash', { topic: 'work', command: 'true', name: 'x' }]] as const) {
    assert.match(text(await s.run(s.root, tool, params)), refusal, tool);
  }
  await assert.rejects(s.root.host.jobs.command({ id: 'c1', command: 'pwd', data: {}, signal: new AbortController().signal, onData() {} }), refusal);
  assert.match(text(await s.run(s.root, 'spawn_agent', { topic: 'work', name: 'kid', task: 'x' })), refusal);
  const { prompt, tools } = await request(s);
  assert.equal(tools.includes('bash'), true);
  assert.doesNotMatch(prompt, /read the ko skill first|run in runtime dev/);
  assert.deepEqual(vars(s), [undefined, undefined, 'self-session']);
  assert.deepEqual(await context(s), { type: 'unavailable' });
  assert.deepEqual([s.fx.execLog(), s.tree.all().length], [[], 1]);
});

test('a runtime that failed is no refusal: a tool reaches it and gets the error of its start', async t => {
  const s = await routed(t, { dev: { ...place(t).dev, state: { type: 'failed', message: 'the image is gone' } } });
  const result = await s.run(s.root, 'bash', { command: 'pwd' });
  assert.deepEqual([result.isError, /the image is gone/.test(text(result))], [true, true]);
  s.fx.setRuntimes({ dev: place(t).dev });
  assert.match(text(await s.run(s.root, 'bash', { command: 'echo back' })), /back/, 'the next call tries again');
});

test('the start does not wait for the runtime; the first request has its context files', async t => {
  const { dir, dev } = place(t), gate = join(dir, 'exec-gate');
  let started = false;
  const start = routed(t, { dev }, { env: { KO_FAKE_EXEC_GATE: gate } }).then(s => { started = true; return s; });
  try { await pollUntil(() => started, 3000, 'the start while the runtime is held'); }
  finally { writeFileSync(gate, ''); await start; }
  const s = await start;
  rmSync(gate);
  await s.reopen('quit');
  let asked = false;
  s.on('first', ({ context }) => { asked = true; return JSON.stringify(context.messages).includes('inner agents') ? 'with the files' : 'without the files'; });
  await s.say(s.root, 'first');
  await pollUntil(() => s.fx.execLog().length > 0, 5000, 'the read of the context files');
  assert.equal(asked, false, 'the first request waits for them');
  writeFileSync(gate, '');
  await s.idle(s.root);
  assert.match(JSON.stringify(await s.entries(s.root)), /with the files/);
});

test('context files that a runtime could not give at first are in a later request', async t => {
  const { dev } = place(t), s = await routed(t, { dev: { ...dev, state: { type: 'failed', message: 'the image is gone' } } });
  assert.doesNotMatch((await request(s)).prompt, /inner agents/);
  s.fx.setRuntimes({ dev });
  const { prompt } = await request(s);
  assert.ok(prompt.indexOf('outer claude') > 0 && prompt.indexOf('outer claude') < prompt.indexOf('inner agents'));
});

test('a job and a ! command run in the runtime, with a log on the host and no host environment', async t => {
  const { cwd, dev } = place(t), s = await routed(t, { dev }, { env: { HOST_SECRET: 'leak' } }), end = s.gate('end');
  const records = () => getRows(s.fx.posts('/panes/pane_1/status').at(-1) ?? { records: [] }, 'records').filter(record => record.title === 'build');
  await s.run(s.root, 'async_bash', { topic: 'work', name: 'build', command: `env; pwd; ${end.wait}; exit 3` });
  const [row] = jsonRows(await s.run(s.root, 'list_async_bash', {}));
  assert.deepEqual([row?.runtime, row?.state], ['dev', 'running']);
  await pollUntil(() => records()[0]?.state === 'working');
  const exec = at(s.fx.execLog().filter(({ request }) => getList(request, 'argv').some(part => String(part).startsWith('env; pwd'))), 0);
  assert.deepEqual([exec.runtime, exec.request.cwd, exec.request.env], ['dev', cwd, undefined]);
  await end.open('after\n');
  await pollUntil(async () => (await s.custom(s.root, 'ko-notice')).length === 1);
  assert.match(at(await s.custom(s.root, 'ko-notice'), 0).text, /exit 3[^]*after/);
  await pollUntil(() => records().length === 0, 5000, 'the record of the ended job to go');
  const log = readFileSync(String(row?.log), 'utf8');
  assert.match(log, /KO_RUNTIME=dev/);
  assert.ok(log.includes(cwd));
  assert.doesNotMatch(log, /HOST_SECRET|KO_PANE|KO_SOCKET/);
  const done = await s.root.host.jobs.command({ id: 'c1', command: 'pwd; exit 4', data: {}, signal: new AbortController().signal, onData() {} });
  assert.deepEqual([done?.output.trim(), done?.exitCode], [cwd, 4]);
});

test('a bash in the runtime moves to one job, and a stop ends its exec', async t => {
  const s = await routed(t, { dev: place(t).dev }, { env: { KO_JOB_MOVE_MS: '50', KO_JOB_KILL_MS: '2000' } }), end = s.gate('end'), execs = () => s.fx.execLog().filter(({ request }) => JSON.stringify(request).includes(join(s.dir, 'end'))).length;
  assert.match(text(await s.run(s.root, 'bash', { command: end.wait })), /continues as job/);
  await pollUntil(() => execs() === 1, 5000, 'the exec to start');
  const [row] = jsonRows(await s.run(s.root, 'list_async_bash', {}));
  assert.deepEqual([row?.runtime, row?.state], ['dev', 'running']);
  assert.match(text(await s.run(s.root, 'stop_async_bash', { job: String(row?.job) })), /^stopped job/);
  assert.deepEqual([(await s.custom(s.root, 'ko-notice')).length, execs()], [0, 1]);
});

for (const reason of ['quit', 'reload'] as const) test(`a ${reason} while a job waits for its runtime starts it ${reason === 'quit' ? 'never' : 'once'}`, async t => {
  const { dir, dev } = place(t), gate = join(dir, 'exec-gate'), ran = join(dir, 'ran');
  writeFileSync(gate, '');
  const s = await routed(t, { dev }, { env: { KO_FAKE_EXEC_GATE: gate } }), before = s.fx.execLog().length;
  rmSync(gate);
  s.on('start it', call('async_bash', { topic: 'work', name: 'late', command: `echo ran >> '${ran}'` }));
  await s.say(s.root, 'start it');
  await pollUntil(() => s.fx.execLog().length > before, 5000, 'the start to reach the runtime');
  if (reason === 'quit') {
    await s.tree.close('quit');
    writeFileSync(gate, '');
    await s.open({ type: 'session', file: String(s.root.file) });
    await s.idle(s.root);
    assert.throws(() => readFileSync(ran), /ENOENT/);
  } else {
    const reopened = s.reopen('reload');
    writeFileSync(gate, '');
    await reopened;
    await pollUntil(async () => (await s.custom(s.root, 'ko-notice')).length === 1, 5000, 'the end of the job');
    assert.equal(readFileSync(ran, 'utf8'), 'ran\n');
  }
});

test('a subagent has the runtime of its parent or the one that it asks for, also after a resume', async t => {
  const { dev } = place(t), other = place(t), s = await routed(t, { dev, other: other.dev });
  const where = async (name: string) => { const agent = s.agent(name); return [agent.host.runtime?.name, text(await s.run(agent, 'bash', { command: 'pwd' })).trim()]; };
  const spawn = async (params: { name: string; runtime?: string; resume_from?: string }) => text(await s.run(s.root, 'spawn_agent', { topic: 'work', task: 'the task', ...params }));
  assert.match(await spawn({ name: 'same' }), /, in runtime dev\)/);
  assert.match(await spawn({ name: 'else', runtime: 'other' }), /, in runtime other\)/);
  assert.deepEqual([await where('same'), await where('else')], [['dev', dev.cwd], ['other', other.cwd]]);
  const { id } = s.agent('else');
  for (const runtime of [undefined, 'dev']) {
    await s.run(s.root, 'stop_agent', { agent: 'else' });
    if (runtime) assert.match(await spawn({ name: 'else', resume_from: id, runtime }), /in runtime dev\)/);
    else assert.match(text(await s.run(s.root, 'message_agent', { to: 'else', message: 'more' })), /^restarted else/);
    assert.deepEqual(await where('else'), runtime ? ['dev', dev.cwd] : ['other', other.cwd]);
  }
  await s.reopen();
  assert.deepEqual([await where('same'), await where('else')], [['dev', dev.cwd], ['dev', dev.cwd]]);
});

test('a runtime that a subagent cannot have is refused', async t => {
  const { dev } = place(t), s = await agentFixture(t, { runtimes: { inside: { ...dev, koa: 'runtime' } } });
  const spawn = async (params: { runtime: string; toplevel?: boolean; fork?: boolean }) => text(await s.run(s.root, 'spawn_agent', { topic: 'work', name: 'kid', task: 'x', ...params }));
  assert.match(await spawn({ runtime: 'nowhere' }), /^could not spawn agent: no runtime nowhere/);
  assert.match(await spawn({ runtime: 'inside' }), /runtime inside runs koa inside it: a subagent of this agent cannot go there; use toplevel: true/);
  assert.match(await spawn({ runtime: 'inside', toplevel: true, fork: true }), /resume_from and fork need a runtime whose koa runs on the host/);
  assert.deepEqual([s.tree.all().length, s.fx.posts('/panes')], [1, []]);
});

test('a koa inside a runtime starts its subagents there and in no other', async t => {
  const s = await agentFixture(t, { env: { KO_RUNTIME: 'dev' } });
  assert.match(text(await s.run(s.root, 'spawn_agent', { topic: 'work', name: 'kid', task: 'x', runtime: 'other' })), /this agent runs inside runtime dev; its children run there too/);
  assert.match(text(await s.run(s.root, 'spawn_agent', { topic: 'work', name: 'kid', task: 'x' })), /^spawned kid \(session \S+, in runtime dev\)/);
});

test('list_agents names the runtime of a row, and a message names that of its sender', async t => {
  const s = await routed(t, { dev: place(t).dev }, { panes: [
    selfPane(),
    agentPane({ pane: 'pane_2', session: 's-routed', name: 'Routed', cwd: '/host/proj', vars: { 'koa.runtime': { name: 'dev', cwd: '/work/proj' } } }),
    { ...agentPane({ pane: 'pane_3', session: 's-inside', name: 'Inside', cwd: '/work' }), runtime: 'inner' },
    agentPane({ pane: 'pane_4', session: 's-host', name: 'Host', cwd: '/host' }),
  ] });
  assert.deepEqual(jsonRows(await s.run(s.root, 'list_agents', {})).map(row => [row.name, row.runtime, row.cwd]).sort(), [['Host', undefined, '/host'], ['Inside', 'inner', '/work'], ['Routed', 'dev', '/work/proj']]);
  await s.run(s.root, 'message_agent', { to: 'Host', message: 'hello' });
  assert.deepEqual(at(s.fx.posts('/panes/pane_4/messages'), 0).data, { runtime: 'dev' });
  await s.root.extension?.receive({ kind: 'message', text: 'hi', relation: 'sibling', agent: { name: 'Routed', session: 's-routed', pane: 'pane_2' }, runtime: 'dev' }, 'm1');
  await s.idle(s.root);
  const [message] = await s.custom(s.root, 'ko-message');
  assert.equal(message?.text, `${senderHeader('Routed', 'sibling', 'dev')}\nhi`);
  assert.equal(get(message?.details, 'inbound', 'runtime'), 'dev');
  assert.equal(senderHeader('Routed', 'sibling', 'dev'), 'message from @Routed (another agent in this session, not the user, in runtime dev):');
});
