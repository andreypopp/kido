import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";

import { execFileSync } from "node:child_process";
import { pollUntil, ofType } from "./koa-agent-fixture.ts";
import { userParts } from "./koa-fake-provider.ts";
import { bytesUrl, fresh, posted, realFixture } from "./koa-program-fixture.ts";
import type { RunsReply } from './koa-records.ts';

import type { NoticeData } from './koa-records.ts';
import { allNotices, runSteps, sessionWithTopic, visibleRows, waitNotice, waitRunStep } from './testdata/row-assertions.ts';
import { waitForTurns } from './testdata/topic-program.ts';
import { TOPIC, MESSAGE } from './koa-topics.ts';
import { newTopicId } from './records.ts';

type App = Awaited<ReturnType<typeof realFixture>>;
const send = (app: App, text: string, sendId?: string) => app.call("prompt", { text, mode: "prompt", attachments: [], ...(sendId ? { sendId } : {}) });
const note = (text: string) => (row: NoticeData) => row.content.type === 'text' && row.content.text.includes(text);
const compaction = (state: string) => (row: NoticeData) => row.content.type === 'command' && row.content.result.type === 'compaction' && row.content.result.state.type === state;
const idle = () => ofType("state", record => record.compaction === "idle" && !record.turn);
const assistantEntry = (text: string, timestamp: number) => ({ role: "assistant" as const, content: [{ type: "text" as const, text }], api: "openai-completions", provider: "fake", model: "fake-model", usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop" as const, timestamp });
const seeded = (turns: number, extra?: (manager: SessionManager) => void, pad = "") => async ({ cwd, sessions }: { cwd: string; sessions: string }) => {
  const manager = SessionManager.create(cwd, sessions), topic = newTopicId();
  manager.appendCustomEntry(TOPIC, { topic, change: { type: 'made' } });
  for (let i = 0; i < turns; i++) {
    if (i === turns - 1) manager.appendCustomEntry(MESSAGE, { type: 'user', topic, at: 2 * i + 1, index: 0 });
    manager.appendMessage({ role: "user", content: `prompt ${i}${pad}`, timestamp: 2 * i + 1 });
    manager.appendMessage(assistantEntry(`answer ${i}${pad}`, 2 * i + 2));
  }
  extra?.(manager);
  const file = manager.getSessionFile();
  assert.ok(file);
  return ["--session", file];
};

test("root slash commands need no topic but prompts and bash do", async t => {
  const app = await realFixture(t, {
    replies: [],
    extensions: { 'probe.ts': `import { writeFile } from 'node:fs/promises'; export default function(pi) { pi.registerCommand('probe', { handler: async (args, ctx) => writeFile(ctx.cwd + '/probe', args) }); }` },
  });
  const post = (text: string) => app.call('prompt', { text, mode: 'prompt', attachments: [], topic: undefined });
  const response = await post('/resume');
  assert.equal(response.status, 200, await response.clone().text());
  assert.deepEqual(await response.json(), { disposition: 'handled', row: false, action: { type: 'session', kind: 'resume' } });
  for (const text of ['Hello', '!echo hello', '/x']) {
    const refused = await post(text);
    assert.equal(refused.status, 500);
    assert.deepEqual(await refused.json(), { message: 'A topic is required', data: { kind: 'topic_required' } });
  }
  const extension = await post('/probe topicless');
  assert.equal(extension.status, 200, await extension.clone().text());
  assert.deepEqual(await extension.json(), { disposition: 'handled', row: false, action: { type: 'none' } });
  assert.equal(await readFile(join(app.cwd, 'probe'), 'utf8'), 'topicless');
  for (const text of ["/tree args", "/resume", "/new", "/copy", "/model", "/thinking"]) {
    const response = await send(app, text);
    assert.equal(response.status, 200);
    const result = await response.json();
    if (text === "/resume" || text === "/new") assert.deepEqual(result, { disposition: "handled", row: false, action: { type: "session", kind: text.slice(1) } });
    if (text === '/model' || text === '/thinking') assert.equal(result.row, false);
  }
  assert.deepEqual(app.provider.requests, []);
  assert.deepEqual((await (await app.call('history', { topic: 'all' })).json()).entries, []);
});

test("model, thinking, statistics, copy and export use real pi", async t => {
  const app = await realFixture(t, { replies: [{ tools: [{ name: 'post_message', args: { topic: 'Answers', message: 'Posted answer' } }] }, { text: 'Model output is not copied' }], setup: seeded(1) });
  assert.equal((await send(app, "/thinking high")).status, 200);
  await waitNotice(app, note("thinking high"));
  assert.equal((await send(app, "/model fake/fake-model")).status, 200);
  await waitNotice(app, note("model: fake-model"));
  const sendId = crypto.randomUUID();
  assert.equal((await (await send(app, "/session", sendId)).json()).row, true);
  const stats = await waitNotice(app, row => row.content.type === 'command' && row.content.result.type === 'session');
  assert.ok(visibleRows(app.readRows()).some(row => row.kind === 'notice' && row.notice.key === stats.key && row.sendId === sendId
    || row.kind === 'run' && row.sends.includes(sendId)));
  assert.match(JSON.stringify(stats), /"userMessages":1/);
  assert.deepEqual(await (await send(app, '/copy')).json(), { disposition: 'handled', row: false, action: { type: 'warning', text: 'No assistant response to copy.' } });
  const cursor = app.count();
  await send(app, 'Post an answer');
  await app.until(ofType('state', record => !record.turn), cursor);
  assert.deepEqual(await (await send(app, '/copy')).json(), { disposition: 'handled', row: false, action: { type: 'copy', text: 'Posted answer' } });
  assert.equal(app.stdout().includes("\x1b]52;"), false);
  assert.equal((await (await send(app, "/export")).json()).row, true);
  const exported = await waitNotice(app, row => row.content.type === 'command' && row.content.result.type === 'export');
  assert.ok(exported.content.type === 'command');
  const state = app.records().findLast(ofType('state')); assert.ok(state);
  const refused = await fetch(bytesUrl(app.base, 'stepFile', { sessionId: 'stale' }, exported.content.seq, 0));
  assert.equal(refused.status, 500);
  assert.deepEqual(await refused.json(), { message: 'pi session changed', data: { kind: 'stale' } });
  const bytes = await fetch(bytesUrl(app.base, 'stepFile', { sessionId: state.sessionId }, exported.content.seq, 0));
  assert.equal(bytes.status, 200);
  assert.match(await bytes.text(), /<html/i);
  assert.equal((await send(app, '/quit')).status, 200);
  assert.equal((await app.close)[0], 0);
});

test("manual compaction ends once as cancelled when aborted, as failed and as a summary", async t => {
  const app = await realFixture(t, { replies: [{ gate: "held", text: "never" }, { status: 400 }, { gate: 'summary', text: "## Goal\nsummary" }], setup: seeded(20, undefined, " " + "lorem ipsum ".repeat(700)) });
  let cursor = app.count();
  assert.equal((await (await send(app, "/compact")).json()).row, true);
  const first = await app.until(ofType('state', record => record.compaction === 'running'), cursor);
  await pollUntil(() => app.provider.requests.length === 1, 5000, "held compaction request");
  assert.equal((await app.call("abort", { target: "turn" })).status, 200);
  await waitNotice(app, compaction('cancelled'));
  await app.until(idle(), app.records().indexOf(first) + 1);
  for (const state of ["failed", "done"]) {
    cursor = app.count();
    assert.equal((await send(app, "/compact")).status, 200);
    const started = await app.until(ofType('state', record => record.compaction === 'running'), cursor);
    if (state === 'failed') await waitNotice(app, compaction(state));
    else {
      await pollUntil(() => app.provider.requests.length === 3, 5000, 'the successful compaction request');
      app.provider.release('summary');
    }
    const settled = await app.until(ofType('state', record => record.compaction === 'idle'), app.records().indexOf(started) + 1)
      .catch(cause => { throw Error(`The ${state} compaction did not settle: ${app.stderr()}`, { cause }); });
    assert.equal(settled.turn, undefined, state);
  }
  const notices = await allNotices(app);
  const count = (state: string) => notices.filter(row => row.content.type === 'command'
    && row.content.result.type === 'compaction' && row.content.result.state.type === state).length;
  assert.deepEqual([count('cancelled'), count('failed'), count('done')], [1, 1, 0]);
  const saved = app.records().findLast(ofType('state'))?.sessionFile;
  assert.ok(saved);
  const digests = SessionManager.open(saved).getBranch().filter(entry => entry.type === 'compaction');
  assert.equal(digests.length, 1);
  assert.match(digests[0].summary, /^## Goal/);
  const published = notices.filter(row => row.name === 'compacted');
  assert.equal(published.length, 1);
  const summary = published[0].content;
  assert.ok(summary.type === 'summary');
  assert.match(summary.text, /^## Goal/);
});

test("streamed reasoning, text and fragmented tool arguments reach the transcript", async t => {
  const app = await realFixture(t, {
    replies: [{ reasoning: "thinking hard", tools: [{ name: "write", args: { path: "out.txt", content: "héllo ✓ wörld" }, pieces: 7 }] }, { text: "wrote it" }, ...posted('aaaaaaaa', 'file ready')],
  });
  const text = "write a file: héllo ✓ 😀 " + "ü".repeat(100000);
  assert.equal((await app.call('prompt', { topic: 'aaaaaaaa', text, mode: 'prompt', attachments: [] })).status, 200);
  await app.untilRows(model => visibleRows(model).find(row => row.kind === 'text' && row.text === 'file ready'));
  assert.ok((await runSteps(app)).some(step => step.body?.text.includes('wrote it')));
  assert.equal(userParts(app.provider.requests[0])[0]?.text, text);
  const rpcChildren = execFileSync("ps", ["-ax", "-o", "ppid=,command="], { encoding: "utf8" }).split("\n").filter(line => line.trim().startsWith(`${app.pid} `) && /\bpi\b|--mode rpc/.test(line.replace(/\/open\b.*/, "")));
  assert.deepEqual(rpcChildren, []);
  const shown = JSON.stringify(await runSteps(app));
  assert.match(shown, /thinking hard/);
  assert.equal(await readFile(join(app.cwd, 'out.txt'), 'utf8'), 'héllo ✓ wörld');
  await pollUntil(() => app.provider.requests.length === 4, 5000, 'provider turn after the post_message reminder');
  assert.match(JSON.stringify(app.provider.requests[2]?.body.messages), /You ended your turn without post_message/);
  assert.deepEqual(app.provider.violations, []);
  const result = app.provider.requests[1]?.body.messages.find(message => message.role === "tool");
  assert.match(String(result?.content), /out\.txt/);
});

test("a bang command streams once, is replayed once and stays out of the provider", async t => {
  const app = await realFixture(t, { replies: [] });


  const sendId = crypto.randomUUID();
  assert.deepEqual(await (await send(app, "!echo bang-output", sendId)).json(), { disposition: 'handled', row: true, action: { type: 'none' } });
  const complete = await app.until(ofType("state", record => record.bash.some(item => item.phase === "completed" && item.result.output.text === "bang-output\n")));
  assert.equal(complete.bash.find(item => item.phase === "completed")?.sendId, sendId);
  const reopened = await fresh(app, t);
  await reopened.until(ofType('reset'));
  assert.equal(visibleRows(reopened.readRows()).filter(row => row.kind === 'bash' && row.result.output.text === 'bang-output\n').length, 1);
  assert.equal(app.provider.requests.length, 0);
  let cursor = app.count();
  await send(app, "!printf 'one\\ntwo\\n'; sleep 30");
  await app.until(ofType("state", record => record.bash.some(item => item.phase === "running" && item.output.text.includes("two"))), cursor);
  cursor = app.count();
  assert.equal((await app.call("abort", { target: "command" })).status, 200);
  await app.until(ofType("state", record => record.bash.some(item => item.phase === "completed" && item.result.cancelled)), cursor);


  const afterCancel = await fresh(app, t);
  const stored = await afterCancel.untilRows(model => visibleRows(model).find(row => row.kind === 'bash' && row.result.cancelled));
  assert.ok(stored && stored.kind === "bash");
  assert.equal(stored.result.cancelled, true);
  assert.match(stored.result.output.text, /one\ntwo/);
  cursor = app.count();
  const cappedId = crypto.randomUUID();
  await send(app, "!head -c 3000000 /dev/zero | tr '\\0' 'x'", cappedId);
  const done = await app.until(ofType("state", record => record.bash.some(item => item.phase === "completed" && item.sendId === cappedId)), cursor);
  const bash = done.bash.find(item => item.phase === "completed" && item.sendId === cappedId);
  assert.ok(bash && bash.phase === "completed");
  assert.ok(bash.result.truncated || bash.result.output.cut > 0);
  assert.ok(bash.result.output.text.length < 3000000);
  assert.deepEqual(app.provider.requests, []);
});

test("/reload reloads the extensions of the running agent in place", async t => {
  const source = (description: string) => `export default function (pi) { pi.registerCommand('probe', { description: '${description}', handler: async () => {} }); }\n`;
  const app = await realFixture(t, { replies: [], extensions: { "probe.ts": source("first") }, setup: sessionWithTopic });
  const detail = async () => (await (await app.call("complete", { text: "/pro", pos: 4 })).json()).options.find((option: { label: string }) => option.label === "/probe")?.detail;
  assert.equal(await detail(), "first");
  await writeFile(join(app.agentDir, "extensions", "probe.ts"), source("second"));
  await send(app, "/reload");
  await waitNotice(app, note("reloaded"));
  assert.equal(await detail(), "second");
  assert.equal(app.urls().length, 1);
});

test("restart keeps the session, the model and the thinking level", async t => {
  const app = await realFixture(t, { replies: [{ text: "ok" }] });
  const cursor = app.count();
  await send(app, "persist me");
  await waitForTurns(app, cursor, false);
  await waitRunStep(app, step => step.body?.text === 'ok');
  await send(app, "/thinking high");
  await app.until(ofType("state", record => record.thinking === "high"));
  const before = app.records().filter(record => record.type === "state").at(-1);
  await mkdir(join(app.dir, "keep"), { recursive: true });
  assert.equal((await send(app, '/restart')).status, 200);
  const urls = () => app.urls();
  await pollUntil(() => urls().length === 2, 10000, "the new koa incarnation");


  const reopened = await fresh({ base: urls()[1] }, t);
  const after = await reopened.until(ofType("state", record => record.life?.type === "ready"));
  assert.equal(after.sessionId, before?.sessionId);
  assert.equal(after.thinking, "high");
  assert.equal(after.model?.id, before?.model?.id);
});

test("a turn aborted while the model streams ends as aborted, not as an error", async t => {
  const app = await realFixture(t, { replies: [{ reasoning: "thinking it over", text: "partial answer", midGate: "hold", tools: [{ name: "read", args: { path: "x" } }] }] });
  await send(app, "go");
  await pollUntil(async () => {
    const model = app.readRows(), work = model.work.get('session');
    if (!work || !model.epoch) return false;
    const keys = work.steps.filter(step => step.name === 'output').map(step => step.key);
    if (!keys.length) return false;
    const response = await app.call('runs', { type: 'work', scope: { type: 'session' }, epoch: model.epoch, keys });
    if (!response.ok) return false;
    const result: RunsReply = await response.json();
    return result.type === 'work' && result.steps.some(step => step.body?.text.includes('partial answer'));
  }, 5000, 'the partial reply is exposed by current work');
  let cursor = app.count();
  assert.equal((await app.call("prompt", { text: "second", mode: "steer", attachments: [] })).status, 200);
  await app.until(ofType("state", record => record.queue.steering.length === 1), cursor);
  cursor = app.count();
  assert.equal((await app.call("queueClear")).status, 200);
  await app.until(ofType("state", record => record.queue.steering.length === 0), cursor);
  cursor = app.count();
  assert.equal((await app.call("abort", { target: "turn" })).status, 200);
  await app.until(ofType("state", record => record.aborted === true && !record.turn), cursor);


  const replay = await fresh(app, t), reset = await replay.until(ofType('reset'));
  const last = visibleRows(replay.readRows()).findLast(row => row.kind === 'run');
  assert.ok(last?.kind === 'run');
  assert.equal(last.summary.aborted, true);
  assert.equal(last.summary.failed, false);
  const refs = last.parts.flatMap(part => part.type === 'ref' ? [part.ref] : []);
  assert.ok(refs.length);
  const response = await app.call('runs', { type: 'details', topic: 'all', epoch: reset.epoch, refs });
  assert.equal(response.status, 200);
  const detail: RunsReply = await response.json(); assert.equal(detail.type, 'details');
  const steps = detail.groups[0].steps;
  assert.ok(steps.some(step => step.kind === 'output' && step.body?.text.includes('partial answer')));
  assert.deepEqual(steps.filter(step => step.kind === 'notice'), []);
  const live = visibleRows(app.readRows()).findLast(row => row.kind === 'run');
  assert.ok(live?.kind === 'run');
  assert.equal(live.summary.aborted, true);
  assert.equal(live.summary.failed, false);
  assert.deepEqual(steps.filter(step => step.level === 'error'), []);
  assert.deepEqual((await allNotices(app)).filter(row => row.level === 'error'), []);
});
