import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import fs, { access, chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newProblems, reloadId } from './koa-reload.ts';
import { writeSkills } from './koa-skills.ts';
import { koaDirs, loadSdk, programName } from './koa-sdk.ts';

async function installed(t: { after(hook: () => unknown): void }) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'koa-reload-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dirs = koaDirs({}, dir), plugin = join(dir, 'plugin'), bin = join(dir, 'bin'), build = join(dir, 'first', 'share', programName);
  for (const path of [dirs.config, bin, build, join(dir, 'first', 'bin'), join(plugin, 'lib'), join(plugin, 'node_modules')]) await mkdir(path, { recursive: true });
  const launcher = join(dir, 'first', 'bin', programName);
  await writeFile(launcher, '#!/bin/sh\n'); await chmod(launcher, 0o755);
  await symlink(launcher, join(bin, programName));
  await writeFile(join(build, 'build.json'), '{"build":1}');
  await writeFile(join(plugin, 'package.json'), JSON.stringify({ name: 'plugin', koa: { extensions: ['./index.ts'] } }));
  await writeFile(join(plugin, 'index.ts'), 'export default () => {};\n');
  await writeFile(join(plugin, 'lib', 'inner.ts'), '1');
  await writeFile(join(dirs.config, 'settings.json'), JSON.stringify({ packages: [plugin] }));
  const library = await loadSdk();
  const id = (current?: string, path = bin, env: NodeJS.ProcessEnv = {}) => reloadId({ library, dirs, cwd: dir, env: { PATH: path, ...env }, current });
  return { dir, dirs, plugin, bin, build, id };
}

test('two panes that reload one change get one id, and each kind of change gets another', async t => {
  const { dirs, plugin, build, id } = await installed(t), first = await id();
  assert.match(first, /^[0-9a-f]{40}$/);
  assert.equal(await id(), first);
  await writeFile(join(plugin, 'node_modules', 'ignored'), 'x');
  assert.equal(await id(), first);
  const seen = new Set([first]);
  for (const file of [join(plugin, 'lib', 'inner.ts'), join(build, 'build.json'), join(dirs.config, 'mcp.json'), join(dirs.config, 'models.json'), join(dirs.config, 'settings.json')]) {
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

// A plugin in a git checkout, with more ignored files than a walk reads.
async function checkout(t: Parameters<typeof installed>[0], entry = './index.ts') {
  const at = await installed(t), { dir, plugin, bin } = at;
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: plugin, env: { PATH: process.env.PATH, HOME: dir }, stdio: 'ignore' });
  await writeFile(join(plugin, 'package.json'), JSON.stringify({ name: 'plugin', koa: { extensions: [entry] } }));
  await writeFile(join(plugin, '.gitignore'), 'data/\ndist/\nnode_modules/\n');
  await mkdir(join(plugin, 'data'));
  await Promise.all(Array.from({ length: 2500 }, (_, file) => writeFile(join(plugin, 'data', String(file)), '')));
  git('init', '-q'); git('add', '.'); git('commit', '-q', '-m', 'one');
  const path = `${bin}:${process.env.PATH}`;
  return { ...at, git, id: (more: NodeJS.ProcessEnv = {}, own = path) => at.id(undefined, own, more) };
}
// Each step must give an id of its own, two times the same.
async function differ(id: () => Promise<string>, steps: (() => Promise<unknown> | void)[]) {
  const seen = new Set<string>();
  for (const step of [() => {}, ...steps]) {
    await step();
    const next = await id();
    assert.match(next, /^[0-9a-f]{40}$/);
    assert.equal(await id(), next);
    seen.add(next);
  }
  assert.equal(seen.size, steps.length + 1);
}

test('a checkout with many ignored files gets one id, and an edit, a new file and a deletion each change it', async t => {
  const { plugin, id } = await checkout(t);
  await differ(id, [
    () => writeFile(join(plugin, 'lib', 'inner.ts'), 'edited'),
    () => writeFile(join(plugin, 'lib', '-new file.ts'), ''),
    () => rm(join(plugin, 'lib', 'inner.ts')),
  ]);
});

test('a built entry that git ignores counts, with the files beside it', async t => {
  const { plugin, id } = await checkout(t, './dist/out/index.js');
  await mkdir(join(plugin, 'dist', 'out'), { recursive: true });
  await writeFile(join(plugin, 'dist', 'out', 'index.js'), 'export default () => {};\n');
  await writeFile(join(plugin, 'dist', 'shared.js'), '');
  await differ(id, [
    () => writeFile(join(plugin, 'dist', 'out', 'index.js'), 'export default () => { };\n'),
    () => writeFile(join(plugin, 'dist', 'shared.js'), 'edited'),
    () => rm(join(plugin, 'dist', 'shared.js')),
  ]);
});

test('a checkout inside a checkout counts by its files', async t => {
  const { plugin, git, id } = await checkout(t), inner = join(plugin, 'inner');
  await mkdir(inner);
  await writeFile(join(inner, 'a.ts'), '');
  git('init', '-q', 'inner');
  await differ(id, [() => writeFile(join(inner, 'a.ts'), 'edited')]);
});

test('the environment and the configuration of a checkout run nothing and do not lead git elsewhere', async t => {
  const { dir, plugin, git, id } = await checkout(t), ran = join(dir, 'ran'), monitor = join(dir, 'monitor');
  await writeFile(monitor, `#!/bin/sh\n: > '${ran}'\n`); await chmod(monitor, 0o755);
  git('config', 'core.fsmonitor', monitor);
  const index = await stat(join(plugin, '.git', 'index'));
  await differ(() => id({ GIT_DIR: join(dir, 'none'), GIT_INDEX_FILE: join(dir, 'none') }), [() => writeFile(join(plugin, 'lib', 'inner.ts'), 'edited')]);
  await assert.rejects(stat(ran));
  assert.equal((await stat(join(plugin, '.git', 'index'))).mtimeMs, index.mtimeMs);
});

for (const failure of ['no git', 'a git that fails', 'a git that hangs', 'a broken checkout'] as const) test(`${failure} leaves the walk`, async t => {
  const { plugin, bin, id } = await checkout(t);
  if (failure === 'a broken checkout') await rm(join(plugin, '.git', 'HEAD'));
  if (failure === 'a git that fails' || failure === 'a git that hangs') {
    await writeFile(join(bin, 'git'), failure === 'a git that fails' ? '#!/bin/sh\nprintf "index.ts\\0"; exit 1\n' : '#!/bin/sh\nexec /bin/sleep 60\n');
    await chmod(join(bin, 'git'), 0o755);
  }
  const own = failure === 'a broken checkout' ? undefined : bin;
  if (failure === 'no git') assert.match(await id({}, own), /^[0-9a-f]{8}-/);
  await rm(join(plugin, 'data'), { recursive: true });
  const first = await id({}, own);
  assert.match(first, /^[0-9a-f]{40}$/);
  if (failure === 'a git that hangs') return;
  await writeFile(join(plugin, 'lib', 'inner.ts'), 'edited');
  assert.notEqual(await id({}, own), first);
});

test('a reload with no change still gets a new id, and a checkout gets a random one', async t => {
  const { dir, id } = await installed(t), first = await id(), again = await id(first);
  assert.ok(again.startsWith(first + '-'));
  assert.match(again, /^[A-Za-z0-9._-]{1,64}$/);
  assert.notEqual(await id(undefined, dir), await id(undefined, dir));
});

test('the skills have one path and are written only when they changed, with the types for an extension', async t => {
  const { dirs } = await installed(t), { pi } = await loadSdk(), own = join(dirs.config, 'extensions/tsconfig.json');
  writeSkills(pi, dirs);
  assert.equal(existsSync(own), false);
  await mkdir(join(own, '..'));
  const { ko, app, extension } = writeSkills(pi, dirs), file = join(ko, 'SKILL.md');
  assert.deepEqual([ko, app, extension], [join(dirs.state, 'skills/ko'), join(dirs.state, 'skills/ko-app'), join(dirs.state, 'skills/koa-extension')]);
  assert.match(await readFile(join(app, 'SKILL.md'), 'utf8'), /^---\nname: ko-app\n/);
  assert.match(await readFile(file, 'utf8'), /^---\nname: ko\n/);
  await access(join(extension, 'examples/guard.ts'));
  assert.deepEqual(JSON.parse(await readFile(own, 'utf8')), { extends: join(extension, 'tsconfig.json') });
  const { ino } = await stat(file);
  await writeFile(own, '{}');
  writeSkills(pi, dirs);
  assert.deepEqual([(await stat(file)).ino, await readFile(own, 'utf8')], [ino, '{}']);
  await writeFile(file, 'old');
  writeSkills(pi, dirs);
  assert.match(await readFile(file, 'utf8'), /^---\nname: ko\n/);
});

test('nothing runs in or reads a project that the user does not trust', async t => {
  const { dir, dirs, bin, id } = await installed(t), log = join(dir, 'git-log'), file = join(dir, '.koa/extensions/a.ts');
  await writeFile(join(bin, 'git'), `#!/bin/sh\npwd >> '${log}'\nexit 1\n`); await chmod(join(bin, 'git'), 0o755);
  await mkdir(join(dir, '.koa/extensions/.git'), { recursive: true });
  await writeFile(file, '1');
  const first = await id();
  await writeFile(file, 'changed');
  assert.deepEqual([existsSync(log), await id() === first], [false, true]);
  const { pi } = await loadSdk();
  new pi.ProjectTrustStore(dirs.config).set(dir, true);
  const trusted = await id();
  assert.notEqual(trusted, first);
  await mkdir(join(dir, '.pi/extensions/guard'), { recursive: true });
  await writeFile(join(dir, '.pi/extensions/guard/index.ts'), '');
  const guarded = await id();
  await writeFile(join(dir, '.pi/extensions/guard/policy.ts'), '');
  assert.deepEqual([trusted === guarded, await id() === guarded], [false, true], 'the warning has only the names');
});

test('a broken package.json does not stop the check', async t => {
  const { dirs, plugin, id } = await installed(t);
  for (const dir of [plugin, join(dirs.config, 'extensions/one')]) { await mkdir(dir, { recursive: true }); await writeFile(join(dir, 'package.json'), '{'); }
  assert.match(await id(), /^[0-9a-f]{40}$/);
});

test('a changed extension of koa gives another id', async t => {
  const { dir, dirs, plugin, id } = await installed(t);
  new (await loadSdk()).pi.ProjectTrustStore(dirs.config).set(dir, true);
  const seen = new Set([await id()]);
  await writeFile(join(plugin, 'package.json'), JSON.stringify({ name: 'plugin', koa: { extensions: ['./lib/inner.ts'] } }));
  seen.add(await id());
  for (const file of [join(dirs.config, 'extensions/a.ts'), join(dirs.config, 'extensions/b/index.ts'), join(dirs.config, 'extensions/b/part.ts'), join(dir, '.koa/extensions/c.ts'), join(dir, '.pi/extensions/guard/index.ts'), join(plugin, 'lib/inner.ts')]) {
    await mkdir(join(file, '..'), { recursive: true });
    await writeFile(file, 'changed');
    seen.add(await id());
  }
  assert.equal(seen.size, 8);
});

test('a changed bridge gives another id, and a changed package for pi does not', async t => {
  const { dir, dirs, id } = await installed(t), bridge = join(dir, 'bridge'), other = join(dir, 'other');
  for (const [path, name] of [[bridge, 'pi-claude-bridge'], [other, 'other']]) {
    await mkdir(join(path, 'src'), { recursive: true });
    await writeFile(join(path, 'package.json'), JSON.stringify({ name, pi: { extensions: ['./src/index.ts'] } }));
    await writeFile(join(path, 'src/index.ts'), '');
  }
  await writeFile(join(dirs.config, 'settings.json'), JSON.stringify({ packages: [bridge, other] }));
  const first = await id();
  await writeFile(join(other, 'src/index.ts'), 'changed');
  assert.equal(await id(), first);
  await writeFile(join(bridge, 'src/index.ts'), 'changed');
  assert.notEqual(await id(), first);
});

test('a problem that the running host has does not stop a reload, and a new one does', () => {
  const broken = { path: '/plugin/index.ts', message: 'broken: x is not defined' }, session = { path: '/s.sqlite', message: 'a newer schema' };
  assert.deepEqual(newProblems([broken], [broken]), []);
  assert.deepEqual(newProblems([broken, session], [broken]), [session]);
  assert.deepEqual(newProblems([{ ...broken, message: 'broken: y is not defined' }], [broken]), [{ ...broken, message: 'broken: y is not defined' }]);
  assert.deepEqual(newProblems([broken], []), [broken]);
});
