import { build } from "esbuild";
import { fileURLToPath } from "node:url";

export async function pageBundle() {
  const root = fileURLToPath(new URL(".", import.meta.url));
  const result = await build({
    absWorkingDir: root, entryPoints: ["page/page.ts", "page/page.css"], bundle: true,
    format: "esm", platform: "browser", target: "safari26", minify: true,
    outdir: "page-output", write: false, metafile: true,
    alias: {
      "shiki/langs": `${root}page/langs.ts`,
      "@pierre/theming/themes": `${root}page/empty-themes.ts`,
      "@pierre/highlights/themes/loader": `${root}page/empty-highlight-themes.ts`,
      "shiki/engine/oniguruma": `${root}page/disabled-oniguruma.ts`,
      "shiki/wasm": `${root}page/disabled-wasm.ts`,
    },
    plugins: [{ name: "kodiff-disabled-wasm", setup(builder) {
      builder.onResolve({ filter: /(?:^|\/)backends\/highlights\.js$/ }, () => ({ path: `${root}page/disabled-highlights.ts` }));
      builder.onResolve({ filter: /(?:^|\/)patch\.wasm\.mjs$/ }, () => ({ path: `${root}page/disabled-patches-wasm.ts` }));
    } }],
  });
  const script = result.outputFiles.find(file => file.path.endsWith("page.js"));
  if (!script) throw Error("page.js is absent");
  if (script.contents.length > 3_500_000) throw Error(`page.js exceeds 3.5 MB: ${script.contents.length} bytes`);
  if (Object.keys(result.metafile.inputs).some(path => /node_modules\/(react|react-dom)\//.test(path)) || /(?:from\s*|import\s*\(|require\s*\()["\']react(?:-dom)?(?:\/[^"]*)?["\']/.test(script.text)) throw Error("page.js references react or react-dom");
  return result;
}
