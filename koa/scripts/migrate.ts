// Takes the files of koa out of the directory of pi: `node koa/scripts/migrate.ts` prints the steps, `--apply` does them.
// It prints names and never values, deletes nothing, and does not open auth.json or mcp-auth.json.
import { execFile } from 'node:child_process';
import { chmod, copyFile, lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { parseArgs } from 'node:util';
import { koaDirs } from '../koa-sdk.ts';

const { values } = parseArgs({ options: { apply: { type: 'boolean', default: false } } });
let { apply } = values;
const old = join(homedir(), '.pi', 'agent'), oldKoa = join(old, 'koa-durable'), dirs = koaDirs(process.env, homedir());
const PRIVATE = ['settings.json', 'models.json', 'mcp.json'];
const FILES = [...PRIVATE.slice(1), 'trust.json', 'AGENTS.md', 'SYSTEM.md', 'APPEND_SYSTEM.md', 'claude-bridge.json'];
const TREES = ['skills', 'prompts', 'extensions', 'npm', 'claude-bridge'], NOT_FOR_KOA = ['pi-idle-compact.ts', 'pi-minimalist.ts'];
const MOVED = ['sessions', 'agents', 'runs'];

const codeOf = (error: unknown) => error instanceof Error && 'code' in error ? error.code : undefined;
const kindOf = async (path: string) => {
  try { const at = await lstat(path); return at.isDirectory() ? 'directory' : at.isSymbolicLink() ? 'link' : 'file'; }
  catch (error) { if (codeOf(error) === 'ENOENT') return undefined; throw error; }
};
const say = (text: string) => { console.log(text); };
const kept = (target: string) => { say(`keep   ${target} (it exists)`); };

function run(command: string, args: string[]): Promise<{ code: unknown; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { maxBuffer: 1 << 28 }, (error, stdout, stderr) => {
      if (codeOf(error) === 'ENOENT') reject(Error(`${command} is not on PATH. The script needs it to find the processes that use the files.`));
      else resolve({ code: error ? codeOf(error) ?? 'a signal' : 0, stdout, stderr });
    });
  });
}

// A copy has another name until it is complete. A run that was cut leaves it.
async function copy(target: string, write: (temporary: string) => Promise<unknown>) {
  if (!apply) return;
  const temporary = join(dirname(target), `.${basename(target)}.migrate`);
  try {
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await rm(temporary, { recursive: true, force: true });
    await write(temporary);
    await rename(temporary, target);
  } catch (error) { await rm(temporary, { recursive: true, force: true }); throw error; }
}

// pi read the relative paths of both files from `old`. One below a tree that the script copies stays.
const rebase = (path: string) => /^\.\.?\//.test(path) && !TREES.includes(relative(old, join(old, path)).split('/')[0] ?? '') ? join(old, path) : path;
const rebased = (entry: unknown) => typeof entry === 'string' ? rebase(entry)
  : typeof entry === 'object' && entry && 'source' in entry && typeof entry.source === 'string' ? { ...entry, source: rebase(entry.source) } : entry;

async function readSettings(path: string): Promise<Record<string, unknown>> {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch { throw Error(`${path} is not JSON.`); }   // the text of the error of JSON.parse holds a part of the file
}

async function copySettings() {
  const target = join(dirs.config, 'settings.json'), found = [];
  for (const path of [join(old, 'settings.json'), join(oldKoa, 'settings.json')]) if (await kindOf(path)) found.push(path);
  if (!found.length) return;
  const wanted: Record<string, unknown> = Object.assign({}, ...await Promise.all(found.map(readSettings)));
  for (const key of ['packages', 'extensions', 'skills', 'prompts', 'themes']) if (Array.isArray(wanted[key])) wanted[key] = wanted[key].map(rebased);
  // A koa that started first made a file with its own keys.
  const own = await kindOf(target) ? await readSettings(target) : undefined, added = Object.keys(wanted).filter(key => !Object.hasOwn(own ?? {}, key));
  if (own && !added.length) return kept(target);
  say(own ? `add    to ${target}: ${added.join(', ')}` : `write  ${target} from ${found.join(' with the keys of ')}${found.length > 1 ? ' over it' : ''}`);
  await copy(target, temporary => writeFile(temporary, `${JSON.stringify({ ...own, ...wanted, ...own }, null, 2)}\n`, { mode: 0o600 }));
}

async function copyOne(name: string, directory: string) {
  const source = join(old, name), target = join(directory, name);
  if (!await kindOf(source)) return;
  if (await kindOf(target)) return kept(target);
  const left = name === 'extensions' ? NOT_FOR_KOA : [];
  say(`copy   ${source} -> ${target}${left.length ? ` without ${left.join(' and ')}` : ''}`);
  await copy(target, async temporary => {
    if (!TREES.includes(name)) {
      await copyFile(source, temporary);
      if (PRIVATE.includes(name)) await chmod(temporary, 0o600);
      return;
    }
    const { code, stderr } = await run('cp', [process.platform === 'darwin' ? '-cpR' : '-pR', source, temporary]);
    if (code !== 0) throw Error(`cp ${source} failed: ${stderr}`);
    for (const file of left) await rm(join(temporary, file), { force: true });
  });
}

async function moveOne(source: string, target: string) {
  say(`move   ${source} -> ${target}`);
  if (!apply) return;
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  try { await rename(source, target); }
  catch (error) { throw codeOf(error) === 'EXDEV' ? Error(`${source} and ${target} are on different file systems. The script only renames. Nothing of ${source} moved.`) : error; }
}

async function move(source: string, target: string): Promise<void> {
  const from = await kindOf(source), to = await kindOf(target);
  if (!from) return;
  if (!to) return moveOne(source, target);
  if (from !== 'directory' || to !== 'directory') return kept(target);
  // The files of one database move together, the database last: a stop in between leaves a group that the next run completes.
  const groups = Map.groupBy((await readdir(source)).sort(), name => /^(.*\.sqlite)(-wal|-shm|\.lock|\.lock-journal)?$/.exec(name)?.[1]);
  for (const [database, names] of groups) {
    const there = database ? (await Promise.all([...new Set([database, ...names])].map(async name => await kindOf(join(target, name)) ? [name] : []))).flat() : [];
    if (there.length) {
      say(`keep   ${join(source, database ?? '')} and the files of it (${target} has ${there.join(', ')})`);
      continue;
    }
    for (const name of names.sort((a, b) => Number(a === database) - Number(b === database))) await move(join(source, name), join(target, name));
  }
}

async function users(): Promise<string[]> {
  const found: string[] = [];
  const { code, stdout, stderr } = await run('ps', ['-axo', 'pid=,command=']);
  if (code !== 0) throw Error(`ps failed: ${stderr}`);
  for (const line of stdout.split('\n')) {
    // The program is node, by a path that can have spaces, and only options come before the file.
    const [, pid, server] = /^\s*(\d+)\s+(?:\/(?:(?! -).)*\/)?node[\w.-]*\s(?:-.*?\s)?(\S*\/share\/koa-durable\/server\.js)(?:\s|$)/.exec(line) ?? [];
    if (pid && server && !/^(\/private)?\/tmp\//.test(server)) found.push(`process ${pid} runs ${server}`);
  }
  for (const name of MOVED) {
    const directory = join(oldKoa, name), kind = await kindOf(directory);
    if (kind === 'link') throw Error(`${directory} is a link. The script cannot see which processes use its files, and does not move it.`);
    if (kind !== 'directory') continue;
    // lsof also exits 1 when no process has a file open.
    const { code: exit, stdout: open, stderr: failure } = await run('lsof', ['-w', '-F', 'pn', '+D', await realpath(directory)]);
    if (exit !== 0 && exit !== 1 || exit === 1 && !open && failure.trim()) throw Error(`lsof failed: ${failure}`);
    let pid = '';
    for (const line of open.split('\n')) {
      if (line.startsWith('p')) pid = line.slice(1);
      if (line.startsWith('n')) found.push(`process ${pid} has ${line.slice(1)} open`);
    }
  }
  return found;
}

function refuse(state: string, found: string[]): boolean {
  if (!found.length) return false;
  say(`${state}: koa is in use. Use /quit in each pane, then start the script again.\n${found.map(line => `  ${line}`).join('\n')}`);
  process.exitCode = 1;
  return true;
}

async function steps() {
  await copySettings();
  for (const name of [...FILES, ...TREES]) await copyOne(name, dirs.config);
  await copyOne('models-store.json', dirs.cache);
  if (await kindOf(join(oldKoa, 'agents'))) say('note   a session names the file of each of its subagents by its old path: koa does not resume these subagents');
  // The copies can take minutes.
  if (apply && refuse('The copies are done, and nothing moved', await users())) return;
  for (const name of MOVED) await move(join(oldKoa, name), join(dirs.state, name));
  if (!process.exitCode) say(`${apply ? '' : 'Nothing changed. Use --apply to do these steps.\n'}Sign in with /login in koa-durable.`);
}

try {
  if (!await kindOf(old)) throw Error(`${old} does not exist.`);
  const found = await users();
  if (found.length) { apply = false; process.exitCode = 1; }
  if (apply) { await mkdir(dirs.config, { recursive: true, mode: 0o700 }); await chmod(dirs.config, 0o700); }
  await steps();
  refuse('Nothing changed', found);
} catch (error) {
  console.error(`koa: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
