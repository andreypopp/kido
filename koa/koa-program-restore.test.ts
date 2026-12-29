import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nativeSource, postTool, realFixture, savedEntries, writeSession } from './koa-program-fixture.ts';
import { appendFile, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { isRecord } from './text.ts';
import { visibleRows, waitNotice } from './testdata/row-assertions.ts';
import { A, finished, send, state } from './testdata/topic-program.ts';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { programName } from './koa-sdk.ts';
import { share } from './koa-build-fixture.ts';
import { xdgEnv } from './koa-fake-provider.ts';
import { sessionFile, storedPlace } from './koa-store.ts';
import { gatedCommand, ofType, pollUntil, selfPane } from './koa-agent-fixture.ts';
import type { Reply } from './koa-fake-provider.ts';

test('terminal resume report is authenticated and explicit quit clears it', async t => {
  const token = 'restore-test-secret';
  const app = await realFixture(t, { replies: [], env: { OSC7577_TOKEN: token }, async setup({ cwd, sessions }) {
    await writeFile(join(cwd, 'once.ts'), nativeSource('{}'));
    return ['-e', 'once.ts', '--session', await writeSession(cwd, sessions, 1, 'saved')];
  } });
  await pollUntil(() => app.stdout().includes(']7577;'), 5000, 'resume report');
  const report = app.stdout().match(/\x1b\]7577;([^\x1b]+)\x1b\\/);
  assert.ok(report);
  const [payload, mac] = report[1].split(':mac=');
  assert.equal(mac, createHash('sha256').update(payload + ':' + token).digest('hex'));
  assert.match(payload, new RegExp(`^pid=${app.pid}:time=\\d+:argv=`));
  const argv = payload.split(':argv=')[1].split(':cwd=')[0].split(',').map(value => Buffer.from(value, 'base64').toString());
  assert.deepEqual(argv, [programName, `--session=${app.records().findLast(ofType('state'))?.sessionFile}`]);
  assert.equal(Buffer.from(payload.split(':cwd=')[1], 'base64').toString(), app.cwd);
  const reports = () => [...app.stdout().matchAll(/\x1b\]7577;[^\x1b]*:argv=/g)].length;
  const previous = app.records().filter(ofType('state')).at(-1)?.sessionId;
  assert.equal((await app.call('sessionsNew')).status, 200);
  await pollUntil(() => reports() === 2, 5000, 'new session resume report');
  await app.until(ofType('state', record => record.sessionId !== previous && record.life.type === 'ready'));
  assert.equal((await app.call('quit')).status, 200);
  await app.close;
  assert.match(app.stdout(), /:clear=1:mac=/);
});

test('koa children do not inherit the reporter token', async t => {
  const dir = await mkdtemp('/tmp/koa-reporter-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const hook = join(dir, 'spawn.mjs'), log = join(dir, 'spawn.log');
  await writeFile(hook, `import childProcess from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const spawn = childProcess.spawn;
childProcess.spawn = (file, args, options) => {
  const name = file.split('/').at(-1);
  if (name === 'open' || name === 'xdg-open' || name === 'ko' && args[0] === 'webview') {
    appendFileSync(${JSON.stringify(log)}, JSON.stringify([name === 'ko' ? args[1] : 'opener', 'OSC7577_TOKEN' in (options?.env ?? process.env)]) + '\\n');
  }
  return spawn(file, args, options);
};
syncBuiltinESMExports();\n`);
  const env = { OSC7577_TOKEN: 'secret', NODE_OPTIONS: `--import=${hook}` };
  let bash = '', job = '', user = '';
  const replies: Reply[] = [];
  const command = (path: string) => `if test -z "\u0024{OSC7577_TOKEN+x}"; then echo absent; else echo leaked; fi > '${path}'`;
  const app = await realFixture(t, {
    env, replies,
    setup: async ({ dir }) => { bash = join(dir, 'bash-env'); job = join(dir, 'job-env'); user = join(dir, 'user-env'); },
  });
  replies.push({ tools: [{ name: 'bash', args: { command: command(bash) } }, { name: 'async_bash', args: { command: command(job), name: 'env', topic: 'aaaaaaaa' } }] }, { text: 'done' });
  await app.call('prompt', { topic: 'aaaaaaaa', text: 'check', mode: 'prompt', attachments: [] });
  for (const file of [bash, job]) await pollUntil(async () => await readFile(file, 'utf8').catch(() => '') === 'absent\n', 10000, file);
  await app.call('prompt', { topic: 'aaaaaaaa', text: '!' + command(user), mode: 'prompt', attachments: [] });
  await pollUntil(async () => await readFile(user, 'utf8').catch(() => '') === 'absent\n', 5000, 'user command environment');
  await realFixture(t, { page: true, env, replies: [] });
  const children = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(children, [['opener', false], ['serve', false]]);
});

for (const signal of ['SIGTERM', 'SIGHUP', 'SIGINT'] as const) test(`${signal} clears terminal resume identity only for SIGINT`, async t => {
  const app = await realFixture(t, { replies: [], env: { OSC7577_TOKEN: 'secret' }, setup: async ({ cwd, sessions }) => ['--session', await writeSession(cwd, sessions, 1, 'saved')] });
  await pollUntil(() => app.stdout().includes(']7577;'), 5000, 'resume report');
  app.signal(signal); assert.equal((await app.close)[0], 0);
  assert.equal(/:clear=1:mac=/.test(app.stdout()), signal === 'SIGINT');
});

test('a missing surface session falls back to startup arguments', async t => {
  let saved = '';
  const app = await realFixture(t, { page: true, replies: [], surfacePath: () => '/?session=/missing/session.sqlite', setup: async ({ cwd, sessions }) => { saved = await writeSession(cwd, sessions, 1, 'saved'); return ['--session', saved]; } });
  assert.equal(app.records().filter(ofType('state')).at(-1)?.sessionFile, saved);
});

for (const option of ['session', 'fork', 'session-id']) test(`--${option} takes precedence over --resume`, async t => {
  const id = '00000000-0000-7000-8000-000000000123';
  let saved = '';
  const app = await realFixture(t, {
    replies: [],
    setup: async ({ cwd, sessions }) => {
      if (option !== 'session-id') saved = await writeSession(cwd, sessions, 1, 'saved');
      return ['--resume', `--${option}`, option === 'session-id' ? id : saved];
    },
  });
  const states = app.records().filter(ofType('state'));
  assert.equal(states[0]?.life.type, 'starting');
  const started = states.at(-1);
  assert.ok(started?.sessionId);
  if (option === 'session-id') assert.equal(started.sessionId, id);
  else {
    const savedId = basename(saved, '.sqlite');
    if (option === 'session') {
      assert.equal(started.sessionId, savedId);
      assert.equal(started.sessionFile, saved);
    } else {
      assert.notEqual(started.sessionId, savedId);
      assert.ok(started.sessionFile);
      assert.notEqual(started.sessionFile, saved);
      assert.match(JSON.stringify(await savedEntries(started.sessionFile)), /saved answer 0/);
    }
  }
});

for (const start of ['session', 'fork', 'continue', 'resume', 'new']) test(`surface session overrides ${start}`, async t => {
  let saved = '';
  const app = await realFixture(t, {
    page: true, replies: [], surfacePath: () => '/?' + new URLSearchParams({ session: saved }),
    setup: async ({ cwd, sessions }) => {
      saved = await writeSession(cwd, sessions, 1, 'restored');
      const other = await writeSession(cwd, sessions, 1, 'other');
      return start === 'new' ? [] : start === 'session' || start === 'fork' ? [`--${start}`, other] : [`--${start}`];
    },
  });
  const states = app.records().filter(ofType('state'));
  assert.equal(states[0]?.life.type, 'starting');
  const state = states.at(-1);
  assert.equal(state?.sessionFile, saved);
  assert.equal(state?.sessionId, basename(saved, '.sqlite'));
  assert.equal((await readdir(app.sessions)).filter(path => path.endsWith('.sqlite')).length, 2);
});

const inOther = (saved: { file: string; other: string }, args: (file: string) => string[] = () => []) => ({
  page: true, surfacePath: () => '/?' + new URLSearchParams({ session: saved.file }),
  setup: async ({ dir, sessions }: { dir: string; sessions: string }) => {
    saved.other = join(await realpath(dir), 'other place');
    await mkdir(saved.other);
    saved.file = await writeSession(saved.other, sessions, 1, 'other');
    return args(saved.file);
  },
});

test("a page that ko restores works in the directory of its session", async t => {
  const saved = { file: '', other: '' }, out = await mkdtemp('/tmp/koa-place-');
  t.after(() => rm(out, { recursive: true, force: true }));
  const to = (name: string) => `pwd -P > '${join(out, name)}'`, wrote = (name: string) => readFile(join(out, name), 'utf8').catch(() => '');
  const app = await realFixture(t, { ...inOther(saved), replies: [{ tools: [{ name: 'bash', args: { command: to('tool') } }, { name: 'async_bash', args: { command: to('job'), name: 'place', topic: A } }] }, { text: 'done' }, { text: 'seen' }] });
  const now = app.records().findLast(ofType('state'));
  assert.deepEqual([now?.sessionFile, now?.cwd], [saved.file, saved.other]);
  assert.equal((await app.call('prompt', { topic: A, text: 'where', mode: 'prompt', attachments: [] })).status, 200);
  await pollUntil(async () => await wrote('tool') !== '' && await wrote('job') !== '', 10000, 'the tool and the job');
  assert.equal((await app.call('prompt', { topic: A, text: `!${to('user')}`, mode: 'prompt', attachments: [] })).status, 200);
  await pollUntil(async () => await wrote('user') !== '', 5000, 'the command of the user');
  assert.deepEqual(await Promise.all(['tool', 'job', 'user'].map(wrote)), Array(3).fill(`${saved.other}\n`));
});

test('a page that ko restores refuses a directory that is gone, and Start again works when it is there again', async t => {
  const saved = { file: '', other: '' }, place = inOther(saved);
  const app = await realFixture(t, { ...place, replies: [], start: false, setup: async paths => { await place.setup(paths); await rm(saved.other, { recursive: true }); } });
  const failed = await app.until(ofType('state', record => record.life.type === 'failed'));
  assert.ok(failed.life.type === 'failed');
  assert.equal(failed.life.message, `Stored session working directory does not exist: ${saved.other}\nSession file: ${saved.file}\nTo open it in another directory, run this there: ${programName} --session '${saved.file}'`);
  await mkdir(saved.other);
  const from = app.count();
  assert.equal((await app.call('agentStart')).status, 200);
  const ready = await app.until(ofType('state', record => record.life.type === 'ready'), from);
  assert.deepEqual([ready.sessionFile, ready.cwd], [saved.file, saved.other]);
});

test('Start again reads the place of a session again when its file could not be read', async t => {
  const saved = { file: '', other: '' }, place = inOther(saved);
  const app = await realFixture(t, { ...place, replies: [], start: false, setup: async paths => { await place.setup(paths); await rename(saved.file, `${saved.file}.away`); await writeFile(saved.file, 'not a session'); } });
  await app.until(ofType('state', record => record.life.type === 'failed'));
  await rename(`${saved.file}.away`, saved.file);
  const from = app.count();
  assert.equal((await app.call('agentStart')).status, 200);
  const ready = await app.until(ofType('state', record => record.life.type === 'ready'), from);
  assert.deepEqual([ready.sessionFile, ready.cwd], [saved.file, saved.other]);
});

for (const fails of [false, true]) test(`a session of the picker works in its own directory${fails ? ', also by Start again' : ', and a gone one is refused in the picker'}`, async t => {
  const saved = { file: '', other: '' }, { setup } = inOther(saved), out = await mkdtemp('/tmp/koa-place-');
  t.after(() => rm(out, { recursive: true, force: true }));
  const app = await realFixture(t, { setup, args: ['--resume', '--model=fake/fake-model'], replies: [{ tools: [{ name: 'bash', args: { command: `pwd -P > '${join(out, 'tool')}'` } }] }, { text: 'done' }], start: false });
  assert.equal((await app.until(ofType('state'))).life.type, 'picking');
  const from = app.count(), models = join(app.dirs.config, 'models.json'), pick = () => app.call('sessionsSwitch', { path: saved.file });
  if (fails) {
    await rename(models, `${models}.away`);
    await pick();
    const failed = await app.until(ofType('state', record => record.life.type === 'failed'), from);
    assert.deepEqual([failed.sessionFile, failed.cwd], [saved.file, saved.other]);
    await rename(`${models}.away`, models);
    assert.equal((await app.call('agentStart')).status, 200);
  } else {
    await rm(saved.other, { recursive: true });
    const refused = await pick();
    assert.equal(refused.ok, false);
    assert.ok((await refused.text()).includes(`Stored session working directory does not exist: ${saved.other}`));
    assert.equal(app.records().findLast(ofType('state'))?.life.type, 'picking');
    await mkdir(saved.other);
    assert.equal((await pick()).status, 200);
  }
  const ready = await app.until(ofType('state', record => record.life.type === 'ready'), from);
  assert.deepEqual([ready.sessionFile, ready.cwd], [saved.file, saved.other]);
  assert.equal((await app.call('prompt', { topic: A, text: 'where', mode: 'prompt', attachments: [] })).status, 200);
  await pollUntil(async () => await readFile(join(out, 'tool'), 'utf8').catch(() => '') === `${saved.other}\n`, 10000, 'the tool');
  await app.until(ofType('state', record => record.life.type === 'ready' && record.turn === undefined), from);
  assert.equal((await send(app, fails ? '/reload' : '/restart')).status, 200);
  const next = await (await app.next()).until(ofType('state', record => record.life.type === 'ready'));
  assert.deepEqual([next.sessionFile, next.cwd], [saved.file, saved.other]);
});

for (const [name, args] of [
  ['--session FILE', file => ['--session', file]], ['--session ID', file => ['--session', basename(file, '.sqlite').slice(0, 12)]],
  ['--session-id', file => ['--session-id', basename(file, '.sqlite')]],
] satisfies [string, (file: string) => string[]][]) test(`a page that ko restores stays in the directory where ${name} opened its session`, async t => {
  const saved = { file: '', other: '' }, app = await realFixture(t, { ...inOther(saved, args), replies: [] });
  const now = app.records().findLast(ofType('state'));
  assert.deepEqual([now?.sessionFile, now?.cwd], [saved.file, app.cwd]);
});

for (const [name, own] of [['the file of its session', true], ['another file', false]] as const) test(`a page that ko restores after --import of ${name} works in the ${own ? 'launch' : 'stored'} directory`, async t => {
  const saved = { file: '', other: '' }, place = inOther(saved, () => ['--import', 'old.jsonl']);
  const app = await realFixture(t, { ...place, replies: [], setup: async paths => {
    const args = await place.setup(paths), imported = (await savedEntries(saved.file)).find(entry => entry.type === 'custom' && entry.customType === 'koa.import');
    assert.ok(imported?.type === 'custom' && isRecord(imported.data));
    await writeFile(join(paths.cwd, 'old.jsonl'), `${JSON.stringify({ type: 'session', version: 3, id: own ? imported.data.session : 'another', timestamp: '2026-01-01T00:00:00.000Z', cwd: saved.other })}\n`);
    return args;
  } });
  const now = app.records().findLast(ofType('state'));
  assert.deepEqual([now?.sessionFile, now?.cwd], [saved.file, own ? app.cwd : saved.other]);
});

for (const start of ['the address of the page', '--session FILE']) test(`a session of an older koa in ${start} names the command that brings it over, and does not change`, async t => {
  const page = start === 'the address of the page', text = `${JSON.stringify({ type: 'session', version: 3, id: 'old', timestamp: '2026-01-01T00:00:00.000Z', cwd: '/' })}\n`;
  let old = '';
  const app = await realFixture(t, { page: true, start: false, replies: [], surfacePath: () => page ? '/?' + new URLSearchParams({ session: old }) : '/', setup: async ({ dir }) => {
    await mkdir(join(dir, 'pi'));
    await writeFile(old = join(dir, 'pi/old.jsonl'), text);
    return page ? [] : [`--session=${old}`];
  } });
  const { life } = await app.until(ofType('state', record => record.life.type === 'failed'));
  assert.equal(life.type === 'failed' && life.message, `${old} is a session of an older koa or of pi. To bring it over: koa --import ${old}`);
  assert.deepEqual([await readFile(old, 'utf8'), await readdir(join(old, '..'))], [text, ['old.jsonl']]);
});

test('koa import runs without a page and prints the path of a copy that koa can open', async t => {
  const app = await realFixture(t, { replies: [], settings: { sessionDir: undefined }, setup: async ({ dir, cwd }) => {
    const env = xdgEnv(dir), state = join(env.XDG_STATE_HOME, 'koa');
    const sessions = dirname(sessionFile(state, 'root', cwd, 'test'));
    const launcher = join(share, '../../bin', programName), hook = join(dir, 'headless.mjs');
    await writeFile(hook, `import childProcess from 'node:child_process';
import { Server, Socket } from 'node:net';
import { syncBuiltinESMExports } from 'node:module';
const refuse = () => { process.stderr.write('Unexpected process or network use\\n'); process.exit(99); };
Server.prototype.listen = Socket.prototype.connect = childProcess.spawn = childProcess.spawnSync = childProcess.execFile = childProcess.execFileSync = refuse;
syncBuiltinESMExports();
`);
    const run = (...args: string[]) => spawnSync(launcher, args, { cwd, env: {
      ...env, HOME: join(dir, 'home'), PATH: process.env.PATH, NODE_OPTIONS: `--import=${hook}`,
    }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000 });
    for (const [args, help] of [[['--help'], /import FILE/], [['import', '--help'], /without opening it/]] as const) {
      const { status, stdout, stderr } = run(...args);
      assert.deepEqual([status, stderr], [0, '']);
      assert.match(stdout, help);
    }
    await writeFile(join(cwd, 'invalid.jsonl'), 'not a session\n');
    for (const [args, code, error] of [
      [[], 124, /Usage: import FILE/], [['absent.jsonl'], 1, /absent\.jsonl/],
      [['.'], 1, /not a regular file/], [['invalid.jsonl'], 1, /not a pi session of version 3/],
    ] as const) {
      const { status, stdout, stderr } = run('import', ...args);
      assert.deepEqual([status, stdout], [code, ''], stderr);
      assert.match(stderr, error);
    }

    const name = 'old session.jsonl', source = join(cwd, name), timestamp = '2026-01-01T00:00:00.000Z';
    const original = [
      JSON.stringify({ type: 'session', version: 3, id: 'old', timestamp, cwd: dir }),
      JSON.stringify({ type: 'message', id: 'first', parentId: null, timestamp, message: { role: 'user', content: 'imported question', timestamp: Date.parse(timestamp) } }),
      '{broken', '',
    ].join('\n');
    await writeFile(source, original);
    await mkdir(dirname(sessions), { recursive: true });
    await writeFile(sessions, 'blocked');
    const blocked = run('import', name);
    assert.deepEqual([blocked.status, blocked.stdout], [1, ''], blocked.stderr);
    assert.ok(blocked.stderr.includes(sessions), blocked.stderr);
    await rm(sessions);

    const first = run('import', name);
    assert.equal(first.status, 0, first.stderr);
    const file = first.stdout.trimEnd();
    assert.equal(file, join(sessions, basename(file)));
    assert.match(file, /\.sqlite$/);
    assert.equal(first.stdout, `${file}\n`);
    assert.equal(first.stderr, 'Some parts of the file were not imported: 1 line that is not valid JSON.\n');
    assert.equal((await storedPlace(file)).cwd, cwd);
    await utimes(source, new Date(), new Date(Date.now() + 60_000));
    const repeat = run('import', name);
    assert.equal(repeat.status, 0, repeat.stderr);
    assert.equal(repeat.stdout, first.stdout);
    assert.match(repeat.stderr, /This session was imported on .*Using that copy:/);
    assert.match(repeat.stderr, /its newer messages are not in the copy/);
    assert.deepEqual((await readdir(sessions)).filter(name => name.endsWith('.sqlite')), [basename(file)]);
    assert.equal(await readFile(source, 'utf8'), original);
    return ['--session', file];
  } });
  const { cwd, sessionFile: opened } = state(app);
  assert.equal(cwd, app.cwd);
  assert.ok(opened);
  assert.match(JSON.stringify(await savedEntries(opened)), /imported question/);
});

test('--import starts from a copy of a pi session and does not change the source', async t => {
  let source = '', before = '';
  const app = await realFixture(t, { replies: [{ when: 'go on', text: 'gone on' }], setup: async ({ dir, cwd }) => {
    const manager = SessionManager.create(cwd, join(dir, 'pi'));
    manager.appendMessage({ role: 'user', content: 'old question', timestamp: 1 });
    manager.appendMessage({ role: 'assistant', content: [{ type: 'text', text: 'old answer' }], api: 'openai-completions', provider: 'fake', model: 'fake-model', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'stop', timestamp: 2 });
    source = manager.getSessionFile() ?? ''; await appendFile(source, '{broken\n'); before = await readFile(source, 'utf8');
    return ['--import', source];
  } });
  const { sessionId, sessionFile } = state(app);
  assert.ok(sessionFile && sessionId);
  assert.equal(before.includes(sessionId), false);
  await waitNotice(app, row => row.content.type === 'text' && /^Some parts of the file were not imported: .*not valid JSON\.$/.test(row.content.text));
  assert.equal((await send(app, 'go on')).status, 200);
  await pollUntil(() => app.provider.requests.length > 0, 5000, 'the request');
  assert.match(JSON.stringify(app.provider.requests[0].body.messages), /old question.*old answer.*go on/);
  const entries = await savedEntries(sessionFile);
  assert.ok(entries.some(entry => entry.type === 'custom' && entry.customType === 'koa.import' && isRecord(entry.data) && entry.data.source === source));
  assert.equal(await readFile(source, 'utf8'), before);
});

test('a koa that is killed in an answer goes on at the next start: no prompt is lost, one report, each command ran once', async t => {
  const replies: Reply[] = [
    { when: 'set up', tools: [{ name: 'spawn_agent', args: { topic: A, name: 'kid', task: 'kid work' } }, postTool(A, 'Started')] }, { when: 'set up', text: '' },
    { when: 'kid work', tools: [{ name: 'bash', args: { command: `echo run >> ran; ${gatedCommand('release-kid', '', 'KIWI')}` } }] }, { when: 'kid work', text: 'kid result' },
    { when: 'open question', gate: 'never', text: 'cut' },
    { when: 'open question', tools: [postTool(A, 'Answered')] }, { when: 'open question', text: '' },
    { when: 'queued question', tools: [postTool(A, 'Answered too')] }, { when: 'queued question', text: '' },
    { when: 'notice from', text: 'noted' }, { when: 'You ended your turn', text: '' },
  ];
  const app = await realFixture(t, { replies });
  await finished(app, 'set up');
  await pollUntil(async () => await readFile(join(app.cwd, 'ran'), 'utf8').catch(() => '') === 'run\n', 5000, 'the command of the subagent');
  assert.equal((await send(app, 'open question')).status, 200);
  await pollUntil(() => app.provider.requests.some(({ body }) => JSON.stringify(body.messages).includes('open question')), 5000, 'the answer that the kill cuts');
  assert.deepEqual(await (await send(app, 'queued question')).json(), { disposition: 'queued' });
  const { sessionFile } = state(app); assert.ok(sessionFile);
  app.signal('SIGKILL');
  await app.close;
  const next = await app.again(['--session', sessionFile]);
  await writeFile(join(app.cwd, 'release-kid'), '');
  await pollUntil(async () => {
    const saved = await savedEntries(sessionFile);
    return JSON.stringify(saved).includes('Answered too') && saved.some(entry => entry.type === 'custom_message' && JSON.stringify(entry).includes('kid result'));
  }, 15000, 'both answers and the report');
  await next.until(ofType('state', record => !record.turn && !record.queue.steering.length));
  const entries = await savedEntries(sessionFile), count = (type: string, text: string) => entries.filter(entry => entry.type === type && JSON.stringify(entry).includes(text)).length;
  const posts = entries.flatMap(entry => entry.type === 'message' && entry.message.role === 'assistant' ? entry.message.content.flatMap(block => block.type === 'toolCall' && block.name === 'post_message' ? [block.arguments.message] : []) : []);
  assert.deepEqual(posts.toSorted(), ['Answered', 'Answered too', 'Started']);
  assert.deepEqual([count('message', 'open question'), count('message', 'queued question'), count('custom_message', 'kid result')], [1, 1, 1]);
  assert.equal(count('custom_message', 'koa stopped and started again'), 1);
  assert.ok(app.provider.requests.some(({ body }) => body.messages.some(message => message.role === 'tool' && JSON.stringify(message).includes('KIWI'))), 'the subagent gets the output of its command');
  assert.equal(await readFile(join(app.cwd, 'ran'), 'utf8'), 'run\n');
});

for (const start of ['the address of the page', '--session FILE'] as const) test(`a turn in a resumed session of another directory, cut by a crash, ${start === '--session FILE' ? 'stops' : 'goes on'} when koa starts from ${start}`, async t => {
  const other = await realpath(await mkdtemp('/tmp/koa-other-')), gate = join(other, 'gate'), runs = join(other, 'runs');
  t.after(() => rm(other, { recursive: true, force: true }));
  execFileSync('mkfifo', [gate]);
  let saved = '';
  const app = await realFixture(t, { page: true, setup: async ({ sessions }) => { saved = await writeSession(other, sessions, 1, 'other'); return []; }, replies: [
    { tools: [{ name: 'bash', args: { command: `echo run >> '${runs}'; cat '${gate}'; echo "it went"" on"` } }] }, { text: 'done' },
    { when: 'You ended your turn without post_message', text: '' }, { when: 'next', text: 'next done' },
  ] }), asked = () => app.provider.requests.map(({ body }) => JSON.stringify(body.messages));
  assert.equal((await app.call('sessionsSwitch', { path: saved })).status, 200);
  await app.until(ofType('state', record => record.life.type === 'ready' && record.sessionFile === saved));
  assert.equal((await app.call('prompt', { topic: A, text: 'go', mode: 'prompt', attachments: [] })).status, 200);
  await pollUntil(() => readFile(runs, 'utf8').then(text => text !== '', () => false), 10000, 'the command');
  app.signal('SIGKILL');
  await app.close;
  const page = start === 'the address of the page', serve = join(app.dir, 'serve.jsonl');
  if (page) await writeFile(serve, (await readFile(serve, 'utf8')).replace('"path":"/"', `"path":${JSON.stringify('/?' + new URLSearchParams({ session: saved }))}`));
  // It has the socket of the koa that is gone.
  await rm(join(app.dir, 'ko-log'));
  const next = await app.again(page ? [] : ['--session', saved]);
  const ready = await next.until(ofType('state', record => record.life.type === 'ready'));
  assert.deepEqual([ready.sessionFile, ready.cwd], [saved, page ? other : app.cwd]);
  const notice = `This session was in ${other} on the host and is now in ${app.cwd} on the host. Its last turn does not go on.`;
  if (page) {
    await writeFile(gate, 'go\n');
    await pollUntil(() => asked().some(text => text.includes('it went on')), 10000, 'the rest of the turn');
  } else {
    await waitNotice(next, row => row.content.type === 'text' && row.content.text.startsWith(notice), AbortSignal.timeout(10000));
    assert.equal(asked().length, 1);
    assert.equal((await next.call('prompt', { topic: A, text: 'next', mode: 'prompt', attachments: [] })).status, 200);
    await pollUntil(() => asked().length > 1, 10000, 'the next prompt');
    assert.match(asked()[1] ?? '', /Tool bash was interrupted.*next/);
  }
  assert.equal(await readFile(runs, 'utf8'), 'run\n');
});

for (const move of ['reload', 'restart']) test(`a start by /${move} is not a crash: the model gets no text about a stop`, async t => {
  const app = await realFixture(t, {
    replies: [
      { when: 'set up', tools: [{ name: 'spawn_agent', args: { topic: A, name: 'kid', task: 'kid work' } }, postTool(A, 'Started')] }, { when: 'set up', text: '' },
      { when: 'kid work', gate: 'never', text: 'cut' }, { when: 'kid work', text: 'kid result' },
      { when: 'notice from', text: 'noted' },
    ],
  });
  await finished(app, 'set up');
  await pollUntil(() => app.provider.requests.some(({ body }) => JSON.stringify(body.messages).includes('kid work') && !JSON.stringify(body.messages).includes('set up')), 5000, 'the answer of the subagent');
  const { sessionFile } = state(app); assert.ok(sessionFile);
  app.signal('SIGKILL');
  await app.close;
  await app.again(['--session', sessionFile], { KOA_RELOAD: move });
  await pollUntil(async () => JSON.stringify(await savedEntries(sessionFile)).includes('kid result'), 15000, 'the report');
  const entries = await savedEntries(sessionFile);
  assert.ok(!JSON.stringify(entries).includes('koa stopped and started again'));
  assert.ok(!entries.some(entry => entry.type === 'custom_message' && entry.customType === 'koa.move'));
});

for (const end of ['quit', 'crash', 'reload'] as const) test(`a user command that waits for its runtime at a ${end} never runs, and its row says so`, async t => {
  const place = await realpath(await mkdtemp('/tmp/koa-waiting-')), [runtimes, execs, gate, ran] = ['runtimes.json', 'exec.jsonl', 'gate', 'ran'].map(name => join(place, name));
  t.after(() => rm(place, { recursive: true, force: true }));
  await writeFile(runtimes, JSON.stringify({ dev: { cwd: place, paths: [], koa: 'host', source: { type: 'session', id: 'session_3' } } }));
  await writeFile(gate, '');
  const count = async () => (await readFile(execs, 'utf8').catch(() => '')).split('\n').length;
  const app = await realFixture(t, { panes: [selfPane()], replies: [{ tools: [postTool(A, 'Hello')] }, { text: '' }], args: ['--runtime', 'dev'], env: { KO_FAKE_RUNTIMES: runtimes, KO_FAKE_EXEC_LOG: execs, KO_FAKE_EXEC_GATE: gate } });
  const { sessionFile } = await app.until(ofType('state', record => record.life.type === 'ready'));
  assert.ok(sessionFile);
  await rm(gate);
  const before = await count(), command = `echo ran >> '${ran}'`;
  assert.equal((await send(app, `!${command}`)).status, 200);
  await pollUntil(async () => await count() > before, 5000, 'the command at its runtime');
  const again = async () => {
    const next = await app.again(['--session', sessionFile]);
    await next.until(ofType('state', record => record.life.type === 'ready'));
    return next;
  };
  if (end === 'reload') assert.equal((await send(app, '/reload')).status, 200);
  else { app.signal(end === 'quit' ? 'SIGINT' : 'SIGKILL'); await app.close; }
  const started = end === 'reload' ? undefined : await again(), next = started ?? await app.next();
  const rows = (reader: typeof next) => visibleRows(reader.readRows()).flatMap(row => row.kind === 'bash' ? [[row.command, row.topic, row.result.output.text, row.result.cancelled]] : []);
  const expected = [[command, A, 'koa ended before this command started, so it did not run', true]];
  await pollUntil(() => rows(next).length > 0, 5000, 'the row of the command');
  assert.deepEqual(rows(next), expected);
  await next.until(ofType('state', record => 'topics' in record && record.topics.some(({ id }) => id === A)));
  await writeFile(gate, '');
  const live = started ?? app;
  live.signal('SIGINT'); await live.close;
  const last = await again();
  await pollUntil(() => rows(last).length > 0, 5000, 'the stored row of the command');
  assert.deepEqual(rows(last), expected);
  assert.equal((await last.call('prompt', { topic: A, text: 'Say hello', mode: 'prompt', attachments: [] })).status, 200);
  await pollUntil(() => app.provider.requests.length === 2, 10000, 'the answer');
  const texts = app.provider.requests[0]?.body.messages.flatMap(message => message.role === 'system' ? [] : [JSON.stringify(message.content)]);
  assert.deepEqual(texts, [`[topic ${A}: ${command}]`, 'Say hello'].map(text => JSON.stringify([{ type: 'text', text }])), 'the model sees the command only as the name of its topic');
  await assert.rejects(readFile(ran), { code: 'ENOENT' });
});
