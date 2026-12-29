import { isUtf8 } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import fs, {
  closeSync, constants, fstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

export class TrustError extends Error {}

type Directory = Readonly<{ root: string; device: string; inode: string }>;
export type Approved = Directory & { readonly type: "approved"; readonly external?: Directory };

function canonical(path: string): string {
  if (!isAbsolute(path)) throw new TrustError("Expected an absolute path");
  let bytes: Buffer;
  try { bytes = realpathSync.native(path, { encoding: "buffer" }); }
  catch { throw new TrustError("Cannot resolve the dashboard path. Check for broken links."); }
  if (!isUtf8(bytes)) throw new TrustError("Invalid directory name");
  return bytes.toString();
}

function directory(path: string) {
  const root = canonical(path);
  const stat = metadata(root);
  if (!stat?.isDirectory()) throw new TrustError("Expected a directory");
  const id = { root, device: String(stat.dev), inode: String(stat.ino) };
  return { id, birth: stat.birthtimeNs };
}

function same(a: Directory, b: Directory): boolean {
  return a.root === b.root && a.device === b.device && a.inode === b.inode;
}

function contains(root: string, path: string): boolean {
  const tail = relative(root, path);
  return tail !== ".." && !tail.startsWith(`..${sep}`);
}

function metadata(path: string) {
  try { return fs.lstatSync(path, { bigint: true, throwIfNoEntry: false }); }
  catch { throw new TrustError("Cannot check the dashboard path. Check access permissions."); }
}

function externalServices(project: Directory, launchCwd?: string): Directory | undefined {
  if (!same(directory(launchCwd ?? project.root).id, project)) {
    throw new TrustError("Project directory changed. Start the dashboard again.");
  }
  const app = join(project.root, ".koapp");
  const dir = metadata(app);
  if (!dir) return;
  if (!dir.isDirectory()) throw new TrustError("Expected a local .koapp directory");
  if (launchCwd !== undefined) {
    for (const name of ["db", "db-wal", "db-shm", "db-journal"]) {
      const file = metadata(join(app, name));
      if (file && (!file.isFile() || file.nlink !== 1n)) throw new TrustError(`Unsafe .koapp/${name}`);
    }
  }
  const path = join(app, "services");
  if (!metadata(path)) return;
  const { id } = directory(path);
  if (!contains(project.root, id.root)) return id;
}

function checkExternal(expected: Directory | undefined, target: Directory | undefined): void {
  if (expected && target ? !same(expected, target) : expected !== target) {
    throw new TrustError("Service directory changed. Start the dashboard again.");
  }
}

export function checkProject(project: Approved): void {
  checkExternal(project.external, externalServices(project));
}

export function servicePath(project: Approved, path: string): string {
  checkProject(project);
  const target = canonical(path);
  if (!contains(project.root, target) && !(project.external && contains(project.external.root, target))) {
    throw new TrustError("Service path is outside the approved directories");
  }
  const stat = metadata(target);
  if (!stat?.isDirectory() && !stat?.isFile()) throw new TrustError("Invalid service path");
  return target;
}

function trust(stateHome: string, project: Directory, birth: bigint, action: "read" | "save"): boolean {
  if (!isAbsolute(stateHome) || resolve(stateHome) !== stateHome || !(birth > 0n)) return false;
  const uid = process.geteuid!();
  const store = join(stateHome, "koapp", "trust");
  if (contains(project.root, store)) return false;
  let path: string = sep;
  for (const part of store.split(sep).slice(1)) {
    path = join(path, part);
    let dir = metadata(path);
    if (!dir && action === "save") {
      mkdirSync(path, { mode: 0o700 });
      dir = metadata(path);
    }
    if (!dir?.isDirectory() || (String(dir.dev) === project.device && String(dir.ino) === project.inode)) return false;
    const owner = Number(dir.uid);
    if (path === store || path === join(stateHome, "koapp")) {
      if (owner !== uid || (dir.mode & 0o777n) !== 0o700n) return false;
    } else {
      if (owner !== 0 && owner !== uid) return false;
      if ((dir.mode & 0o022n) && !(owner === 0 && (dir.mode & 0o1000n) && path !== stateHome)) return false;
    }
  }
  const record = Buffer.from(JSON.stringify({ ...project, birth: String(birth) }));
  const file = join(store, createHash("sha256").update(JSON.stringify(project)).digest("hex"));
  const stat = metadata(file);
  if (stat && (!stat.isFile() || stat.nlink !== 1n || Number(stat.uid) !== uid || (stat.mode & 0o777n) !== 0o600n)) return false;
  if (action === "read") {
    if (stat?.size !== BigInt(record.length)) return false;
    const fd = fs.openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try { return readFileSync(fd).equals(record); } finally { closeSync(fd); }
  }
  const temp = join(store, randomUUID());
  const fd = fs.openSync(temp, "wx", 0o600);
  try {
    try { writeFileSync(fd, record); } finally { closeSync(fd); }
    renameSync(temp, file);
    return true;
  } catch {
    rmSync(temp, { force: true });
    return false;
  }
}

function display(path: string): string {
  return JSON.stringify(path).replace(/[^ -~]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

export async function authorize(cwd: string, edge: {
  stateHome: string;
  rootBirthNs?: string;
  interactive: boolean;
  ask(prompt: string): Promise<string | undefined>;
  handoff(approved: Approved): Promise<void>;
}): Promise<Approved | { type: "cancelled" }> {
  const cancel = { type: "cancelled" } as const;
  if (!edge.interactive) return cancel;
  async function consent(prompt: string) {
    try {
      switch ((await edge.ask(prompt))?.toLowerCase()) {
        case "o": case "once": return "once";
        case "a": case "always": return "always";
      }
    } catch {}
    return "cancel";
  }
  const { id, birth } = directory(cwd);
  const reliable = birth > 0n && edge.rootBirthNs === String(birth);
  let remembered = false;
  if (reliable) {
    try { remembered = trust(edge.stateHome, id, birth, "read"); } catch {}
  }
  const choice = remembered ? "once" : await consent(
    `Trust this directory? ${display(id.root)}\n` +
    "Service modules run as your user. This includes future edits.\n" +
    "Pages, apps and agents in this session have unrestricted read and write access to the data.\n" +
    "They can run transactions and use tools.\n" +
    (reliable ? "[o] Once, [a] Always, [c] Cancel (default): " :
      "Always is unavailable. Cannot verify the directory creation time.\n[o] Once, [c] Cancel (default): "),
  );
  if (choice === "cancel" || (choice === "always" && !reliable)) return cancel;
  const external = externalServices(id, cwd);
  let pin: number | undefined;
  try {
    if (external) {
      let stat;
      try {
        pin = fs.openSync(external.root, constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_RDONLY);
        stat = fstatSync(pin, { bigint: true });
      } catch { throw new TrustError("Cannot open the external services directory safely"); }
      checkExternal(external, { root: external.root, device: String(stat.dev), inode: String(stat.ino) });
      const answer = await consent(
        `Services for ${display(id.root)} use a directory outside the project:\n${display(external.root)}\n` +
        "Its modules and future edits run as your user.\n[o] Once, [c] Cancel (default): ",
      );
      if (answer !== "once") return cancel;
      checkExternal(external, externalServices(id, cwd));
    }
    if (choice === "always") {
      let saved = false;
      try { saved = directory(cwd).birth === birth && trust(edge.stateHome, id, birth, "save"); } catch {}
      if (!saved) throw new TrustError("Cannot save trust safely. Start the dashboard again and select Once.");
    }
    const approved: Approved = { type: "approved", ...id, ...(external && { external }) };
    await edge.handoff(approved);
    return approved;
  } finally {
    if (pin !== undefined) closeSync(pin);
  }
}
