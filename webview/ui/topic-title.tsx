import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { TopicRow } from './topic-row.ts';

type Title = { type: 'inbox'; agent: string } | { type: 'topic'; agent: string; row: TopicRow; onInbox(): void; inboxHref?: string;
  popup?: { marks: ReactNode; open(word: HTMLElement): void } };

export function TopicTitle(props: Title): ReactNode {
  const line = useRef<HTMLDivElement>(null), separator = useRef<HTMLSpanElement>(null);
  const minimum = useRef<HTMLSpanElement>(null), fullTopic = useRef<HTMLSpanElement>(null), minimumTopic = useRef<HTMLSpanElement>(null);
  const [agentText, setAgentText] = useState<string | null>();
  const name = props.type === 'topic' && props.row.type === 'listed' ? props.row.name ?? 'New topic' : 'New topic';
  const letters = Array.from(props.agent);
  const shortAgent = letters.length > 4 ? letters.slice(0, 4).join('') + '…' : props.agent;
  const fullAgent = '@' + props.agent;
  useLayoutEffect(() => {
    const row = line.current, slash = separator.current, min = minimum.current, full = fullTopic.current, topic = minimumTopic.current;
    if (!row || !slash || !min || !full || !topic) return;
    const marks = row.querySelector('.ko-topics-line-rest');
    const size = (element: Element) => element.getBoundingClientRect().width;
    const fit = () => {
      const style = getComputedStyle(row);
      const tail = marks ? size(marks) + parseFloat(getComputedStyle(marks.parentElement ?? row).columnGap) : 0;
      const available = size(row) - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - tail - size(slash);
      const least = size(min);
      if (available - least < Math.min(size(topic), size(full))) { setAgentText(null); return; }
      const room = Math.max(least, available - size(full));
      const measure = row.ownerDocument.createElement('canvas').getContext('2d');
      if (!measure || letters.length <= 4) { setAgentText(undefined); return; }
      const font = getComputedStyle(min);
      measure.font = `${font.fontWeight} ${font.fontSize} ${font.fontFamily}`;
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
    for (const element of [row, slash, min, full, topic, marks]) if (element) sizes.observe(element);
    return () => sizes.disconnect();
  }, [props.type, props.agent, name, props.type === 'topic' && props.popup?.marks]);
  const caption = <span className={props.type === 'inbox' ? 'ko-topics-line-name ko-header-agent' : 'ko-header-agent'} title={fullAgent}>
    {'@' + (agentText ?? props.agent)}</span>;
  if (props.type === 'inbox') return <div className="ko-topics-line ko-agent-title">{caption}</div>;
  const { row, popup } = props;
  const topic = <span className="ko-topics-line-name" title={name}>{name}</span>;
  return <div ref={line} className="ko-topics-line ko-topic-title" data-topic-colour={row.type === 'listed' ? row.colour : 'new'} data-agent-hidden={agentText === null || undefined}>
    <a className="ko-topic-inbox" href={props.inboxHref ?? '?topic=all'} tabIndex={0} aria-label="Inbox" title="Inbox" onClick={event => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault(); props.onInbox();
    }}><span className="ko-topic-back" aria-hidden="true">‹</span>
      {caption}</a>
    <span ref={separator} className="ko-topic-separator" aria-hidden="true">/</span>
    <span ref={minimum} className="ko-topic-title-probe" aria-hidden="true">@{shortAgent}</span>
    <span ref={fullTopic} className="ko-topic-title-probe" aria-hidden="true">{name}</span>
    <span ref={minimumTopic} className="ko-topic-title-probe ko-topic-title-min" aria-hidden="true" />
    {popup ? <button type="button" className="ko-topics-line-open" tabIndex={0} aria-haspopup="dialog" onClick={event => popup.open(event.currentTarget.parentElement ?? event.currentTarget)}>{topic}{popup.marks}</button> : topic}
  </div>;
}
