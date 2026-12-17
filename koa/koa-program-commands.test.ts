import { test } from "node:test";
import assert from "node:assert/strict";
import { connect } from 'node:net';
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, realpath, writeFile, rm, cp, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { once } from "node:events";
import { ofType, pollUntil } from "./koa-agent-fixture.ts";
import { posted, realFixture, realPi, bytesUrl, rpc, upload, uploadOpen, writeSession } from "./koa-program-fixture.ts";
import { share } from './koa-build-fixture.ts';
import { userParts } from "./koa-fake-provider.ts";
test('startup failures release the view before exiting', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'koa-startup-failure-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await symlink(process.execPath, join(dir, 'node'));
  const child = spawn(process.execPath, [join(share, 'server.js'), '--browser', '--pi', realPi, '--metrics', '/does-not-exist/metrics'], { env: { ...process.env, PATH: dir }, stdio: 'pipe' });
  const close = once(child, 'close'); t.after(() => { if (child.exitCode === null) child.kill('SIGTERM'); });
  let stderr = ''; child.stderr.on('data', bytes => { stderr += bytes; });
  const [code] = await close; assert.equal(code, 1); assert.match(stderr, /ENOENT/);
});

test('a standalone installed bundle serves its own document', async t => {
  const dir = await mkdtemp('/tmp/koa-page-install-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  await cp(share, dir, { recursive: true });
  assert.equal((await readdir(dir)).includes('node_modules'), false);
  const marker = '<title>STANDALONE</title>', path = join(dir, 'index.html');
  await writeFile(path, (await readFile(path, 'utf8')).replace('<title>koa</title>', marker));
  const app = await realFixture(t, { replies: [], program: join(dir, 'server.js') });
  const original = await (await fetch(app.base)).text();
  assert.ok(original.includes(marker));
  await writeFile(path, original.replace(marker, '<title>REPLACEMENT</title>'));
  assert.equal(await (await fetch(app.base)).text(), original);
});

test('a listener startup failure cleans up its socket', async t => {
  const dir = await mkdtemp('/tmp/koa-listen-failure-'); t.after(() => rm(dir, { recursive: true, force: true }));
  const marker = join(dir, 'socket'), hook = join(dir, 'listen.mjs');
  await writeFile(hook, `import {Server} from 'node:net'; import {writeFileSync} from 'node:fs'; const listen=Server.prototype.listen; Server.prototype.listen=function(path,...args){if(typeof path==='string'){writeFileSync(${JSON.stringify(marker)},path);writeFileSync(path,'occupied')}return listen.call(this,path,...args)};`);
  const child = spawn(process.execPath, ['--import', hook, join(share, 'server.js'), '--browser', '--pi', realPi], { env: { ...process.env }, stdio: 'pipe' });
  t.after(() => { if (child.exitCode === null) child.kill('SIGTERM'); });
  let stderr = ''; child.stderr.on('data', bytes => { stderr += bytes; });
  const [code] = await once(child, 'close'); assert.equal(code, 1); assert.match(stderr, /EADDRINUSE/);
  await assert.rejects(readFile(await readFile(marker, 'utf8')), { code: 'ENOENT' });
});

test('starting without pi returns 127', async () => {
  const child = spawn(process.execPath, [join(share, 'server.js'), '--browser'], { env: { ...process.env, PATH: '' } });
  let stderr = ''; child.stderr.on('data', bytes => { stderr += bytes; });
  assert.equal((await once(child, 'close'))[0], 127);
  assert.equal(stderr, 'koa: pi is required on this host; none found on PATH\n');
});

test('the installed server maps an exception to its koa source', async t => {
  const dir = await mkdtemp('/tmp/koa-source-map-'); t.after(() => rm(dir, { recursive: true, force: true }));
  const hook = join(dir, 'throw.mjs'), metrics = join(dir, 'metrics');
  await writeFile(hook, `import fs from 'node:fs/promises'; import {syncBuiltinESMExports} from 'node:module'; const write=fs.writeFile; fs.writeFile=function(path,...args){if(path===${JSON.stringify(metrics)}){const error=Error('source-map probe');queueMicrotask(()=>{throw error})}return write(path,...args)};syncBuiltinESMExports();`);
  const child = spawn(process.execPath, ['--enable-source-maps', '--import', hook, join(share, 'server.js'), '--pi', realPi, '--browser', '--metrics', metrics]);
  t.after(() => { if (child.exitCode === null) child.kill('SIGTERM'); });
  let stderr = ''; child.stderr.on('data', bytes => { stderr += bytes; });
  assert.equal((await once(child, 'close'))[0], 1);
  assert.match(stderr, /source-map probe/);
  assert.match(stderr, /koa-main\.ts:\d+:\d+/);
});

test('the checkout build does not inherit server credentials or restart state', async t => {
  const dir = await mkdtemp('/tmp/koa-checkout-launch-'); t.after(() => rm(dir, { recursive: true, force: true }));
  const bin = join(dir, 'bin'), source = join(dir, 'koa'), share = join(dir, 'build/koa/share/koa');
  await Promise.all([bin, source, share].map(path => mkdir(path, { recursive: true })));
  const launcher = join(source, 'koa.ts'), received = join(dir, 'make-env');
  await cp(new URL('./koa.ts', import.meta.url), launcher);
  const values = { OSC7577_TOKEN: 'test-secret', KOA_CHECKOUT: 'previous-checkout', KOA_RELOAD: '3' };
  const env = "Object.fromEntries(['OSC7577_TOKEN','KOA_CHECKOUT','KOA_RELOAD'].map(key=>[key,process.env[key]]))";
  await writeFile(join(bin, 'make'), `#!${process.execPath}\nimport {writeFileSync} from "node:fs"; writeFileSync(${JSON.stringify(received)},JSON.stringify(${env}));\n`, { mode: 0o700 });
  await writeFile(join(share, 'server.js'), `console.log(JSON.stringify({env:${env},args:process.argv.slice(2)}));\n`);
  const child = spawn(process.execPath, [launcher, '--browser'], { env: { ...values, PATH: bin } });
  let stdout = ''; child.stdout.on('data', bytes => { stdout += bytes; });
  assert.equal((await once(child, 'close'))[0], 0);
  assert.deepEqual(JSON.parse(await readFile(received, 'utf8')), {});
  assert.deepEqual(JSON.parse(stdout), { env: { ...values, KOA_CHECKOUT: await realpath(launcher) }, args: ['--browser'] });
});

test('a terminal resume picker can skip when a session is explicit', async t => {
  const dir = await mkdtemp('/tmp/koa-resume-skip-'); t.after(() => rm(dir, { recursive: true, force: true }));
  const program = join(dir, 'terminal.mjs');
  await writeFile(program, `process.stdin.isTTY=true;process.stdout.isTTY=true;await import(${JSON.stringify(new URL('server.js', 'file://' + share).href)});`);
  const app = await realFixture(t, { program, replies: [], setup: async ({ cwd, sessions }) => ['--resume', '--session', await writeSession(cwd, sessions, 1, 'saved')] });
  assert.equal((await fetch(app.base)).status, 200);
});

test('a malformed request target does not stop koa', async t => {
  const app = await realFixture(t, { replies: [] });
  const url = new URL(app.base);
  const socket = connect(Number(url.port), url.hostname);
  t.after(() => socket.destroy());
  socket.setTimeout(3000, () => socket.destroy(Error('No response to malformed request')));
  socket.write(`GET http://[ HTTP/1.1\r\nHost: ${url.host}\r\nConnection: close\r\n\r\n`);
  const chunks: Buffer[] = [];
  socket.on('data', chunk => chunks.push(chunk));
  await once(socket, 'end');
  assert.match(Buffer.concat(chunks).toString(), /^HTTP\/1\.1 404 /);
  assert.equal((await fetch(app.base)).status, 200);
});

test('RPC uploads refuse oversized files and discard a cancelled reservation', async t => {
  const app = await realFixture(t, { replies: [] });
  await t.test('refuses the declared size before reading', async () => {
    const { reply, step } = await uploadOpen(app.base, { name: 'large', type: '', size: 64 * 1024 * 1024 + 1 });
    assert.equal(reply.status, 200);
    assert.deepEqual(await reply.json(), { done: true });
    const result = await step('result');
    assert.equal(result.status, 500);
    assert.deepEqual(await result.json(), { message: 'over 64 MB' });
  });
  await t.test('discards the file if the result is never claimed', async () => {
    const probe = await upload(app.base, new File(['x'], 'probe'));
    assert.equal(probe.status, 200);
    const { path } = await probe.json();
    const store = dirname(dirname(path)), before = await readdir(store);
    const { reply, step } = await uploadOpen(app.base, { name: 'cancelled', type: '', size: 1 });
    assert.equal(reply.status, 200);
    assert.deepEqual(await reply.json(), { next: 0 });
    assert.deepEqual(await (await step('0?last=1', new Blob(['x']))).json(), { done: true });
    assert.equal((await readdir(store)).length, before.length + 1);
    assert.equal((await step('abort')).status, 204);
    await pollUntil(async () => (await readdir(store)).length === before.length, 1000, 'cancelled reservation removed');
    assert.deepEqual(await readdir(store), before);
  });
});

test("attachments stream into prompts through RPC", async t => {
  const dir = await mkdtemp(join(tmpdir(), "koa-attachments-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWQAAAABJRU5ErkJggg==", "base64");
  const file = join(dir, "original.txt");
  await writeFile(file, "original");
  const app = await realFixture(t, { replies: [...posted("aaaaaaaa", "ok"), ...posted("aaaaaaaa", "ok")] });


  const link = join(dir, 'link'); await symlink(file, link);
  for (const path of [file, link]) {
    const reply = await rpc(app.base, 'koa-api/attach', { path });
    assert.equal(reply.status, 500);
    assert.deepEqual(await reply.json(), { message: 'Expected an upload' });
  }

  const created = await upload(app.base, new File([image], 'pixel.png', { type: 'text/html' }));
  assert.equal(created.status, 200);
  const uploaded = await created.json(), { id } = uploaded;
  assert.deepEqual(uploaded, { id, path: uploaded.path, name: "pixel.png", size: image.length, kind: "image", mimeType: "image/png", width: 1, height: 1 });
  const downloaded = await fetch(bytesUrl(app.base, 'attachment', { id }));
  assert.equal(downloaded.headers.get("content-type"), "image/png");
  assert.match(downloaded.headers.get("content-disposition") ?? "", /filename\*=UTF-8''pixel\.png/);
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), image);
  const copyResponse = await upload(app.base, new File(['copy'], 'copied.txt', { type: 'text/plain' }));
  assert.equal(copyResponse.status, 200);
  const copy = await copyResponse.json();
  const compare = app.count();
  assert.equal((await app.call("prompt", { topic: "aaaaaaaa", text: "Compare", mode: "prompt", attachments: [id, copy.id] })).status, 200);
  await pollUntil(() => app.provider.requests.length === 1, 5000, "first prompt");
  const content = (n: number) => userParts(app.provider.requests[n]);
  assert.deepEqual(content(0).filter(part => part.type === "image_url").map(part => part.image_url?.url), [`data:image/png;base64,${image.toString("base64")}`]);
  const lines = (content(0).find(part => part.type === "text")?.text ?? "").split("\n");
  assert.equal(lines[0], "Compare");
  assert.equal(await readFile(lines.at(-1) ?? "", "utf8"), "copy");
  const started = await app.until(ofType('state', record => !!record.turn), compare);
  await app.until(ofType('state', record => !record.turn), app.records().indexOf(started) + 1);
  assert.equal((await app.call("prompt", { topic: "aaaaaaaa", text: "", mode: "prompt", attachments: [id] })).status, 200);
  await pollUntil(() => app.provider.requests.length >= 3, 5000, "second prompt");
  assert.deepEqual(content(2).filter(part => part.type === "image_url"), content(0).filter(part => part.type === "image_url"));
  const extra = await (await upload(app.base, new File([], 'extra'))).json();
  assert.equal((await app.call('detach', { id: extra.id })).status, 200);
  assert.equal((await fetch(bytesUrl(app.base, 'attachment', { id: extra.id }))).status, 500);
  assert.equal(await readFile(file, 'utf8'), 'original');
  const html = '<svg xmlns="http://www.w3.org/2000/svg"><script>globalThis.pwned=true</script></svg>';
  const unsafe = await (await upload(app.base, new File([html], 'evil.svg', { type: 'image/svg+xml' }))).json();
  assert.equal(unsafe.kind, 'file');
  const download = await fetch(bytesUrl(app.base, 'attachment', { id: unsafe.id }));
  assert.equal(download.headers.get('content-type'), 'application/octet-stream');
  assert.equal(download.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(download.headers.get('content-security-policy'), "sandbox; default-src 'none'");
  assert.equal((await app.call('quit')).status, 200); await app.close;
  await assert.rejects(readFile(lines.at(-1) ?? ""), { code: 'ENOENT' });
});
