import type { Upload } from "./types.ts";

type IsAny<T> = 0 extends 1 & T ? true : false;
type Exact<A, B> = IsAny<A> extends true ? false : [A] extends [B] ? [B] extends [A] ? true : false : false;
type Optional<T, K extends keyof T> = {} extends Pick<T, K> ? true : false;

type Json<T, Path extends string> = IsAny<T> extends true ? `${Path}: not JSON (any)`
  : unknown extends T ? `${Path}: not JSON (unknown)`
  : T extends string | number | boolean | null ? never
  : T extends Function ? `${Path}: not JSON (function)`
  : T extends readonly unknown[] ? number extends T["length"] ? Json<T[number], `${Path}[]`>
    : { [K in Index<T>]-?: Json<T[K], `${Path}[${K}]`> }[Index<T>]
  : T extends object ? { [K in keyof T]-?: K extends string | number ? Json<Exclude<T[K], undefined>, `${Path}.${K}`> : `${Path}: not JSON (symbol key)` }[keyof T]
  : `${Path}: not JSON`;

type Index<P extends readonly unknown[]> = Extract<keyof P, `${number}`>;
type Last<P extends unknown[]> = Required<P> extends [...infer _, infer T] ? T : never;
type Values<P extends unknown[]> = Exact<Last<P>, AbortSignal> extends true
  ? Required<P> extends [...infer A, unknown] ? Pick<P, Extract<Index<P>, Index<A>>> : never
  : Pick<P, Index<P>>;
type ParametersCheck<P extends unknown[], Uploads extends number[], Name extends string, A = Values<P>> = {
  [K in keyof A]-?: K extends `${number}` ? Optional<A, K> extends true ? `${Name} parameter ${K}: optional` :
    K extends `${Uploads[number]}` ? Exact<A[K], Upload> extends true ? never : `${Name} parameter ${K}: expected Upload`
    : Json<A[K], `${Name} parameter ${K}`> : never;
}[keyof A] | (number extends P["length"] ? `${Name} rest parameter: not supported` : never);

type ByteResult<T> = Exact<T, Blob> extends true ? true : Exact<T, File>;

export type Call<F, Uploads extends number[], Name extends string> = F extends (...args: infer P) => Promise<infer T>
  ? ByteResult<T> extends true ? Bytes<F, Name> : ParametersCheck<P, Uploads, Name> | Json<Exclude<T, void>, `${Name} result`>
  : `${Name} result: expected Promise`;

export type Bytes<F, Name extends string> = F extends (...args: infer P) => Promise<infer T>
  ? ParametersCheck<P, [], Name> | (ByteResult<T> extends true ? never : `${Name} result: expected Blob or File`)
  : `${Name} result: expected Promise`;

export type Stream<F, Name extends string> = F extends (...args: infer P) => AsyncGenerator<infer T>
  ? ParametersCheck<P, [], Name> | Json<T, `${Name} yield`>
  : `${Name} result: expected AsyncGenerator`;
