import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, type Dirent } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import type { Dirs } from './koa-contract.ts';
import { read } from './koa-file.ts';
import { koaRoot, type Sdk } from './koa-sdk.ts';

const TYPED = ['pi-durable', 'chord', 'pi-ai', 'pi-schema', 'pi-coding-agent'];

function write(file: string, text: string): void {
  if (read(file) === text) return;
  mkdirSync(dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}`;
  writeFileSync(temporary, text);
  renameSync(temporary, file);
}

// tsc does not follow the link of the install to the packages, so these are the paths of the build that runs.
function typesOf(root: string, packages: string): Record<string, string[]> {
  const paths: Record<string, string[]> = { 'koa:extension': [join(root, 'extension/index.ts')], 'koa:extension/test': [join(root, 'extension/test.ts')] };
  for (const name of TYPED) {
    const directory = join(packages, '@earendil-works', name), { exports }: { exports: Record<string, { types?: string } | string> } = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
    for (const [key, target] of Object.entries(exports)) if (typeof target === 'object' && target.types) paths[`@earendil-works/${name}${key.slice(1)}`] = [join(directory, target.types)];
  }
  return paths;
}

// The state directory of the skills belongs to koa alone, so all that this build does not ship goes:
// a skill or a file of an earlier build. Another koa can do the same at the same time.
function prune(directory: string, shipped: ReadonlyMap<string, boolean>, prefix = ''): void {
  let entries: Dirent[];
  try { entries = readdirSync(directory, { withFileTypes: true }); }
  catch (error) { if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return; throw error; }
  for (const entry of entries) {
    const name = join(prefix, entry.name), path = join(directory, entry.name);
    // A temporary file of write() in another process stays.
    if (shipped.get(name.replace(/\.[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/, '')) === false && entry.isFile()) continue;
    // A symbolic link is no directory here, so nothing outside is read or removed.
    if (entry.isDirectory() && shipped.get(name)) prune(path, shipped, name);
    else rmSync(path, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** Makes `to` hold the files of `from`. `to` is koa's alone, so what `from` does not have goes. */
export function syncSkills(from: string, to: string): void {
  // By path below `from`: whether it is a directory.
  const shipped = new Map([[join('koa-extension', 'tsconfig.json'), false]]);
  const files: string[] = [];
  for (const entry of readdirSync(from, { recursive: true, withFileTypes: true })) {
    const name = relative(from, join(entry.parentPath, entry.name));
    shipped.set(name, entry.isDirectory());
    if (entry.isFile()) files.push(name);
  }
  // A build without its skills must not remove them. A link as `to` can lead to files of the user.
  if (files.length && !lstatSync(to, { throwIfNoEntry: false })?.isSymbolicLink()) prune(to, shipped);
  // After the prune, so that no write goes through a link in the place of a skill.
  for (const name of files) write(join(to, name), readFileSync(join(from, name), 'utf8'));
}

// Gives the directory of each skill of koa. STATE is not the place of the build, which an install replaces.
export function writeSkills(pi: Pick<Sdk['pi'], 'getPackageDir'>, dirs: Dirs): { ko: string; app: string; extension: string } {
  const root = koaRoot(pi), from = join(root, 'skills'), to = join(dirs.state, 'skills'), packages = join(pi.getPackageDir(), '../..');
  syncSkills(from, to);
  const extension = join(to, 'koa-extension'), config = join(extension, 'tsconfig.json'), own = join(dirs.config, 'extensions');
  write(config, `${JSON.stringify({ compilerOptions: {
    strict: true, noEmit: true, target: 'ES2024', lib: ['ES2024'], module: 'ESNext', moduleResolution: 'Bundler', allowImportingTsExtensions: true, erasableSyntaxOnly: true, verbatimModuleSyntax: true, skipLibCheck: true,
    types: ['node'], typeRoots: [join(packages, '@types')], paths: typesOf(root, packages),
  }, exclude: ['koa-extension.d.ts'] }, undefined, 2)}\n`);
  if (existsSync(own) && !existsSync(join(own, 'tsconfig.json'))) write(join(own, 'tsconfig.json'), `${JSON.stringify({ extends: config }, undefined, 2)}\n`);
  return { ko: join(to, 'ko'), app: join(to, 'koapp'), extension };
}
