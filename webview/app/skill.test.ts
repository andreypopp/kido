// The programs of koa's koapp skill: `koapp check` passes and the definitions of the services load.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { prepareMigration } from "./migrate.ts";

const skill = join(import.meta.dirname, "../../koa/skills/koapp");

test("the programs of the koapp skill pass the checks", { timeout: 60_000 }, async t => {
  for (const [document, pages] of [["SKILL.md", ["hello/page.ts", ".koapp/apps/types.ts"]], ["DATA.md", [".koapp/apps/todos.ts"]]] as const) {
    const root = await realpath(await mkdtemp(join(tmpdir(), "koapp-skill-")));
    t.after(() => rm(root, { recursive: true, force: true }));
    const text = await readFile(join(skill, document), "utf8");
    const files = new Map([...text.matchAll(/^```ts\n\/\/ (\S+\.ts)\n(.*?)^```$/gms)].map(match => [match[1]!, match[2]!]));
    // A service is checked through a page which imports its type.
    if (document === "SKILL.md") files.set(".koapp/apps/types.ts", 'import type note from "../services/note.ts";\nexport type Note = typeof note;\n');
    for (const [name, source] of files) {
      await mkdir(dirname(join(root, name)), { recursive: true });
      await writeFile(join(root, name), source);
    }
    for (const page of pages) {
      await promisify(execFile)(join(import.meta.dirname, "bin/koapp"), ["check", join(root, page)])
        .catch(error => assert.fail(`${document}: ${error.stderr}`));
    }
    const command = { name: "migrate", drop: [], empty: [], check: true, backup: false } as const;
    const op = (await prepareMigration(root, { ...command, drop: [], empty: [] }, "", new AbortController().signal)).request();
    assert.equal(op.services.length, 1, document);
  }
});
