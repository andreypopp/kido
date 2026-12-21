import type { WorkStep } from '../koa-records.ts';
import type { TopicId } from '../records.ts';

export type WorkLine = ({ type: 'turn' | 'command'; topics: readonly { id: TopicId; name: string; colour: string }[] } | { type: 'compaction' }) & { since: number; steps(): readonly Omit<WorkStep, 'revision'>[] };
