import { availableParallelism } from "node:os";
import { run } from "node:test";
import { spec } from "node:test/reporters";
import startReporter from "./start-reporter.mjs";

const tests = run({ files: process.argv.slice(2), concurrency: Number(process.env.KOA_TEST_CONCURRENCY ?? Math.min(12, availableParallelism())), timeout: 60000 });
tests.on("test:fail", () => { process.exitCode = 1; });
tests.pipe(new spec()).pipe(process.stdout, { end: false });
tests.compose(startReporter).pipe(process.stdout, { end: false });
