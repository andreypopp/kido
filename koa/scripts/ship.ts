// Puts the files that Node loads as they are, and the skills, beside server.js.
import { createHash } from 'node:crypto';
import { cpSync, globSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [share] = process.argv.slice(2), root = join(import.meta.dirname, '..'), hash = createHash('sha256');
for (const directory of ['extension', 'skills']) cpSync(join(root, directory), join(share, directory), { recursive: true });
for (const file of globSync(['extension/**/*.*', 'skills/**/*.*'], { cwd: root }).sort()) hash.update(`${file}\0`).update(readFileSync(join(root, file))).update('\0');
const manifest = join(share, 'build.json');
writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest, 'utf8')), files: hash.digest('hex').slice(0, 16) }));
