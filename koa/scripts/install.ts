import { spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { lockFile } from '../koa-store.ts';
import pkg from '../package.json' with { type: 'json' };

const root = join(import.meta.dirname, '..');

// A rename cannot replace a directory by a link, so the directory of an old koa first moves to `aside`.
function publish(path: string, write: (temporary: string) => void, aside?: string): void {
  const temporary = `${path}.${randomUUID()}.new`;
  write(temporary);
  if (aside) renameSync(path, aside);
  try { renameSync(temporary, path); }
  catch (error) {
    if (aside) renameSync(aside, path);
    rmSync(temporary, { recursive: true, force: true });
    throw error;
  }
  if (aside) console.log(`The files of the old koa are now in ${aside}. You can delete this directory when no old koa runs.`);
}

export function install(out: string, prefix: string, processes: () => string | undefined): void {
  const share = join(prefix, 'share'), builds = join(share, `${pkg.name}-builds`);
  mkdirSync(share, { recursive: true });
  const lock = lockFile(builds);
  if (!lock) throw Error(`Another install of ${pkg.name} into ${prefix} runs. Install again when it ends.`);
  try { installLocked(out, prefix, share, builds, processes); } finally { lock.close(); }
}

function installLocked(out: string, prefix: string, share: string, builds: string, processes: () => string | undefined): void {
  const { name } = pkg, link = join(share, name);
  const existing = lstatSync(link, { throwIfNoEntry: false });
  const isOld = !!existing?.isDirectory() && existsSync(join(link, 'server.js'));
  if (existing && !existing.isSymbolicLink() && !isOld) throw Error(`${link} is not a link that an install of ${name} made; move it away and install again`);
  const before = existing && !isOld ? readlinkSync(link) : undefined;
  const lock = createHash('sha256').update(readFileSync(join(root, 'package-lock.json'))).update(readFileSync(join(root, 'scripts/packages.ts'))).digest('hex').slice(0, 16);
  const { build, files }: { build: string; files: string } = JSON.parse(readFileSync(join(out, 'share', name, 'build.json'), 'utf8'));
  const now = join(`${name}-builds`, lock, `${build}-${files}`);
  mkdirSync(builds, { recursive: true });
  mkdirSync(join(prefix, 'bin'), { recursive: true });
  if (!existsSync(join(builds, lock))) publish(join(builds, lock), path => cpSync(join(out, 'node_modules'), join(path, 'node_modules'), { recursive: true }));
  if (!existsSync(join(share, now))) publish(join(share, now), path => cpSync(join(out, 'share', name), path, { recursive: true }));
  if (before !== now) publish(link, path => symlinkSync(now, path), isOld ? `${link}.old-${randomBytes(4).toString('hex')}` : undefined);
  publish(join(prefix, 'bin', name), path => cpSync(join(out, 'bin', name), path));
  if (before === now) return;

  const kept = [now, ...(before ? [before] : [])].map(path => join(share, path));
  const unused = readdirSync(builds).map(entry => join(builds, entry)).flatMap(path => kept.some(build => dirname(build) === path)
    ? readdirSync(path).filter(entry => entry !== 'node_modules').map(entry => join(path, entry)).filter(path => !kept.includes(path)) : [path]);
  for (const path of unused) {
    if (processes()?.includes(`/share/${name}/server.js`) !== false) return;
    rmSync(path, { recursive: true });
  }
}

if (import.meta.main) {
  const [out, prefix] = process.argv.slice(2);
  install(out, prefix, () => {
    const { status, stdout } = spawnSync('ps', ['-axww', '-o', 'command='], { encoding: 'utf8', maxBuffer: 1 << 28 });
    return status === 0 ? stdout : undefined;
  });
}
