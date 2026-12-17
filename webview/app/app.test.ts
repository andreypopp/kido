import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { call, RpcError as ClientError, stream } from "./client.ts";
import { dispatcher, encoded, RpcError } from "./server.ts";

const build = "test";
const maxBody = 'é'.repeat(((1 << 20) - 4) / 2);
const targetPrefix = '/@rpc/fixture/values?a=%5B%22', targetSuffix = '%22%5D&b=test';
const maxTarget = 'x'.repeat(8192 - targetPrefix.length - targetSuffix.length);
Object.defineProperty(globalThis, "__APP_BUILD__", { value: build });

test("the dispatcher frames calls and streams and cancels a closed reader", async (t) => {
  const dir = await mkdtemp("/tmp/app-test-");
  const socketPath = join(dir, "http");
  const closed = Promise.withResolvers<void>();
  const stalled = Promise.withResolvers<void>();
  let pulls = 0, calls = 0, streams = 0;
  const dispatch = dispatcher({ fixture: { calls: {
    sum: async (a: number, b: number) => { calls++; return a + b; },
    empty: async () => {},
    length: async (text: string) => Buffer.byteLength(text),
    fail: async () => { throw new RpcError("bad call", 10); },
  }, streams: {
    async *values(fail: boolean) {
      streams++;
      yield encoded("{ \"value\" : 1 }");
      if (fail) throw new RpcError("bad stream", 20);
      yield 2;
    },
    async *bulk() {
      const record = encoded(JSON.stringify('a'.repeat(1024 * 1024)));
      try {
        while (pulls < 16) {
          pulls++;
          yield record;
        }
      } finally {
        stalled.resolve();
      }
    },
    async *watch(signal: AbortSignal) {
      try {
        yield 1;
        await once(signal, "abort");
      } finally {
        assert.equal(signal.aborted, true);
        closed.resolve();
      }
    },
  }, bytes: {} } }, build);
  const server = createServer((req, res) => { if (!dispatch(req, res)) res.writeHead(404).end(); });
  server.listen(socketPath);
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await rm(dir, { recursive: true });
  });
  await once(server, "listening");
  async function send(name: string, method: string, data?: string, id?: string) {
    const req = request({ socketPath, path: `/@rpc/fixture/${name}`, method, headers: id ? { "X-App-Build": id } : {} });
    const result = once(req, "response");
    req.end(data);
    const [res] = await result;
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
    assert.deepEqual(await send(`values?${query}`, "GET"), [200, 'event: fail\ndata: {"message":"RPC stream arguments must be a JSON array"}\n\n']);
  }
  assert.equal(streams, 0);
  assert.deepEqual(await send('length', 'POST', JSON.stringify([maxBody]), build), [200, String((1 << 20) - 4)]);
  assert.deepEqual(await send('length', 'POST', JSON.stringify([maxBody + 'é']), build), [413, '']);
  assert.equal((await send(`values?a=%5B%22${maxTarget}${targetSuffix}`, 'GET'))[0], 200);
  assert.deepEqual(await send(`values?a=%5B%22${maxTarget}x${targetSuffix}`, 'GET'), [414, '']);
  assert.deepEqual(await send("values?a=[false]&b=test", "GET"), [200, 'data: { "value" : 1 }\n\ndata: 2\n\nevent: end\ndata:\n\n']);
  assert.deepEqual(await send("values?a=[true]&b=test", "GET"), [200, 'data: { "value" : 1 }\n\nevent: fail\ndata: {"message":"bad stream","data":20}\n\n']);
  assert.deepEqual(await send("values?a=[]&b=old", "GET"), [200, 'event: reload\ndata:\n\n']);
  const req = request({ socketPath, path: "/@rpc/fixture/watch?a=[]&b=test" });
  const result = once(req, "response");
  req.end();
  const [res] = await result;
  await once(res, "data");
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
      await assert.rejects(events()[Symbol.asyncIterator]().next(), { cause: { type: 'transport' } });
      if (reason === 'break') {
        source.onmessage?.(new MessageEvent('message', { data: '3' }));
        assert.deepEqual(await next, { done: false, value: 3 });
        await reader.return?.();
      } else if (reason === 'fail') {
        source.dispatchEvent(new MessageEvent('fail', { data: '{"message":"failed","data":7}' }));
        await assert.rejects(next, { cause: { type: 'server', data: 7 } });
      } else if (reason === 'error') {
        const count = opened.length;
        source.onerror?.();
        await assert.rejects(next, { cause: { type: 'transport' } });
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
    await assert.rejects(events(maxTarget + 'x')[Symbol.asyncIterator]().next(), { cause: { type: 'transport' } });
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
  await assert.rejects(call("fixture", "value")(2, controller.signal), (error) => error instanceof ClientError && error.cause.type === "reload");
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(reloaded, true);
  fetch.mock.restore();
  const sized = t.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => {
    assert.equal(Buffer.byteLength(String(options.body)), 1 << 20);
    return new Response(null, { status: 204 });
  });
  assert.equal(await call('fixture', 'value')(maxBody), undefined);
  await assert.rejects(call('fixture', 'value')(maxBody + 'é'), { cause: { type: 'transport' } });
  assert.equal(sized.mock.callCount(), 1);
});
