import { test } from "node:test";
import { fakeBrowserPath } from '../webview/app/app-fixture.ts';
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, writeFile, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { ofType } from "./koa-agent-fixture.ts";
import { share } from "./koa-build-fixture.ts";
import { follow, queueFeed, send, type Subscriber } from "./koa-feed.ts";
import { allNotices, sessionWithTopic, waitNotice } from './testdata/row-assertions.ts';
import { realFixture, rpcUrl, stopChild } from "./koa-program-fixture.ts";
test('run reads bind to the named view, session, epoch and revision', async t => {
  const app = await realFixture(t, { replies: [{ reasoning: 'private thought', text: 'Read **the words**.' }] });
  const state = await app.until(ofType('state', record => record.life.type === 'ready'));
  const start = app.count();
  assert.equal((await app.call('prompt', { text: 'Read it', mode: 'prompt', attachments: [] })).status, 200);
  const record = await app.until(ofType('rows', value => value.changes.some(change => change.rows.some(row => row.kind === 'run' && row.parts.some(part => part.type === 'ref')))));
  const ref = record.changes.flatMap(change => change.rows.flatMap(row => row.kind === 'run'
    ? row.parts.flatMap(part => part.type === 'ref' ? [part.ref] : []) : []))[0];
  assert.ok(ref);
  const reset = app.records().findLast(record => record.type === 'reset'); assert.ok(reset);
  const active = await app.until(ofType('state', value => !!value.turn), start);
  await app.until(ofType('state', value => !value.turn), app.records().indexOf(active) + 1);
  const scope = record.changes.find(change => change.rows.some(row => row.kind === 'run'))?.scope;
  assert.ok(scope);
  const top = await app.call('rows', { type: 'top', scope }); assert.equal(top.status, 200);
  const { version } = await top.json();
  const resumed = await app.subscribe(state.view.id, { epoch: reset.epoch, version });
  assert.deepEqual(await resumed.until(row => row.type === 'resume' || row.type === 'reset'), { type: 'resume', epoch: reset.epoch, version });
  const history = await (await app.call('history', { topic: 'all' })).json();
  assert.deepEqual(history.entries, ['Read it']);
  const request = { epoch: reset.epoch, view: state.view.id, topic: 'all', refs: [ref] };
  assert.doesNotMatch(JSON.stringify(record.changes.flatMap(change => change.rows.filter(row => row.kind === 'run'))), /private thought|the words/);
  const details = await app.call('runs', { ...request, type: 'details' });
  const body = await details.json();
  assert.equal(details.status, 200, JSON.stringify(body));
  assert.match(JSON.stringify(body), /private thought/);
  const found = await app.call('runs', { ...request, type: 'find', query: 'the words' });
  assert.equal(found.status, 200);
  assert.deepEqual(await found.json(), { type: 'find', epoch: reset.epoch, counts: [1] });
  const copied = await app.call('runs', { ...request, type: 'copy' });
  assert.equal(copied.status, 200);
  assert.match(JSON.stringify(await copied.json()), /the words/);
  for (const [body, message, data] of [
    [{ refs: [ref, ref] }, 'Invalid run address'],
    [{ refs: [{ ...ref, part: 0 }] }, 'Invalid run address'],
    [{ refs: [{ ...ref, revision: ref.revision + 1 }] }, 'The transcript changed', { kind: 'stale' }],
    [{ epoch: 'expired' }, 'The transcript changed', { kind: 'stale' }],
    [{ sessionId: 'expired' }, 'pi session changed', { kind: 'stale' }],
    [{ view: 'missing' }, 'that view is gone', { kind: 'view_gone', view: 'missing' }],
  ] as const) {
    const refused = await app.call('runs', { ...request, type: 'details', ...body });
    assert.equal(refused.status, 500);
    assert.deepEqual(await refused.json(), data ? { message, data } : { message });
  }
});

test('RPC refusals distinguish a stale session from a gone view', async t => {
  const app = await realFixture(t, { replies: [] });
  const state = await app.until(ofType('state', record => record.life.type === 'ready'));
  const stale = await app.call('abort', { sessionId: 'stale', target: 'turn' });
  assert.equal(stale.status, 500);
  assert.deepEqual(await stale.json(), { message: 'pi session changed', data: { kind: 'stale' } });
  const gone = await app.call('abort', { sessionId: state.sessionId, view: 'missing', target: 'turn' });
  assert.equal(gone.status, 500);
  assert.deepEqual(await gone.json(), { message: 'that view is gone', data: { kind: 'view_gone', view: 'missing' } });
});

test('the removed metrics transport option is a usage error', async () => {
  const child = spawn(process.execPath, [join(share, 'server.js'), '--metrics-transport', 'rpc'], { env: { ...process.env, PATH: '' } });
  let error = '';
  child.stderr.on('data', bytes => { error += bytes; });
  const [code] = await once(child, 'close');
  assert.equal(code, 124);
  assert.match(error, /Unknown option: --metrics-transport/);
});

test('the removed feed route returns 404', async t => {
  const app = await realFixture(t, { replies: [] });
  const response = await fetch(app.base + 'events');
  await response.body?.cancel();
  assert.equal(response.status, 404);
});

const lastMetrics = async (file: string) => (await readFile(file, 'utf8')).split('\n').slice(0, -1)
  .map(line => JSON.parse(line)).findLast(record => record.type === 'metrics');

test("metrics are opt-in and record frame samples with stream counters", async t => {
  const off = await realFixture(t, { replies: [] });
  assert.equal((await off.call("metrics", { samples: [], observations: [] })).status, 500);
  assert.equal(off.records().some(record => record.type === "flush"), false);
  const first = off.records()[0]; assert.ok(first?.type === 'hello' && first.process);
  assert.equal(first.metrics, undefined);
  const dir = await mkdtemp(join(tmpdir(), "koa-metrics-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "metrics.jsonl");
  const on = await realFixture(t, {replies: [], args: ["--metrics", file], env: { KOA_METRICS_MODE: "frame" } });
  assert.equal((await on.call('prompt', { text: '!true', mode: 'prompt', attachments: [] })).status, 200);
  const flush = await on.until(ofType('flush'));
  assert.equal(typeof flush.t, "number");
  assert.ok(flush.bytes > 0);
  const hello = on.records()[0]; assert.ok(hello?.type === 'hello' && hello.process);
  assert.equal(hello.metrics, 'frame');
  const samples = [{ t: flush.t, frame: flush.t + 12, bytes: 100, clockError: 0 }];
  assert.equal((await on.call("metrics", { samples, observations: [] })).status, 200);
  const record = await lastMetrics(file);
  assert.deepEqual(record.samples, samples);
  assert.equal(record.type, "metrics");
  assert.equal(record.opens, 1); assert.equal(record.resets, 1); assert.equal(record.cursors, 0);
  assert.equal(record.caps, 0); assert.equal(record.subscribers, 1);
  assert.ok(record.bytes > 0); assert.ok(record.highWater > 0);
  assert.equal((await on.call("metrics", { samples: [{ t: flush.t, applied: flush.t + 1, bytes: 100, clockError: 0 }], observations: [{ type: "frame", at: 1, duration: 2, lex: 0, strays: 0, by: {} }] })).status, 200);


  for (const invalid of [{ samples: Array(51).fill(samples[0]), observations: [] }, { samples: [], observations: Array(201).fill({ type: 'nodes', at: 1, count: 1 }) }]) {
    const refused = await on.call('metrics', invalid);
    assert.equal(refused.status, 500);
    assert.deepEqual(await refused.json(), { message: 'Invalid metrics' });
  }
  await rm(file); await mkdir(file);
  assert.equal((await on.call("metrics", { samples, observations: [] })).status, 500);
  await rm(file, { recursive: true }); await writeFile(file, "");
  assert.equal((await on.call("metrics", { samples, observations: [] })).status, 200);
  assert.deepEqual((await lastMetrics(file)).samples, samples);
});

test('excess RPC stream arguments do not open a feed', async t => {
  const dir = await mkdtemp('/tmp/koa-rpc-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'metrics');
  const app = await realFixture(t, { replies: [], args: ['--metrics', file] });
  const response = await fetch(rpcUrl(app.base, 'koa-events/events', [null, null, null]), { signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'event: fail\ndata: {"message":"Invalid RPC stream arguments"}\n\n');
  assert.equal((await app.call('metrics', { samples: [], observations: [] })).status, 200);
  const counters = await lastMetrics(file);
  assert.equal(counters.opens, 1);
  assert.equal(counters.subscribers, 1);
});

test('the program feed sends a burst of notices in order', async t => {
  const messages = Array.from({ length: 32 }, (_, i) => `burst ${i}: ${'é'.repeat(300)}`);
  const app = await realFixture(t, {
    replies: [], setup: sessionWithTopic,
    extensions: { 'burst.ts': `export default function(pi) {
      pi.registerCommand('burst', { handler: async (_args, ctx) => {
        for (const text of ${JSON.stringify(messages)}) ctx.ui.notify(text, 'info');
      } });
    }` },
  });
  await app.until(ofType('state', record => record.life.type === 'ready'));
  assert.equal((await app.call('prompt', { text: '/burst', mode: 'prompt', attachments: [] })).status, 200);
  await waitNotice(app, row => row.content.type === 'text' && row.content.text === messages.at(-1));
  assert.deepEqual((await allNotices(app)).flatMap(row => row.content.type === 'text' && row.content.text.startsWith('burst ') ? [row.content.text] : []), messages);
});

test('a consumed reset no longer increases the cap of a stalled queue', () => {
  const listeners = new Set<Subscriber>(), signal = new AbortController();
  const counters = { bytes: 0, highWater: 0, caps: 0 };
  const stalled = queueFeed(signal.signal), current = queueFeed(signal.signal);
  try {
    for (const { subscriber } of [stalled, current]) follow(listeners, subscriber, 'root');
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
  const dir = await mkdtemp(join(tmpdir(), 'koa-metrics-mode-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const mode of ["frame", "invalid"]) {
    const child = spawn(process.execPath, [join(share, 'server.js')], { env: { PATH: fakeBrowserPath(dir, ''), KOA_METRICS_MODE: mode } });
    child.stdout.resume();
    const close = once(child, "close");
    t.after(() => stopChild(child, close));
    let error = "";
    child.stderr.on("data", bytes => { error += bytes; });
    const [code] = await close;
    assert.equal(code, 124);
    assert.match(error, mode === "frame" ? /KOA_METRICS_MODE requires --metrics/ : /KOA_METRICS_MODE requires applied, frame or probe/);
  }
});

