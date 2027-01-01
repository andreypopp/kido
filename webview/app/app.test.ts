import assert from "node:assert/strict";
import { once } from "node:events";
import { openAsBlob } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { bytes, call, onProgress, RpcError as ClientError, TransportError, stream, upload, url } from "./client.ts";
import { dispatcher, encoded, person, refresh, register, rpcAdmission, serve, type Module, type RpcTree } from "./server.ts";
import { RpcError, type Upload } from "./types.ts";
import { onVoice, type Voice } from "./voice.ts";

const build = "test";
const maxBody = 'é'.repeat(((1 << 20) - 4) / 2);
const targetPrefix = '/@rpc/fixture/values?a=%5B%22', targetSuffix = '%22%5D&b=test';
const maxTarget = 'x'.repeat(8192 - targetPrefix.length - targetSuffix.length);
Object.defineProperty(globalThis, "__APP_BUILD__", { value: build });

test("a served build swap aborts an upload before refusing its next chunk", async t => {
  const dir = await mkdtemp("/tmp/app-upload-swap-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "index.html"), manifest = join(dir, "build.json"), server = "unchanged";
  await writeFile(path, "<p>initial</p>");
  await writeFile(manifest, JSON.stringify({ build: "old", server }));
  const aborted = Promise.withResolvers<void>();
  register({ fixture: { calls: { put: { values: 1, async run(source: Upload, signal: AbortSignal) {
    signal.addEventListener("abort", () => aborted.resolve(), { once: true });
    const reader = source.stream().getReader();
    try { await reader.read(); } finally { reader.releaseLock(); }
  } } }, streams: {}, bytes: {} } }, { type: "bundle", name: "fixture", server }, pathToFileURL(path));
  const admission = rpcAdmission();
  admission.ready();
  const view = await serve({ target: "browser", env: process.env, tree: { admission, bindCall() {}, restarting: () => false, end() {}, voices: new Set() } });
  t.after(() => view.close());
  const id = "39d64382-e6e2-44e1-9a4f-377291313b76";
  const send = (target: string, type: string, body: string) => fetch(new URL(target, view.url), {
    method: "POST", headers: { "X-App-Build": "old", "Content-Type": type }, body, signal: AbortSignal.timeout(2000),
  });
  const opened = await send("/@rpc/fixture/put", "application/json", JSON.stringify({ call: id, uploads: [0], args: [{ name: "test.txt", size: 2, type: "" }] }));
  assert.deepEqual(await opened.json(), { next: 0 });
  await writeFile(path, "<p>changed</p>");
  await writeFile(manifest, JSON.stringify({ build: "new", server }));
  assert.equal(await refresh(), "page");
  const next = await send(`/@rpc/@upload/${id}/0?last=1`, "application/octet-stream", "ab");
  assert.equal(next.status, 409);
  assert.deepEqual(await next.json(), { reload: true });
  let asked = false;
  void view.asked.then(() => { asked = true; });
  await setImmediate();
  assert.equal(asked, false);
  assert.equal((await fetch(view.url!)).status, 200);
  await view.asked;
  const deadline = AbortSignal.timeout(1000);
  await Promise.race([aborted.promise, once(deadline, "abort").then(() => assert.fail("the old upload's signal did not abort"))]);
});

test("the dispatcher frames calls and streams and cancels a closed reader", async (t) => {
  const dir = await mkdtemp("/tmp/app-test-");
  const closed = Promise.withResolvers<void>();
  const stalled = Promise.withResolvers<void>();
  let pulls = 0, calls = 0, streams = 0;
  const multibyte = Array.from({ length: 32 }, (_, i) => `${i}:${'é'.repeat(300)}`);
  const { socketPath, server } = await rpcFixture(t, { fixture: { calls: {
    sum: { values: 2, async run(a: number, b: number) { calls++; return a + b; } },
    empty: { values: 0, async run() {} },
    length: { values: 1, async run(text: string) { return Buffer.byteLength(text); } },
    fail: { values: 0, async run() { throw new RpcError("bad call", 10); } },
  }, streams: {
    values: { values: 1, async *run(fail: boolean) {
      streams++;
      yield encoded("{ \"value\" : 1 }");
      if (fail) throw new RpcError("bad stream", 20);
      yield 2;
    } },
    burst: { values: 1, async *run(large: boolean) {
      if (large) yield* multibyte;
      else for (let i = 0; i < 32; i++) yield i;
    } },
    bulk: { values: 0, async *run() {
      const record = encoded(JSON.stringify('a'.repeat(1024 * 1024)));
      try {
        while (pulls < 16) {
          pulls++;
          yield record;
        }
      } finally {
        stalled.resolve();
      }
    } },
    watch: { values: 1, async *run(value = 1, signal?: AbortSignal) {
      assert(signal instanceof AbortSignal);
      try {
        yield value;
        await once(signal, "abort");
      } finally {
        assert.equal(signal.aborted, true);
        closed.resolve();
      }
    } },
  }, bytes: {} }, '@upload/photos': { calls: { view: { values: 0, async run() { return 'photo'; } } }, streams: {}, bytes: {} } }, dir);
  const burstWrites: number[] = [];
  server.prependListener('request', (req, res) => {
    if (!req.url?.startsWith('/@rpc/fixture/burst?')) return;
    res.write = new Proxy(res.write, {
      apply(write, receiver, args) {
        burstWrites.push(Buffer.byteLength(args[0]));
        return Reflect.apply(write, receiver, args);
      },
    });
  });
  assert.equal(await call('@upload/photos', 'view')(), 'photo');
  async function send(name: string, method: string, data?: string, id?: string) {
    const req = request({ socketPath, path: `/@rpc/fixture/${name}`, method, headers: id ? { "X-App-Build": id } : {} });
    const result = once(req, "response");
    req.end(data);
    const [res] = await result;
    res.setEncoding('utf8');
    let body = "";
    for await (const chunk of res) body += chunk;
    return [res.statusCode, body];
  }
  assert.deepEqual(await send("sum", "POST", "[2,3]", build), [200, "5"]);
  assert.deepEqual(await send("empty", "POST", "[]", build), [204, ""]);
  assert.deepEqual(await send("fail", "POST", "[]", build), [500, '{"message":"bad call","data":10}']);
  assert.deepEqual(await send("sum", "POST", "[]"), [400, ""]);
  assert.deepEqual(await send("sum", "POST", "[]", "old"), [409, '{"reload":true}']);
  assert.deepEqual(await send("sum?a=[]&b=test", "GET"), [405, ""]);
  assert.equal(calls, 1);
  assert.deepEqual(await send("values", "POST", "[]", build), [405, ""]);
  assert.deepEqual(await send("missing?a=[]&b=test", "GET"), [404, ""]);
  for (const query of ['b=test', 'a=not-json&b=test', 'a=%7B%7D&b=test']) {
    assert.deepEqual(await send(`values?${query}`, "GET"), [200, 'event: fail\ndata: {"message":"Invalid RPC stream arguments"}\n\n']);
  }
  assert.equal(streams, 0);
  assert.deepEqual(await send('length', 'POST', JSON.stringify([maxBody]), build), [200, String((1 << 20) - 4)]);
  assert.deepEqual(await send('length', 'POST', JSON.stringify([maxBody + 'é']), build), [413, '']);
  assert.equal((await send(`values?a=%5B%22${maxTarget}${targetSuffix}`, 'GET'))[0], 200);
  assert.deepEqual(await send(`values?a=%5B%22${maxTarget}x${targetSuffix}`, 'GET'), [414, '']);
  assert.deepEqual(await send("values?a=[false]&b=test", "GET"), [200, 'data: { "value" : 1 }\n\ndata: 2\n\nevent: end\ndata:\n\n']);
  const burst = Array.from({ length: 32 }, (_, i) => `data: ${i}\n\n`).join('');
  assert.deepEqual(await send('burst?a=[false]&b=test', 'GET'), [200, burst + 'event: end\ndata:\n\n']);
  assert.deepEqual(burstWrites, [Buffer.byteLength(burst)]);
  burstWrites.length = 0;
  const largeBurst = multibyte.map(value => `data: ${JSON.stringify(value)}\n\n`).join('');
  assert.deepEqual(await send('burst?a=[true]&b=test', 'GET'), [200, largeBurst + 'event: end\ndata:\n\n']);
  assert.ok(burstWrites.every(bytes => bytes <= 16 * 1024), `burst write sizes: ${burstWrites.join(', ')}`);
  assert.ok(burstWrites.length > 1, 'a burst over 16 KiB uses multiple writes');
  assert.deepEqual(await send("values?a=[true]&b=test", "GET"), [200, 'data: { "value" : 1 }\n\nevent: fail\ndata: {"message":"bad stream","data":20}\n\n']);
  assert.deepEqual(await send("values?a=[]&b=old", "GET"), [200, 'event: reload\ndata:\n\n']);
  const req = request({ socketPath, path: "/@rpc/fixture/watch?a=[]&b=test" });
  const result = once(req, "response");
  req.end();
  const [res] = await result;
  const [record] = await once(res, "data");
  assert.equal(record.toString(), "data: 1\n\n");
  req.destroy();
  await closed.promise;
  const slow = request({ socketPath, path: "/@rpc/fixture/bulk?a=[]&b=test" });
  const pending = once(slow, "response");
  slow.end();
  const [unread] = await pending;
  await once(unread, "readable");
  assert.ok(pulls > 0 && pulls < 16, `the server pulled ${pulls} values`);
  slow.destroy();
  await stalled.promise;
});

test("with --ko-watch a page which uses ko:app/data has 3 app streams", async (t) => {
  class Source extends EventTarget { close() {} }
  const flags = globalThis as { __koDevStream?: true; __koDataStream?: true };
  Object.defineProperty(globalThis, "EventSource", { configurable: true, value: Source });
  t.after(() => {
    delete flags.__koDevStream;
    delete flags.__koDataStream;
    Reflect.deleteProperty(globalThis, "EventSource");
  });
  flags.__koDevStream = flags.__koDataStream = true;
  const open = Array.from({ length: 3 }, () => stream("fixture", "values")()[Symbol.asyncIterator]());
  for (const iterator of open) void iterator.next();
  await assert.rejects(stream("fixture", "values")()[Symbol.asyncIterator]().next(), { message: /with --ko-watch.*has 3/ });
  for (const iterator of open) await iterator.return!();
});

test("client stream slots return on end, break, native error and abort", async (t) => {
  const opened: Source[] = [];
  class Source extends EventTarget {
    readonly url: string;
    closed = false;
    onmessage?: (event: MessageEvent<string>) => void;
    onerror?: () => void;
    constructor(url: string) { super(); this.url = url; opened.push(this); }
    close() { this.closed = true; }
  }
  Object.defineProperty(globalThis, "EventSource", { configurable: true, value: Source });
  t.after(() => Reflect.deleteProperty(globalThis, "EventSource"));
  const events = stream("fixture", "values");
  const anchors = Array.from({ length: 3 }, () => events()[Symbol.asyncIterator]());
  const pending = anchors.map(iterator => iterator.next());
  try {
    for (const reason of ['end', 'fail', 'break', 'abort', 'error', 'reload'] as const) {
      const abort = new AbortController();
      const reader = events(null, abort.signal)[Symbol.asyncIterator]();
      const next = reader.next();
      const source = opened.at(-1)!;
      assert.equal(source.url, '/@rpc/fixture/values?a=%5Bnull%5D&b=test');
      await assert.rejects(events()[Symbol.asyncIterator]().next(), { cause: { type: 'failed', status: undefined } });
      if (reason === 'break') {
        source.onmessage?.(new MessageEvent('message', { data: '3' }));
        assert.deepEqual(await next, { done: false, value: 3 });
        await reader.return?.();
      } else if (reason === 'fail') {
        source.dispatchEvent(new MessageEvent('fail', { data: '{"message":"failed","data":7}' }));
        await assert.rejects(next, (error: unknown) => error instanceof ClientError && error.message === "failed" && error.data === 7);
      } else if (reason === 'error') {
        const count = opened.length;
        source.onerror?.();
        await assert.rejects(next, { cause: { type: 'failed', status: undefined } });
        assert.equal(opened.length, count);
      } else if (reason === 'reload') {
        let reloaded = false;
        Object.defineProperty(globalThis, 'location', { configurable: true, value: { reload() { reloaded = source.closed; } } });
        t.after(() => Reflect.deleteProperty(globalThis, 'location'));
        source.dispatchEvent(new Event('reload'));
        await assert.rejects(next, { cause: { type: 'reload' } });
        assert.equal(reloaded, true);
      } else {
        if (reason === 'end') source.dispatchEvent(new Event('end'));
        else abort.abort();
        assert.equal((await next).done, true);
      }
      assert.equal(source.closed, true);
    }
    const count = opened.length;
    await assert.rejects(events(maxTarget + 'x')[Symbol.asyncIterator]().next(), { cause: { type: 'failed', status: undefined } });
    assert.equal(opened.length, count);
    const exact = events(maxTarget)[Symbol.asyncIterator]();
    const next = exact.next();
    assert.equal(opened.at(-1)?.url, targetPrefix + maxTarget + targetSuffix);
    await exact.return?.();
    assert.equal((await next).done, true);
  } finally {
    await Promise.all(anchors.map(iterator => iterator.return?.()));
    await Promise.all(pending);
  }
});

test("client call sends the signal outside the JSON arguments and reloads for a stale build", async (t) => {
  const controller = new AbortController();
  let reloaded = false;
  Object.defineProperty(globalThis, "location", { configurable: true, value: { reload() { reloaded = true; } } });
  t.after(() => Reflect.deleteProperty(globalThis, "location"));
  const fetch = t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    assert.equal(url, "/@rpc/fixture/value");
    assert.equal(options.signal, controller.signal);
    assert.equal(options.body, "[2]");
    return Response.json({ reload: true }, { status: 409 });
  });
  await assert.rejects(call("fixture", "value")(2, controller.signal), (error) => error instanceof TransportError && error.cause.type === "reload");
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(reloaded, true);
  fetch.mock.restore();
  reloaded = false;
  const stale = t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    assert.equal(options.body, "[]");
    return Response.json({ reload: true }, { status: url.endsWith("/missing") ? 404 : 409 });
  });
  for (const [name, status] of [["stale", 409], ["missing", 404]] as const) {
    await assert.rejects(call("fixture", name, { reload: false })(), { cause: { type: "failed", status } });
  }
  assert.equal(reloaded, false);
  stale.mock.restore();
  const sized = t.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => {
    assert.equal(Buffer.byteLength(String(options.body)), 1 << 20);
    return new Response(null, { status: 204 });
  });
  assert.equal(await call('fixture', 'value')(maxBody), undefined);
  await assert.rejects(call('fixture', 'value')(maxBody + 'é'), { cause: { type: 'failed', status: undefined } });
  assert.equal(sized.mock.callCount(), 1);
  sized.mock.restore();
  t.mock.method(globalThis, "fetch", async (url: string) => url.endsWith("/fail")
    ? Response.json({ message: "no", data: { code: 1 } }, { status: 500 })
    : new Response(null, { status: url.endsWith("/proxy500") ? 500 : 502 }));
  await assert.rejects(call("fixture", "fail")(), (error: unknown) => {
    assert(error instanceof ClientError);
    assert.equal(error.message, "no");
    assert.deepEqual(error.data, { code: 1 });
    return true;
  });
  for (const [name, status] of [["proxy500", 500], ["proxy502", 502]] as const) {
    await assert.rejects(call("fixture", name)(), (error: unknown) => {
      assert(error instanceof TransportError);
      assert.deepEqual(error.cause, { type: "failed", status });
      return true;
    });
  }
});

async function rpcFixture(t: import('node:test').TestContext, modules: Record<string, Module>, dir: string, idleMs?: number, tree?: RpcTree) {
  const socketPath = join(dir, 'http');
  const dispatch = dispatcher(modules, build, idleMs, tree);
  const server = createServer((req, res) => { if (!dispatch(req, res)) res.writeHead(404).end(); });
  server.listen(socketPath);
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(dir, { recursive: true });
  });
  await once(server, 'listening');
  const sent: string[] = [];
  async function send(path: string, init?: RequestInit): Promise<Response> {
    sent.push(path);
    const req = request({ socketPath, path, method: init?.method, headers: Object.fromEntries(new Headers(init?.headers)), signal: init?.signal ?? undefined });
    const incoming = once(req, 'response');
    req.end(init?.body);
    const [res] = await incoming as [import("node:http").IncomingMessage];
    const chunks: Buffer[] = [];
    for await (const chunk of res) chunks.push(chunk);
    return new Response(res.statusCode === 204 ? null : Buffer.concat(chunks), {
      status: res.statusCode, headers: Object.entries(res.headersDistinct).flatMap(([key, values]) => (values ?? []).map(value => [key, value])),
    });
  }
  t.mock.method(globalThis, 'fetch', send);
  return { send, sent, socketPath, server };
}

function limitUploadFetches(t: import('node:test').TestContext, send: (path: string, init?: RequestInit) => Promise<Response>) {
  let active = 0, peak = 0;
  const waiting: (() => void)[] = [];
  t.mock.method(globalThis, 'fetch', async (path: string, init?: RequestInit) => {
    if (path.endsWith('/abort')) return send(path, init);
    if (active === 2) await new Promise<void>(resolve => waiting.push(resolve));
    init?.signal?.throwIfAborted();
    peak = Math.max(peak, ++active);
    try { return await send(path, init); }
    finally { active--; waiting.shift()?.(); }
  });
  return () => peak;
}

test('upload can read its third argument first with only two fetch slots', { timeout: 5000 }, async t => {
  const { send } = await rpcFixture(t, { fixture: { calls: {
    reverse: { values: 3, async run(first: Upload, second: Upload, third: Upload) {
      const thirdText = await new Response(third.stream()).text();
      const firstText = await new Response(first.stream()).text();
      return thirdText + firstText + await new Response(second.stream()).text();
    } },
  }, streams: {}, bytes: {} } }, await mkdtemp('/tmp/app-slot-'));
  const peak = limitUploadFetches(t, send);
  const signal = AbortSignal.timeout(1000);
  const result = await upload('fixture', 'reverse', [0, 1, 2])(new Blob(['a']), new Blob(['b']), new Blob(['c']), signal)
    .catch(error => { if (signal.aborted) throw new Error('upload exceeded its deadline with two fetch slots'); throw error; });
  assert.equal(result, 'cab');
  assert.equal(peak(), 1);
});

test('only one upload call uses the two slots left by open streams', { timeout: 5000 }, async t => {
  const locked = Promise.withResolvers<void>();
  const sliced = Promise.withResolvers<void>();
  const read = Promise.withResolvers<void>();
  const order: (string | undefined)[] = [];
  const { send, sent } = await rpcFixture(t, { fixture: { calls: {
    owner: { values: 1, async run(first: Upload) {
      const value = await new Response(first.stream()).text();
      locked.resolve();
      return value;
    } },
    waiter: { values: 1, async run(first: Upload) {
      order.push(first.name);
      await locked.promise;
      return new Response(first.stream()).text();
    } },
  }, streams: {}, bytes: {} } }, await mkdtemp('/tmp/app-slot-budget-'));
  const peak = limitUploadFetches(t, send);
  const slow = new class extends Blob {
    override slice() {
      return new class extends Blob {
        override async arrayBuffer() {
          sliced.resolve();
          await read.promise;
          return super.arrayBuffer();
        }
      }(['a']);
    }
  }(['a']);
  const signal = AbortSignal.timeout(1500);
  const a = upload('fixture', 'owner', [0])(slow, signal);
  await sliced.promise;
  const waiter = upload('fixture', 'waiter', [0]);
  const b = waiter(new File(['b'], 'b'), signal);
  const queued = new AbortController();
  const skipped = assert.rejects(waiter(new Blob(['skipped']), queued.signal), { cause: { type: 'failed', status: undefined } });
  const c = waiter(new File(['c'], 'c'), signal);
  queued.abort();
  try { await skipped; }
  finally { read.resolve(); }
  assert.deepEqual(await Promise.all([a, b, c]), ['a', 'b', 'c']);
  assert.deepEqual(order, ['b', 'c']);
  assert.equal(peak(), 1);
  assert.deepEqual(sent.filter(path => path.startsWith('/@rpc/fixture/')), [
    '/@rpc/fixture/owner', '/@rpc/fixture/waiter', '/@rpc/fixture/waiter',
  ]);
  assert.equal(sent.some(path => path.endsWith('/abort')), false);
});

test('upload sends only requested bytes, reports progress, and handles concurrent readers and empty files', { timeout: 5000 }, async t => {
  const collecting = (input: Upload) => new Response(input.stream());
  const large = Buffer.alloc(2 * 768 * 1024 + 17, 7);
  large[768 * 1024] = 42;
  large[large.length - 1] = 123;
  const early = Promise.withResolvers<void>();
  const returnEarly = Promise.withResolvers<void>();
  const { sent, send } = await rpcFixture(t, { fixture: { calls: {
    reverse: { values: 3, async run(first: Upload, text: string, second: Upload) {
      assert.deepEqual(await collecting(second).bytes(), Uint8Array.of(9));
      assert.deepEqual(await collecting(first).bytes(), Uint8Array.from(large));
      return { name: first.name, type: first.type, size: first.size, text };
    } },
    early: { values: 1, async run(_first: Upload) { early.resolve(); await returnEarly.promise; return 7; } },
    empty: { values: 1, async run(first: Upload) { return (await collecting(first).bytes()).length; } },
    seven: { values: 7, async run(...inputs: Upload[]) {
      const values = await Promise.all(inputs.slice(0, 7).reverse().map(input => collecting(input).text()));
      return values.reverse().join('');
    } },
    partial: { values: 1, async run(first: Upload) {
      return (await first.stream().getReader().read()).value?.length;
    } },
    error: { values: 1, async run(_first: Upload) { throw new RpcError('upload failed', 9); } },
  }, streams: {}, bytes: {} } }, await mkdtemp('/tmp/app-upload-'));
  const first = new File([large], 'upload.bin', { type: 'application/octet-stream' });
  const second = new Blob([Uint8Array.of(9)]);
  const progress: number[] = [], secondProgress: number[] = [];
  onProgress(first, sent => progress.push(sent));
  onProgress(second, sent => secondProgress.push(sent));
  const chunkRequests = new Map([0, 2].map(position => [position, {
    entered: Promise.withResolvers<void>(), forward: Promise.withResolvers<void>(),
  }]));
  const fetch = t.mock.method(globalThis, 'fetch', async (path: string, init?: RequestInit) => {
    const position = /^\/@rpc\/@upload\/[^/]+\/(\d+)/.exec(path)?.[1];
    const gate = position === undefined ? undefined : chunkRequests.get(Number(position));
    if (gate) { gate.entered.resolve(); await gate.forward.promise; }
    return send(path, init);
  });
  const response = upload('fixture', 'reverse', [0, 2])(first, 'argument', second);
  try {
    await chunkRequests.get(2)!.entered.promise;
    assert.deepEqual(progress, []);
    assert.deepEqual(secondProgress, []);
    chunkRequests.get(2)!.forward.resolve();
    await chunkRequests.get(0)!.entered.promise;
    assert.deepEqual(progress, []);
    assert.deepEqual(secondProgress, [1]);
  } finally { for (const gate of chunkRequests.values()) gate.forward.resolve(); }
  assert.deepEqual(await response, { name: 'upload.bin', type: 'application/octet-stream', size: large.length, text: 'argument' });
  assert.deepEqual(progress, [768 * 1024, 2 * 768 * 1024, large.length]);
  fetch.mock.restore();

  const before = sent.length;
  const noBytes = upload('fixture', 'early', [0])(first);
  await early.promise;
  assert.deepEqual(sent.slice(before), ['/@rpc/fixture/early']);
  returnEarly.resolve();
  assert.equal(await noBytes, 7);
  assert.deepEqual(sent.slice(before).map(path => path.replace(/@upload\/[^/]+\//, '@upload/')), [
    '/@rpc/fixture/early', '/@rpc/@upload/result',
  ]);
  assert.equal(await upload('fixture', 'empty', [0])(new Blob()), 0);
  assert.equal(sent.at(-2)?.endsWith('/0?last=1'), true);
  const positions = [0, 1, 2, 3, 4, 5, 6];
  const firstOfSeven = sent.length;
  const seven = await upload('fixture', 'seven', [...positions].reverse())(...positions.map(n => new Blob([String(n)])));
  assert.equal(seven, '0123456');
  assert.deepEqual(sent.slice(firstOfSeven + 1, -1).map(path => Number(path.split('/').at(-1)?.split('?')[0])), positions);
  const beforePartial = sent.length;
  assert.equal(await upload('fixture', 'partial', [0])(first), 768 * 1024);
  assert.deepEqual(sent.slice(beforePartial).map(path => path.replace(/@upload\/[^/]+\//, '@upload/')), [
    '/@rpc/fixture/partial', '/@rpc/@upload/0', '/@rpc/@upload/result',
  ]);
  assert.equal((await send(sent.at(-1)!, { method: 'POST', headers: { 'X-App-Build': build } })).status, 410);
  await assert.rejects(upload('fixture', 'error', [0])(first), (error: unknown) => error instanceof ClientError && error.message === "upload failed" && error.data === 9);
});

test('the client cancels an in-flight request and posts abort before a stalled slice resolves', { timeout: 5000 }, async t => {
  const entered = Promise.withResolvers<void>();
  const read = Promise.withResolvers<void>();
  const launchedAbort = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const networkAborted = Promise.withResolvers<void>();
  const serverAborted = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const { send, sent } = await rpcFixture(t, { fixture: { calls: {
    wait: { values: 1, async run(_first: Upload, signal: AbortSignal) {
      entered.resolve();
      await once(signal, 'abort');
      serverAborted[0]!.resolve();
    } },
    receive: { values: 1, async run(first: Upload, signal: AbortSignal) {
      signal.addEventListener('abort', () => serverAborted[1]!.resolve(), { once: true });
      await first.stream().getReader().read();
    } },
  }, streams: {}, bytes: {} } }, await mkdtemp('/tmp/app-cancel-'));
  let aborts = 0;
  t.mock.method(globalThis, 'fetch', async (path: string, init?: RequestInit) => {
    if (path.endsWith('/abort')) launchedAbort[aborts++]?.resolve();
    try { return await send(path, init); }
    catch (error) {
      if (init?.signal?.aborted) networkAborted.resolve();
      throw error;
    }
  });
  const first = new AbortController();
  const cancelled = assert.rejects(upload('fixture', 'wait', [0])(new Blob(['x']), first.signal), { cause: { type: 'failed', status: undefined } });
  await entered.promise;
  first.abort();
  await Promise.all([cancelled, launchedAbort[0]!.promise, networkAborted.promise, serverAborted[0]!.promise]);
  const sliceStarted = Promise.withResolvers<void>();
  const blob = new class extends Blob {
    override slice() {
      return new class extends Blob {
        override async arrayBuffer() {
          sliceStarted.resolve();
          await read.promise;
          return super.arrayBuffer();
        }
      }(['x']);
    }
  }(['x']);
  const before = sent.length;
  const second = new AbortController();
  const stopped = assert.rejects(upload('fixture', 'receive', [0])(blob, second.signal), { cause: { type: 'failed', status: undefined } });
  await sliceStarted.promise;
  second.abort();
  try { await Promise.all([launchedAbort[1]!.promise, serverAborted[1]!.promise, stopped]); }
  finally { read.resolve(); }
  assert.equal(aborts, 2);
  assert.deepEqual(sent.slice(before).map(path => path.replace(/@upload\/[^/]+\//, '@upload/')), [
    '/@rpc/fixture/receive', '/@rpc/@upload/abort',
  ]);
});

test('upload admission rejects bad chunks, aborts closed requests, and expires unfetched results', { timeout: 5000 }, async t => {
  let aborted = Promise.withResolvers<void>();
  async function wait<T>(event: Promise<T>, stage: string) {
    const deadline = AbortSignal.timeout(1500);
    return Promise.race([event, once(deadline, 'abort').then(() => { throw new Error(`No event: ${stage}`); })]);
  }
  const mark = (signal: AbortSignal) => {
    const { resolve } = aborted;
    signal.addEventListener('abort', () => resolve(), { once: true });
  };
  const { send, server, socketPath } = await rpcFixture(t, { fixture: { calls: {
    receive: { values: 2, async run(first: Upload, _second: Upload, signal: AbortSignal) {
      mark(signal);
      return (await new Response(first.stream()).text()).length;
    } },
    stall: { values: 2, async run(first: Upload, second: Upload, signal: AbortSignal) {
      mark(signal);
      await second.stream().cancel();
      await new Response(first.stream()).text();
      if (!signal.aborted) await once(signal, 'abort');
    } },
    early: { values: 2, async run(_first: Upload, _second: Upload, signal: AbortSignal) { mark(signal); return 7; } },
  }, streams: {}, bytes: {} } }, await mkdtemp('/tmp/app-admit-'), 100);
  const headers = { 'X-App-Build': build };
  const post = (path: string, body?: string) => send(path, { method: 'POST', headers, body });
  async function open(method: string, size: number, decision: { next: number } | { done: true } = { next: 0 }) {
    aborted = Promise.withResolvers<void>();
    const id = crypto.randomUUID();
    const response = await post(`/@rpc/fixture/${method}`, JSON.stringify({
      call: id, args: [{ type: '', size }, { type: '', size: 2 }], uploads: [1, 0],
    }));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), decision);
    return `/@rpc/@upload/${id}`;
  }
  let target = await open('receive', 2);
  assert.equal((await post(`${target}/1?last=1`, 'xy')).status, 409);
  await wait(aborted.promise, 'unnamed position abort');
  assert.equal((await post(`${target}/result`)).status, 410);

  target = await open('receive', 2);
  assert.equal((await post(`${target}/0?last=1`, 'x')).status, 410);
  await wait(aborted.promise, 'wrong size abort');

  target = await open('receive', 1024 * 1024 + 1);
  assert.equal((await post(`${target}/0?last=1`, 'x'.repeat(1024 * 1024 + 1))).status, 413);
  await wait(aborted.promise, 'oversize abort');

  target = await open('receive', 2);
  const chunkArrived = Promise.withResolvers<void>();
  server.once('request', request => request.once('data', () => chunkArrived.resolve()));
  const req = request({ socketPath, path: `${target}/0?last=1`, method: 'POST', headers: { ...headers, 'Content-Length': 2 } });
  req.on('error', () => {});
  req.write('x');
  await wait(chunkArrived.promise, 'partial chunk arrival');
  req.destroy();
  await wait(aborted.promise, 'partial chunk disconnect abort');

  target = await open('stall', 1);
  const chunk = await post(`${target}/0?last=1`, 'x');
  assert.deepEqual(await chunk.json(), { done: true });
  const resultArrived = once(server, 'request');
  const pending = request({ socketPath, path: `${target}/result`, method: 'POST', headers });
  pending.on('error', () => {});
  pending.end();
  await wait(resultArrived, 'result request arrival');
  pending.destroy();
  await wait(aborted.promise, 'result disconnect abort');

  target = await open('early', 2, { done: true });
  await wait(aborted.promise, 'idle result expiry');
  assert.equal((await post(`${target}/result`)).status, 410);

  target = await open('receive', 2);
  await wait(aborted.promise, 'idle chunk expiry');
  assert.equal((await post(`${target}/0?last=1`, 'xy')).status, 410);
});

test('RPC arguments preserve undefined and refuse excess values', { timeout: 5000 }, async t => {
  let runs = 0;
  function value(a: string, b?: string, c = 'default') {
    runs++;
    return [a, b === undefined ? 'undefined' : b, c];
  }
  const { send } = await rpcFixture(t, { fixture: { calls: {
    value: { values: 3, async run(a: string, b?: string, c?: string) { return value(a, b, c); } },
    put: { values: 4, async run(a: string, b: string | undefined, file: Upload, c?: string) {
      assert.equal(await new Response(file.stream()).text(), 'upload');
      return value(a, b, c);
    } },
  }, streams: {
    events: { values: 3, async *run(a: string, b?: string, c?: string) { yield value(a, b, c); } },
  }, bytes: {
    file: { values: 3, async run(a: string, b?: string, c = 'default', signal?: AbortSignal) {
      assert(signal instanceof AbortSignal);
      return new Blob([JSON.stringify(value(a, b, c))]);
    } },
  } } }, await mkdtemp('/tmp/app-arguments-'));
  let target = '';
  class Source extends EventTarget {
    constructor(url: string) { super(); target = url; }
    close() {}
  }
  Object.defineProperty(globalThis, 'EventSource', { configurable: true, value: Source });
  t.after(() => Reflect.deleteProperty(globalThis, 'EventSource'));
  async function events(...args: unknown[]) {
    const reader = stream('fixture', 'events')(...args)[Symbol.asyncIterator]();
    const pending = reader.next();
    try { return await (await send(target)).text(); }
    finally { await reader.return?.(); await pending; }
  }
  const rpc = call('fixture', 'value');
  const file = bytes('fixture', 'file') as (a: string, b?: string, c?: string, signal?: AbortSignal) => Promise<Blob>;
  const put = upload('fixture', 'put', [2]);
  const source = new Blob(['upload']);
  const expected = ['a', 'undefined', 'c'];
  const refused = { cause: { type: 'failed', status: 400 } };
  await t.test('call', async () => {
    assert.deepEqual(await rpc('a', undefined, 'c'), expected);
    assert.deepEqual(await rpc('a'), ['a', 'undefined', 'default']);
    const before = runs;
    await assert.rejects(rpc('a', 'b', 'c', 'extra'), refused);
    for (const u of ['0', '3', '2,1', '1,1']) {
      assert.equal((await send(`/@rpc/fixture/value?u=${u}`, {
        method: 'POST', headers: { 'X-App-Build': build }, body: '["a",null,null]',
      })).status, 400, `u=${u}`);
    }
    assert.equal(runs, before);
  });
  await t.test('stream', async () => {
    assert.equal(await events('a', undefined, 'c'), `data: ${JSON.stringify(expected)}\n\nevent: end\ndata:\n\n`);
    const before = runs;
    assert.match(await events('a', 'b', 'c', 'extra'), /^event: fail\n/);
    assert.equal(runs, before);
  });
  await t.test('byte call and URL', async () => {
    assert.deepEqual(JSON.parse(await (await file('a', undefined, 'c')).text()), expected);
    assert.deepEqual(JSON.parse(await (await file('a')).text()), ['a', 'undefined', 'default']);
    assert.deepEqual(await (await send(url(file, 'a', undefined, 'c'))).json(), expected);
    const before = runs;
    await assert.rejects(bytes('fixture', 'file')('a', 'b', 'c', 'extra'), refused);
    assert.equal((await send(url(bytes('fixture', 'file'), 'a', 'b', 'c', 'extra'))).status, 400);
    assert.equal(runs, before);
  });
  await t.test('upload', async () => {
    assert.deepEqual(await put('a', undefined, source, 'c'), expected);
    const before = runs;
    await assert.rejects(put('a', 'b', source, 'c', 'extra'), refused);
    assert.equal(runs, before);
  });
});

const ana = { login: 'ana', name: 'Ana Lindström', owner: false };
const personHeader = { 'Ko-Person': Buffer.from(JSON.stringify(ana)).toString('latin1') };

test('a call, a stream, bytes and an upload get the person of the request', { timeout: 5000 }, async t => {
  let seen: unknown;
  const modules: Record<string, Module> = { fixture: {
    calls: {
      who: { values: 0, async run(signal: AbortSignal) { return person(signal) ?? null; } },
      put: { values: 1, async run(source: Upload, signal: AbortSignal) { void source; return person(signal); } },
    },
    streams: { watch: { values: 0, async *run(signal: AbortSignal) { yield person(signal); } } },
    bytes: { file: { values: 0, async run(signal: AbortSignal) { seen = person(signal); return new Blob([]); } } },
  } };
  const { send } = await rpcFixture(t, modules, await mkdtemp('/tmp/app-person-'));
  const post = (path: string, body: unknown, headers: Record<string, string> = personHeader) => send(path, {
    method: 'POST', headers: { 'X-App-Build': build, 'Content-Type': 'application/json', ...headers }, body: Buffer.from(JSON.stringify(body)),
  });
  assert.deepEqual(await (await post('/@rpc/fixture/who', [])).json(), ana);
  for (const headers of [{}, { 'Ko-Person': 'not JSON' }] as Record<string, string>[])
    assert.equal(await (await post('/@rpc/fixture/who', [], headers)).json(), null);
  assert.equal(await (await send(`/@rpc/fixture/watch?a=%5B%5D&b=${build}`, { headers: personHeader })).text(),
    `data: ${JSON.stringify(ana)}\n\nevent: end\ndata:\n\n`);
  assert.equal((await send(`/@rpc/fixture/file?a=%5B%5D&b=${build}`, { headers: personHeader })).status, 200);
  assert.deepEqual(seen, ana);
  const opened = await post('/@rpc/fixture/put', { call: '39d64382-e6e2-44e1-9a4f-377291313b77', uploads: [0], args: [{ size: 0, type: '' }] });
  assert.deepEqual(await opened.json(), { done: true });
  const result = await send('/@rpc/@upload/39d64382-e6e2-44e1-9a4f-377291313b77/result', { method: 'POST', headers: { 'X-App-Build': build } });
  assert.deepEqual(await result.json(), ana);
});

test('voice requests stream updates, refuse bad input and abort with their connection', { timeout: 5000 }, async t => {
  const admission = rpcAdmission();
  admission.ready();
  const bound = new Set<AbortSignal>();
  const { send, socketPath } = await rpcFixture(t, {}, await mkdtemp('/tmp/app-voice-'), undefined, { admission, bindCall: signal => bound.add(signal), restarting: () => false, end() {}, voices: new Set() });
  const context = '/@rpc/@voice/context?location=', ask = '/@rpc/@voice/request';
  const post = (body: unknown, type = 'application/json') => send(ask, { method: 'POST', headers: { 'Content-Type': type },
    body: typeof body === 'string' ? body : JSON.stringify(body) });
  assert.equal((await send(`${context}/`)).status, 404);
  assert.equal((await post({ location: '/', text: 'hello' })).status, 404);
  let aborted = Promise.withResolvers<void>();
  let speaker: unknown;
  async function hold(signal: AbortSignal) {
    assert.ok(bound.has(signal));
    await once(signal, 'abort');
    aborted.resolve();
  }
  const voice: Voice = {
    context(location, signal) {
      if (location === '/fail') throw new RpcError('no context', 5);
      return (async function* () { yield `at ${location}`; await hold(signal); })();
    },
    async *request(location, text, signal) {
      speaker = person(signal);
      yield { type: 'say', text };
      if (text === 'wait') await hold(signal);
      if (text === 'fail') throw new RpcError('no request', 6);
      yield { type: 'note', text: location, id: 'one' };
      yield { type: 'location', location: '/next' };
    },
  };
  onVoice(voice);
  assert.throws(() => onVoice(voice), /onVoice is already registered/);
  assert.equal(await (await post({ location: '/?a=1', text: 'go' })).text(),
    'data: {"type":"say","text":"go"}\n\ndata: {"type":"note","text":"/?a=1","id":"one"}\n\ndata: {"type":"location","location":"/next"}\n\nevent: end\ndata:\n\n');
  assert.equal(await (await post({ location: '/', text: 'fail' })).text(),
    'data: {"type":"say","text":"fail"}\n\nevent: fail\ndata: {"message":"no request","data":6}\n\n');
  assert.equal(await (await send(`${context}/fail`)).text(), 'event: fail\ndata: {"message":"no context","data":5}\n\n');
  const valid = { location: '/', text: 'hello' };
  await (await send(ask, { method: 'POST', headers: { 'Content-Type': 'application/json', ...personHeader }, body: Buffer.from(JSON.stringify(valid)) })).text();
  assert.deepEqual(speaker, ana);
  for (const [status, reply] of [
    [404, send('/@rpc/@voice/other')], [405, send(ask)], [405, send(`${context}/`, { method: 'POST' })],
    [400, send('/@rpc/@voice/context')], [400, send(context)], [400, send(`${context}/&location=/`)],
    [414, send(context + 'x'.repeat(8192))],
    [415, post(valid, 'text/plain')], [415, post(valid, 'application/jsonp')],
    [400, post('{')], [400, post('null')], [400, post({ location: '/' })], [400, post({ ...valid, location: '' })],
    [400, post({ ...valid, text: ' \n' })], [400, post({ ...valid, text: 1 })], [413, post({ ...valid, text: maxBody })],
  ] as const) assert.equal((await reply).status, status);
  for (const [path, method, body, data] of [
    [`${context}/a%3Fb`, 'GET', undefined, 'data: "at /a?b"\n\n'],
    [ask, 'POST', JSON.stringify({ location: '/', text: 'wait' }), 'data: {"type":"say","text":"wait"}\n\n'],
  ] as const) {
    aborted = Promise.withResolvers<void>();
    const req = request({ socketPath, path, method, headers: { 'Content-Type': 'application/json' } });
    const response = once(req, 'response');
    req.end(body);
    const [res] = await response;
    assert.equal(res.headers['content-type'], 'text/event-stream');
    const [record] = await once(res, 'data');
    assert.equal(record.toString(), data);
    req.destroy();
    await aborted.promise;
  }
  admission.stop();
  assert.equal((await send(`${context}/`)).status, 503);
  assert.equal((await post(valid)).status, 503);

  const dir = await mkdtemp('/tmp/app-voice-stop-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'index.html'), '');
  await writeFile(join(dir, 'build.json'), JSON.stringify({ build, server: build }));
  register({}, { type: 'bundle', name: 'fixture', server: build }, pathToFileURL(join(dir, 'index.html')));
  const live = rpcAdmission(); live.ready();
  const view = await serve({ target: 'browser', env: process.env, tree: { admission: live, bindCall: signal => bound.add(signal), restarting: () => false, end() {}, voices: new Set() } });
  aborted = Promise.withResolvers<void>();
  t.after(() => view.close());
  const open = request(new URL(`${context}/`, view.url));
  open.end();
  const [res] = await once(open, 'response');
  assert.equal(String((await once(res, 'data'))[0]), 'data: "at /"\n\n');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const closed = view.close();
  await assert.rejects(once(res, 'end'), { code: 'ECONNRESET' }, 'the stop closes the stream with no end and no fail, and needs no timer');
  await Promise.all([aborted.promise, closed]);
});

test('byte calls serve a file and ranges, and cancel a closed reader', { timeout: 5000 }, async t => {
  const dir = await mkdtemp('/tmp/app-bytes-');
  const cancelled = Promise.withResolvers<void>();
  const file = join(dir, 'data');
  await writeFile(file, '0123456789');
  const { send, sent, socketPath } = await rpcFixture(t, { fixture: { calls: { json: { values: 0, async run() {} } }, streams: {}, bytes: {
    data: { values: 0, async run() { return openAsBlob(file, { type: 'text/plain' }); } },
    named: { values: 0, async run() { return new File(['abc'], 'résumé.txt'); } },
    error: { values: 0, async run() { throw new RpcError('no file', 3); } },
    unreadable: { values: 0, async run() {
      return new class extends Blob {
        override stream() {
          return new ReadableStream<Uint8Array<ArrayBuffer>>({
            pull(controller) { controller.error(new RpcError('cannot read file', 4)); },
          });
        }
      }(['x']);
    } },
    slow: { values: 0, async run() {
      return new class extends Blob {
        override stream() {
          return new ReadableStream<Uint8Array<ArrayBuffer>>({
            start(controller) { controller.enqueue(new Uint8Array(1024)); },
            cancel() { cancelled.resolve(); },
          });
        }
      }([new Uint8Array(4096)]);
    } },
  } } }, dir);
  const data = bytes('fixture', 'data');
  const blob = await data();
  assert.equal(blob.type, 'text/plain');
  assert.equal(await blob.text(), '0123456789');
  assert.equal(url(data), sent[0]);
  const full = await send(url(data));
  for (const [key, value] of Object.entries({
    'content-length': '10', 'accept-ranges': 'bytes', 'x-content-type-options': 'nosniff',
    'content-security-policy': "sandbox; default-src 'none'", 'cache-control': 'no-store',
  })) assert.equal(full.headers.get(key), value);
  const named = await send(url(bytes('fixture', 'named')));
  assert.equal(named.headers.get('content-type'), 'application/octet-stream');
  assert.equal(named.headers.get('content-disposition'), `inline; filename="r_sum_.txt"; filename*=UTF-8''r%C3%A9sum%C3%A9.txt`);
  for (const [range, rangeResult, value] of [
    ['Bytes=2-4', 'bytes 2-4/10', '234'], ['bytes=8-', 'bytes 8-9/10', '89'], ['bytes=-3', 'bytes 7-9/10', '789'],
  ]) {
    const res = await send(url(data), { headers: { range } });
    assert.equal(res.status, 206);
    assert.equal(res.headers.get('content-range'), rangeResult);
    assert.equal(await res.text(), value);
  }
  assert.equal((await send(url(data), { headers: { range: 'bytes=100-' } })).status, 416);
  assert.equal((await send(url(data), { headers: { range: 'bytes=0-1,3-4' } })).status, 200);
  assert.equal((await send('/@rpc/fixture/json?a=[]&b=test')).status, 405);
  assert.equal((await send('/@rpc/fixture/data?a=bad&b=test')).status, 400);
  assert.equal((await send('/@rpc/fixture/data?a=[]&b=old')).status, 409);
  await assert.rejects(bytes('fixture', 'error')(), (error: unknown) => error instanceof ClientError && error.message === "no file" && error.data === 3);
  const unreadable = await send(url(bytes('fixture', 'unreadable')));
  assert.equal(unreadable.status, 500);
  assert.deepEqual(await unreadable.json(), { message: 'cannot read file', data: 4 });
  const req = request({ socketPath, path: url(bytes('fixture', 'slow')) });
  const incoming = once(req, 'response');
  req.end();
  const [res] = await incoming;
  await once(res, 'readable');
  req.destroy();
  await cancelled.promise;
});

test('a call which takes long gets its head after 20 s and the same outcome as a fast one', { timeout: 5000 }, async t => {
  let gate = Promise.withResolvers<void>(), entered = Promise.withResolvers<AbortSignal>();
  const work = (end: () => unknown) => ({ values: 0, async run(signal: AbortSignal) {
    entered.resolve(signal);
    await gate.promise;
    return end();
  } });
  const loop: { self?: unknown } = {};
  loop.self = loop;
  const { send, socketPath } = await rpcFixture(t, { fixture: { calls: {
    value: work(() => [1, null]),
    nothing: work(() => undefined),
    refused: work(() => { throw new RpcError('no', { row: 3 }); }),
    broken: work(() => { throw new Error('broke'); }),
    loop: work(() => loop),
  }, streams: {}, bytes: {} } }, await mkdtemp('/tmp/app-late-'));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const headers = { 'Content-Type': 'application/json', 'X-App-Build': build };
  async function run(name: string, late: boolean) {
    gate = Promise.withResolvers<void>();
    entered = Promise.withResolvers<AbortSignal>();
    const result = call('fixture', name)();
    await entered.promise;
    t.mock.timers.tick(late ? 20_000 : 19_999);
    gate.resolve();
    return result;
  }
  for (const late of [false, true]) {
    assert.deepEqual(await run('value', late), [1, null]);
    assert.equal(await run('nothing', late), undefined);
    await assert.rejects(run('refused', late), (error: unknown) => {
      assert(error instanceof ClientError);
      assert.deepEqual([error.message, error.data], ['no', { row: 3 }]);
      return true;
    });
    await assert.rejects(run('broken', late), (error: unknown) => error instanceof ClientError && error.message === 'broke' && error.data === undefined);
  }
  await assert.rejects(run('loop', true), (error: unknown) => error instanceof ClientError && /circular/.test(error.message));

  gate = Promise.withResolvers<void>();
  entered = Promise.withResolvers<AbortSignal>();
  const fast = send('/@rpc/fixture/value', { method: 'POST', headers, body: '[]' });
  await entered.promise;
  gate.resolve();
  const reply = await fast;
  assert.deepEqual([reply.status, reply.headers.get('content-type'), await reply.text()], [200, 'application/json', '[1,null]']);

  // The head arrives while the function still runs, and a closed page aborts the function on both sides of it.
  for (const late of [false, true]) {
    gate = Promise.withResolvers<void>();
    entered = Promise.withResolvers<AbortSignal>();
    const req = request({ socketPath, path: '/@rpc/fixture/value', method: 'POST', headers });
    req.on('error', () => {});
    req.end('[]');
    const signal = await entered.promise;
    if (late) {
      const head = once(req, 'response');
      t.mock.timers.tick(20_000);
      const [res] = await head;
      assert.deepEqual([res.statusCode, res.headers['content-type']], [200, 'application/vnd.koapp.late+json']);
    }
    req.destroy();
    if (!signal.aborted) await once(signal, 'abort');
    t.mock.timers.tick(20_000);
    gate.resolve();
  }

  gate = Promise.withResolvers<void>();
  entered = Promise.withResolvers<AbortSignal>();
  const caller = new AbortController();
  const cancelled = assert.rejects(call('fixture', 'value')(caller.signal), TransportError);
  const signal = await entered.promise;
  t.mock.timers.tick(20_000);
  caller.abort();
  await cancelled;
  if (!signal.aborted) await once(signal, 'abort');
  gate.resolve();

  t.mock.method(globalThis, 'fetch', async () => new Response('{"value":[1', { headers: { 'content-type': 'application/vnd.koapp.late+json' } }));
  await assert.rejects(call('fixture', 'value')(), TransportError);
});

test('an upload whose function takes long before and after it reads succeeds', { timeout: 5000 }, async t => {
  const before = Promise.withResolvers<void>(), after = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>(), read = Promise.withResolvers<void>();
  const { send, server } = await rpcFixture(t, { fixture: { calls: {
    slow: { values: 1, async run(file: Upload) {
      entered.resolve();
      await before.promise;
      const text = await new Response(file.stream()).text();
      read.resolve();
      await after.promise;
      return text;
    } },
  }, streams: {}, bytes: {} } }, await mkdtemp('/tmp/app-late-upload-'));
  const types: (string | null)[] = [];
  t.mock.method(globalThis, 'fetch', async (path: string, init?: RequestInit) => {
    const response = await send(path, init);
    types.push(response.headers.get('content-type'));
    return response;
  });
  const waiting = Promise.withResolvers<void>();
  server.on('request', req => { if (req.url?.endsWith('/result')) waiting.resolve(); });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const result = upload('fixture', 'slow', [0])(new Blob(['text']));
  await entered.promise;
  t.mock.timers.tick(20_000);
  before.resolve();
  await read.promise;
  // The dispatcher starts to wait in the turn which gets the request.
  await waiting.promise;
  await setImmediate();
  t.mock.timers.tick(20_000);
  after.resolve();
  assert.equal(await result, 'text');
  assert.equal(types.filter(type => type === 'application/vnd.koapp.late+json').length, 2);
});

const client = (name: string): Promise<typeof import("./client.ts")> => import(new URL(`./client.ts?${name}`, import.meta.url).href);

test("ko offers a context menu only with the native bridge", async t => {
  const { ko } = await client("menu");
  const menu = () => ko.contextMenu;
  assert.equal(menu(), undefined);
  Reflect.set(globalThis, "window", {});
  t.after(() => Reflect.deleteProperty(globalThis, "window"));
  assert.equal(menu(), undefined);
  const event = new Event("contextmenu") as MouseEvent;
  const items = [{ id: "comment", title: "Add Comment…" }] as const;
  Reflect.set(window, "ko", { contextMenu: async (click: MouseEvent, menu: typeof items) => {
    assert.equal(click, event);
    assert.equal(menu, items);
    return menu[0].id;
  } });
  assert.equal(await ko.contextMenu?.(event, items), "comment");
});

test("ko holds its own selection with no selection of the app", async t => {
  Reflect.set(globalThis, "window", { ko: { pane: "pane_1" } });
  t.after(() => Reflect.deleteProperty(globalThis, "window"));
  const { ko } = await client("local");
  assert.equal(ko.selected, undefined);
  ko.select("topic/a");
  assert.deepEqual(ko.selected, { id: "topic/a" });
  ko.onSelect(() => assert.fail("no app picks"))();
  ko.select({ id: "topic/b", title: "B", colour: 1, label: "3" });
  assert.deepEqual(ko.selected, { id: "topic/b", title: "B", colour: 1, label: "3" });
  ko.select(undefined);
  assert.equal(ko.selected, undefined);
  assert.equal(Reflect.get(globalThis, "window").ko?.select, undefined);
});

test("ko is the app's selection when window.ko has select", async t => {
  const calls: unknown[] = [], remove = () => {}, listener = () => {};
  Reflect.set(globalThis, "window", { ko: { selected: { id: "seed" }, select: (target: unknown) => { calls.push(["select", target]); },
    onSelect: (added: unknown) => { calls.push(["onSelect", added]); return remove; } } });
  t.after(() => Reflect.deleteProperty(globalThis, "window"));
  const { ko } = await client("app");
  assert.deepEqual(ko.selected, { id: "seed" });
  ko.select("topic/a");
  assert.equal(ko.onSelect(listener), remove);
  assert.deepEqual(calls, [["select", "topic/a"], ["onSelect", listener]]);
});

test("select refuses a field of the program and a field outside the limits of a record", async () => {
  const { ko } = await client("limits");
  const segment = "a".repeat(32);
  const widest = { id: [segment, segment, segment, "a".repeat(29)].join("/"), state: "blocked", kind: "auth", progress: 100,
    title: "é".repeat(96), msg: "x".repeat(2048), label: "é".repeat(8), colour: 5 } as const;
  assert.equal(widest.id.length, 128);
  ko.select(widest);
  assert.deepEqual(ko.selected, widest);
  const refused: unknown[] = [
    ...["app", "started", "selectable", "closeable", "promptable"].map(field => ({ id: "a", [field]: true })),
    "a b", "a//b", "a".repeat(33), Array(9).fill("a").join("/"), widest.id + "a", { title: "no id" },
    { id: "a", title: "" }, { id: "a", title: "é".repeat(96) + "x" }, { id: "a", title: "a\nb" }, { id: "a", msg: "x".repeat(2049) },
    { id: "a", msg: "a\u0085" }, { id: "a", label: "" }, { id: "a", label: "x".repeat(17) }, { id: "a", colour: 6 }, { id: "a", colour: -1 },
    { id: "a", colour: 1.5 }, { id: "a", state: "working", progress: 101 }, { id: "a", state: "ended" }, { id: "a", state: "blocked", kind: "other" },
    { id: "a", title: "a\ud83d" }, { id: "a", msg: "\udc00" }, { id: "a", label: "\ud83d" },
  ];
  for (const target of refused) assert.throws(() => Reflect.apply(ko.select, ko, [target]), TypeError, JSON.stringify(target));
  assert.deepEqual(ko.selected, widest);
});
