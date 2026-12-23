import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';

const SECRET = 'MARKER-of-a-login';
type Files = Record<string, string>;

async function put(root: string, files: Files) {
  for (const [name, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), text, { mode: 0o644 });
  }
}

// Each file with its mode and text, and each directory with its mode.
async function treeOf(root: string): Promise<Record<string, string>> {
  const names = (await readdir(root, { recursive: true })).sort(), tree: Record<string, string> = {};
  for (const name of names) {
    const path = join(root, name), at = await lstat(path), { mode } = at;
    tree[name] = `${(mode & 0o777).toString(8)}${at.isDirectory() ? '' : ` ${at.isSymbolicLink() ? 'link' : mode & 0o400 ? await readFile(path, 'utf8') : 'closed'}`}`;
  }
  return tree;
}

const steps = (output: string) => output.split('\n').filter(line => /^(write|add|copy|move|keep|note) /.test(line));

async function fixture(t: TestContext, files: Files) {
  const home = await mkdtemp('/tmp/koa-migrate-'), bin = join(home, 'bin'), agent = join(home, '.pi/agent');
  t.after(() => rm(home, { recursive: true, force: true }));
  await put(agent, { 'auth.json': SECRET, 'mcp-auth.json': SECRET, ...files });
  for (const name of ['auth.json', 'mcp-auth.json']) await chmod(join(agent, name), 0);
  await mkdir(bin);
  // The table of the processes is the test's own.
  const program = (name: string, script: string) => writeFile(join(bin, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  const processes = (...lines: string[]) => program('ps', `/bin/cat <<'END'\n${lines.join('\n')}\nEND`);
  await processes('  1 /sbin/launchd', '  7 node /tmp/x/share/koa-durable/server.js', '  8 node /private/tmp/x/share/koa-durable/server.js');
  const path = { value: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin` };
  const migrate = async (...args: string[]) => {
    const child = spawn(process.execPath, [join(import.meta.dirname, 'scripts/migrate.ts'), ...args], { env: { HOME: home, PATH: path.value }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', bytes => { output += bytes; });
    child.stderr.on('data', bytes => { output += bytes; });
    const [code] = await once(child, 'close');
    assert.ok(!output.includes('MARKER'), output);
    return { code, output };
  };
  return { home, bin, agent, path, program, processes, migrate, koa: { config: join(home, '.config/koa'), state: join(home, '.local/state/koa'), cache: join(home, '.cache/koa') } };
}

test('the dry run writes nothing, --apply makes the directories of koa, and a second --apply changes nothing', async t => {
  const f = await fixture(t, {
    'settings.json': JSON.stringify({ theme: 'dark', packages: ['npm:a', 'npm:b'], koa: { key: 'MARKER' } }), 'koa-durable/settings.json': JSON.stringify({ packages: ['npm:c'] }),
    'models.json': '{"key":"MARKER"}', 'mcp.json': '{}', 'trust.json': '{"/x":false}', 'AGENTS.md': 'agents', 'claude-bridge.json': 'bridge', 'models-store.json': 'store',
    'skills/one/SKILL.md': 'skill', 'extensions/pi-web-search.ts': 'search', 'extensions/pi-idle-compact.ts': 'idle', 'extensions/pi-minimalist.ts': 'mini', 'npm/node_modules/a/edited.js': 'edit',
    'claude-bridge/sessions/1': 'bridge session', 'git/x/y': 'git', 'sessions/old.jsonl': 'pi', 'koa-durable/import/x.ts': 'import',
    'koa-durable/sessions/--p--/1.sqlite': 'db', 'koa-durable/sessions/--p--/1.sqlite-wal': 'wal', 'koa-durable/agents/--p--/2.sqlite': 'child', 'koa-durable/runs/r/out': 'run',
  });
  await chmod(join(f.agent, 'koa-durable/runs'), 0o700);
  const before = await treeOf(f.home), dry = await f.migrate();
  assert.equal(dry.code, 0, dry.output);
  assert.deepEqual(await treeOf(f.home), before);
  const applied = await f.migrate('--apply');
  assert.equal(applied.code, 0, applied.output);
  assert.match(applied.output, /\nSign in with \/login in koa-durable\.\n$/);
  assert.deepEqual(steps(dry.output), steps(applied.output));
  assert.deepEqual(await treeOf(f.koa.config), {
    'AGENTS.md': '644 agents', 'claude-bridge': '755', 'claude-bridge/sessions': '755', 'claude-bridge/sessions/1': '644 bridge session', 'claude-bridge.json': '644 bridge',
    'extensions': '755', 'extensions/pi-web-search.ts': '644 search', 'mcp.json': '600 {}', 'models.json': '600 {"key":"MARKER"}',
    'npm': '755', 'npm/node_modules': '755', 'npm/node_modules/a': '755', 'npm/node_modules/a/edited.js': '644 edit',
    'settings.json': `600 ${JSON.stringify({ theme: 'dark', packages: ['npm:c'], koa: { key: 'MARKER' } }, null, 2)}\n`,
    'skills': '755', 'skills/one': '755', 'skills/one/SKILL.md': '644 skill', 'trust.json': '644 {"/x":false}',
  });
  assert.equal((await lstat(f.koa.config)).mode & 0o777, 0o700);
  assert.deepEqual(await treeOf(f.koa.state), {
    'agents': '755', 'agents/--p--': '755', 'agents/--p--/2.sqlite': '644 child', 'runs': '700', 'runs/r': '755', 'runs/r/out': '644 run',
    'sessions': '755', 'sessions/--p--': '755', 'sessions/--p--/1.sqlite': '644 db', 'sessions/--p--/1.sqlite-wal': '644 wal',
  });
  assert.deepEqual(await treeOf(f.koa.cache), { 'models-store.json': '644 store' });
  const moved = /^\.pi\/agent\/koa-durable\/(sessions|agents|runs)(\/|$)/, after = await treeOf(f.home);
  assert.deepEqual(Object.fromEntries(Object.entries(after).filter(([name]) => name.startsWith('.pi/'))), Object.fromEntries(Object.entries(before).filter(([name]) => name.startsWith('.pi/') && !moved.test(name))));
  const again = await f.migrate('--apply');
  assert.equal(again.code, 0, again.output);
  assert.deepEqual(steps(again.output).filter(line => !line.startsWith('keep ')), []);
  assert.deepEqual(await treeOf(f.home), after);
});

test('a merge moves the files of a database together, and none of them when the target has the database', async t => {
  const at = 'koa-durable/sessions/--p--', f = await fixture(t, {
    [`${at}/same.sqlite`]: 'old', [`${at}/same.sqlite-wal`]: 'old wal', [`${at}/new.sqlite`]: 'db', [`${at}/new.sqlite-wal`]: 'wal', [`${at}/new.sqlite.lock`]: '', 'koa-durable/sessions/--q--/3.sqlite': 'q',
  });
  await put(f.koa.state, { 'sessions/--p--/same.sqlite': 'kept' });
  const { code, output } = await f.migrate('--apply');
  assert.equal(code, 0, output);
  assert.match(output, /^keep .*same\.sqlite/m);
  assert.deepEqual(await treeOf(join(f.koa.state, 'sessions')), {
    '--p--': '755', '--p--/new.sqlite': '644 db', '--p--/new.sqlite-wal': '644 wal', '--p--/new.sqlite.lock': '644 ', '--p--/same.sqlite': '644 kept', '--q--': '755', '--q--/3.sqlite': '644 q',
  });
  assert.deepEqual(await treeOf(join(f.agent, 'koa-durable/sessions')), { '--p--': '755', '--p--/same.sqlite': '644 old', '--p--/same.sqlite-wal': '644 old wal' });
});

test('a koa that runs and a file that a process holds refuse both runs, which print the steps and change nothing', async t => {
  const f = await fixture(t, { 'koa-durable/sessions/--p--/1.sqlite': 'db' }), file = join(f.agent, 'koa-durable/sessions/--p--/1.sqlite');
  const holder = spawn('/bin/sh', ['-c', 'exec 3<"$1"; echo open; read line', 'sh', file], { stdio: ['pipe', 'pipe', 'inherit'] }), closed = once(holder, 'close');
  t.after(() => { holder.stdin.destroy(); return closed; });
  await once(holder.stdout, 'data');
  await f.processes('  4711 node --enable-source-maps /opt/k/share/koa-durable/server.js --x');
  const before = await treeOf(f.home);
  for (const args of [[], ['--apply']]) {
    const { code, output } = await f.migrate(...args);
    assert.equal(code, 1, output);
    for (const text of [/^move /m, /Use \/quit in each pane/, /process 4711 runs \/opt\/k\/share\/koa-durable\/server\.js/, new RegExp(`process ${holder.pid} has .*1\\.sqlite open`)]) assert.match(output, text);
    assert.deepEqual(await treeOf(f.home), before);
  }
});

const RUNNING = '4711 node /opt/k/share/koa-durable/server.js';

test('a koa that starts during the copies stops the script before it moves a session', async t => {
  const f = await fixture(t, { 'AGENTS.md': 'agents', 'koa-durable/sessions/--p--/1.sqlite': 'db' });
  await f.program('ps', `if [ -e "$0.asked" ]; then echo '${RUNNING}'; else : > "$0.asked"; fi`);
  const { code, output } = await f.migrate('--apply');
  assert.equal(code, 1, output);
  for (const text of [/The copies are done, and nothing moved/, /Use \/quit in each pane/, /process 4711 runs/]) assert.match(output, text);
  assert.doesNotMatch(output, /^move |Sign in/m);
  assert.deepEqual([await treeOf(f.koa.config), (await lstat(join(f.agent, 'koa-durable/sessions/--p--/1.sqlite'))).isFile()], [{ 'AGENTS.md': '644 agents' }, true]);
  await assert.rejects(lstat(f.koa.state), { code: 'ENOENT' });
});

test('settings that koa made first get only the keys that they do not have', async t => {
  const f = await fixture(t, { 'settings.json': JSON.stringify({ deviceId: 'MARKER old', defaultModel: 'm', koa: { a: 'MARKER' } }), 'koa-durable/settings.json': JSON.stringify({ packages: ['npm:c'] }) }), own = { deviceId: 'new', koa: { b: 1 } };
  await put(f.koa.config, { 'settings.json': JSON.stringify(own) });
  const before = await treeOf(f.home), dry = await f.migrate();
  assert.deepEqual(await treeOf(f.home), before);
  const { code, output } = await f.migrate('--apply'), after = await treeOf(f.home);
  assert.equal(code, 0, output);
  assert.deepEqual(steps(output), steps(dry.output));
  assert.match(output, /^add {4}to .*settings\.json: defaultModel, packages$/m);
  assert.deepEqual(await treeOf(f.koa.config), { 'settings.json': `600 ${JSON.stringify({ ...own, defaultModel: 'm', packages: ['npm:c'] }, null, 2)}\n` });
  assert.match((await f.migrate('--apply')).output, /^keep .*settings\.json/m);
  assert.deepEqual(await treeOf(f.home), after);
});

test('a relative path in the settings keeps its file, which pi read from its own directory', async t => {
  const f = await fixture(t, {
    'settings.json': JSON.stringify({ extensions: ['./extensions/x.ts', '../mine/y.ts', '!**/z.ts', '/abs/a.ts'], skills: ['./other/skill'] }),
    'koa-durable/settings.json': JSON.stringify({ packages: ['npm:c', '../../pack', { source: './pack', extensions: ['./x.ts'] }] }),
  });
  await f.migrate('--apply');
  assert.deepEqual(JSON.parse(await readFile(join(f.koa.config, 'settings.json'), 'utf8')), {
    extensions: ['./extensions/x.ts', join(f.home, '.pi/mine/y.ts'), '!**/z.ts', '/abs/a.ts'], skills: [join(f.agent, 'other/skill')],
    packages: ['npm:c', join(f.home, 'pack'), { source: join(f.agent, 'pack'), extensions: ['./x.ts'] }],
  });
});

test('no lsof, and a directory of sessions that is a link, stop the script before it changes something', async t => {
  const f = await fixture(t, { 'AGENTS.md': 'agents', 'koa-durable/sessions/--p--/1.sqlite': 'db' }), sessions = join(f.agent, 'koa-durable/sessions');
  const refused = async (reason: RegExp) => {
    const before = await treeOf(f.home), { code, output } = await f.migrate('--apply');
    assert.equal(code, 1, output);
    assert.match(output, reason);
    assert.deepEqual(await treeOf(f.home), before);
  };
  const { value } = f.path;
  f.path.value = f.bin;
  await refused(/lsof is not on PATH/);
  f.path.value = value;
  await rename(sessions, join(f.home, 'elsewhere'));
  await symlink(join(f.home, 'elsewhere'), sessions);
  await refused(/sessions is a link/);
});

test('a warning of lsof does not stop the script', async t => {
  const f = await fixture(t, { 'koa-durable/sessions/--p--/1.sqlite': 'db' });
  await f.program('lsof', `case " $* " in *" -w "*) ;; *) echo 'lsof: WARNING: cannot stat a file system' >&2 ;; esac; exit 1`);
  const { code, output } = await f.migrate('--apply');
  assert.equal(code, 0, output);
});

test('the run after a cut one completes its copy and its database, and leaves a database with a file in both directories', async t => {
  const at = 'koa-durable/sessions/--p--', f = await fixture(t, { 'npm/a.js': 'a', [`${at}/cut.sqlite`]: 'db', [`${at}/both.sqlite`]: 'db', [`${at}/both.sqlite-wal`]: 'old wal' });
  await put(f.koa.config, { '.npm.migrate/half.js': 'half' });
  await put(f.koa.state, { 'sessions/--p--/cut.sqlite-wal': 'wal', 'sessions/--p--/both.sqlite-wal': 'new wal' });
  const { code, output } = await f.migrate('--apply');
  assert.equal(code, 0, output);
  assert.deepEqual(await treeOf(join(f.koa.state, 'sessions')), { '--p--': '755', '--p--/both.sqlite-wal': '644 new wal', '--p--/cut.sqlite': '644 db', '--p--/cut.sqlite-wal': '644 wal' });
  assert.deepEqual(await treeOf(join(f.agent, at)), { 'both.sqlite': '644 db', 'both.sqlite-wal': '644 old wal' });
  assert.deepEqual(await treeOf(f.koa.config), { 'npm': '755', 'npm/a.js': '644 a' });
  assert.match(output, /^keep .*both\.sqlite .*both\.sqlite-wal/m);
});

test('only a node that runs the program of koa counts, not a command that names its file', async t => {
  const f = await fixture(t, { 'AGENTS.md': 'agents' }), server = '/opt/k/share/koa-durable/server.js';
  await f.processes(`  11 /bin/bash -c node --enable-source-maps ${server}`, `  12 bash -c /opt/bin/node ${server} --x`, `  13 vim ${server}`, `  14 node /x/other.js ${server}`, `  15 node --enable-source-maps ${server}.map`);
  const { code, output } = await f.migrate();
  assert.equal(code, 0, output);
  const real = [`node --enable-source-maps ${server} --ko-browser`, `/opt/homebrew/bin/node --require /opt/k/bin/../share/koa-durable/start.cjs --enable-source-maps /opt/k/bin/../share/koa-durable/server.js`, `/Users/a b/bin/node --require /a b/start.cjs --max-old-space-size=9 ${server} --ko-host=/x`, `node ${server}`];
  await f.processes(...real.map((command, i) => `  ${21 + i} ${command}`));
  const refused = await f.migrate();
  assert.equal(refused.code, 1, refused.output);
  assert.deepEqual([...refused.output.matchAll(/process (\d+) runs/g)].map(([, pid]) => pid), ['21', '22', '23', '24']);
});
