import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { listKey } from './list-key.ts';
import { TopicTitle } from './topic-title.tsx';
import { dateAttributes } from './date-label.ts';
import { topicMark, canArchive, createTopicOrder, kidDots, kidFold, type TopicRow, type TopicKid, type TopicCurrent } from './topic-row.ts';
const kidMark = (status: TopicKid['status']) => status === 'ended' ? <span className="ko-kid-check" role="img" aria-label="ended">✓</span> : <span className={`ko-dot ko-kid-${status}`} role="img" aria-label={status === 'works' ? 'works' : status === 'waits' ? 'waits for you' : 'failed'} />;
const archiveControl = Symbol();
export function TopicsList(props: { rows: readonly TopicRow[]; current: TopicCurrent; liveOrder?: readonly string[]; unfiled?: readonly TopicKid[]; all: string; form: 'wide' | 'narrow'; onShow(id: string): void; onName(id: string, name: string): void; onArchive(id: string, archived: boolean): void; onTitleArchive?(id: string, archived: boolean, keyboard: boolean): void; onMerge(from: string, into: string): void; onDrag(id: string | undefined): void; onChild(id: string): void; onOpen?(opener: HTMLElement, word?: HTMLElement): void; popupOpen?: boolean; inboxHref?: string; agent?: string; onDayChange?(): void; hold?: boolean; order?: ReturnType<typeof createTopicOrder>; holder?: object }): ReactNode {
  const id = useId();
  const list = useRef<HTMLDivElement>(null);
  const dragging = useRef<string | undefined>(undefined);
  const keyed = useRef(false);
  const onDrag = useRef(props.onDrag);
  onDrag.current = props.onDrag;
  const localOrder = useRef<ReturnType<typeof createTopicOrder> | undefined>(undefined), owner = useRef({});
  const order = props.order ?? (localOrder.current ??= createTopicOrder());
  const [pointer, setPointer] = useState(false);
  const [drag, setDrag] = useState(false);
  const [marked, setMarked] = useState<string | typeof archiveControl>();
  const [edit, setEdit] = useState<{ id: string; name: string }>();
  const [over, setOver] = useState<string>();
  const [more, setMore] = useState<string>();
  const heldReveal = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const open = useSyncExternalStore(order.subscribe, order.archiveOpen, order.archiveOpen);
  const child = typeof props.current === 'string' ? undefined : props.current;
  const expanded = typeof props.current === 'string' ? props.current : props.current.owner;
  const holder = props.holder ?? owner.current;
  order.hold(holder, !!(props.hold || props.form === 'wide' && (pointer || drag || edit || marked)));
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const clock = new Date(), midnight = new Date(clock.getFullYear(), clock.getMonth(), clock.getDate() + 1);
    const timer = setTimeout(() => { setNow(new Date()); props.onDayChange?.(); }, midnight.getTime() - clock.getTime());
    return () => clearTimeout(timer);
  }, [now]);
  const { shown: entries, hidden, groups, archive: label, dateNow } = order.rows(props.rows, expanded,
    props.form === 'wide' && !open && typeof marked === 'string' ? marked : undefined, props.form === 'wide' ? edit?.id : undefined, now, props.liveOrder);
  const rows = entries.map(entry => entry.row), ids = rows.map(row => row.id);
  const canReveal = props.form === 'wide' && hidden.length > 0 && !open;
  const cancelReveal = () => { clearTimeout(heldReveal.current); heldReveal.current = undefined; };
  useLayoutEffect(() => canReveal ? cancelReveal : undefined, [canReveal]);
  useEffect(() => () => order.hold(holder, false), [order, holder]);
  const endDrag = () => {
    if (dragging.current === undefined) return;
    dragging.current = undefined;
    cancelReveal();
    setDrag(false);
    setOver(undefined);
    onDrag.current(undefined);
  };
  const gone = dragging.current !== undefined && !ids.includes(dragging.current);
  useEffect(() => { if (gone) endDrag(); }, [gone]);
  useEffect(() => () => { if (dragging.current !== undefined) onDrag.current(undefined); }, []);
  const live = props.rows.filter(row => row.type === 'provisional' || !row.archived);
  if (props.form === 'narrow') {
    const isAll = !!child || props.current === props.all;
    if (!child && isAll && props.rows.length === 0) return null;
    const current = rows.find(row => row.id === props.current);
    if (!isAll && !current) return null;
    const others = live.filter(row => isAll || row.id !== props.current), listed = others.filter(row => row.type === 'listed');
    const unread = isAll && !child ? 0 : listed.reduce((sum, row) => sum + row.unread, 0);
    const marks = (child || others.length > 0) && <span className="ko-topics-line-rest">
      {(listed.some(row => row.waiting || child && row.kids.some(kid => kid.status === 'waits')) || child && props.unfiled?.some(kid => kid.status === 'waits')) && <span className="ko-dot ko-dot-waiting" role="img" aria-label="waits for you" />}
      {unread > 0 && <span className="ko-count" aria-label={isAll ? `${unread} new` : undefined}>{unread}</span>}
      <span>{others.length} {isAll ? others.length === 1 ? 'topic' : 'topics' : 'more'}</span>
    </span>;
    if (!isAll && current) return <TopicTitle type="topic" agent={props.agent ?? 'koa'} row={current} inboxHref={props.inboxHref} onInbox={() => props.onShow(props.all)} onArchive={props.onTitleArchive ?? props.onArchive}
      popup={{ marks, expanded: props.popupOpen, open: (opener, word) => props.onOpen?.(opener, word) }} />;
    if (child) return <button type="button" tabIndex={-1} className="ko-topics-line ko-topics-line-all ko-topics-line-child"
      aria-haspopup="dialog" aria-expanded={props.popupOpen ?? false} onClick={event => props.onOpen?.(event.currentTarget)}>{marks}</button>;
    return null;
  }
  const all: (string | typeof archiveControl)[] = [props.all, ...ids];
  if (hidden.length) all.push(archiveControl);
  const mark = marked !== undefined && all.includes(marked) ? marked : undefined;
  const toggleArchive = () => {
    setMarked(open ? archiveControl : hidden[0]?.row.id);
    order.setArchiveOpen(!open);
  };
  if (edit && !ids.includes(edit.id)) setEdit(undefined);
  const editing = edit && ids.includes(edit.id) ? edit : undefined;
  const done = (keep: boolean) => {
    const name = editing?.name.trim();
    const row = rows.find(row => row.id === editing?.id);
    if (row?.type === 'listed' && keep && name && name !== row.name) props.onName(row.id, name);
    setEdit(undefined);
  };
  if (more !== undefined && more !== expanded) setMore(undefined);
  const kidRow = (kid: TopicKid) => {
    const current = child?.child === kid.id;
    return <div key={kid.id} className={`ko-topic-kid ko-topic-kid-${kid.status}`} role="option" aria-selected={false} aria-current={current || undefined} style={{ paddingInlineStart: `calc(var(--ko-kid-start) + ${kid.depth} * var(--s-5))` }} onClick={current ? undefined : () => props.onChild(kid.id)}><span className="ko-topic-kid-name">{kid.name}</span>{kid.time && <span className="ko-topic-kid-time" data-clock={kid.clock}>{kid.time}</span>}{kidMark(kid.status)}</div>;
  };
  const unfiled = !!props.unfiled?.length && <><div className="ko-topic-date" role="presentation">No topic</div><div className="ko-topic-kids ko-topic-unfiled" data-topic-colour="new" role="presentation">{props.unfiled.map(kidRow)}</div></>;
  const rendered = rows.map((row, index) => {
    const listed = row.type === 'listed' ? row : undefined;
    const stamp = listed?.archived ? listed.at : entries[index].at;
    const sign = topicMark(listed ? { ...listed, at: stamp } : row, dateNow);
    const kids = listed?.kids ?? [];
    const folded = row.id === expanded ? kidFold(kids) : 0;
    const unfolded = more === row.id || row.id === child?.owner && kids.findIndex(kid => kid.id === child.child) >= folded;
    const shown = unfolded ? kids.length : folded;
    return <div key={row.id} role="presentation">
      <div className={`ko-row ko-topic${row.id === props.current ? ' ko-topic-current' : ''}${listed?.archived ? ' ko-topic-archived' : ''}${mark === row.id ? ' ko-topic-marked' : ''}`} id={`${id}-${index + 1}`} role="option" data-topic-colour={listed?.colour ?? 'new'} aria-selected={mark === row.id || over === row.id} aria-current={child ? undefined : row.id === props.current} draggable={!!listed && editing?.id !== row.id} onClick={() => props.onShow(row.id)} onDragStart={event => { if (!listed) return; event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', row.id); dragging.current = row.id; setDrag(true); props.onDrag(row.id); }} onDragEnd={endDrag} onDragOver={event => { if (!listed || dragging.current === undefined || dragging.current === row.id) return; event.preventDefault(); event.dataTransfer.dropEffect = 'move'; setOver(row.id); }} onDragLeave={() => setOver(undefined)} onDrop={event => {
        const from = dragging.current;
        if (!listed || from === undefined || from === row.id) return;
        event.preventDefault();
        endDrag();
        props.onMerge(from, row.id);
      }}>
        {listed && editing?.id === row.id
          ? <input className="ko-topic-name ko-topic-edit" aria-label="Topic name" autoFocus value={editing.name} onChange={event => setEdit({ id: row.id, name: event.target.value })} onClick={event => event.stopPropagation()} onBlur={() => { if (!keyed.current) done(true); }} onKeyDown={event => {
            if (event.key !== 'Enter' && event.key !== 'Escape') return;
            event.preventDefault();
            event.stopPropagation();
            keyed.current = true;
            done(event.key === 'Enter');
            setMarked(row.id);
            list.current?.focus({ preventScroll: true });
          }} />
          : <span className="ko-topic-name" onDoubleClick={listed && (() => { keyed.current = false; setEdit({ id: row.id, name: listed.name ?? '' }); })}>{listed?.name ?? 'New topic'}</span>}
        {listed && row.id !== expanded && (() => { const { dots, more: rest } = kidDots(listed.kids); return dots.length > 0 && <span className="ko-topic-dots">{dots.map((status, at) => <span key={at} className={`ko-dot ko-kid-${status}`} />)}{rest > 0 && <span className="ko-topic-dots-more">+{rest}</span>}</span>; })()}
        <span className="ko-topic-mark">
          <span className="ko-topic-mark-rest">{sign?.type === 'working' ? <span className="ko-dots" role="img" aria-label="working"><span /><span /><span /></span> : sign?.type === 'waiting' ? <span className="ko-dot ko-dot-waiting" role="img" aria-label="waits for you" /> : sign?.type === 'queued' ? 'queued' : sign?.type === 'unread' ? <span className="ko-count" aria-label={`${sign.count} new`}>{sign.count}</span> : sign?.type === 'time' && stamp !== undefined ? <time className="ko-time" {...dateAttributes(stamp)}>{sign.text}</time> : null}</span>
          {canArchive(row) && <button type="button" className="ko-topic-act" tabIndex={-1} aria-label={`${row.archived ? 'Restore' : 'Archive'} ${row.name ?? 'New topic'}`} onClick={event => { event.stopPropagation(); props.onArchive(row.id, !row.archived); }}>{row.archived ? 'restore' : 'archive'}</button>}
        </span>
      </div>
      {listed && row.id === expanded && kids.length > 0 && <div className="ko-topic-kids" data-topic-colour={listed.colour} role="presentation">
        {kids.slice(0, shown).map(kidRow)}
        {kids.length > shown && <div className="ko-topic-kid-more" onClick={() => setMore(row.id)}>+ {kids.length - shown} more</div>}
      </div>}
    </div>;
  });
  const displayed = new Map(ids.map((id, index) => [id, rendered[index]]));
  return <div ref={list} className="ko-topics" role="listbox" tabIndex={-1} aria-label="Topics" aria-activedescendant={mark === undefined ? undefined : `${id}-${all.indexOf(mark)}`} onPointerEnter={() => setPointer(true)} onPointerLeave={event => { setPointer(false); if (!event.currentTarget.contains(event.currentTarget.ownerDocument.activeElement)) setMarked(undefined); }} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setMarked(undefined); }} onKeyDown={event => {
    if (editing) return;
    const markedRow = rows.find(item => item.id === mark), row = markedRow?.type === 'listed' ? markedRow : undefined;
    if (mark === archiveControl && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); toggleArchive(); return; }
    if (event.key === 'Enter' && typeof mark === 'string') { event.preventDefault(); props.onShow(mark); return; }
    if (event.key === 'F2' && row) { event.preventDefault(); keyed.current = false; setEdit({ id: row.id, name: row.name ?? '' }); return; }
    if ((event.key === 'Delete' || event.key === 'Backspace') && markedRow && canArchive(markedRow)) { event.preventDefault(); props.onArchive(markedRow.id, !markedRow.archived); return; }
    const next = listKey(event.key, all.indexOf(mark ?? expanded ?? props.all), all.length, 'top');
    if (next === undefined) return;
    event.preventDefault();
    setMarked(all[next]);
  }}>
    <div className={`ko-row ko-topic ko-topic-all${props.current === props.all ? ' ko-topic-current' : ''}`} id={`${id}-0`} role="option" data-topic-colour="new" aria-selected={mark === props.all} aria-current={child ? undefined : props.current === props.all} onClick={() => props.onShow(props.all)}><span className="ko-topic-name">Inbox</span></div>
    <div role="presentation">{groups.flatMap(({ day, title, members }) => {
      const views = members.map(({ row }) => displayed.get(row.id));
      if (!title) return views;
      const eligible = members.map(entry => entry.row).filter(row => canArchive(row) && !row.archived);
      return [<div key={'date:' + members[0].row.id} className="ko-topic-date" role="presentation">{day === undefined ? title : <time className="ko-topic-day" {...dateAttributes(day, 'day')}>{title}</time>}{eligible.length > 0 && <button type="button" className="ko-topic-act" tabIndex={-1} onClick={() => { for (const row of eligible) props.onArchive(row.id, true); }}>archive all</button>}</div>, ...views];
    })}</div>
    {unfiled}
    {(label >= 0 || hidden.length > 0) && <>
      <div className="ko-topic-label" role="presentation">Archived</div>
      <div role="presentation">
        {label >= 0 && rendered.slice(label)}
        {hidden.length > 0 && <button type="button" className={`ko-topic-archive-control${mark === archiveControl ? ' ko-topic-marked' : ''}`} tabIndex={-1} id={`${id}-${all.length - 1}`} aria-expanded={open} onMouseDown={event => event.preventDefault()} onClick={toggleArchive} onDragOver={() => {
          if (canReveal && dragging.current !== undefined && heldReveal.current === undefined) heldReveal.current = setTimeout(() => { cancelReveal(); order.setArchiveOpen(true); }, 600);
        }} onDragLeave={cancelReveal}>{open ? 'show less' : `show ${hidden.length} more`}</button>}
      </div>
    </>}
  </div>;
}
