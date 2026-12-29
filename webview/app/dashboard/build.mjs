import { randomUUID } from 'node:crypto';
import { mkdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';

if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('Dashboard requires Node 24 or later.');
const node = await realpath(process.execPath);
if (/[\r\n]/.test(node)) throw new Error('Invalid Node executable path.');
const { appDocument } = await import('../build.ts');
const { buildMarker, renderDashboard } = await import('./document.ts');
const output = resolve(process.argv[2]);
const { outputFiles } = await build({
  absWorkingDir: import.meta.dirname,
  entryPoints: ['page.tsx'],
  outdir: output,
  write: false,
  bundle: true,
  minify: true,
  target: 'safari18',
  tsconfigRaw: { compilerOptions: { jsx: 'react-jsx' } },
  nodePaths: [resolve(import.meta.dirname, '../../ui/node_modules')],
});
const document = appDocument(
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Dashboard</title><!-- style --></head><body><div id="root"></div><!-- script --></body></html>',
  outputFiles.find(file => file.path.endsWith('.css')).text,
  outputFiles.find(file => file.path.endsWith('.js')).text,
  buildMarker, 'build',
);
renderDashboard(document, buildMarker);
await mkdir(output, { recursive: true });
for (const [file, contents] of [['index.html', document], ['node-path', node + '\n']]) {
  const temp = join(output, `${randomUUID()}.tmp`);
  try {
    await writeFile(temp, contents, { flag: 'wx' });
    await rename(temp, join(output, file));
  } finally { await rm(temp, { force: true }); }
}
