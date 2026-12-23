import { test } from 'node:test';
import assert from 'node:assert/strict';
import { postTool, realFixture, savedEntries, writeSession } from './koa-program-fixture.ts';
import { appendFile, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { isRecord } from './text.ts';
import { visibleRows, waitNotice } from './testdata/row-assertions.ts';
import { A, finished, send, state } from './testdata/topic-program.ts';
import { createHash } from 'node:crypto';
import { programName } from './koa-sdk.ts';
import { gatedCommand, ofType, pollUntil, selfPane } from './koa-agent-fixture.ts';
import type { Reply } from './koa-fake-provider.ts';

test('terminal resume report is authenticated and explicit quit clears it', async t => {
  const token = 'restore-test-secret';
  const app = await realFixture(t, { replies: [], env: { OSC7577_TOKEN: token }, setup: async ({ cwd, sessions }) => ['--session', await writeSession(cwd, sessions, 1, 'saved')] });
  await pollUntil(() => app.stdout().includes(']7577;'), 5000, 'resume report');
  const report = app.stdout().match(/\x1b\]7577;([^\x1b]+)\x1b\\/);
  assert.ok(report);
  const [payload, mac] = report[1].split(':mac=');
  assert.equal(mac, createHash('sha256').update(payload + ':' + token).digest('hex'));
  assert.match(payload, new RegExp(`^pid=${app.pid}:time=\\d+:argv=`));
  const argv = payload.split(':argv=')[1].split(':cwd=')[0].split(',').map(value => Buffer.from(value, 'base64').toString());
  assert.equal(argv[0], programName);
  assert.ok(argv.some(arg => arg.startsWith('--session=')));
  assert.equal(argv.includes('--session'), false);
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
  await pollUntil(async () => await readFile(job, 'utf8').catch(() => '') === 'absent\n', 10000, 'job environment');
  assert.equal(await readFile(bash, 'utf8'), 'absent\n');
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
    { when: 'kid work', tools: [{ name: 'bash', args: { command: `echo run >> ran; ${gatedCommand('release-kid')}; echo KIWI` } }] }, { when: 'kid work', text: 'kid result' },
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
  assert.equal(await readFile(join(app.cwd, 'ran'), 'utf8'), 'run\n');
});

for (const move of ['reload', 'restart']) test(`a start by /${move} is not a crash: plugins get the reason reload and the model gets no text about a stop`, async t => {
  const app = await realFixture(t, {
    extensions: { 'reason.ts': `import { appendFileSync } from 'node:fs'; export default pi => pi.on('session_start', (event, ctx) => { if (ctx.sessionManager.getSessionFile()?.includes('/sessions/')) appendFileSync(ctx.cwd + '/reasons', event.reason + '\\n'); });` },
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
  assert.ok(!JSON.stringify(await savedEntries(sessionFile)).includes('koa stopped and started again'));
  assert.deepEqual((await readFile(join(app.cwd, 'reasons'), 'utf8')).trim().split('\n'), ['startup', 'reload']);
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
