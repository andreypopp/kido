import { test } from "node:test";
import { fakeBrowserPath } from '../webview/app/app-fixture.ts';
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ofType, pollUntil } from "./koa-agent-fixture.ts";
import { realFixture, realPi } from "./koa-program-fixture.ts";

import { share } from './koa-build-fixture.ts';

const koa = join(share, 'server.js');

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

test("resume requires a terminal when no file is named", async t => {
  const dir = await mkdtemp(join(tmpdir(), 'koa-no-terminal-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const child = spawn(process.execPath, [koa, "--ko-browser", "--resume", "--pi", realPi], { env: { PATH: fakeBrowserPath(dir, '') }, stdio: "pipe" });
  t.after(() => { if (child.exitCode === null) child.kill("SIGTERM"); });
  let stderr = ""; child.stderr.on("data", bytes => { stderr += bytes; });
  const [code] = await once(child, "close");
  assert.equal(code, 1);
  assert.match(stderr, /resume requires a terminal/);
});

test('the terminal picker keeps the terminal and settles before the view closes', { timeout: 12000 }, async t => {
  const dir = await mkdtemp('/tmp/koa-picker-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const hook = join(dir, 'hook.mjs'), picker = join(dir, 'picker.mjs'), events = join(dir, 'events');
  const upgrade = join(dir, 'support');
  const log = `const log = message => appendFileSync(${JSON.stringify(events)}, message + '\\n');`;
  await Promise.all([
    writeFile(events, ''),
    writeFile(hook, `import childProcess from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
${log}
Object.defineProperty(process.stdin, 'isTTY', { value: true });
Object.defineProperty(process.stdout, 'isTTY', { value: true });
const spawn = childProcess.spawn;
childProcess.spawn = (file, args, options) => {
  if (args[0] === '--mode') return spawn(process.execPath, [${JSON.stringify(picker)}], options);
  if (args[0] === 'webview' && args[1] !== 'serve') log(args[1]);
  return spawn(file, args, options);
};
const emit = EventEmitter.prototype.emit;
EventEmitter.prototype.emit = function(event, ...args) {
  const result = emit.call(this, event, ...args);
  if (event === 'supported' && args[0]) setImmediate(() => log('support handled'));
  return result;
};
syncBuiltinESMExports();\n`),
    writeFile(picker, `import { appendFileSync, writeSync } from 'node:fs';
${log}
process.on('SIGTERM', () => log('stopping picker'));
process.stdin.once('data', () => { log('picker done'); process.exit(0); });
writeSync(3, '{"type":"ready"}\\n');
log('picker ready');\n`),
    writeFile(join(dir, 'ko'), `#!${process.execPath}
const { appendFileSync, existsSync, watch } = require('node:fs');
${log}
if (process.argv[3] === 'serve') {
  console.log(JSON.stringify({ type: 'surface', surface: { type: 'terminal' } }));
  console.log(JSON.stringify({ type: 'supported', supported: false }));
  const watcher = watch(${JSON.stringify(dir)}, () => {
    if (!existsSync(${JSON.stringify(upgrade)})) return;
    watcher.close();
    console.log(JSON.stringify({ type: 'supported', supported: true }));
  });
  process.stdin.on('end', () => { log('view closed'); process.exit(0); });
  process.stdin.resume();
}\n`, { mode: 0o700 }),
  ]);
  const child = spawn(process.execPath, ['--import', hook, koa, '--resume', '--pi', realPi], { env: { HOME: dir, PATH: dir, KO_PANE: 'pane_1' }, stdio: 'pipe' });
  const close = once(child, 'close');
  t.after(async () => { child.stdin.destroy(); if (child.exitCode === null) child.kill('SIGKILL'); await close; });
  child.stdout.resume(); child.stderr.resume();
  const seen = () => readFile(events, 'utf8');
  const wait = (text: string) => pollUntil(async () => (await seen()).includes(text + '\n'), 3000, text);
  await wait('picker ready');
  await writeFile(upgrade, '');
  await wait('support handled');
  assert.doesNotMatch(await seen(), /^enter$/m);
  child.kill('SIGTERM');
  await wait('stopping picker');
  assert.doesNotMatch(await seen(), /^view closed$/m);
  child.stdin.write('done\n');
  assert.equal((await close)[0], 0);
  assert.match(await seen(), /picker done\nview closed/);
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
  const dir = await mkdtemp(join(tmpdir(), 'koa-start-gate-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pi = join(dir, 'pi'), hook = join(dir, 'hook.mjs');
  await symlink(realPi, pi);
  await writeFile(hook, `import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
const realpath = fs.realpath;
fs.realpath = async (path, ...args) => {
  if (path === ${JSON.stringify(pi)}) await new Promise(resolve => process.stdin.once('data', () => { process.stdin.pause(); resolve(); }));
  return realpath(path, ...args);
};
syncBuiltinESMExports();\n`);
  const app = await realFixture(t, { replies: [], start: false, pi, env: { NODE_OPTIONS: `--import=${hook}` } });
  assert.equal((await fetch(app.base)).status, 200);
  await app.until(ofType('state', record => record.life.type === 'starting'));
  assert.equal(app.records().some(ofType('state', record => record.life.type === 'ready')), false);
  app.writeStdin('load pi');
  await app.until(ofType('state', record => record.life.type === 'ready'));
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

