import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { Band } from './band.tsx';
import { Chip } from './chip.tsx';
import { messageTime } from './date-label.ts';
import { FilledButton } from './filled-button.tsx';
import { FootCells } from './foot-cells.tsx';
import { KeysCard } from './keys-card.tsx';
import { LineField } from './line-field.tsx';
import { Meter } from './meter.tsx';
import { Page } from './page.tsx';
import { PathRow } from './path-row.tsx';
import { Pill } from './pill.tsx';
import { TextButton } from './text-button.tsx';
import { ToggleWord } from './toggle-word.tsx';
import { ToggleWords } from './toggle-words.tsx';

test('message time gives the local day and year only when needed', () => {
  const today = new Date(2026, 11, 24);
  assert.equal(messageTime(new Date(2026, 11, 24, 0, 5).getTime(), today), '00:05');
  assert.equal(messageTime(new Date(2026, 11, 23, 14, 2).getTime(), today), 'Dec 23 14:02');
  assert.equal(messageTime(new Date(2025, 11, 24, 14, 2).getTime(), today), '2025 Dec 24 14:02');
});

test('Band off wraps direct text in its dimmed content', () => {
  const markup = renderToStaticMarkup(<Band tint="neutral" bar="none" width="pane" off>Direct text</Band>);
  assert.match(markup, /class="ko-band-content">Direct text<\/div>/);
});

test('component markup reports controls, labels and all semantic states', () => {
  const noop = () => {};
  for (const kind of ['rest', 'main', 'danger'] as const) for (const disabled of [false, true]) {
    const markup = renderToStaticMarkup(<TextButton kind={kind} disabled={disabled} onClick={noop}>Action</TextButton>);
    assert.match(markup, new RegExp('ko-text-button-' + kind));
    assert.equal(markup.includes('disabled=""'), disabled);
    assert.match(markup, /type="button"/);
  }
  for (const value of ['folder', 'all']) {
    const markup = renderToStaticMarkup(<ToggleWords words={[{ value: 'folder', label: 'Folder' }, { value: 'all', label: 'All' }]} value={value} onChange={noop} />);
    assert.match(markup, new RegExp('aria-pressed="true">' + (value === 'all' ? 'All' : 'Folder')));
    assert.equal((markup.match(/aria-pressed="false"/g) ?? []).length, 1);
  }
  for (const tone of ['rest', 'error'] as const) for (const onOpen of [undefined, noop]) {
    const markup = renderToStaticMarkup(<Chip icon="▫" name="image.png" detail="12 KB" tone={tone} onOpen={onOpen} onRemove={noop} />);
    assert.match(markup, new RegExp('ko-chip-' + tone));
    assert.match(markup, /aria-label="Remove image.png"/);
    assert.equal((markup.match(/<button/g) ?? []).length, onOpen ? 2 : 1);
  }
  for (const expanded of [undefined, false, true]) {
    const markup = renderToStaticMarkup(<Pill label="Activity" expanded={expanded} onClick={noop}><span>Details</span></Pill>);
    assert.match(markup, /^<button[^>]*type="button"[^>]*class="ko-pill"[^>]*tabindex="-1"[^>]*aria-label="Activity"/);
    assert.equal(markup.match(/aria-expanded="([^"]+)"/)?.[1], expanded === undefined ? undefined : String(expanded));
    assert.match(markup, /<span>Details<\/span><\/button>$/);
  }
  for (const state of ['rest', 'error'] as const) {
    const markup = renderToStaticMarkup(<LineField label="Answer" value="text" state={state} onChange={noop} />);
    assert.match(markup, /aria-label="Answer"/);
    assert.match(markup, new RegExp('aria-invalid="' + (state === 'error') + '"'));
    assert.match(markup, /value="text"/);
  }
  for (const onClick of [undefined, noop]) {
    const markup = renderToStaticMarkup(<PathRow crumbs={[{ label: 'Parent', onClick: noop }, { label: 'Current', onClick }]} />);
    assert.match(markup, onClick ? /<button[^>]*aria-current="page"[^>]*>Current/ : /<span[^>]*aria-current="page"[^>]*>Current/);
    assert.equal((markup.match(/aria-current=/g) ?? []).length, 1);
  }
  assert.match(renderToStaticMarkup(<FootCells cells={[{ key: 'a', width: 80, content: 'fixed' }]} />), /--ko-cell-width:80/);
  for (const tone of ['rest', 'warning'] as const) for (const [part, expected] of [[-1, 0], [0.38, 38], [2, 100], [NaN, 0]]) {
    const markup = renderToStaticMarkup(<Meter part={part} tone={tone} />);
    assert.match(markup, /role="meter"/);
    assert.match(markup, new RegExp('aria-valuenow="' + expected + '"'));
    assert.match(markup, new RegExp('ko-meter-' + tone));
  }
  assert.match(renderToStaticMarkup(<Page>Content</Page>), /class="ko-ui ko-page"/);
  for (const tint of ['accent', 'neutral', 'none'] as const) for (const bar of ['accent', 'neutral', 'warning', 'error', 'none'] as const) for (const width of ['measure', 'pane'] as const) {
    const markup = renderToStaticMarkup(<Band tint={tint} bar={bar} width={width}>Content</Band>);
    assert.match(markup, new RegExp('ko-band-tint-' + tint + ' ko-band-bar-' + bar + ' ko-band-width-' + width));
  }
});

test('KeysCard renders its groups from data, a chip for each key, and one close control', () => {
  const markup = renderToStaticMarkup(<KeysCard title="Keys" groups={[{ name: 'Move', rows: [{ chips: ['j', '↓'], label: 'Next row' }, { chips: ['⌘', 'Return'], label: 'Save' }] }, { name: 'View', rows: [{ chips: ['?'], label: 'This list' }] }]} onClose={() => {}} />);
  assert.match(markup, /^<div class="ko-keys"><h2 class="ko-keys-title">Keys<button type="button" class="ko-keys-close" aria-label="Close">✕<\/button><\/h2>/);
  assert.deepEqual([...markup.matchAll(/data-key-group="([^"]+)"/g)].map(match => match[1]), ['Move', 'View']);
  assert.equal((markup.match(/<kbd class="ko-key">/g) ?? []).length, 5);
  assert.match(markup, /<dt class="ko-keys-chips"><kbd class="ko-key">⌘<\/kbd><kbd class="ko-key">Return<\/kbd><\/dt><dd class="ko-keys-label">Save<\/dd>/);
  assert.equal((markup.match(/<button/g) ?? []).length, 1);
});
test('TextButton takes a label for a control whose text does not name it', () => {
  assert.match(renderToStaticMarkup(<TextButton kind="rest" label="Hide the tree" onClick={() => {}}>‹</TextButton>), /aria-label="Hide the tree"/);
});

test('FilledButton has a main part and an arrow part, each with its own off state', () => {
  const plain = renderToStaticMarkup(<FilledButton onClick={() => {}}>Send</FilledButton>);
  assert.equal(plain, '<span class="ko-filled"><button type="button" class="ko-filled-main">Send</button></span>');
  const split = renderToStaticMarkup(<FilledButton disabled onClick={() => {}} arrow={{ label: 'Send menu', expanded: true, onClick: () => {} }}>No agent</FilledButton>);
  assert.match(split, /<button type="button" class="ko-filled-main" disabled="">No agent<\/button>/);
  assert.match(split, /<button type="button" class="ko-filled-arrow" aria-label="Send menu" aria-haspopup="menu" aria-expanded="true"><\/button>/);
});
test('ToggleWord is one pressed word, with the same markup on and off but its state', () => {
  const on = renderToStaticMarkup(<ToggleWord on mark="underline" onChange={() => {}}>Comments 4</ToggleWord>);
  const off = renderToStaticMarkup(<ToggleWord on={false} mark="underline" onChange={() => {}}>Comments 4</ToggleWord>);
  assert.equal(on, '<button type="button" class="ko-toggle-word ko-toggle-word-marked" aria-pressed="true">Comments 4</button>');
  assert.equal(off, on.replace('aria-pressed="true"', 'aria-pressed="false"'));
  assert.match(renderToStaticMarkup(<ToggleWord on={false} disabled onChange={() => {}}>Wrap</ToggleWord>), /class="ko-toggle-word" aria-pressed="false" disabled=""/);
});

test('LineField takes a hint and a form with no line at rest, and keeps its one input', () => {
  const plain = renderToStaticMarkup(<LineField value="" state="rest" label="Filter files" onChange={() => {}} />);
  assert.match(plain, /^<input class="ko-line-field" aria-label="Filter files"/);
  const bare = renderToStaticMarkup(<LineField value="" state="rest" label="Filter files" rest="none" hint="/" onChange={() => {}} />);
  assert.match(bare, /^<span class="ko-line-field-row ko-line-field-bare" aria-invalid="false"><input class="ko-line-field ko-line-field-in" aria-label="Filter files"/);
  assert.match(bare, /<span class="ko-line-field-hint" aria-hidden="true">\/<\/span><\/span>$/);
  assert.equal((bare.match(/<input/g) ?? []).length, 1);
});
