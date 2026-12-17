import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, writeFile, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { once } from "node:events";
import { Readable } from "node:stream";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { ofType, pollUntil, sse } from "./koa-agent-fixture.ts";
import { APP_BUILD } from "./koa-assemble.ts";
import type { FeedCursor } from "./koa-records.ts";
import { follow, queueFeed, responseFeed, send, type Subscriber } from "./koa-feed.ts";
import { realFixture, stopChild } from "./koa-program-fixture.ts";
test('run reads bind to the named view, session, epoch and revision', async t => {
  const app = await realFixture(t, { replies: [{ reasoning: 'private thought', text: 'Read **the words**.' }] });
  const state = await app.until(ofType('state', record => record.life.type === 'ready'));
  assert.equal((await app.post('prompt', { text: 'Read it', mode: 'prompt', attachments: [] })).status, 200);
  const record = await app.until(ofType('item', record => record.item.kind === 'work'));
  assert.equal(record.item.kind, 'work');
  const reset = app.records().findLast(record => record.type === 'reset'); assert.ok(reset);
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

test('SSE and RPC open and resume the same feed', async t => {
  const dir = await mkdtemp('/tmp/koa-parity-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const app = await realFixture(t, { replies: [{ text: 'reply' }], args: ['--metrics', join(dir, 'metrics'), '--metrics-transport', 'rpc'] });
  const state = await app.until(ofType('state', record => record.life.type === 'ready'));
  const from = app.count();
  assert.equal((await app.post('prompt', { text: 'prompt', mode: 'prompt', attachments: [] })).status, 200);
  await app.until(ofType('state', record => record.life.type === 'ready' && !record.turn), from);
  const html = await (await fetch(app.base)).text();
  assert.match(html, /<meta name="koa-feed" content="rpc">/);
  const instance = /<meta name="koa-instance" content="([^"]+)"/.exec(html)?.[1];
  assert.ok(instance);
  const rpc = (view: string | null, id: string, cursor: FeedCursor | null) =>
    `@rpc/koa-events/events?a=${encodeURIComponent(JSON.stringify([view, id, cursor]))}&b=${APP_BUILD}`;
  const controller = new AbortController();
  t.after(() => controller.abort());
  async function readInitial(path: string) {
    const response = await fetch(app.base + path, { signal: controller.signal });
    assert.equal(response.status, 200);
    const stream = sse(Readable.from(response.body ?? []));
    await stream.until(ofType('flush'));
    return stream.state.records.map(record => {
      if (record.type !== 'flush') return record;
      const { t: _stamp, bytes: _total, ...flush } = record;
      return flush;
    });
  }
  const cold = await readInitial(`events?koa=${instance}`);
  assert.deepEqual(await readInitial(rpc(null, instance, null)), cold);
  const reset = cold.find(record => record.type === 'reset');
  assert.ok(reset);
  const cursor = { epoch: reset.epoch, after: -1 };
  const resumed = await readInitial(`events?koa=${instance}&epoch=${cursor.epoch}&after=${cursor.after}`);
  assert.ok(resumed.some(record => record.type === 'resume'));
  assert.deepEqual(await readInitial(rpc(null, instance, cursor)), resumed);
  for (const [view, id, expected] of [['missing', instance, { type: 'view_gone', view: 'missing', parent: state.view.id }], [null, 'stale', { type: 'reload' }]] as const) {
    const path = `events?koa=${id}${view ? `&view=${view}` : ''}`;
    for (const request of [path, rpc(view, id, null)]) {
      const body = await (await fetch(app.base + request)).text();
      assert.deepEqual(JSON.parse(body.split('\n')[0].slice(6)), expected);
    }
  }
  const legacy = await (await fetch(app.url('history'))).json();
  const result = await fetch(app.base + '@rpc/koa-events/promptHistory', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-App-Build': APP_BUILD }, body: JSON.stringify([null, state.sessionId]),
  });
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), legacy);
  controller.abort();
  async function counters() {
    assert.equal((await app.post('metrics', { samples: [], observations: [] })).status, 200);
    return JSON.parse((await readFile(join(dir, 'metrics'), 'utf8')).trim().split('\n').at(-1) ?? '{}');
  }
  await pollUntil(async () => (await counters()).subscribers === 1, 5000, 'RPC and SSE parity connections closed');
  const before = await counters();
  for (const parameters of [[null, null], [null, null, null, null]]) {
    const response = await fetch(app.base + `@rpc/koa-events/events?a=${encodeURIComponent(JSON.stringify(parameters))}&b=${APP_BUILD}`, { signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 200);
    assert.match(await response.text(), /^event: fail\ndata: {"message":"RPC events require a signal/);
    const after = await counters();
    assert.equal(after.opens, before.opens);
    assert.equal(after.subscribers, 1);
  }
});

test('both feed subscribers count the same bytes for the same records', () => {
  const response = new ServerResponse(new IncomingMessage(new Socket()));
  const chunks: string[] = [];
  response.write = (chunk: string) => { chunks.push(chunk); return true; };
  const records = ['{"type":"reset","items":[]}', '{"text":"café"}'];
  const sse = { bytes: 0, highWater: 0, caps: 0 }, rpc = { bytes: 0, highWater: 0, caps: 0 };
  send(responseFeed(response), records, 'reset', sse);
  const controller = new AbortController();
  const queue = queueFeed(controller.signal);
  send(queue.subscriber, records, 'reset', rpc);
  queue.close();
  response.end();
  assert.equal(sse.bytes, Buffer.byteLength(chunks.join('')));
  assert.ok(sse.bytes > 0);
  assert.equal(rpc.bytes, sse.bytes);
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

