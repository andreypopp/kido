import type { FixtureRecord as PageRecord } from '../row-harness.ts';
import type { RootState, WireItem } from "../../koa-records.ts";
import { parseTopicId } from '../../records.ts';
import { isRecord } from '../../text.ts';
import { expect, next, type Scenarios, type Step } from "../scenario.ts";

const stamp = 1700000000000;
const open: PageRecord[] = [
  { type: "reset", epoch: "e1", more: false, items: [
    { seq: 0, revision: 0, at: stamp, final: true, kind: "user", text: Array(80).fill("Earlier message").join("\n\n"), images: [], attachments: [] },
    { seq: 1, revision: 0, at: stamp + 1, final: true, kind: "assistant", blocks: [{ type: "text", text: Array(40).fill("Earlier reply").join("\n\n") }], stop: "stop", error: "" },
  ] },
  { type: "state", jobs: [], topics: [], merged: [], pathEditor: false, compaction: "idle", view: { id: "s1", path: [{ id: "s1", name: "ko", type: "agent" }], type: 'root' as const }, agents: [], bash: [], aborted: false, name: "trace", levels: [], cwd: "/work", home: "/home", sessionId: "s1", queue: { steering: [], followUp: [] }, dialogs: [], statuses: {}, life: { type: "ready" } },
];
const shortUser = { seq: 1, revision: 0, at: stamp + 1, final: true, kind: 'user' as const, text: 'A short turn.', images: [], attachments: [] };
const shortOpen: PageRecord[] = open.map(record => record.type === 'reset' ? { ...record, epoch: 'short', items: [{ seq: 0, revision: 0, at: stamp, final: true, kind: 'assistant', blocks: [{ type: 'text', text: 'Short history.' }], stop: 'stop', error: '' }] } : record);
function sent(item: Extract<WireItem, { kind: 'user' }>): [ReturnType<typeof expect>, ReturnType<typeof next>] {
  const row = { ...item };
  return [expect({ on: { fn: 'prompt', body: value => isRecord(value) && typeof value.sendId === 'string' },
    reply: { json: ({ body }) => { if (isRecord(body) && typeof body.sendId === 'string') row.sendId = body.sendId; return { disposition: 'started' }; } } }),
  next([{ type: 'item', item: row }])];
}

const older = expect({ on: { fn: 'rows' }, reply: { json: { window: { epoch: "e1", from: 0, more: false, items: [
  { seq: 8, revision: 0, at: stamp - 2, final: true, kind: "user", text: Array(60).fill("Oldest message").join("\n\n"), images: [], attachments: [] },
  { seq: 9, revision: 0, at: stamp - 1, final: true, kind: "assistant", blocks: [{ type: "text", text: Array(30).fill("Oldest reply").join("\n\n") }], stop: "stop", error: "" },
] } } } });

const quoteOpen: PageRecord[] = open.map(record => record.type === 'reset' ? { ...record, items: [{ kind: 'user', seq: 0, revision: 0, at: stamp, final: true, text: 'Keep this pane.', images: [], attachments: [] }, { kind: 'assistant', seq: 1, revision: 0, at: stamp, final: true, blocks: [{ type: 'text', text: 'Keep the composer in this pane.\n\nA second quote follows the text that you type.' }], stop: 'stop', error: '' }, { kind: 'assistant', seq: 2, revision: 0, at: stamp, final: true, blocks: [{ type: 'text', text: '```js\nconst value = 1;\n```' }], stop: 'stop', error: '' }] } : record);

function job(view: string, name: string): Step {
  const base = open.find(record => record.type === 'state');
  if (!base) throw Error('Missing fixture state');
  return { on: 'events', view, records: [{ ...base, view: { id: view, type: 'job', record: 'jobs/' + view,
    path: [...base.view.path, { id: view, type: 'job', name }], job: { name, command: 'true', service: false, startedAt: stamp, place: { type: 'mac' }, log: '/tmp/' + view } } },
    { type: 'job-reset', view, epoch: view, start: 0, end: 0, data: '' }] };
}

export const scenarios: Scenarios = {
  ReaderImageRemount: () => ({ open, steps: [], files: {} }),
  PaintAtomic: () => ({ open, steps: [], files: {} }),
  SendSlide: () => ({ open, steps: [], files: {} }),
  PaintRestore: () => {
    const a = parseTopicId('aaaaaaaa'), b = parseTopicId('bbbbbbbb');
    const base = open.find(record => record.type === 'state');
    if (!a || !b || base?.view.type !== 'root' || !('topics' in base)) throw Error('Invalid restore fixture');
    const state: RootState & { type: 'state' } = { ...base, topics: [{ id: a, name: 'Alpha', colour: 0, archived: false },
      { id: b, name: 'Beta', colour: 1, archived: false }] };
    const row = (seq: number): WireItem => ({ seq, at: stamp, revision: 0, kind: 'user', final: true,
      text: (seq < 30 ? 'Restored ' : 'Recent ') + seq, topic: seq % 2 ? a : b, images: [], attachments: [] });
    return { open: [state, { type: 'reset', epoch: 'paint-restore', more: true, items: Array.from({ length: 60 }, (_, i) => row(i + 30)) }],
      steps: [
        expect({ on: { fn: 'rows', body: value => value !== null && typeof value === 'object' && 'scope' in value && (value.scope as { topic?: string }).topic === b },
          reply: { json: { window: {
          epoch: 'paint-restore', from: 0, more: false, items: Array.from({ length: 15 }, (_, i) => row(i * 2)) } } } }),
      ], files: {} };
  },
  ExplicitRowExtents: () => ({ open, steps: [job('extent-job', 'idle')], files: {} }),
  ReloadKeepsView: () => ({ open: [...open].reverse(), steps: [], files: {} }),
  testKoaWebviewPlaceInset: () => {
    return { open, steps: [], files: {} };
  },
  QuoteSelection: () => ({ open: quoteOpen, steps: [], files: {} }),
  testKoaWebviewRevealKeepsFollowing: () => ({ open, steps: [], files: {} }),
  testKoaWebviewStreamingNeverStepsUp: () => ({ open, steps: [], files: {} }),
  testKoaWebviewOlderHistoryKeepsTheReaderAnchor: () => ({ open: open.map(record => record.type === "reset" ? { ...record, more: true, items: record.items.map(item => ({ ...item, seq: item.seq + 10 })) } : record), steps: [older], files: {} }),
  testKoaWebviewViewSwitchRestoresTheReaderAndJobViewFollows: () => ({ open, steps: [], files: {} }),
  testKoaWebviewScrollbarJumpMountsHistory: () => ({ open, steps: [], files: {} }),
  testKoaWebviewSelectAllCopiesTheWholeTranscript: () => ({ open, steps: [], files: {} }),
  testKoaWebviewFindSkippedHistory: () => ({ open, steps: [], files: {} }),
  SendFollows: () => ({ open, steps: [
    ...sent({ seq: 2, revision: 0, at: stamp + 2, final: true, kind: 'user', text: 'Show the next turn here.', images: [], attachments: [] }),
    next([{ type: 'item', item: { seq: 3, revision: 0, at: stamp + 3, final: true, kind: 'assistant', blocks: [{ type: 'text', text: 'A short reply follows the sent message.' }], stop: 'stop', error: '' } }]),
    next([{ type: 'item', item: { seq: 4, revision: 0, at: stamp + 4, final: true, kind: 'assistant', stop: 'stop', error: '',
      blocks: [{ type: 'text', text: Array(50).fill('The reply continues below the fold.').join('\n\n') }] } }]),
    next(shortOpen), ...sent(shortUser), ...sent({ ...shortUser, seq: 2, text: 'One more turn.' }),
    next([{ type: 'item', item: { seq: 3, revision: 0, at: stamp + 3, final: true, kind: 'assistant', stop: 'stop', error: '',
      blocks: [{ type: 'thinking', text: 'Check the next step.', started: stamp + 3, ended: stamp + 1003 },
        { type: 'text', text: 'One short reply.' }] } }]),
    job('paint-job', 'tail'),
  ], files: {} }),
};
