import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ofType } from "./koa-agent-fixture.ts";
import { fakeBrowserPath } from '../webview/app/app-fixture.ts';
import { realFixture, writeSession } from "./koa-program-fixture.ts";
import { waitRunStep } from './testdata/row-assertions.ts';

import { share } from './koa-build-fixture.ts';

const koa = join(share, 'server.js');

test("--help prints usage without starting an agent or a webview", async () => {
  const child = spawn(process.execPath, [koa, "--help"], { env: { PATH: "" }, stdio: "pipe" });
  let stdout = "", stderr = "";
  child.stdout.on("data", bytes => { stdout += bytes; });
  child.stderr.on("data", bytes => { stderr += bytes; });
  const [code] = await once(child, "close");
  assert.equal(code, 0, stderr);
  assert.equal(stderr, "");
  assert.match(stdout, /Usage: \[options\]/);
  assert.match(stdout, /--extension, -e PATH/);
});

test('a usage error exits 124, before the page for a parser error', { timeout: 10000 }, async t => {
  const dir = await mkdtemp('/tmp/koa-usage-'), env = { HOME: dir, PATH: fakeBrowserPath(dir, '') };
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [args, error, parser] of [
    [['message'], /Extra positional argument: message/, true],
    [['-e'], /Option -e requires PATH/, true],
    [['-e', 'one', '--extension=two'], /Option --extension cannot repeat/, true],
    [['--extension='], /--extension requires a regular file/, false],
    [['-e', 'missing.ts'], /--extension: ENOENT/, false],
  ] as const) {
    const child = spawn(process.execPath, [koa, ...args], { cwd: dir, env, stdio: 'pipe' });
    t.after(() => { if (child.exitCode === null) child.kill('SIGTERM'); });
    let stdout = '', stderr = '';
    child.stdout.on('data', bytes => { stdout += bytes; });
    child.stderr.on('data', bytes => { stderr += bytes; });
    assert.equal((await once(child, 'close'))[0], 124, stderr);
    assert.match(stderr, error);
    if (parser) assert.equal(stdout, '');
  }
});

test('the page feed answers while the extensions load', { timeout: 6000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'koa-start-gate-')), gate = join(dir, 'open');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const app = await realFixture(t, { replies: [], start: false, extensions: { 'gate.ts': `import { existsSync, watch } from 'node:fs';
import { extension } from 'koa:extension';
await new Promise(resolve => {
  const watcher = watch(${JSON.stringify(dir)}, done);
  function done() { if (existsSync(${JSON.stringify(gate)})) { watcher.close(); resolve(); } }
  done();
});
export default extension(() => ({}));` } });
  assert.equal((await fetch(app.base)).status, 200);
  await app.until(ofType('state', record => record.life.type === 'starting'));
  assert.equal(app.records().some(ofType('state', record => record.life.type === 'ready')), false);
  await writeFile(gate, '');
  await app.until(ofType('state', record => record.life.type === 'ready'));
});

test('before koa is ready a read mark is refused as not ready, one of another session as stale, and a prompt that is sent again runs once', { timeout: 10000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'koa-seen-gate-')), gate = join(dir, 'open');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const app = await realFixture(t, { replies: [{ text: 'the answer' }, { text: 'silent' }], start: false, setup: async ({ cwd, sessions }) => ['--session', await writeSession(cwd, sessions, 1, 'seen')], extensions: { 'gate.ts': `import { existsSync, watch } from 'node:fs';
import { extension } from 'koa:extension';
await new Promise(resolve => {
  const watcher = watch(${JSON.stringify(dir)}, done);
  function done() { if (existsSync(${JSON.stringify(gate)})) { watcher.close(); resolve(); } }
  done();
});
export default extension(() => ({}));` } });
  const starting = await app.until(ofType('state', record => record.life.type === 'starting' && record.sessionId !== undefined));
  const seen = async (sessionId: string | undefined) => { const reply = await app.call('seen', { sessionId, topics: [{ topic: 'aaaaaaaa', at: 1 }] }); return { status: reply.status, body: await reply.json() }; };
  const early = await seen(starting.sessionId);
  assert.notEqual(early.status, 200);
  assert.deepEqual([early.body.message, early.body.data], ['koa is starting', undefined]);
  assert.deepEqual((await seen('another')).body.data, { kind: 'stale' });
  const sendId = randomUUID(), send = () => app.call('prompt', { sessionId: starting.sessionId, text: 'sent early', mode: 'prompt', attachments: [], sendId });
  const refused = await send();
  assert.notEqual(refused.status, 200);
  assert.equal((await refused.json()).message, 'koa is starting');
  await writeFile(gate, '');
  await app.until(ofType('state', record => record.life.type === 'ready'));
  assert.equal((await seen(starting.sessionId)).status, 200);
  assert.equal((await send()).status, 200);
  await app.until(ofType('state', record => record.life.type === 'ready' && !record.turn && app.provider.requests.length === 2));
  assert.equal((await send()).status, 200);
  assert.equal(app.provider.requests.length, 2);
});

test('resume publishes the picker before it loads an extension and starts only the chosen file', { timeout: 10000 }, async t => {
  const dir = await mkdtemp('/tmp/koa-resume-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const log = join(dir, 'session');
  let saved = '', vanished = '';
  const app = await realFixture(t, {
    args: ['--resume'], replies: [], start: false,
    setup: async ({ cwd, sessions }) => {
      saved = await writeSession(cwd, sessions, 1, 'saved');
      vanished = await writeSession(cwd, sessions, 1, 'vanished');
    },
    extensions: { 'probe.ts': `import { appendFileSync } from 'node:fs'; import { extension } from 'koa:extension'; appendFileSync(${JSON.stringify(log)}, 'loaded\\n'); export default extension(() => ({}));` },
  });
  assert.equal((await app.until(ofType('state'))).life.type, 'picking');
  const list = await app.call('sessionsList', { scope: 'current' });
  assert.equal(list.status, 200);
  assert.deepEqual(new Set((await list.json()).rows.map((row: { path: string }) => row.path)), new Set([saved, vanished]));
  const stale = await app.call('sessionsSwitch', { path: '', sessionId: 'stale' });
  assert.deepEqual((await stale.json()).data, { kind: 'stale' });
  await rm(vanished);
  const missing = await app.call('sessionsSwitch', { path: vanished });
  assert.equal(missing.ok, false);
  const refreshed = await app.call('sessionsList', { scope: 'current' });
  assert.equal(refreshed.status, 200);
  assert.deepEqual((await refreshed.json()).rows.map((row: { path: string }) => row.path), [saved]);
  assert.equal((await app.call('models')).ok, false);
  assert.equal((await app.call('prompt', { text: '/restart', mode: 'prompt', attachments: [] })).ok, false);
  assert.equal(app.records().filter(ofType('state')).some(record => record.sessionId !== undefined), false);
  await assert.rejects(readFile(log), { code: 'ENOENT' });
  assert.equal((await app.call('sessionsSwitch', { path: saved })).status, 200);
  assert.equal((await app.until(ofType('state', record => record.life.type === 'ready'))).sessionFile, saved);
  assert.equal(await readFile(log, 'utf8'), 'loaded\n');
});

test('cancelling startup resume starts a new session', async t => {
  let saved = '';
  const app = await realFixture(t, {
    args: ['--resume'], replies: [], start: false,
    setup: async ({ cwd, sessions }) => { saved = await writeSession(cwd, sessions, 1, 'saved'); },
  });
  assert.equal((await app.until(ofType('state'))).life.type, 'picking');
  const response = await app.call('sessionsNew');
  assert.equal(response.status, 200);
  const started = await app.until(ofType('state', record => record.life.type === 'ready'));
  assert.ok(started.sessionId);
  assert.notEqual(started.sessionFile, saved);
});

test('a missing session file leaves a failed page and Start again retries it', { timeout: 6000 }, async t => {
  let saved = '', named = '';
  const app = await realFixture(t, { replies: [], start: false, setup: async ({ cwd, sessions }) => {
    saved = await writeSession(cwd, sessions, 1, 'saved'); named = join(sessions, 'named.sqlite');
    return [`--session=${named}`];
  } });
  await app.until(ofType('state', record => record.life.type === 'failed'));
  await rename(saved, named);
  const cursor = app.count();
  assert.equal((await app.call('agentStart')).status, 200);
  assert.equal((await app.until(ofType('state', record => record.life.type === 'ready'), cursor)).sessionFile, named);
});

test('a call after a failed start gives the reason, and Start again and a prompt work while the temporary directory takes no writes', { timeout: 20000 }, async t => {
  const temporary = await mkdtemp('/tmp/koa-full-');
  let saved = '', named = '', places: string[] = [];
  t.after(async () => { for (const place of places) await chmod(place, 0o700); await rm(temporary, { recursive: true, force: true }); });
  const app = await realFixture(t, { replies: [{ tools: [{ name: 'bash', args: { command: 'echo KIWI' } }] }, { text: 'answered' }], start: false, env: { TMPDIR: temporary }, setup: async ({ cwd, sessions }) => {
    saved = await writeSession(cwd, sessions, 1, 'saved'); named = join(sessions, 'named.sqlite');
    return [`--session=${named}`];
  } });
  await app.until(ofType('state', record => record.life.type === 'failed'));
  assert.match(await (await app.call('models')).text(), /There is no session file/);
  await rename(saved, named);
  const [name] = (await readdir(temporary)).filter(name => name.startsWith('koa-')), dir = join(temporary, name);
  places = [temporary, dir, ...(await readdir(dir)).map(name => join(dir, name))];
  for (const place of places) await chmod(place, 0o500);
  await assert.rejects(writeFile(join(dir, 'probe'), ''), { code: 'EACCES' });
  const cursor = app.count();
  assert.equal((await app.call('agentStart')).status, 200);
  assert.equal((await app.until(ofType('state', record => record.life.type === 'ready'), cursor)).sessionFile, named);
  assert.equal((await app.call('prompt', { text: 'go on', mode: 'prompt', attachments: [] })).status, 200);
  await waitRunStep(app, step => step.body?.text === 'answered');
  assert.ok(app.provider.requests.some(({ body }) => body.messages.some(({ role, content }) => role === 'tool' && JSON.stringify(content).includes('KIWI'))), 'the tool runs');
});

for (const life of ['picking', 'starting', 'failed'] as const) test(`Control-D ends koa while it is ${life}`, { timeout: 10000 }, async t => {
  const token = 'control-d-test';
  const app = await realFixture(t, { replies: [], start: false, env: { OSC7577_TOKEN: token }, args: life === 'picking' ? ['--resume'] : [],
    ...(life === 'starting' ? { extensions: { 'gate.ts': 'await new Promise(() => {}); export default () => {};' } } : {}),
    ...(life === 'failed' ? { setup: async ({ sessions }: { sessions: string }) => [`--session=${join(sessions, 'missing.sqlite')}`] } : {}) });
  await app.until(ofType('state', record => record.life.type === life));
  assert.equal((await fetch(`${app.base}@rpc/@stop`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-App-Build': 'any' } })).status, 204);
  assert.equal((await app.close)[0], 0);
  assert.match(app.stdout(), /:clear=1:mac=/);
});

test("quit closes an extension once and exits 0", async t => {
  const dir = await mkdtemp(join(tmpdir(), "koa-quit-log-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const log = join(dir, "log");
  const app = await realFixture(t, { replies: [], extensions: { "shutdown.ts": `import { appendFileSync } from "node:fs"; import { extension } from 'koa:extension'; export default extension(() => ({ close: async () => { appendFileSync(${JSON.stringify(log)}, "closed\\n"); } }));\n` } });
  const quit = async () => {
    const response = await app.callUnacknowledged('quit');
    assert.equal(response.status, 200);
    const { token } = await response.json();
    assert.match(token, /^[0-9a-f-]{36}$/);
    return token;
  };
  const stale = await quit();
  const token = await quit();
  assert.notEqual(stale, token);
  for (const wrong of ['wrong', stale]) {
    assert.equal((await app.call('leave', { token: wrong })).status, 200);
    assert.equal((await app.call('models')).status, 200);
  }
  assert.equal((await app.call('leave', { token })).status, 200);
  assert.equal((await app.close)[0], 0);
  assert.equal(await readFile(log, 'utf8'), 'closed\n');
});

