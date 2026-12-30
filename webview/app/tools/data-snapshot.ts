import { types } from "node:util";
import type { Definition } from "./data-wire.ts";

function plain(prototype: object | null): boolean {
  if (prototype === null || prototype === Object.prototype) return true;
  if (types.isProxy(prototype) || Object.getPrototypeOf(prototype) !== null) return false;
  const constructor = Object.getOwnPropertyDescriptor(prototype, "constructor")?.value;
  return typeof constructor === "function" && !types.isProxy(constructor)
    && Object.getOwnPropertyDescriptor(constructor, "prototype")?.value === prototype
    && Function.prototype.toString.call(constructor) === Function.prototype.toString.call(Object);
}

export function snapshotSchema(schema: Definition["schema"]): Definition["schema"] {
  let budget = 32 * 1024;
  function charge(bytes: number) {
    budget -= bytes;
    if (budget < 0) throw new Error("Data operation exceeds byte limit.");
  }
  function copy(value: unknown, depth: number): unknown {
    charge(1);
    if (typeof value === "string") {
      charge(Buffer.byteLength(value));
      return value;
    }
    if (typeof value === "number" || typeof value === "boolean") return value;
    if (depth === 0 || !value || typeof value !== "object" || types.isProxy(value)) throw new Error("Invalid data operation.");
    const array = Array.isArray(value);
    const keys = Object.keys(value);
    if (array ? keys.length !== value.length || keys.length > 256
      : !plain(Object.getPrototypeOf(value)) || keys.length > 128) {
      throw new Error("Invalid data operation.");
    }
    const result = array ? [] : Object.create(null);
    for (const [i, key] of keys.entries()) {
      if ((array && key !== String(i)) || key.length > 63) throw new Error("Invalid data operation.");
      const field = Object.getOwnPropertyDescriptor(value, key);
      if (!field?.enumerable || !Object.hasOwn(field, "value")) throw new Error("Invalid data operation.");
      charge(Buffer.byteLength(key));
      result[key] = copy(field.value, depth - 1);
    }
    return result;
  }
  return copy(schema, 8) as Definition["schema"];
}
