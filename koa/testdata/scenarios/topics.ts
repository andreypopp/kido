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
  replyDuringRun: dir => {
    const epoch = 'reply-during-run';
    const state = { ...stateIdle(dir), sessionId: session, first: A, topics: [
      { id: A, name: 'Check the transcript', colour: 0 as const, archived: false, at: since },
    ] };
    const base = { revision: 1, at: since, final: true as const };
    const prompt: WireItem = { ...base, seq: 20, kind: 'user', topic: A, text: 'Check only the last change.', images: [], attachments: [] };
    const earlier: WireItem[] = Array.from({ length: prompt.seq }, (_, seq) => ({ ...prompt, seq, text: 'Earlier message ' + seq }));
    const item = (item: WireItem): PageRecord => ({ type: 'item', item });
    const run = (seq: number) => {
      const active = { ...state, turn: { since, from: seq } };
      const work = (elapsed: number): WireItem => ({ ...base, seq, kind: 'assistant', revision: elapsed,
        final: false, stop: 'pending', error: '', blocks: [{ type: 'thinking', text: 'Check the change.', started: since, ended: since + elapsed }] });
      const post: WireItem = { ...base, seq: seq + 1, at: since + 16000, kind: 'assistant', topic: A, post: { call: 'check' },
        blocks: [{ type: 'text', text: 'The checks passed.' }], stop: 'stop', error: '' };
      return [next([active]), next([item(work(2000))]), next([item(work(16000))]), next([item(post)]),
        next([item({ ...base, seq, revision: 16001, kind: 'work', role: 'terminal', id: 1, through: seq,
          summary: { span: { start: since, end: since + 16000 }, failed: false, aborted: false } }), state])];
    };
    const reset: PageRecord = { type: 'reset', epoch, more: false, items: [...earlier, prompt] };
    const notice: WireItem = { ...base, seq: prompt.seq + 1, kind: 'notify', level: 'info', text: { text: 'reloaded', cut: 0 } };
    return { open: [state, { ...reset, items: [...reset.items, notice] }],
      steps: [...run(notice.seq + 1), next([{ ...reset, epoch: epoch + '-blurred' }]), ...run(notice.seq)], files: {} };
  },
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
      { ...base, seq: 6, at: since + 1, kind: 'assistant', topic: C, post: { call: 'release-next' }, blocks: [{ type: 'text', text: 'The release notes are ready. Should the example show the attached-client count?' }], stop: 'stop', error: '' },
      { ...base, seq: 7, at: since + 1, kind: 'assistant', topic: B, post: { call: 'docs-next' }, blocks: [{ type: 'text', text: 'The protocol example uses the same refusal as the command line.' }], stop: 'stop', error: '' },
      { ...base, seq: 8, kind: 'notify', level: 'info', text: { text: 'reloaded', cut: 0 } },
      { ...base, seq: 9, kind: 'user', topic: A, text: 'Show me that failure.', images: [], attachments: [] },
      { ...base, seq: 10, kind: 'assistant', final: false, blocks: [{ type: 'output', text: 'Check the attached clients before the stop.' }], stop: 'pending', error: '' },
    ];
    return { open: [{ ...stateIdle(dir), sessionId: session, sessionFile: '/saved/all-topics.jsonl', first: A, topics, turn: { since, from: 9 } },
      { type: 'unread', epoch: 'all-topics', topics: [{ topic: C, at: since, count: 1, first: 6 }, { topic: B, at: since, count: 1, first: 7 }] },
      { type: 'reset', epoch: 'all-topics', items, more: false }], steps: [], files: {} };
  },
  ChildWidget: dir => {
    const base = stateIdle(dir), path = [{ id: base.view.id, name: 'kido-main', type: 'agent' as const }];
    const root: typeof base = { ...base, sessionId: session, view: { ...base.view, path }, topics: [
      { id: A, name: 'Stop the server only without clients', colour: 0, archived: false, at: since },
      { id: B, name: 'Protocol docs, section 4', colour: 1, archived: false, at: since - 1 },
      { id: C, name: 'Release 0.32', colour: 2, archived: false, at: since - 2 },
    ], children: [
      { id: 'topic/a/planner', view: 'planner', kind: 'agent', name: 'planner', state: 'working', started: now - 252000, topic: A },
      { id: 'topic/a/planner/a/explorer', view: 'explorer', kind: 'agent', parent: 'topic/a/planner', name: 'explore-router', state: 'blocked', topic: A },
      { id: 'topic/0/j/build', view: 'build', kind: 'job', name: 'make e2e', state: 'working', started: now - 65000, topic: A },
      { id: 'z/a/unfiled', view: 'unfiled', kind: 'agent', name: 'unfiled', state: 'idle' },
    ] };
    const row = { seq: 0, revision: 1, at: since, final: true };
    const user = (text: string): WireItem => ({ ...row, kind: 'user', text, images: [], attachments: [] });
    const reply = (text: string): Extract<WireItem, { kind: 'assistant' }> => ({ ...row, seq: 1, kind: 'assistant', blocks: [{ type: 'text', text }], stop: 'stop', error: '' });
    const reset = (epoch: string, items: WireItem[]): PageRecord => ({ type: 'reset', epoch, more: false, items });
    const choose = (from: string, id: string, after: PageRecord[]) => expect({ on: { method: 'POST', path: '/view', body: value => same(value, { type: 'record', sessionId: from, id }) }, reply: { status: 200, json: {} }, after });
    const { topics, merged, ...common } = base;
    const planner: PageRecord = { ...common, sessionId: 'planner-session', view: { id: 'planner', type: 'subagent', path: [...path, { id: 'planner', name: 'planner', type: 'agent' }] } };
    const job: PageRecord = { ...common, sessionId: session, view: { id: 'build', type: 'job', path: [...path, { id: 'build', name: 'make e2e', type: 'job' }], record: 'topic/0/j/build', job: { name: 'make e2e', command: 'make e2e', service: false, startedAt: now - 65000, place: { type: 'mac' }, log: '/tmp/build' } } };
    const unfiled: PageRecord = { ...common, sessionId: 'unfiled-session', view: { id: 'unfiled', type: 'subagent', path: [...path, { id: 'unfiled', name: 'unfiled', type: 'agent' }] } };
    const log = Buffer.from('test server_keeps_clients ... ok\ntest client_reconnect_keeps_scroll ... running\n');
    const plannerReset = reset('widget-agent', [user('Plan the refusal and the force flag.'), reply('The stop path needs one guard. @explore-router is checking the request boundary.')]);
    const initial = [user('Make the server refuse to stop while clients are attached.'), reply('I asked @planner to check the flag and started the tests.')].map(item => ({ ...item, topic: A }));
    const posts = ['The protocol notes are ready.', 'The example uses the new flag.', 'I checked the command reference.'].map((text, index): WireItem =>
      ({ ...reply(text), seq: index + 2, topic: B, post: { call: 'docs' + index } }));
    const unread: PageRecord = { type: 'unread', epoch: 'widget-root', topics: [{ topic: B, at: since - 1, count: 3, first: 2 }] };
    const returnToRoot = [root, unread, reset('widget-root', [...initial, ...posts])];
    return {
      open: [root, reset('widget-root', initial)],
      steps: [
        next([...posts.map((item): PageRecord => ({ type: 'item', item })), unread]),
        choose(session, 'planner', [planner]),
        next([plannerReset]),
        choose('planner-session', 'build', [job, { type: 'job-reset', view: 'build', epoch: 'widget-job', start: 0, end: log.length, data: log.toString('base64') }]),
        choose(session, root.view.id, returnToRoot),
        choose(session, 'unfiled', [unfiled, reset('widget-unfiled', [user('Check which clients are attached.'), reply('The terminal client and the app both count.')])]),
        choose('unfiled-session', root.view.id, returnToRoot),
        choose(session, 'planner', [planner, plannerReset]),
      ], files: {},
    };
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
      expect({ on: { method: 'POST', path: '/topics/merge', body: value => same(value, { view: state.view.id, sessionId: session, from: C, into: B }) }, reply: { status: 200, json: {} } }),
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
