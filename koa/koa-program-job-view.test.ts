import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { selfPane, pollUntil, gatedCommand, ofType, sse } from "./koa-agent-fixture.ts";
import { webkit } from "playwright";
import { realFixture } from "./koa-program-fixture.ts";

type Reset = { type: "job-reset"; view: string; epoch: string; start: number; end: number; data: string };
type Append = { type: "job-append"; view: string; epoch: string; start: number; data: string };
const isReset = (record: { type: string }): record is Reset => record.type === "job-reset";
const isAppend = (record: { type: string }): record is Append => record.type === "job-append";
const text = (record: { data: string }) => Buffer.from(record.data, "base64").toString("utf8");
const received = (records: { type: string }[]) => records.flatMap(record => isReset(record) || isAppend(record) ? [text(record)] : []).join("");

async function viewing(t: TestContext, before = "hello\n", env: NodeJS.ProcessEnv = {}) {
  const aux = await mkdtemp(join(tmpdir(), "koa-job-view-test-"));
  t.after(() => rm(aux, { recursive: true, force: true }));
  const gate = join(aux, "gate");
  const output = join(aux, "before");
  await writeFile(output, before);
  const tools = [{ name: "async_bash", args: { topic: 'Work', command: `cat '${output}'; ${gatedCommand(gate, "", "bye\n", 1)}`, name: "one" } }];
  const app = await realFixture(t, { panes: [selfPane()], replies: [{ tools }, { text: "started" }], env: { KO_RUNTIME: "", ...env } });
  await app.post("prompt", { text: "run a job", mode: "prompt", attachments: [] });
  const statuses = async () => (await app.statusRevisions()).flatMap(revision => revision.status.records);
  await pollUntil(async () => (await statuses()).some(r => r.id.includes("/j/")), 10000, "the job record");
  const record = (await statuses()).find(r => r.id.includes("/j/"))?.id ?? "";
  const id = record.slice(record.lastIndexOf("/j/") + 3);
  let seq = 0;
  const select = (target: string) => app.feed({ id: `select-${++seq}-xxxxxx`, kind: "select", text: target });
  const close = (target: string) => app.feed({ id: `close-${++seq}-xxxxxx`, kind: "close", text: target });
  const states = () => app.records().filter(ofType("state"));
  return { app, aux, gate, record, id, select, close, statuses, states, release: () => writeFile(gate, "") };
}

test("selecting a job record shows the job: its state, then its tail, with no float", { timeout: 30000 }, async t => {
  const f = await viewing(t);
  await f.select(f.record);
  const state = await f.app.until(ofType("state", record => record.view.type === "job"));
  assert.equal(state.view.id, f.id);
  assert.deepEqual(state.view.path.map(entry => [entry.type, entry.name]).at(-1), ["job", "one"]);
  assert.equal(state.view.path.length, 2);
  assert.equal(state.view.path[0]?.type, "agent");
  assert.ok(state.view.type === "job");
  assert.equal(state.view.job.name, "one");
  const reset = await f.app.until(isReset);
  assert.equal(reset.view, f.id);
  assert.equal(reset.start, 0);
  await pollUntil(() => received(f.app.records()) === "hello\n", 5000, "the output arrives");
  assert.equal((await f.app.apiCalls()).some(call => call.method === "PUT" && call.path === "/layout"), false);
  assert.equal(JSON.stringify(f.app.records()).includes('"type":"focus"'), false);
  const before = f.app.count();
  await f.select(f.record);
  await f.select("");
  await f.app.until(ofType("state", record => record.view.type === "root" && f.app.records().indexOf(record) > f.app.records().indexOf(state)));
  assert.equal(f.app.records().slice(before).filter(isReset).length, 0);
});


test("output of a job that does not stream still reaches the viewer, and earlier history reads the log", { timeout: 30000 }, async t => {
  const f = await viewing(t, "x".repeat(70000) + "\n");
  await f.select(f.record);
  const reset = await f.app.until(isReset);
  assert.equal(reset.end, 70001);
  assert.equal(reset.end - reset.start, 65536);
  const response = await f.app.post("job/earlier", { id: f.id, epoch: reset.epoch, before: reset.start });
  assert.equal(response.status, 200);
  const chunk: { start: number; end: number; data: string } = await response.json();
  assert.deepEqual([chunk.start, chunk.end], [0, reset.start]);
  assert.equal((await f.app.post("job/earlier", { id: f.id, epoch: "stale", before: 5 })).status, 409);
});


test("a job view takes no agent action: abort and prompts are refused, and a view switch returns to the agent", { timeout: 30000 }, async t => {
  const f = await viewing(t);
  await f.select(f.record);
  await f.app.until(isReset);
  assert.equal((await f.app.post("abort")).status, 409);
  assert.equal((await f.app.post("prompt", { text: "hi", mode: "prompt", attachments: [] })).status, 409);
  const self = f.states().at(0)?.view.id ?? "";
  assert.equal((await f.app.post("view", { type: 'record', id: self })).status, 200);
  await f.app.until(ofType("state", record => record.view.type === "root" && f.app.records().indexOf(record) > f.app.records().findIndex(isReset)));
  assert.equal((await f.app.post("view", { type: 'record', id: f.id })).status, 200);
  await pollUntil(async () => f.app.records().filter(isReset).length === 2, 5000, "the job opens again");
});


test("a reconnect with a byte cursor catches up from the log in bounded steps and then from the tail, without a gap", { timeout: 30000 }, async t => {
  const f = await viewing(t, "y".repeat(200000) + "\n");
  await f.select(f.record);
  const reset = await f.app.until(isReset);
  const controller = new AbortController();
  t.after(() => controller.abort());
  const response = await fetch(f.app.base + `events?epoch=${encodeURIComponent(reset.epoch)}&after=0`, { signal: controller.signal });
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

test("a job end removes its record and topic row and moves selected and named views to the root", { timeout: 30000 }, async t => {
  const f = await viewing(t);
  const root = await f.app.until(ofType("state", record => "children" in record && record.view.type === "root" && !!record.children?.some(child => child.id === f.record)));
  await pollUntil(async () => (await f.app.statusRevisions()).at(-1)?.status.records.some(record => record.id === f.record) ?? false);
  const revisions = (await f.app.statusRevisions()).length;
  const named = await f.app.subscribe(f.id);
  await named.until(isReset);
  await f.select(f.record);
  await f.app.until(ofType("state", record => record.view.type === "job"));
  const cursor = f.app.count();
  await f.release();
  const back = await f.app.until(ofType("state", record => "children" in record && record.view.type === "root" && !record.children?.some(child => child.id === f.record)), cursor);
  assert.equal(back.view.id, root.view.id);
  assert.deepEqual(await named.until(ofType("view_gone")), { type: "view_gone", view: f.id, parent: root.view.id });
  await pollUntil(async () => !(await f.app.statusRevisions()).at(-1)?.status.records.some(record => record.id === f.record));
  const changes = (await f.app.statusRevisions()).slice(revisions);
  const removal = changes.findIndex(revision => !revision.status.records.some(record => record.id === f.record));
  assert.ok(removal >= 0);
  assert.ok(changes.slice(removal).every(revision => !revision.status.records.some(record => record.id === f.record)));
  assert.equal((await f.app.post("view", { type: 'record', id: f.id })).status, 409);
});

for (const action of ['job/stop', 'sidebar close'] as const) test(`${action} stops a selected job and returns to the root without its record`, { timeout: 30000 }, async t => {
  const f = await viewing(t), root = (await f.app.until(ofType('state', record => record.view.type === 'root' && !!record.view.id))).view.id;
  await f.select(f.record);
  await f.app.until(isReset);
  const cursor = f.app.count();
  if (action === 'job/stop') assert.equal((await f.app.post('job/stop', { id: f.id })).status, 200);
  else await f.close(f.record);
  const back = await f.app.until(ofType('state', record => record.view.type === 'root' && !record.jobs.includes(f.id)), cursor);
  assert.equal(back.view.id, root);
  await pollUntil(async () => !(await f.app.statusRevisions()).at(-1)?.status.records.some(record => record.id === f.record), 5000, 'the stopped job record is removed');
  assert.equal((await f.app.post('view', { type: 'record', id: f.id })).status, 409);
});

test("a transcript job card loses its open link when the job ends", { timeout: 30000 }, async t => {
  const f = await viewing(t);
  const browser = await webkit.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.goto(f.app.base);
  await page.locator("#items .transcript-run > .ko-run-line").first().click();
  await page.locator(".step .ko-run-line").filter({ hasText: "job one" }).first().click();
  const link = page.locator('[data-job="' + f.id + '"]').first();
  await link.waitFor({ state: "visible", timeout: 5000 });
  assert.equal(await link.isVisible(), true);
  await f.release();
  await link.waitFor({ state: "hidden", timeout: 5000 });
  assert.equal(await link.isVisible(), false);
});



test("two named viewers of a job share its feed and keep its output across the pane's switches", { timeout: 30000 }, async t => {
  const f = await viewing(t);
  const one = await f.app.subscribe(f.id), two = await f.app.subscribe(f.id);
  assert.deepEqual([one.status, two.status], [200, 200]);
  assert.equal((await one.until(isReset)).epoch, (await two.until(isReset)).epoch);
  const named = await one.until(ofType("state", record => record.view.type === "job"));
  assert.equal(named.view.id, f.id);
  assert.equal("edit" in named, false);
  await pollUntil(() => received(one.records()) === "hello\n" && received(two.records()) === "hello\n", 5000, "the output arrives in both");
  await f.select(f.record);
  await f.app.until(ofType("state", record => record.view.type === "job"));
  const mark = f.app.count();
  await f.select("");
  await f.app.until(ofType("state", record => record.view.type === "root"), mark);
  await f.release();
  await pollUntil(() => received(one.records()) === "hello\nbye\n" && received(two.records()) === "hello\nbye\n", 5000, "the rest arrives in both");
  assert.deepEqual([one.records().filter(isReset).length, two.records().filter(isReset).length], [1, 1]);
  assert.equal(one.records().filter(ofType("state")).at(-1)?.view.type, "job");
});

test("a job feed lives while a viewer or the pane's selection holds it, and a new feed has a new epoch", { timeout: 30000 }, async t => {
  const f = await viewing(t);
  const one = await f.app.subscribe(f.id), two = await f.app.subscribe(f.id);
  const epoch = (await one.until(isReset)).epoch;
  await pollUntil(() => received(two.records()) === "hello\n", 5000, "the output arrives");
  one.close();
  const resumed = await f.app.subscribe(f.id, `&epoch=${epoch}&after=6`);
  await resumed.until(ofType("state"));
  assert.deepEqual(resumed.records().filter(isReset), [], "the first disconnect keeps the feed");
  await f.select(f.record);
  assert.equal((await f.app.until(isReset)).epoch, epoch, "the selection shares the feed of the viewers");
  two.close(); resumed.close();
  const kept = await f.app.subscribe(f.id, `&epoch=${epoch}&after=6`);
  await kept.until(ofType("state"));
  assert.deepEqual(kept.records().filter(isReset), [], "the selection keeps the feed without viewers");
  kept.close();
  await f.select("");
  await pollUntil(async () => {
    const probe = await f.app.subscribe(f.id);
    const reset = await probe.until(isReset);
    probe.close();
    return reset.epoch !== epoch;
  }, 5000, "a new epoch after the last holder went");
});

test("the last disconnect of a viewer of an unselected job retires its feed", { timeout: 30000 }, async t => {
  const f = await viewing(t);
  const one = await f.app.subscribe(f.id);
  const epoch = (await one.until(isReset)).epoch;
  await pollUntil(() => received(one.records()) === "hello\n", 5000, "the output arrives");
  one.close();
  await pollUntil(async () => (await one.post("job/earlier", { id: f.id, epoch, before: 6 })).status === 409, 5000, "koa to retire the feed");
  const again = await f.app.subscribe(f.id);
  assert.notEqual((await again.until(isReset)).epoch, epoch);
});
