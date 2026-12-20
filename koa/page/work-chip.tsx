import type { ReactNode } from 'react';
import { Pill } from '../../webview/ui/pill.tsx';
import type { WorkLine } from './work.ts';

export function Dots(): ReactNode {
  return <span className="ko-dots" role="img" aria-label="working"><span /><span /><span /></span>;
}

export function WorkChip(props: { work: WorkLine; time: string; expanded: boolean; onToggle(button: HTMLButtonElement): void }): ReactNode {
  const { work, time } = props, topics = work.type === 'compaction' ? [] : work.topics;
  const shown = 2;
  const label = (work.type === 'compaction' ? 'Compacting' : topics.length ? 'Working on ' + topics.map(topic => topic.name).join(', ') : 'Working') + ', ' + time;
  return <Pill className="koa-chip-work" label={label} expanded={props.expanded} onClick={props.onToggle}>
    <Dots />
    {work.type === 'compaction' ? <span className="koa-chip-word">compacting</span> : topics.length > 0 && <span className="koa-chip-topics">
      {topics.slice(0, shown).flatMap((topic, index) => [index > 0 && <span className="koa-chip-sep" key={'sep:' + index}>,</span>,
        <span className="koa-chip-topic" key={'name:' + topic.id} data-topic-colour={topic.colour}>{topic.name}</span>])}
      {topics.length > shown && <span className="koa-chip-more">+{topics.length - shown}</span>}
    </span>}
    <span className="koa-chip-time">{time}</span>
  </Pill>;
}

export function LatestChip(props: { unread: number; onClick(): void }): ReactNode {
  return <Pill className="koa-chip-latest" label={props.unread ? props.unread + ' new messages' : 'Latest'} onClick={props.onClick}>
    <span className="koa-chip-arrow" aria-hidden="true">↓</span>
    {props.unread ? <span><span className="ko-count">{props.unread}</span> new</span> : <span>Latest</span>}
  </Pill>;
}
