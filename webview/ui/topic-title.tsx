import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { TopicRow } from './topic-row.ts';

export function TopicTitle({ row, onInbox, inboxHref = '?topic=all', popup }: { row: TopicRow; onInbox(): void; inboxHref?: string;
  popup?: { marks: ReactNode; open(word: HTMLElement): void } }): ReactNode {
  const back = useRef<HTMLAnchorElement>(null), full = useRef<HTMLSpanElement>(null), minimum = useRef<HTMLSpanElement>(null), title = useRef<HTMLSpanElement>(null);
  const [compact, setCompact] = useState(false);
  useLayoutEffect(() => {
    const link = back.current, label = full.current, probe = minimum.current, name = title.current;
    if (!link || !label || !probe || !name) return;
    const fit = () => setCompact(name.getBoundingClientRect().width + link.getBoundingClientRect().width < label.getBoundingClientRect().width + probe.getBoundingClientRect().width);
    fit();
    const sizes = new ResizeObserver(fit);
    for (const element of [link, label, name, probe]) sizes.observe(element);
    return () => sizes.disconnect();
  }, []);
  const name = <span ref={title} className="ko-topics-line-name">{row.type === 'listed' ? row.name ?? 'New topic' : 'New topic'}</span>;
  return <div className="ko-topics-line ko-topic-title" data-topic-colour={row.type === 'listed' ? row.colour : 'new'}>
    <a ref={back} className="ko-topic-inbox" href={inboxHref} tabIndex={0} aria-label="Inbox" data-compact={compact || undefined} onClick={event => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault(); onInbox();
    }}><span ref={full} className="ko-topic-inbox-full" aria-hidden="true"><span className="ko-topic-inbox-word">Inbox</span><span className="ko-topic-inbox-chevron">›</span></span>
      <span className="ko-topic-inbox-compact ko-topic-inbox-word" aria-hidden="true">‹</span></a>
    <span ref={minimum} className="ko-topic-title-min" aria-hidden="true" />
    {popup ? <button type="button" className="ko-topics-line-open" tabIndex={0} aria-haspopup="dialog" onClick={event => popup.open(event.currentTarget.parentElement ?? event.currentTarget)}>{name}{popup.marks}</button> : name}
  </div>;
}
