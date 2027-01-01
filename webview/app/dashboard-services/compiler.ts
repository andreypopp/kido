import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync, statSync, type BigIntStats } from "node:fs";
import { createRequire, isBuiltin, SourceMap } from "node:module";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Script } from "node:vm";
import { build, type BuildFailure, type BuildOptions, type OnResolveArgs } from "esbuild";
import { servicePath, type Approved } from "../dashboard-trust.ts";
import { serviceDefinition } from "../tools/service.ts";

const toolsModule = "ko:app/data";
const requireBuiltin = createRequire(import.meta.url);
const options = {
  bundle: true, write: false, platform: "node", target: "node24", format: "cjs",
  preserveSymlinks: true, tsconfigRaw: {}, logLevel: "silent", supported: { "dynamic-import": false },
} satisfies BuildOptions;

function identity(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.ctimeNs}:${stat.size}`;
}

export function fingerprint(path: string): string {
  try {
    const target = realpathSync.native(path);
    return JSON.stringify([target, identity(statSync(target, { bigint: true }))]);
  } catch (error) {
    return String((error as NodeJS.ErrnoException).code);
  }
}

function contains(root: string, path: string): boolean {
  const tail = relative(root, path);
  return !isAbsolute(tail) && tail !== ".." && !tail.startsWith(`..${sep}`);
}

function resolveArgs(args: OnResolveArgs) {
  return {
    kind: args.kind, importer: args.importer, resolveDir: args.resolveDir,
    namespace: args.namespace, with: args.with, pluginData: bypass,
  };
}

const bypass = Symbol();
const loaders = {
  ".ts": "ts", ".cts": "ts", ".mts": "ts", ".tsx": "tsx",
  ".js": "js", ".mjs": "js", ".cjs": "js", ".jsx": "jsx", ".json": "json",
} as const;

export type Entry = { path: string; target: string; version: string };

/** Adds the service files of `directory` by their target. Returns the target of the directory. */
export function serviceFiles(project: Approved, directory: string, found: Map<string, Entry>,
  failed: (path: string, error: unknown) => void): string {
  const target = servicePath(project, directory);
  const items = readdirSync(target, { withFileTypes: true });
  for (const item of items.sort((a, b) => a.name < b.name ? -1 : a.name === b.name ? 0 : 1)) {
    if (item.name.startsWith(".") || !/\.[cm]?[jt]s$/.test(item.name) || /\.d\.[cm]?ts$/.test(item.name)) continue;
    if (!item.isFile() && !item.isSymbolicLink()) continue;
    const path = join(directory, item.name);
    try {
      const version = fingerprint(path);
      const file = servicePath(project, path);
      if (!lstatSync(file)?.isFile() || fingerprint(path) !== version || servicePath(project, path) !== file) {
        throw new Error("Expected a stable, regular service file.");
      }
      if (!found.has(file)) found.set(file, { path, target: file, version });
    } catch (error) { failed(path, error); }
  }
  return target;
}

export class ServiceInputs {
  #project: Approved;
  #entry: string;
  #files = new Map<string, { kind: "source" | "watch"; version: string }>();
  #fallback = new Map<string, string>();
  #missing: OnResolveArgs[] = [];

  constructor(project: Approved, entry: { path: string; target: string; version: string }, previous?: ServiceInputs) {
    this.#project = project;
    this.#entry = entry.target;
    this.#files.set(entry.path, { kind: "source", version: entry.version });
    this.#files.set(entry.target, { kind: "source", version: entry.version });
    if (previous) for (const path of previous.#files.keys()) this.#fallback.set(path, fingerprint(path));
  }

  failed() {
    for (const [path, version] of this.#fallback) {
      if (!this.#files.has(path)) this.#files.set(path, { kind: "watch", version });
    }
    this.#fallback.clear();
  }

  changed(versionOf: (path: string) => string): boolean {
    for (const [path, { version }] of this.#files) if (versionOf(path) !== version) return true;
    return false;
  }

  check() {
    for (const [path, { kind }] of this.#files) if (kind === "source") servicePath(this.#project, path);
    if (this.changed(fingerprint)) throw new Error("Service input changed during build.");
    this.#fallback.clear();
  }

  get hasMissing(): boolean { return this.#missing.length > 0; }

  async missingResolved(): Promise<boolean> {
    let resolved = false;
    await build({
      ...options, absWorkingDir: this.#project.root, stdin: { contents: "" },
      plugins: [{ name: "service-probe", setup: plugin => {
        plugin.onStart(async () => {
          const results = await Promise.all(this.#missing.map(args => plugin.resolve(args.path, resolveArgs(args))));
          resolved = results.some(result => !!result.path && !result.errors.length);
        });
      } }],
    });
    return resolved;
  }

  #watchManifests(path: string) {
    const { root, external } = this.#project;
    const tree = [root, external?.root].find(tree => tree !== undefined && contains(tree, path)) ?? sep;
    for (let dir = dirname(path); contains(tree, dir); dir = dirname(dir)) {
      const manifest = join(dir, "package.json");
      if (!this.#files.has(manifest)) this.#files.set(manifest, { kind: "watch", version: fingerprint(manifest) });
      if (dir === tree) break;
    }
  }

  async compile(signal: AbortSignal): Promise<{ script: Script; map: SourceMap }> {
    const entry = this.#entry;
    const project = this.#project;
    const result = await build({
      ...options, absWorkingDir: project.root, entryPoints: [entry],
      // Only names the output: the map then has its sources below the project.
      outfile: join(project.root, "service.js"), sourcemap: "external",
      define: { "import.meta.main": "false", "import.meta.url": JSON.stringify(pathToFileURL(entry).href) },
      plugins: [{ name: "service-inputs", setup: plugin => {
        plugin.onResolve({ filter: /.*/ }, async args => {
          signal.throwIfAborted();
          if (args.pluginData === bypass) return;
          if (args.path === "ko:app/tools") return { errors: [{ text: '"ko:app/tools" is now "ko:app/data".' }] };
          if (args.path === toolsModule || isBuiltin(args.path)) return { path: args.path, external: true };
          const path = args.path.startsWith("file:") ? fileURLToPath(args.path) : args.path;
          const request = { ...args, path };
          const resolved = await plugin.resolve(path, resolveArgs(request));
          if (resolved.errors.length) this.#missing.push(request);
          if (resolved.external) throw new Error("Expected a bundled service import.");
          const { path: file, namespace, suffix, errors, warnings } = resolved;
          return { path: file, namespace, suffix, errors, warnings };
        });
        plugin.onLoad({ filter: /.*/, namespace: "file" }, ({ path }) => {
          signal.throwIfAborted();
          const version = fingerprint(path);
          const expected = this.#files.get(path);
          if (expected && expected.version !== version) throw new Error("Service input changed before read.");
          this.#files.set(path, { kind: "source", version });
          this.#watchManifests(path);
          const target = servicePath(project, path);
          this.#watchManifests(target);
          const fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
          try {
            const stat = fstatSync(fd, { bigint: true });
            if (!stat.isFile() || JSON.stringify([target, identity(stat)]) !== version || servicePath(project, path) !== target) {
              throw new Error("Service input changed before read.");
            }
            const extension = /\.[^.\/]+$/.exec(path)?.[0];
            const loader = loaders[extension as keyof typeof loaders];
            if (!loader) throw new Error("Unsupported service import extension.");
            return { contents: readFileSync(fd), loader, resolveDir: dirname(target) };
          } finally { closeSync(fd); }
        });
      } }],
    }).catch((failed: BuildFailure) => {
      if (!failed.errors?.length) throw failed;
      const shown = failed.errors.slice(0, 3).map(({ text, location }) =>
        location ? `${location.file}:${location.line}:${location.column + 1}: ${text}` : text);
      const error = new Error(`Build failed: ${shown.join("; ")}`);
      error.stack = "";
      throw error;
    });
    const output = (suffix: string) => result.outputFiles.find(file => file.path.endsWith(suffix))!.text;
    return { script: new Script(output(".js"), { filename: entry }), map: new SourceMap(JSON.parse(output(".map"))) };
  }
}

export function evaluate(script: Script, path: string, tools: object, console: object) {
  const module: { exports: { default?: unknown } } = { exports: {} };
  const globals = {
    module, exports: module.exports, __filename: path, __dirname: dirname(path),
    require(name: string) {
      if (name === toolsModule) return tools;
      if (name === "console" || name === "node:console") return console;
      if (isBuiltin(name)) return requireBuiltin(name);
      throw new Error("Cannot load an unbundled service import.");
    },
    process, console, Buffer, URL, URLSearchParams, TextEncoder, TextDecoder,
    AbortController, AbortSignal, DOMException, queueMicrotask, structuredClone,
    setTimeout, clearTimeout, setInterval, clearInterval, setImmediate, clearImmediate,
    fetch, crypto, performance, atob, btoa,
  };
  script.runInNewContext({ ...globals, get global() { return this; } }, { contextName: path });
  const definition = serviceDefinition(module.exports?.default);
  if (!definition) throw new Error("Expected a default export from service().");
  return definition;
}
