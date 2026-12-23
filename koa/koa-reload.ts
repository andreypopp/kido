import { createHash, randomUUID } from 'node:crypto';
import { realpathSync, type Dirent } from 'node:fs';
import { lstat, opendir, stat } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { which } from './koa-child.ts';
import { output } from './koa-complete.ts';
import { resolveTrust } from './koa-context.ts';
import type { Dirs, Problem } from './koa-contract.ts';
import { read } from './koa-file.ts';
import { nativePlaces } from './koa-native.ts';
import { sourcesOf } from './koa-plugins.ts';
import { programName, type Sdk } from './koa-sdk.ts';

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

export async function reloadId({ library, dirs, cwd, env, current }: { library: Pick<Sdk, 'pi' | 'settings'>; dirs: Dirs; cwd: string; env: NodeJS.ProcessEnv; current: string | undefined }): Promise<string> {
  const launcher = which(programName, env.PATH ?? '', cwd);
  const build = launcher && read(join(dirname(realpathSync(launcher)), '..', 'share', programName, 'build.json'));
  if (!build) return randomUUID();
  // Nothing of a project without trust is read: its git configuration can name a program.
  const { trusted, projects } = await resolveTrust({ dirs, cwd }), hash = createHash('sha256').update(build).update(JSON.stringify([trusted, projects]));
  for (const file of ['settings.json', 'mcp.json', 'models.json'].map(name => join(dirs.config, name))) hash.update(`\0${file}\0${read(file) ?? ''}`);
  const settingsManager = library.settings({ dirs, cwd, trusted });
  const manager = new library.pi.DefaultPackageManager({ cwd, agentDir: dirs.config, settingsManager }), { extensions } = await manager.resolve(async () => 'skip');
  // koa runs of these only the bridge, and names those of the project in a warning.
  const sources = sourcesOf(extensions), entries = Map.groupBy([...sources.filter(({ kind }) => kind === 'bridge'), ...nativePlaces({ manager, dirs, cwd, projects })], ({ root }) => root);
  hash.update(JSON.stringify(sources.filter(({ kind }) => kind === 'project').map(({ name }) => name).sort()));
  const budget: Budget = { walked: 0, listed: 0, git: which('git', env.PATH ?? '', cwd), env, signal: AbortSignal.timeout(GIT_MS) };
  for (const [root, found] of entries) {
    const files = await stamps(root, found.map(({ path }) => path), budget);
    if (!files) return randomUUID();
    for (const line of files) hash.update(`\0${line}`);
  }
  const id = hash.digest('hex').slice(0, 40);
  return id === current ? `${id}-${randomUUID().slice(0, 8)}` : id;
}
