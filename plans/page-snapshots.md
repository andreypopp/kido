# Page inspection: an agent works with a page view

Status: a proposal. Nothing here is approved for work. The shapes
are proposals until the code defines them. "(user)" marks the user's
own decisions. "(spike)" marks a result of ~/Workspace/pagedebug-spike
(`RUN.md`, `out-*.log`), run on macOS 27.2.1 in the visual-test VM.

**The need (user).** An agent that opens or builds a page (koa,
kodiff, a `ko:app`, a mockup) cannot see what the pane shows: a
blank page, a script error and a wrong layout are invisible to it.
The agent must see the page and debug it with a real debugger, also
when the page is not on screen. Many clients can be attached, so the
agent must know which client's view it sees and debugs.

## Facts

- The row has `surface.page` with `serving` and the location, and
  no load state or error. The proxy route admits only a live
  `Ko-Client`, so no agent and no browser can load a pane's page.
- A client is one native window of Kido.app, one terminal client, or
  an app's directory client, which has no view (design-app.md, "One
  ko client"). A reconnect gets a new client id (protocol.md,
  section 3). The server does not keep the hello's `name`. One
  Kido.app gives a session at most one window, so its two windows
  never show the same pane; two apps can.
- Each native window has its own web view and its own store for a
  pane, so size, theme, scroll, shown record, drafts and errors
  differ from client to client.
- WKWebView speaks no Chrome DevTools Protocol (CDP), and WebKit has
  no public API for the inspector's messages. The private
  `_WKInspector` works (spike): after `connect`, a document-start
  script in `inspectorWebView` stops WebKit's own front end and
  passes raw WebKit Inspector Protocol (WIP) messages both ways.
  Evaluation, console, DOM, CSS, network bodies, breakpoints and
  steps work under the `ko:` scheme and its CSP, also for a view
  that is hidden or in no window, and the page sees no change.
- In a pause the app is not blocked, `takeSnapshot` works and
  `callAsyncJavaScript` fails at once. `close` lets the page run
  again within 250 ms. A reload loads, and breakpoints stay (spike).
- A view that is hidden or in no window reports
  `visibilityState` hidden, runs no animation frames and slower
  timers, and `takeSnapshot` paints its current content (spike).
- The front end's process ends 60 s after `close`; a connect in
  that minute takes under 5 ms, a later one about 80 ms (spike).
- With developer extras on from the view's start, WebKit keeps the
  last 100 console messages and replays them before the reply to
  `Console.enable`. Extras add Inspect Element to the page's menu;
  without extras, `inspectorWebView` is nil (spike).
- A breakpoint with a `probe` action and `autoContinue` reports
  its values with no pause (spike).
- chrome-devtools-mcp 1.17.0 attaches over inspect-webkit's filters
  and about 50 lines more: evaluation, console and network work;
  its screenshot, its accessibility snapshot, and so its click and
  fill, do not; its tools have no breakpoint (spike).

## The design in short

**The target is a page view: one client's web view of one pane.**
The server lists the page views with their clients, chooses one by
one rule when the caller names none, and names it in every answer.

**Three routes in total (user):** the list of the page views, the
picture of one view as one HTTP request, and one WebSocket for the
inspector. The caller opens the WebSocket; the server asks the
view's client, which joins through the same route as the answering
side; the server joins the two and passes raw WIP messages, which
it never reads. A picture uses the same join, with the PNG as its
only content. There is no evaluation or console route: `ko page`
runs a short session for them.

**The agent speaks WIP through `ko page`, not CDP, in the first
release.** Rejected for now:

- A CDP endpoint as the base. The translation is TypeScript:
  inspect-webkit's filters are about 2,800 lines (MIT, version
  0.0.7, for iOS and Bun; the spike patched four places), and its
  endpoint 840 more. ko ships no Node; a Rust port is a second
  protocol table to keep in step with WebKit.
- The whole MCP. It needs more translation and gives no
  breakpoint. Every agent here has a shell, an evaluation can
  click, and WIP has the names of the CDP that agents know.
- A browser on a second process of the program (`--ko-browser`): a
  real debugger today for the page's own logic, but with no state
  of the pane's program, no `window.ko`, no theme, no proxy CSP and
  none of WKWebView's limits, in Chromium.

## Decisions

### 1. The page view

Its id is the pair of a client and a pane. `GET /page_views`, with
an optional `pane`, lists one entry for each pane that has a page (a
page pane, or a terminal pane while its row has `webview.page`) and
each client that can hold its view:

```rust
struct PageViewListing {
    pane: PaneId, client: ClientId,
    program: ClientProgram, device: String, remote: bool,  // hello
    inspect: bool,                 // the client answers the channel
    shown: bool, focused: bool, last_active: u64,          // derived
    view: Option<PageView>,        // reported; None: not loaded
    session: Option<PageSession>,  // derived: its kind and caller
}
struct PageView { document: PageDocument, width: u32, height: u32,
                  dark: bool, paused: bool }      // CSS pixels
enum PageDocument { NotServing, Loading, Failed { reason }, Loaded }
```

- **The hello** replaces `name` with `program` (`kido`, `kido_ios`,
  `ko`) and adds `device`, the machine's name for a person, and
  `remote`, which the app passes: Kido.app reaches an ssh host
  through a local unix socket, so the endpoint does not tell.
  `webview` becomes an enum: `none`, `show`, `inspect`.
- **The client reports what only it knows:** `ClientRequest::PageView
  { pane, view }` at each change of a view's `PageView`, the newest
  only, as it reports a page's location; `None` when it has no web
  view of the pane. The server keeps the records with the client and
  drops them with the client and with the pane.
- **The server derives the rest.** `shown`: the client's current
  window shows the pane (the clipboard's `viewers`). `focused`: the
  pane is the current pane of a focused client. `last_active`: the
  server's time of the client's last focus, selection, switch or
  view input. Typing inside a page does not reach the server; that
  gap is accepted, because a client with no user sends none of
  these. `session`: decision 4.
- **Who is listed.** A `none` client has no page view and is not
  listed: `ko_tui`, a directory client, an iPhone with the native
  koa client. A browser of browser mode is no client of the server.
  A `show` client is listed with `inspect: false`: its view exists,
  and it cannot answer.
- Two windows of one Kido.app are two clients, so they would be two
  views, told apart by the client id and the session that each
  shows; the app's rule of one window for a session prevents the
  case. Two Macs on one pane are two views.

### 2. The choice

One function in the server, for every caller.

- A named client always works. A client that is gone is `gone`; a
  `show` client is `refused`.
- With no name, the candidates are the `inspect` clients, in this
  order: a view that is shown, then a view that is loaded, then a
  client with no view; in each group a `focused` view first, then
  the later `last_active`.
- A **look** (a session that cannot pause, decision 3) takes the
  first candidate. Every answer names the view.
- A **debug** session takes the first candidate only when at most
  one view is loaded. With more, it is `refused` with the list, and
  the caller names one.
- No candidate: `unavailable`, with the reason (decision 9).

Reasons. A shown view comes before the view of the last activity:
it is the real picture, and a view that a client loads in no window
is an estimate of it. A debugger gets no default among several
views, because the last active view is where a pause hurts most.
Rejected: an error for every look with several views, which makes
the common request fail for a fact that the answer can state. The
server cannot tell a script that reads from one that writes, so the
skill says: name the client before you change a view.

### 3. The three routes

Three routes in total, the app's side included (user).

- **`GET /page_views`**, query `pane` (optional): the list of
  decision 1.
- **`GET /page_views/{pane}/picture`**, query `client` (optional):
  one request. The choice is a look's (decision 2). The answer is
  200 `image/png`, chunked, with the view in the headers
  `Ko-Page-Client`, `Ko-Page-Shown`, `Ko-Page-Width`,
  `Ko-Page-Height` and `Ko-Page-Dark`. The picture is the web view
  as shown, 1 pixel for each CSS pixel. It is `takeSnapshot`, not
  `Page.snapshotRect`: it works in a pause and without the private
  API.
- **`GET /page_views/{pane}/inspect`**, a WebSocket. The caller's
  side has `client` (optional) and `session`: `look`, the default,
  or `debug`. The answering side has `ask` and its `Ko-Client`.

**The ask.** For a picture and for a session, the server applies
decisions 2 and 7 and sends the view's client `ClientEvent::PageAsk
{ pane, ask, kind, caller }`; `kind` is `picture`, `look` or
`debug`. The caller's request waits as a waiter with a loop timer
of 8 s (the loop rule). The client answers with one more connection
through its endpoint, so nothing delays `/client`: the `inspect`
route with `ask`. The server admits it as the proxy route admits a
page's fetch: no pane identity, and the `Ko-Client` of a live
client, which must be the asked one, for an ask that still waits.

**The messages.** The server's first to a session's caller is the
text `view`, the chosen `PageViewListing`. The client's first is
the text `ready`, when the document is finished or failed, at most
5 s after the join: its `PageView`, and `inspector`, available or
not with a reason (`ko_wire/src/protocol/webview.rs`). No other
text exists; a caller's text is a protocol error. Binary messages
are data in pieces of at most `EXEC_CHUNK` with a `more` bit, two
new kinds of `ko_wire/src/protocol/binary.rs`: `inspect`, one WIP
message in either direction, and `picture`, the client's PNG. The
server decodes the texts and never joins or reads the pieces.

- A session: the server passes `ready` and the `inspect` pieces
  on. It stops reading one side while the other side's queue is
  over its cap, as for a page WebSocket of the proxy. A look cannot
  pause: when its page pauses, the app ends the session, so the
  kind is a fact that the app keeps, not a promise.
- A picture: the server reads `ready`. A document that is not
  `loaded` is the request's refusal. Else it writes the head, and
  each `picture` piece is one chunk of the response; it reads the
  client only while the caller's output queue is under its cap.
  The last piece ends the response; a client that ends before it
  cuts the response with no last chunk. The caller's close closes
  the client's side.
- Each end refuses a message over 64 MiB. The server stores
  nothing.

**Does one path for both sides fit? Yes, with one cost.** In
`routes!` it is one WebSocket route with three optional query
parameters (`ClientId` has its `Param`; the session kind and the
ask id get one each). Its `send` is `ready` and binary, its `recv`
`view`, `ready` and binary, so the schema does not say which side
sends what, and `ask` with `client` or `session` is `invalid`: two
cases in one route. The picture's reply is the media `binary`. The
router already reads `Ko-Client` on every route and answers a
closed client with `gone`. The gate matches on the route's fields
(decision 7). The smallest alternative, if the cost is too high,
is a fourth route for the answering side, `GET
/page_views/{pane}/answer/{ask}`. Rejected: the answer on
`/client`, whose messages end at 1 MiB and carry the client's
selection.

### 4. The session and its view

**One session for each view,** in the server's record of that view.
A second caller is `refused` with the holder's name; two agents can
work on two views of one pane. Reason: a web view has one local
inspector. Rejected: the app as a router of message ids. A picture
is no session: it needs no inspector, so pictures work beside a
session and in a pause. A view has at most 4 pictures in flight.

A session never moves to another client. Its end is the end of what
it set (breakpoints, a pause, enabled domains): the app closes the
inspector.

- The caller's close ends it, and so does the removal of the
  caller's pane: the server closes the session of a caller whose
  pane goes, because a background command can outlive its pane's
  process group. The pane's removal closes both sides with `gone`.
- The client disconnects: the caller's side closes with `client_K
  left`. The client's reconnect is a new client with a new id; the
  caller lists the views and opens a new session.
- The page reloads, or the program serves again: the session stays,
  on the same web view; WIP's own events tell the caller.
- The client moves the pane to another window, switches its window
  or its session, or would release a hidden page: the view of an
  open session is not released and goes with its pane. A client
  that cannot keep it closes its side with `released`.
- The web process dies: the client closes its side.

### 5. A page with no view

A pane's page that the chosen client has not loaded is loaded for
the caller, in the first release (user). The window owner makes the
pane's own view, in no window (spike), with the pane's store and
theme, at the size of the pane's cells in the session's metric. It
is the one view of that pane on that client: a later show takes it.
After its session it is a hidden page under
`app.webview.keep_hidden`. The `view` control has no `PageView`
then, so the caller knows that the client loaded the page for it.

Nothing of the user's changes: the app sends no `select`; the view
is in no window, and a hidden pane's view takes no focus
(992c1746b); the page is hidden for `document.visibilityState`,
which koa's page reads for its unread state. The picture has the
page's current content (spike). No animation frame runs there, so
a page that draws only in a frame stays undrawn; koa's page has
its timer path, and the skill names the limit.

### 6. What the agent uses

`ko page` (Rust, in `ko`) wraps the three routes. Each command
writes its view to stderr (`client_3, shown, 1180x764, dark`).
`--client` names a view.

**Looks.** `list` and `picture` are one request each. `console`
and `eval` open a look session and end it when they end.

```sh
ko page list pane_12
ko page console pane_12       # the kept messages, then exit
ko page eval pane_12 'return document.title'
ko page picture pane_12 /tmp/pane_12.png     # then read the file
```

- `eval`: the body of an async function; `Runtime.evaluate` and
  `Runtime.awaitPromise`; the value as JSON, or the thrown error
  with exit 1. `console`: `Console.enable`, then each
  `Console.messageAdded` until the reply. `picture`: the route's
  body into the file; it works beside any session and in a pause.

**A debug session over several commands.** An agent's shell
command ends, so one background command holds the session and
short commands reach it.

```sh
ko page debug pane_12 --client client_3    # in the background
ko page send pane_12 '{"method":"Debugger.enable"}'
# WebKit stops at no breakpoint before this:
ko page send pane_12 '{"method":"Debugger.setBreakpointsActive",
  "params":{"active":true}}'
ko page send pane_12 '{"method":"Debugger.setBreakpointByUrl",
  "params":{"url":"ko://pane_12/app.js","lineNumber":40}}'
ko page send pane_12 --until Debugger.paused --for 30
# {"method":"Debugger.paused","params":{"reason":"Breakpoint",
#  "callFrames":[{"callFrameId":"F0","functionName":"bump",...},
#                {"callFrameId":"F1","functionName":"outer",...}]}}
ko page send pane_12 '{"method":"Debugger.evaluateOnCallFrame",
  "params":{"callFrameId":"F0","expression":"({next, count})"}}'
ko page picture pane_12 /tmp/paused.png
ko page send pane_12 '{"method":"Debugger.stepOver"}' \
  --until Debugger.paused
ko page send pane_12 '{"method":"Debugger.resume"}'
# then end the background command
```

- `ko page debug` opens the debug session and holds it. It prints
  the view, then each event as one line, so its log is the whole
  record. It listens on a private unix socket: mode `0600`, in the
  private directory of the caller's side, by the rule of `ko
  webview attach` (`user_dir` in `ko_shell/src/enter.rs`), named by
  a hash of the server, the pane and the client. A runtime caller
  has no access to the server's state directory, and a loopback
  port would be open to every local process. In koa it runs under
  `async_bash` with `service`; in pi and claude-code, as a
  background shell job.
- `ko page send PANE [MESSAGE] [--until METHOD] [--for SECONDS]`
  connects to the holder of that pane's view; with holders for two
  views of the pane, `--client` names one. It sends one WIP
  message as plain `{method, params}`, and prints the events since
  the last command, then the reply, one JSON line each. With
  `--until`, it also waits for an event of that method, among the
  unread events first; the limit is 10 s, or `--for`, and its end
  is exit 1. With no message it only reads. No holder is exit 1,
  `no debug session for pane_N; start ko page debug`.
- The holder tracks the page's target, wraps and unwraps the
  messages, and numbers them from a high range, because WebKit
  sends a reply to every front end. It keeps the unread events, at
  most 1,000 and 4 MiB; a first line gives the count that it
  dropped. While a view has a holder, `eval` and `console` for
  that view go through it, so they work in a pause and are not
  refused by the caller's own session.
- A probe needs no pause: a breakpoint with `"options":
  {"autoContinue":true,"actions":[{"type":"probe","data":"EXPR"}]}`
  gives a `Debugger.didSampleProbe` event at each hit.
- **What bounds a forgotten session, paused or not.** The holder
  ends after 300 s with no command (`--idle`); it ends with its
  job, when the agent's harness ends or stops it; the server
  closes a session when its caller's pane goes (decision 4); and
  the user's Resume ends a pause at once (decision 8). Each end
  closes the inspector, so the page runs again.
- koa, pi in a terminal and claude-code use the same commands; the
  ko skill (`koa/skills/ko/SKILL.md`) gets them. pi's `read` and
  Claude Code's `Read` give the picture to the model. What a command
  prints comes from the page: it is untrusted input for the agent.

### 7. Who may ask

**Every caller on the host reaches every page view, koa's too; a
caller in a runtime reaches the page views of its own runtime
(user).** No consent, no switch, no creator check: a host pane
already reads every screen and types into every pane. In koa's page
a script acts as the user.

`runtime_gate` (`ko_server/src/state/runtime_ops.rs`) gets one rule
for the list, the picture and the caller's side of `inspect`: the
pane is a member of the caller's runtime (`Panes::is_in`, which
covers a visit). It is not the arm of `/screen`, which also admits
a descendant of the caller: that can be a host pane, where a
script is a way to the host. The list shows a runtime caller only
such panes, with the devices' names.

A runtime caller cannot join as the answering side, by two rules.
The gate's arm matches `inspect` only with no `ask`, so a request
with `ask` gets the gate's refusal. And every request of a runtime
connection has a pane identity, which the answering side refuses
on any connection.

One cost is accepted: WIP lets a caller run a script as a user
gesture, and a relay that reads nothing cannot refuse it. Such a
script can write the pasteboard of the Mac that shows the page, as
the page's own program can at any click.

### 8. The paused page

- The app reads the backend's messages only for `Debugger.paused`
  and `Debugger.resumed` of the page's target, and reports `paused`
  in its `PageView` at the event, with no delay.
- **The mark (user):** a capsule, "Paused by NAME" and Resume, and
  a wash over the web view. `app/design/page-panes/NOTES.md`, "A
  paused page", has the look and its rules, and `paused.html`
  beside it the mockup; the notes move there on this branch. NAME
  is the title of the caller's pane, or "ko". The behaviours that
  touch the session:
  - The mark follows the pause 400 ms late in both directions, so
    a short pause shows nothing and an agent's steps do not blink.
    It goes at once at Resume, at the session's end and at the
    user's action that ends the pause.
  - Clicks and keys in a pause never reach the page, also not
    after it runs again. If WebKit keeps them for a paused page,
    the wash is a shield that takes them (to verify in unit 5). A
    click still gives the pane the focus.
  - The wash is the app's view, so it is not in a picture.
  - The palette gets "Resume Page" for the focused pane while it
    is paused, if it costs only a row.
  - A session on a running page shows nothing.
- **Resume ends the session:** the app closes the inspector, and the
  caller's side closes with `resumed`. The app sends no protocol
  message. The user's close of the pane does the same first, so the
  program's own question can show.
- A reload works in a pause and ends that pause; the session and its
  breakpoints stay.
- On a running page, a session changes nothing for the user: find,
  Command-O, a pick of a record and the theme work beside it.
- Kido's own scripts fail only in a pause. The app applies the
  theme again when the pause ends. **Only while the page is
  paused,** an action of the user that needs the page (find,
  Command-O, a pick of a record) ends the session as Resume does,
  then runs: the user outranks the agent. The socket shim holds its
  deliveries within its bounds and closes the socket with 1006
  past them.
- The user's own inspector is the same local inspector. While a
  session is open, the page's menu has no Inspect Element; while
  the user's Web Inspector is open, `ready` has no inspector.
  Developer extras are on for every page view, so the app removes
  Inspect Element unless `app.webview.inspector` is on.

### 9. The private API and the failures

- Selectors: `WKPreferences._developerExtrasEnabled`;
  `WKWebView._inspector`; `_WKInspector` `connect`, `close`,
  `inspectorWebView`, `isConnected`, `isVisible`. In the front end:
  `InspectorFrontendHost.loaded` and `sendMessageToBackend`, and
  `InspectorFrontendAPI.dispatchMessageAsync`.
- At start the app tests that each selector answers and writes one
  log line. At each attach the front end must report ready within
  2 s. A failure is `ready` with no inspector: "the page inspector
  is not available in macOS X: REASON". The view's state and the
  picture are public API and still work.
- `PageInspectorTests` pins the private API and the WIP calls of
  `ko page` against a real page, in the VM. The VM's image moves to
  each macOS release before Kido's next release.

Exit 0 of `ko page` means that it worked. The statuses:

- The list: 200; 404 `pane not found`; 409 `pane_N is not visible
  to pane_M on runtime R`.
- The picture and the caller's side of `inspect`, before the 200
  or the 101: 404 `pane not found`; 409 `pane_N has no page`,
  `pane_N is not visible to pane_M on runtime R`, `client_K cannot
  inspect pages`; 410 `client_K is gone`, `pane_N is gone`; 503 `no
  attached client can show a page (attached: client_2 ko, client_5
  kido_ios)`, `client_K did not answer`.
- The picture only: 409, the page is broken: `pane_N's program
  does not serve its page`, `pane_N's page did not load: REASON`,
  `pane_N's page still loads`; 503 `client_K's view of pane_N has
  4 pictures in flight`.
- `inspect` only: 409 `client_K's view of pane_N is inspected by
  pane_M`, `pane_N has 2 loaded page views; name one: client_3
  (DEVICE, shown), client_7 (DEVICE, hidden)`. After the 101,
  `ready` names a broken page with the picture's three texts, and a
  close has its reason: `the user resumed pane_N's page`, `pane_N
  is gone`, `client_K left`, `client_K released pane_N's page`.
- The answering side: 400 `ask takes no client or session`; 409
  `an ask is answered by its client`; 410 `no such ask`.

## Units of work

The feature lands on a branch and merges whole after the closing
demo. Every rule of the ko units has an e2e test with two raw
`/client` connections as the clients.

1. **ko: the page views.** The hello, the report, the records, the
   list, the gate. Tests: the listed facts of two clients; a `none`
   client is absent and a `show` client has `inspect: false`; a
   report's change and `None`; `last_active` follows focus,
   selection and input; a client's close and a pane's removal drop
   the entries; a runtime caller's list.
2. **ko: the picture, the channel and the choice.** The two
   routes, the kinds, the texts, the sessions, `ko_client` (the
   event, and the answering side as a handle like
   `ko_client_webview_ws_open`). Tests: a named client; each step
   of the order; a debug session with two loaded views is refused
   with the list, and with one it is not; a client with no view is
   asked, and `view` says so; one session for a view and two on two
   views; each end of decision 4, the caller's pane included, and
   that no ask reaches the other client; nobody can; the pieces. A
   picture: the client's bytes, in chunks, and the headers; a
   `ready` that is not `loaded`; beside a session; a fifth; the
   client's end cuts the response; the caller's close ends the
   ask. The answering side: another client, a pane identity, a
   runtime connection and an ended ask are refused.
3. **ko: `ko page`.** e2e against a client that replays WIP from the
   spike's logs: the target across a provisional target; a value
   and a thrown error; the console; the picture's file; `list`;
   each message and its exit code. The holder: a pause, a frame's
   value, a step and a resume in separate `send` commands; the
   events since the last command, once each; `--until` finds an
   unread event and ends at its limit; a look through the holder;
   two holders of one pane need `--client`; the idle end closes the
   session; no holder; the socket's mode.
4. **app: the views and the session.** The hello and the reports;
   the check, the front end, the relay, `ready`, the picture, the
   look's end at a pause, extras and the menu. `PageInspectorTests`
   in the VM: `testEvaluateConsoleAndNetwork`,
   `testABreakpointPausesAndCloseResumes`, `testALookEndsAtAPause`,
   `testThePageSeesNoChange`, `testThePictureIsTheViewport`,
   `testReadyNamesAFailedLoad`, `testAMissingSelectorIsReported`,
   `testEachViewChangeIsReported`.
5. **app: the pause.** The mark by `app/design/page-panes/NOTES.md`,
   "A paused page", with a visual snapshot of each state of
   `paused.html`; the palette's row. KoTests in the VM:
   `testTheMarkFollowsAPause400MsLateAndAStepKeepsIt`,
   `testResumeEndsTheSessionAndTheMarkAtOnce`,
   `testInputInAPauseNeverReachesThePage`,
   `testThePictureOfAPausedPageHasNoWash`,
   `testARunningSessionShowsNothing`,
   `testFindInAPauseEndsTheSessionThenFinds`; the close, the
   reload and the process end; the theme and the shim in a pause;
   the user's inspector.
6. **app: a page with no view, and the kept view.**
   `testAnInspectionLoadsAPageInNoWindow`,
   `testItChangesNoSelectionFocusOrVisibility`,
   `testAShowTakesTheSameView`,
   `testAViewWithASessionSurvivesAMoveAndASwitch`.
7. **koa: the skill.** Prose only.

For the user's approval before the units start: the three routes
of decision 3; the `ko page` command; the exported
functions of the channel's client side and of the report in
`ko_client/src/ffi.rs` (new unsafe code, with `ko_client.h` and
`exports.txt`); the private API.

## Later

A CDP endpoint, for chrome-devtools-mcp and for Chrome's own
DevTools on a view: a program on the caller's side over the same
channel. It needs Node, so it ships with koa or as its own package.
It adds the tools that an agent already knows, the network list,
and click and fill by an accessibility tree, which must be built
from WebKit's DOM data; the picture route backs its screenshot.
Its endpoint is a private unix socket, or a port with a token in the
URL, and ends with its caller: an open loopback port would let
every local process and every runtime with host networking drive
the page. It needs the user's approval for inspect-webkit's code
(about 3,600 lines with its endpoint) or an own translation of the
about 25 methods that the MCP sends.

## Not verified

- Safari's Web Inspector beside a session (the spike did not run
  it; WebKit's source allows several front ends).
- The app's paths for a view in no window, for its adoption by the
  session's views, and for a pane's move: I read `SessionView` only
  in part.
- Whether a routed koa's `read` gives an image from a runtime file.
- Whether WebKit delivers the clicks and keys of a pause to the
  page when it runs again; if so, the wash is the shield.

## Questions for the user

1. Do you approve the private API, with the view's state and the
   picture as all that works without it? Recommendation: yes.
2. Is `ko page` over WIP enough for the first release, with the CDP
   endpoint and the MCP later? Recommendation: yes.
