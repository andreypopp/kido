import { execFileSync } from 'node:child_process';
import { cpSync, readdirSync, rmSync, mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';

const [target] = process.argv.slice(2);
const root = join(import.meta.dirname, '..'), stage = `${target}.new`;
const unused: { reason: string; file?: RegExp; directory?: RegExp }[] = [
  { reason: 'Node loads no TypeScript from node_modules', file: /\.[cm]?ts$|\.tsbuildinfo$/ },
  { reason: 'source maps', file: /\.map$/ },
  { reason: 'documents, but not licences', file: /^(?!.*(licen[cs]e|notice|third.?party|copying)).*\.md$/i },
  { reason: 'documents, examples and tests', directory: /(^|\/)(docs|examples?|tests?)$/ },
  { reason: 'links to the commands of packages', directory: /(^|\/)\.bin$/ },
  { reason: 'a second copy of pi, for the pi command', directory: /^@earendil-works\/pi-coding-agent\/dist\/bundle$/ },
  { reason: 'the plugin builder of chord', directory: /^(@esbuild|esbuild)$/ },
];

// The system prompt names these paths, and the agent reads them to write an extension.
const kept = /^@earendil-works\/pi-coding-agent\/(README\.md|docs|examples)$/;

function prune(directory: string): void {
  for (const entry of readdirSync(join(stage, 'node_modules', directory), { withFileTypes: true })) {
    const path = directory ? `${directory}/${entry.name}` : entry.name;
    if (kept.test(path)) continue;
    if (unused.some(rule => entry.isDirectory() ? rule.directory?.test(path) : rule.file?.test(entry.name))) {
      rmSync(join(stage, 'node_modules', path), { recursive: true });
    } else if (entry.isDirectory()) prune(path);
  }
}

rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });
for (const name of ['package.json', 'package-lock.json']) cpSync(join(root, name), join(stage, name));
execFileSync('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--silent'], { cwd: stage, stdio: 'inherit' });
prune('');
rmSync(target, { recursive: true, force: true });
renameSync(join(stage, 'node_modules'), target);
rmSync(stage, { recursive: true });
