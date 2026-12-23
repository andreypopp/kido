import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { importWithPi, loadBridge, type Bridge } from './koa-bridge.ts';
import type { Dirs, LoadPlugins, Memory, NativeSource, Notice, Plugins, Problem } from './koa-contract.ts';
import { BRIDGE, koaEntries, loadNative, manifest, MEMORY, nativePlaces } from './koa-native.ts';
import { koaSettings, loadSdk, piCommand, programName, shellCommand, type Sdk } from './koa-sdk.ts';
import { errorText, isRecord } from './text.ts';

// One module of each serves all agents of the host.
let bridge: { path: string; loaded: Promise<Bridge>; value?: Bridge } | undefined, memory: Promise<Memory> | undefined;

// koa/koa-native.ts tells of a broken package.json.
const readable = (directory: string): ReturnType<typeof manifest> => { try { return manifest(directory); } catch { return undefined; } };

type Resource = Awaited<ReturnType<InstanceType<Sdk['pi']['DefaultPackageManager']>['resolve']>>['extensions'][number];
// A file is of a package when the package lists it, and not above its .pi: a guard in the repository of the bridge is not the bridge.
function packageOf(path: string, { packageRoot, baseDir }: Resource['metadata']): { root: string; name: string; version: string } | undefined {
  let root = packageRoot ?? dirname(path);
  while (root !== packageRoot && !existsSync(join(root, 'package.json'))) { if (root === baseDir || root === dirname(root)) return undefined; root = dirname(root); }
  const { name, version, pi } = readable(root) ?? {};
  const lists = root === packageRoot || isRecord(pi) && Array.isArray(pi.extensions) && pi.extensions.some(entry => resolve(root, String(entry)) === path);
  return lists && typeof name === 'string' ? { root, name, version: typeof version === 'string' ? version : 'of an unknown version' } : undefined;
}

type Source = Resource & { name: string; version: string; root: string; kind: 'memory' | 'bridge' | 'project' | 'other' };   // project: an extension for pi of the project
// What the settings and the directories of pi name.
export const sourcesOf = (resources: readonly Resource[]): Source[] => resources.filter(({ enabled }) => enabled).map((resource): Source => {
  const { path, metadata } = resource, own = packageOf(path, metadata), file = basename(path, extname(path));
  return {
    ...resource, name: own?.name ?? (file === 'index' ? basename(dirname(path)) : file), version: own?.version ?? '', root: own?.root ?? dirname(path),
    kind: own?.name === MEMORY ? 'memory' : own?.name === BRIDGE ? 'bridge' : metadata.origin === 'top-level' && metadata.scope === 'project' ? 'project' : 'other',
  };
});

// A path of the user is not a package to install. koa installs only for all projects.
const toInstall = (dirs: Dirs, { source, scope }: { source: string; scope: 'user' | 'project' }): string =>
  /^(?:npm|git|https?|ssh):/.test(source) ? ` To install it: ${scope === 'project' ? piCommand(dirs, 'install', '-l', source) : shellCommand(programName, 'install', source)}` : '';

const guarding = (found: { scope: string } | undefined): Pick<Problem, 'guards' | 'level'> => found?.scope === 'project' ? { guards: true, level: 'error' } : {};

// For a source that is not installed, so it has no package.json that gives the name.
const namesMemory = (source: string): boolean => /^npm:pi-observational-memory(@|$)|^(git|https?|ssh):.*[/:]pi-observational-memory(\.git)?\/?([@#]|$)/.test(source);
const skipped = (what: string): string => `The memory is a part of koa, so koa does not load ${what}.`;
const skippedPackage = ({ source, scope }: { source: string; scope: string }): string => scope === 'project' ? skipped(`${source} of the settings of this project`)
  : `${skipped(`${source} of your settings`)} To remove it: ${shellCommand(programName, 'remove', source)}`;

type Found = { bridges: Source[]; piOnly: string[]; problems: Problem[]; notices: Notice[] };
// What the settings and the directories of pi name. Of all that only pi-claude-bridge loads here, and the user hears once of each other one.
async function findSources(sdk: Sdk, dirs: Dirs, manager: InstanceType<Sdk['pi']['DefaultPackageManager']>): Promise<Found> {
  const problems: Problem[] = [], bridges: Source[] = [], piOnly: string[] = [], notices = new Set<string>();
  // pi does not ask about a local path, or about any package with PI_OFFLINE.
  const configured = manager.listConfiguredPackages(), absent = configured.filter(({ installedPath }) => !installedPath);
  for (const found of absent) if (namesMemory(found.source)) notices.add(skippedPackage(found)); else problems.push({ path: found.source, message: `The package ${found.source} that the settings name is not installed. koa does not load it.${toInstall(dirs, found)}`, ...guarding(found) });
  const { extensions } = await manager.resolve(async source => {
    const found = configured.find(one => one.source === source);
    if (found && namesMemory(source)) notices.add(skippedPackage(found));
    else if (!absent.some(one => one.source === source)) problems.push({ path: source, message: `The version of ${source} that the settings name is not installed. koa does not load it.${found ? toInstall(dirs, found) : ''}`, ...guarding(found) });
    return 'skip';
  });
  // With PI_OFFLINE, pi loads another version than the one that the settings name, and does not say so.
  if (sdk.offline()) for (const found of configured) {
    const { source, installedPath } = found, wanted = /^npm:@?[^@]+@(\d[\w.+-]*)$/.exec(source)?.[1], version = installedPath && readable(installedPath)?.version;
    if (!wanted || !version || version === wanted) continue;
    if (namesMemory(source)) notices.add(skippedPackage(found)); else problems.push({ path: source, message: `The settings name ${source}, but version ${version} is installed. koa loads that version, because PI_OFFLINE is set.${toInstall(dirs, found)}`, ...guarding(found) });
  }
  for (const found of sourcesOf(extensions)) {
    const { path, name, kind, metadata: { origin, scope, source, packageRoot } } = found;
    if (packageRoot && !readable(packageRoot)) continue;
    if (kind === 'memory') notices.add(origin === 'package' ? skippedPackage({ source, scope }) : skipped(path));
    else if (kind === 'bridge') bridges.push(found);
    else if (kind === 'project') piOnly.push(name);
    else if (packageRoot && !koaEntries(packageRoot)) notices.add(`koa does not load ${source}: it is a package for pi. A package for koa has "koa": { "extensions": [...] } in its package.json.`);
    // koa/koa-native.ts loads the files of this directory.
    else if (!packageRoot && relative(join(dirs.config, 'extensions'), path).startsWith('..')) notices.add(`koa does not load ${path}: the settings name it as an extension for pi. The extensions of koa are in ${join(dirs.config, 'extensions')}.`);
  }
  return { bridges, piOnly, problems, notices: [...notices].map(text => ({ text, level: 'info' })) };
}

// It is beside pi: koapp runs a checkout from its cache, which has no node_modules.
async function loadMemory(sdk: Sdk, dirs: Dirs): Promise<Memory> {
  const [entry = ''] = koaEntries(dirname(createRequire(join(sdk.pi.getPackageDir(), 'package.json')).resolve(`${MEMORY}/package.json`))) ?? [];
  const isMemory = (value: unknown): value is Memory => typeof value === 'function', value = await importWithPi(sdk, entry, dirs);
  if (!isMemory(value)) throw new Error('The file has no default export that is a function.');
  return value;
}

// A guard of the project for pi does nothing in koa, so the user must hear of it. It is no problem, because that stops a reload.
function unguarded(piOnly: readonly string[], native: readonly NativeSource[]): Notice[] {
  const missing = [...new Set(piOnly)].filter(name => !native.some(source => source.guards && source.name.replace(/^project:(?:.*\/)?/, '') === name));
  return missing.length ? [{ level: 'warning', text: `koa does not load the extensions of this project for pi: ${missing.join(', ')}. If one is a guard, it does not guard koa. To use one in koa, write it as .koa/extensions/NAME.ts.` }] : [];
}

export async function loadPlugins({ dirs, cwd, trusted, projects }: Parameters<LoadPlugins>[0]): Promise<Plugins> {
  const sdk = await loadSdk(), models = await sdk.modelRuntime(), settings = sdk.settings({ dirs, cwd, trusted });
  const manager = new sdk.pi.DefaultPackageManager({ cwd, agentDir: dirs.config, settingsManager: settings });
  const { bridges, piOnly, problems, notices } = await findSources(sdk, dirs, manager), found: { memory?: Memory } = {};
  for (const { path: given, version } of bridges) {
    const path = realpathSync(given);
    bridge ??= { path, loaded: loadBridge(sdk, { path, version }, dirs) };
    if (bridge.path !== path) { notices.push({ level: 'warning', text: `koa does not load ${given}: it runs the ${BRIDGE} of ${bridge.path}.` }); continue; }
    try { bridge.value = await bridge.loaded; } catch (error) { problems.push({ path: given, message: `${BRIDGE} ${version}: ${errorText(error)}`, level: 'error' }); }
  }
  const native = await loadNative(sdk, models, nativePlaces({ dirs, cwd, projects, manager }));
  problems.push(...native.problems);
  notices.push(...native.notices.map((text): Notice => ({ text, level: 'info' })), ...unguarded(piOnly, native.sources));
  if (koaSettings(settings).memory !== false) try { found.memory = await (memory ??= loadMemory(sdk, dirs)); } catch (error) { problems.push({ path: MEMORY, message: errorText(error) }); }
  return { models, problems, notices, native: native.sources, get bridge() { return bridge?.value; }, ...found };
}
