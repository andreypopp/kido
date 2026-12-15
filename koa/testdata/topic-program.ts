import assert from 'node:assert/strict';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { ofType } from '../koa-agent-fixture.ts';
import type { realFixture } from '../koa-program-fixture.ts';

export const A = 'aaaaaaaa', B = 'bbbbbbbb';
export type App = Awaited<ReturnType<typeof realFixture>>;
export const send = (app: App, text: string, topic = A) => app.post('prompt', { topic, text, mode: 'prompt', attachments: [] });
export function state(app: App) {
  const value = app.records().filter(ofType('state')).at(-1); assert.ok(value); return value;
}
export function branch(app: App) { const file = state(app).sessionFile; assert.ok(file); return SessionManager.open(file).getBranch(); }
export async function finished(app: App, text: string, topic = A, nudged = false) {
  const cursor = app.count();
  assert.equal((await send(app, text, topic)).status, 200);
  await waitForTurns(app, cursor, nudged);
}

export async function waitForTurns(app: App, cursor: number, nudged: boolean) {
  for (let remaining = nudged ? 2 : 1; remaining > 0; remaining--) {
    const started = await app.until(ofType('state', record => !!record.turn), cursor);
    const idle = await app.until(ofType('state', record => !record.turn), app.records().indexOf(started) + 1);
    cursor = app.records().indexOf(idle) + 1;
  }
}
