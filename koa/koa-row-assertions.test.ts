import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { sse } from './koa-agent-fixture.ts';
import type { RowRecord, WireRow } from './koa-records.ts';
import { applyRows, createRowModel } from './row-client.ts';
import { runSteps } from './testdata/row-assertions.ts';

test('run details retry with the next row revision', async t => {
  const input = new PassThrough();
  t.after(() => input.destroy());
  const feed = sse(input), model = createRowModel();
  const scope = { type: 'agent' } as const;
  const run = (revision: number): WireRow => ({ kind: 'run', key: 'r1', seq: 1,
    summary: { failed: false, aborted: false }, sends: [], parts: [{ type: 'ref', ref: { seq: 1, revision } }] });
  const publish = (record: RowRecord) => {
    applyRows(model, record);
    input.write(`data: ${JSON.stringify(record)}\n\n`);
  };
  publish({ type: 'reset', epoch: 'test', version: 1, through: 1, lists: [{ scope, from: 0, more: false, rows: [run(1)] }], threads: [], work: [] });
  const requests: object[] = [];
  const app = {
    readRows: () => model, records: () => feed.state.records, until: feed.until,
    async call(name: string, body: object = {}) {
      assert.equal(name, 'runs');
      requests.push(body);
      if (requests.length === 1) {
        setImmediate(() => publish({ type: 'rows', version: 2, through: 1, changes: [{ scope, from: 1, rows: [run(2)] }], scopes: [] }));
        return Response.json({ message: 'The transcript changed', data: { kind: 'stale' } }, { status: 409 });
      }
      assert.equal(requests.length, 2);
      return Response.json({ type: 'details', epoch: 'test', groups: [] });
    },
  };
  assert.deepEqual(await runSteps(app), []);
  assert.deepEqual(requests, [1, 2].map(revision => ({ type: 'details', topic: 'all', epoch: 'test', refs: [{ seq: 1, revision }] })));
});
