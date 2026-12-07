# Page panes: a pane with a webview and no terminal

Status: design only. No code exists. The shapes below are proposals
until the code defines them. "D" marks a decision of this plan; "Q"
marks a decision of the user ("Open questions").

Today a page exists only over a terminal: a program in a terminal
pane enters webview mode with OSC 7502 (docs/design-webview.md). A
**page pane** is a pane that has only the page: no pty, no terminal
in `ko-pane`, no ring, no view stream and no libghostty-vt mirror in
a client. Its first users are koa's agent panes and konfigure
(plans/konfigure.md).

## Goals

- A pane's surface is a typed fact of the pane for its life:
  terminal or page. Every dispatch on it is a `match`.
- A page pane uses the pane model unchanged: the layout document,
  floats, `parent`, `close`, the sweep, variables, messages, status
  records, the pane token, the serve stream and the proxy route.
- A client opens one with a typed `Command`. No client builds an
  argv for koa or for the configuration editor.
- A client that cannot show pages shows a clear placeholder and the
  program's output.
- No new route. One new C ABI function, which is new `unsafe` and
  needs approval before it is written (Q9).

## Non-goals

- Removal of terminal webview mode (Q1). A program that the user
  types in a shell (`koa`, `konfigure FILE`, `webview/example/hello.ts`)
  keeps it.
- A page pane with no program, whose page a parent pane serves (for
  example one koa process with several panes). The model permits it
  later: it is a third case of the pane's body.
- A page that the server serves itself. The server stays a proxy.
- A page path other than `/`, and navigation by the program.
- A browser-side message bus to ko. `window.ko` stays the app bridge.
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

`pid`, `cwd`, `command`, `dead`, `status`, `parent`, `close`,
`fixed_title`, `close_confirm`, `inbox` and `runtime` keep their
meaning. A page pane's `title` is empty, its `cwd` is its launch
directory for its life (on the host; "Runtimes and remote" gives
the runtime rule), and `foreground` and `progress` are never
present: no pty reports them.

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
(Q5), with the path that `ko_server/src/config.rs` resolved. A
`Config` with a `runtime`, or from a runtime connection, is
`refused`: the file is the host's.

First use: ko accepts an absent file and an absent directory (`load`
in `ko_config/src/config.rs`), but konfigure needs the file's
directory. The server creates that directory (`0700`) before it
starts the pane (Q12). A save must give a file that ko reads: the
types of `ko_config` deny unknown keys, so `ko_config` accepts and
ignores a top-level `$schema` string, which konfigure writes into a
JSON file. Unit 7 tests a first save, as YAML and as a `--config`
file with a `.json` name, against the real loader.

**D3. `ko-pane` supervises the program, without a pty and without a
terminal** (Q2). `Init` (`ko_pane_wire/src/frame.rs`) becomes two
cases: `Terminal` with today's size, limits, media and
`webview_supported`, and `Page` with only cwd, argv, env and id. In
the page case `ko_pane` runs a new module, not `pane.rs`:

- It starts the program with `ko_sys::spawn::grouped`: a new session
  and group, stdout and stderr one pipe. It gets the `Program`, so
  the group signals have their one owner (AGENTS.md, "Signals").
  The `Page` case of `Init` names the launch as a typed case: on
  the host the program's stdin is `/dev/null`; for a runtime it is
  the lifetime pipe ("Runtimes and remote").
- It keeps the last 64 KiB of the pipe as bytes. This tail is the
  page pane's screen: it answers the existing `Screen` frame with
  it, as text.
- **The tail's text.** The bytes are a program's output, not
  terminal input: no client feeds them to a terminal parser or
  writes them to a terminal. One function of the page module makes
  the text: it drops the bytes before the first line break when the
  tail is cut, decodes UTF-8 with U+FFFD for each invalid or cut
  sequence, and replaces each control character but the line feed
  and the tab (C0 with ESC and CR, DEL, C1) by U+FFFD. So an OSC 52
  or a cursor sequence in the output is visible text and has no
  effect in `ko_tui`, whose cell path writes cell text to the outer
  terminal. The unit test has OSC 52, a cursor sequence, a sequence
  cut by the 64 KiB bound and a cut UTF-8 character.
- It sends the existing pid, `Dead` and `Error` frames, and on
  `Exit` or a closed control channel it hangs the group up, then
  kills it after 250 ms, as for a terminal pane.
- Any other frame is a protocol fault. The coordinator cannot send
  one: its `PageProc` has no method for it.
- **Death order.** A terminal pane's death waits for the exit and
  for the pty's end (`dead` in `ko_pane/src/pane.rs`). A pipe has no
  such end: a descendant that keeps stdout holds it open. So the
  page module, when it sees the program's exit, reads the pipe until
  its end or for 250 ms at most, then closes its read end, and only
  then hangs the group up and kills it, and only then sends `Dead`.
  The tail is complete before `Dead`, and no descendant delays the
  death or the sweep. A page program whose leader ended serves no
  page, so its group has no reason to live. `ko-pane` keeps the
  program's zombie until the pane's removal, as today.

Reasons: a coordinator crash ends the program (macOS has no parent
death signal, and the SDK reconnects forever); the coordinator
signals nothing new; start failure, death, stop, escalation and reap
stay one path; a dead pane keeps its output, as a dead terminal
keeps its screen. The coordinator creates no ring: `ko_sys::spawn::pane`
takes the mapping as an option.

**D4. The server's pane has a body.** In `ko_server/src/pane.rs`,
`proc: PaneProc` and `webview: PaneWebview` become:

```rust
enum Body {
    Terminal { proc: PaneProc, page: Option<Page> },
    Page { proc: PageProc },
}
```

`PaneWebview` keeps `serving` and `serial`, for both cases. `PageProc`
(new, in `pane_proc.rs`) holds the control link, pid, death and the
`Screen` request. The link code that both use (socket, queue, flush,
`shutdown`, `kill`, `reap`) moves into one struct inside
`pane_proc.rs`. `Pane` exports the facts of every pane (`dead`,
`life`, `child_pid`, `directory`, `shutdown`, `kill`, `reap`) and
`terminal()`, an option of the terminal's `PaneProc`, for the rest.
Each of the 58 `proc()` uses moves to one of the two.

**D5. The program's contract.** The environment is a host pane's
without the terminal variables (`TERM`, `TERMINFO_DIRS`): `KO_SOCKET`,
`KO_PANE`, `KO_PANE_TOKEN`, the request's `env`. The program serves
through the pane's serve stream, as today; `ko webview serve` and
`webview/index.ts` stay the transport. The page shows from birth:
there is no `enter`, no `leave` and no way to remove the page. The
serve stream's first message is the pane's `Surface`
(`ServeOut::Surface`), which `ko webview serve` prints as a line; the
SDK then makes `show()` and `hide()` do nothing in a page pane and
exposes `view.surface`. A pane that is alive and not serving shows
the client's "not serving" state.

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

**D7. Closing.** The sweep is unchanged: it reads `dead`, `close`
and `parent`. A program that exits removes its pane (`close: exit`);
a start failure (`failed`) and a wrapper's `keep` retain it, and the
client shows the death and the tail. A client's close decision
(`Rows.swift` of SidebarFeed) asks for `Program` as for every pane
that is not an idle shell, unless `close_confirm: never`.

A program can take the close itself (Q3): a root record with
`closeable: true`, which the route already carries, and an open
inbox. The program decides only for itself. `closeScope`
(`Windows.swift` of SidebarFeed) counts such a target as quiet and
still counts each of its descendants, in any window, because the
program's exit removes them through the sweep. So the app first
shows its alert when a descendant runs (koa's live editor float),
and only after that sends the existing `close` message with the
empty record id. konfigure uses it to ask Discard or Save; koa can
ask while a turn runs. Close Window and Close Session keep the
alert.

A `close` message that is not settled can still arrive later
(docs/protocol.md, section 7, "The reply"), so only a settled
answer ends a close:

- One close intent is one message, sent once and only while the
  row's `inbox` is true. The app never sends it again: the server
  keeps a settled id only in a ring of 4096, and a program that
  replaced its process has lost its own record of ids, so a resend
  can be a second close. Today the Swift wrapper of
  `ko_client_close_record` drops the reply: the call returns the
  typed `MessageState` (Q9).
- `acked`: the program took the close. The program acks when it
  accepts the message, before it asks the user. The intent ends; the
  app does nothing more. A Cancel in the program's own question
  keeps the pane, and the next Close Pane is a new intent.
- `refused`: the program does not take it. The intent ends with the
  normal confirmation of the target and `DELETE`.
- `queued` or `delivered`, and an `io` failure: the intent is
  pending. The app shows no alert, sends no `DELETE` and sends
  nothing more. The message can still reach the program, also a new
  process of it after a restart, which then handles it as any
  close: it asks when it has something to lose. The guarantee is
  only this: the app deletes nothing without the user, and a late
  close is a close that the user asked for (Q11). The recovery
  enqueues nothing: Force Close Pane.
- `gone`: nothing to close.
- **Force Close Pane** is a separate, explicit command of the Pane
  menu, for a pane with a `closeable` root: the normal alert, then
  `DELETE`. Close Pane on a pane with a pending intent offers it.
  It is the user's way out when the program does not answer or
  hangs after its ack. The `DELETE` drops the queue, so a pending
  close cannot act after it.

Tests: an ack that comes after the reply's deadline; a stream that
closes while the message is written, then a new stream (the program
drops the repeat by its id); a restarted program that gets the
queued close; a Cancel in the app's alert
with an intent pending, after which the pane stays unless the
program closes it.

## Every dispatch on what a pane is

| Place | Decision |
| --- | --- |
| `Row.webview`, `ClientEvent::Webview`, `Model::apply` (`ko_client/src/model.rs`) | Replace with `Surface` (D1). |
| `Command`, `program` (`panes.rs`), window default name | Extend (D2). Names: `koa`, `konfigure`, the basename of a `Page` argv. |
| `Init`, `ko_pane/src/main.rs` | Extend: two cases (D3). |
| `Pane`, `PaneProc`, `Launch`, `Birth.webview_supported` | Replace by `Body` (D4); the last two are terminal-only. |
| `PaneWebview.page`, the `webview` frame, `leave`, RIS and prompt rules | Terminal case only. A page pane's page never goes. |
| Serve stream and proxy (`state/webview.rs`) | Unchanged. "No page" (`not_found`) cannot occur for a page pane. `supported` goes to `ko-pane` only for terminals. |
| `/view`, `/input`, `/search`, `/images`, `/clear_history`, `/drops` | `refused`, "pane_N has no terminal", from one check in `Pane::terminal()`'s callers. |
| `/screen` | Extend: the output tail as the text of D3; `format` and `history` select nothing. Same access rules. |
| `ko prompt`, `state/prompt.rs` | An agent page pane with an open inbox gets the message. A paste to a page pane is `refused`. |
| A visit (`ko run`, `begin_visit`) | `refused`: a visit needs a terminal. |
| Resize, focus in and out, clipboard, bell, notify, progress, title, pwd events | Not sent. Layout cells stay the geometry of every pane. |
| `Cwd::Pane` of a page pane | On the host: its launch directory. In a runtime: see "Runtimes and remote". |
| `classify`, `Kind`, `Live`, `Local`, `pane_status.rs`, `ko_client/src/status.rs` | Extend with `Program`; the owner rule (D6). |
| The sweep, stop, `DELETE`, cascade, `PATCH` | Unchanged. |
| `runtime` | See "Runtimes and remote". |
| `outline`, the sidebar tree, `Model::place` | Unchanged: a page pane is a row. `Program` rows have no shell glyph. |
| `ko_tui` (`client.rs`, `mirror.rs`, `renderer.rs`) | No mirror and no view. See "Clients without a webview". |
| `ko_client::ffi` `ko_view_open` | Refuses a page pane with an error code; the header says so. A new function `ko_client_screen` reads `/screen` (Q9): header, `ffi`, `exports.txt` together. |
| Kido.app `PaneView` | Replace the stored surface by a content case: `terminal(surface, page?)` or `page`. Every `surface` use moves under the first. |
| App cell and font metrics (`SessionView.cell`, `cellPixels`, `font`) | Replace. Today they come from the first retained terminal pane's surface, the layout's `cell_px` is an option that the app itself supplies, and `WindowView` lays out nothing without a cell. A session of only page panes has no source. The session owns the metric: see unit 1b. |
| App theme for a page | From the pane's effective config, not from a surface. |
| App keys | The page is the pane's input for its life. An unhandled Control-C is dropped: no terminal takes it. Copy mode and paste to a pty are unavailable. The font keys act on the pane's surface today, so they need a path without one (risk 1). |
| App close decision, float title, tab title | D7; the titles use the status title. |
| `ko` CLI and completion (`ko/src/complete.rs`, pane listings) | Match on `Surface` and `Program`. `ko webview enter` and `leave` have no tty to write to in a page pane; the SDK does not call them there. |
| Schemas | `make schemas`; `webview/ko-api.d.ts` gives koa and the SDK the types. |

## Opening a page pane

- **Any client or pane:** a new pane of `PUT /layout` or `POST
  /panes` with a `koa`, `page` or `config` command. The caller rules
  of a new pane apply unchanged.
- **New Agent** (Kido.app, exists): unchanged request, a new window
  with `Command::Koa`. After unit 6 the pane is a page pane.
- **Command-,** (Kido.app, new "Settings…" item of the app menu, an
  app-wide command in `CommandScope`): `Edit` (`ko_client/src/edit.rs`)
  gets `AddFloat`, beside `AddWindow`. The app adds a float to the
  shown ko window with `Command::Config`, no `fixed_title` (konfigure's
  root record gives the file path as the title), about 840 pt wide and 80% of the pane area high in the window's
  cells, centred. The server clamps it. It is a normal float: not
  modal, movable, dockable. A new page pane that the app opens gets
  the keyboard focus when its page shows.
- **One editor** (Q4): the app remembers the pane that it opened for
  each server instance and focuses it while it lives.
- The app sends Command-, only to a local server (Q6). For a remote
  place, and with `app.webview.enabled: false`, it opens the file
  with the existing `open()` of `app/App/Notices.swift`.

## Clients without a webview

`supported` keeps its meaning and reaches the program on the serve
stream. The program continues to serve.

- **`ko_tui`:** the pane's area shows the row title, the line "This
  pane shows a page. Open it in Kido.app.", and the output tail from
  `/screen`, read at attach, at the pane's death and on a redraw
  key. It draws the text through its cells and never parses it. Keys other than the prefix commands do nothing. The
  `[webview]` notice stays for terminal webview mode.
- **Kido.app with webviews off, and a dead page pane in any client:**
  the same placeholder, native. A dead pane shows its death line and
  the tail. The design needs a mockup (Q7).
- **iOS:** the core's model and proxy fetch build for iOS. The iOS
  client declares `webview: false` and shows the placeholder until
  it has a page host.

## Runtimes and remote

- **A remote server** needs nothing new: the page uses the client's
  existing ko connection, and the program runs on the server's host.
- **Routed koa** (`koa: host`) is a host pane: a page pane from unit
  6.
- **A page pane inside a runtime** is its own unit (8). The wrapper
  argv of `ko_server/src/runtime/pane.rs` stays; `ko-pane` starts it
  without a pty, and the program inside serves over the runtime
  listener, which the gate already permits.
- **Supervision inside the runtime.** For a terminal pane `ko enter`
  replaces itself with the program (`exec` in
  `ko_shell/src/enter.rs`), and the pty's hangup ends it. Without a
  pty nothing inside sees the pane's end: the end of an ssh
  transport sends no signal (docs/design-runtimes.md, "The ssh
  kind"), and a quiet program that reads no stdin lives on. So for a
  page pane `ko enter` stays as the supervisor, with the model of
  `ko enter --exec`: it starts the program in its own group through
  `spawn::grouped` and keeps the `Program`; its own stdin is the
  transport's lifetime channel and nothing else, while the program's
  stdin is `/dev/null`; at the end of that channel it hangs the
  group up, then kills it; it passes the output through plain and
  exits with the program's status. It extends the session code of
  `ko_shell/src/session.rs`, not a second implementation.
- **The lifetime channel has a writer.** `ko runtime-exec` keeps its
  stdin through its `exec` (`ko/src/runtime.rs`), so a wrapper with
  `/dev/null` would see the end at once. For the runtime launch
  `ko-pane` makes a pipe, gives the wrapper the read end as stdin,
  keeps the write end and writes nothing. It closes the write end at
  `Exit`, and the OS closes it when `ko-pane` ends. The transport
  carries that end to `ko enter`.
- **The death order inside.** `ko enter --exec` waits for both output
  pipes to end (`settle` in `session.rs`), so a descendant that
  holds stdout would keep the supervisor, and the host's drain would
  never start. The page supervisor has the host's rule: after the
  leader's exit it reads the pipe to its end or for 250 ms at most,
  hangs the group up and kills it, reaps the leader, and exits with
  its status. The cleanup is before the exit, because no owner of
  the group remains after it.
- Tests, under `KO_E2E_HOST_SSH=1` and `KO_E2E_CONTAINER=1`, in this
  order: a page program that reads no stdin and writes nothing
  stays alive and serves; a pane delete, and a server kill, end its
  group inside; a leader that exits while its child holds stdout
  gives the pane's death within the bound, and the child ends. Each kind's transport
  must work without a tty (`ssh` without `-t`, `container exec` and
  `podman exec` without `-t`), and `ko enter` and `ko shell` must not
  need one.
- **The directory of a runtime page pane.** Today `Program.cwd` of a
  runtime pane is the coordinator's own directory
  (`ko_server/src/panes.rs`), the runtime directory exists only in
  the wrapper's `--cwd`, and `PaneProc::directory` gives a runtime
  pane only a reported OSC 7 directory. A page pane reports none. So
  unit 8 stores the launch directory with its place when the pane is
  made: a host path, a runtime path (the mapped `--cwd`), or none
  when `ko enter` gets no `--cwd`. `Cwd::Pane` of a runtime page
  pane gives the stored runtime path, which maps back to the host
  through `paths` as a reported one does; with none, the new pane
  starts in the default directory, as from an unprimed runtime pane
  today. The row's `cwd` is the same value, empty with none. No host
  path is ever read as a runtime path. Tests: a new pane from a
  runtime page pane in the same runtime, and one on the host. Until that unit, a `Page` command with a `runtime` is
  `invalid`, and `Command::Koa` for a runtime with `koa: runtime`
  stays a terminal pane.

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
  program, so the writer is the program or a process that it
  started.
- The output tail can hold secrets that the program printed. It has
  the access rule of a terminal's screen.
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
- The no-webview notice and the crash stack go to the pipe, thus to
  the tail. The crash path's `close: keep` is unchanged.
- `koa --resume`'s terminal picker cannot run and is not reached:
  `KoaStart::Resume` names the session.
- The Control-G editor float, the variables and the status subtrees
  are unchanged.
- **The root close** (unit 5). koa has one message stream, and a
  pane has at most one, so koa uses its own inbox, not the SDK's
  helper. Today `koa/koa-inbox.ts` acks every `close` of the user,
  and the handler in `koa/koa-agents.ts` finds no agent or job for
  the empty record and does nothing: the app would end its intent
  with nothing closed. So koa sets `closeable` on its root only in a
  page pane and with this handler: an empty record is the root. An
  idle koa quits. A koa with a running turn, user shell command or
  job opens a dialog that the host owns, as its other dialogs, so a
  page reload shows it again; Close quits, Cancel keeps koa and ends
  the dialog. A second root close while the dialog is open changes
  nothing. A `close` from a sender that is not the user is refused.
- `Koa { browser: true }` stays a terminal pane: browser mode opens
  no serve stream, and the terminal shows the URL.

ko, koa and Kido.app release together for unit 6 (docs/release.md):
an older koa in a page pane reports no root and is no agent.

## konfigure

plans/konfigure.md is unchanged in its user decisions. It needs from
this plan: `Command::Config`; the SDK's page surface (its `show()`
needs a tty today); the root record with a title; the close request
(Q3). Its command line, its `--browser` target and its use in a
terminal pane stay.

Unit 7 depends on these parts of konfigure, which plans/konfigure.md
and its owner must define; this plan does not:

- **The root close.** konfigure has no message stream and no close
  state. It needs the SDK's close event (unit 3, the pane's one
  stream), a close state in the program that `State` reports, so a
  page that loads again shows the Discard or Save card, an answer
  route, Cancel, and the root's `closeable`.
- **The draft** (Q10). The program's draft is the last `/check`
  value, and checks wait while the user types. A reload or a close
  before that request loses the edit, and two pages write one draft
  with no revision. The close cannot keep its promise until the
  draft update is separate from the delayed validation, has a
  revision and an owner, and the close reads the current draft.
- **First use.** The directory and the `$schema` key (D2).

## Testing

- **Unit:** the `Init` codec with both cases, with the fuzz corpus
  merged; `classify` and the owner rule (a route root is an agent in
  a page pane and none in a terminal pane); `Surface` and `Program`
  in `ko_client`'s model and status; `AddFloat`.
- **e2e** (`ko_e2e`, one server for the cases): a `Page` command with
  a fixture program gives a `page` row; a client's proxy request
  reaches it; `/view` and `/input` are `refused`;
  `/screen` gives the program's output; an exit removes the pane; an
  exec failure keeps it with `failed`; a stop hangs the group up; a
  server kill ends the program; a `closeable` root gets the `close`
  message; a program that exits while its child keeps stdout open
  dies within the drain bound, with its last line in `/screen`. `ko shell -- CMD` without a tty under bash and zsh starts
  CMD and leaves a clean tail: write this test first (risk 2).
  `ko_tui` shows the placeholder.
- **App:** `WebviewPaneTests` for a page pane (focus, keys, no
  surface, reload). A session with only page panes and no `cell_px`
  in the layout lays out. A close of a `closeable` pane with a live
  child in another window shows the alert before the `close`
  message. Visual snapshots after the mockup: tiled, float,
  not serving, dead with tail, webviews off; light and dark.
- **koa:** docs/dev-koa.md's checks; a fixture run with a page
  surface asserts the route root and no OSC.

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
   the refusals, `/screen`, e2e. `ServeOut::Surface` is one change
   with its consumers, because `ko webview serve`
   (`ko_client/src/webview.rs`) decodes `ServeOut` strictly and
   matches it exhaustively: the codec, the server's first message,
   the bridge's printed line and the SDK's `view.surface` with its
   `show()` rule all land here. `ko_tui` shows the placeholder.
   Risk: the size of the `Body` move; it lands as one change.
3. **SDK helpers.** A root-status call and a close event, over `ko
   api`. Additive; no wire change. The close event opens the pane's
   one message stream, so only a program without its own inbox uses
   it.
4. **Kido.app page panes.** `PaneView`'s content case, the states,
   the close intent with Force Close Pane, `ko_client_screen`, the
   changed `ko_client_close_record`, `AddFloat`, tests and
   snapshots.
5. **koa on a page surface.** The koa unit, dormant until unit 6,
   with the root close handler and its dialog.
6. **`Command::Koa` is a page pane** on the host. Coordinated
   release.
7. **`Command::Config` and Command-,.** After konfigure's unit 5
   and the dependencies of "konfigure" above; the directory, the
   `$schema` key in `ko_config` and the first-save tests.
8. **Page panes in a runtime;** then inside koa moves.
9. **Docs.** docs/design-webview.md gets the model; docs/protocol.md
   (sections 6, 7, 14, 16), docs/design-ko.md (4.1, 4.2),
   docs/design-program-status.md, docs/design-app.md,
   docs/design-koa.md and AGENTS.md follow; this plan goes.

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
   and dotfiles can call `stty`. If the tail is not clean, `ko
   shell --` needs a no-tty form.
3. Between units 2 and 6 two page paths exist in koa. The typed
   `koa` keeps the second for good unless Q1 changes.
4. A program that takes the close and then hangs keeps its pane
   until the user chooses Force Close Pane.

## Open questions

- **Q1. Does terminal webview mode stay?** Recommendation: yes, for
  programs that start from a shell and return to it. The cost is two
  page paths in the SDK and koa. The alternative, later: a typed
  `koa` asks ko for a page pane, and OSC 7502 goes.
- **Q2. Who supervises the program?** Recommendation: `ko-pane`
  without a terminal (D3). Alternative: the coordinator spawns it
  directly: one process less for each pane, but a new signal owner
  in the coordinator, and a crashed coordinator leaves the program
  alive.
- **Q3. Does a program take its pane's close?** Recommendation: yes,
  through the root's `closeable` (D7). konfigure requires that a
  close never loses a draft silently. Alternative: only the app's
  alert, which cannot know about a draft.
- **Q4. One settings editor for each server: who enforces it?**
  Recommendation: the app's memory of its pane; a second client or a
  relaunch can open a second editor, and konfigure's revision check
  covers the two writers. Alternative: the row names the pane's
  typed command, and every client finds the one editor.
- **Q5. Does the server pass `--schema`?** Recommendation: yes, the
  installed schema, so the form matches the running server and works
  offline. The cost: konfigure's decision 7 then writes the link
  into a file that has none, as a relative path. Alternative: no
  `--schema`; the file's own link decides, and a file without one is
  a `schema_error`.
- **Q6. What does Command-, do in a window of a remote server?**
  Recommendation: it opens the Mac's file with `open()`; the app
  reads only that file. Alternatives: edit the remote server's file
  in a page pane there, which changes no app setting; or, as
  konfigure proposes for a client without webviews, `$EDITOR` on the
  file in a terminal float.
- **Q7. The placeholder and death states** need a mockup from the
  user's design before unit 4.
- **Q8. Does New Agent also get a floating form?** Recommendation:
  no; a float is one Float Pane away.
- **Q9. How does the app read the output tail?** Recommendation: one
  new C ABI function, `ko_client_screen`, a new `unsafe extern` that
  needs approval (AGENTS.md, "Approval for new unsafe code and new
  routes"). The same approval covers the changed signature of
  `ko_client_close_record` (D7): a message id in, the delivery state
  out. Alternative with no new `unsafe`: the row carries the
  tail of a dead page pane, up to 64 KiB in every welcome while the
  pane stays.
- **Q10. Who owns konfigure's draft?** It is a decision of
  plans/konfigure.md. Recommendation: the program owns one draft
  with a revision, each edit updates it at once, apart from the
  delayed validation, and a stale revision is refused. Without it, a
  close or a reload can lose the last edit.
- **Q11. May a close that was not settled act later?**
  Recommendation: yes. The app sends it once and never again, a
  program with something to lose asks, and Force Close Pane is the
  recovery. Alternative: a retraction message, which needs a new
  message kind and has the same race.
- **Q12. Who creates the directory of the configuration file on
  first use?** Recommendation: the server, when it starts the
  `config` pane. Alternative: konfigure creates a missing parent,
  which changes its "Command line" decision.
