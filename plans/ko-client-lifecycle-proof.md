# The client's links: one proved state machine

This plan moves the lifecycle of the `/client` link and of each view
link of `ko_client` out of the Apple FFI's engine into one pure module,
`ko_client/src/links.rs`, and proves it with Verus. The pattern is
`ko_client::forward`: data in, decisions out, no I/O, no clock.

Line numbers refer to `139c0e2e8`.

## 1. The state today

### 1.1 Where the state is

The I/O thread (`ko_client/src/ffi/engine.rs`) owns all of it. No
type holds it as one thing.

| Fact | Place | Shape |
|---|---|---|
| Phase of the `/client` link | `Engine.connection`, `Connection` (`engine.rs:74`) | `Idle`, `Stopped`, `Resolving`, `Upgrading`, `Greeting`, `Probing`, `Established`. `Idle` means "waits for the retry timer". The I/O objects are the payloads. |
| QUIC carrier | `Engine.transport`, `Transport` (`engine.rs:35`) | `Direct`, `QuicDialing`, `Quic` |
| Join deadline | `Engine.join_due`, timer `joining` (`engine.rs:160`) | an `Instant` and a timer that must agree |
| Retry | timer `retry`, `Engine.backoff` (`engine.rs:152`, `155`) | the backoff of `connect.rs:43` |
| Outage report | `Engine.reported: Option<Code>` (`engine.rs:156`) | which failure the app got in this outage |
| Watchdog | timer `watch`, `WATCH` (`engine.rs:30`), `Shared.watchdog` | a 2 s poll, made shorter for a probe (`arm_watch`, `engine.rs:897`) |
| Liveness of a link | `Link.received`, `Link.probe` (`wire.rs:706`, `708`) | inside the I/O object; `probe` exists only on Apple |
| The views | `Engine.views: Vec<Open>` (`engine.rs:161`) | `Open { view, conn: Option<Conn>, deadline: Timer }` (`engine.rs:141`) |
| Phase of a view link | `Open.conn` and `ViewLink` (`engine.rs:136`) | `None`, `Connecting`, `Open { paused: bool }` |
| "The view takes input" | `View.up: AtomicBool` (`ffi/view.rs:186`) | a copy of "the phase is `Open`" for the app's threads |
| "The client takes requests" | `Shared.up: AtomicBool` (`ffi.rs:570`) | a copy of "the phase is `Established`" |
| The decoder's pause | `View::paused()` (`ffi/view.rs:525`) | the reason for `ViewLink::Open.paused` |
| Resume offset | `ko_client::resume` | proved; not in this plan |
| Handles, callbacks | `ko_client::handles` | proved; not in this plan |
| The dial target | `Shared.resolved` (`ffi.rs:560`) | `None` during a rejoin; `open_link` returns silently then (`engine.rs:1217`) |
| The hello | `Shared.hello`, `Shared.model` (`engine.rs:629`) | the selection is the model's, else the first hello's |

`connect.rs` holds the backoff (`BACKOFF_FIRST`, `backoff_after`),
which `ko_tui` also uses, and the blocking unix connect of the
blocking calls. The terminal client (`ko_tui/src/client.rs`,
`mirror.rs`) has its own copy of the same lifecycle, with other rules:
it gives up after 60 s, it detaches on a 1001 close, and its reconnect
blocks.

### 1.2 The events and what they change

| Event | Entry | Effect |
|---|---|---|
| Attach (`ko_client_connect`) | `run`, `connect` (`engine.rs:295`) | `Idle` to `Resolving` or `Upgrading`; arms `joining` |
| Join step | `advance_join` (`engine.rs:659`) | resolver, upgrade, hello, greeting (welcome, layout, selected) |
| Welcome | `joined` (`engine.rs:772`) | `Established`; resets `backoff` and `reported`; opens each view, or ends it when the server is new or the pane is gone |
| Join failure | `join_failed` (`engine.rs:318`) | terminal code or no server: `lose`. Other code: version probe (`Probing`) |
| Probe result | `probe_ready` (`engine.rs:371`) | mismatch: `Stopped`. Else `lose` |
| Loss of `/client` | `lose` (`engine.rs:840`) | terminal: `Stopped`, every view closed. Else every view link dropped, retry armed, backoff doubled |
| Server close code | `client_ready` (`engine.rs:1001`) | 1001, any other close and `gone` are the same outage |
| Keys (`ko_view_input`) | `send_view` (`engine.rs:1169`) | sent when the link is `Open`; dropped silently in every other phase |
| Resize (`ko_client_size`) | `request` (`engine.rs:1155`) | sent when `Established`; queued sizes are discarded at a loss |
| View open | `commands`, `Command::Open` (`engine.rs:1070`) | pushed; dialed only when `Established` |
| View close | `Lifecycle::Close` (`engine.rs:1081`) | removed, no event |
| View link end | `view_ready` (`engine.rs:1315`) | `gone`: view ends. Terminal fault: `lose`. Other: `reopen_view` |
| View upgrade failure | `view_connect_failed` (`engine.rs:1245`), refusal (`engine.rs:1354`) | QUIC admission: view ends. QUIC stream fault: reopen. All else, and each HTTP refusal: `lose` |
| Decoder pause and resume | `view_ready`, `resume` (`engine.rs:1285`) | `paused` flag; the probe stops; the watchdog skips the link |
| Network change, wake, app resume | `path_changed` (`engine.rs:1093`) | matches on `(transport, connection)`: migrate, rejoin, probe or nothing |
| QUIC fault | `drive_quic` (`engine.rs:523`) | idle timeout: `rejoin`. Dial fault: next address. Else `lose` |
| Watchdog | `watchdog` (`engine.rs:920`) | silent `/client`: `lose`. Silent view: `reopen_view` |
| Detach (`ko_client_cancel`, close) | `serve` loop end, `run` tail (`engine.rs:231`) | every I/O object dropped; no event |

### 1.3 Where the code dispatches on this state

`serve` (timer identity, `engine.rs:258`-`287`), `connect`,
`join_failed`, `probe_ready`, `drive_quic`, `join_ready`,
`advance_join`, `joined`, `lose`, `release`, `rejoin`, `arm_watch`,
`watchdog`, `ready`, `commands`, `path_changed`, `request`,
`send_view`, `open_link`, `view_connect_failed`, `reopen_view`,
`resume`, `view_ready`, `Open::unpaused`, `Open::drop_conn`,
`webview_start` (`engine/webview.rs:120`), and outside the engine
`View::call` (`ffi/view.rs:575`), `request` and `navigate`
(`ffi.rs:1158`, `1497`).

Each of the five properties is a convention between these functions:

- A view is opened again because each path that drops a link also
  calls `open_link`, or because `joined` does it later. A path that
  forgets the call leaves a view with `conn: None` and no event.
- The app gets a view event because each path posts it by hand
  (`post_link`, `close_view`).
- A loss is found in time because `arm_watch` computes the earliest
  deadline again after each change, from state that is in the `Link`.
- A view ends once because the path removes it from the `Vec` before
  it posts.

### 1.4 Faults found during the reading

No test was run. Each fault needs a test that fails first (section 4).

1. **A mismatch stops the client and leaves its views.**
   `probe_ready` (`engine.rs:432`-`440`) sets `Stopped` and does not
   touch `self.views`; the terminal branch of `lose`
   (`engine.rs:852`-`858`) closes each view. A view that is opened
   while the client is `Stopped` (`engine.rs:1070`-`1079`) is also
   kept with no link and no event. The app got `KO_EVENT_VIEW_LINK`
   with a failure, whose contract is "an automatic reopen".
2. **A fault in the turn of the welcome takes the join path.**
   `joined` ends with `client_ready` (`engine.rs:837`). Its error
   returns through `advance_join` to `join_ready` (`engine.rs:652`),
   which calls `join_failed`, not `lose`. For a non-terminal code the
   engine starts the version probe with `Shared.up` true, the
   watchdog armed and the new view links alive. The outage is
   reported only when the probe ends, at most 40 s later.
3. **A path hint during a join on a stream does nothing.**
   `(Transport::Direct, _) => return` (`engine.rs:1142`). A join that
   waits on a dead path (after a wake, an SSH forward whose channel
   is dead) waits for the join deadline, 40 s. QUIC and a client that
   waits to retry rejoin at once.
4. **A refused view upgrade loses the client, and the loss can
   repeat without end.** `UpgradeStep::Refused` calls `lose`
   (`engine.rs:1354`-`1360`). `joined` resets the backoff and
   `reported` (`engine.rs:810`), then opens the same view again. The
   server refuses a view of a pane that the layout still has when the
   pane's `ko-pane` has ended (`ko_server/src/router.rs:708`-`720`,
   "pane process ended"). Then the client reconnects each 100 ms,
   posts a failure and a welcome each time, and every other view
   takes a new link each time. The trigger from Kido.app is not
   confirmed. A view of a pane that is missing (404) costs one
   reconnect of the whole client; the terminal client ends only that
   view (`ko_tui/src/mirror.rs:395`).
5. **A resync that the engine gets while the link is not open is
   lost.** `send_view` returns (`engine.rs:1176`). The next link
   opens at the resume offset, so no snapshot comes.
6. **A latent fault.** A `joining` timer that fires while the phase
   has no token makes `join_ready` unwatch the wake token
   (`engine.rs:268`, `653`). No path reaches it today.
7. **A reopen has no delay.** `reopen_view` dials at once
   (`engine.rs:1259`). A server that accepts a view and closes it
   each time makes a loop of `KO_EVENT_VIEW_LINK` events, which ends
   at the callback budget.

The 1001 close: docs/protocol.md, section 1, says that a client
detaches on it at a unix endpoint. The engine makes no difference
(`engine.rs:1001`), and docs/design-app.md, "Stopping a server",
depends on that: a server that another client stops starts again.
The two documents disagree; decision 1 of section 5 follows
protocol.md.

## 2. The design

### 2.1 The module

`ko_client/src/links.rs`, private to the crate, built on every
platform under Verus and in tests, as `forward.rs` is. It holds one
struct, `Links`: the phase of the `/client` link, the outage record
and the list of the views with the phase of each link. It holds no
I/O object, no `Instant`, no `Code` and no text.

`connect.rs` gets a `verus!` block with `Backoff`, the one backoff
of the crate, which `links` and `ko_tui` use. `BACKOFF_FIRST`,
`BACKOFF_LAST`, `backoff_after` and their test go.

The machine carries no I/O payload. The server's forward machine
moves its socket through the machine, but its adapter needs only
`&S`. A `Link` needs `&mut` for each read and write, and a view's
I/O object changes its type at the upgrade. So the engine keeps one
slot of I/O for each link, and the machine's result names what the
engine does with the slot. The adapter is trusted to keep them equal;
it changes a slot in one function only (section 2.4).

Shapes (a plan can give shapes until the code exists):

    pub(crate) struct At(u64);            // ns since the engine started; Limits also in ns
    pub(crate) struct Limits { join: u64, upgrade: u64, watchdog: u64, probe: u64 }

    pub(crate) enum Class { Terminal, NoServer, Other }
    enum Reported { Nothing, Other, NoServer }

    pub(crate) struct Watch { heard: At, probe: Option<At> }

    enum Client {
        Waiting { retry: At },
        Joining { due: At },
        Probing { due: At },
        Up(Watch),
        Stopped,
    }

    enum Reads { Reading(Watch), Paused }
    enum Wire { Waiting, Connecting { due: At }, Open(Reads) }
    struct View { id: u64, wire: Wire }

    pub(crate) struct Links {
        limits: Limits,
        client: Client,
        backoff: Backoff,
        reported: Reported,
        views: Vec<View>,
        ended: Ghost<Set<u64>>,
    }

`Probing` keeps no failure: the engine keeps the code and the text
of the failed join beside the probe's exchange, as today.

The inputs are methods, as in `forward.rs`. Each returns a small
enum.

    new(now, limits) -> Links                        // Joining; the engine dials
    greeted(now, server, gone: &Vec<u64>) -> Vec<u64>   // Joining -> Up; returns the ended views
    join_failed(now, class) -> Failed                // Probe | Outage { report } | Stop(Vec<u64>)
    probed(now, verdict) -> Failed                   // Mismatch -> Stop; else Outage
    lost(now, class) -> Lost                         // Up -> Outage { report, down: Vec<u64> } | Stop(Vec<u64>)
    rejoin(now)                                      // any phase but Stopped -> Joining; every view Waiting
    hint(now, carrier) -> Hint                       // Ignore | Migrate | Rejoin | Probe
    heard(at); view_heard(id, at)
    due(now) -> Due                                  // None | Dial | Join(Failed) | Client(Lost) | View(id, Step)
    deadline() -> Option<At>

    open(id) -> Opened                               // Kept | Ended
    close(id)                                        // the app's close: no event
    pending() -> Option<u64>                         // a view to dial now
    dialing(id, now)                                 // Waiting -> Connecting
    upgraded(id, now)                                // Connecting -> Open(Reading)
    upgrade_failed(id, now, verdict) -> Step
    view_ended(id, now, end) -> Step
    paused(id); resumed(id, now)
    sends(id) -> bool                                // Open: input and resync go to the wire

    enum Server { First, Same, Other }
    enum Carrier { Quic, Stream { moved: bool } }
    enum Verdict { Admission, Stream, Refused, Fault(Class) }
    enum End { Gone, Closed, Fault(Class) }
    enum Step { Ignore, Down, End, Client(Lost) }

The rules of the transitions are the rules of today (section 1.2).
Unit 3 changes only what section 4 names. Three rules are new in
form, not in effect:

- **Reopen is a state, not a call.** A view whose link ended is
  `Wire::Waiting`. `pending()` returns a `Waiting` view while the
  client is `Up`. The engine drains `pending()` once, at the end of
  each turn of its loop. No path calls "open again"; no path can
  forget it. `open_link`, `reopen_view` and the loop of `joined` go.
- **One deadline.** `deadline()` is the earliest of the retry, the
  join or probe limit, each view upgrade's limit, and each watched
  link's `heard + watchdog` and probe. The engine arms one timer
  with it, at the end of each turn, together with the deadlines that
  its I/O objects have (an exchange's address limit). `due(now)`
  returns one due thing for each call, and the engine calls it until
  it returns `None`. The timers `retry`, `watch` and `joining`, the
  timer of each view, `WATCH` and `arm_watch` go.
- **Liveness is data.** `Watch` replaces `Link.probe` and
  `Link::silent`. The engine gives `link.received()` to `heard`
  after each turn of a link. A hint sets `probe` to `now + probe`
  only where no probe runs; a pause removes the `Watch`; a resume
  makes a new one. `Link` keeps `received` and gets `ping()`;
  `probe`, `stop_probe`, `probe_deadline`, `silent` and
  `reset_received` go, with their `cfg`.

### 2.2 The invariant

`Links::wf`:

- W1. The view ids are distinct, and none is in `ended`.
- W2. While the client is not `Up`, each view is `Waiting`. A view
  link lives only inside the session whose client id it carries.
- W3. `Stopped` has no view. (Unit 3; until then `Stopped` after a
  mismatch keeps its views, as today, and W3 is stated for the
  terminal stop only.)
- W4. `Stopped` is final.
- W5. The backoff is in its range (100 ms to 2 s).

### 2.3 What the engine keeps

Only I/O and the translation at the edge:

- `Poll`, the wake, the one deadline timer, the QUIC `Transport`
  and its dial timer, the webview tasks.
- One slot for the `/client` I/O: none, the resolver, the upgrade,
  the greeting, the probe's exchange with the failed join's code and
  text, or the session. `Connection::Idle` and `Connection::Stopped`
  become "no I/O"; the machine has the phase.
- One slot for each view: none, the `Connecting`, or the `Link`.
- `classify`: an `io::Error`, a close frame or an HTTP status to
  `Class`, `Verdict` or `End`, with the `Code` and the text for the
  event. `failure` (`engine.rs:167`) stays for the code.
- `perform`: the one function that applies a result of the machine.
  Only it drops a slot, posts `KO_EVENT_FAILED`, `KO_EVENT_VIEW_LINK`
  or `KO_EVENT_VIEW_CLOSED`, and stores `Shared.up` and `View.up`.
  The two atomics stay, because the app's threads read them without
  the engine; `perform` is their one writer.
- `settle`, at the end of each turn: dial each `pending()` view, arm
  the timer.

### 2.4 What goes

`Engine.retry`, `watch`, `joining`, `join_due`, `backoff`,
`reported`; `Open.deadline`, `Conn`, `ViewLink.paused`;
`Connection::Idle` and `Stopped`; `lose`, `release`, `rejoin`,
`arm_watch`, `watchdog`, `open_link`, `reopen_view`, `end_view`,
`close_view`, `view_connect_failed`, `Open::unpaused`,
`Open::drop_conn` as places of decisions (their I/O moves into
`perform`); the `(transport, connection)` match of `path_changed`;
`Link`'s probe state; the backoff functions of `connect.rs`.

### 2.5 The gain apart from the proof

- The lifecycle is tested on Linux, in microseconds, with no socket
  and no thread. Today it builds only on Apple, and each case needs a
  fake server.
- One place posts each event, so "who reports this loss" has one
  answer.
- A new cause of a lost link is one input, not a new path that must
  remember to drop, to post, to dial again and to arm a timer.
- One timer and one formula for it, in place of four kinds of timer
  that the code re-derives.
- `Link` has no state that exists on one platform only.
- The terminal client can use the same machine later; that is out
  of scope here (section 5).

## 3. The Verus specification

No `external_body`, no `assume`, no `admit`. The module uses `u64`,
`Vec` and its own enums. AGENTS.md's rules need no change; its list
of proved modules and docs/verification.md get `ko_client::links`
and `connect.rs`'s `Backoff`.

Each method requires and ensures `wf`. Beyond that:

**P1. An open view is opened again or reported.**

- `pending()` is `None` exactly when the client is not `Up` or no
  view is `Waiting`.
- While the client is not `Stopped`, `deadline()` is `Some`. So a
  client that is not `Up` always has a next step with a time.
- A method removes a view only from its result: `greeted`, `Stop`
  and `Step::End` return exactly the ids that left `views`, and the
  ids go into `ended`. `close(id)` is the one removal with no
  result; it is the app's own close.
- `Down` and the `down` list of `Outage` name exactly the views that
  had a link and are now `Waiting`.
- `greeted` with `Same` keeps exactly the views that are not in
  `gone`, each `Waiting`; with `Other` it keeps none.

**P2. Each view ends once.** A method with an id that is not in
`views` returns `Ignore` and changes nothing. `open(id)` of an id in
`views` or in `ended` changes nothing. With W1, no id is reported
twice and no ended id gets a link.

**P3. A loss is declared within its deadline.**

- `deadline()` is the minimum of the times of section 2.1, and
  `None` only when none exists.
- After `due(now)` returned `None`: `now` is before the retry, the
  join or probe limit, each upgrade limit, and, for each watched
  link, before `heard + watchdog` and before its probe.
- `hint` with `Stream { moved: false }` on an `Up` client gives each
  watched link a probe of at most `now + limits.probe`, and keeps an
  earlier probe. `heard` with a later time removes the probe.
- A paused link has no deadline, and `hint` gives it none.
- The decision table of `hint` (design-ko.md, section 5,
  "Migration" and "Liveness probe") is its `ensures`.

**P4. The outage record.** The backoff doubles to its limit at each
`Outage` and is the first value after `greeted`. `report` is true
for the first failure of an outage and once more for the first
`NoServer`. `Stopped` follows only a terminal class or a mismatch.

**P5. The order of a join.** `Up` follows only `greeted` from
`Joining`. `Joining` follows only `new`, a due retry or `rejoin`,
and each of them makes the engine dial. So each `Up` has its own
dial, and its own hello.

**What Verus does not prove.**

- *The selection after each hello.* The hello's content is the
  engine's: one function, `hello` (`engine.rs:629`), reads the
  model's selection. The greeting's order (welcome, layout,
  selected) is `Greeting::advance` in `model.rs`, which the blocking
  join of the terminal client shares; it stays there. P5 gives "one
  hello for each `Up`". The tests
  `selection_switch_size_and_focus_reach_the_server_and_a_reconnect_greets_with_the_latest`
  and `a_server_selection_survives_a_resumed_join` pin the content.
- *No step of the loop waits on the network.* This is a property of
  the I/O calls. Unit 2 adds a rule to `scripts/lint.sh`: the files
  `ko_client/src/ffi/engine.rs` and `ffi/engine/*.rs` do not name
  `thread::sleep`, `fd::wait`, `flush_blocking`, `receive(`,
  `Link::upgrade`, `connect_within`, `Limit::Idle`,
  `wire::request`, `request_within` or `connect::connect`. The test
  `a_stalled_view_upgrade_does_not_block_client_pongs` stays. A mutex
  that the engine locks is never held across I/O or a callback; the
  review checks it.
- *Liveness.* The adapter is trusted to call `due` when the timer is
  due, to give `heard` the true time, to drain `pending()` each
  turn, to apply each result in `perform`, and to classify each
  error truly.
- *The SIGPIPE.* `ko_sys::sock` sets the socket option; the machine
  has no part in it.

**The time.** The `verus` stage has a limit of 120 s for all crates.
The loops are over `views` only: `greeted` (a filter), `lost` and
`rejoin` (a map), `due` (the first due view), `deadline` (a
minimum), `hint` (a map). `panes.rs`'s `sweep` is the pattern for the
filter and the minimum. The implementer reports the time of the
stage.

## 4. The units

The feature has several units, so it lands on a branch, and the
branch merges into `main` after the closing demo. Each unit leaves
the branch installable and passes `scripts/checks.sh` alone (the
table gives `build lint unit e2e verus app ko-test` for
`ko_client/*`).

The oracle for units 1 and 2 is the existing suite, which must pass
with no change of an expectation: the lifecycle tests of
`ko_client/src/ffi.rs` (from
`a_view_opened_before_the_first_greeting_gets_its_snapshot` to
`a_reconnect_ends_a_removed_pane_and_reopens_the_other_view`),
`ffi/tests/quic.rs`, `ffi/tests/tls.rs`, the app's `KoClientTests`,
`KoViewTests`, `SessionMenuRecoveryTests` and `RemoteTests` (in the
VM, through the `ko-test` stage), and `ko_e2e`'s `client.rs`,
`clients.rs`, `views.rs` and `remote.rs` for `ko_tui`.

**Unit 1. `Backoff` and `Watch`.** `connect.rs` gets the proved
`Backoff`; `ko_tui/src/client.rs` and the engine use it.
`links.rs` starts with `At`, `Limits` and `Watch` (`heard`, `probe`,
`pause`, `due`, `deadline`) and their proofs (the `Watch` part of
P3). The engine keeps one `Watch` for the session and one for each
open view link; `Link`'s probe state goes; `watchdog` and
`arm_watch` read the `Watch`es. No behaviour changes. New tests:
unit tests of `Watch` for the cases of
`a_path_hint_probes_live_and_stalled_unix_links`.

**Unit 2. `Links` for the `/client` link.** The client phases, the
outage record, `hint`, `due`, `deadline`, with W2, W4, W5, P3, P4
and P5. The views are in the machine as ids with `Waiting` or "has a
link", so that `lost` and `rejoin` return them. The engine gets
`classify`, `perform`, `settle` and the one timer, and loses the
client half of section 2.4. The lint rule against a wait in the loop (section 3) lands here.
One behaviour changes: fault 2 is fixed here and not in unit 4,
because the machine cannot hold "up and probing"; an error in the
turn of the welcome goes to `lost`. Its test is written first
(the row of fault 2 in unit 4's table). A silent link is also found
at its deadline, not at the next 2 s poll.

The shapes that unit 2 settled, where they differ from section 2.1:
`due(&self, now)` and `deadline(&self)` are pure, and the engine's
next call makes the transition (`join(now)` for a due retry,
`join_failed` or `probed` for a due join, `lost` for a silent
client, `view_down` for a silent view), so `due(now)` is `None`
exactly when `now` is before `deadline()`. `hint` returns the links
to ping (`Probe { client, views }`) and makes no rejoin itself; the
engine calls `rejoin(now)`. A view is `Waiting`, `Connecting` (no
deadline in the machine until unit 3) or `Open(Reads)`. The engine
tells the machine a decoder's pause before each `hint` and each
`due`, and at the end of each view turn. `classify` is only
`Code::class` here. New tests: unit tests in `links.rs` that walk
each row of the event table for the client.

**Unit 3. `Links` for the views.** `Wire`, `pending`, the view
methods, W1, P1 and P2. The engine loses the rest of section 2.4.
No behaviour changes; `Server::First` keeps today's rule that the
first welcome opens every view. New tests: unit tests for the four
bugs of the history, as sequences of inputs: a view link that closes
is `pending` again; a view upgrade that stalls does not delay
`deadline()` of the client link; a hint after a silence gives a
probe to each link; a loss of `/client` puts each view back.

The shapes that unit 3 settled, where they differ from sections 2.1
and 3:

- `Connecting` has no `due`. A view upgrade is one exchange, whose
  own deadline is the limit; a copy in the machine would be a second
  source of one fact. The engine's one timer reads that deadline.
- No ghost `ended` set. `Links` keeps a floor: `open(id)` keeps a
  view only when the id is at or above the floor, and moves the
  floor past it. The ids of one client arrive in increasing order
  (`ko_view_open` reserves the id and queues the open under one
  lock), so "an ended id never returns" is proved with no ghost
  state and no trust in the adapter.
- `greeted` keeps its signature. The engine ends the views of a new
  server and of a gone pane with `close(id) -> bool` after it, and
  posts the close when the result is true. `Server` and the filter
  proof are not added.
- `pending()` returns the list of the waiting views; the engine
  dials each once at the end of the turn.
- `Verdict` is `Admission`, `Stream` or `Fault(Class)`, and `End` is
  `Gone` or `Fault(Class)`; `sends` is not added. Units 4 and 5 add
  their cases with their behaviour.

**Unit 4. The faults.** One unit, with decisions 2 to 4 of
section 5. Each test is written first and its failure quoted.

| Fault | Rule | Test that fails first (`ko_client/src/ffi.rs` unless named) |
|---|---|---|
| 1 | W3 for both stops; `open` on `Stopped` returns `Ended` | `a_mismatch_closes_every_view`; `a_view_opened_on_a_stopped_client_is_closed` |
| 2 | An error after `greeted` is `lost` | `a_close_in_the_turn_of_the_welcome_is_an_outage_with_no_version_probe`: the server writes the greeting and a close in one write; it gets no `GET /version`, and the failure event comes |
| 3 | `hint` with a stream in `Joining` or `Probing` is `Rejoin` | `a_path_hint_during_a_stalled_join_dials_again`: the server accepts the upgrade and does not answer; after the hint it gets a second connection |
| 4 | A 404 is `End::Gone`; another refusal follows decision 2 of section 5 | `a_view_of_a_missing_pane_ends_with_one_hello`; `a_refused_view_upgrade_does_not_loop_the_client`: the server refuses each view upgrade and counts the hellos. First an investigator pins the server's answer for a pane whose `ko-pane` ended in `ko_e2e/tests/e2e/views.rs` and finds whether Kido.app opens such a view |
| 5 | A resync on a link that is not `Open` clears the resume offset | `a_resync_during_an_outage_gets_a_snapshot` |
| 7 | Decision 4 of section 5 | a `links.rs` unit test of the delay; `a_view_that_closes_at_once_each_time_opens_again_with_a_delay` |

The shapes of unit 4, where they differ from the table and from
section 5:

- Fault 5: `ko_view_resync` already returns `KO_ERR_CLOSED` while
  the link is down, so the fault is only a resync that was queued
  while the link was up. The engine keeps it and sends it when the
  link opens, as `ko_tui` does; the resume offset is not cleared.
  The test gives the engine that input directly.
- Decision 4: "a byte from the view" is a text or binary message
  that the engine fed (`Links::fed`). `view_heard` cannot be the
  signal, because the engine calls it in the turn of the upgrade.
  A server that sends a snapshot and then closes, each time, still
  gets a reopen with no delay.
- A waiting view is not a case of `due`. `deadline()` includes its
  time while the client is up, and the engine dials the views of
  `pending(now)` at the end of each turn.
- `open` on a stopped client returns `Opened::Stopped`; a stale id
  returns `Opened::Stale`.
- A 502 answer to a view upgrade stays a loss of the client: the
  proxy has no server.
- ko has no respawn: a pane id never gets a new program, and the
  app opens a view only for a new `PaneView`. Unit 4 adds no rule
  that opens a view again for a pane whose view ended (the
  top-level session, 2026-12-15).
- The design agent's rulings (2026-12-15): a key or paste into a
  pane whose view ended beeps, at most once a second, with no
  capsule; the window's reconnect banner waits 1 s and a welcome
  cancels it, so a refused view's one loss of the client draws
  nothing (docs/design-app.md).

Unit 4 is not only `ko_client`: decisions 2 to 4 of section 5 add
checks and changes in `app/` and one answer of `ko_server`. It
changes the contract in `ko_client/include/ko_client.h`
("A view's link ends without its view only when..."; "An upgrade
that fails is a loss..."), docs/design-ko.md, section 5, and
docs/protocol.md (the view upgrade of a pane whose pane process
ended is `gone`).

**Unit 5. The 1001 stop** (decision 1 of section 5). It follows
unit 4, because it uses decision 4's backoff for the view dial with
no answer. It changes `ko_client` (the code `KO_ERR_STOPPED`,
`classify`, `Verdict::NoAnswer`, `Step::Probe`), `ko_client.h`
("Reconnect"), KoClientKit and the app (`Connection`'s stopped
state from the directory client's code).

- Tests that fail first, in `ko_client/src/ffi.rs`:
  `a_1001_close_at_a_unix_socket_stops_the_client_and_closes_its_views`;
  `a_view_hangup_before_the_1001_does_not_report_no_server` (the
  fake server removes its socket, closes the view, then sends 1001).
  In `ffi/tests/tls.rs`, a test that only passes:
  `a_1001_close_at_a_tls_endpoint_is_an_outage`.
- KoTests that change to the stopped state with Start or Reconnect:
  `WindowOwnerTests.swift:565` and `:583`, `RemoteTests.swift:452`.
  They get a twin in which the server ends with no 1001 (the test
  ends its process through the harness's own signal path with
  `SIGKILL`, or closes the fake server with no close frame) and
  starts again, so the automatic start stays pinned.
- Docs: docs/protocol.md, section 1 (both clients detach on 1001 at
  a unix socket); docs/design-app.md, "One ko client" and "Stopping
  a server" (a `ko kill-server` by another client is a stop, not an
  outage); docs/design-ko.md, 4.11 and section 5;
  `.pi/prompts/release.md:93` (after `ko kill-server` the app shows
  the stopped state; `ko` or the banner's Start starts the server).

**Unit 6. Kept input and the reconnecting capsule** (decision 4 of
section 5). An app unit: `app/` only, with the design agent as its
advisor. It needs nothing from units 1 to 5 and can run beside
them; it merges with the branch.

- Tests, in a new `KeptInputTests` (KoTests, pure, with a clock that
  the test gives): input inside 2 s is sent first and in order when
  the link opens; at 2 s the kept input is discarded and is not sent
  when the link opens later; a unit larger than the free room (a
  write, or a bracketed paste over three writes) is refused whole
  and the kept keys stay; the rest of a refused bracketed paste is
  swallowed; each form of mouse and focus report is classified, and
  no key encoding is; mouse and focus reports are dropped and never kept; at
  most one beep for each second; `KO_ERR_CLOSED` from a send starts
  the keep with that input.
- In `KoViewTests`, against the fake server: keys that are typed
  while the server holds a view's upgrade reach the pane once, in
  order, before later keys.
- Visual snapshots (in the VM, recorded once at the end): the
  capsule "reconnecting" and "reconnecting · input not sent", alone
  and beside COPY, light and dark; and no capsule under the place's
  outage banner.

**The docs**, which the manager of each unit writes: a paragraph
"The client's links" in docs/verification.md, "Verus"; the lists in
AGENTS.md ("Verus" under "Rust"); docs/design-ko.md, section 5,
"Liveness probe" (the probe is the machine's) and "Reconnect";
docs/design-app.md, "One ko client", "The C ABI". This plan is
deleted when the branch merges.

**The closing demo.** Kido.app on a remote host and on Local: sleep
and wake, a network change, `ko kill-server` in a terminal, a pane
that ends during an outage, typing directly after each.

## 5. Decisions

The user decided these on 2026-12-15, and the design agent
(`@kido-app-design`) added the conditions of 2 to 4. The user
changed decision 1 after the design agent's answer.

1. **The 1001 close at a unix endpoint.** A 1001 close of the
   `/client` link at a unix endpoint (Local, and an SSH forward)
   stops the engine: it is a deliberate stop of the server (`ko
   kill-server`). The engine posts `KO_EVENT_FAILED` with a new code,
   `KO_ERR_STOPPED`, closes each view and does not connect again.
   The code is one more terminal code (`Code::terminal`), so the
   machine gets no new input: `classify` gives `Class::Terminal` for
   a 1001 at a unix endpoint, and W3 and W4 hold as for the other
   stops. At a TLS endpoint a 1001 stays a lost link, because the
   proxy sends it at its own restart. A server that ends with no
   1001 (a crash, `SIGKILL`) is an outage with the automatic start,
   as today.

   The app: the directory client's `KO_ERR_STOPPED` sets the
   connection's stopped state, the one that Stop Server sets
   (docs/design-app.md, "Stopping a server"): the banner "The local
   server is stopped." or "The server on HOST is stopped." with
   Start or Reconnect, "Stopped" in the sidebar and the session menu,
   and no automatic start. A window's client that gets the code
   shows the same state and starts nothing.

   One rule must change with this, or the stop is a race. The server
   removes its socket, then closes the view links with no close
   frame and the `/client` link with 1001 (`ko_server/src/server.rs:320`,
   `state.rs:1268`). Today a view's hangup that the engine reads
   first makes it dial the view again; the dial finds no socket, and
   `view_connect_failed` loses the client with `KO_ERR_NO_SERVER`
   (`engine.rs:1255`) before the 1001 is read. Then the app starts
   the server. So: a view dial that fails with no answer from the
   server (not a refusal) while the client is `Up` is not a loss of
   the client. The view goes back to `Waiting` with its backoff
   (decision 4), and the `/client` link gets a probe (`Verdict`
   gets the case `NoAnswer`; `upgrade_failed` returns
   `Step::Probe`). The `/client` link then gives the 1001, a hangup
   or, within 3 s, `KO_ERR_SILENT`. A terminal fault (TLS, identity)
   of a view dial is still a loss.

   This is unit 5. Two consequences that the user accepted:

   - *An SSH host that shuts down or restarts.* If the signal
     reaches the remote server and the close passes the forward, the
     place shows "stopped", and the user presses Reconnect. Before,
     the engine connected again by itself. The wire does not
     separate this from `ko kill-server`.
   - *Best effort.* A 1001 that the client does not read (the close
     race, a link that ends first) is an outage with the automatic
     start. The rule above removes the one race that the code
     shows; the others stay.

   The paths that send 1001 at a unix socket: `ko kill-server`; the
   app's own Stop Server and Restart (the app has ended or stopped
   its clients before); a logout or shutdown of the Mac (the app
   quits); and a shutdown or reboot of an SSH host, if the signal
   reaches the server and the close passes the forward. The last
   one is the only path where the reconnect did work for the user:
   after this change the place shows "stopped" and the user presses
   Reconnect. No service, script or release step relies on the
   reconnect. The release notes ("`ko kill-server`, then `ko`") gain:
   the app no longer starts its bundled server between the two.
2. **A refused view upgrade.** The rules, in order:
   - The pane is missing (404, `not_found`) or its pane process
     ended: the view ends at once with `KO_EVENT_VIEW_CLOSED`, and
     the client is not lost.
   - Each other refusal: each view costs at most one loss of the
     client. The first refusal is a loss of the client, because the
     client id can be stale. A refusal of the same view in the next
     session ends that view. The machine keeps the fact in the view:
     `upgrade_failed` with `Verdict::Refused` marks the view and
     returns `Step::Client`; on a marked view it returns `Step::End`.
     `upgraded` clears the mark. `Verdict` gets the case `Gone` for
     the first rule.

   A protocol change is necessary for "its pane process ended".
   Today the server answers that case with the kind `io` (500) and
   the text "pane process ended" (`ko_server/src/router.rs:714`), as
   it answers each other I/O fault, and a client must not read the
   text. Unit 4 changes that answer to the existing kind `gone`
   (410), which the message upgrade of a dead pane already uses
   (docs/protocol.md, the message stream of section 7). It adds no route and no kind. The
   engine and `ko_tui/src/mirror.rs` (which knows only 404 today)
   end the view on 404 and on 410. The top-level session approved
   this change (2026-12-15).

   The app, in the same unit: the slot of a pane whose view ended
   while the layout still has the pane keeps its last content and
   its dead state, and is not blank. The app does not open a view
   again for it: ko has no respawn. The unit first checks what
   `PaneView` draws after `detach` (`app/App/PaneView.swift:332`),
   and adds a test in `KoViewTests`. The one loss of the client of
   the second rule must not show the window's banner; the unit
   checks it with a refused upgrade in `WindowOwnerTests`, and a
   banner there goes to the design agent.
3. **A mismatch and its views.** A mismatch closes each view with
   `KO_EVENT_VIEW_CLOSED`, as a terminal failure does. W3 holds for
   both stops, and `open` on a stopped client returns `Ended`. The
   unit checks in the app's tests: the close of each view gives no
   notice to the user (the mismatch sheet is the one message; today
   `PaneView` writes one log line for each closed view,
   `PaneView.swift:364`, which stays in the log only); after Restart
   or Reconnect, each pane that lost its view gets a new view with
   the fresh welcome.
4. **A delay before a view opens again.** The first reopen of a view
   is immediate. A later reopen with no byte from the view between
   the two waits for the backoff (100 ms to 2 s). Each view has its
   own `Backoff`; a byte on its link (`view_heard`) resets it.
   `Wire::Waiting` gets the time from which `pending()` returns the
   view, and that time is one of the times of `deadline()`. `sends(id)` is
   false while the link is not open, and `ko_view_input` returns
   `KO_ERR_CLOSED` and sends nothing, as today.

   The design agent's rule for input to a view with no link (its
   full text: `app/design/pane/NOTES.md` of the design checkout,
   "Input to a pane whose view has no link") is: keep for 2 s, then
   refuse visibly.

   - From the drop of the link, keys and pastes are kept in order,
     for at most 2 s and 4096 bytes. When the link opens in that
     time, the kept input goes first, then new input. Mouse and
     focus reports are dropped. A paste larger than the free room is
     refused whole.
   - After 2 s with no link, or at the cap, the kept input is
     discarded and never sent late. Each further key or paste gives
     `NSSound.beep`, at most once a second.
   - From the same moment the pane shows the capsule
     "reconnecting", or "reconnecting · input not sent" when input
     was discarded or refused in this outage. It goes in the frame
     in which the link is up, and it does not show under the
     place's outage banner.

   **The buffer is in the app, not in `links`.** Reasons: the kind
   of an input (a key, a paste, a mouse or focus report) is a fact
   of the terminal's encodings, which the app's side owns; the core
   gets bytes. The 2 s is also the capsule's time,
   so the app needs that clock in any case, and one owner must hold
   the one fact. The beep and the capsule are the app's. A buffer in
   the core would need a kind argument in `ko_view_input`, a new
   event for "input not sent" and a decision under a lock that the
   app's thread and the I/O thread share. The core's contract does
   not change: `KO_EVENT_VIEW_LINK` gives each drop and each up, in
   order, on the app's queue, and `KO_ERR_CLOSED` gives a drop that
   the app has not seen yet; the input of that call is the first
   kept input. The app's sends and the link events are on the main
   queue, so "kept first, then new" needs no lock.

   **The kind of an input comes from its bytes.** Each input
   reaches the app as one write of Ghostty's `io_write_cb`
   (`app/App/PaneView.swift:166`), with no kind and not in the call
   that made it. `KeptInput` classifies a write:

   - *A report, dropped while the link is down:* the write is
     exactly one focus report (`ESC [ I`, `ESC [ O`) or one mouse
     report (`ESC [ M` and its bytes; `ESC [ <` ... `M` or `m`;
     `ESC [` digits and `;` ... `M`). No key encoding, legacy or
     kitty, has these forms.
   - *A bracketed paste:* the writes from one that starts with
     `ESC [ 200 ~` to one that ends with `ESC [ 201 ~` (Ghostty
     sends the prefix, the body and the suffix as separate writes,
     `Surface.zig`, `completeClipboardPaste`). They are one unit.
   - *Each other write* is one unit: a key, committed text, a
     terminal reply or a paste without brackets.

   A unit that does not fit in the free room is refused whole, with
   the beep; the kept input stays, and the rest of a refused
   bracketed paste is swallowed up to its end mark. So the cap never
   discards kept input: only the 2 s does. This is the design
   agent's paste rule for every unit; it differs from "the cap is
   full: discard" only for a single key at the cap, which typing
   cannot reach in 2 s. A paste without brackets in linefeed mode
   arrives in chunks and can be kept in part; the plan accepts that.

   The shape: one value type, `KeptInput`, in `app/App/Ko/`, with no
   AppKit: the phase (`up`, `keeping(since, bytes)`, `refusing(lost:
   Bool)`), and the functions `offer(input, now)` (send, keep, drop
   or refuse, with or without a beep), `linkDown(now)`,
   `linkUp()` (the kept input to send) and `expired(now)`.
   `PaneView`'s terminal owns one, arms the one 2 s timer and draws
   the capsule from the phase. This is unit 6. A visible state for a
   link that is down has no other design in these units.
5. **The terminal client.** `ko_tui` is out of scope. It uses only
   the shared `Backoff` of unit 1.
