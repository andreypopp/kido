import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, sep } from 'node:path';
import type { SessionEntry, SettingsManager } from '@earendil-works/pi-coding-agent';
import type { Dialogs, Dirs, InvocationExtension, LoadContext, Problem, ResolveTrust, Store, Trust } from './koa-contract.ts';
import { loadSdk, type Sdk } from './koa-sdk.ts';
import { projectExtensionRoot, projectExtensions } from './koa-sources.ts';
import { contentText, isRecord } from './text.ts';

function trustPolicy(sdk: Sdk, dirs: Dirs, cwd: string, given = false) {
  const store = new sdk.pi.ProjectTrustStore(dirs.config), policy = sdk.settings({ dirs, cwd, trusted: false }).getDefaultProjectTrust();
  const decided = (decision: boolean | null): boolean => decision ?? (given || policy === 'always');
  return { store, policy, decided };
}

export async function resolveTrust({ dirs, cwd, granted, ui }: Parameters<ResolveTrust>[0]): Promise<Trust> {
  const sdk = await loadSdk(), given = granted !== undefined && existsSync(granted) && realpathSync(granted) === realpathSync(cwd);
  const { store, policy, decided } = trustPolicy(sdk, dirs, cwd, given), found = projectExtensions(cwd).map(({ directory }) => directory), own = store.get(cwd);
  const resources = sdk.pi.hasTrustRequiringProjectResources(cwd), needed = resources || found.length > 0;
  if (!given && policy === 'ask') for (const directory of new Set([...found, ...resources ? [realpathSync(cwd)] : []])) if (store.get(directory) === null) {
    ui?.notify(`koa does not load the extensions, settings, MCP servers, skills and prompts of ${directory} (.koa/extensions, .pi, .agents/skills), because you did not decide if you trust it. To decide, run /trust in a koa in ${cwd}, then /reload.`, 'warning');
  }
  const trusted = !needed && own === null || decided(own);
  return { trusted, projects: found.filter(directory => decided(store.get(directory))), grants: trusted && (needed || given || own !== null) };
}

export function checkExtensionTrust(sdk: Sdk, dirs: Dirs, { named, target }: InvocationExtension): void {
  const locations = new Set([dirname(target)]), rest = named.split(sep).reverse();
  let path: string = sep, links = 0;
  if (!isAbsolute(named)) throw Error('the extension path is not absolute.');
  for (let part = rest.pop(); part !== undefined; part = rest.pop()) {
    if (!part || part === '.') continue;
    if (part === '..') { path = dirname(path); continue; }
    const next = join(path, part);
    if (!lstatSync(next).isSymbolicLink()) { path = next; continue; }
    if (++links > 40) throw Error('too many symbolic links.');
    locations.add(path);
    const link = readlinkSync(next);
    if (isAbsolute(link)) path = sep;
    rest.push(...link.split(sep).reverse());
  }
  if (path !== target) throw Error('the path no longer names the same regular file.');
  const { store, decided } = trustPolicy(sdk, dirs, dirname(target)), seen = new Set<string>();
  for (const directory of locations) {
    const entry = store.getEntry(directory);
    if (decided(entry?.decision ?? null)) continue;
    for (let cwd = directory; !seen.has(cwd); cwd = dirname(cwd)) {
      if (entry || projectExtensionRoot(cwd) || sdk.pi.hasTrustRequiringProjectResources(cwd)) {
        throw Error('the file is in an untrusted project. Use /trust in that project before you load it.');
      }
      seen.add(cwd);
    }
  }
}

const TRUST = 'Trust', NO_TRUST = 'Do not trust';
export async function askTrust({ dirs, cwd, ui }: { dirs: Dirs; cwd: string; ui: Pick<Dialogs, 'select' | 'notify'> }): Promise<void> {
  const store = new (await loadSdk()).pi.ProjectTrustStore(dirs.config);
  // The outermost one that waits for a decision, which then counts for the ones below it.
  const directory = projectExtensions(cwd).find(({ directory }) => store.get(directory) === null)?.directory ?? cwd;
  const answer = await ui.select(`Trust this project?\n${directory}\n\nWith your trust, koa runs the code in .koa/extensions and loads the settings, packages, MCP servers, skills and prompts of .pi and .agents/skills.`, [TRUST, NO_TRUST]);
  if (answer === undefined) return;
  const trusted = answer === TRUST;
  store.set(directory, trusted);
  ui.notify(`koa ${trusted ? 'trusts' : 'does not trust'} ${directory}. Run /reload to use this decision.`, 'info');
}

export async function loadContext({ dirs, cwd, trusted, skillPaths }: Parameters<LoadContext>[0]): ReturnType<LoadContext> {
  const sdk = await loadSdk(), { pi } = sdk, settings = sdk.settings({ dirs, cwd, trusted }), problems: Problem[] = [];
  // DefaultResourceLoader installs missing packages. It gets settings without packages, and the paths of the installed ones.
  const found = await new pi.DefaultPackageManager({ cwd, agentDir: dirs.config, settingsManager: settings }).resolve(async () => 'skip');
  const paths = (resources: { path: string; enabled: boolean }[]) => resources.flatMap(({ path, enabled }) => enabled ? [path] : []);
  const loader = new pi.DefaultResourceLoader({
    cwd, agentDir: dirs.config, settingsManager: pi.SettingsManager.inMemory({}, { projectTrusted: trusted }), noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true,
    additionalSkillPaths: [...paths(found.skills), ...skillPaths], additionalPromptTemplatePaths: paths(found.prompts),
  });
  await loader.reload();
  const { skills, diagnostics } = loader.getSkills(), { prompts: templates, diagnostics: promptDiagnostics } = loader.getPrompts();
  for (const { path = '', message } of [...diagnostics, ...promptDiagnostics]) problems.push({ path, message });
  const system = loader.getSystemPrompt(), append = loader.getAppendSystemPrompt().join('\n\n');
  return {
    files: loader.getAgentsFiles().agentsFiles, skills, templates, problems, ...(system ? { system } : {}), ...(append ? { append } : {}),
    expand(text) {
      const [, name, args = ''] = /^\/skill:(\S+)(?:\s+([^]*))?$/.exec(text) ?? [], skill = skills.find(skill => skill.name === name);
      if (!skill) return sdk.expandPromptTemplate(text, templates);
      const body = pi.stripFrontmatter(readFileSync(skill.filePath, 'utf8')).trim();
      const block = `<skill name="${skill.name}" location="${skill.filePath}">\nReferences are relative to ${skill.baseDir}.\n\n${body}\n</skill>`;
      return args.trim() ? `${block}\n\n${args.trim()}` : block;
    },
  };
}

const positive = (value: unknown, otherwise: number): number => typeof value === 'number' && value > 0 ? value : otherwise;

export async function idleCompactionDue({ now, lastAssistant, tokens, settings, store }: {
  now: number; lastAssistant: number | undefined; tokens: number | null; settings: SettingsManager; store: Pick<Store, 'ledger' | 'since'>;
}): Promise<boolean> {
  const all: object = settings.getSettings(), value = isRecord(all) ? all['idle-compact'] : undefined, block = isRecord(value) ? value : {};
  const minimum = typeof block.minContextTokens === 'number' && block.minContextTokens >= 0 ? block.minContextTokens : 30_000;
  if (block.enabled === false || lastAssistant === undefined || now - lastAssistant < positive(block.idleMinutes, 60) * 60_000 || tokens === null || tokens < minimum) return false;
  let covered = 0;
  for (const entry of await store.ledger()) {
    if (entry.type === 'custom' && entry.customType === 'om.observations.recorded' && isRecord(entry.data)) covered = Math.max(covered, Number(entry.data.coversUpToId) || 0);
  }
  if (!covered) return false;
  const { estimateTokens } = (await loadSdk()).pi;
  const cost = (entry: SessionEntry): number => entry.type === 'message' ? estimateTokens(entry.message)
    : entry.type === 'custom_message' ? Math.ceil(contentText(entry.content, '').length / 4) : entry.type === 'branch_summary' ? Math.ceil(entry.summary.length / 4) : 0;
  const gap = (await store.since(covered)).reduce((sum, entry) => sum + (Number(entry.id) > covered ? cost(entry) : 0), 0);
  return gap < settings.getCompactionKeepRecentTokens();
}
