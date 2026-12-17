import { createRequire } from "node:module";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import type { Plugin } from "esbuild";
import type * as Ast from "typescript/unstable/ast";
import type * as Sync from "typescript/unstable/sync";

export function appPlugin({ root, build, typescript, tsconfig }: {
  root: string; build: string; typescript: typeof Sync; tsconfig: string;
}): Plugin {
  const ast: typeof Ast = createRequire(tsconfig)("typescript/unstable/ast");
  return {
    name: "kido-app",
    setup(builder) {
      builder.initialOptions.define = { ...builder.initialOptions.define, __APP_BUILD__: JSON.stringify(build) };
      let api: Sync.API;
      let snapshot: Sync.Snapshot;
      const files = new Set<string>();
      builder.onStart(() => {
        api = new typescript.API({ cwd: root });
        snapshot = api.updateSnapshot({ openProjects: [tsconfig], openFiles: [...files] });
      });
      builder.onEnd(() => {
        snapshot?.dispose();
        api?.close();
      });
      builder.onLoad({ filter: /\.tsx?$/, namespace: "file" }, ({ path }) => {
        if (path.includes("/node_modules/")) return;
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
        const { checker } = project;
        const symbol = checker.getSymbolAtLocation(file);
        const client = fileURLToPath(new URL("./client.ts", import.meta.url));
        const id = relative(root, path).replace(/\.tsx?$/, "");
        const exports = symbol ? checker.getExportsOfModule(symbol) : [];
        const names = new Set(exports.map(symbol => symbol.name));
        let call = '$call', stream = '$stream';
        while (names.has(call)) call += '$';
        while (names.has(stream)) stream += '$';
        const contents = [`import { call as ${call}, stream as ${stream} } from ${JSON.stringify(client)};`];
        for (const exported of exports) {
          if (!(exported.flags & (typescript.SymbolFlags.Value | typescript.SymbolFlags.Alias))) continue;
          const [handle, extra] = exported.declarations;
          const decl = handle?.resolve(project);
          if (decl && ast.isExportSpecifier(decl)) continue;
          if (exported.name === "default" || extra || !decl || !ast.isFunctionDeclaration(decl)
            || !decl.modifiers?.some((modifier) => modifier.kind === ast.SyntaxKind.AsyncKeyword) || !decl.body) {
            throw new Error(`${path}: ${exported.name} must be a named async function declaration`);
          }
          const type = checker.getTypeOfSymbol(exported);
          const signature = type && checker.getSignaturesOfType(type, typescript.SignatureKind.Call)[0];
          const result = signature && checker.getReturnTypeOfSignature(signature)?.getSymbol()?.name;
          const kind = decl.asteriskToken ? stream : call;
          if (result !== (decl.asteriskToken ? "AsyncGenerator" : "Promise")) {
            throw new Error(`${path}: ${exported.name} has an invalid return type`);
          }
          contents.push(`export const ${exported.name} = ${kind}(${JSON.stringify(id)}, ${JSON.stringify(exported.name)});`);
        }
        return { contents: contents.join("\n") + "\n", loader: "ts", resolveDir: root };
      });
    },
  };
}
