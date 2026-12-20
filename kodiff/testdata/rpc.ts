import { readFile } from "node:fs/promises";
import type { State } from "../records.ts";

export const { build }: { build: string } = JSON.parse(await readFile(new URL("../../build/kodiff/share/kodiff/build.json", import.meta.url), "utf8"));
export const rpcPath = (name: string) => `/@rpc/kodiff/${name}`;
export const rpcRoute = (name: string) => `**${rpcPath(name)}{,?*}`;
const gets = new Set(["worker", "patch", "filePreview", "events"]);
export const rpcMethod = (name: string) => gets.has(name) ? "GET" : "POST";

export async function readState(response: Promise<{ text(): Promise<string> }>): Promise<State> {
  return JSON.parse(await (await response).text());
}

export function rpc(base: string, name: string, args: unknown[] = [], signal?: AbortSignal): Promise<Response> {
  const url = new URL(rpcPath(name), base);
  if (rpcMethod(name) === "GET") {
    url.search = new URLSearchParams({ a: JSON.stringify(args), b: build }).toString();
    return fetch(url, { signal });
  }
  return fetch(url, { method: "POST", headers: { "content-type": "application/json", "x-app-build": build }, body: JSON.stringify(args), signal });
}
