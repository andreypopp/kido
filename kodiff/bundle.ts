import { build } from "esbuild";
import { fileURLToPath } from "node:url";

export async function pageBundle() {
  const root = fileURLToPath(new URL(".", import.meta.url));
  const results = await Promise.all([false, true].map(worker => build({
    absWorkingDir: root, entryPoints: worker ? ["page/worker.ts"] : ["page/page.ts", "page/page.css"], bundle: true,
    format: "esm", platform: "browser", target: "safari26", minify: true,
    jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' },
    outdir: "page-output", write: false, metafile: true,
    alias: {
      react: fileURLToPath(new URL("../webview/ui/node_modules/react", import.meta.url)),
      "react-dom": fileURLToPath(new URL("../webview/ui/node_modules/react-dom", import.meta.url)),
      "shiki/langs": `${root}page/${worker ? "empty-langs" : "langs"}.ts`,
      "@pierre/theming/themes": `${root}page/empty-themes.ts`,
      "@pierre/highlights/themes/loader": `${root}page/empty-highlight-themes.ts`,
      "shiki/engine/oniguruma": `${root}page/disabled-oniguruma.ts`,
      "shiki/wasm": `${root}page/disabled-wasm.ts`,
    },
    plugins: [{ name: "kodiff-disabled-wasm", setup(builder) {
      builder.onResolve({ filter: /(?:^|\/)(?:backends\/highlights|highlights-[\w-]+)\.js$/ }, () => ({ path: `${root}page/disabled-highlights.ts` }));
      builder.onResolve({ filter: /(?:^|\/)patch\.wasm\.mjs$/ }, () => ({ path: `${root}page/disabled-patches-wasm.ts` }));
    } }],
  })));
  const result = results[0];
  result.outputFiles.push(...results[1].outputFiles);
  Object.assign(result.metafile.inputs, results[1].metafile.inputs);
  Object.assign(result.metafile.outputs, results[1].metafile.outputs);
  const script = result.outputFiles.find(file => file.path.endsWith("page.js"));
  if (!script) throw Error("page.js is absent");
  if (script.contents.length > 3_600_000) throw Error(`page.js exceeds 3.6 MB: ${script.contents.length} bytes`);
  for (const path of Object.keys(result.metafile.inputs)) {
    if (path.includes("@pierre/diffs/dist/react/")) throw Error("page.js includes @pierre/diffs/react");
    if (/node_modules\/(react|react-dom)\//.test(path) && !path.includes("webview/ui/node_modules/")) throw Error(`React input is outside webview/ui/node_modules: ${path}`);
  }
  const worker = result.outputFiles.find(file => file.path.endsWith("worker.js"));
  const workerMeta = Object.entries(result.metafile.outputs).find(([path]) => path.endsWith("worker.js"))?.[1];
  if (!worker || !workerMeta || workerMeta.imports.length) throw Error("worker.js must be self-contained");
  if (Object.keys(workerMeta.inputs).some(path => /node_modules\/.*(?:\.wasm|\/onig\.wasm|\/backends\/highlights\.|\/worker\/highlights-)/.test(path))) throw Error("worker.js includes a disabled backend");
  if (/\beval\s*\(|\bnew\s+Function\s*\(/.test(worker.text)) throw Error("worker.js contains dynamic code evaluation");
  return result;
}
