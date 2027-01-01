import { test } from 'node:test';
import assert from 'node:assert/strict';
import { upload, realFixture, posted, savedSession } from './koa-program-fixture.ts';
import { ofType, pollUntil, selfPane } from './koa-agent-fixture.ts';
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { MESSAGE, TOPIC } from './koa-topics.ts';
import { isRecord } from './text.ts';
import { branch, settled, topicsOf, reopen, type App } from './testdata/topic-program.ts';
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
test('a later post files only the input it answers, live and on reopen', async t => {
  const script = { code: '' }, refsForPrompt: number[] = [], direct = { topic: 'Prompt work', message: 'Prompt answer', input_refs: refsForPrompt };
  const app = await realFixture(t, { panes: [selfPane()], settings: { defaultTools: ['+codemode'], koa: { topics: { model: 'fake/small' } } },
    models: [{ provider: 'fake', id: 'fake-model' }, { provider: 'fake', id: 'small' }],
    replies: [
      { text: 'No post' }, ...posted('Other work', 'Unrelated'),
      { gate: 'code', tools: [{ name: 'codemode', args: script }] },
      { gate: 'direct', tools: [{ name: 'post_message', args: direct }] }, { text: '' },
    ] });
  const prompt = 'Keep this prompt', peer = 'Peer reply', from = { type: 'pane' as const, pane: 'pane_2', session: 'peer-session', name: 'Reporter' };
  const start = app.count();
  await app.feed({ id: 'prompt-1', kind: 'user', record: '', text: prompt });
  const first = await settled(app, start, () => app.provider.requests.length === 1);
  assert.ok('topics' in first);
  assert.deepEqual(first.topics, []);
  const next = app.count();
  await app.feed({ id: 'peer-message-1', kind: 'message', from, text: peer });
  const other = await settled(app, next, () => app.provider.requests.length === 3);
  assert.ok('topics' in other);
  const [unrelated] = other.topics;
  assert.equal(unrelated.name, 'Other work');
  const check = async (id: string, hasPrompt: boolean, hasPeer: boolean) => {
    const page = await projection(app, id);
    assert.equal(users(page.rows).some(row => row.text === prompt), hasPrompt);
    assert.equal(page.steps.some(step => inbound(step, peer) && step.move?.topic === id), hasPeer);
    if (!hasPeer) assert.ok(!page.steps.some(step => inbound(step, peer)));
  };
  await check(unrelated.id, false, false);
  assert.deepEqual([await topicsOf(app, prompt), await topicsOf(app, peer)], [[undefined], [undefined]]);
  const cursor = app.count();
  await app.feed({ id: 'peer-message-2', kind: 'message', from, text: 'Another update' });
  await pollUntil(() => app.provider.requests.length === 4);
  const refs = [...JSON.stringify(app.provider.requests[3].body.messages).matchAll(/\[unfiled input (\d+)\]/g)].map(match => Number(match[1]));
  assert.equal(refs.length, 3);
  script.code = `await tools.post_message({ topic: 'Peer work', message: 'Peer answer', input_refs: [${refs[1]}] })`;
  app.provider.release('code');
  await pollUntil(() => app.provider.requests.length === 5);
  assert.deepEqual(await topicsOf(app, prompt), [undefined]);
  direct.input_refs.push(refs[0]);
  app.provider.release('direct');
  const result = await settled(app, cursor, () => app.provider.requests.length === 6);
  assert.ok('topics' in result);
  const reply = result.topics.find(row => row.name === 'Peer work'), answer = result.topics.find(row => row.name === 'Prompt work');
  assert.ok(reply && answer);
  assert.ok(app.provider.requests.every(request => request.body.model === 'fake-model'));
  for (const phase of ['live', 'reopen']) {
    if (phase === 'reopen') await reopen(app);
    await check(unrelated.id, false, false);
    await check(reply.id, false, true);
    await check(answer.id, true, false);
    assert.deepEqual(await topicsOf(app, 'Another update'), [undefined]);
  }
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
  assert.deepEqual([await topicsOf(app, 'alpha question'), await topicsOf(app, 'beta question')], [[A], [B]]);
  assert.match(JSON.stringify(app.provider.requests[1].body.messages), /\[topic bbbbbbbb: New topic\]/);
  const page = await projection(app, B);
  assert.ok(users(page.rows).some(row => row.text === 'beta question' && row.topic === B));
  assert.ok(page.rows.filter(row => row.kind === 'text').every(row => row.topic === undefined));
  assert.ok(page.steps.some(step => step.kind === 'output' && step.body?.text === 'second output'));
});

test('a stop takes back only the prompts of its chat, and the run of the other chats follows in order', async t => {
  const app = await realFixture(t, { replies: [{ gate: 'initial', text: 'aborted' }, { gate: 'other', text: 'other reply' }, { text: 'last reply' }, { when: 'without post_message', text: 'reminded' }] });
  const send = (text: string, topic: string, mode = 'prompt') => app.call('prompt', { topic, text, mode, attachments: [] });
  await send('initial', A);
  await pollUntil(() => app.provider.requests.length === 1, 5000, 'initial request');
  await send('take back', A); await send('other first', B); await send('other second', B, 'follow_up');
  const result = await app.call('queueClear', { topic: A });
  assert.equal(result.status, 200);
  assert.deepEqual((await result.json()).steering.map((row: { text: string }) => row.text), ['take back']);
  assert.equal((await app.call('abort', { target: 'turn' })).status, 200);
  await pollUntil(() => app.provider.requests.length === 2, 5000, 'other chat restarted');
  const state = app.records().filter(ofType('state')).at(-1); assert.ok(state);
  assert.deepEqual(state.queue.followUp.map(row => [row.text, row.topic]), [['other second', B]]);
  app.provider.release('initial'); app.provider.release('other');
  await settled(app, app.records().indexOf(state), () => app.provider.requests.length === 4);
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

for (const taken of [true, false]) test(`a stop loses no prompt when a queued file is gone and its take-back ${taken ? 'works' : 'is refused'}`, async t => {
  const app = await realFixture(t, { replies: [{ gate: 'hold', text: 'cut' }, { text: 'reply' }, { text: 'reply' }, { text: 'reply' }] });
  const send = (text: string, topic: string, attachments: string[] = []) => app.call('prompt', { topic, text, mode: 'prompt', attachments });
  await send('working', A);
  await pollUntil(() => app.provider.requests.length === 1);
  await send('selected', A);
  const file = await (await upload(app.base, new File(['x'], 'gone.txt', { type: 'text/plain' }))).json();
  await send('retained', B, [file.id]);
  await rm(file.path);
  const cleared = await app.call('queueClear', { topic: taken ? A : 'not a topic' });
  assert.equal(cleared.ok, taken);
  if (taken) assert.deepEqual((await cleared.json()).steering.map((row: { text: string }) => row.text), ['selected']);
  assert.equal((await app.call('abort', { target: 'turn' })).status, 200);
  await app.untilRows(model => {
    const texts = [...model.scopes.values()].flatMap(({ list }) => users(list.rows)).map(row => row.text);
    return texts.includes('retained') && texts.includes('selected') === !taken;
  });
  const sent = (text: string) => app.provider.requests.some(request => JSON.stringify(request.body.messages).includes(text));
  await pollUntil(() => sent('retained'), 5000, 'the request of the other chat');
  assert.equal(sent('selected'), !taken);
});

test('removing a page prompt preserves a queued prompt of ko', async t => {
  const app = await realFixture(t, {
    replies: [{ gate: 'hold', text: 'first' }, { text: 'second' }, { when: 'without post_message', text: 'reminded' }],
    panes: [selfPane()],
  });
  await app.call('prompt', { topic: A, text: 'working', mode: 'prompt', attachments: [] });
  await pollUntil(() => app.provider.requests.length === 1);
  await app.feed({ id: 'external-1', kind: 'user', record: '', text: 'External prompt kept', topic: A });
  // A prompt of ko that comes after the first turn is a third request, and the script has no reply for it.
  await pollUntil(async () => (await app.acks()).some(ack => ack.id === 'external-1' && ack.type === 'ack'));
  await app.call('prompt', { topic: A, text: 'Page prompt removed', mode: 'prompt', attachments: [] });
  const queued = await app.until(ofType('state', record => record.queue.steering.some(row => row.text === 'Page prompt removed')));
  const removed = queued.queue.steering.find(row => row.text === 'Page prompt removed');
  assert.equal((await app.call('queueRemove', { topic: A, id: removed?.id })).status, 200);
  app.provider.release('hold');
  await app.untilRows(model => [...model.scopes.values()].flatMap(({ list }) => users(list.rows)).find(row => row.text === 'External prompt kept'));
  await settled(app, app.records().indexOf(queued), () => app.provider.requests.length >= 2);
  assert.match(JSON.stringify(app.provider.requests[1].body.messages), /External prompt kept/);
  assert.doesNotMatch(JSON.stringify(app.provider.requests[1].body.messages), /Page prompt removed/);
});


test('a ko prompt with a topic files its message in that topic like the composer', async t => {
  const T1 = 'eeeeeeee', T2 = 'ffffffff';
  const app = await realFixture(t, { panes: [selfPane()], settings: { koa: { topics: { model: 'off' } } },
    replies: [{ when: 'busy turn', gate: 'busy', text: 'Busy done' },
      ...Array.from({ length: 16 }, () => ({ text: 'Done' }))],
    setup: async ({ cwd, sessions }) => {
      return ['--session', await savedSession(cwd, sessions, manager => {
      for (const [at, id, name] of [[1, A, 'Alpha'], [2, B, 'Beta'], [3, 'cccccccc', 'Secret archived'], [4, T1, 'Twin'], [5, T2, 'Twin']] as const) {
        manager.appendCustomEntry(TOPIC, { topic: id, change: { type: 'made' } });
        manager.appendCustomEntry(TOPIC, { topic: id, change: { type: 'name', name, by: 'user' } });
        manager.appendCustomEntry(MESSAGE, { type: 'user', topic: id, at, index: 0 });
        manager.appendMessage({ role: 'user', timestamp: at, content: name + ' context' });
        if (at === 3) manager.appendCustomEntry(TOPIC, { topic: id, change: { type: 'archive', archived: true } });
      }
      })];
    },
  });
  const edits = async (topic: unknown) => (await branch(app)).flatMap(entry => entry.type === 'custom' && entry.customType === TOPIC && isRecord(entry.data) && entry.data.topic === topic && isRecord(entry.data.change) ? [entry.data.change] : []);
  const filed = (text: string) => topicsOf(app, text);
  const prompt = async (id: string, text: string, topic: string) => {
    const count = app.count();
    await app.feed({ id, kind: 'user', record: '', text, topic });
    await settled(app, count, () => app.provider.requests.some(request => JSON.stringify(request.body.messages).includes(text)));
    await pollUntil(async () => (await filed(text)).length > 0, 5000, `${text} filed`);
    return filed(text);
  };
  assert.deepEqual(await prompt('topic-name', 'by name', 'alpha'), [A]);
  assert.deepEqual(await prompt('topic-id', 'by id', B), [B]);
  assert.deepEqual(await prompt('topic-archived', 'restore me', 'Secret archived'), ['cccccccc']);
  assert.deepEqual((await edits('cccccccc')).at(-1), { type: 'archive', archived: false });
  assert.deepEqual(await prompt('topic-twin', 'ambiguous', 'Twin'), [T2]);
  const [fresh] = await prompt('topic-new', 'fresh', '  Release   notes ');
  assert.deepEqual(await edits(fresh), [{ type: 'made' }, { type: 'name', name: 'Release notes', by: 'user' }]);
  const [unknown] = await prompt('topic-unknown', 'unknown id', 'eeeeeeef');
  assert.ok(unknown && unknown !== 'eeeeeeef');
  assert.deepEqual(await edits(unknown), [{ type: 'made' }, { type: 'name', name: 'eeeeeeef', by: 'user' }]);
  const count = app.count();
  await app.feed({ id: 'busy-0001', kind: 'user', record: '', text: 'busy turn', topic: 'Alpha' });
  await pollUntil(() => app.provider.requests.some(request => JSON.stringify(request.body.messages).includes('busy turn')), 5000, 'busy turn started');
  await app.feed({ id: 'queued-0001', kind: 'user', record: '', text: 'queued while busy', topic: 'Beta' });
  const queued = await app.until(ofType('state', record => record.queue.followUp.some(entry => entry.text === 'queued while busy' && entry.topic === B)), count);
  app.provider.release('busy');
  await settled(app, app.records().indexOf(queued), () => app.provider.requests.some(request => JSON.stringify(request.body.messages).includes('queued while busy')));
  await pollUntil(async () => (await filed('queued while busy')).length > 0, 5000, 'queued prompt filed');
  assert.deepEqual(await filed('queued while busy'), [B]);
  assert.deepEqual(await filed('busy turn'), [A]);
  const rows = await projection(app, B);
  assert.ok(users(rows.rows).some(row => row.text === 'queued while busy' && row.topic === B));
});

test('a pane prompt with images is filed once with its file, and a queued one comes back for the composer', async t => {
  const scratch = await mkdtemp('/tmp/koa-drop-'); t.after(() => rm(scratch, { recursive: true, force: true }));
  const drop = join(scratch, 'drop');
  const app = await realFixture(t, { panes: [selfPane()], env: { KO_FAKE_STREAM_DROP: drop }, settings: { koa: { topics: { model: 'off' } } }, replies: [{ gate: 'busy', text: '' }] });
  t.after(() => app.provider.release('busy'));
  const data = Buffer.from('\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x01\0\0\0\x01', 'latin1').toString('base64');
  const prompt = { kind: 'user', record: '', topic: 'Pictures', text: '', images: [{ name: 'shot.png', data }] };
  const acks = async (count: number) => pollUntil(async () => (await app.acks()).length === count, 5000, 'the ack');
  await app.feed({ id: 'image-prompt-1', ...prompt });
  await acks(1);
  await pollUntil(() => app.provider.requests.length === 1);
  assert.ok(JSON.stringify(app.provider.requests[0].body.messages).includes(`data:image/png;base64,${data}`));
  const state = await app.until(ofType('state', record => 'topics' in record && record.topics.some(topic => topic.name === 'Pictures')));
  assert.ok('topics' in state);
  const topic = state.topics.find(topic => topic.name === 'Pictures'); assert.ok(topic);
  const rows = await app.untilRows(model => { const found = users(visible(model, topic.id)); return found.length ? found : undefined; });
  const [row] = rows; assert.ok(row?.kind === 'user');
  const [file] = row.attachments ?? []; assert.ok(file);
  assert.deepEqual([row.attachments?.length, file.kind, file.name, row.images?.length], [1, 'image', 'shot.png', 1]);
  assert.equal((await stat(file.path)).mode & 0o777, 0o600);
  // A new stream gets an unanswered message again: forget the ack and drop the stream.
  await writeFile(join(app.dir, 'acks.jsonl'), '');
  await writeFile(drop, '');
  await acks(1);
  await app.feed({ id: 'image-prompt-2', ...prompt });
  await acks(2);
  const queued = await app.until(ofType('state', record => record.queue.followUp.length === 1));
  assert.ok('queue' in queued);
  assert.equal((await readdir(dirname(dirname(file.path)))).length, 2, 'the repeat left no file');
  assert.equal(users(visible(app.readRows(), topic.id)).length, 1);
  const taken = await app.call('queueClear', { topic: topic.id });
  assert.equal(taken.status, 200);
  const returned: { followUp: { attachments: { id: string; name: string }[] }[] } = await taken.json();
  const [back] = returned.followUp[0]?.attachments ?? []; assert.equal(back?.name, 'shot.png');
  assert.equal((await app.call('detach', { id: back.id })).status, 200, 'it waits in the composer again');
});
