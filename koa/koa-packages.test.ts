import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { after, beforeEach, test } from 'node:test';
import { promisify } from 'node:util';
import { pollUntil } from './koa-agent-fixture.ts';
import { share } from './koa-build-fixture.ts';
import { xdgEnv } from './koa-fake-provider.ts';
import { packageCommands } from './koa-packages.ts';
import { koaDirs, programName } from './koa-sdk.ts';

const run = promisify(execFile), home = realpathSync(mkdtempSync('/tmp/koa-packages-')), cwd = join(home, 'work'), { config } = koaDirs({}, home), file = join(config, 'settings.json');
after(() => { registry.close(); rmSync(home, { recursive: true, force: true }); });
mkdirSync(cwd);

// A registry with the packages that a test published, and a hook that runs before it gives a package.
const published = new Map<string, Map<string, Buffer>>();
let onDownload: () => unknown = () => {};
const registry = createServer(async (request, response) => {
  const [name = '', version] = new URL(request.url ?? '', origin).pathname.slice(1).split('/-/'), versions = published.get(name);
  if (!versions) return void response.writeHead(404).end('{}');
  if (version) { await onDownload(); return void response.end(versions.get(version)); }
  const all = [...versions.keys()];
  response.setHeader('content-type', 'application/json');
  response.end(JSON.stringify({ name, 'dist-tags': { latest: all.at(-1) }, versions: Object.fromEntries(all.map(version => [version, { name, version, dist: { tarball: `${origin}/${name}/-/${version}`, integrity: `sha512-${createHash('sha512').update(versions.get(version)!).digest('base64')}` } }])) }));
}).listen(0, '127.0.0.1');
await once(registry, 'listening');
const address = registry.address();
assert.ok(address && typeof address !== 'string');
const origin = `http://127.0.0.1:${address.port}`;
const env = { ...xdgEnv(home), npm_config_registry: origin, npm_config_cache: join(home, 'npm-cache'), npm_config_userconfig: join(home, 'npmrc'), npm_config_update_notifier: 'false', npm_config_prefix: join(home, 'npm-global') };
Object.assign(process.env, env);
delete process.env.PI_OFFLINE;

async function publish(name: string, version: string) {
  const dir = join(home, 'tarballs', `${name}-${version}`);
  await mkdir(join(dir, 'package'), { recursive: true });
  await writeFile(join(dir, 'package/package.json'), JSON.stringify({ name, version, pi: { extensions: [] } }));
  await run('tar', ['-czf', join(dir, 'x.tgz'), '-C', dir, 'package']);
  published.set(name, (published.get(name) ?? new Map<string, Buffer>()).set(version, await readFile(join(dir, 'x.tgz'))));
}
const settings = async (value: object) => { await mkdir(config, { recursive: true }); await writeFile(file, JSON.stringify(value)); };
const saved = async () => JSON.parse(await readFile(file, 'utf8'));
const installed = async (name: string) => JSON.parse(await readFile(join(config, 'npm/node_modules', name, 'package.json'), 'utf8')).version;
const koa = (name: string, ...args: string[]) => koaIn(cwd, name, ...args);
async function koaIn(cwd: string, name: string, ...args: string[]) {
  let output = '';
  const command = packageCommands[name];
  assert.ok(command);
  assert.equal(await command.run(args, { env: process.env, cwd, write: text => { output += text; } }), 0);
  return output;
}
beforeEach(() => rm(config, { recursive: true, force: true }));
const RELOAD = 'Use /reload once in each running koa process.\n';

test('a local package is in the settings with its absolute path, and goes by each form of the path', async () => {
  const pack = join(cwd, 'pack'), other = join(home, 'other');
  for (const dir of [pack, other]) await mkdir(dir, { recursive: true });
  await settings({ theme: 'dark' });
  assert.equal(await koa('install', './pack'), `Installing ./pack...\nInstalled ./pack. ${RELOAD}`);
  assert.deepEqual(await saved(), { theme: 'dark', packages: [pack] });
  await koa('install', pack);
  assert.deepEqual((await saved()).packages, [pack]);
  assert.equal(await koa('remove', 'pack'), `Removing ${pack}...\nRemoved ${pack}. ${RELOAD}`);
  assert.deepEqual((await saved()).packages, []);
  await settings({ packages: ['../../other', { source: '../../work/pack', skills: [] }, '/not/there'] });   // as pi writes them
  assert.equal(await koa('list'), `../../other\n  ${other}\n../../work/pack\n  ${pack}\n/not/there\n  not installed\n`);
  await koa('remove', other);
  await koa('remove', '/not/there');
  await koa('install', pack);
  assert.deepEqual((await saved()).packages, [{ source: pack, skills: [] }]);
  await assert.rejects(koa('remove', other), /The settings name no package .*other/);
  await assert.rejects(koa('install', './none'), /Path does not exist/);
  await koa('remove', './pack');
  assert.equal(await koa('list'), 'There are no packages.\n');
});

test('remove takes the text that list shows, from each directory, before a path of the directory', async () => {
  const stored = ['../../other', '../../gone'], here = join(cwd, 'a/b'), same = join(home, 'work/other');
  await mkdir(here, { recursive: true });
  await settings({ packages: [stored[0], { source: stored[1], skills: [] }, same] });
  for (const [i, source] of stored.entries()) {
    assert.equal(await koaIn(here, 'remove', source), `Removing ${source}...\nRemoved ${source}. ${RELOAD}`);
    assert.deepEqual((await saved()).packages, [[{ source: stored[1], skills: [] }, same], [same]][i]);
  }
  await koaIn(here, 'remove', stored[0]);
  assert.deepEqual((await saved()).packages, []);
});

test('npm packages: install, update, an exact version, and remove', async () => {
  await publish('one', '1.0.0');
  await publish('fixed', '1.0.0');
  assert.match(await koa('install', 'npm:one'), /Installed npm:one\./);
  await koa('install', 'npm:fixed@1.0.0');
  assert.deepEqual(await saved(), { packages: ['npm:one', 'npm:fixed@1.0.0'] });
  const FIXED = `npm:fixed@1.0.0 has an exact version, and update does not change it. To get another version: ${programName} install npm:fixed@VERSION\n`;
  assert.equal(await koa('update'), `${FIXED}No package changed.\n`);
  await publish('one', '1.1.0');
  await publish('fixed', '2.0.0');
  process.env.PI_OFFLINE = '1';
  try { assert.equal(await koa('update'), 'PI_OFFLINE is set, and koa looked for no update.\n'); } finally { delete process.env.PI_OFFLINE; }
  assert.equal(await koa('update', 'npm:fixed'), `${FIXED}No package changed.\n`);
  assert.equal(await koa('update', 'npm:one'), `Updating npm:one...\nnpm:one 1.0.0 -> 1.1.0\n${RELOAD}`);
  assert.deepEqual([await installed('one'), await installed('fixed')], ['1.1.0', '1.0.0']);
  await assert.rejects(koa('update', 'one'), /No matching package found for one\. Did you mean npm:one\?/);
  await koa('remove', 'npm:fixed');
  await assert.rejects(installed('fixed'), { code: 'ENOENT' });
  assert.deepEqual((await saved()).packages, ['npm:one']);
  await assert.rejects(koa('install', 'npm:none'), /npm/);
  assert.deepEqual((await saved()).packages, ['npm:one']);
});

test('a write of another process during the install stays', async () => {
  await publish('slow', '1.0.0');
  await settings({ packages: ['/before'] });
  onDownload = () => settings({ packages: ['/before', '/during'], defaultModel: 'm' });
  try { await koa('install', 'npm:slow'); } finally { onDownload = () => {}; }
  assert.deepEqual(await saved(), { packages: ['/before', '/during', 'npm:slow'], defaultModel: 'm' });
});

test('broken settings stay as they are, and the error does not show their text', async () => {
  await settings({});
  await writeFile(file, '{ "key": SECRET');
  for (const [name, ...args] of [['install', home], ['remove', 'npm:x'], ['update'], ['list']] as const) {
    await assert.rejects(koa(name, ...args), (error: Error) => error.message.includes(`${file} is not a file of settings`) && !error.message.includes('SECRET'));
  }
  assert.equal(await readFile(file, 'utf8'), '{ "key": SECRET');
  await writeFile(file, '"SECRET"');
  await assert.rejects(koa('list'), { message: `${file} is not a file of settings, and koa did not write it.` });
});

test('the built program runs the commands in the terminal, in and outside a pane, and does not ask ko', async () => {
  const launcher = resolve(share, '../../bin', programName), bin = join(home, 'bin'), pack = join(cwd, 'pack');
  await mkdir(bin, { recursive: true });
  await mkdir(pack, { recursive: true });
  await writeFile(join(bin, 'ko'), `#!/bin/sh\necho "$*" >> '${join(home, 'asked')}'\n`, { mode: 0o755 });
  const program = (args: string[], more: NodeJS.ProcessEnv = {}) => run(launcher, args, { cwd, timeout: 15000, env: { HOME: home, PATH: process.env.PATH, PI_CODING_AGENT_DIR: join(home, 'pi'), ...more } });
  assert.match((await program(['--help'])).stdout, /\n {2}install SOURCE {2}.*\n {2}remove SOURCE {2}.*\n {2}update \[SOURCE\] {2}.*\n {2}list {2}.*\n {2}import FILE {2}.*\n$/);
  assert.equal((await program(['install', './pack'])).stdout, `Installing ./pack...\nInstalled ./pack. ${RELOAD}`);
  assert.deepEqual(await saved(), { packages: [pack] });
  assert.equal((await program(['list'], { KO_PANE: 'pane_1', KO_SOCKET: '/none', PATH: `${bin}:${process.env.PATH}` })).stdout, `${pack}\n  ${pack}\n`);
  await assert.rejects(readFile(join(home, 'asked')), { code: 'ENOENT' });
  for (const args of [['install'], ['install', '-l', 'x'], ['install', 'a', 'b'], ['remove'], ['update', '--all'], ['update', 'a', 'b'], ['list', 'x']]) {
    await assert.rejects(program(args), { code: 124, stdout: '', stderr: `Usage: ${packageCommands[args[0]!]!.usage}\n` });
  }
  await assert.rejects(program(['remove', './none']), { code: 1, stderr: /^koa: The settings name no package \.\/none/ });
  await writeFile(file, 'SECRET');
  await assert.rejects(program(['list']), { code: 1, stdout: '', stderr: `${programName}: ${file} is not a file of settings, and koa did not write it.\n` });
});

test('one command at a time changes the packages, and its end, an error or a kill lets the next one go on', async t => {
  const bin = join(home, 'slow'), pack = join(cwd, 'pack'), started = join(home, 'started'), go = join(home, 'go');
  await mkdir(bin, { recursive: true });
  await mkdir(pack, { recursive: true });
  // It outlives the program that the test kills, but not the test.
  await writeFile(join(bin, 'npm'), `#!/bin/sh\n[ "$1" != root ] || exit 0\necho > '${started}'\ni=0\nwhile [ ! -e '${go}' ] && [ $i -lt 1000 ]; do sleep 0.02; i=$((i + 1)); done\nexit 3\n`, { mode: 0o755 });
  t.after(() => writeFile(go, ''));
  await settings({ packages: ['npm:kept'] });
  const launcher = resolve(share, '../../bin', programName), options = { cwd, timeout: 15000, env: { HOME: home, ...env, PATH: `${bin}:${process.env.PATH}` } };
  const start = async () => {
    await rm(started, { force: true });
    const child = spawn(launcher, ['install', 'npm:one'], { ...options, stdio: 'ignore' }), exited = once(child, 'exit');
    t.after(() => { child.kill('SIGKILL'); });
    await pollUntil(() => existsSync(started), 10000, 'npm');
    return { child, exited };
  };
  const first = await start(), before = await readFile(file, 'utf8');
  for (const args of [['install', pack], ['remove', 'npm:kept'], ['update']]) {
    await assert.rejects(run(launcher, args, options), { code: 1, stdout: '', stderr: `${programName}: Another koa command changes the packages. Try again when it ends.\n` });
  }
  assert.equal(await readFile(file, 'utf8'), before);
  assert.match((await run(launcher, ['list'], options)).stdout, /^npm:kept\n/);
  first.child.kill('SIGKILL');
  assert.deepEqual(await first.exited, [null, 'SIGKILL']);
  await run(launcher, ['install', pack], options);
  const second = await start();
  await writeFile(go, '');
  assert.deepEqual(await second.exited, [1, null]);
  await run(launcher, ['remove', pack], options);
  assert.deepEqual(await saved(), { packages: ['npm:kept'] });
  await assert.rejects(koa('install', './none'), /Path does not exist/);
  await koa('install', pack);
});

test('remove deletes only what the settings name', async t => {
  const bin = join(home, 'no-npm'), asked = join(home, 'npm-asked'), { PATH } = process.env, sources = ['git:github.com/own/a', 'git:github.com/own/b@v1'];
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, 'npm'), `#!/bin/sh\necho "$*" >> '${asked}'\n`, { mode: 0o755 });
  process.env.PATH = `${bin}:${PATH}`;
  t.after(() => { process.env.PATH = PATH; });
  const checkouts = () => readdir(join(config, 'git/github.com/own')).catch(() => []);
  for (const name of ['a', 'b']) await mkdir(join(config, 'git/github.com/own', name), { recursive: true });
  await mkdir(join(config, 'npm/node_modules/x'), { recursive: true });
  await settings({ packages: sources });
  for (const source of ['https://github.com/own/', 'npm:x']) {
    await assert.rejects(koa('remove', source), /The settings name no package/);
    assert.deepEqual([await checkouts(), existsSync(asked)], [['a', 'b'], false]);
  }
  await koa('remove', 'https://github.com/own/b');
  assert.deepEqual([await checkouts(), (await saved()).packages], [['a'], [sources[0]]]);
});

test('a damaged lock is named', async () => {
  const { state } = koaDirs({}, home), lock = join(state, 'packages.lock');
  await mkdir(state, { recursive: true });
  await writeFile(lock, 'no database'.repeat(100));
  try { await assert.rejects(koa('update'), { message: `${lock}: file is not a database` }); } finally { await rm(lock); }
});
