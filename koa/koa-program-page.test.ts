import { test } from "node:test";
import assert from "node:assert/strict";
import schema from "./openapi.json" with { type: "json" };
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { ofType, pollUntil, gatedCommand } from "./koa-agent-fixture.ts";
import { eventsUrl, posted, realFixture, type Real } from "./koa-program-fixture.ts";

test("page koa routes its root and title without terminal controls, and takes an idle close", async t => {
  const app = await realFixture(t, { page: true, replies: [] });
  const hello = await app.until(ofType('hello'));
  assert.equal(hello.schema, schema.info.version);
  const acceptedRoots = async () => (await app.statusRevisions()).flatMap(revision => revision.status.records).filter(record => record.id === "");
  await pollUntil(async () => (await acceptedRoots()).some(record => record.app === "koa" && record.title?.includes("koa - koa") && record.closeable), 5000, "accepted route root");
  const roots = await acceptedRoots();
  assert.ok(JSON.stringify(roots).includes('"app":"koa"'));
  assert.ok(JSON.stringify(roots).includes('"closeable":true'));
  assert.ok(JSON.stringify(roots).includes("koa - koa"));
  assert.equal((await app.call("prompt", { text: "/name changed-title", mode: "prompt", attachments: [] })).status, 200);
  await pollUntil(async () => (await acceptedRoots()).some(record => record.title?.includes("changed-title")), 5000, "accepted title change status");
  assert.equal(app.stdout().includes("\x1b"), false);
  await app.feed({ id: "idle-close", kind: "close", text: "" });
  assert.deepEqual(await app.close, [0, null]);
  const calls = await readFile(join(app.dir, "ko-log"), "utf8");
  assert.equal(calls.includes('"enter"'), false);
  assert.equal(calls.includes('"leave"'), false);
  assert.doesNotMatch(app.stderr(), /koa: status: ko api: HTTP 400/);
});

test("a page publishes the root unread label without a stream and removes it on read", async t => {
  const topic = "aaaaaaaa";
  const app = await realFixture(t, { page: true, settings: { koa: { topics: { model: 'off' } } }, replies: posted(topic, "answer") });
  const sessionId = app.records().findLast(ofType("state"))?.sessionId;
  assert.ok(sessionId);
  const root = async () => (await app.statusRevisions()).at(-1)?.status.records.find(record => record.id === "");
  app.disconnect();
  assert.equal((await app.call("prompt", { topic, text: "work", mode: "prompt", attachments: [] })).status, 200);
  await pollUntil(async () => (await root())?.label === "1", 5000, "page root unread label");
  assert.equal((await app.call("seen", { sessionId, topics: [{ topic, at: Number.MAX_SAFE_INTEGER }] })).status, 200);
  await pollUntil(async () => { const record = await root(); return record !== undefined && record.label === undefined; }, 5000, "page root unread label clears");
});

test("page root close is refused for a pane and asks once for a running user command", async t => {
  const app = await realFixture(t, { page: true, replies: [] });
  await app.feed({ id: "foreign-close", kind: "close", text: "", from: { type: "pane", pane: "pane_2" } });
  await pollUntil(async () => (await app.acks()).some(ack => ack.id === "foreign-close"), 5000, "foreign refusal");
  assert.equal((await app.acks()).find(ack => ack.id === "foreign-close")?.type, "refuse");
  const gate = join(app.dir, "command-gate");
  assert.equal((await app.call("prompt", { text: `! ${gatedCommand(gate)}`, mode: "prompt", attachments: [] })).status, 200);
  await app.until(ofType("state", record => record.bash.some(command => command.phase === "running")));
  await app.feed({ id: "busy-close", kind: "close", text: "" });
  await app.until(ofType("state", record => record.dialogs[0]?.method === "close"));
  await pollUntil(async () => (await app.acks()).some(ack => ack.id === "busy-close" && ack.type === "ack"), 5000, "busy close ack");
  const dialog = app.records().filter(ofType("state")).at(-1)?.dialogs[0];
  assert.ok(dialog);
  await app.feed({ id: "duplicate-close", kind: "close", text: "" });
  await pollUntil(async () => (await app.acks()).some(ack => ack.id === "duplicate-close"), 5000, "duplicate close ack");
  const response = await fetch(eventsUrl(app.base));
  const reader = response.body?.getReader();
  assert.ok(reader);
  const first = await reader.read();
  assert.ok(new TextDecoder().decode(first.value).includes(dialog.id));
  await reader.cancel();
  assert.equal((await app.call("dialog", { id: dialog.id, type: 'cancelled' })).status, 200);
  await app.until(ofType("state", record => record.dialogs.length === 0));
  await app.feed({ id: "close-again", kind: "close", text: "" });
  await app.until(ofType("state", record => record.dialogs[0]?.method === "close" && record.dialogs[0].id !== dialog.id));
  const next = app.records().filter(ofType("state")).at(-1)?.dialogs[0];
  assert.ok(next);
  assert.equal((await app.call('dialog', { id: next.id, type: 'confirmed', confirmed: true })).status, 200);
  assert.deepEqual(await app.close, [0, null]);
});

test("a root close asks while a turn is running and publishes the question", async t => {
  const app = await realFixture(t, { page: true, replies: posted("aaaaaaaa", "done", "turn") });
  assert.equal((await app.call("prompt", { topic: "aaaaaaaa", text: "work", mode: "prompt", attachments: [] })).status, 200);
  await app.until(ofType("state", record => !!record.turn));
  await app.feed({ id: "close-running-turn", kind: "close", text: "" });
  const state = await app.until(ofType("state", record => record.dialogs[0]?.method === "close"));
  await pollUntil(async () => (await app.statusRevisions()).some(revision => revision.status.records.some(record => record.id === "" && record.state === "blocked" && record.kind === "question")), 5000, "accepted root question status");
  const cursor = app.count();
  app.provider.release("turn");
  assert.equal((await app.call("dialog", { id: state.dialogs[0].id, type: 'cancelled' })).status, 200);
  await app.until(ofType("state", record => !record.turn && !record.dialogs.length), cursor);
  await app.feed({ id: "close-after-turn", kind: "close", text: "" });
  assert.deepEqual(await app.close, [0, null]);
});

test("a closed pane shuts down a page koa and its live registry job's descendant", async t => {
  const replies: Real["replies"] = [];
  let pidPath = "", leaderPath = "";
  const app = await realFixture(t, { page: true, replies, setup: async ({ dir }) => {
    pidPath = join(dir, "descendant-pid"); leaderPath = join(dir, "leader-pid");
    const child = join(dir, "descendant.cjs"), leader = join(dir, "leader.cjs");
    await writeFile(child, `require('node:fs').writeFileSync(${JSON.stringify(pidPath)},String(process.pid));setInterval(()=>{},1000);`);
    await writeFile(leader, `require('node:fs').writeFileSync(${JSON.stringify(leaderPath)},String(process.pid));require('node:child_process').spawn(process.execPath,[${JSON.stringify(child)}],{stdio:'inherit'});setInterval(()=>{},1000);`);
    replies.push({ tools: [{ name: "async_bash", args: { topic: 'Work', name: "live-job", command: `'${process.execPath}' '${leader}'`, service: true } }] }, { text: "job ready" });
  } });
  await app.call("prompt", { text: "start the job", mode: "prompt", attachments: [] });
  await pollUntil(async () => !!(await readFile(pidPath, "utf8").catch(() => "")), 5000, "live descendant readiness");
  const pids = await Promise.all([pidPath, leaderPath].map(async path => Number(await readFile(path, "utf8"))));
  const alive = (pid: number) => spawnSync("/bin/ps", ["-p", String(pid), "-o", "stat="], { encoding: "utf8" }).stdout.trim();
  assert.ok(pids.every(pid => !!alive(pid)));
  await app.until(ofType("state", record => !record.turn && app.provider.requests.length >= 2));
  await app.feed({ id: "close-live-job", kind: "close", text: "" });
  const asking = await app.until(ofType("state", record => record.dialogs[0]?.method === "close"));
  await pollUntil(async () => (await app.statusRevisions()).some(revision => revision.status.records.some(record => record.id.includes("/j/"))), 5000, "accepted live job status");
  const jobRecord = (await app.statusRevisions()).flatMap(revision => revision.status.records).find(record => record.id.includes("/j/"));
  assert.ok(jobRecord);
  const job = await app.subscribeJob(jobRecord.id);
  const viewing = await job.until(ofType("state", record => record.view.type === "job" && record.dialogs[0]?.id === asking.dialogs[0].id));
  assert.equal(viewing.dialogs.length, 1);
  assert.equal((await job.call("dialog", { id: asking.dialogs[0].id, sessionId: "stale", type: 'cancelled' })).status, 200);
  await writeFile(join(app.dir, 'panes.json'), '[]');
  app.endStdin();
  assert.deepEqual(await app.close, [0, null]);
  await pollUntil(() => pids.every(pid => { const status = alive(pid); return !status || status.startsWith("Z"); }), 5000, "the descendant ends before fixture cleanup");
});

for (const pane of ['stays', 'a restarted ko does not have yet'] as const) test(`a page koa that loses its link to a pane that ${pane} leaves its job at work`, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'koa-instance-')), instance = join(dir, 'instance');
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(instance, 'a'.repeat(32));
  const app = await realFixture(t, { page: true, env: { KO_FAKE_INSTANCE: instance }, replies: [
    { tools: [{ name: 'async_bash', args: { topic: 'Work', name: 'live-job', command: `echo at work > started; (${gatedCommand('release-job')}); echo ended > ended` } }] }, { text: 'job ready' },
  ] });
  const written = (name: string) => readFile(join(app.cwd, name), 'utf8').catch(() => '');
  await app.call('prompt', { text: 'start the job', mode: 'prompt', attachments: [] });
  await pollUntil(async () => !!await written('started'), 5000, 'the job');
  await app.until(ofType('state', record => !record.turn && app.provider.requests.length >= 2));
  if (pane !== 'stays') { await writeFile(instance, 'b'.repeat(32)); await writeFile(join(app.dir, 'panes.json'), '[]'); }
  app.endStdin();
  assert.deepEqual(await app.close, [0, null]);
  await writeFile(join(app.cwd, 'release-job'), '');
  await pollUntil(async () => !!await written('ended'), 5000, 'the end of the job after its koa');
});
