import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Band } from '@ui/band.tsx';
export function MessagePreview(props: { kind: 'user' | 'read' | 'unread' | 'waiting'; time: string; children: ReactNode }): ReactNode {
  const body = useRef<HTMLDivElement>(null);
  const [cut, setCut] = useState(false), [open, setOpen] = useState(false);
  const lines = props.kind === 'unread' ? 6 : 3;
  useLayoutEffect(() => {
    const el = body.current;
    if (!el) return;
    let width = -1;
    const fit = () => {
      const box = el.getBoundingClientRect();
      if (box.width === width) return;
      width = box.width;
      el.style.maxHeight = '';
      const limit = lines * parseFloat(getComputedStyle(el).lineHeight);
      if (open || el.scrollHeight <= limit + 0.5) { setCut(false); return; }
      const range = el.ownerDocument.createRange();
      range.selectNodeContents(el);
      let end = 0;
      for (const rect of range.getClientRects()) { const bottom = rect.bottom - box.top; if (bottom <= limit + 0.5 && bottom > end) end = bottom; }
      el.style.maxHeight = `${Math.ceil(end || limit)}px`;
      setCut(true);
    };
    fit();
    const sizes = new ResizeObserver(fit);
    sizes.observe(el);
    return () => sizes.disconnect();
  }, [lines, open]);
  const row = <div className={`ko-preview ko-preview-${props.kind}`}>
    <div ref={body} className="ko-preview-body ko-prose">{props.children}</div>
    <span className="ko-time">{props.time}</span>
    {cut && <button type="button" className="ko-preview-more" onClick={event => { event.stopPropagation(); setOpen(true); }}>show more</button>}
  </div>;
  if (props.kind === 'user') return <Band tint="accent" bar="accent" width="measure">{row}</Band>;
  if (props.kind === 'waiting') return <Band tint="neutral" bar="none" width="measure">{row}</Band>;
  return row;
}
