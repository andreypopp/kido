import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, realpath, writeFile, rm, cp, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pollUntil, ofType, sse } from "./koa-agent-fixture.ts";
import { manifest, share } from './koa-build-fixture.ts';
import { eventsUrl, postTool, realFixture, upload, uploadOpen, writeSession } from "./koa-program-fixture.ts";

type App = Awaited<ReturnType<typeof realFixture>>;
const note = (text: string) => ofType("item", record => record.item.kind === "notify" && record.item.text.text === text);
const reload = (app: App) => app.call("prompt", { text: "/reload", mode: "prompt", attachments: [] });
const urls = (app: App) => app.urls().length;

async function install(t: TestContext) {
  const dir = await mkdtemp("/tmp/koa-reload-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  await cp(share, dir, { recursive: true });
  return dir;
}
const updatePage = async (dir: string) => {
  const prior = manifest(dir), build = randomUUID();
  const path = join(dir, 'index.html');
  await writeFile(path, (await readFile(path, 'utf8')).replace(prior.build, build).replace('<title>koa</title>', '<title>RELOADED-MARKER</title>'));
  await writeFile(join(dir, 'build.json'), JSON.stringify({ ...prior, build }));
};
const saved = async ({ cwd, sessions }: { cwd: string; sessions: string }) => ["--session", await writeSession(cwd, sessions, 1, "saved")];

async function pageStream(t: TestContext, app: App, build: string) {
  const controller = new AbortController();
  t.after(() => controller.abort());
  const response = await fetch(eventsUrl(app.base, null, null, build), { signal: controller.signal });
  assert.ok(response.body);
  return sse(Readable.from(response.body));
}

for (const mode of ["saved", "job", "turn"] as const) test(`a page change swaps the document with ${mode}`, async t => {
  const dir = await install(t);
  const app = await realFixture(t, {
    replies: mode === "job" ? [{ tools: [{ name: "async_bash", args: { topic: 'Work', command: "sleep 30", name: "bg" } }, postTool("Work", "Started")] }, { text: "started" }] : mode === "turn" ? [{ gate: "finish", text: "done" }] : [],
    program: join(dir, "server.js"), setup: saved,
  });
  if (mode === "job" || mode === "turn") {
    await app.call("prompt", { text: "start", mode: "prompt", attachments: [] });
    await pollUntil(() => app.provider.requests.length >= (mode === "job" ? 2 : 1), 10000, "the model request");
    if (mode === "job") {
      await app.until(ofType("item", record => record.item.kind === "assistant" && JSON.stringify(record.item.blocks).includes("started")));
      await pollUntil(() => app.records().filter(ofType("state")).at(-1)?.turn === undefined, 5000, "the turn to end");
    }
  }
  const before = manifest(dir).build;
  const stream = await pageStream(t, app, before);
  const oldUpload = mode === 'saved' ? await (async () => {
    const probe = await upload(app.base, new File(['x'], 'probe'));
    assert.equal(probe.status, 200);
    const store = dirname(dirname((await probe.json()).path)), entries = await readdir(store);
    const uploadCall = await uploadOpen(app.base, { name: 'unfinished', size: 2, type: '' });
    assert.deepEqual(await uploadCall.reply.json(), { next: 0 });
    assert.equal((await readdir(store)).length, entries.length + 1);
    return { store, entries, uploadCall };
  })() : undefined;
  await stream.until(ofType("state"));
  await updatePage(dir);
  const response = await reload(app);
  const result = await response.json();
  assert.deepEqual(result.action, { type: "none" });
  assert.equal(result.row, mode === 'turn');
  const after = await (await fetch(app.base)).text();
  assert.ok(after.includes("RELOADED-MARKER"), "the served document has the page marker");
  await stream.until(ofType("reload"));
  await pollUntil(() => stream.state.ended, 5000, "the old document stream to end");
  const refused = await fetch(app.base + '@rpc/koa-api/models', { method: 'POST', headers: { 'X-App-Build': before, 'Content-Type': 'application/json' }, body: '[{}]' });
  assert.equal(refused.status, 409);
  assert.deepEqual(await refused.json(), { reload: true });
  const staleStream = await fetch(eventsUrl(app.base, null, null, before));
  assert.equal(await staleStream.text(), "event: reload\ndata:\n\n");
  if (oldUpload) {
    const chunk = await oldUpload.uploadCall.step('0?last=1', new Blob(['xy']));
    assert.equal(chunk.status, 409);
    assert.deepEqual(await chunk.json(), { reload: true });
    await pollUntil(async () => (await readdir(oldUpload.store)).length === oldUpload.entries.length, 1000, 'old upload reservation to be removed');
    assert.deepEqual(await readdir(oldUpload.store), oldUpload.entries);
  }
  const newStream = await pageStream(t, app, manifest(dir).build);
  const message = mode === "turn" ? "new page · agents not reloaded: a turn, a command, a queue, a dialog or an editor is open" : "reloaded · new page";
  const reset = await newStream.until(ofType('reset'));
  assert.ok(reset.items.some(item => item.kind === 'notify' && item.text.text === message));
  assert.equal(urls(app), 1);
  assert.equal(app.records().some(ofType("item", record => record.item.kind === "notify" && record.item.text.text.includes("a newer koa"))), false);
  if (mode === "turn") app.provider.release("finish");
});

test("an unreadable page keeps the old document", async t => {
  const dir = await install(t);
  const app = await realFixture(t, { replies: [], program: join(dir, "server.js"), setup: saved });
  const before = await (await fetch(app.base)).text();
  await rm(join(dir, "build.json"));
  assert.equal((await (await reload(app)).json()).row, true);
  assert.equal(await (await fetch(app.base)).text(), before);
  await app.until(ofType("item", record => record.item.kind === "notify" && record.item.level === "warning" && record.item.text.text.includes("page could not be read")));
});

test("/reload keeps the process and page when the program changed", async t => {
  const dir = await install(t);
  const app = await realFixture(t, { replies: [], program: join(dir, "server.js"), setup: saved });
  const before = await (await fetch(app.base)).text();
  const installed = manifest(dir);
  await writeFile(join(dir, 'build.json'), JSON.stringify({ ...installed, server: 'replacement' }));
  assert.deepEqual((await (await reload(app)).json()).action, { type: "none" });
  await app.until(note("reloaded · /restart needed to load the new koa"));
  assert.equal(urls(app), 1);
  assert.equal(await (await fetch(app.base)).text(), before);
});

test("/restart runs koa on PATH even while a job runs", async t => {
  const dir = await install(t);
  const argsFile = join(dir, "args");
  const bin = await mkdtemp("/tmp/koa-path-");
  t.after(() => rm(bin, { recursive: true, force: true }));
  await writeFile(join(bin, "koa"), `#!/bin/sh\nprintf '%s\\n' "$@" > '${argsFile}'\nexec '${process.execPath}' '${join(share, 'server.js')}' "$@"\n`, { mode: 0o700 });
  const app = await realFixture(t, {
    replies: [{ tools: [{ name: "async_bash", args: { topic: 'Work', command: "sleep 30", name: "bg" } }, postTool("Work", "Started")] }, { text: "started" }],
    program: join(dir, "server.js"), setup: saved, args: ['--name', 'restart-name'], env: { PATH: `${bin}:${process.env.PATH}` },
  });
  const opened = async () => (await readFile(join(app.dir, 'urls'), 'utf8').catch(() => '')).trim().split('\n').filter(Boolean);
  await pollUntil(async () => (await opened()).includes(app.base), 5000, 'browser startup').catch(async error => {
    throw Error(`${error.message}; log=${JSON.stringify(await opened())}; stderr=${app.stderr()}`);
  });
  assert.deepEqual(await opened(), [app.base]);
  await app.call("prompt", { text: "run a job", mode: "prompt", attachments: [] });
  await pollUntil(() => app.provider.requests.length === 2, 10000, "the tool result request");
  await app.until(ofType("item", record => record.item.kind === "assistant" && JSON.stringify(record.item.blocks).includes("started")));
  await pollUntil(() => app.records().filter(ofType("state")).at(-1)?.turn === undefined, 5000, "the turn to end");
  assert.equal((await app.call('prompt', { text: '/restart', mode: 'prompt', attachments: [] })).status, 200);
  await pollUntil(() => urls(app) === 2, 10000, "the restart with a running job");
  const addresses = app.urls();
  await pollUntil(async () => (await opened()).length >= 2, 5000, 'browser after restart').catch(async error => {
    throw Error(`${error.message}; log=${JSON.stringify(await opened())}; stderr=${app.stderr()}`);
  });
  assert.deepEqual(await opened(), addresses);
  const argv = (await readFile(argsFile, 'utf8')).trim().split('\n');
  assert.ok(argv.includes('--ko-browser'));
  assert.equal(argv[argv.indexOf('--name') + 1], 'restart-name');
  assert.ok(argv.some(arg => arg.startsWith('--session=')));
  assert.equal(argv.includes('--session'), false);
});

async function checkout(t: TestContext) {
  const dir = await realpath(await mkdtemp('/tmp/koa-source-reload-'));
  const hooks: (() => unknown)[] = [];
  t.after(async () => {
    for (const hook of hooks.reverse()) await hook();
    await rm(dir, { recursive: true, force: true });
  });
  const source = join(dir, 'koa'), web = join(import.meta.dirname, '../webview');
  await mkdir(source);
  const modules = (await readdir(import.meta.dirname, { withFileTypes: true }))
    .filter(entry => entry.isFile() && /\.ts$/.test(entry.name) && !/(?:\.test|-fixture)\.ts$/.test(entry.name));
  await Promise.all([...modules.map(entry => entry.name), 'package.json', 'tsconfig.json', 'koa-shell.sh', 'page', 'skills']
    .map(name => cp(join(import.meta.dirname, name), join(source, name), { recursive: true })));
  await symlink(web, join(dir, 'webview'));
  await symlink(join(import.meta.dirname, 'node_modules'), join(source, 'node_modules'));
  const program = [join(web, 'app/cli.ts'), 'run', join(source, 'page/page.ts'), '--ko-node-path', join(web, 'ui/node_modules')];
  return { source, program, cache: join(dir, 'cache'), scope: { after(hook: () => unknown) { hooks.push(hook); } } };
}

test('source /reload takes a published page, and /restart builds the next edit', async t => {
  const { source, program, cache, scope } = await checkout(t);
  const html = join(source, 'page/page.html');
  const original = await readFile(html, 'utf8');
  const app = await realFixture(scope, { replies: [], program, setup: saved, env: { XDG_CACHE_HOME: cache } });
  const document = async (url: string) => (await fetch(url, { signal: AbortSignal.timeout(2000) })).text();
  await writeFile(html, original.replace('<title>koa</title>', '<title>PUBLISHED</title>'));
  await promisify(execFile)(process.execPath, [...program, '--help'], { env: { ...process.env, XDG_CACHE_HOME: cache }, timeout: 8000 });
  assert.match(await document(app.base), /<title>koa<\/title>/);
  assert.equal((await reload(app)).status, 200);
  assert.match(await document(app.base), /<title>PUBLISHED<\/title>/);
  assert.equal(urls(app), 1);
  await writeFile(html, original.replace('<title>koa</title>', '<title>RESTARTED</title>'));
  assert.equal((await app.call('prompt', { text: '/restart', mode: 'prompt', attachments: [] })).status, 200);
  await pollUntil(() => urls(app) === 2, 10000, 'the source restart');
  const restarted = app.urls()[1];
  assert.ok(restarted);
  assert.match(await document(restarted), /<title>RESTARTED<\/title>/);
});

test('watch restarts koa on the current session after a server edit', async t => {
  const { source, program, cache, scope } = await checkout(t);
  const app = await realFixture(scope, { replies: [{ text: 'watch response' }], program: [...program, '--ko-watch'], env: { XDG_CACHE_HOME: cache } });
  assert.equal((await app.call('prompt', { text: 'save this session', mode: 'prompt', attachments: [] })).status, 200);
  const replied = await app.until(ofType('item', record => record.item.kind === 'assistant' && JSON.stringify(record.item.blocks).includes('watch response')));
  const ready = await app.until(ofType('state', record => record.life?.type === 'ready' && !record.turn), app.records().indexOf(replied) + 1);
  assert.ok(ready.sessionId);
  const main = join(source, 'koa-main.ts');
  await writeFile(main, `${await readFile(main, 'utf8')}\nprocess.stdout.write('watch edited\\n');\n`);
  await pollUntil(() => urls(app) === 2, 10000, 'the watch restart');
  const restarted = app.urls()[1];
  assert.ok(restarted);
  const signal = AbortSignal.timeout(5000);
  const html = await (await fetch(restarted, { signal })).text();
  const build = /const __APP_BUILD__ = "([a-f0-9]+)";/.exec(html)?.[1];
  assert.ok(build);
  const response = await fetch(eventsUrl(restarted, null, null, build), { signal });
  assert.ok(response.body);
  const stream = sse(Readable.from(response.body));
  const after = await stream.until(ofType('state', record => record.life?.type === 'ready'));
  assert.equal(after.sessionId, ready.sessionId);
  app.signal('SIGTERM');
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`watch process ${app.pid} did not exit`)), 5000);
  });
  assert.deepEqual(await Promise.race([app.close, deadline]).finally(() => clearTimeout(timer)), [0, null]);
  const slots = join(cache, 'koapp');
  const [key] = await readdir(slots);
  assert.ok(key);
  assert.deepEqual(await readdir(join(slots, key, 'watch')), []);
});

test("/restart without koa on PATH keeps serving", async t => {
  const bin = await mkdtemp("/tmp/koa-missing-");
  t.after(() => rm(bin, { recursive: true, force: true }));
  await symlink(process.execPath, join(bin, "node"));
  const app = await realFixture(t, { replies: [], setup: saved, env: { PATH: bin } });
  const response = await app.call("prompt", { text: "/restart", mode: "prompt", attachments: [] });
  assert.deepEqual((await response.json()).action, { type: "none" });
  await app.until(ofType("item", record => record.item.kind === "notify" && record.item.level === "error" && record.item.text.text === "/restart: koa was not found on PATH"));
  assert.equal(urls(app), 1);
  assert.equal((await fetch(app.base)).status, 200);
});
