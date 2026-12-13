import { build } from "esbuild";
import { mkdir, readFile, writeFile, copyFile, readdir } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { pageBundle } from "../bundle.ts";

const output = resolve(process.argv[2] ?? "../build/kodiff");
const share = join(output, "share/kodiff");
await mkdir(share, { recursive: true });
await mkdir(join(output, "bin"), { recursive: true });
const page = await pageBundle();
await writeFile(join(output, "page-meta.json"), JSON.stringify(page.metafile, null, 2));
for (const file of page.outputFiles) await writeFile(join(share, file.path.split("/").at(-1) ?? ""), file.contents);
await copyFile("page/page.html", join(share, "page.html"));
await copyFile("bin/kodiff", join(output, "bin/kodiff"));
await build({ entryPoints: ["kodiff.ts"], outfile: join(share, "kodiff.js"), bundle: true, platform: "node", format: "esm", target: "node24" });
const packages = new Set<string>();
for (const input of Object.keys(page.metafile.inputs)) {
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
await writeFile(join(share, "NOTICES.md"), notices);
process.stdout.write(`worker.js: ${page.outputFiles.find(file => file.path.endsWith("worker.js"))?.contents.length} bytes\n`);
process.stdout.write(`page.js: ${page.outputFiles.find(file => file.path.endsWith("page.js"))?.contents.length} bytes\n`);
