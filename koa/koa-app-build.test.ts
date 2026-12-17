import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";
import { appPlugin } from "../webview/app/build.ts";

const typescript = await import('typescript/unstable/sync');
const root = import.meta.dirname;

test('the app plugin stubs call and stream names and permits type exports', async () => {
  const { outputFiles } = await build({
    absWorkingDir: root, entryPoints: ['testdata/rpc-kinds.ts'], write: false, format: 'esm',
    plugins: [appPlugin({ root, tsconfig: join(root, 'tsconfig.json'), typescript, build: 'test' })],
  });
  assert.match(outputFiles[0].text, /const call = \$call\("testdata\/rpc-kinds", "call"\);/);
  assert.match(outputFiles[0].text, /const stream = \$stream\("testdata\/rpc-kinds", "stream"\);/);
  assert.doesNotMatch(outputFiles[0].text, /yield 1|export type/);
});

test('the app plugin refuses late directives and unsupported value exports', async t => {
  const dir = await mkdtemp(join(root, '.app-build-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = join(dir, 'tsconfig.json');
  await writeFile(config, JSON.stringify({ compilerOptions: { target: 'ES2024' } }));
  for (const [filename, source, error] of [
    ['late.ts', 'const x = 1; "use server";', /must be the first statement/],
    ['default.ts', '"use server"; export default async function f() {}', /must be a named async function/],
    ['const.ts', '"use server"; export const f = async () => {};', /must be a named async function/],
    ['star.ts', '"use server"; export * from "./const.ts";', /export an async function declaration/],
    ['alias.ts', '"use server"; export { f } from "./const.ts";', /export an async function declaration/],
    ['sync.ts', '"use server"; export function f() {}', /must be a named async function/],
    ['return.ts', '"use server"; export async function f(): number { return 1; }', /invalid return type/],
  ] as const) {
    await writeFile(join(dir, filename), source);
    await assert.rejects(build({
      absWorkingDir: dir, entryPoints: [filename], bundle: true, write: false, logLevel: 'silent',
      plugins: [appPlugin({ root: dir, tsconfig: config, typescript, build: 'test' })],
    }), error);
  }
});
