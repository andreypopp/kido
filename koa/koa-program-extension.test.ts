import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { ofType } from './koa-agent-fixture.ts';
import { nativeSource, realFixture, writeSession } from './koa-program-fixture.ts';

const source = (version: string) => nativeSource(`{ commands: [{ name: 'zztest', description: '${version}', run: async (_args, ui) => ui.notify('${version}') }] }`,
  `import { writeFileSync } from 'node:fs'; writeFileSync(import.meta.filename + '.loaded', '${version}');`);

test('a restored page ignores -e in its saved creation command, also after /new', async t => {
  let saved = '';
  const app = await realFixture(t, {
    page: true, replies: [], surfacePath: () => '/?' + new URLSearchParams({ session: saved }),
    async setup({ cwd, sessions }) {
      saved = await writeSession(cwd, sessions, 1, 'saved');
      await writeFile(join(cwd, 'once.ts'), source('old'));
      return ['--session', saved, '-e', 'once.ts'];
    },
  });
  const marker = join(app.cwd, 'once.ts.loaded');
  assert.equal(app.records().findLast(ofType('state'))?.sessionFile, saved);
  assert.equal(existsSync(marker), false);
  assert.equal((await app.call('sessionsNew')).status, 200);
  const { sessionFile } = await app.until(ofType('state', record => record.life.type === 'ready' && record.sessionFile !== saved));
  assert.ok(sessionFile);
  assert.equal((await app.call('quit')).status, 200);
  await app.close;
  const serve = join(app.dir, 'serve.jsonl');
  await writeFile(serve, (await readFile(serve, 'utf8')).replace(encodeURIComponent(saved), encodeURIComponent(sessionFile)));
  await rm(join(app.dir, 'ko-log'));
  const next = await app.again(['--session', saved, '-e', 'once.ts']);
  const ready = await next.until(ofType('state', record => record.life.type === 'ready'));
  assert.equal(ready.sessionFile, sessionFile);
  assert.equal(existsSync(marker), false);
});

test('-e resolves before a picker choice, loads after it and stays only for this open of the chosen session', async t => {
  let file = '', other = '';
  const app = await realFixture(t, { replies: [], start: false, args: ['--resume', '-e', 'link.ts'], async setup({ cwd, sessions, dir }) {
    other = join(dir, 'saved');
    await mkdir(other);
    file = await writeSession(other, sessions, 1, 'chosen');
    await writeFile(join(cwd, 'only.ts'), source('first'));
    await symlink('only.ts', join(cwd, 'link.ts'));
  } });
  const target = join(app.cwd, 'only.ts'), link = join(app.cwd, 'link.ts');
  const ready = ofType('state', record => record.life.type === 'ready');
  type Host = Awaited<ReturnType<typeof app.next>>;
  const has = async (host: Host) => (await (await host.call('complete', { text: '/zztest', pos: 7 })).json()).options.some(({ label }: { label: string }) => label === '/zztest');
  const send = async (host: Host, text: string) => assert.equal((await host.call('prompt', { topic: undefined, text, mode: 'prompt', attachments: [] })).status, 200);
  const check = async (host: Host, version: string) => {
    const state = await host.until(ready);
    assert.deepEqual([state.cwd, state.sessionFile], [other, file]);
    assert.equal(await has(host), true);
    const from = host.count();
    await send(host, '/zztest');
    await host.until(ofType('notices', record => record.notices.some(({ text }) => text.text === version)), from);
  };
  await app.until(ofType('state', record => record.life.type === 'picking'));
  assert.equal(existsSync(target + '.loaded'), false);
  assert.equal((await app.call('sessionsSwitch', { path: file })).status, 200);
  await check(app, 'first');
  assert.deepEqual(await (await app.call('sessionsSwitch', { path: file })).json(), { cancelled: true });
  assert.equal((await app.call('sessionsSwitch', { path: file + '.missing' })).ok, false);
  await writeFile(target, "throw Error('bad file at ' + import.meta.url);");
  await send(app, '/reload');
  await app.until(ofType('notices', record => record.notices.some(({ level, text }) => level === 'error' && text.text.endsWith('--extension: bad file at --extension'))));
  await check(app, 'first');
  await writeFile(target, source('second'));
  await send(app, '/reload');
  const next = await app.next();
  await check(next, 'second');
  await writeFile(target, source('third'));
  await send(next, '/restart');
  const last = await app.next();
  await check(last, 'third');
  await rm(link);
  await writeFile(link, source('redirected'));
  await send(last, '/reload');
  await last.until(ofType('notices', record => record.notices.some(({ level, text }) => level === 'error' && text.text.includes('--extension: the path no longer names'))));
  assert.equal(existsSync(link + '.loaded'), false);
  await check(last, 'third');
  assert.equal((await last.call('sessionsNew')).status, 200);
  await last.until(ofType('state', record => record.life.type === 'ready' && record.sessionFile !== file));
  assert.equal(await has(last), false);
  const cursor = last.count();
  assert.equal((await last.call('sessionsSwitch', { path: file })).status, 200);
  await last.until(ready, cursor);
  assert.equal(await has(last), false);
  assert.equal((await last.call('quit')).status, 200);
  await app.close;
  assert.equal((await readFile(file)).includes(target), false);
  const fresh = await app.again(['--session', file]);
  await fresh.until(ready);
  assert.equal(await has(fresh), false);
});
