import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeSeenTimes } from './koa-seen.ts';

test('a page report with one wrong time is refused as a whole', () => {
  const time = { topic: 'aaaaaaaa', at: 7 };
  assert.deepEqual(decodeSeenTimes([time]), [time]);
  for (const wrong of [{ ...time, at: -1 }, { ...time, at: 1.5 }, { ...time, topic: '' }, null]) assert.equal(decodeSeenTimes([time, wrong]), undefined);
  assert.equal(decodeSeenTimes({}), undefined);
});
