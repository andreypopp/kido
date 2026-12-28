import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { selfPane, pollUntil, gatedCommand, ofType, sse } from "./koa-agent-fixture.ts";
import { eventsUrl, postTool, realFixture } from "./koa-program-fixture.ts";
import { A, branch, finished, settled } from './testdata/topic-program.ts';
import { contentText } from './text.ts';

type Reset = { type: "job-reset"; view: string; epoch: string; start: number; end: number; data: string };
type Append = { type: "job-append"; view: string; epoch: string; start: number; data: string };
const isReset = (record: { type: string }): record is Reset => record.type === "job-reset";
const isAppend = (record: { type: string }): record is Append => record.type === "job-append";
const text = (record: { data: string }) => Buffer.from(record.data, "base64").toString("utf8");
const received = (records: { type: string }[]) => records.flatMap(record => isReset(record) || isAppend(record) ? [text(record)] : []).join("");

async function viewing(t: TestContext, { before = "hello\n", stop = false } = {}) {
  const aux = await mkdtemp(join(tmpdir(), "koa-job-view-test-"));
  t.after(() => rm(aux, { recursive: true, force: true }));
  const gate = join(aux, "gate");
  const output = join(aux, "before");
  await writeFile(output, before);
  const tools = [{ name: "async_bash", args: { topic: A, command: `cat '${output}'; ${gatedCommand(gate, "", "bye\n", 1)}`, name: "one" } }];
  const replies = stop ? [{ tools: [...tools, postTool(A, 'Started')] }, { text: '' }, { text: 'noted' }] : [{ tools }, { text: 'started' }];
  const app = await realFixture(t, { panes: [selfPane()], replies, env: { KO_RUNTIME: "" } });
  if (stop) await finished(app, 'run a job');
  else await app.call("prompt", { topic: A, text: "run a job", mode: "prompt", attachments: [] });
  const statuses = async () => (await app.statusRevisions()).flatMap(revision => revision.status.records);
  await pollUntil(async () => (await statuses()).some(r => r.id.includes("/j/")), 10000, "the job record");
  const record = (await statuses()).find(r => r.id.includes("/j/"))?.id ?? "";
  const id = record.slice(record.lastIndexOf("/j/") + 3);
  let seq = 0;
  const close = (target: string) => app.feed({ id: `close-${++seq}-xxxxxx`, kind: "close", text: target });
  const cursor = app.count(), requests = app.provider.requests.length;
  const notified = async () => {
    await settled(app, cursor, () => app.provider.requests.length > requests);
    assert.equal(app.provider.requests.length, requests + 1);
    const entries = await branch(app);
    const notices = entries.flatMap(entry => entry.type === 'custom_message' && entry.customType === 'ko-notice' ? [entry] : []);
    assert.equal(notices.length, 1);
    const [notice] = notices;
    assert.ok(notice);
    assert.equal(notice.input?.topic, A);
    assert.partialDeepStrictEqual(notice.details, { topic: A, kind: 'job', job: { id, name: 'one', end: { type: 'stopped' } } });
    const text = contentText(notice.content);
    assert.ok(text.includes(`job "one" (${id})`));
    assert.match(text, /The user stopped this job\. Do not restart it unless the user asks\./);
    assert.equal(entries.filter(entry => entry.type === 'message' && entry.message.role === 'user').length, 1);
  };
  return { app, aux, gate, record, id, close, statuses, notified, release: () => writeFile(gate, "") };
}

test("subscribing to a job record sends its state, then its tail, with no float", async t => {
  const f = await viewing(t, { stop: true });
  const job = await f.app.subscribeJob(f.record);
  const state = await job.until(ofType("state", record => record.view.type === "job"));
  assert.equal(state.view.id, f.id);
  assert.deepEqual(state.view.path.map(entry => [entry.type, entry.name]).at(-1), ["job", "one"]);
  assert.equal(state.view.path.length, 2);
  assert.equal(state.view.path[0]?.type, "agent");
  assert.ok(state.view.type === "job");
  assert.equal(state.view.job.name, "one");
  const reset = await job.until(isReset);
  assert.equal(reset.view, f.id);
  assert.equal(reset.start, 0);
  await pollUntil(() => received(job.records()) === "hello\n", 5000, "the output arrives");
  assert.equal((await f.app.apiCalls()).some(call => call.method === "PUT" && call.path === "/layout"), false);
  assert.equal(JSON.stringify(f.app.records()).includes('"type":"focus"'), false);
  assert.equal((await job.call('abort', { target: 'turn' })).status, 500);
  assert.equal((await job.call('prompt', { text: 'hi', mode: 'prompt', attachments: [] })).status, 500);
  assert.ok(f.app.records().filter(ofType('state')).every(record => record.view.type === 'root'));
  const target = { record: f.record, child: f.id };
  assert.equal((await job.call('childClose', target)).status, 500);
  assert.equal((await f.app.call('childClose', { ...target, child: 'stale' })).status, 200);
  const stillOpen = await f.app.subscribeJob(f.id);
  await stillOpen.until(isReset);
  assert.equal((await f.app.call('childClose', target)).status, 200);
  await job.until(ofType('view_gone'));
  await pollUntil(async () => !(await f.app.statusRevisions()).at(-1)?.status.records.some(record => record.id === f.record), 5000, 'the job record is gone');
  await f.notified();
});

test("a reconnect with a byte cursor catches up from the log in bounded steps and then from the tail, without a gap", async t => {
  const f = await viewing(t, { before: "y".repeat(200000) + "\n" });
  const probe = await f.app.subscribeJob(f.id);
  await probe.until(record => isReset(record) && record.end === 200001 || isAppend(record) && record.start + Buffer.from(record.data, 'base64').length === 200001);
  const job = await f.app.subscribeJob(f.id);
  const reset = await job.until(isReset);
  assert.equal(reset.end, 200001);
  probe.close();
  assert.equal(reset.end - reset.start, 65536);
  const earlier = await job.call("jobEarlier", { id: f.id, epoch: reset.epoch, before: reset.start });
  assert.equal(earlier.status, 200);
  const chunk: { start: number; end: number; data: string } = await earlier.json();
  assert.deepEqual([chunk.start, chunk.end], [0, reset.start]);
  assert.equal((await job.call("jobEarlier", { id: f.id, epoch: "stale", before: 5 })).status, 500);
  const controller = new AbortController();
  t.after(() => controller.abort());
  const response = await fetch(eventsUrl(f.app.base, f.id, { epoch: reset.epoch, after: 0 }), { signal: controller.signal });
  assert.ok(response.body);
  const resumed = sse(Readable.from(response.body));
  await pollUntil(() => resumed.state.records.filter(isAppend).reduce((end, record) => record.start === end ? end + Buffer.from(record.data, "base64").length : end, 0) === reset.end, 5000, "every byte arrives in order");
  const appends = resumed.state.records.filter(isAppend);
  assert.equal(appends.some(record => Buffer.from(record.data, "base64").length > 262144), false);
  assert.ok(appends.length >= 2, "the older bytes come from disk, then the tail");
  assert.equal(resumed.state.records.some(isReset), false, "a matching epoch resumes and does not reset");
  const records = resumed.state.records;
  assert.ok(records.findIndex(record => record.type === "state") > records.findLastIndex(isAppend), "the state follows the catch-up output");
});

test("a job end expires every subscriber without resetting the root", async t => {
  const f = await viewing(t);
  const root = await f.app.until(ofType("state", record => "children" in record && record.view.type === "root" && !!record.children?.some(child => child.id === f.record)));
  await pollUntil(async () => (await f.app.statusRevisions()).at(-1)?.status.records.some(record => record.id === f.record) ?? false);
  await f.app.until(ofType("state", record => record.view.type === "root" && record.jobs.includes(f.id)));
  const revisions = (await f.app.statusRevisions()).length;
  const named = await f.app.subscribeJob(f.id), byRecord = await f.app.subscribeJob(f.record);
  await Promise.all([named.until(isReset), byRecord.until(isReset)]);
  const cursor = f.app.count();
  await f.release();
  const back = await f.app.until(ofType("state", record => "children" in record && record.view.type === "root" && !record.children?.some(child => child.id === f.record) && !record.jobs.includes(f.id)), cursor);
  assert.equal(back.jobs.includes(f.id), false);
  assert.equal(back.view.id, root.view.id);
  for (const [stream, view] of [[named, f.id], [byRecord, f.record]] as const) {
    assert.deepEqual(await stream.until(ofType('view_gone')), { type: 'view_gone', view, parent: root.view.id });
    await pollUntil(() => stream.ended(), 5000, 'the expired stream ends');
  }
  assert.equal(f.app.records().slice(cursor).some(ofType('reset')), false);
  await pollUntil(async () => !(await f.app.statusRevisions()).at(-1)?.status.records.some(record => record.id === f.record));
  const changes = (await f.app.statusRevisions()).slice(revisions);
  const removal = changes.findIndex(revision => !revision.status.records.some(record => record.id === f.record));
  assert.ok(removal >= 0);
  assert.ok(changes.slice(removal).every(revision => !revision.status.records.some(record => record.id === f.record)));
});

for (const action of ['job/stop', 'sidebar close'] as const) test(`${action} stops a subscribed job and removes its record from the root`, async t => {
  const f = await viewing(t, { stop: true }), root = (await f.app.until(ofType('state', record => record.view.type === 'root' && !!record.view.id))).view.id;
  const job = await f.app.subscribeJob(f.id);
  await job.until(isReset);
  const cursor = f.app.count();
  if (action === 'job/stop') assert.equal((await job.call('jobStop', { id: f.id })).status, 200);
  else await f.close(f.record);
  const back = await f.app.until(ofType('state', record => record.view.type === 'root' && !record.jobs.includes(f.id)), cursor);
  assert.equal(back.view.id, root);
  await pollUntil(async () => !(await f.app.statusRevisions()).at(-1)?.status.records.some(record => record.id === f.record), 5000, 'the stopped job record is removed');
  await job.until(ofType('view_gone'));
  await f.notified();
});

test("two subscribers share a job feed and receive the same output", async t => {
  const f = await viewing(t);
  const one = await f.app.subscribeJob(f.id), two = await f.app.subscribeJob(f.id);
  assert.deepEqual([one.status, two.status], [200, 200]);
  assert.equal((await one.until(isReset)).epoch, (await two.until(isReset)).epoch);
  const named = await one.until(ofType("state", record => record.view.type === "job"));
  assert.equal(named.view.id, f.id);
  assert.equal("edit" in named, false);
  await pollUntil(() => received(one.records()) === "hello\n" && received(two.records()) === "hello\n", 5000, "the output arrives in both");
  await f.release();
  await pollUntil(() => received(one.records()) === "hello\nbye\n" && received(two.records()) === "hello\nbye\n", 5000, "the rest arrives in both");
  assert.deepEqual([one.records().filter(isReset).length, two.records().filter(isReset).length], [1, 1]);
  assert.equal(one.records().filter(ofType("state")).at(-1)?.view.type, "job");
});

test("a job feed ends with the last subscriber and a new subscription has a new epoch", async t => {
  const f = await viewing(t);
  const sole = await f.app.subscribeJob(f.id);
  const oldEpoch = (await sole.until(isReset)).epoch;
  await pollUntil(() => received(sole.records()) === "hello\n", 5000, "the output arrives");
  await sole.until(ofType("state"));
  sole.close();
  await pollUntil(async () => (await sole.call("jobEarlier", { id: f.id, epoch: oldEpoch, before: 6 })).status === 500, 5000, "koa to retire the feed");
  const one = await f.app.subscribeJob(f.id);
  const epoch = (await one.until(isReset)).epoch;
  assert.notEqual(epoch, oldEpoch);
  const two = await f.app.subscribeJob(f.id);
  await pollUntil(() => received(two.records()) === "hello\n", 5000, "the output arrives");
  one.close();
  const resumed = await f.app.subscribeJob(f.id, { epoch, after: 6 });
  await resumed.until(ofType("state"));
  assert.deepEqual(resumed.records().filter(isReset), [], "the first disconnect keeps the feed");
  two.close(); resumed.close();
  await pollUntil(async () => (await two.call('jobEarlier', { id: f.id, epoch, before: 6 })).status === 500, 5000, 'koa to retire the feed');
  const fresh = await f.app.subscribeJob(f.id, { epoch, after: 6 });
  assert.notEqual((await fresh.until(isReset)).epoch, epoch);
});
