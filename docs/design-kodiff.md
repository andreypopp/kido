# kodiff: design

kodiff is a review page for a diff. It is a Node program with a
webview page: it reads one diff, shows a file tree and the diff, and
lets the user write comments on lines, ranges and files. One action
sends the comments as one Markdown prompt to an agent of the ko
session. `@pierre/diffs` draws the diff and `@pierre/trees` draws the
tree.

`app/design/kodiff/NOTES.md` and `app/design/kodiff/mockup.html` are
the approved look: the layout, the Band comment, the comments-only
mode, the Send button with its agent menu, the viewed marks and the
key map. This file does not repeat them. It holds the program's
semantics, the decisions and the reasons for them. The record shapes
are in `kodiff/records.ts` and `kodiff/review.ts`.

kodiff uses the webview SDK (`webview/index.ts`; design-koa.md, "The
webview SDK") in terminal webview mode: a user or an agent types it in
a shell. It is not a page pane, and Kido.app has no command that
opens it ("Later").

## Ownership

The program (`kodiff/kodiff.ts`) owns the input, git, the review and
the ko calls. It has no npm runtime dependency. The page
(`kodiff/page/`) parses the patch, renders it and owns the view state
and the composer's text. The page writes patch text, paths and
comment text only as text nodes.

- `kodiff/git.ts` is the one module that runs git.
- `kodiff/agents.ts` is the one module that runs `ko`.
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
sent state, the chosen agent and the layout choice are in the
program's memory until it ends. No file holds them, and the Split or
Stacked choice lasts for one run (user).

**The diff is read once, at the start.** kodiff has no refresh: a
comment is bound to line numbers of that diff. A file is its index in
the patch's order, not its path: a patch of several commits can name
one path twice.

## Command line and input

`kodiff --help` prints the usage. `RANGE` is one argument; a value
that starts with `-` and a second `RANGE` are usage errors, which
exit 124. `-- PATH...` limits a git diff and is a usage error for a
patch from stdin.

| Arguments | stdin | Input |
| --- | --- | --- |
| `RANGE` | any | git; stdin is not read |
| none | not a terminal | the patch from stdin, read to its end |
| none | a terminal | git: the uncommitted changes with the untracked files |

The program reads stdin before it starts the view, so a pane program
with no terminal on stdin (an agent's tool call) passes `RANGE`.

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

In a pane, the program shows the page when the SDK reports support,
and again on each later `supported: true`. While no client supports
webviews, it prints one notice and continues to serve. With no view
at all it prints `kodiff: run it in a Kido pane, or pass --browser`
and exits 1. `--browser` uses the SDK's browser target and prints the
URL. `SIGINT`, `SIGTERM`, `SIGHUP` and the page's Close close the
view and exit 0. An input failure does not end the program: the page
shows it.

`kodiff/bin/kodiff` refuses a Node older than 24, sets the terminal
title and runs `kodiff.ts` from a checkout or the bundled
`share/kodiff/kodiff.js` of an install, both relative to its own
path.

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

`kodiff/kodiff.ts` serves the routes; `kodiff/records.ts` holds their
records and validates each request body. One document holds the
page's script and style inline, as koa's does (design-koa.md, "One
document, one instance"). `/worker.js` is the highlighter's worker,
served from the page's own origin ("Performance").

**The review has a revision.** The page sends the whole review after
each change, with the revision that it loaded. The program stores it
and increases the revision. A stale revision gets 409 with the
current review, which the page takes. After each `PUT /review` the
program sends a `review` event on `/events`, and each other page
loads `/state`. Thus a page that loads again and a second client of
the same pane show the same review. The composer's text is page state
and is lost with its page.

**`/file` serves only the entries of the diff**, by index: a side
from its blob, or, for the new side of a working-tree diff, from the
file under the repository root. The page never names a path or an
object id. A binary entry, a side over 4 MiB and a patch from stdin
get 404, so a patch from stdin shows "N unchanged lines" with no
Show.

## The review

- "Not sent" is a comment without `sent`. The counts of the foot and
  of the tree are derived, never stored.
- The layout under 700 px is stacked and is not stored; `layout` is
  the choice for a wide pane.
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
  `l`. A comment on opened context takes its quoted text from `/file`,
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
- Order: the files in the patch's order; in a file, its file comments,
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
pane's parent, and `POST /prompt` to send. The shapes come from
`webview/ko-api.d.ts`. A runtime pane can use them: the runtime gate
of `ko_server/src/state/runtime_ops.rs` names them. Outside a pane the
list is unavailable and the menu has Copy only.

- **The nearest agent** is the pane's `parent` when it is a candidate
  (an agent opened kodiff as its child pane), else the first
  candidate, which is in the pane's window first. The second part is
  the rule of the palette's Prompt (design-app.md, "Prompt mode") for
  a source that is no agent. The button's agent is `review.agent`
  while it is a candidate, else the nearest.
- The page loads `/agents` at its start and each time the Send menu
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
- A stale revision in `/send` gets 409 and sends nothing; a `/send`
  while another runs is `refused` and starts no `ko`. The page takes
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
- **Pairing.** `disableLineMatching` keeps the patch's order, so a
  change block pairs its lines by index, and `rows.ts` uses the same
  rule for `h` and `l`.
- **Comments.** The Band and the composer are annotations: kodiff's
  own elements in the library's slot under a line. A file comment is
  a file annotation in its side's column, so in the split layout it
  has the column's width (user). "Renamed with no change" and the
  binary notice are file annotations too.
- **Comments only.** The library has no filter of lines, so
  `page/excerpt.ts` makes a small patch for each file with comments
  (real line numbers, one hunk for each group) and the mode is a
  second item list with the same annotations. The "@@ lines" label is
  written after render, because `CodeView` does not pass the custom
  separator callback.
- **Focus.** Focus cannot stay on rows that the library unmounts, so
  the scroll root has the focus, and a hidden light-DOM element holds
  the cursor row's spoken text as `aria-activedescendant`.
- **Find.** WebKit's find sees only mounted rows. `page/find.ts`
  defines `window.__koFind` and `window.__koFindCancel`
  (design-app.md, "Webview panes") over the library's search, which
  gives counts, not places: the module also scans the code with the
  library's scan and merges the comments' matches in row order. The
  library's search panel is hidden, and the focus goes back to the
  diff after the library opens a search (user).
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
names kodiff. The build fails when `page.js` exceeds 3.5 MB (user;
unit 1 measured 3,177,563 bytes), when it names `react` or
`react-dom` (optional peers that are not installed), and when the
worker is not self-contained or evaluates code. The highlighter is
Shiki with its JavaScript regex engine, because ko's CSP has no
`wasm-unsafe-eval` and does not change for kodiff (user).
`kodiff/scripts/build.ts` writes `NOTICES.md` beside the bundle with
the licence texts of the bundled packages, which their licences
require of a copy.

## The page

- **Widths.** Under 560 px the layout is narrow (the tree moves into
  the Files menu, the same host), under 700 px stacked.
- **The tree's selection** follows the diff's scroll.
- **Theme.** The page uses the `--ko-*` properties with the fallback
  of `webview/theme.css`. Token colours are a CSS-variable theme whose
  variables (`--diffs-token-*` in `page/page.css`) come from
  `--ko-color-1` to `--ko-color-5` (user), so a `ko-theme` event
  changes every colour with no new highlight; only the light or dark
  type goes to the libraries again.
- **Keys.** `page/keys.ts` is one table: for each mode and key, an
  action and the text of the `?` card. The card and the one `keydown`
  listener read it. A key changes the mode and the cursor at once,
  from the data; the view renders and scrolls after. There is no
  queue of keys. A key that arrives in composer mode before the
  textarea exists is dropped, never run as a command. In the composer
  and the filter no letter is a command. Space moves by the rows that
  fit, with each row's measured height and 19 px for a row not
  measured.
- **One toast.** Every writer (delete with Undo, an error, a send
  result, Copy, the close warning) uses one page function.
- **Close.** `q` with comments that are not sent arms a 3 s deadline;
  a second `q` that is not a key repeat closes. The Send button does
  nothing while the composer is open.

## Performance

- The diff and the tree are virtual lists, and the page parses the
  patch once.
- A file that starts folded is not highlighted until it opens. A file
  with more than 20,000 lines in its hunks, a language outside the
  list, and a line over 1,000 characters are plain text.
- Highlighting runs in the diff library's worker pool, with its
  default size, when a file comes into view (user). The program serves
  `/worker.js` from the page's origin, so ko's CSP permits the worker
  unchanged; the page resolves the grammars and sends them to the
  workers, so the worker bundle holds none. Until its tokens arrive,
  a row shows plain text with the diff colours. If no worker starts,
  the library highlights on the main thread. A token result replaces
  all rows of a file, so the page finishes a click whose control the
  replacement interrupted.
- `/file` is asked once for each file that needs it: the page caches
  the contents by file.

Measured in WebKit on a made patch of 2,000 files (12.6 MB), with
the worker pool: 283 ms to the first rows, at most 33 ms for one `j`
step, at most 48 ms for one page of scroll. The targets are 1 s to
the first rows and no step over 50 ms. On the main thread, Shiki took
570 ms of the start and up to 205 ms of a scroll into new files,
which is the reason for the pool. A browser check cannot show that a
pane on `ko://` starts a worker, so the Kido.app test
`testKodiffHighlightsInModuleWorker` in
`app/KoTests/WebviewPaneTests.swift` runs the built kodiff in a real
pane and waits for tokens from a ready worker with no fallback.

## Development and checks

The layout is koa's (dev-koa.md): `kodiff/Makefile` builds
`build/kodiff/` (`bin/kodiff` and `share/kodiff/`: `kodiff.js`, the
page files, `worker.js`, `NOTICES.md`), and `make -C kodiff install
PREFIX=...` installs it. The install has no `node_modules`. From a
checkout, `node kodiff/kodiff.ts` bundles the page in memory. The
targets are `typecheck`, `lint` (koa's `koa/scripts/lint.py`, whose
globs take `kodiff/`), `test` (`FILE=` for one file), `check`, `page`
and `visual`. The checks use local fixtures, loopback HTTP and a fake
`ko`, never the user's ko server; only the setup (`npm ci`,
Playwright's WebKit) downloads.

- **Unit tests** (`*.test.ts`, `node --test`) cover the pure modules,
  and `kodiff.test.ts` runs the built program with `--browser`, an
  `open` stub and the fake `ko` of `kodiff/testdata/ko.ts`, which
  records its calls and answers from a plan. A repository for the
  git cases is made under `/tmp` by `kodiff/testdata/repository.ts`.
- **Page checks** (`make -C kodiff page`, the stage `kodiff-page`)
  run the real page and the real libraries in Playwright's WebKit
  against the real program. They read the DOM through the shadow
  roots and check the DOM, the interactions and the layout rules of
the pins, the composer and the key card. koa's DOM tests run in a
  `node:vm` context, which lacks the custom elements, shadow roots and
  layout that the libraries need.
- **Visual checks** (`make -C kodiff visual`, the stage
  `kodiff-visual`) capture each state of the mockup's State menu at
  its width, in light and dark, against a repository made from the
  mockup's patch; references are in `kodiff/visual/__Snapshots__/`.
  They use the pixel compare and capture modules of `koa/visual/`.
- The `ts` stage runs `make -C kodiff typecheck test`, and the app's
  `ko-test` stage builds kodiff for the worker test.
  `scripts/checks.sh` selects these stages for `kodiff/`. CI installs
  kodiff and runs the installed `kodiff --help`.

kodiff signals only its own children: a `ko api` call at its
deadline through `ChildProcess.kill`, and a git call through
`execFile`'s timeout of 10 s. Lint refuses `process.kill(` in
`kodiff/`.

## Release

kodiff has its own formula, `Formula/kodiff.rb` in
`andreypopp/homebrew-tap`, and its own versions, tagged
`kodiff/N.N.N`. The formula installs the tarball
`kodiff-N.N.N.tar.gz` of the tag's GitHub release, with `bin` and
`share` of `build/kodiff`, and depends on Node only: not on git
("Failures") and not on ko, which it needs only at run time. kodiff
follows no other product's release. `scripts/release.sh kodiff
VERSION` refuses uncommitted changes in `kodiff` and `webview` and
requires a version increase; it has no removed-name check, because
kodiff has no tools or commands that a running pane depends on
(release.md).

## Later

- **A page pane** (plans/webview-panes.md): kodiff then needs a root
  status record with the source as its title, the SDK's close event
  with the "comments are not sent" question, and an argument in each
  launch, because stdin is the lifetime pipe. A Kido.app command that
  opens kodiff for a pane's directory is a new design.
- A refresh of the diff with comments that follow their lines.
