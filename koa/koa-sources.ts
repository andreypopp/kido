import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';
import type { DefaultPackageManager } from '@earendil-works/pi-coding-agent';
import type { Dirs, LoadPlugins, NativeSource, Notice, Problem } from './koa-contract.ts';
import { koaSettings, piCommand, programName, shellCommand, type Sdk } from './koa-sdk.ts';
import { errorText, isRecord } from './text.ts';

export const BRIDGE = 'pi-claude-bridge';
const MEMORY = 'pi-observational-memory';

// An extension of koa. refused: why koa does not take it.
export type Place = Pick<NativeSource, 'name' | 'path'> & { from: Exclude<NativeSource['from'], 'invocation'>; root: string; refused?: unknown };
type Where = Parameters<LoadPlugins>[0];
export type Sources = {
  memory: Place | undefined;                            // of koa's own copy; undefined: the user turned it off
  places: Place[];                                      // the others, in the order in which they keep a name
  bridges: { path: string; version: string; root: string }[];
  piOnly: string[];                                     // the names of the extensions for pi of the project
  problems: Problem[]; notices: Notice[];
};

function manifest(directory: string): Record<string, unknown> | undefined {
  const file = join(directory, 'package.json');
  if (!existsSync(file)) return undefined;
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    return isRecord(parsed) ? parsed : undefined;
  } catch (error) { throw Error(`its package.json is broken: ${errorText(error)}`); }
}

// For a second look: nativePlaces() tells of a broken package.json.
const readable = (directory: string): ReturnType<typeof manifest> => { try { return manifest(directory); } catch { return undefined; } };

// The entries of a package for koa, or undefined.
function koaEntries(directory: string): string[] | undefined {
  const koa = manifest(directory)?.koa;
  return isRecord(koa) && Array.isArray(koa.extensions) ? koa.extensions.map(entry => join(directory, String(entry))) : undefined;
}

// Also of something that koa cannot read: filesOf() then tells why.
function isPresent(path: string): boolean {
  try { return lstatSync(path, { throwIfNoEntry: false }) !== undefined; }
  catch (error) { return !(error instanceof Error && 'code' in error && error.code === 'ENOTDIR'); }
}

export function projectExtensionRoot(directory: string): string | undefined {
  const root = join(directory, '.koa/extensions');
  return isPresent(root) ? root : undefined;
}

// Each directory with extensions of the project, from its repository down to cwd, the outermost first. Without a repository, only the one of cwd.
export function projectExtensions(cwd: string): { directory: string; root: string; prefix: string }[] {
  const own = existsSync(cwd) ? realpathSync(cwd) : cwd, up = [own];
  while (!isPresent(join(up[0], '.git')) && dirname(up[0]) !== up[0]) up.unshift(dirname(up[0]));
  const directories = isPresent(join(up[0], '.git')) ? up : [own];
  return directories.flatMap(directory => {
    const root = projectExtensionRoot(directory), below = relative(directories[0], directory);
    return root ? [{ directory, root, prefix: `project:${below && `${below}/`}` }] : [];
  });
}

// Of something that is there, but that is not an extension of koa.
export class OtherKind extends Error {}
const ONLY = 'an extension of koa here is NAME.ts or NAME/index.ts.';

function filesOf(root: string, prefix: string, from: Place['from']): Place[] {
  if (!isPresent(root)) return [];
  const place = (name: string, path: string, refused?: unknown): Place[] => [{ name: prefix + name, path, root, from, ...(refused === undefined ? {} : { refused }) }];
  let entries: string[];
  try {
    if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) return place('extensions', root, new OtherKind('it is not a directory.'));
    entries = readdirSync(root);
  } catch (error) { return place('extensions', root, error); }
  return entries.filter(entry => !entry.startsWith('.') && entry !== 'node_modules' && !/\.(?:test|d)\.ts$/.test(entry)).sort().flatMap((entry): Place[] => {
    const path = join(root, entry), name = basename(entry, '.ts');
    try {
      const facts = statSync(path, { throwIfNoEntry: false });
      if (!facts) return place(name, path, new OtherKind('it is a link to nothing.'));
      if (!facts.isDirectory()) return entry.endsWith('.ts') ? place(name, path) : /\.(?:[cm]?[jt]s|[jt]sx)$/.test(entry) ? place(entry, path, new OtherKind(ONLY)) : [];
      const { name: own } = manifest(path) ?? {};
      if (own === MEMORY || own === BRIDGE) return from === 'project' ? place(entry, path, new OtherKind(`it is ${own}.`)) : [];
      return existsSync(join(path, 'index.ts')) ? place(entry, join(path, 'index.ts')) : place(entry, path, new OtherKind(ONLY));
    } catch (error) { return place(name, path, error); }
  });
}

// In the order in which they keep a name. projects: the directories of projectExtensions() that load.
function nativePlaces(configured: ReturnType<DefaultPackageManager['listConfiguredPackages']>, { dirs, cwd, projects }: Pick<Where, 'dirs' | 'cwd' | 'projects'>): Place[] {
  const packages = configured.flatMap(({ installedPath: root, scope: from, source }): Place[] => {
    if (root === undefined) return [];
    try {
      const entries = koaEntries(root), name = manifest(root)?.name ?? source;
      return name === MEMORY || name === BRIDGE ? [] : entries?.map(path => ({ name: `package:${name}${entries.length > 1 ? `/${relative(root, path).replace(/\.\w+$/, '')}` : ''}`, path, root, from })) ?? [];
    } catch (refused) { return [{ name: `package:${source}`, path: root, root, from, refused }]; }
  });
  return [
    ...projectExtensions(cwd).flatMap(({ directory, root, prefix }) => projects.includes(directory) ? filesOf(root, prefix, 'project') : []),
    ...packages.filter(({ from }) => from === 'project'), ...packages.filter(({ from }) => from === 'user'), ...filesOf(join(dirs.config, 'extensions'), 'file:', 'user'),
  ];
}

type Resource = Awaited<ReturnType<InstanceType<Sdk['pi']['DefaultPackageManager']>['resolve']>>['extensions'][number];
// A file is of a package when the package lists it, and not above its .pi: a guard in the repository of the bridge is not the bridge.
function packageOf(path: string, { packageRoot, baseDir }: Resource['metadata']): { root: string; name: string; version: string } | undefined {
  let root = packageRoot ?? dirname(path);
  while (root !== packageRoot && !existsSync(join(root, 'package.json'))) { if (root === baseDir || root === dirname(root)) return undefined; root = dirname(root); }
  const { name, version, pi } = readable(root) ?? {};
  const lists = root === packageRoot || isRecord(pi) && Array.isArray(pi.extensions) && pi.extensions.some(entry => resolve(root, String(entry)) === path);
  return lists && typeof name === 'string' ? { root, name, version: typeof version === 'string' ? version : 'of an unknown version' } : undefined;
}

// A path of the user is not a package to install. koa installs only for all projects.
const toInstall = (dirs: Dirs, { source, scope }: { source: string; scope: 'user' | 'project' }): string =>
  /^(?:npm|git|https?|ssh):/.test(source) ? ` To install it: ${scope === 'project' ? piCommand(dirs, 'install', '-l', source) : shellCommand(programName, 'install', source)}` : '';

// For a source that is not installed, so it has no package.json that gives the name.
const namesMemory = (source: string): boolean => /^npm:pi-observational-memory(@|$)|^(git|https?|ssh):.*[/:]pi-observational-memory(\.git)?\/?([@#]|$)/.test(source);
const skipped = (what: string): string => `The memory is a part of koa, so koa does not load ${what}.`;
const skippedPackage = ({ source, scope }: { source: string; scope: string }): string => scope === 'project' ? skipped(`${source} of the settings of this project`)
  : `${skipped(`${source} of your settings`)} To remove it: ${shellCommand(programName, 'remove', source)}`;

// The memory is beside pi: koapp runs a checkout from its cache, which has no node_modules.
function memoryPlace({ pi }: Pick<Sdk, 'pi'>): Place {
  const place = { name: 'observational-memory', path: MEMORY, root: MEMORY, from: 'koa' as const };
  try {
    const root = dirname(createRequire(join(pi.getPackageDir(), 'package.json')).resolve(`${MEMORY}/package.json`)), [path] = koaEntries(root) ?? [];
    if (!path) throw Error('its package.json names no extension for koa.');
    return { ...place, path, root };
  } catch (refused) { return { ...place, refused }; }
}

// What the settings and the directories give to koa in cwd. It loads nothing. Of the extensions for pi koa runs only pi-claude-bridge, and the user hears once of each other one.
export async function findSources(sdk: Pick<Sdk, 'pi' | 'settings' | 'offline'>, { dirs, cwd, trusted, projects }: Where): Promise<Sources> {
  const settingsManager = sdk.settings({ dirs, cwd, trusted }), manager = new sdk.pi.DefaultPackageManager({ cwd, agentDir: dirs.config, settingsManager }), configured = manager.listConfiguredPackages();
  const problems: Problem[] = [], bridges: Sources['bridges'] = [], piOnly: string[] = [], notices = new Set<string>(), absent = configured.filter(({ installedPath }) => !installedPath);
  const lacks = (found: Pick<typeof configured[number], 'source' | 'scope'>, message: string): void => {
    if (namesMemory(found.source)) notices.add(skippedPackage(found));
    else problems.push({ path: found.source, message: `${message}${toInstall(dirs, found)}`, ...(found.scope === 'project' ? { guards: true, level: 'error' } : {}) });
  };
  // pi does not ask about a local path, or about any package with PI_OFFLINE.
  for (const found of absent) lacks(found, `The package ${found.source} that the settings name is not installed. koa does not load it.`);
  const { extensions } = await manager.resolve(async source => {
    const found = configured.find(one => one.source === source) ?? { source, scope: 'user' };
    if (!absent.some(one => one.source === source)) lacks(found, `The version of ${source} that the settings name is not installed. koa does not load it.`);
    return 'skip';
  });
  // With PI_OFFLINE, pi loads another version than the one that the settings name, and does not say so.
  if (sdk.offline()) for (const found of configured) {
    const { source, installedPath } = found, wanted = /^npm:@?[^@]+@(\d[\w.+-]*)$/.exec(source)?.[1], version = installedPath && readable(installedPath)?.version;
    if (wanted && version && version !== wanted) lacks(found, `The settings name ${source}, but version ${version} is installed. koa loads that version, because PI_OFFLINE is set.`);
  }
  for (const { path, enabled, metadata } of extensions) {
    const { origin, scope, source, packageRoot } = metadata, own = packageOf(path, metadata), file = basename(path, extname(path));
    if (!enabled || packageRoot && !readable(packageRoot)) continue;
    if (own?.name === MEMORY) notices.add(origin === 'package' ? skippedPackage({ source, scope }) : skipped(path));
    else if (own?.name === BRIDGE) bridges.push({ path, version: own.version, root: own.root });
    else if (origin === 'top-level' && scope === 'project') piOnly.push(own?.name ?? (file === 'index' ? basename(dirname(path)) : file));
    else if (packageRoot && !koaEntries(packageRoot)) notices.add(`koa does not load ${source}: it is a package for pi. A package for koa has "koa": { "extensions": [...] } in its package.json.`);
    // filesOf() has the files of this directory.
    else if (!packageRoot && relative(join(dirs.config, 'extensions'), path).startsWith('..')) notices.add(`koa does not load ${path}: the settings name it as an extension for pi. The extensions of koa are in ${join(dirs.config, 'extensions')}.`);
  }
  return { memory: koaSettings(settingsManager).memory === false ? undefined : memoryPlace(sdk), places: nativePlaces(configured, { dirs, cwd, projects }), bridges, piOnly, problems, notices: [...notices].map(text => ({ text, level: 'info' })) };
}
