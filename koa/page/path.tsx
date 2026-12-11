import { useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { PathRow, type Crumb } from '../../webview/ui/path-row.tsx';
import { Popup, type Anchor } from '../../webview/ui/popup.tsx';
import { List } from '../../webview/ui/list.tsx';

type Path = { crumbs: readonly Crumb[]; onBack(): void };
function PathView({ path, host, register }: { path: Path; host: HTMLElement; register(close: () => boolean): void }) {
  const [menu, setMenu] = useState<{ crumbs: readonly Crumb[]; anchor: Anchor; word: HTMLElement }>();
  const [marked, setMarked] = useState(0);
  const ref = useRef<HTMLDivElement>(null);
  const closeMenu = () => {
    if (!menu) return false;
    setMenu(undefined);
    requestAnimationFrame(() => { (menu.word.isConnected ? menu.word : host.querySelector<HTMLElement>(':scope > .ko-path-row > .ko-path-back'))?.focus(); });
    return true;
  };
  useLayoutEffect(() => { register(closeMenu); return () => register(() => false); });
  useLayoutEffect(() => {
    if (!menu) return;
    const width = host.getBoundingClientRect().width, rect = menu.word.getBoundingClientRect();
    const observer = new ResizeObserver(() => { const next = menu.word.getBoundingClientRect(); if (!menu.word.isConnected || host.getBoundingClientRect().width !== width || next.left !== rect.left || next.width !== rect.width) closeMenu(); });
    observer.observe(host); observer.observe(menu.word);
    return () => observer.disconnect();
  }, [menu, host]);
  useLayoutEffect(() => { if (menu) ref.current?.querySelector<HTMLElement>('[role=listbox]')?.focus(); }, [menu]);
  return <><PathRow crumbs={path.crumbs} onBack={path.onBack} onMore={(crumbs, word) => { const rect = word.getBoundingClientRect(); setMarked(0); setMenu({ crumbs, word, anchor: { left: rect.left, top: rect.top, bottom: rect.bottom } }); }} />{menu && <Popup anchor={menu.anchor} label="View path" onClose={() => { closeMenu(); }}><div ref={ref} onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); closeMenu(); } event.stopPropagation(); }}><List rows={menu.crumbs} marked={marked} from="top" label="Ancestors" onMark={setMarked} onChoose={index => { menu.crumbs[index]?.onClick?.(); setMenu(undefined); }} row={crumb => <span className="ko-row-name">{crumb.label}</span>} /></div></Popup>}</>;
}
export function mountPath(host: HTMLElement): { render(path: Path | undefined): void; closeMenu(): boolean } {
  const root = createRoot(host);
  let close = () => false;
  const register = (next: () => boolean) => { close = next; };
  return { render: path => flushSync(() => root.render(path ? <PathView key={path.crumbs.map(crumb => crumb.label).join('/')} path={path} host={host} register={register} /> : null)), closeMenu: () => close() };
}
