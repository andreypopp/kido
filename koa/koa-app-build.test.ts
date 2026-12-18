import assert from "node:assert/strict";
import { mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";
import { appPlugin } from "../webview/app/build.ts";

const typescript = await import('typescript/unstable/sync');
const ast = await import('typescript/unstable/ast');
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

test('the app plugin identifies upload positions and byte results', async t => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'koa-app-bytes-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = join(dir, 'tsconfig.json');
  await writeFile(config, JSON.stringify({ compilerOptions: { target: 'ES2024', strict: true } }));
  const file = join(dir, 'bytes.ts');
  const header = `"use server"; import type { Upload as Input } from ${JSON.stringify(join(root, '../webview/app/server.ts'))};`;
  await writeFile(file, `${header}
    interface File { id: string }
    export async function put(this: void, name: string, file: Input, thumbnail: Input) { return file.size + thumbnail.size; }
    export async function get(): Promise<Blob> { return new Blob(); }
    export async function getFile(): Promise<globalThis.File> { return new globalThis.File([], "name"); }
    export async function local(): Promise<File> { return { id: "local" }; }
  `);
  const kinds: unknown[] = [];
  const compile = (bundle: boolean) => build({
    absWorkingDir: dir, entryPoints: [file], bundle, write: false, format: 'esm', logLevel: 'silent',
    plugins: [appPlugin({ root: dir, tsconfig: config, typescript, ast, build: 'test', found: ({ exports }) => kinds.push(...exports.map(({ name, kind }) => [name, kind])) })],
  });
  const { outputFiles } = await compile(false);
  assert.deepEqual(kinds, [
    ['put', { type: 'call', uploads: [1, 2] }], ['get', { type: 'bytes' }], ['getFile', { type: 'bytes' }],
    ['local', { type: 'call', uploads: [] }],
  ]);
  assert.match(outputFiles[0].text, /const put = \$upload\("bytes", "put", \[1, 2\]\);/);
  assert.match(outputFiles[0].text, /const get = \$bytes\("bytes", "get"\);/);
  assert.match(outputFiles[0].text, /const local = \$call\("bytes", "local"\);/);
  const bundled = (await compile(true)).outputFiles[0].text;
  const exports = await import(`data:text/javascript;base64,${Buffer.from(bundled).toString('base64')}`);
  assert.equal(typeof exports.put, 'function');
  assert.equal(typeof exports.get, 'function');
  for (const parameter of ['file?: Input', 'file: Input | string']) {
    await writeFile(file, `${header} export async function put(${parameter}) {}`);
    await assert.rejects(compile(false), /must use Upload as a required call parameter/);
  }
});

test('the app plugin refuses late directives and unsupported value exports', async t => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'koa-app-build-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  assert.equal((await readdir(root)).some(name => /^\.app-(?:build|bytes)-/.test(name)), false);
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
      plugins: [appPlugin({ root: dir, tsconfig: config, typescript, ast, build: 'test' })],
    }), error);
  }
});
