import assert from 'node:assert/strict';
import ts from 'typescript';
import { format } from 'prettier';

export const options = {
  module: ts.ModuleKind.NodeNext, target: ts.ScriptTarget.ES2024, strict: true,
  allowImportingTsExtensions: true, types: ['node'],
};

export function check(diagnostics) {
  assert.equal(ts.formatDiagnostics(diagnostics, ts.createCompilerHost(options)), '');
}

const statement = d => ts.isVariableDeclaration(d) ? d.parent.parent : d;
const origin = d => d.getSourceFile().fileName.split('node_modules/').at(-1);
const printer = ts.createPrinter({ removeComments: true });
const hidden = d => (d.name && ts.isPrivateIdentifier(d.name)) ||
  (ts.getCombinedModifierFlags(d) & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected));

// The test module must use the same branded transcript and schema types as the extension.
const shared = {
  AssistantMessage: "Awaited<ReturnType<Models['complete']>>",
  TranscriptContext: "Parameters<NonNullable<ProviderConfig['streamSimple']>>[1]",
  SimpleStreamOptions: "NonNullable<Parameters<NonNullable<ProviderConfig['streamSimple']>>[2]>",
  DeferredHandle: "Parameters<Models['fetchDeferred']>[1]",
  ToolResultMessage: "Extract<Parameters<NonNullable<ProviderConfig['streamSimple']>>[1]['messages'][number], {role: 'toolResult'}>",
};

export async function bundle(dir) {
  const files = ['index', 'test'];
  const input = files.map(name => `${dir}/extension/${name}.ts`);
  const source = ts.createProgram(input, {
    ...options, rootDir: `${dir}/extension`, outDir: `${dir}/types`,
    declaration: true, emitDeclarationOnly: true, skipLibCheck: true,
  });
  for (const file of input) {
    const entry = source.getSourceFile(file);
    check(source.getSemanticDiagnostics(entry));
    check(source.emit(entry).diagnostics);
  }
  const roots = files.map(name => `${dir}/types/${name}.d.ts`);
  const program = ts.createProgram(roots, options);
  const checker = program.getTypeChecker();
  const resolve = symbol => symbol?.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  const entries = roots.map(file => {
    const module = checker.getSymbolAtLocation(program.getSourceFile(file));
    return new Map(checker.getExportsOfModule(module).map(s => [resolve(s), s.name]));
  });
  const modules = [], reference = [];
  for (const [i, exports] of entries.entries()) {
    const names = new Map(exports), used = new Set(exports.values()), types = new Map();
    const imports = new Set(['Models', 'ProviderConfig']);
    function include(symbol) {
      if (i && entries[0].has(symbol)) {
        imports.add(entries[0].get(symbol));
        return entries[0].get(symbol);
      }
      if (!names.has(symbol)) {
        let name = symbol.name;
        if (used.has(name) || checker.resolveName(name, undefined, ts.SymbolFlags.Type, false)) {
          const owner = origin(symbol.declarations[0]).split('/')[1].replace(/^pi-/, '');
          name = owner.replace(/(^|-)(\w)/g, (_, dash, c) => c.toUpperCase()) + name;
        }
        assert(!used.has(name), name);
        names.set(symbol, name);
        used.add(name);
      }
      const name = names.get(symbol);
      if (types.has(symbol)) return name;
      types.set(symbol, '');
      let text;
      if (i && Object.hasOwn(shared, name)) {
        text = `type ${name} = ${shared[name]};`;
      } else if (name === 'Ui') {
        const members = checker.getDeclaredTypeOfSymbol(symbol).getProperties().map(property => print(property.declarations[0]));
        text = `type Ui = { ${members.join('\n')} };`;
      } else if (symbol.name === 'ResponseCreateParamsStreaming' && origin(symbol.declarations[0]).startsWith('openai/')) {
        const type = checker.getDeclaredTypeOfSymbol(symbol);
        const members = ['service_tier', 'tool_choice'].map(key => print(type.getProperty(key).valueDeclaration));
        text = `interface ${name} { ${members.join('\n')} }`;
      } else if (name === 'Anthropic') {
        // A copy of the SDK class would have a different private identity and reject real clients.
        const properties = checker.getDeclaredTypeOfSymbol(symbol).getProperties();
        const members = properties.filter(property => !hidden(property.valueDeclaration)).map(property => {
          if (property.name === 'beta') {
            return 'readonly beta: { readonly messages: { create(...args: never[]): { asResponse(): Promise<Response> } } };';
          }
          const t = checker.getTypeOfSymbol(property);
          const value = (t.isUnion() ? t.types : [t]).map(part => {
            if (part.getCallSignatures().length) return '((...args: never[]) => unknown)';
            return part.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection) ? 'object' : checker.typeToString(part);
          });
          return `readonly ${property.name}: ${[...new Set(value)].join(' | ')};`;
        });
        text = `interface Anthropic { ${members.join('\n')} }`;
      } else {
        text = symbol.declarations.filter(d => !ts.isModuleDeclaration(d)).map(d => print(statement(d))).join('\n');
      }
      types.set(symbol, text);
      return name;
    }

    function print(node) {
      const transform = context => {
        const visit = n => {
          if (n.kind === ts.SyntaxKind.ExportKeyword || n.kind === ts.SyntaxKind.DeclareKeyword) return;
          if (ts.isImportTypeNode(n)) {
            assert(n.qualifier && !n.isTypeOf);
            return ts.factory.createTypeReferenceNode(visit(n.qualifier), n.typeArguments?.map(visit));
          }
          if (ts.isClassElement(n) && hidden(n) && origin(n) === '@earendil-works/pi-ai/dist/utils/event-stream.d.ts') return;
          if (ts.isIdentifier(n) || ts.isQualifiedName(n)) {
            const s = resolve(checker.getSymbolAtLocation(n));
            const d = s?.declarations?.[0];
            if (d && (ts.isSourceFile(statement(d).parent) || ts.isModuleBlock(statement(d).parent)) &&
              !origin(d).startsWith('typescript/') && !origin(d).startsWith('@types/node/')) {
              return ts.factory.createIdentifier(include(s));
            }
          }
          return ts.visitEachChild(n, visit, context);
        };
        return visit;
      };
      const result = ts.transform(node, [transform]);
      const text = printer.printNode(ts.EmitHint.Unspecified, result.transformed[0], node.getSourceFile());
      result.dispose();
      return text;
    }
    for (const s of exports.keys()) include(s);
    const helpers = new Map([...types].filter(([s]) => !exports.has(s)).map(([s, text]) => [names.get(s), text]));
    for (const [s, name] of exports) {
      reference.push({ name, text: types.get(s), test: !!i, value: !!(s.flags & ts.SymbolFlags.Value), helpers });
    }
    const header = i ? `import type { ${[...imports].join(', ')} } from 'koa:extension';` : '';
    const body = [...types.values()].join('\n');
    const namesList = [...exports].map(([s,name]) => s.flags & ts.SymbolFlags.Value ? name : `type ${name}`);
    modules.push(`declare module 'koa:extension${i ? '/test' : ''}' {\n${header}\n${body}\nexport { ${namesList.join(', ')} };\n}`);
  }
  return { declarations: await format(modules.join('\n\n'), { parser: 'typescript', singleQuote: true }), reference };
}
