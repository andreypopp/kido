import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, writeFile, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { once } from "node:events";
import { ofType } from "./koa-agent-fixture.ts";
import { APP_BUILD } from "./koa-assemble.ts";
import { follow, queueFeed, send, type Subscriber } from "./koa-feed.ts";
import { realFixture, stopChild } from "./koa-program-fixture.ts";
test('run reads bind to the named view, session, epoch and revision', async t => {
  const app = await realFixture(t, { replies: [{ reasoning: 'private thought', text: 'Read **the words**.' }] });
  const state = await app.until(ofType('state', record => record.life.type === 'ready'));
  assert.equal((await app.post('prompt', { text: 'Read it', mode: 'prompt', attachments: [] })).status, 200);
  const record = await app.until(ofType('item', record => record.item.kind === 'work'));
  assert.equal(record.item.kind, 'work');
  const reset = app.records().findLast(record => record.type === 'reset'); assert.ok(reset);
  const resumed = await app.subscribe(state.view.id, { epoch: reset.epoch, after: -1 });
  assert.deepEqual(await resumed.until(row => row.type === 'resume' || row.type === 'reset'), { type: 'resume', epoch: reset.epoch, after: -1 });
  const history = await (await fetch(app.url('history'))).json();
  assert.deepEqual(history.entries, ['Read it']);
  const rpcHistory = await app.call('koa-events/promptHistory', null, state.sessionId);
  assert.equal(rpcHistory.status, 200);
  assert.deepEqual(await rpcHistory.json(), history);
  const ref = { seq: record.item.seq, revision: record.item.revision };
  const request = { epoch: reset.epoch, view: state.view.id, topic: 'all', refs: [ref] };
  assert.doesNotMatch(JSON.stringify(record), /private thought|the words/);
  const details = await app.post('runs', { ...request, type: 'details' });
  const body = await details.json();
  assert.equal(details.status, 200, JSON.stringify(body));
  assert.match(JSON.stringify(body), /private thought/);
  const found = await app.post('runs', { ...request, type: 'find', query: 'the words' });
  assert.equal(found.status, 200);
  assert.deepEqual(await found.json(), { type: 'find', epoch: reset.epoch, counts: [1] });
  const copied = await app.post('runs', { ...request, type: 'copy' });
  assert.equal(copied.status, 200);
  assert.match(JSON.stringify(await copied.json()), /the words/);
  for (const [body, status] of [
    [{ refs: [ref, ref] }, 400], [{ refs: [{ ...ref, part: 0 }] }, 400], [{ refs: [{ ...ref, through: ref.seq + 1 }] }, 400],
    [{ refs: [{ ...ref, revision: ref.revision + 1 }] }, 409], [{ epoch: 'expired' }, 409], [{ sessionId: 'expired' }, 409], [{ view: 'missing' }, 404],
  ] as const) assert.equal((await app.post('runs', { ...request, type: 'details', ...body })).status, status);
});

test('the removed metrics transport option is a usage error', async () => {
  const child = spawn(process.execPath, [resolve('../build/koa/share/koa/koa/koa.ts'), '--metrics-transport', 'rpc'], { env: { ...process.env, PATH: '' } });
  let error = '';
  child.stderr.on('data', bytes => { error += bytes; });
  const [code] = await once(child, 'close');
  assert.equal(code, 1);
  assert.match(error, /Unknown option '--metrics-transport'/);
});

test('the removed feed route returns 404', async t => {
  const app = await realFixture(t, { replies: [] });
  const response = await fetch(app.base + 'events');
  await response.body?.cancel();
  assert.equal(response.status, 404);
});

test("metrics are opt-in and record frame samples with stream counters", async t => {
  const off = await realFixture(t, { replies: [] });
  assert.equal((await off.post("metrics", { samples: [], observations: [] })).status, 404);
  assert.equal(off.records().some(record => record.type === "flush"), false);
  assert.doesNotMatch(await (await fetch(off.base)).text(), /<meta name="koa-metrics"/);
  const dir = await mkdtemp(join(tmpdir(), "koa-metrics-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "metrics.jsonl");
  const on = await realFixture(t, {replies: [], args: ["--metrics", file, "--metrics-mode", "frame"] });
  const flush = await on.until(ofType("flush"));
  assert.equal(typeof flush.t, "number");
  assert.ok(flush.bytes > 0);
  assert.match(await (await fetch(on.base)).text(), /<meta name="koa-metrics" content="frame">/);
  const samples = [{ t: flush.t, frame: flush.t + 12, bytes: 100, clockError: 0 }];
  assert.equal((await on.post("metrics", { samples, observations: [] })).status, 200);
  const record = JSON.parse((await readFile(file, "utf8")).trim());
  assert.deepEqual(record.samples, samples);
  assert.equal(record.type, "metrics");
  assert.equal(record.opens, 1); assert.equal(record.resets, 1); assert.equal(record.cursors, 0);
  assert.equal(record.caps, 0); assert.equal(record.subscribers, 1);
  assert.ok(record.bytes > 0); assert.ok(record.highWater > 0);
  assert.equal((await on.post("metrics", { samples: [{ t: flush.t, applied: flush.t + 1, bytes: 100, clockError: 0 }], observations: [{ type: "frame", at: 1, duration: 2, lex: 0, strays: 0, by: {} }] })).status, 200);
  assert.equal((await on.post("metrics", { samples: [{ t: "bad" }], observations: [] })).status, 400);
  assert.equal((await on.post("metrics", { samples: [], observations: [{ type: "bogus", at: 1 }] })).status, 400);
  await rm(file); await mkdir(file);
  assert.equal((await on.post("metrics", { samples, observations: [] })).status, 500);
  await rm(file, { recursive: true }); await writeFile(file, "");
  assert.equal((await on.post("metrics", { samples, observations: [] })).status, 200);
  assert.deepEqual(JSON.parse((await readFile(file, "utf8")).trim()).samples, samples);
});

test('wrong RPC stream arities do not open a feed', async t => {
  const dir = await mkdtemp('/tmp/koa-rpc-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'metrics');
  const app = await realFixture(t, { replies: [], args: ['--metrics', file] });
  await app.until(ofType('flush'));
  for (const parameters of [[null, null], [null, null, null, null]]) {
    const response = await fetch(app.base + `@rpc/koa-events/events?a=${encodeURIComponent(JSON.stringify(parameters))}&b=${encodeURIComponent(APP_BUILD)}`, { signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 200);
    assert.match(await response.text(), /^event: fail\ndata: {"message":"RPC events require a signal/);
    assert.equal((await app.post('metrics', { samples: [], observations: [] })).status, 200);
    const counters = JSON.parse((await readFile(file, 'utf8')).trim().split('\n').at(-1) ?? '{}');
    assert.equal(counters.opens, 1);
    assert.equal(counters.subscribers, 1);
  }
});

test('the program feed sends a burst of notices in order', async t => {
  const messages = Array.from({ length: 32 }, (_, i) => `burst ${i}: ${'é'.repeat(300)}`);
  const app = await realFixture(t, {
    replies: [],
    extensions: { 'burst.ts': `export default function(pi) {
      pi.registerCommand('burst', { handler: async (_args, ctx) => {
        for (const text of ${JSON.stringify(messages)}) ctx.ui.notify(text, 'info');
      } });
    }` },
  });
  await app.until(ofType('state', record => record.life.type === 'ready'));
  assert.equal((await app.post('prompt', { text: '/burst', mode: 'prompt', attachments: [] })).status, 200);
  await app.until(ofType('item', ({ item }) => item.kind === 'notify' && item.text.text === messages.at(-1)));
  assert.deepEqual(app.records().flatMap(record => record.type === 'item' && record.item.kind === 'notify' && record.item.text.text.startsWith('burst ') ? [record.item.text.text] : []), messages);
});

test('a consumed reset no longer increases the cap of a stalled queue', () => {
  const listeners = new Set<Subscriber>(), signal = new AbortController();
  const counters = { bytes: 0, highWater: 0, caps: 0 };
  const stalled = queueFeed(signal.signal), current = queueFeed(signal.signal);
  try {
    for (const { subscriber } of [stalled, current]) follow(listeners, subscriber, 'root', true);
    const reset = JSON.stringify({ text: 'r'.repeat(2 * 1024 * 1024) });
    const record = JSON.stringify({ text: 'a'.repeat(64 * 1024) });
    send(stalled.subscriber, reset, 'reset', counters);
    send(stalled.subscriber, record, 'live', counters);
    assert.equal(counters.caps, 0);
    assert.equal(stalled.take(), reset);
    for (let i = 0; i < 16; i++) {
      for (const listener of listeners) send(listener, record, 'live', counters);
      assert.equal(current.take(), record);
    }
    assert.equal(counters.caps, 1);
    assert.deepEqual([...listeners], [current.subscriber]);
    let drained = 0;
    while (stalled.take() !== undefined) drained++;
    assert.equal(drained, 16);
  } finally {
    stalled.close(); current.close();
  }
});

test("metrics mode is explicit and requires metrics", async t => {
  for (const args of [["--metrics-mode", "frame"], ["--metrics-mode", "invalid"]]) {
    const child = spawn(process.execPath, [resolve('../build/koa/share/koa/koa/koa.ts'), ...args], { env: { ...process.env, PATH: '' } });
    const close = once(child, "close");
    t.after(() => stopChild(child, close));
    let error = "";
    child.stderr.on("data", bytes => { error += bytes; });
    const [code] = await close;
    assert.equal(code, 1);
    assert.match(error, args[1] === "frame" ? /--metrics-mode requires --metrics/ : /--metrics-mode requires applied, frame or probe/);
  }
});

