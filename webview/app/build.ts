import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createRequire, isBuiltin } from "node:module";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type * as Esbuild from "esbuild";
import type { BuildResult, Plugin } from "esbuild";
import type * as Ast from "typescript/unstable/ast";
import type * as Sync from "typescript/unstable/sync";
import { documentHash, inlineDocument } from "../document.ts";
import { controlD } from "./control-d.ts";
import { entryMetadata } from "./metadata.ts";
import { pageTitle } from "./page-title.ts";
import type { Diagnostic } from "./dev-diagnostics.ts";
import { cacheDirectory, checkDir, missing, type BuildFlags } from "./slot.ts";
import { pageToolsMarker } from "./tools/page-entry.ts";

type Kind = { type: "call"; uploads: number[] } | { type: "stream" } | { type: "bytes" };
type ServerExport = { name: string; kind: Kind; values: number; line: number };
export type ServerModule = { id: string; path: string; exports: ServerExport[] };

const types = fileURLToPath(new URL("./types.ts", import.meta.url));

type CompilerOptions = NonNullable<ConstructorParameters<typeof Sync.API>[0]>;
export function openCompiler<Api extends { close(): unknown }>(API: new (options: CompilerOptions) => Api, options: CompilerOptions) {
  const platformPackage = import.meta.resolve(`@typescript/typescript-${process.platform}-${process.arch}/package.json`);
  const binary = fileURLToPath(new URL("lib/tsc", platformPackage));
  const cache = cacheDirectory();
  mkdirSync(cache, { recursive: true });
  const dir = mkdtempSync(join(cache, "tsc-"));
  const launcher = join(dir, "tsc"), log = join(dir, "stderr");
  const shell = (path: string) => `'${path.replaceAll("'", "'\\''")}'`;
  try {
    // TypeScript 7.0.2 inherits stderr and can print "context canceled" when close destroys the API pipes.
    writeFileSync(launcher, `#!/bin/sh\nexec ${shell(binary)} "$@" 2>${shell(log)}\n`, { mode: 0o700 });
    const api = new API({ ...options, tsserverPath: launcher });
    return {
      api,
      stderr() { return existsSync(log) ? readFileSync(log, "utf8").trim() : ""; },
      /** With the async API, gives the promise of the end. */
      close() {
        try { return api.close() as ReturnType<Api["close"]>; } finally { rmSync(dir, { recursive: true, force: true }); }
      },
    };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

function kindOf(path: string, exported: Sync.Symbol, decl: Ast.FunctionDeclaration, checker: Sync.Checker, typescript: typeof Sync): Pick<ServerExport, "kind" | "values"> {
  const type = checker.getTypeOfSymbol(exported);
  const signature = type && checker.getSignaturesOfType(type, typescript.SignatureKind.Call)[0];
  const result = signature && checker.getReturnTypeOfSignature(signature);
  if (!result || result.getSymbol()?.name !== (decl.asteriskToken ? "AsyncGenerator" : "Promise")) {
    throw new Error(`${path}: ${exported.name} has an invalid return type`);
  }
  const inner = !decl.asteriskToken && result.isTypeReference() ? checker.getTypeArguments(result)[0]?.getSymbol() : undefined;
  const bytes = (inner?.name === "Blob" || inner?.name === "File") && inner.declarations.some(declaration =>
    /\/(?:@typescript\/typescript-[^/]+\/lib\/lib\.(?:dom|webworker)|@types\/node\/buffer)\.d\.ts$/.test(declaration.resolve()?.getSourceFile().fileName ?? ""));
  const isUpload = (type: Sync.Type | undefined) => {
    const alias = type?.getAliasSymbol();
    return alias?.name === "Upload" && alias.declarations.some(declaration => declaration.resolve()?.getSourceFile().fileName === types);
  };
  const uploads: number[] = [];
  const parameters = decl.parameters.filter(({ name }) => !("text" in name && name.text === "this"));
  let values = parameters.length;
  parameters.forEach((parameter, index) => {
    if (parameter.dotDotDotToken) throw new Error(`${path}: ${exported.name} rest parameter: not supported`);
    const type = checker.getTypeAtLocation(parameter);
    if (index === parameters.length - 1) {
      const members = type?.isUnionType() ? type.getTypes().filter(t => !(t.flags & typescript.TypeFlags.Undefined)) : [type];
      const signal = members.length === 1 ? members[0]?.getSymbol() : undefined;
      if (signal?.name === "AbortSignal" && signal.declarations.some(declaration =>
        /\/(?:@typescript\/typescript-[^/]+\/lib\/lib\.(?:dom|webworker)|@types\/node\/web-globals\/abortcontroller)\.d\.ts$/.test(declaration.resolve()?.getSourceFile().fileName ?? ""))) values--;
    }
    const upload = isUpload(type);
    if ((type?.isUnionType() && type.getTypes().some(isUpload)) || (upload && (parameter.questionToken || parameter.initializer || bytes || decl.asteriskToken))) {
      throw new Error(`${path}: ${exported.name} must use Upload as a required call parameter`);
    }
    if (upload) uploads.push(index);
  });
  return { values, kind: decl.asteriskToken ? { type: "stream" } : bytes ? { type: "bytes" } : { type: "call", uploads } };
}

function stubLine(id: string, e: ServerExport, names: { call: string; stream: string; upload: string; bytes: string }): string {
  const args = `${JSON.stringify(id)}, ${JSON.stringify(e.name)}`;
  if (e.kind.type === "call" && e.kind.uploads.length) return `export const ${e.name} = ${names.upload}(${args}, ${JSON.stringify(e.kind.uploads)});`;
  return `export const ${e.name} = ${names[e.kind.type]}(${args});`;
}

const renamed = '"ko:app/tools" is now "ko:app/data".';

export function appPlugin({ root, build, typescript, tsconfig, found, ast: astApi, api: owner, runtime, track, text, pageOnly, external = [] }: {
  root: string; build?: string; typescript: typeof Sync; tsconfig: string; found?: (module: ServerModule) => void;
  pageOnly?: boolean; ast?: typeof Ast; api?: Sync.API; runtime?: AppOptions["runtime"]; track?: Set<string>; text?: Set<string>; external?: string[];
}): Plugin {
  return {
    name: "kido-app",
    setup(builder) {
      const isServer = builder.initialOptions.platform === "node";
      builder.onResolve({ filter: /^ko:app\/tools$/ }, () => ({ errors: [{ text: renamed }] }));
      builder.onResolve({ filter: /^ko:app\/data$/ }, () => isServer
        ? { errors: [{ text: "ko:app/data values are not available in a koapp server module" }] }
        : { path: pageToolsClient });
      builder.onResolve({ filter: /^ko:app$|\/(app|server|lifecycle|types|voice)\.ts$/ }, ({ path, resolveDir, with: attributes }) => {
        if (attributes.type === "text") return;
        if (path === "ko:app") return { path: isServer ? app : client, external: isServer && runtime === "external" };
        if (!isServer) return;
        let absolute: string;
        try { absolute = realpathSync(resolve(resolveDir, path)); } catch { return; }
        if (runtimeModules.has(absolute)) return { path: absolute, external: runtime === "external" };
      });
      const importers = new Map<string, string>();
      const resolving = Symbol();
      builder.onResolve({ filter: /.*/ }, async ({ path, importer, namespace, resolveDir, kind, pluginData, with: attributes }) => {
        if (pluginData === resolving || isServer && attributes.type !== "text") return;
        if (!isServer && (path.startsWith("node:") || isBuiltin(path))) {
          const visited = new Set<string>();
          for (let from = importer; from && !visited.has(from); from = importers.get(from) ?? "") visited.add(from);
          const chain = [...visited].reverse().map(file => relative(root, file));
          return { errors: [{ text: `Node import in browser graph: ${[...chain, path].join(" -> ")}` }] };
        }
        const result = await builder.resolve(path, { importer, namespace, resolveDir, kind, pluginData: resolving, with: attributes });
        if (attributes.type === "text" && !result.errors.length) {
          const suffix = extname(result.path);
          if (!suffix || /^\.(?:[cm]?[jt]sx?|json|css)$/i.test(suffix)) {
            return { errors: [{ text: `Cannot import ${result.path} as text` }] };
          }
          text?.add(suffix);
        }
        if (!isServer && importer && result.namespace === "file" && !importers.has(result.path)) importers.set(result.path, importer);
        return { ...result, pluginData: undefined };
      });
      if (isServer) {
        if (runtime === "bundled" || !external.length) return;
        const resolving = Symbol();
        async function resolveExternal(path: string, kind: "require-call" | "import-statement" | "dynamic-import" | "require-resolve") {
          const result = await builder.resolve(path, { resolveDir: root, kind, pluginData: resolving });
          if (result.errors.length) return { errors: result.errors };
          if (!isAbsolute(result.path)) return { errors: [{ text: `Could not resolve external package from app root: ${path}` }] };
          track?.add(result.path);
          return { path: result.path, external: true };
        }
        builder.onStart(async () => ({ errors: (await Promise.all(external.map(path => resolveExternal(path, "import-statement"))))
          .flatMap(result => result.errors ?? []) }));
        builder.onResolve({ filter: /^[^./]/ }, ({ path, kind, pluginData }) => {
          if (pluginData !== resolving && external.some(name => name === path || path.startsWith(`${name}/`)) &&
            (kind === "require-call" || kind === "import-statement" || kind === "dynamic-import" || kind === "require-resolve")) return resolveExternal(path, kind);
        });
        return;
      }
      const ast: typeof Ast = astApi ?? createRequire(tsconfig)("typescript/unstable/ast");
      if (build !== undefined) builder.initialOptions.define = { ...builder.initialOptions.define, __APP_BUILD__: JSON.stringify(build) };
      let compiler: ReturnType<typeof openCompiler> | undefined;
      let api: Sync.API;
      let snapshot: Sync.Snapshot | undefined;
      const files = new Set<string>();
      const projects = new Set<Sync.Project>();
      builder.onStart(() => {
        importers.clear();
        api = owner ?? (compiler = openCompiler(typescript.API, { cwd: root })).api;
        snapshot = api.updateSnapshot({ openProjects: [tsconfig], openFiles: [...files] });
      });
      builder.onEnd(({ errors }) => {
        try {
          const stderr = errors.length && compiler?.stderr();
          snapshot?.dispose();
          if (stderr) return { errors: [{ text: stderr }] };
        } finally {
          const owned = compiler;
          compiler = undefined;
          snapshot = undefined;
          owned?.close();
        }
      });
      builder.onLoad({ filter: /\.tsx?$/, namespace: "file" }, ({ path }) => {
        if (path.includes("/node_modules/")) return;
        if (!snapshot) throw new Error("TypeScript project snapshot is unavailable");
        files.add(path);
        let project = snapshot.getProject(tsconfig);
        let file = project?.program.getSourceFile(path);
        if (!file) {
          const next = api.updateSnapshot({ openFiles: [path] });
          snapshot.dispose();
          snapshot = next;
          project = snapshot.getDefaultProjectForFile(path);
          file = project?.program.getSourceFile(path);
        }
        if (!file || !project) throw new Error(`TypeScript could not load ${path}`);
        const directive = file.statements.findIndex((statement) => ast.isExpressionStatement(statement)
          && ast.isStringLiteral(statement.expression) && statement.expression.text === "use server");
        if (directive < 0) return;
        if (pageOnly) throw new Error(`Page-only runs cannot import server modules: ${path}`);
        if (directive !== 0) throw new Error(`${path}: "use server" must be the first statement`);
        for (const statement of file.statements) {
          if (ast.isExportDeclaration(statement)) {
            const clause = statement.exportClause;
            if (statement.isTypeOnly || clause && ast.isNamedExports(clause) && clause.elements.length && clause.elements.every(element => element.isTypeOnly)) continue;
          }
          if (ast.isExportAssignment(statement) || ast.isExportDeclaration(statement)) {
            throw new Error(`${path}: export an async function declaration instead`);
          }
        }
        if (track && !projects.has(project)) {
          projects.add(project);
          for (const input of project.program.getSourceFileNames()) track.add(input);
        }
        const { checker } = project;
        const symbol = checker.getSymbolAtLocation(file);
        const local = relative(root, path);
        if (isAbsolute(local) || local.startsWith(`..${sep}`)) throw new Error(`Server module outside app root: ${path}`);
        const id = local.replace(/\.tsx?$/, "");
        const entries: ServerExport[] = [];
        const exports = symbol ? checker.getExportsOfModule(symbol) : [];
        const names = new Set(exports.map(symbol => symbol.name));
        const locals = { call: "$call", stream: "$stream", upload: "$upload", bytes: "$bytes" };
        const bindings = (Object.keys(locals) as (keyof typeof locals)[]).map(kind => {
          while (names.has(locals[kind])) locals[kind] += "$";
          return `${kind} as ${locals[kind]}`;
        });
        const contents = [`import { ${bindings.join(", ")} } from ${JSON.stringify(client)};`];
        for (const exported of exports) {
          if (!(exported.flags & (typescript.SymbolFlags.Value | typescript.SymbolFlags.Alias))) continue;
          const [handle, extra] = exported.declarations;
          const decl = handle?.resolve(project);
          if (decl && ast.isExportSpecifier(decl)) continue;
          if (exported.name === "default" || extra || !decl || !ast.isFunctionDeclaration(decl)
            || !decl.modifiers?.some((modifier) => modifier.kind === ast.SyntaxKind.AsyncKeyword) || !decl.body) {
            throw new Error(`${path}: ${exported.name} must be a named async function declaration`);
          }
          const line = file.getLineAndCharacterOfPosition(decl.getStart(file)).line + 1;
          const entry = { name: exported.name, ...kindOf(path, exported, decl, checker, typescript), line };
          contents.push(stubLine(id, entry, locals));
          entries.push(entry);
        }
        found?.({ id, path, exports: entries });
        return { contents: contents.join("\n") + "\n", loader: "ts", resolveDir: root };
      });
    },
  };
}

const runtime = dirname(fileURLToPath(import.meta.url));
const client = join(runtime, "client.ts");
const server = join(runtime, "server.ts");
const lifecycle = join(runtime, "lifecycle.ts");
const app = join(runtime, "app.ts");
const pageToolsClient = join(runtime, "tools/page-client.ts");
const pageToolsServer = join(runtime, "tools/page-server.ts");
const pageToolsTypes = join(runtime, "tools/page-types.d.ts");
const runtimeModules = new Set([app, server, lifecycle, types, join(runtime, "voice.ts")]);
const quote = JSON.stringify;
const baseStyle = join(runtime, "base.css");
// The base has its own element: an @import or @charset of the app's style must stay first in its element.
export const defaultDocument = (body = '<div id="root"></div>') =>
  `<!doctype html><html><head><meta charset="utf-8"><style>${readFileSync(baseStyle, "utf8")}</style><!-- style --></head><body>${body}<!-- script --></body></html>`;

const defaults = { target: "ES2024", strict: true, jsx: "react-jsx", allowImportingTsExtensions: true, erasableSyntaxOnly: true };
const moduleOptions = { module: "ESNext", moduleResolution: "bundler" };
const isDeclaration = (path: string) => /\.d\.[cm]?ts$/.test(path);

function appConfig(root: string, api: Sync.API, track?: Set<string>) {
  const path = join(root, "tsconfig.json");
  const config = existsSync(path) ? path : undefined;
  if (config) track?.add(config);
  const parsed = config ? api.parseConfigFile(config) : undefined;
  const options = parsed?.options ?? {};
  const paths = Object.fromEntries(Object.entries(options.paths as Record<string, string[]> | undefined ?? {})
    .map(([name, targets]) => [name, targets.map(target => resolve(typeof options.pathsBasePath === "string" ? options.pathsBasePath : root, target))]));
  return { extends: config, compilerOptions: { ...Object.fromEntries(Object.entries(defaults).filter(([key]) => !(key in options))),
    ...moduleOptions, paths }, declarations: parsed?.fileNames.filter(isDeclaration) ?? [] };
}

export const buildSources = [import.meta.filename, join(runtime, "control-d.ts"), join(runtime, "page-title.ts"), join(runtime, "slot.ts"), join(runtime, "package.json"), join(runtime, "package-lock.json"),
  fileURLToPath(new URL("../document.ts", import.meta.url)), join(runtime, "tools/page-entry.ts"), baseStyle,
  join(runtime, "metadata.ts"), join(runtime, "title.ts"), join(runtime, "schema.ts"), join(runtime, "types.ts"), join(runtime, "client.ts")];

export type AppInput = Extract<BuildFlags, { pageOnly?: false }> & { root: string; entry: string; html?: string };
export type PageOnlyInput = Extract<BuildFlags, { pageOnly: true }> & { root: string; entry: string; html?: never };
type SourceOptions = { runtime: "source"; dir: string; inputs: Set<string> };
type ExternalOptions = { runtime: "external"; dir: string; inputs: Set<string> };
export type AppOptions = (AppInput & ({ runtime: "bundled" } | ExternalOptions | SourceOptions)) | (PageOnlyInput & (ExternalOptions | SourceOptions));
type AppGraph = { title?: string; metadata?: Awaited<ReturnType<typeof entryMetadata>>; appSources: string[]; pageTools: boolean; modules: ServerModule[]; browserInputs: string[]; serverInputs: { path: string; kind: "app" | "runtime" }[]; config: ReturnType<typeof appConfig>; text: string[] };
type AppBuild = AppGraph & { script: string; style: string; code: string; serverMap: string; dir: string };

async function updateFile(path: string, text: string) {
  if (await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  }) !== text) await writeFile(path, text);
}

export async function buildApp(o: AppOptions, esbuild?: Pick<typeof Esbuild, "build">): Promise<AppBuild> {
  if (o.pageOnly && (o.plugins || o.shared || o.external)) {
    throw new Error("Page-only builds take no plugins, shared mode, or externals");
  }
  const [{ build: bundle }, typescript, ast] = await Promise.all([esbuild ?? import("esbuild"), import("typescript/unstable/sync"), import("typescript/unstable/ast")]);
  const { root } = o;
  const plugins: Plugin[] = [];
  for (const path of o.plugins ?? []) plugins.push((await import(pathToFileURL(path).href)).default);
  const entry = resolve(root, o.entry);
  const dir = o.runtime === "bundled" ? checkDir(o) : o.dir;
  const tracked = o.runtime === "bundled" ? undefined : o.inputs;
  const output = o.runtime === "external" ? join(dir, "app") : dir;
  await mkdir(dir, { recursive: true });
  const tsconfig = join(dir, `graph-${randomUUID()}.json`);
  const listing = join(dir, `sources-${randomUUID()}.json`);
  const compiler = openCompiler(typescript.API, { cwd: root, fs: tracked && { readFile(path) {
    if (path !== tsconfig && path !== listing && !/\.[cm]?[jt]sx?$/.test(path) && existsSync(path)) tracked.add(path);
    return undefined;
  } } });
  const { api } = compiler;
  // The read of the title has its own compiler, which starts beside the bundles.
  const reading = o.runtime === "bundled" ? undefined : entryMetadata(entry);
  reading?.catch(() => {});
  try {
    const config = appConfig(root, api, tracked);
    const { declarations, compilerOptions, extends: base } = config;
    await writeFile(tsconfig, quote({ extends: base, compilerOptions: { ...compilerOptions,
      lib: ["ES2024", "DOM", "DOM.Iterable"], types: [], paths: { ...compilerOptions.paths, "ko:app": [app], "ko:app/data": [pageToolsTypes] } },
      files: [entry, ...declarations], include: [], exclude: [] }));
    const common = { absWorkingDir: root, tsconfig, bundle: true, format: "esm", write: false, metafile: true, logLevel: "silent" } as const;
    const modules: ServerModule[] = [];
    const text = new Set<string>();
    const browser = await bundle({ ...common, entryPoints: [entry], platform: "browser", target: "safari26", outdir: output,
      define: { "process.env.NODE_ENV": '"production"' },
      plugins: [...plugins, appPlugin({ root, typescript, tsconfig, ast, api, pageOnly: o.pageOnly, found: module => modules.push(module), track: tracked, text })] });
    const missingTool = browser.warnings.find(warning => warning.id === "import-is-undefined"
      && warning.text.endsWith(quote(relative(root, pageToolsClient))));
    if (missingTool) throw new Error(missingTool.text);
    const pageTools = Object.values(browser.metafile!.outputs).some(({ inputs }) => Object.entries(inputs)
      .some(([path, input]) => resolve(root, path) === pageToolsClient && input.bytesInOutput > 0));
    const serviceName = pageTools ? `page:${createHash("sha256").update(realpathSync(entry)).digest("hex")}` : undefined;
    modules.sort((a, b) => a.path.localeCompare(b.path));
    const imports = o.runtime === "external" ? [] : [`import { register } from ${quote(server)};`, `import { start } from ${quote(lifecycle)};`];
    const registry = modules.map(({ id, path, exports }, i) => {
      imports.push(`import * as m${i} from ${quote(path)};`);
      const maps = (["call", "stream", "bytes"] as const).map(kind => {
        const bindings = exports.filter(e => e.kind.type === kind).map(({ name, values }) => `[${quote(name)}]: { run: m${i}[${quote(name)}], values: ${values} }`);
        return `${kind === "bytes" ? kind : `${kind}s`}: { ${bindings.join(", ")} }`;
      });
      return `[${quote(id)}]: { ${maps.join(", ")} }`;
    });
    const modulesObject = `{ ${registry.join(", ")} }`;
    const metadata = await reading;
    const title = metadata?.title;
    const install = o.runtime === "source" ? `type: "source", title: ${quote(title ?? null)}` : 'type: "bundle", name: __APP_NAME__';
    if (serviceName) imports.push(`import { pageTools as tools } from ${quote(pageToolsServer)};`);
    const factory = serviceName ? `(env, signal) => tools(env, ${quote(serviceName)}, signal)` : "undefined";
    const contents = [...imports, o.runtime === "external" ? `export const modules = ${modulesObject}; export const server = __APP_SERVER__; export const pageTools = ${factory};`
      : `register(${modulesObject}, { ${install}, server: __APP_SERVER__ }, new URL("./index.html", import.meta.url), ${factory});\nawait start();`].join("\n");
    const node = await bundle({ ...common, stdin: { contents, resolveDir: root }, platform: "node", target: "node24",
      external: o.runtime === "bundled" ? o.external : [],
      sourcemap: "linked", sourcesContent: o.runtime === "external",
      outfile: join(output, "server.js"), plugins: [appPlugin({ root, typescript, tsconfig, runtime: o.runtime, external: o.external,
        track: tracked, text })] });
    const inputs = (result: BuildResult) => Object.keys(result.metafile?.inputs ?? {}).filter(path => !path.startsWith("<"))
      .map(path => resolve(root, path)).filter(path => {
        tracked?.add(path);
        return !path.includes("/node_modules/");
      }).sort();
    const graph = new Map(Object.entries(node.metafile?.inputs ?? {}).map(([path, input]) => [resolve(root, path), input]));
    const sources = new Set<string>();
    const pending = modules.map(module => module.path);
    for (let path = pending.pop(); path !== undefined; path = pending.pop()) {
      if (sources.has(path) || runtimeModules.has(path)) continue;
      const input = graph.get(path);
      if (!input) continue;
      sources.add(path);
      for (const edge of input.imports) if (!edge.external) pending.push(resolve(root, edge.path));
    }
    const serverInputs: AppGraph["serverInputs"] = inputs(node).map(path => ({ path, kind: sources.has(path) ? "app" : "runtime" }));
    if (serverInputs.some(({ path }) => path === entry)) throw new Error(`Server graph imports the browser entry: ${entry}`);
    // A type-only import is in no bundle, so a watch takes the app's sources from the project.
    const appSources: string[] = [];
    if (o.runtime === "external") {
      // Names need no standard library, and its parse costs most of a rebuild.
      await writeFile(listing, quote({ extends: base, compilerOptions: { ...compilerOptions, noLib: true, types: [], paths: { ...compilerOptions.paths, "ko:app": [app], "ko:app/data": [pageToolsTypes] } },
        files: [entry, ...declarations], include: [], exclude: [] }));
      const snapshot = api.updateSnapshot({ openProjects: [listing] });
      try {
        const inside = (dir: string, path: string) => !relative(dir, path).startsWith(`..${sep}`);
        appSources.push(...snapshot.getProject(listing)!.program.getSourceFileNames()
          .filter(path => !path.includes("/node_modules/") && (inside(root, path) || !inside(dirname(runtime), path))));
      } finally { snapshot.dispose(); await rm(listing, { force: true }); }
    }
    return { title, metadata, appSources, pageTools, modules, browserInputs: inputs(browser), serverInputs, config, text: [...text].sort(), dir, script: browser.outputFiles.find(file => file.path.endsWith(".js"))!.text,
      style: browser.outputFiles.find(file => file.path.endsWith(".css"))?.text ?? "",
      code: node.outputFiles.find(file => file.path.endsWith(".js"))!.text,
      serverMap: node.outputFiles.find(file => file.path.endsWith(".js.map"))!.text };
  } catch (error) {
    const stderr = compiler.stderr();
    if (stderr) throw new Error(`${error}\n${stderr}`, { cause: error });
    throw error;
  } finally {
    try { compiler.close(); } finally { await rm(tsconfig, { force: true }); }
  }
}

export const schemaPath = (root: string) => join(root, "openapi.json");

// The key and the title have their own script, so they work also when the script of the app fails.
// The dashboard has the scope `build`, and its host gives it its title.
export function appDocument(source: string, style: string, script: string, build: string, stopScope?: "build"): string {
  const own = stopScope ? `(${controlD.toString()})(${quote(build)},${quote(stopScope)});`
    : `(${controlD.toString()})(${quote(build)});(${pageTitle.toString()})(${quote(build)});`;
  return inlineDocument(source.replace("<!-- script -->", key => `<script>${own}</script>${key}`),
    style, `const __APP_BUILD__ = ${quote(build)};\n${script}`);
}

export async function assemble(o: AppOptions, { script, style, code, serverMap, dir, pageTools }: AppBuild) {
  const source = o.html ? await readFile(resolve(o.root, o.html), "utf8") : defaultDocument();
  const path = schemaPath(o.root);
  const schema = await readFile(path, "utf8").catch(missing);
  const parts = [script, style, code, source, controlD.toString(), pageTitle.toString()];
  let declaration = "";
  if (schema !== undefined) {
    const version: unknown = JSON.parse(schema)?.info?.version;
    if (typeof version !== "string") throw new Error(`Missing or invalid info.version in ${path}`);
    if (o.runtime !== "bundled") o.inputs.add(path);
    parts.push(schema);
    declaration = `const __APP_SCHEMA__ = ${quote(version)};\n`;
  }
  const build = documentHash(parts);
  const server = documentHash([code]);
  const preamble = `const __APP_SERVER__ = ${quote(server)};\n`;
  return { build, server, document: appDocument(source, style, (pageTools ? pageToolsMarker + "\n" : "") + declaration + script, build), code, serverMap, preamble,
    mapRoot: o.runtime !== "external" ? { root: o.root, dir } : undefined };
}

type Output = { path: string; contents: string; mode?: number };

export async function writeApp(dir: string, { build, server, document, code, serverMap, preamble, mapRoot }: Awaited<ReturnType<typeof assemble>>,
  target: { type: "app"; installed?: Output[] } | { type: "page" }) {
  const files: Output[] = [{ path: join(dir, "index.html"), contents: document }];
  let mapHash: string | undefined;
  if (target.type === "app") {
    const map = JSON.parse(serverMap) as { sources: string[]; mappings: string };
    if (mapRoot) map.sources = map.sources.map(path => path === "<stdin>" ? path : relative(mapRoot.root, resolve(mapRoot.dir, path)));
    map.mappings = ";".repeat(preamble.split("\n").length - 1) + map.mappings;
    const contents = quote(map);
    mapHash = documentHash([contents]);
    files.push({ path: join(dir, "server.js"), contents: preamble + code }, { path: join(dir, "server.js.map"), contents });
    files.push(...target.installed ?? []);
  }
  const manifest = join(dir, "build.json");
  files.push({ path: manifest, contents: quote({ build, server }) });
  const staged = files.map(file => ({ ...file, temporary: `${file.path}.${randomUUID()}.tmp` }));
  try {
    for (const { path, temporary, contents, mode } of staged) {
      const existing = await lstat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (existing?.isDirectory()) throw new Error(`Cannot publish app file over directory: ${path}`);
      await writeFile(temporary, contents, { flag: "wx", mode });
    }
    await rm(manifest, { force: true });
    for (const { path, temporary } of staged) await rename(temporary, path);
  } finally {
    await Promise.all(staged.map(({ temporary }) => rm(temporary, { force: true })));
  }
  return { document: documentHash([document]), map: mapHash };
}

export async function installApp({ out, name, shared, commands = [], ownFlag }: { out: string; name: string; shared?: BuildFlags["shared"]; commands?: readonly string[]; ownFlag?: string }, assembled: Awaited<ReturnType<typeof assemble>>) {
  if (!/^[\w-][\w.-]*$/.test(name)) throw new Error(`Invalid app name: ${name}`);
  const share = join(out, "share", name), bin = join(out, "bin");
  // Node loads this before the imports of server.js, which need the version and gain from the cache.
  const start = (await readFile(join(runtime, "start.cjs"), "utf8")).replace("koapp:", `${name}:`);
  const launcher = `#!/bin/sh
share="\${0%/*}/../share/${name}"
run() {
  if ! command -v node >/dev/null 2>&1; then
    echo '${name}: node 24 or later is required on this host; none found on PATH' >&2
    exit 127
  fi
  exec node --require "$share/start.cjs" --enable-source-maps "$@"
}
${shared ? `own() { run "$share/server.js" "$@"; }
case "\${1-}" in
  --ko-host=?*)
    if bytes="$(/usr/sbin/sysctl -n hw.memsize 2>/dev/null)"; then heap=$((bytes / 2097152))
    else heap=$(($(awk '/^MemTotal:/ { print $2 }' /proc/meminfo) / 2048)); fi
    run --max-old-space-size="$heap" "$share/server.js" "$@" ;;${commands.length ? `\n  ${commands.join("|")}) own "$@" ;;` : ""}
esac
ko_accept() { case $1 in ''|*[!A-Za-z0-9._-]*) return 1 ;; esac; [ "\${#1}" -le 64 ] && ko_generation=$1; }
ko_generation=
ko_state="\${XDG_STATE_HOME:-$HOME/.local/state}/${name}/generation"
if ! ko_accept "\${KO_APP_GENERATION-}" && [ -f "$ko_state" ]; then
  IFS= read -r ko_saved < "$ko_state"
  ko_accept "$ko_saved"
fi
export KO_APP_GENERATION="$ko_generation"
[ -n "$ko_generation" ] || unset KO_APP_GENERATION
if [ -n "\${KO_APP_CWD-}" ]; then
  [ -n "$(/bin/pwd -P 2>/dev/null)" ] || cd "$KO_APP_CWD" 2>/dev/null || cd /
  unset KO_APP_CWD
fi
for a do
  case $a in
    --) break ;;
    --ko-browser${ownFlag ? `|--${ownFlag}` : ""}) own "$@" ;;
  esac
done
[ -n "\${KO_PANE-}" ] && command -v ko >/dev/null 2>&1 || own "$@"
exec ko webview attach --key "${assembled.server}${shared.vars.map(name => `:${name}=\${${name}-}`).join("")}\${ko_generation:+:generation=$ko_generation}"${shared.vars.map(name => ` --host-env ${name}`).join("")} --program ${name} -- "$@"` : `run "$share/server.js" "$@"`}
`;
  await Promise.all([mkdir(share, { recursive: true }), mkdir(bin, { recursive: true })]);
  await writeApp(share, { ...assembled, preamble: assembled.preamble + `const __APP_NAME__ = ${quote(name)};\n` },
    { type: "app", installed: [{ path: join(share, "package.json"), contents: '{"type":"module"}\n' }, { path: join(share, "start.cjs"), contents: start }, { path: join(bin, name), contents: launcher, mode: 0o755 }] });
  return assembled.build;
}

export async function withProject<T>(root: string, config: string, use: (project: Sync.Project) => T): Promise<T> {
  const { API } = await import("typescript/unstable/sync");
  const compiler = openCompiler(API, { cwd: root });
  try {
    const snapshot = compiler.api.updateSnapshot({ openProjects: [config] });
    const project = snapshot.getProject(config);
    if (!project) throw new Error(`TypeScript could not load ${config}`);
    return use(project);
  } catch (error) {
    const stderr = compiler.stderr();
    if (stderr) throw new Error(`${error}\n${stderr}`, { cause: error });
    throw error;
  } finally { compiler.close(); }
}

function serverProject(o: AppOptions) {
  return join(o.runtime === "external" ? join(o.dir, "check") : checkDir(o), "tsconfig.server.json");
}

export async function appSchema(o: AppOptions, { modules, serverInputs }: AppGraph, name: string) {
  const { schemaDocument } = await import("./schema.ts");
  const sources = serverInputs.filter(({ kind }) => kind === "app").map(({ path }) => path);
  return withProject(o.root, serverProject(o), project => schemaDocument(project, o.root, modules, sources, name));
}

export async function checkApp(o: AppOptions, graph: AppGraph, signal?: AbortSignal): Promise<Diagnostic[]> {
  const { problem } = graph.metadata ?? await entryMetadata(resolve(o.root, o.entry));
  const metadata: Diagnostic[] = problem ? [{ location: relative(o.root, problem.path)
    + (problem.line === undefined ? "" : `(${problem.line},${problem.column})`), message: problem.message }] : [];
  // A type import of the old name is in no build graph.
  return metadata.concat((await typeCheck(o, graph, signal)).map(found =>
    found.message.startsWith("Cannot find module 'ko:app/tools'") ? { ...found, message: renamed } : found));
}

async function typeCheck(o: AppOptions, { modules, browserInputs, serverInputs, config, text }: AppGraph, signal?: AbortSignal): Promise<Diagnostic[]> {
  signal?.throwIfAborted();
  const serverConfig = serverProject(o);
  const dir = dirname(serverConfig);
  await mkdir(dir, { recursive: true });
  const generated = join(dir, "check.ts");
  const textTypes = join(dir, "imports.d.ts");
  const browserConfig = join(dir, "tsconfig.browser.json");
  const { DiagnosticCategory } = await import("typescript/unstable/sync");
  const source = (path: string) => /\.[cm]?tsx?$/.test(path);
  const serverRoots = new Set(modules.map(({ path }) => path));
  const appTypes = join(o.root, "node_modules/@types");
  const { extends: base, compilerOptions, declarations } = config;
  const common = { extends: base, include: [], exclude: [] };
  const sharedOptions = { ...compilerOptions, skipLibCheck: true, noCheck: false, noErrorTruncation: true };
  const node = { ...common, compilerOptions: { ...sharedOptions, lib: ["ES2024"], types: ["node"],
    paths: { ...compilerOptions.paths, "ko:app": [app], "ko:app/data": [pageToolsTypes] }, noEmit: false,
    typeRoots: [existsSync(join(appTypes, "node")) ? appTypes : join(runtime, "node_modules/@types")], composite: true, declaration: true, emitDeclarationOnly: true,
    rootDir: resolve("/"), outDir: join(dir, "types"), tsBuildInfoFile: join(dir, "server.tsbuildinfo") },
    files: [...serverRoots, generated, textTypes, ...declarations] };
  const browser = { ...common, compilerOptions: { ...sharedOptions, lib: ["ES2024", "DOM", "DOM.Iterable"], types: [],
    paths: { ...compilerOptions.paths, "ko:app": [client], "ko:app/data": [pageToolsTypes] }, noEmit: true, incremental: true, tsBuildInfoFile: join(dir, "browser.tsbuildinfo") },
    files: [...new Set(browserInputs.filter(path => !serverRoots.has(path) && source(path))
      .concat(client, join(runtime, "css.d.ts"), textTypes, declarations))] };
  const rules = quote(join(runtime, "json.d.ts"));
  const exports = modules.flatMap(({ id, path, exports }) => exports.map(e => ({ ...e, id, path })));
  const checks = exports.map(({ id, path, name, kind, values }, i) => {
    const test = kind.type === "stream" ? "Stream" : kind.type === "bytes" ? "Bytes" : "Call";
    const positions = kind.type === "call" ? `${quote(kind.uploads)}, ` : "";
    return `export type _${i} = Check<import(${rules}).${test}<typeof import(${quote(path)})[${quote(name)}], ${values}, ${positions}${quote(`${id}.${name}`)}>>;`;
  });
  const discovery = join(dir, "discovery.json");
  const exempt = new Set(o.shared?.hostFiles.map(path => resolve(o.root, path)));
  const checkedInputs = o.shared ? serverInputs.flatMap(({ path, kind }) => {
    const name = relative(o.root, path);
    return kind === "app" && /\.[cm]?[jt]sx?$/.test(path) && !isAbsolute(name) && !name.startsWith(`..${sep}`)
      && !exempt.has(path) ? [path] : [];
  }) : [];
  await Promise.all([
    updateFile(textTypes, text.map(suffix => `declare module ${quote("*" + suffix)} { const text: string; export default text; }\n`).join("")),
    updateFile(generated, checks.length ? ["type Check<Failure extends never> = Failure;", ...checks, ""].join("\n") : ""),
    updateFile(discovery, quote({ ...node, files: [...new Set([...node.files, ...checkedInputs])],
      compilerOptions: { ...node.compilerOptions, composite: false,
        ...(checkedInputs.some(path => /\.[cm]?jsx?$/.test(path)) ? { allowJs: true } : {}) } })),
  ]);
  signal?.throwIfAborted();
  const restricted: Diagnostic[] = [];
  const ast = o.shared && await import("typescript/unstable/ast");
  const serverFiles = await withProject(o.root, discovery, ({ checker, program }) => {
    if (o.shared && ast) {
      const forbidden = new Set(["env", "cwd", "argv", "stdin", "stdout", "exit", "exitCode", "on", "once", "chdir", "execve"]);
      for (const path of checkedInputs) {
        const name = relative(o.root, path);
        const file = program.getSourceFile(path);
        if (!file) continue;
        const visit = (node: Ast.Node) => {
          if (ast.isPropertyAccessExpression(node) && ast.isIdentifier(node.expression) && node.expression.text === "process"
            && forbidden.has(node.name.text) && checker.getSymbolAtLocation(node.expression)?.declarations.some(declaration =>
              /\/@types\/node\/(?:process|globals)\.d\.ts$/.test(declaration.resolve()?.getSourceFile().fileName ?? ""))) {
            const { line } = file.getLineAndCharacterOfPosition(node.getStart(file));
            restricted.push({ location: `${name}(${line + 1})`, message: `process.${node.name.text} reads the host, not the pane; use the init's context` });
          }
          node.forEachChild(visit);
        };
        visit(file);
      }
    }
    const files = new Set(node.files);
    for (const path of program.getSourceFileNames()) {
      if (!path.includes("/node_modules/") && (path.endsWith(".json") || source(path) && !isDeclaration(path))) files.add(path);
    }
    return files;
  });
  if (restricted.length) return restricted;
  await Promise.all([
    updateFile(serverConfig, quote({ ...node, files: [...serverFiles].sort() })),
    updateFile(browserConfig, quote({ ...browser, references: [{ path: serverConfig }] })),
  ]);
  signal?.throwIfAborted();
  // TypeScript 7.0.2 catches SIGTERM and finishes the check.
  const child = spawn(join(runtime, "node_modules/.bin/tsc"),
    ["--build", browserConfig, "--pretty", "false", ...(o.runtime === "external" ? ["--force"] : [])],
    { cwd: o.root, timeout: 60000, signal, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "pipe"] });
  let output = "", stderr = "", failure: Error | undefined;
  child.stdout.setEncoding("utf8").on("data", text => { output += text; });
  child.stderr.setEncoding("utf8").on("data", text => { stderr += text; });
  child.once("error", error => { failure = error; });
  const closed = Promise.withResolvers<number | NodeJS.Signals | null>();
  child.once("close", (code, killed) => closed.resolve(code ?? killed));
  let deadline: ReturnType<typeof setTimeout>;
  const canceled = () => {
    clearTimeout(deadline);
    deadline = setTimeout(() => closed.reject(new Error("Canceled type checker did not exit")), 2000);
  };
  deadline = setTimeout(() => closed.reject(new Error("Type checker did not exit")), 62000);
  signal?.addEventListener("abort", canceled, { once: true });
  if (signal?.aborted) canceled();
  try {
    const end = await closed.promise;
    signal?.throwIfAborted();
    output = output.trim();
    if (end !== 0 && !output) throw failure ?? new Error(`Type checker ended with ${end}: ${stderr.trim()}`);
  } finally { clearTimeout(deadline); signal?.removeEventListener("abort", canceled); }
  if (output) {
    const diagnostics: { item: Diagnostic; line?: number }[] = [];
    for (const text of output.split("\n")) {
      const match = /^\s*(?:(.+?)\((\d+),(\d+)\):\s*)?error TS(\d+):\s*(.*)$/.exec(text);
      if (match) {
        const [, path, line, column, code, message] = match;
        const item = { location: path ? `${path}(${line},${column})` : "", message, code: Number(code) };
        diagnostics.push({ item, line: item.code === 2344 && path && resolve(o.root, path) === generated ? Number(line) : undefined });
      } else {
        const previous = diagnostics.at(-1);
        if (previous) previous.item.message += `\n${text}`;
        else diagnostics.push({ item: { location: "", message: text } });
      }
    }
    if (!diagnostics.some(({ line }) => line !== undefined)) return diagnostics.map(({ item }) => item);
    const ast = await import("typescript/unstable/ast");
    return withProject(o.root, discovery, ({ checker, program }) => {
      const file = program.getSourceFile(generated);
      return diagnostics.flatMap(({ item, line }) => {
        if (line === undefined) return [item];
        const entry = exports[line - 2];
        const node = file?.statements[line - 1];
        if (!entry || !node || !ast.isTypeAliasDeclaration(node) || !ast.isTypeReferenceNode(node.type)) return [item];
        const arg = node.type.typeArguments?.[0];
        const type = arg && checker.getTypeAtLocation(arg);
        const members = type?.isUnionType() ? type.getTypes() : type ? [type] : [];
        const location = `${relative(o.root, entry.path)}(${entry.line})`;
        const parsed = members.flatMap(member => member.isStringLiteralType() ? [{ location, message: member.value }] : []);
        return parsed.length ? parsed : [item];
      });
    });
  }
  const shared = browser.files.filter(path => serverFiles.has(path) && !isDeclaration(path));
  if (!shared.length) return [];
  const sharedConfig = join(dir, "tsconfig.shared.json");
  await updateFile(sharedConfig, quote({ ...browser, files: [...shared, ...browser.files.filter(isDeclaration)] }));
  return withProject(o.root, sharedConfig, ({ program }) => {
    return shared.flatMap(file => {
      const source = program.getSourceFile(file);
      return [...program.getSyntacticDiagnostics(file), ...program.getSemanticDiagnostics(file)]
        .filter(diagnostic => diagnostic.category === DiagnosticCategory.Error)
        .map(diagnostic => {
          const pos = source?.getLineAndCharacterOfPosition(diagnostic.pos);
          const location = pos ? `(${pos.line + 1},${pos.character + 1})` : "";
          return { location: relative(o.root, file) + location, message: diagnostic.text, code: diagnostic.code };
        });
    });
  });
}
