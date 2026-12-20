import { build } from "esbuild";
import { mkdir, writeFile } from "node:fs/promises";
import { replacements } from "../bundle.ts";

const output = "../build/kodiff-worker";
const result = await build({
  entryPoints: ["page/worker.ts"], outfile: `${output}/worker.js`, bundle: true, format: "esm", platform: "browser", target: "safari26",
  define: { "process.env.NODE_ENV": '"production"' }, write: false, metafile: true, plugins: [replacements("worker")],
});
const [worker] = result.outputFiles;
const [metadata] = Object.values(result.metafile.outputs);
if (!worker || !metadata || metadata.imports.length) throw Error("worker.js must be self-contained");
if (Object.keys(metadata.inputs).some(path => /node_modules\/.*(?:\.wasm|\/onig\.wasm|\/backends\/highlights\.|\/worker\/highlights-)/.test(path))) throw Error("worker.js includes a disabled backend");
if (/\beval\s*\(|\bnew\s+Function\s*\(/.test(worker.text)) throw Error("worker.js contains dynamic code evaluation");
await mkdir(output, { recursive: true });
await writeFile(`${output}/meta.json`, JSON.stringify(result.metafile));
await writeFile(`${output}/worker.txt`, worker.contents);
