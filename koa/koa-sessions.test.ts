import { test } from 'node:test';
import assert from 'node:assert/strict';
import { marked } from './page/session-match.ts';

test('session matching finds letters in order without case and joins neighbouring marks', () => {
  assert.deepEqual(marked('SIDE project', 'sde'), [
    { text: 'S', match: true }, { text: 'I', match: false }, { text: 'DE', match: true }, { text: ' project', match: false },
  ]);
  assert.deepEqual(marked('side', 'IDE'), [{ text: 's', match: false }, { text: 'ide', match: true }]);
  assert.equal(marked('side', 'ds'), undefined);
  assert.equal(marked('side', 'ee'), undefined);
  assert.deepEqual(marked('side', ''), [{ text: 'side', match: false }]);
  assert.deepEqual(marked('', ''), []);
  assert.deepEqual(marked('İdea', 'da'), [{ text: 'İ', match: false }, { text: 'd', match: true }, { text: 'e', match: false }, { text: 'a', match: true }]);
});
