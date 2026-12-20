import type { Plugin } from "esbuild";
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

export function replacements(surface: "page" | "worker"): Plugin {
  return { name: `kodiff-${surface}`, setup(builder) {
    builder.initialOptions.minify = true;
    const path = (name: string) => fileURLToPath(new URL(`page/${name}.ts`, import.meta.url));
    const aliases = new Map([
      ["shiki/langs", surface === "worker" ? "empty-langs" : "langs"],
      ["@pierre/theming/themes", "empty-themes"],
      ["@pierre/highlights/themes/loader", "empty-highlight-themes"],
      ["shiki/engine/oniguruma", "disabled-oniguruma"],
      ["shiki/wasm", "disabled-wasm"],
    ]);
    builder.onResolve({ filter: /^(?:shiki\/|@pierre\/)/ }, args => {
      const name = aliases.get(args.path);
      if (name) return { path: path(name) };
    });
    builder.onResolve({ filter: /(?:^|\/)(?:backends\/highlights|highlights-[\w-]+)\.js$/ }, () => ({ path: path("disabled-highlights") }));
    builder.onResolve({ filter: /(?:^|\/)patch\.wasm\.mjs$/ }, () => ({ path: path("disabled-patches-wasm") }));
    if (surface === "page") builder.onEnd(async result => {
      if (result.errors.length) return;
      const script = result.outputFiles?.find(file => file.path.endsWith(".js"));
      if (!script || !result.metafile) throw Error("Missing page bundle or metafile");
      if (script.contents.length > 3_600_000) throw Error(`page.js exceeds 3.6 MB: ${script.contents.length} bytes`);
      for (const input of Object.keys(result.metafile.inputs)) {
        if (input.includes("@pierre/diffs/dist/react/")) throw Error("page.js includes @pierre/diffs/react");
        if (/node_modules\/(react|react-dom)\//.test(input) && !input.includes("webview/ui/node_modules/")) throw Error(`React input is outside webview/ui/node_modules: ${input}`);
      }
      if (process.env.KODIFF_PAGE_META) await writeFile(process.env.KODIFF_PAGE_META, JSON.stringify(result.metafile));
    });
  } };
}

export default replacements("page");
