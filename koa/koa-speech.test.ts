import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cut, speech } from './speech.ts';

test('Markdown becomes the text that a voice reads', () => {
  for (const [source, expected] of [
    ['# Done\n\nThe **fix** is in `sweep.rs`; see [the plan](docs/plan.md) and https://example.com/a.', 'Done\n\nThe fix is in sweep.rs; see the plan and (link).'],
    ['<https://example.com> [https://example.com](https://example.com)', '(link) (link)'],
    ['![A chart](a.png) ![](b.png)', 'A chart (image)'],
    ['Run:\n\n```sh\nrm -rf /\n```\n\n    indented\n\nThen wait\nfor it.', 'Run:\n\n(code)\n\n(code)\n\nThen wait for it.'],
    ['3. One\n   - nested *a*\n   - [x] nested b\n4. Two\n\n- [ ] open\n- plain', '3. One\nnested a\nnested b\n4. Two\n\nopen\nplain'],
    ['| Name | `State` |\n| --- | --- |\n| secret | cell |', '(table: Name, State)'],
    ['> Quoted\n>\n> - item\n\n---\n\n<div>raw</div>\n\nA<br>b <b>bold</b> \\* 1 < 2', 'Quoted\n\nitem\n\nA b bold * 1 < 2'],
    ['', ''],
  ]) assert.equal(speech(source), expected, source);
});

test('a long text is cut at a paragraph, else a sentence, else a word, never in a character', () => {
  for (const [text, limit, expected] of [
    ['short', 5, 'short'],
    ['One.\n\nTwo.\n\nThree is long.', 12, 'One.\n\nTwo.~'],
    ['First one. Second one. Third', 23, 'First one. Second one.~'],
    ['# Result\n\nalpha beta. gamma delta', 22, '# Result\n\nalpha beta.~'],
    ['# Result\n\nalpha beta gamma delta', 22, '# Result\n\nalpha beta~'],
    ['Costs 3. and then more words', 15, 'Costs 3. and~'],
    ['1. alpha beta\n2. gamma delta', 18, '1. alpha beta~'],
    ['alpha beta gamma', 12, 'alpha beta~'],
    ['alpha beta gamma', 10, 'alpha beta~'],
    ['ab😀cd', 3, 'ab~'],
  ] as const) assert.equal(cut(text, limit, '~'), expected, text);
});
