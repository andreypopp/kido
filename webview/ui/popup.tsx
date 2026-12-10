import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
export type Anchor = { left: number; top: number; bottom: number };
export function Popup(props: { anchor: Anchor; label: string; onClose(): void; children: ReactNode }): ReactNode {
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(props.onClose);
  close.current = props.onClose;
  const [position, setPosition] = useState<{ left: number; top: number }>();
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const owner = node.ownerDocument;
    const view = owner.defaultView;
    const parent = node.offsetParent;
    if (!view || !(parent instanceof view.HTMLElement)) return;
    const place = () => {
      const style = view.getComputedStyle(node);
      const gap = parseFloat(style.marginBlockStart);
      const inset = parseFloat(style.scrollMarginInlineStart);
      const rowInset = parseFloat(style.textIndent);
      const { width, height } = node.getBoundingClientRect();
      const left = Math.max(inset, Math.min(props.anchor.left - rowInset - node.clientLeft, parent.clientWidth - width - inset));
      const over = props.anchor.top - gap - height;
      const top = over >= inset ? over : props.anchor.bottom + gap;
      setPosition({ left: Math.floor(left), top: Math.floor(Math.max(inset, Math.min(top, parent.clientHeight - height - inset)) - gap) });
    };
    place();
    const observer = new view.ResizeObserver(place);
    observer.observe(node);
    observer.observe(parent);
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); close.current(); }
    };
    const outside = (event: PointerEvent) => {
      if (event.target instanceof view.Node && !node.contains(event.target)) close.current();
    };
    owner.addEventListener('keydown', key);
    owner.addEventListener('pointerdown', outside);
    return () => {
      observer.disconnect();
      owner.removeEventListener('keydown', key);
      owner.removeEventListener('pointerdown', outside);
    };
  }, [props.anchor.left, props.anchor.top, props.anchor.bottom]);
  return <div ref={ref} className="ko-popup" role="dialog" aria-label={props.label} style={{ left: position?.left, top: position?.top, visibility: position ? undefined : 'hidden' }}>{props.children}</div>;
}
