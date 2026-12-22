import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { upload, realFixture, posted } from './koa-program-fixture.ts';
import { makeFixture, mountTopicView, ofType, pollUntil, selfPane, startSession } from './koa-agent-fixture.ts';
import { MESSAGE, TOPIC, allTopics } from './koa-topics.ts';
import { isRecord } from './text.ts';
import { state, branch, finished, type App } from './testdata/topic-program.ts';
import type { RowsPage, RunsReply, Step, WireRow } from './koa-records.ts';
import type { RowModel } from './row-client.ts';
import { parseTopicId } from './records.ts';

const visible = (model: RowModel, name: string) => {
  const topic = parseTopicId(name); assert.ok(topic);
  return model.scopes.get(topic)?.list.rows ?? [];
};
const users = (rows: WireRow[]) => rows.filter(row => row.kind === 'user');
const inbound = (step: Step, message: string) => step.agent?.direction === 'in' && step.parts.some(part => part.kind === 'agent' && part.text === message);

async function projection(app: App, topic: string) {
  const page = await app.call('rows', { type: 'page', scope: { type: 'topic', topic }, before: Number.MAX_SAFE_INTEGER });
  assert.equal(page.status, 200);
  const { epoch, change }: RowsPage = await page.json();
  assert.deepEqual(change.scope, { type: 'topic', topic });
  const parts = change.rows.flatMap(row => row.kind === 'run' ? row.parts : []);
  const refs = [...new Map(parts.flatMap(part => part.type === 'ref' ? [[part.ref.seq + ':' + (part.ref.part ?? 'all'), part.ref] as const] : [])).values()];
  const inline = parts.flatMap(part => part.type === 'step' ? [part.step] : []);
  if (!refs.length) return { epoch, rows: change.rows, steps: inline };
  const response = await app.call('runs', { type: 'details', topic, epoch, refs });
  assert.equal(response.status, 200);
  const details: RunsReply = await response.json(); assert.equal(details.type, 'details');
  return { epoch, rows: change.rows, steps: [...inline, ...details.groups.flatMap(group => group.steps)] };
}

const A = 'aaaaaaaa', B = 'bbbbbbbb';
type InputMode = 'number' | 'new' | 'bad' | 'off-prompt' | 'off-peer';
const inputText = (mode: InputMode, n: number) => `unbound ${mode} ${n}`;
for (const modes of [['number', 'new', 'bad'], ['off-prompt'], ['off-peer']] satisfies InputMode[][]) test(`unbound inputs are filed live and on reopen (${modes.join(', ')})`, async t => {
  const off = modes[0].startsWith('off'), clock = modes[0] === 'off-peer';
  const app = await realFixture(t, { panes: [selfPane()], models: [{ provider: 'fake', id: 'fake-model' }, { provider: 'fake', id: 'small' }],
    settings: { koa: { topics: { model: off ? 'off' : 'fake/small' } } },
    ...(clock && { extensions: { 'delivery-clock.ts': `export default function(pi) {
      pi.on('message_start', event => {
        if (event.message.role === 'custom' && event.message.customType === 'ko-message') event.message.timestamp = 1;
      });
      pi.on('context', event => ({ messages: event.messages.flatMap(message => message.role === 'custom' && message.customType === 'ko-message' && message.details?.body === 'unbound off-peer 1'
        ? [{ role: 'custom', customType: 'fixture.delivery-clock', content: 'Delivery stamp ' + message.timestamp, display: false, timestamp: message.timestamp }, message] : [message]) }));
    }` } }),
    replies: modes.flatMap(mode => [
      { when: inputText(mode, 1), gate: 'work-' + mode, tools: [{ name: 'bash', args: { command: 'printf unbound-work' } }] },
      { when: inputText(mode, 1), text: 'Finished' }, { when: inputText(mode, 2), text: 'Finished again' },
      ...off ? [] : [{ model: 'small', when: inputText(mode, 1), gate: mode === 'bad' ? undefined : 'classifier-' + mode, text: mode === 'number' ? '2' : mode === 'new' ? 'new: Build fixes' : '99' },
        { model: 'small', when: inputText(mode, 2), text: '99' }],
      ...clock ? [{ when: inputText(mode, 3), text: 'After reopening' }] : [],
    ]), setup: async ({ cwd, sessions }) => {
      const manager = SessionManager.create(cwd, sessions);
      for (const [at, id, name] of [[1, A, 'Alpha'], [2, B, 'Beta'], [3, 'cccccccc', 'Secret archived']] as const) {
        manager.appendCustomEntry(TOPIC, { topic: id, change: { type: 'made' } });
        manager.appendCustomEntry(TOPIC, { topic: id, change: { type: 'name', name, by: 'user' } });
        manager.appendCustomEntry(MESSAGE, { type: 'user', topic: id, at, index: 0 });
        manager.appendMessage({ role: 'user', timestamp: at, content: name + ' latest context' });
        if (at === 3) manager.appendCustomEntry(TOPIC, { topic: id, change: { type: 'archive', archived: true } });
      }
      const file = manager.getSessionFile(); assert.ok(file); return ['--session', file];
    },
  });
  const send = (mode: InputMode, n: number) => {
    const prompt = mode === 'number' || mode === 'off-prompt';
    return app.feed({ id: `unbound-${mode}-${n}`, kind: prompt ? 'user' : 'message', text: inputText(mode, n),
      ...(prompt ? { record: '' } : { from: { type: 'pane', pane: 'pane_2', session: 'peer-session', name: 'Reporter' } }) });
  };
  const inputOwners = (values: Awaited<ReturnType<typeof projection>>, topic: string) => [
    ...users(values.rows).filter(row => row.text.startsWith('unbound ')).map(row => row.topic),
    ...values.steps.filter(step => step.agent?.direction === 'in' && step.parts.some(part => part.kind === 'agent' && part.text.startsWith('unbound '))).map(() => topic),
  ];
  const checks = new Map<InputMode, { topic: string; owners: (string | undefined)[]; label: string }>();
  const contextStamp = (messages: unknown) => Number(/Delivery stamp (\d+)/.exec(JSON.stringify(messages))?.[1]);
  const mainCalls = () => app.provider.requests.filter(request => request.body.model === 'fake-model').length;
  for (const mode of modes) {
    const prompt = mode === 'number' || mode === 'off-prompt', gated = mode === 'number' || mode === 'new';
    const count = app.count(), requests = app.provider.requests.length, main = mainCalls();
    await send(mode, 1);
    const gate = 'work-' + mode;
    const name = mode === 'number' ? 'Alpha' : mode === 'new' ? 'Build fixes' : prompt ? 'from ko prompt' : '@Reporter';
    const target = () => { const root = state(app); return 'topics' in root ? root.topics.find(row => row.name === name)?.id : undefined; };
    try {
      await pollUntil(() => mainCalls() === main + 1, 5000, 'main model received input');
      if (gated) {
        await pollUntil(() => app.provider.requests.slice(requests).some(request => request.body.model === 'small'), 5000, 'input classifier request');
        const classifier = app.provider.requests.slice(requests).find(request => request.body.model === 'small'); assert.ok(classifier);
        if (mode === 'number') assert.match(JSON.stringify(classifier.body.messages), /Beta latest context.*Alpha latest context/);
        assert.doesNotMatch(JSON.stringify(classifier.body.messages), /Secret archived/);
        const root = state(app); assert.ok('topics' in root);
        const early = await Promise.all(root.topics.map(({ id }) => projection(app, id)));
        const user = early.flatMap(page => users(page.rows)).find(row => row.text === inputText(mode, 1));
        if (prompt) assert.ok(user && user.topic === undefined);
        else assert.ok(early.flatMap(page => page.steps).filter(step => inbound(step, inputText(mode, 1))).every(step => step.move?.topic === undefined));
        assert.ok(!branch(app).some(entry => entry.type === 'custom' && entry.customType === MESSAGE && isRecord(entry.data)
          && typeof entry.data.at === 'number' && entry.data.at > 3 && entry.data.type === (prompt ? 'user' : 'delivery') && entry.data.topic));
        app.provider.release('classifier-' + mode);
      }
      await pollUntil(() => {
        const topic = target();
        return !!topic && (off || branch(app).some(entry => entry.type === 'custom' && entry.customType === MESSAGE && isRecord(entry.data)
          && typeof entry.data.at === 'number' && entry.data.at > 3 && entry.data.topic === topic && entry.data.type === (prompt ? 'user' : 'delivery')));
      }, 5000, `input placed in ${name}`);
    } finally { app.provider.release('classifier-' + mode); app.provider.release(gate); }
    await app.until(ofType('state', record => !record.turn && mainCalls() === main + 2), count);
    const topic = target(); assert.ok(topic);
    const entries = () => branch(app).flatMap(entry => entry.type === 'custom' && entry.customType === MESSAGE && isRecord(entry.data) && entry.data.topic === topic && typeof entry.data.at === 'number' && entry.data.at > 3 ? [entry.data] : []);
    if (!gated) {
      const next = app.count();
      await send(mode, 2);
      await app.until(ofType('state', record => !record.turn && mainCalls() === main + 3), next);
      await pollUntil(() => entries().length === 2, 5000, 'second topic assignment');
      const root = state(app); assert.ok('topics' in root);
      assert.deepEqual(root.topics.filter(row => row.name === name).map(row => row.id), [topic]);
    }
    assert.deepEqual(entries().map(row => row.type), gated ? [prompt ? 'user' : 'delivery'] : Array(2).fill(prompt ? 'user' : 'delivery'));
    const live = await projection(app, topic), owners = inputOwners(live, topic), label = `[topic ${topic}: ${name}]`;
    assert.deepEqual(owners, Array(gated ? 1 : 2).fill(topic));
    assert.ok(live.steps.some(step => step.kind === 'output' && step.body?.text === 'Finished'));
    const context = app.provider.requests.filter(request => request.body.model === 'fake-model')[main + (off ? 0 : 1)];
    assert.ok(JSON.stringify(context.body.messages).includes(label));
    if (clock) {
      const saved = branch(app).find(entry => entry.type === 'custom_message' && entry.customType === 'ko-message'); assert.ok(saved);
      assert.notEqual(Date.parse(saved.timestamp), 1);
      assert.equal(contextStamp(context.body.messages), Date.parse(saved.timestamp));
    }
    checks.set(mode, { topic, owners, label });
  }
  const before = app.provider.requests.length, file = state(app).sessionFile; assert.ok(file);
  const reopen = app.count();
  assert.equal((await app.call('sessionsSwitch', { path: file })).status, 200);
  await app.until(ofType('state', record => record.life.type === 'ready'), reopen);
  for (const { topic, owners } of checks.values()) assert.deepEqual(inputOwners(await projection(app, topic), topic), owners);
  assert.equal(app.provider.requests.length, before);
  const peer = checks.get('off-peer');
  if (peer) {
    const saved = branch(app).find(entry => entry.type === 'custom_message' && entry.customType === 'ko-message'); assert.ok(saved);
    const next = app.count(); await send('off-peer', 3);
    await app.until(ofType('state', record => !record.turn && app.provider.requests.length === before + 1), next);
    const request = app.provider.requests.at(-1); assert.ok(request);
    assert.equal(contextStamp(request.body.messages), Date.parse(saved.timestamp));
    assert.ok(JSON.stringify(request.body.messages).includes(peer.label));
  }
  assert.deepEqual(app.provider.violations, []);
  const made = checks.get('new');
  if (made) {
    const page = await projection(app, made.topic), start = page.steps.find(step => inbound(step, inputText('new', 1)) && step.move); assert.ok(start);
    assert.equal((await app.call('topicsTurn', { epoch: page.epoch, seq: start.source.seq, topic: A })).status, 200);
    assert.ok((await projection(app, A)).steps.some(step => step.source.seq === start.source.seq && inbound(step, inputText('new', 1)) && step.move?.topic === A));
  }
});

for (const mode of ['first-prompt', 'first-peer', 'composer-first'] as const) test(`unbound input after ${mode} uses the right first topic`, async t => {
  const app = await realFixture(t, { panes: [selfPane()], models: [{ provider: 'fake', id: 'fake-model' }, { provider: 'fake', id: 'small' }],
    settings: { koa: { topics: { model: 'fake/small' } } },
    replies: [
      ...mode === 'composer-first' ? [...posted(A, 'Composer answer'), { model: 'small', when: 'Composer input', text: 'Composer topic' }] : [],
      { when: 'Input without a topic', text: 'Done' }, { model: 'small', when: 'Input without a topic', text: '1' },
    ] });
  if (mode === 'composer-first') {
    await finished(app, 'Composer input', A);
    await app.until(ofType('state', row => 'topics' in row && row.topics.some(topic => topic.name === 'Composer topic')));
  }
  const cursor = app.count(), calls = app.provider.requests.length;
  await app.feed({ id: `unbound-${mode}`, kind: mode === 'first-peer' ? 'message' : 'user', text: 'Input without a topic',
    ...(mode === 'first-peer' ? { from: { type: 'pane', pane: 'pane_2', session: 'peer-session', name: 'Reporter' } } : { record: '' }) });
  const inputType = mode === 'first-peer' ? 'delivery' : 'user';
  const assignment = () => branch(app).findLast(entry => entry.type === 'custom' && entry.customType === MESSAGE && isRecord(entry.data) && entry.data.type === inputType);
  await app.until(ofType('state', row => !row.turn && app.provider.requests.length > calls), cursor);
  await pollUntil(() => {
    const entry = assignment();
    return entry?.type === 'custom' && isRecord(entry.data) && (mode !== 'composer-first' || branch(app).filter(e => e.type === 'custom' && e.customType === MESSAGE && isRecord(e.data) && e.data.type === 'user').length === 2);
  }, 5000, 'saved input assignment');
  assert.deepEqual(app.provider.requests.slice(calls).filter(call => call.body.model === 'small').map(call => call.body.model), mode === 'composer-first' ? ['small'] : []);
  const root = state(app); assert.ok('topics' in root);
  assert.equal(root.topics.length, 1);
  const topic = root.topics[0].id, owned = assignment();
  if (mode === 'composer-first') assert.equal(topic, A);
  if (mode === 'first-peer') assert.equal(topic, branch(app)[0].id);
  assert.ok(owned?.type === 'custom' && isRecord(owned.data));
  assert.equal(owned.data.topic, topic);
  const checkInput = async () => {
    const page = await projection(app, topic);
    if (mode === 'first-peer') assert.ok(page.steps.some(step => inbound(step, 'Input without a topic')));
    else assert.equal(users(page.rows).find(row => row.text === 'Input without a topic')?.topic, topic);
  };
  await checkInput();
  const before = app.provider.requests.length, reopen = app.count(); assert.ok(root.sessionFile);
  assert.equal((await app.call('sessionsSwitch', { path: root.sessionFile })).status, 200);
  const rebuilt = await app.until(ofType('state', row => row.life.type === 'ready'), reopen);
  assert.ok('topics' in rebuilt);
  assert.deepEqual(rebuilt.topics.map(row => row.id), [topic]);
  await checkInput();
  assert.equal(app.provider.requests.length, before);
});

for (const mode of ['existing', 'new'] as const) test(`a peer after the first page shell command classifies with ${mode}`, async t => {
  const answer = mode === 'existing' ? '1' : 'new: Build fixes';
  const app = await realFixture(t, { panes: [selfPane()], models: [{ provider: 'fake', id: 'fake-model' }, { provider: 'fake', id: 'small' }],
    settings: { koa: { topics: { model: 'fake/small' } } }, replies: [
      { when: 'Peer after shell', text: 'Done' }, { model: 'small', when: 'Peer after shell', text: answer },
    ] });
  assert.equal((await app.call('prompt', { text: '! printf first', mode: 'prompt', attachments: [], topic: A })).status, 200);
  await app.untilRows(model => visible(model, A).find(row => row.kind === 'bash'));
  const calls = app.provider.requests.length, cursor = app.count();
  await app.feed({ id: `shell-peer-${mode}`, kind: 'message', text: 'Peer after shell', from: { type: 'pane', pane: 'pane_2', session: 'peer-session', name: 'Reporter' } });
  await app.until(ofType('state', row => !row.turn && app.provider.requests.length > calls), cursor);
  const assignment = () => branch(app).find(entry => entry.type === 'custom' && entry.customType === MESSAGE && isRecord(entry.data) && entry.data.type === 'delivery');
  await pollUntil(() => !!assignment());
  const root = state(app); assert.ok('topics' in root);
  const small = app.provider.requests.slice(calls).filter(call => call.body.model === 'small');
  assert.equal(small.length, 1, 'peer classifier calls');
  assert.match(JSON.stringify(small[0].body.messages), /1\. printf first/);
  assert.doesNotMatch(JSON.stringify(small[0].body.messages), /2\. /);
  assert.deepEqual(root.topics.map(row => row.name).sort(), answer === '1' ? ['printf first'] : ['Build fixes', 'printf first']);
  assert.equal(root.first, A);
  const owner = root.topics.find(row => row.name === (answer === '1' ? 'printf first' : 'Build fixes')); assert.ok(owner);
  const saved = assignment(); assert.ok(saved?.type === 'custom' && isRecord(saved.data));
  assert.equal(saved.data.topic, owner.id);
  const checkRow = async () => {
    const page = await projection(app, owner.id);
    assert.ok(page.steps.some(step => inbound(step, 'Peer after shell')));
  };
  await checkRow();
  assert.ok(root.sessionFile);
  const reopen = app.count(), before = app.provider.requests.length;
  assert.equal((await app.call('sessionsSwitch', { path: root.sessionFile })).status, 200);
  const rebuilt = await app.until(ofType('state', row => row.life.type === 'ready'), reopen);
  assert.ok('topics' in rebuilt);
  assert.deepEqual(rebuilt.topics.map(({ id, name }) => [id, name]), root.topics.map(({ id, name }) => [id, name]));
  await checkRow();
  assert.equal(app.provider.requests.length, before);
});

test('the input classifier includes a queued-only topic in page activity order', async t => {
  const fx = makeFixture(); t.after(() => fx.restore());
  const { channel } = await startSession(fx);
  const queued = parseTopicId(B); assert.ok(queued);
  const prompts: string[] = [], message = { role: 'user' as const, content: 'An external message', timestamp: 3 };
  let save = () => {};
  const view = mountTopicView(channel.host.self, fx.dir, { small: { complete: async context => { prompts.push(JSON.stringify(context)); return '1'; } }, warning(error) { throw error; }, namingDeadlineMs: 200 }, manager => {
    save = () => { manager.appendMessage(message); };
    for (const [topic, name] of [[A, 'Older'], [B, 'Queued only']]) {
      manager.appendCustomEntry(TOPIC, { topic, change: { type: 'made' } });
      manager.appendCustomEntry(TOPIC, { topic, change: { type: 'name', name, by: 'user' } });
    }
    manager.appendCustomEntry(MESSAGE, { type: 'user', topic: A, at: 1, index: 0 });
    manager.appendMessage({ role: 'user', content: 'Older line', timestamp: 1 });
  });
  t.after(() => view.close());
  view.prompts.queued(view.prompts.add('Waiting', [], undefined, queued), 'steer', { role: 'user', content: 'Waiting', timestamp: 2 });
  view.hooks.onEvent({ type: 'message_start', message }); view.hooks.onEvent({ type: 'message_end', message });
  save(); view.refresh();
  await pollUntil(() => prompts.length > 0);
  assert.match(prompts[0], /1\. Queued only.*2\. Older/);
});

test('a message classifier deadline falls back to the ko prompt topic', async t => {
  const fx = makeFixture(); t.after(() => fx.restore());
  const { channel } = await startSession(fx);
  const warnings: unknown[] = [], message = { role: 'user' as const, content: 'Waiting for topic', timestamp: 2 };
  let save = () => {};
  const view = mountTopicView(channel.host.self, fx.dir, { small: { complete: async () => new Promise(() => {}) }, warning: error => warnings.push(error), namingDeadlineMs: 5 }, manager => {
    manager.appendCustomEntry(TOPIC, { topic: A, change: { type: 'made' } });
    manager.appendCustomEntry(MESSAGE, { type: 'user', topic: A, at: 1, index: 0 });
    manager.appendMessage({ role: 'user', timestamp: 1, content: 'An owned message' });
    save = () => { manager.appendMessage(message); };
  });
  t.after(() => view.close());
  view.hooks.onEvent({ type: 'message_start', message });
  view.hooks.onEvent({ type: 'message_end', message });
  save(); view.refresh();
  await pollUntil(() => allTopics(view.topics).some(row => row.name === 'from ko prompt'), 100, 'timeout fallback topic');
  assert.equal(warnings.length, 1);
});

test('another chat steers the same run and each user message owns its topic', async t => {
  const app = await realFixture(t, { replies: [{ gate: 'first', text: 'first output' }, { text: 'second output' }] });
  const send = (text: string, topic: string) => app.call('prompt', { topic, text, mode: 'prompt', attachments: [] });
  await send('alpha question', A);
  await pollUntil(() => app.provider.requests.length === 1, 5000, 'first request');
  const accepting = app.count();
  await send('beta question', B);
  const queued = await app.until(ofType('state', record => record.queue.steering.some(row => row.text === 'beta question')), accepting);
  assert.equal('held' in queued, false);
  assert.deepEqual(queued.queue.steering.map(row => 'topic' in row ? row.topic : undefined), [B]);
  const id = queued.queue.steering[0].id;
  const accepted = app.records().findIndex((record, index) => index >= accepting && record.type === 'state' && record.queue.steering.some(row => row.topic === B));
  const waiting = await app.untilRows(model => visible(model, B).find(row => row.kind === 'waiting' && row.prompt.id === id));
  const cursor = app.count(); app.provider.release('first');
  const delivered = await app.untilRows(model => users(visible(model, B)).find(row => row.sendId === id));
  assert.equal(delivered.text, 'beta question');
  assert.equal(delivered.key, waiting.key);
  assert.ok(!visible(app.readRows(), B).some(row => row.kind === 'waiting' && row.prompt.id === id));
  await app.until(ofType('state', record => record.queue.steering.length === 0), accepted);
  const idle = await app.until(ofType('state', record => !record.turn && app.provider.requests.length === 2), cursor);
  const frames = app.records().slice(accepted, app.records().indexOf(idle) + 1);
  const rowIndex = frames.findIndex(record => record.type === 'rows' && record.changes.some(change => users(change.rows).some(row => row.sendId === id)));
  assert.ok(rowIndex > 0);
  assert.ok(frames.slice(0, rowIndex).some(ofType('state', record => record.queue.steering.some(row => row.id === id))));
  for (const record of frames.slice(0, rowIndex)) if (record.type === 'rows') for (const change of record.changes) {
    if (change.scope.type === 'topic' && change.scope.topic === B && change.from <= waiting.seq && (change.to === undefined || change.to > waiting.seq)) {
      assert.ok(change.rows.some(row => row.kind === 'waiting' && row.prompt.id === id));
    }
  }
  for (const record of frames) if (record.type === 'state' && 'topics' in record) assert.equal(record.topics.some(row => row.id === B), true);
  assert.ok(idle.sessionFile);
  const branch = SessionManager.open(idle.sessionFile).getBranch();
  const entries = branch.filter(entry => entry.type === 'custom' && entry.customType === 'koa.message');
  assert.equal(entries.length, 2);
  assert.match(JSON.stringify(app.provider.requests[1].body.messages), /\[topic bbbbbbbb: New topic\]/);
  const page = await projection(app, B);
  assert.ok(users(page.rows).some(row => row.text === 'beta question' && row.topic === B));
  assert.ok(page.rows.filter(row => row.kind === 'text').every(row => row.topic === undefined));
  assert.ok(page.steps.some(step => step.kind === 'output' && step.body?.text === 'second output'));
});

test('a stop takes back only its chats prompts and resends other chats in order', async t => {
  const app = await realFixture(t, { replies: [{ gate: 'initial', text: 'aborted' }, { gate: 'other', text: 'other reply' }, { text: 'last reply' }] });
  const send = (text: string, topic: string, mode = 'prompt') => app.call('prompt', { topic, text, mode, attachments: [] });
  await send('initial', A);
  await pollUntil(() => app.provider.requests.length === 1, 5000, 'initial request');
  await send('take back', A); await send('other first', B); await send('other second', B, 'follow_up');
  assert.equal((await app.call('abort', { target: 'turn' })).status, 200);
  const result = await app.call('queueClear', { topic: A });
  assert.equal(result.status, 200);
  assert.deepEqual((await result.json()).steering.map((row: { text: string }) => row.text), ['take back']);
  await pollUntil(() => app.provider.requests.length === 2, 5000, 'other chat restarted');
  const state = app.records().filter(ofType('state')).at(-1); assert.ok(state);
  assert.deepEqual(state.queue.followUp.map(row => [row.text, row.topic]), [['other second', B]]);
  app.provider.release('initial'); app.provider.release('other');
  await app.until(ofType('state', record => !record.turn && app.provider.requests.length === 3));
  const delivered = [A, B].flatMap(topic => users(visible(app.readRows(), topic))).sort((a, b) => a.item - b.item);
  assert.deepEqual(delivered.map(row => [row.text, row.topic]), [['initial', A], ['other first', B], ['other second', B]]);
});

test('pending prompts occupy a topic through removal and merge', async t => {
  const app = await realFixture(t, { replies: [{ gate: 'hold', text: 'reply' }] });
  await app.call('prompt', { topic: A, text: 'working', mode: 'prompt', attachments: [] });
  await pollUntil(() => app.provider.requests.length === 1);
  for (const text of ['first', 'second']) await app.call('prompt', { topic: B, text, mode: 'prompt', attachments: [] });
  const queued = await app.until(ofType('state', record => record.queue.steering.length === 2));
  const [first, second] = queued.queue.steering;
  for (const id of [undefined, '']) {
    const refused = await app.call('queueRemove', { topic: B, id });
    assert.equal(refused.status, 500);
    assert.deepEqual(await refused.json(), { message: 'A queue id is required' });
  }
  assert.equal((await app.call('queueRemove', { topic: B, id: first.id })).status, 200);
  await app.call('topicsName', { topic: A, name: 'After remove' });
  const state = await app.until(ofType('state', record => 'topics' in record && record.topics.some(row => row.id === A && row.name === 'After remove')));
  assert.ok('topics' in state);
  assert.equal(state.topics.some(row => row.id === B), true);
  assert.deepEqual(state.queue.steering.map(row => [row.id, row.text, row.topic]), [[second.id, 'second', B]]);

  const clearing = app.count();
  const cleared = await app.call('queueClear', { topic: undefined, id: first.id });
  assert.equal(cleared.status, 200);
  assert.deepEqual((await cleared.json()).steering, state.queue.steering);
  await app.until(ofType('state', record => record.queue.steering.length === 0), clearing);
  const C = 'cccccccc', enqueuing = app.count();
  for (const text of ['first', 'second']) await app.call('prompt', { topic: C, text, mode: 'prompt', attachments: [] });
  await app.until(ofType('state', record => record.queue.steering.filter(row => row.topic === C).length === 2), enqueuing);
  const merging = app.count();
  assert.equal((await app.call('topicsMerge', { from: C, into: A })).status, 200);
  const merged = await app.until(ofType('state', record => 'merged' in record && record.merged.some(([from, into]) => from === C && into === A)), merging);
  assert.deepEqual(merged.queue.steering.map(row => row.topic), [A, A]);
  const result = await app.call('queueClear', { topic: A });
  assert.equal(result.status, 200);
  assert.deepEqual((await result.json()).steering.map((row: { text: string }) => row.text), ['first', 'second']);
});

test('a failed resend returns the selected prompt and every undelivered prompt', async t => {
  const app = await realFixture(t, { replies: [{ gate: 'hold', text: 'reply' }] });
  await app.call('prompt', { topic: A, text: 'working', mode: 'prompt', attachments: [] });
  await pollUntil(() => app.provider.requests.length === 1);
  await app.call('prompt', { topic: A, text: 'selected', mode: 'prompt', attachments: [] });
  const uploaded = await (await upload(app.base, new File(['x'], 'resend.txt', { type: 'text/plain' }))).json();

  await app.call('prompt', { topic: B, text: 'retained', mode: 'prompt', attachments: [uploaded.id] });
  const { rm } = await import('node:fs/promises');
  await rm(uploaded.path);
  const response = await app.call('queueClear', { topic: A });
  assert.equal(response.status, 500);
  const body = await response.json();
  assert.deepEqual(body.data.steering.map((row: { text: string; topic: string }) => [row.text, row.topic]), [['selected', A], ['retained', B]]);
});

test('removing a page prompt preserves a queued extension prompt', async t => {
  const app = await realFixture(t, {
    replies: [{ gate: 'hold', text: 'first' }, { text: 'second' }],
    extensions: { 'external.ts': `export default function(pi) { pi.registerCommand('external', { description: 'fixture', handler: async () => {
      pi.sendUserMessage('External prompt kept', { deliverAs: 'steer' });
    } }); }` },
  });
  await app.call('prompt', { topic: A, text: 'working', mode: 'prompt', attachments: [] });
  await pollUntil(() => app.provider.requests.length === 1);
  await app.call('prompt', { topic: A, text: '/external', mode: 'prompt', attachments: [] });
  await app.call('prompt', { topic: A, text: 'Page prompt removed', mode: 'prompt', attachments: [] });
  const queued = await app.until(ofType('state', record => record.queue.steering.length === 1));
  assert.equal((await app.call('queueRemove', { topic: A, id: queued.queue.steering[0].id })).status, 200);
  app.provider.release('hold');
  await app.untilRows(model => [...model.scopes.values()].flatMap(({ list }) => users(list.rows)).find(row => row.text === 'External prompt kept'));
  await app.until(ofType('state', record => !record.turn && app.provider.requests.length === 2));
  assert.doesNotMatch(JSON.stringify(app.provider.requests[1].body.messages), /Page prompt removed/);
});


test('a ko prompt with a topic files its message in that topic like the composer', async t => {
  const T1 = 'eeeeeeee', T2 = 'ffffffff';
  const app = await realFixture(t, { panes: [selfPane()], settings: { koa: { topics: { model: 'off' } } },
    extensions: { 'swallow.ts': `export default function(pi) { pi.on('input', event => { if (event.text !== 'swallowed') return; pi.appendEntry('fixture.swallowed', {}); return { action: 'handled' }; }); }` },
    replies: [{ when: 'busy turn', gate: 'busy', text: 'Busy done' },
      ...Array.from({ length: 16 }, () => ({ text: 'Done' }))],
    setup: async ({ cwd, sessions }) => {
      const manager = SessionManager.create(cwd, sessions);
      for (const [at, id, name] of [[1, A, 'Alpha'], [2, B, 'Beta'], [3, 'cccccccc', 'Secret archived'], [4, T1, 'Twin'], [5, T2, 'Twin']] as const) {
        manager.appendCustomEntry(TOPIC, { topic: id, change: { type: 'made' } });
        manager.appendCustomEntry(TOPIC, { topic: id, change: { type: 'name', name, by: 'user' } });
        manager.appendCustomEntry(MESSAGE, { type: 'user', topic: id, at, index: 0 });
        manager.appendMessage({ role: 'user', timestamp: at, content: name + ' context' });
        if (at === 3) manager.appendCustomEntry(TOPIC, { topic: id, change: { type: 'archive', archived: true } });
      }
      const file = manager.getSessionFile(); assert.ok(file); return ['--session', file];
    },
  });
  const edits = (topic: unknown) => branch(app).flatMap(entry => entry.type === 'custom' && entry.customType === TOPIC && isRecord(entry.data) && entry.data.topic === topic && isRecord(entry.data.change) ? [entry.data.change] : []);
  const filed = (text: string) => branch(app).flatMap(entry => {
    if (entry.type !== 'message' || entry.message.role !== 'user' || !JSON.stringify(entry.message.content).includes(text)) return [];
    const at = entry.message.timestamp;
    return branch(app).flatMap(saved => saved.type === 'custom' && saved.customType === MESSAGE && isRecord(saved.data) && saved.data.type === 'user' && saved.data.at === at ? [saved.data.topic] : []);
  });
  const prompt = async (id: string, text: string, topic: string) => {
    const count = app.count();
    await app.feed({ id, kind: 'user', record: '', text, topic });
    await app.until(ofType('state', record => !record.turn && app.provider.requests.some(request => JSON.stringify(request.body.messages).includes(text))), count);
    await pollUntil(() => filed(text).length > 0, 5000, `${text} filed`);
    return filed(text);
  };
  await app.feed({ id: 'handled-archived', kind: 'user', record: '', text: 'swallowed', topic: 'Secret archived' });
  await app.feed({ id: 'handled-new', kind: 'user', record: '', text: 'swallowed', topic: 'Never used' });
  const unused = () => branch(app).flatMap(entry => entry.type === 'custom' && entry.customType === TOPIC && isRecord(entry.data) && isRecord(entry.data.change) && entry.data.change.name === 'Never used' ? [entry.data.topic] : [])[0];
  await pollUntil(() => edits(unused()).at(-1)?.type === 'dropped', 5000, 'the unused topic dropped');
  assert.equal(branch(app).filter(entry => entry.type === 'custom' && entry.customType === 'fixture.swallowed').length, 2);
  assert.deepEqual(edits('cccccccc').at(-1), { type: 'archive', archived: true });
  assert.deepEqual(await prompt('topic-name', 'by name', 'alpha'), [A]);
  assert.deepEqual(await prompt('topic-id', 'by id', B), [B]);
  assert.deepEqual(await prompt('topic-archived', 'restore me', 'Secret archived'), ['cccccccc']);
  assert.deepEqual(edits('cccccccc').at(-1), { type: 'archive', archived: false });
  assert.deepEqual(await prompt('topic-twin', 'ambiguous', 'Twin'), [T2]);
  const [fresh] = await prompt('topic-new', 'fresh', '  Release   notes ');
  assert.deepEqual(edits(fresh), [{ type: 'made' }, { type: 'name', name: 'Release notes', by: 'user' }]);
  const [unknown] = await prompt('topic-unknown', 'unknown id', 'dddddddd');
  assert.ok(unknown && unknown !== 'dddddddd');
  assert.deepEqual(edits(unknown), [{ type: 'made' }, { type: 'name', name: 'dddddddd', by: 'user' }]);
  const count = app.count();
  await app.feed({ id: 'busy-0001', kind: 'user', record: '', text: 'busy turn', topic: 'Alpha' });
  await pollUntil(() => app.provider.requests.some(request => JSON.stringify(request.body.messages).includes('busy turn')), 5000, 'busy turn started');
  await app.feed({ id: 'queued-0001', kind: 'user', record: '', text: 'queued while busy', topic: 'Beta' });
  await app.until(ofType('state', record => record.queue.followUp.some(entry => entry.text === 'queued while busy' && entry.topic === B)), count);
  app.provider.release('busy');
  await app.until(ofType('state', record => !record.turn && app.provider.requests.some(request => JSON.stringify(request.body.messages).includes('queued while busy'))), count);
  await pollUntil(() => filed('queued while busy').length > 0, 5000, 'queued prompt filed');
  assert.deepEqual(filed('queued while busy'), [B]);
  assert.deepEqual(filed('busy turn'), [A]);
  const rows = await projection(app, B);
  assert.ok(users(rows.rows).some(row => row.text === 'queued while busy' && row.topic === B));
});
