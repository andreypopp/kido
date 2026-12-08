# kodiff: a review page for a diff

Status: design only. No code exists. The shapes below are proposals
until the code defines them. The page's look, layout, comments,
review, viewed marks and keys are in `app/design/kodiff/NOTES.md`
with `app/design/kodiff/mockup.html`, which the user approved; this
plan does not repeat them. "D" marks a decision of this plan; "(user)"
marks a decision of the user.

kodiff is a Node program with a webview page. It reads one diff,
shows a file tree and the diff, and lets the user write comments on
lines, ranges and files. One action sends the comments as one
Markdown prompt to an agent of the ko session. `@pierre/diffs` draws
the diff and `@pierre/trees` draws the tree.

## Decisions of the user

1. `<patch> | kodiff` reads a patch from stdin. `kodiff RANGE` reads
   the diff from git, with git's range syntax.
2. The mockup and NOTES.md are the design: the layout, the Band
   comment, the comments-only mode, the Send button with its agent
   menu, the viewed marks and the key map. Its eight numbered
   decisions apply (NOTES.md, "The user's decisions").
3. `@pierre/diffs` and `@pierre/trees` render the diff and the tree.
4. kodiff follows konfigure (plans/konfigure.md) for its layout,
   build, tests and release: its own directory, a bundled install
   with no `node_modules`, its own tag and formula.
5. (2026-12-07) `kodiff A` with one revision shows the change of
   commit A. No argument, with a terminal on stdin, shows the
   uncommitted work with the untracked files. The working tree
   against a revision is `git diff A | kodiff`.
6. (2026-12-07) The highlighter is Shiki with its JavaScript regex
   engine and a fixed list of about 26 languages in the bundle. The
   page has a size limit (item 11). ko's CSP does not change.
7. (2026-12-07) The Split or Stacked choice lasts for one run. kodiff
   has no state on disk.
8. (2026-12-07) The tree's differences from the mockup are accepted:
   the comment count is an accent number, a rename's row shows the
   new name only, and a file comment can have its column's width in
   the split layout.
9. (2026-12-07) Syntax colours have no rule of @kido-app-design. The
   layout unit proposes a mapping from Kido's existing colour
   variables.
10. (2026-12-07) The dependencies `@pierre/diffs` and `@pierre/trees`,
    with their transitive packages, are approved, in the page bundle
    only ("Dependencies").
11. (2026-12-08) The limit of the page is 3.5 MB of the minified
    `page.js`, with all 26 languages. Unit 1 measured 3,177,563
    bytes.
12. (2026-12-08) The library's search panel is not shown: kodiff's
    CSS hides it, and the page moves the focus back to the diff
    after the library opens a search.
13. (2026-12-08) The page's differences from the mockup that the
    libraries force are accepted: the full diff shows gap rows and
    no "@@" rows, the stacked layout has one number column, the tree
    nests folders, and the page uses the real kido-dark accent and
    red.
14. (2026-12-08) A line comment is allowed on context that "Show"
    opened outside the hunks. A range stays in one region, a hunk or
    a gap. The message and the comments-only mode take such a line's
    text from `/file`.
15. (2026-12-08) A Save that changes a sent comment's text removes
    its sent mark, so the comment goes with the next Send. A Save
    with the same text keeps the mark.
16. (2026-12-08) The syntax colours of unit 3 are approved: the
    `--diffs-token-*` table in `kodiff/page/page.css`.
17. (2026-12-08) The highlighter runs in a worker pool in the first
    release. The program serves the worker file from the page's own
    origin, and a check shows that a pane's page starts the worker
    under ko's CSP. Unit 7 measured a scroll into new files at up to
    205 ms on the main thread.

## Decisions of this plan

- **D1.** The page parses the patch and renders it. The program
  reads the input, runs git, keeps the review and talks to ko. The
  program has no npm runtime dependency.
- **D2.** The program keeps the review (comments, viewed marks, sent
  state, chosen agent, layout choice) in memory for its own life.
  Kido releases a hidden page and loads it again (docs/design-app.md,
  "Webview panes"), and two clients can show one pane. "Comments
  live for the page only" thus means: until the program ends. No
  file holds them.
- **D3.** The diff is read once, at the start. kodiff has no refresh:
  a comment is bound to line numbers of that diff.
- **D4.** kodiff uses two existing routes through `ko api`: `GET
  /prompt/resolve` and `POST /prompt`, with `GET /layout` and `GET
  /panes/{id}` for the agents' states and the pane's parent. It
  needs no new route.
- **D5.** The diff is one `CodeView` of `@pierre/diffs`, which
  virtualizes all files in one scroll. kodiff adds its parts through
  the library's public options only. It does not patch the library.
- **D6.** The highlighter runs in a worker pool (user decision 17,
  "Performance").

## Non-goals

- A refresh of the diff, a watch of the working tree, or a second
  diff in one run.
- Replies, authors, a resolved state, and comments that outlive the
  program (user).
- An edit of a file, a stage or a revert action.
- A page pane (plans/webview-panes.md) and a command of Kido.app
  that opens kodiff. kodiff is a program that the user or an agent
  types in a shell; it uses terminal webview mode. "Later" names
  what a page pane needs.
- Rendering in `ko_tui`.

## Command line

    kodiff [--browser] [RANGE] [-- PATH...]

- `RANGE` is one argument. A value that starts with `-` is a usage
  error. A usage error exits 124; `--help` prints the usage.
- `--browser` uses the SDK's browser target. The program prints the
  URL and opens it. The agent list needs `KO_PANE`, not the target:
  outside a pane it is not available ("Agents").
- `PATH...` after `--` limits a git diff to those paths. It is a
  usage error for a patch from stdin.
- In a pane, the program shows the page when the SDK reports support
  and again on each later `supported: true`, as
  `webview/example/hello.ts` does. While no client supports
  webviews, it prints one notice and continues to serve.
- When `webview()` returns no view, the program prints `kodiff: run
  it in a Kido pane, or pass --browser` and exits 1.
- An input failure does not end the program: the page shows it
  ("Failures").
- `SIGINT`, `SIGTERM`, `SIGHUP` and the page's Close (`q`) close the
  view and exit 0. The program prints nothing on stdout but the
  notices above.

`kodiff/bin/kodiff` is konfigure's wrapper: it refuses a Node older
than 24, sets the terminal title and runs the program.

**Which input.**

| Arguments | stdin | Input |
| --- | --- | --- |
| `RANGE` | any | git; stdin is not read |
| none | not a terminal | the patch from stdin, read to its end |
| none | a terminal | git, the uncommitted changes |

The program reads stdin before it starts the view. A patch of zero
bytes is the failure `empty`. A pane program with no terminal on
stdin (an agent's tool call, a page pane) therefore passes `RANGE`.

**Which git commands.** `kodiff/git.ts` is the one module that runs
git. Each call has an argument list, no shell, `--end-of-options`
before a revision, and these fixed options: `-c core.quotePath=false
diff --no-color --no-ext-diff --no-textconv -M --full-index
--src-prefix=a/ --dst-prefix=b/`. The fixed prefixes and the rename
option make the patch independent of the user's git configuration.

| `RANGE` | Diff | Label in the page |
| --- | --- | --- |
| `A..B` | `git diff A B` | as typed |
| `A...B` | `git diff A...B`: from the merge base of A and B to B | as typed |
| `A` (one revision) | the change of commit A: `git diff A^1 A`; for a root commit, the empty tree to A | as typed |
| none | `git diff HEAD`, then each untracked file that git does not ignore, as an added file | "working tree" |

- `A..` and `..B` take `HEAD` for the empty side, as git does.
- Before the diff, `git rev-parse --verify` resolves each side to a
  commit. A failure is `bad_range` with git's message.
- `git rev-parse --show-toplevel` gives the directory. A failure is
  `no_repository` with git's message. The diff runs in that
  directory, so the paths are relative to the repository root.
- A repository with no commit: the working-tree diff is against the
  empty tree.
- Untracked files come from `git ls-files --others
  --exclude-standard -z`. The program makes each one's patch with
  `git diff --no-index -- /dev/null PATH` and adds it after the
  tracked files. At most 500 untracked files; the page's source line
  names the number that it left out.
- With the patch, `git diff --raw -z` and `--numstat -z` of the same
  range give one `Entry` for each file: its paths, its two blobs and
  its binary mark. The program does not parse patch text for them.

## Layout and build

    kodiff/
      bin/kodiff
      kodiff.ts        arguments, startup, HTTP dispatch, lifecycle
      git.ts           every git call: range, patch, entries, blobs
      agents.ts        every ko call: candidates, states, send
      records.ts       shared and pure: the route records
      review.ts        shared and pure: the review and its operations
      markdown.ts      shared and pure: the message for the agent
      page/
        page.html, page.css, tsconfig.json
        page.ts        startup, state, the mode and its dispatch
        files.ts       pure: the page's file model from the parsed patch
        rows.ts        pure: the cursor and its moves
        keys.ts        pure: the key table
        excerpt.ts     pure: the comments-only diff
        view.ts        the one module that calls @pierre/diffs
        tree.ts        the one module that calls @pierre/trees
        langs.ts       the bundled language list
      scripts/         test.sh (koa's shape, with koa/scripts/node.sh)
      testdata/        fixtures: patches and a script that makes a repository
      visual/          page checks and visual checks
      Makefile, package.json, package-lock.json, tsconfig.json

`records.ts`, `review.ts` and `markdown.ts` use no Node and no DOM
global; the program and the page import them. The pure page modules
use no DOM global, so `node --test` runs them.

The build is konfigure's, with these differences:

- `build/kodiff/share/kodiff/kodiff.js` is the program with
  `webview/index.ts` in one Node ESM file. It holds no npm package:
  the bundle exists so that the install has the same shape as
  konfigure's.
- `build/kodiff/share/kodiff/page.{html,js,css}` is the page bundle,
  target `safari26`. It holds both libraries. The program reads the
  three files once at startup and serves one document with the
  script and the style inline, as koa does (docs/design-koa.md, "One
  document, one instance"). From a checkout, `node kodiff/kodiff.ts`
  bundles the page in memory with the checkout's esbuild.
- esbuild's `alias` replaces `shiki/langs` with `page/langs.ts`.
  Without it, one inline script would hold each of Shiki's grammars.
  `kodiff/bundle.ts` also replaces the modules that ko's CSP makes
  unreachable (the WebAssembly backends) and the two theme catalogs
  that kodiff does not use; that list is the one place a library
  update must check. A replaced backend throws an error that names
  kodiff; a page check renders each kind of file and fails on it. The optional peers `react`
  and `react-dom` are not installed; the build fails when the bundle
  names them.
- `build/kodiff/share/kodiff/NOTICES.md` holds the licence and
  notice texts of the bundled packages, which their licences require
  of a copy. The build makes it from `node_modules`.
- The page imports `webview/theme.css`, the fallback theme block
  that plans/konfigure.md moves out of `koa/page/page.css`. The unit
  that lands first makes the move.

## Dependencies

The user approved these packages (2026-12-07). Every package below
is in the page bundle only. The install has no
`node_modules`. Sizes are npm's unpacked sizes.

| Package | Size | Licence | What it brings |
| --- | --- | --- | --- |
| `@pierre/diffs` 1.7.x | 12.6 MB | Apache-2.0 | Patch parser, `CodeView` (virtual list of file diffs), split and stacked layout, annotations, line selection, gutter button, hunk expansion, search. |
| its `shiki` 4.x | 0.6 MB, with `@shikijs/*` (the grammars are about 10 MB), `oniguruma-to-es`, `vscode-textmate` | MIT | The highlighter. The bundle takes the core, the JavaScript engine and the languages of `page/langs.ts`. |
| its `diff` 9.x | 0.6 MB | BSD-3-Clause | Word diff inside a changed line. |
| its `@pierre/highlights` 0.6 | 6.5 MB | Apache-2.0 | A WebAssembly highlighter. Not reached: ko's CSP refuses WebAssembly. |
| its `@pierre/patches`, `@pierre/theme`, `@pierre/theming` | 0.14, 0.84, 0.18 MB | Apache-2.0 | Diff backend (WebAssembly, falls back to `diff`), bundled themes, theme helpers. |
| its `hast-util-to-html`, `lru_map` | under 0.1 MB each | MIT | Markup output, a cache. |
| `@pierre/trees` 1.1.x | 1.5 MB | Apache-2.0 | The virtual file tree: flattened directories, git status lane, row decorations, search, keyboard focus. |
| its `preact`, `preact-render-to-string` | 0.6, 1.1 MB | MIT | The tree's renderer. The tree pins a beta of preact 11. |
| dev: `esbuild`, `typescript`, `@types/node`, `playwright` | | | As koa and konfigure. |

The alternative to the two libraries is a hand-written diff view with
virtualization, split layout, word diff and highlighting: several
thousand lines, which is the reason for the request. Unit 1 reports
the size of `page.js` and the lock file's package list.

`page/langs.ts` names the bundled languages: TypeScript, JavaScript,
TSX, JSX, Rust, Swift, Python, Go, C, C++, Zig, Shell, JSON, YAML,
TOML, Markdown, HTML, CSS, SQL, Ruby, Java, Kotlin, Lua, Dockerfile,
Makefile and diff. A file in another language is plain text. Each
language adds its grammar to the one document, which a remote client
loads through the proxy, so the build fails when the minified
`page.js` has more than 3.5 MB (user).

## Program and page

The program owns the input, git, the review and the ko calls. The
page owns the parsed diff, the view state and the composer's text.
The page writes patch text, paths and comment text only as text
nodes.

Requests are finite JSON requests, and one `EventSource` reports a
change of the review. Each POST and PUT has `Content-Type:
application/json`.

| Route | Body | Answer |
| --- | --- | --- |
| `GET /` | | the document |
| `GET /state` | | `State` |
| `GET /patch` | | the patch, `text/plain`; it does not change |
| `GET /file?entry=N` | | `Contents`: both sides of entry N |
| `PUT /review` | `{ revision, review }` | `{ revision }`, or 409 with `{ revision, review }` |
| `GET /events` | | `review` events with the new revision |
| `GET /agents` | | `Agents` |
| `POST /send` | `{ revision, target, text, comments }` | `Sent` |
| `POST /quit` | | closes the view and exits |

```ts
type Source =
  | { type: "stdin" }
  | { type: "git"; label: string; directory: string; entries: Entry[]; untrackedLeftOut: number };
type Entry = { path: string; binary?: { bytes: number } };   // by the new path; a deleted file by its old path
type Failure =
  | { type: "empty" }
  | { type: "bad_range"; message: string }
  | { type: "no_repository"; message: string }
  | { type: "not_a_patch"; message: string }
  | { type: "too_large"; bytes: number }
  | { type: "git"; message: string };
type Input = { type: "diff"; source: Source } | { type: "failed"; label: string; failure: Failure };
type State = { input: Input; review: Review; revision: number };
type Contents = { old?: string; new?: string };   // a side that the file does not have is absent
```

`/file` serves only the entries of the diff. The program reads a
side from its blob (`git cat-file blob OID`, with the id that
`--raw` gave) or, for the new side of a working-tree diff, from the
file under the repository root. The page never names a path or an
object id. A binary entry and a blob over 4 MiB get 404.

**The review has a revision.** The page sends the whole review after
each change, with the revision that it loaded. The program stores it
and increases the revision. A stale revision gets 409 with the
current review, which the page takes; the program then sends a
`review` event, and each other page loads `/state`. Thus a page that
loads again, and a second client of the same pane, show the same
review. The composer's text is page state and is lost with its page.

## Data model

`review.ts` owns the review and each operation on it (add, edit,
delete, restore, mark viewed, mark sent). The program and the page
call the same functions.

```ts
type Side = "old" | "new";
type Place =
  | { type: "file" }
  | { type: "lines"; side: Side; first: number; last: number };   // line numbers of that side, first <= last
type Comment = { id: string; file: number; place: Place; text: string; sent?: Delivery };
type Delivery = { at: number; target: string; title: string };    // ms since the epoch; the agent's address and name
type Review = {
  comments: Comment[];               // in the order they were made
  viewed: number[];                  // file indices
  agent?: string;                    // the user's choice; absent: the nearest
  layout: "split" | "stacked";       // the user's choice from 700 px
};
```

- A file is its index in the patch's order. A path is not an
  identity: a patch of several commits can name one path twice.
- "Not sent" is a comment without `sent`. The counts of the foot and
  of the tree are derived, never stored.
- The layout under 700 px is stacked and is not stored; `layout` is
  the choice for a wide pane.
- A deleted comment leaves the review. The page keeps the last one
  and its index for the 5 s of its toast; Undo (and `u`) adds it back
  with its id, place, text and `sent`, at its old index, clamped to
  the list, because another page can change the list meanwhile.
- An edit that changes the text of a sent comment removes `sent`:
  the agent has the old text, so the comment goes with the next Send.
  An edit with the same text keeps `sent`. `review.edit` holds the
  rule (user, item 15).
- A range stays in its anchor's side and region. A file's regions are
  its hunks and the gaps between them; a range never goes from a hunk
  into a gap, and in a gap it stays in the lines shown without a
  break. A drag that crosses to the other side takes the anchor side's
  line of the pointer's row (in a row with none, the nearest row
  toward the anchor that has one). `page/files.ts` holds the one
  pairing of rows, which `rows.ts` reuses for `h` and `l`. Line
  comments in shown context outside the hunks are allowed; unit 6's
  `markdown.ts` and `excerpt.ts` then need that file's `/file`
  contents, also after a page reload.

`page/files.ts` makes the page's file model from the library's
`FileDiffMetadata` and the source's entries: the status (A, M, D, R),
both paths, the counts, the hunks with their line numbers, and the
case of the file's body:

```ts
type Body =
  | { type: "text" }
  | { type: "rename_only" }
  | { type: "binary"; bytes?: number };   // bytes are unknown for stdin
```

A file starts folded when it is deleted, has more than 400 changed
lines, or is a lock file (a fixed list of names in `files.ts`).
"Folded" is view state of the page: a set of file indices.

## Failures

The page shows a failure as NOTES.md's error page ("Files without a
text diff, and errors"). `label` is the range as typed, "working
tree" or "patch from stdin".

| Failure | From |
| --- | --- |
| `empty` | stdin of zero bytes; a git diff with no file |
| `bad_range` | `git rev-parse` refuses a side |
| `no_repository` | no repository at the working directory |
| `not_a_patch` | the program finds no file header in stdin, or the library's parser throws (`throwOnError`); the page makes this case with the parser's words |
| `too_large` | the patch has more than 64 MiB; designer's addition |
| `git` | git is not on PATH, or a git command fails in another way |

## The message for the agent

`markdown.ts` makes one text from the source, the files and the
comments to send. The page calls it, because the page has the lines.
Send and Copy as Markdown use the same function.

- The comments to send are those without `sent`. Copy as Markdown
  with no such comment copies all comments.
- Order: the files in the patch's order; in a file, its file
  comments, then the line comments by first line, then by the order
  they were made.
- A fence is longer than each run of backticks in its lines.
- A quote has at most 12 lines, then `… N more lines`. Each line has
  its mark: `+`, `-` or a space.
- The text of a comment is sent as typed.

````markdown
Review of `main...feature` in /Users/a/project

## ko_server/src/conn.rs

On the file:

Split this file before the next change.

Lines 115-117 (new):

```diff
+    let batch = Batch::new();
+    batch.push(frame);
+    self.flush(batch)?;
```

The flush can fail after the push. Keep the frame.

## docs/old.md → docs/new.md

Line 6 (old):

```diff
-The server reads the file twice.
```

Why did this sentence go?
````

A patch from stdin starts with `Review of a patch from stdin`. A
message of more than 1 MiB is not sent: ko's request body has that
limit (`MAX_BODY` in `ko_wire/src/http.rs`). The page says so and
offers Copy.

## Agents and sending

`kodiff/agents.ts` is the one module that runs `ko`. It reads
`KO_PANE` once, as the `from` of both routes; ko itself adds the
pane's identity headers. Each call has a deadline of 5 s.

```ts
type Agents =
  | { type: "agents"; rows: AgentRow[]; nearest?: string }   // nearest is absent when rows is empty
  | { type: "unavailable"; message: string };                // no KO_PANE, or ko refused
type AgentRow = { target: string; title: string; window: "this" | "other"; state?: AgentState };
type Sent =
  | { type: "sent"; at: number; revision: number }
  | { type: "refused"; message: string }
  | { type: "uncertain"; message: string };
```

- **The list** is `ko api /prompt/resolve?from=PANE`: the session's
  live agents and their promptable records, the pane's window first
  (docs/protocol.md, section 11). `ko api /layout` gives the pane's
  window, for `window`, and each agent pane's status, for `state`. A
  record candidate has no state. `AgentState` is the type of
  `webview/ko-api.d.ts`; `agents.ts` writes no wire shape by hand.
- **The nearest** is the pane's `parent` when it is a candidate (an
  agent opened kodiff as its child pane), else the first candidate.
  The second part is the rule of the palette's Prompt
  (docs/design-app.md, "Prompt mode") for a source that is no
  agent. The button's agent is `review.agent` when it is still a
  candidate, else the nearest.
- The page loads `/agents` at its start and each time the Send menu
  opens. kodiff does not follow the layout between those times.
- **Send.** The page posts the text, the target and the ids of the
  comments in the text. The program mints one message id (8 to 64
  characters of the pattern of `MessageId`) and runs `ko api -X POST
  --input - /prompt` with a `SendPrompt` body. It sends once and
  never again by itself.
  - Exit 0: `sent`. At the start of the send the program keeps the
    text of each named comment; `review.markSent` marks only the
    comments that still have that text, because an edit that
    arrives during the send is not in the message (item 15). It
    answers with the new revision.
  - An error body of kind `invalid`, `refused`, `no_agent`,
    `multiple_agents` or `not_found`: `refused`, with ko's message.
    Nothing was delivered. Retry is a new send with a new id.
  - Any other end (a deadline, a lost connection, `io`,
    `unavailable`): `uncertain`. The page shows "may have arrived;
    not resent" and Copy. A paste target has no deduplication, so a
    repeat could type the review twice.
- A stale `revision` in `/send` gets 409 and sends nothing. A
  `/send` while another runs is `refused` and starts no `ko`. The
  page takes the text, the ids and the revision from one review in
  its queue of writes, so a pending edit is in the message or not
  named in it.
- No agent, and `unavailable`: the button is "No agent" and off; the
  menu has Copy as Markdown only.
- **Copy** writes the clipboard in the key's or the click's gesture
  on the page, through a `copy` event as koa's page does. It needs
  no route.
- A runtime pane can use both routes (the runtime gate of
  `ko_server/src/state/runtime_ops.rs` names them).

## The libraries

Read on 2026-12-07 from `pierrecomputer/pierre` (`packages/diffs`,
`packages/trees`, `skills/diffs`, `skills/trees`).

**What the design gets from `@pierre/diffs`.**

- `parsePatchFiles(text, { throwOnError: true, disableLineMatching:
  true })` parses a git patch of several files, and of several
  commits, into `FileDiffMetadata`: paths, the change type (`change`,
  `rename-pure`, `rename-changed`, `new`, `deleted`), hunks with line
  numbers, and both object ids.
- `CodeView` shows many diff items in one scroll root, with
  virtualization, sticky headers (`stickyHeaders`), `diffStyle`
  `split` or `unified`, `overflow: "wrap"`, and `scrollTo` for an
  item, a line or a range. `itemMetrics` takes the 28 px header and
  the 19 px line.
- An item has `collapsed` and `annotations`; `updateItem` with a new
  `version` changes one file.
- An annotation is `{ side, lineNumber, metadata }`; `lineNumber: 0`
  is a file annotation. `renderAnnotation` returns kodiff's own
  element, which the library puts in a slot under the line, in the
  column of its side. Several annotations of one line share the row,
  in order. So the Band and the composer are kodiff's DOM and
  kodiff's CSS.
- `renderCustomHeader` returns kodiff's own header element.
- `enableLineSelection` with `controlledSelection`, the
  `onLineSelection*` callbacks and `setSelectedLines` give the range:
  a drag over the numbers and a Shift-click. `enableGutterUtility`
  and `onGutterUtilityClick` give the + button, which kodiff styles
  through `unsafeCSS`; the library throws when `renderGutterUtility`
  is set with `onGutterUtilityClick`.
- `loadDiffFiles` gives the library both sides of a file, so "N
  unchanged lines · Show" can show them; `expandHunk`, `revealLine`,
  `isLineInCollapsedContext` and `getNearestRenderableLine` are on the item's
  instance.
- `openSearch({ query })`, `navigateSearch` and
  `onSearchStateChange` search every item, also those that are not
  mounted.
- Colours are CSS custom properties (`--diffs-*-override`) that cross
  the shadow root, with `unsafeCSS` for the rest. A registered
  CSS-variable theme gives token colours as variables.

**What it gets from `@pierre/trees`.** `FileTree` with
`flattenEmptyDirectories`, `itemHeight: 22`, `gitStatus` (its lane
shows A, M, D, R in a colour), `renderRowDecoration` (text with
coloured parts), `setSearch` with `hide-non-matches`, `focusPath`,
`scrollToPath`, selection, `data-item-path` on each row,
`--trees-*-override` properties and `unsafeCSS`.

**Gaps, and the plan's answer.** Unit 1 writes a pin test for each
row marked "pin": a page check that fails when the library does not
do what the answer needs. A pin that fails goes to the user with the
alternative before the later units start.

| NOTES.md asks | The library | Answer |
| --- | --- | --- |
| A cursor row in the diff, with marks on a code line, a header and an "unchanged" row | No cursor outside its editor. Rows are in a shadow root and are patched by key; a foreign attribute is lost on a patch. | kodiff owns the cursor (`rows.ts`). `view.ts` sets `data-kodiff-*` attributes on the mounted rows in `onPostRender`, and `unsafeCSS` styles them. Pin: `onPostRender` runs after each patch of rows. |
| A 2 px accent bar on the numbers of commented lines, one line with the band's bar | No public line decoration for a diff. | The same marks, with a rule for the annotation row's gutter cell. Pin: the two bars have one x and one width in split and stacked. |
| A range in one file, one side and one hunk | A selection can cross sides and hunks. | The selection is controlled: `onLineSelectionChange` gives the range, `review.ts` cuts it to the anchor's side and hunk, `setSelectedLines` shows the result. |
| `V`, Shift-arrows, `c`, Return | No keyboard selection. | kodiff's cursor makes the range and calls `setSelectedLines`. |
| `h`, `l` between the sides of one row | The split pairing is internal. | `disableLineMatching` keeps the patch's order, so a change block pairs its lines by index. `rows.ts` uses the same rule. Pin: a block of 3 deleted and 5 added lines has 5 rows, the first 3 paired. |
| "N unchanged lines · Show" for each diff | A patch has only its own lines. Expansion needs both files. | A git source loads them through `/file`. A patch from stdin shows "N unchanged lines" with no Show. Pin: when the library calls `loadDiffFiles`; a call for each mounted file, not for each Show, is accepted. |
| The cursor's moves over hidden context | The library owns which context shows, with no event for its own Show button. | kodiff keeps no copy. `rows.ts` asks the mounted instance (`isLineInCollapsedContext`, `getNearestRenderableLine`). Pin: an item that leaves the window and comes back keeps its shown context; if not, `view.ts` keeps the shown regions and applies them on mount. |
| A file comment at the full width in split | A file annotation belongs to one side's column. | It is on the new side (the old side of a deleted file), with the width of its column: an accepted difference (user). Unit 1 found that the annotation's grid is the column's own subgrid. Pin: the width equals the column's width. |
| "Renamed with no change", "Binary file, 184 KB" | A diff with no hunk shows a header only. | A file annotation with kodiff's notice element. Pin: a file annotation shows for an item with no hunk; else the text goes into the header. |
| A file that is only added or deleted is one column in split | Not confirmed. | Pin. If not, accepted: `diffStyle` is one option of the whole list. |
| Comments only: commented lines with two lines before | No filter of lines. | `excerpt.ts` makes a small patch for each file with comments (real line numbers, one hunk for each group) and parses it; the mode is a second item list with the same annotations. `hunkSeparators: "metadata"` gives the "@@" line. |
| One composite with a roving focus | Focus cannot stay on rows that the library patches and unmounts. | The scroll root has the focus. A hidden element in the light DOM holds the cursor row's spoken text and is the root's `aria-activedescendant`. |
| Command-F over the page's text | WebKit's find sees only mounted rows. | The page defines `window.__koFind` and `window.__koFindCancel` (docs/design-app.md, "Webview panes") over the library's search, with the library's panel hidden by kodiff's CSS and the focus moved back to the diff (user). Comment text is in the count through kodiff's own match list. Pin: matches, navigation and the state callback work with the panel hidden and the focus on the diff. |
| Letters are commands in the tree (`j`, `k`, `h`, `l`, `v`) | With `search: true` each letter opens the tree's own search. | `search: false`. kodiff's filter field is its own input, which calls `setSearch`. `tree.ts` takes the keys at the host and sends the matching arrow key into the tree. Pin: `setSearch` filters with `search: false`; a sent arrow key moves the focus. |
| A row: viewed check, comment pill, `+n −n`, viewed rows at 50% | One decoration of coloured text; no call that reads the decorations again. | The decoration is the check, the count and `+n −n` as parts. The viewed tone is a rule in a style sheet that `tree.ts` adds to the tree's open shadow root, by `data-item-path`. Pin: `setComposition` makes mounted rows read their decoration again. The count is an accent number, not a pill, unless `unsafeCSS` reaches the part: an accepted difference (user). |
| A rename row shows "old → new" | A row is one path's name. | The row shows the new name, with the old path in its title. The diff's header shows both. An accepted difference (user). |
| The layout choice in the webview's storage | A pane's page has a non-persistent store (docs/design-webview.md). | The program keeps `review.layout` for the run only (user). |
| The highlighter | Shiki loads each grammar with a dynamic import; `@pierre/highlights` and the worker's defaults need WebAssembly or a worker file. ko's CSP has no `wasm-unsafe-eval`. | Shiki with its JavaScript engine in the library's worker pool (user). Pins: the worker starts from `/worker.js` under ko's CSP; Shiki's JavaScript engine runs under ko's CSP in WebKit with no `eval`. |

## The page

NOTES.md gives the look. These are the parts that the code needs.

- **Regions.** The tree column (source lines, filter, tree, foot),
  the diff (the `CodeView` root) and the overlays (toast, Send menu,
  key card, narrow Files menu). The narrow layout moves the same
  `FileTree` host into the Files menu; it does not make a second
  tree.
- **Widths.** A `ResizeObserver` on the body gives the pane's width:
  under 560 px narrow, under 700 px stacked. The 207 px at the top
  right stay empty at each width.
- **The tree's selection** follows the diff's scroll: `CodeView`'s
  scroll subscription gives the first item in view.
- **Theme.** The page uses the `--ko-*` properties of Kido.app with
  the fallback of `webview/theme.css`, and sets
  `data-browser-dark` without `window.ko`, as koa's page. `page.css`
  maps them to the libraries' properties once: `--ko-color-2` and
  `--ko-color-1` for added and deleted, `--ko-color-4` for the
  accent and the selection, `--ko-bg` and `--ko-fg` for the paper
  and the text, `--ko-font-family` and `--ko-font-size` for code.
  Unit 3 proposes the table of token colours, which the manager
  checks in the captures (user: no rule of @kido-app-design).
  Token colours are a registered CSS-variable theme whose variables
  come from `--ko-color-1` to `--ko-color-5`, so a `ko-theme` event
  changes every colour with no new highlight. Only the theme type
  (light or dark, from `--ko-appearance`) goes to the libraries
  again on that event. kido-light and kido-dark are the two value
  sets of the mockup.
- **Close.** `q` and the error page's Close call `POST /quit`. The
  3 s rule of NOTES.md for comments that are not sent is page state.

## Keyboard

`page/keys.ts` is one table: for each mode and key, an action and
the text of the `?` card. The card and the dispatch read the same
table. One `keydown` listener on the window reads the mode and calls
the action.

```ts
type Mode =
  | { type: "diff" }
  | { type: "composer"; target: Draft; discard: "idle" | "asked" }
  | { type: "filter" }
  | { type: "tree" }
  | { type: "send_menu"; marked: number }
  | { type: "keys" };
type Draft = { type: "new"; file: number; place: Place } | { type: "edit"; id: string };
type Cursor =
  | { type: "header"; file: number }
  | { type: "line"; file: number; side: Side; line: number; anchor?: number }   // anchor: the range's other end
  | { type: "gap"; file: number; before: number }    // "N unchanged lines" before hunk `before`
  | { type: "comment"; id: string };
```

`page/rows.ts` holds the cursor's moves as pure functions of the
files, the folded set, the comments, the layout, the comments-only
switch and one question to the view: is this context line shown. It
has no DOM. `view.ts` scrolls the cursor into view with `scrollTo`
and the three lines of room. In the stacked layout a deleted line is
the old side and each other line is the new side.

The composer and the filter are the only text fields. In the
composer no letter is a command. Tab's order of regions and the
screen reader's texts are in NOTES.md.

Unit 5 decided these points (the manager):

- **Order.** A key changes the mode and the cursor at once, from the
  data; the view renders and scrolls after. There is no queue of
  keys. A key that arrives in composer mode before the textarea
  exists is dropped, never run as a command.
- **Visibility.** A context line of a file that the view rendered
  once is shown or not as the library's `FileDiff` of that file
  says, also after the row leaves the DOM. In a file that was never
  rendered, only the hunks' lines are shown.
- **Space** moves by the rows that fit in the pane, with the
  measured height of each row and 19 px for a row not measured.
- **The `?` card** follows the mockup's state "6d" and the section
  "The list of keys" of NOTES.md. Each row of the card is one entry
  of the key table, and the entry names its group; an entry with no
  group (the Send menu's keys, the card's own close) is not in the
  card. The card's width, not the window's, sets its columns. The
  card shows only bound keys.
- **Unit 6** binds `r`, `S` and `y`, adds the `send_menu` mode and
  puts the Comments switch, Split | Stacked, the Send button, its
  arrow and a shown toast's action in Tab's order. `q` with
  comments that are not sent arms a 3 s deadline; a second `q` that
  is not a key repeat closes.

Unit 6 decided these points (the manager):

- **Comments only.** `view.ts` keeps the files of the patch and the
  items that show. Comments-only items are the excerpts of
  `excerpt.ts`, with the files' indices as ids; the mode has no
  gap rows and no Show. While a needed `/file` loads, the page
  keeps the last excerpts, then builds them again. The last
  comment's delete ends the mode.
- **The "@@ lines" row.** `CodeView` does not pass FileDiff's
  custom separator callback, so `view.ts` writes the label from the
  excerpt's metadata in `onPostRender` and `unsafeCSS` styles it.
- **One toast.** Every writer (delete with Undo, an error, a send
  result, Copy, the close warning) uses one page function with an
  optional action and an expiry.
- **Composer first.** The Send button and its arrow do nothing
  while the composer is open.
- **Find** is `page/find.ts`. The library's search gives counts,
  not places, so the module also scans the code with the library's
  scan and merges the comments' matches in row order. After a
  layout change the library can have matches with no current one;
  the module then selects the first or the last once.

## Performance

- The diff and the tree are virtual lists: the DOM holds the rows
  near the viewport.
- The page parses the patch once. A patch over 64 MiB is `too_large`.
- A file that starts folded is not highlighted until it opens.
- A file with more than 20 000 lines in its hunks, and a line over
  1 000 characters, is plain text (`tokenizeMaxLength`,
  `tokenizeMaxLineLength`, `maxLineDiffLength`).
- Highlighting runs in the diff library's worker pool, one file at
  a time, when the file comes into view. The program serves
  `/worker.js` from the page's own origin; the page resolves the
  grammars and sends them to the workers. Until its tokens arrive, a
  row shows plain text with the diff colours. If no worker starts,
  the library highlights on the main thread. A Kido.app test shows
  that a pane on `ko://` starts the workers.
- `/file` is asked for one file at a time, with a 4 MiB limit for
  each side.
- Unit 7 measures a made patch of 2 000 files and 200 000 lines in
  WebKit: the time to the first rows, one `j` step, one page of
  scroll, and a 32 MiB `/patch` through a pane's proxy. Targets: 1 s
  to the first rows, and no step over 50 ms. The numbers go into
  `docs/design-kodiff.md`. On the main thread, one page of scroll
  took up to 205 ms; with the worker pool, at most 40 ms, and the
  first rows 517 ms.

## Testing

The checks are konfigure's: `make -C kodiff typecheck`, `lint`,
`test` (with `FILE=`), `check`, `page`, `visual` and `verify`. No
test uses the network or the user's ko server.

- **Unit**, `node --test`, one file for each pure module:
  - `git`: against a repository that the test makes under `/tmp`
    with `testdata`'s script: each row of the range table, a root
    commit, a merge commit, a rename, a binary file, an untracked
    file, a path with a space and a quote, a user configuration with
    `diff.noprefix` and an external diff, a range that starts with
    `-`, a bad range, no repository.
  - `review`: each operation; a range cut to one side and one hunk;
    restore after delete; `markSent` leaves other comments.
  - `markdown`: the fixture's message as one expected string; 13
    lines give 12 and "… 1 more lines"; backticks in a line; a file
    comment; an old-side line; a rename; stdin; the order rule.
  - `files`: status and counts for each change type; the folded
    rule; the body cases. The test imports `parsePatchFiles` from
    the package under Node.
  - `rows`: each move of the key map over a fixture with two files,
    a gap, a folded file, a comment and a file comment, in split and
    stacked and in the comments-only mode.
  - `keys`: each key of NOTES.md's table has one action in its mode;
    no key has two.
  - `excerpt`: the excerpt of two comments in one hunk and of a
    comment on line 1; its patch parses to the expected lines.
- **Program**: the built program with `--browser`, an `open` stub
  and a fake `ko` on PATH that records its arguments and body and
  answers from a script. Cases: a patch on stdin; each failure; the
  routes end to end; a stale `PUT /review` and its event; `/file`
  for a blob, a working-tree file, a binary entry and an index that
  the diff does not have; `/send` sent, refused and with no answer
  (uncertain, and no second `ko` call); the 1 MiB refusal; the
  nearest agent with and without a parent; the exits.
- **Page checks** (`make -C kodiff page`): the real page and the real
  libraries in Playwright's WebKit, against the real program. They
  read the DOM through the shadow roots and assert no geometry but
  the pins. This differs from konfigure, whose DOM tests run in a
  `node:vm` context: the libraries need custom elements, shadow
  roots and layout, which that context does not have. They cover
  the pins of "The libraries"; a comment by pointer and by keys on a
  line, a range and a file; edit, delete, undo; viewed; fold; the
  filter and the tree keys; split and stacked; the comments-only
  mode; the Send menu; the three send results; a page reload keeps
  the review; two pages follow each other; `window.__koFind`'s
  count and order. Each wait is for an event of the page, with a
  deadline.
- **Visual** (`make -C kodiff visual`): the same harness with the
  pixel compare, capture and deadline modules of `koa/visual/` by
  import. References are in `kodiff/visual/__Snapshots__/`. One
  capture for each of the 24 states of the mockup's State menu, at
  the mockup's width for that state, in light and dark. The fixture
  is the mockup's diff: a repository script in `testdata` gives the
  same eight files, and the fake `ko` gives the mockup's agents. The
  manager compares each capture with the mockup's state and records
  once, at the end.

Wiring: rows for `kodiff/*` in the table of `scripts/checks.sh`;
`make -C kodiff typecheck test` in the `ts` stage and the stages
`kodiff-page` and `kodiff-visual` in `scripts/verify.sh`; the globs
of `koa/scripts/lint.py` take `kodiff/`; AGENTS.md's `process.kill`
rule names `kodiff/`, which signals no process (a child ends through
its own `ChildProcess.kill`); CI's install step installs kodiff and
runs `--help`.

## Release

- Tag `kodiff/N.N.N`; tarball `kodiff-N.N.N.tar.gz` with `bin` and
  `share` of `build/kodiff`; `Formula/kodiff.rb` in
  `andreypopp/homebrew-tap`, with `depends_on "node"` and the test
  `kodiff --help`. git is not a dependency of the formula: a patch
  from stdin needs none, and a missing git is the failure `git`.
- `scripts/release.sh kodiff VERSION` is one more product, after
  konfigure's. It refuses uncommitted changes in `kodiff` and
  `webview`, requires a version increase and has no removed-name
  check.
- kodiff follows no other product. It needs ko only at run time.
- Docs with the last unit: `docs/design-kodiff.md` gets this design
  and this plan goes; `docs/release.md`, `docs/build.md`, AGENTS.md
  ("Releasing", the docs list, "Signals"), `.pi/prompts/release.md`
  and README.md name the product. `app/design/kodiff/` stays as the
  look's reference.

## Units of work

1. **Skeleton and pins.** `kodiff/` with wrapper, Makefile, both
   bundles, `package.json` with the two libraries, the `shiki`
   aliases, `NOTICES.md`, `webview/theme.css` if it does not exist;
   a program that serves a fixed patch in a `CodeView` with a
   `FileTree`, in both targets; the page-check harness with each pin
   of "The libraries"; the check wiring. It reports the size of
   `page.js` and each pin's result. The later units wait for the
   user's answer to a pin that fails.
2. **Program.** `kodiff.ts`, `git.ts`, `records.ts`: the command
   line, stdin, the range table, the entries, `/state`, `/patch`,
   `/file`, the failures, `/quit`. Unit and program tests.
3. **Layout.** `files.ts`, `view.ts`, `tree.ts`, `page.css`: the
   tree column, the headers, split and stacked, the narrow layout,
   fold, the files without a text diff, the error pages, the theme.
4. **Comments.** `review.ts`, `PUT /review`, `/events`: the gutter
   button, the pointer's range, the composer, the Band, the marks,
   edit, delete with its toast, the viewed marks, the tree's counts.
5. **Keyboard.** `keys.ts`, `rows.ts`: the cursor, each mode, the
   tree and filter keys, the `?` card, Tab's order, the screen
   reader's texts, `window.__koFind`.
6. **Review and send.** `excerpt.ts`, `markdown.ts`, `agents.ts`,
   `/agents`, `/send`: the Comments switch, the Send button and
   menu, the three results, the sent state, Copy, the close rule.
7. **Visual and measurement.** `kodiff/visual/`, the fixtures, the
   references for each state of the mockup, recorded once; the
   numbers of "Performance".
8. **Release.** `scripts/release.sh`, the formula, CI's install
   step, the docs.

Unit 2 is independent of units 3 to 5, which use the fixed patch of
unit 1 until unit 2 lands. Units 3, 4 and 5 follow each other. Each
unit is a normal unit with a manager; unit 3 follows the mockup, so
its states get captures in unit 7 at the latest.

## Later

- **A page pane** (plans/webview-panes.md). kodiff then gets a root
  status record with the source as its title, the SDK's close event
  with the "comments are not sent" question as konfigure's Q3, and
  an argument in each launch, because stdin is the lifetime pipe. A
  command of Kido.app that opens kodiff for a pane's directory is a
  new design.
- A refresh of the diff with comments that follow their lines.

## Open questions

None. A pin of unit 1 that fails becomes one.
