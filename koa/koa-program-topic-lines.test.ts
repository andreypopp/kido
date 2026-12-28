import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { SessionManager } from '@earendil-works/pi-coding-agent';
import { ofType, pollUntil, selfPane } from './koa-agent-fixture.ts';
import { posted, postTool, realFixture, savedSession } from './koa-program-fixture.ts';
import type { RowsPage } from './koa-records.ts';
import { MESSAGE, TOPIC } from './koa-topics.ts';
import { contentText } from './text.ts';
import { A, B, finished, send, state, waitForTurns, type App } from './testdata/topic-program.ts';

const C = 'cccccccc';
const models = [{ provider: 'fake', id: 'fake-model' }, { provider: 'fake', id: 'small' }];
const main = (app: Pick<App, 'provider'>) => app.provider.requests.filter(({ body }) => body.model === 'fake-model');
const texts = (app: Pick<App, 'provider'>, index = -1) => (main(app).at(index)?.body.messages ?? []).filter(({ role }) => role === 'user').map(({ content }) => typeof content === 'string' ? content : Array.isArray(content) ? contentText(content, '') : '');
// The line that the model sees before the message.
const lineOf = (app: Pick<App, 'provider'>, text: string, index = -1) => { const all = texts(app, index); return all[all.indexOf(text) - 1]; };
function eachIsPrefix(app: Pick<App, 'provider'>) {
  const bodies = main(app).map(({ body: { messages, tools } }) => ({ tools: JSON.stringify(tools), messages: messages.map(message => JSON.stringify(message)) }));
  for (const [index, { messages, tools }] of bodies.slice(0, -1).entries()) {
    assert.deepEqual(bodies[index + 1].messages.slice(0, messages.length), messages, `request ${index + 1} is no prefix of the next one`);
    assert.equal(bodies[index + 1].tools, tools);
  }
}
const named = (app: Pick<App, 'until'>, topic: string, name: string) => app.until(ofType('state', record => 'topics' in record && record.topics.some(row => row.id === topic && row.name === name)));

test('a name, a rename, an archive, a restore, a merge, a reload, a restart and a fork change no request that was sent', async t => {
  const app = await realFixture(t, { models, settings: { koa: { topics: { model: 'fake/small' } } }, replies: [
    { model: 'small', when: 'one', text: 'Early' }, { model: 'small', when: 'two', gate: 'late', text: 'Late' }, { model: 'small', when: 'three', text: 'Third' },
    ...posted(A, 'to one'), ...posted(B, 'to two'), ...posted(C, 'to three'), ...Array.from({ length: 8 }, (_, index) => posted(A, `answer ${index}`)).flat(),
  ] });
  const change = async (name: string, body: object) => { assert.equal((await app.call(name, body)).status, 200); };
  await finished(app, 'one', A); await named(app, A, 'Early');
  await finished(app, 'two', B);
  await finished(app, 'three', C); await named(app, C, 'Third');
  app.provider.release('late'); await named(app, B, 'Late');
  await finished(app, 'after the late name', B);
  await change('topicsName', { topic: A, name: 'Renamed' }); await finished(app, 'after the rename', A);
  await change('topicsArchive', { topic: B, archived: true }); await finished(app, 'after the archive', A);
  await finished(app, 'restores', B);
  await change('topicsMerge', { from: B, into: C }); await finished(app, 'after the merge', B);

  const { sessionFile } = state(app); assert.ok(sessionFile);
  assert.equal((await send(app, '/reload')).status, 200);
  const next = await app.next();
  await next.until(ofType('state', record => record.life.type === 'ready'));
  const ask = async (host: Pick<App, 'count' | 'call' | 'until' | 'records'>, text: string) => {
    const cursor = host.count();
    assert.equal((await host.call('prompt', { topic: A, text, mode: 'prompt', attachments: [] })).status, 200);
    const started = await host.until(ofType('state', record => !!record.turn), cursor);
    await host.until(ofType('state', record => !record.turn), host.records().indexOf(started) + 1);
  };
  await ask(next, 'after the reload');
  await next.call('quit'); await app.close;
  const again = await app.again(['--session', sessionFile]);
  await again.until(ofType('state', record => record.life.type === 'ready'));
  await ask(again, 'after the restart');
  await again.call('quit'); await again.close;
  const fork = await app.again(['--fork', sessionFile]);
  await fork.until(ofType('state', record => record.life.type === 'ready'));
  await ask(fork, 'after the fork');

  assert.deepEqual(app.provider.violations, []);
  eachIsPrefix(app);
  assert.deepEqual(['one', 'two', 'three', 'after the late name', 'after the rename', 'restores', 'after the merge', 'after the fork'].map(text => lineOf(app, text)),
    [`[topic ${A}: New topic]`, `[topic ${B}: New topic]`, `[topic ${C}: New topic]`, `[topic ${B}: Late]`, `[topic ${A}: Renamed]`, `[topic ${B}: Late]`, `[topic ${C}: Third]`, `[topic ${A}: Renamed]`]);
  assert.equal(texts(app).filter(text => /^\[topic \S+: .*\] The user /.test(text)).length, 3, 'only the rename, the archive and the merge of the user have a notice');
});

test('an import gives each message the line of its topic at that time, and a rename after it changes no line', async t => {
  const write = (manager: SessionManager) => {
    const topic = (id: string, change: object) => manager.appendCustomEntry(TOPIC, { topic: id, change });
    const user = (content: string, at: number, id?: string) => { if (id) manager.appendCustomEntry(MESSAGE, { type: 'user', topic: id, at, index: 0 }); manager.appendMessage({ role: 'user', content, timestamp: at }); };
    for (const id of [A, B, C]) topic(id, { type: 'made' });
    topic(A, { type: 'name', name: 'Old alpha', by: 'model' });
    user('of alpha', 1, A); user('of beta', 2, B); user('of the merged one', 3, C); user('of nothing', 4);
    manager.appendCustomMessageEntry('ko-notice', 'job of beta', true, { from: 'job', topic: B });
    topic(A, { type: 'name', name: 'Alpha', by: 'user' }); topic(B, { type: 'name', name: 'Beta', by: 'model' });
    topic(C, { type: 'merge', into: B }); topic(B, { type: 'archive', archived: true });
  };
  const app = await realFixture(t, { replies: [...posted(A, 'one'), ...posted(A, 'two')], setup: async ({ cwd, sessions }) => ['--session', await savedSession(cwd, sessions, write)] });
  await finished(app, 'first');
  const lines = () => ['of alpha', 'of beta', 'of the merged one', 'of nothing', 'job of beta'].map(text => lineOf(app, text));
  const imported = [`[topic ${A}: Alpha]`, `[topic ${B}: Beta]`, `[topic ${B}: Beta]`, 'of the merged one', `[topic ${B}: Beta]`];
  assert.deepEqual(lines(), imported);
  assert.equal((await app.call('topicsName', { topic: B, name: 'Changed' })).status, 200);
  await finished(app, 'second');
  assert.deepEqual(lines(), imported);
  eachIsPrefix(app);
});

test('a message that gets its topic after its request gets its line once, with the name of that time, also after a move', async t => {
  const input_refs: number[] = [];
  const app = await realFixture(t, { panes: [selfPane()], models, settings: { koa: { topics: { model: 'fake/small' } } }, replies: [
    { model: 'small', when: 'one', text: 'First' },
    ...posted(A, 'one'), { gate: 'placed', tools: [{ name: 'post_message', args: { topic: 'Build fixes', message: 'Read', input_refs } }] }, { text: '' }, ...posted(A, 'two'), ...posted(A, 'three'),
  ] });
  await finished(app, 'one', A); await named(app, A, 'First');
  const cursor = app.count();
  await app.feed({ id: 'unplaced', kind: 'user', text: 'unplaced', record: '' });
  await pollUntil(() => main(app).length === 3);
  const ref = /^\[unfiled input (\d+)\]$/.exec(lineOf(app, 'unplaced') ?? ''); assert.ok(ref);
  input_refs.push(Number(ref[1]));
  app.provider.release('placed');
  await waitForTurns(app, cursor, false);
  const placed = await app.until(ofType('state', record => 'topics' in record && record.topics.some(row => row.name === 'Build fixes')));
  assert.ok('topics' in placed);
  const topic = placed.topics.find(row => row.name === 'Build fixes')?.id; assert.ok(topic);
  await finished(app, 'two', A);
  assert.equal(lineOf(app, 'unplaced'), `[topic ${topic}: Build fixes]`);
  assert.equal((await app.call('topicsName', { topic, name: 'Other' })).status, 200);
  const rows = async (scope: string): Promise<RowsPage> => (await app.call('rows', { type: 'page', scope: { type: 'topic', topic: scope }, before: Number.MAX_SAFE_INTEGER })).json();
  const page = await rows(topic), row = page.change.rows.find(row => row.kind === 'user' && row.text === 'unplaced'); assert.ok(row?.kind === 'user');
  assert.equal((await app.call('topicsTurn', { epoch: page.epoch, seq: row.item, topic: A })).status, 200);
  assert.ok((await rows(A)).change.rows.some(row => row.kind === 'user' && row.text === 'unplaced'));
  const moved = `[topic ${A}: First] The user moved the message "unplaced" from topic "Other" (${topic}) into this topic; answer it here.`;
  await finished(app, 'three', A);
  assert.equal(lineOf(app, 'unplaced'), `[topic ${topic}: Build fixes]`);
  assert.equal(texts(app).filter(text => text === moved).length, 1);
  await pollUntil(() => main(app).length === 8);
  const after = app.provider.requests.filter(({ body }) => body.model === 'fake-model').slice(3);
  eachIsPrefix({ provider: { ...app.provider, requests: after } });
});

test('a prompt that is taken back and sent again gets a new line', async t => {
  const app = await realFixture(t, { replies: [{ when: 'first', gate: 'first', text: '' }, ...posted(B, 'answer')] });
  await send(app, 'first', A);
  await pollUntil(() => main(app).length === 1);
  await send(app, 'second', B);
  const held = await app.until(ofType('state', record => record.queue.steering.length === 1)), [{ id }] = held.queue.steering;
  await app.call('topicsName', { topic: B, name: 'Beta' });
  await named(app, B, 'Beta');
  assert.equal((await app.call('queueRemove', { topic: B, id })).status, 200);
  await send(app, 'second', B);
  app.provider.release('first');
  await pollUntil(() => main(app).some((_, index) => texts(app, index).includes('second')));
  assert.equal(lineOf(app, 'second'), `[topic ${B}: Beta]`);
});

test('a move in a run tells the model the new topic before its next request, and a move of a post does not', async t => {
  const app = await realFixture(t, { replies: [
    ...posted(B, 'of beta'), { gate: 'work', tools: [{ name: 'list_topics', args: {} }] }, { tools: [postTool(B, 'moved answer')] }, { text: '' }, ...posted(A, 'last'),
  ] });
  await finished(app, 'beta', B);
  const question = 'the question ' + 'long '.repeat(30) + '\nsecond line', cursor = app.count();
  await send(app, question, A);
  await pollUntil(() => main(app).length === 3);
  const page = async (topic: string): Promise<RowsPage> => (await app.call('rows', { type: 'page', scope: { type: 'topic', topic }, before: Number.MAX_SAFE_INTEGER })).json();
  const { epoch, change: { rows } } = await page(A), row = rows.find(row => row.kind === 'user'); assert.ok(row?.kind === 'user');
  assert.equal((await app.call('topicsTurn', { epoch, seq: row.item, topic: B })).status, 200);
  const beta = await page(B);
  assert.deepEqual(beta.change.rows.filter(row => row.kind === 'user').map(row => row.kind === 'user' && row.text), ['beta', question]);
  assert.equal(beta.change.rows.filter(row => row.kind === 'notice').length, 0);
  app.provider.release('work');
  await waitForTurns(app, cursor, false);
  const sent = texts(app, 3), notice = sent.find(text => text.includes('The user moved the message'));
  assert.equal(lineOf(app, question, 3), `[topic ${A}: New topic]`);
  assert.match(notice ?? '', new RegExp(`^\\[topic ${B}: New topic\\] The user moved the message "the question (?:long )+lo" from topic "New topic" \\(${A}\\) into this topic; answer it here\\.$`));
  assert.ok((notice ?? '').length < 220);

  const requests = main(app).length, posts = await page(B), post = posts.change.rows.find(row => row.kind === 'text' && row.post); assert.ok(post?.kind === 'text');
  assert.equal((await app.call('topicsTurn', { epoch: posts.epoch, seq: post.item, topic: A })).status, 200);
  assert.equal(main(app).length, requests);
  await finished(app, 'the last', A);
  assert.equal(texts(app).filter(text => text.includes('The user moved the message')).length, 1);
  eachIsPrefix(app);
});
