import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newProblems, reloadId, writeSkill } from './koa-reload.ts';
import { loadSdk, programName } from './koa-sdk.ts';

async function installed(t: { after(hook: () => unknown): void }) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'koa-reload-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const agentDir = join(dir, 'agent'), plugin = join(dir, 'plugin'), bin = join(dir, 'bin'), build = join(dir, 'first', 'share', programName);
  for (const path of [agentDir, bin, build, join(dir, 'first', 'bin'), join(plugin, 'lib'), join(plugin, 'node_modules')]) await mkdir(path, { recursive: true });
  const launcher = join(dir, 'first', 'bin', programName);
  await writeFile(launcher, '#!/bin/sh\n'); await chmod(launcher, 0o755);
  await symlink(launcher, join(bin, programName));
  await writeFile(join(build, 'build.json'), '{"build":1}');
  await writeFile(join(plugin, 'package.json'), JSON.stringify({ name: 'plugin', pi: { extensions: ['./index.ts'] } }));
  await writeFile(join(plugin, 'index.ts'), 'export default () => {};\n');
  await writeFile(join(plugin, 'lib', 'inner.ts'), '1');
  await writeFile(join(agentDir, 'settings.json'), JSON.stringify({ packages: [plugin] }));
  const library = await loadSdk();
  const id = (current?: string, path = bin) => reloadId({ library, agentDir, cwd: dir, env: { PATH: path }, current });
  return { dir, agentDir, plugin, build, id };
}

test('two panes that reload one change get one id, and each kind of change gets another', async t => {
  const { agentDir, plugin, build, id } = await installed(t), first = await id();
  assert.match(first, /^[0-9a-f]{40}$/);
  assert.equal(await id(), first);
  await writeFile(join(plugin, 'node_modules', 'ignored'), 'x');
  assert.equal(await id(), first);
  const seen = new Set([first]);
  for (const file of [join(plugin, 'lib', 'inner.ts'), join(build, 'build.json'), join(agentDir, 'mcp.json'), join(agentDir, 'models.json'), join(agentDir, programName, 'settings.json')]) {
    await mkdir(join(file, '..'), { recursive: true });
    await writeFile(file, '{"changed":true}');
    seen.add(await id());
  }
  assert.equal(seen.size, 6);
});

test('a link with no target and a directory that cannot be read count by their names', async t => {
  const { plugin, id } = await installed(t), closed = join(plugin, 'closed');
  await symlink(join(plugin, 'missing'), join(plugin, 'link'));
  const first = await id();
  assert.match(first, /^[0-9a-f]{40}$/);
  assert.equal(await id(), first);
  await writeFile(join(plugin, 'lib', 'inner.ts'), 'changed');
  const second = await id();
  assert.notEqual(second, first);
  await mkdir(closed, { mode: 0 });
  const third = await id();
  assert.match(third, /^[0-9a-f]{40}$/);
  assert.notEqual(third, second);
  assert.equal(await id(), third);
});

test('packages with too many files get a random id, and the walk stops at the limit', async t => {
  const { plugin, id } = await installed(t);
  for (let directory = 0; directory < 50; directory++) {
    const path = join(plugin, 'data', String(directory));
    await mkdir(path, { recursive: true });
    await Promise.all(Array.from({ length: 100 }, (_, file) => writeFile(join(path, String(file)), '')));
  }
  const opened = t.mock.method(fs, 'opendir');
  syncBuiltinESMExports();
  t.after(() => { opened.mock.restore(); syncBuiltinESMExports(); });
  const first = await id(), count = opened.mock.callCount();
  assert.match(first, /^[0-9a-f]{8}-/);
  assert.ok(count > 0 && count < 25, `${count} directories were read`);
  assert.notEqual(await id(), first);
});

test('a reload with no change still gets a new id, and a checkout gets a random one', async t => {
  const { dir, id } = await installed(t), first = await id(), again = await id(first);
  assert.ok(again.startsWith(first + '-'));
  assert.match(again, /^[A-Za-z0-9._-]{1,64}$/);
  assert.notEqual(await id(undefined, dir), await id(undefined, dir));
});

test('the ko skill has one path and is written only when it changed', async t => {
  const { agentDir } = await installed(t), skills = writeSkill(agentDir), file = join(skills, 'ko', 'SKILL.md');
  assert.match(await readFile(file, 'utf8'), /^---\nname: ko\n/);
  const { ino } = await stat(file);
  assert.equal(writeSkill(agentDir), skills);
  assert.equal((await stat(file)).ino, ino);
  await writeFile(file, 'old');
  writeSkill(agentDir);
  assert.match(await readFile(file, 'utf8'), /^---\nname: ko\n/);
});

test('a problem that the running host has does not stop a reload, and a new one does', () => {
  const broken = { path: '/plugin/index.ts', message: 'broken: x is not defined' }, session = { path: '/s.sqlite', message: 'a newer schema' };
  assert.deepEqual(newProblems([broken], [broken]), []);
  assert.deepEqual(newProblems([broken, session], [broken]), [session]);
  assert.deepEqual(newProblems([{ ...broken, message: 'broken: y is not defined' }], [broken]), [{ ...broken, message: 'broken: y is not defined' }]);
  assert.deepEqual(newProblems([broken], []), [broken]);
});
