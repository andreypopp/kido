import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { withProject, type ServerModule } from "./build.ts";
import { schemaDocument } from "./schema.ts";

test("schema describes RPC tuples, stream yields and the JSON type graph", async t => {
  const root = await mkdtemp(join(tmpdir(), "koapp-schema-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, "tsconfig.json"), path = join(root, "schema.ts");
  const source = `
interface Child { name: string }
type Base = { id: number };
type Choice = (Base & { path?: string }) & ({ type: "a" | "b"; text: string } | { type: "c"; count: number });
type Untagged = { x: number } | { y: number };
type Ready = "ready";
type Id = string & { readonly brand: unique symbol };
type Parent = { child: Child; literal: Ready; count: 42; yes: true; id: Id; optional?: string; omitted: string | undefined;
  tagged: Choice; untagged: Untagged; lookup: Record<string, Child>; tuple: readonly [number, boolean];
  mapped: Omit<Child & { internal: number }, "internal">; selected: Extract<Untagged, { x: number }> };
export type { Fault as Refusal } from "./fault.ts";
export type Detached = "detached";
export async function* events(input: Parent, signal?: AbortSignal): AsyncGenerator<Parent> { yield input; }
export async function call(first: number, second?: string, signal?: AbortSignal): Promise<void> {}
export async function file(): Promise<Blob> { return new Blob(); }
`;
  const modules: ServerModule[] = [{ id: "sub dir/rpc", path, exports: [
    { name: "events", line: 11, kind: { type: "stream" }, values: 1 },
    { name: "call", line: 12, kind: { type: "call", uploads: [] }, values: 2 },
    { name: "file", line: 13, kind: { type: "bytes" }, values: 0 },
  ] }];
  await Promise.all([
    writeFile(config, JSON.stringify({ compilerOptions: { strict: true }, files: ["schema.ts"] })),
    writeFile(path, source),
    writeFile(join(root, "fault.ts"), 'export type Fault = { kind: "gone"; view: string } | { kind: "stale" };'),
  ]);
  const generate = () => withProject(root, config, project => schemaDocument(project, root, modules, [], "fixture"));
  const bytes = await generate();
  const schema = JSON.parse(bytes);
  assert.match(schema.info.version, /^[0-9a-f]{64}$/);
  assert.equal(await generate(), bytes);
  await writeFile(path, source.replace("count: 42", "count: 43"));
  assert.notEqual(JSON.parse(await generate()).info.version, schema.info.version);
  const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
  const { schemas } = schema.components;
  assert.deepEqual(schemas.Detached, { const: "detached" });
  assert.equal(schemas.Refusal, undefined);
  assert.deepEqual(schemas.Fault, { oneOf: [
    { type: "object", properties: { kind: { const: "gone" }, view: { type: "string" } }, required: ["kind", "view"] },
    { type: "object", properties: { kind: { const: "stale" } }, required: ["kind"] },
  ] });
  assert.deepEqual(schemas.Ready, { const: "ready" });
  assert.deepEqual(schemas.Id, { type: "string" });
  assert.deepEqual(schemas.Parent, { type: "object", required: ["child", "literal", "count", "yes", "id", "tagged", "untagged", "lookup", "tuple", "mapped", "selected"], properties: {
    child: ref("Child"), literal: ref("Ready"), count: { const: 42 }, yes: { const: true }, id: ref("Id"), optional: { type: "string" }, omitted: { type: "string" },
    tagged: ref("Choice"), untagged: ref("Untagged"), lookup: { type: "object", additionalProperties: ref("Child") },
    tuple: { type: "array", prefixItems: [{ type: "number" }, { type: "boolean" }], minItems: 2, items: false },
    mapped: { type: "object", required: ["name"], properties: { name: { type: "string" } } },
    selected: { type: "object", required: ["x"], properties: { x: { type: "number" } } },
  } });
  assert.deepEqual(schemas.Choice, { oneOf: [
    { type: "object", required: ["id", "type", "text"], properties: {
      id: { type: "number" }, path: { type: "string" }, type: { enum: ["a", "b"] }, text: { type: "string" },
    } },
    { type: "object", required: ["id", "type", "count"], properties: {
      id: { type: "number" }, path: { type: "string" }, type: { const: "c" }, count: { type: "number" },
    } },
  ] });
  assert.deepEqual(schemas.Untagged, { anyOf: [
    { type: "object", required: ["x"], properties: { x: { type: "number" } } },
    { type: "object", required: ["y"], properties: { y: { type: "number" } } },
  ] });
  assert.deepEqual(schema.paths["/@rpc/sub%20dir/rpc/events"], { get: {
    parameters: [{ name: "a", in: "query", required: true, content: { "application/json": { schema: {
      type: "array", prefixItems: [ref("Parent")], minItems: 1, items: false,
    } } } }, { name: "b", in: "query", required: true, schema: { type: "string" } }],
    responses: { 200: { description: "Each data event", content: { "text/event-stream": { schema: ref("Parent") } } } },
  } });
  assert.deepEqual(schema.paths["/@rpc/sub%20dir/rpc/call"], { post: {
    parameters: [{ name: "X-App-Build", in: "header", required: true, schema: { type: "string" } },
      { name: "u", in: "query", description: "Comma-separated indices of undefined arguments", schema: { type: "string" } }],
    requestBody: { required: true, content: { "application/json": { schema: {
      type: "array", prefixItems: [{ type: "number" }, { anyOf: [{ type: "string" }, { type: "null" }] }], minItems: 1, items: false,
    } } } }, responses: { 204: { description: "No result" } },
  } });
  const file = schema.paths["/@rpc/sub%20dir/rpc/file"].get;
  assert.deepEqual(file.parameters.at(-1), { name: "Range", in: "header", required: false, schema: { type: "string" } });
  const binary = { "*/*": { schema: { type: "string", format: "binary" } } };
  assert.deepEqual(file.responses, { 200: { description: "Bytes", content: binary }, 206: { description: "Byte range", content: binary, headers: { "Content-Range": { schema: { type: "string" } } } } });
});

test("schema describes the voice paths only for an app that registers", async t => {
  const root = await mkdtemp(join(tmpdir(), "koapp-schema-voice-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, "tsconfig.json"), path = join(root, "main.ts");
  await writeFile(config, JSON.stringify({ compilerOptions: { strict: true, module: "ESNext", moduleResolution: "bundler", allowImportingTsExtensions: true,
    noEmit: true, paths: { "ko:app": [join(import.meta.dirname, "app.ts")] } }, files: ["main.ts"] }));
  async function generate(source: string) {
    await writeFile(path, source);
    const { paths, components } = JSON.parse(await withProject(root, config, project => schemaDocument(project, root, [], [path], "fixture")));
    return { paths, schemas: components.schemas };
  }
  assert.deepEqual(await generate('import { onVoice as other } from "ko:app"; function onVoice(value: unknown) {} onVoice(other);'), { paths: {}, schemas: {} });
  const string = { type: "string" };
  const spoken = (type: string) => ({ type: "object", required: ["type", "text"], properties: { type: { const: type }, text: string, id: string } });
  assert.deepEqual(await generate('import { onVoice as register, type Voice } from "ko:app"; declare const voice: Voice; register(voice);'), {
    paths: {
      "/@rpc/@voice/context": { get: {
        parameters: [{ name: "location", in: "query", required: true, schema: string }],
        responses: { 200: { description: "Each data event", content: { "text/event-stream": { schema: string } } } },
      } },
      "/@rpc/@voice/request": { post: {
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["location", "text"], properties: { location: string, text: string } } } } },
        responses: { 200: { description: "Each data event", content: { "text/event-stream": { schema: { $ref: "#/components/schemas/VoiceUpdate" } } } } },
      } },
    },
    schemas: { VoiceUpdate: { oneOf: [spoken("say"), spoken("note"),
      { type: "object", required: ["type", "location"], properties: { type: { const: "location" }, location: string } }] } },
  });
});
