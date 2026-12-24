import assert from 'node:assert/strict';
import { ofType } from '../koa-agent-fixture.ts';
import { savedEntries, type realFixture } from '../koa-program-fixture.ts';
import { MESSAGE } from '../koa-topics.ts';
import { isRecord } from '../text.ts';

export const A = 'aaaaaaaa', B = 'bbbbbbbb';
export type App = Awaited<ReturnType<typeof realFixture>>;
export const send = (app: App, text: string, topic = A) => app.call('prompt', { topic, text, mode: 'prompt', attachments: [] });
export function state(app: Pick<App, 'records'>) {
  const value = app.records().filter(ofType('state')).at(-1); assert.ok(value); return value;
}
export function branch(app: App) { const file = state(app).sessionFile; assert.ok(file); return savedEntries(file); }
export async function topicsOf(app: App, text: string): Promise<(string | undefined)[]> {
  const entries = await branch(app), moved = new Map<unknown, unknown>();
  for (const entry of entries) if (entry.type === 'custom' && entry.customType === MESSAGE && isRecord(entry.data) && entry.data.type === 'entry') moved.set(String(entry.data.entry), entry.data.topic);
  return entries.flatMap(entry => {
    if (!(entry.type === 'message' && entry.message.role === 'user' || entry.type === 'custom_message') || !JSON.stringify(entry).includes(text)) return [];
    const topic = moved.get(entry.id) ?? entry.input?.topic;
    return [typeof topic === 'string' ? topic : undefined];
  });
}
// A switch to the open session does nothing, so this goes through a new one.
export async function reopen(app: App) {
  const { sessionId, sessionFile } = state(app), leaving = app.count(); assert.ok(sessionFile);
  assert.equal((await app.call('sessionsNew')).status, 200);
  await app.until(ofType('state', record => record.sessionId !== sessionId && record.life.type === 'ready'), leaving);
  const cursor = app.count();
  assert.deepEqual(await (await app.call('sessionsSwitch', { path: sessionFile })).json(), { cancelled: false });
  const ready = await app.until(ofType('state', record => record.sessionId === sessionId && record.life.type === 'ready'), cursor);
  const reset = app.records().slice(cursor).findLast(ofType('reset')); assert.ok(reset);
  return { ready, reset };
}
export async function finished(app: App, text: string, topic = A, nudged = false) {
  const cursor = app.count();
  assert.equal((await send(app, text, topic)).status, 200);
  await waitForTurns(app, cursor, nudged);
}

// The end of the work after a cursor: until() reads old records too, so an idle state from before the turn would match.
export async function settled(app: App, cursor: number, done: () => boolean) {
  const started = await app.until(ofType('state', record => !!record.turn), cursor);
  return app.until(ofType('state', record => !record.turn && !record.queue.steering.length && !record.queue.followUp.length && record === state(app) && done()), app.records().indexOf(started) + 1);
}

export async function waitForTurns(app: App, cursor: number, nudged: boolean) {
  for (let remaining = nudged ? 2 : 1; remaining > 0; remaining--) {
    const started = await app.until(ofType('state', record => !!record.turn), cursor);
    const idle = await app.until(ofType('state', record => !record.turn), app.records().indexOf(started) + 1);
    cursor = app.records().indexOf(idle) + 1;
  }
}
