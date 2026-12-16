import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { listKey } from './list-key.ts';
import { topicLabel, topicMark, createTopicOrder, kidDots, KID_LIMIT, type TopicRow, type TopicKid, type TopicCurrent } from './topic-row.ts';
const kidMark = (status: TopicKid['status']) => status === 'ended' ? <span className="ko-kid-check" role="img" aria-label="ended">✓</span> : <span className={`ko-dot ko-kid-${status}`} role="img" aria-label={status === 'works' ? 'works' : status === 'waits' ? 'waits for you' : 'failed'} />;
const archiveControl = Symbol();
export function TopicsList(props: { rows: readonly TopicRow[]; current: TopicCurrent; reading?: string; unfiled?: readonly TopicKid[]; all: string; form: 'wide' | 'narrow'; onShow(id: string): void; onName(id: string, name: string): void; onArchive(id: string, archived: boolean): void; onMerge(from: string, into: string): void; onDrag(id: string | undefined): void; onChild(id: string): void; onOpen?(word: HTMLElement): void; hold?: boolean; order?: ReturnType<typeof createTopicOrder>; holder?: object }): ReactNode {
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
  const { shown: rows, hidden } = order.rows(props.rows, expanded, props.form === 'wide' && !open && typeof marked === 'string' ? marked : undefined, props.form === 'wide' ? edit?.id : undefined);
  const ids = rows.map(row => row.id);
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
  const live = props.rows.filter(row => !row.archived);
  const aggregate = live.reduce((sum, row) => sum + row.unread, 0);
  if (props.form === 'narrow') {
    const isAll = !!child || props.current === props.all;
    if (!child && isAll && props.rows.length === 0) return null;
    const current = rows.find(row => row.id === props.current);
    if (!isAll && !current) return null;
    const reading = props.current === props.all ? props.rows.find(row => row.id === props.reading) : undefined;
    const shown = reading ?? current;
    const others = isAll ? live : rows.filter(row => row.id !== props.current && !row.archived);
    const unread = isAll ? aggregate : others.reduce((sum, row) => sum + row.unread, 0);
    return <button type="button" tabIndex={-1} className={`ko-topics-line${isAll ? ' ko-topics-line-all' : ''}${child ? ' ko-topics-line-child' : ''}${reading ? ' ko-topics-line-reading' : ''}`} data-topic-colour={shown ? shown.colour : 'new'} aria-haspopup="dialog" onClick={event => props.onOpen?.(event.currentTarget)}>
      {!child && <span className="ko-topics-line-name">{isAll && !reading ? 'All topics' : shown?.name ?? 'New topic'}</span>}
      {(child || others.length > 0) && <span className="ko-topics-line-rest">{(others.some(row => row.waiting || child && row.kids.some(kid => kid.status === 'waits')) || child && props.unfiled?.some(kid => kid.status === 'waits')) && <span className="ko-dot ko-dot-waiting" role="img" aria-label="waits for you" />}{unread > 0 && <span className="ko-count" aria-label={isAll ? `${unread} new` : undefined}>{unread}</span>}<span>{others.length} {isAll ? others.length === 1 ? 'topic' : 'topics' : 'more'}</span></span>}
    </button>;
  }
  const now = new Date();
  const all: (string | typeof archiveControl)[] = [props.all, ...ids];
  if (hidden.length) all.push(archiveControl);
  const mark = marked !== undefined && all.includes(marked) ? marked : undefined;
  const toggleArchive = () => {
    setMarked(open ? archiveControl : hidden[0]?.id);
    order.setArchiveOpen(!open);
  };
  if (edit && !ids.includes(edit.id)) setEdit(undefined);
  const editing = edit && ids.includes(edit.id) ? edit : undefined;
  const done = (keep: boolean) => {
    const name = editing?.name.trim();
    if (editing && keep && name && name !== props.rows.find(row => row.id === editing.id)?.name) props.onName(editing.id, name);
    setEdit(undefined);
  };
  const label = topicLabel(rows);
  if (more !== undefined && more !== expanded) setMore(undefined);
  const kidRow = (kid: TopicKid, unfiled = false) => {
    const current = child?.child === kid.id;
    return <div key={kid.id} className={`ko-topic-kid ko-topic-kid-${kid.status}`} role="option" aria-selected={false} aria-current={current || undefined} style={{ paddingInlineStart: `calc(${unfiled ? 'var(--ko-unfiled-start)' : 'var(--side)'} + ${kid.depth} * var(--s-5))` }} onClick={current ? undefined : () => props.onChild(kid.id)}><span className="ko-topic-kid-name">{kid.name}</span>{kid.time && <span className="ko-topic-kid-time" data-clock={kid.clock}>{kid.time}</span>}{kidMark(kid.status)}</div>;
  };
  const unfiled = !!props.unfiled?.length && <><div className="ko-topic-label" role="presentation">no topic</div><div className="ko-topic-kids ko-topic-unfiled" data-topic-colour="new" role="presentation">{props.unfiled.map(kid => kidRow(kid, true))}</div></>;
  return <div ref={list} className={`ko-topics${child ? ' ko-topics-child' : ''}`} role="listbox" tabIndex={-1} aria-label="Topics" aria-activedescendant={mark === undefined ? undefined : `${id}-${all.indexOf(mark)}`} onPointerEnter={() => setPointer(true)} onPointerLeave={event => { setPointer(false); if (!event.currentTarget.contains(event.currentTarget.ownerDocument.activeElement)) setMarked(undefined); }} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setMarked(undefined); }} onKeyDown={event => {
    if (editing) return;
    const row = rows.find(item => item.id === mark && item.colour !== 'new');
    if (mark === archiveControl && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); toggleArchive(); return; }
    if (event.key === 'Enter' && typeof mark === 'string') { event.preventDefault(); props.onShow(mark); return; }
    if (event.key === 'F2' && row) { event.preventDefault(); keyed.current = false; setEdit({ id: row.id, name: row.name ?? '' }); return; }
    if ((event.key === 'Delete' || event.key === 'Backspace') && row && !row.working && !row.waiting) { event.preventDefault(); props.onArchive(row.id, !row.archived); return; }
    const next = listKey(event.key, all.indexOf(mark ?? expanded ?? props.all), all.length, 'top');
    if (next === undefined) return;
    event.preventDefault();
    setMarked(all[next]);
  }}>
    <div className={`ko-row ko-topic ko-topic-all${props.current === props.all ? ' ko-topic-current' : ''}`} id={`${id}-0`} role="option" data-topic-colour="new" aria-selected={mark === props.all} aria-current={child ? undefined : props.current === props.all} onClick={() => props.onShow(props.all)}><span className="ko-topic-name">all topics</span>{aggregate > 0 && <span className="ko-topic-mark"><span className="ko-count" aria-label={`${aggregate} new`}>{aggregate}</span></span>}</div>
    {rows.map((row, index) => {
      const provisional = row.colour === 'new', sign = topicMark(row, now), unfolded = more === row.id || row.id === child?.owner && row.kids.findIndex(kid => kid.id === child.child) >= KID_LIMIT;
      return <Fragment key={row.id}>{index === label && unfiled}<div role="presentation">
        {index === label && <div className="ko-topic-label" role="presentation">archived</div>}
        <div className={`ko-row ko-topic${row.id === props.current ? ' ko-topic-current' : row.id === child?.owner ? ' ko-topic-owner' : ''}${row.archived ? ' ko-topic-archived' : ''}${mark === row.id ? ' ko-topic-marked' : ''}`} id={`${id}-${index + 1}`} role="option" data-topic-colour={row.colour} aria-selected={mark === row.id || over === row.id} aria-current={child ? undefined : row.id === props.current} draggable={!provisional && editing?.id !== row.id} onClick={() => props.onShow(row.id)} onDragStart={event => { if (provisional) return; event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', row.id); dragging.current = row.id; setDrag(true); props.onDrag(row.id); }} onDragEnd={endDrag} onDragOver={event => { if (provisional || dragging.current === undefined || dragging.current === row.id) return; event.preventDefault(); event.dataTransfer.dropEffect = 'move'; setOver(row.id); }} onDragLeave={() => setOver(undefined)} onDrop={event => {
          const from = dragging.current;
          if (provisional || from === undefined || from === row.id) return;
          event.preventDefault();
          endDrag();
          props.onMerge(from, row.id);
        }}>
          {editing?.id === row.id
            ? <input className="ko-topic-name ko-topic-edit" aria-label="Topic name" autoFocus value={editing.name} onChange={event => setEdit({ id: row.id, name: event.target.value })} onClick={event => event.stopPropagation()} onBlur={() => { if (!keyed.current) done(true); }} onKeyDown={event => {
              if (event.key !== 'Enter' && event.key !== 'Escape') return;
              event.preventDefault();
              event.stopPropagation();
              keyed.current = true;
              done(event.key === 'Enter');
              setMarked(row.id);
              list.current?.focus({ preventScroll: true });
            }} />
            : <span className="ko-topic-name" onDoubleClick={provisional ? undefined : () => { keyed.current = false; setEdit({ id: row.id, name: row.name ?? '' }); }}>{row.name ?? 'New topic'}</span>}
          {row.id !== expanded && (() => { const { dots, more: rest } = kidDots(row.kids); return dots.length > 0 && <span className="ko-topic-dots">{dots.map((status, at) => <span key={at} className={`ko-dot ko-kid-${status}`} />)}{rest > 0 && <span className="ko-topic-dots-more">+{rest}</span>}</span>; })()}
          <span className="ko-topic-mark">
            <span className="ko-topic-mark-rest">{sign?.type === 'working' ? <span className="ko-dots" role="img" aria-label="working"><span /><span /><span /></span> : sign?.type === 'waiting' ? <span className="ko-dot ko-dot-waiting" role="img" aria-label="waits for you" /> : sign?.type === 'queued' ? 'queued' : sign?.type === 'unread' ? <span className="ko-count" aria-label={`${sign.count} new`}>{sign.count}</span> : sign?.text}</span>
            {!provisional && !row.working && !row.waiting && <button type="button" className="ko-topic-act" tabIndex={-1} aria-label={`${row.archived ? 'Restore' : 'Archive'} ${row.name ?? 'New topic'}`} onClick={event => { event.stopPropagation(); props.onArchive(row.id, !row.archived); }}>{row.archived ? 'restore' : 'archive'}</button>}
          </span>
        </div>
        {row.id === expanded && row.kids.length > 0 && <div className="ko-topic-kids" data-topic-colour={row.colour} role="presentation">
          {(unfolded ? row.kids : row.kids.slice(0, KID_LIMIT)).map(kid => kidRow(kid))}
          {!unfolded && row.kids.length > KID_LIMIT && <div className="ko-topic-kid-more" onClick={() => setMore(row.id)}>+ {row.kids.length - KID_LIMIT} more</div>}
        </div>}
      </div></Fragment>;
    })}
    {label < 0 && unfiled}
    {hidden.length > 0 && <button type="button" className={`ko-topic-archive-control${mark === archiveControl ? ' ko-topic-marked' : ''}`} tabIndex={-1} id={`${id}-${all.length - 1}`} aria-expanded={open} onMouseDown={event => event.preventDefault()} onClick={toggleArchive} onDragOver={() => {
      if (canReveal && dragging.current !== undefined && heldReveal.current === undefined) heldReveal.current = setTimeout(() => { cancelReveal(); order.setArchiveOpen(true); }, 600);
    }} onDragLeave={cancelReveal}>{open ? 'show less' : `show ${hidden.length} more`}</button>}
  </div>;
}
