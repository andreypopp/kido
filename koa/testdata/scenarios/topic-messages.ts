import type { Scenarios } from '../scenario.ts';
import { expect, next, same } from '../scenario.ts';
import { stateIdle } from '../scenario-parts.ts';
import type { FixtureRecord as PageRecord } from '../row-harness.ts';
import type { WireItem } from '../../koa-records.ts';
import { parseTopicId } from '../../records.ts';

const A = parseTopicId('aaaaaaaa'), B = parseTopicId('bbbbbbbb');
if (!A || !B) throw Error('Invalid fixture topics');
const at = 1794177120000;
const text = 'The **topic messages** page is ready.\n\n- Posts stay in their own chat.\n- Output stays in the run.\n\n```ts\n' + Array.from({ length: 19 }, (_, i) => `const line${i} = ${i};`).join('\n') + '\n```';
export const scenarios: Scenarios = {
  KeyboardNav: dir => {
    const state = { ...stateIdle(dir), first: A, topics: [{ id: A, name: 'Page', colour: 0 as const, archived: false, at }, { id: B, name: 'Checks', colour: 1 as const, archived: false, at }],
      bash: [{ id: 'keynav-work', command: 'make check', excludeFromContext: false, started: at, phase: 'running' as const, topic: A, output: { text: '', cut: 0 } }] };
    const items: WireItem[] = Array.from({ length: 60 }, (_, seq) => {
      const base = { seq, topic: A, revision: 0, at: at + seq, final: true };
      return seq % 2 ? { ...base, kind: 'assistant', stop: 'stop', error: '', blocks: [{ type: 'text', text: 'Post ' + seq }] }
        : { ...base, kind: 'user', text: 'Prompt ' + seq, images: [], attachments: [] };
    });
    const more = ['cccccccc', 'dddddddd', 'eeeeeeee', 'ffffffff', '00000000', '11111111', '22222222'].flatMap((raw, index) => {
      const id = parseTopicId(raw);
      return id ? [{ id, name: 'Thread ' + index, colour: 2 as const, archived: false, at: at + 1 - index }] : [];
    });
    const user = (topic: typeof A, seq: number): WireItem => ({ topic, seq, revision: 0, at, final: true, kind: 'user', text: 'Prompt ' + seq, images: [], attachments: [] });
    const inboxState = { ...state, bash: [], topics: [...state.topics.map(topic => topic.id === B ? { ...topic, archived: true } : topic), ...more] };
    const unread: WireItem = { kind: 'assistant', seq: 60, revision: 0, topic: A, at: at + 60, final: true, post: { call: 'keynav-unread' },
      stop: 'stop', error: '', blocks: [{ type: 'text', text: 'Unread message in the Inbox.' }] };
    const above = more[0];
    return { open: [state, { type: 'reset', epoch: 'keyboard-nav', more: false, items }], steps: [
      expect({ on: { fn: 'history', body: value => same(value, { sessionId: state.sessionId, topic: A }) }, reply: { json: { entries: ['prior prompt'] } } }),
      expect({ on: { fn: 'complete' }, reply: { json: { type: 'prompt', from: 0, to: 2, options: ['first', 'second', 'third']
        .map(label => ({ kind: 'file', label, insert: '@' + label })) } } }),
      expect({ on: { fn: 'complete' }, reply: { json: { type: 'shell', from: 1, to: 3, common: '', more: 0,
        options: [{ label: 'echo', insert: 'echo' }] } } }),
      expect({ on: { fn: 'topicsArchive', body: value => same(value, { view: state.view.id, sessionId: state.sessionId, topic: B, archived: true, exact: true }) }, reply: { json: {} },
        after: [{ ...state, topics: state.topics.map(topic => topic.id === B ? { ...topic, archived: true } : topic) }] }),
      next([inboxState, { type: 'reset', epoch: 'keyboard-nav-inbox', more: false, items: [...items, unread, ...more.map((topic, index) => user(topic.id, 61 + index))] },
        { type: 'unread', epoch: 'keyboard-nav-inbox', topics: [{ topic: A, count: 1, first: 60, at, newest: unread.at }] }]),
      next([{ type: 'item', item: { ...unread, seq: 68, topic: above.id, at: at + 68, post: { call: 'keynav-growth' },
        blocks: [{ type: 'text', text: 'New message in the thread above.' }] } }]),
    ], files: {} };
  },
  TopicOrder: dir => {
    const C = parseTopicId('cccccccc'); if (!C) throw Error('Invalid fixture topic');
    const state = { ...stateIdle(dir), first: A, topics: [A, B, C].map((id, index) => ({ id, name: ['Page', 'Checks', 'Other'][index], colour: index === 0 ? 0 as const : 1 as const, archived: false, at: 300 - index * 100 })) };
    return { open: [state, { type: 'reset', epoch: 'order', more: false, items: [A, B, C].map((topic, seq) => ({ kind: 'user', seq, topic, revision: 0, at, final: true, text: topic, images: [], attachments: [] })) }], steps: [next([{ ...state, topics: state.topics.map(row => ({ ...row, at: row.id === B ? 400 : row.at })) }])], files: {} };
  },
  TopicMessages: dir => {
    const state = { ...stateIdle(dir), first: A, topics: [{ id: A, name: 'Page', colour: 0 as const, archived: false, at }, { id: B, name: 'Checks', colour: 1 as const, archived: false, at }] };
    const users: WireItem[] = [A, B].map((topic, seq) => ({ kind: 'user', seq, topic, revision: 0, at, final: true, text: topic === A ? 'Build the topic messages page.' : 'Report the page checks here.', images: [], attachments: [] }));
    const model = (failed: boolean): WireItem => ({ kind: 'assistant', seq: 2, revision: 0, at, final: true, stop: 'toolUse', error: '', blocks: [{ type: 'output', text: 'I checked the page projection.\n\n' + text, started: at, ended: at + 1300 }, { type: 'tool', id: 'post', name: 'post_message', post: { type: 'topic', topic: B }, args: { text: JSON.stringify({ topic: 'Checks', message: text }), cut: 0 }, started: at + 1300, ended: at + 1400, state: { type: 'done', error: failed, result: { text: failed ? 'The post could not be saved.' : 'Posted to Checks.', cut: 0, images: [] } } }] });
    const reset = (epoch: string, items: WireItem[]): PageRecord => ({ type: 'reset', epoch, more: false, items });
    return { open: [state, reset('posts', [...users, model(false), { kind: 'assistant', seq: 3, revision: 0, at: at + 1300, final: true, topic: B, post: { call: 'post' }, stop: 'stop', error: '', blocks: [{ type: 'text', text }] }, { kind: 'assistant', seq: 4, revision: 0, at: at + 1400, final: true, topic: A, post: { call: 'note' }, stop: 'stop', error: '', blocks: [{ type: 'text', text: 'The checks are posted in Checks.' }] }])], steps: [next([reset('failed-post', [...users, model(true)])]), next([reset('no-post', [...users, { kind: 'assistant', seq: 2, revision: 0, at, final: true, stop: 'stop', error: '', blocks: [{ type: 'output', text: 'The background check is complete. There is nothing to post.', started: at, ended: at + 800 }] }])])], files: {} };
  },
};
