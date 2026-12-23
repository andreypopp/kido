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
const { idleCompactionDue, loadContext, resolveTrust } = await import('./koa-context.ts');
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

test('trust: a grant, a handler, the store and the default, with no question', async () => {
  process.env.PI_OFFLINE = '1';
  const dir = join(root, 'trust');
  files(dir, { 'extensions/trust.ts': `globalThis.trustLoads = (globalThis.trustLoads ?? 0) + 1;
export default pi => pi.on('project_trust', ({ cwd }) => { if (cwd.endsWith('broken')) throw new Error('no idea'); return { trusted: cwd.endsWith('handled') ? 'yes' : cwd.endsWith('refused') ? 'no' : 'undecided' }; });` });
  const project = (name: string) => files(join(root, name), { '.pi/extensions/x.ts': 'export default () => {};' });
  const asked: string[] = [], errors: string[] = [];
  const ui = { select: async (title: string) => { asked.push(title); return undefined; }, notify: (text: string) => { errors.push(text); } };
  const trust = (cwd: string, granted?: string) => resolveTrust({ dirs: { ...dirs, config: dir }, cwd, ui, ...(granted ? { granted } : {}) });
  const granted = project('granted');
  symlinkSync(granted, join(root, 'link'));
  assert.equal(await trust(granted, join(root, 'link')), true);
  const other = project('other'), undecided = () => errors.splice(0).filter(text => text.includes('you did not decide'));
  assert.equal(await trust(other, join(root, 'gone')), false);
  const [warning, ...more] = undecided();
  assert.deepEqual([warning.includes(other), warning.includes(`pi --agent-dir ${dir}`), more], [true, true, []]);
  for (const [defaultProjectTrust, trusted] of [['always', true], ['never', false], ['ask', false]] as const) {
    files(dir, { 'settings.json': JSON.stringify({ defaultProjectTrust }) });
    assert.equal(await trust(other), trusted);
    assert.equal(undecided().length, defaultProjectTrust === 'ask' ? 1 : 0);
    assert.equal(await trust(project('handled')), true);
    assert.equal(await trust(project('refused')), false);
  }
  assert.equal(await trust(files(join(root, 'empty'), { 'a.txt': '' })), true);
  const { ProjectTrustStore } = (await loadSdk()).pi;
  const no = project('no');
  new ProjectTrustStore(dir).set(no, false);
  assert.equal(await trust(no), false);
  assert.deepEqual(undecided(), [], 'a decision gives no warning');
  const broken = project('broken');
  new ProjectTrustStore(dir).set(broken, true);
  assert.equal(await trust(broken), true);
  assert.deepEqual(asked, []);
  assert.match(errors.join(), /trust\.ts.*no idea/);
  assert.equal(new ProjectTrustStore(dir).get(granted), null);
  assert.equal(Reflect.get(globalThis, 'trustLoads'), 1);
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
