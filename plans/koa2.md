# koa 2

koa 2 gives koa's page (`koa/page/`) a new look and a new scroll
rule. It is not a second program. The page's shell moves to a shared
React library, `webview/ui/`, which kodiff and konfigure use later.

Sources, in the order that decides a conflict:

1. `app/design/koa2/NOTES.md` (origin/main 50e850b7d): the rules. A
   later section replaces an earlier one where it says so.
2. `app/design/koa2/mockup.html`: the states (`#s=<state>`, `&dark`,
   `&w=620|400`). "Look: Before" is a likeness of today's page, not
   the page.
3. `app/design/webview-ui/NOTES.md` (origin/main 45cba7df4): the
   catalogue of the library's components. It has no mockup page yet.
4. `app/design/kodiff/NOTES.md` and `docs/design-kodiff.md` (branch
   `kodiff`): the rule, the scale, no jump.

The worktree is at e75377ece. The implementer of unit 0 starts from
origin/main, which has the catalogue.

Status words in this plan:

- **approved**: the user decided it.
- **awaiting user**: the designer's proposal. It is built in the last
  unit. These are: the band's bar by state, the question dialog, pi
  exited, images and attachment chips, the open image, the subagent's
  path row, the job's view.
- **designer's**: the designer's detail of an approved part (the
  shell command's "!", the foot's cells, the details of the scroll
  rule). It is built with its part.
- **planner's**: a decision of this plan where the notes are silent.
  Section 8 lists each one for the manager.

## 1. Facts that shape the plan

- `koa/page/page.ts` (2405 lines) is one module. It holds the
  transcript engine (rows, runs, reveal, windowing, extents, the
  scroll adapter, find) and the shell (dock, dialogs, queue, pickers,
  sessions, path bar, job foot, keys).
- `koa/koa-dom.test.ts` (269 tests) strips the types of `page.ts`,
  removes its imports and evaluates it in a hand-written fake DOM
  (`page()`, koa-dom.test.ts:176). React DOM does not run on that
  DOM. About 100 of the tests name a shell part.
- So `page.ts` stays free of React. A converted shell part moves to a
  `.tsx` module that `page.ts` calls through one function with a data
  argument. The harness replaces that function with a recorder, and
  the tests of the part assert the data. A part that is not converted
  yet keeps its code and its tests.
- The transcript writes its own DOM. It cannot hold React
  components. It can wear CSS classes.
- koa's bundle is one esbuild call in `koa/Makefile:5`. The bundle is
  not minified (docs/dev-koa.md). Today's `page.js` is 1,093,097
  bytes.
- The installed koa is `build/koa/{bin,share}` in a tarball
  (`scripts/release.sh:195-198`, docs/design-koa.md "Release"). The
  formula installs the two directories. The page is bundled, so a
  library that only the page imports adds no `node_modules` to the
  installed tree.
- kodiff (branch `kodiff`) builds with `kodiff/bundle.ts`. That
  build fails when `page.js` is over 3,500,000 bytes (it is at
  3,303,464) and when it names `react` or `react-dom`. kodiff's owner
  changes the second check when kodiff moves.
- kodiff has `webview/theme.css` (the host's fallback values of the
  `--ko-*` properties) and a token block at the top of
  `kodiff/page/page.css` (`--px`, `--fs-*`, `--lh-*`, `--s-*`,
  `--h-*`). main has neither.
- The shipped foot has no status cell (`app/design/koa/NOTES.md`,
  "The foot without the status cell", user, 2026-11-15). The mockup
  drew one; the designer ruled that it is the mockup's fault. No
  unit builds a status cell.
- The shipped run line has no chevron (`page.css:144`) and its text
  is 16 px right of the text edge (`page.css:149`). The mockup's
  "Before" has a chevron. koa 2 adds the chevron in the mark column.

## 2. Unit 0: `webview/ui/`, the component library

Not a koa unit: it changes `webview/`, `koa/Makefile`,
`koa/page/tsconfig.json`, `scripts/checks.sh` and docs. It changes no
pixel of koa.

**Who writes what.** The designer writes the library's components:
each `.tsx`, each `.css`, `tokens.css` and `catalogue.tsx`, from the
catalogue and the rulings. U0's implementer builds the package, the
build wiring and the tests, and writes one component, Popup
(`popup.tsx`, `popup.css`), as the pattern that the designer's files
follow: one value export, props as data and callbacks, the CSS in
its own sheet, no global `document`. The tests of this section run
on every file, so a designer's file that breaks a rule fails the
check. The shapes below are the contract between the designer's
files and koa's units; a change of one goes through the manager.

### Package

```
webview/theme.css            the host's fallback values; byte for byte
                             origin/kodiff:webview/theme.css
webview/ui/package.json      name @kido/webview-ui, private, type module,
                             "sideEffects": false
webview/ui/package-lock.json
webview/ui/tsconfig.json     lib DOM, jsx react-jsx, strict, noEmit
webview/ui/Makefile          typecheck, test, check
webview/ui/tokens.css
webview/ui/<component>.tsx   one component, one named export
webview/ui/<component>.css   its look
webview/ui/catalogue.tsx     every component in every state
webview/ui/catalogue.html
webview/ui/*.test.tsx
```

- `react` and `react-dom` are `dependencies` of
  `webview/ui/package.json` at one exact version (19.3.1 is the
  release of today; the implementer takes the release of its day).
  No other runtime dependency. No Preact, no component framework, no
  Tailwind, no CSS-in-JS.
- The one React copy is `webview/ui/node_modules/react`. Each program
  passes esbuild `alias` for `react` and `react-dom` to that
  directory, so a page file and a library file get the same copy.
  The implementer checks in esbuild's documentation that the alias
  covers `react/jsx-runtime` and `react-dom/client`; if not, it adds
  the two paths.
- A page imports a component by its file:
  `import { Popup } from '../../webview/ui/popup.tsx'`. There is no
  index file.
- A component file has no import that is only for an effect. It does
  not import its CSS. The page's CSS entry imports
  `tokens.css` and the sheet of each component that it uses
  (`@import "../../webview/ui/popup.css"`), as kodiff imports
  `theme.css` today.
- Class names start with `ko-`. Plain CSS. A component renders in the
  light DOM.

### Rules for every component

1. **The catalogue's eight rules** (fewer surfaces, one floating
   surface, one cursor look, nothing moves, scaled chrome, the host's
   theme, keys first, no hint lines).
2. **Scaled chrome** (docs/design-kodiff.md, "Sizes follow the
   terminal font"): each size is a token or
   `round(calc(var(--px) * N), 1px)`. No `em` and no `px` but the
   1 px lines and the 2 px bars. A size that JS needs is read from the
   computed token, in one reader of the page.
3. **No jump** (docs/design-kodiff.md, "No jump…", "Nothing moves
   under the reader"; catalogue rule 4): a state of a component
   (hover, focus, marked, chosen, off, open) changes no box of the
   component or of its neighbours. Weight is not a state. A mark has
   a slot of a fixed width.
4. **Not the only renderer.** kodiff's bundle also has Preact 11
   (inside `@pierre/trees`). A library file never names the global
   `document` or `window`: it uses `node.ownerDocument` and
   `ownerDocument.defaultView`. It adds a listener outside its own
   nodes only in an effect, to its `ownerDocument`, and removes it in
   the cleanup. It sets no global, patches nothing, and reads no
   state of another root. A Popup renders where it is used, or in a
   container that the page gives; never in `document.body` by
   default.
5. **Colours** come from `--ko-*` and the tones of `tokens.css`. A
   colour literal occurs only in `webview/theme.css`.
6. **Small.** One value export for each file; nothing imports all files.
   A file can also export the types of its export's signature.
   The library depends on nothing but React. CodeMirror, the Markdown
   parser, `@pierre/diffs` and `@pierre/trees` stay in their pages.
7. **Data in, events out.** A component takes values and callbacks.
   It fetches nothing and knows no page.

### Tokens

`tokens.css` defines the tokens on the class `ko-ui`, which the root
element of a page's frame has. The names are kodiff's, so kodiff
moves by deleting its block:

```css
@import "../theme.css";
.ko-ui{
 --px:calc(var(--ko-font-size) / 13);
 --fs-ui:round(calc(var(--px) * 12),1px); --lh-ui:round(calc(var(--px) * 18),1px);
 --fs-small:round(calc(var(--px) * 11),1px); --fs-mini:round(calc(var(--px) * 10),1px);
 --lh-code:round(up,calc(var(--px) * 19),1px);
 --s-1 … --s-6 (2 4 6 8 12 16), --h-row (22), --h-path (26),
 --side:round(calc(var(--px) * 24),1px);   20 under 560 design px
 --mark:round(calc(var(--px) * 12),1px);
 --measure:round(calc(var(--px) * 720),1px);
 --muted:65%; --faint:45%; --line:18%; --line-strong:30%;
 --band:5%; --marked:8%; --accent:var(--ko-color-4); --accent-band:9% accent;
 --ok:var(--ko-color-2); --error:var(--ko-color-1); --warning:var(--ko-color-3);
 --prose:-apple-system,…; --code:var(--ko-font-family);
}
```

The narrow limit is 560 design px, and a size query cannot read
`var(--px)`. So `.ko-ui` has `font-size: var(--ko-font-size)` and
`container-type: inline-size`, and the one query is
`@container (width < calc(560em / 13))`: an `em` of a container
query is the container's font size. A container's query styles only
its descendants, so the rule inside it sets `--side` on
`.ko-ui > *`. This `em` is the one exception of the source rule; a
text size is always a token, never the inherited size.

The tones are the designer's ruling: kodiff's 65% and 45%, the band
at 5% (kodiff's `--well` is 4% today), the marked row at 8%, the
line at 18%.

### Components

The catalogue owns the list. "First user" decides the unit that
needs the file. The designer writes each row whose first user is
koa 2.

| Catalogue entry | File | Form | First user |
| --- | --- | --- | --- |
| Page | `page.tsx`, `page.css` | component; koa uses the classes `ko-ui ko-page` on `body` | koa U2 |
| PathRow | `path-row.tsx` | component | koa U5 (Sessions) |
| Band | `band.tsx` | component and class `ko-band` (the transcript wears the class) | koa U2, U3 |
| TextButton | `text-button.tsx` | component | koa U2 |
| Toggle words | `toggle-words.tsx` | component | koa U5 |
| Link, Option | `prose.css` | CSS | koa U3 |
| CursorRow | `cursor-row.css` | CSS: `ko-row`, marked by `aria-selected=true`; variant `ko-row-fill` | koa U4 |
| List | `list.tsx`, `list-key.ts` | component; `listKey` is a plain function in its own file without React, because `page.ts` calls it | koa U5 |
| Chip | `chip.tsx` | component | koa U6 |
| Count | `count.css` | CSS | koa U2 ("↓ N new") |
| LineField | `line-field.tsx` | component | koa U6 |
| FootCells | `foot-cells.tsx` | component | koa U2 |
| Meter | `meter.tsx` | component | koa U2 |
| Popup | `popup.tsx`, `popup.css` | component; the CSS also dresses CodeMirror's tooltip | koa U4 |
| Overlay | `overlay.tsx` | component | koa U6 |
| Prose, CodeBlock | `prose.css` | CSS on the root class `ko-prose`; a `Prose` component enters with kodiff | koa U3 |
| Dots | `dots.css` | CSS | koa U3 |
| Draft | `draft.css` | CSS for the editor's host; the CodeMirror wrapper is koa's | koa U2 |
| RunLine, NoticeLine, DiffLines, Image | `run-line.css`, `notice-line.css`, `diff-lines.css`, `image.css` | CSS that the transcript's own DOM wears (the designer's ruling F5) | koa U3, U6 |
| FilledButton, KeysCard, Checkbox | none in unit 0 | kodiff's unit builds them here under the same rules | kodiff |

Shapes (the implementer fills the bodies; no prop beyond a caller's
need):

```ts
export function Band(props: { tint: 'accent' | 'neutral' | 'none'; bar: 'accent' | 'warning' | 'error' | 'none'; width: 'measure' | 'pane'; children: ReactNode }): ReactNode
export function TextButton(props: { kind: 'rest' | 'main' | 'danger'; disabled?: boolean; onClick(): void; children: ReactNode }): ReactNode
export function ToggleWords<T extends string>(props: { words: readonly { value: T; label: string }[]; value: T; onChange(value: T): void }): ReactNode
export function PathRow(props: { crumbs: readonly { label: string; onClick?(): void }[] }): ReactNode
export function FootCells(props: { cells: readonly { key: string; width?: number; content: ReactNode }[] }): ReactNode
export function Meter(props: { part: number; tone: 'rest' | 'warning' }): ReactNode
export function LineField(props: { value: string; state: 'rest' | 'error'; placeholder?: string; label: string; onChange(value: string): void }): ReactNode
export type From = 'top' | 'bottom';
export function listKey(key: string, marked: number, count: number, from: From): number | undefined
export function List<T>(props: { rows: readonly T[]; marked: number; from: From; label: string; row(row: T, marked: boolean): ReactNode; onMark(index: number): void; onChoose(index: number): void }): ReactNode
export type Anchor = { left: number; top: number; bottom: number };
export function Popup(props: { anchor: Anchor; label: string; onClose(): void; children: ReactNode }): ReactNode
export function Overlay(props: { label: string; onClose(): void; children: ReactNode }): ReactNode
export function Chip(props: { icon: ReactNode; name: string; detail: string; tone: 'rest' | 'error'; onOpen?(): void; onRemove(): void }): ReactNode
```

`Popup` places itself by the catalogue's rule: its bottom 4 design px
over `anchor.top`; under `anchor.bottom` when the room over it is
less than its height; its rows' text at `anchor.left`; at least 8
inside the pane. It reads the pane from its own offset parent.

### Build, and the installed koa

- `webview/ui/Makefile`:
  `node_modules/.package-lock.json: package-lock.json package.json`
  runs `npm ci --silent`, as `koa/Makefile:23`.
- `koa/Makefile:5` (`KOA_ESBUILD`) gains
  `--alias:react=../webview/ui/node_modules/react`,
  `--alias:react-dom=../webview/ui/node_modules/react-dom`,
  `--jsx=automatic` and
  `--define:process.env.NODE_ENV='"production"'`. Without the define,
  the bundle takes React's development build.
- `koa/Makefile:31`: the rule of `page.js` gains the prerequisites
  `../webview/ui/node_modules/.package-lock.json`,
  `$(wildcard ../webview/ui/*)` and `../webview/theme.css`. A second
  rule makes the first one with `$(MAKE) -C ../webview/ui
  node_modules/.package-lock.json`.
- `koa/page/tsconfig.json`: `"jsx": "react-jsx"`, `*.tsx` in
  `include`, and `paths` for `react`, `react/jsx-runtime` and
  `react-dom/client` to `../../webview/ui/node_modules/@types/…`.
- `koa/Makefile:18-21` (`build`) copies only the SDK
  (`index.ts`, `ko-api.d.ts`, `package.json`) to
  `share/koa/webview/`. It does not copy `webview/ui/`: the page
  bundle holds it. `koa/koa-build.test.ts` stays as it is: it follows
  only imports inside `koa/`.
- `scripts/release.sh koa` needs no change: `make -C koa build` makes
  the library's `node_modules` (line 196), and its clean-tree check
  (line 32) already covers `webview`. CI's `make -C koa install`
  (`ci.yml:201`) is the check of the installed path. The formula
  does not change.
- `scripts/checks.sh:83`: a row `webview/ui/* webview/theme.css|page`
  before the `webview/*` row, so a library change runs `build lint
  ts koa-visual`. `scripts/verify.sh:61` (`ts`) also runs
  `make -C webview/ui check`. `koa/scripts/lint.py:26` adds
  `webview/ui/*.tsx` to `ts_sources`.

### Tests of unit 0

Node tests, bundled by esbuild to `build/webview-ui/test/` and run by
`node --test` (Node does not strip JSX):

1. **Markup** (`renderToStaticMarkup` of `react-dom/server`): each
   component in each state gives its role, its `aria-*` and its
   classes. For example a marked `ko-row` has `aria-selected="true"`;
   a `TextButton` that is off has `disabled`.
2. **One file, one component**: for each component file, esbuild
   bundles an entry that imports only it; the metafile's inputs
   under `webview/ui/` are that file and the files it names in its
   imports.
3. **Source rules**, over `webview/ui/*.tsx` and `*.css` with regular
   expressions: no `document` and no `window` identifier; no import
   without a binding; no colour literal; no `em`; no `px` but `1px`
   and `2px`; every class starts with `ko-`.
4. **Size**: esbuild bundles `catalogue.tsx` minified with a
   metafile. The test prints the bytes of React and the bytes of
   `webview/ui/`, and fails when the library's own bytes are over a
   cap. The implementer measures and sets the cap at the measured
   value plus 20%; the manager records both numbers in the docs.
5. **koa's bundle**: `koa/koa-build.test.ts` gains a test that
   builds the page with a metafile and reports
   `bytes(react + react-dom + webview/ui)` in `page.js`. In unit 0 it
   is 0. From U2 it must be under a cap that U2 sets from its
   measurement. The expected cost of React is about 190 kB minified
   (kodiff's number) and about three times that in koa's unminified
   bundle; unit 0 measures the real number with a probe entry.

Browser checks, as one fixture `Catalogue` of koa's visual runner
(`koa/visual/cases.ts`, `koa/visual/driver.ts`), on
`catalogue.html` built to `build/koa-visual/catalogue/`:

6. **No jump**: for each component, the boxes of the component and
   of its neighbours are equal in every state.
7. **Scale**: at `--ko-font-size` 13 px and 16 px each size that a
   token gives (a row's height, a padding, a gap, a line, a fixed
   slot or width) is a whole pixel and equals `round(N * size / 13)`,
   and each position that the library writes (a Popup's left and
   top) is a whole pixel. A width that the text gives is content and
   can have a fraction; no code rounds it.
8. **Not the only renderer**: the page counts
   `addEventListener` on `document` and `window`. The baseline is
   the count after `createRoot` on an empty root, because React DOM
   adds its own `selectionchange` listener to the document there.
   The count is 0 after import, equals the baseline after the
   library's components mount, and returns to it after an open
   Popup closes. A second React root on the same page works.
9. **Popup**: over the anchor; under it when there is no room; moved
   left at the pane's right edge.
10. Captures of the catalogue, light and dark, for the manager's
    comparison with the koa 2 and kodiff mockups.

### What kodiff and konfigure need, by name

- kodiff: `tokens.css` (it deletes its block), Popup (the Send menu,
  the floating tree; square), FilledButton, TextButton, Toggle
  words, LineField, FootCells, Count, Band (a comment), Prose,
  Overlay, KeysCard.
- konfigure: Page, TextButton, LineField, List, Popup, Checkbox. The
  design of its bar, cards and fields is owed by the designer.

### Requests for approval (new packages)

| Package | Where | Why | Without it |
| --- | --- | --- | --- |
| `react`, `react-dom` | `webview/ui` dependencies | the user's decision | none |
| `@types/react`, `@types/react-dom` | `webview/ui` devDependencies | typecheck of `.tsx` | hand-written declarations for each API used: about 150 lines, wrong at the next React release |
| `esbuild` 0.28.2, `typescript` 7.0.2 | `webview/ui` devDependencies | the library's own tests; the pins of koa | the tests live in `koa/` and use koa's `node_modules` |

No DOM library (jsdom, happy-dom) is requested: markup tests use
`react-dom/server`, and events and geometry run in WebKit. Playwright
stays koa's; the `Catalogue` fixture uses koa's runner.

## 3. The scroll rule (unit 1)

### The present machine (`koa/page/scroll.ts`)

Modes (`scroll.ts:11`): `following`, `reader(anchor?)`,
`travel(anchor?, from, start)`, `landing(target: end | reader |
anchor)`.

| Event | Present effect |
| --- | --- |
| page start, `reset`, `resize`, `scope` | landing (at the end, at the reader's anchor, or at a saved anchor) |
| landing settles | `end` becomes following; an anchor becomes reader |
| `submit` | landing at the end, unread cleared, `pendingSend` set |
| `send-result` queued or started | landing at the end again |
| own user item arrives | landing at the end |
| `input` up, `scroll` up | following becomes reader |
| `scroll` down to within 1 px of `max` | reader becomes landing at the end, then following |
| `latest` | travel: 250 ms to the moving bottom; following when it arrives |
| any `input`, `visibility` hidden, a `scroll` under the last frame | travel becomes reader |
| growth without focus | following becomes reader |
| `place` in following with focus | `scrollTop = max` in each frame |
| "↓ Latest" | reader or travel, and bottom farther than a third of the view (hides under a quarter), or unread under the view |
| unread | a message that arrives while the view is not following with focus |

### The new machine

```ts
type Glide = { from: number; start: number };
type Room = { after: number | undefined; epoch: string };
type Mode =
  | { kind: 'following'; glide?: Glide }
  | { kind: 'reader'; anchor?: Anchor }
  | { kind: 'landing'; target: { at: 'end' } | { at: 'reader'; anchor: Anchor } | { at: 'anchor'; saved: Saved & { anchor: Anchor } } | { at: 'sent'; glide?: Glide } };
export type Saved = ({ scope: Scope; anchor: Anchor; last: number } | { scope: Scope; last: number }) & { room?: Room };
export type State = { mode: Mode; seen?: { top: number; max: number }; scope: Scope; saved: Map<string, Saved>; generation: number; transcript?: string; room?: Room; inTurn: boolean; turnTop?: number;
  unread: { candidates: Map<number, Map<string, Candidate>>; lastSeq: number; pendingSend?: Room & { state: 'sent' | 'shown' | 'started' | 'queued' } } };
export type Observation = { top: number; max: number; end: number; anchor?: Anchor; now: number; focused: boolean; visible: boolean; reducedMotion: boolean };
export type Measure = Geometry & Observation & { dock: number; lead: number; tail: number; lookup(item: ItemId): Lookup; windowMax?: number; settled: boolean; layout: 'none' | 'layout' | 'toggle'; scrolled: boolean };
export type Decision = { scrollTop?: number; room: number; latest: { show: boolean; count: number }; divider?: …; windowTop: number; request?: …; frame: boolean };
```

- `travel` and `State.latestShown` are deleted.
- `State.room` names the last own turn by position: `after` is the
  last sequence of the transcript at the submit, and `epoch` is the
  transcript's epoch then. The page gives both in the event
  (`{ type: 'submit'; after: order.at(-1); epoch }`), because
  `unread.lastSeq` and `State.transcript` can be of an older
  transcript (the first reset after a scope change keeps them). A
  `reset` with another epoch than `room.epoch` clears the room. The
  lookup is for `(after ?? -1) + 1`.
  The turn's first row is the first row after it, whatever it is: a
  user message, a shell command's card (which has no sequence while
  it runs) or a command's row. Before that row exists, its place is
  the end of the rows. It is undefined on a pane that opens on an
  old session, and in a job's view.
- `Measure.tail` is the y of the end of the last row of the table
  (`origin + starts[order.length]`), where the next row starts.
- `Observation.end` is the `scrollTop` that puts the content's end at
  the view's bottom (today's bottom, 8 px over the dock), not
  clamped: it is negative when the content is shorter than the view.
  The page computes it as `scrollHeight - viewport - roomHeight`.
  `max` stays the scroller's real maximum.
- `Measure.lead` is the distance from the view's top to the place of
  a sent message: the computed `padding-top` of `#transcript` (14
  design px and the host's inset; under the path row in a subagent's
  view, because the CSS adds the row's height).
- `Decision.room` is the height of `#room`, a new empty element after
  `#tail-slot`.

In `place` (`scroll.ts:199`), before the modes:

```ts
const next = state.room && m.lookup({ kind: 'message', seq: (state.room.after ?? -1) + 1 });
const roomTop = !next || next.kind === 'unloaded' ? undefined : next.kind === 'removed' ? next.next?.top ?? m.tail : next.row.top;
const room = roomTop === undefined ? 0 : Math.max(0, roomTop - m.lead - m.end);
const end = Math.max(0, m.end), max = Math.max(0, m.end + room);
```

Then `end` replaces `m.max` where the code means the content's end
(following, a landing at the end, the fall-backs, the unfocused
check at line 207, "↓ Latest"), and `max` replaces it where the code
clamps (`state.seen`, a reader's target).

Events (`reduce`, `scroll.ts:129`):

| Event | New effect |
| --- | --- |
| page start, `reset`, `resize`, `scope` | as today. A `scope` also saves and restores `room` (same session only). A `reset` with another epoch clears `room`. A landing at the end writes `end`, not `max`, and ends as following (the designer's ruling: a view at the end follows). |
| `submit` | unread cleared; `pendingSend = { after: event.after, epoch: event.epoch, state: 'sent' }`. No move. |
| `send-result` `started` or `row` | `room = { after, epoch }` of `pendingSend`; mode `landing { at: 'sent' }`; unread cleared. This also ends following. The move does not wait for the row: its place is known from `after`. Then `started` in state `sent` gives state `started` (the user item is still to come); `started` in state `shown`, and `row`, clear `pendingSend`. |
| `send-result` `queued` | state `sent` gives `queued`; state `shown` clears (the delivery came before the answer). No move. |
| `send-result` `handled`, `failed` | `pendingSend` cleared. No move. |
| appended user item with `pendingSend` | the candidate is `own`. State `sent` gives `shown` (the answer is still to come); `started` and `queued` clear. No move by itself: a started send moves at its answer, and a delivered steer or follow-up does not move. |
| any other item | no move. A following view with focus stays following. |
| `input` up with a scroll range | following or landing becomes reader at `event.anchor` (as today). |
| any `input` during `landing sent` | reader at `event.anchor`. |
| `input` down during a following glide | nothing (today it ends the travel). |
| `scroll` up (under `seen.top`) | following (with or without a glide) and `landing sent` become reader at `event.anchor`. |
| `scroll` down in reader, `event.max - event.top <= 2`; a down `input` in reader at the same place | following; unread cleared ("Following at the scroller's end", below, replaces the first rule that also needed "no room"). |
| other `scroll` in reader | as today (new anchor, or offset upkeep). |
| `latest` | `following { glide: { from: top, start: now } }` (no glide with reduced motion); unread cleared. So the row hides in the same frame and the view follows from the click. |
| a glide whose distance is over two view heights | no glide: the position is written at once (the designer's ruling). `place` decides it from `abs(target - from) > 2 * m.viewport`. |
| `visibility` | no effect in `reduce`; `place` makes an unfocused follower a reader at the place that it reached. |
| `layout` toggle, `navigate`, `load-failed`, `history`, `focus` | as today. The promotion of a toggled reader to following (line 220) also needs `room === 0`. |

`place`:

- A glide gives `from + (target - from) * (1 - (1 - p) ** 3)`,
  `p = (now - start) / 150`. `p` is 1 with reduced motion and on a
  hidden page. `Decision.frame` is true while `p < 1`.
- following with focus: `scrollTop = glide(end)`; the glide is
  dropped at `p = 1`. Without a glide the write is at once, in each
  frame, as today.
- `landing sent`: the target is `roomTop - m.lead`, in each frame.
  The write is `glide(target)`; the glide starts in the first
  frame. It ends only when `p = 1`, the page is settled and the
  turn's first row is mounted (`next.kind === 'mounted'`); until
  then each frame writes the target again, so a row that arrives
  later, at a place that differs from the estimate `m.tail`, is put
  at `lead` in its frame. It ends as `reader` with the anchor
  `{ item: next.row.item, offset: next.row.top - top, edge: 'row' }`,
  where `top` is the position that the frame wrote: the browser
  keeps whole pixels, so the offset is the measured one, not
  `m.lead`. A running `!` card has no sequence, so its landing
  lasts until its `bash` item arrives; an input ends it as for any
  landing. When `room` is undefined (a reset of another
  epoch), it is a landing at the end.
- reader: as today, clamped to the new `max`.
- `latest.show = mode.kind === 'reader' && (counted.size > 0 ||
  end - top > 2)`. No hysteresis: the row is in the band, and its
  own height gives two stable states.
- `decision.room = room`.

`scrollWindow` (`scroll.ts:71`): following returns `top` while a
glide runs, else `bottom`; `landing sent` returns `top` while its
glide runs, else the position of the first row after `room.after`
(the table's end when there is none).

`scrollMemory` (`scroll.ts:60`): each entry carries `room`. A
`landing sent` is saved without an anchor, so a reload inside its
150 ms shows the end.

Unread (`scroll.ts:120`). Today a message is unread when it arrives
while the view is not "following with focus". With the new rule the
view is a reader after each send, so that rule would mark each reply
as new. New rule (the designer agreed):

```ts
… && !(event.focused && visible && (state.mode.kind === 'following' || state.inTurn)) …
```

`State.inTurn: boolean` says that the view's top is in the last sent
turn. It is a fact of geometry, so `place` writes it in each frame:
`roomTop !== undefined && (the mode is landing sent || top + m.lead >= roomTop - 1)`.
`place` also keeps `State.turnTop?: number`, the `scrollTop` at
which the turn's first row is at `lead` (`roomTop - m.lead`). A
`scroll` event in `reduce` sets
`inTurn = turnTop !== undefined && event.top >= turnTop - 1`, so an
item later in the same batch sees the scroll. `Observation` does not
change.
`reduce` sets it at the start of a `landing sent`, so a reply that
arrives before the first frame is not unread, and clears it with
`room`. It does not read the reader's anchor: the anchor can be the
row before the turn (under a path row, or before the turn's row
arrives).

A message is not unread when it arrives with focus while the view
follows, or while the view's top row is in the last sent turn. It is
unread without focus, in a view that is not shown, and for a reader
over the sent message. So the tests of `latestPage()` in
`koa/koa-dom.test.ts:2573` keep their meaning.

### Following at the scroller's end (a fix, in U4)

The user found: a wheel or trackpad scroll down to the end does not
always start following; a Latest click does.

Cause: the planner's rule "a scroll starts following only when the
room is 0" (`scroll.ts:191`, the term `event.end >= event.max - 1`).
After a send the reply is in the room and the view is at the
scroller's end. There, a scroll down from above ends at `max` and is
refused by that term, and a wheel down at `max` makes no scroll
event at all. So the view stays a reader, and when the reply later
passes the view's bottom nothing follows. Latest works because it
sets following without that test. With no room the rule works.

The rule now: **following is "at the scroller's end"**, and the
scroller's end is `max` (the content's end, or the sent message at
the top while the room is not 0). So following in the room moves
nothing, and follows the content from the frame where it passes the
view's bottom.

- `reduce`, `scroll` (:191): the test is
  `mode.kind === 'reader' && event.top > seen.top && event.max - event.top <= 2`.
- `reduce`, `input` (:177-184): a new branch,
  `mode.kind === 'reader' && event.direction === 'down' && event.max - event.top <= 2`
  gives following (through `follow()`): a wheel, a key or a touch
  down at the end, where no scroll event comes.
- `place`: a follower writes `glide(max)`, not `end` (:232-234);
  the unfocused test is `max - m.top > 1` (:231); a landing at the
  end writes `max` (:253, :256); the toggle's promotion is
  `target >= max` without the room term (:251). `latest.show` keeps
  `end - top > 2`.
- The own send still ends as a reader (the user's rule: after a
  send the view does not follow by itself).

Tests that fail first (`koa/koa-scroll.test.ts`; view 300, lead 14,
the turn's row at 1000, `end` 760, so room 226 and `max` 986):

- "a scroll down to the scroller's end in the room starts
  following": a reader at 900; `scroll` with top 986, max 986,
  end 760. Expect `following` and no move; then a layout with `end`
  990 (`max` 990) writes 990. Today: `reader`, `scrollTop`
  undefined, `latest.show` true.
- "a down input at the end starts following": a reader at 986 after
  the send's landing; `input` down with top 986, max 986. Expect
  `following`; a layout with `end` 1100 writes 1100. Today:
  `reader` and no write.

Tests that change: added test 7 loses "not from a scroll to `max`
while the room is not 0" (growth alone still does not start
following); test 12's last part becomes "a landing at the end with
a room writes `max`"; the Latest tests' target is `max`.

### The epoch of a scope (a fix of present behaviour, in U1)

Today the `scope` case sets `State.transcript = undefined`
(`scroll.ts:142`), and a reset is "another transcript" only when
`transcript` is defined and differs (`scroll.ts:98`, `:149`). The
page loads as "reset, then state": the reset comes under the initial
scope (view `''`), the first state is a scope change, and so the
first rebuild after a load is not seen as another transcript. The
old candidates and `lastSeq` stay.

The rule: a scope knows its transcript's epoch when the page has it.

- `Saved` gains `transcript?: string`. `scrollMemory` writes
  `state.transcript` into the entry of the present scope; the
  entries of other scopes keep theirs. `pageMemory` accepts the
  string.
- `reduce`, case `scope`:
  `state.transcript = previous.scope.view === '' ? state.transcript : target?.scope.sessionId === event.scope.sessionId ? target.transcript : undefined`.
  Leaving the initial scope keeps the epoch, because the reset that
  came before the first state is the new scope's transcript. A
  return to a saved scope restores its epoch. A first visit has
  none.
- The two guards do not change. So a first reset with the scope's
  own epoch keeps the candidates and the saved positions; one with
  another epoch is a rebuild and clears them; one in a scope with no
  known epoch keeps, as today (in the switch order "state, then
  reset" the scope change already cleared the candidates, and the
  new view's items come after its reset).
- A saved anchor from the page's history state is not compared with
  the epoch of the reset that came before the first state: a reload
  and a restart keep the intent, as today.

Tests that fail first (`koa/koa-scroll.test.ts`):

- "the first rebuild after a page load clears the old transcript":
  `scrollInitial({ view: '', sessionId: undefined })`; reset `e1`
  with items 0 to 5; scope `root`; the items again (`appended`
  false); reset `e2` with items 0 and 1. Expect `lastSeq` 1 and
  candidates only for 0 and 1. Today: `lastSeq` 5 and six
  candidates.
- "a view that was rebuilt while the user was away drops its saved
  anchor": a reader in `root` after reset `a`; scope `child`, reset
  `c`; scope `root`; reset `a2`. Expect no saved entry for `root`
  and a landing at the reader's anchor without its saved last
  sequence (the present rebuild path of line 151). Today: a landing
  at the saved anchor with its last sequence.

The present test "view return restores reader instantly with away
arrivals" (:451) must still pass: the same epoch restores.

### What the rule replaces

- "The user's send follows" and "the send is a landing at the end
  until its result" (docs/design-koa.md, "Two modes").
- "A reader becomes a follower in three ways": now two (the user's
  scroll to the end without room; Latest).
- The Latest travel of 250 ms that follows only at its arrival, and
  the two thresholds of the button.
- "Settled … and no own send waits for its result": `scrollSettled`
  (`page.ts:147`) drops `!scrolling.unread.pendingSend`.

### Invariants that remain

1. **No jump of content.** koa writes a position only for: the send
   glide, the Latest glide, a follower's pin, a reader's layout
   correction, and an instant placement (restore, find, fold toggle).
   A reader's row never moves on the screen by growth below it. The
   room shrinks by the amount that the reply grows, so `max` does not
   change while the reply is in the room.
2. **No blank under the content, but the room.** The room is under
   the last sent turn only, has the page's colour and exists only
   while that turn is shorter than the view. It grows only when the
   view grows or the dock shrinks. A follower's position is the
   content's end in each frame (the rendering of the tail only
   grows).
3. **A round trip reproduces the view.** A view switch, a reload and
   a reset of the same epoch give the same rows at the same places
   and the same room: `room` is in `Saved` and in the page's history
   state. A follower comes back at the content's end.
4. Unchanged: elastic positions are not input; a reader's scroll is
   never written back; an unfocused follower becomes a reader at the
   first growth; the unread store is the one source of the divider
   and the count; a view switch is atomic.

### Reducer tests (`koa/koa-scroll.test.ts`)

The fixture's measurement gains `end` (default: its `max`) and
`lead` (default 14).

Deleted:

- :342 "Enter follows from every prior mode after background growth
  and from a delayed composer clamp"
- :354 "queued and started sends follow immediately; …"
- :378 "Latest hysteresis uses one third and one quarter, …"
- :441 "a reader send keeps its force until the actual row is
  mounted"

Changed (the travel becomes a following glide of 150 ms):

- :89 view memory: the `travelling` case becomes a following glide
  and is saved as following; a saved entry carries `room`.
- :135 "completed Latest travel…": following from the click.
- :157 toggle: the `travel` case is a following glide.
- :192 elastic: the mode list has the glide in place of `travel`.
- :269, :289 a scroll under the last frame ends the glide and the
  following; the times are for 150 ms.
- :391 "Latest travel retargets the moving bottom…": follows at the
  click, 150 ms, ends only on an up input.
- :405 "either input direction cancels Latest…": only up.
- :417 "hiding or leaving Latest…": hiding gives a reader at the
  reached place; leaving saves following.
- :478 the second half (the window of the glide).
- :497 also asserts that `room` is cleared.

Added; each fails on today's code:

1. An own started send puts its message at `lead` with room under
   it: `decision.room = rowTop - lead - end`, the glide ends in
   150 ms as `reader`, and no later frame writes. The result is the
   same when the `started` result comes before the user item (the
   target is `tail - lead` until the row exists) and after it.
1a. A `row` result (a `!` command, a slash command with a row) does
   the same with no user item: the target is `tail - lead`, and the
   row that arrives later is at `lead`. A `handled` result moves
   nothing.
2. Growth in the room: `decision.room` falls by the growth,
   `scrollTop` is undefined, `latest.show` is false. Growth past the
   room: `room` is 0, `scrollTop` is undefined, `latest.show` is
   true.
3. Reduced motion and a hidden page land the send in one frame.
4. A send from a following view ends following. A queued send keeps
   it.
5. A queued send, its delivery, a handled command and a failed send
   do not move the view; a view switch forgets the pending send. A
   delivery that arrives before its `queued` result does not move
   either.
6. A message from an agent and a job's notice do not move a reader.
7. Following starts from a scroll down to within 2 px of the end;
   not from growth that reaches the view's bottom; not from a scroll
   to `max` while the room is not 0.
8. Latest: `latest.show` is false in the step of the click; the
   glide's target is the `end` of each frame; an up input or a scroll
   up gives a reader; a down input changes nothing.
9. "↓ Latest" shows while `end - top > 2` in reader, also with
   unread under the view, and never in the room.
10. The reply to an own send is not unread while the reader's top
    row is in that turn; it is unread over the sent message and
    without focus.
11. The room survives a view round trip, a reset of the same epoch
    and `scrollMemory`; another epoch clears it.
12. A resize and a higher dock give a new room, and the reader's
    anchor row keeps its offset from the view's top (a resize is a
    landing at the reader's anchor today and can write the same
    target again); a landing at the end with a room writes `end`.
13. An input during the send glide gives a reader at the reached
    place.
14. A send and a Latest click whose target is over two view heights
    away write the target in one frame, with `frame` false.

### The page (`koa/page/page.ts`, `page.html`)

- `page.html:4`: `<div id="room"></div>` after `#tail-slot`.
- `let roomHeight = 0` beside `dockHeight` (`page.ts:170`).
- `measure()` (`page.ts:459`) and the `fresh` record of `tick`
  (`page.ts:427`): `end: scroll.scrollHeight - viewport - roomHeight`;
  `measure()` also `lead: parseFloat(getComputedStyle(element('transcript')).paddingTop)`.
- `applyScroll` (`page.ts:552`), before the write of `scrollTop`:
  `if (decision.room !== roomHeight) { roomHeight = decision.room; element('room').style.height = roomHeight + 'px'; }`.
- `scrollSettled` (`page.ts:147`): delete the `pendingSend` term.
- `measure()` also gives
  `tail: origin + ensureTable().starts[order.length]`.
- `pageMemory` (`page.ts:53`): accept
  `room: { after?: integer; epoch: string }`. `send()` sends
  `decide({ type: 'submit', after: order.at(-1), epoch })`.
- `koa/koa-records.ts:12`:
  `PromptResult = { disposition: 'handled'; action: CommandAction; row: boolean } | { disposition: 'started' | 'queued' }`.
  `row` is true when the command puts a row into the transcript:
  always for a `!` command (`koa/koa.ts:607`); for a built-in
  command (`koa.ts:612-629`) when its `notify`, `outcome`, `stats`
  or `compact` callback ran, which the route records by wrapping
  them; false at the other `handled` answers (`koa.ts:430, 440,
  476, 610, 634`). So `/model`, `/thinking` and `/resume` give
  false.
  `/reload` and `/restart` (the designer's ruling): nothing moves
  after `/reload`; after the reload the page takes its saved place,
  or the end and then follows, and the "reloaded" line is unread
  content when the place is away from the end. So the answers at
  `koa.ts:440` and `:476` have `row` false. The ruling gives
  `/restart` a row "Restarting pi…" at submit, but koa writes no
  such row: `/restart` answers with the `reload` action
  (`koa.ts:440`), the page shows "Reloading…" in its alert line, and
  the "restarted · N subagents ended" notice comes from the new
  process. Today's words stand, so `/restart` moves nothing, as
  `/reload`. Its one row at submit is the error "/restart: koa was
  not found on PATH" (`koa.ts:429-430`): `row` true there.
- `send()` (`page.ts:2227`):
  `decide({ type: 'send-result', result: result.disposition === 'handled' && result.row ? 'row' : result.disposition })`.
  The event's type is
  `result: PromptResult['disposition'] | 'row' | 'failed'`.
- `koa/koa-dom.test.ts`: replace :3536 and :3556 ("Enter follows…")
  with "Enter puts the sent message at the top with room under it"
  and "a steer leaves the view"; change :2760 (elastic during the
  glide). The fake scroll box (:1649) needs no `end`: the page
  computes it.
- `koa/visual`: one new fixture `SendToTop` (no capture; geometry),
  on `koa/testdata/scenarios/scroll-follow.ts` (the unused key
  `testKoaWebviewSendKeepsFollowing` becomes `SendToTop`, with a
  `next` step that sends the user item and a long reply): the sent
  row is at `lead`; the room has the page's colour; the reply's
  blocks do not move the row; "↓ Latest" shows when the reply passes
  the dock; a click follows; `followMonitor` holds after the click.
  `Latest` and `UnreadGap` keep their references.

## 4. Mockup states and the code

"Engine" is `koa/page/page.ts` with `koa/page/transcript.css` (new,
split from `page.css` in U3). "Shell" is the new `.tsx` modules.

| State | Status | Today | koa 2 | Unit |
| --- | --- | --- | --- | --- |
| 1 `main` a turn | approved | `renderItem` (`page.ts:1085`), `prose` (:275), `run` (:863), `noticeRow` (:965); `page.css:8-15,144-181` | user row wears `ko-band` (accent tint, accent bar at the pane's edge), text in the text colour; `ko-prose` without chips, fills and table lines; run chevron in the mark column; notices at the text edge | U3 |
| 2 `open` an open run | approved | `stepMarks` (:711), `stepDetail` (:722); `.steps`, `.diff`, `.detail pre`, `.think` in `page.css:15` | steps at a 16 indent with no line; diff with tints and no frame; output and thinking as text | U3 |
| 3 `work` queue and draft | approved (C3) | `queue()` (:1540), `refreshComposer` (:1446); `.field`, `.qmsg`, glass rules `page.css:17,33-37,183-189` | `dock.tsx`: Band (neutral, bar by focus), queue rows as text, Draft host, FootCells | U2 |
| 4a `ask`, 4b `ask2` | awaiting user | `dialogs()` (:1485); `.dialog`, `.opt`, `.btn` `page.css:59-81` | `question.tsx`: List (cursor lines), LineField, TextButton; bar `warning` | U6 |
| 5a `pop`, 5b `pop2` | approved | `complete.ts:152-162` (tooltip space, forced position), `page.css:106-125` | CodeMirror's own placement at the token; `popup.css`; no hint line | U4 |
| 6 `sub` | path row awaiting user; unread line and Latest row approved | `renderBar`, `drawBar`, `layoutBar` (:1813-1864); `#latest` `page.css:196`; `.unread-first` `page.css:195` | PathRow; Latest row in the band (U2); accent line with no label (U3) | U6, U2, U3 |
| 7 `exit` | awaiting user | `exited()` (:1595); `.exited` `page.css:93-101` | `exit.tsx`: text in the band, bar `error` | U6 |
| 8 `bang` | designer's | `commandRun` (:1386); `.cmdrun` `page.css:16` | "!" in the mark column; output as text at the 16 indent | U3 |
| 9 `cmp`, 10 `cmpf`, 11 `cmpc` | the forms that the user chose from | | not built; F2 and C3 are in states 1 and 3 | |
| 12 `live` | approved (details designer's) | `scroll.ts` | section 3 | U1 |
| 13a, 13b, 13d | rejected forms | | not built | |
| 13c `sess3` sessions page | approved | `openSessions`, `renderSessions`, `sessionCommand` (:2074-2185); `.sess` `page.css:40-57` | `sessions.tsx`: PathRow, List from the bottom, Toggle words; the draft is the search | U5 |
| 14 `media` | awaiting user | `thumbnails` (:637), `attach.ts`; `page.css:127-128` | image with 4 radius and no frame; Chip | U6 |
| 15 `light` | awaiting user | `preview.ts`; `.lightbox` `page.css:129` | Overlay at 94%, no blur (browser mode only: under Kido the host shows the image) | U6 |
| 16 `job` | awaiting user | `job.ts`, `page.html:6` (`#jobfoot`); `page.css:205-226` | PathRow; head as text; FootCells; TextButton | U6 |
| 17a `pick`, 17b `pick2` | approved | `picker()` (:1620), `positionPicker` (:1613); `.picker` `page.css:86-92` | `picker.tsx`: Popup over the word; typing filters | U4 |
| 18 `ann` | approved | `annotations.ts`; `.ann-opt`, `.ann-ctl` `page.css:137-143` | Option look of `prose.css` | U3 |
| 19 `odd` | approved | `noticeRow`, `commandNotice` (:990), `foldFence` (:351), `.think`, `.unread-first` | notice line; compaction as a run line; "Show N more lines" row; open thinking as text; the unread line | U3 |
| 20 `edit` | approved | `.field.editing` `page.css:191-194`; `refreshComposer` (:1452) | the band at 45%, no bar, no word; the editor's name is the band's tooltip | U2 |
| 21 `bcomp` | approved | `complete.ts:53-88` (`shellTab`), `.koa-complete.sh` `page.css:118-122` | the same popup at the caret, rows in the code font | U4 |

## 5. Units

Order: U0, U1, U2, U3, U4, U5, U6. main is installable after each.

**The scroll rule goes before the look.** It is the change with the
most risk (a state machine and about 15 page tests), it needs
neither React nor a new look, and its checks are pure. So its faults
do not mix with 180 changed references. No unit records a
reference: all of koa's visual references are recorded once, at the
end of koa 2 (section 10). A unit's lists of "references that
change" and "new captures" only name what section 10 must hold; in
a unit, a changed capture is expected to differ, and the geometry
and DOM assertions are the unit's visual gate. U1 does not
depend on U0: a manager can run U0 and U1 at the same time in two
worktrees.

After U2, and until U6, the page has two looks: the new band with
today's cards of the question, the exit and the session confirm over
it. That state works and is the price of building the proposals
last.

### U0: the library

Section 2.

### U1: the scroll rule

Section 3. A koa unit (docs/dev-koa.md).

### U2: the band and the composer (approved: C3, the Latest row, the queue, the foot, Ctrl-G)

New files:

- `koa/page/dock.tsx`:

  ```ts
  export type Dock = {
    bar: 'accent' | 'none';
    latest: { unread: number } | undefined;
    queue: readonly { kind: 'steer' | 'follow-up'; index: number; text: string; attachments: number }[];
    draft: 'ready' | 'inert' | 'editing';
    foot: { model: string; thinking: string; tokens: string; percent: string; part: number; high: boolean; extras: readonly [key: string, text: string][]; cwd: readonly [lead: string, name: string] };
    job: boolean;
    alert: string;
    drop: boolean;
    editor: string | undefined;
  };
  export type DockActions = { latest(): void; unqueue(kind: 'steer' | 'follow-up', index: number, text: string): void; pick(kind: 'model' | 'thinking', word: HTMLElement): void; editorPane(): void };
  export type DockSlots = { draft: HTMLElement; attachments: HTMLElement; legacy: readonly HTMLElement[] };
  export function mountDock(host: HTMLElement, slots: DockSlots, actions: DockActions): (dock: Dock) => void
  ```

  `mountDock` makes one root on `#dock` and returns the render
  function, which commits with `flushSync`: the frame measures the
  dock after it writes it. The view is `Band(tint neutral, bar,
  width measure)` with, from the top: the Latest row (TextButton
  with a Count), the legacy slots, the queue rows, the alert line
  (a NoticeLine in the error tone, 3 lines at most, the whole text
  as its tooltip), the "Drop to attach" row, the attachments slot,
  the draft slot, FootCells (model, thinking, Meter with tokens and
  percent, the extras as cells, the directory). `#error` goes: the
  about 15 writes of `element('error').textContent` in `page.ts`
  become one `setAlert(text)` that keeps the text in a variable and
  renders the dock. A
  slot is an empty element of React that receives the page's own
  node in a ref; React never has children in it.
- `koa/page/dock.css`: the queue row, the Latest row and the 45%
  state, on the tokens.

`koa/page/page.ts`:

- New `dockModel(): Dock`, a function of `state`,
  `scrollDecision.latest`, `composerReceivesKeys()` and `editing()`.
  `const renderDock = mountDock(element('dock'), …)`.
- Delete the DOM writes of `refreshComposer` (:1461-1472: the model,
  the context, the directory), all of `queue()` (:1540-1569) but the
  request of its remove button, which becomes `actions.unqueue`,
  `statuses()` (:1655), the Latest part of `applyScroll` (:554-556)
  and the class write of `composerFocus` (:2257). Each of them calls
  `renderDock(dockModel())`.
- The editor is made on a detached host:
  `composer(node('div'), …)` (:186); the host is `slots.draft`.
  `composer.ts` and `attach.ts` do not change.
- `#session-picker`, `#dialogs`, `#exited` and `#jobfoot` are made by
  the page and passed as `legacy`. Their code and tests do not
  change in U2.
- The queue row loses the class `user` (:1546): `.user` is the
  transcript's band.

`koa/page/page.html:6`: `#dock` is empty. `page.html:5` (`#bar`) and
`:7` (`#picker`) stay.

`koa/page/page.css`:

- Line 1-2 (the `--ko-*` fallbacks) are replaced by
  `@import "../../webview/ui/tokens.css"` and the sheets of Band,
  TextButton, Count, FootCells, Meter, Draft. `body` has the class
  `ko-ui ko-page` (`page.html:3`). The tone variables of line 6 are
  deleted; the rules that use them take the tokens.
- Delete: `.field` frame and focus (:17, :37), the glass rules
  (:33-35), `.foot .sep` and the foot's cell rules (:18-26) that
  FootCells replaces, `.qmsg` (:183-189), `#latest` (:196-197),
  `.field.editing` (:191-194), `.dock .queued-next` shadow (:38).
- Keep the container rules of the foot at 540, 340 and 200
  (:27-31), on the band.
- `#transcript`'s bottom padding stays
  `calc(var(--dock-h) + 8 design px)`.

The band: from the pane's left edge to the measure's right edge
(`max-width: var(--measure)`), the pane's whole width when the pane
is narrower; the 5% tint with and without the focus; the 2 px accent
bar at the pane's edge while `composerReceivesKeys()`. Ctrl-G: the
band at 45%, no bar and no word; the editor's name is the band's
tooltip (`Dock.editor`, today's "Editing in <name>" title of
`page.ts:1463`); a click goes to the editor's pane (today's
`onEditingComposer`, :2262).

Corrections from the code as U0 and U1 left it (they replace the
text above where they differ):

- `ko-ui` goes on `html`, not on `body`: `tokens.css` sets `font`,
  `color` and `container-type` on `.ko-ui`, and its `--muted` and
  `--faint` are percentages, while `page.css:6` has colours of the
  same names on `body`. With the class on `html`, the library's
  tones (`--secondary`, `--faint-text`, `--line-color`) are computed
  there and inherit, `body` keeps its own font and its legacy tone
  variables, and the transcript's pixels do not change in U2. U3
  deletes the legacy variables.
- `complete.ts:17` needs the editor's host to have a parent, and
  `composer.ts:34` puts `bash-mode` on that parent. So the page
  makes a slot node with the host inside it, `composer.ts:34`
  toggles `ko-draft-code` on the parent, and the slot node has the
  class `ko-draft`. The slot node also takes today's `inert` of
  `#field`.
- The legacy elements stay in `page.html`, in a hidden holder
  outside `#dock`; `mountDock` moves them into their slots once. A
  slot's ref callback is stable, so React calls it once: a second
  move of the editor's node would lose its focus.
- The React nodes keep today's ids where the visual driver and the
  page name them (`composer`, `latest`, `queue`, `model`,
  `thinking`, `cwd`, `percent`, `tokens`, `context-bar`).
- `Dock.draft` and `Dock.editor` become one field,
  `editing: string | undefined` (the editor's name).
- The library has sheets but no component for the notice line, the
  band row and the count (`ko-notice`, `ko-band-row`, `ko-count`):
  `dock.tsx` writes those classes. FootCells gives no class by key:
  the foot's limits (540, 340, 200) select a cell by a class of its
  content with `:has()`.

Tests:

- `koa/koa-dom.test.ts`: the harness gives
  `mountDock: () => dock => { shown = dock; }`. The tests of the
  queue, the foot, the statuses, the Latest label and the focus
  (for example :1087 "composer focus border follows key routing")
  assert `shown`. Tests of legacy parts do not change.
- No markup test file: `dock.tsx` exports only `mountDock` and its
  types, and no view is exported for a test. The DOM assertions
  (role, id, words, `aria-*`, the bar's class) are in the visual
  fixtures that U2 drives anyway: ShortStates, Controls,
  ComposerFootStates, Attachments, Latest, Jobs. A capture is added
  only for a state that none of them reaches. The model's logic is
  in the Node tests on the recorded model.
- The size cap of `koa-build.test.ts` is set from this unit's
  measurement.

Visual references that change: `ShortStates` (idle, composer-multi,
composer-working), `ComposerFootStates`, `ComposerFootResponsive`,
`ComposerMarkdown`, `Controls` (queue), `NarrowControls`
(narrow-queue), `Bang` (bang, bang2, bang-attachments),
`Attachments` (the chips keep today's look in the new band),
`Latest` (latest-new), `Jobs` (the foot is in the dock),
`MockupStates` (stream, user-well), `NarrowStates` (narrow-stream),
`ErrorState`, `SubagentView` (subagent-child). New captures for
mockup states 3 and 20, light and dark, and 3 at 400.

Fixtures that every change of the dock, the composer or the editor's
host must run, also when their look does not change: `Completion`
and `BangCompletion`. The completion's tooltip space comes from the
box of the editor host's parent (`complete.ts:155-161`), so a change
of that box moves or hides the popup. U2 did not run them, and its
slot (the text's box, 16 narrower on each side than the old field)
put the popup of a token at the line's start outside the pane. The
fix is a named extra change in U3: `complete.ts:156` takes the old
field's box from the slot (16 wider on each side).

### U3: the transcript (approved; state 8 designer's)

Written against the tree with U2 (the library at f2b8531bd). Line
numbers are of that `koa/page/page.ts` and `koa/page/page.css`.

**The class contract** is the catalogue's "A turn"
(`webview/ui/catalogue.tsx:72-98`) and the sheets `prose.css`,
`run-line.css`, `notice-line.css`, `diff-lines.css`, `dots.css`,
`facts.css`, `time.css`, `load-row.css`, `band.css`. A sheet gives
the look; the engine keeps a class of its own only as a hook for
its logic, the tests and the visual driver (`step`, `cmdrun`,
`nrow`, `user`, `msg`, `assistant`, `working`, `agent-step`,
`job-step`, `no-detail`, `message-time`, `unread-first`, `reveal`,
`hold`, `grow`, `gap`), and such a hook has no look rule.

**Rename** (engine class to library class; one mechanical change in
`page.ts`, `working.ts`, `annotations.ts`, `job.ts`,
`koa-dom.test.ts` (272 selector uses), `koa/visual/driver.ts` (187)
and `koa/testdata/follow-monitor.ts`):

| Engine | Library | Where it is written |
| --- | --- | --- |
| `run` | `ko-run` | `bareRun` :865, `run` :874 |
| `step` | `ko-run`, and the hook `step` | `stepMarks` :723 |
| `cmdrun` | `ko-run`, and the hook `cmdrun` | `commandRun` :1398 |
| `line` | `ko-run-line` | :723, :865, :1398 |
| `chev` | `ko-run-mark` | :728; new in `run()` :874-878 (`line.insertBefore(mark, summary)`); `bareRun` has none |
| `bang`, `bang quiet` | `ko-run-mark ko-run-mark-bang`, with `ko-run-mark-quiet` | `commandRun` update |
| `sum` | `ko-run-summary` | :723, :865 |
| `steps`; `out` of a command | `ko-run-steps` | :876; :1402 |
| `detail` | `ko-run-body` | :726 |
| `open` (the default of `fold`, :703) | `ko-run-open` | `fold` :703-720 and each reader of `.open` (rhythm CSS, `reconcileWorking`, tests) |
| `name`, `cmd`, `path` | `ko-run-name`, `ko-run-command`, `ko-run-path` | `patchStep` :781-785, `stepMarks` :725, `commandRun` |
| `err` | `ko-run-error` | :766, :781, :791, :821, `commandRun` |
| `time` of a run, a step, a command; the notice's `time`; the span in `message-time` | `ko-time` | :768, :991, `messageTime` :1081 |
| `pre` of a step's result, of a command, of a job step | `ko-run-output` | `stepDetail` :742-749, `commandRun` :1402 |
| `diff`, `h`, `l`, `add`, `del` | `ko-diff-lines`, `ko-diff-head`, `ko-diff-line`, `ko-diff-add`, `ko-diff-del`; `ctx` has no class; the `g` span goes and the sign is the line's first character | `stepDetail` :744-745 |
| `nrow` look, `tx`, levels | `ko-notice`, `ko-notice-text`, `ko-notice-warning`, `ko-notice-error` | `noticeRow` :976-995 (rewritten, below) |
| the session's `kv` grid | `ko-facts` with `ko-fact-key` | `commandNotice` :1001 |
| `dots`, its `i` children | `ko-dots`, `span` children | `koa/page/working.ts:4-6` |
| `prose` | `ko-prose` | `prose` :283; `agent-body prose` :741; `think prose` :801; `bd prose` :986 |
| `user` look | `ko-band ko-band-tint-accent ko-band-bar-accent ko-band-width-measure`, and the hook `user` | `renderItem` :1140 (`'msg ' + item.kind`) |
| `who`, `who gone` | `ko-mention` (an `a`; a `span` when gone) | `who` :210, `linkNames` :217 |
| `path-open` | `ko-path`, and the hook `path-open` | `decoratePaths` :254 |
| `ann-opt`, `sel` | `ko-option`, `aria-pressed="true"` | `annotations.ts:9`, `:41` |
| `button.more` | `ko-more` | `foldFence` :356 |
| `#older` | `ko-text-button ko-load-row` | `page.html`, :1392 |

**Changes that are not a rename** (the rulings, list B):

- `noticeRow` (:976-995) by content:
  - text or Markdown: `div.nrow` with `div.ko-notice` (text, then
    `ko-time`). The text wraps; it is not cut. A source of more
    than 3 lines gets `ko-notice-clamp` and a `ko-more` row "Show N
    more lines" (N = the source's lines less 3) that removes the
    clamp. So the cut-and-open of a long single line goes: delete
    `fits`, `fitPending` and their frame block (:95, :149, :349,
    :368, :412-417, :992, :1227, :1377).
  - `/session`: the notice line, then `ko-facts` under it, always
    shown (no fold).
  - `/export`: the notice line with the path as `ko-path`.
  - a summary (compacted, branch): a `ko-run` with a mark, the lead
    and the first line as the summary, the time, and the paragraphs
    in `ko-run-body`.
  - a running compaction: a `ko-run` line with the dots at the
    summary's start and no body; cancelled and failed: notice
    lines.
- `messageTime` (:1078-1095): the node is `time.message-time`
  with a `span.ko-time`; today's two places stay (in the first
  paragraph at the right; on its own line before another block).
- The user row: its children go into the band; `margin-inline` of
  minus `--side` in `transcript.css` takes the band to the pane's
  edge. Attached paths (:1147) are `code.ko-path` lines in the band,
  with no `href`; when `state.pathEditor` is set they go through
  `decoratePaths` (:254), as a path in a reply.
- `foldFence`: `pre.folded` keeps its limit in koa's sheet as
  `calc(var(--fold) * var(--lh-code))`.
- Delete the language label (:313 and `pre .lang`).
- A shell command (`commandRun` :1397-1445): running, the accent
  "!", the command, the dots, the time; ended, the command in the
  text colour and the time; failed, `ko-run-error` on the command;
  quiet, the faint "!". The output is open by default with the 12
  lines of `ko-run-output`; folded, the count of lines at the
  right in the faint tone.
- An open agent step and a job step: the body in `ko-run-body` in
  the text colour; a job's output in `ko-run-output`. The cwd,
  omitted and log lines keep the hooks `kv`, `delta`, `note`, `ft`
  with one faint code-font rule in koa's sheet.
- The unread line is the row's `::after`: `measure()` :485 and :494,
  the stub at `koa-dom.test.ts:251` and `driver.ts:651` read
  `'::after'`. The library has no sheet for it; it stays in koa's
  sheet (1 px accent, from the mark column to 12 right of the text,
  no label, no height).
- The scrollbar: `#scroll{scrollbar-width:thin;scrollbar-color:var(--line-color) transparent}`;
  the gutter as today.
- Images do not change in U3 (U6).

**CSS.** `page.css` imports `prose.css`, `run-line.css`,
`diff-lines.css`, `dots.css`, `facts.css`, `time.css`,
`load-row.css` (band and notice-line are there from U2) and the new
`koa/page/transcript.css` after them, so koa's rules win at equal
weight.

- Delete from `page.css`: :18-19 (prose, dots), :21 (folded fence),
  :23-25 (user, run, steps, think, diff, cmdrun), :121-127 (preview
  hover, agent, who, path, user links), :129-142 (options, run
  line), :146-171 (run line height, notices), :174, :176 (unread),
  :207-208 (message time), and `#older` of :30.
- Move to `transcript.css`, on the tokens: :17 (`#scroll`,
  `#transcript`, with its padding in design px), the `#transcript`
  part of the narrow rule (`@media(max-width:750px)`, top padding
  10) as `@container (width < calc(750em / 13))` in design px (the
  `.viewing` paddings stay in `page.css` until U6), :20 and :22 (hold,
  grow, reveal), :143-145 (`#items` rows and `data-rhythm`: 14 and
  2 design px), :172-173, the ending row (`#tail-slot` and
  `.ko-run:not(.step) > .ko-run-line`, both `height: var(--lh-ui)`,
  so a run that takes the slot's place changes no height), the
  fold, the hooks' rules named above, `.thumbs` (:119) as it is,
  and the job's view (:185-198) as it is.
- The legacy variables of `page.css:15` (`--pad`, `--size`,
  `--muted`, `--faint`, `--hair`, `--hair2`, `--well`, `--well2`,
  `--prose`, `--side-pad`) stay in U3: the rules of the question,
  the exit, the sessions card, the picker, the completion, the
  chips, the open image, the path bar and the job (:33-118, :120,
  :178-205) still read them. U3 removes every use by the
  transcript. The last of U4 to U6 that removes a reader deletes
  the variable.
- Missing in the library (report; do not invent): a hover
  underline for a path that is not an `a` (`code.ko-path`); the
  unread line; the indent and tone of open thinking beyond
  `ko-run-body`; the options' controls after a question (`ann-ctl`:
  a margin and the .92 size).

**Tests.** Node: the rename; the run line's mark in the expected
children; the notice tests on the new forms (the fold tests of a
cut line go; a 5-line notice shows "Show 2 more lines"); the dots'
`span` children. `make -C koa check` before any visual run.

**Visual.** References that change: all of `WorkedRun`,
`EndingRow`, `RevealTail`, `ThinkingCaret`, `UnreadGap`,
`BangTail`, `RunStepsTransitions`, `Dots`, `Notices`,
`CommandsNarrow`, `Agents`, `Exit`, `Paths`, `UserMarkdown`,
`Reveal`, `ThinkingMarkdown`, `Questions`; `MockupStates`
(user-well, stream, lines, details); `NarrowStates`; `Bang` (the
command captures); `Controls` (toast-*); `Media` and `Attachments`
(the user row round the images); `Latest` (latest-divider);
`SubagentView`; `SendToTop` and `Rhythm` keep their assertions and
must pass. New captures for mockup states 1, 2, 8, 18 and 19, light
and dark, and 1 at 400. `followMonitor` and the ending-row checks of
`EndingRow` are the gate that a run in the slot's place changes no
height.

### U4: popups (approved), and the follow fix

Written against HEAD 31a0cf911 (U3). Line numbers are of that tree.

**The library.** `webview/ui/popup.tsx` (`Popup`, `Anchor`):
absolute in its offset parent, places itself, closes on Escape and
on a pointer outside it (listeners on its `ownerDocument` while it
is open). `popup.css` also dresses every CodeMirror tooltip
(`.ko-ui .cm-tooltip`: edge, square, page colour). `cursor-row.css`:
`ko-row`, `ko-row-fill`, `ko-row-check`, `ko-row-name`,
`ko-row-info`, `ko-row-tag`, `ko-row-group`, `ko-match`.
`webview/ui/list.tsx` (`List`) and `list-key.ts`. `page.css` imports
`popup.css`, `cursor-row.css`, `list.css`.

**Completion** (5a, 5b, 21), `koa/page/complete.ts`:

- :155-162 `tooltipSpace`: delete the slot box of U3's fix and the
  three `--complete-*` properties. It returns
  `{ left: 8, right: innerWidth - 8, top: 0, bottom: innerHeight }`
  (the pane less the inset; read the inset from the computed
  `--popup-inset` of the layer through a real property, not a
  literal, if the scale check fails at 16 px).
- :163 `tooltipClass`: `'koa-complete'` and `' sh'` stay as hooks;
  do not add `ko-popup` (its margin and text indent are for the
  React Popup's own placement). `optionClass` adds
  `ko-row ko-row-fill`; CodeMirror sets `aria-selected="true"` on
  the marked `li`.
- The kind tag (:164-170) gets `ko-row-tag`; "… N more" (:143-147),
  the pending row (:148-152) and "no completions" (:29-33) get
  `ko-row-group` (rows that the keys skip, as today).
- `page.css:98-117`: delete :99-100 (the forced box and position),
  the surface of :101, the radius and fill of :103-104, both hint
  lines (:114, :117) and :110 (`.sh` position). Keep, on the tokens:
  the list's limit of 8 rows (`max-height: calc(var(--h-row) * 8)`),
  the row's height and inset (`height: var(--h-row); padding: 0
  var(--popup-row-inset)`), the label in the code font, the detail
  as `ko-row-info`'s look, the directory's "/". New:
  `.koa-complete.cm-tooltip-above{translate:0 calc(var(--popup-gap) * -1)}`,
  `.koa-complete.cm-tooltip-below{translate:0 var(--popup-gap)}`,
  `margin-inline-start: calc(-1px - var(--popup-row-inset))`, so the
  rows' text is at the token's x; the matched text
  (`.cm-completionMatchedText`) in the accent colour with weight
  400; `.sh` only sets the code font on the rows.
- Check in WebKit, do not assume: CodeMirror keeps the tooltip at
  the completion's `from` while the token grows; it flips under the
  line when there is no room over it; it stays inside the space at
  the pane's right edge.

**Pickers** (17a, 17b), new `koa/page/picker.tsx`:

```ts
export type Choice = { kind: 'model'; id: string; provider: string } | { kind: 'thinking'; id: ThinkingLevel };
export type Picker = { kind: 'model' | 'thinking'; choices: readonly Choice[]; current: readonly number[]; anchor: Anchor; search: string };
export function mountPicker(host: HTMLElement, choose: (choice: Choice) => void, close: () => void): (picker: Picker | undefined) => void
```

- The view: `Popup` with a `List from="top"`; a row is
  `ko-row-check` ("✓" for the value in use), `ko-row-name` in the
  code font, and for a model the provider as `ko-row-tag`. The
  levels inside the model's list (when `#thinking` is hidden, under
  540) follow a `ko-row-group` row "Thinking". `List` has no row
  that the keys skip yet: the label waits for a `group` prop of
  `List` (the designer's file), and until then the combined list
  has no label. `current` holds the indexes in use (the model, and
  the level when both are in one list); each has the check. No title row and no
  hint row. The marked row and the typed filter are the component's
  state: a printable key adds to the filter, Backspace removes; the
  filter matches `provider/id` without case, as `page.ts:1623-1626`
  does for `search`.
- `#picker` (`page.html:8`) is the host: a fixed layer over the
  pane with no pointer events of its own, so the Popup's offset
  parent is the pane.
- `page.ts`: `picker()` (:1608-1642) keeps the guards, the fetch of
  `/models`, the choices and the two requests (`/model`,
  `/thinking`), and renders `{ kind, choices, current, anchor,
  search }`; its DOM, `cursor` use, `host.onkeydown` and the hint go.
  `positionPicker` (:1601) becomes the anchor: the word's box
  (`left`, `top`, `bottom` of `#model` or `#thinking`). `closePicker`
  (:1600) renders `undefined` and gives the focus back. Keep
  `pickerButton` as the "a picker is open" fact that the key
  handler (:2341-2355) and `focusComposer` (:2267) read; delete the
  picker part of the `pointerdown` listener (:2355): the Popup
  closes itself. The class `pick` on the word goes.
  The Popup closes on a pointerdown outside it, also on its own
  word, and the click would then open it again. So `Dock` gains
  `picking: 'model' | 'thinking' | undefined`, and the word of the
  open picker stops its pointerdown (`stopPropagation`, only while
  it is open); the click then closes through `picker()`'s toggle.
  When the word has no box (hidden under 340), the anchor is the
  draft slot's box, as today's fallback to the field.
- `page.css:78-84` (`.picker`) is deleted; the foot's word has no
  hover fill (TextButton's rule).
- The path bar's menu (`openBarMenu` :1816, `page.css:132-133`) is
  not changed in U4: PathRow owns it in U6.

**Tests.** Node: the harness gives
`mountPicker: () => picker => { shown = picker; }`; the picker
tests (`koa-dom.test.ts:433, 623, 1250, 1272, 1446, 1930`) assert
the recorded `Picker` and call `choose` and `close`. Visual gate
(geometry and DOM, no recording): `Completion` and `BangCompletion`
with every change; the popup's bottom is `--popup-gap` over the
token's line; its rows' text x equals the token's x; it opens
under the line with no room; it does not move while the token
grows; the picker's rows' text x equals the word's x and its
bottom is `--popup-gap` over the word.

References that change (section 10): `Completion`,
`BangCompletion`, `Controls` (picker-model, picker-thinking),
`NarrowControls` (narrow-picker-model), `ComposerFootResponsive`
(foot-responsive-374-picker). New captures for 5a, 5b, 17a, 17b, 21.

**The follow fix** (a user-found fault; section 3, "Following at the
scroller's end"). Fail-first, in this unit.

### U5: sessions as a page (approved: 13c, the composer is the search, the list from the bottom)

Written against HEAD 8bd0d400b (U4). Line numbers are of that tree.
The rule: `app/design/koa2/NOTES.md`, "Sessions are a page, with
search", and the rulings (Dock C, "Sessions"). Today's words stand.

**Today** (`koa/page/page.ts`): the card's nodes :2050-2056
(`sessionSearch`, `sessionResults`, `sessionCard`, `sessionHints`,
the scope buttons); the state :2057-2060; `closeSessions` :2092;
`renderSessions` :2099-2124; the listeners :2125-2126;
`openSessions` :2127-2159; `chooseSession` :2160-2166;
`sessionCommand` :2167-2191 (the confirm); readers of
`sessionPicker`: `composerBlocked` :198, `focusComposer` :2265, the
key handler :2339-2348. The card's CSS: `page.css:38-55`. The host
`#session-picker` is in the hidden holder of `page.html` and is a
legacy slot of the dock.

**New file `koa/page/sessions.tsx`**, on the pattern of
`picker.tsx:53-56`:

```ts
export type Marked = readonly { text: string; match: boolean }[];
export type SessionLine = { path: string; name: Marked; first: Marked; directory: Marked; count: number; time: string; current: boolean };
export type Sessions =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'list'; rows: readonly SessionLine[]; marked: number; query: string; scope: SessionScope };
export function mountSessions(host: HTMLElement, actions: { open(index: number): void; mark(index: number): void; retry(): void; close(): void }): (sessions: Sessions | undefined, root: string) => void
```

- The host is a new `<div id="sessions" hidden>` after `#scroll` in
  `page.html`: absolute, from the pane's top to the dock's top
  (`bottom: var(--dock-h)`), on the page's colour. It covers the
  transcript and does not touch its scroller, so the scroll state
  needs no change and the transcript is at its place on the return.
- The view, top to bottom: `PathRow` with
  `crumbs={[{ label: root, onClick: close }, { label: 'Sessions' }]}`
  and `onBack={close}` (`root` is `'@' + state.view.path[0].name`);
  then a scroller that holds `List from="bottom"`, pushed to the
  bottom with an auto top margin; an effect puts the scroller at its
  end when the rows or the query change, so the view of a long list
  starts at its bottom. The layer and the path row span the pane;
  the list's content has the measure (`max-width: var(--measure)`,
  `padding-inline: var(--side)`), as the band under it.
- `List` gets `rows` with the best match FIRST: with
  `from="bottom"` the first row is the lowest (`list.css`
  column-reverse), and `listKey` gives ↑ = the next index. `row` is
  `span.ko-columns` with five cells: the name (and a faint
  "current" word after it), the first message, the directory, the
  count of messages (faint), the time (`ko-time`). `--ko-columns`
  is set in koa's sheet in design px (230, 1fr, 150, auto, auto).
  The matched text is wrapped in `span.ko-match`. No group rows.
- `loading`: `ko-dots` at the list's place, at the bottom. `error`:
  `ko-notice ko-notice-error` with the message, and a `TextButton`
  "Try again". An empty list: one `ko-empty` line with today's
  words ("no match"; "no sessions in this folder"); the hint
  "⇥ all folders" goes (no hint lines).
- Under 560 (koa's sheet, the container query of the tokens): a row
  is two lines, the name and the time, then the first message; the
  directory shows only in the "all" scope, before the first
  message; the count hides.

**`page.ts`**

- `sessionPicker` becomes
  `'closed' | 'loading' | 'list' | 'error' | 'switching' | 'confirm'`
  (`filtered` and `empty` are facts of the list).
- Delete :2050-2056, the DOM of `renderSessions`, the listeners
  :2125-2126, `sessionHost.onkeydown` of `openSessions` (:2136-2143),
  `sessionCursor`, and `page.css:38-55` but the rules that the
  confirm's `.dialog` still reads. `sessionHost` stays for the
  confirm only (U6).
- `renderSessions` becomes `sessionsModel(): Sessions`: the query is
  `editor.text().trim()` in lower case. The match is today's
  (:2103-2107): the query's letters in order, without case, inside
  one field; the fields are now three: the name, the first message
  and the directory. A row shows when one field matches. Today's
  code gives no score: the rows keep the order of the scan, the
  newest first, with and without a query; that order stays, so the
  newest match is the lowest row. In each field that matches, the
  matched letters are in `span.ko-match` (neighbours joined in one
  span); `SessionLine`'s three texts are then lists of
  `{ text: string; match: boolean }`. `marked`: 0 after each change
  of the query; with an empty query, the first row that is not the
  present session, as today (:2122). Return on the present session
  does nothing, as today.
- The draft is the search. On open: keep `editor.text()` in a
  variable, `editor.plain(true)`, clear the editor, focus it. The
  editor's `input` handler (:191) also renders the sessions. On
  close: `editor.plain(false)`, put the text back. The placeholder
  (:1481) is "Search sessions…" while the list shows. The chips are
  hidden, not removed.
- `composerBlocked` (:198) and `focusComposer` (:2265) block only
  for `switching` and `confirm`. In the key handler (:2339-2348)
  the list state counts as an open composer (a printable key goes
  to the editor).
- Keys: one `keydown` listener on `document` in the capture phase,
  added at open and removed at close. ↑, ↓, Home, End through
  `listKey(key, marked, rows.length, 'bottom')`; Tab changes the
  scope (`openSessions` with the other scope); Return opens the
  marked row; Escape clears a search, and with an empty search
  closes. Each handled key gets `preventDefault` and
  `stopImmediatePropagation`, so CodeMirror, the page's Enter and
  the Escape of a running turn do not see it.
- `openSessions`: its fetch and the cache by scope stay (:2145-2158);
  it renders through `mountSessions`. `chooseSession` and
  `sessionCommand` keep their logic; the confirm keeps today's card
  until U6.

**`composer.ts`**: one new method `plain(value: boolean)`. While it
is set, the `mode` field (:29-32) is undefined, so a search that
starts with "!" is plain text, and the completion source and
`shellTab` (`complete.ts`) return nothing, so "/" and "@" open no
popup. One state effect makes the field read the flag again.

**`dock.tsx`**: `Dock` gains
`sessions: { shown: number; total: number; scope: SessionScope } | undefined`.
While it is set, the band's first row is "N of M sessions" at the
left and `ToggleWords` ("this folder", "all") at the right
(`DockActions.scope(scope)`), and the Latest row and the
attachments are hidden. `page.css` imports `path-row.css`,
`toggle-words.css`.

**Tests.** Node: the harness gives
`mountSessions: () => sessions => { shown = sessions; }`. Rewrite
on the recorded model: `koa-dom.test.ts:725` (Escape: clears, then
closes, focus in the composer; Return opens), `:753` (the filter,
the order, the draft's return on a switch), `:803` (loading has no
stale rows; a cached scope does not scan again). `:739`, `:789`,
`:824` (the confirm) do not change. New: a search that starts with
"!", "/" or "@" gives no bash mode and no completion request; ↑
moves to the next match and stops at the last. Visual gate (no
recording): `Sessions` (the best match is the lowest row and stands
on the band; a long list starts at its bottom; the two-line row
under 560), and `Completion` and `BangCompletion` with every
change, because the composer changes.

References that change (section 10): all of `Sessions` but
sessions-confirm; new captures for 13c with a search, with no
match, with an empty search, loading, and at 400.

### U6: the proposals (awaiting user)

Written against HEAD c0897b8cb (U5). Line numbers are of that tree.
The rule for each part: `app/design/koa2/NOTES.md`, "The other parts
in this look", and the rulings (Dock C, Components A). Today's words
stand. Each part is a separate change inside the unit, so the user's
answer to one does not hold the others.

| Part | Today | On the library |
| --- | --- | --- |
| The band's bar by state | `dockModel` `page.ts:2076` (`bar: 'accent' \| 'none'`), `dock.tsx:16` | `Dock.bar: 'accent' \| 'warning' \| 'error' \| 'none'`, the `Band`'s `bar` prop |
| The question (4a, 4b) | `dialogs()` :1498-1552, `button` :1487, `cursor` :1493; `page.css:33, 40-65` | new `koa/page/question.tsx`: `List from="top"`, `LineField`, `TextButton` |
| The confirm of a session switch | `sessionCommand` :2174-2198 (a card in `#session-picker`) | the same `question.tsx` |
| pi exited (7) | `exited()` :1587-1603; `page.css:72-80` | new `koa/page/exit.tsx`: text and `TextButton`s |
| Chips (14) | `koa/page/attach.ts` (`create`, `render`); `page.css:99` | `Chip` |
| Images (14) | `thumbnails` :643-680; `transcript.css:49` | `image.css` classes on the engine's nodes |
| The open image (15) | `koa/page/preview.ts` (`.lightbox`); `page.css:100` | `Overlay` |
| The path row (6) | `renderBar` :1836, `drawBar` :1792, `layoutBar` :1823, `openBarMenu` :1816, `closeBarMenu` :1787; `#bar`, `#bar-menu`; `page.css:106-112` | `PathRow` with `onBack` and `onMore`, and a `Popup` for the cut names |
| The job's view (16) | `koa/page/job.ts` (`drawHeader`, `drawFoot`, `drawEnd`, `drawOlder`), `#jobfoot` in `page.html`; `page.css:113-115`, the job rules of `transcript.css` | the foot in `Dock` (`FootCells`, `TextButton`); head and output stay the engine's DOM on `facts.css`, `run-line.css`, `load-row.css` |

**The bar.** `dockModel`: `error` when `hasFailed()`; `warning`
while `state.dialogs.length` or the confirm shows; `accent` with the
keys or a drop; else `none`; `none` in a job's view and while
editing. The draft under a question or an exit is at 45%
(`ko-band-off` on the draft's part, not on the question).

**The question.** `mountQuestion(host, actions)(question)` in the
band, over the draft:

```ts
export type Question = { id: string; title: string; detail?: string; expires?: number; queued?: { count: number; next: string }; whilePending: 'locked' | 'cancel' }
  & ({ method: 'select'; options: readonly string[] } | { method: 'confirm' | 'close' } | { method: 'input'; placeholder: string } | { method: 'editor'; prefill: string });
export function mountQuestion(host: HTMLElement, actions: { answer(id: string, value: { cancelled: true } | { confirmed: true } | { value: string }): Promise<boolean> }): (question: Question | undefined) => void
```

`whilePending` says what the question permits while its answer is
in flight: `locked` (an extension's dialog: both actions off, as
today) or `cancel` (the session confirm: Cancel and Escape still
cancel, which aborts the held request, as today). The pending fact
is the component's state; one `answer` action serves both, and the
page routes by the id.

The title at 600; the detail in the secondary tone; for a timed
question the seconds left as faint code-font text at the title's
right, no burning line; the options as a `List` (the digit in a
fixed slot; the marked option has the cursor's lines over the
band's width); `input` is a `LineField`; `editor` is the answer of
several lines, to 6 lines (see "missing" below); Cancel and the main
action are `TextButton`s with today's words (Select, Submit, Yes,
No, Close, Cancel) and the key's mark as faint code-font text after
the word; "+N queued · title" is a faint row under it. The marked
option and the typed answer are the component's state; the keys are
today's (:1543-1549). Delete `dialogs()`'s DOM, `button`, `cursor`
and `page.css:33, 40-65`. The confirm becomes a `Question` of method
`confirm` with its two texts (:2196) and "Switch"; `#session-picker`
leaves the page.

**pi exited.** `mountExit(host, start)(exit)`,
`Exit = { at: string; message: string; fresh: boolean }`: the title
"koa could not start the agent" in the error colour at 600, the time
at the right (faint), the message in the code font with the 140 cap
and its own scroll, "No session file was saved…" as a secondary
line, "Start again" as the main `TextButton`. Delete `exited()`'s
DOM and `page.css:72-83`.

**Chips.** `attach.ts` keeps its state machine and its uploads; its
`create`/`render` DOM becomes one render of `Chip`s into
`#attachments` (`mountChips(host)(chips)`, each
`{ key, icon: 'file' | 'pending' | { image: string }, name, detail, tone, open?, remove }`).
Refused: the name and the reason in the error colour. Uploading:
the dots in the size's place. The notice line beside the chips
stays.

**Images.** `thumbnails` writes `ko-image` on the button, with
`ko-image-loading` until the image loads; the `.sz` node goes (no
hover label); a gone image keeps its reserved box and shows today's
words "Image unavailable" as `ko-image-gone` text. The box sizes
(`--w`, `--r`, the 118 x 78 fallback) stay: a row is sized once.

**The open image.** `preview.ts` renders `Overlay` into a host of
its own with the image and one `ko-overlay-caption`: the name and
the size in px, with today's "click or ⎋ to close" (today's words;
the bytes are not known to the page). Only in browser mode: under
Kido `window.ko.preview` shows it.

**The path row.** A host `#path` replaces `#bar` and `#bar-menu`.
`renderBar` gives `crumbs` (each ancestor with `onClick: viewTo`,
the last without), `onBack` (the parent's view) and `onMore`, which
opens a `Popup` at the "…" word with the cut names as
`ko-row ko-row-fill` rows. `drawBar`, `layoutBar`, `openBarMenu`,
`closeBarMenu`, the `cap`/`shrink`/`noback` classes and their
`ResizeObserver` part (`resized`) go: `PathRow` measures and cuts
itself. A job's last name has no "@". `.viewing #transcript` takes
`--h-path` plus 14 design px plus the inset as its top padding (the
scroll's `lead` reads it; 10 under 750 as today). The sessions page
keeps its own `PathRow`.

**The job's view.** `Dock` gains
`job: { word: string; tone: 'ok' | 'error' | 'rest'; dot: boolean; time: string; count: string; act: 'Stop' | 'Clear' | undefined } | undefined`
(it replaces `job: boolean`); `job.ts` loses its `foot` argument and
`drawFoot` returns that record through a `foot(record)` callback.
The band shows `FootCells` (the green dot while it runs and no dot
when it ended; the word in the ok or the error tone; the time; the
count) and the action as a `TextButton` (Stop in the error colour),
with no bar. The head: the name at 600 with "service" as plain
secondary text; the command in the code font after a faint "$ ";
the facts as `ko-facts`; "Load earlier output · N on disk" as a
`ko-load-row`; the output and its escape-code colours as today.
`#jobfoot` leaves `page.html`.

**Delete at the end of U6.** The hidden holder of `page.html` and
`DockSlots.legacy`; the legacy variables of `page.css:30`
(`--side-pad`, `--pad`, `--size`, `--muted`, `--faint`, `--hair`,
`--hair2`, `--well`, `--well2`, `--prose`) with their last readers
in `page.css` and `transcript.css` (the thumbs and the job rules);
`body`'s font becomes `var(--fs-ui)/var(--lh-ui)`; `.btn`, `.k`,
`.dialogs`, `.composer`, `.field`, `.exited`, `.lightbox`, `.bar`,
`.bar-menu`, `.jfoot`, `.jhd` rules.

**Missing in the library** (report; a minimal rule in koa's sheet
from the rulings until the designer adds it): `LineField` is one
line (the `editor` answer needs several lines, to 6); `Chip`'s
`detail` is a string (the uploading dots need a node); the digit
slot of an option; the job's dot.

**Tests.** Node: the harness gives recorders for `mountQuestion`,
`mountExit`, `mountChips`; the tests of dialogs
(`koa-dom.test.ts:447, 614, 1094, 1171, 1233, 1315, 1555, 1560,
1597, 2903`), the exit (:1613), the confirm (:765, 819, 835, 867),
the chips (:119, 515, 1002, 1026, 2576), the path row (:3358, 3385)
and the job's foot (:3704) assert the models and call the actions.
The lightbox (:2382) and the thumbnails (:2405) keep their
behaviour. Visual gate, no recording: `Dialogs`, `Failed`,
`Sessions` (sessions-confirm), `Media`, `Attachments`, `Lightbox`,
`SubagentView`, `ViewBar`, `Jobs`, `ComposerFootStates`; and
`Completion`, `BangCompletion`, `SendToTop` (the path row changes
the scroll's `lead`), `EndingRow`.

References that change (section 10): the fixtures above; new
captures for 4a, 4b, 6, 7, 14, 15, 16, light and dark.

**The demo shows every proposal.** Each row is reachable in a real
koa and in the replay (`koa/testdata/replay.ts <module> <method>
<dir>`):

| Proposal | Real koa | Replay scenario |
| --- | --- | --- |
| Bar: accent, none | focus the pane, then another pane | `transcript` |
| Bar: warning; the question with options, a text answer, a timed one | `/resume` while a turn runs (the confirm); an extension's dialog | `dialogs` (`testKoaWebviewDialogs`) |
| Bar: error; pi exited | `koa --pi /nonexistent` | `failed` (`Failed`) |
| Images in a message and a step; a gone image | paste an image and send; ask the agent to read an image | `media` (`Media`) |
| Chips: ready, uploading, refused | paste or drop files; a `!` draft with a file | `attachments` (`Attachments`) |
| The open image | `koa --browser`, click an image | `lightbox` (`testKoaWebviewLightbox`) |
| The path row; cut names and the "…" popup | open a subagent's view, and a subagent of a subagent in a narrow pane | `views` (`SubagentView`, `ViewBar`) |
| The job's view: running, ended, service | start an `async_bash` job, then "open" on its row | `jobs` (`Jobs`) |

### Docs (the manager writes them)

- docs/design-koa.md: "The scroll contract" (modes, the send, the
  room, Latest, unread, the three invariants); the page's structure
  (engine, shell modules, slots); "Release" and the build (the
  library is bundled; the size numbers).
- docs/dev-koa.md is not edited by this plan's agents; its owner
  adds `webview/ui/` to "Source layout" and the test boundary of a
  shell part.
- docs/design-webview.md or a new docs/design-webview-ui.md: the
  library's rules of section 2.
- docs/build.md: `webview/ui/` and its lockfile.

## 6. Components that the catalogue did not list

The designer ruled on each one in `app/design/koa2/NOTES.md`,
"Rulings on the build's inventory", list A. That section is the
rule; this table only gives the unit. The designer writes the
library's files, so each ruling becomes a file or a variant there.

| Ruling | Form | Unit |
| --- | --- | --- |
| Band row (a queued row) | Band with one line | U2 |
| Alert line | NoticeLine, error tone, in the band over the draft; 3 lines, then cut, the whole text in its tooltip | U2 |
| Timed question | the seconds as faint code-font text at the title's right; no line | U6 |
| Text area | LineField of several lines, to 6 lines | U6 |
| Facts pairs | key faint, value text colour, 16 between pairs | U3 (`/session`), U6 (job) |
| Load row | TextButton line at the text edge | U3 |
| Message time | code font at 10, faint, at the measure's right | U3 |
| Mention, path link | styles of `prose.css` | U3 |
| PathRow's back mark, cut names, "…" Popup | PathRow | U5 (the row), U6 (the cut and the menu) |
| RunLine's "!" mark and dots | RunLine styles | U3 |
| Popup's row parts (check, tag, info, pending, group label) | `popup.css` | U4 |
| Match highlight | accent, no fill, no weight; also in completion | U4, U5 |
| Column row, empty line | List | U5 |
| Keyboard focus mark | rows: the cursor's lines; words: a 2 px accent underline; image, checkbox: a 2 px outline | each component, U0 |
| Image states | loading, gone, focus | U6 |

## 7. The rulings on the parts that the notes did not cover

`app/design/koa2/NOTES.md`, "Rulings on the build's inventory", lists
B to F, is the rule. First: **today's words and today's behaviour
stand**; the mockup's words are stand-ins. Each unit reads the
rulings of its parts there. The ones that change code beyond CSS:

U1 (scroll):

- A glide of more than two view heights is a jump: the position is
  written at once.
- A view at the end follows, however it came there by the user's
  scroll, "↓ Latest" or a pane that opens at the end.
- Unread: only content that came while the view was away from the
  sent turn, hidden or without the focus.
- No "· End" hint and no new key.
- A `!` command, and a slash command that puts a row into the
  transcript, go to the view's top as a sent message, with the room
  under the row (the user). A slash command with no row moves
  nothing (the designer's reading).

U2 (band):

- No status cell. Ctrl-G: the band at 45%, no word, the editor's
  name as the band's tooltip.
- The alert line moves from under the foot to the band, over the
  draft (`#error` becomes the slot of a NoticeLine there).
- A drop of files: the band's accent bar and one row "Drop to
  attach"; `Dock` gains `drop: boolean`; `.field.drop` goes.
- A queued row: "· N files" after its text, and a "×".
- The foot: the extension statuses are cells; the tokens are faint
  beside the percent; over 75% the meter's part has the warning
  colour.

U3 (transcript):

- No code language label: delete `page.ts:305-306` and `pre .lang`.
- A notice of several lines: over 3 lines it ends in "Show N more
  lines" (the fold of `noticeRow` becomes that row).
- `/session`: a NoticeLine with facts pairs. `/export`: a NoticeLine
  with a path link. Compaction: the RunLine, with the dots while it
  runs.
- A shell command and a job's output: 12 lines, then their own
  scroll (today 18em and 260 px); open by default; folded, the
  count of lines at the right.
- Attached paths of a user message are path links in the band.
- The scrollbar: thin, its thumb at 18%, no track.

U4 (popups): the matched text of completion is in the accent colour
with no weight change (today 600); the information rows stay and the
keys skip them.

U5 (sessions): loading shows the dots at the list's bottom; an error
is a line in the error tone with "Try again"; "current" is a faint
word; the count of messages is a column before the time; a search
that starts with "!", "/" or "@" is plain text (so the bang mode is
off too); under 560 a row is two lines, and the directory shows only
in the "all" scope.

U6: no hover label on an image (the `.sz` node of `thumbnails`
goes; the size is in the open image's caption); the confirm of a
session switch is a question in the band; a
question's key marks are faint code-font text after the word; the
exit's time, secondary line and 140 cap; a job's foot without a dot
when it ended; refused and uploading chips; hover and disabled looks
(45%).

Still open: the licence notices (section 8).

Narrow and browser mode keep today's rules: the foot's limits (540,
340, 200), the paddings under 750, and the side padding of 20 under
560.

## 8. Decisions, for the manager

Ruled by the designer (2026-12-10), and now part of the plan: no
status cell; content parts are CSS that the transcript wears; the
unread rule; a view at the end follows; the tones.

Still the planner's:

1. **Following is "at the scroller's end"** (U4's fix). The first
   rule, "a scroll starts following only when the room is 0", was
   the planner's and was the cause of a user-found fault.
2. **Draft and Prose hold no parser.** The library has no
   CodeMirror and no Markdown parser: kodiff's 3.5 MB cap.
3. **The scale also takes the measure, the paddings and the gaps**
   (720, 24, 14).
4. **Sessions keep today's match and order** (the manager's
   correction): letters in order, now over three fields; the scan's
   order, newest first; the code has no score.
5. **The send's HTTP answer starts the move, not the row.** The
   room is a position (`after`), so the answer and the row can come
   in any order, and a queued delivery never moves the view. The
   answer of a handled command says with `row` if it put a row.
6. **Licence notices**: kodiff writes `NOTICES.md` for its bundled
   packages; koa writes none for CodeMirror and `marked` today, and
   would add React. Not in this plan; for the top-level session.
7. **The cost of the tests**: each shell part's page tests are
   written again on its model when its unit converts it (about 100
   of 269 over U2, U4, U5 and U6), and U3 renames the transcript's
   classes in the tests. That is over the 15-minute box and is part
   of the decision for React and for the library's sheets.


## 9. Follow-ups after U1

1. **Streaming text shifts by about 1 px.** The user saw that text
   that streams in moves back and forth by 1 px or by a fraction of
   a pixel. The user does not require a repeatable test and doubts
   that one can reproduce it. After the units, diagnose it from the
   code and from measurements in a real WebKit run (for example the
   row tops and offsets logged in each frame during a replay), fix
   the cause found, and let the user confirm.
2. **An attached path with a space does not open.** `pathToken`
   (`koa/path-token.ts`) refuses whitespace, so an attached file whose
   path has a space shows as a path line but a click does not open
   it (today it is plain text, so nothing got worse in U3). A fix
   gives a known whole path a second entry with no token parsing, in
   `koa/path-token.ts` and the `/editor/path` route.

3. **A koa whose pi failed to start is `some_agent`.** It publishes its
   root with `app=koa` but has no `koa.session` (no session exists),
   so `ko_server/src/pane_kind.rs` classifies it as `SomeAgent`, not
   `KoaAgent`. It is still an agent pane. Whether such a koa should
   count as a koa agent (its sidebar row, `ko prompt`) is a design
   question for the user.

## 10. Visual references to record at the end

All koa visual references are recorded once, at the end of koa 2
(the user's decision). Until then `make -C koa visual` can report a
difference or a missing reference for these captures. Each unit adds
the fixtures that it changes:

- U0 and the library batches: `Catalogue/light`, `Catalogue/dark`,
  `Catalogue/overlay-light` (missing).
- U1: none (`SendToTop` has geometry checks only; the scroll
  captures compare equal).
- U2: `BandComposer` (work, work-400, edit; light and dark; missing),
  and the dock captures of `ShortStates`, `MockupStates`,
  `ComposerFootStates`, `ComposerFootResponsive`, `Bang`,
  `Attachments`, `Latest`, `Controls`, `NarrowControls`,
  `NarrowStates`, `Jobs`, `ComposerMarkdown` (differ).
- U3: `Transcript` (main, main-400, open, bang, ann, odd; light and
  dark; missing), and the transcript captures of `Dots`,
  `RevealTail`, `ThinkingCaret`, `UnreadGap`, `BangTail`, `WorkedRun`,
  `EndingRow`, `RunStepsTransitions`, `Bang`, `CommandsNarrow`,
  `MockupStates`, `Notices`, `Latest`, `NarrowStates`, `Controls`,
  `Exit`, `Agents`, `Paths`, `Media`, `Attachments`, `UserMarkdown`,
  `Reveal`, `ThinkingMarkdown`, `Questions`, `Sessions` (differ).
- U4: `Completion`, `BangCompletion`, `Controls`, `NarrowControls`,
  `ComposerFootResponsive` (differ, and their new picker and
  completion captures missing).
- U5: `Sessions` (differ, and its new captures missing: filtered,
  pick, search-empty, empty, no-match, loading, 400, narrow; light
  and dark).
- U6: `Dialogs`, `Sessions` (confirm), `Failed`, `Exit`, `Media`,
  `Attachments`, `Lightbox`, `ViewBar`, `SubagentView`, `Jobs`,
  `ComposerFootStates` (differ, and their new captures missing).
