import { on } from "node:events";
import { rmSync } from "node:fs";
import { availableParallelism } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker, parentPort } from "node:worker_threads";
import { webkit } from "playwright";
import { fixtures } from "./cases.ts";
import { Context, require } from "./context.ts";
import { References } from "./pixels.ts";
import { run } from "./driver.ts";
import { deadline } from "./deadline.ts";

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const output = resolve(root, "build/koa-visual/output");
type Task = { name: string; selection: Set<string> | undefined };
type Result = { lines: string[]; pass: number; diff: number; missing: number; errors: number };

function message(error: unknown): string {
  if (error instanceof AggregateError) return `${error.message}: ${error.errors.map(message).join("; ")}`;
  return error instanceof Error ? error.stack || error.message || error.name : String(error);
}

if (parentPort) {
  const port = parentPort;
  const tasks: AsyncIterable<(Task | null)[]> = on(port, "message");
  const browser = await webkit.launch({ headless: true, timeout: 15000 });
  try {
    for await (const [task] of tasks) {
      if (!task) break;
      const started = performance.now(), lines = [`FIXTURE ${task.name}`];
      const pixels = new References(resolve(root, "koa/visual/__Snapshots__"), output, process.env.RECORD === "1", lines);
      const context = new Context(root, task.name, task.selection, pixels, lines);
      let errors = 0;
      try {
        await run(context, browser);
        if (context.selection) for (const capture of context.selection) require(context.captured.has(capture), `Unknown capture selection: ${capture}`);
      } catch (error) {
        errors++; lines.push(`FAIL ${task.name}: ${message(error)}`);
      } finally {
        try { await context.finish(); }
        catch (error) { errors++; lines.push(`FAIL ${task.name} cleanup: ${message(error)}`); }
      }
      lines.push(`TIME ${task.name} ${((performance.now() - started) / 1000).toFixed(3)}s`);
      port.postMessage({ lines, pass: pixels.equal, diff: pixels.different, missing: pixels.missing, errors } satisfies Result);
    }
  } finally {
    port.close();
    await deadline("browser shutdown", 5, browser.close());
  }
} else {
  const selected = new Map<string, Set<string> | undefined>();
  for (const item of (process.env.ONLY ?? "").split(/\s+/).filter(Boolean)) {
    const slash = item.indexOf("/"), fixture = slash < 0 ? item : item.slice(0, slash), capture = slash < 0 ? undefined : item.slice(slash + 1);
    require(fixtures.some(value => value.name === fixture), `Unknown fixture: ${fixture}`);
    if (capture === undefined) selected.set(fixture, undefined);
    else {
      require(capture.length > 0, "Capture name is empty");
      if (selected.has(fixture) && selected.get(fixture) === undefined) continue;
      const names = selected.get(fixture) ?? new Set<string>();
      names.add(capture); selected.set(fixture, names);
    }
  }
  rmSync(output, { recursive: true, force: true });
  const priority = new Map(["Catalogue", "AllTopics", "TopicsWidget", "WorkLine"].map((name, index) => [name, index]));
  const tasks: Task[] = fixtures.filter(fixture => !selected.size || selected.has(fixture.name))
    .toSorted((a, b) => (priority.get(a.name) ?? priority.size) - (priority.get(b.name) ?? priority.size)
      || Object.keys(b.captures).length - Object.keys(a.captures).length)
    .map(({ name }) => ({ name, selection: selected.get(name) }));
  const requested = Number(process.env.KOA_VISUAL_WORKERS ?? Math.min(8, availableParallelism()));
  require(Number.isSafeInteger(requested) && requested > 0, "KOA_VISUAL_WORKERS must be a positive integer");
  const count = Math.min(requested, tasks.length);
  console.log(`VISUAL workers=${count}`);
  let pass = 0, diff = 0, missing = 0, errors = 0;
  const workers = await Promise.allSettled(Array.from({ length: count }, () => new Promise<void>((done, reject) => {
    const worker = new Worker(new URL(import.meta.url));
    const next = () => worker.postMessage(tasks.shift() ?? null);
    worker.on("message", (result: Result) => {
      console.log(result.lines.join("\n"));
      pass += result.pass; diff += result.diff; missing += result.missing; errors += result.errors;
      next();
    });
    worker.once("error", reject);
    worker.once("exit", code => code === 0 ? done() : reject(Error(`Visual worker exited with status ${code}`)));
    next();
  })));
  for (const worker of workers) if (worker.status === "rejected") {
    errors++; console.log(`FAIL visual worker: ${message(worker.reason)}`);
  }
  console.log(`VISUAL pass=${pass} diff=${diff} missing=${missing} errors=${errors}`);
  if (diff || missing || errors) process.exitCode = 1;
}
