import { realpathSync } from 'node:fs';
import { loadBridge, type Bridge } from './koa-bridge.ts';
import type { LoadPlugins, NativeSource, Notice, Plugins } from './koa-contract.ts';
import { loadNative } from './koa-native.ts';
import { loadSdk } from './koa-sdk.ts';
import { BRIDGE, findSources } from './koa-sources.ts';
import { errorText } from './text.ts';

// One module serves all agents of the host.
let bridge: { path: string; loaded: Promise<Bridge>; value?: Bridge } | undefined;

// A guard of the project for pi does nothing in koa, so the user must hear of it. It is no problem, because that stops a reload.
function unguarded(piOnly: readonly string[], native: readonly NativeSource[]): Notice[] {
  const missing = [...new Set(piOnly)].filter(name => !native.some(source => source.from === 'project' && source.name.replace(/^project:(?:.*\/)?/, '') === name));
  return missing.length ? [{ level: 'warning', text: `koa does not load the extensions of this project for pi: ${missing.join(', ')}. If one is a guard, it does not guard koa. To use one in koa, write it as .koa/extensions/NAME.ts.` }] : [];
}

export async function loadPlugins(where: Parameters<LoadPlugins>[0]): Promise<Plugins> {
  const sdk = await loadSdk(), models = await sdk.modelRuntime(), { memory, places, bridges, piOnly, problems, notices } = await findSources(sdk, where);
  for (const { path: given, version } of bridges) {
    const path = realpathSync(given);
    bridge ??= { path, loaded: loadBridge(sdk, { path, version }, where.dirs) };
    if (bridge.path !== path) { notices.push({ level: 'warning', text: `koa does not load ${given}: it runs the ${BRIDGE} of ${bridge.path}.` }); continue; }
    try { bridge.value = await bridge.loaded; } catch (error) { problems.push({ path: given, message: `${BRIDGE} ${version}: ${errorText(error)}`, level: 'error' }); }
  }
  const native = await loadNative(sdk, models, memory ? [memory, ...places] : places);
  problems.push(...native.problems);
  notices.push(...native.notices.map((text): Notice => ({ text, level: 'info' })), ...unguarded(piOnly, native.sources));
  return { models, problems, notices, native: native.sources, get bridge() { return bridge?.value; } };
}
