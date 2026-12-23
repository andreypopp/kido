import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import pkg from '../package.json' with { type: 'json' };

const root = join(import.meta.dirname, '..');

function publish(path: string, write: (temporary: string) => void): void {
  const temporary = `${path}.${randomUUID()}.new`;
  write(temporary);
  renameSync(temporary, path);
}

export function install(out: string, prefix: string, processes: () => string | undefined): void {
  const { name } = pkg, share = join(prefix, 'share'), link = join(share, name), builds = join(share, `${name}-builds`);
  const existing = lstatSync(link, { throwIfNoEntry: false });
  if (existing && !existing.isSymbolicLink()) throw Error(`${link} is not a link that an install of ${name} made; move it away and install again`);
  const before = existing && readlinkSync(link);
  const lock = createHash('sha256').update(readFileSync(join(root, 'package-lock.json'))).update(readFileSync(join(root, 'scripts/packages.ts'))).digest('hex').slice(0, 16);
  const { build, files }: { build: string; files: string } = JSON.parse(readFileSync(join(out, 'share', name, 'build.json'), 'utf8'));
  const now = join(`${name}-builds`, lock, `${build}-${files}`);
  mkdirSync(builds, { recursive: true });
  mkdirSync(join(prefix, 'bin'), { recursive: true });
  if (!existsSync(join(builds, lock))) publish(join(builds, lock), path => cpSync(join(out, 'node_modules'), join(path, 'node_modules'), { recursive: true }));
  if (!existsSync(join(share, now))) publish(join(share, now), path => cpSync(join(out, 'share', name), path, { recursive: true }));
  publish(join(prefix, 'bin', name), path => cpSync(join(out, 'bin', name), path));
  if (before === now) return;
  publish(link, path => symlinkSync(now, path));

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
