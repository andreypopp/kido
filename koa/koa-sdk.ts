import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import type { JsonValue } from '@earendil-works/chord/json';
import type { ToolResultMessage } from '@earendil-works/pi-ai';
import pkg from './package.json' with { type: 'json' };

type ModelRuntime = import('@earendil-works/pi-coding-agent').ModelRuntime;
type SettingsManager = import('@earendil-works/pi-coding-agent').SettingsManager;
type SettingsStorage = import('./node_modules/@earendil-works/pi-coding-agent/dist/core/settings-manager.js').SettingsStorage;
type SettingsModule = Pick<typeof import('./node_modules/@earendil-works/pi-coding-agent/dist/core/settings-manager.js'), 'FileSettingsStorage'> & {
  SettingsManager: { fromStorageWithPaths(storage: SettingsStorage, options: { projectTrusted: boolean }, paths: { global: string; project: string }): SettingsManager };
};
type McpResult = { content: ToolResultMessage['content']; details: JsonValue; structuredContent?: JsonValue; isError?: boolean };
export type McpToolDefinition = {
  name: string; description: string; parameters: object; outputSchema?: object;
  execute(callId: string, args: object, signal: AbortSignal | undefined, onUpdate: (update: { content: ToolResultMessage['content'] }) => void): Promise<McpResult>;
};
let modelRuntime: Promise<ModelRuntime> | undefined;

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
  modelRuntime(): Promise<ModelRuntime>;
  loader: Pick<typeof import('./node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js'), 'loadExtensions' | 'loadExtensionFromFactory' | 'createExtensionRuntime'>;
  settings(options: { agentDir: string; cwd: string; trusted: boolean }): SettingsManager;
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

export const programName: string = pkg.name;

export const ownSettingsPath = (agentDir: string): string => join(agentDir, programName, 'settings.json');

const settingsOf = (text: string | undefined): Record<string, unknown> => text ? JSON.parse(text.replace(/^\uFEFF/, '')) : {};

function openSettings({ SettingsManager, FileSettingsStorage }: SettingsModule, { agentDir, cwd, trusted }: Parameters<Sdk['settings']>[0]): SettingsManager {
  const ownPath = ownSettingsPath(agentDir);
  const user = new FileSettingsStorage(cwd, agentDir), own = new FileSettingsStorage(cwd, dirname(ownPath));
  // pi reads the path of a scope when it reports an error of that scope.
  const paths = { global: '', project: join(cwd, '.pi', 'settings.json') };
  return SettingsManager.fromStorageWithPaths({
    withLock(scope, fn) {
      if (scope === 'project') return user.withLock(scope, fn);
      let base: Record<string, unknown> = {};
      paths.global = join(agentDir, 'settings.json');
      user.withLock(scope, text => { base = settingsOf(text); return undefined; });
      paths.global = ownPath;
      own.withLock(scope, text => {
        const current = settingsOf(text), merged = { ...base, ...current };
        const next = fn(JSON.stringify(merged));
        if (next === undefined) return undefined;
        const changed = settingsOf(next);
        return JSON.stringify(Object.fromEntries([
          ...Object.entries(current).filter(([key]) => key in changed), ...Object.entries(changed).filter(([key, value]) => !isDeepStrictEqual(value, merged[key])),
        ]), null, 2);
      });
    },
  }, { projectTrusted: trusted }, paths);
}

export async function loadSdk(): Promise<Sdk> {
  if (process.env.PI_OFFLINE) process.env.PI_SKIP_VERSION_CHECK = "1";
  // pi reads its own files from this directory; koa uses only the pi of its node_modules.
  delete process.env.PI_PACKAGE_DIR;
  const pi = await import('@earendil-works/pi-coding-agent');
  const dist = (file: string) => pathToFileURL(join(pi.getPackageDir(), 'dist', file)).href;
  const [loader, bash, prompts, settings, slash, resolver, image, warmer, extensions, trust, cliTrust, theme] = await Promise.all(['core/extensions/loader.js', 'core/bash-executor.js', 'core/prompt-templates.js', 'core/settings-manager.js', 'core/slash-commands.js', 'core/model-resolver.js', 'utils/image-process.js', 'core/cache-warmer.js', 'extensions/index.js', 'core/project-trust.js', 'cli/project-trust.js', 'modes/interactive/theme/theme.js'].map(file => import(dist(file))));
  return {
    pi, loader, executeBashWithOperations: bash.executeBashWithOperations, expandPromptTemplate: prompts.expandPromptTemplate, slashCommands: slash.BUILTIN_SLASH_COMMANDS, findExactModelReferenceMatch: resolver.findExactModelReferenceMatch,
    findInitialModel: resolver.findInitialModel, processImage: image.processImage, CacheWarmer: warmer.CacheWarmer,
    settings: options => openSettings(settings, options),
    offline: () => /^(1|true|yes)$/i.test(process.env.PI_OFFLINE ?? ''),
    async mcp() {
      const [config, runtime, resources, tools, auth, browser] = await Promise.all(['extensions/mcp/config.js', 'extensions/mcp/runtime.js', 'extensions/mcp/resources.js', 'extensions/mcp/tools.js', 'core/auth-storage.js', 'utils/open-browser.js'].map(file => import(dist(file))));
      return { ...config, ...runtime, ...resources, ...tools, ...auth, ...browser };
    },
    builtInExtensions: extensions.builtInExtensions, resolveProjectTrusted: trust.resolveProjectTrusted,
    createProjectTrustContext: cliTrust.createProjectTrustContext, theme: theme.theme,
    modelRuntime() {
      const agentDir = pi.getAgentDir();
      return modelRuntime ??= pi.ModelRuntime.create({ authPath: join(agentDir, 'auth.json'), modelsPath: join(agentDir, 'models.json'), signal: AbortSignal.timeout(15_000) }).catch(error => {
        modelRuntime = undefined;
        throw error;
      });
    },
  };
}
