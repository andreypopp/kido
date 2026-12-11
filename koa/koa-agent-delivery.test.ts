import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { loadSdk } from './koa-sdk.ts';
import { emittingSettled } from './koa-agents.ts';

test('the pinned real pi exposes a boolean settled-emission field', { timeout: 10000 }, async t => {
  const dir = await mkdtemp('/tmp/koa-real-session-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { pi } = await loadSdk(fileURLToPath(new URL('./node_modules/@earendil-works/pi-coding-agent', import.meta.url)));
  const { session } = await pi.createAgentSession({ cwd: dir, agentDir: dir, noTools: 'all', sessionManager: pi.SessionManager.inMemory(dir), settingsManager: pi.SettingsManager.inMemory({}) });
  t.after(() => session.dispose());
  assert.deepEqual(emittingSettled(session), false);
});
