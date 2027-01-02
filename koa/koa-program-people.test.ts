import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { userInfo } from 'node:os';
import { buildId } from './koa-build-fixture.ts';
import { gatedCommand, ofType, pollUntil, selfPane } from './koa-agent-fixture.ts';
import { feedUrl, postTool, realFixture, savedEntries, upload } from './koa-program-fixture.ts';
import { existsSync } from 'node:fs';
import type { Attachment, Drafts, State } from './koa-records.ts';
import { contentText } from './text.ts';
import { A, settled, state, type App } from './testdata/topic-program.ts';

const olga = { login: 'olga', name: 'Olga Öst', owner: true }, ana = { login: 'ana', name: 'Ana Lind', owner: false };
const RULE = /Several people can write to you/;

const main = (app: Pick<App, 'provider'>) => app.provider.requests.filter(({ body }) => body.model === 'fake-model');
const lines = (app: Pick<App, 'provider'>) => (main(app).at(-1)?.body.messages ?? [])
  .filter(({ role }) => role === 'user').map(({ content }) => typeof content === 'string' ? content : Array.isArray(content) ? contentText(content, '') : '')
  .filter(text => /^\[(topic|unfiled input) /.test(text));
const prompted = (app: Pick<App, 'provider'>) => JSON.stringify(main(app).at(-1)?.body.messages.filter(({ role }) => role === 'system' || role === 'developer'));

// A page pane hands the request of the page to koa with the header of ko.
const post = async (app: Pick<App, 'base'>, person: object, path: string, body: object) => {
  const response = await fetch(app.base + path, { method: 'POST', body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', 'X-App-Build': buildId(), 'Ko-Person': Buffer.from(JSON.stringify(person)).toString('latin1') } });
  assert.equal(response.status, 200, response.ok ? undefined : `${path} ${await response.clone().text()}`);
  return response.text();
};
const write = async (app: App, person: object, text: string, topic = A) => {
  const cursor = app.count();
  await post(app, person, '@rpc/koa-api/prompt', [{ sessionId: state(app).sessionId, topic, text, mode: 'prompt', attachments: [] }]);
  await settled(app, cursor, () => true);
};
const fileOf = (app: App) => { const file = state(app).sessionFile; assert.ok(file); return file; };
const inputs = async (app: App) => (await savedEntries(fileOf(app))).flatMap(entry => entry.type === 'message' && entry.message.role === 'user' ? [entry] : []);

test('two people write: the request, the state and the store have their names, and an owner alone changes nothing', async t => {
  const input_refs: number[] = [];
  const app = await realFixture(t, { page: true, panes: [selfPane()], replies: [
    { gate: 'first', text: 'one' }, { when: 'post it', tools: [postTool('New topic, from Ana Lind (ana)', 'an answer')] },
    { gate: 'placed', when: 'from the inbox', tools: [{ name: 'post_message', args: { topic: A, message: 'read', input_refs } }] },
    ...Array.from({ length: 20 }, () => ({ text: 'ok' })),
  ] });
  const cursor = app.count();
  await post(app, olga, '@rpc/koa-api/prompt', [{ sessionId: state(app).sessionId, topic: A, text: 'running', mode: 'prompt', attachments: [] }]);
  await app.until(ofType('state', record => !!record.turn), cursor);
  await post(app, ana, '@rpc/koa-api/prompt', [{ sessionId: state(app).sessionId, topic: A, text: 'dropped', mode: 'prompt', attachments: [] }]);
  await app.until(ofType('state', record => record.queue.followUp.length + record.queue.steering.length === 1 && record.people?.length === 2), cursor);
  const prompt = [...state(app).queue.steering, ...state(app).queue.followUp][0];
  assert.ok(prompt);
  const removing = app.count();
  await post(app, ana, '@rpc/koa-api/queueRemove', [{ sessionId: state(app).sessionId, topic: A, id: prompt.id }]);
  await app.until(ofType('state', record => !record.people), removing);
  app.provider.release('first');
  await settled(app, cursor, () => true);

  await write(app, olga, 'alone');
  assert.equal(state(app).people, undefined);
  assert.deepEqual(lines(app), [`[topic ${A}: New topic]`, `[topic ${A}: New topic]`]);
  assert.doesNotMatch(prompted(app), RULE);
  const before = await inputs(app);
  assert.deepEqual(before.map(entry => entry.input?.person), [undefined, undefined]);

  await write(app, ana, 'from ana');
  assert.equal(lines(app).at(-1), `[topic ${A}: New topic, from Ana Lind (ana)]`);
  assert.match(prompted(app), RULE);
  assert.deepEqual(state(app).people, [{ login: userInfo().username, owner: true }, ana]);
  await write(app, olga, 'and me');
  assert.equal(lines(app).at(-1), `[topic ${A}: New topic, from Olga Öst (olga)]`);
  const after = await inputs(app);
  assert.deepEqual(after.slice(0, 2), before);
  assert.deepEqual(after.slice(2).map(entry => entry.input?.person), [ana, olga]);

  await write(app, ana, 'post it');
  const root = state(app);
  assert.deepEqual('topics' in root && root.topics.map(topic => topic.id), [A]);

  const spoken = app.count();
  await post(app, ana, '@rpc/@voice/request', { location: `/?topic=${A}`, text: 'aloud' });
  await settled(app, spoken, () => true);
  assert.equal(lines(app).at(-1), `[topic ${A}: New topic, from Ana Lind (ana) (spoken)]`);

  const unfiled = main(app).length;
  await app.feed({ id: 'inbox-of-ana', kind: 'user', text: 'from the inbox', record: '', from: { type: 'user', person: ana } });
  await pollUntil(() => main(app).length > unfiled);
  const id = /^\[unfiled input (\d+), from Ana Lind \(ana\)\]$/.exec(lines(app).at(-1) ?? '')?.[1];
  assert.ok(id);
  input_refs.push(Number(id));
  const filing = app.count();
  app.provider.release('placed');
  await app.until(ofType('state', record => !record.turn), filing);
  await pollUntil(async () => (await savedEntries(fileOf(app))).some(entry => entry.type === 'custom' && JSON.stringify(entry.data).includes(`"line":"[topic ${A}: New topic, from Ana Lind (ana)]"`)));

  const sessionFile = fileOf(app);
  await app.call('quit'); await app.close;
  for (const [flag, text] of [['--session', 'reopened'], ['--fork', 'forked']] as const) {
    await rm(join(app.dir, 'ko-log'), { force: true });
    const next = await app.again([flag, sessionFile]);
    await next.until(ofType('state', record => record.life.type === 'ready'));
    await write({ ...app, ...next }, olga, text);
    assert.ok(lines(app).includes(`[topic ${A}: New topic, from Ana Lind (ana)]`));
    assert.equal(lines(app).at(-1), `[topic ${A}: New topic, from Olga Öst (olga)]`);
    assert.match(prompted(app), RULE);
    await next.call('quit'); await next.close;
  }
  assert.deepEqual(app.provider.violations, []);
});

const ben = { login: '__proto__', name: 'Ben Berg', owner: false };
const record = async (app: Pick<Awaited<ReturnType<typeof realFixture>>, 'statusRevisions'>, id: string) => {
  const last = (await app.statusRevisions()).at(-1);
  return { label: last?.status.records.find(row => row.id === id)?.label, labels: last?.labels?.[id] };
};

test('each reader has their own unread counts and drafts, and an owner alone has none of the others', async t => {
  const app = await realFixture(t, { page: true, panes: [selfPane()], replies: [
    { when: 'one', tools: [postTool(A, 'first answer')] }, { text: 'ok' },
    { when: 'two', tools: [postTool(A, 'second answer')] }, { text: 'ok' }, ...Array.from({ length: 6 }, () => ({ text: 'ok' })),
  ] });
  const sessionId = state(app).sessionId, topic = `topic/${A}`;
  const drafts = async (on: Pick<App, 'base'>, person: object): Promise<Drafts> => JSON.parse(await post(on, person, '@rpc/koa-api/drafts', [{ sessionId }])).drafts;
  const draft = (text: string, attachments: string[] = []) => ({ draft: { text, selection: { anchor: 0, head: 0 }, attachments } });
  const save = (person: object, key: string, value: ReturnType<typeof draft>, revision: number) => post(app, person, '@rpc/koa-api/draftsSave', [{ sessionId, page: 'page', revision, drafts: { [key]: value } }]);

  await write(app, olga, 'one');
  await pollUntil(async () => (await record(app, topic)).label === '1');
  assert.equal((await app.statusRevisions()).some(revision => revision.labels), false);

  const feed = new AbortController();
  t.after(() => feed.abort());
  await fetch(feedUrl(app.base), { signal: feed.signal, headers: { 'Ko-Person': Buffer.from(JSON.stringify(ben)).toString('latin1') } });
  await pollUntil(async () => (await record(app, topic)).labels !== undefined);
  assert.deepEqual([Object.entries((await record(app, topic)).labels ?? {}), (await record(app, topic)).label], [[['__proto__', null]], '1']);
  await write(app, ana, 'two');
  await pollUntil(async () => {
    const { label, labels } = await record(app, topic);
    return label === '2' && labels?.ana === '1' && labels[ben.login] === '1';
  });
  assert.deepEqual(Object.entries((await record(app, topic)).labels ?? {}).sort(), [['__proto__', '1'], ['ana', '1']]);
  await post(app, ana, '@rpc/koa-api/seen', [{ sessionId, topics: [{ topic: A, at: Date.now() }] }]);
  await pollUntil(async () => (await record(app, topic)).labels?.ana === null && (await record(app, '')).labels?.ana === null);
  assert.deepEqual([(await record(app, topic)).label, Object.entries((await record(app, topic)).labels ?? {}).find(([login]) => login === ben.login)?.[1], (await record(app, '')).labels?.ana], ['2', '1', null]);

  const inbox = async (person: object) => {
    const response = await fetch(app.base + '@rpc/@voice/context?' + new URLSearchParams({ location: '/' }), { signal: feed.signal, headers: { 'Ko-Person': Buffer.from(JSON.stringify(person)).toString('latin1') } });
    assert.ok(response.body);
    let text = '';
    for await (const chunk of response.body) { text += Buffer.from(chunk).toString(); if (text.includes('\n\n')) break; }
    return /\d+ unread/.exec(text)?.[0];
  };
  assert.deepEqual([await inbox(olga), await inbox(ana), await inbox(ben)], ['2 unread', undefined, '1 unread']);

  const file: Attachment = await (await upload(app.base, new File(['bens'], 'bens.txt'))).json();
  await save(olga, A, draft('mine'), 1);
  await save(ben, A, draft('bens', [file.id]), 2);
  await save(ana, A, draft('anas'), 3);
  const sessionFile = fileOf(app);
  await app.call('quit'); await app.close;
  await rm(join(app.dir, 'ko-log'), { force: true });
  const next = await app.again(['--session', sessionFile]);
  await next.until(ofType('state', value => value.life.type === 'ready'));
  assert.equal((await drafts(next, olga))[A].text, 'mine');
  assert.ok(existsSync(file.path));
  assert.deepEqual([(await drafts(next, ben))[A].text, (await drafts(next, ana))[A].text], ['bens', 'anas']);
  await post(next, ana, '@rpc/koa-api/prompt', [{ sessionId, topic: A, text: 'anas', mode: 'prompt', attachments: [], draft: { key: A, page: 'page', revision: 3 } }]);
  assert.deepEqual([await drafts(next, ana), (await drafts(next, ben))[A].text, (await drafts(next, olga))[A].text], [{}, 'bens', 'mine']);
});

test('the lines that say who stopped, answered or removed name nobody while the owner is alone', async t => {
  const job = (name: string) => ({ name: 'async_bash', args: { topic: A, name, command: gatedCommand(`release-${name}`) } });
  const kid = (name: string) => ({ name: 'spawn_agent', args: { topic: A, name, task: `wait ${name}`, model: 'fake/fake-model' } });
  const app = await realFixture(t, { page: true, panes: [selfPane()], replies: [
    { when: 'start', tools: [job('j1'), job('j2'), kid('k1'), kid('k2')] },
    { when: 'wait k1', gate: 'k1', text: 'done' }, { when: 'wait k2', gate: 'k2', text: 'done' },
    { when: 'hold one', gate: 'one', text: 'one' }, { when: 'hold two', gate: 'two', text: 'two' },
    ...Array.from({ length: 30 }, () => ({ text: 'ok' })),
  ] });
  const sessionId = state(app).sessionId;
  const call = (person: object, name: string, body: object) => post(app, person, `@rpc/koa-api/${name}`, [{ sessionId, ...body }]);
  const send = (person: object, text: string) => call(person, 'prompt', { topic: A, text, mode: 'prompt', attachments: [] });
  const lines = () => app.records().flatMap(record => record.type === 'notices' ? record.notices.map(notice => notice.text.text) : []);
  await write(app, olga, 'start');
  await app.until(ofType('state', record => record.jobs.length === 2 && 'children' in record && ['k1', 'k2'].every(name => record.children?.some(child => child.name === name))));
  const jobs = [...state(app).jobs];
  const childOf = (name: string) => { const root = state(app); const found = 'children' in root ? root.children?.find(child => child.name === name) : undefined; assert.ok(found?.id); return found; };

  const act = async (person: object, turn: 'one' | 'two', jobId: string, name: string) => {
    let cursor = app.count();
    await send(person, `hold ${turn}`);
    await app.until(ofType('state', record => !!record.turn), cursor);
    await send(olga, `queued ${turn}`);
    const waiting = (queue: State['queue']) => [...queue.steering, ...queue.followUp].find(prompt => prompt.text === `queued ${turn}`);
    const held = await app.until(ofType('state', record => !!waiting(record.queue)), cursor);
    assert.ok(held.type === 'state');
    const queued = waiting(held.queue);
    assert.ok(queued);
    await call(person, 'queueRemove', { topic: A, id: queued.id });
    cursor = app.count();
    await call(person, 'abort', { target: 'turn' });
    await app.until(ofType('state', record => !record.turn), cursor);
    await call(person, 'jobStop', { view: jobId, id: jobId });
    const child = childOf(name);
    await pollUntil(async () => (await app.statusRevisions()).at(-1)?.status.records.some(row => row.id === child.id && row.closeable) === true);
    await call(person, 'childClose', { record: child.id, child: child.view });
    await pollUntil(() => !state(app).agents.some(agent => agent.name === name), 10000);
    cursor = app.count();
    await send(person, '/trust');
    const opened = await app.until(ofType('state', value => value.dialogs.length > 0), cursor);
    assert.ok(opened.type === 'state');
    const dialog = opened.dialogs[0];
    assert.ok(dialog?.method === 'select');
    cursor = app.count();
    await call(person, 'dialog', { id: dialog.id, type: 'value', value: dialog.options.at(-1) });
    await app.until(ofType('state', value => !value.dialogs.length), cursor);
    return dialog.title;
  };

  await act(olga, 'one', jobs[0] ?? '', 'k1');
  assert.deepEqual(lines().filter(line => line.startsWith('Olga')), []);
  const title = await act(ana, 'two', jobs[1] ?? '', 'k2');
  await pollUntil(() => lines().some(line => line.startsWith('Ana stopped @')));
  assert.deepEqual([...new Set(lines().filter(line => /^(Ana|Olga) /.test(line)))].sort(), [
    'Ana removed a waiting message of Olga: queued two', 'Ana stopped the turn', 'Ana stopped the job "j2"', 'Ana stopped @k2', `Ana answered "${title}"`,
  ].sort());
});
