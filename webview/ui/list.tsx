import { Fragment, useId, useLayoutEffect, useRef, type ReactNode } from 'react';
import { listKey, type From } from './list-key.ts';
export function List<T>(props: { rows: readonly T[]; marked: number; from: From; label: string; row(row: T, marked: boolean): ReactNode; group?(row: T, index: number): string | undefined; onMark(index: number): void; onChoose(index: number): void }): ReactNode {
  const id = useId();
  const ref = useRef<HTMLDivElement>(null);
  const keyboard = useRef<number | undefined>(undefined);
  const valid = Number.isInteger(props.marked) && props.marked >= 0 && props.marked < props.rows.length;
  useLayoutEffect(() => {
    const marked = keyboard.current;
    keyboard.current = undefined;
    const node = ref.current;
    if (!node || !valid || marked !== props.marked) return;
    const row = node.ownerDocument.getElementById(`${id}-${props.marked}`);
    if (!row) return;
    const owner = node.ownerDocument, view = owner.defaultView;
    if (!view) return;
    let scroll: HTMLElement | null = node;
    while (scroll && scroll !== owner.body && scroll !== owner.documentElement) {
      if (['auto', 'scroll', 'hidden'].includes(view.getComputedStyle(scroll).overflowY)) break;
      scroll = scroll.parentElement;
    }
    if (!scroll || scroll === owner.body || scroll === owner.documentElement) return;
    const bounds = scroll.getBoundingClientRect(), selected = row.getBoundingClientRect();
    const top = bounds.top + scroll.clientTop, bottom = top + scroll.clientHeight;
    if (selected.top < top) scroll.scrollTop += selected.top - top;
    else if (selected.bottom > bottom) scroll.scrollTop += selected.bottom - bottom;
  }, [props.marked, props.rows, valid]);
  return <div ref={ref} className={`ko-list ko-list-from-${props.from}`} role="listbox" tabIndex={0} aria-label={props.label} aria-activedescendant={valid ? `${id}-${props.marked}` : undefined} onKeyDown={event => {
    if (event.key === 'Enter' && valid) { event.preventDefault(); props.onChoose(props.marked); return; }
    const next = listKey(event.key, props.marked, props.rows.length, props.from);
    if (next === undefined) return;
    event.preventDefault();
    keyboard.current = next;
    props.onMark(next);
  }}>{props.rows.map((row, index) => {
    const label = props.group?.(row, index);
    const group = label !== undefined && <div className="ko-row-group" role="presentation">{label}</div>;
    return <Fragment key={index}>{props.from === 'top' && group}<div className="ko-row" role="option" id={`${id}-${index}`} aria-selected={index === props.marked} onPointerMove={() => { keyboard.current = undefined; props.onMark(index); }} onClick={() => { keyboard.current = undefined; props.onMark(index); props.onChoose(index); }}>{props.row(row, index === props.marked)}</div>{props.from === 'bottom' && group}</Fragment>;
  })}</div>;
}
