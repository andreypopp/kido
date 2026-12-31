// Optional: the page client and the page server in Playwright's WebKit, which has 6 connections for each host.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { build } from '../node_modules/esbuild/lib/main.js';
import { webkit } from '../../../koa/node_modules/playwright/index.mjs';
import { pageToolsMarker } from './page-entry.ts';
import { pageToolsRoute } from './page-server.ts';

const { outputFiles } = await build({ entryPoints: [fileURLToPath(new URL('page-client.ts', import.meta.url))],
  bundle: true, write: false, format: 'iife', globalName: 'tools', platform: 'browser',
  define: { __APP_BUILD__: '"build"' } });
// Loopback is not `ko:`.
const client = outputFiles[0].text.replace('!== "ko:"', '!== "http:"');
assert.notEqual(client, outputFiles[0].text);

const versions = new Map();
const changed = new Set();
const unlocked = [];
let locked = false;
let watches = 0;
let writes = 0;
const sqlOf = new Map();
const reset = watch => {
  const version = versions.get(sqlOf.get(watch)) ?? 1;
  return { type: 'reset', watch, version: String(version), columns: ['n'],
    items: [{ key: '1', row: [{ type: 'integer', value: String(version - 1) }] }] };
};
const port = {
  signal: new AbortController().signal,
  async close() {},
  async data(op, signal, tx) {
    if (op.type === 'watch') {
      const watch = String(++watches);
      sqlOf.set(watch, op.statement.sql);
      return reset(watch);
    }
    if (op.type === 'next') {
      while (op.after && reset(op.watch).version === op.after) {
        await new Promise((resolve, reject) => {
          changed.add(resolve);
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      }
      return reset(op.watch);
    }
    if (op.type === 'unwatch') return { type: 'unwatched', watch: op.watch };
    if (!tx && locked) {
      writes++;
      await new Promise(resolve => unlocked.push(resolve));
    }
    return { type: 'executed', result: { columns: ['n'], rows: [], row_count: '0' } };
  },
  async transaction(op) {
    locked = op.type === 'begin';
    if (!locked) for (const resolve of unlocked.splice(0)) resolve();
    return op.type === 'begin' ? { type: 'begun', tx: 'a'.repeat(32) } : { type: 'committed' };
  },
};

const route = pageToolsRoute('build', 'pane_1', async () => port);
const server = createServer((request, response) => {
  const native = { host: 'localhost', 'ko-pane': 'pane_1', 'content-type': request.headers['content-type'] ?? '',
    'x-app-build': request.headers['x-app-build'] ?? '', 'x-app-tools-owner': request.headers['x-app-tools-owner'] ?? '' };
  Object.defineProperty(request, 'headersDistinct', { value: Object.fromEntries(Object.entries(native)
    .filter(([, value]) => value).map(([name, value]) => [name, [value]])) });
  if (request.url === '/') {
    response.writeHead(200, { 'content-type': 'text/html' }).end(route.document(request,
      `<!doctype html><script>${pageToolsMarker}\n${client}</script>`));
  } else if (request.url.startsWith('/app-stream')) {
    response.writeHead(200, { 'content-type': 'text/event-stream' }).flushHeaders();
  } else void route.request(request, response);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const browser = await webkit.launch({ timeout: 5000 });
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(20_000);
  await page.exposeFunction('bump', () => {
    for (const sql of new Set(sqlOf.values())) versions.set(sql, 2);
    for (const wake of changed) wake();
    changed.clear();
  });
  await page.exposeFunction('waitingWrites', () => writes);
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  const times = await page.evaluate(async () => {
    const start = performance.now();
    await Promise.all(Array.from({ length: 4 }, (_, n) => new Promise(resolve => {
      new EventSource(`/app-stream?${n}`).onopen = resolve;
    })));
    const iterators = Array.from({ length: 100 }, (_, n) => tools.watch(`SELECT ${n}`)[Symbol.asyncIterator]());
    await Promise.all(iterators.map(iterator => iterator.next()));
    const first = performance.now() - start;
    const next = iterators.map(iterator => iterator.next());
    await window.bump();
    const rows = await Promise.all(next);
    if (!rows.every(({ value }) => value[0].n === 1)) throw new Error('Missing update.');
    let pending;
    await tools.transact(async tx => {
      await null;
      pending = Array.from({ length: 50 }, () => tools.execute('INSERT 1'));
      while (await window.waitingWrites() < 50) await new Promise(resolve => setTimeout(resolve, 5));
      await tx.execute('SELECT 1');
    });
    await Promise.all(pending);
    return { first, all: performance.now() - start };
  });
  process.stdout.write(`100 watches: ${times.first.toFixed(0)} ms, all with writes beside a transaction: ${times.all.toFixed(0)} ms\n`);
} finally {
  await browser.close();
  await route.retire();
  server.closeAllConnections();
  server.close();
}
