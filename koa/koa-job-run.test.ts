import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, chmodSync, closeSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { test, type TestContext } from 'node:test';
import timers from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import type { Run, RunEnd } from './koa-contract.ts';
import { attachRun, runDir, runner, startRun } from './koa-job-run.ts';
import { isRecord } from './text.ts';

const env = { PATH: '/usr/bin:/bin' };
const source = JSON.stringify(fileURLToPath(new URL('./koa-job-run.ts', import.meta.url)));

// A run does not keep its process alive, so the test does.
function scratch(t: TestContext): string {
  const root = mkdtempSync('/tmp/koa-run-');
  const alive = setInterval(() => {}, 1000);
  t.after(async () => {
    for (const file of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
      if (basename(file) !== 'socket') continue;
      const run = await attachRun(join(root, dirname(file)));
      run?.stop(0);
      await run?.ended;
    }
    clearInterval(alive);
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

// `read _ < GATE` in a command waits until the test calls openGate().
function gateIn(root: string, name = 'gate'): string {
  const gate = join(root, name);
  execFileSync('mkfifo', [gate]);
  return gate;
}

// It stays open: on macOS a reader that still wakes up from its open() sleeps again when the last writer has gone.
async function openGate(t: TestContext, gate: string): Promise<void> {
  const file = await open(gate, 'w');
  t.after(() => file.close());
  await file.write('\n');
}

const sh = (dir: string, script: string) => ({ dir, argv: ['/bin/sh', '-c', script], cwd: '/', env });
const text = (run: Run) => readFileSync(run.log, 'utf8');

async function until(what: string, check: () => boolean): Promise<void> {
  for (const end = performance.now() + 5000; !check(); await timers.setTimeout(10)) assert.ok(performance.now() < end, `no ${what}`);
}

const logHas = (run: Run, part: string) => new Promise<void>(done => {
  const off = run.onLog(() => { if (text(run).includes(part)) { off(); done(); } });
});

// A host process of its own. It lives until the test kills it.
function host(t: TestContext, body: string, node = process.execPath): { child: ChildProcess; line(): Promise<unknown> } {
  const program = `import { startRun } from ${source}; setInterval(() => {}, 1000); const say = value => process.stdout.write(JSON.stringify(value) + '\\n'); ${body}`;
  const child = spawn(node, ['--input-type=module', '-e', program], { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => { child.kill('SIGKILL'); });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  return { child, line: async () => {
    const next = await lines.next();
    assert.ok(!next.done, 'the host ended');
    return JSON.parse(next.value);
  } };
}

test('output of both streams, cwd, env and each kind of end arrive', async t => {
  const root = scratch(t);
  const run = await startRun({ dir: join(root, 'd'.repeat(100), 'e'.repeat(100), 'run'), argv: ['/bin/sh', '-c', 'echo out; echo err >&2; pwd; echo "$MARK"; exit 3'], cwd: '/usr/bin', env: { ...env, MARK: 'a b' } });
  const calls: (number | 'ended')[] = [];
  run.onLog(bytes => { calls.push(bytes); });
  void run.ended.then(() => { calls.push('ended'); });
  assert.deepEqual(await run.ended, { type: 'exit', code: 3 });
  assert.equal(text(run), 'out\nerr\n/usr/bin\na b\n');
  assert.deepEqual(calls.slice(-2), [text(run).length, 'ended']);
  assert.deepEqual(await (await startRun(sh(join(root, 'signal'), 'kill -9 $$'))).ended, { type: 'signal', signal: 'SIGKILL' });
  assert.deepEqual(await (await startRun({ dir: join(root, 'failed'), argv: ['/no/such/program'], cwd: '/', env })).ended, { type: 'failed', message: 'spawn /no/such/program ENOENT' });
  assert.equal((await (await startRun({ dir: join(root, 'invalid'), argv: ['/bin/echo', 'a\0b'], cwd: '/', env })).ended).type, 'failed');
});

test('onLog reports a write between its first call and the registration of the watch', async t => {
  const root = scratch(t);
  const gate = gateIn(root);
  const run = await startRun(sh(join(root, 'run'), `read _ < ${gate}`));
  const sizes: number[] = [];
  run.onLog(bytes => {
    sizes.push(bytes);
    if (bytes === 0) appendFileSync(run.log, 'early\n');
  });
  await until('second call of the listener', () => sizes.length > 1);
  assert.deepEqual(sizes, [0, 6]);
  await openGate(t, gate);
  await run.ended;
});

test('an end without an exit file and a run without a log still arrive', async t => {
  const root = scratch(t);
  const gate = gateIn(root);
  const run = await startRun(sh(join(root, 'run'), `read _ < ${gate}; exit 5`));
  rmSync(run.log);
  run.onLog(() => assert.fail('there is no log'));
  chmodSync(run.dir, 0o500);
  await openGate(t, gate);
  const end = await run.ended;
  chmodSync(run.dir, 0o700);
  assert.deepEqual(end, { type: 'exit', code: 5 });
  assert.equal(existsSync(join(run.dir, 'exit')), false);
});

test('a host whose node was removed starts a command with the node of the PATH', async t => {
  const root = scratch(t);
  const node = join(root, 'keg/bin/node');
  mkdirSync(dirname(node), { recursive: true });
  copyFileSync(process.execPath, node, constants.COPYFILE_FICLONE);
  symlinkSync(join(dirname(process.execPath), '../lib'), join(root, 'keg/lib'));
  const plan = { ...sh(join(root, 'run'), 'exit 6'), env: { PATH: dirname(process.execPath) } };
  const upgraded = host(t, `process.stdin.once('data', async () => { say(await (await startRun(${JSON.stringify(plan)})).ended); }); say(process.execPath);`, node);
  assert.match(String(await upgraded.line()), /keg\/bin\/node$/);
  rmSync(node);
  upgraded.child.stdin?.write('go\n');
  assert.deepEqual(await upgraded.line(), { type: 'exit', code: 6 });
});

test('one dir is one run, also after its end, and remove() refuses a command that runs', async t => {
  const root = scratch(t);
  const gate = gateIn(root);
  const plan = sh(join(root, 'run'), `echo x >> ${root}/count; read _ < ${gate}; echo done`);
  assert.equal(await attachRun(plan.dir), undefined);
  mkdirSync(plan.dir);
  assert.equal(await attachRun(plan.dir), undefined);
  const [first, second] = await Promise.all([startRun(plan), startRun(plan)]);
  await assert.rejects(first.remove(), /not ended/);
  second.detach();
  await openGate(t, gate);
  assert.deepEqual(await first.ended, { type: 'exit', code: 0 });
  const later = await startRun(plan);
  assert.deepEqual(await later.ended, { type: 'exit', code: 0 });
  assert.equal(await new Promise(done => { later.onLog(done); }), 5);
  assert.equal(readFileSync(join(root, 'count'), 'utf8'), 'x\n');
  await later.remove();
  assert.equal(existsSync(plan.dir), false);
});

test('two hosts that start the same dirs at once run each command once', async t => {
  const root = scratch(t);
  const body = `const plan = (dir, script) => ({ dir: ${JSON.stringify(root)} + '/' + dir, argv: ['/bin/sh', '-c', script], cwd: '/', env: {} });
    await (await startRun(plan('warm' + process.pid, 'exit 0'))).ended;
    process.stdin.once('data', async () => {
      const runs = await Promise.all(Array.from({ length: 8 }, (_, i) => startRun(plan('session/' + i, 'echo x >> ${root}/count' + i + '; exit ' + i))));
      say(await Promise.all(runs.map(run => run.ended)));
    });
    say('ready');`;
  const hosts = [host(t, body), host(t, body)];
  for (const each of hosts) assert.equal(await each.line(), 'ready');
  for (const each of hosts) each.child.stdin?.write('go\n');
  for (const each of hosts) assert.deepEqual(await each.line(), Array.from({ length: 8 }, (_, code) => ({ type: 'exit', code })));
  for (let i = 0; i < 8; i++) assert.equal(readFileSync(join(root, `count${i}`), 'utf8'), 'x\n');
});

test('two sessions with one task id have two runs', async t => {
  const root = scratch(t);
  const [one, two] = [runDir(root, '0192f0c1-aaaa', 7), runDir(root, '0192f0c1-bbbb', 7)];
  const runs = await Promise.all([startRun(sh(one, 'echo one')), startRun(sh(two, 'echo two'))]);
  await Promise.all(runs.map(run => run.ended));
  assert.deepEqual(runs.map(text), ['one\n', 'two\n']);
  await runs[0].remove();
  assert.deepEqual([existsSync(one), existsSync(join(root, '0192f0c1-aaaa')), existsSync(two)], [false, true, true]);
  for (const bad of ['', '.', '..', 'a/b', 'a\0b']) {
    assert.throws(() => runDir(root, bad, 1), /not valid/);
    assert.throws(() => runDir(root, 'session', bad), /not valid/);
  }
});

test('a command outlives its killed host, and its supervisor ends after it', async t => {
  const root = scratch(t);
  const gate = gateIn(root);
  const plan = sh(join(root, 'run'), `echo x >> ${root}/count; echo one; read _ < ${gate}; echo two; exit 4`);
  const first = host(t, `await startRun(${JSON.stringify(plan)}); say('started');`);
  await first.line();
  const socket = readFileSync(join(plan.dir, 'socket'), 'utf8');
  const gone = new Promise(done => { first.child.once('exit', done); });
  first.child.kill('SIGKILL');
  await gone;
  const run = await attachRun(plan.dir);
  assert.ok(run);
  await logHas(run, 'one\n');
  const grown = logHas(run, 'two\n');
  await openGate(t, gate);
  await grown;
  assert.deepEqual(await run.ended, { type: 'exit', code: 4 });
  assert.equal(text(run), 'one\ntwo\n');
  assert.equal(readFileSync(join(root, 'count'), 'utf8'), 'x\n');
  await until('end of the supervisor', () => !existsSync(socket));
});

// The shell dies of SIGTERM. Its child ignores it, and writes `survived` if it still lives when the test opens the gate.
const stubborn = (gate: string) => `(trap '' TERM; echo ready; read _ < ${gate}; echo survived) & wait`;

async function assertDead(run: Run, gate: string): Promise<void> {
  await until('end of the group', () => {
    try { closeSync(openSync(gate, constants.O_WRONLY | constants.O_NONBLOCK)); return false; } catch (error) { return isRecord(error) && error.code === 'ENXIO'; }
  });
  assert.equal(text(run), 'ready\n');
}

test('a stop ends the whole group after the grace, also when its host is killed', async t => {
  const root = scratch(t);
  const gates = [gateIn(root, 'gate1'), gateIn(root, 'gate2')] as const;
  const run = await startRun(sh(join(root, 'run'), stubborn(gates[0])));
  await logHas(run, 'ready');
  const from = performance.now();
  run.stop(60_000);
  run.stop(200);
  assert.deepEqual(await run.ended, { type: 'signal', signal: 'SIGTERM' });
  assert.ok(performance.now() - from >= 190, 'the group had its grace');
  await assertDead(run, gates[0]);

  const plan = sh(join(root, 'orphan'), stubborn(gates[1]));
  const other = host(t, `const run = await startRun(${JSON.stringify(plan)}); run.onLog(bytes => { if (bytes) { run.stop(200); say('stopped'); } });`);
  await other.line();
  other.child.kill('SIGKILL');
  const orphan = await attachRun(plan.dir);
  assert.ok(orphan);
  assert.deepEqual(await orphan.ended, { type: 'signal', signal: 'SIGTERM' });
  await assertDead(orphan, gates[1]);

  const now = await startRun(sh(join(root, 'now'), `trap '' TERM; echo ready; cat ${gateIn(root)}`));
  await logHas(now, 'ready');
  now.stop(0);
  assert.deepEqual(await now.ended, { type: 'signal', signal: 'SIGKILL' });
});

test('a new host with its own supervisor stops the command of a killed host', async t => {
  const root = scratch(t);
  const [old, own] = [gateIn(root, 'old-gate'), gateIn(root, 'own-gate')];
  const plan = sh(join(root, 'old'), stubborn(old));
  const first = host(t, `await startRun(${JSON.stringify(plan)}); say('started');`);
  await first.line();
  first.child.kill('SIGKILL');
  const mine = await startRun(sh(join(root, 'own'), `read _ < ${own}; echo mine`));
  const run = await attachRun(plan.dir);
  assert.ok(run);
  await logHas(run, 'ready');
  const [socket, other] = [run, mine].map(each => readFileSync(join(each.dir, 'socket'), 'utf8'));
  assert.ok(socket && socket !== other);
  run.stop(100);
  assert.deepEqual(await run.ended, { type: 'signal', signal: 'SIGTERM' });
  await assertDead(run, old);
  await until('end of the old supervisor', () => !existsSync(socket));
  await openGate(t, own);
  assert.deepEqual(await mine.ended, { type: 'exit', code: 0 });
  assert.equal(text(mine), 'mine\n');
});

test('a background process of a command does not hold its end', async t => {
  const root = scratch(t);
  const gate = gateIn(root);
  const run = await startRun(sh(join(root, 'run'), `(read _ < ${gate}; echo late) & echo now`));
  assert.deepEqual(await run.ended, { type: 'exit', code: 0 });
  assert.equal(text(run), 'now\n');
  await openGate(t, gate);
  await until('output of the background process', () => text(run) === 'now\nlate\n');
});

test('the timeout and the bound of the log stop a command', async t => {
  const root = scratch(t);
  const gate = gateIn(root);
  const timed = await startRun({ ...sh(join(root, 'timed'), `exec cat ${gate}`), timeoutMs: 50 });
  assert.deepEqual(await timed.ended, { type: 'timeout' });
  const loud = await runner(1000)(sh(join(root, 'loud'), `head -c 2000 /dev/zero; exec cat ${gate}`));
  assert.deepEqual(await loud.ended, { type: 'failed', message: 'its log passed the limit, so the command was stopped' });
});

test('a dead supervisor makes its run lost, and the next start has a new one', async t => {
  const root = scratch(t);
  const start = runner(2 ** 31);
  const dead = await start(sh(join(root, 'dead'), 'kill -9 $PPID'));
  assert.deepEqual(await dead.ended, { type: 'lost' });
  assert.deepEqual(await (await attachRun(dead.dir))?.ended, { type: 'lost' });
  rmSync(readFileSync(join(dead.dir, 'socket'), 'utf8'));
  assert.deepEqual(await (await start(sh(join(root, 'next'), `echo x >> ${root}/count`))).ended, { type: 'exit', code: 0 });
  assert.equal(readFileSync(join(root, 'count'), 'utf8'), 'x\n');
});

test('a command in a runtime goes through ko', async t => {
  const root = scratch(t);
  const ko = process.env.KO_FAKE_KO;
  assert.ok(ko, 'KO_FAKE_KO is not set; run make -C koa test');
  writeFileSync(join(root, 'runtimes.json'), JSON.stringify({ dev: { state: { type: 'up' } } }));
  const gate = gateIn(root);
  const fake = { ...env, KO_FAKE_RUNTIMES: join(root, 'runtimes.json'), KO_FAKE_EXEC_LOG: join(root, 'exec.jsonl') };
  const start = (dir: string, script: string, name = 'dev') => startRun({ dir: join(root, dir), argv: ['/bin/sh', '-c', script], cwd: '/usr/bin', env: fake, runtime: { ko, name } });

  const script = `printf '\\342'; read _ < ${gate}; printf '\\202\\254'; pwd >&2; exit 5`;
  const cut = await start('cut', script);
  await new Promise<void>(done => { cut.onLog(bytes => { if (bytes === 1) done(); }); });
  await openGate(t, gate);
  assert.deepEqual(await cut.ended, { type: 'exit', code: 5 });
  const bytes = readFileSync(cut.log);
  assert.equal(bytes.toString('hex').replace(Buffer.from('/usr/bin\n').toString('hex'), ''), 'e282ac');
  assert.deepEqual(JSON.parse(readFileSync(fake.KO_FAKE_EXEC_LOG, 'utf8')), { runtime: 'dev', request: { type: 'exec', argv: ['/bin/sh', '-c', script], cwd: '/usr/bin', stdin: false } });

  assert.deepEqual(await (await start('signal', 'kill -9 $$')).ended, { type: 'signal', signal: 'SIGKILL' });
  assert.deepEqual(await (await start('error', 'exit 0', 'other')).ended, { type: 'failed', message: 'no runtime other in the fake' });
  const waiting = await start('stop', `echo ready; exec cat ${gate}`);
  await logHas(waiting, 'ready');
  waiting.stop(5000);
  assert.deepEqual(await waiting.ended, { type: 'signal', signal: 'SIGTERM' });
  await assert.rejects(start('bad', 'exit 0', '../x'), /runtime name/);

  const silent = join(root, 'silent');
  writeFileSync(silent, '#!/bin/sh\ncat >/dev/null\necho \'{"type":"stdout","data":"YQ=="}\'\ntest -z "$SAY" || echo "$SAY" >&2\n', { mode: 0o700 });
  const ends: [string, RunEnd][] = [['', { type: 'failed', message: 'the exec session ended without an exit' }], ['ko api: broken', { type: 'failed', message: 'ko api: broken' }]];
  for (const [say, end] of ends) {
    const run = await startRun({ dir: join(root, `silent${say.length}`), argv: ['x'], cwd: '/', env: { ...env, SAY: say }, runtime: { ko: silent, name: 'dev' } });
    assert.deepEqual(await run.ended, end);
    assert.equal(text(run), 'a');
  }
});

test('the bundle of esbuild runs a command, which does not keep its host alive', async t => {
  const root = scratch(t);
  const gate = gateIn(root);
  const outfile = join(root, 'server.mjs');
  const contents = `import { startRun } from ${source}; const run = await startRun(${JSON.stringify(sh(join(root, 'run'), `echo bundled; read _ < ${gate}`))}); run.onLog(() => {});`;
  await build({ stdin: { contents, resolveDir: root }, bundle: true, platform: 'node', format: 'esm', target: 'node24', outfile, logLevel: 'silent' });
  const child = spawn(process.execPath, [outfile], { stdio: ['ignore', 'inherit', 'inherit'] });
  t.after(() => { child.kill('SIGKILL'); });
  assert.equal(await new Promise(done => { child.once('exit', done); }), 0);
  const run = await attachRun(join(root, 'run'));
  assert.ok(run);
  await openGate(t, gate);
  assert.deepEqual(await run.ended, { type: 'exit', code: 0 });
  assert.equal(text(run), 'bundled\n');
});
