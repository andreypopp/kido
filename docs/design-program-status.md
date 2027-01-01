# Program status

ko identifies each pane as a terminal, a page program, an agent or a koa agent, and the state of each pane. The server computes one
`status` for each pane (`PaneStatus` in `ko_wire/src/protocol.rs`)
and announces a change as a `status` event. Each client controls
glyphs, labels, captions and seen outcomes.

The sources:

- What the pane's programs transmit to the terminal, which `ko-pane`
  forwards as frames ([protocol.md](protocol.md), section 14):
  - OSC 7501 ([spec](https://www.superlogical.com/rex/docs/build/program-status)).
  - OSC 133 ([semantic prompts](https://gitlab.freedesktop.org/Per_Bothner/specifications/-/blob/master/proposals/semantic-prompts.md)).
  - The pane title, OSC 0/2.
  - The foreground process of the pty and the active screen.
- The status route `POST /panes/pane_N/status` (protocol.md,
  section 6), the second edge of the OSC 7501 record set, and the
  only edge of a page pane (design-webview.md, "Page panes"), which
  has no terminal: no OSC 133, no RIS, no foreground, no alternate
  screen and no ssh mark occur there.
- The pane variables `koa.session`, `koa.name` and
  `koa.activity` of koa, only for koa agents.
- The pane variables `ssh.dest` and `ssh.args`, set by `ko ssh`.

Every time is a nanosecond of the server's monotonic clock. There is
no whole-second tie and no polling: a report is an event.

## Sources

Three programs identify agent panes through OSC 7501 root records:
`koa` (design-koa.md, "Extension boundary and identity"), `pi` and
`claude-code`. koa writes the `koa` root for its session, by OSC in
a terminal pane and by the route in a page pane. A plain
pi's own interactive mode writes a root `app=pi`, which makes the pane
a `SomeAgent` named `pi`, like Claude Code: working during a run and
compaction, blocked (question, permission or auth) while a dialog
waits, then done, error or idle. Claude
Code 2.1.295 queries OSC 7501. Then it emits a root `app=claude-code`
record: idle, working, done, or blocked with permission/question kind
and a base64 message. Escape on a permission dialog emits idle
immediately. Exit clears all records.
`CLAUDE_CODE_DISABLE_TERMINAL_TITLE=1` also disables this reporting.
Its OSC 0 title is "Claude Code" at startup and "Reply with ok" for
the session. Kido ships no Claude Code shim.

### The record set

`ko_server/src/program_status.rs` keeps one record set for each pane
under these rules. A report comes from one of two edges, and both
produce the one report type, `StatusReport` in
`ko_wire/src/protocol.rs`. libghostty-vt validates an OSC 7501
report before the callback; `ko-pane` and the coordinator parse
nothing of it. The route decodes its body through that type, whose
fields have the limits of Ghostty's parser. Where Ghostty drops an
invalid option, the route refuses the whole body, and an absent field
is omitted, not empty. The route's text is plain, not base64. An OSC
report that a field type refuses after Ghostty accepted it is dropped,
not a fault of the pane. Nothing in the set records the edge of a
report, so every rule below applies to both, except the root's
binding, and an OSC `clear` removes a record that the
route set.

- A record has an id, a state, and optional app, title, message and
  progress. An empty string in a report is an absent field. The
  [root record](https://www.superlogical.com/rex/docs/build/program-status#records-and-ids)
  has the empty id and reports the program's overall status. Ids nest
  with `/` (`build`, `build/test`).
- The set has two bounds (`ko_wire/src/protocol.rs`), which
  `GET /version` reports: a count of records, `MAX_STATUS_RECORDS`,
  and a byte budget, `MAX_STATUS_BYTES`, on the JSON of the whole
  record array, sized with the largest `started` stamp, so a stamp
  that the server adds later cannot push an accepted set over it. The
  budget is a quarter of the smaller of the request and WebSocket
  message limits, which leaves the rest of a pane's event inside them.
  A report that would exceed either bound changes nothing, an OSC
  `set` as well as a route `replace_subtrees` (protocol.md, section
  6). Nothing evicts. A `clear` always succeeds.
- A report whose id is in the set and whose fields equal the stored
  record changes nothing: no serial and no event. The one exception
  is a root report from another owner than the stored root's: it
  rebinds the root and advances the serial, also when the fields are
  equal. A report that differs replaces the stored record in its
  place; a new id takes its place by the order rule below.
- A `clear` with the empty id removes every record. A `clear` with id
  `x` removes `x` and every record whose id starts with `x/`.
- A primary prompt start (OSC 133 `A`) removes every record whose
  state is not done or error. Pane death and RIS remove every record.
- The set binds a root report to its writer (`Owner`). An OSC root
  report binds to the pane's foreground (pid and
  name) at the read that holds it; a report of the root, also an
  identical one, binds it again. A root that the route sets in a
  terminal pane binds to
  nothing, because the route has no evidence of its writer; there koa
  writes its root by OSC and only other records by the route. A
  route root in a page pane binds to the pane's program, and holds
  for the pane's life: every process with the pane's token descends
  from that one program. A
  prompt start, and a clear that removes the root, drop
  the binding. The root's app identifies an agent only while the
  binding equals the pane's current owner (`Set::owned_app`): the
  foreground, or the program of a page pane. A program
  that ended without a clear leaves a done root for the outcome, but
  no agent, and an editor in the foreground of an agent's pane makes
  the pane a terminal until the agent is the foreground again. The
  known limit: a writer that exits or `exec`s before `ko-pane` reads
  its report binds the root to its successor.
- The set stamps a non-root record with `started`, the server's `Mono`
  time when the set first stored its id. A later report of the same id
  keeps the stamp; a report after a `clear` of the id, or after any other
  removal, gets a new one. The root record has none. A report cannot
  supply the stamp: it is a fact of the set, not of the program.
- The serial starts at 0 and increases by one on every change, with one
  exception: a change of only the labels of records that carry `labels`
  does not move it. A visit acknowledges the serial (below), so one
  person's count must not make the finished records new again for
  another person.
- The published order is the set's order, which the writers decide.
  A replacement keeps its array's order, as one block in the place of
  the old records of its roots, or at the end when it had none. A `set`
  keeps a stored record in its place and puts a new one before the
  first record with a greater id, so a set that only OSC 7501 writes
  stays in bytewise id order. The server does not sort: the program
  owns the order of its rows, such as koa's topics in their activity
  order. A working record
  with progress 0 and no other field set (`Set::published`) is dropped
  from the published set, not from the stored one.

The records supply:

- `app` of the root record: the program that owns the pane. A record
  without an app takes the app of its nearest ancestor by `/`, else
  the root's. If the root app is `koa`, `pi` or `claude-code`, the pane
  is an agent.
- `state`: idle, working, blocked (with an optional kind: permission,
  question or auth), or the final states done and error. Done and
  error produce outcomes (below).
- `msg` and `progress`: the message and the progress.
- `title`: a terminal's title.
- `selectable`: only from the route. Whether a client that shows the
  pane's page can show the record in it (protocol.md, section 6). The set stores it as
  any other field: a change of it alone is a change of the record.
  The reduction and the outcomes do not read it.
- `colour`: only from the route. The index of a koa topic colour
  (protocol.md, section 6). The set stores it as any other field: a
  colour-only record is published, and a change of it alone is a change
  of the record. The reduction and the outcomes do not read it.
- `label`: only from the route. A short text for the record's
  trailing slot (protocol.md, section 6). The set stores it as
  `colour`: a label-only record is published, and a change of it alone
  is a change of the record. The reduction and the outcomes do not
  read it.
- `labels`: only from the route. A label for each person, which
  replaces `label` in what that person's clients get (protocol.md,
  section 6).
- `closeable`: only from the route. The program acts on a `close`
  message that names the record (protocol.md, sections 6 and 7). A
  record that is only closeable is published. The reduction and the
  outcomes do not read it.
- `promptable`: only from the route, and only on a non-root record.
  The program delivers a prompt for the record to the agent that the
  record stands for, so `POST /prompt` accepts the record as a target
  (protocol.md, section 11). A record that is only promptable is
  published. The reduction and the outcomes do not read it.

Kido.app draws non-root records as child rows under the pane row,
nested by id, in the published order: a record nests under the
nearest ancestor id that is present among the non-root records, and
siblings keep their published order. The client does not sort. Each child row shows the record's title, or
its id, its raw state and its message. A visit acknowledges the
set's serial with the pane's outcome, and a record's done or error
then draws quiet (design-app.md, "Sidebar"). Claude Code reports each subagent this way, and koa its
subagents and jobs, as one replacement derived from its state
(design-koa.md, "Status records and signals").

### Reduction

`ko_server/src/pane_status.rs` reduces a pane's records to one status.
An agent's status comes from its root record alone. Its child records
show only as child rows: a working job or subagent does not make the
agent run, and a child's done or error makes no outcome. The reason: an
agent whose turn ended must show its end, also while a long job, such
as a server, runs.

A terminal's report reduces all its records in this order: blocked >
working > idle. The first record in the published order resolves
ties. The rules below
apply to the records that the reduction reads: the root alone for an
agent, all records for a terminal's report.

The **representative** record supplies the message and a terminal's
title. It is the first available record in this order: blocked,
working, the retained outcome's record, idle, any record.

An **outcome** occurs when a record enters done or error from another
state or from absence. This includes the first observation, a
reappearance, and a change from done to error and back. The outcome
has that change's set serial. An unchanged final record never makes
another outcome, even if its message, title or serial changes.

The outcome shows at aggregate idle. A new live episode after idle
clears it. In a terminal's report, an outcome that arrives while other
records work waits, and removing a record keeps its outcome. `since`
is when the model first observed the current state, or the current
outcome at idle.

Tracking resets when an agent's root app changes, appears or clears,
when its `koa.session` changes, or when the ssh destination changes. A
terminal report's app change or removal does not reset tracking, so its
outcome remains after the program exits and clears its records, until
a command is promoted to running or a new report episode begins.

### OSC 133

The shell marks the parts of its command cycle: `A`, a prompt starts;
`C`, the command starts, with its command line; `D`, the command
finishes with its exit status. `ko-pane` forwards primary `A`, `C` and
`D`. The coordinator keeps them in `ko_server/src/telemetry.rs`: the
last prompt's time, the last command with its start, its line and
whether `D` has not arrived, and the last exit, which `D` sets and the
next `C` clears. An `A` ends a command that never reported `D`, in
one line: there is no stuck flag to heal.

The shell phase:

- Unknown: no prompt was seen, as with an unintegrated shell. This is
  not idle.
- Idle: the shell is at a known prompt. The last exit carries the
  code, the command line, the start and the end. A `C` without a `D`
  gives no exit; a later prompt does not mean success.
- Pending: a `C` arrived and the command is not yet promoted. It keeps the last exit of the Idle that
  came before. Clients show it as that Idle, so a short command never
  shows running; only the close decision tells the two apart
  (design-app.md, closing).
- Running: the model observes a command for 0.2 s on its clock, from
  the first observation (`DEBOUNCE` in `pane_status.rs`), then promotes
  it. On ssh, a command with no prompt since ssh started stays Unknown
  until then. Promotion removes the last exit and any
  report outcome from before the command. The model arms one timer of
  `DEBOUNCE` for a pane with a pending promotion (`ko_server/src/model.rs`).
- The alternate screen reports running at once (`fullscreen`). It
  keeps the OSC 133 command if known. If that command still runs when
  the alternate screen ends, the phase remains running.

### The foreground and the active screen

`ko-pane` reads the pty's foreground process group only on events
(protocol.md, section 14) and sends a `foreground` frame when the pid
or the name changed, and an `alternate` frame when the active screen
changed after a write. A read that holds an OSC 133 or OSC 7501
report sends the `foreground` frame before the reports, so a root
binds to the program that wrote it. The known limit: a shell sends `C` before it
forks, so a program that prints nothing shows the shell as the
foreground until its first output or its `D`. ssh prints at once, so
the case that matters is covered.

### The pane title

The pane title is OSC 0/2 as the terminal holds it; a page pane's is
the `title` of its root record (`Pane::status_title`). An agent row uses
it unchanged for `SomeAgent`, and for `KoaAgent` without a name. A
`Terminal` row's status title does not use it; a client still shows
the pane title on that row unless the status title is an explicit
one (`title` in `ko_client/src/status.rs`). Claude Code sets `Claude Code` at
startup, then a session summary.

A pane's `fixed_title`, which its creator sets (protocol.md, section
7), wins over every other title: the row, the tab and a close alert
show it, and the row's second line names the foreground program
instead, as koa's editor float shows "nvim" under "Draft for @ko".

koa owns the `koa.*` variables, through its agent extension
(`koa/koa-agent.ts`). The server reads only `koa.session`,
`koa.name` and `koa.activity`, and trusts them only while the pane has
an owned root with `app=koa` ("The record set"). ko stores nothing for a koa session.

### The ssh mark

ko's `ssh` shim runs `ko ssh` (`ko_shell/src/ssh.rs`). Inside a pane
(`KO_PANE`, `KO_PANE_TOKEN` and `KO_SOCKET` set), before it replaces itself with ssh, it
writes two pane variables through the API, with a 2 s deadline, and a
failed or refused write never stops ssh:

- `ssh.dest`: the destination as typed. ko does not resolve it: `ssh
  fish000` and `ssh -l bob fish000` give `fish000`, and `ssh
  bob@fish000` gives `bob@fish000`. If ko cannot parse the arguments,
  or the destination is absent, empty or hyphen-prefixed, it deletes
  the variable but still runs ssh. An argument that is not UTF-8 is
  the exception: ko then runs ssh with no write at all, so the marks
  of an earlier ssh in the same pane stay, and ko trusts them while
  this ssh is the foreground.
- `ssh.args`: a JSON array of strings. The last element is the
  destination. The preceding elements are the kept options and their
  values, in the user's order. The remote command is not included.

The variables stay after ssh exits. The server trusts them only while
the pane's foreground process is `ssh`. The next `ko ssh` in the pane
replaces them. The server reads `ssh.args` to copy a drop onward to
the target (design-runtimes.md, "A drop").

`ko_config/src/ssh_args.rs` classes each option letter: an option that
names the connection target (port, jump hosts, configuration,
identity, user, address family, ciphers, a control socket) is kept
with its value; an option that controls the terminal, forwarding,
background operation, stdin, messages or logs is dropped; a mode that
cannot supply an ordinary remote command (a control operation, master
mode, stdio forwarding, a tunnel, a subsystem, a query) prevents
recording, as does a missing option value, a bad destination or an
argument that is not UTF-8. A consumer must put its own `-o` settings
before the recorded arguments, because OpenSSH takes the first value
for each setting.

ssh parses options before and after the destination, until `--` or
the first remote command argument.

## Pane kinds

`Kind` in `ko_server/src/pane_kind.rs` classifies a pane in this
order. A variable that is not a JSON string counts as absent.

1. The pane is in a runtime (born there or on a visit): `Runtime`,
   with the `LocalKind` of steps 3 to 5. Its foreground is the
   transport's process, which says nothing about the program inside,
   so `ssh.dest` and the foreground are not read
   (design-runtimes.md, "Status").
2. `ssh.dest` is a non-empty string and the foreground process is
   `ssh`: `Ssh`. Its `pane` is `RemoteKind::Agent` when the root record's
   app is `koa`, `pi` or `claude-code`, else `RemoteKind::Terminal`.
3. The root app is `koa` and `koa.session` is a non-empty string:
   `KoaAgent`, with its name and activity from `koa.name` and
   `koa.activity`.
4. The root app is `pi` or `claude-code`, or `koa` without the session
   variable: `SomeAgent` with the app as its name.
5. Anything else: `Terminal`, or `Program` for a page pane.

A page pane is never `Ssh`: step 2 reads only a terminal pane.

"The root app" is the app of the root record while its
binding holds ("The record set").

On the host, steps 3 to 5 give `Host`. A routed koa (`koa
--runtime`) runs on the host, so it is a `Host` pane. A plain `pi`
has the root `app=pi`, so it is an agent, on the host, in a runtime
and over ssh.

The trust rule is the gate above and nothing else: a stale
`koa.session` on a shell pane is no agent; a stale `ssh.dest` after ssh
exits is no `Ssh`.

## The matrix

|                  | host                | in a runtime           | over ssh                             |
|------------------|---------------------|------------------------|--------------------------------------|
| shell            | `Host { Terminal }` | `Runtime { Terminal }` | `Ssh { pane: RemoteKind::Terminal }` |
| some agent       | `Host { SomeAgent }` | `Runtime { SomeAgent }` | `Ssh { pane: RemoteKind::Agent }`   |
| koa              | `Host { KoaAgent }`  | `Runtime { KoaAgent }`  |                                      |
| page program     | `Host { Program }`  | `Runtime { Program }`  |                                      |

The sections below describe a `LocalKind`; it has the same rules on
the host and in a runtime, except that a runtime pane's row title
never falls back to the foreground process name. The wire's
`Live` (`ko_wire/src/protocol.rs`) has the same shape and carries
no runtime name: the row's `runtime` is the one source of it.

### `Terminal`

- Status: the shell phase from OSC 133, plus a separate report from any
  other program's records, present in every phase.
- Row title: the representative record's title, then its app, then the
  foreground process name (on the host only); while a non-fullscreen command runs with no
  report, the command line.

### `Program`

- A page pane whose root names no agent. It has no shell phase;
  `Kind::is_agent` is false.
- Status: a report from its records, under the rules of a terminal's
  report.
- Row title: the representative record's title, then its app, then
  the first word of the pane's `command`.

### `SomeAgent`

- Detected: the root record's app: Claude Code (`claude-code`), pi
  (`pi`), or a koa root without `koa.session` (`koa`).
- Row title: the pane title, or the app name when that is empty.
- Status: the records' reduction.
- Supports: `ko prompt`, by paste, when it is the one other agent
  shown with the caller (protocol.md, section 11); a page pane takes
  a prompt only as a message.

### `KoaAgent`

- Detected: root app `koa` and `koa.session`.
- Row title: `koa.name` when set, else the pane title.
- Status: as `SomeAgent`, from the koa root, whose message is the
  latest user or agent message's first line
  ([design-koa.md](design-koa.md#status-records-and-signals)). A
  message that repeats the title is dropped; without a message, `koa.activity` supplies it.
- Supports: see [design-koa.md](design-koa.md#agent-extension-subagents-and-jobs) for the harness's messaging and controls.

### `Ssh`

- Detected: the ssh mark, trusted while the foreground is `ssh`. A
  remote program's OSC 133 and OSC 7501 reach the local pane through
  ssh like other output.
- Row title: `ssh <destination>`; while an interactive remote command
  runs outside the alternate screen, `: <command line>` follows. A
  `RemoteKind::Agent` keeps its agent title.
- Status: a `RemoteKind::Agent` uses its records' reduction. Otherwise the
  pane is an ordinary running command until a remote OSC 133 prompt
  later than ssh's start. Then the session stays `interactive` for
  that destination, and the remote shell's markers give the phase.
- Priming: `ko ssh` primes the remote shell when stdin is a terminal,
  there is no remote command, and no no-login-shell option is given
  (design.md, "Priming a remote shell"). Otherwise it
  runs ssh with unchanged arguments.

## The published status

The model (`ko_server/src/model.rs`) writes, for each pane, the typed
status (the kind with its phase or agent state), the published record
set, the row title, the caption's message and progress, and `since`.
The row title and caption rules are in the server because Kido.app and
the terminal client both show them. The terminal client shows the mark
and the title; Kido.app shows the caption and the child rows too.

## Precedence

- A pane's death has the highest precedence: a dead pane is ended
  with its exit status, signal or start failure, and its status
  records no longer apply.
- While present, a terminal report has precedence over its shell phase
  for the indicator and the message. A prompt start clears the
  non-final records.
- For `KoaAgent`, `koa.session` and `koa.name` give identity and name.
  OSC 7501 gives status.
- A pane's kind determines only its row and `ko prompt` scope. See
  [design-koa.md](design-koa.md#addressing-and-messages) for harness scope.

## Clients

A client makes each row from the title and the status
(`ko_client/src/status.rs`): a glyph for running, waiting, or an
unseen success or failure; a caption from the message and progress;
the result of a dead pane. A visit acknowledges the pane's current
outcome, command exit and record set independently. Each stays quiet
only while its key matches exactly. When a pane leaves the layout,
the client drops its acknowledgements.

An exit at or before the client's start time also counts as seen. On
return to a place, the same Mac window can give its new client the
original start time and keys ([Sidebar](design-app.md#sidebar)). The
server receives none of this state.
