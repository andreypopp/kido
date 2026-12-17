"use server";

type Result = string[];
type Entry = number;
export type { Result };
export { type Entry };

export async function call(): Promise<Result> {
  return [];
}

export async function* stream(): AsyncGenerator<Entry> {
  yield 1;
}
