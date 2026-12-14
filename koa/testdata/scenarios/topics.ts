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
  allTopics: dir => {
    const base = { revision: 1, at: since, final: true };
    const topics = [
      { id: A, name: 'Stop the server only without clients', colour: 0 as const, archived: false, at: since },
      { id: B, name: 'Protocol docs, section 4', colour: 1 as const, archived: false, at: since - 1 },
      { id: C, name: 'Release 0.32', colour: 2 as const, archived: false, at: since - 2 },
    ];
    const items: WireItem[] = [
      { ...base, seq: 0, kind: 'user', topic: C, text: 'Prepare the release notes for 0.32.', images: [], attachments: [] },
      { ...base, seq: 1, kind: 'assistant', topic: C, post: { call: 'release' }, blocks: [{ type: 'text', text: 'The notes cover the command changes and the new refusal.' }], stop: 'stop', error: '' },
      { ...base, seq: 2, kind: 'user', topic: B, text: 'Update docs/protocol.md, section 4, for the refusal.', images: [], attachments: [] },
      { ...base, seq: 3, kind: 'assistant', topic: B, post: { call: 'docs' }, blocks: [{ type: 'text', text: 'Section 4 now describes the refusal and the --force flag.' }], stop: 'stop', error: '' },
      { ...base, seq: 4, kind: 'user', topic: A, text: 'Make ko kill-server refuse while clients are attached, with a --force flag.', images: [], attachments: [] },
      { ...base, seq: 5, kind: 'assistant', topic: A, post: { call: 'server' }, blocks: [{ type: 'text', text: 'The server refuses the stop while clients are attached.' }], stop: 'stop', error: '' },
      { ...base, seq: 6, kind: 'assistant', topic: C, post: { call: 'release-next' }, blocks: [{ type: 'text', text: 'The release notes are ready. Should the example show the attached-client count?' }], stop: 'stop', error: '' },
      { ...base, seq: 7, kind: 'assistant', topic: B, post: { call: 'docs-next' }, blocks: [{ type: 'text', text: 'The protocol example uses the same refusal as the command line.' }], stop: 'stop', error: '' },
      { ...base, seq: 8, kind: 'notify', level: 'info', text: { text: 'reloaded', cut: 0 } },
      { ...base, seq: 9, kind: 'user', topic: A, text: 'Show me that failure.', images: [], attachments: [] },
      { ...base, seq: 10, kind: 'assistant', final: false, blocks: [{ type: 'output', text: 'Check the attached clients before the stop.' }], stop: 'pending', error: '' },
    ];
    return { open: [{ ...stateIdle(dir), sessionId: session, sessionFile: '/saved/all-topics.jsonl', first: A, topics, turn: { since, from: 9 } }, { type: 'reset', epoch: 'all-topics', items, more: false }], steps: [], files: {} };
  },
  nativeDrag: dir => {
    const state = { ...stateIdle(dir), sessionId: session, first: A, topics: [
      { id: A, name: 'Alpha', colour: 0 as const, archived: false, at: since },
      { id: B, name: 'Beta', colour: 1 as const, archived: false, at: since - 10000 },
      { id: C, name: 'Gamma', colour: 2 as const, archived: false, at: 0 },
    ] };
    return { open: [state, { type: 'reset', epoch: 'native-drag', more: false, items: [
      { seq: 0, revision: 1, at: since, final: true, kind: 'user', topic: A, text: 'Move this turn', images: [], attachments: [] },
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
    ], turn: { since, from: 0 },
    dialogs: [{ method: 'confirm' as const, id: 'alpha-question', title: 'Alpha decision', message: 'Continue Alpha?' }],
    queue: { steering: [{ id: 'q1', topic: A, text: 'Alpha steering', attachments: [] }, { id: 'q2', topic: B, text: 'Beta queued', attachments: [] }], followUp: [{ id: 'q3', topic: C, text: 'Gamma queued', attachments: [] }] } };
    const base = { revision: 1, at: since - 10000, final: true };
    const items: WireItem[] = [
      { ...base, seq: 0, kind: 'user', topic: A, text: 'Work on Alpha', images: [], attachments: [] },
      { ...base, seq: 1, kind: 'assistant', blocks: [{ type: 'text', text: 'Alpha keeps this line of work separate.' }], stop: 'stop', error: '' },
      { ...base, seq: 2, kind: 'notify', level: 'info', text: { text: 'A session-wide note after Alpha.', cut: 0 } },
      { ...base, seq: 3, kind: 'user', topic: B, text: 'Work on Beta', images: [], attachments: [] },
      { ...base, seq: 4, kind: 'assistant', blocks: [{ type: 'text', text: 'A reply about Beta.' }], stop: 'error', error: 'Beta needs another attempt.' },
      { ...base, seq: 5, kind: 'summary', source: 'compaction', text: 'A shared summary after both topics.' },
      { ...base, seq: 6, at: since, kind: 'user', topic: A, text: 'Continue Alpha', images: [], attachments: [] },
      { ...base, seq: 7, at: since, final: false, kind: 'assistant', blocks: [{ type: 'thinking', text: 'Check the Alpha implementation.' }], stop: 'pending', error: '' },
    ];
    const move: PageRecord = { type: 'item', item: { ...base, seq: 8, kind: 'retopic', topic: B, ranges: [[0, 0]] } };
    return { open: [state, { type: 'reset', epoch: 'topics', items, more: false }], steps: [next([move]), next([{ ...state, topics: state.topics.filter(row => row.id !== A).map(row => row.id === B ? { ...row, at: since } : row), merged: [[A, B]], first: B }])], files: {} };
  },
};
