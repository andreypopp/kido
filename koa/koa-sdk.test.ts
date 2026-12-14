import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkPiVersion } from './koa-sdk.ts';

test('pi must meet the SDK version that koa needs', () => {
  assert.throws(() => checkPiVersion('1.5.2', '/host/pi'), {
    message: 'pi 1.5.2 at /host/pi is older than 1.10.0, which koa needs; upgrade pi',
  });
  assert.doesNotThrow(() => checkPiVersion('1.10.0', '/host/pi'));
  assert.doesNotThrow(() => checkPiVersion('1.11.0', '/host/pi'));
});
