import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync, type Dirent } from 'node:fs';
import { lstat, opendir, stat } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { which } from './koa-child.ts';
import { output } from './koa-complete.ts';
import type { Problem } from './koa-contract.ts';
import { ownSettingsPath, programName, type Sdk } from './koa-sdk.ts';
import koSkill from './skills/ko/SKILL.md' with { type: 'text' };

const read = (file: string): string | undefined => { try { return readFileSync(file, 'utf8'); } catch { return undefined; } };

export function writeSkill(agentDir: string): string {
  const skills = join(agentDir, programName, 'skills'), file = join(skills, 'ko', 'SKILL.md');
  if (read(file) !== koSkill) {
    mkdirSync(dirname(file), { recursive: true });
    const temporary = `${file}.${randomUUID()}`;
    writeFileSync(temporary, koSkill);
    renameSync(temporary, file);
  }
  return skills;
}

export const newProblems = (found: readonly Problem[], present: readonly Problem[]): Problem[] => found.filter(({ path, message }) => !present.some(known => known.path === path && known.message === message));

const MAX_WALKED = 2000;                                // entries that a walk reads
const MAX_LISTED = 10_000;                              // files that git names
const GIT_MS = 3000;

type Budget = { walked: number; listed: number; git: string | undefined; env: NodeJS.ProcessEnv; signal: AbortSignal };

async function stamp(path: string): Promise<string> {
  const facts = await stat(path).catch(() => undefined);
  return facts ? `${path}:${facts.size}:${facts.mtimeMs}` : path;
}

// Undefined when the budget ends.
async function walk(root: string, budget: Budget): Promise<string[] | undefined> {
  const found = [root], open = [root];
  for (const directory of open) {
    const entries: Dirent[] = [];
    try {
      for await (const entry of await opendir(directory)) {
        if (++budget.walked > MAX_WALKED) return undefined;
        entries.push(entry);
      }
    } catch { continue; }
    for (const entry of entries.sort((a, b) => a.name < b.name ? -1 : 1)) {
      const path = join(directory, entry.name);
      if (!entry.isDirectory()) found.push(await stamp(path));
      else if (entry.name !== 'node_modules' && entry.name !== '.git') { found.push(path); open.push(path); }
    }
  }
  return found;
}

// The files of a checkout that git does not ignore. Undefined when git cannot tell.
async function listed(root: string, { git, env, signal }: Budget): Promise<string[] | undefined> {
  if (!git || !await lstat(join(root, '.git')).catch(() => undefined)) return undefined;
  const own = Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith('GIT_')));
  const names = await output(git, ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '.'],
    { ...own, GIT_OPTIONAL_LOCKS: '0', GIT_CEILING_DIRECTORIES: dirname(root) }, signal, root);
  return names && [...new Set(names.toString().split('\0').filter(name => name && !name.split('/').includes('node_modules')))].sort();
}

async function stamps(root: string, entries: readonly string[], budget: Budget): Promise<string[] | undefined> {
  const files = await listed(root, budget);
  if (!files) {
    const found = await walk(root, budget);
    return found && [...found, ...await Promise.all(entries.map(stamp))];
  }
  if ((budget.listed += files.length) > MAX_LISTED) return undefined;
  const found = [root];
  for (const name of files) {
    // A submodule, or a checkout that is not tracked, is one name.
    const path = resolve(root, name), facts = await lstat(path).catch(() => undefined);
    const nested = facts?.isDirectory() ? await stamps(path, [], budget) : [await stamp(path)];
    if (!nested) return undefined;
    found.push(...nested);
  }
  // Git ignores a built entry, and so the files beside it that it imports.
  const built = new Set<string>();
  for (const entry of entries) {
    const name = relative(root, entry), [top] = name.split(sep);
    if (!files.includes(name) && top && top !== name && top !== '..' && top !== 'node_modules') built.add(join(root, top));
    found.push(await stamp(entry));
  }
  for (const directory of built) {
    const more = await walk(directory, budget);
    if (!more) return undefined;
    found.push(...more);
  }
  return found;
}

export async function reloadId({ library, agentDir, cwd, env, current }: { library: Pick<Sdk, 'pi' | 'settings'>; agentDir: string; cwd: string; env: NodeJS.ProcessEnv; current: string | undefined }): Promise<string> {
  const launcher = which(programName, env.PATH ?? '', cwd);
  const build = launcher && read(join(dirname(realpathSync(launcher)), '..', 'share', programName, 'build.json'));
  if (!build) return randomUUID();
  const hash = createHash('sha256').update(build);
  for (const file of [join(agentDir, 'settings.json'), ownSettingsPath(agentDir), join(agentDir, 'mcp.json'), join(agentDir, 'models.json')]) hash.update(`\0${file}\0${read(file) ?? ''}`);
  const settingsManager = library.settings({ agentDir, cwd, trusted: false });
  const { extensions } = await new library.pi.DefaultPackageManager({ cwd, agentDir, settingsManager }).resolve(async () => 'skip');
  const entries = Map.groupBy(extensions, ({ path, metadata }) => metadata.packageRoot ?? dirname(path));
  const budget: Budget = { walked: 0, listed: 0, git: which('git', env.PATH ?? '', cwd), env, signal: AbortSignal.timeout(GIT_MS) };
  for (const [root, found] of entries) {
    const plugin = await stamps(root, found.map(({ path }) => path), budget);
    if (!plugin) return randomUUID();
    for (const line of plugin) hash.update(`\0${line}`);
  }
  const id = hash.digest('hex').slice(0, 40);
  return id === current ? `${id}-${randomUUID().slice(0, 8)}` : id;
}
