# Page panes: a pane with a webview and no terminal

Status: approved by the user (2026-12-07). No code exists. The
shapes below are proposals until the code defines them. "D" marks a
decision of this plan; the user's own decisions are marked "(user)".
No question is open. The look of every native state is in
app/design/page-panes/NOTES.md, with its mockup; this plan gives the
behaviour.

Today a page exists only over a terminal: a program in a terminal
pane enters webview mode with OSC 7502 (docs/design-webview.md). A
**page pane** is a pane that has only the page: no pty, no `ko-pane`,
no ring, no view stream and no libghostty-vt mirror in a client. Its
first users are koa's agent panes and konfigure (plans/konfigure.md).

## Goals

- A pane's surface is a typed fact of the pane for its life:
  terminal or page. Every dispatch on it is a `match`.
- A page pane uses the pane model unchanged: the layout document,
  floats, `parent`, variables, messages, status records, the pane
  token, the serve stream and the proxy route.
- A client opens one with a typed `Command`. No client builds an
  argv for koa or for the configuration editor.
- A page pane lives as long as its program. When the program ends,
  the pane goes (user).
- No new route, no new `unsafe`, no new C ABI function.

## Non-goals

- Removal of terminal webview mode (user). A program that the user
  types in a shell (`koa`, `konfigure FILE`, `webview/example/hello.ts`)
  keeps it.
- A dead page pane, its screen or its output in any client (user).
- A page pane with no program, whose page a parent pane serves. The
  model permits it later: it is a third case of the pane's body.
- A page that the server serves itself. The server stays a proxy.
- A page path other than `/`, and navigation by the program.
- A floating form of New Agent (user).
- Webview rendering in `ko_tui`. An iOS page host is a later unit of
  the iOS client; the core supports it.
- Conversion of a live pane between the two surfaces.

## The model

**D1. The surface is a case of the row.** `Row.webview`
(`ko_wire/src/protocol.rs`) is replaced:

```rust
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Surface {
    Terminal { webview: Option<Webview> },  // today's field and rules
    Page { serving: bool },                 // the page is `/`, from birth
}
// Row.surface: Surface. ClientEvent::Surface { pane, surface } replaces ClientEvent::Webview.
```

`pid`, `cwd`, `command`, `status`, `parent`, `fixed_title`,
`close_confirm`, `inbox` and `runtime` keep their meaning. A page
pane's `title` is empty, its `cwd` is its launch directory for its
life (on the host; "Runtimes" gives the runtime rule), `foreground`
and `progress` are never present, and no client sees it with a
`dead`: its death is its removal.

**D2. The command decides the surface.** `Command` gets two cases,
and `CreatePane` gets no field, so a koa command with a terminal
that nothing shows cannot be written:

```rust
pub enum Command {
    Argv { argv }, Shell { command },   // terminal
    Koa { start, name, model, browser },// page; terminal with `browser: true` ("koa")
    Page { argv: Vec<String> },         // page; an absolute executable, started directly
    Config,                             // page; the editor of the server's configuration file
}
```

`program` in `ko_server/src/panes.rs` stays the one place that makes
an argv. `Config` gives `<its ko> shell -- konfigure --schema
<installed share/ko/config-schema.json> <the server's config file>`
(user), with the path that `ko_server/src/config.rs` resolved. A
`Config` with a `runtime`, or from a runtime connection, is
`refused`: the file is the server host's.

A page pane has no `close` choice: a page command with a `close`
other than `exit` is `invalid`, and a `PATCH` of `close` on a page
pane is `refused`.

**D3. The coordinator starts and supervises the program** (user).
There is no `ko-pane` for a page pane.

- **Start.** `ko_sys::spawn::grouped`: a new session and group, with
  the pane's environment and launch directory. It returns the
  `Program`, which the pane's body owns. A spawn failure is the
  failure of the request: `io`, with the old document kept
  (docs/design.md, "Failure leaves no pane").
- **Signals.** The coordinator signals this group only through that
  `Program`, which it spawned (AGENTS.md, "Signals": "The server
  signals only an exec helper or a step that it spawned" gets the
  third case). No pid from a row or a request reaches a signal call.
- **Stdio.** stdout and stderr are one pipe, which the coordinator
  reads in its loop, without blocking, into a buffer of the last
  16 KiB. It always reads, so the program never blocks on the pipe.
  The output goes nowhere else: not to the server's log, which has
  no bound. stdin is the read end of the
  **lifetime pipe**: the coordinator keeps the write end, writes
  nothing and closes it when the pane goes; the OS closes it when
  the coordinator ends. In a page pane the SDK reports the end of
  stdin as an event, and the program then shuts down as a whole,
  not only its view: koa runs `quit`, its one teardown, which also
  ends its jobs' groups. This is the only link that ends a host
  program after a coordinator crash (risk 3).
- **Death.** On `SIGCHLD` the coordinator reads `Program::peek_exit`
  for each page pane. For one that ended it reads the pipe until
  the pipe is empty or ended, with no wait: what the program wrote
  before its exit is in the pipe by then. It closes the read end,
  kills the rest of the group, reaps the leader, whose exit
  `peek_exit` confirmed (`reap` consumes the `Program`, so no signal
  follows it), and removes the pane with its descendants through
  `State::delete`. `State::reap` walks the panes by index today, and
  a removal with descendants moves the indices, so a second dead
  page of the same coalesced `SIGCHLD` could be missed: the pass
  first collects the ids of every page pane that ended, then
  handles each id that still exists. The removal follows the exit,
  never the pipe's end, so a descendant that holds the pipe delays
  nothing; its later write fails with `EPIPE`.
- **Removal** (`DELETE`, the stop, the cascade, a session's end, the
  server's shutdown, the rollback of a failed `PUT`). The pane
  leaves the document at once, and its `Program` moves to a record
  of ending programs, on every one of these paths; today only the
  stop arms an escalation. The record is a small state machine on
  the loop, with no blocking call: close the lifetime pipe and hang
  the group up; after 250 ms kill the group; at each `SIGCHLD` read
  `peek_exit`, and reap only when it shows the exit, because
  `Program::reap` blocks in `waitpid` and a `SIGKILL` that was sent
  is not an exit. The server's shutdown waits for these records
  with a bound.

**D4. The server's pane has a body.** In `ko_server/src/pane.rs`,
`proc: PaneProc` and `webview: PaneWebview` become:

```rust
enum Body {
    Terminal { proc: PaneProc, page: Option<Page> },
    Page { program: Program, lifetime: OwnedFd },
}
```

`PaneWebview` keeps `serving` and `serial`, for both cases. `Pane`
exports the facts of every pane (`child_pid`, `directory`, the
removal) and `terminal()`, an option of the terminal's `PaneProc`,
for the rest. Each of the 58 `proc()` uses moves to one of the two.
`Launch`, the ring and `Birth.webview_supported` are terminal-only.

**D5. The program's contract.** The environment is a host pane's
without the terminal variables (`TERM`, `TERMINFO_DIRS`): `KO_SOCKET`,
`KO_PANE`, `KO_PANE_TOKEN`, the request's `env`. The program serves
through the pane's serve stream, as today; `ko webview serve` and
`webview/index.ts` stay the transport. The page shows from birth:
there is no `enter`, no `leave` and no way to remove the page. The
serve stream's first message is the pane's `Surface`
(`ServeOut::Surface`), which `ko webview serve` prints as a line; the
SDK then makes `show()` and `hide()` do nothing in a page pane,
exposes `view.surface`, and reports the end of stdin (D3). A pane
that is alive and not serving shows nothing for 400 ms, then a
spinner alone, with no text (user).

**D6. Status and identity.** No OSC exists, so the status route is
the only edge.

- `Set` in `ko_server/src/program_status.rs` binds a root to its
  writer. Today that is the foreground of an OSC report or nothing
  (the route). The owner becomes a case: the foreground, or the
  pane's program. A route root in a page pane binds to the program
  and holds for the pane's life; in a terminal pane it still binds
  to nothing. `owned_app` then gives `koa` for a koa page pane, and
  the `koa.*` trust rule is unchanged.
- The "pane title" of a page pane is the root record's `title`.
  `pane_kind::title` and the model read it where they read the OSC
  title. `fixed_title` still wins.
- `Local` and `LocalKind` get `Program { report: Option<Agent> }`: a
  page pane whose root names no agent. It has no shell phase. Its
  report follows the rules of a terminal's report. Row title: the
  representative record's title, its app, then the first word of
  `command`. `Kind::is_agent` is false.
- OSC 133, RIS, the foreground, the alternate screen and the ssh
  mark do not occur. A page pane is never `Ssh`.

**D7. Closing.** The sweep has nothing to do for a page pane's own
death (D3); the orphan rule on `parent` applies as to every pane. A
client's close decision (`Rows.swift` of SidebarFeed) asks for
`Program` as for every pane that is not an idle shell, unless
`close_confirm: never`.

A program can take the close itself (user): a root record with
`closeable: true`, which the route already carries, and an open
inbox. The program decides only for itself. `closeScope`
(`Windows.swift` of SidebarFeed) counts such a target as quiet and
still counts each of its descendants, in any window, because the
program's exit removes them. So the app first shows its alert when a
descendant runs (koa's live editor float), and only after that sends
the existing `close` message with the empty record id through
`ko_client_close_record`. Close Window and Close Session keep the
alert.

A `close` message that is not settled can still arrive later
(docs/protocol.md, section 7, "The reply"), so only a settled answer
ends a close:

- One close intent is one message, sent once and only while the
  row's `inbox` is true. The app never sends it again: the server
  keeps a settled id only in a ring of 4096, and a program that
  replaced its process has lost its own record of ids. The Swift
  wrapper drops the call's reply today; it decodes it as the typed
  `Posted`.
- `acked`: the program took the close. It acks when it accepts the
  message, before it asks the user. The app does nothing more. A
  Cancel in the program's own question keeps the pane, and the next
  Close Pane is a new intent.
- `refused`: the normal confirmation of the target, then `DELETE`.
- `queued`, `delivered` or an `io` failure: the intent is pending.
  The app shows no alert and sends nothing. The message can still
  reach the program, also a new process of it, which handles it as
  any close: it asks when it has something to lose. A close that
  was not settled may thus act later (user): it is a close that the
  user asked for. The app shows no hint while an intent is pending
  (user).
- An intent also ends when the pane leaves the model, whatever the
  answer was. A program that quits on a close need not deliver its
  ack: its pane's removal settles the intent.
- **Force Close Pane** (user), only for a pane with a `closeable`
  root: the Option alternate of Close Pane (Option-Command-W), a
  palette entry, and an Option-click on a close control. It always
  asks, because the program can hold a draft that the app cannot
  see, then sends `DELETE`, which drops the queue.
- Close Pane on a pane with a pending intent sends no second
  message. It asks with Force Close as the default button and Wait
  on Escape (user); Force Close there sends `DELETE` with no second
  question.

**D8. A program that fails** (user). No dead pane shows an error,
so the failure travels with the removal. When a page pane's program
ends by itself with a status that is not 0, or by a signal, the
server sends one client event to every `/client`, before the layout
event that removes the pane, so the client still has the row for
the title:

```rust
ClientEvent::Failed { pane: PaneId, exit: ProgramExit, output: String, cut: bool }
pub enum ProgramExit { Exited { code: i32 }, Signaled { signal: i32 } }
```

- An exit with 0, and an end that a removal caused (`DELETE`, the
  stop, the cascade, the shutdown), send nothing, and the buffer is
  dropped. The event has no replay: a client that connects later
  does not get it.
- `cut` is true when the program wrote more than the buffer keeps,
  so `output` is only the end; the text carries no mark of it. The
  event has no command line: the client reads `command` and the
  title from the row that it still holds.
- `output` is text, never terminal input. One function of the
  server makes it from the buffer: it drops the bytes before the
  first line break when the buffer was cut, decodes UTF-8 with
  U+FFFD for each invalid or cut sequence, and replaces each control
  character but the line feed and the tab (C0 with ESC and CR, DEL,
  C1) by U+FFFD. No client parses it or writes it to a terminal.
- Kido.app shows a notice for the pane: its title, the exit and the
  last line of the text. The notice stays until the user closes it,
  and Show Output opens the whole text in a sheet, with the row's
  command line and the mark of `cut` (user). A missing `koa` or `konfigure` on the
  login PATH is an exit 1 of `ko shell` with its line, and a koa
  crash is its stack. `ko_tui` ignores the event: it is a mirror
  and has no notices.

## Every dispatch on what a pane is

| Place | Decision |
| --- | --- |
| `Row.webview`, `ClientEvent::Webview`, `Model::apply` (`ko_client/src/model.rs`) | Replace with `Surface` (D1). |
| `Command`, `program` (`panes.rs`), window default name | Extend (D2). Names: `koa`, `konfigure`, the basename of a `Page` argv. |
| `Pane`, `PaneProc`, `Launch`, `Birth.webview_supported` | Replace by `Body` (D4). |
| `ko-pane`, the frames, the ring | Unchanged: terminal only. |
| The coordinator's `SIGCHLD` path and the removed-pane escalation | Extend with the page program (D3). |
| `PaneWebview.page`, the `webview` frame, `leave`, RIS and prompt rules | Terminal case only. A page pane's page never goes. |
| `ClientEvent`, `Model::apply`, the app's notices | Extend with `Failed` (D8). `Dead`, `PaneDead` and `Cause` stay terminal-only. |
| Serve stream and proxy (`state/webview.rs`) | Unchanged. "No page" (`not_found`) cannot occur for a page pane. |
| `/view`, `/input`, `/screen`, `/search`, `/images`, `/clear_history`, `/drops` | `refused`, "pane_N has no terminal", from one check in `Pane::terminal()`'s callers. |
| `ko prompt`, `state/prompt.rs` | An agent page pane with an open inbox gets the message. A paste to a page pane is `refused`. |
| A visit (`ko run`, `begin_visit`) | `refused`: a visit needs a terminal. |
| Resize, focus in and out, clipboard, bell, notify, progress, title, pwd events | Not sent. Layout cells stay the geometry of every pane. |
| `Cwd::Pane` of a page pane | On the host: its launch directory. In a runtime: see "Runtimes". |
| `classify`, `Kind`, `Live`, `Local`, `pane_status.rs`, `ko_client/src/status.rs` | Extend with `Program`; the owner rule (D6). |
| `close`, `PATCH`, the sweep's `close` rules | Not for a page pane (D2). The orphan rule and the cascade are unchanged. |
| `outline`, the sidebar tree, `Model::place` | Unchanged: a page pane is a row. `Program` rows have no shell glyph. |
| `ko_tui` (`client.rs`, `mirror.rs`, `renderer.rs`) | No mirror and no view; a placeholder. |
| `ko_client::ffi` `ko_view_open` | Refuses a page pane with an error code; the header says so. |
| Kido.app `PaneView` | Replace the stored surface by a content case: `terminal(surface, page?)` or `page`. Every `surface` use moves under the first. |
| App cell and font metrics (`SessionView.cell`, `cellPixels`, `font`) | Replace. Today they come from the first retained terminal pane's surface, the layout's `cell_px` is an option that the app itself supplies, and `WindowView` lays out nothing without a cell. The session owns the metric: unit 1b. |
| App theme for a page | From the pane's effective config, not from a surface. |
| App keys | The page is the pane's input for its life. An unhandled Control-C is dropped. Copy mode and paste to a pty are unavailable. The font keys act on the pane's surface today, so they need a path without one (risk 1). |
| App close decision, float title, tab title | D7; the titles use the status title. |
| `ko` CLI and completion (`ko/src/complete.rs`, pane listings) | Match on `Surface` and `Program`. The SDK does not call `ko webview enter` and `leave` in a page pane. |
| Schemas | `make schemas`; `webview/ko-api.d.ts` gives koa and the SDK the types. |

## Opening a page pane

- **Any client or pane:** a new pane of `PUT /layout` or `POST
  /panes` with a `koa`, `page` or `config` command. The caller rules
  of a new pane apply unchanged.
- **New Agent** (Kido.app, exists): unchanged request, a new window
  with `Command::Koa`. After unit 6 the pane is a page pane.
- **Command-,** (Kido.app, new "Settings…" item of the app menu):
  `Edit` (`ko_client/src/edit.rs`) gets `AddFloat`, beside
  `AddWindow`. The app adds a float to the shown ko window of the
  active session with `Command::Config` and no `fixed_title`
  (konfigure's root record gives the file path as the title), about
  840 pt wide and 80% of the pane area high in the window's cells,
  centred. The server clamps it. It is a normal float: not modal,
  movable, dockable. It gets the keyboard focus when its page shows.
- **Which file** (user): the configuration of the server whose
  session is active. A local session edits the local file; a remote
  session edits that server's file, and konfigure runs on that
  server ("Remote servers").
- **One editor** (user): the app remembers the pane that it opened
  for each server instance and focuses it while it lives. A second
  client or a relaunch can open a second editor; concurrent edits
  are konfigure's to handle (plans/konfigure.md).
- **First use** (user): the server creates the directory of its
  configuration file (`0700`) before it starts the pane; ko accepts
  an absent file and directory (`load` in `ko_config/src/config.rs`),
  konfigure needs the directory. `ko_config` accepts and ignores a
  top-level `$schema` string, which konfigure writes into a JSON
  file and the types' `deny_unknown_fields` would refuse.

## Clients without a webview

`supported` keeps its meaning and reaches the program on the serve
stream. The program continues to serve.

- **`ko_tui`:** the pane's area shows the row title and the line
  "This pane shows a page. Open it in Kido.app." Keys other than the
  prefix commands do nothing. The `[webview]` notice stays for
  terminal webview mode.
- **Kido.app with `app.webview.enabled: false`:** a native
  placeholder with the title, one line and a button that opens the
  configuration file (user). Command-, then opens the local file with
  the existing `open()` of `app/App/Notices.swift`, and does nothing
  but a notice for a remote session.
- **iOS:** the core's model and proxy fetch build for iOS. The iOS
  client declares `webview: false` and shows the placeholder until
  it has a page host.

## Remote servers

A page pane on a remote server needs no new transport: the page uses
the client's existing ko connection for the proxy, over ssh and over
TLS alike (docs/design-webview.md, "Reverse transport"), and the
program runs on the server's host.

Command-, in a remote session therefore works when that host can run
the command:

- `konfigure` and Node 24 are on the login PATH of the server's
  user. An ssh host gets them from the user. A kow host
  (docs/kow.md) gets them from kow: `kow install` copies konfigure
  beside ko and koa, kow pins its release, and a kow release follows
  konfigure's (docs/release.md). kow needs a published konfigure
  release, and both of its PATH sources (the service's `PATH` and
  the login PATH of `kow/kow`) name konfigure's directory, as they
  name koa's. kow's smoke test runs `ko shell -- konfigure --help`
  as the deployed user. Without konfigure the pane goes and D8's
  notice shows.
- The server passes its own installed schema, so the form matches
  that server's version.
- The remote file's `app:` key is not this Mac's: Kido.app reads
  only the local file. The float's title names the session, as every
  float's does. No other mark is planned.

## Runtimes

- **Routed koa** (`koa: host`) is a host pane: a page pane from unit
  6.
- **A page pane inside a runtime** is unit 8. Until then a `Page`
  command with a `runtime` is `invalid`, and `Command::Koa` for a
  runtime with `koa: runtime` stays a terminal pane.
- **Start.** The wrapper argv of `ko_server/src/runtime/pane.rs`
  stays, and the coordinator spawns it as the pane's `Program`. Each
  kind's transport must work without a tty (`ssh` without `-t`,
  `container exec` and `podman exec` without `-t`), and `ko enter`
  and `ko shell` must not need one.
- **Supervision inside.** For a terminal pane `ko enter` replaces
  itself with the program (`exec` in `ko_shell/src/enter.rs`), and
  the pty's hangup ends it. Without a pty nothing inside sees the
  pane's end: the end of an ssh transport sends no signal
  (docs/design-runtimes.md, "The ssh kind"). So for a page pane `ko
  enter` stays as the supervisor, an extension of the session code
  of `ko_shell/src/session.rs`: it starts the program in its own
  group through `spawn::grouped` and keeps the `Program`; the
  program inherits its stdout and stderr. The program's stdin is a
  second lifetime pipe, because the SDK shuts its program down at
  the end of stdin (D3) and `/dev/null` ends at once: `ko enter`
  keeps the write end and closes it when its own stdin ends. Its
  own stdin is the lifetime pipe of D3, which `ko
  runtime-exec` keeps through its `exec` (`ko/src/runtime.rs`) and
  the transport carries. At the end of that pipe it hangs the group
  up, then kills it. At the program's exit it kills the group, reaps
  and exits with the status; the cleanup is before the exit, because
  no owner of the group remains after it.
- **The directory.** Today `Program.cwd` of a runtime pane is the
  coordinator's own directory (`ko_server/src/panes.rs`), the runtime
  directory exists only in the wrapper's `--cwd`, and
  `PaneProc::directory` gives a runtime pane only a reported OSC 7
  directory. A page pane reports none. So the pane stores its launch
  directory with its place: a host path, a runtime path (the mapped
  `--cwd`), or none when `ko enter` gets no `--cwd`. `Cwd::Pane` of a
  runtime page pane gives the stored runtime path, which maps back
  to the host through `paths`; with none, the new pane starts in the
  default directory. The row's `cwd` is the same value, empty with
  none.
- Known limit: a process inside that left the group and holds the
  transport's output keeps the wrapper, thus the pane, until the
  user closes it.

## Security

- The proxy and the serve stream keep their rules: only the user
  with a live `Ko-Client` fetches; only the pane itself serves; the
  server's CSP; one non-persistent store for each view; the
  navigation gates. A page pane adds no authority to a page.
- `Command::Page` gives a caller what `Command::Argv` gives. `Koa`
  and `Config` take no argv from the caller.
- A pane identity can open a page pane, also as a float, as it can
  open a terminal float that enters webview mode today. A page can
  imitate the app's look. Accepted; the float's title bar names the
  pane.
- A route root identifies an agent only in a page pane (D6). Every
  process with the pane's token is a descendant of the pane's one
  program.
- The program's last output can hold secrets that it printed. It
  goes only into the `Failed` event, to the clients of the server's
  user, as escaped text (D8). No route returns it, and no log keeps
  it.
- The coordinator signals only the `Program` that it spawned (D3).
- The token is in the program's environment only, as for a host
  pane. A page pane in a runtime uses the token file rules unchanged.

## koa

koa keeps both targets: a typed `koa` in a shell stays terminal
webview mode. It reads `view.surface` and changes only these edges:

- Root status: the status route, not OSC 7501. The title goes into
  the root record, not OSC 0. `koa/bin/koa` writes no title without
  a tty.
- `/copy` (`koa/koa-commands.ts`): the page writes the clipboard in
  the click's gesture, not OSC 52.
- The no-webview notice and the crash stack go to the pipe; a crash
  exits with a status that is not 0, so the stack reaches the user
  (D8). The crash path does not set `close: keep` in a page pane.
- `koa --resume`'s terminal picker is not reached:
  `KoaStart::Resume` names the session.
- The Control-G editor float, the variables and the status subtrees
  are unchanged.
- **The root close.** koa has the pane's one message stream, so it
  uses its own inbox, not the SDK's helper. Today `koa/koa-inbox.ts`
  acks every `close` of the user, and the handler in
  `koa/koa-agents.ts` does nothing for the empty record. So koa sets
  `closeable` on its root only in a page pane and with this handler:
  an idle koa quits; a koa with a running turn, user shell command
  or job opens a dialog that the host owns, so a page reload shows
  it again; Close quits, Cancel keeps koa. A second root close while
  the dialog is open changes nothing. A `close` from a sender that
  is not the user is refused.
- `Koa { browser: true }` stays a terminal pane: browser mode opens
  no serve stream, and the terminal shows the URL.

ko, koa and Kido.app release together for unit 6 (docs/release.md):
an older koa in a page pane reports no root and is no agent.

## konfigure

plans/konfigure.md is unchanged in its user decisions. Unit 7
depends on these parts of konfigure, which that plan and its owner
define:

- The SDK's page surface, and a root record with the file path as
  its title.
- **The root close:** the SDK's close event (unit 3), a close state
  in the program that `State` reports, so a page that loads again
  shows the Discard or Save card, an answer route, Cancel, and the
  root's `closeable`.
- **The draft** (user): the program owns the draft with a revision,
  apart from the delayed validation, so a close or a reload loses
  no edit and two editors do not overwrite each other silently.

## Testing

- **Unit:** the output's text function (OSC 52, a cursor sequence, a
  sequence cut by the 16 KiB bound, a cut UTF-8 character);
  `classify` and the owner rule (a route root is an agent
  in a page pane and none in a terminal pane); `Surface` and
  `Program` in `ko_client`'s model and status; `AddFloat`; the
  `$schema` key in `ko_config`.
- **e2e** (`ko_e2e`, one server for the cases): a `Page` command with
  a fixture program gives a `page` row; a client's proxy request
  reaches it; `/view`, `/input` and `/screen` are `refused`; the
  program's exit removes the pane and its child pane, and a child
  process of its group ends; an exit 3 with output gives one
  `Failed` event with the exit and the text, before the removal,
  and an exit 0 and a delete give none; a program that exits while
  its child holds the pipe is removed at once, with its last line
  in the event; a spawn failure answers `io` with the old document; a delete hangs the group up, and a program that ignores the hangup
  is killed and reaped with no blocked loop; two page panes that
  end in one pass, one with a child pane, both go; a server kill
  ends a program that follows stdin; a `closeable` root gets the `close`
  message. `ko shell -- CMD` without a tty under bash and zsh starts
  CMD: write this test first (risk 2). `ko_tui` shows the
  placeholder.
- **Runtimes** (unit 8, under `KO_E2E_HOST_SSH=1` and
  `KO_E2E_CONTAINER=1`), in this order: a page of the real SDK, and
  a page program that reads no stdin and writes nothing, stay alive
  and serve; a pane delete,
  and a server kill, end its group inside; a new pane from a runtime
  page pane, in the same runtime and on the host, gets the
  directory.
- **App:** `WebviewPaneTests` for a page pane (focus, keys, no
  surface, reload). A session with only page panes and no `cell_px`
  lays out. A close of a `closeable` pane with a live child in
  another window shows the alert before the `close` message. The
  close intent: a late ack, a `queued` answer, a Cancel with an
  intent pending. The D8 notice. Visual snapshots after the mockup:
  tiled, float, not serving, webviews off; light and dark.
- **koa:** docs/dev-koa.md's checks; the end of stdin with a live
  job runs the whole teardown and ends the job's group, and a new
  server starts clean; a fixture run with a page
  surface asserts the route root and no OSC; the root close with and
  without a running turn, and after a page reload.
- **Settings** (unit 7): a first save through the real loader, as
  YAML and as a `--config` file with a `.json` name.

## Units

1. **The surface type.** `Row.surface` with only `Terminal`, in the
   server, `ko_client`, `ko_tui`, the app, koa's types. No new
   behaviour.

   1b. **The session's metric.** Kido.app's cell and font metric
   with no pane's surface (a measuring surface that the session
   owns is the candidate; the unit's planner proves it or finds
   another source that equals Ghostty's cell). It covers the first
   attach, a font step and a change of the display scale, and the
   app sends `cell_px` from it. It is test-first, changes nothing
   that the user sees, and lands on `main` alone.
2. **Page panes in the server.** D2 (`Page` only), D3, D4, D5, D6,
   the refusals, e2e. `ServeOut::Surface` is one change with its
   consumers, because `ko webview serve` (`ko_client/src/webview.rs`)
   decodes `ServeOut` strictly: the codec, the server's first
   message, the bridge's printed line and the SDK's `view.surface`
   with its `show()` and stdin rules all land here. `ko_tui` shows
   the placeholder. Risk: the size of the `Body` move.
3. **SDK helpers.** A root-status call and a close event, over `ko
   api`. Additive; no wire change. The close event opens the pane's
   one message stream, so only a program without its own inbox uses
   it.
4. **Kido.app page panes.** `PaneView`'s content case, the "not
   serving" state, the placeholder, the close intent with Force
   Close Pane, the D8 notice, `AddFloat`, tests and snapshots.
5. **koa on a page surface.** The koa unit, dormant until unit 6,
   with the root close handler and its dialog.
6. **`Command::Koa` is a page pane** on the host. Coordinated
   release.
7. **`Command::Config` and Command-,.** After konfigure's unit 5
   and its dependencies above; the directory and the `$schema` key.
   kow's install of konfigure is a separate step after konfigure's
   unit 7, its release.
8. **Page panes in a runtime;** then inside koa moves.
9. **Docs.** docs/design-webview.md gets the model; docs/protocol.md
   (sections 6, 7, 16), docs/design-ko.md (4.1, 4.2),
   docs/design.md, docs/design-program-status.md,
   docs/design-runtimes.md, docs/design-app.md, docs/design-koa.md,
   docs/kow.md and AGENTS.md ("Signals", "Runtimes") follow; this
   plan goes.

Units 2, 3 and 4 are one branch, which the top-level session pushes
for CI and merges into `main` when all three work together: a
server that accepts `Command::Page` must not reach `main` before the
app shows such a pane. The merge requires the app test of a session
with only page panes. Units 3 and 4 are independent after unit 2;
unit 5 needs unit 3.

Risks:

1. `PaneView` assumes a surface in about 125 places. Unit 4 needs
   its own planner. If Ghostty gives no cell metric without a pane's
   surface, unit 1b stops and the question returns to the user,
   before any page pane code exists.
2. A login shell with `-i` and no tty prints job-control warnings,
   and dotfiles can call `stty`. The warnings are the first lines of
   a failure's text. If a shell does not start CMD, `ko shell --`
   needs a no-tty form.
3. After a coordinator crash, a host page program that does not
   follow its stdin lives on. The SDK follows it; a program without
   the SDK must do the same.
4. A program that takes the close and then hangs keeps its pane
   until the user chooses Force Close Pane.
