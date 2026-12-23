import { existsSync, readFileSync, realpathSync } from 'node:fs';
import type { SessionEntry, SettingsManager } from '@earendil-works/pi-coding-agent';
import type { Dialogs, LoadContext, Problem, ResolveTrust, Store } from './koa-contract.ts';
import { userExtensions } from './koa-extensions.ts';
import { loadSdk, piCommand } from './koa-sdk.ts';
import { contentText, isRecord } from './text.ts';

export async function resolveTrust({ dirs, cwd, granted, ui }: Parameters<ResolveTrust>[0] & { ui: Partial<Pick<Dialogs, 'notify'>> }): Promise<boolean> {
  if (granted !== undefined && existsSync(granted) && realpathSync(granted) === realpathSync(cwd)) return true;
  const sdk = await loadSdk(), { ProjectTrustStore, hasTrustRequiringProjectResources } = sdk.pi;
  const needed = hasTrustRequiringProjectResources(cwd), settingsManager = sdk.settings({ dirs, cwd, trusted: false }), defaultProjectTrust = settingsManager.getDefaultProjectTrust();
  // pi asks the store only when no extension decided.
  const decisions: (boolean | null)[] = [];
  const trustStore = new class extends ProjectTrustStore {
    override get(path: string) { const decision = super.get(path); decisions.push(decision); return decision; }
  }(dirs.config);
  const trusted = await sdk.resolveProjectTrusted({
    cwd, trustStore, defaultProjectTrust,
    extensionsResult: needed ? { extensions: await userExtensions(sdk, { dirs, cwd }) } : undefined,
    projectTrustContext: sdk.createProjectTrustContext({ cwd, mode: 'rpc', settingsManager, hasUI: false }),
    onExtensionError: (message: string) => ui.notify?.(message, 'error'),
  });
  if (!trusted && defaultProjectTrust !== 'never' && decisions.includes(null)) ui.notify?.(`koa does not load the .pi extensions, settings and MCP servers of ${cwd}, because you did not decide if you trust it. To decide, run this in that directory, then /reload: ${piCommand(dirs)}`, 'warning');
  return trusted;
}

export async function loadContext({ dirs, cwd, trusted, skillPaths, promptPaths = [] }: Parameters<LoadContext>[0]): ReturnType<LoadContext> {
  const sdk = await loadSdk(), { pi } = sdk, settings = sdk.settings({ dirs, cwd, trusted }), problems: Problem[] = [];
  // DefaultResourceLoader installs missing packages. It gets settings without packages, and the paths of the installed ones.
  const found = await new pi.DefaultPackageManager({ cwd, agentDir: dirs.config, settingsManager: settings }).resolve(async () => 'skip');
  const paths = (resources: { path: string; enabled: boolean }[]) => resources.flatMap(({ path, enabled }) => enabled ? [path] : []);
  const loader = new pi.DefaultResourceLoader({
    cwd, agentDir: dirs.config, settingsManager: pi.SettingsManager.inMemory({}, { projectTrusted: trusted }), noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true,
    additionalSkillPaths: [...paths(found.skills), ...skillPaths], additionalPromptTemplatePaths: [...paths(found.prompts), ...promptPaths],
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
