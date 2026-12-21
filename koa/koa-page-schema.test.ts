import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { share } from "./koa-build-fixture.ts";
import schema from "./openapi.json" with { type: "json" };

test("the built koa page declares the OpenAPI schema version", async () => {
  const html = await readFile(join(share, "index.html"), "utf8");
  assert.equal(/const __APP_SCHEMA__ = "([a-f0-9]{64})";/.exec(html)?.[1], schema.info.version);
});
