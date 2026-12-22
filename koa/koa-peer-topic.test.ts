import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import type { AssistantMessage, ToolResultMessage } from '@earendil-works/pi-ai';
import { captureFeed } from './koa-feed-fixture.ts';
import type { RowFeedRecord, RunsReply } from './koa-records.ts';
import { postTool, realFixture } from './koa-program-fixture.ts';
import { agentPane, makeFixture, mountTopicView, ofType, pollUntil, selfPane, startSession } from './koa-agent-fixture.ts';
import { MESSAGE, TOPIC, messageTopic } from './koa-topics.ts';
import { parseTopicId } from './records.ts';
import { isRecord } from './text.ts';
import { A, B, branch, finished, state } from './testdata/topic-program.ts';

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
    ], setup: async ({ cwd, sessions }) => {
      const manager = SessionManager.create(cwd, sessions);
      for (const [topic, name, at] of [[A, 'Alpha', 1], [B, 'Beta', 2]] as const) {
        manager.appendCustomEntry(TOPIC, { topic, change: { type: 'made' } });
        manager.appendCustomEntry(TOPIC, { topic, change: { type: 'name', name, by: 'user' } });
        manager.appendCustomEntry(MESSAGE, { type: 'user', topic, at, index: 0 });
        manager.appendMessage({ role: 'user', timestamp: at, content: `Start ${name}` });
      }
      const file = manager.getSessionFile(); assert.ok(file); return ['--session', file];
    },
  });
  await finished(app, 'Ask Reporter', A);
  assert.ok(branch(app).some(entry => {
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
    const assigned = branch(app).findLast(entry => entry.type === 'custom' && entry.customType === MESSAGE && isRecord(entry.data) && entry.data.type === 'delivery');
    assert.ok(assigned?.type === 'custom' && isRecord(assigned.data));
    assert.equal(assigned.data.topic, B);
    const current = state(app); assert.ok('topics' in current);
    assert.equal(current.topics.find(row => row.id === B)?.archived, false);
    await checkRows(texts.slice(0, index + 1));
  }
  const cursor = app.count(), calls = app.provider.requests.length;
  assert.equal((await app.call('sessionsSwitch', { path: root.sessionFile })).status, 200);
  await app.until(ofType('state', row => row.life.type === 'ready'), cursor);
  await checkRows(texts);
  assert.equal(app.provider.requests.length, calls);
  const reopened = app.count(), update = 'Update after reopen';
  await app.feed({ id: 'details-reopened', kind: 'message', from, text: update });
  await app.until(ofType('state', row => !row.turn && app.provider.requests.length > calls), reopened);
  await checkRows([...texts, update]);
  assert.deepEqual(app.provider.requests.slice(calls).map(call => call.body.model), ['fake-model']);
  assert.deepEqual(app.provider.violations, []);
});

test('a saved result preserves its revision and an open post segment identifies its peer by pane', async t => {
  const fx = makeFixture(); t.after(() => fx.restore());
  const { channel } = await startSession(fx);
  let saved: SessionManager | undefined, calls = 0;
  const view = mountTopicView(channel.host.self, fx.dir, {
    small: { async complete() { calls++; return 'new: Independent reply'; } },
    warning(error) { throw error; }, namingDeadlineMs: 1000,
  }, manager => {
    saved = manager;
    for (const [topic, at] of [[A, 1], [B, 2], [A, 3]] as const) {
      if (at < 3) manager.appendCustomEntry(TOPIC, { topic, change: { type: 'made' } });
      manager.appendCustomEntry(MESSAGE, { type: 'user', topic, at, index: 0 });
      manager.appendMessage({ role: 'user', timestamp: at, content: `Input ${at}` });
    }
  });
  t.after(() => view.close());
  const manager = saved; assert.ok(manager);
  const rows = captureFeed<RowFeedRecord>({ open: view.feed.openRows }, JSON.parse); t.after(rows.close);
  view.post('post', B, 'Work in B');
  const outgoing: AssistantMessage = {
    role: 'assistant', api: 'openai-completions', provider: 'test', model: 'test', timestamp: Date.now(), stopReason: 'toolUse',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    content: [{ type: 'toolCall', id: 'send', name: 'message_agent', arguments: { to: 'Reporter', message: 'Please reply' } }],
  };
  view.hooks.onEvent({ type: 'message_start', message: outgoing });
  view.hooks.onEvent({ type: 'message_end', message: outgoing });
  manager.appendMessage(outgoing);
  const result: ToolResultMessage = { role: 'toolResult', toolCallId: 'send', toolName: 'message_agent', content: [], isError: false, timestamp: Date.now(),
    details: { agent: { name: from.name, pane: from.pane, session: from.session }, outcome: { ok: true } } };
  view.hooks.onEvent({ type: 'message_end', message: result });
  const toolRow = () => view.feed.items().find(row => row.kind === 'assistant' && row.blocks.some(block => block.type === 'tool' && block.id === 'send'));
  const row = toolRow(); assert.ok(row);
  const revision = row.revision;
  manager.appendMessage(result);
  view.refresh();
  assert.equal(toolRow()?.revision, revision);

  const steer = (pane: string, text: string) => {
    manager.appendCustomMessageEntry('ko-message', text, true, { agent: { name: from.name, pane }, body: text, inbound: { form: 'steer', relation: 'sibling' } });
    view.refresh();
    const row = view.feed.items().find(item => item.kind === 'agent' && item.text.text === text);
    assert.ok(row?.kind === 'agent');
    return () => messageTopic(view.topics, { type: 'delivery', at: row.at, index: row.index });
  };
  assert.equal(steer(from.pane, 'Reply inside the open segment')(), B);
  assert.equal(calls, 0);
  const other = steer('pane_3', 'Reply from a different pane');
  await pollUntil(() => other() !== undefined, 5000, 'classifier placement');
  assert.equal(calls, 1);
  assert.notEqual(other(), B);
});

test('a peer without an outbound call uses bounded recent message and sender context', async t => {
  const app = await realFixture(t, { panes: [selfPane()], models, settings,
    replies: [{ model: 'small', when: 'Unsolicited update', gate: 'classifier', text: '1' }, { when: 'Unsolicited update', gate: 'work', text: '' }],
    setup: async ({ cwd, sessions }) => {
      const manager = SessionManager.create(cwd, sessions);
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
      const file = manager.getSessionFile(); assert.ok(file); return ['--session', file];
    },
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
    await pollUntil(() => branch(app).some(entry => entry.type === 'custom' && entry.customType === MESSAGE && isRecord(entry.data) && entry.data.type === 'delivery'), 5000, 'saved classifier choice');
  } finally { app.provider.release('classifier'); app.provider.release('work'); }
  await app.until(ofType('state', row => !row.turn), cursor);
  assert.deepEqual(app.provider.violations, []);
});
