import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Message } from '@earendil-works/pi-ai';
import type { CodemodeSandbox } from '@earendil-works/pi-codemode';
import { codemodeSection } from '@earendil-works/pi-codemode/discovery';
import { createEditToolDefinition, createFindTool, createFindToolDefinition, createGrepTool, createGrepToolDefinition, createLsTool, createLsToolDefinition, createReadToolDefinition, createWriteToolDefinition, DEFAULT_MAX_BYTES, getPackageDir, type BuildSystemPromptOptions, type ModelRuntime, type SettingsManager, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { defineExtension, defineTool, GenerationTask, hook, section, type Agent, type Extension, type PromptInput, type Registry, type ToolRegistration } from '@earendil-works/pi-durable';
import { CODEMODE_TOOL_NAME, createCodemodeExtension, discoveryCatalog } from '@earendil-works/pi-durable/codemode';
import { createFitImagesExtension } from '@earendil-works/pi-durable/images/fit';
import { createEditTool, createReadTool, createWriteTool, type ImageProcessor } from '@earendil-works/pi-durable/tools';
import type { ToolFields } from './extension/index.ts';
import type { Dirs, LoadContext, OpenSession } from './koa-contract.ts';

export type PromptedTool = ToolRegistration & Partial<ToolFields> & { scriptsOnly?: true };
type Definition = Pick<ToolDefinition, 'name' | 'promptSnippet' | 'promptGuidelines' | 'constrainedSampling'>;

export const fromPi = <T>(file: string): Promise<T> => import(pathToFileURL(join(getPackageDir(), 'dist', file)).href);
type PromptModule = typeof import('./node_modules/@earendil-works/pi-coding-agent/dist/core/system-prompt.js');
type CodemodeModule = typeof import('./node_modules/@earendil-works/pi-coding-agent/dist/extensions/codemode/tool.js');

// The tools that a session has without a tool of an extension. pi also hides the others from scripts.
export const activeTools = (settings: SettingsManager): string[] => settings.getDefaultTools() ?? ['read', 'bash', 'edit', 'write'];


const prompted = (tool: ToolRegistration, { promptSnippet, promptGuidelines, constrainedSampling }: Omit<Definition, 'name'>): PromptedTool => ({
  ...tool, ...(promptSnippet ? { promptSnippet } : {}), ...(promptGuidelines ? { promptGuidelines } : {}), ...(constrainedSampling ? { constrainedSampling } : {}),
});

function searchTools(cwd: string): ToolRegistration[] {
  const grep = createGrepTool(cwd), find = createFindTool(cwd), ls = createLsTool(cwd);
  // The tools cut their text themselves and add a notice after it.
  const shared = { replay: 'safe', outputLimits: { maxBytes: DEFAULT_MAX_BYTES + 1024, maxLines: Number.MAX_SAFE_INTEGER } } as const;
  const result = ({ content, details }: Awaited<ReturnType<typeof ls.execute>>) => ({ output: content, ...(details === undefined ? {} : { details }) });
  return [
    defineTool({ ...shared, name: grep.name, description: grep.description, parameters: grep.parameters, execute: async (args, api, { abortSignal }) => result(await grep.execute(api.callId, args, abortSignal)) }),
    defineTool({ ...shared, name: find.name, description: find.description, parameters: find.parameters, execute: async (args, api, { abortSignal }) => result(await find.execute(api.callId, args, abortSignal)) }),
    defineTool({ ...shared, name: ls.name, description: ls.description, parameters: ls.parameters, execute: async (args, api, { abortSignal }) => result(await ls.execute(api.callId, args, abortSignal)) }),
  ];
}

// The model has no other declaration of a hidden tool, so the section shows it whole, with its guidelines.
function scriptsSection({ agent }: PromptInput, budget: number): string | undefined {
  const callable: readonly PromptedTool[] = agent.callable, tools = new Map(callable.map(tool => [tool.name, tool])), { tools: declared, namespaces } = discoveryCatalog(agent);
  return codemodeSection({ namespaces, tools: declared.filter(({ name }) => !tools.get(name)?.deferred).map(tool => {
    const rules = tools.get(tool.name)?.promptGuidelines?.map(rule => `- ${rule.trim()}`) ?? [];
    return rules.length ? { ...tool, description: `${(tool.description ?? '').trim()}\n\n${rules.join('\n')}` } : tool;
  }) }, budget, new Set(callable.flatMap(({ name, scriptsOnly }) => scriptsOnly ? [name] : [])));
}

const BLOCKED = 'Image reading is disabled.';
function withoutImages<M extends Message>(message: M): M {
  if (message.role !== 'user' && message.role !== 'toolResult' || typeof message.content === 'string' || !message.content.some(block => block.type === 'image')) return message;
  const isBlocked = (block: { type: string; text?: string } | undefined) => block?.type === 'text' && block.text === BLOCKED;
  const content = message.content.map(block => block.type === 'image' ? { type: 'text' as const, text: BLOCKED } : block);
  return { ...message, content: content.filter((block, at) => !isBlocked(block) || !isBlocked(content[at - 1])) };
}

export function agentTools({ cwd, settings, images, routed = [] }: {
  cwd: string; settings: SettingsManager; images: ImageProcessor;
  routed?: readonly Extension[] | undefined;            // of OpenEnv: a tool of it replaces the host's search tool of that name
}): Extension[] {
  const active = new Set(activeTools(settings));
  const processor: ImageProcessor = {
    prepare: (bytes, mimeType, limits) => images.prepare(bytes, mimeType, settings.getImageAutoResize() ? limits : { maxWidth: Infinity, maxHeight: Infinity, maxBytes: Infinity }),
  };
  const search: Record<string, Definition> = { grep: createGrepToolDefinition(cwd), find: createFindToolDefinition(cwd), ls: createLsToolDefinition(cwd) };
  const own = [
    prompted({ ...createReadTool({ images: processor }), subject: ({ path }) => ({ path }) }, createReadToolDefinition(cwd)), prompted(createEditTool(), createEditToolDefinition(cwd)), prompted(createWriteTool(), createWriteToolDefinition(cwd)),
  ];
  const searching = (tools: readonly ToolRegistration[]) => tools.flatMap(tool => { const definition = search[tool.name]; return !definition ? [tool] : active.has(tool.name) ? [prompted(tool, definition)] : []; });
  return [
    defineExtension({
      name: 'koa.tools', tools: [...own.filter(({ name }) => active.has(name)), ...searching(searchTools(cwd).filter(({ name }) => !routed.some(({ tools }) => tools?.some(tool => tool.name === name))))],
      hooks: [hook(GenerationTask, { beforeRequest: ({ messages }) => settings.getBlockImages() ? { messages: messages.map(withoutImages) } : undefined })],
    }),
    ...routed.map(extension => ({ ...extension, tools: searching(extension.tools ?? []) })),
    createFitImagesExtension(processor),
  ];
}

// Installs each extension of an agent. offer() adds codemode when the settings or a server need it, and codemode stays.
// The setting codemode.mode "only": the model then gets codemode, and scripts call the other tools.
export async function codemodeInstaller({ registry, settings, sandbox }: { registry: Registry; settings: SettingsManager; sandbox: CodemodeSandbox }): Promise<{ install(extension: Extension): void; offer(needed: boolean): void; tools(): string[] }> {
  const { codemodeToolSystemPromptContribution: { snippet, guidelines } } = await fromPi<CodemodeModule>('extensions/codemode/tool.js');
  const { inlineBudget = 0, mode } = settings.getSettings().codemode ?? {}, only = mode === 'only';
  const scripts = createCodemodeExtension({ sandbox, inlineBudget }), installed = new Map<string, Extension>();
  let offered = false;
  const hidden = (tool: ToolRegistration): PromptedTool => tool.deferred || tool.callers && !(tool.callers.includes('model') && tool.callers.includes('tools')) ? tool : { ...tool, callers: ['tools'], scriptsOnly: true };
  const install = (extension: Extension) => {
    installed.set(extension.name, extension);
    registry.install(extension.tools && only && offered && extension.name !== scripts.name ? { ...extension, tools: extension.tools.map(hidden) } : extension);
  };
  return {
    install,
    offer(needed) {
      if (offered || !needed && !activeTools(settings).includes(CODEMODE_TOOL_NAME)) return;
      offered = true;
      const others = [...installed.values()];
      install({
        ...scripts, ...(only ? { sections: [section('codemode', input => scriptsSection(input, inlineBudget))] } : {}),
        tools: (scripts.tools ?? []).map(tool => tool.name === CODEMODE_TOOL_NAME ? prompted(tool, { ...tool, promptSnippet: snippet, promptGuidelines: [...guidelines] }) : tool),
      });
      if (only) for (const extension of others) install(extension);
    },
    tools: () => [...new Set(registry.snapshot().installed().flatMap(({ tools = [] }) => tools.map(({ name }) => name)))],
  };
}

type Prompt = Parameters<OpenSession>[0]['prompt'];
type PromptAgent = Pick<Agent, 'tools' | 'callable' | 'model'>;
type RemoteContext = Awaited<ReturnType<NonNullable<Prompt['context']>>>;

// Asks at the first request, one call at a time, and keeps the first result: the prompt must not change between turns.
function remoteContext(load: NonNullable<Prompt['context']>): { ask(signal: AbortSignal): Promise<RemoteContext>; known(): RemoteContext } {
  let kept: RemoteContext, asking: Promise<void> | undefined;
  return { known: () => kept, async ask(signal) {
    signal.throwIfAborted();
    const aborted = Promise.withResolvers<never>(), abort = () => aborted.reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    try {
      while (asking) await Promise.race([asking, aborted.promise]);
      if (kept) return kept;
      // After a failure the next request asks again.
      asking = Promise.resolve(signal).then(load).then(found => { kept = found; }, () => {}).finally(() => { asking = undefined; });
      await Promise.race([asking, aborted.promise]);
      return kept;
    } finally { signal.removeEventListener('abort', abort); }
  } };
}

// pi's sections. Install it before the extensions with other sections, which pi puts after these.
export async function promptExtension({ settings, dirs, cwd, prompt, context, models }: {
  settings: SettingsManager; dirs: Dirs; cwd: string; prompt: Prompt;
  context(): Pick<Awaited<ReturnType<LoadContext>>, 'files' | 'skills' | 'system' | 'append'>; models: Pick<ModelRuntime, 'getModel'>;
}): Promise<Extension> {
  const { buildSystemPromptSections } = await fromPi<PromptModule>('core/system-prompt.js');
  const remote = prompt.context && remoteContext(signal => prompt.context?.(signal) ?? Promise.resolve(undefined));
  const order = activeTools(settings);
  // Not 'docs': it names the documents of pi for an extension of pi.
  const keys = ['preamble', 'tools', 'rules', 'addendum', 'project_context', 'skills', 'model', 'cwd', ...Object.keys(prompt.sections ?? {})];
  const build = (agent: PromptAgent): Record<string, string> => {
    const { files, skills, system, append } = context(), found = remote?.known();
    const offered: readonly PromptedTool[] = agent.tools, ref = agent.model;
    const tools = [...order.flatMap(name => offered.filter(tool => tool.name === name)), ...offered.filter(({ name }) => !order.includes(name))];
    // Not listed, but skills name a reader that only scripts reach.
    const hidden = offered.some(({ name }) => name === CODEMODE_TOOL_NAME) ? agent.callable.flatMap(({ name }) => offered.some(tool => tool.name === name) ? [] : [name]) : [];
    const model = ref && models.getModel(ref.provider, ref.modelId);
    const options: BuildSystemPromptOptions = {
      cwd: found?.cwd ?? cwd, contextFiles: remote ? [...files.filter(({ path }) => resolve(dirname(path)) === resolve(dirs.config)), ...found?.contextFiles ?? []] : files,
      skills, promptGuidelines: prompt.guidelines, selectedTools: [...tools.map(({ name }) => name), ...hidden], hiddenTools: hidden,
      ...(prompt.sections ? { sections: prompt.sections } : {}), ...(system === undefined ? {} : { customPrompt: system }), ...(append === undefined ? {} : { appendSystemPrompt: append }),
      toolSnippets: Object.fromEntries(tools.flatMap(({ name, promptSnippet }) => promptSnippet ? [[name, promptSnippet.replace(/\s+/g, ' ').trim()]] : [])),
      toolGuidelines: Object.fromEntries(tools.map(({ name, promptGuidelines = [] }) => [name, [...promptGuidelines]])),
      ...(model ? { model: { id: model.id, name: model.name, provider: model.provider } } : {}),
    };
    const { cwd: place, ...others } = buildSystemPromptSections(options);
    // The cwd of the host is wrong for tools that run in a runtime.
    return remote && !found ? others : { ...others, cwd: place };
  };
  let last: { input: PromptInput; sections: Promise<Record<string, string>> } | undefined;
  // All sections of one request have the same input, so they use one result.
  const sections = (input: PromptInput, signal = new AbortController().signal) => {
    if (last?.input !== input) last = { input, sections: (async () => { await remote?.ask(signal); return build(input.agent); })() };
    return last.sections;
  };
  return defineExtension({ name: 'koa.prompt', sections: keys.map(key => section(key, async (input, { abortSignal }) => (await sections(input, abortSignal))[key], { tag: false })) });
}
