import { execFileSync } from 'node:child_process';
import { noticeText } from './steps.ts';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rename, writeFile, rm, cp, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { contentText } from './text.ts';
import { pollUntil, ofType } from "./koa-agent-fixture.ts";
import { manifest, share } from './koa-build-fixture.ts';
import { copiedBuild, feedUrl, fresh, postTool, realFixture, rowFeed, savedEntries, upload, uploadOpen, writeSession, nativeSource } from "./koa-program-fixture.ts";
import { programName } from './koa-sdk.ts';
import type { NoticeData } from './koa-records.ts';
import { allNotices, sessionWithTopic, visibleRows, waitNotice, waitRunStep } from './testdata/row-assertions.ts';
import { waitForTurns, type App } from './testdata/topic-program.ts';

const note = (text: string) => (row: NoticeData) => noticeText(row) === text;
const reload = (app: App) => app.call("prompt", { text: "/reload", mode: "prompt", attachments: [] });
const urls = (app: App) => app.urls().length;

const updatePage = async (dir: string) => {
  const prior = manifest(dir), build = randomUUID();
  const path = join(dir, 'index.html');
  await writeFile(path, (await readFile(path, 'utf8')).replace(prior.build, build).replace('<title>koa</title>', '<title>RELOADED-MARKER</title>'));
  await writeFile(join(dir, 'build.json'), JSON.stringify({ ...prior, build }));
};
const saved = sessionWithTopic;

const onPath = (dir: string) => ({ PATH: `${join(dir, '../../bin')}:${process.env.PATH}` });

for (const mode of ["saved", "job", "turn"] as const) test(`/reload serves a changed page from a new host with ${mode}`, async t => {
  const dir = await copiedBuild(t);
  const app = await realFixture(t, {
    replies: mode === "job" ? [{ tools: [{ name: "async_bash", args: { topic: 'Work', command: "sleep 30", name: "bg" } }, postTool("Work", "Started")] }, { text: "started" }] : mode === "turn" ? [{ gate: "finish", text: "done" }] : [],
    program: join(dir, "server.js"), setup: saved, env: onPath(dir),
  });
  if (mode === "job" || mode === "turn") {
    const cursor = app.count();
    await app.call("prompt", { text: "start", mode: "prompt", attachments: [] });
    await pollUntil(() => app.provider.requests.length >= (mode === "job" ? 2 : 1), 10000, "the model request");
    if (mode === "job") {
      await waitForTurns(app, cursor, false);
      await waitRunStep(app, step => step.body?.text === 'started');
    }
  }
  const before = manifest(dir).build;
  const files = mode === 'saved' ? await (async () => {
    const probe = await upload(app.base, new File(['x'], 'probe'));
    assert.equal(probe.status, 200);
    const draft = { text: '', selection: { anchor: 0, head: 0 } };
    const file = await probe.json(), store = dirname(dirname(file.path)), entries = await readdir(store);
    const unfinished = await uploadOpen(app.base, { name: 'unfinished', size: 2, type: '' });
    assert.deepEqual(await unfinished.reply.json(), { next: 0 });
    assert.equal((await readdir(store)).length, entries.length + 1);
    assert.equal((await app.call('draftsSave', { page: 'page', revision: 1, drafts: { new: { draft: { ...draft, attachments: [file.id] } } } })).status, 200);
    return { file, store, entries };
  })() : undefined;
  await updatePage(dir);
  const response = await reload(app);
  assert.deepEqual((await response.json()).action, { type: "none" });
  if (mode === "turn") app.provider.release("finish");
  const next = await app.next(manifest(dir).build);
  await pollUntil(app.ended, 5000, "the old document stream to end");
  assert.ok((await (await fetch(next.base)).text()).includes("RELOADED-MARKER"), "the served document has the page marker");
  const refused = await fetch(next.base + '@rpc/koa-api/models', { method: 'POST', headers: { 'X-App-Build': before, 'Content-Type': 'application/json' }, body: '[{}]' });
  assert.equal(refused.status, 409);
  assert.deepEqual(await refused.json(), { reload: true });
  assert.equal(await (await fetch(feedUrl(next.base, null, null, before))).text(), "event: reload\ndata:\n\n");
  await waitNotice(next, note("reloaded"));
  const session = (reader: Pick<App, 'records'>) => reader.records().findLast(ofType('state'))?.sessionId;
  assert.equal(session(next), session(app));
  if (mode === "job") await next.until(ofType('state', record => record.jobs.length === 1));
  if (mode === "turn") await waitRunStep(next, step => step.body?.text === 'done');
  if (files) {
    assert.deepEqual(await readdir(files.store), files.entries);
    assert.deepEqual((await (await next.call('drafts')).json()).drafts.new.attachments, [files.file]);
    assert.equal((await next.call('prompt', { text: 'with the file', mode: 'prompt', attachments: [files.file.id] })).status, 200);
  }
});

test('a refused /reload or /restart is an error notice and no row, with a topic and without one, and koa goes on', async t => {
  const dir = await copiedBuild(t);
  const app = await realFixture(t, { replies: [{ text: 'still here' }], program: join(dir, 'server.js'), setup: saved, env: onPath(dir) });
  const plugins = join(app.dirs.config, 'extensions'), broken = join(plugins, 'broken.ts'), launcher = join(dir, '../../bin', programName), build = join(dir, 'build.json');
  const page = await (await fetch(app.base)).text(), topic = app.records().findLast(ofType('state', record => 'topics' in record && record.topics.length > 0));
  assert.ok(topic && 'topics' in topic);
  await mkdir(plugins, { recursive: true });
  const away = (path: string) => ({ start: () => rename(path, `${path}-away`), end: () => rename(`${path}-away`, path) });
  const refusals = [
    { ...away(app.cwd), says: `: Stored session working directory does not exist: ${app.cwd}` },
    { start: () => writeFile(broken, "throw new Error('no such luck');\n"), end: () => rm(broken), says: /: the new koa cannot start\n.*broken\.ts: .*no such luck/ },
    { ...away(launcher), says: `: ${programName} was not found on PATH` },
    { ...away(build), says: /: ./ },
  ];
  for (const { start, end, says } of refusals) {
    await start();
    try {
      for (const command of ['/reload', '/restart']) for (const id of [topic.topics[0].id, undefined]) {
        const from = app.count(), { action, row } = await (await app.call('prompt', { text: command, mode: 'prompt', attachments: [], sendId: randomUUID(), ...(id && { topic: id }) })).json();
        assert.deepEqual([action, row], [{ type: 'none' }, false]);
        await errorNotice(app, from, text => typeof says === 'string' ? text.startsWith(command + says) : text.startsWith(command) && says.test(text));
      }
    } finally { await end(); }
  }
  assert.equal(await (await fetch(app.base)).text(), page);
  assert.equal((await app.call('prompt', { text: 'go on', mode: 'prompt', attachments: [] })).status, 200);
  await waitRunStep(app, step => step.body?.text === 'still here');
  assert.equal(urls(app), 1);
});

test("/reload starts the installed program, also when the settings name a memory, which gives one line of information", async t => {
  const dir = await copiedBuild(t);
  const app = await realFixture(t, { replies: [], program: join(dir, "server.js"), env: onPath(dir), settings: { packages: ['./memory'] }, async setup(paths) {
    await mkdir(join(paths.config, 'memory'));
    await writeFile(join(paths.config, 'memory/package.json'), JSON.stringify({ name: 'pi-observational-memory', version: '3.1.4', pi: { extensions: ['./index.ts'] } }));
    await writeFile(join(paths.config, 'memory/index.ts'), 'throw Error("koa loads it");\n');
    return saved(paths);
  } });
  const server = join(dir, 'server.js');
  await writeFile(server, `${await readFile(server, 'utf8')}\nprocess.stderr.write('installed later\\n');\n`);
  assert.equal((await reload(app)).status, 200);
  const next = await app.next();
  await waitNotice(next, note("reloaded"));
  await waitNotice(next, ({ content }) => content.type === 'text' && content.text.startsWith('The memory is a part of koa'));
  assert.deepEqual((await allNotices(next)).flatMap(({ level, content }) => content.type === 'text' && content.text !== 'reloaded' ? [[level, content.text]] : []), [[undefined, 'The memory is a part of koa, so koa does not load ./memory of your settings. To remove it: koa remove ./memory']]);
  assert.match(app.stderr(), /installed later/);
});

test('a prompt that is sent again with its id runs once, also in the next koa', async t => {
  const dir = await copiedBuild(t);
  const app = await realFixture(t, { replies: ['an answer', 'silent', 'a second answer', 'silent'].map(text => ({ text })), program: join(dir, 'server.js'), setup: saved, env: onPath(dir) });
  const prompt = { text: 'mulberry', mode: 'prompt', attachments: [], sendId: randomUUID() };
  assert.equal((await app.call('prompt', prompt)).status, 200);
  await waitRunStep(app, step => step.body?.text === 'an answer');
  await app.until(ofType('state', record => !record.turn && app.provider.requests.length === 2));
  assert.equal((await app.call('prompt', prompt)).status, 200);
  assert.equal((await reload(app)).status, 200);
  const next = await app.next();
  await next.until(ofType('state', record => record.life.type === 'ready'));
  assert.equal((await next.call('prompt', prompt)).status, 200);
  assert.equal(app.provider.requests.length, 2);
  assert.equal((await next.call('prompt', { ...prompt, sendId: randomUUID() })).status, 200);
  await pollUntil(() => app.provider.requests.length > 2, 5000, 'the request of a prompt with a new id');
  assert.equal(app.provider.requests[2].body.messages.filter(({ role, content }) => role === 'user' && JSON.stringify(content) === JSON.stringify([{ type: 'text', text: 'mulberry' }])).length, 2);
});

// It asks while the agent starts.
const PICKS = "import { extension } from 'koa:extension';\nexport default extension(koa => { void koa.ui.select('Pick', ['a', 'b']); return {}; });\n";
const WAITS = /^the reload waits for a dialog or an editor of /;
const errorNotice = (app: App, from: number, says: (text: string) => boolean) =>
  app.until(ofType('notices', record => record.notices.some(({ level, text }) => level === 'error' && says(text.text))), from);
const waiting = (app: App) => app.until(ofType('notices', record => record.notices.some(({ text }) => WAITS.test(text.text))));
test('a /reload in an empty session says that it waits for a dialog, and goes on after the answer', async t => {
  const dir = await copiedBuild(t);
  const app = await realFixture(t, { replies: [], program: join(dir, 'server.js'), env: onPath(dir), extensions: { 'ask.ts': PICKS } });
  const { dialogs: [dialog] } = await app.until(ofType('state', record => record.life.type === 'ready' && record.dialogs.length === 1));
  const response = await app.call('prompt', { topic: undefined, text: '/reload', mode: 'prompt', attachments: [] });
  assert.equal(response.status, 200);
  await waiting(app);
  assert.equal((await app.call('dialog', { id: dialog.id, type: 'value', value: 'a' })).status, 200);
  await (await app.next()).until(ofType('state', record => record.life.type === 'ready'));
});
for (const end of ['the answer', '/restart']) test(`a /reload that waits for a dialog and fails after ${end} says it in a line with its id`, async t => {
  const dir = await copiedBuild(t), sendId = randomUUID();
  const app = await realFixture(t, { replies: [], program: join(dir, 'server.js'), setup: saved, env: onPath(dir), extensions: { 'ask.ts': PICKS } });
  const { dialogs: [dialog] } = await app.until(ofType('state', record => record.life.type === 'ready' && record.dialogs.length === 1));
  assert.equal((await app.call('prompt', { text: '/reload', mode: 'prompt', attachments: [], sendId })).status, 200);
  await waiting(app);
  await rm(join(dir, '../../bin'), { recursive: true });

  const { status } = await (end === '/restart' ? app.call('prompt', { text: end, mode: 'prompt', attachments: [], sendId: randomUUID() }) : app.call('dialog', { id: dialog.id, type: 'value', value: 'a' }));
  assert.equal(status, 200);
  const listed = () => app.records().filter(ofType('notices')).flatMap(record => record.notices.map(({ level, text }) => [level, text.text.replace(/(?<=editor of ).*/s, '')]));
  await app.until(ofType('notices', record => record.notices.some(({ text }) => text.text === `/reload: ${programName} was not found on PATH`)));
  assert.deepEqual(listed().filter(([, text]) => /reload/.test(text ?? '')).slice(-2), [['warning', 'the reload waits for a dialog or an editor of '], ['error', `/reload: ${programName} was not found on PATH`]]);
  assert.equal(urls(app), 1);
});
for (const [second, effect] of [['/reload', 'cancels'], ['/restart', 'cuts'], ['the answer', 'continues']] as const) test(`${second} ${effect} a /reload that waits for a dialog`, async t => {
  const dir = await copiedBuild(t);
  const app = await realFixture(t, {
    replies: [{ text: 'still here' }], program: join(dir, 'server.js'), setup: saved, env: onPath(dir),
    extensions: { 'ask.ts': nativeSource("{ commands: [{ name: 'ask', description: 'ask', run: async (_args, ui) => { ui.notify('picked ' + await ui.select('Pick', ['a', 'b']), 'info'); } }] }") },
  });
  const send = async (text: string) => { assert.equal((await app.call('prompt', { text, mode: 'prompt', attachments: [] })).status, 200); };
  const text = (start: string) => waitNotice(app, row => row.content.type === 'text' && row.content.text.startsWith(start), AbortSignal.timeout(15000));
  await app.until(ofType('state', record => record.life.type === 'ready'));
  const asked = app.call('prompt', { topic: undefined, text: '/ask', mode: 'prompt', attachments: [] });
  const { dialogs: [dialog] } = await app.until(ofType('state', record => record.dialogs.length === 1));
  assert.ok(dialog);
  assert.equal((await reload(app)).status, 200);
  await waiting(app);
  const answer = async (value: object) => { assert.equal((await app.call('dialog', { id: dialog.id, ...value })).status, 200); };
  if (second === 'the answer') {
    assert.equal(urls(app), 1);
    await answer({ type: 'value', value: 'b' });
    await text('picked b');
    await waitNotice(await app.next(), note('reloaded'));
    return;
  }
  await send(second);
  if (second === '/restart') {
    await waitNotice(await app.next(), note('restarted'));
    await asked.catch(() => {});
    return;
  }
  await text('reload cancelled');
  assert.equal(urls(app), 1);
  await answer({ type: 'cancelled' });
  await asked;
  await send('go on');
  await waitRunStep(app, step => step.body?.text === 'still here');
});

test('a restart cuts a request and the next step sees one notice for the working root', async t => {
  const dir = await copiedBuild(t);
  const app = await realFixture(t, {
    replies: [{ gate: 'cut', text: 'old answer' }, { tools: [postTool('Work', 'new answer')] }, { text: '' }],
    program: join(dir, 'server.js'), setup: saved, env: onPath(dir),
  });
  assert.equal((await app.call('prompt', { text: 'work', mode: 'prompt', attachments: [] })).status, 200);
  await pollUntil(() => app.provider.requests.length === 1, 5000, 'the first request');
  assert.equal((await app.call('prompt', { text: '/restart', mode: 'prompt', attachments: [] })).status, 200);
  const next = await app.next();
  app.provider.release('cut');
  await waitNotice(next, note('restarted'));
  await pollUntil(() => app.provider.requests.length === 3, 5000, 'the step after the replayed request');
  const message = JSON.stringify(app.provider.requests[2].body.messages);
  assert.match(message, /new answer/);
  assert.equal(message.match(/koa restarted without waiting\./g)?.length, 1);
  assert.doesNotMatch(message, /old answer/);
});

test("/restart runs koa on PATH even while a job runs", async t => {
  const dir = await copiedBuild(t);
  const argsFile = join(dir, "args");
  const bin = await mkdtemp("/tmp/koa-path-");
  t.after(() => rm(bin, { recursive: true, force: true }));
  await writeFile(join(bin, programName), `#!/bin/sh\nprintf '%s\\n' "$@" > '${argsFile}'\nexec '${process.execPath}' '${join(share, 'server.js')}' "$@"\n`, { mode: 0o700 });
  const app = await realFixture(t, {
    replies: [{ tools: [{ name: "async_bash", args: { topic: 'Work', command: "sleep 30", name: "bg", service: true } }, postTool("Work", "Started")] }, { text: "started" }],
    program: join(dir, "server.js"), setup: saved, args: ['--name', 'restart-name', '--model', 'fake/fake-model'],
    models: [{ provider: 'fake', id: 'fake-model' }, { provider: 'fake', id: 'second' }], env: { PATH: `${bin}:${process.env.PATH}` },
  });
  const opened = async () => (await readFile(join(app.dir, 'urls'), 'utf8').catch(() => '')).trim().split('\n').filter(Boolean);
  await pollUntil(async () => (await opened()).includes(app.base), 5000, 'browser startup').catch(async error => {
    throw Error(`${error.message}; log=${JSON.stringify(await opened())}; stderr=${app.stderr()}`);
  });
  assert.deepEqual(await opened(), [app.base]);
  const cursor = app.count();
  await app.call("prompt", { text: "run a job", mode: "prompt", attachments: [] });
  await pollUntil(() => app.provider.requests.length === 2, 10000, "the tool result request");
  await waitForTurns(app, cursor, false);
  await waitRunStep(app, step => step.body?.text === 'started');
  for (const text of ['/name renamed', '/model fake/second']) assert.equal((await app.call('prompt', { text, mode: 'prompt', attachments: [] })).status, 200);
  await app.until(ofType('state', record => record.name === 'renamed' && record.model?.id === 'second'));
  assert.equal((await app.call('prompt', { text: '/restart', mode: 'prompt', attachments: [] })).status, 200);
  await pollUntil(() => urls(app) === 2, 10000, "the restart with a running job");
  const next = await app.next();
  const restarted = await next.until(ofType('state', record => record.life.type === 'ready' && record.jobs.length === 1));
  assert.deepEqual([restarted.name, restarted.model?.id], ['renamed', 'second']);
  const file = restarted.sessionFile;
  assert.ok(file);
  await pollUntil(async () => (await savedEntries(file)).some(entry => entry.type === 'custom_message' && entry.customType === 'koa.move'), 5000, 'the restart notice for the service');
  const reconnect = await fresh(next, t);
  await reconnect.until(ofType('state', record => record.life.type === 'ready' && record.sessionFile === file));
  assert.equal(app.provider.requests.length, 2);
  assert.deepEqual((await savedEntries(file)).flatMap(entry => entry.type === 'custom_message' && entry.customType === 'koa.move' ? [[contentText(entry.content), entry.display]] : []), [['koa restarted without waiting.', false]]);
  assert.equal(new Set(app.urls()).size, 1);
  assert.deepEqual(await opened(), app.urls().slice(0, 1));
  const argv = (await readFile(argsFile, 'utf8')).trim().split('\n');
  assert.ok(argv.includes('--ko-browser'));
  assert.equal(argv[argv.indexOf('--name') + 1], 'restart-name');
  assert.ok(argv.some(arg => arg.startsWith('--session=')));
  assert.equal(argv.includes('--session'), false);
});

// Not below /tmp: TypeScript reads each parent directory, and /tmp can have many entries.
async function checkout(t: TestContext) {
  const dir = await mkdtemp(join(import.meta.dirname, '../build/koa-source-reload-'));
  const hooks: (() => unknown)[] = [];
  t.after(async () => {
    for (const hook of hooks.reverse()) await hook();
    await rm(dir, { recursive: true, force: true });
  });
  const source = join(dir, 'koa'), web = join(import.meta.dirname, '../webview');
  await mkdir(source);
  const modules = (await readdir(import.meta.dirname, { withFileTypes: true }))
    .filter(entry => entry.isFile() && /\.ts$/.test(entry.name) && !/(?:\.test|-fixture)\.ts$/.test(entry.name));
  await Promise.all([...modules.map(entry => entry.name), 'package.json', 'tsconfig.json', 'koa-shell.sh', 'openapi.json', 'page', 'extension', 'skills']
    .map(name => cp(join(import.meta.dirname, name), join(source, name), { recursive: true })));
  await symlink(web, join(dir, 'webview'));
  await symlink(join(import.meta.dirname, 'node_modules'), join(source, 'node_modules'));
  const program = [join(web, 'app/cli.ts'), 'run', join(source, 'page/page.ts')];
  return { source, program, cache: join(dir, 'cache'), scope: { after(hook: () => unknown) { hooks.push(hook); } } };
}

const externals = () => execFileSync('make', ['-s', '--no-print-directory', 'run-flags'], { cwd: import.meta.dirname, encoding: 'utf8' }).trim().split(' ');

test('koapp runs a checkout with the memory of koa, and watch restarts it on the current session after a server edit', async t => {
  const { source, program, cache, scope } = await checkout(t);
  const app = await realFixture(scope, { replies: [{ text: 'watch response' }], settings: { koa: { memory: true, topics: { model: 'off' } } }, program: [...program, '--ko-watch', ...externals()], env: { XDG_CACHE_HOME: cache } });
  const { options } = await (await app.call('complete', { text: '/om:', pos: 4 })).json();
  assert.ok(options.some(({ label }: { label: string }) => label.includes('om:status')), JSON.stringify(options));
  const cursor = app.count();
  assert.equal((await app.call('prompt', { text: 'save this session', mode: 'prompt', attachments: [] })).status, 200);
  const active = await app.until(ofType('state', record => !!record.turn), cursor);
  const ready = await app.until(ofType('state', record => record.life.type === 'ready' && !record.turn), app.records().indexOf(active) + 1);
  assert.ok(ready.sessionId);
  await waitRunStep(app, step => step.body?.text === 'watch response');
  const main = join(source, 'koa-main.ts');
  await writeFile(main, `${await readFile(main, 'utf8')}\nprocess.stdout.write('watch edited\\n');\n`);
  await pollUntil(() => urls(app) === 2, 10000, 'the watch restart');
  const restarted = app.urls()[1];
  assert.ok(restarted);
  const signal = AbortSignal.timeout(5000);
  const html = await (await fetch(restarted, { signal })).text();
  const build = /const __APP_BUILD__ = "([a-f0-9]+)";/.exec(html)?.[1];
  assert.ok(build);
  const response = await fetch(feedUrl(restarted, null, null, build), { signal });
  assert.ok(response.body);
  const stream = rowFeed(Readable.from(response.body));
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
  const from = app.count(), response = await app.call("prompt", { text: "/restart", mode: "prompt", attachments: [] });
  assert.deepEqual((await response.json()).action, { type: 'none' });
  await errorNotice(app, from, text => text === `/restart: ${programName} was not found on PATH`);
  assert.equal(urls(app), 1);
  assert.equal((await fetch(app.base)).status, 200);
});

test('a failed /reload or /restart is an error notice and no row, with a topic and without one', async t => {
  const dir = await copiedBuild(t);
  const app = await realFixture(t, { replies: [], program: join(dir, 'server.js'), setup: saved, env: onPath(dir) });
  await rm(join(dir, '../../bin'), { recursive: true });
  for (const command of ['/reload', '/restart']) for (const body of [{}, { topic: undefined }]) {
    const from = app.count(), response = await app.call('prompt', { ...body, text: command, mode: 'prompt', attachments: [] });
    assert.deepEqual((await response.json()).action, { type: 'none' });
    await errorNotice(app, from, text => text === `${command}: ${programName} was not found on PATH`);
  }
  assert.equal(urls(app), 1);
});

for (const command of ['/reload', '/restart']) test(`a prompt sent right after ${command} is answered once`, async t => {
  const dir = await copiedBuild(t);
  const app = await realFixture(t, { replies: Array.from({ length: 3 }, () => ({ text: 'an answer' })), program: join(dir, 'server.js'), setup: saved, env: onPath(dir) });
  const [moved, sent] = await Promise.all([command, 'straight after'].map(text => app.call('prompt', { text, mode: 'prompt', attachments: [] })));
  assert.deepEqual([moved.status, sent.status], [200, 200]);
  const next = await app.next();
  await waitRunStep(next, step => step.body?.text === 'an answer');
  await next.until(ofType('state', record => record.life.type === 'ready' && !record.turn));
  assert.equal(visibleRows(next.readRows()).filter(row => JSON.stringify(row).includes('straight after')).length, 1);
});

for (const command of ['/reload', '/restart']) test(`${command} stays in the directory of the session that the user resumed`, async t => {
  const dir = await copiedBuild(t), token = 'directory-secret';
  let other = '';
  const app = await realFixture(t, {
    replies: [], program: join(dir, 'server.js'), env: { ...onPath(dir), OSC7577_TOKEN: token },
    setup: async ({ dir, sessions }) => { other = join(dir, 'other'); await mkdir(other); await writeSession(other, sessions, 1, 'other'); },
  });
  const now = (reader: Pick<App, 'records'>) => reader.records().findLast(ofType('state'));
  const { path } = (await (await app.call('sessionsList', { scope: 'all' })).json()).rows.find((row: { name?: string }) => row.name === 'other');
  assert.equal((await app.call('sessionsSwitch', { path })).status, 200);
  await pollUntil(() => now(app)?.sessionFile === path && now(app)?.life.type === 'ready', 10000, 'the session of the other directory');
  await updatePage(dir);
  assert.equal((await app.call('prompt', { text: command, mode: 'prompt', attachments: [] })).status, 200);
  const next = await app.next(manifest(dir).build);
  await pollUntil(() => now(next)?.life.type === 'ready', 10000, 'the new koa');
  assert.deepEqual([now(next)?.sessionFile, now(next)?.cwd], [path, other]);
  await pollUntil(() => app.stdout().split(':cwd=').at(-1)?.startsWith(Buffer.from(other).toString('base64')) === true, 5000, 'the restore command of the other directory');
});

for (const command of ['/reload', '/restart']) test(`${command} works after the directory of koa was deleted, and made again`, async t => {
  const dir = await copiedBuild(t);
  let other = '';
  const app = await realFixture(t, {
    replies: [], program: join(dir, 'server.js'), env: onPath(dir),
    setup: async ({ dir, sessions }) => { other = join(dir, 'other'); await mkdir(other); await writeSession(other, sessions, 1, 'other'); },
  });
  const now = (reader: Pick<App, 'records'>) => reader.records().findLast(ofType('state'));
  const moved = async (from: Pick<App, 'call'>) => {
    assert.equal((await from.call('prompt', { text: command, mode: 'prompt', attachments: [] })).status, 200);
    const next = await app.next();
    await pollUntil(() => now(next)?.life.type === 'ready', 10000, 'the new koa');
    return next;
  };
  await rm(app.cwd, { recursive: true });
  await mkdir(app.cwd);
  const again = await moved(app);
  assert.deepEqual([now(again)?.sessionId, now(again)?.cwd], [now(app)?.sessionId, app.cwd]);
  const { path } = (await (await again.call('sessionsList', { scope: 'all' })).json()).rows.find((row: { name?: string }) => row.name === 'other');
  assert.equal((await again.call('sessionsSwitch', { path })).status, 200);
  await pollUntil(() => now(again)?.sessionFile === path && now(again)?.life.type === 'ready', 10000, 'the session of the other directory');
  await rm(app.cwd, { recursive: true });
  const elsewhere = await moved(again);
  assert.deepEqual([now(elsewhere)?.sessionFile, now(elsewhere)?.cwd], [path, other]);
});

test('/reload checks the extensions of the directory of the session that the user resumed', async t => {
  const dir = await copiedBuild(t);
  let plugins = '';
  const app = await realFixture(t, {
    replies: [], program: join(dir, 'server.js'), env: onPath(dir),
    settings: { defaultProjectTrust: 'always' },
    setup: async ({ dir, sessions }) => {
      const other = join(dir, 'other');
      plugins = join(other, '.koa/extensions');
      await mkdir(plugins, { recursive: true });
      await writeSession(other, sessions, 1, 'other');
    },
  });
  const now = () => app.records().findLast(ofType('state'));
  const { path } = (await (await app.call('sessionsList', { scope: 'all' })).json()).rows.find((row: { name?: string }) => row.name === 'other');
  assert.equal((await app.call('sessionsSwitch', { path })).status, 200);
  await pollUntil(() => now()?.sessionFile === path && now()?.life.type === 'ready', 10000, 'the session of the other directory');
  await writeFile(join(plugins, 'broken.ts'), "throw new Error('no such luck');\n");
  assert.deepEqual((await (await reload(app)).json()).action, { type: 'none' });
  await app.until(ofType('notices', record => record.notices.some(({ text, level }) => level === 'error' && /^\/reload: the new koa cannot start\n.*broken\.ts: .*no such luck/.test(text.text))));
  assert.deepEqual([now()?.sessionFile, now()?.life.type, urls(app)], [path, 'ready', 1]);
});
