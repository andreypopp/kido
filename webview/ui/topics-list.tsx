import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { listKey } from './list-key.ts';
import { topicLabel, topicMark, createTopicOrder, kidDots, KID_LIMIT, type TopicRow, type TopicKid } from './topic-row.ts';
const kidMark = (status: TopicKid['status']) => status === 'ended' ? <span className="ko-kid-check" role="img" aria-label="ended">✓</span> : <span className={`ko-dot ko-kid-${status}`} role="img" aria-label={status === 'works' ? 'works' : status === 'waits' ? 'waits for you' : 'failed'} />;
export function TopicsList(props: { rows: readonly TopicRow[]; current: string; first: { type: 'new'; id: string } | { type: 'all'; id: string }; form: 'wide' | 'narrow'; onShow(id: string): void; onName(id: string, name: string): void; onArchive(id: string, archived: boolean): void; onMerge(from: string, into: string): void; onDrag(id: string | undefined): void; onChild(id: string): void; onOpen?(word: HTMLElement): void; hold?: boolean; order?: ReturnType<typeof createTopicOrder>; holder?: object }): ReactNode {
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
  const [marked, setMarked] = useState<string>();
  const [edit, setEdit] = useState<{ id: string; name: string }>();
  const [over, setOver] = useState<string>();
  const [more, setMore] = useState<string>();
  const holder = props.holder ?? owner.current;
  order.hold(holder, !!(props.hold || props.form === 'wide' && (pointer || drag || edit || marked)));
  const rows = order.rows(props.rows), ids = rows.map(row => row.id);
  useEffect(() => () => order.hold(holder, false), [order, holder]);
  const endDrag = () => {
    if (dragging.current === undefined) return;
    dragging.current = undefined;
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
    const isAll = props.first.type === 'all' && props.current === props.first.id;
    if (isAll && props.rows.length === 0) return null;
    const current = rows.find(row => row.id === props.current);
    const others = isAll ? live : rows.filter(row => row.id !== props.current && !row.archived);
    const unread = isAll ? aggregate : others.reduce((sum, row) => sum + row.unread, 0);
    return <button type="button" tabIndex={-1} className={`ko-topics-line${isAll ? ' ko-topics-line-all' : ''}`} data-topic-colour={current ? current.colour : 'new'} aria-haspopup="dialog" onClick={event => props.onOpen?.(event.currentTarget)}>
      <span className="ko-topics-line-name">{isAll ? 'All topics' : current ? current.name ?? 'New topic' : '+ new topic'}</span>
      {others.length > 0 && <span className="ko-topics-line-rest">{others.some(row => row.waiting) && <span className="ko-dot ko-dot-waiting" />}{unread > 0 && <span className="ko-count" aria-label={isAll ? `${unread} new` : undefined}>{unread}</span>}<span>{others.length} {isAll ? others.length === 1 ? 'topic' : 'topics' : 'more'}</span></span>}
    </button>;
  }
  const now = new Date();
  const all = [props.first.id, ...ids];
  const mark = marked !== undefined && all.includes(marked) ? marked : undefined;
  if (edit && !ids.includes(edit.id)) setEdit(undefined);
  const editing = edit && ids.includes(edit.id) ? edit : undefined;
  const done = (keep: boolean) => {
    const name = editing?.name.trim();
    if (editing && keep && name && name !== props.rows.find(row => row.id === editing.id)?.name) props.onName(editing.id, name);
    setEdit(undefined);
  };
  const label = topicLabel(rows);
  if (more !== undefined && more !== props.current) setMore(undefined);
  return <div ref={list} className="ko-topics" role="listbox" tabIndex={-1} aria-label="Topics" aria-activedescendant={mark === undefined ? undefined : `${id}-${all.indexOf(mark)}`} onPointerEnter={() => setPointer(true)} onPointerLeave={() => setPointer(false)} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setMarked(undefined); }} onKeyDown={event => {
    if (editing) return;
    const row = rows.find(item => item.id === mark);
    if (event.key === 'Enter' && mark !== undefined) { event.preventDefault(); props.onShow(mark); return; }
    if (event.key === 'F2' && row) { event.preventDefault(); keyed.current = false; setEdit({ id: row.id, name: row.name ?? '' }); return; }
    if ((event.key === 'Delete' || event.key === 'Backspace') && row && !row.working && !row.waiting) { event.preventDefault(); props.onArchive(row.id, !row.archived); return; }
    const next = listKey(event.key, all.indexOf(mark ?? props.current), all.length, 'top');
    if (next === undefined) return;
    event.preventDefault();
    setMarked(all[next]);
  }}>
    <div className={`ko-row ko-topic ko-topic-new${props.first.type === 'all' ? ' ko-topic-all' : ''}${props.current === props.first.id ? ' ko-topic-current' : ''}`} id={`${id}-0`} role="option" data-topic-colour="new" aria-selected={mark === props.first.id} aria-current={props.current === props.first.id} onClick={() => props.onShow(props.first.id)}><span className="ko-topic-name">{props.first.type === 'all' ? 'all topics' : '+ new topic'}</span>{props.first.type === 'all' && aggregate > 0 && <span className="ko-topic-mark"><span className="ko-count" aria-label={`${aggregate} new`}>{aggregate}</span></span>}</div>
    {rows.map((row, index) => {
      const sign = topicMark(row, now);
      return <div key={row.id} role="presentation">
        {index === label && <div className="ko-topic-label" role="presentation">archived</div>}
        <div className={`ko-row ko-topic${row.id === props.current ? ' ko-topic-current' : ''}${row.archived ? ' ko-topic-archived' : ''}${mark === row.id ? ' ko-topic-marked' : ''}`} id={`${id}-${index + 1}`} role="option" data-topic-colour={row.colour} aria-selected={mark === row.id || over === row.id} aria-current={row.id === props.current} draggable={editing?.id !== row.id} onClick={() => props.onShow(row.id)} onDragStart={event => { event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', row.id); dragging.current = row.id; setDrag(true); props.onDrag(row.id); }} onDragEnd={endDrag} onDragOver={event => { if (dragging.current === undefined || dragging.current === row.id) return; event.preventDefault(); event.dataTransfer.dropEffect = 'move'; setOver(row.id); }} onDragLeave={() => setOver(undefined)} onDrop={event => {
          const from = dragging.current;
          if (from === undefined || from === row.id) return;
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
            : <span className="ko-topic-name" onDoubleClick={() => { keyed.current = false; setEdit({ id: row.id, name: row.name ?? '' }); }}>{row.name ?? 'New topic'}</span>}
          {row.id !== props.current && (() => { const { dots, more: rest } = kidDots(row.kids); return dots.length > 0 && <span className="ko-topic-dots">{dots.map((status, at) => <span key={at} className={`ko-dot ko-kid-${status}`} />)}{rest > 0 && <span className="ko-topic-dots-more">+{rest}</span>}</span>; })()}
          <span className="ko-topic-mark">
            <span className="ko-topic-mark-rest">{sign.type === 'working' ? <span className="ko-dots" role="img" aria-label="working"><span /><span /><span /></span> : sign.type === 'waiting' ? <span className="ko-dot ko-dot-waiting" role="img" aria-label="waits for you" /> : sign.type === 'queued' ? 'queued' : sign.type === 'unread' ? <span className="ko-count" aria-label={`${sign.count} new`}>{sign.count}</span> : sign.text}</span>
            {!row.working && !row.waiting && <button type="button" className="ko-topic-act" tabIndex={-1} aria-label={`${row.archived ? 'Restore' : 'Archive'} ${row.name ?? 'New topic'}`} onClick={event => { event.stopPropagation(); props.onArchive(row.id, !row.archived); }}>{row.archived ? 'restore' : 'archive'}</button>}
          </span>
        </div>
        {row.id === props.current && row.kids.length > 0 && <div className="ko-topic-kids" data-topic-colour={row.colour} role="presentation">
          {(more === row.id ? row.kids : row.kids.slice(0, KID_LIMIT)).map(kid => <div key={kid.id} className={`ko-topic-kid ko-topic-kid-${kid.status}`} style={{ paddingInlineStart: `calc(var(--side) + ${kid.depth} * var(--s-5))` }} onClick={() => props.onChild(kid.id)}><span className="ko-topic-kid-name">{kid.name}</span>{kid.time && <span className="ko-topic-kid-time" data-clock={kid.clock}>{kid.time}</span>}{kidMark(kid.status)}</div>)}
          {more !== row.id && row.kids.length > KID_LIMIT && <div className="ko-topic-kid-more" onClick={() => setMore(row.id)}>+ {row.kids.length - KID_LIMIT} more</div>}
        </div>}
      </div>;
    })}
  </div>;
}
