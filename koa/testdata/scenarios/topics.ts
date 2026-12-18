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
  inbox: dir => {
    const D = id('dddddddd'), E = id('eeeeeeee');
    const base = { revision: 1, at: since, final: true };
    const topics = [
      { id: A, name: 'Sidebar drag targets', colour: 0 as const, archived: false, at: since - 120000 },
      { id: B, name: 'Release 0.32', colour: 1 as const, archived: false, at: since },
      { id: C, name: 'Flaky e2e client_resume', colour: 2 as const, archived: false, at: since - 240000 },
      { id: D, name: 'Docs for page panes', colour: 3 as const, archived: false, at: since - 86400000 },
      { id: E, name: 'Release 0.31', colour: 1 as const, archived: true, at: since - 864000000 },
    ];
    const activity = new Map(topics.map(topic => [topic.id, topic.at]));
    const at = (topic: typeof A) => activity.get(topic) ?? since;
    const user = (seq: number, topic: typeof A, text: string): WireItem => ({ ...base, seq, kind: 'user', at: at(topic) - 300000, topic, text, images: [], attachments: [] });
    const post = (seq: number, topic: typeof A, text: string): WireItem => ({ ...base, seq, kind: 'assistant', at: at(topic), topic, post: { call: 'post' + seq },
      blocks: [{ type: 'text', text }], stop: 'stop', error: '' });
    const question = 'Should I also change client_attach?', releaseQuestion = 'Include the checks in the notes?';
    const checklist = Array.from({ length: 10 }, (_, at) => '- Release check ' + (at + 1) + ': checked against the installed package.').join('\n');
    const items: WireItem[] = [
      user(0, D, 'Update the page-pane description.'), post(1, D, 'The docs now describe the page lifecycle and event flow.'),
      user(2, C, 'Find the cause from the log, do not loop it.'),
      post(3, C, 'The fix is ready. ' + question),
      { ...base, seq: 4, kind: 'annotations', reply: { seq: 3, block: 0 }, annotations: [
        { type: 'question', range: [18, 18 + question.length], kind: 'yes_no' },
      ] },
      user(5, B, 'Cut 0.32 from main once CI is green. Check that the schemas did not change since 0.31.'),
      post(6, B, 'CI is green. The schemas changed, so Kido.app must go first.'),
      post(7, B, checklist + '\n\n' + releaseQuestion),
      user(8, A, 'Make it wait the full 600 ms on one row.'),
      { ...base, seq: 9, kind: 'assistant', final: false, blocks: [{ type: 'thinking', text: 'Check the drag target.', started: since }], stop: 'pending', error: '' },
      { ...base, seq: 10, kind: 'annotations', reply: { seq: 7, block: 0 }, annotations: [
        { type: 'question', range: [checklist.length + 2, checklist.length + 2 + releaseQuestion.length], kind: 'yes_no' },
      ] },
    ];
    return { open: [{ ...stateIdle(dir), sessionId: session, sessionFile: '/saved/inbox.jsonl', first: A, topics, turn: { since, from: 8 } },
      { type: 'unread', epoch: 'inbox', topics: [{ topic: B, at: at(B) - 1, count: 2, first: 6 }, { topic: C, at: at(C) - 1, count: 1, first: 3 }] },
      { type: 'reset', epoch: 'inbox', items, more: false }], steps: [], files: {} };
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
    const choose = (view: string, records: PageRecord[]) => ({ on: 'events' as const, view, records });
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
    return {
      open: [root, reset('widget-root', initial)],
      steps: [
        next([...posts.map((item): PageRecord => ({ type: 'item', item })), unread]),
        choose('planner', [planner]),
        next([plannerReset], 'planner'),
        choose('build', [job, { type: 'job-reset', view: 'build', epoch: 'widget-job', start: 0, end: log.length, data: log.toString('base64') }]),
        choose('unfiled', [unfiled, reset('widget-unfiled', [user('Check which clients are attached.'), reply('The terminal client and the app both count.')])]),
        choose('planner', [planner, plannerReset]),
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
