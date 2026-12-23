import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { StoredEntry } from './koa-contract.ts';
import { xdgEnv } from './koa-fake-provider.ts';
import { koaDirs } from './koa-sdk.ts';

const root = realpathSync(mkdtempSync('/tmp/koa-context-')), dirs = koaDirs({}, root);
// pi writes its model store in the background, also after the last test.
process.on('exit', () => rmSync(root, { recursive: true, force: true }));
Object.assign(process.env, xdgEnv(root));
const { askTrust, idleCompactionDue, loadContext, resolveTrust } = await import('./koa-context.ts');
const { loadSdk } = await import('./koa-sdk.ts');

function files(dir: string, contents: Record<string, string>): string {
  for (const [name, content] of Object.entries(contents)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  return dir;
}
const skill = (name: string) => `---\nname: ${name}\ndescription: The skill ${name}\n---\nBody of ${name}.\n`;

test('context files, skills and templates; the project only when it is trusted; nothing is installed', async () => {
  files(dirs.config, {
    'settings.json': JSON.stringify({ packages: ['npm:absent-package'] }), 'AGENTS.md': 'user rules', 'SYSTEM.md': 'user system', 'APPEND_SYSTEM.md': 'user addition',
    'skills/mine/SKILL.md': skill('mine'), 'prompts/greet.md': 'Hello $1',
  });
  const cwd = files(join(root, 'project'), { 'AGENTS.md': 'project rules', '.pi/SYSTEM.md': 'project system', '.pi/skills/theirs/SKILL.md': skill('theirs') });
  const extra = files(join(root, 'extra'), { 'ko/SKILL.md': skill('ko') });
  const plan = { dirs, cwd, skillPaths: [extra] };
  const [trusted, untrusted] = [await loadContext({ ...plan, trusted: true }), await loadContext({ ...plan, trusted: false })];
  assert.deepEqual(trusted.files.map(({ content }) => content).filter(content => /rules/.test(content)), ['user rules', 'project rules']);
  assert.deepEqual([trusted.system, trusted.append, untrusted.system], ['project system', 'user addition', 'user system']);
  const own = (names: { name: string }[]) => names.map(({ name }) => name).filter(name => ['mine', 'theirs', 'ko'].includes(name)).sort();
  assert.deepEqual(own(trusted.skills), ['ko', 'mine', 'theirs']);
  assert.deepEqual(own(untrusted.skills), ['ko', 'mine']);
  assert.equal(trusted.expand('/greet Ada'), 'Hello Ada');
  assert.equal(trusted.expand('/skill:mine now'), `<skill name="mine" location="${join(dirs.config, 'skills/mine/SKILL.md')}">\nReferences are relative to ${join(dirs.config, 'skills/mine')}.\n\nBody of mine.\n</skill>\n\nnow`);
  for (const text of ['/skill:none', 'plain']) assert.equal(trusted.expand(text), text);
  assert.equal(existsSync(join(dirs.config, 'npm')), false);
});

test('trust: a grant, the store and the default, also when a project has only .koa/extensions', async () => {
  const dir = join(root, 'trust'), project = (name: string, file = '.pi/extensions/x.ts') => files(join(root, name), { [file]: '' }), warnings: string[] = [];
  const resolved = (cwd: string, granted?: string) => resolveTrust({ dirs: { ...dirs, config: dir }, cwd, ui: { notify: text => { warnings.push(text); } }, ...(granted ? { granted } : {}) });
  const trust = async (cwd: string, granted?: string) => {
    const { trusted, projects } = await resolved(cwd, granted);
    if (existsSync(join(cwd, '.koa'))) assert.deepEqual(projects, trusted ? [cwd] : []);
    return trusted;
  };
  const { ProjectTrustStore } = (await loadSdk()).pi, granted = project('granted');
  symlinkSync(granted, join(root, 'link'));
  assert.equal(await trust(granted, join(root, 'link')), true);
  const other = project('other'), own = project('own', '.koa/extensions/x.ts');
  for (const cwd of [other, own]) {
    assert.equal(await trust(cwd, join(root, 'gone')), false);
    const [warning, ...more] = warnings.splice(0);
    assert.deepEqual([warning.includes(cwd), warning.includes('run /trust'), /\bpi --/.test(warning), more], [true, true, false, []]);
    for (const [defaultProjectTrust, trusted] of [['always', true], ['never', false], ['ask', false]] as const) {
      files(dir, { 'settings.json': JSON.stringify({ defaultProjectTrust }) });
      assert.equal(await trust(cwd), trusted);
      assert.equal(warnings.splice(0).length, defaultProjectTrust === 'ask' ? 1 : 0);
    }
    for (const decision of [false, true]) {
      new ProjectTrustStore(dir).set(cwd, decision);
      assert.equal(await trust(cwd, cwd), decision);
    }
  }
  // Only a decision, a grant or a policy for something that is there goes on to a subagent.
  const nothing = files(join(root, 'nothing'), { 'a.txt': '' });
  assert.deepEqual([(await resolved(nothing)).grants, (await resolved(nothing, nothing)).grants, (await resolved(own)).grants], [false, true, true]);
  assert.equal(await trust(files(join(root, 'empty'), { 'a.txt': '' })), true);
  assert.deepEqual([warnings, new ProjectTrustStore(dir).get(granted)], [[], null]);
});

test('trust: each directory from the repository down has its own decision, and /trust asks for the outermost one', async t => {
  const dir = join(root, 'nested-trust'), repository = realpathSync(files(join(root, 'nested'), { '.git/HEAD': '', '.koa/extensions/a.ts': '', 'sub/.koa/extensions/a.ts': '', 'sub/deep/a.txt': '' })), sub = join(repository, 'sub'), deep = join(sub, 'deep');
  t.after(() => rmSync(repository, { recursive: true, force: true }));
  const warnings: string[] = [], at = { ...dirs, config: dir }, trust = async (cwd = deep, granted?: string) => (await resolveTrust({ dirs: at, cwd, ui: { notify: text => { warnings.push(text); } }, ...(granted ? { granted } : {}) })).projects;
  const store = new (await loadSdk()).pi.ProjectTrustStore(dir), asked: string[] = [], ask = (cwd: string) => askTrust({ dirs: at, cwd, ui: { select: async title => { asked.push(title.split('\n')[1]); return 'Trust'; }, notify() {} } });
  mkdirSync(dir, { recursive: true });
  assert.deepEqual([await trust(), warnings.splice(0).map(text => text.includes(`of ${sub} `))], [[], [false, true]]);
  assert.deepEqual([await trust(deep, deep), warnings], [[repository, sub], []]);
  store.set(sub, false);
  assert.deepEqual([await trust(deep, deep), warnings], [[repository], []]);
  await ask(deep);
  assert.deepEqual([asked, await trust(), warnings], [[repository], [repository], []]);
  symlinkSync(deep, join(root, 'nested-link'));
  assert.deepEqual(await trust(join(root, 'nested-link')), [repository]);
  await ask(deep);
  assert.deepEqual([asked.at(-1), await trust()], [deep, [repository]]);
});

test('an idle session compacts when memory covers it, and reads the store only then', async () => {
  const { SettingsManager } = (await loadSdk()).pi, reads: string[] = [];
  const memory = (values: object) => SettingsManager.inMemory(values);
  const settings = (idle: object) => memory({ 'idle-compact': idle, compaction: { keepRecentTokens: 100 } });
  const message = (id: number, length: number): StoredEntry => ({ type: 'message', id: String(id), parentId: null, timestamp: '', message: { role: 'user', content: 'x'.repeat(length), timestamp: 0 } });
  const observed = (upTo: string): StoredEntry => ({ type: 'custom', id: '9', parentId: null, timestamp: '', customType: 'om.observations.recorded', data: { coversUpToId: upTo } });
  const due = (change: Partial<Parameters<typeof idleCompactionDue>[0]> = {}, ledger = [observed('2'), observed('5')]) => idleCompactionDue({
    now: 31 * 60_000, lastAssistant: 0, tokens: 50_000, settings: settings({ idleMinutes: 30 }), ...change,
    store: { ledger: async () => { reads.push('ledger'); return ledger; }, since: async id => { reads.push(`since ${id}`); return [message(5, 4000), message(6, 200)]; } },
  });
  assert.equal(await due(), true);
  assert.deepEqual(reads.splice(0), ['ledger', 'since 5']);
  for (const change of [{ now: 29 * 60_000 }, { tokens: 100 }, { tokens: null }, { lastAssistant: undefined }, { settings: settings({ enabled: false, idleMinutes: 1 }) }, { settings: settings({}) }]) assert.equal(await due(change), false);
  assert.deepEqual(reads, []);
  assert.equal(await due({}, []), false);
  assert.equal(await due({ settings: memory({ 'idle-compact': { idleMinutes: 30 }, compaction: { keepRecentTokens: 40 } }) }), false);
});
