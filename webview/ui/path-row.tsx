import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
export type Crumb = { label: string; onClick?(): void };
export function PathRow(props: { crumbs: readonly Crumb[]; onBack?(): void; onMore?(cut: readonly Crumb[], word: HTMLElement): void }): ReactNode {
  const ref = useRef<HTMLElement>(null);
  const full = useRef<HTMLDivElement>(null);
  const collapsed = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const restore = useRef(false);
  const measure = useRef<() => void>(() => {});
  const [cut, setCut] = useState(0);
  const last = props.crumbs.length - 1;
  const most = props.onMore ? Math.max(0, last - 1) : 0;
  const visible = Math.min(cut, most);
  const canCut = most > 0;
  const moreRef = useCallback((node: HTMLButtonElement | null) => {
    if (!node && trigger.current && trigger.current === trigger.current.ownerDocument.activeElement) restore.current = true;
    trigger.current = node;
  }, []);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    if (restore.current && visible === 0) {
      restore.current = false;
      const target = node.querySelectorAll(':scope > .ko-path-crumb').item(1)?.querySelector<HTMLElement>('.ko-path-name');
      if (target) { if (target.tabIndex < 0) target.tabIndex = -1; target.focus({ preventScroll: true }); }
    }
    measure.current = () => {
      const whole = full.current, partial = collapsed.current;
      if (!most || !whole || !partial) { setCut(0); return; }
      const crumbs = [...whole.querySelectorAll(':scope > .ko-path-crumb')].map(crumb => crumb.getBoundingClientRect());
      const marker = partial.querySelector('.ko-path-more')?.getBoundingClientRect();
      const first = crumbs[0], second = crumbs[1];
      if (!marker || !first || !second) { setCut(0); return; }
      const available = node.getBoundingClientRect().width;
      const width = whole.getBoundingClientRect().width;
      let next = 0;
      if (width > available) {
        const gap = second.left - first.right;
        let needed = width + marker.width + gap;
        next = most;
        for (let index = 1; index <= most; index++) {
          needed -= crumbs[index].width + gap;
          if (needed <= available) { next = index; break; }
        }
      }
      setCut(next);
    };
    measure.current();
  });
  useLayoutEffect(() => {
    const node = ref.current, whole = full.current, view = node?.ownerDocument.defaultView;
    if (!node || !whole || !view || !canCut) return;
    const observer = new view.ResizeObserver(() => measure.current());
    observer.observe(node);
    observer.observe(whole);
    return () => observer.disconnect();
  }, [canCut]);
  const name = (crumb: Crumb, index: number) => crumb.onClick ? <button type="button" className="ko-path-name" aria-current={index === last ? 'page' : undefined} onClick={crumb.onClick}>{crumb.label}</button> : <span className="ko-path-name" aria-current={index === last ? 'page' : undefined}>{crumb.label}</span>;
  const divider = <span className="ko-path-divider" aria-hidden="true">›</span>;
  const row = (count: number, measuring: boolean) => <>{props.onBack && <button type="button" className="ko-path-back" aria-label="Back" onClick={props.onBack}>‹</button>}{props.crumbs.map((crumb, index) => index > 0 && index <= count ? index === 1 && <span className="ko-path-crumb ko-path-more" key="more">{divider}<button ref={measuring ? undefined : moreRef} type="button" className="ko-path-name" aria-label={`${count} more`} aria-haspopup="dialog" onClick={event => props.onMore?.(props.crumbs.slice(1, count + 1), event.currentTarget)}>…</button></span> : <span className="ko-path-crumb" key={index}>{index > 0 && divider}{name(crumb, index)}</span>)}</>;
  return <nav ref={ref} className="ko-path-row" aria-label="Path">{canCut && <div className="ko-path-measure" aria-hidden="true" inert><div ref={full} className="ko-path-row">{row(0, true)}</div><div ref={collapsed} className="ko-path-row">{row(1, true)}</div></div>}{row(visible, false)}</nav>;
}
