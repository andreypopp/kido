import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export type Sdk = {
  pi: typeof import('@earendil-works/pi-coding-agent');
  builtInExtensions: import('@earendil-works/pi-coding-agent').ExtensionFactory[];
  resolveProjectTrusted(options: object): Promise<boolean>;
  createProjectTrustContext(options: object): import('@earendil-works/pi-coding-agent').ProjectTrustContext;
  isLocalPath(value: string): boolean;
  resolvePath(value: string, cwd: string): string;
  theme: import('@earendil-works/pi-coding-agent').ExtensionUIContext['theme'];
};

export function checkPiVersion(version: string, root: string): void {
  const required: string = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).devDependencies['@earendil-works/pi-coding-agent'];
  const actual = version.split('.').map(Number), minimum = required.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if (actual[i] > minimum[i]) return;
    if (actual[i] < minimum[i]) throw Error(`pi ${version} at ${root} is older than ${required}, which koa needs; upgrade pi`);
  }
}

// The installed koa has no node_modules.
export async function loadSdk(root: string): Promise<Sdk> {
  checkPiVersion(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version, root);
  const dist = (file: string) => pathToFileURL(join(root, 'dist', file)).href;
  const [index, extensions, trust, cliTrust, paths, theme] = await Promise.all(['index.js', 'extensions/index.js', 'core/project-trust.js', 'cli/project-trust.js', 'utils/paths.js', 'modes/interactive/theme/theme.js'].map(file => import(dist(file))));
  return { pi: index, builtInExtensions: extensions.builtInExtensions, resolveProjectTrusted: trust.resolveProjectTrusted, createProjectTrustContext: cliTrust.createProjectTrustContext, isLocalPath: paths.isLocalPath, resolvePath: paths.resolvePath, theme: theme.theme };
}
