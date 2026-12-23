import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ofType, pollUntil } from './koa-agent-fixture.ts';
import { manifest } from './koa-build-fixture.ts';
import type { NoticeData } from './koa-records.ts';
import { copiedBuild, realFixture, writeSession } from './koa-program-fixture.ts';
import { sessionWithTopic, waitNotice } from './testdata/row-assertions.ts';

const plugin = { 'host.ts': `export default pi => {
  pi.on('session_before_switch', () => ({ cancel: true }));
  pi.registerCommand('again', { description: '', handler: async (args, ctx) => {
    try { await ctx.reload(); } catch (error) { ctx.ui.notify('refused: ' + error.message, 'warning'); }
  } });
  pi.registerCommand('end', { description: '', handler: async (args, ctx) => ctx.shutdown() });
}\n` };
const note = (text: string) => (row: NoticeData) => row.content.type === 'text' && row.content.text.includes(text);

test('a plugin reloads koa, gets the error of a build that cannot start, and ends koa', async t => {
  const dir = await copiedBuild(t);
  const app = await realFixture(t, { replies: [], extensions: plugin, setup: sessionWithTopic, program: join(dir, 'server.js'), env: { PATH: `${join(dir, '../../bin')}:${process.env.PATH}` } });
  const send = (to: Pick<typeof app, 'call'>, text: string) => to.call('prompt', { text, mode: 'prompt', attachments: [] });
  const server = await readFile(join(dir, 'server.js'), 'utf8');
  await writeFile(join(dir, 'server.js'), 'throw Error("bad build");\n');
  await send(app, '/again');
  await waitNotice(app, note('refused: '), AbortSignal.timeout(15000));
  await writeFile(join(dir, 'server.js'), server);
  await send(app, '/again');
  const next = await app.next(manifest(dir).build);
  await waitNotice(next, note('reloaded'));
  await send(next, '/end');
  assert.deepEqual(await app.close, [0, null]);
});

test('a switch that a plugin cancels leaves a running ! command', async t => {
  const app = await realFixture(t, { replies: [], extensions: plugin, setup: async ({ cwd, sessions }) => { await writeSession(cwd, sessions, 1, 'other'); } });
  const file = (name: string) => join(app.cwd, name), there = (name: string) => stat(file(name)).then(() => true, () => false);
  void app.call('prompt', { text: `!mkfifo gate; : > ready; cat gate; echo finished > done`, mode: 'prompt', attachments: [] });
  await pollUntil(() => there('ready'), 5000, 'the command');
  const { sessionId } = app.records().findLast(ofType('state')) ?? {};
  assert.deepEqual(await (await app.call('sessionsNew')).json(), { cancelled: true });
  await writeFile(file('gate'), 'go');
  await pollUntil(() => there('done'), 5000, 'the end of the command');
  assert.equal(app.records().findLast(ofType('state'))?.sessionId, sessionId);
});
