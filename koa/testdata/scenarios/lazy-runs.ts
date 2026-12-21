import type { FixtureRecord as PageRecord } from '../row-harness.ts';
import { type Digest, type FullItem, type Ref, type Work } from '../../koa-records.ts';
import { expect, next, same, type Scenarios } from '../scenario.ts';
import { stateIdle } from '../scenario-parts.ts';
import { fixtureTopic } from '../single-topic.ts';
import { stepsForItem } from '../../steps.ts';

const sessionId = 'lazy-runs', epoch = 'lazy';
const base = (seq: number) => ({ seq, at: 1794177120000 + seq * 1000, final: true as const, revision: 1 });
const user = (seq: number, text: string): FullItem => ({ ...base(seq), kind: 'user', topic: fixtureTopic, text, images: [], attachments: [] });
const post = (seq: number, text: string): FullItem => ({ ...base(seq), kind: 'assistant', topic: fixtureTopic, post: { call: 'post-' + seq },
  blocks: [{ type: 'text', text }], stop: 'stop', error: '' });
const work = (seq: number, role: 'work' | 'terminal', revision = 1): Work => ({ ...base(seq), revision, kind: 'work', role, id: seq, through: seq,
  summary: { span: { start: base(seq).at, end: base(seq).at + 58000 }, failed: false, aborted: false } });
const full = (seq: number, revision: number): FullItem => ({ ...base(seq), revision, kind: 'assistant', stop: 'stop', error: '', blocks: [
  { type: 'thinking', text: 'Check the transcript ordering.' },
  { type: 'tool', name: 'read', id: 'check', args: { text: '{"path":"README.md"}', cut: 0 }, state: { type: 'done', error: false, result: { text: 'PASS', cut: 0, images: [] } } },
] });

function scenario(dir: string, rows: number) {
  const state = { ...stateIdle(dir), sessionId, first: fixtureTopic };
  const seq = rows * 2 + 1, main = work(seq, 'work'), tail = work(seq + 6, 'terminal');
  const digest: Digest = { ...base(seq + 3), kind: 'digest', source: 'compaction', lead: 'The tests preserved the first line.' };
  const filler = Array.from({ length: rows }, (_, i) => [user(i * 2, 'Question ' + i), post(i * 2 + 1, 'Answer ' + i)]).flat();
  const later = rows ? Array.from({ length: 5 }, (_, i) => [user(seq + 7 + i * 2, 'Later question ' + i), post(seq + 8 + i * 2, 'Later answer ' + i)]).flat() : [];
  const items = [...filler, user(seq - 1, 'Show the changes to the transcript.'), main,
    { ...post(seq + 1, 'The transcript keeps the previous row still.'), at: main.at + 58000 },
    user(seq + 2, 'What did the summary say?'), digest, user(seq + 4, 'Show a post with trailing work.'), post(seq + 5, 'The checks passed.'), tail, ...later];
  const on = (ref: Ref) => ({ fn: 'runs' as const, body: (value: unknown) => same(value,
    { type: 'details', epoch, sessionId: state.sessionId, view: state.view.id, topic: state.first, refs: [ref] }) });
  const details = (hold: string, seq: number, revision = 1) => {
    const ref = { seq, revision };
    return expect({ on: on(ref), reply: { hold, json: { type: 'details', epoch, groups: [{ ref, steps: stepsForItem(full(seq, revision)) }] } } });
  };
  const failed = (hold: string, seq: number) => expect({ on: on({ seq, revision: 1 }), reply: { hold, error: { message: 'Could not load the steps' } } });
  const digestRef = { seq: digest.seq, revision: 1 };
  const summary: FullItem = { ...base(digest.seq), kind: 'summary', source: digest.source, text: digest.lead + '\n\nThe full summary stays available.' };
  const digestRetry = expect({ on: on(digestRef), reply: { hold: 'digest-retry',
    json: { type: 'details', epoch, groups: [{ ref: digestRef, steps: stepsForItem(summary) }] } } });
  return {
    open: [state, { type: 'reset', epoch, more: false, items }] satisfies PageRecord[],
    steps: [failed('run-failed', seq), details('run-retry', seq), next([{ type: 'item', item: work(seq, 'work', 2) }]), details('run-obsolete', seq, 2),
      next([{ type: 'item', item: work(seq, 'work', 3) }]), details('run-kept', seq, 3), failed('digest-failed', digest.seq), digestRetry,
      failed('post-failed', tail.seq), details('post-retry', tail.seq), next([{ type: 'item', item: work(seq, 'work', 4) }]), details('run-stale', seq, 4),
      next([{ type: 'reset', epoch: 'other', more: false, items }])], files: {},
  };
}

export const scenarios: Scenarios = { Short: dir => scenario(dir, 0), Scrolled: dir => scenario(dir, 36) };
