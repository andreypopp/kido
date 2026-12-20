# kodiff: design

kodiff is a review page for a diff. It is a Node program with a
webview page: it reads one diff, shows a file tree and the diff, and
lets the user write comments on lines, ranges and files. One action
sends the comments as one Markdown prompt to an agent of the ko
session. `@pierre/diffs` draws the diff and `@pierre/trees` draws the
tree.

`app/design/kodiff/NOTES.md` and `app/design/kodiff/mockup.html` are
the approved look: the layout, the surfaces, the comment, the comments-only
mode, the Send button with its agent menu, the viewed marks and the
key map. This file does not repeat them. It holds the program's
semantics, the decisions and the reasons for them. The record shapes
are in `kodiff/records.ts` and `kodiff/review.ts`.

kodiff is an app of the `ko:app` runtime (design-node-app.md,
webview/app/README.md): the runtime owns the HTTP server, the
document, the command line, the view, the signals and the launcher.
A user or an agent types `kodiff` in a shell, and its page shows over
the terminal; the same program is also the program of a page pane
("The page pane"). Kido.app has no command that opens it ("Later").

## Ownership

The program (`kodiff/kodiff.ts`, the one server module) owns the
input, git, the review and the ko calls. It has no npm runtime dependency. The page
(`kodiff/page/`) parses the patch, renders it and owns the view state
and the composer's text. The page writes patch text, paths and
comment text only as text nodes.

- `kodiff/git.ts` is the one module that runs git.
- `kodiff/agents.ts` is the one module that runs `ko`.
- `kodiff/editor.ts` owns the editor floats' state, the draft file
  and the preview files; it reads files but runs no process.
  `webview/editor-float.ts` holds the editor rules that koa has too
  (the editor setting order, the float's place and size, the draft
  file's name and mode), as pure functions, so koa can import them
  later; koa does not use it yet.
- `kodiff/records.ts` and `kodiff/review.ts` use no Node and no DOM
  global; the program and the page import them. `review.ts` owns
  every operation on the review, so the program and the page apply
  the same rules. `kodiff/markdown.ts` is pure too; only the page
  calls it.
- `kodiff/page/view.ts` and `kodiff/page/find.ts` call
  `@pierre/diffs`, and `kodiff/page/tree.ts` is the one module that
  calls `@pierre/trees`. The pure page modules (`files.ts`,
  `rows.ts`, `keys.ts`, `excerpt.ts`) use no DOM global, so `node
  --test` runs them.

**The review lives in the program, for its life.** Kido releases a
hidden page and loads it again (design-app.md, "Webview panes"), and
two clients can show one pane. So the comments, the viewed marks, the
sent state, the chosen agent, the layout choice and Wrap are in the
program's memory until it ends. No file holds them, and the Split or
Stacked choice and Wrap last for one run (user).

**The diff is read once, at the start.** kodiff has no refresh: a
comment is bound to line numbers of that diff. A file is its index in
the tree's order, not its path: a patch of several commits can name
one path twice. The page orders the files once, at its start, with
the tree library's `prepareFileTreeInput`, so the diff, the tree,
the movement keys and the sent Markdown share one order; a path that
occurs again gets ` (2)`. Each file keeps its index in the patch
as `entry`, which is the one index that `file()` takes.

## Command line and input

`kodiff --help` is the runtime's usage text (user). The one
positional is `[RANGE] [-- PATH...]`. A word that starts with `-` is
the runtime's unknown option and a second `RANGE` is a usage error;
both exit 124. `-- PATH...` limits a git diff and is a usage error
for a patch from stdin.

The input depends on the arguments, on stdin and on the surface that
the view reports:

| Surface | Arguments | stdin | Input |
| --- | --- | --- | --- |
| any | `RANGE` | any | git; stdin is not read |
| page | none | the lifetime pipe | git: the working tree |
| terminal, browser | none | not a terminal | the patch from stdin, read to its end |
| terminal, browser | none | a terminal | git: the uncommitted changes with the untracked files |

A page pane never reads stdin, because its stdin is the lifetime pipe
that the SDK follows (design-webview.md, "Page panes"). The init
reads the input before it returns, and the runtime holds the page's
first call until then; so a terminal pane program with no terminal
on stdin (an agent's tool call) passes `RANGE`. With a slow pipe on
stdin the page shows with no diff until the input ends.

The range follows git's syntax: `A..B` is `git diff A B`, `A...B`
is from the merge base to B, and one revision `A` is the change of
commit A (its first parent to A; a root commit against the empty
tree) (user). No argument is `git diff HEAD` (the empty tree in a
repository with no commit), then each untracked file that git does
not ignore as an added file, at most 500; the page's source line
names the number left out. The working tree against a revision is
`git diff A | kodiff` (user).

Every git call has an argument list, no shell and `--end-of-options`
before a revision. The fixed options of the diff (`diff` in
`kodiff/git.ts`: fixed prefixes, renames on, no external diff, no
textconv, full object ids, no quoted paths) override the settings of
the user's git configuration that would change what kodiff parses;
other settings, such as `diff.orderFile`, still apply. The diff runs at the repository's top level, so
paths are relative to the root. One `--raw --numstat -z` call of the
same range gives the entries: paths, the two sides, the binary mark.
The program does not parse patch text for them.

The view is the runtime's: in a terminal pane the page shows over
the terminal; outside a pane, or with `--ko-browser`, kodiff opens
the system browser and prints the URL (user; `--browser` is gone
with no alias). In a terminal, the init writes the title `kodiff`
and, when no client supports webviews at the start, the notice
`kodiff: waiting
for a client with webview support`. The signals and the end of the
view are the runtime's; `q` and the page's Close call `quit()`,
which stops the program with exit 0. An input failure does not end
the program: the page shows it. An uncaught exception is the
runtime's: the stack and exit 1.

## Failures

A usage error ends the program; a failure of the input does not.
The page shows it as NOTES.md's error page, with the range as typed,
"working tree" or "patch from stdin" as its label. `Failure` in
`kodiff/records.ts` names the cases: stdin of zero bytes or a git
diff with no file; a side that git refuses; no repository; stdin with
no file header, or a patch that the library's parser refuses (the
page makes that case with the parser's words); a patch over 64 MiB;
and git missing from PATH or failing in another way.

git is thus not a dependency of the formula: a patch from stdin needs
none, and a missing git is the failure `git`.

## Program and page

The exports of `kodiff/kodiff.ts` are the server functions, which the
page imports; `kodiff/records.ts` holds their result types and one
value-rule function for each request (unique comment ids and viewed
indexes, the line ranges, the opener's length, a send with at least
one comment). The types give a request's shape, as for koa
(design-koa.md, "Requests and delivery"): the build checks the
signatures, and nothing checks the shape at run time
(design-node-app.md, "Transport"). A refusal with no
answer is a thrown `RpcError`; an answer that the page acts on is a
case of the result: `stale`, `busy`, or `null` for a file with no
contents. `patch()`, `worker()` and `filePreview()` are byte calls,
so the 64 MiB of a patch cross with no JSON encoding; `events()` is a
stream.

**One process for each pane.** kodiff is a plain app, not a shared
host (user): a patch on stdin needs the stdin of the pane's own
process, a bare Node process is small next to koa's pi, and each
review stays in its own process. So the state is in module variables
of `kodiff/kodiff.ts`. A move to a shared host must first pass the
runtime's process check.

**The review has a revision.** The page sends the whole review after
each change with `review(revision, review)`, with the revision that
it loaded. The program stores it and increases the revision. A stale
revision gets the case `stale` with the current review, which the
page takes. After each change the program yields a `review` event on
the `events()` stream, and each other page loads `state()`. Thus a
page that loads again and a second client of the same pane show the
same review. The stream's first values are the present revision and
`editor`. The runtime never reconnects a stream, so the page opens it
again 1 s after a transport failure; the first values bring it up to
date. The stop hook ends every stream. The composer's text is page state
and is lost with its page, except a draft that an editor float holds
("The composer's habits").

**`file()` serves only the entries of the diff**, by index: a side
from its blob, or, for the new side of a working-tree diff, from the
file under the repository root. The page never names a path or an
object id. A binary entry, a side over 4 MiB and a patch from stdin
get `null`, so a patch from stdin shows "N unchanged lines" with no
Show.

### The page pane

A page pane of kodiff is the same program with the surface `page`.
Only there, the init sets the root status record: `app: "kodiff"`,
`state: "idle"`, `closeable: true` and the title `kodiff: ` with the
source's label, such as `kodiff: working tree` (user; the pane's kind
is `Program`, design-program-status.md). The title loses its control
characters and is cut to the 192 bytes that ko permits, so a long
range cannot end the init; the page shows the whole label. A
terminal pane gets no
record. The init registers the SDK's `close` listener before the
status call.

**A close holds what can be lost** (user). With a page on the
`events()` stream, the program yields `close` and the page decides,
as for `q`: with nothing to lose it calls `quit()`; with comments
that are not sent it shows the `q` toast, and with a composer that
has text it shows `The comment is not saved. Close again discards
it.`; a second close or `q` in the 3 s window closes. With no page on
the stream, the program decides from the review: with no comment
that is not sent it stops, else it arms 3 s itself and a second close
stops it. Force Close stays the app's (design-app.md, "Closing a page
pane"). Two clients of one pane each decide; a page with nothing to
lose closes the pane of a page with text. The page decides after its
queued review writes, so a comment whose save is in flight holds the
close.

The end of stdin, the lifetime pipe, is the runtime's: it stops the
program, and the stop hook runs. The editor floats and the file links
work as in a terminal pane: the float's parent is `KO_PANE`, and the
nearest agent is the pane's parent. kodiff sets no location, so a
restored page pane starts its command again and shows the diff of
that moment with an empty review. A page pane of kodiff needs
`Command::Page` with an absolute path and Node on the server's
`PATH` until `Command::Webview` (plans/node-app.md).

## The review

- "Not sent" is a comment without `sent`. The counts of the foot and
  of the tree are derived, never stored.
- The layout under 700 px is stacked and is not stored; `layout` is
  the choice for a wide pane. `tree` is the user's choice of the
  tree's column (`T`), and applies only where the width permits a
  column ("The page", "The tree's column"). The review holds these
  choices, as it holds `wrap`, because the page can load again in
  one run.
- A deleted comment leaves the review. The page keeps it with its
  index for its toast's 5 s; Undo (and `u`) adds it back at its old
  index, clamped to the list, because another page can change the
  list meanwhile.
- A Save that changes a sent comment's text removes `sent`: the agent
  has the old text, so the comment goes with the next Send. A Save
  with the same text keeps it (user; `review.edit`).
- A range stays in its anchor's side and region: a hunk, or a gap of
  context that "Show" opened, without a break (user). A drag that
  crosses to the other side takes the anchor side's line of the
  pointer's row. `review.cutRange` holds the rule; `page/files.ts`
  holds the one pairing of rows, which the cursor reuses for `h` and
  `l`. A comment on opened context takes its quoted text from `file()`,
  also after a page reload.
- A file starts folded when it is deleted, has more than 400 changed
  lines, or is a lock file (the list in `page/files.ts`). Folded is
  page state.

## The message for the agent

`kodiff/markdown.ts` makes one text from the source, the files and
the comments; Send and Copy as Markdown use it. The page calls it,
because the page has the lines.

- Send takes the comments without `sent`. Copy as Markdown with no
  such comment copies all comments.
- Order: the files in the tree's order; in a file, its file comments,
  then the line comments by first line, then by the order they were
  made.
- A quote has at most 12 lines, then `… N more lines`, with each
  line's mark. A fence is longer than each run of backticks in its
  lines. The text of a comment is sent as typed.

A body over 1 MiB is not sent: ko's request body has that limit
(`MAX_BODY` in `ko_wire/src/http.rs`). The page says so and offers
Copy.

## Agents and sending

`kodiff/agents.ts` reads `KO_PANE` once, as the `from` of both
routes; `ko` itself adds the pane's identity headers. kodiff uses
existing routes only, through `ko api`, each with a deadline of 5 s:
`GET /prompt/resolve` for the candidates, `GET /layout` for the
pane's window and each agent's state, `GET /panes/{id}` for the
pane's parent, and `POST /prompt` to send. The editor floats use
`GET` and `PUT /layout` to place a float, `GET /client` as a stream
to follow it, and `DELETE /panes/{id}` only on the float that it
created. An editor opens only from a host pane, not in a runtime. The shapes come from
`webview/ko-api.d.ts`. A runtime pane can use them: the runtime gate
of `ko_server/src/state/runtime_ops.rs` names them. Outside a pane the
list is unavailable and the menu has Copy only.

- **The nearest agent** is the pane's `parent` when it is a candidate
  (an agent opened kodiff as its child pane), else the first
  candidate, which is in a tiled pane's window first. The second part is
  the rule of the palette's Prompt (design-app.md, "Prompt mode") for
  a source that is no agent. The button's agent is `review.agent`
  while it is a candidate, else the nearest.
- **A row is "this"** when the pane is tiled and its agent shows
  together with the pane, the scope of the server's implicit prompt
  target: an agent tiled in the pane's window or a float of the
  session. Every other row is "other". The "this" rows come first,
  each group in the server's order, because the server lists the
  session's floats after every window. A pane that floats in its
  session is in no window, so the Send menu has no "This window"
  group then, and every agent stands under its session's name.
- The page calls `agents()` at its start and each time the Send menu
  opens. kodiff does not follow the layout between those times.
- **Send** mints one message id and sends once, never again by
  itself. Exit 0 is `sent`: the program marks only the comments that
  still have the text they had when the send started, because an edit
  during the send is not in the message. An error of kind `invalid`,
  `refused`, `no_agent`, `multiple_agents` or `not_found` is
  `refused`: nothing was delivered, and a retry is a new send with a
  new id. Any other end (a deadline, a lost connection, `io`,
  `unavailable`) is `uncertain`: the page shows "may have arrived;
  not resent" and Copy, because a paste target has no deduplication
  and a repeat could type the review twice.
- A stale revision in `send()` gets the case `stale` and sends
  nothing; a `send()` while another runs is `refused` and starts no
  `ko`. The runtime refuses arguments over 1 MiB in the page, so the
  page measures them first and shows the `too_large` toast with no
  call; the program's check of ko's body stays. A `send()` that fails
  in the transport is `uncertain`, as a lost reply is. The page takes
  the text, the ids and the revision from one review in its queue of
  writes, so a pending edit is in the message or not named in it.
- Copy writes the clipboard in the key's or the click's gesture,
  through a `copy` event as koa's page does.

## The libraries

The diff is one `CodeView` of `@pierre/diffs`, which virtualizes all
files in one scroll. kodiff adds its parts through the libraries'
public options only and does not patch them. `kodiff/visual/pins.ts`
pins each assumption: a page check that fails when a library update
breaks it. The design's answers to the libraries' gaps:

- **The cursor.** The library has no cursor, and it patches its rows
  in a shadow root by key, so a foreign attribute is lost. kodiff owns
  the cursor (`page/rows.ts`, pure moves over the files, the folded
  set, the comments and the layout) and `view.ts` sets `data-kodiff-*`
  marks on the mounted rows after each render; `unsafeCSS` styles
  them. The commented-line bars use the same marks.
- **Hidden context.** The library owns which context is shown, with
  no event for its own Show. kodiff keeps no copy: it asks the
  file's instance (`isLineInCollapsedContext`), which keeps its state
  after the row leaves the DOM. In a file never rendered, only the
  hunks' lines are shown.
- **The selection** is controlled: the library reports a drag,
  `review.cutRange` cuts it to one side and region, and the page
  shows the result. The keyboard range uses the same path.
- **Scrolling.** The library keeps its own anchor, the item at the
  top of the viewport, and kodiff can only ask for a target. A row
  that must keep its place is asked for as a `line` target with an
  offset, never a `position`: the library resolves a line target from
  its own layout until it settles. The library's sticky headers are
  off: kodiff draws the current file's header in its own head
  ("The heads"). A target asked for
  while the layout is dirty (after `setOptions` or `setItems`) cannot
  resolve and is dropped, so a layout change renders once before its
  target. `onPostRender` runs inside the library's frame, which still
  measures and anchors after it, so the correction of an expanded
  gap runs in a microtask after the frame, for each render of that
  file until its contents are loaded. The virtualized file hydrates a
  copy of the diff, so the loaded state is read from the instance's
  public `getDiffForSearch()`; `pins.ts` pins it.
- **Wrap and the one offset.** The library's unwrapped mode gives
  each split side and each file its own `[data-code]` scroller, and
  each clamps on its own, so a synced `scrollLeft` cannot keep one
  offset (user: one offset for the whole diff, so the reader compares
  the same columns of both sides, and a move to another file or side
  does not jump). With Wrap off, `unsafeCSS` keeps the library's wrap
  grid and its height measurement, sets `white-space: pre` on each
  code line, clips it and shifts only its text by a negative
  `text-indent` of `--kodiff-offset`. So the gutters, the `+` and `−`
  marks (an opaque fixed strip), the bars, the headers, the
  separators and the annotations do not move, and a newly mounted
  file inherits the offset at once from the host. One native
  scroller at the diff's bottom edge owns the offset as its
  `scrollLeft`: it takes no layout space and no input
  (`pointer-events: none`), so the last row stays clickable, and the
  wheel over a code line (horizontal, or Shift) and `H`, `L`, `0` set
  its `scrollLeft`. Find sets it too, with the least move that shows
  the match, because the library's own reveal scrolls the
  `[data-code]` scroller that this mode does not use. Its width is the widest text measured so far,
  kept after a file unmounts, so the bound does not depend on which
  files are mounted. A toggle sets new `unsafeCSS` through
  `setOptions` (so the library measures the heights again), puts the
  offset at 0 and keeps the cursor row's screen top, unless the
  scroll's bounds clamp it. The native overlay thumb is not checked:
  headless WebKit does not draw it.
- **Pairing.** `disableLineMatching` keeps the patch's order, so a
  change block pairs its lines by index, and `rows.ts` uses the same
  rule for `h` and `l`.
- **Comments.** A comment and the composer are annotations: kodiff's
  own elements in the library's slot under a line. A file comment is
  a file annotation in its side's column, so in the split layout it
  has the column's width (user). "Renamed with no change" and the
  binary notice are file annotations too. These elements, and the
  file header, are DOM that `view.ts` and `comments.ts` build, not
  React: the library makes and removes them in its own frame with no
  callback, and the no-jump rules depend on that order of events.
  They take the component library's look by its class names (the
  band, the text button, the count, the checkbox), and `page.css`
  imports those sheets as page CSS; the light DOM of a slot needs no
  shadow copy. The band has no tint and no bar of its own: its accent
  bar is on the gutter, one line with the range's bar, and its text
  starts at the code column (`--side` is `--indent` on `#diff`). A
  page check (`visual/markup.ts`) renders each such component in
  React with the properties that kodiff's markup must have and
  compares it with the page's DOM, so the hand-written markup cannot
  drift from the library.
- **Comments only.** The library has no filter of lines, so
  `page/excerpt.ts` makes a small patch for each file with comments
  (real line numbers, one hunk for each group) and the mode is a
  second item list with the same annotations. The "@@ lines" label is
  written after render, because `CodeView` does not pass the custom
  separator callback.
- **Focus.** Focus cannot stay on rows that the library unmounts, so
  the scroll root has the focus, and a hidden light-DOM element holds
  the cursor row's spoken text as `aria-activedescendant`. A header's
  controls can take the focus (Tab, a click), and a render of the
  library can replace the header, for example when a file's tokens
  arrive, which drops the focus to the body. So the view puts the
  focus on the same control of the new header, with no scroll, when
  the focus was on the old one and nothing else has taken it.
- **Find.** WebKit's find sees only mounted rows. `page/find.ts`
  defines `window.__koFind` and `window.__koFindCancel`
  (design-app.md, "Webview panes") over the library's search, which
  gives counts, not places: the module also scans the code with the
  library's scan and merges the comments' matches in row order. The
  library's search panel is hidden, and the focus goes back to the
  diff after the library opens a search (user). Find puts a caret at
  the match's start (its end when it searches backwards). A render of
  the library can replace the match's row, which takes the caret with
  it, so `find.ts` puts the caret back after such a render, until
  the user presses a key or a pointer or selects other text, or Find
  moves or is cancelled. While a comment
  editor is open, Find is off (user): `__koFind` answers `cancelled`,
  so the app runs no native find, and `__koFindCancel` does nothing,
  so the editor keeps its focus, mode and caret.
- **The tree.** With its own search on, each letter opens the tree's
  search, so `search: false`: kodiff's filter is its own input, and
  `tree.ts` maps `j`, `k`, `h`, `l` to the tree's focus, expand and
  collapse calls.
  The tree's row decoration is the viewed check, the comment count as
  an accent number and `+n −n`; a rename's row shows the new name; the
  tree nests folders (user, accepted differences from the mockup).
- **Accepted differences** forced by the library: the full diff shows
  gap rows and no "@@" rows, the stacked layout has one number column,
  and the page uses the real kido-dark accent and red (user).

**The bundle.** `kodiff/bundle.ts` builds the page and the worker
with esbuild, target `safari26`. It replaces `shiki/langs` with
`page/langs.ts`, the fixed list of about 26 languages, because one
inline document would otherwise hold every grammar (user). It replaces
the modules that ko's CSP makes unreachable (the WebAssembly backends)
and the theme catalogs kodiff does not use: that list is the one place
a library update must check. A replaced backend throws an error that
names kodiff. `react` and `react-dom` resolve to
`webview/ui/node_modules`, as for koa, so the page and the component
library share one copy. The build fails when `page.js` exceeds
3.6 MB (user; React adds about 220 KB to the 3.3 MB of the
libraries and grammars), when an input is under
`@pierre/diffs/dist/react/` (kodiff does not use the library's React
adapter), when a React input is outside `webview/ui/node_modules`,
and when the worker is not self-contained or evaluates code. The highlighter is
Shiki with its JavaScript regex engine, because ko's CSP has no
`wasm-unsafe-eval` and does not change for kodiff (user).
`kodiff/scripts/build.ts` writes `NOTICES.md` beside the bundle with
the licence texts of the bundled packages, which their licences
require of a copy.

## The page

- **Sizes follow the terminal font** (user). The fonts are the
  library's `--prose` and `--code`. The code is at
  `--ko-font-size`, and every other size derives from it: the
  component library's `webview/ui/tokens.css` defines one design px
  as a 13th of the code size, and the token block at the top of
  `page/page.css` adds only kodiff's own tokens: the ones the
  library has no use for (the gutter, the code column, the control
  height, the neutral lines that scale with the font, the added and
  deleted fills, the tree's inner border, `--toolbar`). Where kodiff
  and the library differed, the user chose each value, mostly the
  library's (NOTES.md, "The page on the shared library"). Both are on
  `body.ko-ui`, not on the root, because the library's tokens are
  scoped to `.ko-ui`; so `readMetrics` measures its probe inside
  `body`. Each type size, line height, spacing, row
  height, gutter, radius and the sidebar's width is that unit times
  the mockup's value at 13 px, rounded to a whole px. A code line
  rounds up, so a line is never lower than its font. The rounding
  keeps every row at a whole pixel at any size (plain `em` gives
  fractional rows), and one fixed gutter for each file, side and
  state, so a comment or a scroll moves no code sideways. Only the
  floating surfaces' 1 px edge, the 2 px accent bars, the cursor's
  1 px lines and `--toolbar` are px: `--toolbar` is the 207 px that Kido's native
  toolbar takes at the pane's top right, which does not follow the
  font. The shadow roots of the libraries inherit the tokens. The
  libraries take some sizes as numbers in JS (the diff's
  `itemMetrics`, the tree's row height): `readMetrics` in
  `page/page.ts` is their one reader, measures the computed tokens,
  and runs again on each `ko-theme` event; a change sets the diff's
  metrics and makes a new tree, which has no setter for its row
  height. The scroll room, paging and width limits use the same
  record.
- **Islands.** The page's shell uses the components of
  `webview/ui` (design-koa.md, "The component library") as React
  islands: each is one root on a host element of `page/page.html`,
  which the controller in `page/page.ts` renders with `flushSync`,
  so a change is in the DOM when the controller's call returns and
  no frame shows the old state. The parts that the diff library
  mounts (the headers, the bands, the composer) are not React:
  the library makes and removes them with no callback, and the
  no-jump rules depend on their order of events ("Comments" under
  "The libraries"). The islands are the head (`page/head.tsx`: the
  source, the totals, the column arrow and the filter, a `LineField`
  with no line at rest), the tree button, the foot
  (`page/foot.tsx`: the toggles, Send with its menu, the summary and
  the toast), the error pages and the `?` card. The controller owns
  the page's state and passes it as props; an island keeps only its
  components' own layout state. The `?`
  card (the library's `KeysCard`) and the floating tree keep
  kodiff's native modal `dialog`, with the library's surface
  (`.ko-surface`): the dialog makes the diff inert, keeps the
  closing rules (a press and a release outside it) and the focus,
  and scrolls inside. The error pages hide the diff's frame.
- **Widths.** Under 700 design px the layout is stacked. The tree is
  a column from 1000 design px in the split layout and from 720 in
  the stacked layout (the layout that applies, after the 700 rule);
  `page/page.ts` holds these widths in one table. So the layout
  and the column change at the same number of characters at each
  font size. The diff's head keeps `--toolbar` free from 560 design
  px; under it the head has no room for both, and its controls stay
  whole. The one-row headers under the head take the full width.
- **The tree's column** (user). The page derives one presentation
  from the width, the layout, `review.tree` and whether the floating
  tree is open: a column, hidden, or hidden and open. "Hidden because
  the pane is narrow" is not stored. Under the layout's threshold
  `T` does nothing and the tree has no arrow; from the threshold up,
  `review.tree` decides, so a column that the user hid stays hidden
  when the pane grows. There is one tree: while it floats, the same
  `#sidebar`, with its foot, is in a native modal `dialog`, so the
  diff behind it is inert; the Send menu (the library's `Popup`,
  which the foot's island renders into `#sidebar`) is inside the
  sidebar, so it is in the dialog's layer too, and it places itself
  against the sidebar or the dialog, whichever holds it. The menu
  closes on a press outside it, but not on a press on its arrow,
  which toggles it; Escape reaches it only through the page's one
  `keydown` listener. The floating tree closes on
  Escape, `t`, a click that starts and ends outside it, a file
  (the cursor goes to its header), Send, and when the column comes
  back; Comments, Wrap and the layout keep it open. A close without
  a file gives the focus back to the diff without a scroll. While a
  composer is open the floating tree does not open, as Send does
  nothing then, and the diff is inert while the tree floats, so a
  composer and the floating tree never exist together. A presentation
  change closes the Send menu. The toast is in the tree's foot while
  the tree shows, as a column or floating, and in the floating
  surface only while the tree is hidden and closed.
- **No jump when the column goes or comes.** The view keeps the
  cursor's anchor: a line or item target and the cursor's screen y.
  `T`, the arrow and `s` take it just before they change the DOM. A
  resize reflows before its `ResizeObserver` runs, so the view also
  keeps the last anchor that it took at a stable size, and restores
  from it; it restores again when the library's measurements of the
  new width arrive, then takes a new stable anchor. The bounds of
  the scroll can clamp it.
- **The heads** (user and the designer; NOTES.md, "The sync with
  Koa's decisions"). The tree's column and the diff each have a head
  of Kido's `--ko-header-height` (40 px at every font size), so
  their content shares the centre line of the pane's strip, as Koa's.
  The tree's head has the source as a title in the prose font; the
  error pages have the same head. The diff's head (`#diff-head`,
  outside the scroller) shows the whole header of the current file:
  the last file whose header row has gone fully under the head. So a
  name never shows twice and the title changes in one frame, with no
  push. The first file's header row is behind the head, and its first
  code line starts at the head's bottom. The other files' headers are
  one-row rows that scroll; one renderer makes the head and the rows,
  and the current file's row slot is empty. The tree's current row
  is the head's file at every scroll position. A head with content
  behind it has Koa's line and gradient (`topics-list.css`): the
  diff's when the diff is not at its top, the tree's under the filter
  when the list is not at its top. The cursor on the current file's
  header is drawn on the head. The floating tree keeps a compact
  head: it has no strip to align with. The room for the toolbar is
  one value in every pane, because the page cannot know its pane's
  kind.
- **One chevron.** Koa's glyph "‹" turned about its ink's centre is
  the fold, the tree's folders, the Send arrow and the column arrow;
  no control draws its own (NOTES.md, "One chevron").
- **The file header** (the designer): from the left, the fold
  chevron and the status letter in fixed slots, the path, `+n −n`,
  Viewed, the comment button with room for a two-digit count, and,
  only when the file is folded, the fold's text last. So a fold, an
  unfold or a new comment moves no control. A header has one code
  row's height, with no gap between files. Each control fits in that
  row. Only the path shrinks,
  cut at its start, so the file's name stays whole. The fold's text
  shows whole or not at all, decided from the widths of the other
  parts, so it cannot change on each render; when hidden, the fold
  button keeps it as its label. Nothing is right-aligned, and
  `--toolbar` stays free of controls.
- **Nothing moves under the reader.** Opening a file composer that is
  fully visible below the head does not scroll. Otherwise it
  scrolls only far enough to show the composer. A key that only asks a
  question (Escape with text in the composer) keeps the composer's
  height. A save keeps the composer until the saved review's comment
  replaces it in the same turn. Cancel and Escape of a composer give
  the cursor back without a scroll; where the composer's removal
  shrinks content above the viewport, the library's anchor keeps the
  top row at its screen y. Keyboard movement keeps four code
  rows above the cursor, below the head, and four below it.
  Movement inside this band does not scroll. Movement into its margin
  scrolls the least distance that restores the band, bounded by the
  diff's ends. A row taller than the band aligns below the head.
  Pointer selection does not use this margin. `r`, `s` and an expanded
  gap keep a row at its
  viewport y where the scroll range permits: the cursor's row for `r`
  and `s`, and the lines next to the gap for an expansion, which
  grows away from them, with the cursor on the revealed line beside
  the hunk. A cursor that is not mounted gives no anchor, and the
  library keeps its own.
- **Few surfaces** (user): space, alignment and type divide the
  regions, not fills. Only the diff's added and deleted lines, a
  selected range, Send and the floating surfaces (menus, card,
  floating tree, the tree's button) have a fill. Lines are the
  accent marks (a comment's bar, the cursor's lines, the current
  file's bar) and three neutral lines (user; NOTES.md, "The three
  lines"): between files, at the tree column's edge, and between
  the sides of a split file. Each neutral line is an inset shadow of
  an element that exists already, so no line changes a size or
  moves with Wrap's offset, and an accent mark is drawn over it. The
  file line is on every displayed file's header but the first, by
  the displayed list, not by the DOM, which is virtual. The split
  line is on the new side's number and code cells, not on the whole
  gutter, so a row that spans both sides breaks it; beside an old
  side's line comment, the view finds the new side's annotation with
  the same key and gives its gutter the line. NOTES.md, "Fewer
  surfaces", lists each surface. A state never changes a size: the current file
  in the tree has a 2 px bar in a fixed slot and no weight change, so
  its name keeps the text box of any other row, and the toast has a
  fixed slot.
- **The tree's selection** follows the diff's scroll, and the tree
  scrolls to it. In a row, only the name shrinks, with an ellipsis;
  the counts and the status keep their width. Only a file takes the selection.
  Choosing a file in the tree (a click, Return or Space on its row,
  Return in the filter, which chooses the first matching file, or a
  choice in the floating tree) puts the cursor on its header and the
  header at the diff's top edge, or as high as the diff can scroll
  for a file near the end, wherever the file was before (user). The
  reader asked for that file, so it starts at the top; the diff's
  own motions keep the four-row margin. The filter's ArrowDown only
  moves the focus to the first matching file.
- **The totals** show the directory with `~` for the home
  directory, which the program reads and puts in the source record;
  the sent Markdown uses the same form. The directory is cut at its
  start, and the counts are never cut.
- **Theme.** The page uses the `--ko-*` properties with the fallback
  of `webview/theme.css`. Token colours are a CSS-variable theme whose
  variables (`--diffs-token-*` in `page/page.css`) come from
  `--ko-color-1` to `--ko-color-5` (user), so a `ko-theme` event
  changes every colour with no new highlight; only the light or dark
  type goes to the libraries again.
- **Keys.** `page/keys.ts` is one table: for each mode and key, an
  action and the text of the `?` card. The card (through
  `keyGroups`, which also makes the chips' texts) and the one
  `keydown` listener read it. A key changes the mode and the cursor at once,
  from the data; the view renders and scrolls after. There is no
  queue of keys. A key that arrives in composer mode before the
  textarea exists is dropped, never run as a command. A key of an IME
  composition (`isComposing` or key code 229) is never a command, and
  neither is a key typed with Option (Alt), also punctuation such as
  `[` on a layout that needs Option for it (user). The Send menu takes
  only its own keys; any other key goes to the focused control under
  it (user). In
  the composer and the filter no letter is a command. The mode follows
  the focus: the filter, the tree (also the floating tree's controls,
  so no diff key runs behind its modal), else the diff; closing the
  Send menu or the `?` card gives the focus and its mode back to the
  opener. Space is Return in the diff (user): it never scrolls, and
  the diff's listener refuses the browser's own Space and Shift-Space
  scroll; on a focused control Space clicks it. Control-D and
  Control-U (the `?` card shows `Ctrl`) move half a page down and up, as in vim (user): half of
  the rows that fit in the view less the header and three lines,
  with each row's measured height and the code line's height for a
  row not measured; the cursor goes to the first row of any kind
  (header, comment, gap, line) in the band. They are diff keys only,
  so in the composer they keep their text meaning.
- **Control-C is Escape** (user). The page prevents every plain
  Control-C keydown from its first script, also on an error page,
  so Kido.app never sends it to the terminal (design-app.md,
  "Webview panes"): kodiff quits on `SIGINT`, and the comments that
  are not sent would go without the question of `q`. `binding` gives
  it the action of the mode's Escape, with koa's test of the key
  (design-koa.md, "Views"), and the `?` card has no row for it. A held
  Control-C does not discard a composer's text, as a held Escape does
  not. `q` stays the one way out.
- **The page does not move.** The document does not scroll and does
  not rubber-band (`overflow:hidden`, `overscroll-behavior:none` on
  the root, as koa's page). Each scroller contains its overscroll:
  the diff (`#diff`, which the diff library scrolls itself), the
  tree library's virtual list in its shadow root (in the column and
  in the floating tree), the `?` card, the composer, the popups and
  the horizontal scroll bar. An error page scrolls in itself.
- **The top inset.** Kido.app's `--ko-inset-top` (0 today) moves the
  page's frame: `#body` starts below it, so the tree's head, the
  diff's scrollport and its sticky headers move together, and the
  library's sticky offsets, which are relative to `#diff`, do not add
  it again. A fixed strip of the page fill covers the inset. The
  fixed surfaces that do not live in `#body` (the `?` card, the
  floating tree, the error pages) add the inset themselves.
- **Ranges.** A range keeps its side in both layouts: in Stacked an
  old-side range whose end is a context line stays on the old side,
  and `s` keeps it. Only a cursor with no range moves to the new side
  of its row in Stacked. When a rebuild (`r`) hides either end of a
  range, the range drops and the cursor stays on its line. Every
  other motion that moves the cursor (`h`, `l`, `n`, `p`, `J`, `K`,
  `g`, `G`, `[`, `]`, Control-D, Control-U) drops the range; a motion
  that does not move keeps it (user).
- **One toast.** Every writer (delete with Undo, an error, a send
  result, Copy, the close warning) uses one page function, and every
  toast has a lifetime, because it covers content. The page holds
  one message, and the presentation decides the one island that
  shows it. It shows at most three lines, with the whole text as
  its tooltip, and grows up; its action stays on its first line. In
  the column it is drawn over the bottom of
  the tree's list, directly above the foot's controls, so it moves
  nothing; in the DOM it follows the foot's controls, so Tab reaches
  its action after the Send arrow. While the tree is hidden and
  closed, it is in the floating surface at the bottom left, after
  the tree's button (the tree glyph, the count of files
  and, in the accent colour, the count of comments that are not
  sent); the action is a sibling of the button, never in it. Only
  its message is cut; its action stays whole.
- **Times** use the library's rule (`messageTime` in
  `webview/ui/date-label.ts`): the time of today, else the date and
  the time. Each is a `<time>` with the exact local date and time as
  its tooltip.
- **The accent says where keys go** (NOTES.md, "The marks when keys
  go elsewhere"). `body[data-keys]` is `diff` or `composer` only while
  the document has the focus and the mode sends keys there; the
  page derives it from `document.hasFocus()` and the mode, not from
  the DOM focus alone, on each mode change and window focus or blur.
  Without it the cursor's lines and the composer's bar are the
  secondary colour. Nothing moves. A saved comment's bar stays in
  the accent: it marks the comment.
- **The composer's habits** are Koa's (design-koa.md), only in
  Kido.app, where the bridge exists:
  - Cmd-O follows Kido's `koComposer` contract (design-app.md,
    "Webview panes"). With a selection in the diff it quotes it
    into the composer, at the end of the text, as Markdown `>` lines;
    with no composer it opens one at the cursor first. A locked draft
    does not change.
  - Control-G opens the composer's text in an editor float, with
    Koa's rules: a child float of the pane, centred over it, the
    editor setting order, the draft locked while the editor runs, the
    same float for a repeated press, and only a changed text of an
    editor that exits 0 replaces the draft; it never saves or sends.
    The page names itself with an `opener` token, which it keeps with
    the draft and its target in `localStorage` under the pane, with the
    program's run id from `state()`. A new web view of the same pane
    and run (a reload, or Kido releasing the page) restores the draft,
    shows and focuses it, and only then takes the result; a record of
    another run is dropped. A request with an uncertain end keeps the
    opener and is retried within a bound. The program holds the
    editor's state (idle, editing, finished) until that opener
    acknowledges the result; another opener gets the case `busy`. The program
    follows the float through `ko api --stream /client` and removes
    its float and its private draft directory; `q` waits for that.
  - A file header's path is a link, shown only on hover. It opens
    the file of the working tree in an editor float, at the cursor's
    line when the cursor is in that file. The float stays open when
    the editor fails. A binary file opens Quick Look through
    `window.ko.preview`, from a token that the program gives for
    that file only, for 60 s. A patch from stdin has no links.
- **The Send menu** shows an agent's state as the library's dot:
  green for working, the warning colour for waiting, none for idle;
  the word is its label. A pending send has no mark of its own: the
  disabled button is the mark.
- **Close.** `q` with comments that are not sent arms a 3 s deadline;
  a second `q` that is not a key repeat closes. `q` ends the program
  in both surfaces: the terminal comes back, or the page pane goes.
  The stop hook cancels the draft editor, which removes the float and
  the draft directory. A close of a page pane follows "The page
  pane". The Send button does
  nothing while the composer is open.

## Performance

- The diff and the tree are virtual lists, and the page parses the
  patch once.
- A file that starts folded is not highlighted until it opens. A file
  with more than 20,000 lines in its hunks, a language outside the
  list, and a line over 1,000 characters are plain text.
- Highlighting runs in the diff library's worker pool, with its
  default size, when a file comes into view (user). The runtime serves
  no raw path and the proxy's CSP permits a worker only from the
  page's origin, not from a `blob:` URL, so the worker's text is in
  the server bundle and the byte call `worker()` returns it; the page
  makes each worker from `url(worker)`. WebKit starts it under the
  byte call's own `sandbox` policy, because the worker evaluates no
  code; the page resolves the grammars and sends them to the
  workers, so the worker bundle holds none. Until its tokens arrive,
  a row shows plain text with the diff colours. If no worker starts,
  the library highlights on the main thread. A token result replaces
  all rows of a file, so the page finishes a click whose control the
  replacement interrupted.
- `file()` is called once for each file that needs it: the page caches
  the contents by file.

Measured in WebKit on a made patch of 2,000 files (12.6 MB), with
the worker pool and React (`scripts/bench.mjs`, medians): about
330 ms to the first rows, at most 35 ms for one `j` step, at most
48 ms for one page of scroll. The targets are 1 s to the first rows
and no step over 50 ms; the page is at that edge for scroll, so a
change is measured against the build before it. A view of only
folded headers (2,000 deleted files) takes about 500 ms to the first
rows and about 118 ms for a page of scroll, over the target; it is
an open item. The port to `ko:app`, with `file()` as JSON through
the dispatcher and the patch as a byte call, stayed inside the noise
(first rows 379 ms before, 356 ms after; the largest `j`, scroll and
`J` steps within 2 ms). On the main thread, Shiki took
570 ms of the start and up to 205 ms of a scroll into new files,
which is the reason for the pool. A browser check cannot show that a
pane on `ko://` starts a worker, so the Kido.app test
`testKodiffHighlightsInModuleWorker` in
`app/KoTests/WebviewPaneTests.swift` runs the built kodiff in a real
pane and waits for tokens from a ready worker with no fallback.

## Development and checks

`make -C kodiff build` runs `koapp build page/page.ts --out
../build/kodiff --name kodiff --ko-plugin=bundle.ts`
(design-node-app.md, "The build"), after the worker. `build/kodiff/`
holds the runtime's launcher `bin/kodiff`, which has the Node gate,
and `share/kodiff/`: the document, `server.js` with its map,
`build.json` and `NOTICES.md`. `make -C kodiff install PREFIX=...`
installs it: it stages the new `share/kodiff`, moves the old one
aside, moves the new one in and restores the old one when that
fails; the install has no
`node_modules`. A running kodiff holds its document and worker in
memory, so an upgrade does not break it, and kodiff has no reload or
restart. From a checkout, `kodiff/bin/kodiff` is the checkout
launcher, as `koa/koa`: it runs `make -s deps worker` and then
`koapp run` with the plugin flag, so `--ko-watch` works there.

The page bundle needs what `koapp` does not do itself, so
`kodiff/bundle.ts` is its `--ko-plugin`: its `onResolve` hooks
replace modules inside `node_modules` (the grammars, the themes, the
WASM engines and the highlight backends that the page does not use),
it sets `minify`, and its `onEnd` refuses a page script over 3.6 MB,
the diff library's React adapter and a second React, and writes the
metafile to the path that `KODIFF_PAGE_META` names. The worker has
other replacements (no grammars), so `kodiff/scripts/worker.ts` is its
own esbuild run with the same hooks: it writes
`build/kodiff-worker/worker.txt` and refuses a worker that imports,
holds a disabled backend or evaluates code. The server module
imports that file as text; `make -C kodiff worker` is a dependency of
the build, the type check and the checkout launcher.
`kodiff/scripts/build.ts` writes `NOTICES.md` from the two
metafiles. The
targets are `typecheck`, `lint` (koa's `koa/scripts/lint.py`, whose
globs take `kodiff/`), `test` (`FILE=` for one file), `check`, `page`
and `visual`. The checks use local fixtures, loopback HTTP and a fake
`ko`, never the user's ko server; only the setup (`npm ci`,
Playwright's WebKit) downloads.

- **Unit tests** (`*.test.ts`, `node --test`) cover the pure modules,
  and `kodiff.test.ts` runs the built launcher with `--ko-browser`,
  an `open` stub and the fake `ko` of `kodiff/testdata/ko.ts`, which
  records its calls and answers from a plan, and calls the server
  functions over the wire through `kodiff/testdata/rpc.ts`, which
  reads the build identity from `build.json`. The fake's `webview
  serve` reports a surface, so the page pane's cases (the status
  record, stdin not read, the close) run with no app. A repository for the
  git cases is made under `/tmp` by `kodiff/testdata/repository.ts`.
- **Page checks** (`make -C kodiff page`, the stage `kodiff-page`)
  run the real page and the real libraries in Playwright's WebKit
  against the real program. A check that fakes an answer fulfils a
  server function by name in the wire's form (`routeRpc` in
  `kodiff/visual/harness.ts`). They read the DOM through the shadow
  roots and check the DOM, the interactions and the layout rules of
  the pins, the composer and the key card. The size rules run at
  11, 13 and 19.5 px: one gutter in a file, no row at a fractional
  place, no line lower than its font. A stability check compares the
  boxes of the headers, their controls, the code lines, the gutters
  and the cursor before and after each interaction that moved the
  page (composer open, close and save, Escape with text, fold, `J`
  then `j`, a gap's expansion, `r`, `s`), and checks each frame of a
  save. The name of the current file in the tree has the text box of
  a row that is not current. A presentation check puts wrapped lines
  above the cursor and checks the cursor's screen y when the column
  goes and comes (`T`, the arrow, a resize across a threshold); a
  line check reads the three lines' thickness and colour. A cursor
  check reads the screenshot's pixels at the top and bottom edges of
  each cursor target (a header, a folded header, a code line, a
  comment, a file comment, an "unchanged" row) and expects the
  accent, in both themes and layouts, with Wrap on and off and the
  tree hidden; an "unchanged" row keeps its height. The library's
  separator wrapper is opaque, so the cursor of an "unchanged" row is
  an overlay on the wrapper, not a shadow of the row. koa's DOM tests run in a
  `node:vm` context, which lacks the custom elements, shadow roots and
  layout that the libraries need.
- **Visual checks** (`make -C kodiff visual`, the stage
  `kodiff-visual`) capture each state of the mockup's State menu at
  its width, in light and dark, against a repository made from the
  mockup's patch; references are in `kodiff/visual/__Snapshots__/`.
  They use the pixel compare and capture modules of `koa/visual/`.
- **The performance gate.** `node kodiff/scripts/bench.mjs BUILD...
  mixed|folded` runs the 2,000-file patch of "Performance" (or 2,000
  deleted files, which all start folded) three times against each
  built `BUILD` directory and prints the medians of the first rows
  and of the largest `j`, scroll and `J` step. A step ends at the
  second animation frame after it, so the resolution is one frame.
  A change to the page compares its build with the build before it
  in the same session: absolute times depend on the machine. It is
  not a stage of `make verify`.
- The `ts` stage runs `make -C kodiff typecheck test`, and the app's
  `ko-test` stage builds kodiff for the worker test.
  `scripts/checks.sh` selects these stages for `kodiff/`, and
  `kodiff-page` also for `webview/app/`, because the runtime is part
  of kodiff's program. Two Kido.app tests in
  `app/KoTests/WebviewPaneTests.swift` run the built kodiff: in a
  terminal pane, and as a page pane of a repository with one
  untracked file; each waits for tokens from a ready worker. CI installs
  kodiff and runs the installed `kodiff --help`.

kodiff signals only its own children: a `ko api` call at its
deadline and its stream of `/client` at the end of an edit through
`ChildProcess.kill`, and a git call through
`execFile`'s timeout of 10 s. Lint refuses `process.kill(` in
`kodiff/`.

## Release

kodiff has its own formula and versions, and follows no other
product's release ([release.md](release.md), "kodiff", gives the
mechanics). The formula depends on Node only: not on git
("Failures") and not on ko, which kodiff needs only at run time.

## Later

- A Kido.app command that opens kodiff as a page pane for a pane's
  directory is a new design; it needs `Command::Webview`
  (plans/node-app.md).
- A refresh of the diff with comments that follow their lines.
