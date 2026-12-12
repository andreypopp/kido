# kodiff: the page on the shared React library

Status: a plan. No unit is built. The user decided every question
(2026-12-12; section 8). No question is open.

The user decided: kodiff's page moves onto `webview/ui/`
(docs/design-koa.md, "The component library"), as koa's page did.
`@pierre/diffs` and `@pierre/trees` stay as they are. Behaviour and
keys do not change. The look changes only where the library's look
replaces kodiff's, and each such change is a decision for the user.

## Findings that change the question

1. **Headers and bands are not in a shadow root.** kodiff returns
   its header, comment band, composer and notice to the library,
   which appends them as light-DOM children of each
   `diffs-container` and shows them through a slot
   (`FileDiff.js`, `renderAnnotations` and
   `upsertHeaderSlotElement`). `kodiff/page/page.css` styles them
   today as plain page CSS. Only the library's own rows (lines,
   gutters, separators, the `+` button) and the tree's rows are in a
   shadow root, and kodiff styles those through `unsafeCSS`.
   Custom properties inherit into both. So no sheet of `webview/ui`
   needs a constructable copy or a `:host` form.
2. **React puts `page.js` over the cap** (section 3).
3. **Three token names collide.** `--code`, `--muted` and `--faint`
   are a font size and two colours in `kodiff/page/page.css`, and a
   font family and two percentages in `webview/ui/tokens.css`
   (section 4).
4. The library's React adapter (`@pierre/diffs/react`) exists, with
   a public `CodeView.setSlotCoordinator`. It publishes the mounted
   items after `onPostRender`, and `kodiff/page/view.ts` reads the
   header inside `onPostRender`. This plan does not use it.

## 1. Inventory

"Light" is the page's own DOM. "Slotted" is light DOM that the
virtualizer mounts and removes with its file. "Shadow" is the
library's DOM, which kodiff can only style and mark.

| Part | Today | Where | Component | Missing, or does not fit |
| --- | --- | --- | --- | --- |
| Page shell: two columns, the three presentations | `page/page.html:5-34`, `page/page.css:36,115-118`, `page/page.ts:454-496` | Light | None. `Page` is a one-column prose frame | Stays kodiff's. `body` takes the class `ko-ui` for the tokens. `ko-ui` sets `container-type`, so `body` becomes the containing block of the fixed parts; `body` has the pane's size, so no position changes |
| Source and totals | `page.html:8-11`, `page.css:119,131-133,181`, `page.ts:246-263,280` | Light | None | kodiff's markup on the tokens. The directory is cut at its start; no component does that |
| Column arrow | `page.html:9`, `page.css:120`, `page.ts:279,466-469` | Light | `TextButton` rest | Fits. Its `aria-label` changes with the state: `TextButton` has no label prop |
| Filter | `page.html:12-15`, `page.css:37,134-136,179`, `page.ts:274-276,507-509` | Light | `LineField` | No line at rest in kodiff ("Fewer surfaces"); `LineField` has an 18% line. No slot for the `/` hint. No way to focus it (`/`, Tab) or to read Escape and ArrowDown: no ref, no `id` |
| Tree rows, current file's bar, tree cursor, viewed mark, counts | `page/tree.ts:20-38,122-124`, `page.css:26,137` | Shadow (`@pierre/trees`) | `CursorRow` and `Count` have the same look, but no row can take a class | Stays `unsafeCSS` on the tokens |
| Foot: Comments, Split and Stacked, Wrap | `page.html:17-28`, `page.css:38-47,138-141`, `page.ts:303-320,497-501` | Light | `ToggleWords`, `Count` | Wrap and Comments are one word that is on or off; `ToggleWords` chooses one of several. Comments has an accent underline when on and is off without comments. The catalogue names `FootCells` here, but its code font at 10 is not the approved foot |
| Send split, "N sent to" summary | `page.html:26`, `page.css:49-51,143-146`, `page.ts:309-319` | Light | `FilledButton` (catalogue; not built) | Not built. Needs the arrow part, an off state for each part, and a fixed height shared with the foot's words |
| Send menu | `page.ts:294,363-406`, `page.css:53-61,177` | Light, in `#sidebar` (so in the dialog's layer while the tree floats) | `Popup` with `List` rows, or `ko-row` | `Popup` is `role="dialog"`; kodiff's is `menu` with `menuitem` rows. `Popup` puts its rows' text at the anchor's left; kodiff aligns the menu's right edge to the arrow. `Popup` closes on a press outside; kodiff's menu does not, and a press on the arrow would close it and the click would open it again. `Popup` adds its own Escape listener; kodiff's capture listener runs first and stops it. Group labels: `ko-row-group` fits |
| Toast | `page.html:18`, `page.css:85-87,128-130,160-163`, `page.ts:30-36,481-485` | Light; in the foot or in the tree button's surface | None. `NoticeLine` is near | A one-line slot of fixed height, drawn over the tree's last rows; only the message is cut; the action is a sibling. `NoticeLine` wraps and has margins |
| Floating tree | `page.html:32`, `page.css:121-123`, `page.ts:470-477,561-575,594-595` | Light; a native modal `dialog` that holds `#sidebar` | The catalogue names `Popup` | `Popup` stands at an anchor, is not modal and sizes to its content. kodiff needs the surface look (edge, shadow, square) without `Popup`'s placement, on a native `dialog` that makes the diff inert |
| Tree button and its surface | `page.html:33`, `page.css:124-127`, `page.ts:277-278` | Light, fixed | None | A floating surface that is not a `Popup`; rule 2 of the catalogue permits only `Popup`. The glyph is kodiff's |
| Keys card | `page.ts:512-560`, `page.css:94-107` | Light; a native modal `dialog` | `KeysCard` (not built) in `Overlay` | `Overlay` closes on a click whose target is the overlay; a drag from the card to the outside ends there. kodiff closes only when the press and the release are outside (`visual/keys.ts`, "keys card groups, columns and closing restore focus"). `Overlay` puts the focus on the first control; kodiff puts it on the card |
| Error pages | `page.ts:89-154`, `page.css:108-112` | Light | `TextButton` (Close) | The rest is kodiff's text on the tokens |
| File header | `page/view.ts:279-362,696-711`, `page.css:64-77,91-93,147-151,167-173,176,180` | Slotted | `TextButton` (Show), `Count`, Checkbox (catalogue: the native one; no sheet) | No header component: `PathRow` is a 26 high breadcrumb with a line. The fold chevron, the status slot, the path cut at its start, the comment glyph and the fold text's placement stay kodiff's |
| Comment band | `page/comments.ts:32-52`, `page.css:52,78-80,152-154,174` | Slotted | `Band` (no tint, no bar, pane width), `TextButton` | The accent bar is not the band's: it is on the library's gutter cell, so that it is one line with the range's bar (NOTES.md, "The band's bar is one line"). `Band`'s bar would be a second bar at the code column. `Band`'s text edge is `--side` (24); kodiff's is the code column (`--indent`, 18): kodiff sets `--side` on `#diff`. Edit and Delete are underlined; `TextButton` is not |
| Composer | `page/comments.ts:53-87`, `page.css:81-84,155-159,164-165` | Slotted | `Band`, `TextButton` rest and main | The textarea stays kodiff's: `LineField` has a line under it and a line limit, and no caret access. `Draft` is CodeMirror, which the bundle cannot take |
| Rename and binary notice | `view.ts:366-370`, `page.css:88-89` | Slotted | None | Text on the tokens |
| Gutter, `+` button, comment bars, range tint, cursor lines, split line, "unchanged" rows | `view.ts:210-270,522-588,631-687,1064-1070` | Shadow (`@pierre/diffs`) | None can apply | Stays `unsafeCSS` and `data-kodiff-*` marks, on the tokens |
| The one horizontal scroller, the spoken cursor row | `view.ts:31-40`, `page.html:30`, `page.css:43-44,90` | Light | None | Stay |

## 2. Headers and bands: React or DOM

Because of finding 1, the options are these.

- **A.** kodiff returns a container to the library and renders a
  React component into it, synchronously (`flushSync`), because
  `onPostRender` reads the header and the composer in the same
  call. One root for each container, or one root with a portal for
  each container. The library removes an element with no callback,
  so kodiff must find detached containers and unmount them. The
  composer's focus and caret restore (`comments.ts`, `prepare`)
  stays, because the library still makes the element again.
- **B.** kodiff's DOM builders stay and put the library's class
  names on their elements. `page/page.css` imports the library's
  sheets as plain page CSS: `tokens.css`, `band.css`,
  `text-button.css`, `count.css`, and the sheet that the designer
  adds for the checkbox, if any. None needs a `:host` form or
  `adoptedStyleSheets`. The shadow parts keep `unsafeCSS`.

### Measured

Playwright's WebKit, 1440 × 1000, three runs for each build; 40
`j`, 24 pages of scroll, 24 `J`. A step ends at the second animation
frame after it, as in unit 7's measurement, so 33 ms is two frames
and the resolution is one frame. The scripts and the prototype are
in `/tmp/kodiff-react-plan` (`bench.mjs`; a copy of `kodiff/` with
`page/header.tsx`). The prototype renders only the header through
React; the patch has no comments.

The 2,000-file patch of docs/design-kodiff.md, "Performance"
(2 headers mounted at a time):

| Build | First rows | `j` max | Scroll max | `J` max | One header |
| --- | --- | --- | --- | --- | --- |
| Today | 321 to 350 | 33 to 36 | 48 to 51 | 43 to 46 | |
| Today, with React in the bundle and not used | 335 to 349 | 33 to 34 | 49 to 51 | 45 to 47 | |
| A, one root for each header | 324 to 332 | 33 to 34 | 50 to 51 | 43 to 47 | 0.19 ms |
| A, one root with portals | 333 to 366 | 33 to 35 | 43 to 72 | 42 to 64 | 0.25 ms |

2,000 deleted files, which all start folded (75 headers mounted;
not a benchmark of the docs):

| Build | First rows | Scroll median | Scroll max | `J` max |
| --- | --- | --- | --- | --- |
| Today | 469 to 474 | 104 to 105 | 110 to 113 | 108 to 111 |
| A, one root for each header | 530 | 114 to 115 | 118 to 126 | 134 to 139 |
| A, one root with portals | 538 to 555 | 115 to 116 | 121 to 126 | 139 to 144 |

Read: on the docs' benchmark A shows no difference outside the
noise, and 222 KB more script does not show in the first rows. With
many headers in view, A costs about 10% of a scroll page and 12% of
the first rows. Today's build is already at the 50 ms limit on the
benchmark, and over it on the folded patch (section 8, item 9).

Not measured, estimated: B. It adds CSS rules only, so its times
are today's. A for bands and the composer: not prototyped; at 0.2 ms
each they cost less than the headers, but their risk is in the
focus and caret rules, not in time.

### Decision: B (the user)

- The header has no component in the library. With A, React would
  render kodiff's own markup, for a cost in the hot path and no
  shared code.
- A adds a lifecycle that the library does not give (unmount of
  removed elements), and puts `flushSync` inside the library's
  render frame.
- The no-jump rules of the composer and the save are pinned on the
  current DOM order of events; B does not touch it.
- B's risk is drift: kodiff writes by hand the markup that
  `band.tsx` and `text-button.tsx` render. One page check closes
  it: for each library component that kodiff builds as DOM, the
  page renders the React component once with the same properties
  and the check compares the two `outerHTML` strings.

The page's shell (the foot, the Send menu, the toast, the filter and
source block, the tree button, the keys card, the error pages) is
React: islands, each one root on a host element of
`page/page.html`, rendered with `flushSync` from the controller in
`page/page.ts`, as `koa/page/` does.

### The gate

Each unit runs `/tmp/kodiff-react-plan/bench.mjs` against its build
and against `main`'s build in the same session, three runs each, on
the docs' patch. The unit passes when, for first rows, `j` max and
scroll max, its median of the three runs is not more than one frame
(17 ms) over `main`'s median, and first rows stay under 1 s. An
absolute "scroll max ≤ 50 ms" cannot be the gate: today's build
measures 48 to 51. The unit that changes the slotted parts (unit 5)
also runs the folded patch, with the same rule. The script moves
into `kodiff/scripts/` in unit 1, so that the gate is repeatable;
it is not a stage of `make verify`.

## 3. Bundle

Measured with esbuild's metafile, minified, target `safari26`:

| | Bytes |
| --- | --- |
| `page.js` today | 3,303,464 |
| The cap | 3,500,000 |
| `react-dom` | 209,857 |
| `react` | 8,482 |
| `scheduler` | 3,714 |
| `Band`, `TextButton`, `ToggleWords`, `FootCells`, `LineField`, `Popup`, `Overlay`, `List` together | 7,333 |
| `page.js` with React and the prototype header | 3,529,783 |

Estimated: the components not built yet (`FilledButton`,
`KeysCard`, the toast) add 3 to 6 KB; kodiff's own code changes
little, because JSX replaces DOM calls. So the expected `page.js`
is about 3.54 MB: 40 KB over the cap. Gzip, for information:
548,001 to 618,297 bytes. The library's sheets add about 8 KB to
`page.css`, which has no cap.

The largest inputs today are the grammars (`@shikijs/langs`,
2,202,777 bytes; `cpp` with `cpp-macro` is 785,482 of them),
`@pierre/diffs` (535,108) and `@pierre/trees` (226,502).

Build changes (unit 1): `kodiff/bundle.ts` resolves `react` and
`react-dom` to `webview/ui/node_modules` (koa's aliases), sets
`jsx: "automatic"`, and replaces the "names react" check with two:
no input under `@pierre/diffs/dist/react/`, and every `react` or
`react-dom` input is under `webview/ui/node_modules` (one copy).
`kodiff/Makefile` depends on `webview/ui`'s lockfile stamp and
files, as `koa/Makefile` does. `kodiff/page/tsconfig.json` takes
koa's `paths` and `jsx`. `koa/scripts/lint.py` adds
`kodiff/page/*.tsx`. `scripts/checks.sh` adds `kodiff-page` and
`kodiff-visual` to the `webview/ui/*` row. `scripts/build.ts`
writes React's licence into `NOTICES.md` with no change.

## 4. Token differences

`body` takes `ko-ui`, and `page/page.css` imports
`webview/ui/tokens.css`. Equal already, so kodiff's copy goes:
`--px`, `--lh-code`, `--fs-ui`, `--lh-ui`, `--fs-small`, `--fs-mini`,
`--s-1` to `--s-6`, `--h-row`; the tones 65% and 45% (the library's
`--secondary` and `--faint-text`; the catalogue's 55% and 35% are
stale); the 18% line (`--hair2` is `--line-color`); the 8% marked
fill (`--well2`); the accent, ok, error and warning colours.
`--h-chip`, `--well` and `--r-4` have no use and go.

Renames, no decision: kodiff's `--code` becomes `--ko-font-size`,
`--muted` becomes `--secondary`, `--faint` becomes `--faint-text`,
in `page.css`, in the `unsafeCSS` of `view.ts` and `tree.ts`, in
`readMetrics` and in the probes of `visual/pins.ts`.

The user accepted each row. "Keep" means the token or rule stays in
`kodiff/page/page.css`, as kodiff's own.

| Subject | kodiff | `webview/ui` | Decision |
| --- | --- | --- | --- |
| Popup corners: Send menu, floating tree, keys card | Radius 9, 10, 12 | Square | Square: the user decided it (webview-ui NOTES.md, 2026-12-10) |
| Popup shadow and edge | Shadow `0 12 36` black 28%, edge 18%, light and dark | Light: shadow `0 4 12` at 18% text; dark: no shadow, edge 30% | The library's |
| Popup rows | 24 high, radius 5, 5 padding round them, width 216 | 22 high, square, no padding, width by content | The library's |
| Small radii: Send button 6, tree button's surface 8, key chips 4, checkbox and `+` button 3 | `--r-1`, `--r-2`, scaled | No radius token; the catalogue gives `FilledButton` 7 | `tokens.css` gets `--r-control` (6 design px: `FilledButton`) and `--r-chip` (4: a key chip). kodiff keeps `--r-1` for the checkbox and the `+` button. The tree button's surface: square, `.ko-surface` |
| Lines | `--line-thin` and `--line-file` scale with the font (1 and 2 design px) | 1 px, 2 px bars | Keep kodiff's for the three neutral lines (`visual/lines.ts` pins them); the library's 1 px for popup edges |
| File line tone | 30% | `--line-strong` 30%, a percentage | Use the library's token |
| Tree's inner border tone | `--hair` 12% | None | Keep; it is only the tree library's variable |
| Line heights of small text | `--lh-small` 16, `--lh-mini` 14, `--fs-title` 14 with 20 | Only `--lh-ui` 18 | `tokens.css` gets `--lh-small` 16 and `--lh-mini` 14; kodiff's copies go. `--fs-title` with its line stays kodiff's |
| Control height | `--h-control` 24: the foot's controls, Send, an "unchanged" row | None; a text control has its line's height | Keep. `FilledButton` takes its height from a custom property that the caller sets |
| Text edge | Code column: `--indent` 18 after the gutter | `--side` 24, 20 under 560 | kodiff sets `--side: var(--indent)` on `#diff` |
| Band tint | None (page colour); the bar is on the gutter | `Band` tints: accent 9%, neutral 5%, none | `tint: none`, `bar: none` |
| Range and draft tint | Accent 14% | None | Keep; it is in the diff's shadow CSS |
| Added and deleted fills | 11% and 9% | `DiffLines`: 12% and 11% | Keep; kodiff does not use `DiffLines`. The two pages differ by 1 to 2% |
| Main text action (Comment, Save) | `--action-accent`: the accent in light, 70% accent with 30% text in dark | `TextButton` main: `--accent` | `tokens.css` gets `--action` with kodiff's rule; `TextButton` main uses it, also in koa. kodiff's `--action-accent` goes. `visual/surfaces.ts` requires a contrast of 4.5 in both themes |
| Text on the filled button | `--on-accent`, `#fff` | Rule 6: no colour literal; the catalogue: the page's colour | `--on-accent`, white, in `tokens.css`; the same contrast check applies |
| Focus mark | A 2 px accent outline inside the control | No outline; a 2 px accent underline | The library's for text controls; kodiff's outline stays for the tree and diff regions' own controls |
| Filter at rest | No line; accent line with the focus | 18% line at rest | Keep kodiff's ("Fewer surfaces"): `LineField` gets `rest: line \| none` |
| Comment's Edit and Delete | Underlined, 18% underline | `TextButton`: no underline | The library's |
| Comments word when on | Text colour and an accent underline | `ToggleWords`: text colour | Keep the underline: `ToggleWord` with `mark: underline` |
| Toggle gap | 10 | `--s-5`, 12 | The library's |
| Viewed opacity in the tree, sent band | 50%, 70% | `Band` off: 45% of the content | Keep; `Band`'s off state is not "sent" |

## 5. Keys

`kodiff/page/keys.ts` keeps the one table; its `Binding` type is the
source. The card needs only groups of rows, so `KeysCard` takes
data and no kodiff type. It is the card's content only: kodiff's
native modal `dialog` stays round it, with the `.ko-surface` look,
and keeps the closing rules and the focus:

    type KeyRow = { chips: readonly string[]; label: string };
    type KeyGroup = { name: string; rows: readonly KeyRow[] };
    function KeysCard(props: {
      title: string;
      groups: readonly KeyGroup[];
      onClose(): void;
    }): ReactNode;

kodiff makes the groups with a new pure function in `keys.ts`,
`keyGroups(bindings): KeyGroup[]`, which holds the chip texts that
`page.ts:531-534` holds now ("Meta+Enter" is the chips "⌘" and
"Return"; a row with two keys has the chips of both). A binding
without `group` (the Send menu's and the card's own keys) has no
row. `node --test` covers it. The card's look is NOTES.md, "The
list of keys": columns by the card's width (one, two from 522, three
from 822 design px of card width), a 112 key column, rows of 22.

## 6. No-jump and fixed-slot rules for the components

Each row is a rule that a component must keep, and the check that
fails when it does not. All run at 11, 13 and 19.5 px where the
check does.

| Rule | Component | Check |
| --- | --- | --- |
| Every size is a rounded token; a state changes no box | All | `visual/pins.ts`, "scaled layout stability" |
| The foot's controls have one height, the control token | `ToggleWords`, `FilledButton`, the Comments word | The same pin, `controlHeights` |
| The main action is at 600 from the start, never by state | `TextButton` main | The same pin |
| The discard question changes no height: its text has a slot in the composer's last row | `Band` with kodiff's row | The same pin; "interaction layout anchors" |
| A composer and a band change no gutter width | `Band` | "scaled layout stability" |
| A save shows the band in the frame in which the composer goes | kodiff's order of calls; no deferred render in the slotted parts | "interaction layout anchors", the frames of a save |
| `r` and `s` keep the comment's row at its y | `Band`: the same height in both layouts for the same width | "interaction layout anchors" |
| The toast moves nothing; only its message is cut; its action stays whole and in the pane | The toast | "toast keeps its action visible without moving the page" |
| The toast leaves at its time | The toast | `visual/tree-presentation.ts`, the close warning |
| The Send menu closes when the tree's presentation changes | `Popup` under kodiff's control | `visual/tree-presentation.ts` |
| The hidden tree's button is off while a composer is open | The tree button | `visual/tree-presentation.ts` |
| The main action and Send have a contrast of 4.5 on hover, in both themes; the main action has no fill | `TextButton`, `FilledButton` | `visual/surfaces.ts` |
| The card closes only on a press and a release outside it; Tab stays in it; the focus returns to the opener; three, two or one columns by width; it scrolls inside at a low height | `KeysCard` in kodiff's native `dialog` | `visual/keys.ts`, "keys card groups, columns and closing restore focus" |
| A control under the Send menu or the card takes Space and Return; no letter runs as a command in a field | `Popup`, `LineField` | `visual/keys.ts`, the Space and filter cases |
| Header controls keep their x on a fold, an unfold and a new comment; they fit at each size with no change on focus or check | The header's `Count`, checkbox, `TextButton` | "interaction layout anchors"; `visual/compact.ts` |
| The path keeps the file's name; the toolbar's reserve is 207, or 8 when tight | The header (kodiff's) | "header paths retain filenames and narrow toolbar room" |
| The cursor's two accent lines are at the edges of each target; an "unchanged" row keeps its height | The diff's shadow CSS; `Band` must not cover the cursor's overlay | `visual/cursor.ts` |
| The three neutral lines keep thickness and colour, and take no size | The header, the sidebar | `visual/lines.ts` |
| The cursor's screen y stays when the column goes and comes, and when a composer is cancelled | The shell's islands render in the controller's call, not later | `visual/tree-presentation.ts` |
| Opening a visible file composer does not scroll; else the least scroll | The composer | `visual/compact.ts` |
| Four code rows of margin round the keyboard cursor | No component; the header's height token | `visual/keys.ts`, "keyboard cursor keeps four scaled rows of scroll margin" |
| The current file's name has the text box of any row | The tree's shadow CSS | "scaled layout stability" |

A component that renders after its caller returns (an effect that
sets state, as `Popup`'s placement and `LineField`'s height do)
breaks the frame rules when it is in a slotted part. That is one
more reason for B: no such component is in the diff.

## 7. Units

Each unit is one implementer, keeps every check green, runs the
gate of section 2, and records the visual references once, at its
end, only for the states that it changes. Before each unit, the
designer delivers its batch (the components, their catalogue
entries and sheets) and updates `app/design/kodiff/mockup.html` and
NOTES.md for the look that the unit changes.

The designer's batches:

- **A**, before unit 1: the tokens `--action`, `--on-accent`,
  `--r-control`, `--r-chip`, `--lh-small`, `--lh-mini`;
  `surface.css` with `.ko-surface` (the popup's edge, shadow and
  square corners, with no placement); the catalogue.
- **B**, before unit 2: `KeysCard` (content only); `TextButton`
  with a `label`.
- **C**, before unit 3: `FilledButton` (the main part and an
  optional arrow part, its height from the caller's custom
  property, `--r-control`, text in `--on-accent`); `ToggleWord`
  (one word: `on`, `disabled`, `mark: none | underline`); the
  toast as `ko-notice ko-notice-line`, one line at `--lh-small`.
- **D**, before unit 4: `Popup` with `role`, `align: start | end`
  and `opener` (a press on the opener does not close it).
- **E**, before units 5 and 6: `checkbox.css` (a sheet for the
  native checkbox, no component); `LineField` with
  `rest: line | none`, a hint slot, a ref and `onKeyDown`.

`Overlay` does not change, and kodiff does not use it: the keys
card and the floating tree keep kodiff's native modal `dialog`.

1. **Build and tokens.** No React code yet. The build changes of
   section 3, with the cap at 3,600,000 bytes. `page.css` imports
   `tokens.css`; `body` has `ko-ui`; the renames, deletions and
   decided rows of section 4; the bench script moves into
   `kodiff/scripts/`. References change only where a decided token
   changes a pixel. Batch A.
2. **Keys card and error pages.** The first islands, so the unit
   also proves React under ko's CSP, the bundle checks and
   `NOTICES.md`. `keyGroups` in `keys.ts`. The native `dialog`
   stays, with `.ko-surface`. Batch B.
3. **Foot and toast.** One island for the foot: Comments and Wrap
   as `ToggleWord`, the layout as `ToggleWords`, Send as
   `FilledButton`, the summary, the toast. The toast is rendered in
   the foot or in the tree button's island by the presentation; no
   element moves. `tab()` in `page.ts` takes its controls from the
   islands' DOM order, not from ids. Batch C.
4. **Send menu.** `Popup` in the foot's island, `role="menu"`,
   `align: end`, the arrow as its `opener`, rows as `ko-row` with
   `menuitem`. It closes on a press outside it. Batch D.
5. **Slotted parts, by B.** `view.ts` and `comments.ts` put the
   library's classes on the header's controls, the band and the
   composer; `page.css` loses the rules that the sheets replace;
   the markup check of section 2. This unit also runs the folded
   patch in its gate. Batch E (`checkbox.css`).
6. **Head, tree button and floating tree.** One island for the
   source block, the arrow and the filter (`LineField`, `rest:
   none`, the `/` hint); one for the tree button, on `.ko-surface`.
   The native `dialog` stays and takes `.ko-surface`. Batch E
   (`LineField`).
7. **Close.** The `unsafeCSS` of `view.ts` and `tree.ts` names only
   tokens that exist; `page.css` holds only kodiff's own tokens and
   rules. The manager moves this plan's design into
   docs/design-kodiff.md ("The page", "The bundle", "Development
   and checks") and docs/design-koa.md ("The component library"),
   and deletes this file.

Units 2 to 6 do not depend on each other after unit 1. The order
puts the smallest island first and the parts with the most checks
(5) after the build is proved.

The checks select by `id` and class (`#send-button`, `#toast`,
`.fh`, `.comment-band`, `.composer`). The slotted classes stay,
because `view.ts` finds its own elements by them. A component takes
no `id`; where a check or the controller needs a hook, kodiff's
wrapper element keeps the `id`, and a check on a control selects by
role and name. Each unit changes the selectors of the part that it
moves.

## 8. Decisions (the user, 2026-12-12)

No question is open.

1. **The cap** of `page.js` is 3.6 MB. No grammar goes.
2. **B** for the headers, bands, composer and notices (section 2).
3. **The gate** is relative to `main` in the same session, one
   frame.
4. **Section 4**: each row as its Decision column says, with the
   designer's tokens of batch A.
5. **Comment text** stays as typed, with inline code only. `Prose`
   is not used.
6. **The foot** is the approved one: `ToggleWord`, `ToggleWords`
   and text controls at 11, not `FootCells`.
7. **The Send menu closes on a press outside it**; its role stays
   `menu`.
8. **The mockup**: the designer updates
   `app/design/kodiff/mockup.html` and NOTES.md before each unit
   that changes the look.
9. **Folded views.** A view of only folded headers (2,000 deleted
   files) takes 104 ms for a page of scroll today. It gets a later
   unit of its own, outside this plan.
10. **The dialogs.** The keys card and the floating tree keep
    kodiff's native modal `dialog`; `Overlay` is not used and does
    not change.
