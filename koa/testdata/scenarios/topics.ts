import type { PageRecord, WireItem } from '../../koa-records.ts';
import { parseTopicId } from '../../records.ts';
import { same, expect, next, type Scenarios } from '../scenario.ts';
import { stateIdle } from '../scenario-parts.ts';

function id(value: string) { const result = parseTopicId(value); if (!result) throw Error('Invalid fixture topic'); return result; }
export const A = id('aaaaaaaa'), B = id('bbbbbbbb');
const C = id('cccccccc');
export const session = 'topics-session';
const since = 1700000010000;
export const now = since + 2000;
export const scenarios: Scenarios = {
  nativeDrag: dir => {
    const state = { ...stateIdle(dir), sessionId: session, first: A, topics: [
      { id: A, name: 'Alpha', colour: 0 as const, archived: false, at: since },
      { id: B, name: 'Beta', colour: 1 as const, archived: false, at: since - 10000 },
      { id: C, name: 'Gamma', colour: 2 as const, archived: false, at: 0 },
    ] };
    return { open: [state, { type: 'reset', epoch: 'native-drag', more: false, items: [
      { seq: 0, revision: 1, at: since, final: true, kind: 'user', topic: A, movable: true, text: 'Move this turn', images: [], attachments: [] },
    ] }], steps: [
      expect({ on: { method: 'POST', path: '/topics/turn', body: value => same(value, { sessionId: session, epoch: 'native-drag', seq: 0, topic: B }) }, reply: { status: 200, json: {} } }),
      expect({ on: { method: 'POST', path: '/topics/merge', body: value => same(value, { sessionId: session, from: C, into: B }) }, reply: { status: 200, json: {} } }),
    ], files: {} };
  },
  topics: dir => {
    const state = { ...stateIdle(dir), sessionId: session, first: A, topics: [
      { id: A, name: 'Alpha', colour: 0 as const, archived: false, at: since },
      { id: B, name: 'Beta', colour: 1 as const, archived: false, at: since - 10000 },
      { id: C, name: 'Gamma', colour: 2 as const, archived: false, at: 0 },
    ], turn: { topic: A }, working: true, since,
    dialogs: [{ method: 'confirm' as const, id: 'alpha-question', title: 'Alpha decision', message: 'Continue Alpha?' }],
    queue: { steering: [{ text: 'Alpha steering', attachments: [] }], followUp: [] },
    held: [{ topic: C, text: 'Gamma held', attachments: [] }, { topic: B, text: 'Beta held', attachments: [] }] };
    const base = { revision: 1, at: since - 10000, final: true };
    const items: WireItem[] = [
      { ...base, seq: 0, kind: 'user', topic: A, text: 'Work on Alpha', images: [], attachments: [] },
      { ...base, seq: 1, kind: 'assistant', topic: A, blocks: [{ type: 'text', text: 'Alpha keeps this line of work separate.' }], stop: 'stop', error: '' },
      { ...base, seq: 2, kind: 'notify', level: 'info', text: { text: 'A session-wide note after Alpha.', cut: 0 } },
      { ...base, seq: 3, kind: 'user', topic: B, text: 'Work on Beta', images: [], attachments: [] },
      { ...base, seq: 4, kind: 'assistant', topic: B, blocks: [{ type: 'text', text: 'Beta reply, visible only in Beta.' }], stop: 'error', error: 'Beta needs another attempt.' },
      { ...base, seq: 5, kind: 'summary', source: 'compaction', text: 'A shared summary after both topics.' },
      { ...base, seq: 6, at: since, kind: 'user', topic: A, text: 'Continue Alpha', images: [], attachments: [] },
      { ...base, seq: 7, at: since, final: false, kind: 'assistant', topic: A, blocks: [{ type: 'thinking', text: 'Check the Alpha implementation.' }], stop: 'pending', error: '' },
    ];
    const move: PageRecord = { type: 'item', item: { ...base, seq: 8, kind: 'retopic', topic: B, ranges: [[0, 1]] } };
    return { open: [state, { type: 'reset', epoch: 'topics', items, more: false }], steps: [next([move]), next([{ ...state, topics: state.topics.filter(row => row.id !== A).map(row => row.id === B ? { ...row, at: since } : row), merged: [[A, B]], first: B, turn: { topic: B } }]), expect({ on: { method: 'GET', path: '/items', body: value => same(value, { before: '0', topic: B, sessionId: session }) }, reply: { status: 200, json: { epoch: 'topics', from: 0, more: false, items: [] } } })], files: {} };
  },
};
