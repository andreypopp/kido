import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { RunsReply } from './koa-records.ts';
import { postTool, realFixture, savedSession } from './koa-program-fixture.ts';
import { agentFixture, agentPane, hold, ofType, pollUntil, selfPane } from './koa-agent-fixture.ts';
import { MESSAGE, TOPIC, messageTopic } from './koa-topics.ts';
import { parseTopicId } from './records.ts';
import { isRecord } from './text.ts';
import { call } from './koa-tree-fixture.ts';
import { A, B, branch, finished, topicsOf, reopen, state } from './testdata/topic-program.ts';

const from = { type: 'pane' as const, pane: 'pane_2', session: 'peer-session', name: 'Reporter' };
const models = [{ provider: 'fake', id: 'fake-model' }, { provider: 'fake', id: 'small' }];
const settings = { koa: { topics: { model: 'fake/small' } } };

test('a peer reply takes the topic of the outbound call and can restore it', async t => {
  const app = await realFixture(t, { panes: [selfPane(), agentPane({ pane: from.pane, session: from.session, name: from.name })], models, settings,
    replies: [
      { when: 'Ask Reporter', tools: [postTool(B, 'Request details')] },
      { when: 'Ask Reporter', tools: [{ name: 'message_agent', args: { to: `${from.pane}/${from.session}`, message: 'Send the details' } }] },
      { when: 'Ask Reporter', text: 'Sent' },
      { when: 'Newer Alpha work', tools: [postTool(A, 'New Alpha post')] },
      { when: 'Newer Alpha work', text: 'Done' },
      { when: 'Details received', text: '' },
      { when: 'Details received again', text: '' },
      { when: 'Update after reopen', text: '' },
    ], setup: async ({ cwd, sessions }) => ['--session', await savedSession(cwd, sessions, manager => {
      for (const [topic, name, at] of [[A, 'Alpha', 1], [B, 'Beta', 2]] as const) {
        manager.appendCustomEntry(TOPIC, { topic, change: { type: 'made' } });
        manager.appendCustomEntry(TOPIC, { topic, change: { type: 'name', name, by: 'user' } });
        manager.appendCustomEntry(MESSAGE, { type: 'user', topic, at, index: 0 });
        manager.appendMessage({ role: 'user', timestamp: at, content: `Start ${name}` });
      }
    })],
  });
  await finished(app, 'Ask Reporter', A);
  assert.ok((await branch(app)).some(entry => {
    if (entry.type !== 'message' || entry.message.role !== 'toolResult' || entry.message.toolName !== 'message_agent') return false;
    const details = entry.message.details;
    return isRecord(details) && isRecord(details.outcome) && details.outcome.ok === true;
  }));
  await finished(app, 'Newer Alpha work', A);
  const root = state(app); assert.ok('topics' in root && root.sessionFile);
  assert.deepEqual([...root.topics].sort((a, b) => (b.at ?? 0) - (a.at ?? 0)).map(row => row.id), [A, B]);
  const checkRows = async (texts: string[]) => {
    let actual: string[] = [], version: number | undefined;
    await pollUntil(async () => {
      const model = app.readRows();
      if (model.version === version) return false;
      version = model.version;
      const topic = parseTopicId(B); assert.ok(topic);
      const list = model.scopes.get(topic)?.list;
      assert.ok(list && model.epoch);
      const refs = list.rows.flatMap(row => row.kind === 'run' ? row.parts.flatMap(part => part.type === 'ref' ? [part.ref] : []) : []);
      const response = await app.call('runs', { type: 'details', topic: B, epoch: model.epoch, refs });
      assert.equal(response.status, 200);
      const details: RunsReply = await response.json();
      assert.equal(details.type, 'details');
      const inbound = details.groups.flatMap(group => group.steps.flatMap(step => step.agent?.direction === 'in'
        ? step.parts.flatMap(part => part.kind === 'agent' ? [part.text] : []) : []));
      actual = inbound.filter(body => texts.includes(body));
      return actual.length >= texts.length;
    }, 5000, 'all delivery rows are filed and sealed');
    assert.deepEqual(actual, texts);
  };
  const texts = ['Details received', 'Details received again'];
  for (const [index, text] of texts.entries()) {
    if (index) {
      const cursor = app.count();
      assert.equal((await app.call('topicsArchive', { topic: B, archived: true })).status, 200);
      await app.until(ofType('state', row => 'topics' in row && row.topics.some(topic => topic.id === B && topic.archived)), cursor);
    }
    const cursor = app.count(), calls = app.provider.requests.length;
    await app.feed({ id: `details-${index}`, kind: 'message', from, text });
    await app.until(ofType('state', row => !row.turn && app.provider.requests.length > calls), cursor);
    assert.deepEqual(app.provider.requests.slice(calls).map(call => call.body.model), ['fake-model']);
    assert.equal((await topicsOf(app, text)).at(-1), B);
    const current = state(app); assert.ok('topics' in current);
    assert.equal(current.topics.find(row => row.id === B)?.archived, false);
    await checkRows(texts.slice(0, index + 1));
  }
  const calls = app.provider.requests.length;
  await reopen(app);
  await checkRows(texts);
  assert.equal(app.provider.requests.length, calls);
  const reopened = app.count(), update = 'Update after reopen';
  await app.feed({ id: 'details-reopened', kind: 'message', from, text: update });
  await app.until(ofType('state', row => !row.turn && app.provider.requests.length > calls), reopened);
  await checkRows([...texts, update]);
  assert.deepEqual(app.provider.requests.slice(calls).map(call => call.body.model), ['fake-model']);
  assert.deepEqual(app.provider.violations, []);
});

test('an open post segment identifies its peer by pane, and a saved result keeps the revision of its row', async t => {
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
  const steer = async (pane: string, text: string) => {
    await s.root.extension?.receive({ kind: 'steer', text, relation: 'sibling', agent: { name: from.name, pane } }, text);
    return async () => { const entry = (await s.entries(s.root)).find(entry => entry.type === 'custom_message' && JSON.stringify(entry.details).includes(text)); return entry && messageTopic(view.topics, Number(entry.id)); };
  };
  const inside = await steer(from.pane, 'Reply inside the open segment');
  held.open();
  await pollUntil(async () => await inside() !== undefined, 5000, 'the topic of the reply');
  assert.deepEqual([await inside(), calls], [inB, 0]);
  await s.idle(s.root);
  const other = await steer('pane_3', 'Reply from a different pane');
  await pollUntil(async () => await other() !== undefined, 5000, 'classifier placement');
  assert.equal(calls, 1);
  assert.notEqual(await other(), inB);
});

test('a peer without an outbound call uses bounded recent message and sender context', async t => {
  const app = await realFixture(t, { panes: [selfPane()], models, settings,
    replies: [{ model: 'small', when: 'Unsolicited update', gate: 'classifier', text: '1' }, { when: 'Unsolicited update', gate: 'work', text: '' }],
    setup: async ({ cwd, sessions }) => ['--session', await savedSession(cwd, sessions, manager => {
      for (let index = 0; index < 30; index++) {
        const topic = (index + 16).toString(16).padStart(8, '0');
        manager.appendCustomEntry(TOPIC, { topic, change: { type: 'made' } });
        manager.appendCustomEntry(TOPIC, { topic, change: { type: 'name', name: `Topic ${index}`, by: 'user' } });
        if (index === 29) manager.appendCustomMessageEntry('ko-message', 'Earlier update', true, {
          agent: { name: from.name, session: from.session }, topic, body: 'Earlier update\ncontinued', inbound: { form: 'message', relation: 'sibling' },
        });
        for (let msg = 0; msg < 4; msg++) {
          const at = index * 4 + msg + 1;
          manager.appendCustomEntry(MESSAGE, { type: 'user', topic, at, index: 0 });
          manager.appendMessage({ role: 'user', timestamp: at, content: `Sample ${index}/${msg} ${'🙂'.repeat(320)}` });
        }
      }
    })],
  });
  const cursor = app.count();
  await app.feed({ id: 'unsolicited', kind: 'message', from, text: 'Unsolicited update' });
  try {
    await pollUntil(() => app.provider.requests.some(call => call.body.model === 'small'), 5000, 'peer classifier request');
    const request = app.provider.requests.find(call => call.body.model === 'small'); assert.ok(request);
    const messages = request.body.messages; assert.ok(Array.isArray(messages));
    const user = messages.find(message => message.role === 'user'); assert.ok(typeof user?.content === 'string');
    assert.ok(Buffer.byteLength(user.content) <= 16 * 1024);
    assert.match(user.content, /^<message>\nFrom [^\n]*:\nUnsolicited update\n<\/message>\n\n<topics>\n1\. /);
    assert.match(user.content, /\n<\/topics>\n\n<history>\nEarlier messages [\s\S]*\n<\/history>\n\nAnswer with the number from 1 to 30 of the topic [^\n]*nothing else\.$/);
    assert.match(user.content, /^30\. Topic \d+$/m);
    assert.match(user.content, /user: Sample 29\/1[^\n]*\nuser: Sample 29\/2[^\n]*\nuser: Sample 29\/3/);
    assert.doesNotMatch(user.content, /Sample 29\/0/);
    assert.match(user.content, /Earlier messages from Reporter:\n\d+\. Topic 29: Earlier update continued/);
    assert.match(user.content, /Earlier messages to Reporter:/);
    app.provider.release('classifier');
    await pollUntil(async () => (await topicsOf(app, 'Unsolicited update')).at(-1) !== undefined, 5000, 'saved classifier choice');
  } finally { app.provider.release('classifier'); app.provider.release('work'); }
  await app.until(ofType('state', row => !row.turn), cursor);
  assert.deepEqual(app.provider.violations, []);
});
