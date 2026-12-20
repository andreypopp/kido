import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import pkg from './package.json' with { type: 'json' };

type ModelRuntime = import('@earendil-works/pi-coding-agent').ModelRuntime;
const modelRuntimes = new WeakMap<Sdk['pi']['ModelRuntime'], Promise<ModelRuntime>>();

export type Sdk = {
  pi: typeof import('@earendil-works/pi-coding-agent');
  modelRuntime(): Promise<ModelRuntime>;
  builtInExtensions: import('@earendil-works/pi-coding-agent').ExtensionFactory[];
  resolveProjectTrusted(options: object): Promise<boolean>;
  createProjectTrustContext(options: object): import('@earendil-works/pi-coding-agent').ProjectTrustContext;
  theme: import('@earendil-works/pi-coding-agent').ExtensionUIContext['theme'];
};

export function checkPiVersion(version: string, root: string): void {
  const required = pkg.devDependencies['@earendil-works/pi-coding-agent'];
  const actual = version.split('.').map(Number), minimum = required.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if (actual[i] > minimum[i]) return;
    if (actual[i] < minimum[i]) throw Error(`pi ${version} at ${root} is older than ${required}, which koa needs; upgrade pi`);
  }
}

// The installed koa has no node_modules.
export async function loadSdk(root: string): Promise<Sdk> {
  if (process.env.PI_OFFLINE) process.env.PI_SKIP_VERSION_CHECK = "1";
  checkPiVersion(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version, root);
  const dist = (file: string) => pathToFileURL(join(root, 'dist', file)).href;
  const [index, extensions, trust, cliTrust, theme] = await Promise.all(['index.js', 'extensions/index.js', 'core/project-trust.js', 'cli/project-trust.js', 'modes/interactive/theme/theme.js'].map(file => import(dist(file))));
  const pi: Sdk['pi'] = index;
  return {
    pi, builtInExtensions: extensions.builtInExtensions, resolveProjectTrusted: trust.resolveProjectTrusted,
    createProjectTrustContext: cliTrust.createProjectTrustContext, theme: theme.theme,
    modelRuntime() {
      let pending = modelRuntimes.get(pi.ModelRuntime);
      if (!pending) {
        const agentDir = pi.getAgentDir();
        pending = pi.ModelRuntime.create({ authPath: join(agentDir, 'auth.json'), modelsPath: join(agentDir, 'models.json'), signal: AbortSignal.timeout(15_000) }).catch(error => {
          modelRuntimes.delete(pi.ModelRuntime);
          throw error;
        });
        modelRuntimes.set(pi.ModelRuntime, pending);
      }
      return pending;
    },
  };
}
