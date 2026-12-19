# Developing Kido

[README.md](README.md) describes Kido and its installation. This file
holds only what the code does not contain: the rules that a change
can break, even if the change looks correct, and the way agents work
in this repository. The docs hold the mechanisms and the inventories.
Before you change a mechanism, read its file; the code comments and
this file do not repeat it.

- [docs/design-ko.md](docs/design-ko.md): the server `ko`.
- [docs/protocol.md](docs/protocol.md): the protocol's behaviour.
- [docs/design.md](docs/design.md): the agent features and the
  boundary between ko and its pi extension.
- [docs/design-program-status.md](docs/design-program-status.md):
  pane classification and status.
- [docs/design-runtimes.md](docs/design-runtimes.md): runtimes.
- [docs/design-webview.md](docs/design-webview.md): webview mode
  and page panes.
- [docs/design-koa.md](docs/design-koa.md): koa, its page, agent
  extension, subagents, jobs and release.
- [docs/dev-koa.md](docs/dev-koa.md): koa's build, checks, fakes,
  replay and the page's visual checks.
- [docs/design-node-app.md](docs/design-node-app.md): `ko:app` and
  `koapp`, TypeScript apps on a page pane.
- [docs/design-kodiff.md](docs/design-kodiff.md): kodiff, the
  review page for a diff.
- [docs/design-app.md](docs/design-app.md): Kido.app;
  [docs/known-issues-app.md](docs/known-issues-app.md): its known
  issues.
- [docs/kow.md](docs/kow.md): kow, the deployment of one remote ko
  server.
- [docs/build.md](docs/build.md): the crates, the toolchain, the
  platforms, the installed layout, the Ghostty fork, the source trees.
- [docs/verification.md](docs/verification.md): `make verify`, lint,
  the e2e harness, loom, Verus, fuzzing, Miri, CI and ci-like.
- [docs/release.md](docs/release.md): the release mechanics.
- [docs/reply-annotations.md](docs/reply-annotations.md): the
  contract between a pi extension that annotates a reply and koa.
- [docs/accepting-contributions-workflow.md](docs/accepting-contributions-workflow.md):
  the steps for a contributor's PR.

Work in progress has a plan in `plans/`, one markdown file per plan.
When the work is complete, its agreed design moves into `docs/` and
the plan is deleted.

## Code rules

These rules apply to Rust, TypeScript and Swift.

**No backward compatibility, ever.** The server, the clients, the
extension and the shims ship together from one checkout. When they
must agree, change both sides and delete the old one. No fallbacks
for state from an older ko (variables, record fields, flags,
environment variables), no version gates, deprecated aliases or
migration paths. State from an older ko is not a bug if a restart or
user action clears it.

**A feature fits the model; it is not bolted on.** Before a
significant feature adds code, its design finds every place that
dispatches on the concepts it touches (an enum, a classification, a
set of cases) and decides whether to extend or replace them. A new
case goes into the type that names the cases, so that every match
handles it. Do not add a filter, an `Option` branch or a parallel
field beside the existing dispatch, or a new abstraction where an
existing one extends.

**Plain functions over data.** Use abstraction only when it has a
benefit: no trait, generic or trait object without a second
implementation. Express the design through data structures. Make
illegal states unrepresentable.

- A set of cases is an enum (a discriminated union in TS), not a
  struct of options or a combination of bools.
- A value with its own rules has its own type, with a private field,
  parsed once at the edge. Do not check a string in several places.
- No strings for typed values. A closed set of names is an enum, even
  in a record that only goes to JSON. Only the codec knows the
  strings.
- No number has a special meaning. "Unknown" is `None`, not `0`;
  "disabled" is its own variant. A magic value exists only in the
  codec at the edge: a C API, a frame or a flag.
- One `None` has one meaning in a record: not "no limit" in one field
  and "disabled" in the next.
- Parallel fields or maps that describe one thing are one record.
  Fields that are known or unknown together are one option of a
  record.

**Minimal line count.** Do not abstract something with one use:
inline a function, type, trait, constant, option struct or test
helper with one caller. No wrappers that only forward. Remove dead
code and unused parameters. Put duplicated logic in one place.

**Module boundaries.** Each subcomponent has its own module; use its
exported surface. `ko/src/main.rs` connects subcommands to the
library crates and contains commands too small for library code.
Domain logic belongs in the module that owns the domain. A type that
exists only for the wire and a protocol constant belong to the
protocol module, not to the settings module; a setting that the
protocol reports stays with the settings. A type whose module cannot
construct it is probably in the wrong module.

**Library code returns, the CLI reports.** A library function returns
a value, an `Option` or a `Result`. It does not print, panic or exit.
A command body belongs in `ko/src/main.rs` if it only calls the
library, prints and returns an exit code.

**No display logic in the libraries.** Human-facing formatting belongs
in `ko/`: tables, alignment, padding, truncation, glyphs, styles,
local time, usage text, and labels and captions composed from facts.
A wire type contains only semantic data: plain titles and typed
status, as uncut text.

**State.** One source of truth for each fact. Never hold the same
fact in two stores: a layout row and a pane variable; a Rust record
and a TS or Swift copy; a file and an in-memory mirror; a doc and the
code. Docs do not repeat what the code defines (field lists, JSON
examples, byte layouts, enum values, flag tables): they name the
file that defines it and give only semantics, ordering, rationale and
decisions. A plan can give shapes until the code exists. Do not store
a fact that you can derive. The exception is a value that needs
validation or I/O to resolve, such as a checked path: resolve it once
at the edge and store it in the record that every caller reads. Read
and write each piece of state through its owner module only.

**No comments unless absolutely necessary.** No narration, no doc
comment that repeats the name, no history ("previously", "no
longer", "since this fix"). Design rationale belongs in `docs/`. Keep
only: a verified external constraint that the code cannot express (a
libghostty-vt, pi, Claude Code or OS quirk); the reason for a
workaround, while it exists; a link to the issue for either; the
`///` that clap turns into help text or that becomes a wire type's
OpenAPI description. Build, compiler and formatter directives are not
comments. If a diagnostic suppression hides a correctness failure,
fix the cause. When a mechanism changes, use grep to find the prose
that describes it: a stale comment is worse than none. Check each
statement in a comment against its source. Do not write a fact that
you did not read.

## Communication

Always use ASD-STE100: when you communicate with the user, in commit
messages and descriptions, in PR titles and descriptions, and in code
comments.

## Rust

docs/build.md names each crate and describes the toolchain, the
platforms and the installed layout. These requirements are fixed:

- **Layout.** One cargo workspace at the root. A package has the name
  of its directory, with the underscore. Do not add new C
  (docs/build.md, "The crates").
- **Toolchain.** Every cargo command runs through a Makefile target,
  which passes `--locked`; scripts call make, never cargo.
  `Cargo.lock` is committed. `rust-toolchain.toml` moves with the
  pinned Verus release, and zig equals the ghostty pin's
  `.minimum_zig_version`. Nightly exists only for cargo-fuzz and
  Miri; agents do not install it (docs/build.md, "The toolchain").
- **Platforms.** ko builds and is verified on macOS and Linux;
  `ko_client` also builds for iOS, as a library. Each OS call that
  differs has its two halves in `ko_sys`, behind `cfg(target_os)`.
  Only the cases of docs/build.md, "Platforms", branch on the
  platform outside `ko_sys`.
- **Dependencies.** A new direct crate, or a new feature that adds
  packages, is a decision for the user, with the cost of the
  hand-written alternative in the request; `scripts/crates.txt` lists
  every package. No async runtime and no crate that needs one
  (`tokio`, `hyper`, `mio`, `futures`, `async-std`, `smol`), and no
  `async fn` in ko's code. `proptest` and `loom` are
  dev-dependencies.
- **Formatting and lints.** `cargo fmt` and `cargo clippy
  --all-targets -- -D warnings` are clean. The CLI writes through
  `writeln!` on a locked stream, never the print macros. A reader of
  untrusted bytes also denies `clippy::indexing_slicing` and
  `clippy::arithmetic_side_effects` (docs/verification.md, "Lint").
- **The command line is a contract** with `ko_e2e/`, `bench/`,
  `share/`, `koa/`, `webview/` and Kido.app. A long option is
  `--name`. clap's derive generates `--help` and the usage errors:
  the doc comment on each command and argument is its help text. A
  usage error exits 124. `ko api`'s flags, exit codes and output are
  the contract with the agent extension (docs/design-koa.md,
  "Extension boundary and identity").

Conventions:

- **No panics in library code.** A library function returns `Result`.
  `unwrap`, `expect`, `panic!`, indexing on untrusted lengths and
  unchecked arithmetic on wire values do not occur outside tests and
  `build.rs`. The release profile sets `panic = "abort"` and
  `overflow-checks = true`: a panic is a bug.
- **Errors.** `std::io::Error` carries an OS error and propagates with
  `?`. If callers distinguish cases, the module defines an enum and
  implements `Display` manually. No `anyhow`, `thiserror` or
  `Box<dyn Error>`. A crate's error becomes ko's own error at the
  edge that received it. A command body in `ko/src/main.rs` prints a
  failure as `ko <name>: <message>` and returns 1.
- **Visibility is the interface.** An item is `pub` only when another
  crate uses it, and `pub(crate)` only when another module uses it.
  `lib.rs` lists modules and re-exports nothing. rustc does not
  report an unused `pub` item of a library, so review checks each
  export.
- **Tests** are `#[cfg(test)] mod tests` at the bottom of the file
  under test. Expectations are `assert_eq!` on values or strings.
  Property tests use proptest in the same module. No unit test execs
  the `ko` binary. A test starts a process only through
  `ko_sys::spawn::program`, and a test that closes a peer waits, with
  a deadline, until the other end sees the hangup
  (docs/verification.md, "Unit tests").
- **The e2e suite** is `ko_e2e/` (docs/verification.md, "The e2e
  suite"). A test never runs make or cargo. It reads like
  command-line use: a step that a `ko` command can do runs it through
  `Server::ko` or `run_ko` and asserts stdout, stderr and the exit
  code; raw requests stay only for HTTP framing, exact statuses,
  hostile input and polling loops. Each child gets an explicit
  environment (`Env::Only`, a private `HOME`); the test process never
  sets its own. State directories are under `/tmp`. Every wait polls
  with a deadline of 5 s; lint refuses `thread::sleep`. A test that
  needs a host runs only under its `KO_E2E_*` variable, and then a
  missing host facility is a failure, not a skip. A lower
  `E2E_THREADS` does not fix a test that fails at 64: that test has a
  race or does too much work.
- **Verus.** docs/verification.md, "Verus", lists the verified
  modules (`make verus`). Specs and proofs are in `verus!{}` beside
  the code. `#[verifier::external_body]` and
  `external_fn_specification` occur only in the trusted base that it
  names, each with an `// Assumes:` comment that names its
  assumption, and no `ensures` beyond that comment. No `assume` and
  no `admit` occur. Verification takes at most 120 s.
- **Derives.** Every type derives `Debug`. Derive `Clone`, `Copy`,
  `PartialEq` and `Eq` where the type is a value; `PartialOrd` and
  `Ord` only where the order has a meaning; `Default` only when every
  field has a meaningful default; `Hash` only for a map key.
- **Unsafe.** `unsafe` occurs only in the modules that docs/build.md,
  "The crates", names; every other crate and module denies it. Each
  block has a `// SAFETY:` line that names the invariant. A safe
  wrapper takes typed arguments and returns `Result`. Descriptors are
  `OwnedFd` and `BorrowedFd`; no raw descriptor crosses a module
  boundary. A signal handler only sets its pending flag and writes
  its pipe. A callback from libghostty-vt never unwinds and never
  calls back into the terminal.
- **JSON.** serde derives every codec; `ko_wire::protocol` owns the
  wire types, and every one derives `JsonSchema`. Do not write a
  codec by hand or walk a `serde_json::Value`. Every untrusted body
  and WebSocket message decodes through `protocol::decode`; catch a
  decode error only at an untrusted edge. A new wire type follows the
  shapes of docs/design-ko.md, "Crates" ("The JSON shapes").
- **Routes.** `ko_wire::api` declares every route in one `routes!`
  block (docs/design-ko.md, "Crates"). A parameter type implements
  `Param` and holds its own validation. `router.rs` matches `Request`
  exhaustively. To add a route: add its block with its `///` doc, add
  the arm in `router.rs`, then run `make schemas`; lint fails when a
  generated file differs. The agent extension takes its shapes from
  `webview/ko-api.d.ts` and writes none by hand.
- **HTTP.** `ko_wire::http` is the only code that reads or writes
  HTTP framing, for the server and for the client.
- **The view write path.** Only `ko_server::conn` writes a
  connection's descriptor (docs/design-ko.md, "Views and flow
  control").
- **Signals.** A signal goes only through the one signal module of
  its language, and lint refuses a signal call elsewhere; in Rust
  that is `ko_sys/src/pid/desktop.rs`, whose types hold the checks
  (docs/design-ko.md, "Signals"; "No signal to a pid from untrusted
  input" below).
- **Syscalls.** Every own libc call that can return `EINTR` goes
  through `ko_sys::retry`. An `EINTR` from the loop's wait is a turn
  with no events. A read of zero bytes is the end; `WouldBlock` is
  "not ready". No call relies on `SA_RESTART`. Between `fork` and
  `execve` the child calls only async-signal-safe functions on memory
  prepared before the fork.
- **The loop.** Every ko process is one thread on `ko_sys::event`,
  except for the terminal client's mirror compressors and the threads
  of `ko_client::ffi` (docs/design-ko.md, "The terminal client";
  docs/design-app.md, "One ko client"). Signals reach the loop only
  through the self-pipe of `ko_sys::signal`, one `Signals` per
  process. Back-pressure is the interest. The owner matches on the
  ready tokens and the due timers and calls its own handlers with
  `&mut self`: no callback is registered with the loop, and no
  `Rc<RefCell<..>>` exists. A request that waits is a waiter in
  `State` and a timer of the loop, never a thread (docs/design-ko.md,
  "The loop rule").
- **The C ABI.** The header comment of
  `ko_client/include/ko_client.h` is the contract. A new exported
  function goes into `ko_client.h`, `ffi.rs` and `exports.txt`
  together (docs/build.md, "The ko_client xcframework").
- **Time.** `Mono` is nanoseconds of `CLOCK_UPTIME_RAW` on macOS and
  of `CLOCK_MONOTONIC` on Linux. The loop's deadlines are
  `std::time::Instant`. Timeouts are `Duration` arguments, not statics.
- **Environment.** Read the environment at the edge
  (`ko_server/src/config.rs`, `ko_wire/src/local.rs`,
  `ko/src/main.rs`) and pass its values as arguments. Tests pass a
  temporary directory and never set a variable of their own process.
- **Build scripts** never track the git index (docs/build.md, "The
  installed layout").
- **One Ghostty.** `third_party/ghostty` is the one Ghostty checkout
  of ko and Kido.app. A pin bump moves both: it passes ko's
  verification and the app's build and tests, regenerates
  `ko_vt_sys/src/bindings.rs` (`make bindgen`) in the same commit,
  and is a coordinated release of ko and Kido.app. Before a commit or
  a force-push in the fork's stack, read its rules in docs/build.md,
  "The Ghostty fork".
- **Fuzz targets.** A target calls one function of a library crate,
  and that crate has a `#[test]` that replays the target's corpus, or
  fixed cases, through the same function on stable. A model in a
  target never reuses the formula of the code under test. Only
  `fuzz/` reads `KO_FUZZ_*` (docs/verification.md, "Fuzzing").

**koa.** Follow [docs/design-koa.md](docs/design-koa.md) for the
harness boundary, page, extension, subagents and jobs.

## The server

A server is its state directory, and `--server DIR` is one option of
the whole command line (docs/design-ko.md, "Lifecycle and the command
line"). Inside a pane, every `ko` command but the terminal client
sends `$KO_PANE` and `$KO_PANE_TOKEN` as the `Ko-Pane` and
`Ko-Pane-Token` headers to the pane's own server only, and a request
without them is the user (docs/protocol.md, section 1). ko has no
caller otherwise: `POST /panes` takes its parent in the body.

Read the doc of an area before you change it. The rules that a change
breaks most easily:

- **Runtimes** (docs/design-runtimes.md). A connection's `Origin`
  comes from the listener that accepted it. On a runtime connection
  the user does not exist: every request acts as a live pane of that
  runtime, with its token, and a route that the runtime gate does not
  name is refused. A visit (`ko run`) is a connection; its end is the
  end of that connection, never a message or a process name. The
  visit's token dies with the visit; the pane's own token acts only
  on the host socket. A pane token never appears in an argv. An exec
  session's command gets no caller or server environment. The server
  signals only a child that it spawned. In a runtime, `ko enter
  --page` does not `exec`. The `command` kind is test-only. The
  container and podman kinds stop and delete only the container
  `ko-<tag>` that they created, never a `from.container`; their
  cleanup children never get `SIGTERM`; ko never removes a runtime's
  `io/`. The podman kind runs only on Linux.
- **Native agent status** (docs/design-program-status.md, "Sources"
  and "The record set"). Only OSC 7501 root apps `koa`, `pi` and
  `claude-code` identify agent panes, and only while the foreground
  that reported the root is still the foreground. `Kind::is_agent` is
  the one test of an agent pane; `ko prompt` and its routes use it
  with the pane's death, and never fall back to the caller or the
  focused pane. Pane variables supply identity, never detection:
  `koa.session`, `koa.name` and `koa.activity` are trusted only while
  the pane has a root with `app=koa`, `ssh.dest` and `ssh.args` only
  while the foreground is `ssh`. Only `ko_client`'s `Model::place`
  reads `koa.runtime`, under the same rule; nothing reads the generic
  `ko.runtime` (docs/design-runtimes.md, "Clients").
- **Panes and the sweep** (docs/design.md, "Who is authoritative for
  what" and "Window lifecycle"). The row is the whole record: ko
  keeps nothing after a pane goes, and ko has no runs. The sweep
  reads the pane rows, never a process or pi evidence. Every removal
  takes the pane's descendants in the same change; the server owns
  that cascade. A helper pane that a program creates over itself gets
  the program's pane as its immutable `parent`, and `close: on_exit`
  only when the program reads its dead screen, such as koa's
  Control-G editor float. The parent edge decides only a child's
  lifetime, not its place.
- **Messages** (docs/protocol.md, section 7, "Messages"). A message
  is enqueued once for each `(pane, id)`; a repeat answers from the
  original. The queue drops with its pane, and nothing tells its
  senders. The server never reads a message's kind or text.
- **Shell integrations** (docs/design.md, "Priming a local shell").
  Keep the two encodings, of the command line and of the OSC 7
  report, as that section gives them. `share/ko/zsh/integration.zsh`
  must not name a local `status`; the local is called `ret`.

## Proved modules

Verus is ko's one specification ("Verus" under "Rust").

**The ring indices are sequentially consistent.** The ring header's
loads and stores are `SeqCst`: under acquire/release a wakeup is
lost, and the proof assumes the one interleaving that only `seq_cst`
gives. Lint refuses any other `Ordering` in `ko_pane`, `ko_pane_wire`
and `ko_server`, except in the loom model (docs/verification.md,
"loom").

## Tests

docs/verification.md describes every check, and README.md,
"Development", lists the make targets. Agents use `make checks`
(`DRY=1` prints the plan), `make test`, `make e2e E2E=name`, `make
cargo ARGS='test -p ko_server'`, `make lint`, `make schemas` and
`make prompts`. Kido.app has its own checks in `app/`
(docs/design-app.md, "Testing").

**GUI test hosts run only in the VM.** Locally, nothing in a check
starts Kido.app or an XCTest host on the user's Mac: it would open
windows and take focus. The app's test targets run their tests in
the visual-test VM through `app/scripts/guest-test.sh` (docs/build.md,
"The visual-test VM"), and a new target that launches the app uses
the same runner. Only CI passes `GUEST=0`; an agent never does. koa's
page visual checks start no app: they run only on the host.

**Visual snapshots belong to the guest.** Never record snapshots on
the host. A visual test never asserts a position that AppKit decides:
it reads the live view or checks the rule.

**Record the snapshots once, at the end.** A visual run costs
minutes, whatever the number of tests. A unit that is a whole feature
records after the last code change, after the review findings are
applied, before the final `scripts/checks.sh`. A feature with several
units records for the whole feature, at its end, after the user
approves the closing demo ("Demos"), with one run of the full visual
stage; none of its units records. The final `scripts/checks.sh` of
such a unit still runs the visual stage: a snapshot difference in a
view that the feature changes is expected, and the manager lists each
one in its report; an assertion failure, an error, or a difference in
a view that the feature does not change is a fault. Before the
recording, the page or the view is checked through its DOM and unit
tests, the mockup and named visual runs without `RECORD`. A
difference that the manager finds in the recorded snapshots goes back
in one batch, and only the tests that batch changes are recorded
again. The trivial track records its own few tests.

**Which verification.** Agents verify a unit with `scripts/checks.sh`
(`make checks`; `BASE=ref` sets the base), which selects the checks
from the paths that the unit changed and stops at the first failing
stage (docs/verification.md, "make verify"). A small unit narrows the
visual stage to the tests that it changed with
`KO_CHECKS_VISUAL="Class/test ..."`. Full `make verify` runs on CI,
on Ubuntu and macOS for every push and PR. A release, a move of the
Ghostty pin and a rebase with resolved conflicts also run full `make
verify` and the app's full `make visual`. Agents run `make fuzz` only
when the user asks; long fuzz runs occur only in CI.

**Test speed.** Tests stay very fast, because fast tests give fast
iterations. A change that makes a stage slower needs a reason
(docs/verification.md, "Test speed").

- Wait for the event, not for a time. A test that only waits longer
  than necessary is a defect.
- Do not add an absence check where a positive assertion shows the
  same fact.
- Shorten a product timer through the server's knobs or its
  configuration file. Put cases that need the same setup in one e2e
  test, on one server.
- Test pure logic in a unit test, not through a server.
- A TypeScript fixture waits for a gate of the test action, not for
  elapsed time.
- A test earns its time. Do not keep a test that repeats another
  test, the prompt snapshot or the compiler, or that only repeats a
  constant or a one-line function.

**Prefer e2e tests.** Use `ko_e2e/` to test behaviour that a user or
agent can observe through the binary: a subcommand's output, exit
code, and effects on the server or its state. Unit tests check pure
logic that e2e cannot reach or test precisely: parsers, formats and
ordering.

**Reproducing a CI-only failure.** Use `make ci-like`
(docs/verification.md, "Reproducing a CI-only failure"). Use
contention for one named failure, not a whole suite. Never saturate
the host's cores: other agents work in parallel.

**Fuzzing.** A bug that a fuzzer finds gets a regression test with
that case: the explicit input or operation list, not a seed. A corpus
changes only through `make fuzz MERGE=1`, and only with a code change
that needs the new inputs. A test that pins a libghostty-vt bug fails
when the bug is fixed, so the workaround for it can be removed. Many
tests have a comment that identifies their check or their important
assertion. Before you weaken or simplify such a test, read its
comment.

## Review

A reviewer checks the change against "Code rules", "Rust" and
"Tests" above. Read each rule and look for its fault in the diff: a
rule alone does not find a fault. A reviewer reports each finding
with the file and line, the fault, and a fix. It does not edit files.

**Simplify reviewers** use the `simplify` skill
(`~/.pi/agent/skills/simplify/SKILL.md`). Each takes one angle of its
Phase 1: reuse, simplification, efficiency or altitude. A reviewer
does only Phase 1 and reports its findings; it does not apply them.

**The correctness reviewer** looks for bugs, not style. It traces
each user action and each input end to end, with real event
sequences: keys, mouse, resize, attach, detach and reconnect. It
checks each conversion of coordinates and units: cells and pixels,
bytes and lines, offsets, seconds and nanoseconds, 0-based and
1-based. It checks that each test can fail: a test must not copy the
production formula, and a fake must not accept every input. It
compares each use of a protocol with its contract: docs/protocol.md,
the header of a C API, `share/ko/openapi.json`.

**The modules reviewer** checks each crate and module that the change
touches: "Visibility is the interface"; the module is self-contained
and consistent, so a module that exports a type also exports the
functions that construct and use it (a module that is only a set of
types is the exception); the module has one purpose, and a second
purpose needs a clear reason.

## Working here as a spawned agent

These rules apply to every agent in this repo: the top-level session,
the manager of a unit of work, and the implementers, investigators
and reviewers that a manager spawns. A brief names your role and does
not repeat these rules. Your role limits what you do: an implementer,
an investigator or a reviewer does its task itself, spawns no
subagents and makes no git writes. A reviewer is read-only. A manager
delegates as its brief says and does not write code.

- **The top-level session orchestrates.** It plans the work, gives
  each unit to one manager and creates the unit's worktree. It is the
  one integrator: only it commits, merges and pushes, and only it
  moves a submodule pin. It never runs test suites, builds or other
  long blocking commands itself, so it stays free to answer the user.
  When verification is missing after a demo or a late edit, it sends
  the work back to the manager. A verified unit that rebases onto
  `main` without conflicts is pushed at once, and CI checks the
  combination; only a rebase whose conflicts the session resolved
  goes back to the manager for a check. The session confirms the
  commit on `origin/main` before it stops the unit's agents and
  removes the worktree, each a separate step, never in parallel with
  the commit. macOS and Linux are both first-class: a failure on
  either CI runner gets a unit, and a failure that occurs only on
  Linux is reproduced with `scripts/ci-like.sh`. The session reads
  CI's result for each head that it pushes.
- **`main` stays installable at any time.** Work that breaks something
  that works on `main`, even for a time between two units of one plan,
  lives on a branch until it is whole; the top-level session pushes
  the branch, so CI runs on it, and merges it into `main` when an
  install of it breaks nothing. A feature with several units lands
  on such a branch and merges into `main` whole, after the user
  approves its closing demo ("Demos").
- **Models.** Name a model by its fully qualified name in every
  `spawn_agent` call without `resume_from`: without `model`, the
  agent takes the caller's model. A `resume_from`, also with `fork`,
  and a `message_agent` that revives an ended agent keep the model
  and thinking level of the saved session; name a model only to
  change it.
  - A manager: `claude-bridge/claude-opus-5-5`.
  - An implementer, a builder, and investigation or reproduction
    work: `openai-codex/gpt-6.2-sol:low`.
  - Every reviewer (the four simplify reviewers, the correctness
    reviewer and the modules reviewer):
    `openai-codex/gpt-6.3-astra:medium`.
  - The planner of a unit: `openai-codex/gpt-6.3-astra`.
  - Design work (a plan in `plans/`, a design in `docs/`):
    `claude-bridge/claude-fable-5-2`, never Sol. Fable also takes a
    complex task or review when the user asks for it.
- **Size the process to what the change is for,** not to its line
  count. A finding outside the request (a defect seen on the way, a
  reviewer's idea) goes to the user as a follow-up item, not into the
  same unit.
  - Local tooling (the pi extensions in `.pi/`, a script that only
    agents use, a brief, a plan or other prose) gets one agent, a
    quick check such as `scripts/lint.sh` (`scripts/lint.sh docs` for
    prose alone), and no tests, reviewers or full verification.
  - The small track, for a small product change (one behaviour, a few
    files): no planner, one implementer and one correctness reviewer,
    and the manager says that it chose it. Its final check narrows
    visual with `KO_CHECKS_VISUAL`.
  - The trivial track, for a trivial visual change (a colour, a
    spacing, a font or a text, with an exact rule from
    `@kido-app-design` in the brief): no manager, no planner and no
    reviewer. The top-level session spawns one implementer in the
    quick worktree ("Worktrees"). It makes the change, runs the tests
    of the package that it changed, records only the affected visual
    tests (`make -C app visual ONLY="<class>[/<test>] ..."
    RECORD=1`) with no run without `RECORD` before it, because a
    recording costs the same and `git diff` shows its differences,
    opens the changed snapshots and reports. It does not run
    `scripts/checks.sh`, `ko-test` or the full visual stage; CI runs
    the rest.
  - The MVP track, only when the user asks for it by name: one
    implementer on `claude-bridge/claude-opus-5-5` writes the code in
    its own worktree, with no tests, no reviewers and no manager,
    runs one smoke test of the real flow and tells the user how to
    try it. An MVP is never merged. The user can promote it to a
    normal unit, which adds the reviews and the tests that it needs.
- **A koa unit** changes only `koa/`. Its manager and implementers
  follow `docs/dev-koa.md` for building, testing and verification,
  and run only the checks that it names. The rules below that name
  `make lint`, `scripts/checks.sh` or the app's visual tests do not
  apply to a koa unit.
- **Approval for new unsafe code and new routes.** Before an
  implementer writes a new `unsafe` block, `unsafe fn`, `unsafe impl`
  or `unsafe extern`, or adds a route to the `routes!` block, the
  manager sends its shape and its reason to the top-level session and
  waits for approval. The top-level session reviews it and asks the
  user when it is not sure. Moving or narrowing existing unsafe code
  needs no approval.
- **One manager for each unit of work.** The manager does not write
  code. Its steps:
  1. For a fix or a feature that is not trivial, it first spawns one
     read-only planner; a trivial change goes to the implementer
     directly. The planner reads the code path end to end and reports
     one design: the rule for each part, the existing abstractions
     that the change extends or replaces ("A feature fits the
     model"), each place that dispatches on them, what to delete, and
     the tests: for a fix whose cause is not clear from the code, the
     tests that must fail first; for a feature, tests that only pass
     ("Verify what you touched"). It names each place to change as
     file and line, with the shape of the new code (the types, the
     signatures, the match arms), so the implementer does not explore
     the code again. The manager checks the design against the code,
     then spawns one implementer with it. For a big feature, the
     planner stays alive as an advisor, named in the brief; a manager
     stops the planner of its one unit with the implementer. For a
     feature with several units, the top-level session spawns the
     planner, which designs the whole feature before a manager exists
     and advises every unit; the top-level session stops it after the
     feature merges into `main`. The planner and the design agent
     (`@kido-app-design`) are the advisors: the manager and its
     implementers ask them directly with `message_agent`. A question
     that the plan and the design notes do not answer goes to an
     advisor; no agent invents the answer. The planner stays
     read-only, answers only, and reports a change of the design to
     the manager.
  2. When the change builds and its new tests pass, the implementer
     reports, before any full verification. The manager itself writes
     the docs that the change needs, in `docs/`, this file and
     READMEs. The implementer reports the facts that the docs need
     and never writes them, so a smart model writes every doc.
  3. The manager spawns the four read-only reviewers of a simplify
     pass, one angle each, one correctness reviewer and one modules
     reviewer, so that review has fresh context. They review the code
     and the docs ("Review"). Review does not wait for the full
     verification: that runs once, after the findings are applied.
  4. The manager merges their findings, decides which to apply, and
     changes the docs that the findings affect.
  5. It gives the findings to apply to the same implementer with
     `message_agent`, which keeps its context. The implementer's
     final verification runs after the last docs edit, because
     `scripts/lint.sh` checks the references in the docs.
  6. The manager reads the diff of every fix itself before it hands
     the fix back or starts a demo. For a visual change, it opens the
     images of the changed views (the recorded snapshots, or the
     output of the named visual runs), crops and zooms the affected
     area, and compares it with the reference state (windowed and
     fullscreen, light and dark) for seams, missing or extra lines
     and steps. The implementer's own inspection is not sufficient.
     It sends the key light and dark screenshots of a UI change
     directly to the design agent for approval; only a question that
     needs the user goes to the top-level session. The user must
     never be the first to find a visible bug in a demo.
  7. It owns the final verification. It reports to the top-level
     session: the result of the verification, and each finding with
     the reason it was applied or rejected. Then it stops the
     implementer.
- **Subagents.** Only a manager spawns subagents, for its own unit:
  its implementer, its reviewers, and parallel workers only when the
  work has a real parallelization opportunity. The one exception is
  the planner of a feature with several units (step 1). By default
  one implementer edits the code in the unit's worktree and builds in
  its normal `target/`. Implementers that run in parallel each get
  their own worktree. Read-only reviewers and researchers can share a
  checkout.
- **Mockups.** When the work follows a mockup, the implementer adds
  visual snapshot tests for every state of the mockup; tests that
  only read state or frames are not sufficient. The manager reads the
  image of each state, compares it with the screenshots of the
  mockup's states and sends every difference to the implementer. The
  work is not complete until the images agree with the mockup; their
  recording follows "Record the snapshots once, at the end".
- **Demos.** The user can ask for an interim demo of a committed
  unit. The final approval of a feature is the closing demo of its
  whole branch. A demo runs through `async_bash` with `service:
  true`, not under `quiet-limit`: it runs until the user closes it,
  and no one stops it. A demo that exits was closed by the user:
  never start it again on your own, attached or detached. Start it
  again only when asked. A crash is a new crash
  report for the demo's pid in `~/Library/Logs/DiagnosticReports` or
  a crash or panic in the lines of the demo's pid in
  `~/Library/Logs/Kido/app.log` (docs/design-app.md, "The log").
  Report a crash.
- **No git writes.** Do not commit, push, reset, add, checkout or
  stash. Leave work uncommitted. Never use `git stash`. In a subagent
  (its session has its own `koa.edge` entry),
  `.pi/extensions/no-git-writes` guards bash tool calls. The one
  exception is the Ghostty fork stack: `git -C` with the absolute
  path of a worktree's `third_party/ghostty` may rebase and commit
  there, but never push or tag.
- **Other agents' uncommitted changes are expected.** Work runs in
  parallel. The brief identifies your files. Do not revert, clean or
  fix anything outside those files. Report it instead.
- **You are inside the user's live ko server.** Every command runs
  against the pane's own server unless `--server` names another. `ko
  kill-server` without `--server DIR` and your own scratch directory
  kills the user's server. Start every test server on its own state
  directory under `/tmp`. Never touch the running demo or the user's
  servers.
- **Worktrees.** Each unit works in its own worktree
  `~/Workspace/kido-<unit>`, which the top-level session creates
  (`git worktree add --detach`, with the built GhosttyKit of the pin
  cloned for a unit that does not change Ghostty) and removes only
  after every agent that ran in it has stopped. Agents start in that
  worktree and stay there. A unit that runs app targets first runs
  `make build` under `scripts/quiet-limit 600`. The quick worktree
  `~/Workspace/kido-quick` is permanent; the top-level session resets
  it to `origin/main` before each trivial unit (docs/build.md,
  "Worktrees").
- **Every wait has a deadline.** Do not poll without a deadline in
  code or your shell. A build or test run that can take more than 10
  seconds runs through `async_bash` under `scripts/quiet-limit 60 --
  <command>`, which ends the command and exits 124 when it prints
  nothing for 60 seconds. The one exception is the cold GhosttyKit
  build, `app/scripts/build-ghosttykit.sh`, which runs under
  `scripts/quiet-limit 600` because it does not print progress. Read
  the run's log while it runs, and stop it with `stop_async_bash`
  when it is stuck. While a background run works, end your turn; do
  not block on `sleep`. Continue when its notice arrives.
- **No signal to a pid from untrusted input.** No code, test, fuzzer
  or script gives a pid from fuzzed, synthetic or untrusted input to
  a signal call. A signal goes only through the one signal module of
  its language ("Signals" under "Rust"), whose types refuse such
  pids. A test checks the validation. It never sends a signal to
  prove it. When you change a fuzz target or a kill path, use grep to
  examine the kill paths.
- **Fast gates first.** After every edit, before it reports or runs
  `scripts/checks.sh`, an implementer runs the fast gates of what it
  changed: `make lint` (a koa unit: `docs/dev-koa.md`). A slow stage
  never runs on a tree that fails a fast gate.
- **Verify what you touched; CI runs the whole.** If a bug's cause is
  not clear from the code, write the test first. This includes a
  race, a flake, or an incorrect assumption about libghostty-vt, pi
  or Claude Code. Watch the test fail. Quote that failure. A simple
  fix or a feature needs tests that only pass. Test in proportion to
  the change: for a trivial change (a character of spacing, a word of
  text), update the expected strings that it breaks and add no new
  tests. Make sure that each test checks the intended behaviour:
  assert the specific effect of the change, not a fact that is also
  true without it. For timing, races, deduplication or polling,
  assert the result that a defect would change. Do not break the code
  to prove that a test can fail.

  Batch the work and verify once at the end. Make all edits without
  intermediate suite runs: no repeated `make test`, `make verify` or
  the app's `make visual-fast` while you iterate. Run only the
  specific tests that you add or change. After the last edit, and
  after the review findings are applied and the last docs edit, run
  `scripts/checks.sh` once ("Which verification"). Do not also run
  the top-level `make test`, `make e2e` or `make verify`. Report
  PASS/FAIL/SKIP as printed. An unrelated failure gets one run of
  that test alone, not a suite rerun. If a failure is in a file you
  do not own, report it. Do not fix it.

  The visual tests run in one shared VM, which serialises runs, so
  every visual run of one unit delays the others. While you iterate,
  run only the named tests that your change affects (`make -C app
  visual ONLY="<Class>/<test> ..."`), never a whole class. When the
  recording is due, record only those (`RECORD=1` with `ONLY`). A
  whole class runs at most once, at the end. The full visual stage
  runs only through the final `scripts/checks.sh`. A whole suite,
  class or stage never runs again: after a failure and its fix, only
  the failing tests and the tests that the fix touches run, by name.
  A manager states in its report how many visual runs the unit made,
  and the reason for each run of a whole class or stage beyond the
  one at the end. Revert a snapshot that a run rewrote without an
  intended change (identical, or not the unit's change) before the
  report.
- **No repeated test runs.** A test runs again only after a change
  that can change its result. Do not run the same test or suite on
  the same code again, alone or in a loop, to reproduce a failure, to
  learn whether it was a flake, or to verify a fix. A fix is verified
  by a test that fails before it and passes after it.
- **Updating tests has a time box of 15 minutes.** A unit spends at
  most 15 minutes on updates to existing tests (fixtures, waits,
  expected strings, snapshot recordings) after its change works. When
  the time is used, stop and report what is left and why. The manager
  sends the report to the top-level session, which decides: re-record
  with a list of reasons, defer, or change the test design. A test
  that costs more to update than the change is a test-design problem
  for the user, not for the unit.
- **A flake has a time box of 5 minutes, and no loops.** When a test
  fails only sometimes, find the cause from the failure itself: its
  output, the logs and the test's waits. First suspect the test: a
  race in its waits, a read that discards what it waits for later, a
  wall-clock bound. When the output does not show the cause, add the
  diagnostics that would show it next time. A fix is verified by a
  test that forces the bad order and fails before the fix, not by
  repeated runs. A flaky test is rewritten to wait for the event, or
  dropped if it repeats another test. When the cause is a class of
  fault, such as an inherited descriptor, fix the class once, not
  each test. When the 5 minutes end without a cause, report the
  failure and the best hypothesis, and stop. The manager or the user
  decides on more work. A fuzz run or a long property-test run that
  an agent starts has the same time box of 5 minutes.
- **Your last message is your report. Keep it under 4000 characters**.
  Start with what you built and the pre-fix failures. A subagent
  reports once for each unit, or when it is blocked, and sends no
  progress messages.

## Releasing

ko, koa, kodiff, kow and Kido.app ship from `main`, each with its own
formula and tags (docs/release.md). ko, ko-bin and Kido.app do not
ship koa or kodiff. `/release` (`.pi/prompts/release.md`) is the
whole sequence for an agent: Kido.app first when the schemas or the
Ghostty pin changed, then ko, koa and kodiff when they changed, and
kow last, because kow pins the ko and koa releases that it installs.
After the change is on `main`, run `scripts/release.sh
ko|koa|kodiff|kow VERSION`; `--dry-run` inspects its actions. It
requires HEAD equal to origin/main and green CI, and a removed or
renamed command (ko) or tool (koa) requires a minor bump. It never
runs `brew upgrade`.

## Commit style

Use one imperative sentence, usually with no prefix and no trailing
period. The body explains *why*, in hard-wrapped prose. For a subtle
change, it also explains why the test has that design. Use recent
history as the reference:

    Send a prompt as a paste, so its newlines survive
    Quitting an editor no longer flashes the row green
    A program that has taken the terminal is not a running job
    One status vocabulary for agents and shells
