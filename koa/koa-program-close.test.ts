import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { once } from 'node:events';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { gatedCommand, pollUntil } from './koa-agent-fixture.ts';
import { share } from './koa-build-fixture.ts';
import { postTool, realFixture, type After } from './koa-program-fixture.ts';
import { sessionWithTopic } from './testdata/row-assertions.ts';
import { finished, A } from './testdata/topic-program.ts';
import { ko, koApi, options, startKo, userEnv } from './testdata/private-ko.ts';

// Makes a pane whose program is koa, and prints the address that koa opens.
const launcher = (dir: string, pane: object) => `
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
const env = Object.entries(process.env).filter(([name]) => !name.startsWith('KO_')).map(([name, value]) => name + '=' + value);
const argv = ['/bin/sh', '-c', 'cd "$0" && exec "$@"', process.cwd(), '/usr/bin/env', ...env, process.execPath, ${JSON.stringify(join(share, 'server.js'))}, ...process.argv.slice(2)];
const { stdout, stderr } = spawnSync(${JSON.stringify(ko)}, ['api', '/panes', '--input', '-'], { encoding: 'utf8', input: JSON.stringify({ cwd: process.cwd(), ...${JSON.stringify(pane)}, command: { type: 'argv', argv } }) });
process.stderr.write(stderr);
writeFileSync(${JSON.stringify(join(dir, 'pane.json'))}, stdout);
const timer = setInterval(() => {
  let urls = '';
  try { urls = readFileSync(process.env.OPEN_LOG, 'utf8'); } catch {}
  if (urls.includes('\\n')) { clearInterval(timer); process.stdout.write(urls); }
}, 20);
process.stdin.resume();
`;

async function withJob(t: After, runtime?: string, extensions?: Record<string, string>) {
  const cleanup: (() => unknown)[] = [];
  t.after(async () => { for (const step of cleanup.reverse()) await step(); });
  const dir = await realpath(await mkdtemp('/tmp/koa-close-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const program = join(dir, 'launch.mjs'), gate = join(dir, 'gate');
  await writeFile(program, launcher(dir, runtime ? { runtime } : {}));
  const stop = await startKo(dir, runtime ? { [runtime]: { command: {} } } : {});
  cleanup.push(() => stop());
  const app = await realFixture({ after: step => { cleanup.push(step); } }, { program, env: userEnv(dir), setup: sessionWithTopic, extensions, replies: [
    { tools: [{ name: 'async_bash', args: { topic: A, name: 'long', command: `echo $$ > pid; /usr/bin/tail -f /dev/null & echo $! > child; (${gatedCommand(gate)}); echo ended > ended` } }, postTool(A, 'Started')] }, { text: '' },
  ] });
  cleanup.push(() => writeFile(gate, ''));
  const written = (name: string) => readFile(join(app.cwd, name), 'utf8').catch(() => '');
  await finished(app, 'start the job');
  await pollUntil(async () => !!await written('child'), 10000, 'the job');
  const pids = await Promise.all(['pid', 'child'].map(async name => (await written(name)).trim()));
  return {
    app, written, dir, pane: String(JSON.parse(await readFile(join(dir, 'pane.json'), 'utf8')).pane),
    running: () => pids.filter(pid => /^[^Z]/.test(spawnSync('/bin/ps', ['-p', pid, '-o', 'stat='], { encoding: 'utf8' }).stdout.trim())).length,
  };
}

async function ends({ app, running, written }: Awaited<ReturnType<typeof withJob>>) {
  await pollUntil(app.ended, 10000, 'the end of koa');
  await pollUntil(() => !running(), 10000, 'the end of the job');
  assert.equal(await written('ended'), '');
}

for (const [name, runtime] of [['whose pane is closed', undefined], ['in a runtime whose pane is closed', 'dev']] as const) test(`the job of a koa ${name} ends`, options, async t => {
  const job = await withJob(t, runtime);
  assert.equal(job.running(), 2);
  koApi(job.dir, 'DELETE', `/panes/${job.pane}`);
  await ends(job);
});

const heldClose = `import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { extension } from 'koa:extension';
export default extension(koa => ({ close: async () => { writeFileSync(join(koa.cwd, 'held'), ''); await new Promise(() => {}); } }));`;

// ko kills a koa that is its own process 250 ms after the hangup, so these fail when koa waits before it stops its jobs.
for (const window of ['closes', 'has closed'] as const) test(`the job of a koa whose pane is closed while its /reload ${window} the tree ends`, options, async t => {
  const job = await withJob(t, undefined, window === 'closes' ? { 'held.ts': heldClose } : undefined), { app } = job;
  const port = Number(new URL(app.base).port);
  const open = createConnection(port, '127.0.0.1');
  t.after(() => open.destroy());
  open.on('error', () => {});
  await once(open, 'connect');
  if (window === 'has closed') open.write('GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n');
  else open.destroy();
  assert.equal((await app.call('prompt', { topic: A, text: '/reload', mode: 'prompt', attachments: [] })).status, 200);
  const refused = () => new Promise<boolean>(resolve => {
    const probe = createConnection(port, '127.0.0.1');
    probe.on('connect', () => { probe.destroy(); resolve(false); }).on('error', () => resolve(true));
  });
  await pollUntil(window === 'closes' ? () => existsSync(join(app.cwd, 'held')) : refused, 10000, 'the point of the reload');
  assert.equal(job.running(), 2);
  koApi(job.dir, 'DELETE', `/panes/${job.pane}`);
  await pollUntil(() => !job.running(), 10000, 'the end of the job');
  assert.equal(await job.written('ended'), '');
});

test('the job of a koa whose ko stops ends', options, async t => {
  const job = await withJob(t);
  assert.equal(job.running(), 2);
  // The server is a child of this process, so a synchronous call would not reap it.
  await promisify(execFile)(ko, ['kill-server', '--server', job.dir], { env: userEnv(job.dir) });
  await ends(job);
});
