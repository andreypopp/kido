# Building Kido

This file describes the build of ko: the crates and their layout,
the toolchain, the platforms, the installed layout under `build/ko/`,
the static Linux ko, the `ko_client` xcframework and the source trees.
[code-rules.md](code-rules.md) holds the rules that a change can break;
design-ko.md, "Crates", maps the coordinator's modules.
[verification.md](verification.md) describes the checks.

## The crates

One cargo workspace at the root. A package has the name of its
directory, with the underscore.

- `ko/` is the binary `ko`: `ko/src/main.rs` holds the command table
  and the small command bodies, which print and return the exit code.
- `ko_server/` is the coordinator (design-ko.md, "Crates").
- `ko_pane/` is the crate `ko_pane`: the binary `ko-pane`
  (`src/main.rs`) over a library that the `control` fuzz target also
  calls. One `ko-pane` process runs for each terminal pane; a page
  pane has none (design-webview.md, "Page panes").
- `ko_pane_wire/` is the frame codec, the ring and the grammars of
  OSC 7502 (`webview.rs`) and OSC 7577 (`resume.rs`).
  `ko_pane_wire::frame` is the one source of the frame's constants
  for both processes.
- `ko_wire/` is the crate `ko_wire`: what the server and its clients
  share. It holds the wire types (`protocol`), the ids, the pane
  variables, the HTTP framing, the route declarations and the OpenAPI
  schema, the portable half of the WebSocket (the record parser, the
  upgrade, the frame reader), the exec session's frames
  (`exec_wire.rs`), the ssh grammar, the local endpoint (`local.rs`:
  the state directory and the socket path) and the build id. It has
  no platform gate and no process code.
- `ko_client/` is the client core that `ko_tui` and `ko` use and
  Kido.app links: the launcher, the wire layer, the API client, the
  `/client` model and the SSH remote (`remote.rs`: the portable
  failure classifiers; `remote/desktop.rs`: the master, the forward
  and their cleanup). It never depends on `ko_vt`, libghostty-vt or
  `ko_server` (only the macOS FFI tests take `ko_server` as a
  dev-dependency, for a real server).
- `ko_app_broker/` admits and supervises the foreground koapp dashboard
  (design-node-app.md, "Dashboard admission"). It uses the
  installed `ko` command, not a second connection to the server socket.
- `ko_tui/` is the terminal client that `ko` runs without a command:
  the mirror, the renderer, the input and the tty.
- `ko_shell/` is the crate `ko_shell` that `ko shell`, `ko ssh` and
  `ko server --bin-dir` use: the priming of a local or remote login
  shell, the ssh arguments, the bin directory lookup, and `ko enter`,
  with the exec session's supervisor (`session.rs`). It embeds the
  shell integrations of `share/ko/` with `include_str!`.
- `ko_config/` is the crate `ko_config`: the configuration file
  `config.yaml` (its types, the path rule, the YAML decode in
  `yaml.rs`, the theme writer and its JSON schema; design-ko.md,
  "The configuration file"), the values that the file and the wire
  share (`RuntimeName`, `AbsPath`, ...) and the ssh option classifier
  (`ssh_args.rs`). It depends on no ko crate.
- `ko_vt/` and `ko_vt_sys/` are libghostty-vt: the safe wrapper and
  the generated bindings.
- `ko_sys/` is the OS layer.
- `fuzz/` is the cargo-fuzz crate, a workspace member outside
  `default-members`: clippy checks it on stable, and only `make fuzz`
  runs it.
- `ko_e2e/` is the e2e suite, a workspace member outside
  `default-members` (verification.md, "The e2e suite").
- `koa/testdata/fake_ko/` is the workspace's test-only fake ko;
  see [dev-koa.md](dev-koa.md#fake-ko-and-fake-model).
- `ko_bench/` is the binary `ko-bench`, the benchmark modes, which
  `make build-bench` builds into `target/release` and never installs.

`fuzz/`, `ko_e2e/` and `fake_ko` are the workspace members outside
`default-members`.

**Unsafe.** `unsafe` is permitted in `ko_sys`, `ko_vt_sys`, `ko_vt`,
`ko_pane_wire::ring::mapping` and `ring::model`, `ko_client::ffi`
with its submodules except `ffi::engine`, which denies it,
`ko_bench/src/alloc.rs`, and the SQLite module of the table functions,
`ko_app_broker/src/storage/sql/functions.rs`. Every other crate and module denies it
([code-rules.md](code-rules.md), "Unsafe", holds the rules of a block
and of its safe wrapper).

ko has no C of its own; the only C is the measurement helpers of
`bench/`, which `make build-bench` compiles. Every C file of `bench/`
starts with `#define _DARWIN_C_SOURCE` and `#define _GNU_SOURCE`,
before its includes: the build uses `-std=c11`, which hides
`clock_gettime` on Linux.

## The toolchain

`rust-toolchain.toml` pins the toolchain of the pinned Verus release.
They move together. Homebrew's keg-only `rustup` formula supplies it
(`brew install rustup`, then `$(brew --prefix rustup)/bin/rustup
toolchain install`, which reads `rust-toolchain.toml`; with rustup
1.28 or later, `rustup show` installs nothing). Its `bin` is not on
PATH, and Kido does not ask the user to change PATH. The Makefile is
the one place that finds cargo: it puts that `bin` first on PATH, and
it calls `$(CARGO)` by its full path, because make 3.81 on macOS looks
up a recipe's command through its own PATH, not the exported one.
Thus, every cargo command runs through a Makefile target, which
passes `--locked`; scripts call make, never cargo, and `Cargo.lock`
is committed. CI's toolchain install and `cargo fetch` steps are the
exception.

zig comes from PATH, at the release that `scripts/install-zig.sh`
pins with its checksums; it must equal the `.minimum_zig_version` of
`third_party/ghostty/build.zig.zon`, and `scripts/lint.sh` checks
that. CI and `scripts/ci-like/Dockerfile` install zig through the
script. A ghostty bump that changes `.minimum_zig_version` also
changes the script.

`rust-toolchain.toml` also lists the targets
`aarch64-unknown-linux-musl` and `x86_64-unknown-linux-musl` of the
static Linux ko, and `aarch64-apple-ios` and `aarch64-apple-ios-sim`
of `ko_client`'s iOS slices, so `rustup toolchain install` adds them.
For the musl targets, `.cargo/config.toml` names the wrappers
`scripts/zig-cc-<arch>-linux-musl` (`zig cc -target
<arch>-linux-musl`) as the linker and sets `-C
link-self-contained=no`: with rustc's own
`crt1.o`, `_start` is defined twice. Both names are symlinks to
`scripts/zig-cc-musl`, which reads the target from its own name and
drops `-Wl,--fix-cortex-a53-843419`, which zig's linker refuses, and
the `--target=` that the `cc` crate adds, which would override zig's
target.

`ko_app_broker` uses `rusqlite` with bundled SQLite for dashboard
storage. The C compiler builds the SQLite source from `libsqlite3-sys`.
The broker does not depend on the host's SQLite version or build
options. Neither `ko` nor `ko-pane` links this copy of SQLite.

The bundled SQLite must be 3.51.3 or later. Versions 3.7.0 to 3.51.2
have the WAL-reset bug, which can corrupt a database when connections
write or checkpoint at the same time. Versions before 3.55.0 also give
wrong rows for some nested `UNION ALL` queries. `rusqlite` 0.44.0 with
`libsqlite3-sys` 0.41.0 gives SQLite 3.55.0.

`rusqlite` sets the authorizer and the progress handler only through
`&mut Connection`, which a transaction holds. So
`ko_app_broker/src/storage/hooks.rs` installs one of each when a
connection opens, and a guard changes what they do. A change of the guard
does not make SQLite prepare a statement again. Thus only constant SQL of
the broker can come from the statement cache, never SQL of an app.

`.cargo/config.toml` sets `LIBSQLITE3_FLAGS` to add the math and
percentile functions of the stock `sqlite3` shell. Cargo reads that
file only for a call from inside this repository. A build without the
flags fails the test that compares the broker's function list with
`pragma_function_list`.

BoringSSL (the crate `boring-sys`) builds with cmake, a C and C++
compiler, and libclang for its bindgen step. `quiche`, the QUIC and
HTTP/3 implementation, uses that same BoringSSL through its feature
`boringssl-boring-crate`. Only `ko_client`'s feature `tls` needs
them, so only the xcframework and `ko_client`'s tests need these
tools; `ko` and the static Linux `ko` link no BoringSSL and no
`quiche`. `make check-ko-tls`, which `scripts/lint.sh` runs, fails
when `ko`'s normal or build graph, for any target, has `boring`,
`boring-sys` or `quiche`.

`quiche` comes from ko's own fork, through `[patch.crates-io]` in
the root `Cargo.toml`: the branch `kido-<version>` of
`github.com/andreypopp/quiche` is the release tag plus one commit
that deletes the `rustc-link-lib` lines for `ssl` and `crypto` from
`quiche/src/build.rs`. Without it, `quiche` links BoringSSL a second
time beside `boring-sys`, and the xcframework's `ld -r -all_load`
fails on the duplicate symbols. A bump of `quiche` applies the commit
again on the new tag and moves the `rev`. If the requirement in
`ko_client/Cargo.toml` moves without the `rev`, cargo takes the
unpatched crate from crates.io and only warns, so `scripts/lint.sh`
fails unless `Cargo.lock` has one `quiche` whose source is the
patch's `rev`. `quiche`'s workspace caps `libc` below 0.2.190 (an
iOS break of `backtrace`, rust-lang/libc#5601), which holds the
whole workspace's `libc` below that version while the cap exists. Xcode supplies the compilers and libclang on macOS;
cmake comes from Homebrew there, and CI's macOS and app jobs install
it when it is absent. The Ubuntu job and `scripts/ci-like/Dockerfile`
install `cmake` and `libclang-dev`.

Nightly exists only for cargo-fuzz and Miri: `scripts/nightly.sh`
pins it, and `scripts/fuzz.sh`, `scripts/miri.sh` and
`.github/workflows/ko-nightly.yml` source it. The two scripts run the
nightly cargo through `make nightly-cargo ARGS=...`. Without that
toolchain, or without cargo-fuzz or the `miri` component, the two
scripts print SKIP and exit 0.

**libghostty-vt.** `ko_vt_sys/build.rs` builds it with zig from
PATH. Every cargo profile and target directory shares one zig cache,
so libghostty-vt compiles once for release, test and clippy. The
cache is `target/zig-cache`: `.cargo/config.toml` gives its absolute
path to every cargo command as `KO_ZIG_CACHE`, and the Makefile's
terminfo rule uses the same directory. The path does not come from
`OUT_DIR`, because cargo writes `CACHEDIR.TAG` only when it creates
`target/` itself, and CI's cache restore creates it first.

**FFI bindings.** `scripts/bindgen.sh` (`make bindgen`) generates
`ko_vt_sys/src/bindings.rs` from `third_party/ghostty/include` with
the bindgen CLI (`cargo install --locked bindgen-cli`; on macOS,
`LIBCLANG_PATH` can name the Command Line Tools' `usr/lib`). The file
is committed with the hash of the headers in its first line.
`scripts/lint.sh` checks the hash.

## Platforms

ko builds and is verified on macOS and Linux (glibc 2.34 or newer,
for `posix_spawn_file_actions_addclosefrom_np`; the static Linux ko
uses musl). `ko_client` also builds for iOS, as a library: `ko_sys`
leaves out its process code there (`spawn`, `pid/desktop.rs`,
`pty/desktop.rs`), and `ko_client` leaves out `launch`, `visit`,
`remote::desktop` and `ffi::launch`, each gated once at its module
declaration. A module whose desktop half is a submodule (`pid`,
`pty`, `remote`) keeps that half private and re-exports its items
from the parent, so callers name `ko_sys::pid::Pid` on every platform
and the gate stays at one site.

Each OS call that differs has its two halves in `ko_sys`, behind
`cfg(target_os)`. The static Linux ko builds against musl, which has
no `addclosefrom_np`: `ko_sys::spawn` adds a close for each entry of
`/proc/self/fd` there, behind `cfg(target_env)`. Outside `ko_sys`,
only these branch on the platform: the C++ runtime that
`ko_vt_sys/build.rs` and `build-bench` link (`c++` on macOS and musl,
`stdc++` on glibc); `ko_client::ffi`, which also needs the feature
`tls` (code that only the ffi uses lives in it; an item
that needs another module's private fields, as `Model::json`, carries
`cfg(all(target_vendor = "apple", feature = "tls"))` on itself and on
the imports that only it uses, never an `#[allow(dead_code)]`); the
server certificate check of `ko_client::endpoint::tls` and the trust
wait of `ko_client::wire::stream::tls`, both under the feature `tls`
(SecTrust on Apple targets, BoringSSL's store on Linux: the trust is
the OS's own, and `ko_sys`, which `ko` links, must not depend on
BoringSSL); the podman kind's refusal (design-runtimes.md, "The podman kind"); and
tests that pin a platform's behaviour. On Linux, a read of a unix
socket whose peer closed with unread input fails with `ECONNRESET`;
`ko_sys::fd::read` returns it as `Ok(0)`, the end of the source.

## The installed layout

`make build` builds the installed layout under `build/ko/`: `ko`,
`ko-pane`, `share/ko` and the terminfo, which `ko_vt/terminfo.zig`
writes from ghostty's source and `tic` compiles. It replaces each
binary with a new file, because macOS kills a process whose executable
was overwritten in place after an earlier run (`Killed: 9`). `make
install PREFIX=<prefix>` copies that layout under `<prefix>/bin` and
`<prefix>/share/ko` (default `~/.local`), Homebrew's `pkgshare` layout.

For a checkout, `make build` also writes `build/koapp/bin/koapp-broker`,
the private dashboard supervisor. It stays outside `build/ko/` because
Kido.app copies that tree. Neither Kido.app nor `make install` ships
the dashboard. It belongs to koapp, not to ko.

`make broker OS=<os> CPU=<cpu>` builds the broker that koapp ships, for
`darwin-arm64`, `linux-arm64` or `linux-x64`, into
`build/koapp/<os>/<arch>/`, and strips it at the link, so that the ad
hoc signature of macOS stays valid. A Linux broker is always the static
musl one, also on a Linux host. The darwin one builds only on an arm64
Mac. `webview/app/Makefile` calls this target for the tree that it
builds.

`make build` installs `share/ko/bin` (the `ko` and `ssh` shims),
`share/ko/shim.sh`, the SDK `webview/` with `ko-api.d.ts` (in
`share/ko/webview/`) and the Neovim plugin `share/ko/nvim/site`
(without its tests in `share/ko/nvim/test`) beside `bin/ko` in `build/ko/`, the layout that
`ko_shell/src/bin_dir.rs` finds as installed.

`ko version` prints the JSON of `protocol::version()`, with the build
id from `git describe` at build time in `.build`: the short commit
hash, with `-dirty` for a changed tree. It ignores tags, so a release
tag does not change it. The Makefile reads
the build id and the ghostty pin of the index once and exports them
to every cargo command as `KO_BUILD_ID` and `KO_VT`; `ko_wire/build.rs`
runs no git and tracks only these two variables. A build script must
not track the git index: `git describe --dirty` rewrites it on each
make, which would rebuild `ko_wire` and every crate above it.

## The static Linux ko

`make build-linux` builds the static Linux ko for each architecture
of `LINUX_ARCHS` (`aarch64`, `x86_64`; by default the host's alone)
into `build/ko/share/ko/linux/<arch>/`: `bin/ko`, `bin/ko-pane` and
`share/ko` with the shims, `shim.sh`, the webview SDK, the Neovim
plugin and the terminfo; no koa (design-koa.md, "Host and runtime execution"). A runtime uses only `ko`; `ko-pane` is there
for a ko server on a Linux host, such as a droplet that gets the
layout whole. Linux CI runs the e2e suite against the glibc build,
not the musl build, so no check runs a musl server. zig is
the C compiler and the linker, and `ko_vt_sys/build.rs` builds
libghostty-vt with `-Dtarget=<arch>-linux-musl`, so libghostty-vt,
zig's static libc++ and musl link into each static executable; `make
check-static` checks them. `make build-linux` also builds the broker of
each architecture ("The installed layout"), which `make check-static`
checks too. Its bundled SQLite needs a C compiler for the target:
`.cargo/config.toml` names the same zig wrapper as `CC_<target>`, and
`scripts/zig-ar` as `AR_<target>`. `make install` builds and copies the same
architectures, so the Homebrew formula builds the host's alone, and
`make verify` and each CI runner build and check theirs: the two
runners cover both. `LINUX_ARCHS="aarch64 x86_64"` builds both. The
aarch64 build lacks the Cortex-A53 erratum 843419 workaround, because
zig's linker refuses the flag: it is correct on Apple Silicon, not on
an affected Cortex-A53.

## The ko_client xcframework

`make ko-client-xcframework` builds `ko_client` as a static library
for each rust target of `KO_CLIENT_TARGETS` (default
`aarch64-apple-darwin`; also `aarch64-apple-ios` and
`aarch64-apple-ios-sim`) into `build/ko_client.xcframework`
(`KO_CLIENT_XC` overrides the path). The xcframework holds only the
libraries, no headers: a headered xcframework copies its module map
into the products' `include/`, where it collides with GhosttyKit's. The
Swift package `app/Packages/KoClientKit` consumes it: a binary target
`KoClientCore` for `build/ko_client.xcframework` inside the package
(`app/Makefile`'s `ko-client` target builds it there), a C target
`KoClient` whose `include/ko_client.h` is a symlink to
`ko_client/include/ko_client.h`, so SwiftPM generates the module, and
the Swift target `KoClientKit`, which links `c++`, Security.framework
and CoreFoundation for the slices, so that every consumer gets them. SwiftPM resolves the binary target
when xcodebuild opens the project, so `make -C app project` builds the
xcframework first, on every app build; an Xcode build alone does not
refresh it. The macOS slice needs
`MACOSX_DEPLOYMENT_TARGET` (27.0: Kido.app supports only Apple
Silicon and macOS 27 or later), an iOS slice
`IPHONEOS_DEPLOYMENT_TARGET`; the Makefile's one table maps each
target to its SDK and clang triple and refuses another. It fails when
the production graph of `ko_client` has `ko_vt` or `ko_server`: the
app links its own libghostty-vt, and no server code ships in a
client. Each slice goes through `ld -r -exported_symbols_list` over
`ko_client/exports.txt` after the C preprocessor with
`TargetConditionals.h` for that slice (iOS has no `default_dir`,
launch or stop exports), which makes every other symbol local, and
then `nm` must show exactly the names of that list. The reason:
Rust's `compiler_builtins` and Zig's `compiler_rt` in the app's
libghostty define the same symbols, and the app's link refuses the
duplicates. The same step makes BoringSSL's C and C++ symbols
local, so they cannot meet another copy in the app. The same rule
also fails when a slice's private archive is larger than its budget
in the Makefile: BoringSSL and `quiche` are most of the archive, and
a budget makes a large growth a decision, not an accident. Each cargo build
of a slice runs with `DEVELOPER_DIR`, as the `xcrun` steps do, so
that the `cc` crate and BoringSSL's cmake find the slice's SDK, and
with `ko_client`'s feature `tls`, which only this build and
`ko_client`'s own tests enable. The feature `page` (the session of `ko
page`) is for the CLI only: it turns on serde_json's `raw_value`, which
adds code to every codec of the archive. The verifier links Security.framework
and CoreFoundation, and `ko` must link neither: CoreFoundation adds
`__CF_USER_TEXT_ENCODING` to the environment of its process, which
an exec session must not get.

## The benchmarks

`make build-bench` builds the C helpers of `bench/` into
`build/bench/`, beside `ko-bench` in `target/release/`; `bench/run.sh`,
`bench/flood.sh` and `bench/rtt.sh` call it through `bench/setup.sh`,
which they source. `bench/client.py` runs the `ko` that `KO_BIN`
names, which measures a reference build (design-ko.md,
"Performance"), else it runs `make build` and uses `build/ko/bin/ko`.

## The visual-test VM

Kido.app's visual snapshots are recorded and checked only in one guest
VM. The host's macOS and the host's GPU are not a reference, so a host
update never changes a snapshot. Locally, every test that starts
Kido.app or a test host also runs there, so a test run never opens a
window or takes focus on the developer's Mac. `app/vm/` is a Swift package without
dependencies. `make -C app vm` builds `kido-vm` and signs it ad hoc with
the `com.apple.security.virtualization` entitlement. Its state is in
`~/.local/state/kido-vm/`, outside the repository: the sparse disk, the
restore image, the machine identity, the SSH key and the locks.

`app/vm/Sources/kido-vm/main.swift` defines the commands, the shares and
the guest settings. `install` downloads the latest supported macOS
restore image and installs it. `up` starts the VM if it is not running,
waits up to 300 s for SSH, and then sets up the guest once; it is safe to
run again. `down` stops the guest. `exec --dir PATH -- CMD` runs a
command in the guest in the same absolute path. PATH must be under
`~/Workspace` or `/tmp`: the guest shares only those two, and `exec`
refuses other paths. `exec` runs one command at a time; a second one
prints that it waits for the VM and then goes on, so the units that
share the VM run their tests one after the other.

The app's test targets build on the host and run only the test step in
the guest, through `exec` and the one runner
`app/scripts/guest-test.sh`: `visual`, `visual-fast` and `visual-slow`
and `ko-test` (`xcodebuild build-for-testing` on the host,
`test-without-building` in the guest), `test` (the package tests:
`swift build --build-tests` on the host, `swift test --skip-build` in the
guest, because `PromptMarkdownTests` uses AppKit text views), `stress`,
`tsan-stress`, `asan-stress` and `rtt` (the app build on the host, the
script that launches it in the guest). Each target prints
`TARGET: PHASE XmYs` lines for the build, the VM wait, the tests and
the total. `GUEST=0` runs the same runner on the host instead; CI sets
it, because the GitHub runners have no VM. The guest reaches only paths
under `~/Workspace` and `/tmp`, so `rtt`'s ssh mode needs a config, keys
and a host that the guest can reach. `demo` and `run` stay on the host:
they exist to show the app. `make vm-up` and `make vm-down` start and
stop the guest.

The guest is macOS 27.2.1, build 26B131. `pinnedGuestBuild` in `main.swift`
is that build, and every `exec` prints the guest's macOS version and
refuses to run when the build differs, so an unnoticed guest update
never records new snapshots. To move to a new guest macOS, install it,
change `pinnedGuestBuild` and record every snapshot again in the same
commit.

What the setup does, and why:

- Xcode (read-only), Homebrew (read-only), `~/Workspace` and `/tmp`
  are virtiofs shares. The guest links `~/Workspace` and `/opt/homebrew`
  to the shares, so the host paths that the build products contain
  exist in the guest. `xcode-select` points to the shared Xcode:
  the tests start `/usr/bin/python3` with an environment without
  `DEVELOPER_DIR`. `/usr/local/bin/node` links to Homebrew's `node`,
  because koa needs `node` on the default `PATH`.
- The guest must accept the shared Xcode's license itself. After an
  Xcode update on the host, `/usr/bin/python3` in the guest waits on
  `xcodebuild -license check`, and every run ends at the watchdog
  before XCTest prints anything; `kido-vm down` and `up` do not
  change it. Run `sudo xcodebuild -license accept` in the guest with
  the shared Xcode's `DEVELOPER_DIR`.
- The display is 3840x2400 at 144 ppi.
- `exec` mounts the share again before each run. Without this, the
  guest keeps a stale view of a directory that the host deleted and
  created again (`xcodegen` does this to `Kido.xcodeproj`). A new mount
  makes the first run of each binary on a share slow (about 6 s for
  `python3` and `node`), so `app/scripts/guest-test.sh` runs both once
  before the tests.
- The guest installs no updates: the `AutomaticCheckEnabled`,
  `AutomaticDownload`, `AutomaticallyInstallMacOSUpdates`,
  `ConfigDataInstall` and `CriticalUpdateInstall` defaults are false,
  `softwareupdate --schedule off` runs, and `/etc/hosts` sends the
  Apple update servers (`swscan`, `swdist`, `swcdn`, `mesu`, `gdmf`
  and `xp.apple.com`) to `0.0.0.0`. macOS 27.2.1 still prints that
  automatic checking is on after `--schedule off`. The build pin is
  the real guard.
- The guest builds nothing: the host builds, and the guest uses the
  derived data and the resolved packages of the host
  (`-disableAutomaticPackageResolution`).

### The Debian guest

`kido-vm linux` runs a second, unrelated guest: Debian 13 with
systemd, for a rehearsal of a kow deployment before a droplet
(docs/kow.md, "Rehearse in a local VM").
`app/vm/Sources/kido-vm/linux.swift` defines it. Its state is in
`~/.local/state/kido-vm-linux/`, with its own disk, locks and MAC
address, so it runs beside the macOS guest and never touches its
state. Its SSH key is that of a kow workspace folder (docs/kow.md,
"The workspace folder"), which `install --deployment DIR` records.

`install` downloads Debian's `genericcloud` arm64 raw image and refuses
it unless its SHA-512 matches Debian's `SHA512SUMS`. It grows the disk
to 20 GB (cloud-init grows the partition) and writes a NoCloud seed
ISO. The seed's user-data is the folder's `cloud-init.yaml` (or
`--cloud-init FILE`), the file that OpenTofu also renders, with the folder's public key in
place of `${ssh_key}`; so the VM and the droplet start from the same
cloud-init. The seed's network config sets the DHCP identifier to the
MAC address, because Debian's default DUID does not match the host's
lease file, where `kido-vm` finds the guest's address. `run` boots the
disk through EFI, with NAT networking and the serial console in
`console.log`. `up` starts it, waits up to 300 s for SSH as `me`
through the folder's `ssh_config`, which pins the host key on the
first connection, and writes the guest's address to the folder's
`address`; `ssh` and `down` act as `me` through the same
configuration.

## The Ghostty fork

`third_party/ghostty` (the `kido-upstream` branch of
andreypopp/ghostty, a git submodule) is the one Ghostty checkout of
ko and Kido.app: libghostty-vt for ko, GhosttyKit for the app. A pin
bump moves both, so it passes ko's verification and the app's build
and tests. Only the top-level session moves a submodule pin.

The stack is linear on upstream, with one commit for each feature
and each fix folded into its feature. Before a force-push, its
previous head is pushed as a dated branch
`kido-upstream-YYYY-MM-DD`. A folded commit keeps the
`Co-authored-by` and `Based on` trailers of every commit in it. The
stack keeps only what the app or ko calls; an API whose last caller
goes leaves the stack.

A pin bump changes `Ko-Vt`, so it is a coordinated release of ko and
Kido.app (release.md, "Kido.app"). It regenerates
`ko_vt_sys/src/bindings.rs` (`make bindgen`) in the same commit
("The toolchain"). A bump that changes `.minimum_zig_version` also
changes `scripts/install-zig.sh`. known-issues-app.md, "Embedding
fork pin bumps carry risk", gives the risk.

## Worktrees

Each unit of work has its own worktree `~/Workspace/kido-<unit>`
(agent-workflow.md, "Worktrees"), which the top-level session creates with
`git worktree add --detach ~/Workspace/kido-<unit> <base>`.
`.pi/extensions/no-git-writes/policy.ts` permits `git worktree add
--detach` only to an absolute path there or under `/tmp`. For a unit
that does not change Ghostty, the session clones the main checkout's
built GhosttyKit for the worktree's pin (`cp -Rc
app/build/ghosttykit/<pin>-*` into the worktree's
`app/build/ghosttykit/`): the directory's name is the pin, the
submodule's diff and the flags, so a match is the same build. A unit
that runs app targets first runs `make build` under
`scripts/quiet-limit 600`, because the app's ko phase hides the
build's output and a cold build there can trip a 60 s limit. The
submodule makes `git worktree remove` refuse: remove the directory
with `rm -rf`, then `git worktree prune`. The quick worktree
`~/Workspace/kido-quick` is permanent: it keeps the submodule, its
GhosttyKit and a warm `make build`, and the session resets it to
`origin/main` before each trivial unit, so the unit starts without
setup or a cold build.

## The source trees and the scripts

    share/ko/           the source of share/ko as installed:
      bin/              the bin directory's sh shims (ko, ssh)
      shim.sh           their shared helper
      bash/, zsh/       the OSC 133 integrations every primed shell sources
      openapi.json, client-model.json, config-schema.json   the generated schemas (make schemas)
    koa/                the harness and its development tools (dev-koa.md)
    kodiff/             the review page for a diff (design-kodiff.md)
    webview/            the webview SDK (design-koa.md, "The webview SDK")
                        and generated ko-api.d.ts, also installed with ko
      ui/               the React component library of the webview pages, bundled
                        into each page (design-koa.md, "The component library")
      app/              the app runtime ko:app and its tool koapp
                        (design-node-app.md), which builds koa and kodiff; its own
                        product (release.md, "koapp"), not installed with ko
    .pi/prompts/        gh-watch.md, /gh-watch: starts scripts/main-watch.sh streamed;
                        release.md, /release: Kido.app first, then ko, koa,
                        kodiff, koapp and kow
    .koa/extensions/    no-git-writes.ts, the spawned agent's guard in koa
    .pi/extensions/     no-git-writes, the guard for pi; its policy.ts serves
                        both. It refuses git writes only in a subagent of a
                        koa before 0.8, because pi writes no koa.edge entry
    .pi/tests/          no-git-writes.test.ts, the guard's suite, which
                        scripts/test-pi.sh runs in the ts stage
    scripts/openapi/    package.json and its lockfile: openapi-typescript and
                        redocly, the generators of ko-api.d.ts and of make
                        api-docs, with the TypeScript 5 that they need, apart
                        from koa's TypeScript 7
    scripts/            verify.sh, scrubbed verification; checks.sh, the
                        checks of a unit's changed paths; release.sh, the
                        Homebrew tap releases of ko, koa, kodiff, koapp and kow; lint.sh, the repository's
                        hygiene, signal calls, doc references and schemas, then
                        make -C koa lint; lint-docs.py and lint-names.py, its
                        doc and removed-name checks; test-pi.sh; main-watch.sh, CI for each observed main
                        head; ci-website-watch.sh; ci-like.sh and
                        ci-like/Dockerfile, the Linux reproduction;
                        install-zig.sh, the zig pin; zig-cc-musl, the
                        musl C compiler and linker wrapper of
                        .cargo/config.toml, under
                        its names zig-cc-<arch>-linux-musl; verus.sh,
                        nightly.sh, fuzz.sh, miri.sh, bindgen.sh;
                        build-quic-test-image.sh and quic-test-image/,
                        the image of the QUIC network tests
                        (verification.md); quiet-limit
    third_party/ghostty the Ghostty fork, a git submodule ("The Ghostty fork")
    website/            the kido.tools site
    bench/              the benchmark scripts, streams and C helpers
    app/                Kido.app (design-app.md)

The Makefile targets are listed in README.md, "Development".
