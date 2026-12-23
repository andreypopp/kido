import { execFileSync } from 'node:child_process';
import { cpSync, globSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { build } from 'esbuild';

const [target] = process.argv.slice(2);
const root = join(import.meta.dirname, '..'), stage = `${target}.new`;
const unused: { reason: string; file?: RegExp; directory?: RegExp }[] = [
  { reason: 'Node loads no TypeScript from node_modules', file: /\.[cm]?ts$|\.tsbuildinfo$/ },
  { reason: 'source maps', file: /\.map$/ },
  { reason: 'documents, but not licences', file: /^(?!.*(licen[cs]e|notice|third.?party|copying)).*\.md$/i },
  { reason: 'documents, examples and tests', directory: /(^|\/)(docs|examples?|tests?)$/ },
  { reason: 'links to the commands of packages', directory: /(^|\/)\.bin$/ },
  { reason: 'a second copy of pi, for the pi command', directory: /^@earendil-works\/pi-coding-agent\/dist\/bundle$/ },
  { reason: 'a package of knip, which npm keeps as an optional peer of the model SDKs', directory: /^zod$/ },
  { reason: 'the plugin builder of chord', directory: /^(@esbuild|esbuild)$/ },
];

// The system prompt names the paths of pi, and the agent reads them to write an extension. pi's jiti loads the memory from its TypeScript.
const kept = /^(@earendil-works\/pi-(coding-agent\/(README\.md|docs|examples)|durable\/README\.md)|pi-observational-memory\/dist)$/;
// For the type check of an extension of koa.
const types = /^@earendil-works\/.*\.d\.ts$/;

function prune(directory: string): void {
  for (const entry of readdirSync(join(stage, 'node_modules', directory), { withFileTypes: true })) {
    const path = directory ? `${directory}/${entry.name}` : entry.name;
    if (kept.test(path) || types.test(path)) continue;
    if (unused.some(rule => entry.isDirectory() ? rule.directory?.test(path) : rule.file?.test(entry.name))) {
      rmSync(join(stage, 'node_modules', path), { recursive: true });
    } else if (entry.isDirectory()) prune(path);
  }
}

// The files that koa or a package loads by its path and not by an export.
const loaded = [
  'pi-ai/dist/auth/oauth/*.js', 'pi-ai/dist/api/bedrock-converse-stream.js', 'pi-ai/dist/providers/all.js', 'pi-ai/dist/utils/{estimate,event-stream,streaming-json,transcript}.js', 'pi-tui/dist/index.js',
  `pi-coding-agent/dist/{${[
    'core/auth-guidance', 'core/auth-storage', 'core/bash-executor', 'core/cache-warmer', 'core/compaction/utils', 'core/extensions/loader', 'core/extensions/pi-ai-extension-view', 'core/model-resolver', 
    'core/prompt-templates', 'core/settings-manager', 'core/slash-commands', 'core/system-prompt', 'extensions/codemode/tool', 'extensions/mcp/config', 'extensions/mcp/resources',
    'extensions/mcp/runtime', 'extensions/mcp/tools', 'modes/interactive/theme/theme', 'utils/image-process', 'utils/open-browser',
  ].join()}}.js`,
];
const elsewhere = /cloudflare|worker|testing|\/(bundle|react)\/|dist\/node\//;

type Target = string | { import?: string; default?: string };

// Node needs most of the start to open each file of pi. This puts the files in few chunks; each entry file then exports from its chunk, so a module has one copy for koa, for pi and for a plugin.
async function joinModules(modules: string): Promise<void> {
  const scope = join(modules, '@earendil-works'), out = join(modules, '.koa');
  const exported = globSync(['*/package.json', '../typebox/package.json'], { cwd: scope }).flatMap(file => {
    const { exports = {} }: { exports?: Record<string, Target> } = JSON.parse(readFileSync(join(scope, file), 'utf8'));
    return Object.values(exports).map(target => typeof target === 'string' ? target : target.import ?? target.default ?? '')
      .filter(path => /\.m?js$/.test(path) && !path.includes('*') && !elsewhere.test(path)).map(path => join(dirname(file), path));
  });
  const entries = [...new Set([...exported, ...globSync(loaded, { cwd: scope })])];
  const { metafile } = await build({
    absWorkingDir: scope, entryPoints: Object.fromEntries(entries.map(file => [file.replace(/\.m?js$/, '').replaceAll('/', '--'), file])),
    outdir: out, bundle: true, splitting: true, format: 'esm', platform: 'node', target: 'node24', metafile: true, logLevel: 'warning', external: ['esbuild'],
    banner: { js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);' },
    plugins: [{ name: 'koa-packages', setup({ onLoad, onResolve, resolve }) {
      // These find files beside them.
      onResolve({ filter: /^(jiti|@silvia-odwyer\/photon-node)(\/|$)/ }, async ({ path, pluginData, ...from }) => {
        if (pluginData === 'found') return;
        const found = await resolve(path, { ...from, pluginData: 'found' });
        return found.errors.length ? { errors: found.errors } : { path: relative(out, found.path), external: true };
      });
      onLoad({ filter: /\/@earendil-works\/.*\.js$/ }, ({ path }) => {
        const text = readFileSync(path, 'utf8'), url = `new URL(${JSON.stringify(relative(out, path))}, import.meta.url)`;
        return text.includes('import.meta.url') ? { contents: text.replaceAll('import.meta.url', `${url}.href`), loader: 'js' } : undefined;
      });
    } }],
  });
  writeFileSync(join(out, 'package.json'), '{"type":"module"}\n');
  for (const [output, { entryPoint, exports }] of Object.entries(metafile.outputs)) {
    if (!entryPoint || !entries.includes(entryPoint)) continue;
    const file = join(scope, entryPoint), chunk = JSON.stringify(relative(dirname(file), join(scope, output)));
    writeFileSync(file, `export * from ${chunk};\n${exports.includes('default') ? `export { default } from ${chunk};\n` : ''}`);
  }
}

rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });
for (const name of ['package.json', 'package-lock.json']) cpSync(join(root, name), join(stage, name));
execFileSync('npm', ['ci', '--allow-git=root', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--silent'], { cwd: stage, stdio: 'inherit' });
prune('');
for (const name of ['@types/node', 'undici-types']) cpSync(join(root, 'node_modules', name), join(stage, 'node_modules', name), { recursive: true });
await joinModules(realpathSync(join(stage, 'node_modules')));
rmSync(target, { recursive: true, force: true });
renameSync(join(stage, 'node_modules'), target);
rmSync(stage, { recursive: true });
