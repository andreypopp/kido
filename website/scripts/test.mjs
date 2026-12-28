import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import ts from 'typescript';
import { deployment } from '../site.config.mjs';
import { check, options } from './bundle.mjs';

const skill = '../../koa/skills/koa-extension';
const page = '../dist/docs/koa-api';
const html = readFileSync(`${page}/index.html`, 'utf8');
const guide = readFileSync('../dist/docs/koa-extensions/index.html', 'utf8');
const base = deployment.base.replace(/\/$/, '');
for (const [slug, body] of [['koa-api', html], ['koa-extensions', guide]]) {
  assert(body.includes(`href="${base}/docs/${slug}/" aria-current="page"`));
  for (const [, id] of body.matchAll(/href="#([^"]+)"/g)) assert(body.includes(`id="${id}"`), id);
}
assert(guide.includes(`rel="next" href="${base}/docs/koa-api/"`));
assert(html.includes(`rel="prev" href="${base}/docs/koa-extensions/"`));
assert(guide.includes('href="../koa-api/"'));
assert(guide.includes('href="../koa-api/koa-extension.d.ts" download'));
for (const file of ['SKILL.md', 'examples/guard.ts', 'examples/todo.ts']) {
  assert(guide.includes(`href="https://github.com/andreypopp/kido/blob/main/koa/skills/koa-extension/${file}"`), file);
}
assert.match(html, /href="\.\/koa-extension\.d\.ts" download/);
const headings = new Map([...html.matchAll(/<h4 id="([^"]+)">([^<]+)<\/h4>/g)].map(([, id, name]) => [id, name]));
for (const [, id] of guide.matchAll(/href="\.\.\/koa-api\/#([^"]+)"/g)) assert(html.includes(`id="${id}"`), id);
for (const [id, name] of headings) assert(html.includes(`href="#${id}"><code>${name}</code>`), name);

const file = `${page}/koa-extension.d.ts`;
const bytes = readFileSync(file);
assert.deepEqual(bytes, readFileSync(`${skill}/koa-extension.d.ts`));
assert.doesNotMatch(bytes.toString(), /node_modules|\/Users\/|\/home\/|import\(|\.\.\//);
const dir = mkdtempSync(join(tmpdir(), 'koa-extension-'));
try {
  const download = `${dir}/koa-extension.d.ts`;
  writeFileSync(download, bytes);
  const api = readFileSync(`${skill}/API.md`, 'utf8');
  writeFileSync(`${dir}/my-extension.ts`, api.match(/```ts\n([\s\S]*?)```/)[1]);
  const args = api.replace(/\\\n  /g, '').match(/^npx tsc (.+)$/m)[1].split(' ');
  execFileSync(process.execPath, [resolve('node_modules/typescript/bin/tsc'), ...args], { cwd: dir, stdio: 'inherit', timeout: 30000 });

  for (const dep of ['@types/node', 'undici-types']) cpSync(`node_modules/${dep}`, `${dir}/node_modules/${dep}`, { recursive: true });
  cpSync('consumer.mts', `${dir}/consumer.mts`);
  cpSync(`${skill}/examples`, `${dir}/examples`, { recursive: true });
  writeFileSync(`${dir}/examples/count-words.ts`, readFileSync(`${skill}/GUIDE.md`, 'utf8').match(/```ts\n([\s\S]*?)```/)[1]);
  const examples = readdirSync(`${dir}/examples`).filter(f => f.endsWith('.ts')).map(f => `${dir}/examples/${f}`);
  const program = ts.createProgram([download, `${dir}/consumer.mts`, ...examples],
    { ...options, typeRoots: [`${dir}/node_modules/@types`], noEmit: true, skipLibCheck: false });
  check(ts.getPreEmitDiagnostics(program));
  const checker = program.getTypeChecker();
  const names = program.getSourceFile(download).statements.flatMap(module => {
    assert(ts.isModuleDeclaration(module));
    return checker.getExportsOfModule(checker.getSymbolAtLocation(module.name)).map(s => s.name);
  });
  assert.deepEqual([...headings.values()].sort(), names.sort());
  console.log(`Checked ${names.length} exports, reference links and the standalone download.`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
