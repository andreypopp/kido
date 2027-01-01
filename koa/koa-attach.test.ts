import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, appendFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ATTACHMENTS, attachments, isAttachmentPath } from './koa-attach.ts';
import { fileBlob, openFile, snapshotFile } from './koa-file.ts';
import { ATTACHMENT_LIMITS } from './koa-records.ts';

test('a file blob rejects reads after its file changes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'koa-file-blob-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'file.txt'); await writeFile(path, 'original');
  const file = await fileBlob(path, 'clicked.txt');
  assert.equal(file.name, 'clicked.txt');
  assert.equal(await file.text(), 'original');
  await appendFile(path, 'growth');
  await assert.rejects(file.arrayBuffer(), { name: 'NotReadableError' });
});

test('a live log preview keeps its checked size while the job appends', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'koa-log-snapshot-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'job.log'); await writeFile(path, 'original');
  const source = await openFile(path);
  await appendFile(path, 'growth');
  assert.equal(await (await snapshotFile(source, 'job.log')).text(), 'original');
});

test('aborting a pending upload releases its reserved bytes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'koa-upload-cleanup-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const store = attachments(() => dir), stop = new AbortController();
  const pending = { size: ATTACHMENT_LIMITS.fileBytes, type: '', stream: () => new ReadableStream<Uint8Array>() };
  const running = Array.from({ length: 4 }, () => store.add(pending, stop.signal));
  const settled = Promise.allSettled(running);
  try {
    await assert.rejects(store.add(new File(['x'], 'extra'), new AbortController().signal), /pending/);
    assert.equal((await readdir(dir)).length, 4);
  } finally { stop.abort(); await settled; }
  assert.deepEqual(await readdir(dir), []);
  const file = await store.add(new File(['x'], 'extra'), new AbortController().signal);
  assert.equal(await (await store.file(file.id)).text(), 'x');
});

test('completed uploads count toward the attachment limit until detached', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'koa-upload-count-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const store = attachments(() => join(dir, ATTACHMENTS)), signal = new AbortController().signal, input = new File([], 'empty');
  const files = await Promise.all(Array.from({ length: ATTACHMENT_LIMITS.files }, () => store.add(input, signal)));
  await assert.rejects(store.add(input, signal), /too many/);
  const [first] = files; assert.ok(first && isAttachmentPath(first.path)); store.remove(first.id);
  await store.add(input, signal);
  await assert.rejects(store.add(input, signal), /too many/);
});

test('a reset and a close keep the files of queued prompts, and a new store restores one for the composer', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'koa-upload-restore-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const signal = new AbortController().signal, first = attachments(() => dir);
  const [sent, unsent] = await Promise.all(['sent', 'unsent'].map(name => first.add(new File([name], name), signal)));
  first.consume([sent.id], 'queued');
  first.reset();
  first.close();
  assert.deepEqual(await readdir(dir), [sent.id]);
  const next = attachments(() => dir);
  next.restore([sent, unsent]);
  assert.deepEqual((await next.prepare([sent.id])).paths, [sent.path]);
  await assert.rejects(next.prepare([unsent.id]), /not ready/);
});

test('a close keeps the files of drafts, and a draft of another session takes its file along', async t => {
  const root = await mkdtemp(join(tmpdir(), 'koa-upload-draft-')); t.after(() => rm(root, { recursive: true, force: true }));
  let dir = join(root, 'one');
  const signal = new AbortController().signal, store = attachments(() => dir);
  const [named, dropped, moved] = await Promise.all(['named', 'dropped', 'moved'].map(name => store.add(new File([name], name), signal)));
  store.drafted([named, dropped]); store.undrafted([dropped]);
  dir = join(root, 'two');
  const [taken] = store.take([moved.id]);
  assert.equal(taken.path, join(dir, moved.id, 'moved'));
  const preparing = store.prepare([moved.id]);
  store.drafted([taken]);
  assert.deepEqual((await preparing).paths, [taken.path], 'a save while the prompt is on its way');
  store.close();
  assert.deepEqual([await readdir(join(root, 'one')), await readdir(dir)], [[named.id], [moved.id]]);
});

test('the files of a delivered prompt are kept by a close, count against no limit and go all together', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'koa-upload-delivered-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const signal = new AbortController().signal, store = attachments(() => dir);
  for (let count = 0; count < ATTACHMENT_LIMITS.files; count++) await store.add(new File([], 'empty'), signal);
  const data = Buffer.from('\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x01\0\0\0\x01', 'latin1').toString('base64');
  await assert.rejects(store.deliver([{ data }, { name: 'notes.txt', data: 'dGV4dA==' }]), /notes.txt: koa does not support this form of image/);
  assert.equal((await readdir(dir)).length, ATTACHMENT_LIMITS.files);
  const delivered = await store.deliver([{ data }]);
  store.reset();
  store.close();
  const prepared = await store.prepare(delivered.ids);
  assert.deepEqual([prepared.files.map(file => file.name), prepared.images.length], [['image.png'], 1]);
  assert.equal((await readdir(dir)).length, 1);
  store.reset();
  delivered.discard();
  assert.deepEqual(await readdir(dir), []);
});
