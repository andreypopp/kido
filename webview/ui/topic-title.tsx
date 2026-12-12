import type { ReactNode } from 'react';
import type { TopicRow } from './topic-row.ts';

export function TopicTitle(props: { row: TopicRow }): ReactNode {
  return <div className="ko-topics-line" data-topic-colour={props.row.colour}><span className="ko-topics-line-name">{props.row.name ?? 'New topic'}</span></div>;
}
