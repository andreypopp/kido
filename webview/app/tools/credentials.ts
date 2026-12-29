import { createHash, randomBytes } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import fs, { lstat, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { isAbsolute, join, resolve, sep } from "node:path";
import { isUuid, isServiceName, isSecret, isService, type Credential, type Service } from "./wire.ts";

const limit = 4096;
const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
type Binding = { database: string; name: string };
type Pending = Binding & { version: 1; state: "pending"; secret: string };
type Saved = Binding & { version: 1; state: "saved"; secret: string; service: Service };
type DirectoryPolicy = "private" | "ancestor" | "sticky-ancestor";
type Directory = { path: string; info: BigIntStats; policy: DirectoryPolicy };

function unsafe(): never {
  throw new Error("Cannot use the private service credential store");
}

function code(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException)?.code;
}

async function stat(path: string): Promise<BigIntStats | undefined> {
  try { return await lstat(path, { bigint: true }); }
  catch (error) { if (code(error) !== "ENOENT") throw error; }
}

function same(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function safeDir(info: BigIntStats, uid: bigint, policy: DirectoryPolicy): boolean {
  return info.isDirectory() && (policy === "private"
    ? info.uid === uid && (info.mode & 0o7777n) === 0o700n
    : (info.uid === 0n || info.uid === uid) && ((info.mode & 0o022n) === 0n
      || (policy === "sticky-ancestor" && info.uid === 0n && (info.mode & 0o1000n) !== 0n)));
}

async function check(dirs: Directory[], uid: bigint): Promise<void> {
  for (const dir of dirs) {
    const info = await stat(dir.path);
    if (!info || !same(dir.info, info) || !safeDir(info, uid, dir.policy)) unsafe();
  }
}

async function syncDir(dir: Directory): Promise<void> {
  const fd = await fs.open(dir.path, flags | constants.O_DIRECTORY);
  try {
    if (!same(dir.info, await fd.stat({ bigint: true }))) unsafe();
    await fd.sync();
  } finally { await fd.close(); }
}

async function store(stateHome: string, uid: bigint): Promise<Directory[]> {
  if (!isAbsolute(stateHome) || resolve(stateHome) !== stateHome) unsafe();
  const root = join(stateHome, "koapp");
  const end = join(root, "credentials");
  const dirs: Directory[] = [];
  let path: string = sep;
  for (const part of ["", ...end.slice(1).split(sep)]) {
    path = join(path, part);
    const policy = path === root || path === end ? "private" : path === stateHome ? "ancestor" : "sticky-ancestor";
    let info = await stat(path);
    if (!info) {
      await check(dirs, uid);
      try { await mkdir(path, { mode: 0o700 }); }
      catch (error) { if (code(error) !== "EEXIST") throw error; }
      info = await stat(path);
    }
    if (!info || !safeDir(info, uid, policy)) unsafe();
    dirs.push({ path, info, policy });
  }
  return dirs;
}

async function privateDir(path: string, uid: bigint): Promise<Directory | undefined> {
  const info = await stat(path);
  if (!info) return;
  if (!safeDir(info, uid, "private")) unsafe();
  return { path, info, policy: "private" };
}

function safeFile(info: BigIntStats, uid: bigint): boolean {
  return info.isFile() && info.uid === uid && info.nlink === 1n
    && (info.mode & 0o7777n) === 0o600n && info.size > 0n && info.size <= limit;
}

async function readRecord(dirs: Directory[], uid: bigint, expected?: BigIntStats) {
  await check(dirs, uid);
  const path = join(dirs.at(-1)!.path, "record");
  const before = await stat(path);
  if (!before || !safeFile(before, uid)) unsafe();
  const fd = await fs.open(path, flags);
  try {
    const info = await fd.stat({ bigint: true });
    if (!safeFile(info, uid) || !same(before, info)
        || (expected && (!same(expected, info) || expected.ctimeNs !== info.ctimeNs))) unsafe();
    const bytes = Buffer.alloc(Number(info.size));
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await fd.read(bytes, length, bytes.length - length, length);
      if (!bytesRead) unsafe();
      length += bytesRead;
    }
    const after = await stat(path);
    if (!after || !safeFile(after, uid) || !same(info, after) || info.size !== after.size
        || info.mtimeNs !== after.mtimeNs || info.ctimeNs !== after.ctimeNs) unsafe();
    await check(dirs, uid);
    return { value: JSON.parse(decoder.decode(bytes)) as unknown, info };
  } finally { await fd.close(); }
}

async function publish(dirs: Directory[], path: string, record: Pending | Saved, uid: bigint): Promise<void> {
  await check(dirs, uid);
  if (await privateDir(path, uid)) return;
  const parent = dirs.at(-1)!;
  const temp = await mkdtemp(join(parent.path, ".publish-"));
  let moved = false;
  try {
    const dir = await privateDir(temp, uid);
    if (!dir) unsafe();
    const fd = await fs.open(join(temp, "record"), "wx", 0o600);
    try {
      await fd.writeFile(JSON.stringify(record));
      if (!safeFile(await fd.stat({ bigint: true }), uid)) unsafe();
      await fd.sync();
    } finally { await fd.close(); }
    await syncDir(dir);
    await check([...dirs, dir], uid);
    if (!await privateDir(path, uid)) {
      try {
        await rename(temp, path);
        moved = true;
      } catch (error) {
        if (code(error) !== "EEXIST" && code(error) !== "ENOTEMPTY") throw error;
      }
    }
  } finally {
    if (!moved) {
      await check(dirs, uid);
      await rm(temp, { recursive: true });
    }
  }
}

function decode(value: unknown, binding: Binding, state: "pending"): Pending;
function decode(value: unknown, binding: Binding, state: "saved"): Saved;
function decode(value: unknown, binding: Binding, state: Pending["state"] | Saved["state"]): Pending | Saved {
  if (typeof value !== "object" || !value || Array.isArray(value)) unsafe();
  const row = value as Record<string, unknown>;
  if (row.version !== 1 || row.state !== state || row.database !== binding.database
      || row.name !== binding.name || !isSecret(row.secret)) unsafe();
  const fields = Object.keys(row).length;
  const base = { ...binding, version: 1 as const, secret: row.secret };
  if (state === "pending" && fields === 5) return { ...base, state };
  if (state === "saved" && fields === 6 && isService(row.service) && row.service.name === binding.name) {
    return { ...base, state, service: row.service };
  }
  return unsafe();
}

async function readSaved(dirs: Directory[], uid: bigint, pending: Pending): Promise<Credential | undefined> {
  const parent = dirs.at(-1)!;
  const saved = await privateDir(join(parent.path, "saved"), uid);
  if (!saved) return;
  const { value } = await readRecord([...dirs, saved], uid);
  const { secret, service } = decode(value, pending, "saved");
  if (secret !== pending.secret) unsafe();
  await syncDir(parent);
  return { secret, service };
}

export async function credential({ stateHome, database, name, signal, enroll }: {
  stateHome: string;
  database: string;
  name: string;
  signal?: AbortSignal;
  enroll: (name: string, secret: string, signal?: AbortSignal) => Promise<Service>;
}): Promise<Credential> {
  signal?.throwIfAborted();
  if (!isUuid(database) || !isServiceName(name)) throw new Error("Invalid service credential binding");
  const binding = { database, name };
  const owner = process.geteuid?.();
  if (owner === undefined) unsafe();
  const uid = BigInt(owner);
  let dirs: Directory[];
  let pending: Pending;
  let pendingInfo: BigIntStats;
  let saved: Credential | undefined;
  try {
    dirs = await store(stateHome, uid);
    const parent = dirs.at(-1)!;
    const key = createHash("sha256").update(JSON.stringify([database, name])).digest("hex");
    const path = join(parent.path, key);
    let dir = await privateDir(path, uid);
    if (!dir && !signal?.aborted) {
      await publish(dirs, path, { ...binding, version: 1, state: "pending", secret: randomBytes(32).toString("hex") }, uid);
      dir = await privateDir(path, uid);
    }
    if (!dir) unsafe();
    dirs.push(dir);
    const { value, info } = await readRecord(dirs, uid);
    pending = decode(value, binding, "pending");
    pendingInfo = info;
    saved = await readSaved(dirs, uid, pending);
    if (!saved && !signal?.aborted) {
      for (let i = dirs.length - 1; i >= 0; i--) await syncDir(dirs[i]);
      await readRecord(dirs, uid, pendingInfo);
    }
  } catch {
    signal?.throwIfAborted();
    return unsafe();
  }
  signal?.throwIfAborted();
  if (saved) return saved;

  const service = await enroll(name, pending.secret, signal);
  if (!isService(service) || service.name !== name) throw new Error("Invalid service enrollment identity");
  try {
    await readRecord(dirs, uid, pendingInfo);
    await publish(dirs, join(dirs.at(-1)!.path, "saved"), { ...pending, state: "saved", service }, uid);
    saved = await readSaved(dirs, uid, pending);
    if (!saved || saved.service.id !== service.id) unsafe();
    await check(dirs, uid);
  } catch { return unsafe(); }
  signal?.throwIfAborted();
  return saved;
}
