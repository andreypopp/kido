import { resolve } from 'node:path';
import { build, context } from 'esbuild';
import { pageOptions } from '../koa-assemble.ts';

const [, , out, watch] = process.argv;
const outdir = resolve(out);
const options = await pageOptions(new URL('../', import.meta.url));
const page = { ...options, entryPoints: [...options.entryPoints, 'page/page.html'], loader: { '.html': 'copy' } as const, outdir };
await build({ absWorkingDir: options.absWorkingDir, entryPoints: ['page/find.ts'], bundle: true, platform: 'node', format: 'esm', outfile: resolve(outdir, 'page/find.ts') });
if (watch === '--watch') await (await context(page)).watch();
else await build(page);
