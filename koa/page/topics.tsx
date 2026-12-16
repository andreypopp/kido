import { useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { createPortal, flushSync } from 'react-dom';
import { TopicsList } from '../../webview/ui/topics-list.tsx';
import { TopicTitle } from '../../webview/ui/topic-title.tsx';
import { Popup, type Anchor } from '../../webview/ui/popup.tsx';
import { createTopicOrder, type TopicRow, type TopicCurrent, type TopicKid } from '../../webview/ui/topic-row.ts';
import type { TopicId } from '../records.ts';

type Model = { rows: TopicRow[]; current: TopicCurrent; provisional: boolean; reading?: TopicId; unfiled: readonly TopicKid[]; form: 'wide' | 'narrow'; walking: boolean; clocks?(): void; focus(): void; onShow(id: string): void; onName(id: string, name: string): void; onArchive(id: string, archived: boolean): void; onMerge(from: string, into: string): void; onDrag(id: string | undefined): void; onChild(id: string): void };
function TopicsView({ model, host, slot, register, order }: { model: Model; host: HTMLElement; slot: HTMLElement; register(close: () => boolean): void; order: ReturnType<typeof createTopicOrder> }) {
  const [menu, setMenu] = useState<{ word: HTMLElement; anchor: Anchor }>();
  const child = typeof model.current !== 'string';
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
    for (const target of [host, slot]) { target.addEventListener('pointerdown', start, true); target.addEventListener('mousedown', start, true); }
    host.addEventListener('focusin', focus);
    const endings = ['pointerup', 'mouseup', 'pointercancel', 'click', 'dragend', 'drop'] as const;
    for (const type of endings) document.addEventListener(type, end);
    return () => { for (const target of [host, slot]) { target.removeEventListener('pointerdown', start, true); target.removeEventListener('mousedown', start, true); } host.removeEventListener('focusin', focus); for (const type of endings) document.removeEventListener(type, end); register(() => false); };
  });
  useLayoutEffect(() => {
    if (!menu) return;
    if (model.form === 'wide') { setMenu(undefined); return; }
    const box = host.getBoundingClientRect(), rect = menu.word.getBoundingClientRect();
    const observer = new ResizeObserver(() => { const bounds = host.getBoundingClientRect(), next = menu.word.getBoundingClientRect(); if (!menu.word.isConnected || bounds.width !== box.width || bounds.height !== box.height || next.top !== rect.top || (child ? next.right !== rect.right : next.left !== rect.left || next.width !== rect.width)) close(); });
    observer.observe(host); observer.observe(menu.word);
    return () => observer.disconnect();
  }, [menu, model.form, host, child]);
  const current = model.rows.find(row => row.id === model.current);
  useLayoutEffect(() => { model.clocks?.(); }, [model, menu]);
  const open = (word: HTMLElement) => after(() => { const rect = word.getBoundingClientRect(); setMenu({ word, anchor: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom } }); });
  const provisionalName = <span className="ko-topics-line-name">New topic</span>;
  const list = model.provisional && model.form === 'narrow' ? <button type="button" tabIndex={-1} className="ko-topics-line" data-topic-colour="new" aria-haspopup="dialog" onClick={event => open(event.currentTarget)}>{provisionalName}
    {model.rows.some(row => !row.archived) && <span className="ko-topics-line-rest">{model.rows.filter(row => !row.archived).length} more</span>}</button>
    : <TopicsList all="all" {...model} {...callbacks} order={order} onOpen={open} />;
  return <>{model.form === 'wide' && (current ? <TopicTitle row={current} /> : model.provisional && <div className="ko-topics-line" data-topic-colour="new">{provisionalName}</div>)}{model.form === 'narrow' && child ? createPortal(list, slot) : list}{menu && <Popup anchor={menu.anchor} align={child ? 'end' : 'start'} label="Topics" onClose={() => { close(); }}><div className="koa-topics-popup"><TopicsList all="all" {...model} {...callbacks} form="wide" order={order} holder={popupInteractions.current} /></div></Popup>}</>;
}
export function mountTopics(host: HTMLElement, slot: HTMLElement) {
  const root = createRoot(host);
  const order = createTopicOrder();
  let close = () => false, current: Model | undefined;
  const register = (next: () => boolean) => { close = next; };
  const paint = () => flushSync(() => root.render(current ? <TopicsView model={current} host={host} slot={slot} register={register} order={order} /> : null));
  return {
    render(model: Omit<Model, 'reading'> | undefined) { current = model && { ...model, reading: current?.reading }; paint(); },
    reading(topic: TopicId | undefined) {
      if (!current || current.reading === topic) return;
      current = { ...current, reading: topic }; paint();
    },
    closeMenu: () => close(), current: () => current?.current, order: () => current ? ['all', ...order.ids()] : [],
  };
}
