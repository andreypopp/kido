import type { Upload } from "./types.ts";

type IsAny<T> = 0 extends 1 & T ? true : false;
type Exact<A, B> = IsAny<A> extends true ? false : [A] extends [B] ? [B] extends [A] ? true : false : false;

type Property<Path extends string, K extends string | number> = {} extends Record<K, unknown> ? `${Path}[*]` : `${Path}.${K}`;

type Json<T, Path extends string> = IsAny<T> extends true ? `${Path}: not JSON (any)`
  : unknown extends T ? `${Path}: not JSON (unknown)`
  : T extends string | number | boolean | null ? never
  : T extends Function ? `${Path}: not JSON (function)`
  : T extends readonly unknown[] ? number extends T["length"] ? Json<T[number], `${Path}[]`>
    : { [K in Index<T>]-?: Json<T[K], `${Path}[${K}]`> }[Index<T>]
  : T extends object ? true extends { [K in keyof T]-?: IsAny<T[K]> extends true ? false : Extract<T[K], Function> extends never ? false : true }[keyof T]
    ? `${Path}: not JSON (an object with methods)`
    : { [K in keyof T]-?: K extends string | number ? Json<Exclude<T[K], undefined>, Property<Path, K>> : `${Path}: not JSON (symbol key)` }[keyof T]
  : T extends bigint ? `${Path}: not JSON (bigint)`
  : T extends symbol ? `${Path}: not JSON (symbol)`
  : `${Path}: not JSON`;

type Index<P extends readonly unknown[]> = Extract<keyof P, `${number}`>;
type ParametersCheck<P extends unknown[], V extends number, Uploads extends number[], Name extends string> = {
  [K in Index<P>]: K extends `${V}` ? Exact<Exclude<P[K], undefined>, AbortSignal> extends true ? never : `${Name} parameter ${K}: expected AbortSignal`
    : K extends `${Uploads[number]}` ? Exact<P[K], Upload> extends true ? never : `${Name} parameter ${K}: expected Upload`
    : Json<Exclude<P[K], undefined>, `${Name} parameter ${K}`>;
}[Index<P>];

type ByteResult<T> = Exact<T, Blob> extends true ? true : Exact<T, File>;

export type Call<F, V extends number, Uploads extends number[], Name extends string> = F extends (...args: infer P) => Promise<infer T>
  ? ByteResult<T> extends true ? Bytes<F, V, Name> : ParametersCheck<P, V, Uploads, Name> | Json<Exclude<T, void>, `${Name} result`>
  : `${Name} result: expected Promise`;

export type Bytes<F, V extends number, Name extends string> = F extends (...args: infer P) => Promise<infer T>
  ? ParametersCheck<P, V, [], Name> | (ByteResult<T> extends true ? never : `${Name} result: expected Blob or File`)
  : `${Name} result: expected Promise`;

export type Stream<F, V extends number, Name extends string> = F extends (...args: infer P) => AsyncGenerator<infer T>
  ? ParametersCheck<P, V, [], Name> | Json<T, `${Name} yield`>
  : `${Name} result: expected AsyncGenerator`;
