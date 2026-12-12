import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { listKey } from './list-key.ts';
import { List } from './list.tsx';
import { Overlay } from './overlay.tsx';

test('listKey handles visual directions, edges, empty and invalid marks', () => {
  for (const from of ['top', 'bottom'] as const) {
    for (const key of ['ArrowUp', 'ArrowDown', 'Home', 'End']) {
      assert.equal(listKey(key, 0, 0, from), undefined);
      assert.equal(listKey(key, 0, 1, from), 0);
      assert.equal(listKey(key, -20, 1, from), 0);
      assert.equal(listKey(key, 20, 1, from), 0);
    }
    for (const key of ['Enter', 'Escape', 'x', 'ArrowLeft', ' ']) assert.equal(listKey(key, 1, 4, from), undefined);
  }
  for (const [from, key, marked, expected] of [
    ['top', 'ArrowUp', 1, 0], ['top', 'ArrowDown', 1, 2], ['top', 'Home', 2, 0], ['top', 'End', 1, 3],
    ['bottom', 'ArrowUp', 1, 2], ['bottom', 'ArrowDown', 1, 0], ['bottom', 'Home', 1, 3], ['bottom', 'End', 2, 0],
    ['top', 'ArrowUp', 0, 0], ['top', 'ArrowDown', 3, 3], ['bottom', 'ArrowUp', 3, 3], ['bottom', 'ArrowDown', 0, 0],
    ['top', 'ArrowUp', -1, 0], ['top', 'ArrowDown', 9, 3], ['bottom', 'ArrowUp', -1, 0], ['bottom', 'ArrowDown', 9, 3],
  ] as const) assert.equal(listKey(key, marked, 4, from), expected, [from, key, marked].join('/'));
});

test('List active descendant exists only for a valid marked row', () => {
  for (const rows of [[], ['only'], ['first', 'second']]) for (const marked of [-1, 0, 1, 9, NaN, 0.5]) {
    const markup = renderToStaticMarkup(<List rows={rows} marked={marked} from="top" label="Choices" row={row => row} onMark={() => {}} onChoose={() => {}} />);
    const active = markup.match(/aria-activedescendant="([^"]+)"/)?.[1];
    const valid = Number.isInteger(marked) && marked >= 0 && marked < rows.length;
    assert.equal(active !== undefined, valid, JSON.stringify({ rows, marked }));
    if (active) assert.ok(markup.includes('id="' + active + '"'));
  }
});

test('Overlay exposes a modal and can receive fallback focus', () => {
  const markup = renderToStaticMarkup(<Overlay label="Preview" onClose={() => {}}>Image</Overlay>);
  assert.match(markup, /role="dialog"/);
  assert.match(markup, /aria-modal="true"/);
  assert.match(markup, /aria-label="Preview"/);
  assert.match(markup, /tabindex="-1"/);
});
