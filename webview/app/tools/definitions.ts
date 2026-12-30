import { compile, type JsonSchema, type Schema, type Static } from "@earendil-works/pi-schema";
import { formats } from "@earendil-works/pi-schema/formats";
import { decodeJson, encodeJson } from "./invoke-wire.ts";
import type { TableOperations } from "./data-access.ts";
import type { TransactionContext } from "./transactions.ts";

export { obj, str, int, num, bool, arr, opt, lit, nullable, union, oneOf, type Static } from "@earendil-works/pi-schema";
export { id, newId } from "../row-id.ts";

export type Json = null | boolean | number | string | readonly Json[] | JsonObject;
export type JsonObject = { readonly [key: string]: Json };
export type ToolName = `${string}.${string}`;
export type { JsonSchema };

export interface Options {
  readonly signal?: AbortSignal;
}

export interface ToolSummary {
  readonly name: ToolName;
  readonly description: string;
}

export interface Contract extends ToolSummary {
  readonly input: JsonSchema;
  readonly output: JsonSchema;
}

export interface Operations {
  search(query?: string, options?: Options): Promise<readonly ToolSummary[]>;
  describe(name: ToolName, options?: Options): Promise<Contract>;
  call(name: ToolName, args: JsonObject, options?: Options): Promise<Json>;
  client<S extends ServiceDefinition | Tools>(name: NameOf<S>): ClientOf<S>;
}

export interface CallContext extends Operations, TableOperations, TransactionContext {
  readonly caller: { readonly id: string; readonly name: string };
}

type Result<S> = Static<S> extends readonly unknown[] ? Readonly<Static<S>> : Static<S>;

export interface Tool<I extends Schema<JsonObject>, O extends Schema<Json>> {
  readonly description: string;
  readonly input: I;
  readonly output: O;
  readonly run: (args: Static<I>, context: CallContext) => Promise<Result<O>>;
}

declare class RegisteredTool {
  private readonly registeredTool: void;
}

export type Tools = Readonly<Record<string, RegisteredTool & {
  readonly input: Schema<JsonObject>;
  readonly output: Schema<Json>;
}>>;
export type CheckedTools<T extends Tools> = {
  [K in keyof T]: Tool<T[K]["input"], T[K]["output"]>;
};

declare const definition: unique symbol;
export interface ServiceDefinition<N extends string = string, T extends Tools = Tools> {
  readonly [definition]: { readonly name: N; readonly tools: T };
}

type Keys<T> = T extends unknown ? keyof T : never;
type ToolsOf<S> = S extends { readonly [definition]: { readonly tools: infer T extends Tools } } ? T
  : S extends Tools ? S : never;
type NameOf<S> = S extends { readonly [definition]: { readonly name: infer N extends string } } ? N : string;

export type ClientOf<S extends ServiceDefinition | Tools> = {
  readonly [K in keyof ToolsOf<S>]: (
    ...args: Keys<Static<ToolsOf<S>[K]["input"]>> extends never ? [] : [args: Static<ToolsOf<S>[K]["input"]>]
  ) => Promise<Result<ToolsOf<S>[K]["output"]>>;
};

type Handler = {
  readonly description: string;
  readonly input: string;
  readonly output: string;
  checkInput(args: unknown): JsonObject;
  run(args: JsonObject, context: CallContext): Promise<Json>;
  encodeResult(value: unknown): { text: string; decoded: unknown };
};
const handlers = new WeakMap<object, Handler>();

export function toolHandler(value: RegisteredTool): Handler | undefined {
  return handlers.get(value);
}

function freezeJson(value: unknown): JsonSchema {
  if (typeof value === "object" && value !== null) {
    for (const item of Object.values(value)) freezeJson(item);
    Object.freeze(value);
  }
  return value as JsonSchema;
}

function validator(schema: JsonSchema, label: string) {
  const compiled = compile(schema, { formats });
  return (value: unknown) => {
    const parsed = compiled.validate(value);
    if (!parsed.ok) {
      const first = parsed.errors[0];
      throw new Error(`Invalid ${label} at ${first?.path || "/"}: ${first?.message ?? "schema mismatch"}`);
    }
  };
}

export const tool = ((definition: Tool<Schema<JsonObject>, Schema<Json>>) => {
  const { description, input, output, run } = definition;
  if (typeof description !== "string") throw new Error("Expected a tool description.");
  const inputText = encodeJson(input);
  const outputText = encodeJson(output);
  const inputSchema = freezeJson(decodeJson(inputText));
  const outputSchema = freezeJson(decodeJson(outputText));
  const checkInput = validator(inputSchema, "tool arguments");
  const checkOutput = validator(outputSchema, "tool result");
  const handler: Handler = {
    description, input: inputText, output: outputText, run,
    checkInput(args) {
      if (typeof args !== "object" || args === null || Array.isArray(args)) {
        throw new Error("Invalid tool arguments: expected an object.");
      }
      checkInput(args);
      return args as JsonObject;
    },
    encodeResult(value) {
      const text = encodeJson(value);
      const decoded = decodeJson(text);
      checkOutput(decoded);
      return { text, decoded };
    },
  };
  const checked = Object.freeze({
    description, input: inputSchema, output: outputSchema,
    async run(args: JsonObject, context: CallContext) {
      return handler.encodeResult(await run(handler.checkInput(args), context)).decoded;
    },
  });
  handlers.set(checked, handler);
  return checked;
}) as <I extends Schema<JsonObject>, O extends Schema<Json>>(definition: Tool<I, O>) => Tool<I, O> & RegisteredTool;
