import { test } from 'node:test';
import assert from 'node:assert/strict';
import { realFixture, writeSession } from './koa-program-fixture.ts';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { ofType, pollUntil } from './koa-agent-fixture.ts';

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
  assert.equal(argv[0], 'koa');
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
  const replies: import('./koa-fake-provider.ts').Reply[] = [];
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
  const app = await realFixture(t, { page: true, replies: [], surfacePath: () => '/?session=/missing/session.jsonl', setup: async ({ cwd, sessions }) => { saved = await writeSession(cwd, sessions, 1, 'saved'); return ['--session', saved]; } });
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
    const savedId = JSON.parse((await readFile(saved, 'utf8')).split('\n')[0]).id;
    if (option === 'session') {
      assert.equal(started.sessionId, savedId);
      assert.equal(started.sessionFile, saved);
    } else {
      assert.notEqual(started.sessionId, savedId);
      assert.ok(started.sessionFile);
      assert.notEqual(started.sessionFile, saved);
      assert.match(await readFile(started.sessionFile, 'utf8'), /saved answer 0/);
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
  assert.equal(state?.sessionId, JSON.parse((await readFile(saved, 'utf8')).split('\n')[0]).id);
  assert.equal((await readdir(app.sessions)).filter(path => path.endsWith('.jsonl')).length, 2);
});
