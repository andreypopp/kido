import { test } from "node:test";
import assert from "node:assert/strict";
import { hostFacts } from './koa-agents.ts';
import { openPathEditor, pathEditorCommand, resolvePath } from './koa-editor.ts';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { makeFixture, withEnv } from './koa-agent-fixture.ts';
import { floatRect } from "./koa-float.ts";
import { parsePanes, placesOf, runningRows } from './agents.ts';
import type { components } from "../webview/ko-api.d.ts";
import { koaDirs } from './koa-sdk.ts';

const keepFailedPath = 's=$?; if [ "$s" -ne 0 ] && [ "$s" -le 128 ]; then printf \'{"close":"keep"}\' | "$k" api -X PATCH --input - "/panes/$KO_PANE" >/dev/null; fi; exit "$s"';

test('a routed path uses the runtime editor, home and cwd and opens a runtime pane', async t => {
  const f = makeFixture(), { dir } = f;
  t.after(() => f.restore());
  await writeFile(join(dir, 'review.ts'), 'runtime');
  const context = { type: 'runtime', name: 'dev', cwd: dir } as const;
  const open = (text: string) => withEnv({ KO_RUNTIME: '', VISUAL: '', EDITOR: 'myeditor --flag' }, () => openPathEditor(text, context, koaDirs({}, dir), 'pane_1', hostFacts(process.env, process.cwd()), () => true, () => 'preview-token'));
  f.setRuntimes({ dev: { cwd: dir, env: { HOME: dir, EDITOR: '/bin/nvim -u NONE' } } });
  const result = await open('~/review.ts:12:3');
  const execs = f.execLog();
  assert.equal(result.type, 'opened', JSON.stringify({ result, calls: f.apiCalls(), execs }));
  const row = f.row(result.pane);
  assert.equal(row?.runtime, 'dev');
  assert.equal(row?.cwd, undefined);
  assert.deepEqual(row?.command, ['/bin/sh', '-c', 's=$1; shift; exec sh -lc "$s" sh "$(command -v ko)" "$@"', 'sh', 'k=$1; cd -- "$2" && { shift 2; ${EDITOR:-vi} "$@"; }; ' + keepFailedPath, dir, '+12', join(dir, 'review.ts')]);
  assert.equal(row?.fixed_title, '~/review.ts:12:3');
  assert.equal(execs.filter(({ request: { argv } }) => Array.isArray(argv) && argv.includes('~/review.ts')).length, 1);
  await writeFile(join(dir, 'binary.pdf'), Buffer.from([0, 1, 2]));
  assert.deepEqual(await open('binary.pdf'), { type: 'preview', token: 'preview-token' });
  f.setRuntimes({ dev: { cwd: dir, state: { type: 'failed', message: 'offline' } } });
  const failed = await open('~/review.ts');
  assert.deepEqual(failed, { type: 'warning', text: '~/review.ts: the runtime is not up' });
  assert.equal(f.panes().filter(row => row.float).length, 1);
});

test('path resolution uses the view cwd and home', () => {
  assert.equal(resolvePath('src/a.ts', '/project', '/home/me'), '/project/src/a.ts');
  assert.equal(resolvePath('~', '/project', '/home/me'), '/home/me');
  assert.equal(resolvePath('~/a.ts', '/project', '/home/me'), '/home/me/a.ts');
  assert.equal(resolvePath('/etc/hosts', '/project', '/home/me'), '/etc/hosts');
});

test('only editors with a line argument receive +LINE before the path', () => {
  for (const name of ['vi', 'vim', 'nvim', 'nano', 'emacs', 'micro']) assert.deepEqual(pathEditorCommand(['/bin/' + name, '-x'], '/a.ts', 12), ['/bin/' + name, '-x', '+12', '/a.ts']);
  assert.deepEqual(pathEditorCommand(['code', '-w'], '/a.ts', 12), ['code', '-w', '/a.ts']);
  assert.deepEqual(pathEditorCommand(['nvim'], '/a.ts'), ['nvim', '/a.ts']);
});

type Window = components["schemas"]["Window"];
const leaf = (pane: string, cols: number, rows: number) => ({ pane, cols, rows });
const window = (cols: number, rows: number, tree: Window["tree"]): Window => ({ id: "window_1", name: "w", vars: {}, cols, rows, focus: "pane_1", tree });

test("the float is centred over koa's pane and 80% of it", () => {
  assert.deepEqual(floatRect({ type: 'tiled', window: window(80, 24, leaf("pane_1", 80, 24)) }, "pane_1"), { x: 8, y: 2, cols: 64, rows: 19 });
  const split = window(201, 40, { split: "h", children: [leaf("pane_2", 100, 40), leaf("pane_1", 100, 40)] });
  assert.deepEqual(floatRect({ type: 'tiled', window: split }, "pane_1"), { x: 111, y: 4, cols: 80, rows: 32 }, "the pane on the right starts after the left pane and its separator");
});

test("a pane whose 80% is under the minimum grows the float to 60x16, shifted to stay inside the window", () => {
  const top = window(100, 30, { split: "v", children: [leaf("pane_1", 100, 18), leaf("pane_2", 100, 11)] });
  assert.deepEqual(floatRect({ type: 'tiled', window: top }, "pane_1"), { x: 10, y: 1, cols: 80, rows: 16 });
  const bottom = window(100, 30, { split: "v", children: [leaf("pane_2", 100, 13), leaf("pane_1", 100, 16)] });
  assert.deepEqual(floatRect({ type: 'tiled', window: bottom }, "pane_1"), { x: 10, y: 13, cols: 80, rows: 16 }, "centred at row 14 it would touch the bottom border");
});

test("a pane under the minimum gives way to the whole window, clipped to it", () => {
  const narrow = window(100, 30, { split: "h", children: [leaf("pane_1", 40, 30), leaf("pane_2", 59, 30)] });
  assert.deepEqual(floatRect({ type: 'tiled', window: narrow }, "pane_1"), { x: 20, y: 7, cols: 60, rows: 16 });
  assert.deepEqual(floatRect({ type: 'tiled', window: window(50, 12, leaf("pane_1", 50, 12)) }, "pane_1"), { x: 1, y: 1, cols: 48, rows: 10 });
});

test('a floating parent centres its helper without a window clamp and retains the minimum at its origin', () => {
  const parent = { pane: 'pane_1', x: 150, y: 70, cols: 100, rows: 40, z: 0, border: true, title: '' };
  assert.deepEqual(floatRect({ type: 'float', float: parent }, 'pane_1'), { x: 160, y: 74, cols: 80, rows: 32 });
  assert.deepEqual(floatRect({ type: 'float', float: { ...parent, cols: 30, rows: 10 } }, 'pane_1'), { x: 150, y: 70, cols: 60, rows: 16 });
});

test('a floating pane has a session but no window in the agent projection', () => {
  const layout: components['schemas']['LayoutPanes'] = { revision: 1, panes: [], layout: { sessions: [{ state: 'open', id: 'session_1', name: 's', vars: {}, windows: [window(80, 24, leaf('pane_2', 80, 24))], floats: [{ pane: 'pane_1', x: 2, y: 3, cols: 60, rows: 16, z: 0, border: true, title: '' }] }] } };
  assert.deepEqual(placesOf(layout).get('pane_1'), { session: 'session_1' });
  layout.panes = [{ id: 'pane_1', title: 'agent', cwd: '/tmp', vars: {}, dead: null, command: [], started: 1, surface: { type: 'terminal' }, status: { kind: { type: 'host', pane: { type: 'koa_agent', session: 'agent-session', status: { since: 0, state: { type: 'idle' } } } }, program_status: { serial: 1, records: [] }, since: 0, title: 'agent' } }];
  const [pane] = parsePanes(layout);
  assert.equal(pane.window, undefined);
  assert.equal(Object.hasOwn(pane, 'window'), false);
  assert.deepEqual(runningRows([pane], undefined)[0].row.where, { type: 'pane', pane: 'pane_1' });
});
