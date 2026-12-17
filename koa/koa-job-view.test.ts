import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { queueFeed } from "./koa-feed.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jobView } from "./koa-job-view.ts";

test("an expired feed ends even while its pump is reading the disk", async t => {
  const dir = await mkdtemp(join(tmpdir(), "koa-job-view-unit-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const log = join(dir, "job.log");
  await writeFile(log, Buffer.alloc(200000, 120));
  let release: () => void = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  const view = jobView({ id: "j", log, logged: () => 200000, tail: () => Buffer.alloc(1000), flushed: () => gate });
  const signal = new AbortController().signal;
  const first = queueFeed(signal), second = queueFeed(signal);
  view.open(first.subscriber, 'j', false);
  const { epoch } = JSON.parse(first.take() ?? '');
  assert.notEqual(epoch, "");
  view.open(second.subscriber, 'j', false, { epoch, after: 0 });
  view.expire('root');
  assert.deepEqual(JSON.parse(second.take() ?? ''), { type: 'view_gone', view: 'j', parent: 'root' });
  assert.equal(second.subscriber.closed, true);
  assert.equal(view.subscribed(), false);
  release();
});
