# Session restore

Status: design agreed with the user (2026-12-12; section 9 has the
decisions). In build on the branch `session-restore`. The shapes below are proposals until the code
defines them. "(user)" marks a decision of the user.

ko saves each layout session to disk. After the server starts again
(an upgrade, a `ko kill-server`, a crash, a reboot) each saved
session is there, closed, and opens when a client asks for it (user).
An opened session has its old ids. A terminal pane comes back as the
user's shell in its directory. A program that reported a resume
command with
[OSC 7577](https://www.superlogical.com/rex/docs/build/program-resume)
(revision 0.6) starts again in that shell. A page pane comes back as
its creation command, and its client loads the page location that it
showed last (user), so a koa pane shows the same session and topic.

## 1. The model

One sentence for each rule; the sections below give the mechanism.

- **A session's file exists exactly while the session exists.** A
  session ends only by an action on it: a delete, a `PUT` that
  leaves it out, or the end of its last pane. The end of the server
  is not the end of a session.
- **A session is open or closed.** `Session` in
  `ko_wire/src/protocol.rs` becomes the enum that names the two
  cases. An open session is today's. A closed session is only its
  file: it has no pane, no process and no runtime.
- **The file is the layout document's own open session**, with one
  record for each saved pane. No second layout format exists.
- **A terminal pane has at most one resume record**, an OSC 7577
  command, in `Body::Terminal` (`ko_server/src/pane.rs`).
  `ko_server/src/resume.rs` (new) owns it.
- **A page pane has a location**, the path and query that a client
  loads. It is the `Page` that a terminal pane in webview mode has
  already (`ko_wire/src/protocol/webview.rs`), now also in
  `Surface::Page`. A page pane has no resume record, no state in ko
  and no new route.
- **Opening is a server-made layout change.** It uses the path of a
  `PUT`'s new panes: `choose_runtimes`, `birth`, `program`, the
  spawn and the rollback. `Command` and `CreatePane` do not change.
- **Ids survive** (user). A session, its windows and its panes keep
  their `session_N`, `window_N` and `pane_N`. The **id space** is
  one fact that the store owns: a random token and the three id
  counters. While the store keeps it, no id is handed out twice,
  also across restarts and after a delete. The `Welcome` carries the
  token, and a client keeps state that names ids only while the
  token is equal (section 2, "The id space"). The `instance` is new
  at each start, so no view offset survives (protocol.md, section
  12).
- **ko stores no token, no environment and no pane variable.**

## 2. The file

**Where.** `<dir>/sessions/<session id>/layout.json`, for example
`~/.local/state/ko/sessions/session_7/layout.json`, and
`<dir>/sessions/order`, the session ids in document order, and
`<dir>/sessions/id-space.json`, the id space (below). `sessions/` and each directory in it are `0700`, each file `0600`.
The directory, not one file, is the unit, so a later stage can put a
pane's scrollback beside the layout.

**Owner.** `ko_server/src/saved.rs` (new) owns the directory and the
file's types. Nothing else reads or writes `sessions/`. The types
derive serde and are not wire types: no route carries them.

```rust
struct Saved {
    session: protocol::OpenSession, // as GET /layout shows it, without the panes that are not saved
    panes: Vec<SavedPane>,          // one for each pane that `session` names
}
struct SavedPane {
    id: PaneId,
    cwd: Option<AbsPath>,         // in the pane's own place: a host path, or a runtime path
    runtime: Option<RuntimeName>, // the creation request's runtime
    body: SavedBody,
}
#[serde(tag = "type", rename_all = "snake_case")]
enum SavedBody {
    Terminal { resume: Option<SavedCommand> },
    Page { command: Command, page: PagePath,
           fixed_title: Option<Name>, close_confirm: CloseConfirm },
}
struct SavedCommand { argv: ResumeArgv, cwd: Option<AbsPath> }
```

**What is saved for each pane.**

| fact | source | note |
|---|---|---|
| place, size, floats, zoom, focus, names, session and window `vars` | the document's session | unchanged |
| `cwd` of a terminal pane | the last OSC 7 report that the server accepts for a new pane's `{pane}` cwd (protocol.md, section 15), else the start directory | the foreground's directory is not read: it is a read from the OS at one moment, not a fact of the pane |
| `cwd` of a page pane | its launch directory (`PageProgram::directory`) | |
| `runtime` | the `runtime` of the creation request | so a routed koa gets its `--runtime` again from `program` |
| a terminal's resume command | the accepted OSC 7577 record (section 3) | |
| a page's command | the creation request's `command`, which `Body::Page` keeps | |
| a page's location | the pane's `Page` (section 4) | |

**What is never saved.**

- The OSC 7577 token, the pane token and every other token.
- The creation request's `env`. It can hold a secret of its creator.
  A restored pane gets the server's pane environment only.
- Pane variables (design-ko.md, 4.9, stays true). A program writes
  its variables again at its start.
- The terminal's screen, scrollback, title, modes, status records,
  OSC 133 state and message queue (user: not in this plan).
- A terminal pane's creation command, `close`, `fixed_title` and
  `close_confirm`: a terminal pane comes back as a default pane,
  also one that ran another command and did not report (user).

**Which panes are saved** (user). `saved.rs` has one function that
maps a pane to `Option<SavedPane>`; it matches `Body` exhaustively:

- A dead pane is not saved.
- A pane with a `parent` is not saved, and so are its descendants.
  Its parent's program made it for its own work (koa's editor float)
  and makes it again if it needs it.
- A pane born in an ad-hoc runtime is not saved: the definition does
  not outlive the server (design-runtimes.md, "Ad-hoc runtimes").

The saved session is the live one with these panes removed by the
document's own removal (`remove_pane` in `ko_server/src/layout.rs`),
so a window or a session that holds only such panes has no file.

**When it is written.** Only an open session is written; a closed
session's file does not change. A change marks its session dirty; a
dirty mark arms one timer for that session and a second mark does
not move it, as the model's timer (design-ko.md, 4.10). The delay
is the cause's:

- `SAVE_DELAY`, 200 ms: a published layout change
  (`Document::publish`), a window's focus, a pane's OSC 7 report, a
  resume report or `clear`, a page's location.
- `EXIT_GRACE`, 2 s: every change that an exit caused: the sweep's
  removal of a pane whose program ended, the end of a page program,
  the removal of a record whose owner ended. The spec asks for this
  grace: at a logout or a shutdown the programs can end just before
  the server does, and a save at once would leave nothing to restore.

The write computes the file from the live state, compares its bytes
with the last written bytes of that session, and writes only a
difference: `layout.json.tmp` in the same directory, then `rename`.
`order` is written the same way when the order of the sessions
changed, and `id-space.json` when a counter moved. No `fsync`: the files are small, the write is on the loop
thread, and a file that a power loss cut is set aside at the next
start (section 5). A session that ended loses its directory by the
same timer; a closed session that is deleted loses it at once.

**The id space.** Decision 3 makes an id mean the same object
across server instances, so a client must know whether a new server
continues the ids that it knew. "Above the largest saved id" does
not give that: after the delete of the newest session, or the end
of a child pane (never saved) with the highest id, the next life
would hand the same numbers out again.

- `sessions/id-space.json` holds the token (128 random bits, `IdSpace` in
  `ko_wire/src/ids.rs`) and the next session, window and pane
  id.
- At the start with persistence: with the file, the server takes
  the token and continues the counters, and never below the largest
  id in any `layout.json` (the guard for a write that a crash lost).
  Without the file (a new or a removed `sessions/`), it mints a new
  token and starts the counters above the ids of the layout files.
- With `server: persist: false` the token is new at each start, in
  memory, and nothing is written.
- `Welcome` carries the token as its own field, `id_space`, always
  present. It
  is not the `instance`: the instance is the process, the token is
  the id space, and they differ exactly when a restart keeps the
  ids.
- **The client rule** (`ko_client`, for Kido.app and `ko_tui`):
  state that names ids across a `Welcome` (the hello's selection,
  the kept last session, the app's Back and Forward history and its
  pane memory for each session) is kept only while the token equals
  the one under which it was recorded, and is cleared otherwise.
  View offsets keep their own gate, the `instance`.
- **The hello.** A hello is sent before the `Welcome` shows the
  token, so the client cannot compare first. The hello's remembered
  selection is one record with the token under which it was
  recorded (`RememberedSelection` in `ko_wire/src/protocol.rs`), known together or absent together. The server ignores
  the selection, and opens nothing, when the token is not its own.
  A `select` or a `switch` after the `Welcome` carries no token.
- **Known limit.** A crash within `SAVE_DELAY` of an allocation can
  lose the last counter values; a clean stop cannot, because the
  freeze writes them. The guard covers every id that
  reached a layout file, so only the id of a pane that lived under
  200 ms and was never saved can repeat.

**The stop freezes the store.** The first step of the server's stop
(`halt` in `ko_server/src/server.rs`), before `state.shutdown`,
cancels every pending save and makes the store refuse new marks. The
hangup of the panes that follows changes nothing on disk. A pending
layout save is not flushed: it can hold an exit that the stop
itself caused. The id space is the exception: the freeze writes
`id-space.json` once when a counter moved, because the counters only grow and
so cannot hold such an exit. `ko kill-server` thus keeps the sessions (user): it is the
restart of an upgrade. A user forgets a session by deleting it, and
everything with `server: persist: false` or by removing `sessions/`.

## 3. OSC 7577 in a terminal pane

The spec's "terminal" is one ko terminal pane.

**The token.** `ResumeToken` (new, `ko_pane_wire/src/resume.rs`,
private field): 16 bytes of `ko_sys::entropy`, as 22 characters of
base64url. The coordinator mints one for each spawn of a host
terminal pane and sends it as a field of `Init`
(`ko_pane_wire/src/frame.rs`); it keeps no copy. `ko-pane` adds
`OSC7577_TOKEN` to the environment of the program that it spawns and
keeps the token for the pane's life. `environment` in
`ko_server/src/panes.rs` removes an `OSC7577_TOKEN` that the server
inherited or a request named, for every pane. No token is given:

- to a page pane (no pty; section 4);
- to a pane born in a runtime (user): the token must not leave the
  machine, and the server cannot check a pid or a clock there. Such
  a pane comes back as the runtime's shell in its directory;
- when the server runs as root (the spec's rule for elevated rights).

A visit's program and an exec session get no caller environment
(AGENTS.md, "Runtimes"), so they have no token already. `ko ssh`
does not forward the token and does not report itself (user).

**Parsing.** `ko_pane_wire/src/resume.rs` owns the grammar, as
`webview.rs` owns OSC 7502's. It is a reader of untrusted bytes and
denies `indexing_slicing` and `arithmetic_side_effects`. The hash is
the `sha2` crate (user; one new package in `scripts/crates.txt`).

```rust
pub enum Report { Set { argv: ResumeArgv, cwd: Option<AbsPath> }, Clear }
pub enum Outcome { Ignored, Rejected { pid: u32 }, Accepted { pid: u32, time: u64, report: Report } }
pub fn parse(body: &[u8], token: &ResumeToken, now: u64, last: Option<(u32, u64)>) -> Outcome
```

In the spec's order: the body must end with `:mac=` and 64 hex
digits; the SHA-256 of the bytes before it, `:` and the token must
equal it; `time` must be within 60 s of `now` and not before the
last accepted time of the same pid. A failure of these is `Ignored`.
Then the strict parse: each pair, no repeated key, exactly one of
`argv` and `clear`, `need` with any key (ko implements none beyond
the spec's), base64 with correct padding, UTF-8 with no control
character, at most 64 elements, the first a bare name that does not
start with `-` or an absolute path, an absolute `cwd`. A failure
here is `Rejected`. `ResumeArgv` is the validated type; its
`TryFrom` holds the element rules, so the file's decode applies them
again. A body of `?` is ignored.

`ko_vt`'s `unknown_sequence` (`ko_vt/src/lib.rs`) already drops a cut
sequence and holds 4096 bytes, above the spec's minimum of 2048. It
gets a second prefix: a `7577;` body becomes `Report::Resume(bytes)`.
`ko-pane` calls `parse` with its token and its wall clock, keeps the
last accepted `(pid, time)`, and sends a new frame:

```rust
FromPane::Resume { pid: u32, report: Option<Report<'a>> }  // None: rejected
```

It sends the `foreground` frame first, as for an OSC 7501 report
(design-program-status.md, "The foreground and the active screen").
The coordinator never sees the body or the token. No other escape
(RIS, a prompt mark, the alternate screen) touches a record.

**The record.** `Body::Terminal` gets `resume: Option<TerminalResume>`:
the command, its `cwd`, and the owner as a pid with its start time.
One record for each pane, last write wins (the spec permits it).
`ko_server/src/resume.rs` applies a frame:

- Accepted `Set`: the owner pid must be alive and in the pane's
  session (the test of `Pid::cwd` in `ko_sys/src/pid/desktop.rs`).
  Then the record is replaced. Else the report counts as rejected.
- Accepted `Clear`, or rejected: the record goes if its owner is
  that pid.
- The owner's end: on each `prompt` start, `foreground` and `dead`
  frame of the pane, the coordinator reads whether the owner still
  lives with the same start time, and removes the record when it
  does not, with `EXIT_GRACE` for the save. A stopped job keeps its
  record.

`ko_sys::pid` gets one function that gives a pid's start time; the
value exists inside `Group::verify`. If it needs a new `unsafe`
block, the manager asks for approval first.

**A program without OSC 7577** leaves no record. Its pane comes back
as `ko shell` in the saved directory.

## 4. A page pane: the location

A page pane has no pty, so it has no OSC and no `OSC7577_TOKEN`. It
is "OSC 7577 ready" from birth: ko started it from a typed
`Command`, and that command starts it again. What the page showed is
its location (user): the program puts its view state into the page's
URL, and ko brings the URL back.

**What the server can see.** The server proxies the page's requests,
but it cannot record the location from them:

- `history.replaceState` and `pushState` change the location with no
  request. koa is one document (design-koa.md, "One document, one
  instance"): a topic switch is no navigation, and a navigation for
  each switch would reload the document and lose what the switch
  design keeps.
- The proxy cannot tell a document load from a `fetch` without
  trusting a header of the untrusted page.
- A fragment never reaches a server.

The client's web view knows its location at every moment. So the
client that shows the page reports it, and the server only stores
it (user).

**The fact.** `Surface::Page` becomes `{ serving, page: Page }`, with
the `Page` and `PagePath` of webview mode: an absolute path with its
query, printable ASCII, at most 2048 bytes
(`ko_pane_wire/src/webview.rs`). `PaneWebview`
(`ko_server/src/webview.rs`) keeps it, as it keeps a terminal pane's
page. It is `/` at birth and never absent.

- **Report.** `ClientRequest` (`ko_wire/src/protocol.rs`) gets
  `Page { pane, path: PagePath }`. A client sends it when the main
  frame's location of a page pane that it shows changed: a
  navigation, a `pushState` or a `replaceState`; it sends the path
  and the query, never the fragment, coalesced to the newest. The
  server refuses a pane that is not a live page pane and a path
  with `#`, stores the path, sends the existing `surface` event and
  marks the session dirty. The last report wins when two clients
  show the pane.
- **Load.** A client loads `page.path` whenever it makes the web
  view of a page pane: at first show, after a restore, and after it
  released a hidden page (design-koa.md, "Kido.app and browser
  embedding"). A `surface` event does not navigate a live page.
- **The program** reads the location in the surface message that its
  serve stream gets first (`view.surface` of the SDK), before it
  serves. The SDK gets no new member. The contract of a page program
  (design-webview.md, "The program's contract") gains: it answers
  every path and query that its page ever set, also after its own
  upgrade; a query that it does not know is ignored.
- `ko_tui` shows no page and reports nothing. A terminal pane in
  webview mode keeps its rules: its path comes from OSC 7502 and is
  not saved; its program resumes by OSC 7577.

**Limits.**

- 2048 bytes of printable ASCII. Larger state stays with the
  program, in a file of its own (the spec's "State files").
- No fragment. A program that keeps state there must move it to the
  query.
- The location is in the `surface` event of every client of the
  user and in the session's file. A program does not put a secret
  or a draft there.
- The creation command runs again at each restore. A program for
  which that is wrong reads the location first (koa, below).
- A page that no client showed after its last change has its older
  location.

**koa** (a koa unit; `koa/` only).

- The location is `/?session=…&topic=…&at=…`: the root session's
  file, the shown topic of that session and the reader anchor of
  that topic, or the following intent. The page sets it with
  `history.replaceState` on a session change, a topic switch and,
  after the scroll settles, an anchor change. `history.state` keeps
  its present memory for a reload of the same entry.
- At its start in a page pane, koa reads the location before it
  makes the root's session manager. A `session` whose file exists
  wins over the start of the arguments, so a koa that was created
  with `new` or `fork`, or that switched its session in the page,
  opens the session that it showed, and a fork does not fork again.
  Without it the arguments apply, as today.
- A document with no `history.state` takes its first topic and
  anchor from the query.
- So a restore opens the same session, the same topic and the same
  reader position of that topic. `/restart` can use the same path
  and drop `KOA_RELOAD_TOPIC`.
- **What is lost** (user): the drafts, and the reader positions of
  the other topics and sessions. The location is too small for them
  and is not private enough for a draft, and koa keeps no file of
  its own for them. They stay in `history.state`, which a restore
  does not bring back, as a `/restart` does not today.
- In a terminal pane (a typed `koa`) koa writes OSC 7577 itself,
  with `koa` and `restartArgs(parsed, sessionFile)` of
  `koa/koa-args.ts`, at its start and on each session change, and
  `clear` at a user quit, never on `SIGHUP` or `SIGTERM`. It opens
  the session at its default topic there.
- koa removes `OSC7577_TOKEN` from the environment of every job,
  tool and user shell command, as the spec asks of a program that
  reports.

**konfigure and kodiff.** The creation command restores them. Each
puts what its page shows into the query with `replaceState` (the
selected section; the file and the line). konfigure's draft stays
its own (plans/webview-panes.md); it is lost at a restart unless
konfigure keeps it in a file.

## 5. Closed sessions and opening

**The layout case.** In `ko_wire/src/protocol.rs`:

```rust
#[serde(tag = "state", rename_all = "snake_case")]
pub enum Session { Open(OpenSession), Closed(ClosedSession) }
pub struct OpenSession { id, name, vars, windows }   // today's Session
pub struct ClosedSession { pub id: SessionId, pub name: Name, pub windows: Vec<Name> }
```

`Layout.sessions` stays one list in display order. A closed session
carries what a row needs and nothing else: its name, and the names
of its windows for a client that titles an unnamed session. The
alternative, a second list beside `sessions`, needs an order key
between the two lists and lets a reader forget the case; the enum
makes every match handle it.

- A `PUT` does not name a closed session and cannot change or remove
  one: `DraftLayout` has no closed case. The server keeps each
  closed session directly after the session that was before it, else
  first.
- `DELETE /sessions/{id}` deletes a closed session too: its entry
  and its directory go, in one revision.
- A request that names a closed session as the place of a new pane
  (`POST /panes`) is `refused`, "session_N is closed". A selection
  that names one is repaired as one that names an absent session.
- A session becomes closed only by the server's start. A request
  that closes an open session and keeps it is not built (user); the
  file and the case permit it later.

**The server's start.** In `Server::new`, before the listener
accepts, the store reads `sessions/`: `order`, then each
`layout.json`. A file that does not belong to the server's uid, has
a group or other bit, does not decode, or names an id that another
file has, is renamed to `layout.bad`, and the log names it. No older
format is read (AGENTS.md, "No backward compatibility"). Each good
file gives one `Closed` entry, in the order of `order`, then by id.
The id space comes from `sessions/id-space.json` (section 2). No process
starts and no runtime starts. With `server: persist: false` the
server reads and writes nothing and mints a new id space.

**A selection opens** (user). No route opens a session. A `hello`
or a `select` whose `session` names a closed session opens it, and
then resolves the selection as for an open session: a window or a
pane that the message names is used when the opened session has it,
else the session's first window and its focus. The answer is the
usual `selected` with the request's id. Only this direct pick starts
programs:

- A `switch` never opens. For `over: session` it goes to the next
  open session, and a step between windows that crosses sessions
  skips a closed one.
- **Once.** The opening is one change on the loop thread, as a `PUT`
  is: the entry is closed before the message and open after it. A
  second client's `select` finds an open session and only selects
  it. The server keeps no opening state; a client's row is "opening"
  from its request to its `selected`.
- **Failure.** A failed opening answers `selected` with the client's
  unchanged selection and the reason: `Selected` gets an optional
  `error`, the server's error body (`io` for a spawn failure, `gone`
  for a file that was set aside), absent on every other answer. A
  failed opening of a hello's session puts it on the `selected` that
  follows the `Welcome`. The approved mockup shows the reason as a
  notice (below), so the log alone is not sufficient.
- `ko api`, a script and koa have no request that opens a session;
  they act only on open ones.

The steps of an opening:

1. A `layout.restoring` in the directory means that the last opening
   did not end. The file becomes `layout.bad` and the entry goes,
   in a layout event. So a session that stops the server is tried
   once (the spec: do not retry a failed resume).
2. A pane whose `runtime` no longer resolves leaves the session, by
   the document's removal; the log names it.
3. `layout.json` is renamed to `layout.restoring`.
4. `Document::open` (new, `ko_server/src/layout.rs`) replaces the
   `Closed` entry by the saved `OpenSession` with its ids and checks
   it as a `PUT` does. Each pane starts from a `CreatePane` that
   `saved.rs` makes:
   - a terminal pane: no `command` (so `ko shell`), the saved `cwd`
     and `runtime`; with a resume command, also `env:
     KO_RESUME=<file>`;
   - a page pane: the saved `command`, `cwd`, `runtime`,
     `fixed_title` and `close_confirm`; its `Page` is the saved
     location.
   The saved `cwd` goes to `birth` as the pane's directory with no
   path mapping. A directory that is gone gives the default
   directory, as for every new pane.
5. A spawn failure rolls the change back as a failed `PUT` does
   (design.md, "Failure leaves no pane"), `layout.restoring` becomes
   `layout.json` again, the session stays closed and the log names
   the failure: a later pick tries again, because no program ran.
6. The session is saved at once, with no delay, and
   `layout.restoring` goes. A restored terminal pane has no record:
   the opening consumed it, and the program reports again at its
   start, as the spec asks. A restart before that report gives a
   shell.

The opening is one revision and one layout event, and only the
client that picked the session moves to it. A window keeps its
saved size until a client claims it.

**The resumed command is a job of the user's shell,** at its first
prompt, in the pane's pty, after the startup files: the spec's
advice, and what `ko shell`'s priming can do. Every reported command
resumes (user); there is no list and no question to the user.

- The server writes the command to
  `sessions/<id>/resume/<pane id>` (`0600`): the `cwd`, then the
  argv, each ended by a NUL. It empties `resume/` first.
- `share/ko/zsh/integration.zsh` and `share/ko/bash/integration.bash`
  get one fixed block for the first prompt: when `KO_RESUME` is set,
  unset it and run `command ko shell --resume "$path"`, marked as a
  running command with a fixed line. No shell text is made from the
  command.
- `ko shell --resume FILE` (new flag, `ko_shell/src/shell.rs`)
  refuses a file that is not the user's `0600` file, reads it,
  removes it, changes to the record's `cwd` (a missing one is exit 1
  with a line: the spec says not to resume then), finds a bare name
  on its `PATH`, which is the interactive shell's, and `execve`s the
  argv. The removal is the once-only guard: a second shell that
  inherited `KO_RESUME` finds no file.
- A shell that `ko shell` cannot prime (plain mode, fish) does not
  resume. The spec permits that.
- Every record resumes this way, also one whose owner was the pane's
  first process. When such a program ends, the user has a shell.

**Trust.** The boundary is the spec's: only a program that holds the
pane's token, in a 60 s window, makes a record; the saved file is
the user's `0600` file; the same user opens it; root accepts
nothing. A program of the same user that holds the token is trusted,
as it can already write the user's shell startup files. A page's
location is loaded only into the page of the same program, which
has no authority of its own (design-webview.md, "Sandbox boundary").

**Runtimes.** A pane born in a configured runtime is born there
again when its session opens, and its birth starts the runtime as
for any new pane (design-runtimes.md, "How a pane starts in a
runtime"). A closed session starts nothing. A runtime that does not
come up leaves the pane with the wrapper's error, as today. A visit
is a connection and is not saved: its pane is a host pane.

**Remote servers.** Each server saves on its own host and shows its
own closed sessions to its clients. A `ko HOST` and a kow deployment
do nothing new (docs/kow.md).

**The clients.** The shared rules are in `ko_client`:

- `ko_client/src/model.rs` keeps the closed sessions in the model's
  session list, as their case. `ko_client/src/edit.rs` builds a
  draft from the open sessions only.
- **`select`.** A `select` of a session resolves against the
  model's session list, which holds the closed case, so a closed
  session is found and the request goes out. A window or a pane of
  a closed session is not in the model and stays `not_found`.
- **Which session opens.** A client's hello names the session that
  it showed last, and the server opens it: the ids are stable, so
  Kido.app keeps that id for each server in its own preferences,
  and a client that lived through the restart has it in its
  selection. `Edit::EnsureSession` gets the rule for the rest: with
  an open session it does nothing; else it selects the first closed
  session; with no session at all it `PUT`s a new one, as today.
- **The C ABI.** No new function. `ko_client_select` with
  `KO_SELECT_SESSION` and a closed session's id returns `KO_OK` and
  its request id; `KO_EVENT_SELECTED` with that id is the result:
  its session is the picked one, or the opening failed. The header
  comment of `ko_client_select` states both. `KO_ERR_NOT_FOUND`
  keeps its meaning.
- **`ko_tui`.** Where it lists sessions (`ko_tui/src/sidebar.rs` and
  its session switch), a closed session is one dim row with its name
  and the word "stopped", with no window or pane rows. The row is
  not a focus target: `ko_tui` opens a session only through its
  hello and `EnsureSession`. Its next and previous keys are `switch`
  requests and so skip closed sessions. Not built: Enter and delete
  on the row, which need a session case in the sidebar's focus
  target; they were left out of unit 1.
- **Kido.app.** `app/design/sessions/closed.html` is the look (user,
  approved 2026-12-12). The app's word
  for a closed session is "stopped", and for the opening "starting"
  and Start; the wire keeps `closed`. The sidebar shows a closed
  session as one head in the session's place: its name in the
  secondary colour at regular weight, the word "stopped", no rows,
  no fold mark, no status. A click, or Return on it, is a `select`;
  from the request to its `selected` the word is "starting" with
  the working dots. A failed opening gives "stopped" again and a
  notice with the reason. Its menu has Start and Delete Session….
  The session menu and the palette list a stopped session as the
  mockup shows; a choice there is a direct pick. Next and Previous Window and
  Session are `switch` requests and skip closed sessions. Back and
  Forward are the app's own history: an entry whose session is
  closed is skipped and kept, so it works again when the session is
  open. Visual snapshots cover every state of the mockup: stopped,
  starting, the keyboard stop, the session menu and the palette
  (AGENTS.md, "Mockups").
- **`ko`.** `ko layout` prints a closed session as its case; `ko
  panes` has nothing for it.
- **koa.** Its reads of the layout, such as the peers, skip a
  closed session; the generated
  `webview/ko-api.d.ts` makes the type checker find each read.

## 6. The dispatch sites

Each place that the plan extends, and no parallel one:

| concept | place | change |
|---|---|---|
| a session's state | `Session` in `ko_wire/src/protocol.rs`; every reader of `Layout.sessions`: `ko_server/src/layout.rs` and `state.rs`, `ko_client` (`model.rs`, `edit.rs`, `layout.rs`, `ffi.rs`, `share/ko/client-model.json`), `ko_tui`, `ko/src/main.rs`, `koa/`, the app's model | the `Closed` case |
| the pane's surface | `Surface` and `Body`; every `Surface::Page` match (`ko_server/src/pane.rs`, `pane_kind.rs`, `ko_client`, `ko_tui`, `ko/src/main.rs`, koa's fake ko) | the `page`; the terminal's record |
| what a client sends | `ClientRequest` and the client stream's match in `ko_server/src/client.rs` | `Page` |
| what a pane frame is | `FromPane` in `ko_pane_wire/src/frame.rs`, its codec, its fuzz entry, the coordinator's frame match in `pane_proc.rs` | `Resume` |
| what `ko-pane` reads from the terminal | `Report` in `ko_vt/src/lib.rs`, `event` in `ko_pane/src/pane.rs` | `Resume` |
| `Init` | `ko_pane_wire/src/frame.rs`, `Launch` in `pane_proc.rs`, `ko_pane/src/pane.rs` | the token |
| a client's selection | the `hello`, `select` and `switch` handling in `ko_server/src/client.rs`; `select` in `ko_client` | a closed session opens; a `switch` skips it |
| a layout change | `Document::publish`, the focus, the sweep, the page program's end | a mark for the store |
| the server's start and stop | `Server::new`, `halt` in `server.rs` | the scan; the freeze |
| id allocation | `Ids` in `layout.rs` | starts above the saved ids |
| `ko shell` | `ko_shell/src/shell.rs`, the two integrations | `--resume` |
| the configuration | `ko_config/src/config.rs`, `make schemas` | `persist` |

`Command`, `CreatePane` and `DraftLayout` do not change. `Kind` and
the status model read no record and no location.

## 7. The tabled designs

**Persistent sessions** (tabled). This plan is that design: every
session saved automatically, under the state directory, with stable
directory names; closed at the server's start and opened on demand;
shells in their directory and resumed agents, widened by OSC 7577 to
every program that reports. When this plan is built, nothing of the
tabled design is left.

**Upgrade in place** (plans/ko-upgrade.md, tabled). An upgrade
restarts the server. With this plan the restart ends the programs,
and the client that asked for it opens the session that it showed,
with each program that can resume; the other sessions stay closed
until they are used. The two designs do not share state: the
upgrade's `state.json` would keep live processes, and this file
starts new ones. When this plan is built, the status paragraph of
plans/ko-upgrade.md says that the sessions come back.

## 8. Units

Each unit leaves `main` installable. Units 1, 3 and 4 are ko units
with a planner. Units 1 and 4 change the schemas, so each is a
coordinated release with Kido.app (docs/release.md).

**Unit 1: save, closed sessions, open.** Shells in their
directories; page panes from their creation command at `/`.

- New `ko_server/src/saved.rs` (the types of section 2, the store,
  its timers, the freeze, the scan). `Session` as the enum, with
  `Document::open` and the id counters in `ko_server/src/layout.rs`;
  the `PUT` and `DELETE` rules. Marks in `state.rs`,
  `state/sweep.rs`, `state/pane_ops.rs`, the focus and the `pwd`
  frame. `Body::Page` keeps its creation command. `Server::new` and
  `halt`. The open in the client stream's `hello` and `select`, and
  the skip in `switch` (`ko_server/src/client.rs`). `ko_config`: `persist`. `ko_client`: the case,
  `EnsureSession`. `ko_tui`: the row. `ko`: `ko layout`. The one
  edit of `koa/` that the type needs, with koa's checks for it. The
  FFI model does not give the app the closed sessions before unit 2;
  until then the app opens through its hello and `EnsureSession`
  only.
- Tests that fail first. Unit: `Saved` round trip; a session with a
  child pane and a dead pane saves without them; `open` keeps the
  ids, and an opened document is a fixed point of `put` (proptest,
  beside the existing ones); a `PUT` keeps a closed session in its
  place; the store writes nothing for equal bytes and nothing after
  the freeze; `EnsureSession`'s three cases. e2e, one test on one
  server that restarts on its state directory, with client streams
  (`ko api --stream /client`): two sessions with a
  split, a float and a zoom; `cd` in a pane; `ko kill-server`;
  start; `ko layout` shows two closed sessions with their names and
  no pane; a `select` of one gives the same ids, names and sizes, and
  the pane's `pwd` is the directory; the other stays closed and its
  `DELETE` removes its directory; a new pane gets an id above the
  saved ones. Two clients that select one closed session get one
  set of panes; a `switch` over sessions passes a closed one and
  starts nothing. A pane whose shell exits less than 2 s before the stop
  comes back. A `layout.restoring` gives `layout.bad`, no entry and
  an unchanged selection; a
  file with a group bit gives `layout.bad` and a log line at the
  start. `persist: false` writes no file.
- Docs: design-ko.md (4.5, 4.9, 4.13), protocol.md (sections 3, 7
  and the ids), design.md ("Who is authoritative for what").

**Unit 2: Kido.app's rows** (an app unit). The closed row and its
states, Open and Delete, the kept session id, the skips of Back and
Forward, and the model's case. Visual snapshots of the row's states, recorded
once. With it, the id space (section 2): `sessions/id-space.json`, the
`Welcome`'s token and the client rule in `ko_client`. Tests that
fail first: e2e, two restarts on one state directory give an equal
token, and after a `DELETE` of the newest session and a restart a
new pane's id is above the deleted ones; `persist: false` and a
removed `sessions/` give a new token; `ko_client`, kept state
survives an equal token and is cleared on another. Docs:
design-app.md, protocol.md (the `Welcome`, the ids).

**Unit 3: OSC 7577.**

- New `ko_pane_wire/src/resume.rs` with its `fuzz` entry and corpus
  test; `fuzz/fuzz_targets/resume.rs`; `sha2`. `ko_vt`, `ko_pane`,
  the frame, `Init`. `ko_server/src/resume.rs` and the terminal
  record. `environment`. `ko shell --resume` and the integrations.
  `ko_sys`: the start time. AGENTS.md: the parser joins the list of
  readers of untrusted bytes.
- Tests that fail first. Unit: the spec's valid reports and its
  table of invalid reports, with the spec's token and macs (the
  model of the test is the spec's text, not the parser's code); a
  cut body, a `time` 61 s away, an older `time` of the same pid;
  the frame codec; the record's rules (a second pid replaces; a
  `clear` of another pid changes nothing; an owner that ended
  clears). e2e, with a script that reports as the spec's wrapper
  does (`shasum` or `sha256sum`): after a restart and an open the
  program runs again, in its `cwd`, as a job (its exit leaves a
  prompt); `cat` of a report with a wrong mac resumes nothing; a
  `clear` resumes nothing; a second restart with no new report
  gives a shell; a pane's program sees a token of 22 characters
  that differs between two panes, and a page pane and a runtime
  pane see none.
- Docs: protocol.md (section 14, a new section for OSC 7577),
  design-ko.md, design.md ("Priming a local shell"),
  design-runtimes.md.

**Unit 4: the page location.**

- `Surface::Page`'s `page`, `ClientRequest::Page`, `PaneWebview`,
  the saved location. `ko_client`: the load path and the report.
  Kido.app: the web view's location observer and the load of
  `page.path` (`app/App/WebviewPaneView.swift`).
- Tests that fail first. e2e: a client's `page` request changes the
  row's surface and sends `surface`; a fragment, a terminal pane and
  a dead pane are refused; after a restart and an open the row has
  the location and the program's serve stream gets it first. App
  (`WebviewPaneTests`): a `replaceState` in the page sends the
  request without the fragment; a new web view loads `page.path`.
- Docs: design-webview.md ("Page panes", "The program's contract"),
  protocol.md (sections 3, 6 and 16), design-app.md.

**Unit 5: koa** (a koa unit; docs/dev-koa.md gives its checks).

- The location in a page pane and its read at the start; OSC 7577
  in a terminal pane; the token removed from children; `/restart`
  on the path.
- Tests that fail first: the page sets the query on a session
  change, a topic switch and a settled anchor; a start whose
  surface names a session opens it, not the arguments' start, and a
  `fork` start does not fork; a document with no `history.state`
  shows the query's topic and anchor; a job's environment has no
  `OSC7577_TOKEN`.
- Docs: design-koa.md ("Views", "Reload, restart and failure",
  "Surfaces", "Startup and the SDK boundary").

**Later:** the queries of konfigure and kodiff, with those programs.

## 9. The user's decisions (2026-12-12)

1. Saved sessions start closed and open on demand.
2. Every reported command resumes. No list, no question.
3. Restored sessions, windows and panes keep their ids.
4. SHA-256 is the `sha2` crate.
5. No resume routes for a page pane: ko records the page's last
   location, and the program puts its state into it.
6. `ko kill-server` keeps the sessions.
7. Child panes and panes of ad-hoc runtimes are not saved.
8. A terminal pane in a runtime gets no token.
9. A terminal pane that did not report comes back as a shell.
10. koa keeps the topic, the reader positions and the drafts, in
    that priority. With decision 5 the topic and the shown topic's
    position are in the location; decision 13 settles the rest.
11. The screen and scrollback are not restored.
12. `ko ssh` does not report itself.
13. koa's drafts and the reader positions of the other topics are
    lost at a restore. koa keeps no private file for them.
14. A closed session opens on a direct `select` (or a hello that
    names it), with no route. Previous and next navigation and Back
    and Forward skip closed sessions. The server opens a session
    once, also when two clients select it.
15. The client that shows a page reports its location, with one new
    client message.
16. A session closes only by a server restart for now.
17. A new client opens the session that it showed last, else the
    first closed session, never all of them.
18. `Session` is an enum with the open and the closed case, in the
    one list.

Added during the build, with the top-level session (not a user
decision): the id space of section 2. It follows from decision 3:
without it a client's kept ids can name an unrelated pane after a
restart with `persist: false` or after a delete.

## 10. Open points

None. The reason of a failed opening was an assumption of this plan
(the server's log only). The approved mockup shows the reason in a
notice, so `Selected` carries it (section 5, "Failure").
