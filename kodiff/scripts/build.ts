import { readFile, writeFile, readdir } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import type { Metafile } from "esbuild";

const output = resolve(process.argv[2]);
const bundles: Metafile[] = await Promise.all([join(output, "page-meta.json"), "../build/kodiff-worker/meta.json"].map(async path => JSON.parse(await readFile(path, "utf8"))));
const packages = new Set<string>();
for (const input of Object.keys(Object.assign({}, ...bundles.map(bundle => bundle.inputs)))) {
  if (!input.includes("node_modules/")) continue;
  let directory = dirname(resolve(input));
  while (directory !== dirname(directory)) {
    try {
      const metadata = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
      if (metadata.name && metadata.version) { packages.add(directory); break; }
    } catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; }
    directory = dirname(directory);
  }
}
let notices = "# Bundled package notices\n";
for (const directory of [...packages].sort()) {
  const metadata = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
  notices += `\n## ${metadata.name}@${metadata.version}\n`;
  const licences = (await readdir(directory)).filter(name => /^(licen[cs]e|notice|copying)([.-]|$)/i.test(name));
  if (!licences.length) {
    const readme = await readFile(join(directory, "README.md"), "utf8");
    const licence = readme.match(/^# MIT license\n[\s\S]*/m)?.[0];
    if (!licence) throw Error(`No licence or notice in ${relative(process.cwd(), directory)}`);
    notices += `\n${licence}\n`;
  }
  for (const name of licences.sort()) notices += `\n### ${name}\n\n${await readFile(join(directory, name), "utf8")}\n`;
}
await writeFile(join(output, "share/kodiff/NOTICES.md"), notices);
