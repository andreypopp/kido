import { constants } from "node:fs";
import fs from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isUtf8 } from "node:buffer";
import type * as Ast from "typescript/unstable/ast";
import { cleanTitle, validAppName } from "./title.ts";

export const manifestLimit = 16 * 1024;
export const sourceLimit = 1024 * 1024;

type Identity = { dev: bigint; ino: bigint };

/** The bytes of the regular file which `expected` names, through no link. `verify` runs between the open and the read. */
export async function readRegular(path: string, expected: Identity, limit: number, verify?: () => Promise<void>): Promise<Buffer> {
  const same = (stat: Identity) => stat.dev === expected.dev && stat.ino === expected.ino;
  const file = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const buffer = Buffer.allocUnsafe(limit + 1);
  let length = 0;
  try {
    await verify?.();
    const stat = await file.stat({ bigint: true });
    const current = await fs.lstat(path, { bigint: true });
    if (!stat.isFile() || !same(stat) || !current.isFile() || !same(current)) throw new Error("The file changed.");
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length);
      if (!bytesRead) break;
      length += bytesRead;
    }
  } finally { await file.close(); }
  if (length > limit) throw new Error("The file is too large.");
  return buffer.subarray(0, length);
}

type Checked = { name: string; description: string } | { error: string };

export function checkNames(name: unknown, description: unknown): Checked {
  if (!validAppName(name)) return { error: "Invalid app name." };
  if (typeof description !== "string") return { error: "Invalid app description." };
  return { name, description };
}

/** The name and the description of `app.json`; `id` is the name of the app's directory. */
export function parseManifest(bytes: Buffer | undefined, id: string): Checked {
  let data: Record<string, unknown> = {};
  if (bytes) {
    try {
      if (!isUtf8(bytes)) throw new Error();
      data = JSON.parse(bytes.toString());
      if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error();
    } catch { return { error: "Invalid app.json file." }; }
  }
  return checkNames(Object.hasOwn(data, "name") ? data.name : id, Object.hasOwn(data, "description") ? data.description : "");
}

export type AppExport = { title?: string; description?: string };
type Parsed =
  | { type: "ok"; app: AppExport }
  | { type: "error"; line: number; column: number; message: string }
  | { type: "syntax" };

type Problem = { node: Ast.Node; message: string };

function readExport(ast: typeof Ast, file: Ast.SourceFile): AppExport | Problem {
  for (const statement of file.statements) {
    if (!ast.isVariableStatement(statement)
      || !statement.modifiers?.some(modifier => modifier.kind === ast.SyntaxKind.ExportKeyword)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (!ast.isIdentifier(declaration.name) || declaration.name.text !== "app") continue;
      if (!(statement.declarationList.flags & ast.NodeFlags.Const)) return { node: declaration, message: "write `export const app`" };
      let value = declaration.initializer;
      while (value && (ast.isParenthesizedExpression(value) || ast.isSatisfiesExpression(value)
        || ast.isAsExpression(value) && value.type.getText(file) === "const")) value = value.expression;
      if (!value || !ast.isObjectLiteralExpression(value)) {
        return { node: value ?? declaration, message: "`app` must be an object literal with `title` and `description`" };
      }
      const app: AppExport = {};
      for (const property of value.properties) {
        if (!ast.isPropertyAssignment(property) || !(ast.isIdentifier(property.name) || ast.isStringLiteral(property.name))) {
          return { node: property, message: "write each key as `title: \"…\"` or `description: \"…\"`" };
        }
        const key = property.name.text;
        if (key !== "title" && key !== "description") return { node: property, message: `unknown key \`${key}\`; use title or description` };
        if (app[key] !== undefined) return { node: property, message: `duplicate key \`${key}\`` };
        const text = property.initializer;
        if (!ast.isStringLiteral(text) && !ast.isNoSubstitutionTemplateLiteral(text)) {
          return { node: text, message: `\`${key}\` must be a literal string` };
        }
        if (key === "title" && !validAppName(text.text)) {
          return { node: text, message: !cleanTitle(String(text.text)) ? "`title` is empty"
            : "`title` must be at most 256 bytes with no control characters" };
        }
        app[key] = text.text;
      }
      return app;
    }
  }
  return {};
}

/** Can let too much through, but refuses no text which has the export: its name can have `\u` escapes. */
const mayExport = (text: string) => text.includes("export") && /\bapp\b|\\u/.test(text);

/** Reads `export const app` of each source with one compiler. No import is resolved and no code runs. */
export async function parseApps(all: readonly { path: string; text: string }[]): Promise<Parsed[]> {
  const sources = all.filter(({ text }) => mayExport(text));
  if (!sources.length) return all.map(() => ({ type: "ok", app: {} }));
  // The async API: the dashboard serves while it reads.
  const [{ openCompiler }, { API }, ast] = await Promise.all(
    [import("./build.ts"), import("typescript/unstable/async"), import("typescript/unstable/ast")]);
  // The compiler sees only these virtual files, so it opens no file of the app.
  const root = "/koapp-metadata";
  const names = sources.map(({ path }, i) => `${root}/${i}${path.endsWith(".tsx") ? ".tsx" : ".ts"}`);
  const tsconfig = `${root}/tsconfig.json`;
  const files = new Map(sources.map(({ text }, i) => [names[i]!, text]));
  files.set(tsconfig, JSON.stringify({ compilerOptions: { noResolve: true, noLib: true, types: [], jsx: "preserve" }, files: names }));
  const compiler = openCompiler(API, { cwd: "/", fs: {
    readFile: path => files.get(path),
    fileExists: path => files.has(path) || undefined,
    directoryExists: path => path === root || undefined,
  } });
  try {
    const snapshot = await compiler.api.updateSnapshot({ openProjects: [tsconfig] });
    try {
      const { program } = snapshot.getProject(tsconfig)!;
      const parsed = await Promise.all(names.map(async (name): Promise<Parsed> => {
        const file = (await program.getSourceFile(name))!;
        if ((await program.getSyntacticDiagnostics(name)).length) return { type: "syntax" };
        const found = readExport(ast, file);
        if (!("node" in found)) return { type: "ok", app: found };
        const { line, character } = file.getLineAndCharacterOfPosition(found.node.getStart(file));
        return { type: "error", line: line + 1, column: character + 1, message: found.message };
      }));
      let next = 0;
      return all.map(({ text }): Parsed => mayExport(text) ? parsed[next++]! : { type: "ok", app: {} });
    } finally { await snapshot.dispose(); }
  } finally { await compiler.close(); }
}

/** What `koapp check` and a build read of the app's own title, at the entry of the app. */
export async function entryMetadata(entry: string): Promise<{ title?: string; problem?: { path: string; line?: number; column?: number; message: string } }> {
  if (basename(entry) === "page.ts") {
    const path = join(dirname(entry), "app.json");
    const info = await fs.lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!info) return {};
    const bytes = info.isFile() ? await readRegular(path, info, manifestLimit).catch(() => undefined) : undefined;
    const checked = bytes ? parseManifest(bytes, basename(dirname(entry))) : { error: "Invalid app.json file." };
    return "error" in checked ? { problem: { path, message: checked.error } } : {};
  }
  const [parsed] = await parseApps([{ path: entry, text: await fs.readFile(entry, "utf8") }]);
  if (parsed!.type === "ok") return { title: parsed!.app.title };
  if (parsed!.type === "syntax") return {};
  const { line, column, message } = parsed!;
  return { problem: { path: entry, line, column, message } };
}
