import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { programName } from './koa-sdk.ts';

export const share = fileURLToPath(new URL(`../build/koa/share/${programName}/`, import.meta.url));
export const manifest = (dir = share): { build: string; server: string } => JSON.parse(readFileSync(join(dir, 'build.json'), 'utf8'));
export const buildId = () => manifest().build;

export function builtPage() {
  const document = readFileSync(join(share, 'index.html'), 'utf8');
  const style = document.match(/<style>([\s\S]*?)<\/style>/)?.[1];
  const script = document.match(/<script type="module">([\s\S]*?)<\/script>/)?.[1];
  assert.ok(style !== undefined && script !== undefined);
  return { document, style, script, build: buildId() };
}
