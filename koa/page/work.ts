import { dots, phase } from './working.ts';
import { duration, stepDuration, stepFailed, worked, type Step } from './transcript/row-run.ts';
import { liveSource } from '../runs.ts';
import type { stepInfo } from './steps.ts';
import { parseTopicId, type TopicId } from '../records.ts';

type Info = ReturnType<typeof stepInfo>;
export type WorkStep = { key: string; start: number; name: string; summary: string; state: { type: 'live' } | { type: 'ended'; ms?: number; failed: boolean } };
export type WorkLine = { label: 'Working' | 'Running' | 'Compacting'; since: number; topic?: { name: string; colour: string }; steps: readonly WorkStep[]; open: boolean };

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

const cell = (text: string, className: string) => { const view = document.createElement('span'); view.className = className; view.textContent = text;
  return view; };

export function mountWork(host: HTMLElement, toggle: () => void) {
  host.className = 'koa-work';
  host.hidden = true;
  const list = document.createElement('div'), line = document.createElement('div'), time = cell('', 'koa-work-time');
  list.className = 'koa-work-steps';
  line.className = 'koa-work-line';
  const mark = cell('', 'ko-run-mark koa-work-mark');
  const glyph = document.createElement('span');
  glyph.textContent = '›';
  mark.append(glyph);
  line.setAttribute('role', 'button'); line.tabIndex = -1;
  line.addEventListener('mousedown', event => event.preventDefault());
  line.addEventListener('click', toggle);
  host.append(list, line);
  let shown: WorkLine | undefined;
  const tick = () => { if (shown) { const text = worked(Date.now() - shown.since); if (time.textContent !== text) time.textContent = text; } };
  const render = (next: WorkLine | undefined) => {
    shown = next;
    host.hidden = !next;
    if (!next) { list.replaceChildren(); line.replaceChildren(); return; }
    const expanded = next.open && next.steps.length > 0;
    line.setAttribute('aria-expanded', String(expanded));
    const live = next.steps.filter(step => step.state.type === 'live'), current = next.label === 'Compacting' ? undefined : live.at(-1);
    const cells: HTMLElement[] = [mark, dots(), cell(next.label, 'koa-work-label'), time];
    if (next.topic) { const topic = cell(next.topic.name, 'koa-work-topic'); topic.dataset.topicColour = next.topic.colour; cells.push(topic); }
    if (current) cells.push(cell(current.name, 'koa-work-name'), cell(current.summary, 'koa-work-summary'));
    else cells.push(cell('', 'koa-work-summary'));
    if (live.length > 1) cells.push(cell('+' + (live.length - 1), 'koa-work-more'));
    line.replaceChildren(...cells);
    tick();
    list.hidden = !expanded;
    list.replaceChildren(...(expanded ? next.steps.toReversed().map(step => {
      const row = document.createElement('div');
      row.className = 'koa-work-step' + (step.state.type === 'ended' && step.state.failed ? ' failed' : '');
      row.append(cell(step.name, 'koa-work-name'), cell(step.summary, 'koa-work-summary'), step.state.type === 'live' ? dots()
        : cell(duration(step.state.ms), 'koa-work-time'));
      return row;
    }) : []));
    phase(host, next.since);
  };
  return { render, tick };
}
