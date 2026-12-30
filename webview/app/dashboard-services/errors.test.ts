import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { isErrorLine, isStack } from "../dashboard-host.ts";
import { errorBytes, errorText, stackBytes, stackLines } from "./errors.ts";

const cases = JSON.parse(readFileSync(new URL("./report-cases.json", import.meta.url), "utf8")) as
  { accept: string[]; reject: string[] };
const source = { root: "/project", secrets: [] };

test("the shared cases of the report text", () => {
  for (const text of cases.accept) assert.deepEqual([isErrorLine(text), isStack(text)], [true, true], text);
  for (const text of cases.reject) {
    assert.deepEqual([isErrorLine(text), isStack(text)], [false, false], JSON.stringify(text));
    const made = errorText({ message: text, stack: text }, source);
    assert.equal(made.error, "a b");
    assert.equal(made.stack, "a b");
  }
});

test("the text of an error is well formed and cut on a character boundary", () => {
  const long = "界".repeat(2000);
  const made = errorText({ message: `\ud800${long}`, stack: Array(30).fill(long).join("\n") }, source, "start(): ");
  assert.ok(isErrorLine(made.error) && isStack(made.stack));
  assert.ok(made.error.startsWith("start(): �界"));
  assert.ok(Buffer.byteLength(made.error) > errorBytes - 3);
  assert.ok(Buffer.byteLength(made.stack!) > stackBytes - 3);
  const lines = errorText({ stack: Array.from({ length: 30 }, (_, i) => i).join("\n") }, source).stack!.split("\n");
  assert.equal(lines.length, stackLines);
  assert.deepEqual(errorText("thrown string", source), { error: "thrown string" });
  assert.deepEqual(errorText({ get message(): never { throw 1; }, get stack(): never { throw 1; } }, source),
    { error: "Service failed." });
  const secret = "f".repeat(64);
  assert.equal(errorText(`${"x".repeat(errorBytes - 20)}${secret}`, { ...source, secrets: [secret] }).error.includes("ff"), false);
});
