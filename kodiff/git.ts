import { execFile } from "node:child_process";
import { readFile, lstat, readlink } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import type { Contents, Entry, Failure, Input } from "./records.ts";

const emptyTree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const limit = 64 * 1024 * 1024;
const diff = ["-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", "--no-textconv", "-M", "--full-index", "--src-prefix=a/", "--dst-prefix=b/"];
type Side = { type: "blob"; oid: string } | { type: "file"; path: string };
type File = { old?: Side; new?: Side };
export type GitInput = { input: Input; patch?: string; files: File[] };
class TooLarge extends Error {
  bytes: number;
  constructor(bytes: number) { super("Patch exceeds 64 MiB"); this.bytes = bytes; }
}

async function run(directory: string, args: string[], different = false, env: NodeJS.ProcessEnv = process.env): Promise<Buffer> {
  return new Promise((resolve, reject) => execFile("git", args, { cwd: directory, env, encoding: "buffer", maxBuffer: limit + 1024 * 1024, timeout: 10000 }, (error, stdout, stderr) => {
    if (!error || (different && error.code === 1)) resolve(stdout);
    else if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") reject(new TooLarge(stdout.length));
    else reject(Object.assign(Error(stderr.toString().trim() || error.message), { code: error.code }));
  }));
}
function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
export async function readGit(directory: string, range?: string, paths: string[] = [], env: NodeJS.ProcessEnv = process.env): Promise<GitInput> {
  const git = (args: string[], different = false) => run(directory, args, different, env);
  const label = range ?? "working tree";
  const failed = (failure: Failure): GitInput => ({ input: { type: "failed", label, failure }, files: [] });
  try {
    try { directory = (await git(["rev-parse", "--show-toplevel"])).toString().trim(); }
    catch (error) { return failed(error instanceof Error && "code" in error && error.code === "ENOENT" ? { type: "git", message: message(error) } : { type: "no_repository", message: message(error), directory }); }
    const verify = async (revision: string) => (await git(["rev-parse", "--verify", "--end-of-options", `${revision}^{commit}`])).toString().trim();
    let revisions: string[];
    try {
      if (range === undefined) {
        let head: string;
        try { head = await verify("HEAD"); } catch { head = emptyTree; }
        revisions = [head];
      } else {
        if (range.startsWith("-")) return failed({ type: "bad_range", message: "A range must not start with -" });
        const match = /^(.*?)\.(\.\.?)(.*?)$/.exec(range);
        if (match) {
          const left = await verify(match[1] || "HEAD"), right = await verify(match[3] || "HEAD");
          revisions = match[2] === ".." ? [(await git(["merge-base", "--end-of-options", left, right])).toString().trim(), right] : [left, right];
        } else {
          const right = await verify(range);
          const parents = (await git(["rev-list", "--parents", "-n", "1", "--end-of-options", right])).toString().trim().split(" ");
          revisions = [parents[1] ?? emptyTree, right];
        }
      }
    } catch (error) { return failed({ type: "bad_range", message: message(error) }); }
    const entries: Entry[] = [], files: File[] = [], patches: Buffer[] = [];
    let bytes = 0;
    const collect = async (args: string[], working: boolean, untracked?: string) => {
      const invoke = (options: string[]) => git([...diff, ...options, ...args], untracked !== undefined);
      let patch: Buffer;
      try { patch = await invoke(["--patch"]); }
      catch (error) { if (error instanceof TooLarge) { error.bytes += bytes; patches.length = 0; } throw error; }
      bytes += patch.length;
      if (bytes > limit) { patches.length = 0; throw new TooLarge(bytes); }
      patches.push(patch);
      const raw = (await invoke(["--raw", "--numstat", "--no-abbrev", "-z"])).toString().split("\0");
      let end = 0;
      while (raw[end]?.startsWith(":")) { const status = raw[end].split(" ")[4]; end += /^[RC]/.test(status) ? 3 : 2; }
      const binaries: boolean[] = [];
      for (let i = end; i < raw.length && raw[i]; i++) {
        const record = raw[i];
        binaries.push(record.startsWith("-\t-\t"));
        if (record.slice(record.indexOf("\t", record.indexOf("\t") + 1) + 1) === "") i += 2;
      }
      let number = 0;
      for (let i = 0; i < end;) {
        const fields = raw[i++].split(" ");
        const oldPath = raw[i++], status = fields[4];
        const newPath = /^[RC]/.test(status) ? raw[i++] : oldPath;
        const file: File = {};
        if (!/^0+$/.test(fields[2])) file.old = { type: "blob", oid: fields[2] };
        if (status !== "D") file.new = working ? { type: "file", path: untracked ?? newPath } : { type: "blob", oid: fields[3] };
        const binary = binaries[number++];
        const parts = status === "T" ? [{ old: file.old }, { new: file.new }] : [file];
        for (const part of parts) {
          const entry: Entry = { path: untracked ?? (part.new ? newPath : oldPath) };
          const mode = part.new ? fields[1] : fields[0].slice(1);
          if (binary && mode !== "120000") {
            const side = part.new ?? part.old;
            entry.binary = { bytes: side ? side.type === "file" ? (await lstat(join(directory, side.path))).size : Number((await git(["cat-file", "-s", side.oid])).toString()) : 0 };
          }
          entries.push(entry); files.push(part);
        }
      }
    };
    await collect(["--end-of-options", ...revisions, "--", ...paths], range === undefined);
    let untrackedLeftOut = 0;
    if (range === undefined) {
      const untracked = (await git(["ls-files", "--others", "--exclude-standard", "-z", "--", ...paths])).toString().split("\0").filter(Boolean);
      untrackedLeftOut = Math.max(0, untracked.length - 500);
      for (const path of untracked.slice(0, 500)) await collect(["--no-index", "--", "/dev/null", path], true, path);
    }
    if (!entries.length) return failed({ type: "empty" });
    return { input: { type: "diff", source: { type: "git", label, directory, home: homedir(), entries, untrackedLeftOut } }, patch: Buffer.concat(patches).toString(), files };
  } catch (error) { return failed(error instanceof TooLarge ? { type: "too_large", bytes: error.bytes } : { type: "git", message: message(error) }); }
}
export async function contents(data: Pick<GitInput, "input" | "files">, index: number, env: NodeJS.ProcessEnv = process.env): Promise<Contents | undefined> {
  if (data.input.type !== "diff" || data.input.source.type !== "git" || data.input.source.entries[index]?.binary || !data.files[index]) return;
  const directory = data.input.source.directory;
  const result: Contents = {};
  try {
    for (const name of ["old", "new"] as const) {
      const side = data.files[index][name];
      if (!side) continue;
      const info = side.type === "file" ? await lstat(join(directory, side.path)) : undefined;
      const bytes = info ? info.size : side.type === "blob" ? Number((await run(directory, ["cat-file", "-s", side.oid], false, env)).toString()) : 0;
      if (bytes > 4 * 1024 * 1024) return;
      const buffer = side.type === "file" ? info?.isSymbolicLink() ? Buffer.from(await readlink(join(directory, side.path))) : await readFile(join(directory, side.path)) : await run(directory, ["cat-file", "blob", side.oid], false, env);
      if (buffer.length > 4 * 1024 * 1024) return;
      result[name] = buffer.toString();
    }
    return result;
  } catch { return; }
}
