import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { gatedCommand, ofType, pollUntil } from './koa-agent-fixture.ts';
import type { Reply } from './koa-fake-provider.ts';
import { postTool, realFixture, stopChild, type After } from './koa-program-fixture.ts';
import { sessionWithTopic, waitNotice } from './testdata/row-assertions.ts';
import { finished, state, A, type App } from './testdata/topic-program.ts';

const ko = join(import.meta.dirname, '..', 'build', 'ko', 'bin', 'ko');
if (!existsSync(ko) && process.env.KO_TS_TEST_REQUIRED === '1') throw Error('build/ko/bin/ko is missing: run make build');
const options = { skip: existsSync(ko) ? false : 'build/ko/bin/ko is missing' };

// koa with the identity of a pane of a private server, whose runtime `dev` has the project at another path.
async function routed(t: After, replies: Reply[], runtime = 'dev') {
  const cleanup: (() => unknown)[] = [];
  t.after(async () => { for (const step of cleanup.reverse()) await step(); });
  const dir = await realpath(await mkdtemp('/tmp/koa-routed-')), home = join(dir, 'inside'), work = join(home, 'work');
  cleanup.push(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  await mkdir(work, { recursive: true });
  await writeFile(join(work, 'AGENTS.md'), 'RUNTIME-RULES');
  await writeFile(join(work, 'seen.txt'), 'inside needle\n');
  const env: NodeJS.ProcessEnv = { PATH: `${join(ko, '..')}:${join(ko, '../../../koa/bin')}:${process.env.PATH}`, KO_STATE_DIR: dir, KO_SOCKET: join(dir, 'socket') };
  const app = await realFixture({ after: step => { cleanup.push(step); } }, { replies, env, settings: { defaultTools: ['+grep', '+find', '+ls'] }, args: [`--runtime=${runtime}`], async setup(paths) {
    const { cwd } = paths;
    const config = join(dir, 'config.yaml');
    await writeFile(join(cwd, 'seen.txt'), 'outside needle\n');
    await writeFile(join(cwd, 'AGENTS.md'), 'HOST-RULES');
    await writeFile(config, JSON.stringify({ runtimes: { dev: { command: {}, env: { HOME: home, PATH: '/usr/bin:/bin' }, paths: [{ host: cwd, runtime: work }] } } }));
    const server = spawn(ko, ['server', '--server', dir, '--config', config], { env: { PATH: '/usr/bin:/bin', HOME: dir, SHELL: '/bin/sh', KO_RUNTIME_COMMAND_KIND: '1' }, stdio: 'ignore' });
    const closed = once(server, 'close');
    // Before the cleanup of koa, so it runs after it.
    cleanup.splice(1, 0, () => stopChild(server, closed));
    await pollUntil(() => spawnSync(ko, ['api', '/runtimes'], { env }).status === 0, 10000, 'the server');
    const script = `printf '%s' "$KO_PANE $KO_PANE_TOKEN" > '${dir}/pane.new'; mv '${dir}/pane.new' '${dir}/pane'; exec cat`;
    const pane = spawnSync(ko, ['api', '/panes', '--input', '-'], { env, encoding: 'utf8', input: JSON.stringify({ command: { type: 'argv', argv: ['/bin/sh', '-c', script] } }) });
    assert.equal(pane.status, 0, pane.stdout + pane.stderr);
    await pollUntil(() => existsSync(join(dir, 'pane')), 10000, 'the pane');
    [env.KO_PANE, env.KO_PANE_TOKEN] = (await readFile(join(dir, 'pane'), 'utf8')).split(' ');
    return sessionWithTopic(paths);
  } });
  // The results of the tool calls after the user message with this text, in order.
  const results = (text: string) => app.provider.requests.map(({ body: { messages } }) => messages.slice(messages.findIndex(({ role, content }) => role === 'user' && JSON.stringify(content).includes(text)) >>> 0)).findLast(messages => messages.length)
    ?.filter(message => message.role === 'tool').map(message => JSON.stringify(message.content)) ?? [];
  return { app, dir, home, work, results };
}
const where = 'echo "in=$KO_RUNTIME home=$HOME dir=$PWD token=${KO_PANE_TOKEN-none}"';
const tool = (name: string, args: object) => ({ name, args });
const bang = (app: App, text: string) => app.call('prompt', { topic: A, text, mode: 'prompt', attachments: [] });

test('a routed pane runs its tools, commands and jobs in the runtime, and a job goes on over /reload', options, async t => {
  const gate = `/tmp/koa-routed-gate-${process.pid}`;
  t.after(() => rm(gate, { force: true }));
  const { app, home, work, results } = await routed(t, [
    { when: 'use all', tools: [
      tool('bash', { command: where }), tool('read', { path: 'seen.txt' }), tool('write', { path: 'made.txt', content: 'one\n' }),
      tool('grep', { pattern: 'needle' }), tool('find', { pattern: '*.txt' }), tool('ls', {}),
    ] },
    { when: 'use all', tools: [tool('edit', { path: 'made.txt', edits: [{ oldText: 'one', newText: 'two' }] }), postTool(A, 'Done')] },
    { when: 'use all', text: '' },
    { when: 'start job', tools: [tool('async_bash', { topic: A, name: 'long', command: `${where}; ${gatedCommand(gate, 'before ', 'after')}` }), postTool(A, 'Started')] },
    { when: 'start job', text: '' },
    { when: 'job \\"long\\"', text: 'noted' }, { text: 'noted' }, { text: 'noted' },
  ]);
  const inside = `in=dev home=${home} dir=${work} token=none`;
  await finished(app, 'use all');
  const [bash, read, , grep, find, ls] = results('use all');
  assert.ok(bash?.includes(inside), bash);
  assert.match(String(read), /inside needle/);
  assert.match(String(grep), /inside needle/);
  assert.doesNotMatch(String(grep), /outside/);
  assert.match(String(find), /seen\.txt/);
  assert.match(String(ls), /AGENTS\.md/);
  assert.equal(await readFile(join(work, 'made.txt'), 'utf8'), 'two\n');
  assert.ok(!existsSync(join(app.cwd, 'made.txt')));
  const system = JSON.stringify(app.provider.requests[0]?.body.messages);
  assert.match(system, /RUNTIME-RULES/);
  assert.doesNotMatch(system, /HOST-RULES/);

  assert.equal((await bang(app, `!${where}`)).status, 200);
  await app.until(ofType('state', record => record.bash.some(item => item.phase === 'completed' && item.result.output.text.includes(inside))));

  await finished(app, 'start job');
  assert.equal(state(app).jobs.length, 1);
  const path = results('start job').map(text => text.match(/\/[^\s"\\]*\/log\b/)?.[0]).find(Boolean);
  assert.ok(path, results('start job').join());
  await pollUntil(async () => (await readFile(path, 'utf8').catch(() => '')).includes('before'), 10000, 'the output of the job');
  assert.equal((await bang(app, '/reload')).status, 200);
  const next = await app.next();
  await waitNotice(next, row => row.content.type === 'text' && row.content.text === 'reloaded', AbortSignal.timeout(15000));
  await next.until(ofType('state', record => record.jobs.length === 1));
  await writeFile(gate, '');
  await pollUntil(async () => (await readFile(path, 'utf8')).endsWith('after'), 10000, 'the end of the job');
  const log = await readFile(path, 'utf8');
  assert.ok(log.includes(inside), log);
  assert.equal(log.split(inside).length, 2, 'the job ran once');
  await next.until(ofType('state', record => record.jobs.length === 0));
});

test('a subagent of a routed agent has its tools and commands in the same runtime after a /restart', options, async t => {
  const { app, home, work, results } = await routed(t, [
    { when: 'make kid', tools: [tool('spawn_agent', { topic: A, name: 'kid', task: 'first work' }), postTool(A, 'Started')] }, { when: 'make kid', text: '' },
    { when: 'first work', tools: [tool('bash', { command: where }), tool('grep', { pattern: 'needle' })] }, { when: 'first work', text: 'kid is ready' },
    { when: 'kid is ready', text: 'noted' },
    { when: 'wake kid', tools: [tool('message_agent', { to: 'kid', message: 'second work' }), postTool(A, 'Sent')] }, { when: 'wake kid', text: '' },
    { when: 'second work', tools: [tool('bash', { command: `${where}; echo again` }), tool('read', { path: 'seen.txt' }), tool('write', { path: 'kid.txt', content: 'kid' })] },
    { when: 'second work', text: 'kid is done' },
    { when: 'kid is done', text: 'noted' },
  ]);
  const inside = `in=dev home=${home} dir=${work} token=none`;
  await finished(app, 'make kid');
  await pollUntil(() => app.provider.requests.length >= 5, 15000, 'the first report');
  const first = results('first work');
  assert.ok(first[0]?.includes(inside), first[0]);
  assert.match(String(first[1]), /inside needle/);
  await app.until(ofType('state', record => !record.turn), app.count() - 1);
  assert.equal((await bang(app, '/restart')).status, 200);
  const next = await app.next();
  await next.until(ofType('state', record => record.life.type === 'ready'));
  assert.equal((await next.call('prompt', { topic: A, text: 'wake kid', mode: 'prompt', attachments: [] })).status, 200);
  await pollUntil(() => app.provider.requests.length >= 10, 15000, 'the second report');
  const second = results('second work').slice(-3);
  assert.ok(second[0]?.includes(`${inside}\\nagain`), second[0]);
  assert.match(String(second[1]), /inside needle/);
  assert.equal(await readFile(join(work, 'kid.txt'), 'utf8'), 'kid');
  assert.ok(!existsSync(join(app.cwd, 'kid.txt')));
  assert.deepEqual(app.provider.violations, []);
});

test('a runtime that does not exist refuses the tools and the commands, and nothing runs on the host', options, async t => {
  const { app, results } = await routed(t, [
    { when: 'try', tools: [tool('bash', { command: 'touch ran-bash' }), tool('write', { path: 'ran-write', content: 'x' }), tool('read', { path: 'seen.txt' }), tool('async_bash', { topic: A, name: 'job', command: 'touch ran-job' }), postTool(A, 'Refused')] },
    { when: 'try', text: '' },
  ], 'gone');
  await waitNotice(app, row => row.level === 'error' && row.content.type === 'text' && /runtime gone/.test(row.content.text));
  await finished(app, 'try');
  const refused = results('try').slice(0, 4);
  assert.equal(refused.length, 4);
  for (const text of refused) assert.match(text, /runtime gone/);
  await bang(app, '!touch ran-bang');
  await waitNotice(app, row => row.level === 'error' && row.content.type === 'text' && /runtime gone/.test(row.content.text));
  for (const name of ['ran-bash', 'ran-write', 'ran-job', 'ran-bang']) assert.ok(!existsSync(join(app.cwd, name)), name);
});
