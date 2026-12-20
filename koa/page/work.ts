import type { Step } from '../koa-records.ts';
import { parseTopicId, type TopicId } from '../records.ts';

export type WorkStep = { key: string; start: number; name: string; summary: string; state: { type: 'live' } | { type: 'ended'; ms?: number; failed: boolean } };
export type WorkLine = ({ type: 'turn' | 'command'; topics: readonly { id: TopicId; name: string; colour: string }[] } | { type: 'compaction' }) & { since: number; steps(): readonly WorkStep[] };

export function workStep(step: Step, topicLabel: (id: TopicId) => string | undefined): WorkStep {
  const { time, agent, post, label, detail, live, failed } = step;
  const state: WorkStep['state'] = live ? { type: 'live' } : { type: 'ended', ms: time.type === 'span' ? time.ms : undefined, failed };
  const start = time.type === 'span' ? time.start : time.at;
  const named = (name: string, summary: string) => ({ key: step.key, start, name, summary, state });
  if (agent) return named('@' + agent.ref.name, detail || label);
  if (post) {
    const id = post.type === 'name' ? parseTopicId(post.name) : post.topic;
    return named('post', (id && topicLabel(id)) ?? (post.type === 'name' ? post.name : 'New topic'));
  }
  if (step.job) return named('job', step.job.name);
  if (step.kind === 'notice') {
    const part = step.parts.find(part => part.kind === 'notice');
    return live ? named('compacting', '') : named(part?.row.name ?? step.kind, label);
  }
  if (!step.tool) return named(step.kind, step.kind === 'thinking' ? detail : '');
  const tool = step.tool;
  if (step.labelKind === 'command' || step.labelKind === 'path') return named(tool, label);
  return named(tool, label === tool ? '' : label.startsWith(tool + ' ') ? label.slice(tool.length + 1) : label);
}
