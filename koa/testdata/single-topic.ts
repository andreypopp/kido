import type { PageRecord, WireItem } from '../koa-records.ts';
import type { Api } from '../koa-program.ts';
import { parseTopicId } from '../records.ts';
import { isRecord } from '../text.ts';
import type { Batch, Input, Scenario, Step, StepPath } from './scenario.ts';

const parsed = parseTopicId('00000000');
if (!parsed) throw Error('Invalid fixture topic');
export const fixtureTopic = parsed;

export function singleTopicTypedFixture(initial: readonly PageRecord[] = []) {
  let scope: { type: 'single'; state: Extract<PageRecord, { type: 'state' }> } | { type: 'other' } | { type: 'unbound' } = { type: 'unbound' };
  function state(value: Extract<PageRecord, { type: 'state' }>) {
    if (value.view.type === 'root' && 'topics' in value && (!value.topics.length || value.topics.length === 1 && value.topics[0].id === fixtureTopic)) {
      const normalized = { ...value, first: fixtureTopic, turn: value.turn && { ...value.turn, topics: value.compaction === 'running' && !value.turn.topics.length ? [] : [fixtureTopic] }, topics: value.topics.length ? value.topics : [{ id: fixtureTopic, colour: 0 as const, archived: false, at: 0 }], bash: value.bash.map(card => card.topic ? card : { ...card, topic: fixtureTopic }), queue: { steering: value.queue.steering.map(entry => ({ ...entry, topic: entry.topic ?? fixtureTopic })), followUp: value.queue.followUp.map(entry => ({ ...entry, topic: entry.topic ?? fixtureTopic })) } };
      scope = { type: 'single', state: normalized }; return normalized;
    }
    scope = { type: 'other' }; return value;
  }
  const first = initial.find(value => value.type === 'state');
  if (first?.type === 'state') state(first);
  function item(value: WireItem): WireItem {
    if (scope.type !== 'single') return value;
    switch (value.kind) {
      case 'user': case 'assistant': case 'bash': case 'notify': case 'command': return value.topic ? value : { ...value, topic: fixtureTopic };
      default: return value;
    }
  }
  function records(values: readonly PageRecord[]): PageRecord[] {
    if (scope.type === 'unbound') { const first = values.find(value => value.type === 'state'); if (first?.type === 'state') state(first); }
    return values.map(value => {
      if (value.type === 'state') return state(value);
      if (value.type === 'item') return { ...value, item: item(value.item) };
      if (value.type === 'reset') return { ...value, items: value.items.map(item) };
      return value;
    });
  }
  function request(path: string, value: unknown, accept?: (value: unknown) => boolean): boolean {
    if (scope.type !== 'single') return accept?.(value) ?? true;
    if (['prompt', 'queueClear', 'queueRemove', 'items', 'runs'].includes(path)) {
      if (!isRecord(value) || value.topic !== fixtureTopic) return false;
      const body = { ...value }; delete body.topic;
      return accept?.(body) ?? true;
    }
    if (path === 'abort') {
      const target = scope.state.bash.some(card => card.phase === 'running') ? 'command' : 'turn';
      if (!isRecord(value) || value.target !== target) return false;
      const body = { ...value }; delete body.target;
      return accept?.(body) ?? true;
    }
    return accept?.(value) ?? true;
  }
  function response(value: Awaited<ReturnType<Api[StepPath]>>): Awaited<ReturnType<Api[StepPath]>> {
    if (scope.type === 'single' && 'steering' in value && 'followUp' in value) return { ...value, steering: value.steering.map(entry => ({ ...entry, topic: entry.topic ?? fixtureTopic })), followUp: value.followUp.map(entry => ({ ...entry, topic: entry.topic ?? fixtureTopic })) };
    if ('epoch' in value && typeof value.epoch === 'string' && 'from' in value && typeof value.from === 'number' && 'more' in value && typeof value.more === 'boolean' && 'items' in value && Array.isArray(value.items)) return { epoch: value.epoch, from: value.from, more: value.more, items: value.items.map(item) };
    return value;
  }
  return { records, request, response };
}

export function singleTopicScenario(value: Scenario): Scenario {
  const fixture = singleTopicTypedFixture(value.open);
  const resolve = (batch: Batch, input: Input) => fixture.records(typeof batch === 'function' ? batch(input) : batch);
  const open = fixture.records(value.open);
  const steps = value.steps.map((step): Step => {
    if (step.on === 'events') return step;
    if (step.on === 'next') return { ...step, get records() { return step.view === undefined ? fixture.records(step.records) : step.records; } };
    const root = (body: unknown) => !isRecord(body) || body.view === undefined || body.view === '' || step.on.fn.startsWith('topics');
    const reply = step.reply, before = step.before, after = step.after;
    return { ...step, on: { ...step.on, body: body => root(body) ? fixture.request(step.on.fn, body, step.on.body) : step.on.body?.(body) ?? true },
      ...(before ? { before: input => root(input.body) ? resolve(before, input) : typeof before === 'function' ? before(input) : before } : {}),
      ...(after ? { after: input => root(input.body) ? resolve(after, input) : typeof after === 'function' ? after(input) : after } : {}),
      reply: 'json' in reply ? { ...reply, json: input => { const result = typeof reply.json === 'function' ? reply.json(input) : reply.json; return root(input.body) ? fixture.response(result) : result; } } : reply,
    };
  });
  return { ...value, open, steps };
}
