# Verifying Kido

This file describes the checks of ko: `make verify` and its stages,
the e2e suite and its harness, the loom models, the Verus proofs, the
fuzz targets, Miri, the view harness, CI and the Linux reproduction.
[test-rules.md](test-rules.md) holds the rules: which verification a unit runs,
test speed and the preference for e2e tests. [build.md](build.md)
describes the build. Kido.app's checks are in design-app.md,
"Testing".

## make verify

`make verify` runs `scripts/verify.sh`, which defines the stages,
their commands and the default list with its order: a scrubbed build,
the static Linux build, lint (`lint-rs` is lint without
`scripts/lint.sh`, `lint-sh` only that script), ko's cargo tests,
ko's e2e, the TypeScript suite (`ts`) and Verus. `STAGES=` selects
stages, and `E2E=client_` limits the e2e stage to the tests whose
names contain the text (a cargo test filter). `scripts/lint.sh docs`
runs only the doc reference and Markdown checks, with no build. The
stages that start Kido.app (`app`, `ko-test`, `visual`, limited by
`VISUAL_ONLY`) and the page visual stages of koa and kodiff are not
in the default list; `scripts/checks.sh` selects them. Every selected stage runs even after
a failure and prints PASS/FAIL/SKIP with its time, unless
`KO_FAIL_FAST=1`: then the first FAIL stops the loop and each
remaining stage prints SKIP.

Locally, a test that starts Kido.app or an XCTest host runs only in the
guest VM of docs/build.md, "The visual-test VM": the stages `app`,
`ko-test` and `visual` build on the host and run their tests there, so
verification never opens a window or takes focus on the developer's
Mac. The VM runs one test command at a time for all units. `GUEST=0`
on the app's make targets runs the tests on the host; only CI sets it.

`scripts/verify.sh` scrubs the environment: it unsets `KO_STATE_DIR`,
`KO_PANE`, `KO_SOCKET`, `KO_PANE_TOKEN` and every `KO_AGENT_*`, and
removes installed `share/ko/bin` entries from PATH, so the developer's
own pane does not enter the tests. The build, lint and ts stages need
Node 24 or newer; `KO_TS_TEST_REQUIRED=1`, which verify sets itself,
makes a missing node a failure.

`scripts/checks.sh` (`make checks`; `make checks DRY=1` or `--dry-run`
prints only the plan, `BASE=ref` sets the base) reads the paths that the unit changed (`git
diff --name-only` against the merge-base with the upstream branch or
`origin/main`, and the untracked files), finds the checks of each
path in the one table of the script, prints the plan and runs the
checks through `scripts/verify.sh`. A path that the table does not
name selects the full set except the path-specific `kow` stage
("The deployment"). The script sets `KO_FAIL_FAST=1`, so it stops at
the first failing stage. `KO_CHECKS_VISUAL` (test names as
`VISUAL_ONLY` takes them) replaces the computed visual selection.

## Lint

`make lint` runs `cargo fmt --check` with `rustfmt.toml`, `cargo
clippy --all-targets -- -D warnings` and `scripts/lint.sh`.
`[workspace.lints]` in `Cargo.toml` holds the denied lints;
`clippy.toml` permits `unwrap`, `expect`, `panic!`, indexing and the
print macros in tests. A reader of untrusted bytes (the frame, ring,
webview and OSC 7577 parsers of `ko_pane_wire`, the HTTP, WebSocket,
binary message and exec readers of `ko_wire`, `ko_server`'s
`pane_proc.rs` and `ws.rs`, `ko_pane`'s `io.rs`) also denies
`clippy::indexing_slicing` and `clippy::arithmetic_side_effects`.
`print_stdout` and `print_stderr` are denied: the CLI writes through
`writeln!` on a locked stream; only `ko_bench` and the fake ko allow
the macros.

`scripts/lint.sh` holds the repository's own checks. Those that
enforce a rule of code-rules.md:

- `scripts/crates.txt` lists every package of `Cargo.lock`, and lint
  compares the two.
- The signal calls: `libc::kill`, `killpg`, `nix::sys::signal` and a
  `kill` command outside `ko_sys/src/pid/desktop.rs`, the signal
  calls of `bench/` outside `signal_child`, and `process.kill(` in
  `koa/`, `kodiff/` and `webview/` outside their signal functions
  (design-ko.md, "Signals").
- Any `Ordering` but `SeqCst` in `ko_pane`, `ko_pane_wire` and
  `ko_server`, except in the loom model `ring/model.rs` ("loom").
- `thread::sleep` and `thread::park_timeout` in `ko_e2e/` ("The e2e
  suite", "Waits"), and `KO_FUZZ_*` outside `fuzz/` ("Fuzzing").
- The hash of the headers in the first line of
  `ko_vt_sys/src/bindings.rs`, the zig pin, the `quiche` patch and
  `make check-ko-tls` (build.md, "The toolchain").
- The generated schemas and `webview/ko-api.d.ts`: lint fails when a
  generated file differs (`make schemas` regenerates them).
- The doc references and the removed names (`scripts/lint-docs.py`,
  `scripts/lint-names.py`).

## Test speed

test-rules.md, "Test speed", holds the rules. `make verify` prints the
time of each stage on its PASS/FAIL line. A product timer is
shortened through the server's environment (design.md, "Knobs") or,
for the linger and the runtime idle, through the `server:` key of
the configuration file. The e2e suite runs all its tests at once, so
each server start costs the whole suite: cases that need the same
setup go in one test, on one server. An absence check waits for the
harness's quiet window, so it costs that window each time; a
positive assertion that shows the same fact costs nothing.
design-app.md, "Test speed", gives the app's visual targets.

## CI

CI (`.github/workflows/ci.yml`) runs on Ubuntu and macOS on every
push and PR: one `make verify` with the default stages, under
`KO_VERUS_REQUIRED=1`, `KO_E2E_HOST_SSH=1` and `E2E_THREADS=16`, then
the installed layout check (`make install PREFIX=$HOME/ko-install`,
`ko version` from it, and the `ko` shim executable under its
`share/ko/bin`), and koa's own install (`make -C koa install
PREFIX=$HOME/koa-install`, then its `koa --help`),
kodiff's (`make -C kodiff install PREFIX=$HOME/kodiff-install`,
then its `kodiff --help`), and koapp's (`make -C webview/app install
PREFIX=$HOME/koapp-install`, then its `koapp --version`, and `check`,
`schema` and `run` with and without `--ko-watch` on its installed
example, which together load each installed source and both native
binaries). Its `app` job builds Kido.app and runs the app's
`make test GUEST=0` and `make ko-test GUEST=0` on the runner (design-app.md, "Testing"), not `make
visual` (known-issues-app.md, "Visual tests do not run in CI"). When
`ko-test` fails there, the job uploads its `.xcresult`, which holds the
crash report of a test host that ended: `xcrun xcresulttool export
attachments` extracts it. Visual
snapshots are recorded and checked only in the guest, never on the host:
the host's macOS build is not the reference. `make visual` prints one
`visual: PHASE XmYs` line to stderr for the build, the VM wait, the
tests, the quit check and the total; `test` and `ko-test` print the
same lines without the quit check.

See [dev-koa.md](dev-koa.md#checks) for koa's checks and
[design-kodiff.md](design-kodiff.md#development-and-checks) for
kodiff's.

`scripts/main-watch.sh` watches main and reports each observed head's
CI. `/gh-watch` starts it through streamed `async_bash`.

The scheduled workflow `.github/workflows/ko-nightly.yml` runs each
fuzz target for 600 s in its own job, and `make miri`, and uploads a
finding. It never changes a corpus.

## Unit tests

Tests are `#[cfg(test)] mod tests` at the bottom of the file under
test. A test starts a process only through `ko_sys::spawn::program`,
which closes every descriptor but its targets and stderr in the
child: `POSIX_SPAWN_CLOEXEC_DEFAULT` on macOS,
`posix_spawn_file_actions_addclosefrom_np` above the targets on
Linux. On macOS, `UnixStream::pair` and `accept` set close-on-exec
only after they create the descriptor, so a `std::process::Command` in
another test thread can inherit it and keep a peer open. A test that
closes a peer waits, with a deadline, until the other end sees the
hangup: a `posix_spawn` in another thread holds every descriptor
until its child execs.

**The TLS tests** (`ko_client/src/wire/tests/tls.rs` and, for the
I/O thread, `ko_client/src/ffi/tests/tls.rs`) run a BoringSSL server
on `127.0.0.1` in the test process, in front of a scripted peer. They
make their certificates when they run (`wire/tls_certs.rs`, with
BoringSSL): Apple's verifier refuses a server certificate with a long
validity, so a committed certificate would expire. The test gives its
root to the client as an extra root, beside the system's roots; the
system's trust store never changes. On macOS every handshake goes
through the real SecTrust evaluation. A test-only gate holds the
trust worker until the test releases it, so the tests show a
handshake that completes on the worker's wake alone, a cancel and a
deadline that end a dial while the worker runs, another connection
on the same loop that progresses meanwhile, and a dial that is
dropped before its worker ends.

The QUIC driver's tests (`ko_client/src/wire/quic/tests.rs`) run a
`quiche` server in the test process on a UDP socket, with the same
certificates and trust gate: one signature for an accepted client,
the identity kind for a refused one, the TLS kind for a wrong root or
host name, a handshake that waits on the trust gate while the loop
handles the driver's timers, a stream that the peer does not read
beside one that completes, and a datagram kept whole across a
`WouldBlock` that a test-only switch forces: a UDP receiver drops
datagrams and gives the sender no back-pressure, so a real full
buffer cannot be made. The HTTP/3 tests (`wire/quic/tests/h3.rs`)
run a `quiche` HTTP/3 server in the process and drive the owner only
through the loop's events: a stream whose mailbox nobody reads
beside one that completes, then resumes at its exact offset; every
handle failed on `H3_NO_ERROR`, a paused one included; a cancel
during the join; a refused admission; an upload with its declared
length, a reader that gives too few or too many bytes, a cancel after
the first chunk, and a `STOP_SENDING` while the body is blocked by
flow control, after which the response still arrives and a sibling
stream completes. The I/O thread's in-process cases
(`ffi/tests/quic.rs`, without the variable below) show that a reset
ends only its own view, and the transport choice: a UDP socket that
drops every datagram puts the client on TCP within the limit and a
reconnect does not try UDP again, an open UDP path makes no TCP
connection, and a refused certificate over QUIC makes no TCP
connection. The migration cases use two ports on 127.0.0.1, because
macOS has no 127.0.0.2 without an alias: a view goes on across three
migrations with one CONNECT, one signature and its offsets in order,
and the fourth hint rejoins with no failure; a hint during the QUIC
handshake restarts it, a hint during a retry wait connects at once,
long before the pending retry (the test first lets the backoff grow),
a hint on TCP with the same local address does nothing, and a stopped client and a unix endpoint ignore hints; after
the I/O thread stalled past the idle timeout (the test holds its
command lock) and the server forgot the connection, the client
rejoins at once, with a hint or without one, and the view resumes at
its offset. A TCP hint with another local address is not tested,
because macOS cannot bind a second loopback address. The Caddy test
shows that a refused admission ends only its own view.

`ko_pane/tests/pane.rs` drives the `ko-pane` binary over a socketpair
and a ring. The `Server` SIGTERM test starts the `ko-pane` that `make
test` builds and names in `KO_PANE_EXE`.

**The view harness** (`ko_server/src/harness.rs`, a test module)
drives the real `State` and a real `ko-pane` through views with fast,
slow and stalled readers, resizes, resyncs, resumes, closes, EOF and a
crash. It compares every view's mirror, and a fresh snapshot, with
the pane's terminal. It runs 20 random cases under `cargo test`;
`PROPTEST_CASES` scales them.

## The TypeScript suite

See [dev-koa.md](dev-koa.md) for the TypeScript suite, fake ko, fake model and replay fixtures.

The repository's checks call the targets of `koa/`, `kodiff/`,
`webview/app/` and `webview/ui/`. `scripts/lint.sh` calls
`make -C koa lint`. The `ts` stage of `scripts/verify.sh` names the
commands of the suite.
The table of `scripts/checks.sh` selects the `ts` stage and the page
visual stages from the changed paths; a change of the shared UI or
the theme selects the checks of both koa and kodiff. CI runs the
`ts` stage and the installs of the "CI" section, and no page visual
stage.

In `ts`, `make -C koa typecheck test` checks the app runtime and runs
its ordinary tests. Then `make -C webview/app test-dashboard` checks
the dashboard page types and runs `dashboard-*.test.ts` in
`webview/app` and all tests under `webview/app/dashboard-services`
and `webview/app/tools`. The target prepares the app and UI packages
when run on its own. Add new ordinary app tests to the list in
`koa/scripts/test.sh`. Do not run the full app test target in `ts`:
it would repeat the ordinary tests.

`node webview/app/tools/page-check.mjs` is an optional check of the page
data stream in Playwright's WebKit, which has 6 connections for each
host: 4 app streams, 100 watches and writes beside a transaction, over
loopback. It prints the times.

`node webview/app/dashboard/check.mjs` is an optional check of the
dashboard's presentation in Playwright's WebKit. See
[Dashboard presentation](design-node-app.md#dashboard-presentation)
for the packages.

## The e2e suite

The e2e suite is `ko_e2e/`: one integration-test binary,
`ko_e2e/tests/e2e/main.rs`, with one module for each area, because
cargo runs test binaries one after another and the tests of one
binary in parallel. It is a workspace member outside
`default-members`, so `make test` does not run it. The suite drives
`build/ko/bin/ko`, which `make e2e` builds first; a test never runs
make or cargo.

Its second binary, `ko-fake` (`ko_e2e/fake/main.rs`), is the fake
program of the status and ssh tests: a test copies it under the name
it stands for (`ssh`, `ko-probe`), because macOS reports a `#!`
script's interpreter as its process name. A pane that runs `stty raw
-echo; exec cat` echoes the OSC 133 and OSC 7501 bytes that a test
sends as `text` input, so no fake agent exists. It also echoes the
terminal's kitty graphics reply (`ESC _ G i=N;OK`) back as a new
command that replaces image N, so a test sends graphics with `q=2`.

**Tests that need a host.** The ssh tests that use the host's sshd
run only with `KO_E2E_HOST_SSH=1`: sshd starts the real user's shell,
which reads that user's dotfiles whatever `HOME` the test sets; with
the variable set, a failed ssh probe or a missing zsh is a failure,
not a skip. The remote tests (`remote.rs`) and the ssh runtime tests
(`runtime_ssh.rs`) run under the same variable, with a private `sshd`
(`sshd.rs`: its own config, and host and client keys made once for
each process), so a test can refuse forwarding, lower `MaxSessions`
or need a key passphrase, and an `ssh` wrapper on the client's PATH
that adds `-F`. They never read the user's `~/.ssh`. CI sets the
variable on both runners; its step "Set up localhost SSH" starts sshd
and authorizes a key for localhost.

**The pages of the planner.** One test of `dashboard.rs` drives the real
apps of `website/shots/dashboard/planner` in Playwright's WebKit against a
real dashboard, and presses their buttons. It needs the packages of `koa/`
and the browser (`koa/node_modules/.bin/playwright install webkit`). CI
installs no browser, so the test is skipped there; everywhere else a
missing browser is a failure. `dashboard_shows_apps_in_frames` has the
same needs. It shows apps in the real page of the dashboard, through a
bridge that permits six open requests, as Kido.app does.

The container test (`container.rs`) runs only with
`KO_E2E_CONTAINER=1`, on a Mac where Apple's `container system
status` succeeds and the image `debian:trixie` is present: it runs
the aarch64 static ko of `build/ko/share/ko/linux/aarch64` in a
container and compares its `ko version` with the host's, and it
drives a `container` runtime through one server
(design-runtimes.md, "The container kind"). Its runtime name carries
the test's pid, so the container `ko-<name>` is its own, and a drop
guard deletes that container on every exit; it never touches another
container and pulls no image. It needs `make build-linux` first; with
the variable set, a missing layout or `container` CLI is a failure.
CI does not set it.

The HTTP/3 tests against a real Caddy (`ko_client/src/ffi/tests/quic.rs`)
run under the same variable, with the same rules: their own
container name, a drop guard that deletes only it, no pull, and a
failure for a missing `container` CLI, image or layout. They live in
`ko_client`, not in `ko_e2e`, because the CLI has no TLS endpoint
and the I/O thread that owns the QUIC connection is private to
`ko_client`; the test never runs `ko` on the host. Their image,
`ko-quic-test:debian13` (`debian:trixie` with Caddy from Caddy's
Debian repository and `supervisor`), is built once by
`scripts/build-quic-test-image.sh`, the only step that downloads.
Inside, supervisor runs the repository's static aarch64 ko, mounted
read-only from `build/ko/share/ko/linux/aarch64`, and Caddy with the
client authentication of kow's Caddyfile (the test cuts it out of
`kow/kow`) and `protocols h1 h2 h3`; the
test restarts or stops either one through `container exec
supervisorctl`. A test-only endpoint (`Endpoint::Fixed`) gives every
dial, the reconnects included, the container's address with the
server name of the test's certificate. They cover the TLS cases of
the TCP tests over HTTP/3, a refusal without `Ko-Protocol` and
`Ko-Vt` (426), 502 while ko is stopped, a revocation by restart, one
signature for each connection, and two views that resume at their
exact offsets, with no new snapshot, after a restart of Caddy; an
upload over HTTP/3, byte for byte, an early refusal (Caddy stops the
request direction with `H3_NO_ERROR` and still sends the 404), and a
cancel; and one migration of a view before the restart. One more
test, ignored until the image's Caddy uses quic-go v0.64.0 or later,
pins the server's stall after a NAT rebinding (design-ko.md, section
5); `--ignored` runs it.
`KO_E2E_CONTAINER=1 make cargo ARGS='test -p ko_client --features
tls quic'` runs them after `make build-linux`. The podman test (also in `container.rs`) runs
only with `KO_E2E_PODMAN=1`, on a Linux host with podman and the
image `docker.io/library/debian:trixie`: it drives a `podman` runtime
through one server with the host's static ko, under the same naming,
drop-guard and no-pull rules as the container test; with the variable
set, a missing `podman`, image or layout is a failure. CI sets it on
the Ubuntu runner only, after a pull of the image.

**How a test reads.** A test reads like command-line use: a step that
a `ko` command can do (`ko api`, `ko kill-server`, `ko version`) runs
that command through `Server::ko`, or `run_ko` without a started
server or with its own environment, and asserts its stdout, stderr
and exit code, with the request path written out at the call site.
Raw requests, written as literal bytes and parsed with httparse, stay
only for HTTP framing, exact statuses, hostile input and polling
loops. WebSocket views and clients use tungstenite's client role; the
hostile tests send raw frame bytes. The outer terminal's steps name
keys and text (`prefix("s")`, `line("echo abc")`, `contains`,
`gone`). Snapshots decode in the test process through
`ko_vt::Terminal::decode`.

**The outer terminal** (`outer.rs`) is a client test: an interactive
`/bin/sh` on a pty from `ko_sys::pty::spawn`, with job control off
(`set +m`; with it, bash 3.2's `setpgid` for the attach child can fail
with `EPERM`, and the client's tty read fails with `EIO`), and a
`ko_vt::Terminal` that gets every byte from the master and writes its
replies back, so the client's queries get a real terminal's answers.
An outer terminal without extended keys drops the kitty keyboard
query (`CSI ? u`) before the terminal sees it. The screen, the cursor
and the modes that the tests read change only outside synchronized
output (mode 2026), as a real terminal paints.

**Environment and state.** Each child gets an explicit environment
through `spawn::program`'s `Env::Only`, scrubbed as
`harness::test_env` does, with a private `HOME` and XDG directories;
the test process never sets its own environment. A server's private
`HOME` is its state directory, which `harness::start_with` gives an
empty `.zshrc`: without it, Debian's zsh-newuser-install menu blocks
a login zsh. State directories are under `/tmp`, for the 104-byte
socket path limit.

**Waits.** Every wait reads a socket or polls a condition with a
deadline of 5 s. `scripts/lint.sh` refuses `thread::sleep` and
`thread::park_timeout` in `ko_e2e/` except through its table of exact
statements; `harness.rs` holds the poll tick. The cargo feature `e2e`
of `ko_sys` holds the OS calls that only the suite needs
(`signal_descendant`, `Pid::parent`, `Pid::has_ended`,
`Pid::wait_exit`, `Signal::Stop`, `Signal::Cont`,
`fd::wait_readable`, `fd::wait_writable_within`), and only `ko_e2e`
enables it. A `Child` of the harness reaps its process under the lock
that its signals take, after a wait that keeps the zombie, so no
signal reaches a reaped pid.

**Threads.** `make e2e` runs the tests with
`--test-threads=$(E2E_THREADS)`. The default is 64, so on a
developer's Mac every test starts at once. CI sets 16: its runners
have 3 (macOS) and 4 (Ubuntu) cores, and at 64 the CPU work of all
tests at once exceeds the 5 s deadlines. A lower count does not fix a
test that fails at 64: that test has a race or does too much work.

`ko_e2e`'s `hostile.rs` is the only hostile-input check outside
cargo-fuzz: hostile input against a real `ko server`, with other
clients unaffected. `config.rs`'s `defaults_and_pane_environment`
runs `ko version` with fuzz variables set to junk.

## loom

`ko_pane_wire::ring::model` checks the ring's records and the wakeup
handshake on the real `Reader` and `Writer` under `--cfg loom`
(code-rules.md, "Proved modules"). The handshake between `head` and
`read` is a store-buffering pattern: each side stores its index, then
loads the other's. Under acquire/release, both loads can read the
stale values, and a wakeup is lost. The proof assumes one
interleaving, which only `seq_cst` gives, so the ring header's loads
and stores are `SeqCst`. `make test` runs the models in
`target/loom`. loom does not model a `SeqCst` access as sequentially
consistent, so the model puts a `fence(SeqCst)` beside each one (its
comment has the issue). The acquire/release twin of the wakeup model
is `#[should_panic]`. The models show the handshake on the Rust code:
`records_reach_the_reader_whole_and_in_order`,
`a_seq_cst_handshake_loses_no_wakeup`, and
`an_acquire_release_handshake_loses_a_wakeup` (`#[should_panic]`).

## Verus

`ko_pane_wire::ring`, `ko_pane_wire::frame::Req`,
`ko_server::delivery`, `ko_server::view`, `conn.rs`'s `Batch`,
the server's forward machine (`state/forward/machine.rs`), its
exec admission (`runtime/exec/admission.rs`), pane authority
(`ko_server::authority`), removal (`ko_server::removal`) and sweep
(`panes.rs`'s `sweep`), `ko_client::forward`, `ko_client::bounded`,
`ko_client::resume`,
`ko_client::handles`, `ko_client::links` and `connect.rs`'s
`Backoff` are verified with Verus (`make verus`, `scripts/verus.sh`, the pinned
release archive in `build/verus/<release>/`). A verified crate has
`[package.metadata.verus] verify = true` and builds with plain cargo,
because `verus!` erases the ghost code. Specs and proofs are in
`verus!{}` beside the code: `ring/spec.rs` (the log),
`ring/machine.rs` (the state machine and its invariant),
`ring/mark.rs` (the reader's log marks) and `ring/backend.rs` (the
trusted base). `cfg(verus_only)` guards only `use` statements.
`vstd` and `verus_state_machines_macros` are pinned with `=` to the
crates version of `scripts/verus.sh` (`scripts/lint.sh` compares
them). Inside `verus!`, Verus also proves that each index is in
bounds and that no arithmetic overflows.

**The trusted base.** `#[verifier::external_body]` and
`external_fn_specification` occur only in `ring/backend.rs`,
`delivery.rs`, `view.rs` and `conn.rs`. In `ring/backend.rs`: the
constructor of each role (`Backend::mint_reader`,
`Backend::mint_writer`), the mapping's creation (`create_handle`,
with no `ensures`), the capacity getter, the header word load and
store, the byte accessors, the pty read into the writer's bytes
(`Backend::read`, read(2)'s contract) and the opaque types that they
use. A record publishes only over payload bytes that were written. In
`delivery.rs`: the sink call (`hand_over`, with no contract), the
stamp counter's constructor (`mint_stamps`, one for each process,
with the opaque token `Bound` of the stamps that it handed out),
`bind_fresh`, which ties a stamp that `Bound` does not hold to its
ring's mark instance, and `exhausted` (the error value, with no
contract). The coordinator's `Panes` owns the one `Stamps`. Verus
proves that its stamps increase, never repeat and never wrap. In
`view.rs`: the WebSocket sends (`reject_ws`, `emit_marked`,
`emit_dead`, `emit_skipped`, `write_slice`) and the marker decode
(`resize_marker`). In `conn.rs`: `Output`'s `waiting`, `available`,
`close` and `send_batch` over the opaque `closed` and `waits`, and
`Header::new` (the record header). Each has an `// Assumes:` comment
that names its assumption. No `external_body` function has an
`ensures` that its body does not establish beyond that comment. No
`assume` and no `admit` occur.

The functions that `tokenized_state_machine!` generates are `pub`, so
everything that their contracts name is `pub`, and the ring's proof
modules allow `unreachable_pub`. rustfmt does not format the inside
of `verus!`.

**The delivery path.** `ko_server::delivery` (`Delivery`) owns the
pane's `Reader`, its snapshot queues, the delivered position and the
mint of every `Req` (a u64 serial; the `Req` is its low 32 bits). A
snapshot request's floor is the head that `request` loads. Its `wf`
keeps the delivered position at a boundary of the log and the queued
serials unique and in mint order. A slice reaches a view only as a
`Handle` that `deliver` constructs, and a snapshot's end only as a
`Done` that `snapshot_done` or `fail_all` constructs. The views get
`&mut Delivery`, whose methods keep the tail, so only `scan` advances
the ring. A `View` keeps its `Delivery`'s stamp, its request's serial
and slice count, and a `Mark` of the log. `open` and `pump` compare
the stamp at run time; `on_slice` and `on_done` compare the stamp and
the serial. The `View`'s `wf` holds through every `pub(crate)`
method, because its fields are private. A view places its cursor
through `Delivery::seek`, and the cursor lemmas are facts of the log
in `ring/spec.rs`. `delivery.rs` denies
`clippy::arithmetic_side_effects` but not `indexing_slicing`: vstd
specifies only `VecDeque::len` and its index, and Verus proves each
index in bounds.

**The forward stream.** `ko_client::forward` holds the state
transitions of a forward on the client: the inbound stream (`Stream`)
and the send queue with its admission (`Sending`). The Apple FFI
(`ffi/webview.rs`, `ffi/engine/webview.rs`) calls them under its
locks; the locks, the callbacks, the transport and the frame codec
stay outside and are trusted, with no `external_body`. The module
builds on every platform under Verus and in tests, so that Linux CI
verifies it. Verus proves that data and the inbound EOF follow the
open marker, that each direction has one EOF and no data after it,
that no send is admitted after the shutdown, that reads stop for a
pause only until the local close, and that a forward is clean only
after a local close or abort, or after a normal close that follows
the inbound EOF and the write of the whole outbound EOF frame. The
queue keeps its byte and entry bounds as an invariant. A forward
holds one of its entries for the shutdown EOF, so a full queue does
not refuse the shutdown; only the end of the serials does. Each refused send gives one
`drained` callback when the queue drops below half of both bounds.
The queue is a `Vec`, not a `VecDeque`, because its removal is by
index, which vstd's `VecDeque` does not specify; its order has no
meaning, because the order on the wire is the order of the engine's
commands.

**The client's bounds.** `ko_client::bounded` holds the admission of
the bounded queues and buffers of ko_client (docs/design-app.md,
"Bounds"): `fits` and `append` for a
buffer of bytes, `Budget` for a count and a byte total with two limits,
and `Fifo`, a `VecDeque` of entries with their charges. vstd specifies
`VecDeque`'s `new`, `push_back`, `push_front`, `pop_front`, `clear`
and index, which is all that `Fifo` uses. Verus proves that an
admission succeeds exactly when the result stays within both limits,
that a refusal changes nothing, that `append` concatenates exactly,
that a `Fifo` keeps its order and its byte total equal to the sum of
the charges of its entries, and the pause and resume decisions of the
watermarks. The adapters (`ffi.rs`, `ffi/view.rs`, `ffi/webview.rs`,
`ffi/engine.rs`, `wire.rs`, `wire/upgrade.rs`, `api.rs`) are trusted
to charge each entry with its true size, to hold their locks across
the admission and the commit, and to release each reservation once,
also on a cancel, an error or a stale completion. No function of the
module is trusted.

**The view's resume point.** `ko_client::resume` (`Resume`) decides
the offset from which a view of the Apple FFI opens again after a lost
link; `ffi/view.rs` calls it under the view's state lock and the
terminal client keeps its own `wire::Resume`. A ghost witness records
the offset of the full snapshot and the number of bytes after it,
those of a feed in progress included: that end is a candidate, which
the machine publishes only when the feed's callback returns. Verus proves that the machine has an offset only after a full
snapshot whose decode returned Ok and whose last slice arrived, in
either order, for the current generation; that a feed moves the offset
only when its callback returns for the same generation and its bytes
start at the current end, with no wrap; that a marker at the end keeps
the offset and one at a gap clears it; that a skip, a failed or
screen-only restore, a feed before the last slice and a continuation
slice whose offset or history differs clear it; that only an abandon
keeps it; and that a generation never repeats: at the end of the
counter the machine closes. The adapter is trusted to pass the true
result of the restore callback, the slice's fields and the byte
lengths, to pair each start of a feed with the return of its
callback, and to hold the lock across each transition.

**The FFI's handles.** `ko_client::handles` holds the lifetime of the
Apple FFI's handles. `Registry` is the one table of client, view and
webview task handles: a handle is minted from a counter that refuses at
its end, a reserved handle is not found until it is published, and
Verus proves that a handle that left the table is never found or
minted again, so no handle is reused. `Gate` is each client's
lifetime: its phase (open, overflowed or closed, which is sticky), its
calls in flight and its running callback. A call and a callback enter
only through a permit that `acquire` or `admit` returns, which is not
`Copy`, and `release` and `finish` consume it, so the adapter cannot
release what it did not acquire. Verus proves that a call is admitted
only while the client is open, that a callback starts only while the
client is not closed and no other runs, and that a close waits until
no call is in flight and no callback runs, except the callback that
called the close. The adapter (`ffi.rs`, `ffi/view.rs`,
`ffi/webview.rs`) is trusted for the locks, the condition variable and
the wakes, for holding a permit for the whole call or callback, for
the thread-local identity of the running callback, for
`dispatch_async_f` running each item once with its box, for the joins
of the I/O and decoder threads, and for the C caller's promises in the
header of `ko_client.h`: no call on a handle during its close, and no
close from a restore or a feed callback. Liveness is not proved.

**The client's links.** `ko_client::links` holds the lifecycle of the
Apple FFI's links as data, with no I/O and no clock: its time `At` is
nanoseconds since the engine started, which the engine computes from
its `Instant`s, so no deadline moves by a rounding. `Watch` is the
liveness of one link that reads: the time of its last byte and its
probe. Verus proves that a later byte ends the probe and an earlier or
equal time keeps it, that a hint gives a probe of at most `now +
probe` and never extends a running one, and that a link that is not
silent is before `heard + watchdog` and before its probe; each sum
saturates. `connect.rs`'s `Backoff` is the one backoff of the Apple
FFI and of the terminal client: Verus proves that it starts at 100 ms
and doubles to 2 s and never leaves that range.

`Links` is the state of the `/client` link and of each view link: the
phase of the client (waiting to retry, joining, probing the version,
up with its `Watch`, stopped), the backoff, the outage record and, for
each view, whether it waits, dials or reads (with its `Watch`) or is
paused. The machine has no error code and no text: the engine maps
each `Code` to a `Class` (terminal, no server, other). Verus proves:
while the client is not up, every view waits; stopped is final; the
backoff stays in its range. The machine has two time rules, which
differ. An expiry is the retry, the join or probe limit, the client's
watch or the watch of a view that reads: `due(now)` is nothing
exactly when `now` is before every expiry, and else names one due
thing in a fixed order (retry, join, probe, silent client, the first
silent view). A wake is an expiry or, while the client is up, the
time from which a waiting view may dial: `deadline()` is the earliest
wake. So a deadline can pass with nothing due; the engine then dials
the views of `pending(now)`. Verus also proves: a hint on a stream that did not move gives each
watched link a probe of at most `now + probe` and keeps an earlier one,
and the result names the links that need a Ping; an outage doubles the
backoff and sets the retry at `now` plus the old backoff, reports only
the first failure of an outage and the first "no server", and names
exactly the views that had a link; a greeting resets the backoff and
the record; up follows only a greeting in a join, and a join follows
only the start, a due retry or a rejoin, so each up has its own dial
and hello.

The views are in the same machine. A view whose link ends waits,
with the time from which it may dial: at once for the first reopen,
and after the view's own backoff for a later reopen with no fed
message between the two; a fed message resets that backoff.
`pending(now)` names, in order, the waiting views whose time has
come, exactly while the client is up; the engine dials them at the
end of each turn of its loop, so no path must remember to open a
view again. View ids are distinct,
each is below a floor that only grows, and `open` keeps an id only at
or above the floor, so an id that left the views never returns and no
view ends twice. The view methods act only on a view in the phase
that they name and change nothing otherwise. Their results name the
effect: a failed upgrade waits again with no event (`Retry`), is the
end of the view (`End`) or a loss of the client; a link that ended
waits again with a link event (`Down`), ends the view or, for a
terminal class, stops the client. A greeting keeps the views; a loss
that is not terminal and a rejoin keep each view, in order, waiting.
A view upgrade's limit is not in the machine: it is the deadline of
the engine's `Connecting`, which the engine's one timer also reads.

The proof does not cover the decision in the code of each
error, nor that the engine calls the machine: the engine is trusted to
give each `Watch` the link's receive time after each turn and write
of the link, to apply each result, to arm its one deadline timer at
the earliest of `deadline()`, the join's own I/O deadline and each
view upgrade's deadline, to handle the due items in deadline order, and to
call `due` until it returns nothing, and to drain `pending()` at the
end of each turn. `perform` applies a loss: it posts `KO_EVENT_FAILED`
and the views' link events and drops the links; `step` applies the
result of one view. Only these two post a view's link event or its
close and drop a view's link. `scripts/lint.sh` refuses the blocking calls (a sleep, a
blocking wait, flush, receive, upgrade or request) in
`ko_client/src/ffi/engine.rs` and `ffi/engine/`, so no step of the
loop waits on the network.

**The server's forward.** `ko_server/src/state/forward/machine.rs`
holds the state machine of one forward on the server (`Machine`):
the connect attempt, the deadline, and the two directions of an open
forward. `state/forward.rs` is its adapter: it does the socket calls,
the timers, the poll interest and the WebSocket sends in the order
that the machine's actions name. The machine is generic over the
socket, the deadline and the bytes, because these OS values cannot
enter Verus without `external_body`; it moves them and never reads
them. `ForwardClose` enters through a transparent type
specification. So no function of the module is trusted. Verus proves the machine's
decisions: that a forward is admitted only below the cap that the
caller counts, that only a refused IPv4 attempt retries, once, on
IPv6 and with the same deadline, that only the connect opens a
forward and returns the deadline to free, that `dispose` returns the
socket and, while connecting, the deadline, once, that each direction
has one EOF and refuses data after it, that the WebSocket is not to
be read while a write to TCP is pending, that a read takes no more
than the output's room and an EOF only with room, and that a forward
finishes only after both EOFs, when no output waits. The adapter is
trusted to apply these decisions: to count the live forwards, to
start only an admitted forward, to dispose on every close action, to
read only what the machine allows, and for the byte counts and the
socket results.

**The exec admission.** `ko_server/src/runtime/exec/admission.rs`
(`Limiter`) admits the exec sessions of one target, a runtime or the
host, against the cap `MAX_SESSIONS` (32); `state/exec_ops.rs` is its
adapter. A running session holds a `Permit`, which is not `Clone`
or `Copy`; `release` and `refused` consume it, and the admissions
that they return are permits too, so a slot is freed once and only
by the session that holds it. A ghost map of the running tickets and
their attempts is the limiter's record of the permits. Verus proves
that the running count is the size of that map and never exceeds the
cap, that every ticket is in exactly one of the running map, the
waiting queue and the retry queue, that a join adds exactly its
ticket, a cancel removes exactly the chosen ticket and keeps the
order of the others, and a release removes exactly its ticket; that
a release fills every free slot, first from the retries and then
from the waiting sessions, each in order; that a session waits only
while every slot is taken; and the retry rule: a refused first
attempt of a command with no output and no input retries at once
when it runs alone or a session ended since it started, else it
leaves its slot to the waiting head and waits for the next end, and
a refused retry is final. The adapter is trusted to identify a
session by its connection's token, to join only a session that is
not in the limiter, to return each permit to the limiter of its own
target, and for the facts that it passes to `refused`: the kind's
classification of the helper's exit, the output and the input. It
starts admissions from one queue, so an end inside a start does not
recurse. Liveness and the wait's timer are not proved.

**The server's pane authority.** `ko_server/src/authority.rs` decides
who a request acts as and what that caller reaches. Verus proves
that only a host request with neither header is the user; that a
pane caller is live and shows its own token on the host, and on a
runtime connection is a member of that runtime and shows its
membership's token (its own when born there, the visit's token on a
visit), with the denial order of the code. It proves that the
relation of a sender to a receiver has the priority parent, child,
sibling, descendant, sibling of an ancestor, and exists exactly when
the receiver is in the sender's scope (protocol.md, section 7); that
the walk up the `parent` edges crosses sessions and stops at a
missing parent; and that a runtime caller reads a pane exactly when
the pane is in its runtime or in its scope, and reaches a terminal
exactly when the pane is in its runtime or a strict descendant. The
walk follows only a parent with a lower id, because ids increase and
a parent exists before its child; so no precondition on the snapshot
is assumed. The adapters (`router.rs`, `state/pane_ops.rs`,
`state/runtime_ops.rs`) are trusted for the header parsing, the token
comparisons in `Pane::credential`, the snapshot of the `parent` edges
and sessions, and the match of a route to its class (free, refused,
read or terminal), because `Route` does not enter Verus.

**The server's removal and sweep.** `ko_server/src/removal.rs` orders
a removal: Verus proves that it returns exactly its roots and their
descendants, each once, every descendant before its ancestors; the
`layout.rs` tests, not Verus, pin the order of the roots and the
children. `panes.rs`'s `sweep` decides
which panes go: Verus proves that it removes exactly the panes whose
parent is gone or dead, the dead `close: exit` panes and the
`close: on_exit` panes dead for at least the linger grace that no
client shows, that it reads the grace only when such a pane exists,
and that its timer is the earliest positive remaining grace, also of
a shown pane. `layout.rs` is trusted for the roots of a removal, the
children snapshot and the application of the list; `state/sweep.rs`
for the clock, the focus and the deletion of each removed pane.

**The script.** `scripts/verus.sh` cleans each verified crate first,
so every run verifies, and it fails without a "verification results"
line of 0 errors for each crate: it verifies one crate for each
`cargo verus verify` run and reads the last result and time of that
run, because Verus names no crate on the line. It keeps each crate's
whole output in `target/verus/<crate>.log` and prints it only on a
failure. The `verus` stage of `make verify` fails when the
verification of ko's crates takes more than 120 s, and it is SKIP
when the archive cannot be fetched, except with `KO_VERUS_REQUIRED=1`
(CI).

## Fuzzing

ko has no VT-parser target: Ghostty fuzzes libghostty-vt upstream.
`scripts/fuzz.sh` names the targets, all cargo-fuzz targets in
`fuzz/fuzz_targets/`, each with a dictionary in `fuzz/<target>.dict`
and its `max_len` in `fuzz/<target>.options`. A target calls one
function of a library crate. That crate has a `#[test]` that replays
the target's corpus `fuzz/corpus/<target>/`, or fixed cases if the
target has no corpus, through the same function on stable. Except for
`ko_pane::control`, the entry functions are in a module `fuzz` under
`cfg(any(test, feature = "fuzz"))`; only `fuzz/Cargo.toml` enables the
feature, so the shipped binaries do not contain the targets or their
models. A model in a target never reuses the formula of the code
under test.

- `frame` and `control`: `ko-pane`'s frame sizes and its control
  dispatch in process (`ko_pane::control`). The first byte of a
  `control` input selects the mode.
- `webview`: the OSC 7502 parser over the bytes; a path that it
  accepts keeps the path rules and parses again to itself
  (`ko_pane_wire::fuzz`).
- `resume`: the OSC 7577 parser over the bytes, and over a report
  that the target signs with them, whose accepted value must encode
  and decode as a frame to itself (`ko_pane_wire::fuzz`). It has no
  corpus; its stable test replays fixed cases.
- `ring`: an operation list on the real ring writer and reader,
  compared after every operation with a pure model of the ring and of
  `ko-pane`'s room rule (`ko_pane_wire::fuzz`).
- `loop`: `ko_sys::event` over socketpairs and a pipe with interest
  changes, sends, full buffers, peer closes, timers and signals,
  compared with a model (`ko_sys::fuzz`). It simulates a signal
  through the handler body and sends no signal.
- `head` and `decode` (`ko_wire::fuzz`), `http` and `frames`
  (`ko_server::fuzz`): the head reader over the bytes cut at the
  chosen points; one connection of an in-process server fed the
  bytes; each request decoder, whose value must encode and decode to
  itself; `pane_proc`'s frame reader, fed whole and in two parts,
  with the same effects. `http` makes its server once for each
  process and a fresh socketpair for each input. Its first pane runs
  `cat` under the real `ko-pane`. Every later pane starts
  `/usr/bin/true` in place of `ko-pane`, so a fuzzed request never
  runs its command. It needs `ko-pane` in `KO_PANE_EXE`, which the
  script builds.
- `client` (`ko_wire::fuzz`) and `ws` (`ko_server::fuzz`): the
  client's response and upgrade readers over the bytes, whole and cut
  at the chosen points, with the same result; a server-side WebSocket
  over a connection fed the bytes as client frames, whole and in two
  parts, with the same messages and close, and no message over 1 MiB.

`cargo test` replays every corpus in `fuzz/corpus/<target>/` in a
fraction of a second for each target. `make fuzz TARGET=ring
TIME=600` builds the target with debug assertions (`cargo fuzz build
-a`, so the contract checks run) and fuzzes for TIME seconds; no
TARGET lists the targets. Each run has its own process group and
scratch directory, and the script kills and removes both on every
exit. A finding is in `target/fuzz-artifacts/`. A libFuzzer run
restarts every 24000 inputs, because ASan on macOS keeps
libghostty-vt's freed memory, about 100 KiB per input. `control`
restarts every 8000 inputs: under ASan it grows by about 190 KiB per
input on macOS and Linux, and without ASan its memory stays flat, so
the growth is not a leak.

The corpora are files named by SHA-1. Only `make fuzz MERGE=1`
(`scripts/fuzz.sh --merge`) changes one, with a `-merge=1` into a
minimal set, and only with a code change that needs the new inputs.
The exception is a format migration in the same change as the code:
a one-off script converts each input to the new form, names it by
its SHA-1 and drops the inputs that become identical.

Only `fuzz/` reads `KO_FUZZ_*` (`scripts/lint.sh` refuses it in the
other crates).

## Miri

`scripts/miri.sh` (`make miri`) runs the tests of the modules without
sockets, FFI or processes: `frame`, the ring, `ids`, `protocol` and
`http`'s head reader. It selects them by name and skips the proptest
tests and the 16 MiB frame stream, which runs out of memory under
Miri in a 6 GiB container. Under `cfg(miri)`, `ko_sys`'s `Mapping`
is heap memory (`ko_sys/src/mapping/heap.rs`), so the ring's writer
and reader run on it.

## The deployment

For changes only under `kow/` or to `docs/kow.md`, including a
change to both, `scripts/checks.sh` selects only the `kow` stage.
For a mixed change it also selects the usual checks for each other
path. The default `make verify` does not run the `kow` stage.

The stage runs `scripts/lint.sh docs` and checks Python syntax in
`kow/kow`, the extracted Python files and the `PY` here-documents
in the payload. It runs `bash -n` on each extracted shell script.
It runs the local workspace, bootstrap, saved
plan, transport and TLS parser tests. If `tofu` is available, the
workspace test also checks sample zone results and defaults with
`tofu console`. It needs no providers or credentials.

For changes to artifacts or pairing, also run `kow/kow --test` in
the test environment in docs/kow.md, "Test locally". For changes to
provisioning or the Caddy TLS policy, use the separate disposable
environments there for `--test-provision` or `--test-tls`. The local
stage does not run these suites or the live `kow NAME smoke` test.

The pairing test builds each request with the payload's
`enroll-request.py`, which uses `openssl` and not the code under
test, and it shares the fixed vector of the signed enrollment message
with KidoPairing's tests
(`app/Packages/KidoPairing/Tests/KidoPairingTests/testdata`), so the
two sides cannot agree on a wrong formula.

## Reproducing a CI-only failure

`scripts/ci-like.sh` runs a Linux container with the repo
bind-mounted and CPU/memory capped (`make ci-like ARGS="--cpus 0.25
-- make cargo ARGS='test -p ko_e2e NAME'"`). A CPU quota alone rarely
reproduces timing failures. `--contend N` starts N busy sibling
containers; with a low `--cpu-shares`, this makes a wrapper's timer
run out of step with its command as a loaded runner does. The
siblings equally share `--budget` (default 2) minus the run's
`--cpus`. Use contention for one named failure, not a whole suite.
Never saturate the host's cores: other agents work in parallel.

The image (`scripts/ci-like/Dockerfile`, on `debian:trixie`) holds
rustup at a pinned release with its checksums, the toolchain of
`rust-toolchain.toml`, zig through `scripts/install-zig.sh` and
`strace`; its tag is `ko-ci-like:` and 12 hex digits of a digest over
the Dockerfile, `install-zig.sh` and `rust-toolchain.toml`, so a
change of one rebuilds it. `target/` and `build/` are the named
volumes `ko-ci-like-target` and `ko-ci-like-build` over the bind
mount, so a Linux build never overwrites the host's macOS outputs.
`koa/node_modules` and `scripts/openapi/node_modules` are the
named volumes `ko-ci-like-koa-node-modules` and
`ko-ci-like-openapi-node-modules`, so the container's `npm ci` installs
Linux packages and the ts stage runs there. The container
(`ko-ci-like-<pid>`; its busy siblings `ko-ci-like-busy-<pid>-N`)
gets `KO_STATE_DIR=/tmp/ko-state`, and the host's other `KO_*`
variables pass through, except `KO_AGENT_*`, `KO_PANE`,
`KO_PANE_TOKEN` and `KO_SOCKET`. In a linked worktree, the script
also mounts the main repository's git directory read-only, because
the Makefile runs git. Linux's check is `make ci-like ARGS="--cpus 2
--memory 6g -- make verify"`; the Rust and zig builds need more than
the default 1g. The container's `/dev/shm` is 1g (`--shm-size`): the
e2e test of a 100 MiB kitty `t=s` image needs more than podman's
default 64 MB. On Linux, `Named::create` reserves an object's pages
with `posix_fallocate`, so a full shm tmpfs is `ENOSPC` at creation,
not a SIGBUS at the first write. The Linux run does not cover the
host-sshd tests (the image has no sshd); CI's Ubuntu job does. The
podman machine on Apple silicon runs aarch64 Linux; CI's Ubuntu
runner is x86_64. For a worktree under `/tmp`, run the script from
its `/private/tmp` path: podman cannot mount the `/tmp` alias.
