import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { JsonValue } from '@earendil-works/chord/json';
import type { ToolResultMessage } from '@earendil-works/pi-ai';
import type { Dirs } from './koa-contract.ts';
import { isRecord } from './text.ts';
import pkg from './package.json' with { type: 'json' };

type ModelRuntime = import('@earendil-works/pi-coding-agent').ModelRuntime;
type SettingsManager = import('@earendil-works/pi-coding-agent').SettingsManager;
type McpResult = { content: ToolResultMessage['content']; details: JsonValue; structuredContent?: JsonValue; isError?: boolean };
export type McpToolDefinition = {
  name: string; description: string; parameters: object; outputSchema?: object;
  execute(callId: string, args: object, signal: AbortSignal | undefined, onUpdate: (update: { content: ToolResultMessage['content'] }) => void): Promise<McpResult>;
};
let dirs: Dirs | undefined, modelRuntime: Promise<ModelRuntime> | undefined;

type McpConfigModule = typeof import('./node_modules/@earendil-works/pi-coding-agent/dist/extensions/mcp/config.js');
type McpRuntimeModule = typeof import('./node_modules/@earendil-works/pi-coding-agent/dist/extensions/mcp/runtime.js');
export type McpLibrary = Pick<McpConfigModule, 'loadMcpConfig' | 'getMcpToolExposure'>
  & Pick<McpRuntimeModule, 'McpServerConnection' | 'createDefaultTransport' | 'McpServerLog' | 'McpOAuthCredentialStore' | 'signInMcpServer' | 'McpSignInCancelledError'>
  & {
    createMcpResourceToolDefinitions(options: Parameters<typeof import('./node_modules/@earendil-works/pi-coding-agent/dist/extensions/mcp/resources.js').createMcpResourceToolDefinitions>[0]): McpToolDefinition[];
    createMcpToolDefinition(options: Parameters<typeof import('./node_modules/@earendil-works/pi-coding-agent/dist/extensions/mcp/tools.js').createMcpToolDefinition>[0]): McpToolDefinition;
  }
  & Pick<typeof import('./node_modules/@earendil-works/pi-coding-agent/dist/core/auth-storage.js'), 'FileAuthStorageBackend'>
  & Pick<typeof import('./node_modules/@earendil-works/pi-coding-agent/dist/utils/open-browser.js'), 'openBrowser'>;

export type Sdk = {
  pi: typeof import('@earendil-works/pi-coding-agent');
  dirs: Dirs;
  modelRuntime(): Promise<ModelRuntime>;
  refreshModels(): void;   // reads the lists of the providers in the background and silently, for each start: another refresh in the host cuts this one, and pi asks for no list that is younger than 4 hours
  loader: Pick<typeof import('./node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js'), 'loadExtensions' | 'loadExtensionFromFactory' | 'createExtensionRuntime'>;
  settings(options: { dirs: Dirs; cwd: string; trusted: boolean }): SettingsManager;
  mcp(): Promise<McpLibrary>;
  offline(): boolean;   // PI_OFFLINE, as pi reads it
  executeBashWithOperations: typeof import('./node_modules/@earendil-works/pi-coding-agent/dist/core/bash-executor.js').executeBashWithOperations;
  expandPromptTemplate: typeof import('./node_modules/@earendil-works/pi-coding-agent/dist/core/prompt-templates.js').expandPromptTemplate;
  slashCommands: typeof import('./node_modules/@earendil-works/pi-coding-agent/dist/core/slash-commands.js').BUILTIN_SLASH_COMMANDS;
  findExactModelReferenceMatch: typeof import('./node_modules/@earendil-works/pi-coding-agent/dist/core/model-resolver.js').findExactModelReferenceMatch;
  findInitialModel: typeof import('./node_modules/@earendil-works/pi-coding-agent/dist/core/model-resolver.js').findInitialModel;
  processImage: typeof import('./node_modules/@earendil-works/pi-coding-agent/dist/utils/image-process.js').processImage;
  CacheWarmer: typeof import('./node_modules/@earendil-works/pi-coding-agent/dist/core/cache-warmer.js').CacheWarmer;
  builtInExtensions: import('@earendil-works/pi-coding-agent').ExtensionFactory[];
  resolveProjectTrusted(options: object): Promise<boolean>;
  createProjectTrustContext(options: object): import('@earendil-works/pi-coding-agent').ProjectTrustContext;
  theme: import('@earendil-works/pi-coding-agent').ExtensionUIContext['theme'];
};

const REFRESH_MS = 15_000;

export const programName: string = pkg.name;

export function koaDirs(env: NodeJS.ProcessEnv, home: string): Dirs {
  const at = (name: string, otherwise: string) => join(env[name] || join(home, otherwise), 'koa');
  return { config: at('XDG_CONFIG_HOME', '.config'), state: at('XDG_STATE_HOME', '.local/state'), cache: at('XDG_CACHE_HOME', '.cache') };
}

const quoted = (word: string): string => /^[\w@%+=:,./~-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;
export const shellCommand = (...words: string[]): string => words.map(quoted).join(' ');
export const piCommand = ({ config }: Dirs, ...args: string[]): string => shellCommand('pi', '--agent-dir', config, ...args);

const offline = (): boolean => /^(1|true|yes)$/i.test(process.env.PI_OFFLINE ?? '');

// koa's own part of the user's settings. A project cannot set it.
export function koaSettings(settings: SettingsManager): Record<string, unknown> {
  const global: unknown = settings.getGlobalSettings();
  return isRecord(global) && isRecord(global.koa) ? global.koa : {};
}

export async function loadSdk(): Promise<Sdk> {
  if (process.env.PI_OFFLINE) process.env.PI_SKIP_VERSION_CHECK = "1";
  // pi reads its own files from this directory; koa uses only the pi of its node_modules.
  delete process.env.PI_PACKAGE_DIR;
  const own = dirs ??= koaDirs(process.env, homedir());
  // For the plugins and getAgentDir() of pi.
  process.env.PI_CODING_AGENT_DIR = own.config;
  const pi = await import('@earendil-works/pi-coding-agent');
  const dist = (file: string) => pathToFileURL(join(pi.getPackageDir(), 'dist', file)).href;
  const [loader, bash, prompts, slash, resolver, image, warmer, extensions, trust, cliTrust, theme] = await Promise.all(['core/extensions/loader.js', 'core/bash-executor.js', 'core/prompt-templates.js', 'core/slash-commands.js', 'core/model-resolver.js', 'utils/image-process.js', 'core/cache-warmer.js', 'extensions/index.js', 'core/project-trust.js', 'cli/project-trust.js', 'modes/interactive/theme/theme.js'].map(file => import(dist(file))));
  const runtime = () => modelRuntime ??= pi.ModelRuntime.create({
    authPath: join(own.config, 'auth.json'), modelsPath: join(own.config, 'models.json'), modelsStorePath: join(own.cache, 'models-store.json'), signal: AbortSignal.timeout(15_000),
  }).catch(error => {
    modelRuntime = undefined;
    throw error;
  });
  return {
    pi, dirs: own, loader, executeBashWithOperations: bash.executeBashWithOperations, expandPromptTemplate: prompts.expandPromptTemplate, slashCommands: slash.BUILTIN_SLASH_COMMANDS, findExactModelReferenceMatch: resolver.findExactModelReferenceMatch,
    findInitialModel: resolver.findInitialModel, processImage: image.processImage, CacheWarmer: warmer.CacheWarmer,
    settings: ({ dirs, cwd, trusted }) => pi.SettingsManager.create(cwd, dirs.config, { projectTrusted: trusted }),
    offline,
    async mcp() {
      const [config, runtime, resources, tools, auth, browser] = await Promise.all(['extensions/mcp/config.js', 'extensions/mcp/runtime.js', 'extensions/mcp/resources.js', 'extensions/mcp/tools.js', 'core/auth-storage.js', 'utils/open-browser.js'].map(file => import(dist(file))));
      return { ...config, ...runtime, ...resources, ...tools, ...auth, ...browser };
    },
    builtInExtensions: extensions.builtInExtensions, resolveProjectTrusted: trust.resolveProjectTrusted,
    createProjectTrustContext: cliTrust.createProjectTrustContext, theme: theme.theme,
    modelRuntime: runtime,
    refreshModels() {
      if (offline()) return;
      void runtime().then(models => models.refresh({ signal: AbortSignal.timeout(REFRESH_MS) })).catch(() => {});
    },
  };
}
