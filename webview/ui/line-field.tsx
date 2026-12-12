import { useLayoutEffect, useRef, type CSSProperties, type KeyboardEvent, type ReactNode, type Ref } from 'react';
export function LineField(props: { value: string; state: 'rest' | 'error'; placeholder?: string; label: string; lines?: number; rest?: 'line' | 'none'; hint?: ReactNode; inputRef?: Ref<HTMLInputElement>; onKeyDown?(event: KeyboardEvent<HTMLInputElement>): void; onChange(value: string): void }): ReactNode {
  const area = useRef<HTMLTextAreaElement>(null);
  const metrics = useRef<HTMLSpanElement>(null);
  const resize = useRef<(() => void) | undefined>(undefined);
  const multiline = props.lines !== undefined;
  useLayoutEffect(() => {
    const node = area.current, view = node?.ownerDocument.defaultView;
    if (!node || !view) return;
    resize.current = () => {
      const overflow = node.style.overflowY, scroll = node.scrollTop;
      const atEnd = node === node.ownerDocument.activeElement && node.selectionStart === node.value.length && node.selectionEnd === node.value.length;
      node.style.overflowY = 'hidden';
      node.style.height = 'auto';
      const cap = parseFloat(view.getComputedStyle(node).maxHeight);
      node.style.height = `${Math.ceil(Number.isFinite(cap) ? Math.min(node.scrollHeight, cap) : node.scrollHeight)}px`;
      node.style.overflowY = overflow;
      node.scrollTop = atEnd ? node.scrollHeight - node.clientHeight : scroll;
    };
    resize.current();
  }, [props.value, props.lines]);
  useLayoutEffect(() => {
    const node = area.current, metric = metrics.current, view = node?.ownerDocument.defaultView;
    if (!node || !metric || !view) return;
    let width = node.getBoundingClientRect().width, line = metric.getBoundingClientRect().height;
    let frame: number | undefined;
    const observer = new view.ResizeObserver(() => {
      const nextWidth = node.getBoundingClientRect().width, nextLine = metric.getBoundingClientRect().height;
      if (width === nextWidth && line === nextLine) return;
      width = nextWidth;
      line = nextLine;
      if (frame === undefined) frame = view.requestAnimationFrame(() => { frame = undefined; resize.current?.(); });
    });
    observer.observe(node);
    observer.observe(metric);
    return () => { resize.current = undefined; if (frame !== undefined) view.cancelAnimationFrame(frame); observer.disconnect(); };
  }, [multiline]);
  const shared = { className: 'ko-line-field', 'aria-label': props.label, 'aria-invalid': props.state === 'error', value: props.value, placeholder: props.placeholder };
  if (props.lines === undefined && props.hint !== undefined) return <span className={`ko-line-field-row${props.rest === 'none' ? ' ko-line-field-bare' : ''}`} aria-invalid={props.state === 'error'}><input {...shared} className="ko-line-field ko-line-field-in" ref={props.inputRef} type="text" onKeyDown={props.onKeyDown} onChange={event => props.onChange(event.currentTarget.value)} /><span className="ko-line-field-hint" aria-hidden="true">{props.hint}</span></span>;
  return props.lines === undefined
    ? <input {...shared} className={`ko-line-field${props.rest === 'none' ? ' ko-line-field-bare' : ''}`} ref={props.inputRef} type="text" onKeyDown={props.onKeyDown} onChange={event => props.onChange(event.currentTarget.value)} />
    : <div className="ko-line-field-wrap"><textarea {...shared} ref={area} rows={1} style={{ '--ko-lines': props.lines } as CSSProperties} onChange={event => props.onChange(event.currentTarget.value)} /><span ref={metrics} className="ko-line-field-metrics" aria-hidden="true" /></div>;
}
