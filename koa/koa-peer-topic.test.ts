import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agentFixture, agentPane, hold, selfPane } from './koa-agent-fixture.ts';
import { messageTopic } from './koa-topics.ts';
import { call } from './koa-tree-fixture.ts';

const from = { type: 'pane' as const, pane: 'pane_2', session: 'peer-session', name: 'Reporter' };

test('a saved result keeps its revision and a peer reply does not reuse the outbound topic', async t => {
  const s = await agentFixture(t, { panes: [selfPane(), agentPane({ pane: from.pane, session: from.session, name: from.name })] }), { view } = s.root, held = hold('done');
  let calls = 0;
  s.models.small = { async complete() { calls++; return 'new: Independent reply'; } };
  const inA = await view.workTopic('Alpha'), inB = await view.workTopic('Beta');
  s.on('Start', call('post_message', { topic: inB, message: 'Work in B' }), call('message_agent', { to: 'Reporter', message: 'Please reply' }, 'send'), held.step);
  // The rows with their revisions at an event: the feed refuses a wrong revision, and a row that is not the head of its run.
  const revisions: { at: 'live' | 'saved'; current: Promise<object[]> }[] = [];
  const revision = async () => {
    const refs = view.feed.items().flatMap((_, seq) => Array.from({ length: 20 }, (_, revision) => ({ seq, revision })));
    const answers = await Promise.all(refs.map(ref => view.feed.iterateRuns(view.feed.epoch, [ref])));
    return refs.filter((_, at) => answers[at]?.type === 'details');
  };
  s.root.session?.subscribe(event => {
    if (event.type === 'message_end' && event.message.role === 'toolResult' && event.message.toolCallId === 'send') revisions.push({ at: 'live', current: revision() });
    if (event.type === 'entry' && event.entry.type === 'message' && event.entry.message.role === 'toolResult' && event.entry.message.toolCallId === 'send') revisions.push({ at: 'saved', current: revision() });
  });
  await s.say(s.root, 'Start', { topic: inA });
  await held.entered;
  assert.deepEqual(revisions.map(({ at }) => at), ['live', 'saved']);
  const [live, saved] = await Promise.all(revisions.map(({ current }) => current));
  assert.ok(live?.length);
  assert.deepEqual(saved, live);
  await s.root.extension?.receive({ kind: 'steer', text: 'Reply inside the open segment', relation: 'sibling', agent: from }, 'reply');
  held.open();
  await s.idle(s.root);
  const entry = (await s.entries(s.root)).find(entry => entry.type === 'custom_message' && entry.customType === 'ko-steer');
  assert.ok(entry);
  assert.deepEqual([messageTopic(view.topics, Number(entry.id)), calls], [undefined, 0]);
});
