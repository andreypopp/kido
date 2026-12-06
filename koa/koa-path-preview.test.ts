import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, writeFile, rm, symlink, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { linkFakeKo } from './koa-program-fixture.ts';
import { textual, pathPreviews } from './koa-path-preview.ts';

test('symlink previews keep the clicked name and runtime previews stream exact bytes or fail', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'koa-preview-exec-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await linkFakeKo(dir);
  const bytes = Buffer.from([0, 255, 1, 128]), path = join(dir, 'target.bin'), link = join(dir, 'clicked.pdf'), log = join(dir, 'exec-log');
  await writeFile(path, bytes); await symlink(path, link);
  const runtimes = join(dir, 'runtimes.json');
  await writeFile(runtimes, JSON.stringify({ dev: { cwd: dir, env: {} } }));
  const script = `
    import { createServer } from 'node:http';
    import { pathPreviews } from ${JSON.stringify(new URL('./koa-path-preview.ts', import.meta.url).href)};
    import { openPathEditor } from ${JSON.stringify(new URL('./koa-editor.ts', import.meta.url).href)};
    const previews = pathPreviews(), owner = {};
    const result = await openPathEditor(process.argv[1], {type:'host',cwd:process.argv[2]}, process.argv[2], 'pane_1', ()=>true, (path,context,name)=>previews.add(path,context,'s',name,owner));
    const server = createServer((req,res)=>{void previews.serve(req.url.slice('/path-previews/'.length),'s',res,owner)});
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    try {
      const base = 'http://127.0.0.1:'+server.address().port;
      const host = await fetch(base+result.url);
      const url = previews.add(process.argv[3],{type:'runtime',name:'dev',cwd:process.argv[2]},'s','target.bin',owner);
      const runtime = await fetch(base+url);
      const missing = await fetch(base+previews.add(process.argv[3]+'-missing',{type:'runtime',name:'dev',cwd:process.argv[2]},'s','target.bin-missing',owner));
      console.log(JSON.stringify({host:Buffer.from(await host.arrayBuffer()).toString('hex'),name:host.headers.get('content-disposition'),runtime:Buffer.from(await runtime.arrayBuffer()).toString('hex'),status:runtime.status,missing:missing.status}));
    } finally {server.closeAllConnections();server.close();}
  `;
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script, link, dir, path], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, KO_SOCKET: join(dir, 'socket'), KO_FAKE_RUNTIMES: runtimes, KO_FAKE_EXEC_LOG: log }, timeout: 10000 });
  const result = JSON.parse(stdout);
  assert.equal(result.host, bytes.toString('hex')); assert.match(result.name, /clicked.pdf/);
  assert.equal(result.runtime, bytes.toString('hex')); assert.equal(result.status, 200); assert.equal(result.missing, 404);
  const calls = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(calls[0].request.argv, ['sh', '-lc', 'cd -- "$1" && test -f "$2" && cat -- "$2"', 'sh', dir, path]);
});

test('textual heads accept empty, UTF-8 and a cut sequence but reject NUL and invalid UTF-8', () => {
  for (const head of [Buffer.alloc(0), Buffer.from('text 😀'), Buffer.from([0xe2, 0x82])]) assert.equal(textual(head), true);
  for (const head of [Buffer.from([0]), Buffer.from([0xff]), Buffer.from([0xe2, 0x20])]) assert.equal(textual(head), false);
});

test('preview tokens serve host bytes with safe headers and enforce scope and bounds', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'koa-preview-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'sample.pdf'), bytes = Buffer.from([0, 1, 2]);
  await writeFile(path, bytes);
  let now = 0;
  const owner = {}, other = {};
  const previews = pathPreviews(() => now), url = previews.add(path, { type: 'host', cwd: dir }, 'session', 'sample.pdf', owner);
  const server = createServer((request, response) => { const target = new URL(request.url ?? '/', 'http://koa'); void previews.serve(target.pathname.split('/').at(-1) ?? '', target.searchParams.get('session') ?? undefined, response, target.searchParams.has('other') ? other : owner); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections(); }));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  const result = await fetch(base + url + '?session=session');
  assert.equal(result.status, 200);
  assert.deepEqual(Buffer.from(await result.arrayBuffer()), bytes);
  assert.equal(result.headers.get('content-type'), 'application/pdf');
  assert.equal(result.headers.get('content-security-policy'), "sandbox; default-src 'none'");
  assert.equal(result.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.match(result.headers.get('content-disposition') ?? '', /filename\*=UTF-8''sample.pdf/);
  assert.equal((await fetch(base + url + '?session=other')).status, 403);
  assert.equal((await fetch(base + url + '?session=session&other=1')).status, 403);
  assert.equal((await fetch(base + '/path-previews/unknown?session=session')).status, 404);
  for (let i = 0; i < 8; i++) previews.add(path, { type: 'host', cwd: dir }, 'session', 'sample.pdf', owner);
  assert.equal((await fetch(base + url + '?session=session')).status, 404);
  const expiring = previews.add(path, { type: 'host', cwd: dir }, 'session', 'sample.pdf', owner);
  now = 60000;
  assert.equal((await fetch(base + expiring + '?session=session')).status, 404);
});
