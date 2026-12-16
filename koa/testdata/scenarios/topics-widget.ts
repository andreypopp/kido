import type { Topic, WireItem } from '../../koa-records.ts';
import { parseTopicId } from '../../records.ts';
import { isRecord } from '../../text.ts';
import { next, expect, same, type Scenarios } from '../scenario.ts';
import { stateIdle } from '../scenario-parts.ts';
const ids = ['aaaaaaaa', 'bbbbbbbb', 'cccccccc', 'dddddddd', 'eeeeeeee', 'ffffffff'].map(value => { const id = parseTopicId(value); if (!id) throw Error(value); return id; });
const widget: Scenarios[string] = dir => {
    const topics: Topic[] = ids.map((id, index) => ({ id, name: ['Stop the server on exit', 'Protocol docs, section 4', 'Release notes', 'Sidebar polish', 'Old investigation', undefined][index], colour: index % 6 as Topic['colour'], archived: index === 4, at: 1700000012000 - index * 10000 }));
    const state = { ...stateIdle(dir), sessionId: 'widget-session', first: ids[0], topics, turn: { since: 1700000010000, from: 0 }, queue: { steering: [{ id: 'q1', topic: ids[2]!, text: 'Use the short form of the notes.', attachments: [] }], followUp: [] } };
    const base = { revision: 0, at: 1700000010000, final: true };
    const items: WireItem[] = [];
    for (let index = 0; index < 2; index++) {
      items.push({ ...base, seq: index * 2, kind: 'user', topic: ids[0], text: index === 0 ? 'Stop the server when its last client leaves.' : 'Check the lifetime rule, case ' + index + '.', images: [], attachments: [] });
      items.push({ ...base, seq: index * 2 + 1, kind: 'assistant', topic: ids[0], blocks: [{ type: 'text', text: 'The server keeps each pane until its program exits. The client can leave and return without changing the pane.' }], stop: 'stop', error: '' });
    }
    items.push({ ...base, seq: 4, kind: 'user', topic: ids[1], text: 'Check the protocol wording.', images: [], attachments: [] }, { ...base, seq: 5, kind: 'assistant', topic: ids[1], blocks: [{ type: 'text', text: 'The documentation follows the wire contract.' }], stop: 'stop', error: '' });
    const waiting = { ...state };
    return { files: {}, open: [state, { type: 'reset', epoch: 'widget', items, more: false }], steps: [
      next([{ type: 'item', item: { ...base, seq: 6, at: base.at + 1, kind: 'assistant', topic: ids[1], post: { call: 'docs-next' }, blocks: [{ type: 'text', text: 'Check the documentation update from another client.' }], stop: 'stop', error: '' } },
        { type: 'unread', epoch: 'widget', topics: [{ topic: ids[1], at: base.at, count: 1, first: 6 }] }]),
      expect({ on: { method: 'POST', path: '/prompt', body: value => isRecord(value) && typeof value.sendId === 'string' && same(value, {
        sessionId: 'widget-session', topic: ids[5], text: "Can the sidebar show a job's log in a float?", mode: 'prompt', attachments: [], sendId: value.sendId,
      }) }, before: ({ body }) => [{ ...state, dialogs: [] }, { type: 'item', item: { ...base, seq: 7, kind: 'user', topic: ids[5],
        sendId: isRecord(body) && typeof body.sendId === 'string' ? body.sendId : undefined, text: "Can the sidebar show a job's log in a float?",
        images: [], attachments: [] } }], reply: { status: 200, json: { disposition: 'started' } } }),
      next([{ ...state, dialogs: [{ method: 'confirm', id: 'stop-question', title: 'Stop decision', message: 'Keep the stop rule?' }] }, { type: 'item', item: { ...base, seq: 8, kind: 'summary', source: 'compaction', text: 'The stop path, the docs and the release notes.\n\nThe full summary retains the lifetime and protocol constraints.' } }, { type: 'item', item: { ...base, seq: 9, kind: 'notify', level: 'error', text: { text: 'The provider answered 529 (overloaded). Try again.', cut: 0 } } }]),
      next([waiting]),
      expect({ on: { method: 'POST', path: '/topics/name', body: value => same(value, { view: state.view.id, sessionId: 'widget-session', topic: ids[0], name: 'Renamed stop' }) }, reply: { status: 200, json: {} }, after: [{ ...waiting, topics: topics.map(topic => topic.id === ids[0] ? { ...topic, name: 'Renamed stop' } : topic) }] }),
      expect({ on: { method: 'POST', path: '/topics/name', body: value => same(value, { view: state.view.id, sessionId: 'widget-session', topic: ids[0], name: 'Rejected' }) }, reply: { status: 409, json: { error: 'Rejected rename' } } }),
    ] };
  };
export const oldReleaseRecord = 'old-release-record';
export const scenarios: Scenarios = {
  widget,
  drag: dir => ({ ...widget(dir), steps: [] }),
  archived: dir => {
    const replay = widget(dir), state = replay.open[0];
    if (state?.type !== 'state' || !('topics' in state)) throw Error('Expected root state');
    const archives: Topic[] = ['Socket cleanup', 'Menu layout', 'Shell status', 'Window titles', 'Build notes', 'Test plan', 'Old release'].map((name, index) => {
      const id = parseTopicId(`ddddddd${index}`);
      if (!id) throw Error(name);
      return { id, ...(index === 6 ? { record: oldReleaseRecord } : {}), name, colour: index % 6 as Topic['colour'], archived: true, at: 1700000000000 - index * 10000 };
    });
    const six = { ...state, topics: [...state.topics, ...archives.slice(0, 5)] };
    const eight = { ...six, topics: [...state.topics, ...archives] };
    return { ...replay, open: [six, ...replay.open.slice(1)], steps: [next([eight]), next([six]), next([eight])] };
  },
};
