import { useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { TopicsList } from '../../webview/ui/topics-list.tsx';
import { TopicTitle } from '../../webview/ui/topic-title.tsx';
import { Popup, type Anchor } from '../../webview/ui/popup.tsx';
import { createTopicOrder, type TopicRow } from '../../webview/ui/topic-row.ts';

type Model = { rows: TopicRow[]; current: string; newId: string; form: 'wide' | 'narrow'; walking: boolean; focus(): void; onShow(id: string): void; onName(id: string, name: string): void; onArchive(id: string, archived: boolean): void; onMerge(from: string, into: string): void; onDrag(id: string | undefined): void; onChild(id: string): void };
function TopicsView({ model, host, register, order }: { model: Model; host: HTMLElement; register(close: () => boolean): void; order: ReturnType<typeof createTopicOrder> }) {
  const [menu, setMenu] = useState<{ word: HTMLElement; anchor: Anchor }>();
  const gesture = useRef({ active: false, pending: false }), walkHold = useRef({}), popupHold = useRef({}), popupInteractions = useRef({});
  order.hold(walkHold.current, model.walking); order.hold(popupHold.current, !!menu);
  if (!menu) order.hold(popupInteractions.current, false);
  useLayoutEffect(() => () => { order.hold(walkHold.current, false); order.hold(popupHold.current, false); order.hold(popupInteractions.current, false); }, [order]);
  const focusComposer = () => { if (gesture.current.active) gesture.current.pending = true; else model.focus(); };
  const after = (callback: () => void) => { callback(); focusComposer(); };
  const close = () => { if (!menu) return false; after(() => setMenu(undefined)); return true; };
  const callbacks = {
    onShow: (id: string) => after(() => { if (!menu || id !== model.current) { setMenu(undefined); model.onShow(id); } }),
    onName: (id: string, name: string) => after(() => model.onName(id, name)),
    onArchive: (id: string, archived: boolean) => after(() => model.onArchive(id, archived)),
    onMerge: (from: string, into: string) => after(() => model.onMerge(from, into)),
    onChild: (id: string) => after(() => { setMenu(undefined); model.onChild(id); }),
    onDrag: (id: string | undefined) => { if (id === undefined) after(() => model.onDrag(id)); else model.onDrag(id); },
  };
  useLayoutEffect(() => {
    register(close);
    const focus = (event: FocusEvent) => { if (event.target instanceof HTMLElement && event.target.getAttribute('role') === 'listbox') focusComposer(); };
    const start = () => { gesture.current.active = true; };
    const end = () => { gesture.current.active = false; if (gesture.current.pending) { gesture.current.pending = false; model.focus(); } };
    host.addEventListener('pointerdown', start, true);
    host.addEventListener('mousedown', start, true);
    host.addEventListener('focusin', focus);
    const endings = ['pointerup', 'mouseup', 'pointercancel', 'click', 'dragend', 'drop'] as const;
    for (const type of endings) document.addEventListener(type, end);
    return () => { host.removeEventListener('pointerdown', start, true); host.removeEventListener('mousedown', start, true); host.removeEventListener('focusin', focus); for (const type of endings) document.removeEventListener(type, end); register(() => false); };
  });
  useLayoutEffect(() => {
    if (!menu) return;
    if (model.form === 'wide') { setMenu(undefined); return; }
    const box = host.getBoundingClientRect(), rect = menu.word.getBoundingClientRect();
    const observer = new ResizeObserver(() => { const bounds = host.getBoundingClientRect(), next = menu.word.getBoundingClientRect(); if (!menu.word.isConnected || bounds.width !== box.width || bounds.height !== box.height || next.left !== rect.left || next.top !== rect.top || next.width !== rect.width) close(); });
    observer.observe(host); observer.observe(menu.word);
    return () => observer.disconnect();
  }, [menu, model.form, host]);
  const current = model.rows.find(row => row.id === model.current);
  return <>{model.form === 'wide' && current && <TopicTitle row={current} />}<TopicsList first={{ type: 'new', id: model.newId }} {...model} {...callbacks} order={order} onOpen={word => after(() => { const rect = word.getBoundingClientRect(); setMenu({ word, anchor: { left: rect.left, top: rect.top, bottom: rect.bottom } }); })} />{menu && <Popup anchor={menu.anchor} label="Topics" onClose={() => { close(); }}><div className="koa-topics-popup"><TopicsList first={{ type: 'new', id: model.newId }} {...model} {...callbacks} form="wide" order={order} holder={popupInteractions.current} /></div></Popup>}</>;
}
export function mountTopics(host: HTMLElement): { render(model: Model | undefined): void; closeMenu(): boolean; order(): readonly string[] } {
  const root = createRoot(host);
  const order = createTopicOrder();
  let close = () => false, current: Model | undefined;
  const register = (next: () => boolean) => { close = next; };
  return { render: model => { current = model; flushSync(() => root.render(model ? <TopicsView model={model} host={host} register={register} order={order} /> : null)); }, closeMenu: () => close(), order: () => current ? [current.newId, ...order.ids()] : [] };
}
