# kodiff on `ko:app`

Status: proposal. "(user)" marks the user's own decisions; "Decisions
for the user" lists the open ones, each with a recommendation. The
shapes below are proposals until the code defines them.

kodiff (docs/design-kodiff.md) runs its own HTTP server and shows its
page through the webview SDK. koa runs on the `ko:app` runtime
(docs/design-node-app.md). This plan moves kodiff to the runtime, so
kodiff has typed server functions, the runtime's start and stop, the
`koapp` build with its cache and watch, and a page-pane surface.

## What moves and what stays

Only the edge changes. These do not change:

- the review rules (`kodiff/review.ts`), the message
  (`kodiff/markdown.ts`), git (`kodiff/git.ts`), the `ko api` calls
  (`kodiff/agents.ts`) and the editor state (`kodiff/editor.ts`);
- the page's look, its keys and its view code (`kodiff/page/`),
  except the lines that send a request;
- the rule that the review lives in the program for its life, and
  the rule that the diff is read once.

The runtime takes these from kodiff:

- the HTTP server, the document, the routes and the request bodies;
- the argument parser, `--help` and the usage exit;
- the signals, the view's end, the show in a terminal pane, the
  browser target and the exit;
- the launcher with its Node gate, the bundles and the install.

`kodiff/kodiff.ts` becomes the one server module (first statement
`"use server"`, module id `kodiff`). It holds one `onInit` and the
server functions. The page imports the functions from it.

## One process for each pane

kodiff is a plain app: one process with one `own` tree
(docs/design-node-app.md, "Trees"). It does not use `--ko-shared`.
The reasons:

- A patch from stdin needs the stdin of the pane's own process. The
  stub of a shared host forwards no stdin: `ko webview attach` would
  need a new record, which is a change of ko.
- The cost that made koa share is absent. A koa process costs about
  175 MiB before its data, because of pi. A bare Node process on
  this host has a footprint of about 13 MiB (39 MiB resident), and
  kodiff's server bundle has no npm runtime dependency.
- kodiff panes are few and short, and each holds its own review and
  patch in memory. One process for each keeps the failure of one
  review away from the others.

So the state stays in module variables of `kodiff/kodiff.ts`, and the
functions take no signal for the init's value. A later move to a
shared host must first pass the process check (`process.stdin`,
`process.env`).

## The start

`onInit` in `kodiff/kodiff.ts` has one spec: one `rest` positional,
with the help text `[RANGE] [-- PATH...]`. The init reads the context's
`argv`, which keeps `--`: the words before `--` are the range (two
words are a `UsageError`), the words after it are the paths. The
runtime refuses a word that starts with `-` as an unknown option.
`--browser` goes: the runtime's `--ko-browser` replaces it.

The input rule dispatches on the surface that the view reports, not
only on stdin:

| Surface | Arguments | stdin | Input |
| --- | --- | --- | --- |
| any | `RANGE` | any | git; stdin is not read |
| page | none | the lifetime pipe | git: the working tree |
| terminal, browser | none | not a terminal | the patch from stdin |
| terminal, browser | none | a terminal | git: the working tree |

A page pane never reads stdin, because its stdin is the lifetime pipe
that the SDK follows (docs/design-webview.md, "Page panes"). So a
page pane needs no argument, and `-- PATH...` is a `UsageError` only
where the input is stdin. The init awaits the input, then returns;
the runtime holds the page's first call until then. The limits of
`kodiff/git.ts` and the 64 MiB limit of a patch stay.

The init takes its facts from the context: `cwd` for git and the
editor, `env` for `KO_PANE`, `KO_RUNTIME`, `EDITOR`, `VISUAL` and
`PI_CODING_AGENT_DIR`. With `tty`, it writes the terminal title
through `write`, which the launcher wrote before, and the notice
`kodiff: waiting for a client with webview support` when the view
does not report support.

Outside a pane the runtime opens the browser and prints the URL, so
the message `run it in a Kido pane, or pass --browser` goes.

## The functions

Each route becomes one export of `kodiff/kodiff.ts`. An export keeps
the last word of its route where it can, and takes the route's request
record as its arguments, so a test that intercepts a route changes by
one pattern ("Tests").

| Route today | Replacement | Form |
| --- | --- | --- |
| `GET /` | the runtime's document | |
| `GET /worker.js` | `worker()` | byte call, `text/javascript` |
| `GET /state` | `state()` | call |
| `GET /events` | `events(signal)` | stream |
| `PUT /review` | `review(revision, review)` | call |
| `GET /agents` | `agents()` | call |
| `POST /send` | `send(revision, target, text, comments)` | call |
| `GET /patch` | `patch()` | byte call, `text/plain` |
| `GET /file?entry=` | `file(entry)` | call |
| `POST /file/open` | `fileOpen(entry, line?)` | call |
| `GET /file/preview?token=` | `filePreview(token)` | byte call, a `File` |
| `POST /editor` | `editorOpen(opener, text)` | call |
| `GET /editor?opener=` | `editorStatus(opener)` | call |
| `DELETE /editor?opener=` | `editorAck(opener)` | call |
| `POST /quit` | `quit()` | call |

The rules that change with the form:

- **A status becomes a case.** A stale revision (409) is the case
  `stale` with the current review, in the results of `review` and
  `send`. A busy editor (409) is the case `busy`, which
  `kodiff/editor.ts` returns already. An absent entry of `file` is
  `null`. A refusal with no answer (400, 404) is a thrown `RpcError`.
  `kodiff/records.ts` holds the result types.
- **Validation.** The types give the shape, as for koa
  (docs/design-koa.md, "Requests and delivery"). The shape checks of
  `kodiff/records.ts` go. The value rules stay, in one function for
  each record: unique comment ids, unique viewed indexes, the line
  ranges, the opener's length, a send with at least one comment.
- **The stream.** `events` yields `Event` records: `review` with the
  revision, `editor` and `close`. Its first values are the present
  revision and `editor`, as today. The page then loads `state()`, as
  today. The runtime never reconnects, so the page opens the stream
  again 1 s after a `TransportError` of the type `failed`; the first
  values bring it up to date. The stop hook ends every stream.
- **The patch** is a byte call, so 64 MiB of text cross with no JSON
  encoding. The page reads `await patch()` as text.
- **A preview** is `url(filePreview, token)`: `fileOpen` returns the
  token, not a URL. The `File` gives the name; the runtime writes
  the disposition. The token rules of `kodiff/editor.ts` stay.
- **Send.** The runtime refuses arguments over 1 MiB in the page
  (`MAX_BODY` in `webview/app/client.ts`). The page measures the
  arguments before the call and shows the `too_large` toast without
  a call. The program's own check of ko's body stays. A `send` call
  that fails in the transport is `uncertain`, as a lost reply is
  today.
- **Quit.** `quit()` answers and then calls the context's
  `stop("user")`. The stop hook cancels the draft editor, which
  removes the float and the draft directory.

The page's request sites are `kodiff/page/page.ts` (lines 34, 104,
119, 220, 231, 341, 365, 373, 438, 452, 502, 524) and
`kodiff/page/view.ts` (lines 84 and 517).

## The worker

The runtime serves no raw path, and the proxy's CSP permits a worker
only from the page's origin, not from a `blob:` URL
(`ko_wire/src/http.rs`). So the worker's text is in the server bundle
and `worker()` returns it as a `Blob`; the page makes each worker
from `url(worker)`.

The cause of a failure here is not clear from the code: a byte call
answers with `Content-Security-Policy: sandbox; default-src 'none'`
(`runBytes` in `webview/app/server.ts`), and WebKit applies a worker
script's own policy to the worker. The worker is self-contained and
evaluates no code, so the policy should permit it. The first step of
unit 2 proves it ("Units"). If WebKit refuses the worker, the unit
stops and reports; the fallback is a change of the runtime (a byte
response with a JavaScript type gets no `sandbox`), which the planner
designs then.

The worker has other replacements than the page (`shiki/langs` is
empty), so it is its own esbuild run. `kodiff/scripts/worker.ts`
writes `build/kodiff-worker/worker.txt` with today's checks (self
contained, no disabled backend, no dynamic evaluation). The server
module imports the file `with { type: "text" }`. `make -C kodiff
worker` is a dependency of the build, the tests and the checkout
launcher.

## The build

`koapp` builds the page from `kodiff/page/page.ts` with
`kodiff/page/page.html`, which gets the comments `<!-- style -->` and
`<!-- script -->`. The root `kodiff/tsconfig.json` maps `react` and
`react-dom` to `webview/ui/node_modules`, types first, as koa's does.

The page bundle needs four things that `koapp` does not have:
replacements of modules inside `node_modules` (five package paths,
and two relative imports that no alias and no `paths` entry reaches),
`minify`, the guards of `kodiff/bundle.ts` (3.6 MB, no React adapter,
one React), and the list of bundled packages for `NOTICES.md`.

**`--ko-plugin=PATH`** (new, for `build`, `check` and `run`; it can
repeat). PATH is a module whose default export is one esbuild plugin.
`koapp` puts it first in the plugins of the browser bundle only. The
flag is in the slot's key, and the file is an input of the stamp;
under watch, a change of the file restarts the watch as a server
change does. A warm start does not load it. The plugin can set
`initialOptions`, so it covers `minify`. `kodiff/bundle.ts` becomes
that plugin: its `onResolve` hooks make the replacements, and its
`onEnd` runs the guards on the metafile and writes the metafile to
the path that `KODIFF_PAGE_META` names. The places:
`webview/app/cli.ts` (`parseArgs`), `webview/app/slot.ts`
(`BuildFlags`, `buildFlags`), `webview/app/build.ts` (the browser
`bundle` call of `buildApp`), and the stamp of `webview/app/run.ts`.

The layout:

- `make -C kodiff build` runs `make worker`, then `koapp build
  page/page.ts --out ../build/kodiff --name kodiff
  --ko-plugin=bundle.ts`, then `kodiff/scripts/build.ts`, which now
  only writes `NOTICES.md` from the metafile.
- `build/kodiff/bin/kodiff` is the launcher that `koapp` writes.
  `build/kodiff/share/kodiff/` holds `index.html`, `server.js` with
  its map, `build.json` and `NOTICES.md`. No page file and no
  `worker.js` stand beside them.
- `kodiff/bin/kodiff` becomes the checkout launcher only, as
  `koa/koa`: it runs `make -s deps worker` and then `koapp run` with
  the plugin flag. `--ko-watch` works there.
- `make -C kodiff install` keeps its atomic swap of `share/kodiff`.
- Homebrew: the tarball still holds `bin` and `share`, and the
  formula of `scripts/release.sh` does not change. A running kodiff
  holds its document and worker in memory, so an upgrade does not
  break it; the next start takes the new build. kodiff has no
  `/reload` and no `/restart`.

The Node gate is now only in the launcher of `webview/app/build.ts`.
This closes question 2 of plans/node-app.md.

## The page pane

A page pane of kodiff is the same program with the surface `page`.
The init adds, only there:

- **The status record.** `view.status` sets the root record: `app:
  "kodiff"`, `state: "idle"`, `closeable: true` and the title (the
  pane's kind is `Program`, docs/design-program-status.md). In a
  terminal pane kodiff sets no record: a route root there binds to
  nothing.
- **The close.** The init registers the SDK's `close` listener before
  the status call. The SDK has acked the close. With a page on the
  stream, the program yields `close` and the page decides, as for
  `q`: nothing to lose calls `quit()`; else the page arms its 3 s
  window and shows its close toast, and a second close or `q` in
  the window closes. With no page on the stream, the program
  decides from the review: no comment without `sent` stops it; else
  it arms 3 s itself, and a second close stops it. Force Close stays
  the app's (docs/design-app.md, "Closing a page pane").
- **The end.** The end of stdin is the runtime's: it stops the tree
  with `shutdown`, and the stop hook runs.

`q` ends the program in both surfaces: the terminal comes back, or
the page pane goes. An uncaught exception is the runtime's: the
stack and exit 1, which a page pane's client shows as the failure
notice.

The editor floats and the file links do not change: the float's
parent is `KO_PANE`, which a page pane has, and the nearest agent is
the pane's parent. The draft rule does not change: only a draft that
an editor float holds is stored, in the origin's `localStorage`
under the pane, with the run id of `state()`; a record of another
run is dropped.

kodiff sets no location: a restored page pane starts its command
again and shows the diff of that moment, with an empty review.

## The command

A page pane of kodiff needs Node and kodiff from the login PATH.
`Command::Page` takes an absolute argv and the server's environment,
so it finds neither in a server that Kido.app started.
`Command::Webview` replaces `Command::Page` (user;
plans/node-app.md). This plan answers its question 1:

```rust
Webview { name: String, args: Vec<String> }
```

- On the host the program is `<its ko> shell -- NAME ARGS...`, the
  form that `Command::Koa` has today; one function makes both. In a
  runtime it is the page command through the runtime's shell
  (`PageCommand::Shell`), so `--direct` and `PageCommand::Direct` go.
- `name` is a command word: a name of the login PATH or an absolute
  path, so a test keeps its fixture path. It is not empty and holds
  no NUL.
- `Command::Koa` stays a typed case: it has its own fields and the
  routing to the host. A saved `page` command is invalid after the
  change and its pane is not restored.

The places that dispatch on the command: `ko_wire/src/protocol.rs`
(the enum), `ko_server/src/panes.rs` (`program`),
`ko_server/src/state/runtime_ops.rs` (`birth`),
`ko_server/src/layout.rs` (the
default window name), `ko_server/src/saved.rs` (`validate`),
`ko_server/src/runtime/pane.rs` (`--direct`), `ko/src/runtime.rs` and
`ko_shell/src/enter.rs` (`PageCommand`), `koa/testdata/fake_ko`, the
generated schemas, 61 uses in nine files of `ko_e2e/tests/e2e/` and
seven in the app's tests.

## Units

Units 1 to 3 land on the branch `kodiff-port` and merge whole. Unit 4
is independent of them.

**Unit 1: `--ko-plugin`** (`webview/app/`). No change of ko or
Kido.app. Tests, which only pass: a plugin replaces a module of a
package in the browser bundle and not in the server bundle; a plugin
that sets `minify` changes the page; two plugin lists give two
slots; a changed plugin file is a miss; a usage error for a flag
with no path.

**Unit 2: the edge** (`kodiff/`, `scripts/checks.sh`, CI). No change
of ko or Kido.app. Steps:

1. Before any edit, build today's kodiff into a second directory for
   the performance comparison.
2. The worker first, because its cause is not clear: make the worker
   a byte call in the built kodiff and run only
   `testKodiffHighlightsInModuleWorker` in the VM. It must show
   tokens from a ready worker. A failure stops the unit ("The
   worker").
3. The server module, the page's calls, the build and the launcher.
4. `scripts/checks.sh` selects `kodiff-page` for `webview/app/*`,
   because the runtime is now part of kodiff's program.

Tests:

- `kodiff/kodiff.test.ts` runs the built launcher with
  `--ko-browser` and calls the functions over the wire through one
  helper in `kodiff/testdata/`, which reads the build identity from
  `build.json`. Its cases stay: each input failure, the usage exits,
  `--help`, the review's revision and the `stale` case, send, the
  editor, file open and preview, a patch from stdin, quit with exit
  0.
- `kodiff/visual/harness.ts` gets one helper that fulfils a function
  by name in the wire's form. The page and visual checks call it in
  place of `page.route` on a route. No snapshot changes: a
  difference is a fault.
- `kodiff/scripts/bench.mjs` starts the launcher. The unit compares
  the new build with the build of step 1 in one session: the first
  rows and each step stay inside the noise.

**Unit 3: the page pane** (`kodiff/`, one test in `app/KoTests/`).
Tests: the fake `ko` of `kodiff/testdata/ko.ts` gets a `webview
serve` that prints the surface line and records the socket. With the
surface `page`: the status record has the title and `closeable`; a
patch on stdin is not read and the input is the working tree; the
end of stdin exits 0; a close with a comment that is not sent yields
`close` and the program stays; a second close exits; a close with
no such comment exits. One Kido.app test shows a kodiff page pane
of a repository with one untracked file and waits for worker tokens;
it needs git in the VM.

**Unit 4: `Command::Webview`** (ko, Kido.app's tests, koa's fake,
the schemas). Tests: unit tests of `program` for the argv on the
host and in a runtime and for the refusals; the e2e and app tests
change their command and must pass with no new wait. A release of
it moves ko, Kido.app and koa's pins together.

The docs at the end: docs/design-kodiff.md (its start, "Program and
page", "Development and checks", "Later"), docs/design-node-app.md
and `webview/app/README.md` (the flag), docs/protocol.md and
docs/design-webview.md (the command). This plan and
plans/node-app.md go then.

## Decisions for the user

1. **One process or a shared host.** Recommendation: one process for
   each pane ("One process for each pane").
2. **`--ko-plugin`.** It is the first build hook of `ko:app`, which
   has no configuration file on purpose. The alternative is a second
   build stage in kodiff that bundles the two libraries first; it
   keeps `koapp` closed but still needs a `minify` flag.
   Recommendation: the flag.
3. **The command line.** `--browser` becomes `--ko-browser` with no
   alias, `--help` is the runtime's text, and outside a pane kodiff
   opens the browser with no flag. Recommendation: accept; it is
   the rule of every app.
4. **What holds a close of the page pane.** A: only comments that
   are not sent, with today's toast. B: also a composer with text,
   with a new toast `The comment is not saved. Close again discards
   it.` Today the app's own alert asks for every running kodiff, so
   A can lose typed text that today is safe. Recommendation: B.
5. **The row's title.** A: `kodiff: working tree` (the source's
   label after the name). B: `working tree` (the label alone, as the
   page's head). Recommendation: A, because the sidebar and a tab
   show the title with no other name.
6. **When `Command::Webview` lands.** Recommendation: as unit 4,
   after the port merges, on its own branch: it changes ko, Kido.app
   and 68 test sites, and the port does not need it for a typed
   `kodiff`. Until then a page pane of kodiff needs `Command::Page`
   with an absolute path and Node on the server's PATH.

## Risks

- WebKit and a worker from a byte call ("The worker").
- The test edit of unit 2 touches about 100 route interceptions. The
  kept names and the two helpers make it mechanical; more than the
  15 minutes of the rule goes to the top-level session.
- `file` now crosses as JSON through the dispatcher and the patch as
  a `Blob`; the bench decides.
- The page shows before the input is read. With a slow pipe on
  stdin the page is empty and has the keys, so only a pane close
  ends it.
- Two clients of one pane each decide a close; a page with nothing
  to lose closes the pane of a page with text.
- Each page pane of unit 4 starts through a login shell, in 61 e2e
  uses.
