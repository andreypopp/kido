import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';

import { ofType, pollUntil } from './koa-agent-fixture.ts';
import { bytesUrl, realFixture, upload } from './koa-program-fixture.ts';
import type { RowModel } from './row-client.ts';
import { parseTopicId, type TopicId } from './records.ts';
import { ko, koApi, launcher, options, startKo, startPane, userEnv } from './testdata/private-ko.ts';

const chunk = (type: string, data: Buffer) => {
  const body = Buffer.concat([Buffer.from(type), data]), length = Buffer.alloc(4), sum = Buffer.alloc(4);
  length.writeUInt32BE(data.length); sum.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, sum]);
};
// 3 by 2 pixels of red.
const picture = () => {
  const header = Buffer.from([0, 0, 0, 3, 0, 0, 0, 2, 8, 2, 0, 0, 0]);
  const rows = Buffer.from(Array.from({ length: 2 }, () => [0, ...Array.from({ length: 3 }, () => [255, 0, 0]).flat()]).flat());
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
};

const userRows = (model: RowModel, topic: TopicId) => (model.scopes.get(topic)?.list.rows ?? []).filter(row => row.kind === 'user');

test('a picture that ko prompt sends to a koa in a real ko is in its chat and at the model, also after /reload', options, async t => {
  const cleanup: (() => unknown)[] = [];
  t.after(async () => { for (const step of cleanup.reverse()) await step(); });
  const dir = await realpath(await mkdtemp('/tmp/koa-image-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const program = join(dir, 'launch.mjs'), file = join(dir, 'shot.png'), bytes = picture();
  await writeFile(program, launcher(dir, {}));
  await writeFile(file, bytes);
  cleanup.push(await startKo(dir));
  const reminder = 'You ended your turn without post_message';
  const app = await realFixture({ after: step => { cleanup.push(step); } }, { program, env: userEnv(dir), args: ['--isolated'], replies: [
    // The first turn is held, so the second prompt waits for it.
    { gate: 'first', text: 'seen' }, { text: 'seen again' }, { text: 'seen third' }, { when: reminder, text: '' },
  ] });
  const pane = String(JSON.parse(await readFile(join(dir, 'pane.json'), 'utf8')).pane);
  const row = (id: string): { inbox?: boolean; status?: { program_status?: { records: unknown[] } } } => JSON.parse(koApi(dir, 'GET', `/panes/${id}`));
  await pollUntil(() => row(pane).inbox === true, 10000, 'the message stream of koa');

  const env = { PATH: userEnv(dir).PATH, KO_STATE_DIR: dir, KO_SOCKET: join(dir, 'socket'), HOME: dir, XDG_CONFIG_HOME: join(dir, 'config'), XDG_STATE_HOME: join(dir, 'state'), XDG_CACHE_HOME: join(dir, 'cache'), ...await startPane(dir, { parent: pane }) };
  const run = (args: string[], input: string) => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(ko, args, { env, timeout: 10000 });
    let stdout = '', stderr = '';
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.on('data', data => { stderr += data; });
    child.on('error', reject).on('close', code => resolve({ code, stdout, stderr }));
    child.stdin.end(input);
  });

  const sent = await run(['prompt', '--target', pane, '--topic', 'Pictures', '--image', file], 'look at this\n');
  assert.deepEqual([sent.code, sent.stderr], [0, '']);
  const body = JSON.stringify({ from: env.KO_PANE, id: 'picture-again-1', target: { pane, record: '' }, text: 'once more', topic: 'Pictures', images: [{ name: 'shot.png', data: bytes.toString('base64') }] });
  const post = async (): Promise<{ via: { state: string; duplicate?: boolean } }> => {
    const reply = await run(['api', '-X', 'POST', '--input', '-', '/prompt/images'], body);
    assert.equal(reply.code, 0, reply.stdout + reply.stderr);
    return JSON.parse(reply.stdout);
  };
  const [first, repeat] = [await post(), await post()];
  assert.deepEqual([first.via.state, first.via.duplicate, repeat.via.state, repeat.via.duplicate], ['acked', undefined, 'acked', true]);

  const named = await app.until(ofType('state', record => 'topics' in record && record.topics.some(topic => topic.name === 'Pictures')));
  assert.ok('topics' in named);
  const topic = parseTopicId(named.topics.find(each => each.name === 'Pictures')?.id); assert.ok(topic);
  const mine: { id: string } = await (await upload(app.base, new File([bytes], 'mine.png'))).json();
  assert.equal((await app.call('prompt', { topic, text: 'composer', mode: 'follow_up', attachments: [mine.id] })).status, 200);
  app.provider.release('first');
  const loads = async (base: string, id: string) => {
    const served = await fetch(bytesUrl(base, 'attachment', { id }));
    assert.equal(served.status, 200);
    assert.deepEqual(Buffer.from(await served.arrayBuffer()), bytes);
  };

  const shown = async (view: Pick<typeof app, 'base' | 'untilRows'>) => {
    const rows = await view.untilRows(model => { const found = userRows(model, topic); return found.length === 3 ? found : undefined; });
    assert.deepEqual(rows.map(each => each.text).sort(), ['composer', 'look at this', 'once more']);
    const found = rows.find(each => each.text === 'look at this'); assert.ok(found);
    assert.equal(found.topic, topic);
    const [attachment, ...others] = found.attachments ?? []; assert.ok(attachment?.kind === 'image');
    assert.deepEqual([others.length, attachment.name, attachment.width, attachment.height], [0, 'shot.png', 3, 2]);
    await loads(view.base, attachment.id);
    await loads(view.base, mine.id);
    return attachment;
  };
  const attachment = await shown(app);
  assert.equal((await readdir(dirname(dirname(attachment.path)))).length, 3, 'one file for each of the three prompts');
  await pollUntil(() => app.provider.requests.length >= 3, 10000, 'the turns');
  const url = `data:image/png;base64,${bytes.toString('base64')}`;
  assert.ok(JSON.stringify(app.provider.requests[0].body.messages.at(-1)).includes(url), 'the model got the picture');

  assert.equal((await app.call('prompt', { topic, text: '/reload', mode: 'prompt', attachments: [] })).status, 200);
  const next = await app.next();
  await next.until(ofType('state', record => record.life?.type === 'ready'));
  await shown(next);
  assert.deepEqual(app.provider.violations, []);

  const made = (command: string) => String(JSON.parse(koApi(dir, 'POST', '/panes', { parent: pane, command: { type: 'shell', command } })).pane);
  const plain = made('exec cat'), pi = made("printf '\\033]7501;state=idle:app=pi\\007'; exec cat");
  await pollUntil(() => !!row(pi).status?.program_status?.records.length, 10000, 'the pi root');
  const refused = async (target: string) => { const reply = await run(['prompt', '--target', target, '--image', file], 'see'); return [reply.code, reply.stderr]; };
  assert.deepEqual(await refused(plain), [1, `ko prompt: pane ${plain} is no live agent of the session of pane ${env.KO_PANE}\n`]);
  assert.deepEqual(await refused(pi), [1, `ko prompt: ${pi} is not a koa agent, so it takes no images\n`]);
});
