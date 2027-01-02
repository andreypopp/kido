# ko, the terminal server

ko is the terminal server of Kido. It holds the terminal of every pane
in libghostty-vt, serves Kido.app and the `ko` terminal client over one
protocol ([protocol.md](protocol.md)), and runs the agent features of
[design.md](design.md) in the server. This document records the design
as built and the reasons for it. Its last section lists the decisions
with their dates.

## 1. Why

Kido does not run on a terminal multiplexer with a control protocol
made for another client. That design has these costs: two emulators
must agree, content goes through text captures, status comes from
polling with whole-second times, two app windows share one current
window, and each change of the multiplexer's configuration restarts
the server. A purpose-built server removes each cause.

## 2. Goals and non-goals

Goals, in priority order:

1. **One emulator.** The server holds the authoritative terminal of
   every pane in libghostty-vt. A client never has state that the
   server cannot reproduce exactly.
2. **A client protocol made for Kido.app**: versioned, with push
   events, per-view flow control, snapshot and live bytes, history on
   demand, images by reference and typed input.
3. **Status as events.** OSC 133, OSC 7501, titles, pwd, exits and
   topology arrive as events with the server's clock. The status
   model runs once, in the server.
4. **Several clients that do not fight.** Each client has its own
   current session, window and pane. Two viewers of one window still
   share its size, because a pty has one size.
5. **Upgrade without losing panes** (not built; plans/ko-upgrade.md).
6. **Remote** over SSH with the same protocol, with reconnect.
7. **A terminal client in tmux's shape** for a plain terminal: a
   `C-a` prefix, a status line, a list grouped by session and the
   shown window with its splits, zoom and floats, as Kido.app shows
   it, a resize mode and a copy mode.

Non-goals:

- Compatibility with any multiplexer's clients, commands, configuration
  files, plugins, hooks or key tables. ko's one configuration file
  (4.14) holds only what cannot be derived.
- Linked and grouped sessions. A per-client current window covers
  their use.
- Scripting the server from the shell beyond the `ko` CLI and `ko api`.
- Surviving a reboot.

## 3. How a client gets content

Three designs are possible:

- **Bytes to the client, the client emulates.** Rejected: two
  emulators must agree on every byte, and each difference is a
  content bug.
- **Render state to the client, the client only draws.** The purest
  design, but Kido.app has no renderer that takes external rows, and
  it moves per-row serialization into the server's hot path.
- **A mirrored libghostty-vt, synchronized by snapshots.** Both the
  server and the client run libghostty-vt. The server is
  authoritative. The client's terminal is a mirror that receives the
  same bytes, in the same order, with resizes at the same byte
  offsets. Whenever the mirror could diverge, or when a client
  attaches, the server sends a **snapshot**: libghostty-vt's binary
  record stream, whose READY prefix restores the complete renderable
  state (the pen, the charset, the pending wrap, the unfinished parser
  input, the modes, the images with pending pixels), and whose later
  records carry the history pages and the image pixels.

ko uses the third. The reasons:

- Kido.app keeps its Ghostty surface and renderer and gains one entry
  point: restore a surface from a snapshot stream.
- The correctness argument is deterministic emulation: one library,
  one revision, the same inputs. Where inputs cannot be identical
  (history depth after a resize), the snapshot is the escape hatch,
  and a READY prefix is the size of the screen.
- Live bytes are the smallest encoding of what changed.
- The terminal client is a libghostty-vt mirror too.

The server's own terminal answers every query from the program, is the
source of snapshots, encodes typed input with the terminal's current
modes, runs the status callbacks, owns image storage, and searches
history for a client that has not loaded it.

## 4. Architecture

### 4.1 Processes

The server is two programs:

- **`ko`, the coordinator** (`ko_server`), one for each state
  directory. Its socket is `<dir>/socket`. It owns the layout
  document, the clients, the HTTP and WebSocket protocol, the ring and
  the fan-out to views, skips and snapshots, sizing and focus, the
  clipboard answerer, the status model, the sweep and the prompt. It
  never links libghostty-vt.
- **`ko-pane`, the pane process** (`ko_pane`), one child process for
  each terminal pane, with no policy. It opens the pty and spawns the program
  (`ko_sys::pty::spawn`), feeds everything the pty produces to its
  terminal, answers the program's queries into the pty, encodes typed
  input with the terminal's modes, and writes the record stream into
  a shared ring that both processes map. Its stdin and stdout are the
  control channel (protocol.md, section 14). It exits when that
  channel closes, and its program gets `SIGHUP` with it.

A page pane (design-webview.md, "Page panes") has no terminal and
thus no `ko-pane`: the coordinator spawns its program in its own
group, reads its output and supervises its end itself
(`ko_server/src/page_program.rs`). Nothing of the rest of this
section, of 4.3, 4.4, 4.6 or 4.7 applies to it.

Why a process for each terminal pane: a libghostty-vt abort kills one pane and
not the server; parsing runs on one core for each pane with no threads
in the coordinator; a coordinator upgrade moves no terminal state; and
an idle `ko-pane` costs little memory. The price is one hop for each
record, tens of microseconds.

Every ko process is one thread on the readiness loop of
`ko_sys/src/event.rs` (code-rules.md, "The loop"): non-blocking
descriptors, the nearest deadline as the `poll` timeout and none
without one, at most 16 reads of a source per turn. The server's
listener accepts at most 16 connections per turn. Backpressure toward a
program is the ring: if the coordinator falls a whole ring behind,
`ko-pane` blocks, stops reading the pty, and the program blocks.

`ko-pane` holds its program's zombie: it never waits for the child
before the final group kill, so the pid and the group id cannot be
reused while it lives. `ko_sys::pty::spawn` forks and execs the
program itself: between `fork` and `execve` the child calls only
async-signal-safe functions on memory prepared before the fork, and
it reports a failed step and its errno through a close-on-exec pipe.
A setup failure sends an `error` frame that names the failing call
and its OS error ("openpty: ..."). The frame is flushed before the
process exits.

A pane's exit status comes from `ko-pane`, which reaps its program and
sends a `dead` frame; the coordinator reaps `ko-pane` itself on
`SIGCHLD`, and a page pane's program, whose exit removes its pane. A terminal pane whose program exited is a dead pane with its
status and signal, and its `ko-pane` stays alive to hold the screen
until the pane is removed: by the sweep, at once for the default
`close: exit` (protocol.md, section 10), or by a client.

The protocol is HTTP/1.1 over the unix socket, with WebSocket for the
long-lived streams. Each stream is its own connection, so a flood in
one pane never delays a control reply or another pane. The modes of the
host socket and its directories decide who connects; the peer uid of a
connection (`ko_sys/src/sock.rs`) only names the person (4.13). A
runtime's socket checks no uid; its requests act only as a live pane
of that runtime (design-runtimes.md).

### 4.2 Crates

build.md, "The crates", names each crate. The coordinator's modules in
`ko_server/src/`:

`server.rs` runs the listener, the signals and the output tick over
the state of `state.rs` and `state/`, which owns the connections, the
panes (`pane.rs`, `panes.rs`; a pane's `Body` is its `pane_proc.rs`
child, or the program of `page_program.rs` for a page pane), the
clients (`client.rs`), the layout document (`layout.rs`) and the
waiters; `panes.rs` also holds the removed panes until their
processes end, with the escalation; `state/pane_ops.rs` holds `POST /panes` and the pane stop.
`person.rs` decides the person of a request, and the owner
(protocol.md, section 1); `authority.rs` decides who a request acts as and what that caller
reaches, and `removal.rs` orders a removal with its cascade; both
are verified, as is the sweep's decision in `panes.rs`, which
`state/sweep.rs` applies (verification.md, "Verus"). `view.rs` and `delivery.rs`
are the verified stream path
(verification.md, "Verus"); `webview.rs` holds a pane's webview record
(its page, its serve stream and its requests in flight) and
`state/webview.rs` the proxy and the serve stream (protocol.md,
section 16), with the wire types in `ko_wire`'s `protocol/webview.rs`;
`page_view.rs` holds the choice of a page view and the records of the
asks, the pictures and the inspector sessions, and `state/inspect.rs`
their routes and the relay (protocol.md, section 19);
`state/forward.rs` the port forward's connect and splice (protocol.md,
section 18), over the verified machine of `state/forward/machine.rs`;
`state/media.rs` the image fetches, the clipboard and the search, and
`state/prompt.rs` the prompt routes (protocol.md, sections 5, 9 and
11); `saved.rs` the saved sessions (4.5) and `resume.rs` a pane's
resume record (protocol.md, section 17);
`conn.rs`, `link.rs` (the role of an upgraded connection), `ws.rs`
(the WebSocket's state, queue and pings), `spill.rs` (a view's spill
file, 4.6) and
`deflate.rs` the connection, the server's framing and the slice codec;
`router.rs` answers the routes. The status model is `telemetry.rs`,
`program_status.rs`, `pane_kind.rs`, `pane_status.rs` and `model.rs`
([design-program-status.md](design-program-status.md)); `inbox.rs`,
`clipboard.rs`, `shm.rs` and `agent.rs` own a pane's
message queue (its routes in `state/messages.rs`), the clipboard
answerer, the shared-memory leak record and the `agent.sock` link; `config.rs` the
options and the knobs, and `diagnostics.rs` the records of the log (4.13). `runtime/` holds the
runtimes' registry, links and exec helpers over the configuration of
`ko_config`, with
`state/runtime_ops.rs`, `state/exec_ops.rs` and `state/visit_ops.rs`
over them
([design-runtimes.md](design-runtimes.md)).

`ko_wire` is what the server and its clients share, so a client links
no server code: `protocol.rs` (the wire types), `ids.rs`, `vars.rs`
(the checked variable map), `http.rs` (with `http/response.rs`, the
incremental response reader that `ko_client`'s upstream also uses,
for `ko webview serve` and the C ABI), `ws.rs` (the record parser, the
upgrade and the frame reader), `protocol/binary.rs` (the header of the
binary data messages of the exec session, the serve stream and the
page inspection), `exec_wire.rs` (the exec session's frames), `api.rs`, `route.rs` and `schema.rs`
(the routes and the OpenAPI document), `ssh.rs`, `local.rs` (the state
directory and the socket path) and the build id. `api.rs` declares
every route in one `routes!` block (the macro is in `route.rs`). The
block generates `Route` (path and query, parsed from the head before
the body), `Request` (the route with its decoded body), one marker
type for each route in `routes::` and `ROUTES`, the catalog from
which `schema.rs` builds the OpenAPI document of `ko api-schema`.
`router.rs` matches `Request` exhaustively and replies through
`ok::<routes::X>` and `alt::<routes::X, STATUS>`, so a reply that the
declaration does not name does not compile. It holds no proof:
the verified modules of `ko_server` see its ids and `Dead` only as the
opaque types of their existing external type specifications.

**The JSON shapes.** serde derives every codec of the wire types. An
enum with a payload variant has `#[serde(tag = "type", rename_all =
"snake_case")]`; a primitive, list, id or enum payload is a struct
variant with one named field. The error body flattens its kind with
the tag `kind`. A unit enum uses `rename_all = "snake_case"`. An
option field has `#[serde(default, skip_serializing_if =
"Option::is_none")]`. A value with its own rules validates in its
`TryFrom`, through `#[serde(try_from = ...)]`. Every untrusted body
and WebSocket message decodes through `protocol::decode`, which
refuses a JSON array for a record at every level. Every wire type
derives `JsonSchema`; a `try_from` type writes its `JsonSchema` by
hand with the pattern or range that its `TryFrom` checks, and a range
in a `///` is also a `#[schemars(range(...))]`.

`ko_vt` is the safe binding of libghostty-vt for both processes: the
terminal, the snapshot encoder and decoder, the render state, the
search and the frame API. `ko_pane_wire` is the frame codec and the
ring. `ko_client` is the client core that `ko_tui` and Kido.app share;
it also builds for iOS.

### 4.3 The pane's terminal

Each pane has one terminal inside its `ko-pane`. The coordinator sends
the options in the `init` frame; `ko_pane/src/pane.rs` registers the
callbacks:

- The reply path: `ko-pane` writes the terminal's replies to its pty.
  A mirror has no pty, so it never answers. Not only program output
  makes replies: a resize makes the mode 2048 size report, so every
  request that feeds the terminal also queues its replies. A program
  such as nvim that uses mode 2048 in place of `SIGWINCH` otherwise
  waits for its own next output to learn its size.
- OSC 133 (`SEMANTIC_PROMPT`) and OSC 7501 (`PROGRAM_STATUS`): the
  callbacks only record; after the write, `ko-pane` sends one frame
  for each recorded report, so a report frame follows the ring record
  of its bytes. libghostty-vt answers the OSC 7501 query itself.
- Title, pwd, bell, notification, progress, clipboard write and read.
- The continuation limit, so a snapshot can carry an unfinished
  sequence.
- The scrollback limits and the kitty image storage limit of the
  `server:` key of the configuration file (4.14), read when the pane
  is created. Scrollback
  compression is always on (`ko_vt/src/compress.rs`): after 250 ms
  with an unchanged activity token, `ko-pane` runs one incremental
  step for each loop turn until the library reports completion; after
  2 s of continuous activity it runs one step every 10 ms. The mirror
  runs the same steps on a thread of its own.
- `TERM` is `xterm-ghostty` in every pane, with the terminfo that
  `make build` compiles from Ghostty's source beside the server
  (`TERMINFO_DIRS`). `XDG_DATA_DIRS` starts with the installed
  `share/ko`, which holds the Neovim plugin (design.md, "The Neovim
  plugin"). ko owns the whole pane environment.

Cell pixel size comes from the window (protocol.md, section 3).

**The mirror contract.** A mirror is exact only if it is the same
libghostty-vt revision with the same terminal limits as the server.
The server sends its limits in the `Welcome` event, and a client
applies them before it opens a view. The Ghostty fork that
`third_party/ghostty` pins is the one libghostty-vt of ko and
Kido.app; the `Ko-Vt` header refuses a different revision.

Output handling in `ko-pane`, for each wakeup of the pty: read until
the read would block, straight into the ring at its head (macOS gives
at most 1 KiB for each pty read); parse that region in place, which
runs the callbacks; publish the record; send the queued frames, and a
`head` frame only if the coordinator is idle. A busy coordinator
scans the ring on its 2 ms output tick, which runs only while output
continues.

A program that writes a few bytes for each `write` (`yes | head`,
which writes each line alone) makes every read small: without a delay,
`ko-pane` reads about 6 bytes each time, a million read attempts and
half a million polls each second, and the syscalls, not the parse, use
its whole core. So `ko-pane` paces its pty reads (`Pace` in
`ko_pane/src/run.rs`, which holds the thresholds): after a few small
reads in a row, close together, it stops watching the pty and reads
again when a 50 µs timer expires, while the reads stay small. A
large read, an empty read, a full ring, typed or control input, a
signal and the program's exit return it to immediate reads. A quiet
pane's first read, thus a keystroke's echo, is never delayed, and
input reaches the pty without waiting for the timer. 50 µs is below
the time that a flood of 3-byte writes takes to fill the macOS pty's
1 KiB (about 250 µs), so the program never blocks on a full pty
because of the delay. Each later read then gets a few hundred bytes.
macOS `poll` takes whole milliseconds, so `ko_sys::event` waits with
`select`, which takes microseconds, for a deadline below 1 ms; Linux
waits with `ppoll`. The coordinator copies nothing: for each attached view it
writes the ring region with one `write_vectored` (4.6), and it
allocates nothing on the heap for each record in steady state;
`ko-bench` counts the server thread's allocations with its global
allocator and prints `allocations/record`.

A resize, a reset and the pane's death are **markers** in the ring at
their byte offset. A mirror applies them in order. The layout alone
sizes a pane: a program's resize request (CSI 8 t, or DECCOLM, which
libghostty-vt sends as a resize request) has no effect, because ko
registers no resize callback and a mirror drops the request. DECCOLM
still clears the screen.

The foreground process of the pty, which the status model reads, comes
from `ko-pane` (`ko_pane/src/foreground.rs`): it reads `tcgetpgrp` only
on events (protocol.md, section 14), never on a periodic timer, so an
idle pane never wakes.

### 4.4 Snapshots

The sync unit is the libghostty-vt snapshot: versioned, CRC-protected
records, READY after the renderable prefix, then history pages newest
first and image payloads, then FINISH. `ko-pane` encodes it into the
ring as slice records, and the coordinator writes the slices to the
view from the ring, so a 100k-line history is streamed, not buffered.
The snapshot carries its output offset, so the mirror applies the
bytes that follow it.

Two kinds exist and there is no page addressing: **full**, every
record to FINISH, after which the mirror is full; and **screen**, the
records to READY only, after which the mirror is partial. `ko-pane`
cuts the stream at the record headers (`ko_vt/src/cut.rs`), which is
also how `images=none` drops the payload records: the decoder keeps
those images pending, and the client fetches the pixels as resources.

A client swaps its terminal at READY and keeps reading until the
last slice. The terminal client collects the slices in memory on its
loop and decodes from that buffer (`ko_tui/src/mirror.rs`); the Apple
FFI decodes on a worker thread whose reader waits on a queue that the
I/O thread fills (`ko_client/src/ffi/view.rs`). A new
snapshot abandons a decoder in progress. A partial mirror that wants
history takes a full snapshot and swaps terminals; this is the cost of
the first scroll-up over a slow link, never a cost of attach.

A snapshot carries the terminal's modes, with one exception: the
server clears synchronized output (mode 2026) in every snapshot it
encodes, because a client that restored it set would defer its
rendering until its own timeout. The kitty keyboard flags are restored
as state: the mirror holds them, and the outer terminal is configured
by the client, never by replayed bytes.

### 4.5 The layout document, panes and clients

The layout is one JSON document in the coordinator: sessions in
display order, each with windows and floats. A window is a split tree
of leaves with cell geometry, a zoom state, a name, a size and its
cell pixel size. A float is one pane of its session, not of a window:
its cell position over whichever window of the session a client
shows, its size, its `z` and its own cell pixel size. No window owns,
sizes, clamps or closes it (protocol.md, section 7). It has no active pane: the current pane is for
each client. Ids are `session_N`, `window_N`, `pane_N` and
`client_N`, never reused within one id space (below). A saved session
keeps its ids across a restart.

The server validates the document's structure and normalizes its
geometry (`ko_server/src/layout.rs`, a port of the split arithmetic
that Kido.app expects, checked by proptest against the invariants:
every live pane once, sizes that sum to the window, every leaf at
least one cell, a `PUT` of the normalized document is a fixed point).
A client changes it by a whole-document `PUT` with the revision it
read; a stale revision gets `409` with the current document, and the
client reapplies its edit (`ko_client/src/edit.rs` and `layout.rs`).
Normalization, not an exact rule, lets one engine do every split,
resize, equalize and scale computation of an edit, and a `409` retry
never recomputes every size. A client's window size is the exception:
the server applies it to the stored tree with tmux's rule (below).

A **client** is one open `/client` WebSocket: it exists from the hello
to the close, with no linger and no orphans. The client owns what it
shows: a reconnect is a new client whose hello carries its state
again. A client reports every window that it displays with the size
of its area: Kido.app its tab's window, the terminal client its one
window. Each
window is sized by the client that claims it: the one whose input
focus is on a client that displays the window, else the one that last
switched to it or began to display it. A report from another client
never claims the window, because a second app window on a smaller
monitor would otherwise steal the size on every resize of its own.
When the sizing client withdraws the window or disconnects, the
window keeps its size until another client claims it. The rule is
per window, not per client: one client can own the window of its
tab while another client owns a window that both display.
Kido.app and the terminal client follow the same rule for every window,
with splits too. A window's size never changes a float: a float has
the size and `cell_px` that a client writes into the document, and a
client that cannot show a float at its cells places it itself and
writes nothing. A client sends the size of the area where
it shows the window, never a leaf size, and the server fits the tree
into it with tmux's rule (`layout_resize_adjust`), so a size change
gives the panes the sizes that users of tmux expect: along a split, the change goes one cell at a time to
each child in order, from the first, until it is spent; a shrink
skips a child at its minimum; a split across the axis gives each child
the whole change. So a side-by-side pair shares a sidebar's change,
and a grow followed by the same shrink restores the sizes when no
minimum stopped a child. A client that does not size the window draws it at the
server's geometry, anchored top left, clipped where the window is
larger and blank where it is smaller.

A `POST /panes` window and the sweep's removals are server-made
changes of the same document.

**Saved sessions.** A session is open or closed (`Session` in
`ko_wire/src/protocol.rs`). An open session is a live one. A closed
session is only its saved file: its name and the names of its
windows, with no pane, no process and no runtime. The server saves
each open session to `<dir>/sessions/<session id>/layout.json`, and
the order of the sessions to `<dir>/sessions/order`
(`ko_server/src/saved.rs`, which alone reads and writes
`sessions/`). The directories are 0700 and the files 0600. A
session's file exists while the session exists: a session ends by a
`DELETE` or by the end of its last pane, never by the end of the
server. A `PUT` cannot end a session, because it must keep every live
pane.

The file is the session as the layout document shows it, without
the panes that are not saved, and one record for each saved pane.
Not saved: a dead pane, a pane with a `parent` and so its
descendants (its parent's program makes it again when it needs it),
and a pane born in an ad-hoc runtime, whose definition does not
outlive the server. A window or a session that holds only such panes
has no file. The projection removes the unsaved panes through the
document, so its removal rules apply: a session whose only saved
pane is a float is saved as one window with that pane, and the
session's other floats are saved with it. A terminal pane comes back as a default pane, `ko shell`
in its directory: the last OSC 7 directory that the server accepted,
else its start directory, never a read of the foreground's directory.
Its command, `close`, title and `close_confirm` are not saved. A
program that reported a resume command with OSC 7577 (protocol.md,
section 17) leaves the command and its directory in the pane's
record, and that command runs again as a job of the restored shell
at its first prompt. A page
pane comes back from its creation command, in its launch directory.
The pane's runtime is the runtime of its creation request. ko saves
no token, no environment (a creation `env` can hold a secret of its
creator) and no pane variable (4.9), and no screen, scrollback or
status.

A change marks its session dirty. The first mark arms one timer of
the loop for that session, and a later mark does not move it. The
delay is the cause's: 200 ms for a published layout change, a
window's focus, an OSC 7 report and a change of a resume record;
2 s for a change that an exit
caused (the sweep's removal of an ended pane, a pane's death, the end
of a page program, the end of a resume record's owner). At a logout
or a shutdown the programs can end
just before the server does, and a save at once would leave nothing
to restore. A save computes the file from the live state and writes
only bytes that differ from its last write, to a temporary file that
it then renames; it does not `fsync`, because a file that a power
loss cut is set aside at the next start.

**The id space.** An id names the same object only within one id
space: a random token (`IdSpace` in `ko_wire/src/ids.rs`) and the
three id counters of sessions, windows and panes. The store keeps it
in `sessions/id-space.json`, written by the same timer when a counter
moved. At a start with the file, the server takes its token and
starts each counter at the saved value, and not below the largest id
in any layout file, in case a crash lost a write. Without the file
(a new or removed `sessions/`) the token is new. With `persist:
false` the token is new at each start and nothing is written. The
`Welcome` carries the token beside the `instance`, which names the
process (protocol.md, section 2); a client keeps state that names ids
across a restart only under the same token. Known limit: a crash
within the save delay after an allocation can lose the last counter
values, so an id of an object that never reached a layout file can
repeat; a clean stop writes the counters (4.13).

At its start, before it accepts a connection, the server reads
`sessions/`. A file that does not belong to the server's uid, has a
group or other bit, does not decode or does not agree with its
directory, or names an id that another file has, becomes
`layout.bad`, and the log names it. There is no migration: a file
of an older shape does not decode and is set aside (code-rules.md, "No
backward compatibility"). Each good file gives one closed
session, in the order of `order`, then by id. No program and no
runtime starts. With `server: persist: false` the server reads and
writes nothing in `sessions/` and leaves its files as they are.

A closed session opens when a client picks it: a `hello` or a
`select` that names it (protocol.md, section 3). No route opens one,
and a `switch` passes over it. The opening is one server-made change
of the document, as a `PUT`: the saved session replaces the closed
one in its place with its own ids, and its panes start through the
path of a `PUT`'s new panes (`choose_runtimes`, the birth, the spawn
and the rollback). A pane whose runtime no longer resolves leaves the
session first. A saved host directory that is gone gives the default
directory; a runtime directory that is gone gives `ko enter`'s error
on the pane, as an explicit bad `cwd` does, and the dead pane is not
saved. Before the spawn, `layout.json` becomes `layout.restoring`;
after it, the session is saved at once and the marker goes. A spawn
failure rolls the change back as a failed `PUT` does, the marker
becomes `layout.json` again and the session stays closed, so a later
pick tries again: earlier panes of the opening can have started, and
a shell is harmless to start twice. A marker that an opening left
means that the server did not survive it, also when the new
`layout.json` was written: the whole entry is uncertain, so the
newest file becomes `layout.bad`, no `layout.json` stays and the
session goes. A session that stops the server is tried once. The opening is one revision and one layout
event, and only the client that picked the session moves to it.

The stop freezes the store first (4.13), so the hangup of the panes
changes nothing on disk and `ko kill-server` keeps every session as
its last save wrote it: it is the restart of an upgrade. A change
within the save delay before the stop is not kept, so a session made
less than 200 ms before it does not come back. A user forgets a session by deleting
it, or every session with `persist: false` and the removal of
`sessions/`.

Trust follows OSC 7577's boundary: only a program that holds the
pane's token makes a resume record (protocol.md, section 17), the
saved files are the user's own 0600 files, and only the same user
opens them. A program of the same user that holds the token is
trusted, as it can already write the user's shell startup files. A
page's location goes back only into the page of the same program,
which has no authority of its own (design-webview.md, "Sandbox
boundary"). A configured runtime's pane is born in its runtime again
at the opening, which starts the runtime as for any new pane; a
closed session starts nothing. A visit is a connection and is not
saved. Each server saves on its own host and shows its own closed
sessions, so a remote ko or a kow deployment needs nothing more.

**Who is connected.** Each connection keeps the last list of other
people that it got (protocol.md, section 3). Each change of a client's
place, a hello, a close and a new order of use start one timer
(`SETTLE` in `ko_server/src/state/people.rs`), when it does not run. At
its end the server makes the list of each connection and sends those
that differ. So a steady move from pane to pane cannot delay the event.

The server keeps running with no session when the last one goes. A
client with no open session selects the first closed session; with
no session at all it `PUT`s one session with one pane
(`EnsureSession`, `edit_from` in `ko_client/src/layout.rs`). Not built: a request
that closes an open session and keeps it, and the default directory
for a runtime pane whose saved directory is gone.

### 4.6 Views and flow control

A **view** is one client's subscription to one pane's content, one
WebSocket on its own connection, so its backpressure is the
connection's: the kernel socket buffer locally, the SSH channel window
remotely. The server writes without blocking. When a view's write
would block, it stops writing it and counts what it did not send.
When the connection drains: below the resume threshold (64 KiB,
`ko_server/src/view.rs`) it sends the backlog from the ring, markers
included; otherwise it sends a skip and a screen snapshot at the
current offset. The same rule decides a reopen with an offset. The
server never stalls a pane for a slow client beyond the ring, and it
never discards output silently: a skip is a snapshot.

The ring is one anonymous shared mapping for each pane (1 MiB;
`ko_sys/src/mapping.rs`: `memfd_create` with seals on Linux,
`shm_open` with an immediate unlink on macOS), created by the
coordinator before the spawn. Its indices are sequentially consistent
atomics (code-rules.md, "Proved modules"). The coordinator moves the
tail past data that no view can still resume from; a view whose
unsent bytes passed the threshold gets a snapshot anyway, so it never
holds the writer. No pending write ever references the ring: a partial
write copies the rest of its frame into the connection's queue.

**The view write path.** `ko_server::conn` writes a view record
with `write_vectored` over `IoSlice`s, only while the connection's
queue is empty. A `bytes` record borrows the ring; a snapshot slice
is deflated into the scratch buffer of the coordinator's one
`Deflate` (`ko_server::deflate`) and written from it. A partial write
copies the rest into the queue. Every other byte of a WebSocket goes
through tungstenite into the same queue. No other code writes a
connection's descriptor.

A view's queue has a cap, and output past it goes to an unlinked spill
file (`ko_server/src/spill.rs`, over `ko_sys::file::unlinked`) that
the connection drains after the
queue, so a snapshot larger than the cap reaches a slow reader whole
and the memory of each view stays at the cap; a spill over its limit
closes the view with close code 1013 (protocol.md, section 4); every
other link closes at the cap. The cap
and the spill limit are `KO_VIEW_QUEUE_BYTES` and
`KO_VIEW_SPILL_BYTES`, read by `ko_server/src/config.rs`.

Measurements that fix the design: on macOS a non-blocking writer on a
unix stream socket accepts exactly its own `SO_SNDBUF` before it blocks,
whatever the reader's buffer, so the server sets `SO_SNDBUF` and the
client `SO_RCVBUF` to 1 MiB on view connections. With 8 KiB, reader
stalls of 20 ms skipped; with 1 MiB, stalls of 50 ms every 100 ms did
not. The 2 ms coalescing cut the coordinator's work by about four
times and kept the hop's p99 near 100 us, and a single 2 ms record
reaches 64 KiB only above 32 MB/s for one pane, so the threshold counts
only the backlog after a blocked write, never every record.

Snapshot slices are deflated (`miniz_oxide`, level 1) and live bytes
are raw (protocol.md, section 4). The reason is in "Remote" below.

### 4.7 Input

A client sends typed events (protocol.md, section 8). The coordinator
validates them and forwards them as frames to the pane process, which
encodes them with its terminal's modes: a key through libghostty-vt's
key encoder, a paste with bracketed paste if the program asked for it,
a mouse event with the pane's tracking mode. `text` carries bytes that
a sender without key events already encoded, such as the CLI's prompt
delivery. Focus is not input: the server derives it from the clients
and sends focus in and out to the pane itself.

The pty write path never drops input: `ko-pane` writes at once, queues
when the write would block and drains on writable. A paste with an id
is answered only after the pty accepted every byte.

### 4.8 Queries, clipboard and consent

The server's terminal answers every query from the program. The
clipboard is the exception, because the answer lives in a client:
protocol.md, section 9, gives the one-answerer rule and its deadline.
Consent, grants and "always allow" stay in the client. The server
never decides.

### 4.9 Pane variables

Every pane carries arbitrary client-set JSON variables
(protocol.md, section 7). They live with their pane and never persist
to disk: a saved session (4.5) does not hold them, and a restored
program writes its variables again at its start. The server stores and announces variables and reads only
these names:

| variable | writer | trust rule |
|---|---|---|
| `koa.session`, `koa.name`, `koa.activity` | koa through `ko api` | believed only while the pane's root OSC 7501 app is `koa` |
| `ssh.dest`, `ssh.args` | `ko ssh` before it execs ssh | believed only while the pane's foreground process is `ssh` |

Session and window variables live inside the layout document.

### 4.10 Status and the model

The model (`ko_server/src/model.rs`) runs when an event marks a pane
dirty, at most once per 16 ms, and never otherwise: a dirty mark arms
one timer, and an idle server with idle panes arms none. It writes
the pane's `status` and sends a `status` event for that pane only.
Times are the server's monotonic clock in nanoseconds. The server
builds no tree: a client builds its own from the layout document and
the pane rows' `parent` (`ko_client/src/model.rs`).

The sweep (protocol.md, section 10) runs over the pane rows on each
event that can end a pane. design.md, "Window lifecycle", gives its
rules.

**The loop rule.** Coordinator state changes only on the loop thread.
A long poll or a deadline is a connection in `Phase::Handling` with a
stored waiter in the state plus a loop timer, never a thread. The loop reads a waiting connection for its
hangup, and a waiter whose connection closes is forgotten (a pane
stop then removes its pane at once). A thread is permitted only for blocking work
that touches no coordinator state. An endpoint that does not fit this
rule needs a recorded decision before it is built.

### 4.11 The terminal client

`ko` with no arguments is the terminal client (`ko_tui`). It shows the
client's current window as the layout document draws it, and lists
every pane in a sidebar grouped by session, each pane a top-level row
(design.md, "The sidebar tree"). It is a client like any other: it
opens one view for each visible pane, mirrors each in libghostty-vt
and closes the view when the pane leaves the screen.

Its loop watches stdin, the `/client` link, the view of each visible
pane and the signal pipe. Its plain requests (create, delete, list,
layout edits, the pager's `/screen`) block with the deadlines of `ko
api`; a view's open and upgrade never block, so the `/client` link
answers its pings. While the pager runs, the loop keeps every link
and stops reading stdin and painting until `SIGCHLD` reports the
pager's exit, so pings get their answers. A turn handles `SIGWINCH`
after it dispatches the stdin events that it read, so input that the
terminal sent before a resize maps to the old layout. It handles the
other signals at once. The compressor thread of each mirror shares it
under a `Mutex` and a `Condvar`. It does CPU work only and never
wakes the loop. `ko_vt::Terminal` is `Send` only for these threads,
and the `Mutex` serializes every call. vte tokenizes the outer
terminal's input, and `ko_tui::input` translates its events.

`ko_tui/src/geometry.rs` walks the window into one rectangle for each
leaf, with one divider cell between the children of a split, as the
document reserves it, and a junction glyph where dividers meet. The
active pane's dividers are green. A zoomed window has one tiled
rectangle, the zoomed pane, and of the tiled panes only that pane has
a view: closing the hidden panes' views keeps the server's write work
proportional to the screen, and a snapshot reload on unzoom costs
milliseconds. The session's floats are drawn over whichever window
the client shows, zoomed or not, after the tree in `z` order, with
their border outside the content. A float's box is its content plus
the border. A box that does not fit the window's `cols` and `rows` moves into
them by the least distance; on an axis where it is larger, it starts
at 0 and its content is cut at the right or bottom so that the box
fills the area. The renderer clips the pane's frame to the cut
rectangle. This placement is the client's display only: it sends no
edit, so a small terminal never changes a float that another client
shows. The module is pure, in `ko_tui` and not
in `ko_client`, because it has one user: Kido.app computes its
rectangles in Swift (`PaneGeometry`) and keeps them. A dead pane's
line is the last row of its rectangle. Keys go to the active pane, the client's current pane;
the outer terminal's cursor and modes follow it, except that mouse
tracking is always at least button motion (1002), so that a divider
drag reports its motion; the pane still gets only the events that its
own tracking asks for. A press in another
pane selects that pane; a pane that tracks the mouse gets the press,
drags and release in its own coordinates, and the wheel scrolls the
mirror under the pointer or goes to that pane when it tracks the
mouse. A zoomed window's zoomed pane is the active one, as in
Kido.app: when another client zooms a pane that is not current, the
client selects it, and a jump to a pane that a zoom hides first ends
the zoom with a layout edit.

Each mirror keeps its own compressor thread, so N visible panes are N
views and N threads, each idle without output. A frame is fetched only
when its mirror's generation changed, so a quiet pane costs nothing in
a paint, and the differ writes only the changed cells.

The client's loop never waits for a view: a view's open and its
WebSocket upgrade advance through the loop's events (the upgrade
state machine of `ko_client/src/wire/upgrade.rs`, which Kido.app's
engine also uses), so a slow upgrade does not stop the `/client` link
from answering the server's pings. While a pane's view is not open,
its input goes through the HTTP input route. A view that closes for
any reason but `gone`, fails, or is silent past the watchdog or a
probe (section 5, "Liveness probe") opens
again at its resume offset, alone. An upgrade refused because the
pane is missing (404) or its pane process ended (410) ends the view
as `gone` does; any other failed
upgrade, or one that does not complete within the read timeout, is
an outage of the client. An
outage of the `/client` link, a local one included, starts the
reconnect attempts of section 5 and keeps the selection; the client
never starts a server in them. The close of a stopping server
(docs/protocol.md, section 1) detaches the client at once.

One writer draws the screen: a direct cell differ (`ko_tui/src/differ.rs`)
writes the composed cells of the pane region, the sidebar and the
status line, the last row of the screen. The pane area that the
client sends as its size is the screen without the sidebar and
without that row. Input that changes the screen draws the next
frame at once; continuous output is drawn at most once per 8 ms, in
one write bracketed by synchronized output. The client emits indexed
SGR for indexed cells, so the outer terminal's palette applies. The
wheel scrolls the mirror; after a skip the first scroll-up resyncs with
history.

Its keys follow tmux's default table under the prefix `C-a`, which is
not configurable; README.md lists them. One pure state machine
(`ko_tui/src/keys.rs`) owns every key mode (the pending prefix, the
help overlay, the status-line prompts and the sidebar chooser) and
turns each key into a key for the pane, an action or nothing. `C-a C-a`
sends `C-a` to the pane, so a nested ko_tui or a tmux with `C-a`
takes `C-a C-a` as its prefix. The prefix has no timeout, as in tmux,
and an unbound key after it is discarded. `Ctrl+D` on a dead pane
removes it without the prefix, because a dead pane takes no input.
Every other key goes to the pane. `C-a` arrives as byte `0x01` from
any terminal and as `CSI 97;5u` under the kitty keyboard protocol;
both decode to the same key, so the client works the same in every
terminal. It pushes kitty keyboard flag 1 on the outer terminal for
the panes and requires nothing of it.

Copy mode (`ko_tui/src/copy.rs`) uses vi keys, as Kido.app's copy
mode does: one vocabulary serves both clients, the emacs table needs
`C-Space` and `M-w`, which many terminals do not deliver, and choosing
by `EDITOR` would be configuration by environment. Three keys differ
from tmux's vi table, for vim's and Kido.app's vocabulary: `v` begins
a selection (tmux's `v` toggles a rectangle), `C-v` toggles the
rectangle, and `y` copies beside tmux's `Enter`. Its coordinates are
history rows, counted from the top of the mirror's history, the row
space of `ko_vt::Terminal::total_rows`. On entry the mirror freezes: it
still reads its link, so the server's backpressure does not build, but
it drops the records; on exit a mirror that dropped records asks for a
resync and discards records until the new snapshot begins. So the
history does not move under the cursor, and the position indicator is
exact. The client refuses to enter while the mirror restores a
snapshot or holds synchronized output, because its rows are not yet
the pane's. A line selection takes whole logical lines, across soft
wraps. Only one pane is in copy mode, and the mirror is the one record
of it; selecting another pane, a reconnect or a change of the pane's
size leaves it. In copy mode no mouse event reaches the pane. A copy
goes to the outer terminal as OSC 52 and into the client's one paste
buffer, which lives in the client process, not in the server.

Copy-mode search (`/`, `?`, `n`, `N`) runs on the frozen mirror with
`ko_vt::Terminal::search`, not on the server's `/panes/{id}/search`:
the mirror holds the whole history and its rows do not move, while the
server's rows move with output (protocol.md section 11). The prompt and
the running search are state of `copy::Mode`, the one record of them;
the mirror starts or ends a search of its terminal to agree with it.
`ko_vt::Terminal` owns each ghostty search, because a search reads
the terminal; a caller holds only its `SearchId`, and several searches
of one terminal can run at once (the server's `/panes/{id}/search`). A
paste into an open prompt adds its text without control characters; a
paste into copy mode without a prompt is dropped. A full search of 100k
lines with a match on each takes about 55 ms (52 ms resident, 57 ms
with compressed pages), too long for one turn of the loop, so the
client steps it for at most 2 ms in each turn and polls without a wait
while a search runs; keys between the steps act at once. `Escape`
drops a running search and stays in copy mode; `q` leaves; `/` or `?`
replace the search. One ghostty search tick can take about 6 ms, and
the turn that completes a search also converts every match to a history
row (about 15 ms for 100k matches), in one call, because ghostty's
matches are valid only until the next change of the terminal. `n` and
`N` use the last completed search, never a running one. The compressor
thread does not step while a search is live, because a compression step
changes the terminal under the search; it is the loop that steps the
search, so the compressor still never wakes the loop. Ghostty's search
folds ASCII case only. It reports the end of a match on a wide
character at the character's first cell, and the highlight covers both
cells. In the alternate screen, copy mode and its search see only that
screen. The matches are sorted, and the renderer finds the match of
each visible cell by binary search.

The status line has tmux's default shape and colours: the session and
its windows by position on the left, `*` on the shown window and `-`
on the last one, and on the right the pending prefix, a prompt (a
rename or a kill confirmation), the reconnect notice or a mode. While
another person is connected, their short names stand dim at the right
end, left of that field (`ko_tui/src/people.rs`); they are the first
part that goes when the line is too narrow. A
pane whose row has a webview page (protocol.md, section 16) shows `[webview]`
while it is active and no other word has the place; the client still
draws the pane's terminal. A page pane has no terminal to draw, no
mirror and no view: its area shows the row title and "This pane
shows a page. Open it in Kido.app.". The client drops input for
such a pane (`input_send` in `ko_tui/src/client.rs`); its own prefix
commands still act. Windows are
numbered from 0, tmux's `base-index`, so the label and the key `C-a 0`
to `9` agree; the sidebar numbers panes from 1. The status line is
always on and has no key to hide it: it carries the prefix indicator
and the modes, which have no other place when the sidebar is hidden.
tmux shows nothing while its prefix is pending; ko shows `C-a`,
because it costs one word and makes a stuck prefix visible. The window
commands go to the server as `ClientRequest::Switch` (next and
previous window or session) or `Select` (a position, the last window
or session); renames are layout edits, and kills are `DELETE` of the
window or pane.

The pane commands (split, zoom, swap, equalize and the resize keys)
are layout edits through `ko_client::layout::edit`, the call of
`ko layout edit`, which applies each edit to the newest document and
retries on a `409`; the layout event that follows redraws the window.
A refused edit (a float cannot be split, the pane is gone) does not
end the client. After a split the client selects the new pane, as
Kido.app does; a split of a zoomed pane ends the zoom, so the new
pane is visible. Selection commands only send `Select`: `o` takes the
next pane of the window's tiled panes in document order, then the
session's floats in `z` order, and `{` and `}` swap along the same
order; `;` the pane the client showed before in that window, a tiled
pane of it or a float of its session; a direction the neighbour across
the divider on that side whose span holds the active pane's cursor
row or column, else the one with the largest overlap, with no wrap.
Floats are never neighbours, and a float has none. A direction to a
pane that a zoom hides ends the zoom first; a float is never hidden,
so its selection keeps the zoom. Selection and resize keys
repeat as tmux's `bind -r` does: for 500 ms after one, another
repeatable key acts without the prefix. `C-a l` selects the right
neighbour, the user's choice over tmux's last window, which is
`C-a Tab`. Under the legacy encoding `C-h` and `C-j` arrive as Backspace and
Enter, so directly after the prefix those two keys also select; in
the repeat window they go to the program. Outer mouse reporting stays on while a pane is shown,
so selecting text in the outer terminal needs its override modifier.

`C-a *` is a toggle, not tmux's new floating pane, because it reuses
`Edit::Float` and `Edit::Unfloat` and needs no float geometry keys: a
new float is `C-a %` then `C-a *`. The client core
(`ko_client/src/edit.rs`) places a float with no geometry: half of its
window, rounded up, centred in it, with the window's `cell_px`; the
server has no room from which to place one. A float docks on the
right of the shown window's `focus`, its last active tiled pane. `C-a !` is `Edit::BreakPane`, an
edit of `ko_client`, so Kido.app and `ko layout edit` share it: a
tiled pane leaves its window and becomes the tree of a new window
after it, which takes the name of the window it leaves, and a float
becomes a new window at the end of its session. A pane alone in its
window is refused, because the result would be the same window.
`break_pane` names the expected session and source (a float or a
specific window with its zoom state). The core checks them before it
changes the layout, also on each `409` retry. A change of session,
layer, tiled window or tiled zoom cancels the move. A float has no
window, so a change of window zoom cannot prevent its move. After a
break the client selects the pane, so it shows the new window.

Resize mode (`C-a R`) is a state of the key machine: each key is one
layout edit of the active pane, sent at once, so two fast keys are two
steps, as in Kido.app. A resize of a zoomed pane ends the zoom, which
`Edit::ResizeBy` does. The status line shows `[resize]` and the active
pane's dividers turn yellow instead of green. `C-a` leaves the mode
for the prefix, so `C-a d` works in it; the mode also ends when the
active pane leaves the shown window, or the view closes.

A press on a divider starts a drag. The motions of one read of stdin
become one step, the last position, which goes as one
`Edit::ResizePair` with Kido.app's arguments
(`app/Packages/PaneGeometry/Sources/PaneGeometry/Layout.swift`): the first leaves of the two children
beside the divider, and the position less the first child's origin as
the first size. Where dividers meet, the outer split's divider wins.
A layout change during the drag finds the pair's divider again in the
new geometry, or ends the drag when the pair has none. The drag never
reaches a pane and selects none. It ends at the release, and also at
a focus loss, a motion without its button or a new press, because a
terminal can lose the release outside its window; that new press then
acts as usual. A zoomed window has no dividers, and a float's border
is not one.

The sidebar's separator, the column just left of the pane area, is a
drag target too, under the same rules for its end. Its drag changes
the sidebar's width: the pointer's column becomes the width, so the
separator stays under the pointer, and the pane area that the client
sends as its size follows at once, with no layout edit. A pane
divider is inside the pane area, so a press never has both targets.
The width is at least 10 columns and at most half the terminal's
columns, rounded down; on a terminal of fewer than 20 columns the
half wins. An outer resize clamps it again. The width lives in the
client process for its life, as the paste buffer does: it is not
saved, it is no configuration (the non-goal below), only the pane
area that follows from it goes to the server, and Kido.app has its
own list.

The sidebar is also a place for focus, a mode of the key machine
beside resize mode, which it excludes. Copy mode stays the mirror's
state, and entering the sidebar or resize mode leaves it, so the
three never overlap. A left move (`C-a h`, `C-a C-h`,
`C-a Left`, or one of them in the repeat window) from a pane on the
window's left edge moves focus into the shown sidebar, and does
nothing when the sidebar is hidden, as a move with no neighbour does.
A tiled pane is on the edge when its rectangle in the unzoomed tree
starts at the pane area's first column, so a zoomed pane with a left
neighbour still ends the zoom and selects it; a float is never on
the edge, because a float has no neighbours. Focus in the
sidebar is a cursor on a pane, kept as the pane's id, never a row:
it starts on the active pane, `j` `k` and the vertical arrows move it
over pane rows only, with wrap, as the chooser does, and when a
layout change removes its pane it takes the row at the same position
in the new list, else the last one. `Enter` shows the pane as a click
on its row does, in any window or session and through a zoom, and
returns focus to it. `Escape` and a right move (`C-a l`, `C-a C-l`,
`C-a Right`, or one in the repeat window) return focus to the pane
unchanged. Every other key is swallowed, so nothing reaches a program
while the program cannot be seen to have focus, and a paste is
dropped. The prefix keeps its table, so `C-a d` detaches from the
sidebar, except that `C-a C-a` sends nothing, because no program has
focus. `C-a C-s` never moves focus, except that hiding the sidebar
returns focus to the pane. The cursor's row is drawn in reverse
video, and the status line shows `[sidebar]`. A press in a pane
returns focus to that pane; a click on a sidebar row acts as before.

`C-a R` with focus in the sidebar enters resize mode for the
sidebar's width, the keyboard twin of the separator drag, so the
width needs no mouse. `h` and `Left` narrow it by 1, `l` and `Right`
widen it by 1, `H` `L` and the Shift arrows by 5, under the drag's
clamp, and the width stays the client's as the drag's does. Other
keys and a paste do nothing. `Enter`, `Escape` and `q` leave, and
`C-a` leaves for the prefix, as in pane resize mode, but focus
returns to the sidebar with its cursor, not to the pane. The
separator turns yellow, as a pane's dividers do, the pane's dividers
stay green, and the status line shows `[resize]`. A press in a pane
and hiding the sidebar end the mode and return focus to the pane, and
a reconnect resets it, as they do for sidebar focus.

The client restores the outer terminal's modes exactly on every exit
path, and never sends RIS or clears the screen. It queries the outer
terminal at start, so replies arrive on stdin among keystrokes; the
input decoder (vte, then `ko_tui/src/input.rs`) routes them.

The status column shows one mark for each pane row
(`ko_tui/src/renderer.rs`): a running agent or command, a waiting agent, an unseen success, an
unseen failure. The seen rule is in `ko_client/src/status.rs`, shared
with Kido.app: a visit acknowledges an outcome or exit, and a later
one with a new serial shows again.

`C-a e` opens the pager over the pane's scrollback. Copy mode also
covers the history; the pager costs one row of the table and stays.

**Not built.** The terminal client reads no configuration: the user
asked for zero configuration, and the non-goal of a multiplexer's
configuration files and key tables holds. A `tui:` key of
`config.yaml` (the prefix key, the status line on or off, the
sidebar's width and default visibility, the copy-mode key table) is
not planned. These tmux bindings have no ko equivalent and are not
built:

- The command prompt (`:`), a command language, hooks and key tables:
  the non-goal above.
- Preset layouts (`M-1` to `M-7`, `Space`) and rotate (`C-o`, `M-o`):
  the layout document has no preset shapes.
- Pane marks (`m`, `M`), pane titles (`T`), the clock (`t`) and the
  information popups (`i`, `~`, `q`): no need.
- Window index prompts (`'`, `.`) and the fuzzy chooser (tmux's
  `Tab`): the sidebar chooser is the one list, and ko's `C-a Tab` is
  the last window.
- Buffer lists (`#`, `-`, `=`) and server-side paste buffers: the
  copy buffer is one buffer in the client process.
- Activity markers (`M-n`, `M-p`): the status marks of the sidebar
  cover them.
- Detach another client (`D`): no route moves another client (decided
  2026-11-03).
- Suspend (`C-z`): a signal to the own pid, which `ko_sys::pid`
  refuses.
- Emacs copy-mode keys: the reason in the copy-mode paragraph above.
- Float creation by drag and float move keys (`g`): a float is
  created, focused, read and removed; its geometry changes through
  Kido.app or `ko layout edit`.

### 4.12 Images

Placements, image metadata and animation state travel in the view
stream or the snapshot. Pixels are resources, one for each frame,
fetched by image id, frame number and generation (protocol.md,
section 5). The generation is a serial that the bytes alone decide,
so the pane and every mirror compute the same value for the same
frame state. On a local server the client maps a shared-memory
object by name; remotely it gets the pixels as a body, streamed from
the coordinator's own mapping with write(2) from the mapped pages
(`Named::write_to` in `ko_sys/src/mapping/named.rs`). No Rust
reference to the shared bytes exists, because another process that
opens the name can write them during the send. `ko-pane` owns the objects; the
coordinator keeps the leak record (`ko_server/src/shm.rs`) because it
is the one process that outlives a pane, and macOS cannot enumerate
POSIX shared memory. Animation has no fallback: the Ghostty fork
reads frame `n` and attaches fetched pixels to a pending frame outside
the snapshot decoder (`ko_vt/src/frames.rs`).

The pane's terminal decodes PNG (`f=100`) to RGBA frames with wuffs.
Upstream's lib-vt artifact leaves the decoder out; the fork keeps it
when kitty graphics is on (`third_party/ghostty/src/terminal/sys.zig`),
because a PNG that the pane refuses lives only in a shown mirror's
live bytes, so a restore or a later view has nothing to show.

### 4.13 Lifecycle and the command line

`ko server --server DIR` runs in the foreground and listens on
`DIR/socket`. `DIR` is `$KO_STATE_DIR`, else `$XDG_STATE_HOME/ko`,
else `~/.local/state/ko` (`ko_wire/src/local.rs`), created with
mode 0700. The server and a `ko` command of the user refuse a
directory with group read, group write or any other bit, a directory
of another owner, a path with a comma, and a socket path over 103
bytes, the macOS limit, on every platform. Group search is allowed, so 0710
passes: a member of the group can open a name that it knows, but
cannot list the directory. The rule is one for every ko, with no
link to `--allow-uid`, so a `ko` command needs no knowledge of the
flag. A `ko` command in a pane does not check the owner or the mode of
its own server's directory, because a container runtime mounts the
socket in a root-owned 0755 directory (`ko_wire/src/local.rs`).

The server refuses no peer uid on `DIR/socket`: the modes decide who
connects (docs/protocol.md, section 1). `ko server --allow-uid UID` says
whose headers can name a person (below) and lets the group open the
socket. The flag does not repeat, and a server that the launcher starts
never has it. On a runtime's socket every uid is the same: it gets nothing
without a live pane's token.
With the flag, the server sets the socket's mode to 0660 after the
bind, because a connect on Linux needs write
permission; without it the socket keeps the umask's mode. ko never
changes an owner or a group: the deployment makes the directory 2710
with a group whose one member is the proxy's uid, so the set-group-id
bit gives the socket that group. A member of that group can open
every name in `DIR` that it knows, as far as the file's own mode
permits (the log is 0600), and a runtime's socket refuses it without
a pane token.

**Another account of the machine.** An owner can let another account
connect, locally or over SSH. That account can then do all that the owner
can do. Both accounts are in one group, here `kousers`:

```sh
# The owner. Each directory above must also let the group search it (g+x).
chgrp kousers ~/.local/state/ko ~/.local/state/ko/socket
chmod 2710 ~/.local/state/ko
chmod g+w ~/.local/state/ko/socket    # again after each start of the server

# The other account. It stops its own server first: ko kill-server
mkdir -p -m 700 ~/.local/state/ko
ln -s /home/OWNER/.local/state/ko/socket ~/.local/state/ko/socket
```

Then `ko`, and `ko HOST` and Kido.app with the SSH login of the other
account, reach the owner's server. `ko kill-server` removes the socket
and a start makes a new one. The link stays and works again, and the
directory keeps its group and mode, but the new socket has the umask's
mode (0755), so the other account gets "Permission denied" until the owner
repeats the `chmod g+w`. While no server answers at the link, `ko` starts
no server and does not replace the link; it says that the owner must start
the server (`ko_client/src/launch.rs`).

Known limits: when the server has no session, a local `ko` of the other
account asks for one in its own directory, and the server refuses that if
it cannot enter the directory; the owner then makes the first session.
Kido.app on the same Mac gets terminal images through shared memory that
only the owner's account can open. With `--allow-uid`, each member of the
socket's group has the owner's authority, so the group must hold no one
else.

The peer uid also gives each admitted connection its `Origin`, and only
`Origin::Proxy` can name the person of a request (protocol.md, section
1). ko knows two headers. No standard names them; Authelia sends
`Remote-User` and `Remote-Name`, and another proxy can copy its own
header to them. The person is never an input of `authority.rs`. The
server looks up the owner's account once, at its start. The first
connection of another uid waits while a short thread looks up its
account (`ko_server/src/accounts.rs`), so a slow directory service never
holds up the loop; the name then stays until the server ends. The Linux build is static:
its `getpwuid_r` is musl's, which reads `/etc/passwd` and asks nscd if
one runs. An account that neither knows gets the name `uid-N`.

`ko` connects. With no socket, or a refused connection (the one case
in which the socket file is stale; a connect timeout means a busy
server), it takes `DIR/launch.lock`, starts `ko server` detached with
its stdio to `DIR/log`, waits for the socket with a deadline of 5 s,
then connects (`ko_client/src/launch.rs`). It holds the lock until the
socket answers, so two `ko` started at once start one server: the
second takes the lock after the first server listens and attaches to
it. The server's own bind takes `DIR/bind.lock`, not `launch.lock`, so
the server that the launcher started does not wait for its launcher.
Only the bind removes a stale socket, under `bind.lock`, so a launcher
never removes the socket of a server that an explicit `ko server`
bound meanwhile. A failed start reports the text that the server
wrote to `DIR/log`.

On macOS the launcher starts the server as a launchd job of the
user's GUI domain, `gui/<uid>`, not as its own child
(`ko_sys/src/spawn/launchd.rs`). A child of an app is in that app's
coalition, and a force quit from the Dock kills every process of the
coalition, and also of coalitions that LaunchServices relates to it:
the server and all its panes died with an app that only started
them. A launchd job has its own coalition, so the server outlives a
quit, a crash or a force quit of every app. Under `launch.lock` the
launcher writes `DIR/server.plist` (mode 0600: it holds the
environment) with the server's arguments, environment, working
directory and log (launchd adds the variables of its domain, such
as `SSH_AUTH_SOCK`, to that environment), boots out the job of that label, waits within the start's deadline
until `launchctl print` no longer finds the label, and bootstraps
the plist: `bootout` returns before launchd has removed the job, and
a bootstrap of the label in that time fails with error 5. The label comes from the device and inode of `DIR`. The
job has no `KeepAlive`: a server that exits is not restarted, and its
job stays loaded and not running until the next start boots it out,
because launchd refuses a second bootstrap of a loaded label. `ko
kill-server` stops the server, then, under `launch.lock`, unloads its
job unless a server answers again: a launcher (such as the app) that
started a replacement meanwhile keeps its new job. The server is no child of the
launcher, so the launcher learns of a failed start from `launchctl
print` (state not running or spawn scheduled after a run), which it
asks only after a failed connect. Without a GUI domain (an ssh login
with no user at the console) and on Linux, the launcher spawns the
server as a detached child in a new session and reaps it.

The pane programs then descend from launchd, not from the app. For
macOS privacy (TCC), their responsible process is the bundled `ko`,
not Kido.app: a grant that the user gave Kido.app (Documents,
Desktop, and so on) does not cover a pane's shell, and a prompt names
`ko`. This is the price of a server that outlives the app.

`DIR/log` is also the server's diagnostic log, whether the launcher or
the user started `ko server`: once its configuration is read, the
server opens `DIR/log` and puts it on its stderr. The coordinator
records the lifecycle of its connections (`ko_server/src/diagnostics.rs`):
a client's hello and close, a view's open and close with its pane,
its client and its cause, each selection of a client, and each
OSC 7501 record that a pane's status set refused for capacity. A failure
of the saved sessions (4.5), such as a file set aside as
`layout.bad` or a failed opening, is one line `ko server: saved
<operation> <path>: <reason>`. `ko server`
formats each record as one line, with a UTC timestamp in milliseconds,
and writes it between the coordinator's turns
(`ko/src/server_log.rs`). A line that would take the file over its cap
(8 MiB, `KO_LOG_BYTES`) first renames `log` to `log.1`, which replaces
the older one, opens a new `log` and puts it on the server's stderr,
so every later stderr line of the server, a panic too, goes to the new
file. The rotation runs only on the coordinator's thread, between turns.
The `ko-pane` processes keep the stderr that they inherited until they
end, so their rare lines go to `log.1`, or to an unlinked file after a
second rotation. With `KO_DEBUG_INPUT=1`, each input to a pane also gets
a line with its pane, its source (a view or `POST /panes/{id}/input`)
and its byte count. No line holds input bytes or pane text. Rationale:
an outage that the user saw a while ago is otherwise invisible
(2026-11-06).

The server runs until `ko kill-server`, which sends
no HTTP request: it reads the server's pid and uid from the socket's
peer credentials, refuses another user's server, sends `SIGTERM` and
waits up to 5 s for that pid to end. `SIGTERM`, `SIGINT` and `SIGHUP` stop the server: it first
freezes its saved sessions (4.5), which cancels each pending save
without a flush, because a pending save can hold an exit that the
stop itself caused; only the id counters are written first when they
moved, because they only grow and no id is handed out after the
freeze; then it removes
its socket, closes its listener, hangs up every pane, waits 500 ms,
kills the survivors and exits. Its sessions come back closed at the
next start. Because the socket goes first, a server
that starts during the 500 ms keeps its own socket.

The launcher does not compare versions: a server that another ko build
started on the directory is used as it is. When that server refuses the
`/client` upgrade, the terminal client reads `GET /version` and, for
another protocol or terminal revision, fails with both versions and
builds, the command `ko kill-server` that ends every pane and keeps
the sessions closed,
and the advice to start again (`ko_tui/src/client.rs`); for `ko HOST`
the command runs on the host. A server that refuses the hello
(docs/protocol.md, section 3), at the first join or at a reconnect, makes
the terminal client fail at once with the server's own text.

`ko api` sends one HTTP request, as `gh api` does, and never starts a
server. With `--stream`, it upgrades a WebSocket route, prints each
text message as one line and sends each line of its stdin as one text
message, for a script or a harness that answers on its message
stream or runs an exec session. On the exec route it converts the
binary data messages to JSON lines with base64 data and back
(protocol.md, section 15), so a harness reads one line format; any
other binary message fails the stream. A stream whose link stays silent past
the client's watchdog (protocol.md, section 1) fails with exit 1, as
any other lost link does. `ko panes`, `ko layout` and `ko layout put` or `edit` are
readers and writers of the document from the shell. The signal rules
of code-rules.md ("Signals") apply to every kill.

**Completion.** `ko` completes its own command line in zsh and bash
through clap_complete's environment callback (`ko/src/complete.rs`): a
shell runs `COMPLETE=<shell> ko -- WORDS...`, and the first step of
`main` answers and exits 0, also on an error. Commands and flags come
from the clap table. The arguments that name live objects (a runtime
name, a pane id, a path of `ko api`, whose path parameters expand from
the route catalog) ask the server for their values. The rules:
completion never starts a server, reads no file of the state directory
(it only connects to the socket), writes nothing to stderr, and returns
no candidates on any failure. It targets the server as the completed
command would: `--server DIR` among the words, else the pane's own
server and identity inside a pane, else the default directory; with
`--host` it asks nothing. All its requests share one short deadline,
so a busy or stalled server costs the prompt little. On a runtime
connection the runtime list is refused, so runtime names do not
complete there. Rationale: a completion runs on every Tab, so it must
be cheap and silent, and a key press must not start a server.

`ko server --help` lists the server's options; `ko_server/src/config.rs`
reads its environment knobs (design.md, "Knobs"), and `ko_server/src/panes.rs` sets the
variables of every pane, `SSH_AUTH_SOCK=<dir>/agent.sock` among them,
which a pane's `env` can replace. `--bin-dir` is the shim directory put
first on every pane's PATH (design.md, "The bin directory"); the
`server: shell` of the configuration file reaches every new pane as
`KO_SHELL`. `--config FILE` names the configuration file (4.14). A runtime's listener is
in `DIR/runtimes/<tag>/` (design-runtimes.md, "The model"); a socket path there that is too long fails
that runtime's start, not the server.
At start the server links `agent.sock` to its own inherited agent only
when the path is absent or a link to no socket file
(`ko_server/src/agent.rs`), so Kido.app's publication wins.

### 4.14 The configuration file

ko has one configuration file, for what cannot be derived: the file
of `ko server --config FILE`, else `$XDG_CONFIG_HOME/ko/config.yaml`,
else `~/.config/ko/config.yaml`. It has one top-level key
for each owner: `server:` and `runtimes:` are the server's, `app:` is
Kido.app's. Each host reads its own copy: a server reads the file of
the host that it runs on, and Kido.app reads `app:` from the Mac's
file, also for a remote window, and never sends it to a server. An
editor checks the file with `share/ko/config-schema.json` through an
optional first line:

```yaml
# yaml-language-server: $schema=https://raw.githubusercontent.com/andreypopp/kido/main/share/ko/config-schema.json
server:
  scrollback: {bytes: 100000000, lines: unlimited}
  shell: /bin/zsh
app:
  font: {size: 15, features: [ss13, -ss17]}
  theme: {light: kido-light, dark: kido-dark}
```

The crate `ko_config` owns the file: the types (`config.rs`,
`server.rs`, `app.rs`, `keys.rs`, `runtime.rs`), their newtypes
(`values.rs`), the path rule, the decode, the theme writer
(`theme.rs`) and the JSON schema, which `ko api-schema --config`
prints and `make schemas` regenerates. It depends on no ko crate. The
types and their `///` docs (the schema's descriptions) are the
reference for every key, its default and its range. This section gives
only the rules around them.

**The decode.** serde's derive decodes every type, with
`deny_unknown_fields` on every record, and schemars' derive gives its
schema. A rule that serde cannot state, such as an absolute path, a
name, a range, a connection-only `ssh_args` or an option of
a container engine's `run` that ko owns, is the `TryFrom` of a newtype. Only the
format is written by hand (`ko_config/src/yaml.rs`): saphyr-parser's
events become a tree with positions, and one serde `Deserializer`
reads it. It resolves scalars by the type that asks:

- A string field takes any scalar as its text, so `yes`, `no`, `on`,
  `NO`, `0755`, `1:20` and the `2222` of `ssh_args` stay as written.
  Thus `option_as_alt: on` is the word of an enum, not a bool.
- A bool, an integer or a float field takes only the YAML 1.2 core
  schema's plain forms: `true`/`false` in three cases, decimal, `0o`
  and `0x` integers, and the core floats. No YAML 1.1 forms: `yes` is
  not a bool, `0755` not octal, `1:20` not sexagesimal. A quoted scalar
  is never a bool or a number.
- A plain `~`, `null` or an empty value is null. A key with a null
  value is the same as a missing key, also in a map such as `env`;
  the schema is stricter and does not allow the null.
- `deserialize_any`, which a word-or-value key such as `scrollback`,
  `runtime_idle_seconds` or `theme` asks for, gives a plain core-schema
  integer or float as a number and every other scalar as text. Thus
  `bytes: 0x100` is a count, and a quoted `'600'` is text, not seconds.
  No config type is an untagged or internally tagged serde enum, so no
  string field is buffered through it.

The decode refuses a duplicate key, more than one document, a tag and
a key that is not a scalar. It expands anchors and aliases. While it
builds the tree, it refuses a file, a depth or a node count (aliases
expanded) over the caps of `yaml.rs` and `config.rs`, so a hostile
file costs the server no more than the caps. YAML 1.2 has no merge
key, so `<<` is an unknown field. An error is a `Problem`: the path of
keys and items to the value with its fault, and the value's line and
column. The CLI prints it after the file's path: `runtimes: dev: ssh:
ssh_args: -N is not a connection option; ko owns the rest of the ssh
command at line 5 column 17`.

**Each host decodes its own sections.** The server decodes
`runtimes:` and `server:` (`ServerConfig` in `config.rs`), and
Kido.app decodes `app:` (`AppConfig`). Each skips the other owner's
sections unread: an unknown key, a wrong value or any shape there
fails neither host. Thus a newer app's key does not stop an older
server, and a wrong runtime does not stop the app. The rest applies
to the whole file on both hosts: the YAML syntax, the duplicate keys,
the caps and the unknown top-level key. The schema still describes
the whole file, so an editor checks every section.

**`server:`.** The server reads the file again at each use of a
`server:` key, as it does for `runtimes:` (design-runtimes.md, "The
configuration file"). Thus an edit applies without a restart or a
reload command, and nothing watches the file:

- `shell`, `scrollback` and `kitty_images_max_bytes` when a pane is
  created. A pane keeps the values that it started with. `shell` is
  the pane's `KO_SHELL`, the shell of a `shell` command, and the name
  that a new window gets. Without it, the shell is the `$SHELL` that
  the server had at start, else `/bin/sh`. `scrollback: none` keeps no
  history; each of its `bytes` and `lines` is a positive count or
  `unlimited`.
- The scrollback and image limits of the `Welcome` (protocol.md,
  section 2), when a client says hello.
- `linger_seconds` when the sweep finds a dead `close: on_exit` pane,
  and `runtime_idle_seconds` (or `none`) when a runtime's idle timer
  starts. Both are decimal seconds, so a test can set 0.2.

A file that does not decode gives the `server:` defaults, so a typo
never stops the user from opening a shell to fix it. The runtime
requests fail with the error. Each setting has one source: the shell,
the scrollback, the image limit, the linger and the runtime idle are
`server:` keys and have no option or environment variable. The knobs
that only tests and tuning need are environment variables (design.md,
"Knobs").

**`app:`.** Kido.app's terminal settings: the theme pair, the font,
the keyboard, the mouse, the clipboard, the window shade, `sidebar`,
`webview` and `keys`. `sidebar` and `webview` are the app's own
(design-app.md, "Sidebar metrics" and "Webview panes") and reach no
Ghostty key. The rest is a closed whitelist that the app maps to the
Ghostty configuration that it generates (design-app.md, "Panes"): each
key has a type, a default, a range and one Ghostty key, and no user file
reaches Ghostty. A Ghostty option joins the whitelist by a decision, one
key at a time. Colours live only in theme files, so the picker can show
every colour that applies; `config-file` includes do not exist; and the
options of windows, tabs, shells, notifications, scrollback and image
storage are the app's or ko's, not Ghostty's. The cursor's style and blink are
not settings: the restore of the server's snapshot replaces the
mirror's defaults with the server's, so the app fixes
`cursor-style-blink = false`. A key
binding maps a `Trigger` (Ghostty's `modifier+key`, kept in one
canonical spelling) to an `Action` of the few that Kido names. A
trigger of the app's own menus (`ko_config::keys::MENU_OWNED`) is
refused, in any spelling. An absent `font.family` is the system's
monospaced font, which the app resolves. `font.style` names the face
of each of `regular`, `bold`, `italic` and `bold_italic` (Ghostty's
`font-style` keys), such as `Light` or `Semibold Italic`; an absent
name is the family's default. `font.blending` is `native`, `linear`
(the default) or `linear_corrected`: Ghostty's `alpha-blending`.
`webview.font_scale` is a number from 0.5 to 3, 1 by default: it
multiplies the font size and the cell size of HTML pages and leaves the
terminal panes as they are. `sidebar.font_size` and
`sidebar.detail_font_size` are the sidebar's two text sizes, each with
its own range; the file can hold a detail size larger than the title
size, and the app clamps it to the title size where it uses it, so a
later change of the title size does not invalidate the file.
An unknown key is the plain unknown-field error. The server does not decode `app:`.

**The C ABI.** Kido.app reads the file through `ko_client`, because
the app must work without a server. `ko_config_defaults` returns the
default path and the default `AppConfig`, which the app uses at a
launch with a bad file. `ko_config_load` returns the decoded
`AppConfig` as JSON, with every default filled in, or the
`Problem` with its line and column. The app decodes the JSON with the
Swift types that `app/scripts/gen-ko-model.py` generates from the
schema. `ko_config_set_theme` is the theme picker's writer. It edits
the lines of `app.theme`: it replaces the block, else adds the block
at the end of `app:`, else appends an `app:` block. It keeps every
other byte, and writes each name as a double-quoted scalar. It decodes
the result as `AppConfig` before it writes and refuses a result that
does not decode or whose `app.theme` is not the requested pair. Thus a line-based edit
never leaves a broken file: a `theme:` in a flow mapping or a block
scalar is refused, not corrupted. It writes a temporary file beside
the target of a symbolic link. Just before it renames that file over
the target, it reads the target again: a target that changed since the
edit started is a conflict, and nothing is written. An edit between
that read and the rename is lost; the window is one read long. The header `ko_client/include/ko_client.h` gives the
codes and the JSON.

### 4.15 Signals

code-rules.md, "Signals", holds the rule: a signal goes only through the
one signal module of its language, whose types refuse a pid from
untrusted input. The modules:

- **Rust.** `libc::kill` occurs only in `ko_sys/src/pid/desktop.rs`;
  `scripts/lint.sh` refuses it, `killpg`, `nix::sys::signal` and a
  `kill` command elsewhere. `Pid::new` refuses 1 or less, values over
  `i32::MAX`, the own pid and the own process group. A `Group` exists
  only after `Group::verify` read from the OS that the pid is a child
  of the given parent and leads its own group and session
  (protocol.md, section 14); `Group::signal` checks the start time
  and the group again. `ESRCH` is not an error, and neither is
  `EPERM` on a group signal.
- **`ko-pane`** signals its program's group only through the
  `ko_sys::pid::Program` that `pty::spawn` returned after `exec`, and
  `ko enter --exec` and `ko enter --page` only through the `Program`
  that `spawn::grouped` returned: it owns the child, is not `Copy`,
  and its reap consumes it, so no group signal follows the reap.
- **The server** signals only an exec helper or a step that it
  spawned, and a page pane's program only through the `Program` that
  its spawn returned (design-runtimes.md, "The exec session";
  design-webview.md, "Page panes").
- **The e2e suite.** `ko_e2e` signals a process that it spawned
  through its `Pid`, and any other only through
  `ko_sys::pid::signal_descendant`, which refuses a pid that does not
  descend from the given root within 64 hops.
- **The benchmarks.** `bench/client.py` signals only through
  `signal_child`; lint refuses the other signal calls in `bench/`.
- **TypeScript.** `koa/koa-agent.ts` signals only the groups of the
  jobs it spawned, through `signalJob`, which takes a record of its
  registry; koa only the children it spawned, through `signalChild`
  in `koa/koa-child.ts`; the Dashboard's service host only its own
  process group, through `endOwnGroup` in `webview/app/signals.ts`,
  which takes no pid; lint refuses `process.kill(` elsewhere in
  `koa/`, `kodiff/` and `webview/` (design-koa.md, "Status records
  and signals"). kodiff signals only its own `ko api` and git
  children, through `ChildProcess.kill` and `execFile`'s timeout.
  Elsewhere a child gets a signal only through its own
  `ChildProcess.kill`.

A signal handler only sets its pending flag and writes its pipe;
signals reach a loop only through the self-pipe of `ko_sys::signal`,
one `Signals` for each process.

## 5. Remote

Transport: a unix socket forward on an SSH master. `ko HOST`
(`ko_client/src/remote/desktop.rs`) starts `ssh -M -N -T` with a private
`ControlPath`, asks for `-O forward -L <local>:<dir>/socket`, and
attaches to `<local>` as to a local server. Each connection is one
`direct-streamlocal` channel with SSH's own window as its
backpressure; these channels are not sessions, so sshd's `MaxSessions`
does not cap the number of views. Nothing runs on the remote besides
`ko`. The client finds the remote socket with `ko server --print-socket
--ensure` through the master, which starts the remote server as a
local `ko` does when none runs (the launcher above, so concurrent
dials from `ko HOST` and Kido.app start one server) and prints the
socket when it answers. Every dial runs it once: the first connect
and each reconnect, so a server that ended on the host (`ko
kill-server`, a reboot) starts again and the client gets a fresh
instance. A failed start reports the server's log text. Exit 127 of
this step means that `ko` is not on the PATH of a non-interactive ssh
command; its message names the fix. A reconnect keeps the forward
only while the step prints the same remote socket.
OpenSSH reports a refused forward and a missing socket with
the same message, so the client asks the remote `ko api /version`
through the master to tell them apart. Kido.app owns its own master,
forward and agent publication and connects to the forward's local
socket.

The second transport is TLS to a proxy in front of the socket
(protocol.md, section 1). The client core names its server by an
`Endpoint` (`ko_client/src/endpoint.rs`): a unix socket, or a TLS
host with its port and a finished BoringSSL connector (TLS 1.3,
ALPN `http/1.1`, one signature scheme, no session resumption). ko
has one TLS stack, BoringSSL, so that HTTP/3 can use the same one;
it is behind `ko_client`'s feature `tls` (build.md). The server's
certificate is checked against the system's trust: on Apple targets
by SecTrust (`ko_client/src/endpoint/tls.rs`), with the extra roots
as anchors beside the system's; on Linux by BoringSSL's store, from
the default certificate paths and the extra roots. SecTrust's
evaluation is synchronous and can use the network (trustd, missing
intermediates, revocation), so it never runs on a loop: the verify
callback copies the chain, the stapled OCSP response and the host to
a short thread, and the handshake pauses (BoringSSL's
`WANT_CERTIFICATE_VERIFY`). While it waits, the stream's descriptor
in the loop is that handshake's `Wake` (`Poll::retarget` keeps the
token), which the thread sets with its result. A blocking dial waits
for the same wake within its limit and its cancel. The thread holds
only copies and the shared result, so a dial that ends first leaves
it to finish alone. Everything
above the byte stream (`ko_client/src/wire/stream.rs`) is the same
for both. The I/O thread resolves the host once for each dial of
`/client`, on a short thread that it never joins, so a close never
waits on the resolver. Requests and views use the latest resolved
addresses, also during an outage, so a request dials as it does on a
unix socket; only a TLS endpoint before its first resolution answers
no server. A dial tries each
address for 5 s within the request's own limit. The I/O thread's
join does not block it: resolving, the `/client` upgrade, the
greeting (welcome, layout and selected, which `model.rs` gathers for
the blocking client and the I/O thread alike), the version probe
after a refused upgrade, and the established link are the steps of
one state on its loop, beside the views, the requests and the QUIC
connection. The upgrade and the greeting share one join deadline;
the probe has its own limit. A view's handshake runs
inside its own non-blocking upgrade step. Every HTTP exchange, a
blocking request, a webview's upstream and the version probe, goes
through `ko_client/src/wire/exchange.rs`, which chooses HTTP/1.1 or
HTTP/3 before it encodes the request. The streamed upload
(`wire::upload`) is one more exchange, with a declared length: it
reads the file only while the stream takes more, and it reads the
server's answer before each chunk, so a refusal while the body is
still being sent is the upload's result. On TCP the server lingers
for up to 2 s after such an answer so that the client can read it;
on HTTP/3, Caddy stops the request direction (`STOP_SENDING` with
`H3_NO_ERROR`) and completes the response, so the client stops
sending and still reads the answer. A server certificate that is not valid
and a refusal of the client's certificate are final: the client
stops and does not reconnect. A proxy's 502 is no server.

HTTP/3 runs on one QUIC connection
for each client, driven by `ko_client/src/wire/quic.rs` on the same
loop as every other descriptor: `quiche` holds the QUIC and HTTP/3
state, and ko owns only the driver and one owner of the HTTP/3
connection (`ko_client/src/wire/quic/h3.rs`) on the I/O thread.
Every request and every view is one HTTP/3 request stream of that
connection. A WebSocket is an RFC 9220 extended CONNECT with
`:protocol: websocket`, `Ko-Protocol` and `Ko-Vt`, sent only after
the peer's SETTINGS allow it, and answered by 200; above that,
ko's WebSocket framing is the same as on TCP. A stream's handle
(`Stream::Quic`) holds no `quiche` state: it has a bounded mailbox
in each direction and a `Wake`, so a blocking caller on another
thread waits on its handle with its own cancel and deadline and
never drives the connection, and a handle that nobody reads stops
only its own stream's credit. A reset of one stream or a refusal to
admit one ends or retries only that view or request. The end of the
connection, also Caddy's `H3_NO_ERROR` at a restart, which sends no
WebSocket close, fails every handle at once, and is a lost link. A
request whose headers were sent before the loss is unanswered, as a
TCP request whose write was sent.

The decisions: HTTP/3 goes through the proxy, so ko gets no relay,
no second TLS terminator and no change of the server. `quiche` was
chosen because it has no runtime and leaves ko no frame, QPACK or
QUIC state code of its own. `quinn-proto` with a hand-written HTTP/3
subset worked in a spike and adds no C, but ko would own the QUIC
driver state and the HTTP/3 and QPACK parsers; `s2n-quic` has no
supported way to drive it from a loop without futures. There is no
session resumption and no 0-RTT, because a proxy with client
authentication gives no tickets (kow.md, "Threat model").

The transport choice: a remote endpoint (`Endpoint::Remote`) holds
both the TCP TLS target and the QUIC configuration, and the choice
that the I/O thread keeps for it while the endpoint lives (a client's
reconnects keep it; a new endpoint starts without one). A join
tries QUIC first, over all the resolved addresses within 2 s
(`QUIC_HANDSHAKE_LIMIT`, inside the join deadline), each address
with an equal share of what is left, so a silent first address does
not use the whole limit, and keeps QUIC
when a handshake completes. When none completes, it discards the
QUIC attempt and every handle on it, keeps TCP and dials TCP; a kept
TCP skips QUIC at every later join of that endpoint, so a network
that drops UDP pays the limit once for each client. A refusal of the server's or the
client's certificate over QUIC is final, as on TCP: it is not a
reason to try TCP. Only the handshake decides: a failure after it
(the SETTINGS, the CONNECT, the greeting) is a lost link. Requests,
views and uploads use the transport of the current join and never
choose one themselves. The standalone probe (`ko_client_probe`),
which has no I/O thread, always uses TCP and does not change the
kept choice. The limit is provisional until the field measurements
(plans/remote-mtls.md). The QUIC TLS context comes from the
same setup as TCP (`configure` in `endpoint/tls.rs`), with the same
signer, verifier and failure kinds, and ALPN `h3`; SecTrust's pause
is BoringSSL's verify retry inside `quiche`, and the trust `Wake` is
a second token beside the UDP socket, which stays readable. The
socket is unconnected and bound to the address that the route to the
peer chooses, so a later migration only binds another socket. A
datagram that the socket refuses with `WouldBlock` is kept as it is,
and `quiche` is asked for no new packet until it is sent; only then
does the socket wait for writable, and a packet's pacing time is a
timer, not a writable wait.

Over a unix socket, SSH and TCP TLS, each WebSocket has its own
socket or SSH channel, with its own window. Over HTTP/3 the streams
share the connection's credit, so the flow-control windows (`windows`
in `ko_client/src/endpoint/quic.rs`) keep a stream that nobody reads
from stopping another: a paused port
forward (protocol.md, section 18) holds up to its stream's window, and
the views and `/client` must still flow. `quiche` tunes each window
up to its configured maximum and never past it, and it gives new
connection credit only when less than half of the connection window
is left. So the connection window is twice the windows of the 64
forwards (`FORWARD_CAP`) and of 32 more streams for the views,
`/client` and headroom, 192 stream windows, and 64 full forwards leave
the half that keeps the credit coming. The stream window is 4 MiB,
from a measurement of a 32 MiB view restore at 150 ms RTT and
100 Mbit/s: 1 MiB gave 27 Mbit/s and 2 MiB 50 Mbit/s, while 4 MiB
gave 77 Mbit/s, as fast as quiche's default maxima (16 MiB for a
stream, 24 MiB for the connection), which isolated no stream. The connection window is
768 MiB of credit, not memory: in the worst case, 64 paused forwards
hold 256 MiB in `quiche`, 4 MiB in the HTTP/3 mailboxes and up to
64 MiB of data callbacks that the app has not run yet. Caddy's QUIC idle timeout is 30 s and its server
sends no keep-alive, so the client sends an ack-eliciting packet at
an interval below that: the I/O thread's is 15 s, until the field
measurements (plans/remote-mtls.md) fix it. The driver keeps
`quiche`'s spare source connection ids full (limit 4) for migration.
A close or a drain of the connection is a lost link.

Migration: only the client migrates, and only when the app reports a
change of the network path (`ko_client_path_changed`; design-app.md,
"One ko client"); a NAT rebinding needs nothing from the client. On a
hint, an established QUIC connection always moves to a new socket,
bound to the local address that the route to the server now chooses,
with a new port also when that address is the same, and the old
socket is closed at once, because its route may be gone; QUIC
retransmits what it carried, so a view goes on with no new upgrade
and no gap. The client probes the new path, and the server's answer
validates it; a failed validation, or none within 5 s (provisional until the field measurements,
plans/remote-mtls.md), is a lost link. `quiche` keeps every old
path of a client and gives the server's new connection ids back to
them, so one connection migrates at most three times; the next hint
finds no spare id and rejoins. A TCP link rejoins on a hint only when
the route's local address for the server changed; a QUIC connection
that is still in its handshake or already closing, and a client that
waits to retry, rejoin at once, also on a unix endpoint. A rejoin is a reconnect without the
retry delay that reports no failure to the app: the views open again
at their offsets, as after any reconnect. A client that stopped
(`Stopped`: a refused certificate, a mismatch) ignores hints. A
client that joins or probes the server's version on a stream
carrier rejoins at once on a hint, because its join can wait on a
dead path until the join deadline. An app that was suspended finds, when it
resumes, that its connection's idle timer has passed (the server's
also, 30 s on Caddy); the expired timer rejoins at once, with no
failure reported.

Liveness probe: a hint is also a suspicion that a link is dead
without a close, as after a sleep, when a TCP connection under an
SSH master is in its retransmission backoff and the watchdog would
find the loss only after up to 60 s. On a hint, an established link
that does not migrate (a unix endpoint, an SSH forward included, and
TCP whose route did not move) sends a WebSocket Ping on the `/client`
link and on every open view link whose reads are not paused. Any
byte that arrives on a link ends its probe; no byte within `PROBE`
(`ko_client/src/ffi/engine.rs`, 3 s) loses that link with `KO_ERR_SILENT`,
the code of the watchdog also: the `/client` link takes the normal
reconnect (the selection and the views resume), a view link opens
again alone. The probe is a deadline of the client's link machine
(`ko_client/src/links.rs`): it shortens the link's existing idle
deadline, and the engine's one deadline timer fires at the earliest
deadline of all links, so a silent link is lost at its deadline. A live link costs one round trip. 3 s: the server
answers a Ping at once on its loop and a forward adds one network
round trip, so a live link answers well under 1 s; on a network that
is not up yet a fresh dial fails as well, so an early loss costs
nothing. A hint during a probe does not extend its deadline. A paused
view link gets no Ping and a pause cancels its probe: it cannot read
the answer, and a hint must never reopen a live view; the `/client`
probe covers the path that it shares, and a loss there takes every
view with it. QUIC needs no probe: its migration's path validation is
one.

A known stall after a NAT rebinding is in the server, not in the
client. quic-go before v0.64.0 (Caddy 2.11.9 pins v0.63.0) sends one
PATH_CHALLENGE to the client's new address and never another. When
the datagram with the client's PATH_RESPONSE is lost and a later
packet acknowledges the challenge, the new path stays unvalidated,
and the server sends the stream data to the old, dead address until
its idle timeout: the view gets no data for 30 s while datagrams
still flow. quiche correctly does not send a PATH_RESPONSE again.
quic-go v0.64.0 retries the challenge
([quic-go#5930](https://github.com/quic-go/quic-go/pull/5930)). The
client has no fix for it: no signal separates this from heavy loss,
and a timeout on ACK progress would reconnect healthy lossy links.
The ignored container test
`caddy_view_survives_nat_rebinding_with_a_lost_path_response`
(`ko_client/src/ffi/tests/quic.rs`) rebinds a relay's upstream and
drops the first client datagram after the server's first datagram on
the new path. The packets are encrypted, so the test cannot check
that this datagram carries the PATH_RESPONSE, and an earlier client
datagram can take the drop; it pinned the stall on Caddy 2.11.9 and
must pass when the test's Caddy uses quic-go v0.64.0 or later.

Reconnect: a lost link starts attempts with a backoff of 100 ms to
2 s under one outage deadline of 60 s. The local terminal client
uses the same attempts (section 4.11). An attempt sends a new hello,
and the client resumes a view at its offset only when the `Welcome`'s
`instance` equals the one it saw; another instance drops the mirror
and starts the model again. There is no event replay: every event kind
is a state that the next welcome or layout event carries.

In Kido.app's engine each view link has its own backoff of 100 ms
to 2 s (`ko_client/src/links.rs`). The first reopen of a view after
its link ended is immediate; a later reopen with no message fed
from the view since the previous one waits for the backoff, so a
server that accepts a view and closes it at once does not make a
loop of link events. A fed text or binary message resets it, not
any byte: the engine reads in the turn of the upgrade also. A
refused view upgrade (not 404, 410 or a proxy's 502) is a loss of
the client once, because the client id can be stale; the same
view's refusal before it opened again ends the view. A resync that
the engine takes while the view's link is not open is sent when the
link opens.

Compression (decided 2026-11-03, on a measured table): OpenSSH's 2 MiB
channel window counts uncompressed bytes and limits a remote restore,
so `ssh -C` gains nothing and only compression inside ko helps. With
`miniz_oxide` at level 1 on snapshot slices only, a 77 MB history of
mixed lines loaded in 4.9 s at 150 ms RTT in place of 8.7 s, at about
0.26 s of server CPU for each such history; level 6 saved few bytes
more at ten times the CPU. Live output stays raw because it is small
and latency-bound. The coordinator's one thread deflates each view's
slices, so N views that attach at once cost N times the deflate. A
snapshot over the queue cap reaches the client whole through the
spill file (protocol.md, section 4). Measured through Kido.app at 50,
150 and 300 ms RTT, echo adds under 1 ms over the RTT at p50, and the
100k-line mixed history restores whole in every cell.

## 6. Performance

The goals follow kitty's: latency while typing, smooth scrolling and
CPU use, balanced against each other; raw throughput is not first.
`bench/run.sh`, `bench/flood.sh` and `bench/client.py` start a private
server on a scratch socket and print one table; `bench/rtt.sh` drives
the remote rows through `bench/rtt_proxy.py`. `ko-bench`
(`ko_bench/`) is the measurement binary. The rows and their rules:

| row | rule |
|---|---|
| ingest, 1 GiB mixed stream, one pane | coordinator CPU for each GiB within 5 percent of the reference build; zero heap allocations for each record |
| five flooding panes | coordinator CPU within 10 percent of the reference |
| keystroke echo, quiet pane | p50 and p99 the same or better than the reference |
| attach with 100k lines | screen visible, then history loaded, the same or better |
| resize with 100k lines | to READY, the same or better |
| `yes` for 5 s in the shown pane | client CPU for each MB parsed no more than the reference |
| idle wakeups | no wakeup of the coordinator or a `ko-pane` with idle primed panes |

The reference is ko at the commit that the last bench run
names (relative, because absolute figures drift with the machine and
its load). A later run
builds that commit in a scratch worktree with `make` (its default
goal builds the layout at every commit) and
measures it first, in the same session, on AC power, at a load average
under 2. A change that moves a row past its rule names the new
reference commit with the reason.

Measurements on an M5 Max that fix the design: the pty read and the
parse share one thread in `ko-pane`, and under bulk output (`cat`)
each 1 KiB read waits for the parse of the one before, so ingest is
bound by the parser, and the ring and the coordinator hop cost nothing
measurable; under output of tiny writes, ingest is bound by the
syscalls, which the read pacing of section 4.3 removes; a 100k-line
history encodes in a few milliseconds and decodes in under ten, so
snapshots go over the socket and need no file path; the hop from a pty byte to the coordinator's socket write
is tens of microseconds; the coordinator idles under 15 MiB and an
idle `ko-pane` under 2 MiB of footprint; and on macOS the memory rows
are judged by `phys_footprint`, because libghostty-vt frees compressed
pages to the OS, which takes them back lazily, so RSS stays at its
peak.

The read pacing, measured in a 69x31 pane on a private server, one
run at a time (CPU in seconds; key-to-frame for a quiet pane, and for
a quiet pane beside a `yes` pane, both shown in the terminal client):

| measurement | no pacing | pacing |
|---|---|---|
| `yes \| head -n 20000000`, terminal client, wall | 18.60 s | 15.07 s |
| the same, `ko-pane` / coordinator CPU | 18.52 / 0.63 | 2.92 / 0.14 |
| `cat` of 212 MB, wall | 1.62 s | 1.57 s |
| key-to-frame, quiet pane, p50 / p99 | 0.38 / 1.20 ms | 0.29 / 0.90 ms |
| key-to-frame beside `yes`, p50 / p99 | 8.38 / 9.01 ms | 8.26 / 9.37 ms |

kitty 0.49.2 takes 18.9 s for the same `yes` at about 92 percent CPU
for the whole terminal. A rule that returns to `poll` after each small
read, with no delay, saved CPU but cost 0.8 to 1.5 s of wall time, because
each small write then woke `ko-pane` again.

## 7. Decisions

Each decision names its date. The code states the rest.

2026-10-29:

- The executable is `ko`. The server is a thin terminal client's and
  Kido.app's server, with no compatibility with a terminal
  multiplexer, no linked or grouped sessions, a per-client current
  window, clipboard requests routed by the server, and upgrade in
  place as a goal.

2026-10-30:

- The layout is one server-validated JSON document, changed by a
  whole-document `PUT` with a revision check. Panes carry arbitrary
  client-set JSON variables.
- The server is two programs: the coordinator and one `ko-pane` for
  each terminal pane, with a shared ring and no copy between them, and the
  control channel on `ko-pane`'s stdio.
- Every pane runs `TERM=xterm-ghostty`. Scrollback compression is
  always on. The pane's foreground process is read only on events.
- The outer mouse reporting stays on while a pane is shown.
- No daemon survives a coordinator crash. The terminal client does
  not hold a finished command's row, because events arrive at once.
- There are no `ko pane` commands: variables go through the HTTP API
  only, by hand with `ko api`, and `ko ssh` writes the API directly.
  The OSC 7501 record set lives in the coordinator.
- The memory rows are judged by footprint on macOS.

2026-10-31:

- The code is the source of truth for every message shape. The
  protocol documents carry only behaviour.
- Every CI job and every download has a deadline.
- ko is Rust, with the minimum number of crates: httparse,
  tungstenite, serde and vte do the parsing. The coordinator's loop is
  its own `poll(2)` loop with no async runtime; `ko-pane` is Rust and
  a separate binary; Verus writes the specs; the release profile
  aborts on panic with overflow checks on; the coordinator allocates
  nothing on the heap for each record; the toolchain comes from
  Homebrew's keg-only rustup, pinned with Verus.

2026-11-02:

- The protocol version changes only with a release; between releases
  a change of shape changes the docs and both clients in one commit.
  The version is 1.0 (`ko_wire/src/protocol.rs`).
- Tagged serde enums for the status shape; both clients share
  `ko_client`, which Kido.app links through a hand-written C ABI with
  no libghostty-vt inside the core. The seen record lives in the core.
- A long poll is a stored waiter and a loop timer, never a thread
  (the loop rule).
- A variable value is at most 1 MiB minus 4 KiB of encoded JSON, so
  its event fits in one message.
- `bell` and `notify` are events only; progress is pane state.
- `DELETE /windows/window_N` and `DELETE /sessions/session_N`, each
  atomic; a `PUT` has no remove list. The window's `focus` is a
  read-only field outside the revision. The server keeps running with
  an empty document. A new window gets a default name from its first
  pane.
- Animation is done properly from the start, no fallback.
- A clipboard read for a pane that no attended window shows is refused
  at once.
- `SSH_AUTH_SOCK` is `<dir>/agent.sock` in every pane; there is no
  server-environment route.
- The repo is one cargo workspace with `share/` and the TypeScript
  harness. A `ko_shell` crate holds the shell priming.

2026-11-03:

- The server, the CLI and the code are `ko`; the brand stays Kido and
  the app stays Kido.app. Identifiers, paths and variables are ko's;
  the user-facing brand is not.
- A client selects only over its own connection; there is no route
  that moves another client. Variables always travel with their pane,
  and a pane's row change never moves the layout revision.
- The server deflates every snapshot slice with `miniz_oxide` at
  level 1, with no negotiation; live output stays raw. The table that
  decided it, measured on macOS through a localhost sshd behind
  `bench/rtt_proxy.py` at 150 ms RTT and 100 Mbit/s, a 100k-line
  history of mixed lines (a 77 MB snapshot), medians of 3; "history
  loaded" is from the spawn of `ko HOST` to the last history row in
  the client, "transfer" the first to last snapshot slice; the miniz
  columns come from a scratch build that deflated snapshot slices
  only:

  | 150 ms, 100 Mbit/s | none | `ssh -C` | miniz level 1 | level 6 |
  |---|---|---|---|---|
  | attach, empty pane | 2.22 s | 2.19 s | 2.21 s | 2.19 s |
  | mixed, history loaded | 8.74 s | 8.35 s | 4.87 s | 5.01 s |
  | mixed, transfer | 6.19 s | 5.80 s | 2.38 s | 2.52 s |
  | mixed, wire bytes down | 77.4 MB | 24.8 MB | 29.7 MB | 25.1 MB |
  | mixed, server deflate CPU | - | - | 0.29 s | 2.4 s |
  | echo over RTT, p50 / p99 | 0.6 / 0.8 ms | 0.6 / 2.1 ms | 0.6 / 4.1 ms | 0.8 / 11 ms |

  At 300 ms the mixed history loaded in 15.9 s (none), 16.0 s
  (`ssh -C`), 8.8 s (level 1) and 8.2 s (level 6). Unlimited bandwidth
  gave the same times as 100 Mbit/s: OpenSSH's 2 MiB channel window
  counts uncompressed bytes, so `ssh -C` sends a third of the bytes
  and gains nothing. The shipped level 1 in the same cell, with the
  figures of no compression in parentheses: history loaded 4.90 s
  (8.69 s), transfer 2.38 s (6.19 s), wire bytes 29.7 MB (77.4 MB),
  the local floor 0.59 s (0.33 s) and the server's CPU 0.26 s
  (0.01 s).
  Through Kido.app (`app/scripts/rtt.py`, one run for each cell, the
  same proxy, a 81.6 MB snapshot over 30.4 MB on the wire): attach
  0.9 s at 50 ms, 2.5 s at 150 ms and 4.3 s at 300 ms RTT, with and
  without compression; echo p50 under 1 ms over the RTT in every cell;
  the mixed restore 1.0 s, 2.9 s and 5.7 s at unlimited bandwidth,
  2.6 s, 3.0 s and 5.7 s at 100 Mbit/s, and about 25 s at 10 Mbit/s.
- A shared-memory object lives as long as its frame does, outside the
  kitty storage limit; a limit for the objects is open.
- A view's output past the connection's queue cap goes to an unlinked
  spill file, which the connection drains after the queue
  (protocol.md, section 4). The alternative, producing slices only as
  the socket drains, does not work: the ring is 1 MiB, so a waiting
  slice is either overwritten or blocks the pane's program for every
  view.
- Remote setup is administrative and may write in the server's state
  directory; client actions only connect to the socket.
- Kido.app and ko ship from `main`; ko releases as the tap formula
  `ko`, built from source with the pinned toolchains.

2026-11-04:

- The terminal client is tmux-like (4.11): a `C-a` prefix with
  tmux's default bindings, which works in every terminal, and a status
  line. It needs no kitty keyboard protocol. The prefix is not
  configurable, and the client reads no file: zero configuration, the
  user's choice.
- Where the terminal client differs from tmux's defaults: windows are
  numbered from 0 and the status line is always on with the pending
  prefix shown; `C-a l` selects the right neighbour and `C-a Tab` is
  the last window; `C-a h/j/k/l` and `C-a C-h/j/k/l` also select,
  repeatable; `C-a *` toggles a float of the active pane instead of
  creating a new one; `C-a !` is the shared `Edit::BreakPane`; copy
  mode is vi with `v` begin, `C-v` rectangle and `y` copy; its search
  is local on the frozen mirror; the mouse is on, because the sidebar
  needs it; `C-a e` keeps the pager; `C-a C-s` shows or hides the
  sidebar. The reasons are in 4.11.
- The terminal client shows the window's splits, zoom and floats and
  sizes windows by the same rule as Kido.app. The server has no
  client kind in the hello and no size gate for one kind of client.
- Runtimes come from the `runtimes:` key of `config.yaml`, because a
  runtime cannot be derived. The file has one top-level key for each
  owner, and Kido.app's settings are its `app:` key (4.14).
  Everything that can be derived has no file. Runtimes are managed
  through the HTTP API only: a runtime starts with its first pane or
  exec session and stops by the idle rule.

2026-11-06:

- A client starts the remote server when none runs, on a connect and
  on each reconnect, as a local `ko` starts a local server (the user's
  choice). It reverses the rule that the remote server starts only on
  an explicit `ssh HOST ko server`: that rule made a reboot or a `ko
  kill-server` on the host a dead end for every window to it.

2026-11-09:

- A local terminal client reconnects after a lost link, as an ssh
  client does, and detaches at once only on the typed close of a
  server that stops (the user's choice). A local link is lost when
  the loop stalls past the server's pong deadline or the client's
  watchdog; that loss is an outage, not the end of the server. The
  attempts end after 60 s: a server that does not come back in
  that time is gone, and the client never starts one.
