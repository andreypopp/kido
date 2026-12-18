import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ofType } from "./koa-agent-fixture.ts";
import { realFixture, realPi, writeSession } from "./koa-program-fixture.ts";

import { share } from './koa-build-fixture.ts';

const koa = join(share, 'server.js');

async function gatePi(t: { after(hook: () => unknown): void }, probe = '') {
  const dir = await mkdtemp(join(tmpdir(), 'koa-start-gate-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pi = join(dir, 'pi'), hook = join(dir, 'hook.mjs');
  await symlink(realPi, pi);
  await writeFile(hook, `import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
const realpath = fs.realpath;
fs.realpath = async (path, ...args) => {
  if (path === ${JSON.stringify(pi)}) {
    await new Promise(resolve => process.stdin.once('data', () => { process.stdin.pause(); resolve(); }));
    ${probe}
  }
  return realpath(path, ...args);
};
syncBuiltinESMExports();\n`);
  return { pi, env: { NODE_OPTIONS: `--import=${hook}` } };
}

test("--help prints usage without starting pi or a webview", async () => {
  const child = spawn(process.execPath, [koa, "--help", "--pi", "/does-not-exist"], { env: { PATH: "" }, stdio: "pipe" });
  let stdout = "", stderr = "";
  child.stdout.on("data", bytes => { stdout += bytes; });
  child.stderr.on("data", bytes => { stderr += bytes; });
  const [code] = await once(child, "close");
  assert.equal(code, 0, stderr);
  assert.equal(stderr, "");
  assert.match(stdout, /Usage: \[options\]/);
});

test('a usage error exits 124 without opening a page', { timeout: 5000 }, async t => {
  const child = spawn(process.execPath, [koa, 'message'], { env: { PATH: '' }, stdio: 'pipe' });
  t.after(() => { if (child.exitCode === null) child.kill('SIGTERM'); });
  let stdout = '', stderr = '';
  child.stdout.on('data', bytes => { stdout += bytes; });
  child.stderr.on('data', bytes => { stderr += bytes; });
  assert.equal((await once(child, 'close'))[0], 124, stderr);
  assert.match(stderr, /Extra positional argument: message/);
  assert.equal(stdout, '');
});

test('the page feed answers before pi loads', { timeout: 6000 }, async t => {
  const gate = await gatePi(t);
  const app = await realFixture(t, { replies: [], start: false, ...gate });
  assert.equal((await fetch(app.base)).status, 200);
  await app.until(ofType('state', record => record.life.type === 'starting'));
  assert.equal(app.records().some(ofType('state', record => record.life.type === 'ready')), false);
  app.writeStdin('load pi');
  await app.until(ofType('state', record => record.life.type === 'ready'));
});

test('resume publishes the picker before loading pi and starts only the chosen file', { timeout: 10000 }, async t => {
  const dir = await mkdtemp('/tmp/koa-resume-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const log = join(dir, 'session');
  const sdk = new URL('./node_modules/@earendil-works/pi-coding-agent/dist/index.js', import.meta.url).href;
  const gate = await gatePi(t, `
    const { appendFileSync } = await import('node:fs');
    const { SessionManager } = await import(${JSON.stringify(sdk)});
    for (const method of ['create', 'open']) {
      const original = SessionManager[method];
      SessionManager[method] = function(...args) {
        appendFileSync(${JSON.stringify(log)}, method + '\\n');
        return original.apply(this, args);
      };
    }`);
  let saved = '', vanished = '';
  const app = await realFixture(t, {
    args: ['--resume'], replies: [], start: false, ...gate,
    setup: async ({ cwd, sessions }) => {
      saved = await writeSession(cwd, sessions, 1, 'saved');
      vanished = await writeSession(cwd, sessions, 1, 'vanished');
    },
    extensions: { 'probe.ts': `import { appendFileSync } from 'node:fs'; appendFileSync(${JSON.stringify(log)}, 'loaded\\n'); export default () => {};` },
  });
  assert.equal((await app.until(ofType('state'))).life.type, 'picking');
  app.writeStdin('load pi');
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
  assert.equal(await readFile(log, 'utf8'), 'open\nloaded\n');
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

test('a missing pi leaves a failed page and Start again retries the load', { timeout: 6000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'koa-start-retry-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pi = join(dir, 'pi');
  const app = await realFixture(t, { replies: [], start: false, pi });
  const failed = await app.until(ofType('state', record => record.life.type === 'failed'));
  assert.equal(failed.life.type, 'failed');
  assert.match(app.stderr(), /cannot find pi/);
  await symlink(realPi, pi);
  assert.equal((await app.call('agentStart')).status, 200);
  await app.until(ofType('state', record => record.life.type === 'ready'));
});

test("quit emits the session shutdown once and exits 0", async t => {
  const dir = await mkdtemp(join(tmpdir(), "koa-quit-log-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const log = join(dir, "log");
  const app = await realFixture(t, { replies: [], extensions: { "shutdown.ts": `import { appendFileSync } from "node:fs"; export default function (pi) { pi.on("session_shutdown", (event) => { appendFileSync(${JSON.stringify(log)}, event.reason + "\\n"); }); }\n` } });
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
  assert.equal(await readFile(log, 'utf8'), 'quit\n');
});

test('quit stops at the receipt deadline when no leave arrives', { timeout: 5000 }, async t => {
  const app = await realFixture(t, { replies: [] });
  assert.equal((await app.call('leave', { token: 'no pending stop' })).status, 200);
  const quit = await app.callUnacknowledged('quit');
  assert.equal(quit.status, 200);
  assert.match((await quit.json()).token, /^[0-9a-f-]{36}$/);
  assert.equal((await app.call('models')).status, 200);
  assert.equal((await app.close)[0], 0);
});

