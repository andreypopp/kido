import assert from 'node:assert/strict';
import { test } from 'node:test';
import { feedbackFixture } from './testdata/completion-fixture.ts';

test('Completion excludes inline, fenced and indented Markdown code', async t => {
  const fixture = await feedbackFixture(t);
  for (const [before, after] of [['Read `@si', '`'], ['```md\n@si', '\n```'], ['    /re', '']]) {
    const result = fixture.markdownPrompt(before + after, before.length);
    assert.equal(fixture.replies.length, 0, before);
    assert.equal(await result, null, before);
  }
});
