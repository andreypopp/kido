import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { DefaultPackageManager, ModelRuntime } from '@earendil-works/pi-coding-agent';
import type { RegistrySnapshot } from '@earendil-works/pi-durable';
import { createExtension, createNames, isExtension, type Agent, type Loaded } from './extension/host.ts';
import type { KoaExtension } from './extension/index.ts';
import type { Dirs, NativeSource, Plugins, Problem } from './koa-contract.ts';
import { koaRoot, type Sdk } from './koa-sdk.ts';
import { errorText, isRecord } from './text.ts';

export const MEMORY = 'pi-observational-memory', BRIDGE = 'pi-claude-bridge';

// refused: why koa does not take it as an extension.
type Place = Omit<NativeSource, 'extension'> & { root: string; refused?: unknown };

const modules = new Map<string, Promise<KoaExtension>>();
// The extension that registered a provider. One model runtime serves all agents of the host.
const owners = new Map<string, string>();

export function manifest(directory: string): Record<string, unknown> | undefined {
  const file = join(directory, 'package.json');
  if (!existsSync(file)) return undefined;
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    return isRecord(parsed) ? parsed : undefined;
  } catch (error) { throw Error(`its package.json is broken: ${errorText(error)}`); }
}

// The entries of a package for koa, or undefined.
export function koaEntries(directory: string): string[] | undefined {
  const koa = manifest(directory)?.koa;
  return isRecord(koa) && Array.isArray(koa.extensions) ? koa.extensions.map(entry => join(directory, String(entry))) : undefined;
}

// Also of something that koa cannot read: filesOf() then tells why.
function isPresent(path: string): boolean {
  try { return lstatSync(path, { throwIfNoEntry: false }) !== undefined; }
  catch (error) { return !(error instanceof Error && 'code' in error && error.code === 'ENOTDIR'); }
}

// Each directory with extensions of the project, from its repository down to cwd, the outermost first. Without a repository, only the one of cwd.
export function projectExtensions(cwd: string): { directory: string; root: string; prefix: string }[] {
  const own = existsSync(cwd) ? realpathSync(cwd) : cwd, up = [own];
  while (!isPresent(join(up[0], '.git')) && dirname(up[0]) !== up[0]) up.unshift(dirname(up[0]));
  const directories = isPresent(join(up[0], '.git')) ? up : [own];
  return directories.flatMap(directory => {
    const root = join(directory, '.koa/extensions'), below = relative(directories[0], directory);
    return isPresent(root) ? [{ directory, root, prefix: `project:${below && `${below}/`}` }] : [];
  });
}

// Of something that is there, but that is not an extension of koa.
class OtherKind extends Error {}
const ONLY = 'an extension of koa here is NAME.ts or NAME/index.ts.';

function filesOf(root: string, prefix: string, guards: boolean): Place[] {
  if (!isPresent(root)) return [];
  const place = (name: string, path: string, refused?: unknown): Place[] => [{ name: prefix + name, path, root, guards, ...(refused === undefined ? {} : { refused }) }];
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
      if (own === MEMORY || own === BRIDGE) return guards ? place(entry, path, new OtherKind(`it is ${own}.`)) : [];
      return existsSync(join(path, 'index.ts')) ? place(entry, join(path, 'index.ts')) : place(entry, path, new OtherKind(ONLY));
    } catch (error) { return place(name, path, error); }
  });
}

// In the order in which they keep a name. projects: the directories of projectExtensions() that load.
export function nativePlaces({ manager, dirs, cwd, projects }: { manager: Pick<DefaultPackageManager, 'listConfiguredPackages'>; dirs: Dirs; cwd: string; projects: readonly string[] }): Place[] {
  const packages = manager.listConfiguredPackages().flatMap(({ installedPath: root, scope, source }): Place[] => {
    if (root === undefined) return [];
    const guards = scope === 'project';
    try {
      const entries = koaEntries(root), name = manifest(root)?.name ?? source;
      return name === MEMORY || name === BRIDGE ? [] : entries?.map(path => ({ name: `package:${name}${entries.length > 1 ? `/${relative(root, path).replace(/\.\w+$/, '')}` : ''}`, path, root, guards })) ?? [];
    } catch (refused) { return [{ name: `package:${source}`, path: root, root, guards, refused }]; }
  });
  return [
    ...projectExtensions(cwd).flatMap(({ directory, root, prefix }) => projects.includes(directory) ? filesOf(root, prefix, true) : []),
    ...packages.filter(({ guards }) => guards), ...packages.filter(({ guards }) => !guards), ...filesOf(join(dirs.config, 'extensions'), 'file:', false),
  ];
}

const refusal = (name: string, error: unknown): string => `The extension ${name} did not load: ${errorText(error)}`;

async function importExtension(sdk: Pick<Sdk, 'pi'>, path: string): Promise<KoaExtension> {
  await import(pathToFileURL(join(koaRoot(sdk.pi), 'extension/hooks.ts')).href);
  const loaded: { default?: unknown } = await import(pathToFileURL(path).href), value = loaded.default;
  if (isExtension(value)) return value;
  throw typeof value === 'function' ? new OtherKind('it is an extension for pi. An extension of koa has extension() from koa:extension as its default export.') : Error('its default export is not extension() from koa:extension.');
}

export async function loadNative(sdk: Pick<Sdk, 'pi'>, models: ModelRuntime, places: readonly Place[]): Promise<{ sources: NativeSource[]; problems: Problem[]; notices: string[] }> {
  const sources: NativeSource[] = [], problems: Problem[] = [], notices: string[] = [];
  // An id that only models.json names is free: the user can change the models of an extension there.
  const { getBuiltinProviders } = await import('@earendil-works/pi-ai/providers/all'), present = new Set<string>([...getBuiltinProviders(), ...models.getRegisteredProviderIds()]);
  for (const { name, path: given, guards, refused } of places) {
    const fail = (message: string): void => { problems.push({ path: given, message, ...(guards ? { guards, level: 'error' as const } : {}) }); };
    try {
      if (refused !== undefined) throw refused;
      const path = realpathSync(given);
      if (sources.some(source => source.path === path)) continue;
      if (sources.some(source => source.name === name)) throw Error('another extension has its name.');
      const pending = modules.get(path) ?? importExtension(sdk, path);
      modules.set(path, pending);
      const extension = await pending, providers = Object.entries(extension.providers), taken = providers.map(([id]) => id).filter(id => owners.has(id) ? owners.get(id) !== path : present.has(id));
      if (taken.length && !guards) throw Error(`the provider ${taken[0]} exists already.`);
      // The hooks of a project must hold.
      for (const id of taken) fail(`The extension ${name} loaded without its provider ${id}, because that provider exists already.`);
      for (const [id, config] of providers) if (!taken.includes(id) && !owners.has(id)) { models.registerProvider(id, config); owners.set(id, path); }
      sources.push({ name, path, guards, extension });
    } catch (error) {
      if (error instanceof OtherKind && !guards) notices.push(`koa does not load ${given}: ${error.message}`); else fail(refusal(name, error));
    }
  }
  return { sources, problems, notices };
}

export type Guards = { sources: readonly NativeSource[]; problems: readonly Problem[] };
// A subagent gets the project extensions of its parent wherever it starts. sameProject: it has the trust of its parent for another worktree, so its own copy of a file counts.
export function withParent(own: Pick<Plugins, 'native' | 'problems'>, parent: Guards | undefined, sameProject: boolean): { native: NativeSource[]; problems: Problem[]; guards: Guards } {
  const inherited = parent?.sources ?? [], named = (source: NativeSource): NativeSource => ({ ...source, name: `parent:${source.name.replace(/^project:/, '')}` });
  const isCopy = (one: NativeSource, { name }: NativeSource): boolean => sameProject && one.guards && one.name === name;
  const native = own.native.map((one): NativeSource => {
    const same = inherited.find(({ path }) => path === one.path), other = inherited.find(source => isCopy(one, source)), instead = same ? same.instead : other && named(other);
    return instead ? { ...one, instead } : one;
  });
  const mine = native.filter(({ guards }) => guards), sources = inherited.filter(source => !native.some(one => one.path === source.path || isCopy(one, source))).map(named);
  const problems = parent?.problems.filter(({ path, message }) => !own.problems.some(one => one.path === path && one.message === message)) ?? [];
  return { native: [...sources, ...native], problems: [...own.problems, ...problems], guards: { sources: [...sources, ...mine], problems: [...problems, ...own.problems.filter(({ guards }) => guards)] } };
}

type Made = Loaded & { readonly guards: boolean };

// Calls create() of each extension for one agent.
export async function createNative(sources: readonly NativeSource[], agent: Agent, { registry, commands }: { registry: RegistrySnapshot; commands: readonly string[] }): Promise<Made[]> {
  const take = createNames(registry, commands), made: Made[] = [];
  const make = async ({ name, extension, guards, instead }: NativeSource): Promise<void> => {
    try {
      const loaded = await createExtension(name, extension, agent);
      try { take(loaded); } catch (error) { void closeNative([loaded], agent); throw error; }
      made.push({ ...loaded, guards });
    } catch (error) {
      agent.ui.notify(refusal(name, error), guards ? 'error' : 'warning');
      if (instead) await make(instead);
    }
  };
  for (const source of sources) await make(source);
  return made;
}

export async function closeNative(loaded: readonly Loaded[], { ui }: Pick<Agent, 'ui'>): Promise<void> {
  await Promise.all(loaded.map(one => one.close().catch(error => { ui.notify(`${one.extension.name}: close: ${errorText(error)}`, 'warning'); })));
}
