import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { TopicRow } from './topic-row.ts';
import { TopicArchive } from './topic-archive.tsx';
import { TopicChevron } from './topic-chevron.tsx';

type Title = { type: 'inbox'; agent: string; popup?: { expanded: boolean; open(opener: HTMLElement, word?: HTMLElement): void } } | { type: 'topic'; agent: string; row: TopicRow; onInbox(): void; onArchive?(id: string, archived: boolean, keyboard: boolean): void; inboxHref?: string;
  popup?: { marks: ReactNode; expanded?: boolean; open(opener: HTMLElement, word?: HTMLElement): void } };

export function TopicTitle(props: Title): ReactNode {
  const line = useRef<HTMLDivElement>(null), separator = useRef<HTMLSpanElement>(null);
  const minimum = useRef<HTMLSpanElement>(null), fullTopic = useRef<HTMLSpanElement>(null), minimumTopic = useRef<HTMLSpanElement>(null);
  const [agentText, setAgentText] = useState<string | null>();
  const [hideArchive, setHideArchive] = useState(false);
  const name = props.type === 'topic' && props.row.type === 'listed' ? props.row.name ?? 'New topic' : 'New topic';
  const letters = Array.from(props.agent);
  const shortAgent = letters.length > 4 ? letters.slice(0, 4).join('') + '…' : props.agent;
  const fullAgent = '@' + props.agent;
  useLayoutEffect(() => {
    const row = line.current, slash = separator.current, min = minimum.current, full = fullTopic.current, topic = minimumTopic.current;
    if (!row || !slash || !min || !full || !topic) return;
    const marks = row.querySelector('.ko-topics-line-rest'), archive = row.querySelector('.ko-title-act'), chevron = row.querySelector('.ko-topic-chevron');
    const size = (element: Element) => element.getBoundingClientRect().width;
    const fit = () => {
      const style = getComputedStyle(row);
      const tail = marks ? size(marks) + parseFloat(getComputedStyle(marks.parentElement ?? row).columnGap) : 0;
      let available = size(row) - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - tail - size(slash)
        - (chevron ? size(chevron) + parseFloat(getComputedStyle(chevron).marginInlineStart) : 0);
      const least = size(min), measure = row.ownerDocument.createElement('canvas').getContext('2d');
      const font = getComputedStyle(min);
      if (measure) measure.font = `${font.fontWeight} ${font.fontSize} ${font.fontFamily}`;
      const actionSize = archive ? size(archive) + parseFloat(getComputedStyle(archive).marginInlineStart)
        + (archive.parentElement?.classList.contains('ko-topic-title-main') ? parseFloat(getComputedStyle(archive.parentElement).columnGap) : 0) : 0;
      const dropAction = available - actionSize - (measure?.measureText(fullAgent).width ?? least) < Math.min(size(topic), size(full));
      setHideArchive(dropAction);
      if (!dropAction) available -= actionSize;
      if (available - least < Math.min(size(topic), size(full))) { setAgentText(null); return; }
      const room = Math.max(least, available - size(full));
      if (!measure || letters.length <= 4) { setAgentText(undefined); return; }
      if (measure.measureText(fullAgent).width <= room) { setAgentText(undefined); return; }
      let low = 4, high = letters.length;
      while (low + 1 < high) {
        const middle = (low + high) >> 1;
        if (measure.measureText('@' + letters.slice(0, middle).join('') + '…').width <= room) low = middle;
        else high = middle;
      }
      setAgentText(letters.slice(0, low).join('') + '…');
    };
    fit();
    const sizes = new ResizeObserver(fit);
    for (const element of [row, slash, min, full, topic, marks, archive, chevron]) if (element) sizes.observe(element);
    return () => sizes.disconnect();
  }, [props.type, props.agent, name, props.type === 'topic' && props.popup?.marks]);
  const caption = <span className={props.type === 'inbox' ? 'ko-topics-line-name ko-header-agent' : 'ko-header-agent'} title={fullAgent}>
    {'@' + (agentText ?? props.agent)}</span>;
  if (props.type === 'inbox') {
    const popup = props.popup;
    return popup ? <div className="ko-topic-carrier"><div className="ko-topics-line ko-agent-title">
      <span className="ko-inbox-chevron"><button type="button" aria-label="Topics" aria-haspopup="dialog" aria-expanded={popup.expanded}
        onClick={event => popup.open(event.currentTarget, event.currentTarget.closest<HTMLElement>('.ko-agent-title') ?? event.currentTarget)}>
        <span className="ko-topic-back"><TopicChevron /></span></button></span>{caption}
    </div></div> : <div className="ko-topics-line ko-agent-title">{caption}</div>;
  }
  const { row, popup } = props;
  const archive = props.onArchive && <TopicArchive row={row} onArchive={props.onArchive} />;
  const topic = <span className="ko-topics-line-name" title={name}>{name}</span>;
  return <div ref={line} className="ko-topics-line ko-topic-title" data-topic-colour={row.type === 'listed' ? row.colour : 'new'} data-agent-hidden={agentText === null || undefined} data-archive-hidden={hideArchive || undefined}>
    <a className="ko-topic-inbox" href={props.inboxHref ?? '?topic=all'} tabIndex={0} aria-label="Inbox" title="Inbox" onClick={event => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault(); props.onInbox();
    }}><span className="ko-topic-back" aria-hidden="true">‹</span>
      {caption}</a>
    <span ref={separator} className="ko-topic-separator" aria-hidden="true">/</span>
    <span ref={minimum} className="ko-topic-title-probe" aria-hidden="true">@{shortAgent}</span>
    <span ref={fullTopic} className="ko-topic-title-probe" aria-hidden="true">{name}</span>
    <span ref={minimumTopic} className="ko-topic-title-probe ko-topic-title-min" aria-hidden="true" />
    <div className="ko-topic-title-main">
      {popup ? <button type="button" className="ko-topics-line-open" tabIndex={0} aria-haspopup="dialog" aria-expanded={popup.expanded ?? false}
        onClick={event => popup.open(event.currentTarget, line.current ?? event.currentTarget)}>{topic}<TopicChevron /></button> : topic}
      {archive}{popup?.marks}
    </div>
  </div>;
}
