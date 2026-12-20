import { spawn } from "node:child_process";
import { mkdtemp, writeFile, rm, readFile } from "node:fs/promises";
import { once } from "node:events";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fakeKo } from "../testdata/ko.ts";
import { repository, patchContents } from "../testdata/repository.ts";
import { webkit, type Page, type Route } from "playwright";
import assert from "node:assert/strict";
import { build, readState, rpc, rpcMethod, rpcRoute } from "../testdata/rpc.ts";
import { deadline } from "../../koa/visual/deadline.ts";
import { parsePatchFiles } from "@pierre/diffs";
import type { Input } from "../records.ts";
import { initial, type Review } from "../review.ts";

export const mockup = await readFile(new URL("../testdata/mockup.patch", import.meta.url), "utf8");
export const source = { type: "git" as const, label: "HEAD~3..", directory: "/home/user/Workspace/kido", home: "/home/user", entries: JSON.parse(await readFile(new URL("../testdata/mockup-entries.json", import.meta.url), "utf8")), untrackedLeftOut: 0 };
export async function harness(fixture: Parameters<typeof repository>[2] = "standard") {
  const scratch = await mkdtemp("/tmp/kodiff-layout-");
  for (const name of ["open", "xdg-open"]) await writeFile(join(scratch, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await fakeKo(scratch);
  const env = { KO_PANE: "pane_9", PATH: `${scratch}:${process.env.PATH}`, HOME: scratch, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  const directory = join(scratch, "repo");
  await repository(directory, env, fixture);
  const program = fileURLToPath(new URL("../../build/kodiff/bin/kodiff", import.meta.url));
  const child = spawn(program, ["--ko-browser", "HEAD"], { cwd: directory, env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "", errors = "";
  child.stderr.on("data", bytes => { errors += bytes; });
  const url = await deadline("program URL", 10, new Promise<string>((resolve, reject) => {
    child.stdout.on("data", bytes => { output += bytes; const found = output.match(/http:\/\/127\.0\.0\.1:\d+\//); if (found) resolve(found[0]); });
    child.once("exit", code => reject(Error(`program exit ${code}: ${errors}`))); child.once("error", reject);
  }));
  const browser = await webkit.launch();
  return { browser, url, scratch, state: () => readState(rpc(url, "state")), call: (name: string, args?: unknown[]) => rpc(url, name, args), async close() {
    await browser.close();
    if (child.exitCode === null && child.signalCode === null) { const exited = once(child, "exit"); child.kill("SIGTERM"); await deadline("program exit", 5, exited); }
    await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } };
}
export function routeRpc<A extends unknown[]>(page: Page, name: string, answer: (route: Route, args: A) => void | Promise<void>) {
  return page.route(rpcRoute(name), route => {
    const request = route.request(), method = rpcMethod(name), query = new URL(request.url()).searchParams;
    assert.equal(request.method(), method, `RPC method for ${name}`);
    assert.equal(method === "POST" ? request.headers()["x-app-build"] : query.get("b"), build, `RPC build for ${name}`);
    const args: A = method === "POST" ? request.postDataJSON() : JSON.parse(query.get("a") ?? "null");
    assert.equal(Array.isArray(args), true, `RPC arguments for ${name}`);
    return answer(route, args);
  });
}
export async function routeInput(page: Page, input: Input, patch = mockup, review: Review = initial) {
  let revision = 0;
  await routeRpc(page, "state", async route => {
    const { editor } = await readState(route.fetch());
    return route.fulfill({ json: { input, review, revision, editor } });
  });
  await routeRpc(page, "review", (route, [at, next]: [number, Review]) => {
    if (at !== revision) return route.fulfill({ json: { type: "stale", revision, review } });
    review = next; revision += 1;
    return route.fulfill({ json: { type: "saved", revision } });
  });
  await routeRpc(page, "patch", route => route.fulfill({ contentType: "text/plain", body: patch }));
  const files = parsePatchFiles(patch, { throwOnError: false }).flatMap(patch => patch.files);
  await routeRpc(page, "file", (route, [entry]) => {
    const file = files[Number(entry)];
    return route.fulfill({ json: file ? patchContents(file, false) : null });
  });
}
export async function boxes(page: Page, selectors: string[], root = "document"): Promise<{ x: number; y: number; width: number; height: number }[]> {
  const result = await page.waitForFunction<{ x: number; y: number; width: number; height: number }[]>(`(() => {
    const find = (root, selector) => {
      if (!root) return null;
      const match = root.querySelector(selector);
      if (match) return match;
      for (const element of root.querySelectorAll('*')) {
        if (element.shadowRoot) {
          const match = find(element.shadowRoot, selector);
          if (match) return match;
        }
      }
      return null;
    };
    const root = ${root};
    const boxes = ${JSON.stringify(selectors)}.map(selector => {
      const rect = find(root, selector)?.getBoundingClientRect();
      return rect && rect.width > 0 && rect.height > 0 ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null;
    });
    return boxes.every(Boolean) ? boxes : false;
  })()`, undefined, { timeout: 5000 });
  try { return await result.jsonValue(); }
  finally { await result.dispose(); }
}
export async function ready(page: Page) {
  page.setDefaultTimeout(5000);
  await page.waitForFunction("document.documentElement.dataset.ready === 'true'");
}
