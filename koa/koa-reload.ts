import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync, type Dirent } from 'node:fs';
import { opendir, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { which } from './koa-child.ts';
import type { Problem } from './koa-contract.ts';
import { ownSettingsPath, programName, type Sdk } from './koa-sdk.ts';
import koSkill from './skills/ko/SKILL.md' with { type: 'text' };

const read = (file: string): string | undefined => { try { return readFileSync(file, 'utf8'); } catch { return undefined; } };

export function writeSkill(agentDir: string): string {
  const skills = join(agentDir, programName, 'skills'), file = join(skills, 'ko', 'SKILL.md');
  if (read(file) !== koSkill) {
    mkdirSync(dirname(file), { recursive: true });
    const temporary = `${file}.${randomUUID()}`;
    writeFileSync(temporary, koSkill);
    renameSync(temporary, file);
  }
  return skills;
}

export const newProblems = (found: readonly Problem[], present: readonly Problem[]): Problem[] => found.filter(({ path, message }) => !present.some(known => known.path === path && known.message === message));

const MAX_STAMPS = 2000;

// Undefined when the directories have more entries than the limit.
async function stamps(directories: Iterable<string>): Promise<string[] | undefined> {
  const found = [...directories], open = [...found];
  let count = 0;
  for (const directory of open) {
    const entries: Dirent[] = [];
    try {
      for await (const entry of await opendir(directory)) {
        if (++count > MAX_STAMPS) return undefined;
        entries.push(entry);
      }
    } catch { continue; }
    for (const entry of entries.sort((a, b) => a.name < b.name ? -1 : 1)) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules' && entry.name !== '.git') { found.push(path); open.push(path); }
        continue;
      }
      const facts = await stat(path).catch(() => undefined);
      found.push(facts ? `${path}:${facts.size}:${facts.mtimeMs}` : path);
    }
  }
  return found;
}

export async function reloadId({ library, agentDir, cwd, env, current }: { library: Pick<Sdk, 'pi' | 'settings'>; agentDir: string; cwd: string; env: NodeJS.ProcessEnv; current: string | undefined }): Promise<string> {
  const launcher = which(programName, env.PATH ?? '', cwd);
  const build = launcher && read(join(dirname(realpathSync(launcher)), '..', 'share', programName, 'build.json'));
  if (!build) return randomUUID();
  const hash = createHash('sha256').update(build);
  for (const file of [join(agentDir, 'settings.json'), ownSettingsPath(agentDir), join(agentDir, 'mcp.json'), join(agentDir, 'models.json')]) hash.update(`\0${file}\0${read(file) ?? ''}`);
  const settingsManager = library.settings({ agentDir, cwd, trusted: false });
  const { extensions } = await new library.pi.DefaultPackageManager({ cwd, agentDir, settingsManager }).resolve(async () => 'skip');
  const plugins = await stamps(new Set(extensions.map(({ path, metadata }) => metadata.packageRoot ?? dirname(path))));
  if (!plugins) return randomUUID();
  for (const stamp of plugins) hash.update(`\0${stamp}`);
  const id = hash.digest('hex').slice(0, 40);
  return id === current ? `${id}-${randomUUID().slice(0, 8)}` : id;
}
