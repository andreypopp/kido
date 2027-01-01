import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { userInfo } from 'node:os';
import { buildId } from './koa-build-fixture.ts';
import { ofType, pollUntil, selfPane } from './koa-agent-fixture.ts';
import { postTool, realFixture, savedEntries } from './koa-program-fixture.ts';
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
const post = async (app: App, person: object, path: string, body: object) => {
  const response = await fetch(app.base + path, { method: 'POST', body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', 'X-App-Build': buildId(), 'Ko-Person': Buffer.from(JSON.stringify(person)).toString('latin1') } });
  assert.equal(response.status, 200);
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
