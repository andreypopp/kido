import type { ReactNode } from 'react';
import { canArchive, type TopicRow } from './topic-row.ts';

export function TopicArchive({ row, onArchive }: { row: TopicRow; onArchive(id: string, archived: boolean, keyboard: boolean): void }): ReactNode {
  if (row.type !== 'listed') return null;
  const label = row.archived ? 'Restore' : 'Archive';
  return <button type="button" className="ko-topic-act ko-title-act" data-unavailable={!canArchive(row) || undefined}
    aria-label={label + ' ' + (row.name ?? 'New topic')} onClick={event => {
      event.stopPropagation(); onArchive(row.id, !row.archived, event.detail === 0);
    }}>{label.toLowerCase()}</button>;
}
