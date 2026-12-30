import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileGate, ofType, pollUntil, selfPane } from './koa-agent-fixture.ts';
import type { StoredEntry } from './koa-contract.ts';
import type { Reply } from './koa-fake-provider.ts';
import { closePane, postTool, realFixture, savedEntries } from './koa-program-fixture.ts';
import { A, finished, send, state, type App } from './testdata/topic-program.ts';
import { contentText } from './text.ts';

const WAIT_MS = 15_000;
// Notices come in with other work after a start, so these match each request.
const spare: Reply[] = Array.from({ length: 16 }, () => ({ text: 'noted' }));
const job = (command: string): Reply => ({ when: 'set up', tools: [{ name: 'async_bash', args: { topic: A, name: 'build', command } }, postTool(A, 'Started')] });

// Each command writes its start and its end into one file, and prints what its gate gives.
function commands(cwd: () => string) {
  const gate = (name: string) => fileGate(join(cwd(), `gate-${name}`)), log = () => readFile(join(cwd(), 'log'), 'utf8').catch(() => '');
  return {
    log, open: (name: string) => gate(name).open(`data of ${name}\n`),
    started: (...names: string[]) => pollUntil(async () => { const text = await log(); return names.every(name => text.includes(`${name} start\n`)); }, WAIT_MS, `the start of ${names.join(', ')}`),
    once: async (...names: string[]) => { assert.deepEqual((await log()).trim().split('\n').toSorted(), names.flatMap(name => [`${name} end`, `${name} start`]).toSorted()); },
  };
}
// The gate has a relative path: the directory of the test is not known before the script.
const command = (name: string) => `echo '${name} start' >> log; ${fileGate(`gate-${name}`).wait}; echo '${name} end' >> log`;

function read(entries: StoredEntry[]) {
  const results = (tool: string) => entries.flatMap(entry => entry.type === 'message' && entry.message.role === 'toolResult' && entry.message.toolName === tool ? [contentText(entry.message.content)] : []);
  return {
    results,
    notices: entries.flatMap(entry => entry.type === 'custom_message' && entry.customType === 'ko-notice' ? [contentText(entry.content)] : []),
    users: entries.flatMap(entry => entry.type === 'message' && entry.message.role === 'user' ? [contentText(entry.message.content)] : []),
    shells: entries.flatMap(entry => entry.type === 'message' && entry.message.role === 'bashExecution' ? [entry.message] : []),
    posts: entries.flatMap(entry => entry.type === 'message' && entry.message.role === 'assistant' ? entry.message.content.flatMap(block => block.type === 'toolCall' && block.name === 'post_message' ? [block.arguments.message] : []) : []),
    answers: entries.flatMap(entry => entry.type === 'message' && entry.message.role === 'assistant' ? [contentText(entry.message.content)] : []),
  };
}
const sessionFile = (app: App): string => { const file = state(app).sessionFile; assert.ok(file); return file; };
const count = (texts: readonly string[], part: string) => texts.filter(text => text.includes(part)).length;

async function kill(app: App, file: string) {
  app.signal('SIGKILL');
  await app.close;
  const next = await app.again(['--session', file]);
  await next.until(ofType('state', record => record.life.type === 'ready'));
  return next;
}
async function settled(file: string, what: string, done: (found: ReturnType<typeof read>) => boolean) {
  await pollUntil(async () => done(read(await savedEntries(file))), WAIT_MS, what).catch(async error => { throw new Error(`${error.message}; found ${JSON.stringify(read(await savedEntries(file)), null, 1)}`); });
}
const quiet = (app: Pick<App, 'records'>) => pollUntil(() => { const last = app.records().findLast(ofType('state')); return !!last && !last.turn && !last.queue.steering.length && !last.queue.followUp.length; }, WAIT_MS, 'the end of the work');

test('a kill of koa while a job, two foreground commands and a user command run: each runs once and gives its output once', async t => {
  const app = await realFixture(t, { replies: [
    { when: 'set up', tools: [{ name: 'async_bash', args: { topic: A, name: 'build', command: command('job') } }, { name: 'spawn_agent', args: { topic: A, name: 'kid', task: 'kid work' } }, postTool(A, 'Started')] }, { when: 'set up', text: '' },
    { when: 'kid work', tools: [{ name: 'bash', args: { command: command('kid') } }] }, { when: 'kid work', text: 'kid result' },
    { when: 'root work', tools: [{ name: 'bash', args: { command: command('root') } }] },
    ...spare,
  ] }), runs = commands(() => app.cwd), names = ['job', 'kid', 'root', 'user'];
  await finished(app, 'set up');
  assert.equal((await send(app, 'root work')).status, 200);
  await runs.started('job', 'kid', 'root');
  assert.equal((await send(app, `!${command('user')}`)).status, 200);
  await runs.started('user');
  assert.deepEqual(await (await app.call('prompt', { topic: A, text: 'queued question', mode: 'follow_up', attachments: [] })).json(), { disposition: 'queued' });
  const file = sessionFile(app), next = await kill(app, file);
  for (const name of names) await runs.open(name);
  await settled(file, 'the results, the notices and the answers', ({ notices, users, shells }) => count(notices, 'data of job') > 0 && count(notices, 'kid result') > 0 && count(users, 'queued question') > 0 && shells.length > 0);
  // koa stores a notice before the page shows the turn that it starts, so a quiet page can come too early.
  const parts = ['data of job', 'kid result', 'data of root', 'data of user', 'queued question'];
  const last = () => JSON.stringify(app.provider.requests.findLast(({ body }) => JSON.stringify(body.messages).includes('set up'))?.body.messages);
  await pollUntil(() => parts.every(part => last().includes(part)), WAIT_MS, 'a request with all results');
  await settled(file, 'the last answer', ({ answers }) => answers.at(-1) === 'noted');
  await quiet(next);
  const found = read(await savedEntries(file));
  await runs.once(...names);
  assert.deepEqual([count(found.notices, 'data of job'), count(found.notices, 'kid result')], [1, 1]);
  assert.deepEqual(found.results('bash'), ['data of root\n']);
  assert.deepEqual(found.shells.map(({ output, exitCode, cancelled }) => [output, exitCode, cancelled]), [['data of user\n', 0, false]]);
  assert.deepEqual([count(found.users, 'root work'), count(found.users, 'queued question')], [1, 1]);
  assert.equal(found.answers.at(-1), 'noted');
  assert.deepEqual(app.provider.violations, []);
  for (const part of parts) assert.equal(last().split(part).length, 2, `the model sees "${part}" once`);
  assert.ok(app.provider.requests.some(({ body }) => body.messages.at(-1)?.role === 'tool' && JSON.stringify(body.messages.at(-1)).includes('data of kid')), 'the subagent gets the output of its command');
});

for (const who of ['tool', 'user'] as const) test(`a kill of koa in the grace of a ${who} stop: the job ends as stopped`, async t => {
  const app = await realFixture(t, { env: { KO_JOB_KILL_MS: '3000' }, replies: [
    job(`trap 'echo term >> log' TERM; echo 'job start' >> log; while :; do /bin/sleep 0.05; done`), { when: 'set up', text: '' },
    { when: 'stop it', tools: [{ name: 'stop_async_bash', args: { job: 'build' } }] }, { when: 'stop it', tools: [{ name: 'list_async_bash', args: {} }] }, { when: 'stop it', tools: [postTool(A, 'Stopped')] }, { when: 'stop it', text: '' },
    ...spare,
  ] }), runs = commands(() => app.cwd);
  await finished(app, 'set up');
  await runs.started('job');
  if (who === 'tool') assert.equal((await send(app, 'stop it')).status, 200);
  else {
    const root = state(app);
    assert.ok('children' in root);
    const [child] = root.jobs, record = root.children?.find(row => row.name === 'build');
    assert.ok(record && child);
    assert.equal((await app.call('childClose', { record: record.id, child })).status, 200);
  }
  await pollUntil(async () => (await runs.log()).includes('term\n'), WAIT_MS, 'the SIGTERM');
  const file = sessionFile(app);
  assert.deepEqual(read(await savedEntries(file)).results('stop_async_bash'), []);
  const next = await kill(app, file);
  if (who === 'user') {
    await settled(file, 'the reply to the stop notice', ({ answers }) => answers.includes('noted'));
    await quiet(next);
    const { notices, users } = read(await savedEntries(file));
    assert.equal(notices.length, 1);
    assert.match(notices[0] ?? '', /job "build" \(\w+\) The user stopped this job\./);
    assert.deepEqual(users, ['set up']);
    assert.equal(await runs.log(), 'job start\nterm\n');
    return;
  }
  await settled(file, 'the answer', ({ posts }) => posts.includes('Stopped'));
  await quiet(next);
  const { results, notices } = read(await savedEntries(file));
  assert.equal(results('stop_async_bash').length, 1);
  assert.match(results('stop_async_bash')[0] ?? '', /^(stopped job \w+ \(build\)|job \w+ \(build\) had already ended: stopped)/);
  assert.match(results('list_async_bash')[0] ?? '', /"state":"ended","end":"stopped"/);
  assert.deepEqual(notices, []);
  assert.equal(await runs.log(), 'job start\nterm\n');
});

test('two reloads one after the other while a job runs: one start, one end and one notice', async t => {
  const app = await realFixture(t, { replies: [job(command('job')), { when: 'set up', text: '' }, ...spare] }), runs = commands(() => app.cwd);
  await finished(app, 'set up');
  await runs.started('job');
  const file = sessionFile(app);
  let next: Awaited<ReturnType<typeof app.next>> | undefined;
  for (let reload = 0; reload < 2; reload++) {
    assert.equal((await (next ?? app).call('prompt', { topic: A, text: '/reload', mode: 'prompt', attachments: [] })).status, 200);
    next = await app.next();
    await next.until(ofType('state', record => record.life.type === 'ready'));
  }
  await runs.open('job');
  await settled(file, 'the notice', ({ notices, answers }) => notices.length > 0 && answers.includes('noted'));
  assert.ok(next);
  await quiet(next);
  const entries = await savedEntries(file), { notices } = read(entries);
  assert.deepEqual(entries.flatMap(entry => entry.type === 'custom_message' && entry.customType === 'koa.move' ? [[contentText(entry.content), entry.display]] : []),
    [['koa reloaded.', false], ['koa reloaded.', false]]);
  assert.equal(notices.length, 1);
  assert.match(notices[0] ?? '', / exit 0\n[^]*data of job\n/);
  await runs.once('job');
});

for (const end of ['a /quit', 'a closed pane'] as const) test(`${end} ends each command of the tree, also with a subagent whose job ignores SIGTERM, and the next start runs none again`, async t => {
  const beat = (name: string) => `trap '' TERM; while :; do echo ${name} >> beats; /bin/sleep 0.1; done`;
  const app = await realFixture(t, { page: true, replies: [
    { when: 'set up', tools: [{ name: 'async_bash', args: { topic: A, name: 'server', command: beat('service'), service: true } }, { name: 'spawn_agent', args: { topic: A, name: 'kid', task: 'kid work' } }, postTool(A, 'Started')] }, { when: 'set up', text: '' },
    { when: 'kid work', tools: [{ name: 'async_bash', args: { name: 'stubborn', command: beat('kid') } }] }, { when: 'kid work', text: 'waiting' },
    { when: 'root work', tools: [{ name: 'bash', args: { command: beat('root') } }] },
    ...spare,
  ] }), beats = () => readFile(join(app.cwd, 'beats'), 'utf8').catch(() => '');
  await finished(app, 'set up');
  assert.equal((await send(app, 'root work')).status, 200);
  await pollUntil(async () => { const text = await beats(); return ['service', 'kid', 'root'].every(name => text.includes(name)); }, WAIT_MS, 'the commands');
  assert.deepEqual(await (await app.call('prompt', { topic: A, text: 'waiting question', mode: 'follow_up', attachments: [] })).json(), { disposition: 'queued' });
  const panes = join(app.dir, 'panes.json'), row = await readFile(panes, 'utf8'), file = sessionFile(app), from = performance.now();
  if (end === 'a /quit') assert.equal((await app.call('quit')).status, 200);
  else { await closePane(app.dir); app.endStdin(); }
  assert.deepEqual(await app.close, [0, null]);
  const asked = app.provider.requests.length;
  let last = '', since = performance.now();
  await pollUntil(async () => {
    const text = await beats();
    if (text !== last) { last = text; since = performance.now(); }
    return performance.now() - since > 1000;
  }, WAIT_MS, 'the end of the commands');
  assert.ok(since - from < 5000, `the last command ended after ${Math.round(since - from)} ms`);

  await writeFile(panes, row);
  // The fixture finds the page of a koa by the first socket in this log.
  await rm(join(app.dir, 'ko-log'));
  const next = await app.again(['--session', file]);
  await next.until(ofType('state', record => record.life.type === 'ready'));
  await settled(file, 'the prompt that waited', ({ users, answers }) => count(users, 'waiting question') > 0 && answers.at(-1) === 'noted');
  await quiet(next);
  const found = read(await savedEntries(file));
  assert.equal(await beats(), last);
  assert.deepEqual([count(found.users, 'root work'), count(found.users, 'waiting question')], [1, 1]);
  assert.equal(found.results('bash').length, 1);
  assert.match(found.results('bash')[0] ?? '', /abort/i);
  assert.deepEqual(found.notices, []);
  assert.deepEqual(app.provider.requests.slice(asked).filter(({ body }) => !JSON.stringify(body.messages).includes('set up')), [], 'the subagent does not go on');
});

// The pane goes at a gated point of a /reload: in the close of the tree, after it, and before the next koa has the tree.
const windows = ['while its tree closes', 'after its tree closed', 'before the next koa has its tree'] as const;
for (const window of windows) test(`a pane that goes during a /reload, ${window}, ends the jobs of the tree`, async t => {
  const dir = await mkdtemp('/tmp/koa-window-'), hold = join(dir, 'hold'), held = join(dir, 'held');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const block = `writeFileSync(${JSON.stringify(held)}, ''); while (existsSync(${JSON.stringify(hold)})) await new Promise(resolve => setImmediate(resolve));`;
  const source = `import { existsSync, writeFileSync } from 'node:fs';
import { extension } from 'koa:extension';
${window === 'before the next koa has its tree' ? `if (!process.argv.includes('--ko-check') && existsSync(${JSON.stringify(hold)})) { ${block} }` : ''}
export default extension(() => ({ ${window === 'while its tree closes' ? `close: async () => { ${block} },` : ''} }));`;
  const waits = (name: string) => `trap 'echo ${name} >> ends; exit 1' TERM; echo '${name} start' >> log; ${fileGate(`gate-${name}`).wait}`;
  const app = await realFixture(t, { panes: [selfPane()], extensions: { 'window.ts': source }, replies: [
    { when: 'set up', tools: [{ name: 'async_bash', args: { topic: A, name: 'build', command: waits('root') } }, { name: 'spawn_agent', args: { topic: A, name: 'kid', task: 'kid work' } }, postTool(A, 'Started')] }, { when: 'set up', text: '' },
    { when: 'kid work', tools: [{ name: 'async_bash', args: { name: 'deep', command: waits('kid') } }] }, { when: 'kid work', text: 'waiting' },
    ...spare,
  ] }), runs = commands(() => app.cwd);
  t.after(() => rm(hold, { force: true }));
  const ends = async () => (await readFile(join(app.cwd, 'ends'), 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).toSorted();
  await finished(app, 'set up');
  await runs.started('root', 'kid');
  await quiet(app);
  const port = Number(new URL(app.base).port);
  const open = createConnection(port, '127.0.0.1');
  t.after(() => open.destroy());
  let answered = false;
  open.on('error', () => {}).on('close', () => { answered = true; }).resume();
  await once(open, 'connect');
  if (window === 'after its tree closed') open.write('GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n');
  else open.destroy();
  await writeFile(hold, '');
  assert.equal((await app.call('prompt', { topic: A, text: '/reload', mode: 'prompt', attachments: [] })).status, 200);
  const listens = () => new Promise<boolean>(resolve => {
    const probe = createConnection(port, '127.0.0.1');
    probe.on('connect', () => { probe.destroy(); resolve(true); }).on('error', () => resolve(false));
  });
  if (window === 'after its tree closed') await pollUntil(async () => !await listens(), WAIT_MS, 'the close of the view');
  else await pollUntil(() => existsSync(held), WAIT_MS, 'the gate');
  await closePane(app.dir);
  app.signal('SIGHUP');
  await pollUntil(async () => (await ends()).length === 2, WAIT_MS, 'the end of the jobs');
  assert.deepEqual(await ends(), ['kid', 'root']);
  // koa still waits for the request that holds its view.
  if (window === 'after its tree closed') assert.equal(answered, false);
  await rm(hold);
  assert.deepEqual(await app.close, [0, null]);
});

test('a kill of koa directly after it accepted a prompt: the prompt is answered once', async t => {
  const app = await realFixture(t, { replies: [{ when: 'open question', text: 'the answer' }, { when: 'open question', text: 'the answer' }, ...spare] }), file = sessionFile(app);
  assert.equal((await send(app, 'open question')).status, 200);
  const next = await kill(app, file);
  await settled(file, 'the answer', ({ answers }) => answers.includes('the answer'));
  await quiet(next);
  const { users, answers } = read(await savedEntries(file));
  assert.deepEqual([count(users, 'open question'), count(answers, 'the answer')], [1, 1]);
});
