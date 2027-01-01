import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { koaDirs, loadSdk } from './koa-sdk.ts';
import { syncSkills, writeSkills } from './koa-skills.ts';

test('the skills in the state directory are those of this build', async t => {
  const root = await mkdtemp(join(tmpdir(), 'koa-skills-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dirs = koaDirs({}, root);
  const put = async (file: string, text = 'old') => {
    await mkdir(join(file, '..'), { recursive: true });
    await writeFile(file, text);
  };
  const skills = join(dirs.state, 'skills');
  const own = join(dirs.config, 'skills/ko-app/SKILL.md');
  await put(own, 'mine');
  await put(join(skills, 'ko-app/SKILL.md'));
  await put(join(skills, 'koapp/OLD.md'));
  await put(join(skills, 'koapp/old/OLD.md'));
  await symlink(join(dirs.config, 'skills'), join(skills, 'link'));
  const temporary = join(skills, 'koapp/SKILL.md.00000000-0000-4000-8000-000000000000');
  await put(temporary);
  const { pi } = await loadSdk();
  const written = writeSkills(pi, dirs);
  writeSkills(pi, dirs);
  for (const gone of ['ko-app', 'koapp/OLD.md', 'koapp/old', 'link']) assert.equal(existsSync(join(skills, gone)), false, gone);
  assert.equal(await readFile(own, 'utf8'), 'mine');
  assert.ok(existsSync(temporary));
  assert.ok(existsSync(join(written.extension, 'tsconfig.json')));
  assert.equal(await readFile(join(written.app, 'DATA.md'), 'utf8'), await readFile(join(import.meta.dirname, 'skills/koapp/DATA.md'), 'utf8'));
});

test('the skills are never removed or written through a link, and not for an empty source', async t => {
  const root = await mkdtemp(join(tmpdir(), 'koa-skills-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const put = async (file: string, text: string) => {
    await mkdir(join(file, '..'), { recursive: true });
    await writeFile(file, text);
  };
  const from = join(root, 'from'), to = join(root, 'to'), mine = join(root, 'mine');
  await put(join(from, 'koapp/SKILL.md'), 'new');
  await put(join(mine, 'SKILL.md'), 'mine');
  await put(join(mine, 'notes'), 'mine');
  // A skill, and then a file of one, is a link.
  await mkdir(to);
  await symlink(mine, join(to, 'koapp'));
  syncSkills(from, to);
  assert.equal(await readFile(join(to, 'koapp/SKILL.md'), 'utf8'), 'new');
  await rm(join(to, 'koapp/SKILL.md'));
  await symlink(join(mine, 'SKILL.md'), join(to, 'koapp/SKILL.md'));
  syncSkills(from, to);
  assert.equal(await readFile(join(to, 'koapp/SKILL.md'), 'utf8'), 'new');
  assert.equal(await readFile(join(mine, 'SKILL.md'), 'utf8'), 'mine');
  assert.equal(await readFile(join(mine, 'notes'), 'utf8'), 'mine');
  // The directory of all skills is a link: nothing in it is removed.
  await symlink(mine, join(root, 'linked'));
  syncSkills(from, join(root, 'linked'));
  assert.equal(await readFile(join(mine, 'notes'), 'utf8'), 'mine');
  const empty = join(root, 'empty');
  await mkdir(empty);
  syncSkills(empty, to);
  assert.equal(await readFile(join(to, 'koapp/SKILL.md'), 'utf8'), 'new');
  assert.throws(() => syncSkills(join(root, 'none'), to));
  assert.ok(existsSync(join(to, 'koapp/SKILL.md')));
});
