import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { Popup, type Anchor } from '../../webview/ui/popup.tsx';
import { List } from '../../webview/ui/list.tsx';
import type { ThinkingLevel } from '../koa-records.ts';

export type Choice = { kind: 'model'; id: string; provider: string } | { kind: 'thinking'; id: ThinkingLevel };
export type Picker = { kind: 'model' | 'thinking'; choices: readonly Choice[]; current: readonly number[]; anchor: Anchor; search: string };

function PickerView({ picker, choose, close }: { picker: Picker; choose(choice: Choice): void; close(): void }) {
  const [search, setSearch] = useState(picker.search);
  const [marked, setMarked] = useState(0);
  const ref = useRef<HTMLDivElement>(null);
  const [markWidth, setMarkWidth] = useState(0);
  const [check, setCheck] = useState<HTMLSpanElement | null>(null);
  const choices = useMemo(() => {
    const query = search.toLowerCase();
    return picker.choices.filter(choice => (choice.kind === 'model' ? choice.provider + '/' + choice.id : choice.id).toLowerCase().includes(query));
  }, [picker.choices, search]);
  useLayoutEffect(() => {
    const next = Math.max(0, choices.findIndex(choice => picker.current.some(index => picker.choices[index] === choice)));
    setMarked(next);
    const frame = requestAnimationFrame(() => ref.current?.querySelectorAll<HTMLElement>('[role="option"]')[next]?.scrollIntoView({ block: 'nearest', inline: 'nearest' }));
    return () => cancelAnimationFrame(frame);
  }, [choices, picker.choices, picker.current]);
  useLayoutEffect(() => {
    const frame = requestAnimationFrame(() => ref.current?.querySelector<HTMLElement>('[role="listbox"]')?.focus());
    return () => cancelAnimationFrame(frame);
  }, []);
  useLayoutEffect(() => {
    const row = check?.parentElement;
    if (!check || !row) return;
    const measure = () => setMarkWidth(check.getBoundingClientRect().width + parseFloat(getComputedStyle(row).columnGap));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(check); observer.observe(row);
    return () => observer.disconnect();
  }, [check]);
  return <Popup anchor={{ ...picker.anchor, left: picker.anchor.left - markWidth }} label={picker.kind === 'model' ? 'Model' : 'Thinking'} onClose={close}>
    <div ref={ref} className="koa-picker" onKeyDown={event => {
      if (event.ctrlKey || event.metaKey || event.altKey || event.nativeEvent.isComposing) return;
      if (event.key === 'Backspace') { event.preventDefault(); setSearch(value => value.slice(0, -1)); }
      else if (event.key.length === 1) { event.preventDefault(); setSearch(value => value + event.key); }
    }}>
      <List rows={choices} marked={marked} from="top" group={(choice, index) => picker.kind === 'model' && choice.kind === 'thinking' && choices[index - 1]?.kind !== 'thinking' ? 'Thinking' : undefined} label={picker.kind === 'model' ? 'Models' : 'Thinking levels'} onMark={setMarked} onChoose={index => { const choice = choices[index]; if (choice) choose(choice); }} row={choice => <>
        <span ref={choice === choices[0] ? setCheck : undefined} className="ko-row-check">{picker.current.some(index => picker.choices[index] === choice) ? '✓' : ''}</span>
        <span className="ko-row-name">{choice.id}</span>
        {choice.kind === 'model' && <span className="ko-row-tag">{choice.provider}</span>}
      </>} />
      {!choices.length && <div className="ko-row-group">no matches</div>}
    </div>
  </Popup>;
}

export function mountPicker(host: HTMLElement, choose: (choice: Choice) => void, close: () => void): (picker: Picker | undefined) => void {
  const root = createRoot(host);
  return picker => flushSync(() => root.render(picker ? <PickerView picker={picker} choose={choose} close={close} /> : null));
}
