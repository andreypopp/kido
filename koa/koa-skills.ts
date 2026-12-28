import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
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

// Gives the directory of each skill of koa. STATE is not the place of the build, which an install replaces.
export function writeSkills(pi: Pick<Sdk['pi'], 'getPackageDir'>, dirs: Dirs): { ko: string; app: string; extension: string } {
  const root = koaRoot(pi), from = join(root, 'skills'), to = join(dirs.state, 'skills'), packages = join(pi.getPackageDir(), '../..');
  for (const entry of readdirSync(from, { recursive: true, withFileTypes: true })) if (entry.isFile()) {
    const file = join(entry.parentPath, entry.name);
    write(join(to, file.slice(from.length)), readFileSync(file, 'utf8'));
  }
  const extension = join(to, 'koa-extension'), config = join(extension, 'tsconfig.json'), own = join(dirs.config, 'extensions');
  write(config, `${JSON.stringify({ compilerOptions: {
    strict: true, noEmit: true, target: 'ES2024', lib: ['ES2024'], module: 'ESNext', moduleResolution: 'Bundler', allowImportingTsExtensions: true, erasableSyntaxOnly: true, verbatimModuleSyntax: true, skipLibCheck: true,
    types: ['node'], typeRoots: [join(packages, '@types')], paths: typesOf(root, packages),
  }, exclude: ['koa-extension.d.ts'] }, undefined, 2)}\n`);
  if (existsSync(own) && !existsSync(join(own, 'tsconfig.json'))) write(join(own, 'tsconfig.json'), `${JSON.stringify({ extends: config }, undefined, 2)}\n`);
  return { ko: join(to, 'ko'), app: join(to, 'ko-app'), extension };
}
