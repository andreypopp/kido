import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
export type Anchor = { left: number; right?: number; top: number; bottom: number };
export function Popup(props: { anchor: Anchor | 'above'; label: string; kind?: 'topics'; role?: 'dialog' | 'menu'; align?: 'start' | 'end'; opener?: Element | null; closeOnEscape?: boolean; onClose(): void; children: ReactNode }): ReactNode {
  const ref = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const close = useRef(props.onClose);
  close.current = props.onClose;
  const opener = useRef(props.opener);
  opener.current = props.opener;
  const escape = useRef(props.closeOnEscape);
  escape.current = props.closeOnEscape;
  const anchor = props.anchor === 'above' ? undefined : props.anchor;
  const end = anchor && props.align === 'end' ? anchor.right ?? anchor.left : undefined;
  const [position, setPosition] = useState<{ left: number; top: number; height: number }>();
  const place = useRef<() => void>(undefined);
  useLayoutEffect(() => {
    const node = ref.current, natural = content.current;
    if (!node || !natural || !anchor) return;
    const { left, top, bottom } = anchor;
    const owner = node.ownerDocument;
    const view = owner.defaultView;
    const parent = node.offsetParent;
    if (!view || !(parent instanceof view.HTMLElement)) return;
    place.current = () => {
      const style = view.getComputedStyle(node);
      const gap = parseFloat(style.marginBlockStart);
      const inset = parseFloat(style.scrollMarginInlineStart);
      const rowInset = parseFloat(style.textIndent) + parseFloat(view.getComputedStyle(natural).paddingInlineStart);
      const width = node.getBoundingClientRect().width;
      const whole = natural.getBoundingClientRect().height + node.offsetHeight - node.clientHeight;
      const x = Math.max(inset, Math.min(end === undefined ? left - rowInset - node.clientLeft : end - width, parent.clientWidth - width - inset));
      const over = top - gap - inset, under = parent.clientHeight - bottom - gap - inset;
      const above = whole <= over || (whole > under && over >= under);
      const height = Math.floor(Math.max(0, Math.min(whole, above ? over : under)));
      const next = { left: Math.floor(x), top: Math.floor((above ? top - gap - height : bottom + gap) - gap), height };
      setPosition(old => old && old.left === next.left && old.top === next.top && old.height === next.height ? old : next);
    };
    const observer = new view.ResizeObserver(() => place.current?.());
    observer.observe(node);
    observer.observe(parent);
    observer.observe(natural);
    return () => { place.current = undefined; observer.disconnect(); };
  }, [anchor?.left, anchor?.top, anchor?.bottom, end]);
  useLayoutEffect(() => place.current?.());
  useLayoutEffect(() => {
    const node = ref.current, owner = node?.ownerDocument, view = owner?.defaultView;
    if (!node || !owner || !view) return;
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && escape.current !== false) { event.preventDefault(); close.current(); }
    };
    const outside = (event: PointerEvent) => {
      if (event.target instanceof view.Node && !node.contains(event.target) && !opener.current?.contains(event.target)) close.current();
    };
    owner.addEventListener('keydown', key);
    owner.addEventListener('pointerdown', outside);
    return () => {
      owner.removeEventListener('keydown', key);
      owner.removeEventListener('pointerdown', outside);
    };
  }, []);
  return <div ref={ref} className={'ko-popup' + (props.kind === 'topics' ? ' ko-popup-topics' : '') + (anchor ? '' : ' ko-popup-above')} role={props.role ?? 'dialog'} aria-label={props.label} style={anchor && { left: position?.left, top: position?.top, maxHeight: position?.height, visibility: position ? undefined : 'hidden' }}><div ref={content} className="ko-popup-content">{props.children}</div></div>;
}
