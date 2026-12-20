import type { ReactNode } from 'react';
import { Pill } from './pill.tsx';

// Proposed for koa/page (presentational): the working chip and the Latest chip of the line over the dock.
export type WorkTopic = { name: string; colour: 0 | 1 | 2 | 3 | 4 | 5 };
export type Work = { type: 'turn' | 'command'; topics: readonly WorkTopic[] } | { type: 'compaction' };

const SHOWN = 2;
function Dots(): ReactNode {
  return <span className="ko-dots" role="img" aria-label="working"><span /><span /><span /></span>;
}
export function WorkChip(props: { work: Work; time: string; expanded: boolean; onToggle(): void }): ReactNode {
  const { work } = props, topics = work.type === 'compaction' ? [] : work.topics;
  const label = (work.type === 'compaction' ? 'Compacting' : topics.length ? 'Working on ' + topics.map(topic => topic.name).join(', ') : 'Working') + ', ' + props.time;
  return <Pill kind="work" label={label} expanded={props.expanded} onClick={props.onToggle}>
    <Dots />
    {work.type === 'compaction' ? <span className="koa-chip-word">compacting</span> : topics.length > 0 && <span className="koa-chip-topics">
      {topics.slice(0, SHOWN).flatMap((topic, index) => [index > 0 && <span className="koa-chip-sep" key={index}>,</span>,
        <span className="koa-chip-topic" key={topic.name} data-topic-colour={topic.colour}>{topic.name}</span>])}
      {topics.length > SHOWN && <span className="koa-chip-more">+{topics.length - SHOWN}</span>}
    </span>}
    <span className="koa-chip-time">{props.time}</span>
  </Pill>;
}
export function LatestChip(props: { unread: number; onClick(): void }): ReactNode {
  return <Pill kind="latest" label={props.unread ? props.unread + ' new messages' : 'Latest'} onClick={props.onClick}>
    <span className="koa-chip-arrow" aria-hidden="true">↓</span>
    {props.unread ? <span><span className="ko-count">{props.unread}</span> new</span> : <span>Latest</span>}
  </Pill>;
}
