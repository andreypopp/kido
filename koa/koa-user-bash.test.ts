import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Bound } from './koa-contract.ts';
import { loadSdk } from './koa-sdk.ts';
import { chooseUserBash } from './koa-user-bash.ts';

const outcome = (output: string) => ({ output, exitCode: 0, cancelled: false, truncated: false });

async function choose(userBash: Bound['userBash'] | undefined, controller = new AbortController()) {
  const { executeBashWithOperations: execute } = await loadSdk(), jobs: string[] = [], chunks: string[] = [];
  const chosen = await chooseUserBash({
    userBash, execute, command: 'echo hi', excludeFromContext: true, cwd: '/tmp', signal: controller.signal, onData: text => { chunks.push(text); },
    job: async () => { jobs.push('ran'); return outcome('job'); },
  });
  return { chosen, jobs, chunks, controller };
}

test('an extension that fails runs nothing', async () => {
  await assert.rejects(choose(async () => { throw new Error('refused by the extension'); }), /refused by the extension/);
});

test('the result of an extension is used and nothing runs', async () => {
  const asked: object[] = [], { chosen, jobs } = await choose(async event => { asked.push(event); return { result: outcome('given') }; });
  assert.equal(chosen.type, 'attached');
  assert.deepEqual(await chosen.run(), outcome('given'));
  assert.deepEqual([jobs, asked], [[], [{ command: 'echo hi', excludeFromContext: true, cwd: '/tmp' }]]);
});

test('the operations of an extension run the command, and an abort gives a cancelled result', async () => {
  const done = await choose(async () => ({ operations: { exec: async (_command, _cwd, { onData }) => { onData(Buffer.from('remote')); return { exitCode: 3 }; } } }));
  const result = await done.chosen.run();
  assert.deepEqual([done.chosen.type, result?.output, result?.exitCode, done.chunks.join(''), done.jobs], ['attached', 'remote', 3, 'remote', []]);
  const held = await choose(async () => ({ operations: { exec: (_command, _cwd, { signal }) => new Promise((_resolve, reject) => { signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true }); }) } }));
  const running = held.chosen.run();
  held.controller.abort();
  assert.equal((await running)?.cancelled, true);
});

test('with no answer the command is a job, but not after a Control-C during the question', async () => {
  for (const userBash of [undefined, async () => undefined]) {
    const { chosen, jobs } = await choose(userBash);
    assert.equal(chosen.type, 'job');
    assert.deepEqual([await chosen.run(), jobs], [outcome('job'), ['ran']]);
  }
  const controller = new AbortController();
  const { chosen, jobs } = await choose(async () => { controller.abort(); return undefined; }, controller);
  assert.deepEqual([(await chosen.run())?.cancelled, jobs], [true, []]);
});

test('a Control-C ends the wait for an extension that never answers', { timeout: 5000 }, async () => {
  const controller = new AbortController(), choosing = choose(() => { queueMicrotask(() => controller.abort()); return new Promise(() => {}); }, controller);
  const { chosen, jobs } = await choosing;
  assert.deepEqual([(await chosen.run())?.cancelled, jobs], [true, []]);
});
