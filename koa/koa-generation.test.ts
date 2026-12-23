import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createGenerations } from './koa-generation.ts';

const settle = () => new Promise<void>(resolve => setImmediate(resolve));

function fixture(t: TestContext, plan: { waitMs?: number; dialogs?: string[]; close?: Promise<void>; fault?: Error } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const log: string[] = [], errors: string[] = [], dialogs = plan.dialogs ?? [];
  const safe = Promise.withResolvers<void>(), signal = new AbortController();
  const generations = createGenerations({ generation: { id: undefined,
    async check(id) { log.push(`check ${id}`); return [{ path: 'config', message: 'bad' }]; },
    prepare(id) { log.push(`prepare ${id}`); if (plan.fault) throw plan.fault; return () => { log.push(`move ${id}`); }; } } });
  const tree = {
    dialogs: () => dialogs,
    drain() { log.push('drain'); return { safe: safe.promise, holds: () => ['held'], release() { log.push('release'); } }; },
    async close(reason: string) { log.push(`close ${reason}`); await plan.close; },
  };
  const start = () => generations.move(tree, 'g2', { waitMs: plan.waitMs ?? 1000, signal: signal.signal });
  const tick = async (ms: number) => { t.mock.timers.tick(ms); await settle(); };
  t.mock.method(process.stderr, 'write', (text: string) => { errors.push(text); return true; });
  return { log, errors, dialogs, safe, signal, generations, start, tick };
}
const moved = ['drain', 'prepare g2', 'close reload', 'move g2'];

test('a safe tree closes and moves, one move at a time', async t => {
  const fx = fixture(t);
  assert.deepEqual(await fx.generations.start('g2'), [{ path: 'config', message: 'bad' }]);
  const move = fx.start();
  assert.throws(fx.start, /in progress/);
  await settle();
  assert.deepEqual(fx.log, ['check g2', 'drain']);
  fx.safe.resolve();
  assert.equal(await move.done, 'moved');
  assert.deepEqual(fx.log, ['check g2', ...moved]);
  assert.equal(await fx.start().done, 'moved');
});

test('the drain starts after the last dialog and ends at the limit', async t => {
  const fx = fixture(t, { dialogs: ['question'] });
  const move = fx.start();
  for (let i = 0; i < 20; i++) await fx.tick(200);
  assert.deepEqual(fx.log, []);
  fx.dialogs.pop();
  await fx.tick(200);
  assert.deepEqual(fx.log, ['drain']);
  await fx.tick(999);
  assert.deepEqual(fx.log, ['drain']);
  await fx.tick(1);
  assert.equal(await move.done, 'moved');
  assert.deepEqual(fx.log, moved);
});

test('a cut ends both waits', async t => {
  const fx = fixture(t, { dialogs: ['question'] });
  const move = fx.start();
  await settle();
  move.cut();
  assert.equal(await move.done, 'moved');
  assert.deepEqual(fx.log, moved);
});

test('no limit time skips the dialogs', async t => {
  const fx = fixture(t, { dialogs: ['question'], waitMs: 0 });
  const move = fx.start();
  await fx.tick(1);
  assert.equal(await move.done, 'moved');
  assert.deepEqual(fx.log, moved);
});

test('the signal cancels in each wait', async t => {
  const waiting = fixture(t, { dialogs: ['question'] });
  const first = waiting.start();
  waiting.signal.abort();
  assert.equal(await first.done, 'cancelled');
  assert.deepEqual(waiting.log, []);
  t.mock.timers.reset();
  const draining = fixture(t);
  const second = draining.start();
  await settle();
  draining.signal.abort();
  assert.equal(await second.done, 'cancelled');
  assert.deepEqual(draining.log, ['drain', 'release']);
});

test('a failed drain is released', async t => {
  const fx = fixture(t);
  const move = fx.start();
  fx.safe.reject(new Error('no drain'));
  await assert.rejects(move.done, /no drain/);
  assert.deepEqual(fx.log, ['drain', 'release']);
});

test('a move that cannot be prepared releases the drain and closes nothing', async t => {
  const fx = fixture(t, { fault: new Error('no launcher') });
  fx.safe.resolve();
  await assert.rejects(fx.start().done, /no launcher/);
  assert.deepEqual(fx.log, ['drain', 'prepare g2', 'release']);
});

test('a close that hangs or fails is reported and the tree moves', async t => {
  const hung = fixture(t, { close: new Promise(() => {}) });
  hung.safe.resolve();
  const first = hung.start();
  await settle();
  await hung.tick(9999);
  assert.deepEqual(hung.log, ['drain', 'prepare g2', 'close reload']);
  await hung.tick(1);
  assert.equal(await first.done, 'moved');
  assert.deepEqual(hung.errors, ['koa reload: the agents did not close in 10 s\n']);
  t.mock.timers.reset();
  t.mock.restoreAll();
  const failed = fixture(t, { close: Promise.reject(new Error('disk full')) });
  failed.safe.resolve();
  assert.equal(await failed.start().done, 'moved');
  assert.deepEqual(failed.errors, ['koa reload: disk full\n']);
});
