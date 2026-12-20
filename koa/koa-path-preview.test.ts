import { test } from 'node:test';
import assert from 'node:assert/strict';

import { mkdtemp, writeFile, rm, symlink, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { linkFakeKo } from './koa-program-fixture.ts';
import { textual, pathPreviews } from './koa-path-preview.ts';

test('symlink previews keep the clicked name and runtime previews return exact bytes or fail', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'koa-preview-exec-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await linkFakeKo(dir);
  const bytes = Buffer.from([0, 255, 1, 128]), path = join(dir, 'target.bin'), link = join(dir, 'clicked.pdf'), log = join(dir, 'exec-log');
  await writeFile(path, bytes); await symlink(path, link);
  const runtimes = join(dir, 'runtimes.json');
  await writeFile(runtimes, JSON.stringify({ dev: { cwd: dir, env: {} } }));
  const script = `
    import { pathPreviews } from ${JSON.stringify(new URL('./koa-path-preview.ts', import.meta.url).href)};
    import { openPathEditor } from ${JSON.stringify(new URL('./koa-editor.ts', import.meta.url).href)};
    import { hostFacts } from ${JSON.stringify(new URL('./koa-agents.ts', import.meta.url).href)};
    const facts = hostFacts(process.env, process.argv[2]);
    const previews = pathPreviews(facts), owner = {};
    const result = await openPathEditor(process.argv[1], {type:'host',cwd:process.argv[2]}, process.argv[2], 'pane_1', facts, ()=>true, (path,context,name)=>previews.add(path,context,'s',name,owner));
    const host = await previews.file(result.token, 's', owner);
    const context = {type:'runtime',name:'dev',cwd:process.argv[2]};
    const token = previews.add(process.argv[3], context, 's', 'target.bin', owner);
    const runtime = await previews.file(token, 's', owner);
    const missing = await previews.file(previews.add(process.argv[3]+'-missing', context, 's', 'missing', owner), 's', owner).catch(error=>error.message);
    console.log(JSON.stringify({host:Buffer.from(await host.arrayBuffer()).toString('hex'),name:host.name,runtime:Buffer.from(await runtime.arrayBuffer()).toString('hex'),missing}));
  `;
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script, link, dir, path], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, KO_SOCKET: join(dir, 'socket'), KO_FAKE_RUNTIMES: runtimes, KO_FAKE_EXEC_LOG: log }, timeout: 10000 });
  const result = JSON.parse(stdout);
  assert.equal(result.host, bytes.toString('hex')); assert.equal(result.name, 'clicked.pdf');
  assert.equal(result.runtime, bytes.toString('hex')); assert.equal(result.missing, 'Preview is not available');
  const calls = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(calls[0].request.argv, ['sh', '-lc', 'cd -- "$1" && test -f "$2" && cat -- "$2"', 'sh', dir, path]);
});

test('textual heads accept empty, UTF-8 and a cut sequence but reject NUL and invalid UTF-8', () => {
  for (const head of [Buffer.alloc(0), Buffer.from('text 😀'), Buffer.from([0xe2, 0x82])]) assert.equal(textual(head), true);
  for (const head of [Buffer.from([0]), Buffer.from([0xff]), Buffer.from([0xe2, 0x20])]) assert.equal(textual(head), false);
});

test('preview tokens enforce session, owner, age and capacity', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'koa-preview-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'sample.pdf'), bytes = Buffer.from([0, 1, 2]);
  await writeFile(path, bytes);
  let now = 0;
  const owner = {}, previews = pathPreviews({ env: process.env, ko: null }, () => now);
  const add = () => previews.add(path, { type: 'host', cwd: dir }, 'session', 'sample.pdf', owner);
  const token = add(), result = await previews.file(token, 'session', owner);
  assert.deepEqual(Buffer.from(await result.arrayBuffer()), bytes);
  assert.equal(result.type, 'application/pdf');
  assert.equal(result.name, 'sample.pdf');
  await assert.rejects(previews.file(token, 'other', owner), /not available in this session/);
  await assert.rejects(previews.file(token, 'session', {}), /not available in this session/);
  await assert.rejects(previews.file('unknown', 'session', owner), /expired/);
  for (let i = 0; i < 8; i++) add();
  await assert.rejects(previews.file(token, 'session', owner), /expired/);
  const expiring = add();
  now = 60000;
  await assert.rejects(previews.file(expiring, 'session', owner), /expired/);
});