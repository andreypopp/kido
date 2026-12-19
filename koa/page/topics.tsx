import { useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { createPortal, flushSync } from 'react-dom';
import { TopicsList } from '../../webview/ui/topics-list.tsx';
import { TopicTitle } from '../../webview/ui/topic-title.tsx';
import { Popup, type Anchor } from '../../webview/ui/popup.tsx';
import { createTopicOrder, type TopicRow, type TopicCurrent, type TopicKid } from '../../webview/ui/topic-row.ts';

type Model = { rows: TopicRow[]; current: TopicCurrent; liveOrder?: readonly string[]; unfiled: readonly TopicKid[]; form: 'wide' | 'narrow'; walking: boolean; inboxHref: string; agent: string; clocks?(): void; onDayChange(): void; focus(): void; onShow(id: string): void; onName(id: string, name: string): void; onArchive(id: string, archived: boolean): void; onTitleArchive(id: string, archived: boolean, keyboard: boolean): void; onMerge(from: string, into: string): void; onDrag(id: string | undefined): void; onChild(id: string): void };
function TopicsView({ model, host, slot, inbox, marks, register, order }: { model: Model; host: HTMLElement; slot: HTMLElement;
  inbox: HTMLElement; marks: HTMLElement; register(close: () => boolean, open?: (word: HTMLElement) => void): void; order: ReturnType<typeof createTopicOrder> }) {
  const [menu, setMenu] = useState<{ word: HTMLElement; opener: HTMLElement; anchor: Anchor; preserveFocus: boolean }>();
  const child = typeof model.current !== 'string';
  const gesture = useRef({ active: false, pending: false }), walkHold = useRef({}), popupHold = useRef({}), popupInteractions = useRef({});
  order.hold(walkHold.current, model.walking); order.hold(popupHold.current, !!menu);
  if (!menu) order.hold(popupInteractions.current, false);
  useLayoutEffect(() => () => { order.hold(walkHold.current, false); order.hold(popupHold.current, false); order.hold(popupInteractions.current, false); }, [order]);
  const focusComposer = () => { if (gesture.current.active) gesture.current.pending = true; else model.focus(); };
  const after = (callback: () => void) => { callback(); focusComposer(); };
  const close = () => {
    if (!menu) return false;
    setMenu(undefined);
    if (!menu.preserveFocus) focusComposer();
    return true;
  };
  const callbacks = {
    onShow: (id: string) => after(() => { if (!menu || id !== model.current) { setMenu(undefined); model.onShow(id); } }),
    onName: (id: string, name: string) => after(() => model.onName(id, name)),
    onArchive: (id: string, archived: boolean) => after(() => model.onArchive(id, archived)),
    onMerge: (from: string, into: string) => after(() => model.onMerge(from, into)),
    onChild: (id: string) => after(() => { setMenu(undefined); model.onChild(id); }),
    onDrag: (id: string | undefined) => { if (id === undefined) after(() => model.onDrag(id)); else model.onDrag(id); },
  };
  useLayoutEffect(() => {
    register(close, opener => open(opener, opener.closest<HTMLElement>('.ko-topic-group') ?? opener));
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
  useLayoutEffect(() => {
    if (!menu?.preserveFocus) return;
    const { opener } = menu;
    opener.setAttribute('aria-expanded', 'true');
    return () => { if (opener.hasAttribute('aria-haspopup')) opener.setAttribute('aria-expanded', 'false'); };
  }, [menu]);
  const current = model.rows.find(row => row.id === model.current);
  useLayoutEffect(() => { model.clocks?.(); }, [model, menu]);
  const open = (opener: HTMLElement, word = opener) => {
    if (menu?.opener === opener) { close(); return; }
    const rect = word.getBoundingClientRect(), preserveFocus = !!opener.closest('.ko-inbox-chevron');
    setMenu({ word, opener, preserveFocus, anchor: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom } });
    if (!preserveFocus) focusComposer();
  };
  const list = <TopicsList all="all" {...model} {...callbacks} order={order} onOpen={open} popupOpen={!!menu} />;
  const inboxShown = model.current === 'all', narrowInbox = inboxShown && model.form === 'narrow';
  const live = narrowInbox ? model.rows.filter(row => row.type === 'listed' && !row.archived) : [];
  return <>{inboxShown && createPortal(<TopicTitle type="inbox" agent={model.agent} popup={narrowInbox ? { expanded: !!menu?.opener.closest('#inbox-title'), open } : undefined} />, inbox)}
    {narrowInbox && live.length > 0 && createPortal(<>
      {live.some(row => row.type === 'listed' && row.waiting) && <span className="ko-dot ko-dot-waiting" role="img" aria-label="waits for you" />}
      <span>{live.length} {live.length === 1 ? 'topic' : 'topics'}</span>
    </>, marks)}
    {model.form === 'wide' && current &&
    <TopicTitle type="topic" agent={model.agent} row={current} inboxHref={model.inboxHref} onInbox={() => callbacks.onShow('all')} onArchive={model.onArchive} />}{model.form === 'narrow' && child ? createPortal(list, slot) : list}{menu && <Popup anchor={menu.anchor} opener={menu.opener} align={child ? 'end' : 'start'} label="Topics" kind="topics" onClose={() => { close(); }}><div className="koa-topics-popup"><TopicsList all="all" {...model} {...callbacks} form="wide" order={order} holder={popupInteractions.current} /></div></Popup>}</>;
}
export function mountTopics(host: HTMLElement, slot: HTMLElement, inbox: HTMLElement) {
  const root = createRoot(host);
  const order = createTopicOrder();
  const marks = host.ownerDocument.createElement('span');
  marks.className = 'ko-topics-line-rest ko-inbox-marks';
  let close = () => false, open: ((word: HTMLElement) => void) | undefined, current: Model | undefined;
  const register = (next: () => boolean, popup?: (word: HTMLElement) => void) => { close = next; open = popup; };
  const paint = () => flushSync(() => {
    root.render(current ? <TopicsView model={current} host={host} slot={slot} inbox={inbox} marks={marks} register={register} order={order} /> : null);
  });
  return {
    row(id: string) { return current?.rows.find(row => row.id === id); },
    archive(id: string, archived: boolean) { current?.onArchive(id, archived); },
    render(model: Model | undefined) { current = model; paint(); },
    openInbox(word: HTMLElement) { open?.(word); },
    placeInboxMarks(stuck: Element | null) {
      const area = current?.form === 'narrow' && current.current === 'all' ? stuck ?? inbox.querySelector('.ko-agent-title') : null;
      if (area && marks.childNodes.length) {
        if (marks.parentElement !== area) area.append(marks);
      } else marks.remove();
    },
    closeMenu: () => close(), current: () => current?.current, order: () => current ? ['all', ...order.ids()] : [],
  };
}
