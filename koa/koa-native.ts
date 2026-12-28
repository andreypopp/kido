import { realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import type { RegistrySnapshot } from '@earendil-works/pi-durable';
import { createExtension, createNames, isExtension, type Agent, type Loaded } from './extension/host.ts';
import type { KoaExtension, Ui } from './extension/index.ts';
import { checkExtensionTrust } from './koa-context.ts';
import type { Dialogs, Dirs, InvocationExtension, NativeSource, Plugins, Problem } from './koa-contract.ts';
import { koaRoot, type Sdk } from './koa-sdk.ts';
import { OtherKind, type Place } from './koa-sources.ts';
import { errorText } from './text.ts';

const modules = new Map<string, Promise<KoaExtension>>();
// The extension that registered a provider. One model runtime serves all agents of the host.
const owners = new Map<string, string>();

const refusal = (name: string, error: unknown): string => `The extension ${name} did not load: ${errorText(error)}`;

function importExtension(sdk: Pick<Sdk, 'pi'>, path: string): Promise<KoaExtension> {
  const pending = modules.get(path) ?? load(sdk, path);
  modules.set(path, pending);
  return pending;
}

async function load(sdk: Pick<Sdk, 'pi'>, path: string): Promise<KoaExtension> {
  await import(pathToFileURL(join(koaRoot(sdk.pi), 'extension/hooks.ts')).href);
  const loaded: { default?: unknown } = await import(pathToFileURL(path).href), value = loaded.default;
  if (isExtension(value)) return value;
  throw typeof value === 'function' ? new OtherKind('it is an extension for pi. An extension of koa has extension() from koa:extension as its default export.') : Error('its default export is not extension() from koa:extension.');
}

export async function loadNative(sdk: Pick<Sdk, 'pi'>, models: ModelRuntime, places: readonly Place[]): Promise<{ sources: NativeSource[]; problems: Problem[]; notices: string[] }> {
  const sources: NativeSource[] = [], problems: Problem[] = [], notices: string[] = [];
  // An id that only models.json names is free: the user can change the models of an extension there.
  const { getBuiltinProviders } = await import('@earendil-works/pi-ai/providers/all'), present = new Set<string>([...getBuiltinProviders(), ...models.getRegisteredProviderIds()]);
  for (const { name, path: given, from, refused } of places) {
    const fail = (message: string): void => { problems.push({ path: given, message, ...(from === 'project' ? { guards: true as const, level: 'error' as const } : {}) }); };
    try {
      if (refused !== undefined) throw refused;
      const path = realpathSync(given);
      if (sources.some(source => source.path === path)) continue;
      if (sources.some(source => source.name === name)) throw Error('another extension has its name.');
      const extension = await importExtension(sdk, path), providers = Object.entries(extension.providers), taken = providers.map(([id]) => id).filter(id => owners.has(id) ? owners.get(id) !== path : present.has(id));
      if (taken.length && from !== 'project') throw Error(`the provider ${taken[0]} exists already.`);
      // The hooks of a project must hold.
      for (const id of taken) fail(`The extension ${name} loaded without its provider ${id}, because that provider exists already.`);
      for (const [id, config] of providers) if (!taken.includes(id) && !owners.has(id)) { models.registerProvider(id, config); owners.set(id, path); }
      sources.push({ name, path, from, extension });
    } catch (error) {
      if (error instanceof OtherKind && from === 'user') notices.push(`koa does not load ${given}: ${error.message}`); else fail(refusal(name, error));
    }
  }
  return { sources, problems, notices };
}

const invocationError = (error: unknown, path: string): string => errorText(error).replaceAll(pathToFileURL(path).href, '--extension').replaceAll(path, '--extension');

type Sources = Pick<Plugins, 'native' | 'problems'>;

export async function withInvocation(sdk: Sdk, dirs: Dirs, { native, problems }: Sources, invocation: InvocationExtension): Promise<Sources> {
  const name = '--extension', { named, target } = invocation;
  try {
    if (realpathSync(named) !== target || realpathSync(target) !== target || !statSync(target).isFile()) throw Error('the path no longer names the same regular file.');
    checkExtensionTrust(sdk, dirs, invocation);
    if (native.some(source => source.path === target)) throw Error('koa already loads this file.');
    const extension = await importExtension(sdk, target);
    if (Object.keys(extension.providers).length) throw Error('a session extension cannot register a provider. Providers apply to the whole host.');
    return { problems, native: [...native, { name, path: target, from: 'invocation', extension }] };
  } catch (error) {
    const message = invocationError(error, target).replaceAll(named, name);
    return { native, problems: [...problems, { path: name, message, level: 'error' }] };
  }
}

export type Guards = { sources: readonly NativeSource[]; problems: readonly Problem[] };
// A subagent gets the project extensions of its parent wherever it starts. sameProject: it has the trust of its parent for another worktree, so its own copy of a file counts.
export function withParent(own: Sources, parent: Guards | undefined, sameProject: boolean): { native: NativeSource[]; problems: Problem[]; guards: Guards } {
  const inherited = parent?.sources ?? [], named = (source: NativeSource): NativeSource => ({ ...source, name: `parent:${source.name.replace(/^project:/, '')}` });
  const isCopy = (one: NativeSource, { name }: NativeSource): boolean => sameProject && one.from === 'project' && one.name === name;
  const native = own.native.map((one): NativeSource => {
    const same = inherited.find(({ path }) => path === one.path), other = inherited.find(source => isCopy(one, source)), instead = same ? same.instead : other && named(other);
    return instead ? { ...one, instead } : one;
  });
  const mine = native.filter(({ from }) => from === 'project'), sources = inherited.filter(source => !native.some(one => one.path === source.path || isCopy(one, source))).map(named);
  const problems = parent?.problems.filter(({ path, message }) => !own.problems.some(one => one.path === path && one.message === message)) ?? [];
  return { native: [...native.filter(({ from }) => from === 'koa'), ...sources, ...native.filter(({ from }) => from !== 'koa')], problems: [...own.problems, ...problems], guards: { sources: [...sources, ...mine], problems: [...problems, ...own.problems.filter(({ guards }) => guards)] } };
}

type Made = Loaded & Pick<NativeSource, 'from'>;

// The name of an extension, without where it comes from, is the source of its notices.
const from = <T extends Ui>(ui: T, name: string): T => {
  const notify: Dialogs['notify'] = ui.notify.bind(ui), source = name.replace(/^(?:(?:project|file|package|parent):)+/, '');
  return { ...ui, notify: (message, type) => notify(message, type, source) };
};

// Calls create() of each extension for one agent.
export async function createNative(sources: readonly NativeSource[], agent: Agent, { registry, commands }: { registry: RegistrySnapshot; commands: readonly string[] }): Promise<Made[]> {
  const take = createNames(registry, commands), made: Made[] = [];
  const make = async ({ name, extension, from: place, path, instead }: NativeSource): Promise<void> => {
    try {
      const loaded = await createExtension(name, extension, { ...agent, ui: from(agent.ui, name) });
      try { take(loaded); } catch (error) { void closeNative([loaded], agent); throw error; }
      made.push({ ...loaded, commands: loaded.commands.map(command => ({ ...command, run: (args: string, ui: Ui) => command.run(args, from(ui, name)) })), from: place });
    } catch (error) {
      from(agent.ui, name).notify(refusal(name, place === 'invocation' ? invocationError(error, path) : error), place === 'project' ? 'error' : 'warning');
      if (instead) await make(instead);
    }
  };
  for (const source of sources) await make(source);
  return made;
}

export async function closeNative(loaded: readonly Loaded[], { ui }: Pick<Agent, 'ui'>): Promise<void> {
  await Promise.all(loaded.map(one => one.close().catch(error => { from(ui, one.extension.name).notify(`${one.extension.name}: close: ${errorText(error)}`, 'warning'); })));
}
