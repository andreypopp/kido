import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { gatedCommand, pollUntil } from './koa-agent-fixture.ts';
import { share } from './koa-build-fixture.ts';
import { postTool, realFixture, type After } from './koa-program-fixture.ts';
import { sessionWithTopic } from './testdata/row-assertions.ts';
import { finished, A } from './testdata/topic-program.ts';
import { ko, koApi, options, startKo, userEnv } from './testdata/private-ko.ts';

// Makes a pane whose program is koa, and prints the address that koa opens.
const launcher = (dir: string) => `
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
const env = Object.entries(process.env).filter(([name]) => !name.startsWith('KO_')).map(([name, value]) => name + '=' + value);
const argv = ['/usr/bin/env', ...env, process.execPath, ${JSON.stringify(join(share, 'server.js'))}, ...process.argv.slice(2)];
const { stdout, stderr } = spawnSync(${JSON.stringify(ko)}, ['api', '/panes', '--input', '-'], { encoding: 'utf8', input: JSON.stringify({ cwd: process.cwd(), command: { type: 'argv', argv } }) });
process.stderr.write(stderr);
writeFileSync(${JSON.stringify(join(dir, 'pane.json'))}, stdout);
const timer = setInterval(() => {
  let urls = '';
  try { urls = readFileSync(process.env.OPEN_LOG, 'utf8'); } catch {}
  if (urls.includes('\\n')) { clearInterval(timer); process.stdout.write(urls); }
}, 20);
process.stdin.resume();
`;

async function withJob(t: After) {
  const cleanup: (() => unknown)[] = [];
  t.after(async () => { for (const step of cleanup.reverse()) await step(); });
  const dir = await realpath(await mkdtemp('/tmp/koa-close-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const program = join(dir, 'launch.mjs'), gate = join(dir, 'gate');
  await writeFile(program, launcher(dir));
  let stop = await startKo(dir);
  cleanup.push(() => stop());
  const app = await realFixture({ after: step => { cleanup.push(step); } }, { program, env: userEnv(dir), setup: sessionWithTopic, replies: [
    { tools: [{ name: 'async_bash', args: { topic: A, name: 'long', command: `echo $$ > pid; (${gatedCommand(gate)}); echo ended > ended` } }, postTool(A, 'Started')] }, { text: '' },
  ] });
  cleanup.push(() => writeFile(gate, ''));
  const written = (name: string) => readFile(join(app.cwd, name), 'utf8').catch(() => '');
  await finished(app, 'start the job');
  await pollUntil(async () => !!await written('pid'), 10000, 'the job');
  const pid = (await written('pid')).trim();
  return {
    app, gate, written, pane: String(JSON.parse(await readFile(join(dir, 'pane.json'), 'utf8')).pane), dir,
    works: () => /^[^Z]/.test(spawnSync('/bin/ps', ['-p', pid, '-o', 'stat='], { encoding: 'utf8' }).stdout.trim()),
    async restart() { await stop(); await pollUntil(app.ended, 10000, 'the end of koa'); stop = await startKo(dir); },
  };
}

test('the job of a koa whose pane is closed ends', options, async t => {
  const { app, dir, pane, works, written } = await withJob(t);
  assert.ok(works());
  koApi(dir, 'DELETE', `/panes/${pane}`);
  await pollUntil(app.ended, 10000, 'the end of koa');
  await pollUntil(() => !works(), 10000, 'the end of the job');
  assert.equal(await written('ended'), '');
});

test('the job of a koa whose ko restarts goes on', options, async t => {
  const { gate, restart, works, written } = await withJob(t);
  await restart();
  assert.ok(works());
  await writeFile(gate, '');
  await pollUntil(async () => !!await written('ended'), 10000, 'the end of the job by itself');
});
