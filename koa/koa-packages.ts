import { mkdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { UsageError, type ArgSpec } from '../webview/app/app.ts';
import { loadSdk, programName } from './koa-sdk.ts';
import { lockFile } from './koa-store.ts';

type Command = NonNullable<ArgSpec['commands']>[string];
type Context = Parameters<Command['run']>[1];

const RELOAD = 'Use /reload once in each running koa process.\n';
const usage = { install: 'install SOURCE', remove: 'remove SOURCE', update: 'update [SOURCE]', list: 'list' };
function check(name: keyof typeof usage, args: string[], least: number, most: number) {
  if (args.length < least || args.length > most || args.some(arg => !arg || arg.startsWith('-'))) throw new UsageError(`Usage: ${usage[name]}`);
}

const textOf = (entry: string | { source: string }) => typeof entry === 'string' ? entry : entry.source;

async function open({ cwd, write }: Context) {
  const sdk = await loadSdk(), { config } = sdk.dirs, settings = sdk.settings({ dirs: sdk.dirs, cwd, trusted: false });
  const manager = new sdk.pi.DefaultPackageManager({ cwd, agentDir: config, settingsManager: settings }), results: string[] = [];
  manager.setProgressCallback(({ type, message }) => {
    if (type === 'result') results.push(message ?? '');
    if (message && type !== 'error') write(`${message}\n`);   // pi also throws the error
  });
  const healthy = () => {
    const [{ path, error } = {}] = settings.drainErrors();
    if (error) throw Error('code' in error ? `${path}: ${error.message}` : `${path} is not a file of settings, and koa did not write it.`);   // an error of the parser quotes the file
  };
  healthy();
  // pi writes the whole list of packages, so the list must be the newest one: npm can take minutes.
  const save = async <T>(change: () => T): Promise<T> => {
    await settings.reload();
    healthy();
    const result = change();
    await settings.flush();
    healthy();
    return result;
  };
  // The entries that a SOURCE names: its exact text, as list shows it, comes before a path in the directory of the caller.
  const named = (source: string): string[] => {
    const stored = (settings.getGlobalSettings().packages ?? []).map(textOf);
    return stored.includes(source) ? [source] : stored.filter(text => new sdk.pi.DefaultPackageManager({ cwd, agentDir: config, settingsManager: sdk.pi.SettingsManager.inMemory({ packages: [text] }) }).removeSourceFromSettings(source));
  };
  return { sdk, config, settings, manager, results, save, named, configured: () => manager.listConfiguredPackages() };
}

// npm and the settings lose a package when two commands change them at once.
async function change(ctx: Context, run: (packages: Awaited<ReturnType<typeof open>>) => Promise<string>): Promise<number> {
  const { dirs: { state } } = await loadSdk();
  mkdirSync(state, { recursive: true });
  const file = join(state, 'packages');
  let lock;
  try { lock = lockFile(file); } catch (error) { throw Error(`${file}.lock: ${error instanceof Error ? error.message : String(error)}`); }
  if (!lock) throw Error('Another koa command changes the packages. Try again when it ends.');
  try { ctx.write(await run(await open(ctx))); return 0; } finally { lock.close(); }
}

const nameOf = (source: string) => /^npm:@?[^@]+/.exec(source)?.[0] ?? source;
const isExact = (source: string) => /^npm:@?[^@]+@[=v]?\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(source);

export const packageCommands: Record<string, Command> = {
  install: { usage: usage.install, help: 'Install a package: npm:NAME, a git URL or a path', async run(args, ctx) {
    check('install', args, 1, 1);
    const [source] = args;
    return change(ctx, async ({ config, settings, manager, save }) => {
      await manager.install(source);
      await save(() => {
        manager.addSourceToSettings(source);
        // pi writes a path relative to its directory.
        const absolute = (source: string) => { const path = manager.getInstalledPath(source, 'user'); return path && source === (relative(config, path) || '.') ? path : source; };
        settings.setPackages((settings.getGlobalSettings().packages ?? []).map(entry => typeof entry === 'string' ? absolute(entry) : { ...entry, source: absolute(entry.source) }));
      });
      return `Installed ${source}. ${RELOAD}`;
    });
  } },
  remove: { usage: usage.remove, help: 'Remove a package', async run(args, ctx) {
    check('remove', args, 1, 1);
    const [source] = args;
    return change(ctx, async ({ settings, manager, save, named }) => {
      const found = named(source), [stored] = found;
      if (stored === undefined) throw Error(`The settings name no package ${source}. To see the packages: ${programName} list`);
      await manager.remove(stored);
      await save(() => { settings.setPackages((settings.getGlobalSettings().packages ?? []).filter(entry => !found.includes(textOf(entry)))); });
      return `Removed ${stored}. ${RELOAD}`;
    });
  } },
  update: { usage: usage.update, help: 'Update one package or all', async run(args, ctx) {
    check('update', args, 0, 1);
    const [source] = args;
    return change(ctx, async ({ sdk, manager, results, configured }) => {
      await manager.update(source);
      if (sdk.offline()) return 'PI_OFFLINE is set, and koa looked for no update.\n';
      const exact = configured().filter(found => isExact(found.source) && (!source || nameOf(source) === nameOf(found.source)));
      return exact.map(found => `${found.source} has an exact version, and update does not change it. To get another version: ${programName} install ${nameOf(found.source)}@VERSION\n`).join('')
        + (results.length ? RELOAD : 'No package changed.\n');
    });
  } },
  list: { usage: usage.list, help: 'List the packages', async run(args, ctx) {
    check('list', args, 0, 0);
    const { configured } = await open(ctx), found = configured();
    ctx.write(found.map(({ source, installedPath }) => `${source}\n  ${installedPath ?? 'not installed'}\n`).join('') || 'There are no packages.\n');
    return 0;
  } },
};
