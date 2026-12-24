import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { VoiceUpdate } from '../webview/app/app.ts';
import { sse } from '../webview/app/app-fixture.ts';
import { nativeSource, posted, postTool, realFixture, savedEntries, savedSession, writeSession, type After, type Real } from './koa-program-fixture.ts';
import { agentFixture, gatedCommand, hold, ofType, pollUntil, selfPane } from './koa-agent-fixture.ts';
import type { Agent, Tree } from './koa-agents.ts';
import { attachments } from './koa-attach.ts';
import type { Dialog, QueuedPrompt, RowsPage, WireRow } from './koa-records.ts';
import { liveRecords } from './koa-status.ts';
import { MESSAGE, TOPIC } from './koa-topics.ts';
import { open } from './koa-tree-fixture.ts';
import { createView, type AgentView } from './koa-view.ts';
import { changeSignal, createVoice } from './koa-voice.ts';
import { contentText } from './text.ts';
import { A, B, branch, reopen, send, state, type App } from './testdata/topic-program.ts';

type Ending = 'end' | 'lost' | { fail: string };

async function events<T>(response: Response) {
  assert.equal(response.status, 200, await (response.ok ? '' : response.text()));
  const values: T[] = [];
  let ending: Ending | undefined;
  void (async () => {
    for (const stream = sse(response); !ending;) {
      const frame = await stream.frame(), data = /^data: ?(.*)$/m.exec(frame)?.[1] ?? '';
      if (frame.startsWith('event: end')) ending = 'end';
      else if (frame.startsWith('event: fail')) ending = { fail: JSON.parse(data).message };
      else values.push(JSON.parse(data));
    }
  })().catch(() => { ending ??= 'lost'; });
  return {
    values,
    ending: () => ending,
    until: (what: string, test: (value: T) => boolean) => pollUntil(() => values.some(test), 5000, `${what} in ${JSON.stringify(values)}`),
    ended: async () => { await pollUntil(() => ending !== undefined, 5000, `the end after ${JSON.stringify(values)}`); return ending; },
  };
}
type Host = Pick<App, 'base' | 'call' | 'records'>;
function place(app: Host, change: Record<string, string> = {}) {
  return '/?' + new URLSearchParams({ session: state(app).sessionFile ?? '', topic: A, at: 'following', record: '', ...change });
}
async function ask(t: After, app: Host, text: string, location = place(app)) {
  const controller = new AbortController();
  t.after(() => controller.abort());
  const response = await fetch(app.base + '@rpc/@voice/request', { method: 'POST', signal: controller.signal,
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ location, text }) });
  return { ...await events<VoiceUpdate>(response), close: () => controller.abort() };
}
async function watch(t: After, app: Host, location = place(app)) {
  const controller = new AbortController();
  t.after(() => controller.abort());
  return events<string>(await fetch(app.base + '@rpc/@voice/context?' + new URLSearchParams({ location }), { signal: controller.signal }));
}
const says = (updates: readonly VoiceUpdate[]) => updates.flatMap(update => update.type === 'say' ? [update.text] : []);
const said = (text: string) => (update: VoiceUpdate) => update.type === 'say' && update.text === text;
const noted = (text: string) => (update: VoiceUpdate) => update.type === 'note' && update.text === text;
const queued = { type: 'note', text: 'Queued behind the running step.' } as const;
const voiced = (t: After, options: Real) => realFixture(t, { ...options, setup: options.setup ?? (async ({ cwd, sessions }) => ['--session', await savedSession(cwd, sessions, manager => {
  for (const [topic, name] of [[A, 'Alpha'], [B, 'Beta']] as const) {
    manager.appendCustomEntry(TOPIC, { topic, change: { type: 'made' } });
    manager.appendCustomEntry(TOPIC, { topic, change: { type: 'name', name, by: 'user' } });
    manager.appendCustomEntry(MESSAGE, { type: 'user', topic, at: 1, index: topic === A ? 0 : 1 });
    manager.appendMessage({ role: 'user', timestamp: 1, content: topic === A ? 'Old Alpha' : `<skill name="review" location="/s/SKILL.md">\nSkill body\n</skill>\n\nOld Beta\n/tmp/koa-1-x/attachments/${'a'.repeat(22)}/notes.txt` });
  }
  manager.appendMessage({ role: 'assistant', content: [{ type: 'text', text: 'old work' }], api: 'openai-completions', provider: 'fake', model: 'fake-model', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'stop', timestamp: 2 });
})]) });
async function userRow(app: Host, topic: string, text: string) {
  const response = await app.call('rows', { type: 'page', scope: { type: 'topic', topic }, before: Number.MAX_SAFE_INTEGER });
  const page: RowsPage = await response.json();
  const row = page.change.rows.find((row): row is Extract<WireRow, { kind: 'user' }> => row.kind === 'user' && row.text === text);
  return row && { epoch: page.epoch, ...row };
}

test('a spoken message goes to its topic as plain text, keeps its mark, and its posts are spoken', async t => {
  const app = await voiced(t, { settings: { defaultTools: ['+codemode'] }, replies: [
    { when: '/skill', tools: [postTool(A, 'Answer **one**.'), postTool('Beta', 'Elsewhere')] },
    { when: '/skill', tools: [{ name: 'codemode', args: { code: `await tools.post_message({ topic: '${A}', message: 'From code' })` } }] }, { when: '/skill', text: 'private' },
    { when: '!echo', text: 'forgot' }, { when: 'without post_message', tools: [postTool(A, 'Late answer')] }, { text: '' },
    { when: 'fails', status: 400 },
  ] });
  const first = await ask(t, app, '/skill one');
  assert.equal(await first.ended(), 'end');
  assert.deepEqual(first.values.map(update => 'id' in update ? { ...update, id: update.id?.endsWith(':note') ? ':note' : 'call' } : update), [
    { type: 'say', text: 'Answer one.', id: 'call' }, { type: 'note', text: 'The agent posted in the topic "Beta".', id: ':note' }, { type: 'say', text: 'From code', id: 'call' },
  ]);
  assert.ok(JSON.stringify(app.provider.requests[0].body.messages).includes(`[topic ${A}: Alpha (spoken)]`));
  assert.equal((await userRow(app, A, '/skill one'))?.spoken, true);
  assert.equal((await userRow(app, A, 'Old Alpha'))?.spoken, undefined);

  const second = await ask(t, app, '!echo hi');
  assert.equal(await second.ended(), 'end');
  assert.deepEqual(says(second.values), ['Late answer']);
  assert.equal(state(app).bash.length, 0);

  const failed = await ask(t, app, 'This fails');
  const ending = await failed.ended();
  assert.ok(typeof ending === 'object' && /scripted 400/.test(ending.fail), JSON.stringify(ending));

  const row = await userRow(app, A, '/skill one'); assert.ok(row);
  assert.equal((await app.call('topicsTurn', { epoch: row.epoch, seq: row.item, topic: B })).status, 200);
  assert.equal((await app.call('topicsMerge', { from: B, into: A })).status, 200);
  assert.equal((await userRow(app, A, '/skill one'))?.spoken, true);
  await reopen(app);
  assert.equal((await userRow(app, A, '/skill one'))?.spoken, true);
  assert.deepEqual(app.provider.violations, []);
});

test('an Inbox request makes a topic and names it; its listener follows a rename, an archive, a move and a merge', async t => {
  const app = await voiced(t, { replies: [
    { gate: 'first', tools: [postTool('Named', 'In the new topic')] }, { gate: 'second', tools: [postTool('Named', 'Left behind'), postTool('Alpha', 'After the move')] },
    { gate: 'third', tools: [postTool('Beta', 'After the merge')] }, { text: '' },
  ] });
  const inbox = await watch(t, app, place(app, { topic: 'all' }));
  await inbox.until('the Inbox', text => /^The Inbox of ".*"\. The agent is idle\.\nTopic "(Alpha|Beta)"/.test(text));
  const request = await ask(t, app, 'New work', place(app, { topic: 'all' }));
  await request.until('the location', update => update.type === 'location');
  const [location] = request.values; assert.equal(location.type, 'location');
  const query = new URL(location.location, 'http://koa').searchParams, topic = query.get('topic') ?? '';
  assert.match(topic, /^[0-9a-f]{8}$/);
  assert.deepEqual([query.get('session'), query.has('record'), query.has('at')], [state(app).sessionFile, false, false]);
  await pollUntil(() => app.provider.requests.length === 1, 5000, 'the first model request');
  assert.equal((await app.call('topicsName', { topic, name: 'Named' })).status, 200);
  assert.equal((await app.call('topicsArchive', { topic, archived: true })).status, 200);
  app.provider.release('first');
  await request.until('the first post', said('In the new topic'));
  await inbox.until('the unread count', text => text.includes('Topic "Named", 1 unread'));
  const row = await userRow(app, topic, 'New work'); assert.ok(row);
  assert.equal((await app.call('topicsTurn', { epoch: row.epoch, seq: row.item, topic: A })).status, 200);
  await pollUntil(() => app.provider.requests.length === 2, 5000, 'the second model request');
  app.provider.release('second');
  await request.until('the moved post', said('After the move'));
  await pollUntil(() => app.provider.requests.length === 3, 5000, 'the third model request');
  assert.equal((await app.call('topicsMerge', { from: A, into: B })).status, 200);
  app.provider.release('third');
  assert.equal(await request.ended(), 'end');
  assert.deepEqual(says(request.values), ['In the new topic', 'After the move', 'After the merge']);
  assert.ok(request.values.some(noted('The agent posted in the topic "Named".')));
});

test('requests during a turn wait, share its posts, and can be taken back; a stop and a closed connection end only the listening', async t => {
  const app = await voiced(t, { env: { KOA_VOICE_NOTE_MS: '50' }, replies: [
    { gate: 'one', tools: [postTool(A, 'Shared')] }, { gate: 'two', text: 'never' },
    { gate: 'closed', tools: [postTool(A, 'After the close')] }, { text: '' },
  ] });
  const context = await watch(t, app);
  const first = await ask(t, app, 'first');
  await pollUntil(() => app.provider.requests.length === 1, 5000, 'the first model request');
  await first.until('the progress', noted('The agent thinks.'));
  const [second, removed, cleared] = [await ask(t, app, 'second'), await ask(t, app, 'removed'), await ask(t, app, 'cleared', place(app, { topic: B }))];
  for (const stream of [second, removed, cleared]) await stream.until('the queue note', noted(queued.text));
  await context.until('the queue', text => /^Topic "Alpha"\. The agent works\. 2 prompts are queued\./.test(text));
  const prompt = state(app).queue.steering.find(row => row.text === 'removed');
  assert.equal(prompt?.spoken, true);
  assert.equal((await app.call('queueRemove', { id: prompt?.id, topic: A })).status, 200);
  assert.deepEqual([await removed.ended(), removed.values], ['end', [queued, { type: 'say', text: 'The message was taken back.' }]]);
  assert.equal((await app.call('queueClear', { topic: B })).status, 200);
  assert.deepEqual([await cleared.ended(), says(cleared.values)], ['end', ['The message was taken back.']]);
  assert.equal(second.ending(), undefined);
  assert.equal(state(app).queue.steering.find(row => row.text === 'second')?.spoken, true, 'a kept prompt keeps its mark');
  app.provider.release('one');
  await first.until('the shared post', said('Shared'));
  await pollUntil(() => app.provider.requests.length === 2, 5000, 'the second model request');
  assert.equal((await app.call('abort', { target: 'turn' })).status, 200);
  for (const stream of [first, second]) {
    assert.equal(await stream.ended(), 'end');
    assert.equal(says(stream.values).at(-1), 'The turn was stopped.');
  }
  app.provider.release('two');

  const closed = await ask(t, app, 'closed');
  await pollUntil(() => app.provider.requests.length === 3, 5000, 'the third model request');
  closed.close();
  await closed.ended();
  app.provider.release('closed');
  await context.until('the post of the closed request', text => text.endsWith('User: closed\nAgent: After the close') && text.includes('The agent is idle.'));
});

test('two requests of one topic get the same post ids', async t => {
  const app = await voiced(t, { replies: [{ gate: 'one', tools: [{ name: 'bash', args: { command: 'true' } }] }, { gate: 'two', tools: [postTool(A, 'Both'), postTool(A, '<div></div>')] }, { text: '' }] });
  const first = await ask(t, app, 'first');
  await pollUntil(() => app.provider.requests.length === 1, 5000, 'the model request');
  const second = await ask(t, app, 'second');
  app.provider.release('one'); app.provider.release('two');
  assert.deepEqual([await first.ended(), await second.ended()], ['end', 'end']);
  const post = first.values.find(said('Both'));
  assert.ok(post && 'id' in post && post.id);
  assert.deepEqual(second.values.slice(0, 2), [queued, post]);
  assert.deepEqual(says(second.values), ['Both', 'The agent posted a message. It is in the chat.']);
});

test('a request waits for the subagent and the job of its topic; their views have a context', async t => {
  const app = await voiced(t, { panes: [selfPane()], env: { KOA_VOICE_NOTE_MS: '50' }, replies: [
    { when: 'delegate', tools: [postTool(A, 'Started'), { name: 'spawn_agent', args: { topic: A, name: 'kid', task: 'kidwork\nsecret detail', fork: true, model: 'fake/fake-model' } }] },
    { when: 'delegate', text: '' }, { when: 'kidwork', gate: 'kid', text: 'Kid result' }, { when: 'Kid result', tools: [postTool(A, 'The kid is done')] }, { when: 'Kid result', text: '' },
    { when: 'kid question', text: 'Kid **reply**' }, { when: 'Kid **reply**', text: '' },
    { when: 'background', tools: [postTool(A, 'Job started'), { name: 'async_bash', args: { topic: A, name: 'builder', command: gatedCommand('job-gate') } }] },
    { when: 'background', text: '' }, { when: 'exit 0', tools: [postTool(A, 'The job is done')] }, { when: 'exit 0', text: '' },
  ] });
  const request = await ask(t, app, 'delegate');
  await request.until('the subagent note', noted('The agent waits for a subagent.'));
  assert.equal(request.ending(), undefined);
  const root = state(app); assert.ok('topics' in root);
  const kid = root.children?.find(child => child.kind === 'agent'); assert.ok(kid);
  const child = await watch(t, app, place(app, { record: kid.id }));
  await child.until('the subagent', text => text === 'Subagent "kid". It works.\nTask: kidwork');
  app.provider.release('kid');
  assert.equal(await request.ended(), 'end');
  assert.deepEqual(says(request.values), ['Started', 'The kid is done']);
  const topic = await watch(t, app);
  await topic.until('only the messages', text => text === 'Topic "Alpha". The agent is idle.\nUser: Old Alpha\nUser: delegate\nAgent: Started\nAgent: The kid is done');
  await child.until('its reply', text => text === 'Subagent "kid". It is idle.\nTask: kidwork\nLast reply: Kid result');
  assert.ok(!child.values.some(text => /delegate|old work/.test(text)), JSON.stringify(child.values));
  const direct = await ask(t, app, 'kid question', place(app, { record: kid.id }));
  assert.equal(await direct.ended(), 'end');
  assert.deepEqual(says(direct.values), ['Kid reply']);
  assert.ok(direct.values.every(update => update.type !== 'location'));
  await app.until(ofType('state', record => !record.turn));

  const job = await ask(t, app, 'background');
  await job.until('the job note', noted('The agent waits for a background job.'));
  const working = state(app); assert.ok('topics' in working);
  const record = working.children?.find(child => child.kind === 'job')?.id ?? '';
  const shown = await watch(t, app, place(app, { record }));
  await shown.until('the job', text => text === 'Background job "builder". It runs.');
  assert.deepEqual(await (await ask(t, app, 'to a job', place(app, { record }))).ended(), { fail: 'A job takes no request.' });
  await writeFile(join(app.cwd, 'job-gate'), '');
  assert.equal(await job.ended(), 'end');
  assert.deepEqual(says(job.values), ['Job started', 'The job is done']);
  await shown.until('its end', text => text === 'Background job "builder". It ended: exit 0.');
  assert.deepEqual(await (await ask(t, app, 'gone', place(app, { record }))).ended(), { fail: 'That view is gone' });
});

test('a topic context is short and has only messages; another session fails; a restart ends a stream with no end', async t => {
  const long = 'word '.repeat(200);
  const app = await voiced(t, { replies: [{ tools: [{ name: 'bash', args: { command: 'echo secret-command' } }] },
    { tools: [postTool(A, long), postTool(A, '```\ncode-secret\n```\n\nLast post')] }, { text: 'private output' }, { gate: 'never', text: '' }] });
  const context = await watch(t, app), other = await watch(t, app, place(app, { session: '/other.jsonl' }));
  assert.deepEqual(await other.ended(), { fail: 'The session changed' });
  assert.deepEqual(await (await ask(t, app, 'x', place(app, { session: '/other.jsonl' }))).ended(), { fail: 'The session changed' });
  assert.equal((await send(app, long)).status, 200);
  await app.until(ofType('state', record => !record.turn && app.provider.requests.length >= 3));
  await context.until('the last post', text => text.includes('Agent: (code) Last post'));
  assert.ok(context.values.every(text => Buffer.byteLength(text) <= 800 && !/secret|private/.test(text)), JSON.stringify(context.values));
  assert.match(context.values.find(text => text.includes('Last post')) ?? '', /\nAgent: (word )+\w*…\nAgent: \(code\) Last post/);
  assert.equal(new Set(context.values).size, context.values.length);
  assert.deepEqual((await branch(app)).filter(entry => entry.input?.spoken), []);
  const beta = await watch(t, app, place(app, { topic: B })), inbox = await watch(t, app, place(app, { topic: 'all' }));
  await beta.until('the typed text', text => text === 'Topic "Beta". The agent is idle.\nUser: /skill:review Old Beta');
  assert.equal((await send(app, '!echo secret-name', 'c0c0c0c0')).status, 200);
  await inbox.until('the topic of a command', text => text.includes('Topic "New topic"'));
  assert.ok(!inbox.values.some(text => text.includes('secret')), JSON.stringify(inbox.values));
  const open = await ask(t, app, 'open'), from = Date.now();
  await send(app, '/restart');
  assert.equal(await open.ended(), 'lost');
  assert.equal(await context.ended(), 'lost');
  await pollUntil(() => app.urls().length === 2, 5000, 'the restarted server');
  t.diagnostic(`restart with open streams: ${Date.now() - from} ms`);
});

test('each context fits in 800 bytes in every script', async t => {
  const topics = Array.from({ length: 10 }, (_, index) => `${index}`.repeat(8)), russian = 'слово '.repeat(80);
  const app = await voiced(t, { panes: [selfPane()], replies: [
    { when: 'delegate', tools: [postTool(topics[0], 'Начато'), { name: 'spawn_agent', args: { topic: topics[0], name: 'kid', task: `kidwork ${russian}`, model: 'fake/fake-model' } }] },
    { when: 'delegate', text: '' }, { when: 'kidwork', text: `Ответ ${russian}` }, { when: 'Ответ', text: '' }, { when: 'Ответ', text: '' },
  ], setup: async ({ cwd, sessions }) => ['--session', await savedSession(cwd, sessions, manager => {
    for (const [at, topic] of topics.entries()) {
      manager.appendCustomEntry(TOPIC, { topic, change: { type: 'made' } });
      manager.appendCustomEntry(TOPIC, { topic, change: { type: 'name', name: `${at} ${'имя '.repeat(14)}`.trim(), by: 'user' } });
      for (const [index, content] of (at === 1 ? ['漢'.repeat(400)] : [`Старое ${russian}`, `Среднее ${russian}`, `Другое ${russian}`, `Новое ${russian}`]).entries()) {
        manager.appendCustomEntry(MESSAGE, { type: 'user', topic, at: at + 1, index });
        manager.appendMessage({ role: 'user', timestamp: at + 1, content });
      }
    }
    manager.appendMessage({ role: 'assistant', content: [{ type: 'text', text: 'old work' }], api: 'openai-completions', provider: 'fake', model: 'fake-model', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'stop', timestamp: 20 });
  })] });
  const read = async (what: string, change: Record<string, string>, test: (text: string) => boolean) => {
    const stream = await watch(t, app, place(app, change));
    await stream.until(what, test);
    for (const text of stream.values) assert.ok(Buffer.byteLength(text) <= 800, `${what}: ${Buffer.byteLength(text)} bytes`);
    return stream.values.find(test) ?? '';
  };
  const topic = await read('the Cyrillic topic', { topic: topics[0] }, text => /\nUser: Новое (слово )+\S*…$/.test(text));
  assert.match(topic, /\nUser: Другое /);
  assert.ok(!topic.includes('Старое'));
  await read('the CJK message', { topic: topics[1] }, text => /\nUser: 漢{82}…$/.test(text));
  const inbox = await read('the Inbox', { topic: 'all' }, text => text.startsWith('The Inbox'));
  assert.ok(inbox.split('\n').length > 4 && inbox.split('\n').slice(1).every(row => /^Topic "\d (имя )+имя"$/.test(row)), inbox);
  await ask(t, app, 'delegate', place(app, { topic: topics[0] }));
  let record: string | undefined;
  await pollUntil(() => { const root = state(app); record = 'topics' in root ? root.children?.find(child => child.kind === 'agent')?.id : undefined; return !!record; }, 5000, 'the subagent');
  await read('the subagent', { record: record ?? '' }, text => /\nTask: kidwork (слово )+\S*…\nLast reply: Ответ (слово )+\S*…$/.test(text));
});

test('a request outlasts a turn that starts, and tells of a dialog and of a running tool', async t => {
  const app = await voiced(t, { env: { KOA_VOICE_NOTE_MS: '50' }, extensions: { 'start.ts': nativeSource(`{ hooks: [
    hook(ToolTask, { async beforeTool({ name }) { if (name === 'bash') await koa.ui.confirm('Secret title', 'Go on?'); } }),
    hook(GenerationTask, { async beforeRequest({ messages }) {
      if (!messages.some(({ role, content }) => role === 'user' && JSON.stringify(content).includes('"hold"'))) return;
      writeFileSync(join(koa.cwd, 'starting'), '');
      for (let i = 0; i < 1000 && !existsSync(join(koa.cwd, 'start-gate')); i++) await new Promise(resolve => setTimeout(resolve, 5));
    } }) ] }`, `import { ToolTask } from 'koa:extension'; import { existsSync, writeFileSync } from 'node:fs'; import { join } from 'node:path';`) }, replies: [
    { tools: [postTool(A, 'Job started'), { name: 'async_bash', args: { topic: A, name: 'builder', command: gatedCommand('job-gate') } }] }, { text: '' },
    { tools: [postTool(B, 'Held'), postTool(A, 'The job is done')] }, { text: '' }, { when: 'ask me', tools: [{ name: 'bash', args: { command: gatedCommand('bash-gate') } }] },
    { when: 'ask me', tools: [postTool(A, 'Asked')] }, { when: 'ask me', text: '' },
  ] });
  const job = await ask(t, app, 'background');
  await job.until('the job note', noted('The agent waits for a background job.'));
  const held = send(app, 'hold', B);
  await pollUntil(() => existsSync(join(app.cwd, 'starting')), 5000, 'the start of the turn');
  await writeFile(join(app.cwd, 'job-gate'), '');
  await pollUntil(() => { const now = state(app); return 'topics' in now && !now.children?.length; }, 5000, 'the end of the job');
  await writeFile(join(app.cwd, 'start-gate'), '');
  assert.equal((await held).status, 200);
  assert.equal(await job.ended(), 'end');
  assert.deepEqual(says(job.values), ['Job started', 'The job is done']);

  const asked = await ask(t, app, 'ask me');
  await asked.until('the dialog', said('The agent waits for your answer in the page.'));
  const [dialog] = (await app.until(ofType('state', record => record.dialogs.length > 0))).dialogs;
  assert.equal((await app.call('dialog', { id: dialog.id, type: 'confirmed', confirmed: true })).status, 200);
  await asked.until('the tool', noted('The agent runs bash.'));
  await writeFile(join(app.cwd, 'bash-gate'), '');
  assert.equal(await asked.ended(), 'end');
  assert.deepEqual(says(asked.values), ['The agent waits for your answer in the page.', 'Asked']);
  assert.ok(!/Secret|gate/.test(JSON.stringify(asked.values)));
});

test('a refused prompt fails with the first line of its error', async t => {
  const app = await voiced(t, { replies: [], models: [] });
  assert.deepEqual(await (await ask(t, app, 'hello')).ended(), { fail: 'Model fake/fake-model is not available' });
});

test('the mark stays over a /reload, a restart, a move, a new index and a fork', async t => {
  const app = await voiced(t, { replies: posted(A, 'Done') });
  assert.equal(await (await ask(t, app, '/login key')).ended(), 'end');
  const row = await userRow(app, A, '/login key'); assert.ok(row);
  assert.equal((await app.call('topicsTurn', { epoch: row.epoch, seq: row.item, topic: B })).status, 200);
  const { sessionFile } = state(app); assert.ok(sessionFile);
  const marked = async (host: Host & Pick<App, 'until'>, what: string) => {
    await host.until(ofType('state', record => record.life.type === 'ready'));
    assert.equal((await userRow(host, B, '/login key'))?.spoken, true, what);
    const file = state(host).sessionFile; assert.ok(file);
    const entries = (await savedEntries(file)).filter(entry => entry.type === 'message' && entry.message.role === 'user' && contentText(entry.message.content) === '/login key');
    assert.deepEqual(entries.map(({ input }) => input?.spoken), [true], what);
  };
  await marked(app, 'live');
  assert.equal((await send(app, '/reload')).status, 200);
  const next = await app.next();
  await marked(next, 'a /reload');
  await next.call('quit'); await app.close;
  const database = new DatabaseSync(sessionFile);
  database.exec('UPDATE koa_index SET version = 0'); database.close();
  const again = await app.again(['--session', sessionFile]);
  await marked(again, 'a restart with a new index');
  await again.call('quit'); await again.close;
  await marked(await app.again(['--fork', sessionFile]), 'a fork');
});

test('a request in a compaction gets its answer and ends after it, and one at a /reload runs once in the next koa', async t => {
  const app = await realFixture(t, { replies: [{ gate: 'summary', text: '## Goal\nsummary' }, { when: 'in the compaction', tools: [postTool(A, 'After it')] }, { when: 'in the compaction', text: '' },
    { when: 'at the reload', gate: 'step', tools: [{ name: 'bash', args: { command: 'true' } }] }, { tools: [postTool(A, 'In the next koa')] }, { text: '' }],
    setup: async ({ cwd, sessions }) => ['--session', await writeSession(cwd, sessions, 20, ' ' + 'lorem ipsum '.repeat(700))] });
  assert.equal((await send(app, '/compact')).status, 200);
  await pollUntil(() => app.provider.requests.length === 1, 5000, 'the compaction');
  const first = await ask(t, app, 'in the compaction');
  await first.until('the answer', said('After it'));
  app.provider.release('summary');
  assert.equal(await first.ended(), 'end');
  assert.deepEqual(says(first.values), ['After it']);

  const second = await ask(t, app, 'at the reload');
  await pollUntil(() => app.provider.requests.length === 4, 5000, 'the step');
  const waiting = await ask(t, app, 'and this one');
  await waiting.until('the queue note', noted(queued.text));
  assert.equal((await send(app, '/reload')).status, 200);
  app.provider.release('step');
  assert.deepEqual([await second.ended(), await waiting.ended()], ['lost', 'lost']);
  const next = await app.next();
  await pollUntil(() => app.provider.requests.length === 6, 5000, 'the work of the next koa');
  await next.until(ofType('state', record => record.life.type === 'ready' && !record.turn));
  const texts = JSON.stringify(app.provider.requests[5].body.messages);
  for (const text of ['at the reload', 'and this one']) assert.equal(texts.split(`"${text}"`).length, 2, text);
  assert.deepEqual(app.provider.violations, []);
});

for (const how of ['abort', 'error'] as const) test(`a request ends after a /reload when a subagent of its topic had an ${how}`, async t => {
  const app = await voiced(t, { panes: [selfPane()], replies: [
    { when: 'delegate', tools: [{ name: 'spawn_agent', args: { topic: A, name: 'kid', task: 'kidwork', model: 'fake/fake-model' } }, postTool(A, 'Started')] }, { when: 'delegate', text: '' },
    { when: 'kidwork', gate: 'kid', ...(how === 'error' ? { status: 400 } : { text: 'never' }) }, ...(how === 'error' ? [{ when: 'stopped on an error', text: '' }] : []),
    { when: 'after', tools: [postTool(A, 'After answer')] }, { when: 'after', text: '' },
  ] });
  await send(app, 'delegate');
  await pollUntil(() => app.provider.requests.length === 3, 5000, 'the subagent');
  const root = state(app); assert.ok('topics' in root);
  const kid = root.children?.find(child => child.kind === 'agent'); assert.ok(kid?.kind === 'agent');
  const view = await app.subscribe(kid.view), record = kid.id;
  await view.until(ofType('state'));
  if (how === 'abort') assert.equal((await view.call('abort', { target: 'turn' })).status, 200);
  else { app.provider.release('kid'); await pollUntil(() => app.provider.requests.length === 4, 5000, 'the notice'); }
  await view.until(ofType('state', state => !state.turn));
  await pollUntil(() => !state(app).turn, 5000, 'the end of the turn');
  assert.equal((await send(app, '/reload')).status, 200);
  const next = await app.next();
  await next.until(ofType('state', state => state.life.type === 'ready'));
  const shown = how === 'error' ? 'stopped on an error' : 'is idle';
  await (await watch(t, next, place(next, { record }))).until('its state', text => text === `Subagent "kid". It ${shown}.\nTask: kidwork`);
  const request = await ask(t, next, 'after');
  assert.equal(await request.ended(), 'end');
  assert.deepEqual(says(request.values), ['After answer']);
  assert.deepEqual(app.provider.violations, []);
});

test('a request to a subagent whose session fails ends with the reason, and its topic waits no more', async t => {
  const changes = changeSignal(), stop = new AbortController(), held = hold('late');
  t.after(() => stop.abort());
  const s = await agentFixture(t, { options: { changed: changes.fire, delivered: changes.fire } }), kid = await s.spawn('kid', 'the task', held.step);
  await held.entered;
  s.root.view.life = { type: 'ready' };
  const voice = createVoice({ root: s.root.view, tree: () => s.tree, changes, noteMs: 20, stopping: () => false, unavailable: () => '', skill: () => null, async send(agent, text, _topic, sendId) {
    await open(agent).submit({ type: 'user', id: sendId, sendId, mode: 'steer', text, images: [], spoken: true, literal: true });
    return 'started';
  } });
  const record = liveRecords(s.root).children[0]?.record.id ?? '', location = '/?' + new URLSearchParams({ record }), topic = s.root.extension?.childTopic(kid.id);
  assert.equal(s.root.extension?.owedWork(topic), 'subagent');
  const request = (async () => { for await (const _ of voice.request(location, 'hello', stop.signal)); })();
  const failed = assert.rejects(request, { message: 'disk full' });
  await pollUntil(() => open(kid).queued.length === 1, 5000, 'the prompt');
  open(kid).store.storage.commit = () => Promise.reject(Error('disk full'));
  held.open();
  await pollUntil(() => kid.view.life.type === 'failed', 5000, 'the failure');
  await failed;
  assert.equal(s.root.extension?.owedWork(topic), undefined);
  assert.match((await voice.context(location, stop.signal).next()).value ?? '', /^Subagent "kid"\. It stopped on an error\./);
});

async function stubbed(t: After) {
  const dir = await mkdtemp('/tmp/koa-voice-'), stop = new AbortController(), changes = changeSignal(), sent: string[] = [];
  const made = createView({ root: () => undefined, dir, metrics: false, attached: attachments(() => dir), name: 'test', cwd: dir, home: dir, compose: own => ({ ...own, ...made.topicsState(), jobs: [], agents: [], children: [], pathEditor: false, view: { id: 'root', path: [], type: 'root' } }),
    status() {}, title() {}, closed: () => false, abortCommand() {}, cancelEditor() {}, shutdown() {}, changed() {} });
  t.after(async () => { stop.abort(); made.close(); await rm(dir, { recursive: true, force: true }); });
  made.life = { type: 'ready' };
  const store: { submission?: { type: 'input'; status: string; entry?: number }; waiting: QueuedPrompt[] } = { waiting: [] };
  const view: AgentView = Object.create(made, { own: { value: () => ({ ...made.own(), queue: { steering: store.waiting, followUp: [] } }) } });
  const session = Object.assign(Object.create(null), { working: true, queued: store.waiting, store: { conversation: async () => undefined }, harness: { root: async () => ({ id: 1 }), commit: async () => store.submission } });
  const root: Agent = Object.assign(Object.create(null), { view, session, stopping: false }), tree: Tree = Object.assign(Object.create(null), { root });
  const voice = createVoice({ root: view, tree: () => tree, changes, noteMs: 15_000, stopping: () => false, unavailable: () => '', skill: () => null, async send(_agent, _text, _topic, id) { sent.push(id); return 'started'; } });
  return { voice, view, stop, store, session, changes, sent };
}

test('a message between the queue and its row is not taken back, and one that stays in the queue of a settled session ends the listening', async t => {
  const { voice, stop, store, session, changes, sent } = await stubbed(t), listen = () => voice.request(`/?topic=${A}`, 'hello', stop.signal).next();
  store.submission = { type: 'input', status: 'placed', entry: 5 };
  let answered = false;
  const moving = listen().finally(() => { answered = true; });
  await new Promise(resolve => setImmediate(resolve));
  changes.fire();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(answered, false);
  store.submission = { type: 'input', status: 'unanswered' };
  changes.fire();
  assert.deepEqual((await moving).value, { type: 'say', text: 'The message was taken back.' });

  const waiting = listen();
  store.waiting.push({ id: sent[1], text: 'hello', attachments: [] });
  session.working = false;
  changes.fire();
  assert.deepEqual((await waiting).value, { type: 'say', text: 'The message waits in the queue.' });
});

test('the voice says of each kind of dialog only that the agent waits', async t => {
  const secret = 'MARKER', choices = { options: [secret] }, page = { url: secret, message: secret };
  const kinds: { [K in Dialog['method']]: Omit<Extract<Dialog, { method: K }>, 'id' | 'title' | 'method'> } = {
    select: choices, search: choices, confirm: { message: secret }, close: { message: secret }, wait: { message: secret }, input: { placeholder: secret }, secret: { placeholder: secret },
    editor: { prefill: secret }, browser: { ...page, code: secret }, paste: { ...page, placeholder: secret },
  };
  const { voice, view, stop } = await stubbed(t);
  for (const [method, fields] of Object.entries(kinds)) {
    const dialog: Dialog = Object.assign(Object.create(null), { id: method, title: secret, method, ...fields });
    view.state.dialogs = [dialog];
    for (const location of ['/?topic=all', `/?topic=${A}`]) assert.match((await voice.context(location, stop.signal).next()).value ?? '', /^[^\n]*The agent waits for an answer in the page\.$/, method);
    const { value } = await voice.request(`/?topic=${A}`, 'hello', stop.signal).next();
    assert.deepEqual(value, { type: 'say', text: 'The agent waits for your answer in the page.', id: method });
  }
});
