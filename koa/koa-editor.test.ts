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

test("the float has one size and one place in the window, for every pane in it", () => {
  const place = { x: 52, y: 6, cols: 96, rows: 32 };
  const wide = window(201, 50, leaf("pane_1", 201, 50));
  const narrow = window(201, 50, { split: "h", children: [leaf("pane_2", 160, 50), leaf("pane_1", 40, 50)] });
  assert.deepEqual(floatRect({ type: 'tiled', window: wide }), place);
  assert.deepEqual(floatRect({ type: 'tiled', window: narrow }), place);
});

test("a small window gets a smaller float, inside its border", () => {
  assert.deepEqual(floatRect({ type: 'tiled', window: window(50, 12, leaf("pane_1", 50, 12)) }), { x: 1, y: 1, cols: 48, rows: 10 });
});

test('over a floating parent the float keeps its size, and the top left corner stays on the grid', () => {
  const parent = { pane: 'pane_1', x: 150, y: 70, cols: 100, rows: 41, z: 0, border: true, title: '' };
  assert.deepEqual(floatRect({ type: 'float', float: parent }), { x: 152, y: 73, cols: 96, rows: 32 });
  assert.deepEqual(floatRect({ type: 'float', float: { ...parent, x: 2, y: 3, cols: 30, rows: 10 } }), { x: 1, y: 1, cols: 96, rows: 32 });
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
