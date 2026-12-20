import { stepDuration, stepFailed, type Step } from './transcript/row-run.ts';
import { liveSource } from '../runs.ts';
import type { stepInfo } from './steps.ts';
import { parseTopicId, type TopicId } from '../records.ts';

type Info = ReturnType<typeof stepInfo>;
export type WorkStep = { key: string; start: number; name: string; summary: string; state: { type: 'live' } | { type: 'ended'; ms?: number; failed: boolean } };
export type WorkLine = ({ type: 'turn' | 'command'; topics: readonly { id: TopicId; name: string; colour: string }[] } | { type: 'compaction' }) & { since: number; steps(): readonly WorkStep[] };

export function workStep(step: Step, info: Info, topicLabel: (id: TopicId) => string | undefined): WorkStep {
  const live = liveSource(step.item, step.kind === 'block' ? { kind: 'block', seq: step.item.seq, index: step.index } : { kind: 'item', seq: step.item.seq });
  const state: WorkStep['state'] = live ? { type: 'live' } : { type: 'ended', ms: stepDuration(step, !!info.aborted), failed: !!(stepFailed(step)
    || info.failed) };
  const start = step.kind === 'block' ? step.block.started ?? step.item.at : step.item.at;
  const named = (name: string, summary: string) => ({ key: step.key, start, name, summary, state });
  if (info.card) { const ref = info.card.direction === 'in' ? info.card.from : info.card.to; return named('@' + ref.name, info.detail || info.label); }
  if (info.post) {
    const { destination, name } = info.post, id = destination.type === 'name' ? parseTopicId(name) : destination.topic;
    return named('post', (id && topicLabel(id)) ?? name);
  }
  switch (step.kind) {
    case 'notice': return live ? named('compacting', '') : named(info.kind, info.label);
    case 'job': return named('job', step.item.job.name);
    case 'agent': return named(info.kind, info.label);
    case 'block': {
      const block = step.block;
      if (block.type !== 'tool') return named(block.type, block.type === 'thinking' ? info.detail : '');
      if (info.summary) return named('job', info.summary.replace(/^job /, ''));
      if (info.labelClass === 'cmd' || info.labelClass === 'path') return named(block.name, info.label);
      return named(block.name, info.label === block.name ? '' : info.label.startsWith(block.name + ' ') ? info.label.slice(block.name.length + 1) : info.label);
    }
  }
}
