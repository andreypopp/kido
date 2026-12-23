import { createHash } from "node:crypto";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import { isCallExpression, isFunctionDeclaration, isIdentifier, isParenthesizedTypeNode, isPropertyAccessExpression, isPropertyDeclaration, SyntaxKind,
  isTypeAliasDeclaration, isTypeReferenceNode, isUnionTypeNode, type Node, type TypeNode } from "typescript/unstable/ast";
import { ElementFlags, SignatureKind, SymbolFlags, TypeFlags, type Project, type Symbol, type Type } from "typescript/unstable/sync";
import type { ServerModule } from "./build.ts";
import { rpcPath } from "./client.ts";
import { voicePaths } from "./types.ts";

type Schema = boolean | {
  type?: string;
  const?: string | number | boolean;
  $ref?: string;
  anyOf?: Schema[];
  oneOf?: Schema[];
  allOf?: Schema[];
  enum?: (string | number | boolean)[];
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: Schema;
  items?: Schema;
  prefixItems?: Schema[];
  minItems?: number;
  minimum?: number;
  format?: string;
};

const missing = (type: Type) => Boolean(type.flags & (TypeFlags.Undefined | TypeFlags.Void));
const members = (type: Type) => type.isUnionType() ? type.getTypes() : [type];
const media = (contentType: string, schema: Schema) => ({ [contentType]: { schema } });
const json = (schema: Schema) => media("application/json", schema);
const body = (schema: Schema) => ({ required: true, content: json(schema) });
const events = (schema: Schema) => ({ description: "Each data event", content: media("text/event-stream", schema) });
const literal = (type: Type) => type.isStringLiteralType() || type.isNumberLiteralType() || type.isBooleanLiteralType() ? type.value : undefined;
const tuple = (prefixItems: Schema[], minItems: number, items: Schema = false): Schema => ({
  type: "array", ...(prefixItems.length ? { prefixItems } : {}), minItems, items,
});

export function schemaDocument({ checker, program }: Project, root: string, modules: ServerModule[], sources: string[], name: string) {
  const components = new Map<string, { symbol: Symbol; schema: Schema }>();
  const paths: Record<string, unknown> = {};
  let location = "";
  const fail = (message: string): never => { throw new Error(`${location}: ${message}`); };
  const target = (symbol: Symbol) => symbol.flags & SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  const typeOf = (symbol: Symbol) => checker.getTypeOfSymbol(symbol) ?? fail(`Cannot resolve ${symbol.name}`);
  const source = (symbol: Symbol) => relative(root, symbol.declarations[0]?.resolve()?.getSourceFile().fileName ?? root);
  const propertyLists = new Map<number, readonly Symbol[]>();
  const properties = (type: Type) => {
    const cached = propertyLists.get(type.id);
    if (cached) return cached;
    const list = checker.getPropertiesOfType(type);
    propertyLists.set(type.id, list);
    return list;
  };
  const omitted = (type: Type) => members(type).some(missing);
  const isObject = (type: Type): boolean => type.isUnionType() || type.isIntersectionType() ? type.getTypes().every(isObject)
    : type.isObjectType() && !checker.isArrayType(type) && !checker.isTupleType(type);

  function union(types: readonly Type[], alternatives: Schema[]): Schema {
    if (types.every(isObject)) {
      for (const prop of properties(types[0])) {
        const seen = new Set<string | number | boolean>();
        if (types.every(type => {
          const tag = properties(type).find(p => p.name === prop.name);
          if (!tag || tag.flags & SymbolFlags.Optional) return false;
          return members(typeOf(tag)).every(member => {
            const value = literal(member);
            if (value === undefined || seen.has(value)) return false;
            seen.add(value);
            return true;
          });
        })) return { oneOf: alternatives };
      }
    }
    return { anyOf: alternatives };
  }

  function annotation(symbol: Symbol) {
    const node = symbol.declarations[0]?.resolve();
    if (node?.kind === SyntaxKind.Parameter || node?.kind === SyntaxKind.PropertySignature) return (node as { type?: TypeNode }).type;
    if (node && isPropertyDeclaration(node)) return node.type;
  }

  function component(symbol: Symbol, type: Type, ignoreMissing: boolean): Schema {
    const existing = components.get(symbol.name);
    if (existing && existing.symbol.id !== symbol.id) fail(`Duplicate schema name ${symbol.name}: ${source(existing.symbol)} and ${source(symbol)}`);
    if (!existing) {
      const entry = { symbol, schema: false as Schema };
      components.set(symbol.name, entry);
      const decl = symbol.declarations[0]?.resolve();
      entry.schema = walk(checker.getDeclaredTypeOfSymbol(symbol) ?? type, ignoreMissing, decl && isTypeAliasDeclaration(decl) ? decl.type : undefined, symbol);
    }
    return { $ref: `#/components/schemas/${symbol.name}` };
  }

  function walk(type: Type, ignoreMissing = false, node?: TypeNode, inline?: Symbol): Schema {
    while (node && isParenthesizedTypeNode(node)) node = node.type;
    if (node) {
      const declared = checker.getTypeFromTypeNode(node);
      const memberIds = (type: Type) => members(type).filter(t => !missing(t)).map(t => t.id).join();
      if (!declared || declared.id !== type.id && (!ignoreMissing || memberIds(type) !== memberIds(declared))) node = undefined;
    }
    let named: Symbol | undefined;
    if (node && isTypeReferenceNode(node) && !node.typeArguments?.length) {
      named = checker.getSymbolAtLocation(node.typeName);
      if (named) named = target(named);
    }
    const symbol = named ?? type.getAliasSymbol() ?? type.getSymbol();
    if (symbol && symbol.id !== inline?.id && (symbol.flags & (SymbolFlags.TypeAlias | SymbolFlags.Interface)) &&
      !type.getAliasTypeArguments().length && !(type.isTypeReference() && checker.getTypeArguments(type).length)) {
      return component(symbol, type, ignoreMissing);
    }
    if (type.isIntersectionType()) {
      const primitive = type.getTypes().filter(t => t.flags & (TypeFlags.StringLike | TypeFlags.NumberLike | TypeFlags.BooleanLike));
      if (primitive.length) return primitive.length === 1 ? walk(primitive[0]) : { allOf: primitive.map(type => walk(type)) };
    }
    if (type.isUnionType()) {
      const parts = (node && isUnionTypeNode(node) ? node.types.map(part => ({ type: checker.getTypeFromTypeNode(part) ?? fail("Union member not found"), node: part }))
        : type.getTypes().map(type => ({ type, node: undefined }))).filter(({ type }) => !(type.flags & TypeFlags.Never) && (!ignoreMissing || !missing(type)));
      if (!parts.length) return false;
      if (parts.length === 1) return walk(parts[0].type, false, parts[0].node);
      if ((!node || !isUnionTypeNode(node)) && parts.every(({ type }) => type.isBooleanLiteralType())) return { type: "boolean" };
      const literals = parts.map(({ type }) => literal(type));
      if (literals.every(value => value !== undefined)) return { enum: [...new Set(literals)] };
      return union(parts.map(({ type }) => type), parts.map(({ type, node }) => walk(type, ignoreMissing, node)));
    }
    if (type.flags & TypeFlags.Never || ignoreMissing && missing(type)) return false;
    const value = literal(type);
    if (value !== undefined) return { const: value };
    if (type.flags & TypeFlags.Null) return { type: "null" };
    if (type.flags & TypeFlags.StringLike) return { type: "string" };
    if (type.flags & TypeFlags.Number) return { type: "number" };
    if (type.flags & TypeFlags.Boolean) return { type: "boolean" };
    if (type.isTypeReference()) {
      const args = checker.getTypeArguments(type);
      const target = type.getTarget();
      if (target.isTupleType()) {
        const prefix: Schema[] = [];
        let min = 0;
        for (const [i, arg] of args.entries()) {
          const flag = target.elementFlags[i];
          if (flag & (ElementFlags.Rest | ElementFlags.Variadic)) {
            if (i !== args.length - 1) return { type: "array", items: { anyOf: args.map(t => walk(t, true)) } };
            return tuple(prefix, min, walk(arg));
          }
          if (flag & ElementFlags.Required) min = i + 1;
          prefix.push(flag & ElementFlags.Optional && omitted(arg) ? { anyOf: [walk(arg, true), { type: "null" }] } : walk(arg));
        }
        return tuple(prefix, min);
      }
      if (checker.isArrayType(type)) return { type: "array", items: walk(args[0]) };
    }
    if (type.isObjectType() || type.isIntersectionType() || type.flags & TypeFlags.NonPrimitive) {
      const required: string[] = [];
      const fields = properties(type).map(property => {
        const field = typeOf(property);
        if (!(property.flags & SymbolFlags.Optional) && !omitted(field)) required.push(property.name);
        return [property.name, walk(field, true, annotation(property))] as const;
      });
      const indices = checker.getIndexInfosOfType(type);
      return { type: "object", ...(fields.length ? { properties: Object.fromEntries(fields) } : {}),
        ...(required.length ? { required } : {}),
        ...(indices.length ? { additionalProperties: walk(indices[0].valueType, true) } : {}) };
    }
    return fail(`Cannot describe ${checker.typeToString(type)}`);
  }

  for (const module of modules) {
    const file = program.getSourceFile(module.path);
    const symbol = file && checker.getSymbolAtLocation(file);
    const exported = symbol ? checker.getExportsOfModule(symbol) : [];
    for (const exportedSymbol of exported) {
      const alias = target(exportedSymbol);
      if (!alias || !(alias.flags & SymbolFlags.TypeAlias)) continue;
      const decl = alias.declarations[0]?.resolve();
      if (!decl || !isTypeAliasDeclaration(decl) || decl.typeParameters?.length) continue;
      location = `${relative(root, module.path)}: ${exportedSymbol.name}`;
      component(alias, checker.getDeclaredTypeOfSymbol(alias) ?? fail("Type alias not found"), true);
    }
    for (const entry of module.exports) {
      location = `${relative(root, module.path)}:${entry.line}: ${entry.name}`;
      const fn = exported.find(e => e.name === entry.name) ?? fail("Export not found");
      const signature = checker.getSignaturesOfType(typeOf(fn), SignatureKind.Call)[0] ?? fail("Signature not found");
      const parameters = signature.getParameters().slice(0, entry.values);
      const uploads = entry.kind.type === "call" ? entry.kind.uploads : [];
      let min = 0;
      let canOmit = false;
      const args = tuple(parameters.map((parameter, index) => {
        if (uploads.includes(index)) {
          min = index + 1;
          return { type: "object", properties: { name: { type: "string" }, type: { type: "string" }, size: { type: "integer", minimum: 0 } }, required: ["type", "size"] };
        }
        const type = typeOf(parameter);
        const optional = Boolean(parameter.flags & SymbolFlags.Optional) || omitted(type);
        const value = walk(type, true, annotation(parameter));
        if (!optional) { min = index + 1; return value; }
        canOmit = true;
        return { anyOf: [value, { type: "null" }] };
      }), min);
      const result = checker.getReturnTypeOfSignature(signature);
      const declaration = fn.declarations[0]?.resolve();
      const resultType = declaration && isFunctionDeclaration(declaration) && declaration.type && isTypeReferenceNode(declaration.type) ? declaration.type.typeArguments?.[0] : undefined;
      const value = result?.isTypeReference() && checker.getTypeArguments(result)[0] || fail("Result type not found");
      const undefinedPositions = { name: "u", in: "query", description: "Comma-separated indices of undefined arguments", schema: { type: "string" } };
      const url = rpcPath(module.id, entry.name);
      const optionalParameters = canOmit ? [undefinedPositions] : [];
      const responses: Record<string, unknown> = {};
      if (entry.kind.type === "call") {
        if (omitted(value)) responses[204] = { description: "No result" };
        if (!missing(value)) responses[200] = { description: "Result", content: json(walk(value, true, resultType)) };
        const parameters = [{ name: "X-App-Build", in: "header", required: true, schema: { type: "string" } }, ...optionalParameters];
        paths[url] = { post: uploads.length ? {
          parameters,
          requestBody: body({ type: "object", required: ["call", "args", "uploads"], properties: {
            call: { type: "string", format: "uuid" }, args, uploads: tuple(uploads.map(index => ({ const: index })), uploads.length),
          } }),
          responses: { 200: { description: "Upload state", content: json({ anyOf: [
            { type: "object", required: ["next"], properties: { next: { type: "integer", minimum: 0 } } },
            { type: "object", required: ["done"], properties: { done: { const: true } } },
          ] }) } },
          "x-upload-result": responses,
        } : { parameters, requestBody: body(args), responses } };
      } else {
        const parameters = [{ name: "a", in: "query", required: true, content: json(args) },
          { name: "b", in: "query", required: true, schema: { type: "string" } }, ...optionalParameters];
        if (entry.kind.type === "stream") {
          responses[200] = events(walk(value, false, resultType));
        } else {
          parameters.push({ name: "Range", in: "header", required: false, schema: { type: "string" } });
          const content = media("*/*", { type: "string", format: "binary" });
          responses[200] = { description: "Bytes", content };
          responses[206] = { description: "Byte range", content, headers: { "Content-Range": { schema: { type: "string" } } } };
        }
        paths[url] = { get: { parameters, responses } };
      }
    }
  }
  const voiceFile = program.getSourceFile(fileURLToPath(new URL("./voice.ts", import.meta.url)));
  const voiceModule = voiceFile && checker.getSymbolAtLocation(voiceFile);
  if (voiceModule) {
    const exported = checker.getExportsOfModule(voiceModule);
    const onVoice = exported.find(({ name }) => name === "onVoice");
    const callees: Node[] = [];
    const visit = (node: Node) => {
      if (isCallExpression(node)) {
        const callee = isPropertyAccessExpression(node.expression) ? node.expression.name : node.expression;
        if (isIdentifier(callee)) callees.push(callee);
      }
      node.forEachChild(visit);
    };
    for (const path of sources) program.getSourceFile(path)?.forEachChild(visit);
    const called = new Map(checker.getSymbolAtLocation(callees).flatMap(symbol => symbol ? [[symbol.id, symbol]] : []));
    if ([...called.values()].some(symbol => target(symbol)?.id === onVoice?.id)) {
      location = "ko:app: VoiceUpdate";
      const update = exported.find(({ name }) => name === "VoiceUpdate") ?? fail("Export not found");
      const text: Schema = { type: "string" };
      paths[voicePaths.context] = { get: {
        parameters: [{ name: "location", in: "query", required: true, schema: text }], responses: { 200: events(text) },
      } };
      paths[voicePaths.request] = { post: {
        requestBody: body({ type: "object", properties: { location: text, text }, required: ["location", "text"] }),
        responses: { 200: events(component(update, checker.getDeclaredTypeOfSymbol(update) ?? fail("Type alias not found"), false)) },
      } };
    }
  }
  const model = { paths, components: { schemas: Object.fromEntries([...components].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([name, { schema }]) => [name, schema])) } };
  const serialize = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
  const version = createHash("sha256").update(serialize(model)).digest("hex");
  return serialize({ openapi: "3.1.0", info: { title: name, version }, ...model });
}
