import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { ofType, pollUntil } from './koa-agent-fixture.ts';
import { postTool, realFixture, savedEntries, upload } from './koa-program-fixture.ts';
import { newTopicId } from './records.ts';
import { contentText } from './text.ts';
import type { Attachment, DraftEdits, Drafts } from './koa-records.ts';

type App = Pick<Awaited<ReturnType<typeof realFixture>>, 'base' | 'call' | 'until' | 'close'>;
const at = { anchor: 0, head: 0 }, page = 'the page before', topic = newTopicId();
const ready = async (app: App) => {
  const state = await app.until(ofType('state', record => record.view.type === 'root' && record.life.type === 'ready'));
  assert.ok(state.sessionId && state.sessionFile);
  return { sessionId: state.sessionId, file: state.sessionFile };
};
const post = async (app: App, name: string, body: object) => {
  const reply = await app.call(name, body), answer = await reply.json();
  assert.equal(reply.status, 200, JSON.stringify(answer));
  return answer;
};
const read = async (app: App, at: object): Promise<{ drafts: Drafts; missing: string[] }> => post(app, 'drafts', at);
const save = async (app: App, at: object, revision: number, drafts: DraftEdits) => assert.deepEqual(await post(app, 'draftsSave', { ...at, page, revision, drafts }), { others: {} });
const attach = async (app: App, name: string): Promise<Attachment> => (await upload(app.base, new File([name], name))).json();
const controlD = async (app: App) => {
  assert.equal((await fetch(`${app.base}@rpc/@stop`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-App-Build': 'any' } })).status, 204);
  assert.equal((await app.close)[0], 0);
};

for (const end of ['Control-D', 'a kill'] as const) test(`after ${end} the drafts of the composer${end === 'a kill' ? ', an Inbox reply and a subagent' : ' and an Inbox reply'} come back with their files`, { timeout: 20000 }, async t => {
  const app = await realFixture(t, { replies: [
    { when: 'go', tools: [postTool('Work', 'Started'), { name: 'spawn_agent', args: { topic: 'Work', name: 'kid', task: 'wait here' } }] },
    { when: 'wait here', text: 'done' }, { text: '' }, { text: '' }, { text: '' }, { when: 'half a prompt', text: 'whole answer' }, { text: '' },
  ] });
  const { sessionId, file } = await ready(app);
  await post(app, 'prompt', { sessionId, text: 'go', mode: 'prompt', attachments: [], topic });
  const state = await app.until(ofType('state', record => record.view.type === 'root' && 'topics' in record && record.children?.length === 1 && !record.turn));
  const kid = 'topics' in state ? state.children?.[0]?.view : undefined, root = { sessionId }, inKid = { sessionId: kid, view: kid };
  assert.ok(kid);
  const [chosen, ofKid, unnamed] = [await attach(app, 'chosen.txt'), await attach(app, 'kid.txt'), await attach(app, 'unnamed.txt')];
  await save(app, root, 1, { new: { draft: { text: 'half a prompt', selection: { anchor: 4, head: 6 }, attachments: [chosen.id] } }, [topic]: { draft: { text: 'a reply', selection: at, attachments: [] } } });
  await save(app, inKid, 2, { agent: { draft: { text: 'to the kid', selection: at, attachments: [ofKid.id] } } });
  if (end === 'Control-D') { await controlD(app); assert.deepEqual((await readdir(`${file}.files`)).sort(), [chosen.id, ofKid.id].sort()); assert.equal(existsSync(unnamed.path), false); }
  else { app.signal('SIGKILL'); await app.close; }

  const next = await app.again(['--continue']);
  assert.deepEqual(await ready(next), { sessionId, file });
  assert.deepEqual(await read(next, root), { missing: [], drafts: {
    new: { text: 'half a prompt', selection: { anchor: 4, head: 6 }, attachments: [chosen], page, revision: 1 }, [topic]: { text: 'a reply', selection: at, attachments: [], page, revision: 1 },
  } });
  // Control-D ends the subagents, so only a killed koa opens this one again.
  if (end === 'a kill') assert.deepEqual((await read(next, inKid)).drafts, { agent: { text: 'to the kid', selection: at, attachments: [ofKid], page, revision: 2 } });
  await post(next, 'prompt', { ...root, text: 'half a prompt', mode: 'prompt', attachments: [chosen.id], topic, draft: { key: 'new', page, revision: 1 } });
  assert.deepEqual(Object.keys((await read(next, root)).drafts), [topic]);
  await pollUntil(() => JSON.stringify(app.provider.requests).includes(chosen.path), 5000, 'the prompt with its file');
});

for (const stored of [true, false]) test(`a prompt whose answer was lost runs once after Control-D and --continue, koa had it: ${stored}`, { timeout: 20000 }, async t => {
  const app = await realFixture(t, { replies: [{ when: 'only once', text: 'ran' }, ...Array.from({ length: 8 }, () => ({ text: '' }))] });
  const { sessionId, file } = await ready(app), sendId = randomUUID(), prompt = { sessionId, text: 'only once', mode: 'prompt', attachments: [], topic, sendId };
  await save(app, { sessionId }, 1, { new: { draft: { text: 'only once', selection: at, attachments: [] } } });
  if (stored) { await post(app, 'prompt', { ...prompt, draft: { key: 'new', page, revision: 1 } }); await app.until(ofType('state', record => record.view.type === 'root' && 'topics' in record && record.topics.length > 0 && !record.turn)); }
  await save(app, { sessionId }, 2, { new: { draft: { text: 'only once', selection: at, attachments: [], resend: { sendId, topic } }, base: { page, revision: 1 } } });
  await controlD(app);

  const next = await app.again(['--continue']);
  await ready(next);
  const { drafts } = await read(next, { sessionId });
  assert.deepEqual(drafts.new?.resend, stored ? undefined : { sendId, topic }, 'koa drops the draft of a prompt that it has');
  await post(next, 'prompt', { ...prompt, draft: { key: 'new', page, revision: 2 } });
  assert.deepEqual((await read(next, { sessionId })).drafts, {});
  await post(next, 'prompt', { ...prompt, text: 'the next one', sendId: randomUUID() });
  await pollUntil(() => JSON.stringify(app.provider.requests).includes('the next one'), 5000, 'the next prompt');
  const users = (await savedEntries(file)).flatMap(entry => entry.type === 'message' && entry.message.role === 'user' ? [contentText(entry.message.content)] : []);
  assert.deepEqual(users.filter(text => text.startsWith('only once')).length, 1);
});

test('a thousand saves of a draft do not grow the session file', { timeout: 20000 }, async t => {
  const app = await realFixture(t, { replies: [] }), { sessionId, file } = await ready(app);
  await save(app, { sessionId }, 1, { new: { draft: { text: 'x'.repeat(2000), selection: at, attachments: [] } } });
  for (let revision = 2; revision <= 1000; revision++) await save(app, { sessionId }, revision, { new: { draft: { text: 'x'.repeat(2000) + revision, selection: at, attachments: [] } } });
  await controlD(app);
  assert.ok((await stat(file)).size < 400_000, String((await stat(file)).size));
});

test('a draft never deletes the file of a prompt that koa has, and it finds an upload that no draft named', { timeout: 20000 }, async t => {
  const app = await realFixture(t, { replies: [{ when: 'with a file', text: 'ran' }, ...Array.from({ length: 8 }, () => ({ text: '' }))] });
  const { sessionId } = await ready(app), sendId = randomUUID(), root = { sessionId };
  const [sent, late] = [await attach(app, 'sent.txt'), await attach(app, 'late.txt')];
  await post(app, 'prompt', { ...root, text: 'with a file', mode: 'prompt', attachments: [sent.id], topic, sendId });
  await app.until(ofType('state', record => record.view.type === 'root' && 'topics' in record && record.topics.length > 0 && !record.turn));
  await save(app, root, 1, { new: { draft: { text: 'with a file', selection: at, attachments: [sent.id], resend: { sendId, topic } } }, [topic]: { draft: { text: 'with a file and more', selection: at, attachments: [sent.id] } } });
  app.signal('SIGKILL'); await app.close;

  const next = await app.again(['--continue']);
  await ready(next);
  assert.deepEqual(Object.entries((await read(next, root)).drafts).map(([key, { attachments }]) => [key, attachments]), [[topic, [sent]]]);
  await next.call('detach', { id: sent.id });
  await save(next, root, 2, { [topic]: { draft: null, base: { page, revision: 1 } }, new: { draft: { text: 'from the outbox', selection: at, attachments: [late.id, 'A'.repeat(22), '../' + late.id] } } });
  assert.deepEqual((await read(next, root)).drafts.new.attachments, [late]);
  await controlD(next);
  assert.deepEqual([existsSync(sent.path), existsSync(late.path)], [true, true]);
});
