import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { Problem } from './koa-contract.ts';
import { moveParticipant } from './koa-generation.ts';

const settle = () => new Promise<void>(resolve => setImmediate(resolve));
function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const log: string[] = [], errors: string[] = [], ids = new Set<string>();
  t.mock.method(process.stderr, 'write', (text: string) => { errors.push(text); return true; });
  function join(name: string, picker = false) {
    const life = new AbortController(), safe = Promise.withResolvers<void>();
    const dialogs: string[] = [], known: Problem[] = [];
    const plan = {
      safe: safe.promise, busy: false, launchError: '', dialogs, known, check: Promise.resolve<Problem[]>([]),
      close: Promise.resolve(), fault: '', unavailable: '', refuseDrain: false,
    };
    const tree = {
      working: () => plan.busy, dialogs: () => plan.dialogs, problems: () => plan.known, checkDirectory() {},
      drain() { if (plan.refuseDrain) throw Error('cannot drain'); log.push(`drain ${name}`); return { safe: plan.safe, holds: () => [], release() { log.push(`release ${name}`); } }; },
      async close(reason: string) { log.push(`close ${name} ${reason}`); await plan.close; },
    };
    const moves = moveParticipant({
      lifetime: life.signal, label: () => name, tell: text => log.push(`${name}: ${text}`), endLogin: () => log.push(`end ${name}`),
      tree() { if (plan.unavailable) throw Error(plan.unavailable); return tree; },
      check(id) { ids.add(id); log.push(`check ${name}`); return plan.check; },
      prepare(id, { kind, notify }) {
        ids.add(id);
        log.push(`prepare ${name} ${kind} ${notify}`);
        if (plan.fault) throw Error(plan.fault);
        return () => { log.push(`go ${name}`); life.abort(); if (plan.launchError) throw Error(plan.launchError); };
      },
    });
    if (!picker) moves.join();
    t.after(() => life.abort());
    return { moves, plan, life, safe };
  }
  const tick = async (ms: number) => { t.mock.timers.tick(ms); await settle(); };
  return { log, ids, errors, tick, join, a: join('a'), b: join('b') };
}

const drained = ['check a', 'check b', 'end a', 'end b', 'drain a', 'drain b'];
const released = ['release a', 'release b'];
const moved = ['close a reload', 'close b reload', 'go a', 'go b'];

test('restart during the checks upgrades every answer but keeps the initial work and waits for every check', async t => {
  const { a, b, join, ids, log } = fixture(t), gate = Promise.withResolvers<Problem[]>();
  b.plan.busy = true;
  b.plan.check = gate.promise;
  const done = a.moves.request('reload');
  b.plan.busy = false;
  a.plan.busy = true;
  await b.moves.request('restart');
  await settle();
  assert.deepEqual(log, ['check a', 'check b']);
  const picker = join('picker', true);
  assert.equal(picker.moves.moving, true);
  picker.life.abort();
  gate.resolve([]);
  await done;
  assert.deepEqual(log, [...drained, 'prepare a restart false', 'prepare b restart true', ...moved]);
  assert.equal(ids.size, 1);
});

test('a starting peer prevents the whole move', async t => {
  const { a, b, log } = fixture(t);
  b.plan.unavailable = 'koa is starting';
  await a.moves.request('restart');
  assert.deepEqual(log, ['a: /restart: b: koa is starting']);
});

test('one root cannot excuse the problem of another, and a rejected check does not hide a failure', async t => {
  const { a, b, log } = fixture(t), known = { path: '/p', message: 'bad' };
  a.plan.known = [known];
  a.plan.check = Promise.reject(Error('no launcher'));
  b.plan.check = Promise.resolve([known]);
  await b.moves.request('restart');
  assert.deepEqual(log, ['check a', 'check b', 'b: /restart: a: no launcher\nb: the new koa cannot start\n/p: bad']);
  b.plan.unavailable = 'failed to open';
  await a.moves.request('reload');
  assert.equal(log.at(-1), 'a: /reload: b: failed to open');
});

test('only an exact path and message match excuses a problem', async t => {
  const { a, log } = fixture(t), known = { path: '/p', message: 'bad' };
  a.plan.known = [known];
  a.plan.check = Promise.resolve([known, { ...known, message: 'worse' }, { ...known, path: '/q' }]);
  await a.moves.request('reload');
  assert.equal(log.at(-1), 'a: /reload: a: the new koa cannot start\n/p: worse\n/q: bad');
});

for (const why of ['cancel', 'join', 'leave'] as const) test(`${why} cancels during a check and its late result cannot move a root`, async t => {
  const { a, b, join, log } = fixture(t), gate = Promise.withResolvers<Problem[]>();
  a.plan.check = gate.promise;
  const done = a.moves.request('reload');
  if (why === 'cancel') await b.moves.request('reload');
  else if (why === 'join') join('c');
  else b.life.abort();
  await done;
  gate.resolve([]);
  await settle();
  assert.equal(a.moves.moving, false);
  assert.deepEqual(log.slice(0, -1), ['check a', 'check b']);
  assert.match(log.at(-1) ?? '', /^a: reload cancelled/);
});

test('the last dialog of any root holds all drains, then one deadline cuts the whole group', async t => {
  const { a, b, log, tick } = fixture(t);
  b.plan.dialogs.push('kid');
  const done = a.moves.request('reload');
  await settle();
  assert.match(log.splice(4)[0], /editor of b: kid/);
  b.plan.dialogs.pop();
  await tick(200);
  a.safe.resolve();
  await tick(59_999);
  assert.deepEqual(log, drained);
  await tick(1);
  await done;
  assert.deepEqual(log, [...drained, 'prepare a reload false', 'prepare b reload false', ...moved]);
});

for (const why of ['cancel', 'cut', 'failed drain', 'failed prepare'] as const) test(`${why} during the drain applies to every root`, async t => {
  const { a, b, log } = fixture(t);
  const done = a.moves.request('reload');
  await settle();
  assert.deepEqual(log, drained);
  if (why === 'cancel' || why === 'cut') await b.moves.request(why === 'cancel' ? 'reload' : 'restart');
  else if (why === 'failed drain') b.safe.reject(Error('unsafe'));
  else { b.plan.fault = 'no launcher'; a.safe.resolve(); b.safe.resolve(); }
  await done;
  if (why === 'cut') assert.deepEqual(log, [...drained, 'prepare a restart false', 'prepare b restart false', ...moved]);
  else {
    assert.deepEqual(log.filter(line => /^(release|close|go) /.test(line)), released);
    assert.ok(log.includes(why === 'cancel' ? 'a: reload cancelled' : `a: /reload: b: ${why === 'failed drain' ? 'unsafe' : 'no launcher'}`));
  }
});

test('a late dialog releases all drains and holds the move even at the deadline', async t => {
  const { a, tick, log } = fixture(t);
  const done = a.moves.request('reload');
  await settle();
  a.safe.resolve();
  a.plan.dialogs.push('editor');
  await tick(60_000);
  assert.deepEqual(log.slice(0, -1), [...drained, ...released]);
  assert.match(log.at(-1) ?? '', /editor of a: editor/);
  a.plan.dialogs.pop();
  await tick(200);
  await done;
  assert.deepEqual(log.slice(-8), [...drained.slice(-2), 'prepare a reload false', 'prepare b reload false', ...moved]);
});

test('a late dialog after a safe drain preserves only the unused drain time', async t => {
  const { a, b, tick, log } = fixture(t);
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const done = a.moves.request('reload');
  await settle();
  now = 45_000;
  b.plan.dialogs.push('kid');
  a.safe.resolve();
  b.safe.resolve();
  await settle();
  assert.deepEqual(log.slice(0, -1), [...drained, ...released]);
  b.plan.safe = new Promise(() => {});
  b.plan.dialogs.pop();
  now += 80_000;
  await tick(200);
  await tick(14_999);
  assert.deepEqual(log.slice(-2), drained.slice(-2));
  await tick(1);
  await done;
  assert.deepEqual(log.slice(-4), moved);
});

test('even a restart must engage every drain before it can commit', async t => {
  const { a, b, log } = fixture(t);
  b.plan.refuseDrain = true;
  await a.moves.request('restart');
  assert.deepEqual(log, [...drained.slice(0, -1), 'a: /restart: b: cannot drain', 'release a']);
});

test('the commit ignores a late command, closes concurrently and bounds all closes together', async t => {
  const { a, b, log, errors, tick } = fixture(t);
  a.plan.close = new Promise(() => {});
  a.plan.launchError = 'no host';
  const failed = Promise.withResolvers<void>();
  b.plan.close = failed.promise;
  const done = a.moves.request('restart');
  await settle();
  failed.reject(Error('disk full'));
  await b.moves.request('reload');
  await tick(9999);
  assert.deepEqual(log.slice(-2), moved.slice(0, 2));
  await tick(1);
  await done;
  assert.deepEqual(log.slice(-4), moved);
  assert.deepEqual(errors, ['koa reload: b: disk full\n', 'koa reload: the agents did not close in 10 s: a\n', 'koa reload: a: no host\n']);
});
