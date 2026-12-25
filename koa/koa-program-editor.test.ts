import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { hostFacts } from './koa-agents.ts';
import { openPathEditor } from './koa-editor.ts';
import { execFileSync } from 'node:child_process';
import { constants } from 'node:fs';
import { appendFile, mkdtemp, open, readFile, rm, stat, writeFile, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { selfPane, pollUntil, ofType, withEnv } from "./koa-agent-fixture.ts";
import { allNotices, sessionWithTopic, waitNotice } from './testdata/row-assertions.ts';
import { share } from './koa-build-fixture.ts';
import { postTool, realFixture, linkFakeKo } from "./koa-program-fixture.ts";
import { A } from './testdata/topic-program.ts';

const keepFailedPath = 's=$?; if [ "$s" -ne 0 ] && [ "$s" -le 128 ]; then printf \'{"close":"keep"}\' | "$k" api -X PATCH --input - "/panes/$KO_PANE" >/dev/null; fi; exit "$s"';

const f_notified = (app: Awaited<ReturnType<typeof realFixture>>, text: string) => waitNotice(app, row => row.content.type === 'text' && row.content.text === text);

async function editing(t: TestContext, env: NodeJS.ProcessEnv = {}, args: string[] = [], initialPanes = [selfPane()], replies: Parameters<typeof realFixture>[1]['replies'] = []) {
  const dir = await mkdtemp(join(tmpdir(), "koa-editor-test-"));
  const panes = join(dir, "panes.json"), feed = join(dir, "feed"), apiLog = join(dir, "api");
  const app = await realFixture(t, { replies, args, setup: async ({ cwd, sessions }) => {
    await linkFakeKo(dir);
    await writeFile(panes, JSON.stringify(initialPanes));
    await writeFile(feed, "");
    return sessionWithTopic({ cwd, sessions });
  }, env: { KO_PANE: "pane_1", KO_SOCKET: "", KO_PANE_TOKEN: "", KO_RUNTIME: "", KO_FAKE_PANES: panes, KO_FAKE_CLIENT_FEED: feed, KO_FAKE_CLIENT_LAYOUTS: join(dir, 'layouts'), KO_FAKE_API_LOG: apiLog, KO_FAKE_INSTANCE: "a".repeat(32), KO_FAKE_CLIENT_DROP: join(dir, "client-drop"), KO_FAKE_PUT_STALE: join(dir, "stale"), ...(env.KO_FAKE_PUT_GATE === "gate" ? { KO_FAKE_PUT_GATE: join(dir, "put-gate") } : {}), VISUAL: "", EDITOR: "myeditor --flag", PATH: `${dir}:${join(share, '../../bin')}:${process.env.PATH}`, ...env, ...(env.KO_FAKE_PUT_GATE === "gate" ? { KO_FAKE_PUT_GATE: join(dir, "put-gate") } : {}) } })
    .finally(() => t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 })));
  const api = async () => (await readFile(apiLog, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map(line => { const call: { method: string; path: string; body: string } = JSON.parse(line); return call; });
  const rows = async (): Promise<{ id: string; command?: string[]; parent?: string; runtime?: string; cwd?: string; close?: string; fixed_title?: string; close_confirm?: string; float?: { cols: number; rows: number; x: number; y: number; border: boolean } }[]> => JSON.parse(await readFile(panes, "utf8"));
  const float = async () => {
    const row = (await rows()).find(row => row.float);
    assert.ok(row?.command);
    return { ...row, command: row.command, file: row.command.at(-1) ?? "" };
  };
  const open = async (text: string, opener = 'test-opener') => { const response = await app.call("editorOpen", { text, opener }); return { status: response.status, body: await response.json() }; };
  const dead = (pane: string, cause: object) => appendFile(feed, JSON.stringify({ type: "dead", pane, dead: { at: 1, cause } }) + "\n");
  const closed = (pane: string) => pollUntil(async () => (await api()).some(call => call.method === "DELETE" && call.path === `/panes/${pane}`) && !(await rows()).some(row => row.id === pane), 5000, "the float is deleted");
  const layout = () => pollUntil(async () => (await api()).some(call => call.method === "PUT" && call.path === "/layout"), 5000, "a PUT /layout reaches ko");
  const notified = (text: string) => f_notified(app, text);
  const gone = (path: string) => pollUntil(() => stat(path).then(() => false, () => true), 5000, `${path} is removed`);
  return { dir, app, api, rows, float, open, dead, closed, gone, layout, notified, panes, gate: join(dir, "put-gate") };
}

test('an editor from a session float writes session floats and inherits cell pixels', async t => {
  const cell_px = { width: 9, height: 18 };
  const f = await editing(t, {}, [], [selfPane({ float: { x: 150, y: 70, cols: 100, rows: 40, z: 0, border: true, title: '', cell_px } }), selfPane({ id: 'pane_2' })]);
  const opened = await f.open('draft');
  assert.equal(opened.status, 200);
  assert.equal(opened.body.message, undefined);
  const call = (await f.api()).find(call => call.method === 'PUT' && call.path === '/layout');
  assert.ok(call);
  const { layout } = JSON.parse(call.body);
  const session = layout.sessions[0];
  assert.equal(session.floats.length, 2);
  assert.deepEqual(session.floats[0].cell_px, cell_px);
  assert.deepEqual(session.floats[1].cell_px, cell_px);
  assert.deepEqual({ ...session.floats[1], pane: undefined, cell_px: undefined }, { pane: undefined, cell_px: undefined, border: true, x: 160, y: 74, cols: 80, rows: 32 });
  assert.equal(session.windows.some((window: object) => Object.hasOwn(window, 'floats')), false);
});

test('each path click opens a new float beside the draft; missing paths warn and directories open', async t => {
  const f = await editing(t);
  const file = join(f.app.cwd, 'review.ts');
  await writeFile(file, 'review');
  const open = (text: string | { path: string }) => withEnv({ KO_PANE: 'pane_1', KO_SOCKET: '', KO_PANE_TOKEN: '', KO_RUNTIME: '', KO_FAKE_PANES: f.panes, PATH: `${f.dir}:${process.env.PATH}`, VISUAL: '', EDITOR: 'myeditor --flag' }, () => openPathEditor(text, { type: 'host', cwd: f.app.cwd }, f.app.dirs, 'pane_1', hostFacts(process.env, f.app.cwd), () => true, () => 'preview-token'));
  await writeFile(join(f.app.cwd, 'binary.pdf'), Buffer.from([0, 1, 2]));
  assert.deepEqual(await open('binary.pdf'), { type: 'preview', token: 'preview-token' });
  const browser = await f.app.call('editorPath', { type: 'text', text: 'review.ts' });
  assert.deepEqual(await browser.json(), { type: 'warning', text: 'review.ts: cannot open an editor here' });
  assert.equal((await f.rows()).filter(row => row.float).length, 0);
  await f.app.call('editorPath', { type: 'attachment', attachment: { seq: -1, index: 0 } }).then(response => assert.equal(response.status, 500));
  await f.open('draft stays');
  const draft = await f.float();
  const first = await open('review.ts:12:3'), second = await open('review.ts:12:3');
  assert.equal(first.type, 'opened'); assert.equal(second.type, 'opened');
  if (first.type !== 'opened' || second.type !== 'opened') return;
  assert.notEqual(first.pane, second.pane);
  for (const id of [first.pane, second.pane]) {
    const row = (await f.rows()).find(row => row.id === id);
    assert.deepEqual(row?.command, [join(f.dir, 'ko'), 'shell', '--', 'sh', '-c', 'k=$1; shift; "$@"; ' + keepFailedPath, 'sh', join(f.dir, 'ko'), 'myeditor', '--flag', file]);
    assert.equal(row?.fixed_title, 'review.ts:12:3');
    assert.equal(row?.parent, 'pane_1'); assert.equal(row?.close, 'exit'); assert.equal(row?.close_confirm, 'never');
  }
  assert.ok((await f.rows()).some(row => row.id === draft.id));
  assert.equal(await readFile(draft.file, 'utf8'), 'draft stays');
  assert.deepEqual(await open('missing.ts'), { type: 'warning', text: 'missing.ts: no such file' });
  assert.equal((await f.rows()).filter(row => row.float).length, 3);
  const directory = await open('./');
  assert.equal(directory.type, 'opened');
  if (directory.type !== 'opened') return;
  assert.equal((await f.rows()).find(row => row.id === directory.pane)?.command?.at(-1), f.app.cwd);
  const attachedFile = join(f.app.cwd, 'my notes:12.txt');
  await writeFile(attachedFile, 'attached');
  assert.deepEqual(await open(attachedFile), { type: 'warning', text: `${attachedFile}: cannot open the editor` });
  const attached = await open({ path: attachedFile });
  assert.equal(attached.type, 'opened');
  if (attached.type !== 'opened') return;
  assert.equal((await f.rows()).find(row => row.id === attached.pane)?.command?.at(-1), attachedFile);


});

test("an edit with exit 0 replaces the draft, does not send it and leaves nothing behind", async t => {
  const f = await editing(t);
  await writeFile(join(f.dir, "stale"), "");

  assert.equal((await f.app.call('editorOpen', { text: 'draft', opener: '' })).status, 500);
  const opened = await f.open("draft text");
  assert.equal(opened.status, 200);
  const pane = await f.float();
  assert.equal(opened.body.pane, pane.id);
  assert.deepEqual(await f.open("draft text"), { status: 200, body: opened.body });
  assert.deepEqual((await f.api()).filter(call => call.method === "PUT" && call.path !== "/panes/pane_1/vars/koa.name").map(call => call.path), ["/layout", "/layout"]);
  assert.equal((await f.rows()).filter(row => row.float).length, 1);
  const file = pane.file;
  assert.deepEqual(pane.command, [join(f.dir, "ko"), "shell", "--", "myeditor", "--flag", file]);
  assert.equal(pane.parent, "pane_1");
  assert.equal(pane.close, "on_exit");
  assert.equal(pane.fixed_title, "Draft for @koa");
  assert.equal(pane.close_confirm, "never");
  assert.deepEqual({ ...pane.float }, { x: 8, y: 2, cols: 64, rows: 19, z: 0, border: true, title: "", cell_px: null });
  assert.match(file, /koa-draft-pane_1\.md$/);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await stat(dirname(file))).mode & 0o777, 0o700);
  assert.equal(await readFile(file, "utf8"), "draft text");
  const editingState = await f.app.until(ofType("state", record => record.edit?.pane === pane.id));
  assert.deepEqual(editingState.edit, { pane: pane.id, editor: "myeditor" });
  await rm(file);
  execFileSync('mkfifo', ['-m', '600', file], { timeout: 5000 });
  await f.dead(pane.id, { type: "exited", code: 0 });
  let writer: FileHandle | undefined;
  await pollUntil(async () => {
    try { writer = await open(file, constants.O_WRONLY | constants.O_NONBLOCK); return true; }
    catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENXIO')) throw error; return false; }
  }, 5000, 'koa opens the draft for reading');
  assert.ok(writer);
  try {
    const reopened = await f.app.subscribe(editingState.view.id);
    await reopened.until(ofType('state'));
    assert.equal((await reopened.call('prompt', { text: '/name while-closing', mode: 'prompt', attachments: [] })).status, 200);
    const closing = await reopened.until(ofType('state', record => record.name === 'while-closing'));
    assert.equal(closing.editor, undefined);
    assert.deepEqual(closing.edit, editingState.edit);
    await writer.writeFile('edited text\n');
  } finally { await writer.close(); }
  const replaced = await f.app.until(ofType("state", record => record.editor?.text === "edited text"));
  assert.equal(replaced.edit, undefined);
  assert.equal(replaced.editor?.opener, 'test-opener');
  await f.closed(pane.id);
  await f.gone(dirname(file));
  assert.equal(f.app.provider.requests.length, 0);
});

test('a subagent owns the editor and retains the result for its opener', async t => {
  const f = await editing(t, {}, [], [selfPane()], [
    { when: 'spawn', tools: [{ name: 'spawn_agent', args: { topic: 'Work', name: 'kid', task: 'child work', model: 'fake/fake-model' } }] },
    { when: 'spawn', text: 'started' }, { when: 'child work', text: 'done' }, { when: 'notice from kid', text: 'noted' },
  ]);
  assert.equal((await f.app.call('prompt', { text: 'spawn', mode: 'prompt', attachments: [] })).status, 200);
  const rooted = await f.app.until(ofType('state', record => 'children' in record && !!record.children?.length));
  assert.ok('children' in rooted && rooted.children?.[0]);
  const id = rooted.children[0].view, child = await f.app.subscribe(id);
  await child.until(ofType('state', record => record.life.type === 'ready'));
  const draft = { text: 'draft', opener: 'child-opener' };
  const opened = await child.call('editorOpen', draft);
  assert.equal(opened.status, 200);
  const pane = await f.float();
  assert.deepEqual(await opened.json(), { pane: pane.id });
  assert.deepEqual(await (await child.call('editorOpen', draft)).json(), { pane: pane.id });
  assert.equal((await child.call('editorOpen', { ...draft, opener: 'other' })).status, 500);
  assert.equal((await f.app.call('editorOpen', draft)).status, 500);
  await writeFile(pane.file, 'edited');
  await f.dead(pane.id, { type: 'exited', code: 0 });
  const result = await child.until(ofType('state', record => !!record.editor));
  assert.equal(result.editor?.text, 'edited');
  assert.equal(result.editor?.opener, draft.opener);
  const reopened = await f.app.subscribe(id);
  assert.deepEqual((await reopened.until(ofType('state'))).editor, result.editor);
  const cursor = reopened.records().length;
  assert.equal((await reopened.call('editorAck', { id: result.editor?.id })).status, 200);
  await reopened.until(ofType('state', record => !record.editor), cursor);
  assert.ok(f.app.records().filter(ofType('state')).every(record => !record.edit && !record.editor));
});

test("a failed or unchanged edit keeps the draft", async t => {
  const f = await editing(t);
  await f.open("kept");
  let pane = await f.float(), file = pane.file;
  let cursor = f.app.count();
  await writeFile(file, "typed in the editor\n");
  await pollUntil(async () => (await readFile(join(f.dir, 'layouts.koa-editor'), 'utf8').catch(() => '')).includes(JSON.stringify(pane.id)), 5000, 'the observer has seen the editor');
  await writeFile(f.panes, JSON.stringify((await f.rows()).filter(row => row.id !== pane.id)));
  await f.notified('editor closed · the draft is as before');
  await f.closed(pane.id); await f.gone(dirname(file));
  const notices = (await allNotices(f.app)).flatMap(row => row.content.type === 'text' ? [[row.level ?? 'info', row.content.text]] : []);
  assert.deepEqual(notices, [["info", "editor closed · the draft is as before"]]);
  assert.equal(f.app.records().slice(cursor).some(record => record.type === "state" && record.editor), false);
  const removed = pane.id;
  assert.equal((await f.open("keep me")).status, 200);
  pane = await f.float(); file = pane.file;
  assert.notEqual(pane.id, removed);
  cursor = f.app.count();
  await writeFile(file, "ignored");
  await f.dead(pane.id, { type: "exited", code: 3 });
  await f.closed(pane.id); await f.gone(dirname(file));
  assert.equal(f.app.records().slice(cursor).some(record => record.type === "state" && record.editor), false);
  const first = pane.id;
  cursor = f.app.count();
  assert.equal((await f.open("same")).status, 200);
  pane = await f.float(); file = pane.file;
  assert.notEqual(pane.id, first);
  await writeFile(file, "same\n");
  await f.dead(pane.id, { type: "exited", code: 0 });
  await f.closed(pane.id); await f.gone(dirname(file));
  assert.equal((await allNotices(f.app)).filter(row => row.content.type === 'text' && row.content.text.startsWith('Editor exited')).length, 0);
  assert.equal(f.app.records().slice(cursor).some(record => record.type === "state" && record.editor), false);
  assert.equal((await f.open("lost")).status, 200);
  pane = await f.float(); file = pane.file;
  cursor = f.app.count();
  await writeFile(join(f.dir, "client-drop"), "");
  await f.notified('Editor link lost; draft kept');
  await f.closed(pane.id); await f.gone(dirname(file));
  assert.equal(f.app.records().slice(cursor).some(record => record.type === "state" && record.editor), false);
});

for (const answers of [true, false]) test(`an open while the float of the last editor closes waits and then opens${answers ? '' : ', also when ko does not answer the delete'}`, async t => {
  const dir = await mkdtemp(join(tmpdir(), "koa-editor-gate-")), gate = join(dir, "delete");
  const f = await editing(t, { KO_FAKE_DELETE_GATE: gate });
  t.after(async () => { await writeFile(gate, ""); await rm(dir, { recursive: true, force: true }); });
  assert.equal((await f.open("first")).status, 200);
  const first = await f.float();
  await writeFile(first.file, "written");
  await f.dead(first.id, { type: "exited", code: 0 });
  await f.app.until(ofType("state", record => record.editor?.text === "written" && !record.edit));
  await pollUntil(() => stat(`${gate}.waiting`).then(() => true, () => false), 5000, "the delete");
  let done = false;
  const second = f.open("second").finally(() => { done = true; });
  assert.equal((await f.app.call("editorAck", { id: "" })).status, 200);
  assert.equal(done, false);
  if (answers) await writeFile(gate, "");
  const { status, body } = await second;
  assert.equal(status, 200, JSON.stringify(body));
  assert.notEqual(body.pane, first.id);
});

for (const opener of ['test-opener', 'other-page']) test(`two opens while the float of the last editor closes give one editor, the second from ${opener}`, async t => {
  const dir = await mkdtemp(join(tmpdir(), "koa-editor-gate-")), gate = join(dir, "delete");
  const f = await editing(t, { KO_FAKE_DELETE_GATE: gate });
  t.after(async () => { await writeFile(gate, ""); await rm(dir, { recursive: true, force: true }); });
  assert.equal((await f.open("first")).status, 200);
  const first = await f.float();
  await f.dead(first.id, { type: "exited", code: 0 });
  await pollUntil(() => stat(`${gate}.waiting`).then(() => true, () => false), 5000, "the delete");
  const opens = [f.open("second"), f.open("third", opener)];
  await f.app.call("editorAck", { id: "" });
  await writeFile(gate, "");
  const answers = await Promise.all(opens), float = await f.float();
  assert.equal((await f.rows()).filter(row => row.float).length, 1);
  assert.notEqual(float.id, first.id);
  const opened = answers.filter(answer => answer.status === 200);
  assert.deepEqual(new Set(opened.map(answer => answer.body.pane)), new Set([float.id]));
  if (opener === 'test-opener') assert.equal(opened.length, 2);
  else assert.deepEqual(answers.filter(answer => answer.status !== 200), [{ status: 500, body: { message: "The editor is busy" } }]);
});

test("koa shutdown during an edit deletes the float and the draft", async t => {
  const f = await editing(t);
  const [one, two] = await Promise.all([f.open("a"), f.open("b")]);
  assert.equal(one.status, 200);
  assert.ok(two.status === 500 || two.body.pane === one.body.pane);
  assert.equal((await f.api()).filter(call => call.method === "PUT" && call.path === "/layout").length, 1);
  assert.equal((await f.rows()).filter(row => row.float).length, 1);
  const pane = await f.float(), file = pane.file;
  assert.equal((await f.app.call('quit')).status, 200);
  await f.app.close;
  await f.closed(pane.id); await f.gone(dirname(file));
});

test("a dead event that precedes the open ends the edit at once", async t => {
  const f = await editing(t);
  await f.dead("pane_10", { type: "exited", code: 4 });
  await f.open("early");
  await f.closed("pane_10");
});

test("a refused delete of the float gives a notice", async t => {
  const f = await editing(t, { KO_FAKE_DELETE_FAIL: "busy" });
  await f.open("same");
  const pane = await f.float();
  await f.dead(pane.id, { type: "exited", code: 0 });
  await f.notified("Editor pane not closed: busy");
  await f.gone(dirname(pane.file));
});

test("a session change while the float is being placed cancels the edit", async t => {
  const f = await editing(t, { KO_FAKE_PUT_GATE: "gate" });
  const opening = f.open("racing");
  await f.layout();
  const original = await f.app.until(ofType('state', record => record.life.type === 'ready'));
  assert.equal((await f.app.call("sessionsNew")).status, 200);
  await writeFile(f.gate, "");
  assert.equal((await opening).status, 500);
  await f.closed("pane_10");
  const ready = await f.app.until(ofType('state', record => record.life.type === 'ready' && record.sessionId !== original.sessionId));
  assert.equal(f.app.records().some(record => record.type === 'state' && record.sessionId === ready.sessionId && record.edit), false);
});

test("an observer lost while the float is being placed deletes the float", async t => {
  const f = await editing(t, { KO_FAKE_PUT_GATE: "gate" });
  const opening = f.open("racing");
  await f.layout();
  const ready = await f.app.until(ofType('state', record => record.life.type === 'ready'));
  const reopened = await f.app.subscribe(ready.view.id);
  let cursor: number;
  try {
    assert.deepEqual((await reopened.until(ofType('state'))).edit, { editor: 'myeditor' });
    cursor = reopened.records().length;
    await writeFile(join(f.dir, "client-drop"), "");
    await pollUntil(async () => !(await stat(join(f.dir, "client-drop")).then(() => true, () => false)), 5000, "the observer ends");
  } finally { await writeFile(f.gate, ""); }
  assert.deepEqual(await opening, { status: 500, body: { message: "Editor link lost" } });
  await reopened.until(ofType('state', record => !record.edit), cursor);
  await f.closed("pane_10");
});

test('an edit during an answer comes back to the prompt, and a /reload waits for the open editor', async t => {
  const f = await editing(t, {}, [], [selfPane()], [{ gate: 'answer', tools: [postTool(A, 'done')] }, { text: '' }]);
  const save = async (before: string, after: string) => {
    assert.equal((await f.open(before)).status, 200);
    const pane = await f.float();
    return async () => {
      await writeFile(pane.file, after);
      await f.dead(pane.id, { type: 'exited', code: 0 });
      return f.app.until(ofType('state', record => record.editor?.text === after));
    };
  };
  const prompt = async (text: string) => { assert.equal((await f.app.call('prompt', { text, mode: 'prompt', attachments: [] })).status, 200); };
  await prompt('answer slowly');
  await pollUntil(() => f.app.provider.requests.length === 1, 5000, 'the answer');
  const first = await (await save('draft', 'written in an answer'))();
  assert.ok(first.turn);
  assert.equal((await f.app.call('editorAck', { id: first.editor?.id })).status, 200);
  f.app.provider.release('answer');
  await f.app.until(ofType('state', record => !record.turn && f.app.provider.requests.length === 2), f.app.records().indexOf(first) + 1);

  const finish = await save('draft', 'written over a reload');
  const waits = await f.app.call('prompt', { text: '/reload', mode: 'prompt', attachments: [] });
  assert.equal(waits.status, 200);
  await f.app.until(ofType('notices', record => record.notices.some(({ text }) => text.text.startsWith('the reload waits for a dialog or an editor of '))));
  assert.equal(f.app.urls().length, 1);
  const second = await finish();
  assert.equal((await f.app.call('editorAck', { id: second.editor?.id })).status, 200);
  await waitNotice(await f.app.next(), row => row.content.type === 'text' && row.content.text === 'reloaded');
});
