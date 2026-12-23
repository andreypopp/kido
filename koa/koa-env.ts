import type { Context } from '@earendil-works/chord/context';
import { createFindTool, createFindToolDefinition, createGrepToolDefinition, createLsTool, createLsToolDefinition, DEFAULT_MAX_BYTES, type FindOperations, formatSize, type GrepToolInput, type LsOperations, truncateHead, truncateLine } from '@earendil-works/pi-coding-agent';
import { defineExtension, defineTool, type Extension } from '@earendil-works/pi-durable';
import { type BinaryReader, type DirReader, err, type ExecutionEnv, ExecutionError, FileError, type FileInfo, type FileKind, type FileWatcher, LineScanner, ok, type Result, type ShellExecOptions, type ShellExecResult, StreamDecoder, type TextLine, type TextLineReader, toError } from '@earendil-works/pi-durable/env';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { delimiter, join, posix } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import type { components } from '../webview/ko-api.d.ts';
import type { OpenEnv, StartRun } from './koa-contract.ts';
import type { JobEnd } from './records.ts';
import { apiArgs, type ExecOptions, KO_TIMEOUT_MS, lineReader, runCommand, runtimeExec } from './runtime-exec.ts';
import { errorText, isRecord, isString } from './text.ts';

type Api = components['schemas'];
type PathMap = Api['PathMap'];

// ---- the host ----

type HostPlan = { cwd: string; agentDir: string; env: NodeJS.ProcessEnv; shell: { shell: string; args: string[] }; session?: () => Record<string, string | undefined> };

function getShellEnv(agentDir: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const bin = join(agentDir, 'bin');
  const key = Object.keys(env).find((name) => name.toLowerCase() === 'path') ?? 'PATH';
  const path = env[key] ?? '';
  return { ...env, [key]: path.split(delimiter).filter(Boolean).includes(bin) ? path : [bin, path].filter(Boolean).join(delimiter) };
}

export class HostEnv extends NodeExecutionEnv {
  readonly kind = 'host';
  readonly #plan: HostPlan;

  constructor(plan: HostPlan) {
    super({ cwd: plan.cwd });
    this.#plan = plan;
  }

  argv(command: string): string[] {
    return [this.#plan.shell.shell, ...this.#plan.shell.args, command];
  }

  commandEnv(): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries({ ...getShellEnv(this.#plan.agentDir, this.#plan.env), ...this.#plan.session?.() })) if (value !== undefined) env[key] = value;
    return env;
  }

  // NodeExecutionEnv merges process.env, which in a shared koa belongs to another pane.
  override exec(command: string | readonly string[], options: ShellExecOptions | undefined, context: Context): Promise<Result<ShellExecResult, ExecutionError>> {
    const env = options?.inheritEnv === false ? options.env : { ...this.commandEnv(), ...options?.env };
    return super.exec(isString(command) ? this.argv(command) : command, { ...options, ...(env === undefined ? {} : { env }), inheritEnv: false }, context);
  }
}

export const createHostEnv = (plan: HostPlan): HostEnv => new HostEnv(plan);

// ---- one exec session ----

type Target = { readonly ko: string; readonly name: string; readonly env: NodeJS.ProcessEnv };
type Ran = { out: Buffer; err: string; code: number | null };

// The Linux numbers: an exec session reports a signal by name.
const SIGNAL_NUMBERS: Record<Exclude<Api['ExitSignal'], 'OTHER'>, number> = { HUP: 1, INT: 2, QUIT: 3, ILL: 4, TRAP: 5, ABRT: 6, BUS: 7, FPE: 8, KILL: 9, USR1: 10, SEGV: 11, USR2: 12, PIPE: 13, ALRM: 14, TERM: 15 };

function execCode(end: JobEnd): number | null {
  if (end.type === 'exit') return end.code;
  const signal = end.type === 'signal' ? Object.entries(SIGNAL_NUMBERS).find(([name]) => `SIG${name}` === end.signal)?.[1] : undefined;
  return signal === undefined ? null : 128 + signal;
}

function abortable<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('aborted'));
      return;
    }
    const onAbort = (): void => reject(new Error('aborted'));
    signal?.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal?.removeEventListener('abort', onAbort));
  });
}

async function execRun(target: Target, options: Omit<ExecOptions, 'env' | 'onStderr'>): Promise<Ran> {
  const out: Buffer[] = [], errors: Buffer[] = [];
  const { end } = await runtimeExec(target.ko, target.name, { onStdout: (data) => out.push(data), ...options, env: target.env, onStderr: (data) => errors.push(data) });
  return { out: Buffer.concat(out), err: Buffer.concat(errors).toString('utf8'), code: execCode(end) };
}

const commandFailure = (ran: Pick<Ran, 'err' | 'code'>, program: string): Error => new Error(ran.err.trim() || `${program} exited with ${ran.code}`);

// ---- the scripts: absolute paths are arguments, so none looks like an option ----

const EXISTS = `[ -e "$1" ] || { ls -ld "$1/." >/dev/null; exit 1; }
`;
const NAMED = `[ -e "$1" ] || [ -L "$1" ] || { ls -ld "$1" >/dev/null; exit 1; }
`;
const IS_DIRECTORY = 11, NOT_REGULAR = 12, REPLACED = 13, NOT_DIRECTORY = 14, IS_SYMLINK = 15;
const REFUSALS = new Map<number | null, [FileError['code'], string]>([
  [IS_DIRECTORY, ['is_directory', 'EISDIR: illegal operation on a directory']],
  [NOT_REGULAR, ['invalid', 'Not a regular file']],
  [REPLACED, ['invalid', 'The path names another file now']],
  [NOT_DIRECTORY, ['not_directory', 'Not a directory']],
  [IS_SYMLINK, ['invalid', 'Refusing to follow a symbolic link']],
]);
// GNU and busybox take -c, BSD takes -f.
const STAT = `if stat -c %f / >/dev/null 2>&1; then f=-c w='%f %s %Y %y %d:%i' n=%n; else f=-f w='%Xp %z %Fm - %d:%i' n=%N; fi
`;
const REGULAR = `${EXISTS}[ ! -d "$1" ] || exit ${IS_DIRECTORY}
[ -f "$1" ] || exit ${NOT_REGULAR}
`;
const SAME = `${STAT}${EXISTS}[ "$(stat -L $f %d:%i "$1")" = "$2" ] || exit ${REPLACED}
`;
const TEMP = 'umask 077; T=${TMPDIR:-/tmp}; T=${T%/}\n';
const BLOCK = 64 * 1024;
// ko's client drops the link when more than 8 MiB of input wait to be sent.
const STAGE_BYTES = 4 * 1024 * 1024;
// The server gives the ko inside the runtime the command, its cwd and its environment in one frame.
const REQUEST_BYTES = 64 * 1024;
const PAGE_BYTES = 32 * 1024;

const SCRIPTS = {
  context: `d=\${1:-$(pwd)}
printf '%s\\0' "$d"
while :; do
  for f in AGENTS.override.md AGENTS.md AGENTS.MD CLAUDE.md CLAUDE.MD; do
    if [ -f "$d/$f" ] && [ -r "$d/$f" ]; then printf '%s\\0' "$d/$f"; cat "$d/$f"; printf '\\0'; break; fi
  done
  [ "$d" = / ] || [ "$d" = . ] && break
  d=$(dirname -- "$d")
done`,
  facts: `printf '%s\\n' "$HOME"; for p in bash fd rg; do command -v "$p" 2>/dev/null; done; exit 0`,
  info: `${STAT}${NAMED}stat $f "$w" "$1"`,
  load: `${STAT}[ -z "$3" ] || [ ! -L "$1" ] || exit ${IS_SYMLINK}
${REGULAR}m=$(stat -L $f "$w" "$1") || exit 1
printf '%s\\n' "$m"
s=\${m#* }
[ "\${s%% *}" -le "$2" ] || exit 0
cat "$1" && printf '\\n' && stat -L $f "$w" "$1"`,
  reinfo: `${SAME}stat -L $f "$w" "$1"`,
  range: `${SAME}exec dd if="$1" bs=${BLOCK} skip="$3" count="$4"`,
  scan: `${SAME}exec cat "$1"`,
  // The last copy ignores a cancel's SIGTERM; only ko's SIGKILL at the escalation can cut it.
  write: `mkdir -p "$2" || exit 1
u=$(umask)
if [ "$5" ]; then t=$5; [ -f "$t" ] || { echo 'the content did not arrive whole' >&2; exit 1; }; else ${TEMP}t=$(mktemp "$T/koa-write.XXXXXX") || exit 1; fi
trap 'rm -f "$t"' EXIT
trap 'exit 143' HUP INT TERM
umask "$u"
cat >>"$t" || exit 1
[ $(($(wc -c <"$t"))) -eq "$3" ] || { echo 'the content did not arrive whole' >&2; exit 1; }
trap '' HUP INT TERM
if [ "$4" = append ]; then cat "$t" >>"$1"; else cat "$t" >"$1"; fi`,
  truncate: `${REGULAR}exec dd if=/dev/null of="$1" bs=1 seek="$2" count=0`,
  flushFile: `${REGULAR}{ : >>"$1"; } || exit 1
exec sync "$1"`,
  flushDir: `${EXISTS}[ -d "$1" ] || exit ${NOT_DIRECTORY}
exec sync "$1"`,
  // As rename(2): two names of one file stay, but a new spelling of a name (macOS) is a rename.
  rename: `${STAT}${NAMED}[ "$1" != "$2" ] || exit 0
if [ -e "$2" ] || [ -L "$2" ]; then
  if [ "$(stat $f %d:%i "$1")" = "$(stat $f %d:%i "$2")" ]; then
    for n in "\${2%/*}"/* "\${2%/*}"/.*; do [ "$n" != "$2" ] || exit 0; done
    t=$2.koa-$$
    mv -f "$1" "$t" || exit 1
    mv -f "$t" "$2" && exit 0
    mv -f "$t" "$1"
    exit 1
  fi
fi
if [ -d "$1" ] && [ ! -L "$1" ]; then case $2 in "$1"/*) echo "mv: $1: Invalid argument" >&2; exit 1;; esac; fi
if [ -d "$2" ] && [ ! -L "$2" ]; then
  if [ ! -d "$1" ] || [ -L "$1" ]; then echo "mv: $2: Is a directory" >&2; exit 1; fi
  rmdir "$2" || exit 1
elif [ -d "$1" ] && [ ! -L "$1" ] && { [ -e "$2" ] || [ -L "$2" ]; }; then echo "mv: $2: Not a directory" >&2; exit 1
elif [ -d "$2" ]; then rm -f "$2" || exit 1
fi
exec mv -f "$1" "$2"`,
  createDir: 'if [ "$2" ]; then exec mkdir -p "$1"; else exec mkdir "$1"; fi',
  remove: `[ "$3" ] || ${NAMED}if [ "$2" ]; then exec rm -rf "$1"; fi
[ ! -d "$1" ] || [ -L "$1" ] || { echo "rm: $1: is a directory, and recursive is not set" >&2; exit 1; }
exec rm -f "$1"`,
  canonical: `${EXISTS}if command -v realpath >/dev/null 2>&1; then exec realpath "$1"; fi
exec readlink -f "$1"`,
  tempDir: `${TEMP}exec mktemp -d "$T/$1XXXXXX"`,
  tempFile: `${TEMP}d=$(mktemp -d "$T/tmp-XXXXXX") && : >"$d/$1" && printf '%s\\n' "$d/$1"`,
  staged: `${TEMP}exec mktemp "$T/koa-write.XXXXXX"`,
  stage: `[ -f "$1" ] && cat >>"$1" && [ $(($(wc -c <"$1"))) -eq "$2" ] || { echo 'the content did not arrive whole' >&2; exit 1; }`,
  names: `${EXISTS}[ -d "$1" ] || exit ${NOT_DIRECTORY}
ls "$1/" >/dev/null || exit 1
cd "$1/" || exit 1
for n in * .[!.]* ..?*; do if [ -e "$n" ] || [ -L "$n" ]; then printf '%s\\0' "$n"; fi; done`,
  entries: `${STAT}cd "$1" || exit 1
shift
stat $f "$w $n" "$@" 2>/dev/null
exit 0`,
};

const LOAD_BYTES = 16 * 1024 * 1024;
const WHOLE_BYTES = 64 * 1024 * 1024;

type Stats = { mode: number; size: number; mtimeMs: number; id: string };
const STATS = /([0-9a-f]+) (\d+) (-?\d+)(?:\.(\d+))? (?:-|\S+ [\d:]+(?:\.(\d+))?(?: [-+]\d{4})?) (\d+:\d+)/iy;

function parseStats(text: string, at = 0): { stats: Stats; end: number } | undefined {
  STATS.lastIndex = at;
  const found = STATS.exec(text);
  if (!found) return undefined;
  const [, mode = '', size, seconds, bsd, gnu, id = ''] = found;
  return { stats: { mode: Number.parseInt(mode, 16), size: Number(size), mtimeMs: Number(seconds) * 1000 + Number((bsd ?? gnu ?? '').padEnd(9, '0').slice(0, 9)) / 1e6, id }, end: STATS.lastIndex };
}

function statsOf(text: string): Stats {
  const parsed = parseStats(text);
  if (!parsed) throw new FileError('unknown', `stat gave ${JSON.stringify(text.slice(0, 200))}`);
  return parsed.stats;
}

const KINDS = new Map<number, FileKind>([[0x8000, 'file'], [0x4000, 'directory'], [0xa000, 'symlink']]);

function infoOf(path: string, { mode, size, mtimeMs }: Stats): FileInfo | undefined {
  const kind = KINDS.get(mode & 0xf000);
  return kind && { name: posix.basename(path), path, kind, size, mtimeMs };
}

const MESSAGES: [RegExp, FileError['code']][] = [
  [/(?:no such file(?: or directory)?|directory nonexistent|nonexistent directory)$/im, 'not_found'],
  [/(?:permission denied|operation not permitted)$/im, 'permission_denied'],
  [/not a directory$/im, 'not_directory'],
  [/is a directory$/im, 'is_directory'],
  [/(?:invalid argument|to a subdirectory of itself.*)$/im, 'invalid'],
];

function scriptError(ran: Pick<Ran, 'err' | 'code'>): FileError {
  const refusal = REFUSALS.get(ran.code);
  if (refusal) return new FileError(...refusal);
  const message = ran.err.split('\n').filter((line) => !/^\d+\+\d+ records |^\d+ bytes /.test(line)).join('\n').trim() || `the runtime's sh exited with ${ran.code}`;
  return new FileError(MESSAGES.find(([pattern]) => pattern.test(message))?.[1] ?? 'unknown', message);
}

// ---- the readers ----

type Script = (script: string, args: string[], signal: AbortSignal | undefined, options?: Pick<ExecOptions, 'input' | 'onStdout'>) => Promise<Buffer>;

async function attempt<T>(path: string, signal: AbortSignal | undefined, work: () => Promise<T>): Promise<Result<T, FileError>> {
  try {
    signal?.throwIfAborted();
    const value = await work();
    signal?.throwIfAborted();
    return ok(value);
  } catch (error) {
    if (signal?.aborted) return err(new FileError('aborted', 'aborted', path));
    return err(error instanceof FileError ? Object.assign(error, { path }) : new FileError('unknown', errorText(error), path, toError(error)));
  }
}

type Source = {
  info(signal: AbortSignal | undefined): Promise<Stats>;
  read(offset: number, length: number, signal: AbortSignal | undefined): Promise<Uint8Array>;
  scan(push: (chunk: Uint8Array) => void, signal: AbortSignal | undefined): Promise<void>;
};

const memorySource = (stats: Stats, data: Buffer): Source => ({
  info: async () => ({ ...stats, size: data.length }),
  read: async (offset, length) => new Uint8Array(data.subarray(offset, offset + length)),
  scan: async (push) => push(data),
});

const remoteSource = (run: Script, path: string, { id }: Stats): Source => ({
  info: async (signal) => statsOf((await run(SCRIPTS.reinfo, [path, id], signal)).toString('utf8')),
  async read(offset, length, signal) {
    if (length === 0) return new Uint8Array();
    const skip = Math.floor(offset / BLOCK);
    const blocks = await run(SCRIPTS.range, [path, id, String(skip), String(Math.ceil((offset + length) / BLOCK) - skip)], signal);
    return new Uint8Array(blocks.subarray(offset - skip * BLOCK, offset - skip * BLOCK + length));
  },
  async scan(push, signal) { await run(SCRIPTS.scan, [path, id], signal, { onStdout: push }); },
});

class RuntimeBinaryReader implements BinaryReader {
  readonly #path: string;
  readonly #source: Source;
  #closed = false;

  constructor(path: string, source: Source) {
    this.#path = path;
    this.#source = source;
  }

  #use<T>(context: Context, work: () => Promise<T>): Promise<Result<T, FileError>> {
    return attempt(this.#path, context.abortSignal, async () => {
      if (this.#closed) throw new FileError('invalid', 'Binary reader is closed');
      return work();
    });
  }

  info(context: Context): Promise<Result<FileInfo, FileError>> {
    return this.#use(context, async () => {
      const info = infoOf(this.#path, await this.#source.info(context.abortSignal));
      if (!info) throw new FileError('invalid', 'Unsupported file type');
      return info;
    });
  }

  read(offset: number, length: number, context: Context): Promise<Result<Uint8Array, FileError>> {
    return this.#use(context, async () => {
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0) throw new FileError('invalid', 'Offset and length must be non-negative safe integers');
      return this.#source.read(offset, length, context.abortSignal);
    });
  }

  scanLines({ startLine, endLine }: { startLine: number; endLine?: number }, context: Context): ReturnType<BinaryReader['scanLines']> {
    return this.#use(context, async () => {
      let scanner: LineScanner;
      try { scanner = new LineScanner(startLine, endLine); } catch { throw new FileError('invalid', 'Invalid line range'); }
      await this.#source.scan((chunk) => scanner.push(chunk), context.abortSignal);
      return scanner.finish();
    });
  }

  async close(): Promise<void> { this.#closed = true; }
}

class RuntimeLineReader implements TextLineReader {
  readonly #path: string;
  readonly #source: Source;
  readonly #decoder = new StreamDecoder();
  #offset = 0;
  #text = '';
  #ended = false;
  #closed = false;

  constructor(path: string, source: Source) {
    this.#path = path;
    this.#source = source;
  }

  readLine(context: Context): Promise<Result<TextLine | undefined, FileError>> {
    return attempt(this.#path, context.abortSignal, async () => {
      if (this.#closed) throw new FileError('invalid', 'Text line reader is closed');
      let newline = this.#text.indexOf('\n');
      while (newline < 0 && !this.#ended) {
        const bytes = await this.#source.read(this.#offset, 16 * BLOCK, context.abortSignal);
        context.abortSignal?.throwIfAborted();
        this.#offset += bytes.length;
        this.#ended = bytes.length === 0;
        const text = this.#ended ? this.#decoder.decode() : this.#decoder.decode(bytes);
        const found = text.indexOf('\n');
        if (found >= 0) newline = this.#text.length + found;
        this.#text += text;
      }
      if (newline < 0 && this.#text === '') return undefined;
      const line = { text: newline < 0 ? this.#text : this.#text.slice(0, newline), terminated: newline >= 0 };
      this.#text = newline < 0 ? '' : this.#text.slice(newline + 1);
      return line;
    });
  }

  async close(): Promise<void> { this.#closed = true; }
}

class RuntimeDirReader implements DirReader {
  readonly #path: string;
  readonly #names: string[];
  readonly #run: Script;
  readonly #give: (path: string) => string;
  #closed = false;

  constructor(path: string, names: string[], run: Script, give: (path: string) => string) {
    this.#path = path;
    this.#give = give;
    this.#names = names;
    this.#run = run;
  }

  next(maxEntries: number, context: Context): ReturnType<DirReader['next']> {
    return attempt(this.#give(this.#path), context.abortSignal, async () => {
      if (this.#closed) throw new FileError('invalid', 'Directory reader is closed');
      if (!Number.isSafeInteger(maxEntries) || maxEntries <= 0) throw new FileError('invalid', 'maxEntries must be a positive safe integer');
      const entries: FileInfo[] = [];
      while (this.#names.length > 0 && entries.length < maxEntries) {
        let count = 0, bytes = 0;
        for (const name of this.#names) {
          bytes += Buffer.byteLength(JSON.stringify(`./${name}`)) + 1;
          if (count === maxEntries - entries.length || count > 0 && bytes > PAGE_BYTES) break;
          count++;
        }
        const names = this.#names.slice(0, count);
        const text = (await this.#run(SCRIPTS.entries, [this.#path, ...names.map((name) => `./${name}`)], context.abortSignal)).toString('utf8');
        this.#names.splice(0, count);
        let at = 0;
        for (const name of names) {
          const parsed = parseStats(text, at), tail = ` ./${name}\n`;
          if (!parsed || !text.startsWith(tail, parsed.end)) continue;
          at = parsed.end + tail.length;
          const info = infoOf(this.#give(posix.join(this.#path, name)), parsed.stats);
          if (info) entries.push(info);
        }
      }
      return { entries, done: this.#names.length === 0 };
    });
  }

  async close(): Promise<void> { this.#closed = true; }
}

// ---- the runtime ----

export type RuntimeContext = { cwd: string; contextFiles: { path: string; content: string }[]; problem?: string };
type RuntimePlan = { ko: string; env: NodeJS.ProcessEnv; hostCwd: string; info: Pick<Api['RuntimeInfo'], 'name' | 'paths' | 'cwd' | 'source'> };
type Facts = { home: string; programs: Map<string, string> };

const inside = (path: string, base: string): boolean => path === base || path.startsWith(`${base}/`);
const bare = (path: string): string => path.replace(/\/+$/, '');

function longestHost(paths: PathMap[], path: string): PathMap | undefined {
  return paths.filter(({ host }) => inside(path, bare(host))).reduce<PathMap | undefined>((best, entry) => best && bare(best.host).length >= bare(entry.host).length ? best : entry, undefined);
}

function mapHostPath(paths: PathMap[], path: string): string | undefined {
  const best = longestHost(paths, path);
  return best && posix.join(best.runtime, path.slice(bare(best.host).length));
}

// A path that a runtime prefix holds more closely than a host prefix is already the runtime's.
function mapAbsolute(paths: PathMap[], path: string): string {
  const host = longestHost(paths, path);
  return host && paths.every(({ runtime }) => !inside(path, bare(runtime)) || bare(runtime).length < bare(host.host).length) ? mapHostPath(paths, path) ?? path : path;
}

// `//h/x` is the env's spelling of a runtime path that would map again as a host path.
const isMarked = (path: string): boolean => /^\/\/(?!\/)/.test(path);
const plainPath = (path: string): string => isMarked(path) ? path.slice(1) : path;

function checkRequest(name: string, argv: string[], cwd: string, env: Record<string, string> = {}): void {
  const start = { command: { type: 'argv', argv }, cwd, env: Object.entries(env).map(([key, value]) => ({ name: key, value })), escalation_ms: 1e9 };
  if (Buffer.byteLength(JSON.stringify(start)) > REQUEST_BYTES) throw new Error(`The command is too long for runtime ${name}: at most 64 KiB`);
}

function timeoutMs(seconds: number | undefined): Result<number | undefined, ExecutionError> {
  if (seconds === undefined) return ok(undefined);
  if (!Number.isFinite(seconds) || seconds <= 0) return err(new ExecutionError('timeout', 'Invalid timeout: must be a finite number of seconds'));
  if (seconds * 1000 > 2147483647) return err(new ExecutionError('timeout', 'Invalid timeout: maximum is 2147483.647 seconds'));
  return ok(seconds * 1000);
}

const INSIDE_KO = 'ko enter: ';
const SPILL_GRACE_MS = 5000;

// A command can print the same line with the same status, so the message keeps it.
function startFailure(report: string, code: number | null, cwd: string, program: string): string | undefined {
  const rest = (what: string): string => report.startsWith(`${INSIDE_KO}${what}: `) ? report.slice(INSIDE_KO.length + what.length + 2) : '';
  if (code === 1 && /^[^\n]+\n$/.test(rest(`cwd ${cwd}`))) return `Working directory does not exist: ${cwd}\nCannot execute bash commands.\n${report.trim()}`;
  const text = rest(program);
  if (code === 127 && text === 'command not found\n' || (code === 127 || code === 126 || code === 1) && /^[^\n]* \(os error \d+\)\n$/.test(text)) return report.trim();
  return undefined;
}

export class RuntimeEnv implements ExecutionEnv {
  readonly kind = 'runtime';
  readonly ko: string;
  readonly env: NodeJS.ProcessEnv;
  readonly name: string;
  readonly id: string;
  cwd: string;
  readonly #paths: PathMap[];
  readonly #commands = new Set<() => void>();
  #facts: Promise<Facts> | undefined;
  #context: Promise<RuntimeContext> | undefined;

  constructor({ ko, env, hostCwd, info }: RuntimePlan) {
    this.ko = ko;
    this.env = env;
    this.name = info.name;
    this.id = `ko:${env.KO_SOCKET ?? ''}:${info.source.type === 'session' ? info.source.id : ''}:${info.name}`;
    this.cwd = mapHostPath(info.paths, hostCwd) ?? info.cwd ?? '';
    this.#paths = info.paths;
    this.context().catch(() => {});
  }

  context(signal?: AbortSignal): Promise<RuntimeContext> {
    return abortable(this.#context ??= this.#readContext(this.cwd), signal);
  }

  async #readContext(known: string): Promise<RuntimeContext> {
    try {
      const ran = await execRun(this, { argv: ['sh', '-c', SCRIPTS.context, 'sh', ...(known ? [known] : [])], ...(known ? { cwd: known } : {}) });
      if (ran.code !== 0) throw commandFailure(ran, 'sh');
      const [cwd = '', ...records] = ran.out.toString('utf8').split('\0');
      const contextFiles: RuntimeContext['contextFiles'] = [];
      for (let at = 0; at + 1 < records.length; at += 2) contextFiles.unshift({ path: records[at] ?? '', content: (records[at + 1] ?? '').replace(/^\uFEFF/, '') });
      if (!known) this.cwd = cwd;
      return { cwd, contextFiles };
    } catch (error) {
      this.#context = undefined;
      const message = `runtime ${this.name}: ${errorText(error)}`;
      if (!known) throw new Error(message);
      return { cwd: known, contextFiles: [], problem: `${message}; its context files are not read` };
    }
  }

  facts(signal?: AbortSignal): Promise<Facts> {
    return abortable(this.#facts ??= this.#readFacts(), signal);
  }

  async #readFacts(): Promise<Facts> {
    try {
      const ran = await execRun(this, { argv: ['sh', '-c', SCRIPTS.facts], cwd: '/' });
      if (ran.code !== 0) throw commandFailure(ran, 'sh');
      const [home = '', ...found] = ran.out.toString('utf8').split('\n');
      return { home, programs: new Map(found.filter((line) => line.startsWith('/')).map((path) => [posix.basename(path), path])) };
    } catch (error) {
      this.#facts = undefined;
      throw error;
    }
  }

  async shellArgv(command: string, signal?: AbortSignal): Promise<string[]> {
    return [(await this.facts(signal)).programs.get('bash') ?? 'sh', '-lc', command];
  }

  readonly #give = (path: string): string => mapAbsolute(this.#paths, path) === path ? path : `/${path}`;

  // The plain path in the runtime.
  async #resolve(path: string, signal: AbortSignal | undefined): Promise<string> {
    if (!this.cwd) await this.context(signal);
    if (path === '~' || path.startsWith('~/')) {
      const { home } = await this.facts(signal);
      if (home) return posix.resolve(home, `.${path.slice(1)}`);
    }
    let given = path;
    if (path.startsWith('file://')) try { given = fileURLToPath(path); } catch {}
    const resolved = posix.resolve(this.cwd, given);
    return !given.startsWith('/') || isMarked(given) || resolved === this.cwd ? resolved : mapAbsolute(this.#paths, resolved);
  }

  async #at<T>(path: string, context: Context, work: (resolved: string, signal: AbortSignal | undefined) => Promise<T>): Promise<Result<T, FileError>> {
    const signal = context.abortSignal;
    const resolved = await attempt(path, signal, () => this.#resolve(path, signal));
    return resolved.ok ? attempt(this.#give(resolved.value), signal, () => work(resolved.value, signal)) : resolved;
  }

  readonly #script: Script = async (script, args, signal, options) => {
    const ran = await execRun(this, { ...options, argv: ['sh', '-c', script, 'sh', ...args], cwd: '/', requestEnv: { LC_ALL: 'C' }, signal });
    if (ran.code !== 0) throw scriptError(ran);
    return ran.out;
  };

  async #line(script: string, args: string[], signal: AbortSignal | undefined): Promise<string> {
    return (await this.#script(script, args, signal)).toString('utf8').replace(/\n$/, '');
  }

  // Content above the limit is not read.
  async #load(path: string, limit: number, noFollow: boolean, signal: AbortSignal | undefined): Promise<{ stats: Stats; data?: Buffer }> {
    for (let again = false; ; again = true) {
      const out = await this.#script(SCRIPTS.load, [path, String(limit), noFollow ? '1' : ''], signal);
      const first = out.indexOf(0x0a), stats = statsOf(out.subarray(0, first).toString('utf8'));
      if (first === out.length - 1) return { stats };
      const last = out.lastIndexOf(0x0a, out.length - 2), data = out.subarray(first + 1, last), after = statsOf(out.subarray(last + 1).toString('utf8'));
      const same = after.id === stats.id && after.size === stats.size && after.mtimeMs === stats.mtimeMs;
      if (same || after.id === stats.id && after.size > stats.size && data.length >= stats.size) return { stats: after, data };
      if (again) throw new FileError('unknown', `${path} changed while it was read`);
    }
  }

  async #source(path: string, noFollow: boolean, signal: AbortSignal | undefined): Promise<Source> {
    const { stats, data } = await this.#load(path, LOAD_BYTES, noFollow, signal);
    return data ? memorySource(stats, data) : remoteSource(this.#script, path, stats);
  }

  async #whole(path: string, signal: AbortSignal | undefined): Promise<Buffer> {
    const { stats, data } = await this.#load(path, WHOLE_BYTES, false, signal);
    if (!data) throw new FileError('invalid', `The file has ${stats.size} bytes; a whole read takes at most ${WHOLE_BYTES}`);
    return data;
  }

  absolutePath(path: string, context: Context): Promise<Result<string, FileError>> {
    return this.#at(path, context, async (at) => this.#give(at));
  }

  async joinPath(parts: string[]): Promise<Result<string, FileError>> {
    const joined = posix.join(...parts);
    return ok(isMarked(parts.find(Boolean) ?? '') ? `/${joined}` : joined);
  }

  readTextFile(path: string, context: Context): Promise<Result<string, FileError>> {
    return this.#at(path, context, async (at, signal) => (await this.#whole(at, signal)).toString('utf8'));
  }

  readBinaryFile(path: string, context: Context): Promise<Result<Uint8Array, FileError>> {
    return this.#at(path, context, (at, signal) => this.#whole(at, signal));
  }

  openTextLineReader(path: string, context: Context): Promise<Result<TextLineReader, FileError>> {
    return this.#at(path, context, async (at, signal) => new RuntimeLineReader(this.#give(at), await this.#source(at, false, signal)));
  }

  async readTextLines(path: string, options: { maxLines?: number } | undefined, context: Context): Promise<Result<string[], FileError>> {
    const maxLines = options?.maxLines ?? Infinity, lines: string[] = [];
    if (maxLines <= 0) return ok(lines);
    const opened = await this.openTextLineReader(path, context);
    if (!opened.ok) return opened;
    while (lines.length < maxLines) {
      const line = await opened.value.readLine(context);
      if (!line.ok) return line;
      if (!line.value) break;
      lines.push(line.value.text);
    }
    return ok(lines);
  }

  openBinaryReader(path: string, options: { noFollow?: boolean } | undefined, context: Context): Promise<Result<BinaryReader, FileError>> {
    return this.#at(path, context, async (at, signal) => new RuntimeBinaryReader(this.#give(at), await this.#source(at, options?.noFollow === true, signal)));
  }

  #write(path: string, content: string | Uint8Array, mode: 'write' | 'append', context: Context): Promise<Result<void, FileError>> {
    return this.#at(path, context, async (at, signal) => {
      const input = Buffer.from(content), last = Math.max(0, Math.ceil(input.length / STAGE_BYTES) - 1) * STAGE_BYTES;
      const staged = last > 0 ? await this.#line(SCRIPTS.staged, [], signal) : '';
      try {
        for (let done = 0; done < last; done += STAGE_BYTES) await this.#script(SCRIPTS.stage, [staged, String(done + STAGE_BYTES)], signal, { input: input.subarray(done, done + STAGE_BYTES) });
        await this.#script(SCRIPTS.write, [at, posix.dirname(at), String(input.length), mode, staged], signal, { input: input.subarray(last) });
      } catch (error) {
        const removed = staged && this.#script(SCRIPTS.remove, [staged, '', '1'], undefined).catch(() => {});
        if (!signal?.aborted) await removed;
        throw error;
      }
    });
  }

  writeFile(path: string, content: string | Uint8Array, context: Context): Promise<Result<void, FileError>> { return this.#write(path, content, 'write', context); }
  appendFile(path: string, content: string | Uint8Array, context: Context): Promise<Result<void, FileError>> { return this.#write(path, content, 'append', context); }

  #change(script: string, path: string, args: string[], context: Context): Promise<Result<void, FileError>> {
    return this.#at(path, context, async (at, signal) => { await this.#script(script, [at, ...args], signal); });
  }

  truncateFile(path: string, size: number, context: Context): Promise<Result<void, FileError>> {
    if (!Number.isSafeInteger(size) || size < 0) return Promise.resolve(err(new FileError('invalid', 'File size must be a non-negative safe integer', path)));
    return this.#change(SCRIPTS.truncate, path, [String(size)], context);
  }

  flushFile(path: string, context: Context): Promise<Result<void, FileError>> { return this.#change(SCRIPTS.flushFile, path, [], context); }
  flushDir(path: string, context: Context): Promise<Result<void, FileError>> { return this.#change(SCRIPTS.flushDir, path, [], context); }

  async renameFile(sourcePath: string, destinationPath: string, context: Context): Promise<Result<void, FileError>> {
    const destination = await this.#at(destinationPath, context, async (at) => at);
    return destination.ok ? this.#change(SCRIPTS.rename, sourcePath, [destination.value], context) : destination;
  }

  fileInfo(path: string, context: Context): Promise<Result<FileInfo, FileError>> {
    return this.#at(path, context, async (at, signal) => {
      const info = infoOf(this.#give(at), statsOf((await this.#script(SCRIPTS.info, [at], signal)).toString('utf8')));
      if (!info) throw new FileError('invalid', 'Unsupported file type');
      return info;
    });
  }

  async exists(path: string, context: Context): Promise<Result<boolean, FileError>> {
    const info = await this.fileInfo(path, context);
    if (info.ok) return ok(true);
    return info.error.code === 'not_found' ? ok(false) : info;
  }

  openDirReader(path: string, context: Context): Promise<Result<DirReader, FileError>> {
    return this.#at(path, context, async (at, signal) => new RuntimeDirReader(at, (await this.#script(SCRIPTS.names, [at], signal)).toString('utf8').split('\0').slice(0, -1), this.#script, this.#give));
  }

  async listDir(path: string, context: Context): Promise<Result<FileInfo[], FileError>> {
    const reader = await this.openDirReader(path, context);
    if (!reader.ok) return reader;
    const page = await reader.value.next(Number.MAX_SAFE_INTEGER, context);
    return page.ok ? ok(page.value.entries) : page;
  }

  async watch(): Promise<Result<FileWatcher, FileError>> { return err(new FileError('not_supported', `Runtime ${this.name} does not report file changes`)); }

  canonicalPath(path: string, context: Context): Promise<Result<string, FileError>> {
    return this.#at(path, context, async (at, signal) => this.#give(await this.#line(SCRIPTS.canonical, [at], signal)));
  }

  createDir(path: string, options: { recursive?: boolean } | undefined, context: Context): Promise<Result<void, FileError>> {
    return this.#change(SCRIPTS.createDir, path, [options?.recursive === false ? '' : '1'], context);
  }

  remove(path: string, options: { recursive?: boolean; force?: boolean } | undefined, context: Context): Promise<Result<void, FileError>> {
    return this.#change(SCRIPTS.remove, path, [options?.recursive ? '1' : '', options?.force ? '1' : ''], context);
  }

  createTempDir(prefix: string | undefined, context: Context): Promise<Result<string, FileError>> {
    return this.#at('/', context, async (_at, signal) => this.#give(await this.#line(SCRIPTS.tempDir, [prefix ?? 'tmp-'], signal)));
  }

  createTempFile(options: { prefix?: string; suffix?: string } | undefined, context: Context): Promise<Result<string, FileError>> {
    return this.#at('/', context, async (_at, signal) => this.#give(await this.#line(SCRIPTS.tempFile, [`${options?.prefix ?? ''}${randomUUID()}${options?.suffix ?? ''}`], signal)));
  }

  async exec(command: string | readonly string[], options: ShellExecOptions | undefined, context: Context): Promise<Result<ShellExecResult, ExecutionError>> {
    const signal = context.abortSignal;
    if (signal?.aborted) return err(new ExecutionError('aborted', 'aborted'));
    const limit = timeoutMs(options?.timeout);
    if (!limit.ok) return limit;
    if (options?.inheritEnv === false) return err(new ExecutionError('spawn_error', `Runtime ${this.name} always gives a command its own environment; inheritEnv: false is not supported`));
    if (command.length === 0 && !isString(command)) return err(new ExecutionError('spawn_error', 'Empty argv: no program to run'));

    const stop = new AbortController(), giveUp = new AbortController();
    let child: ChildProcess | undefined, stopped: ExecutionError | undefined, deadline: NodeJS.Timeout | undefined, settled = false;
    const end = (error: ExecutionError): void => {
      if (stopped) return;
      stopped = error;
      stop.abort();
      child?.stdout?.resume();
      deadline = setTimeout(() => giveUp.abort(), SPILL_GRACE_MS);
    };
    const halted = (): ExecutionError | undefined => stopped;
    const onAbort = (): void => end(new ExecutionError('aborted', 'aborted'));
    const timer = limit.value === undefined ? undefined : setTimeout(() => end(new ExecutionError('timeout', `timeout:${options?.timeout}`)), limit.value);
    this.#commands.add(onAbort);
    signal?.addEventListener('abort', onAbort, { once: true });

    const decoders = { stdout: new StreamDecoder(), stderr: new StreamDecoder() };
    const emit = (text: string, stream: 'stdout' | 'stderr'): void => {
      if (settled || text === '' || stopped?.code === 'callback_error') return;
      try { options?.onOutput?.(text, context, { stream }); } catch (error) { end(new ExecutionError('callback_error', errorText(error), toError(error))); }
    };

    const seen: Buffer[] = [];
    let bytes = 0, newlines = 0;
    let spill: { input: PassThrough; written: Promise<string> } | undefined, paused = false;
    const toSpill = (data: Buffer): void => {
      if (!spill || spill.input.destroyed || spill.input.write(data) || stopped || paused) return;
      paused = true;
      child?.stdout?.pause();
      spill.input.once('drain', () => {
        paused = false;
        child?.stdout?.resume();
      });
    };
    const startSpill = (): void => {
      const input = new PassThrough({ highWaterMark: 1024 * 1024 });
      input.on('error', () => {});
      const written = this.#spill(input, giveUp.signal);
      spill = { input, written };
      written.catch((error: unknown) => {
        input.destroy();
        end(new ExecutionError('unknown', `Failed to preserve complete shell output: ${errorText(error)}`, toError(error)));
      });
      for (const data of seen.splice(0)) toSpill(data);
    };
    const finish = async (): Promise<string | undefined> => {
      release();
      emit(decoders.stdout.decode(), 'stdout');
      emit(decoders.stderr.decode(), 'stderr');
      spill?.input.end();
      return spill?.written.catch(() => undefined);
    };
    const receive = (stream: 'stdout' | 'stderr', data: Buffer): void => {
      emit(decoders[stream].decode(data), stream);
      if (!options?.spill) return;
      if (spill) return toSpill(data);
      seen.push(data);
      bytes += data.length;
      for (let at = data.indexOf(0x0a); at >= 0; at = data.indexOf(0x0a, at + 1)) newlines++;
      if (bytes > options.spill.afterBytes || newlines + (data.at(-1) === 0x0a ? 0 : 1) > options.spill.afterLines) startSpill();
    };

    // The ko inside the runtime reports a command that it cannot start in one line on stderr, which is held while it can be that report.
    let held: Buffer | undefined = Buffer.alloc(0);
    const release = (): void => {
      const data = held;
      held = undefined;
      if (data?.length) receive('stderr', data);
    };
    const onStderr = (data: Buffer): void => {
      if (!held) return receive('stderr', data);
      held = Buffer.concat([held, data]);
      const start = held.subarray(0, INSIDE_KO.length).toString('latin1');
      if (held.length > 8192 || !INSIDE_KO.startsWith(start)) release();
    };

    try {
      const cwd = await this.#resolve(options?.cwd || '.', stop.signal);
      const argv = isString(command) ? await this.shellArgv(command, stop.signal) : [...command];
      const early = halted();
      if (early) return err(early);
      const requestEnv = options?.env && Object.keys(options.env).length > 0 ? options.env : undefined;
      try { checkRequest(this.name, argv, cwd, requestEnv); } catch (error) { return err(new ExecutionError('spawn_error', errorText(error))); }
      const { end: ended } = await runtimeExec(this.ko, this.name, {
        env: this.env, argv, cwd, signal: stop.signal, ...(requestEnv ? { requestEnv } : {}),
        onSpawn: (started) => { child = started; },
        onStdout: (data) => { release(); receive('stdout', data); },
        onStderr,
      });
      clearTimeout(timer);
      const code = execCode(ended), refusal = startFailure(held?.toString('utf8') ?? '', code, cwd, argv[0] ?? '');
      if (refusal !== undefined) {
        held = undefined;
        end(new ExecutionError('spawn_error', refusal));
      }
      const spillPath = await finish();
      const reason = halted();
      if (reason) return err(spillPath === undefined ? reason : Object.assign(reason, { spillPath }));
      if (code === null) return err(new ExecutionError('unknown', ended.type === 'failed' ? ended.message : 'the command ended without a status'));
      return ok({ exitCode: code, ...(spillPath === undefined ? {} : { spillPath }) });
    } catch (error) {
      clearTimeout(timer);
      const spillPath = await finish();
      // Only a ko that did not start has a syscall: ko's own text does not tell a runtime that did not start from a lost one.
      const failure = stopped ?? new ExecutionError(isRecord(error) && isString(error.syscall) ? 'spawn_error' : 'unknown', errorText(error), toError(error));
      return err(spillPath === undefined ? failure : Object.assign(failure, { spillPath }));
    } finally {
      settled = true;
      clearTimeout(timer);
      clearTimeout(deadline);
      signal?.removeEventListener('abort', onAbort);
      this.#commands.delete(onAbort);
    }
  }

  async #spill(input: AsyncIterable<Buffer>, signal: AbortSignal): Promise<string> {
    const path = await this.#line(SCRIPTS.tempFile, [`pi-output-${randomUUID()}.log`], signal);
    let waiting: Buffer[] = [], bytes = 0, size = 0;
    const flush = async (): Promise<void> => {
      if (bytes === 0) return;
      const data = Buffer.concat(waiting);
      waiting = [];
      bytes = 0;
      await this.#script(SCRIPTS.stage, [path, String(size += data.length)], signal, { input: data });
    };
    for await (const data of input) {
      waiting.push(data);
      bytes += data.length;
      if (bytes >= STAGE_BYTES) await flush();
    }
    await flush();
    return this.#give(path);
  }

  async cleanup(): Promise<void> { for (const end of this.#commands) end(); }
}

export const runtimePrompt = (env: RuntimeEnv, cwd: string, hostCwd: string, tools: { runtime: string[]; host: string[] }): string =>
  `The tools ${tools.runtime.join(', ')} and the user's ! commands run in runtime ${env.name}, at ${cwd}. Every other tool${tools.host.length ? ` (${tools.host.join(', ')})` : ''} runs on the host, at ${hostCwd}, not in the runtime.`;

export async function shellRun(env: HostEnv | RuntimeEnv, command: string): Promise<Omit<Parameters<StartRun>[0], 'dir'>> {
  if (env.kind === 'host') return { argv: env.argv(command), cwd: env.cwd, env: env.commandEnv() };
  if (!env.cwd) await env.context();
  const argv = await env.shellArgv(command);
  checkRequest(env.name, argv, env.cwd);
  return { argv, cwd: env.cwd, env: env.env, runtime: { ko: env.ko, name: env.name } };
}

// ---- grep, find and ls of a runtime ----

const GREP_MAX_LINE_LENGTH = 500;
const GREP_DEFAULT_LIMIT = 100;

type GrepHit = { file: string; line: number; text: string; match: boolean };

function ripgrepHit(line: string): GrepHit | undefined {
  let event: unknown;
  try {
    event = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isRecord(event) || (event.type !== "match" && event.type !== "context") || !isRecord(event.data)) return undefined;
  const field = (value: unknown): string | undefined => (isRecord(value) ? (typeof value.text === "string" ? value.text : typeof value.bytes === "string" ? Buffer.from(value.bytes, "base64").toString("utf8") : undefined) : undefined);
  const file = field(event.data.path);
  const text = field(event.data.lines);
  if (file === undefined || text === undefined || typeof event.data.line_number !== "number") return undefined;
  return { file, line: event.data.line_number, text: text.replace(/\r?\n$/, ""), match: event.type === "match" };
}

function grepHit(line: string): GrepHit | undefined {
  const at = line.indexOf("\0");
  const found = at < 0 ? null : /^(\d+)([:-])(.*)$/s.exec(line.slice(at + 1));
  return found ? { file: line.slice(0, at), line: Number(found[1]), text: found[3] ?? "", match: found[2] === ":" } : undefined;
}

async function lookup(env: RuntimeEnv, path: string | undefined, context: Context): Promise<string> {
  const resolved = await env.absolutePath(path || '.', context);
  if (!resolved.ok) throw resolved.error;
  return plainPath(resolved.value);
}

const during = (signal: AbortSignal | undefined, stop: AbortController): AbortSignal => signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;

// One `ls -1Ap` answers exists, stat and readdir of a directory and the stat of each of its entries.
function lsOperations(env: RuntimeEnv, signal: AbortSignal | undefined): LsOperations {
  const script = 'if [ ! -e "$1" ]; then exit 2; elif [ ! -d "$1" ]; then exit 3; fi; exec ls -1Ap -- "$1"';
  const entries = new Map<string, boolean>();
  const listed = new Map<string, Promise<Ran>>();
  const list = (path: string): Promise<Ran> => {
    let run = listed.get(path);
    if (!run) {
      run = execRun(env, { argv: ['sh', '-c', script, 'sh', path], signal }).then((found) => {
        for (const line of found.code === 0 ? found.out.toString('utf8').split('\n').filter(Boolean) : []) entries.set(posix.join(path, line.replace(/\/$/, '')), line.endsWith('/'));
        return found;
      });
      listed.set(path, run);
    }
    return run;
  };
  return {
    exists: async (path) => (await list(path)).code !== 2,
    stat: async (path) => {
      const known = entries.get(path);
      if (known !== undefined) return { isDirectory: () => known };
      const { code } = await list(path);
      if (code === 0 || code === 3) return { isDirectory: () => code === 0 };
      throw new Error(`Path not found: ${path}`);
    },
    readdir: async (path) => {
      const run = await list(path);
      if (run.code !== 0) throw commandFailure(run, 'ls');
      return run.out.toString('utf8').split('\n').filter(Boolean).map((line) => line.replace(/\/$/, ''));
    },
  };
}

const findOperations = (env: RuntimeEnv, signal: AbortSignal | undefined): FindOperations => ({
  exists: async (path) => (await execRun(env, { argv: ['test', '-e', path], signal })).code === 0,
  glob: async (pattern, root, { limit }) => {
    const fd = (await env.facts(signal)).programs.get('fd');
    const argv = fd
      ? [fd, '--glob', '--color=never', '--hidden', '--no-require-git', '--exclude', '.git', '--exclude', 'node_modules', '--max-results', String(limit), ...(pattern.includes('/') ? ['--full-path'] : []), '--', pattern.includes('/') && !pattern.startsWith('/') && !pattern.startsWith('**/') ? `**/${pattern}` : pattern, root]
      : ['find', root, '(', '-name', '.git', '-o', '-name', 'node_modules', ')', '-prune', '-o', ...(pattern.includes('/') ? ['-path', pattern.startsWith('/') ? pattern : `*/${pattern.replace(/^\*\*\//, '')}`] : ['-name', pattern]), '-print'];
    const found: string[] = [];
    const stop = new AbortController();
    const onStdout = lineReader({ partial: Buffer.alloc(0) }, (line) => {
      if (found.length < limit && line !== root) found.push(line);
      if (found.length >= limit) stop.abort();
    });
    const ran = await execRun(env, { argv, signal: during(signal, stop), onStdout }).catch((error: unknown) => {
      if (stop.signal.aborted && !signal?.aborted) return undefined;
      throw error;
    });
    if (ran && ran.code !== 0 && found.length === 0 && ran.err) throw commandFailure(ran, argv[0] ?? 'find');
    return found;
  },
});

async function runtimeGrep(env: RuntimeEnv, params: GrepToolInput, context: Context) {
  const signal = context.abortSignal;
  const root = await lookup(env, params.path?.replace(/^@/, ''), context);
  const limit = Math.max(1, params.limit ?? GREP_DEFAULT_LIMIT);
  const around = params.context && params.context > 0 ? params.context : 0;
  const rg = (await env.facts(signal)).programs.get('rg');
  const argv = rg
    ? [rg, '--no-config', '--json', '--hidden', '--color=never', ...(params.ignoreCase ? ['--ignore-case'] : []), ...(params.literal ? ['--fixed-strings'] : []), ...(params.glob ? ['--glob', params.glob] : []), ...(around ? ['--context', String(around)] : []), '--', params.pattern, root]
    : ['grep', '-rnHI', '--null', '--color=never', '--exclude-dir=.git', '--exclude-dir=node_modules', ...(params.ignoreCase ? ['-i'] : []), ...(params.literal ? ['-F'] : ['-E']), ...(params.glob ? [`--include=${params.glob.replace(/^\*\*\//, '')}`] : []), ...(around ? ['-C', String(around)] : []), '-e', params.pattern, '--', root];
  const stop = new AbortController();
  const hits: GrepHit[] = [];
  const state = { matches: 0, limitReached: false, linesTruncated: false };
  const onStdout = lineReader({ partial: Buffer.alloc(0) }, (line) => {
    const hit = state.limitReached ? undefined : rg ? ripgrepHit(line) : grepHit(line);
    if (!hit) return;
    const { text, wasTruncated } = truncateLine(hit.text.replace(/\r/g, ''), GREP_MAX_LINE_LENGTH);
    if (wasTruncated) state.linesTruncated = true;
    hits.push({ ...hit, text });
    if (hit.match && ++state.matches >= limit) {
      state.limitReached = true;
      stop.abort();
    }
  });
  const ran = await execRun(env, { argv, signal: during(signal, stop), onStdout }).catch((error: unknown) => {
    if (signal?.aborted || !state.limitReached) throw error;
    return undefined;
  });
  if (ran && ran.code !== 0 && ran.code !== 1 && hits.length === 0) throw commandFailure(ran, argv[0] ?? 'grep');
  if (state.matches === 0) return { text: 'No matches found', details: {} };
  const prefix = root.endsWith('/') ? root : `${root}/`;
  const output = hits.map((hit) => {
    const name = hit.file.startsWith(prefix) ? hit.file.slice(prefix.length) : posix.basename(hit.file);
    const separator = hit.match ? ':' : '-';
    return `${name}${separator}${hit.line}${separator} ${hit.text}`;
  });
  const truncation = truncateHead(output.join('\n'), { maxLines: Number.MAX_SAFE_INTEGER });
  const notices = [
    ...(state.limitReached ? [`${limit} matches limit reached. Use limit=${limit * 2} for more, or refine pattern`] : []),
    ...(truncation.truncated ? [`${formatSize(DEFAULT_MAX_BYTES)} limit reached`] : []),
    ...(state.linesTruncated ? [`Some lines truncated to ${GREP_MAX_LINE_LENGTH} chars. Use read tool to see full lines`] : []),
  ];
  return {
    text: truncation.content + (notices.length ? `\n\n[${notices.join('. ')}]` : ''),
    details: {
      ...(state.limitReached ? { matchLimitReached: limit } : {}),
      ...(truncation.truncated ? { truncation: { ...truncation } } : {}),
      ...(state.linesTruncated ? { linesTruncated: true } : {}),
    },
  };
}

function runtimeTools(env: RuntimeEnv): Extension {
  const cwd = env.cwd || '/';
  const grep = createGrepToolDefinition(cwd), find = createFindToolDefinition(cwd), ls = createLsToolDefinition(cwd);
  // The tools cut their text themselves and add a notice after it.
  const outputLimits = { maxBytes: DEFAULT_MAX_BYTES + 1024, maxLines: Number.MAX_SAFE_INTEGER };
  return defineExtension({
    name: 'koa.runtime',
    tools: [
      defineTool({
        name: grep.name, description: grep.description, parameters: grep.parameters, replay: 'safe', outputLimits,
        async execute(params, _api, context) {
          const { text, details } = await runtimeGrep(env, params, context);
          return { output: [{ type: 'text', text }], ...(Object.keys(details).length ? { details } : {}) };
        },
      }),
      defineTool({
        name: find.name, description: find.description, parameters: find.parameters, replay: 'safe', outputLimits,
        async execute(params, api, context) {
          const path = await lookup(env, params.path, context);
          const { content, details } = await createFindTool(path, { operations: findOperations(env, context.abortSignal) }).execute(api.callId, { ...params, path }, context.abortSignal);
          return { output: content, ...(details ? { details } : {}) };
        },
      }),
      defineTool({
        name: ls.name, description: ls.description, parameters: ls.parameters, replay: 'safe', outputLimits,
        async execute(params, api, context) {
          const path = await lookup(env, params.path, context);
          const { content, details } = await createLsTool(path, { operations: lsOperations(env, context.abortSignal) }).execute(api.callId, { ...params, path }, context.abortSignal);
          return { output: content, ...(details ? { details } : {}) };
        },
      }),
    ],
  });
}

export const isRuntimeInfo = (value: unknown): value is Api['RuntimeInfo'] =>
  isRecord(value) && isString(value.name) && Array.isArray(value.paths) && (value.koa === 'host' || value.koa === 'runtime') && isRecord(value.source) && isRecord(value.state);

function parseBody(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}

export const openEnv = (async ({ ko, runtime, cwd, env }) => {
  const answer = await runCommand(ko, apiArgs('GET', `/runtimes/${runtime}`, undefined), { timeoutMs: KO_TIMEOUT_MS, env, cwd: '/' });
  const info = parseBody(answer.out);
  if (!answer.ok) throw new Error(isRecord(info) && isString(info.message) ? info.message : answer.error);
  if (!isRuntimeInfo(info)) throw new Error(`runtime ${runtime}: ko gave no runtime record`);
  if (info.koa === 'runtime') throw new Error(`runtime ${runtime} runs koa inside it: start koa in a pane of that runtime`);
  const opened = new RuntimeEnv({ ko, env, hostCwd: cwd, info });
  return { env: opened, extensions: [runtimeTools(opened)] };
}) satisfies OpenEnv;
