# Code rules

The rules that a change can break, even if the change looks correct.
Read this file before you design, write or review code.
[test-rules.md](test-rules.md) holds the rules of the tests.

## All languages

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
  (docs/design-ko.md, "Signals"; AGENTS.md, "No signal to a pid from
  untrusted input").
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

**koa.** Follow [design-koa.md](design-koa.md) for the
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

## Approval

- **Approval for new unsafe code and new routes.** Before an
  implementer writes a new `unsafe` block, `unsafe fn`, `unsafe impl`
  or `unsafe extern`, or adds a route to the `routes!` block, the
  manager sends its shape and its reason to the top-level session and
  waits for approval. The top-level session reviews it and asks the
  user when it is not sure. Moving or narrowing existing unsafe code
  needs no approval.
