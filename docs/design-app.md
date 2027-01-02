# Kido.app

Open gaps and accepted limits are tracked in [Known issues](known-issues-app.md).

Kido.app (`app/`) is a native macOS client of a ko server. It renders
every terminal pane with libghostty and shows a page pane in a web
view ([Webview panes](#webview-panes)), beside a native sidebar. The app talks to
the server only through `ko_client`, ko's Rust client core, which it
links as a static library and calls through its C ABI
(`ko_client/include/ko_client.h`). The Swift package
`app/Packages/KoClientKit` wraps it without AppKit or GhosttyKit, so the
native iOS client can share it; `app/App/Ko/KoClient.swift` keeps the
part that needs Ghostty: the views and their surfaces. Beside it,
`app/Packages/KidoPairing` holds the pairing and the identity store of
the TLS servers ([TLS servers](#remote-hosts)) for both clients.
Sessions, windows, panes, layout, history and status live in the server;
the app holds none of them. The core owns the connection, the reconnect,
the client model, seen marks, layout-edit convergence and each pane's
view feed. A Ghostty surface is a mirror that its view feeds: its grid is
the server's pane size, and its content is the server's snapshot plus the
bytes after it. Purely client/UI state (scroll position, selection, find,
sidebar UI, gestures, fonts and themes) belongs to Kido.app.

## Release signing

`make -C app release VERSION=x.y.z` builds Release with the free Apple
Development (Personal Team) identity. `app/project.yml` selects the common
name `Apple Development` and the team ID; Xcode resolves a valid identity
from the keychain and fails if none is available, without ad-hoc fallback.
The bundling phase signs every nested Mach-O executable and dylib with
Xcode's resolved identity before Xcode signs `com.andreypopp.kido`. The release
script verifies the final bundle with `codesign --verify --strict --deep`
before packaging.

`make -C app install` builds and verifies the same Release bundle, then installs
it in `/Applications` without Homebrew; use `INSTALL_DIR=` for another directory
and `VERSION=` to override the project's default version. It renames a running
app's bundle away, so that app runs on until it quits, and it does not change
the ko server.

The certificate-based designated requirement keeps TCC grants such as Screen
Recording stable across upgrades. An ad-hoc cdhash requirement changes with
every build. Team signing also supplies the TeamIdentifier that Shortcuts and
App Intents require. Renew the Apple Development certificate in Xcode about
once a year, with the same Personal Team. Rebuild and check the designated
requirement after the renewal. A change of team or signing identity can
require another TCC grant.

Hardened runtime is disabled and no entitlements are added: notarization is not
part of this release path, and enabling runtime/JIT or library-validation
restrictions would need separate GhosttyKit and bundled-helper validation.
Personal Team signing is not Developer ID signing or notarization. Gatekeeper
can still reject quarantined downloads; the cask retains its quarantine-removal
instructions. Debug, test, visual and stress builds stay ad-hoc. Demo builds
explicitly stay ad-hoc even in Release; direct `all CONFIG=Release` builds use
the same team signing as the release script.

## One ko client

The app has one `Connection` (`app/App/Connection.swift`) for each
connected place; `AppDelegate` keeps them in an ordered registry, Local
first, then the remote hosts in the order they connected. A connection owns the transport (the local launch, the `SSH`
with its recovery loop, or the TLS identity and probe), the endpoint
that a client dials, the state of the server as
the transport sees it, and the clipboard and upload permissions "for
this connection", which clear when it starts again. It has no window,
no view and no sheet: a change of its state goes to the windows that
show it and to the open session menu. The Local connection starts at
launch, also when the launch gate opens no Local window, and stays
until quit; a remote connection starts when a window or the session
menu connects its host and stays, also with no window, until the user
disconnects it in the session menu or quits. Disconnect closes every
window that shows the host and ends the connection; it never stops the
remote server. Quit waits until every connection
that ends, also one that a window close ended just before, has closed
its drain and its `SSH`; it does not wait for a client's close, which
only drops the link.

Each connection has its own `KoClient`, the directory client: a hello
with no viewport (`sizes_windows` false) and no webviews, never focused, which sends no selection, no size and no seen record,
so it changes no pane's size or focus (docs/protocol.md, section 3).
It sends an edit or a delete only for a direct action of the user on a
session that no window of this connection must show: a rename, a close
or a reorder from the grouped list ([The list filter](#the-list-filter)).
It never sends one by itself: no repair, no selection and no creation
of a session; the session on an empty server stays with the window's
client. Each such command names its connection, server instance and
session, and the connection refuses it when the instance or the
session has changed or the connection is not up. Its `KoModel` is the one source of the place's session list for
the session menu and the menu bar's Session menu, and of the panes
against which the place's prompt drafts are pruned. Only the directory
client drives the transport: its `KO_ERR_NO_SERVER` starts the server
once for each outage (a welcome arms the start again), its
`KO_ERR_SILENT` stops the SSH master, and its mismatch, refusal and TLS
failures set the connection's state. A window's client that fails only
shows that window's banner, so one window cannot cut a master that the
others use. The prompt drafts belong to the connection and end with
it.

The split of connection and window has two reasons. A client is one
selection: the server keeps the session, window, focus and sizes of each
`/client` connection, so two windows on one host need two clients and
cannot share one; the transport, the server's state and the session list,
however, belong to the host, so one SSH master serves every window and
one directory client answers the transport's events, and a host can stay
connected with no window. A window therefore shows one session of one
connection at a time and can move between places, and the app keeps the
user's rule that a session has at most one window: every route that
would open a second window on a session brings the window that shows it
to the front instead ("Sidebar", "Remote hosts").

Each `WindowOwner` has one `KoClient`, its attachment, because the
server keeps one selection for each client (docs/protocol.md, section
3). A window shows one session of one connection, and can show any
connected place: a session click in the session menu on another place
switches the window there ("Sidebar"). The switch invalidates the
attachment (its client, views, editor and uploads; the old connection
keeps running), takes the other connection, dials, and selects the
session after the first model. The title shows the target at the
click; the pane area shows "Connecting to HOST…" and the sidebar and
the tabs are empty until the model has the session. A session that the
directory no longer lists at the click is a notice and no switch; one
that ends while the window attaches gives the first session and a
notice. `WindowOwner.dial` calls
`ko_client_connect` with a hello (`KoHello`: the Mac's name as the
device, `remote` for each host but Local, `sizes_windows`), and the core posts its events on the main queue:
welcome, layout, model, selected, failed, mismatch, clipboard write and
clipboard read (`KoEvent`); the app ignores the core's other alerts.
The model is a snapshot: a layout, model or selected event marks it
stale, and once per main-queue turn the owner reads it again with
`ko_client_model`, decodes it into `KoModel` and derives the session view,
the sidebar `Snapshot` and the tabs from it. The owner keeps only that
model; the layout editor still gets every layout revision. The window's
banner comes from the connection's state (`Connection.State`) and its
own attachment (`WindowOwner.Attachment`). There is no second long-lived connection: an image fetch
(`ko_client_image`) is one request on its own short connection. The
Webview calls (`ko_client_webview_fetch`, `ko_client_webview_ws_open`) are
also one connection each, but the core's I/O thread owns them and
their callbacks stream on the caller's serial queue; the header comment
of `ko_client.h` gives their contract. Over HTTP/3, each of them is
a request stream of the client's one QUIC connection, which the I/O
thread owns (design-ko.md, section 5).

**The C ABI.** `ko_client::ffi` builds only for `target_vendor =
"apple"` with the feature `tls`; no other crate uses it,
and the Linux build has none of it.
The header comment of `ko_client/include/ko_client.h` is the
contract: handles, memory, threads, close and reconnect. The ffi
lives in the app's process, so it has threads: one I/O thread
(`ffi::engine`) on `ko_sys::event` that owns the `/client` link,
every view link and the reconnect, and one decoder thread for each
view (`ffi::view`) that runs the restore and feed callbacks. A call
wakes the I/O thread through a `ko_sys::event::Wake`. A second
`Wake`, set by `ko_client_cancel` or at close, is the cancellation
that ends the blocking calls (`ko_sys::fd::wait` with a cancel
descriptor). A cancel is sticky: every later call on that client
returns `KO_ERR_CLOSED` without I/O. KoClientKit closes in two steps:
it refuses new calls and cancels, waits until every call that it had
admitted has returned, then calls `ko_client_close`, so no call
overlaps the close, as the header requires, and a long upload
cannot hold the close. Events reach
the app only through `dispatch_async_f` on the caller's serial queue.
KoClientKit turns each into a `KoEvent`, the view events included; the
app's `KoClient.connect` gives the view events to their `KoView`.

**Bounds.** The command queue, the callback queue, each view's work
and snapshot slices, the WebSocket send queue and every reply body
that the core reads whole have a bound, and the core refuses or closes
at the bound; they never grow further. `ko_client::bounded` owns the admission and the accounting,
and the adapters own the limits. A call whose command the full queue
refuses returns `KO_ERR_REFUSED` and changes nothing. A close, a stop
or a resume of a view or a task is never refused: each view and each
task holds a slot for its lifecycle commands, and so does each forward
write that the forward's own send queue admitted, because that queue
already gives the `drained` callback for a refusal. Callbacks that the
queue has not run yet have a budget for each client; at the budget the
core stops and posts one final failure, which it reserved, so the app
sees the end and no event is lost silently; an explicit cancel
suppresses that failure with the other queued callbacks. A view pauses its reads at
a high mark of its work and its snapshot slices, counted in entries as
well as bytes, so empty slices and markers count too, and resumes below
a low mark; past the high mark by more than one record, the view takes
its outage path. A streamed upload, download or page response has no
limit, because it flows to its writer. `ko_wire::http` limits the
body of a refused blocking upgrade itself, outside Verus.

**The network path.** `PathMonitor` in KoClientKit wraps
`NWPathMonitor` for every app that uses the package: its first update
is the baseline, and each later update whose status is satisfied calls
`KoClient.pathChanged()` (`ko_client_path_changed`) on the clients
that the app registers, which it holds weakly; an unsatisfied update
does nothing, so a short loss of the path leaves the links to the
lost-link rule. `NWPathMonitor` reports only a change of the path,
with no promise of an update at wake: a Mac that wakes on the same
network often gets none, and its links may be dead without a close.
So `PathMonitor.wake()` also sends the hint, and Kido.app's
`AppDelegate` calls it on `NSWorkspace.didWakeNotification`,
`screensDidWakeNotification` and the distributed
`com.apple.screenIsUnlocked`. These arrive within milliseconds of
each other, so `wake()` sends at the first and drops the others for
2 s: one probe for each wake. The log names each hint and its source.
Kido.app's `AppDelegate` owns one monitor for the process, and each
`WindowOwner` registers its connected client. The core decides what
a hint does (design-ko.md, section 5, "Migration").
An iOS app also calls `pathChanged()` when it becomes active, because
its sockets were suspended.

**The endpoint and the identity.** `ko_client_connect` and
`ko_client_probe` take an endpoint (`KoEndpoint`): a unix socket, or a
TLS host and port with an identity (`KoIdentity`): the certificate's
DER and a sign closure. The private key never enters the core:
BoringSSL asks for each handshake signature through the C callback
`ko_sign_fn` (`ffi::identity`), and KoClientKit calls the closure. The
closure can run on the core's I/O thread and on the thread of a
blocking call, also on two threads at once, never on the main queue.
KoClientKit keeps the closure until `ko_client_close` has returned, or
until the probe returns. A closure that fails (the key is gone) fails
the dial with `KO_ERR_IDENTITY`; that code, as `KO_ERR_TLS` and
`KO_ERR_REFUSED`, stops the reconnect.
`ko_client_put_layout` is conditional on the document's revision:
when the layout changed, it returns `KO_ERR_CONFLICT` with the newer
document in its buffer, and the caller applies its edit to that
document and sends it again. A view gives the restore the
`continuation_max_bytes` of the client's `Welcome` (protocol.md,
section 4). `ko_config_defaults`, `ko_config_load` and
`ko_config_set_theme` take no handle and block on at most one file;
the app calls them on main. build.md, "The ko_client xcframework",
describes the library's build.

The app and `ko` share one server: the server directory is ko's default
directory, which `ko_client_default_dir` reads from
`ko_wire::local::dir` with the app's environment, so the rule has one
source. A `ko` in a terminal and Kido.app attach to the same sessions. An app that
Finder or the Dock opens gets launchd's environment, not the shell's: a
`KO_STATE_DIR` or `XDG_STATE_HOME` that only the shell sets selects another
server for `ko`. `KIDO_APP_SERVER` overrides the directory, in VISUAL and STRESS
builds only. The app never stops the server on quit; only the local
mismatch sheet's Restart, the refusal banner's Restart Server and Stop
Server ([Stopping a server](#stopping-a-server)) stop it. When no local server runs, the app
starts one: every local connection (at launch, for each new local window
and on Reconnect) runs `KoServer.launch`, which calls
`ko_client_launch(dir, bundled ko)` on a detached task. It starts a server
unless one runs there and returns the socket; then the owner dials. A
server that the app starts runs in the user's home directory, which the
app gives as `ko_client_launch`'s `cwd`: the app's own working directory
is `/` when Finder or the Dock starts it, and a pane with no `cwd`
starts in the server's working directory, so the first pane starts in
`~`, as in Terminal.app. A server that `ko` starts keeps the shell's
directory, and the app keeps the directory of a server that already
runs. Two
windows that connect at once end with one server (docs/design-ko.md,
"Lifecycle and the command line"). `ko_client_launch` starts the server with
the app's own environment, so `app/App/Server.swift` removes the pane
identity variables from it and sets a UTF-8 `LANG` when none
is set. The one exception is `PATH`: launchd's `/usr/bin:/bin:/usr/sbin:/sbin`
lacks Homebrew's `container`, `podman` and `ssh`, which the server runs for
runtimes through its `PATH`. At the first local start, `LoginPath.read`
(`app/App/LoginPath.swift`) runs the user's login shell (`$SHELL`, else
`/bin/sh`, the server's rule for panes) with `-l -c` and a deadline of 3 s.
The command execs `/bin/sh` to print `PATH` between two copies of a marker
that only the probe's environment holds, so it runs under any login shell,
and noise from dotfiles or an echo of the command line is ignored. `ko_client_launch` gives that value to the new server as its `PATH`
and changes nothing else; the app's own environment keeps its `PATH`. The
result, also a failure, holds until the app quits. On a failure (a nonzero
exit, a timeout, no or an empty value; also a dotfile that leaves
a background process with the shell's stdout open) the server inherits the app's `PATH`,
and the app logs one line. A server that already runs keeps its `PATH`, and a
remote server is not affected. The panes get the server's `PATH` under their
login shell, with ko's bin directory first. On macOS the server is a launchd
job, not a child of the app, so a quit, crash or force quit of Kido.app does
not end it or its panes, and the panes' privacy grants are those of `ko`, not
of Kido.app (docs/design-ko.md, "Lifecycle and the command line"). Every dial is one stderr line, `dialing SOCKET (cause) [owner]`.

The first welcome must arrive within 20 s (`WindowOwner.welcomeTimeout`),
else the banner reads "Kido could not reach …" with Start. After that the
core reconnects by itself; a `failed` event shows "Disconnected from HOST …
Reconnecting…" after a grace of 1 s, and a welcome in the grace
cancels it with no trace: a short loss (a refused view's one loss
of the client, a quick rejoin) draws nothing. A failure that needs
the user (a refusal, a certificate, an identity, a mismatch, a
stop) shows its banner at once. A local server that ends while the app runs (killed,
crashed, `ko kill-server`) is started again: the connection answers
its directory client's `KO_ERR_NO_SERVER` with one `KoServer.launch`
("Starting the ko server…"), and the next attempt of every client
attaches with a fresh welcome. The connection starts once for each
outage: the code starts again only after a welcome of the directory
client, or after the user's Start.
The core reports that code at most once for each outage
(`ko_client/include/ko_client.h`, "Reconnect"), so a server that cannot
start never loops: a failed start shows "Could not start the ko server",
and a start that brings no welcome shows "Disconnected", both with Start.
A launch result that arrives after the welcome changes nothing. A remote
connection answers the same code with one remote start
([Remote hosts](#remote-hosts)). Start also
remains after a failed dial and the welcome deadline.

**A gone session.** A session has at most one window, so a window has
no use after the session that it shows goes away. When a model of the
same server instance no longer has that session, whoever removed it (a
Close Session in any window or the session menu, another client, or the
exit of its last pane's program), the window closes, as its close button
does, unless it is the app's only open window. The count includes the
windows of every place and every connection state; float windows do not
count. The only window stays: the core moves its selection to another
session of its place, or, when its place has no session left, the empty
layout rule below applies. The rule applies only after the window has
shown a session of its current connection: a window that still attaches,
also after a place switch, keeps the gone-session notice of its initial
selection ([Remote hosts](#remote-hosts)), and the first model after a
welcome never closes a window, so a reconnect shows another session.

**The empty layout.** A window never shows an empty layout. When the
first model after a welcome, of any connection, local or remote, and
also after a same-instance reconnect, shows no session, the owner sends
one `ensure_session` edit (one pane with no `cwd`, so it starts in the
server's working directory; on a remote host, the host's). While it
runs, the banner stays; a failed edit shows "Could not
create a session" with its error and Retry, which sends it again. The
edit adds the session only to a layout without one, and the core applies
it again to the newer document after a revision conflict, so two windows
that connect to an empty server at once end with one session. A window
whose current connection showed a session closes, as its close button
does, when a later model of that connection has no session, whoever
emptied the layout: a close in this window, another window or client, or
the exit of the last pane's program. Every window of that server closes
by this rule, and the server keeps running with the empty layout, as a
tmux server's clients detach when its last session ends. A welcome
resets the rule, so a window that reconnects to a layout emptied during
the outage makes a session again. The app keeps running without windows;
a Dock reopen opens a window, which makes a session. A welcome with `fresh`
(another server instance) resets the
session view and the model, also when the core kept the same client
through the reconnect, because the old surfaces belong to the old
process. The owner makes a new `LayoutEditor` (a held edit's
revision belongs to the old server) and selects the session that the
window showed when it is in the same id space ("Closed sessions"),
else the first session. A welcome
of the same instance keeps the selection: the core sends the client's
selection again in every hello. `invalidate()` advances the owner's
generation and closes the client on a utility queue, because the close
waits for the worker, every decoder and the calls in flight; the client
stays alive until it returns. `KoClient` counts its calls in flight under
a lock: a call after the close returns `KO_ERR_CLOSED` without touching
the handle. Late callbacks check the generation.

The owner reports focus with `ko_client_focus` while its window is key in
the active app, has no sheet and a pane of the shown window is first
responder. `SessionView.requestSize` sends the size report with
`ko_client_size`, at most once per main-queue turn and only when it
changed; `present` sends it at once. The report is the viewport (the
shown window's area) and one entry, the tab's window at the
viewport's size. It is complete: a window that the tab no longer
shows leaves the report, and the server stops sizing it for this
client (docs/protocol.md, section 3). After every
`Welcome` the owner forgets the last report and sends it again once
the new model is applied, never earlier, because window ids belong to
one server instance. A size carries the cell size in pixels from the
session's metric (below), so the server answers `CSI 14t`/`16t` and `TIOCGWINSZ` with real values; 0 and 0 mean unknown.
The cell's pixels are part of the size that is compared: a font or
backing-scale change (a display move) that keeps the grid still sends a size.
A floating sidebar changes no size.

**Version mismatch.** A server of another protocol or terminal revision
refuses the `/client` upgrade (426 or 409, docs/protocol.md, section 1).
The core then reads `GET /version`, which goes without the version
headers, so an incompatible server answers it. The result is one
`KO_EVENT_MISMATCH` with the code and both `ko_version`s (protocol, vt,
build), and the core does not retry. Only a failed join reads the
version: a fault after the welcome, in the welcome's own read also, is
a lost link with the normal reconnect. A server that differs only in its
build is compatible and connects. The usual case is a server that another
ko build started on the shared directory (a Homebrew ko, an older
checkout). The owner keeps its last snapshot read-only, shows
"Disconnected" with Reconnect and opens a native alert sheet. For a local
server the sheet is "Restart the local ko server": the running server is a
different version and must be restarted to upgrade, the differing value and
both builds, and the warning that sessions, panes, commands and agents end
and other clients disconnect. A selectable line gives the command that
does the same from a terminal, `ko kill-server --server DIR`. The
directory is always named, because a terminal's `KO_STATE_DIR` or
`XDG_STATE_HOME` can select another default than the app's. Restart Server is destructive and has
no key equivalent; Close is the default and Escape action. Restart stops the
server with `ko_client_stop_server`, then the local connection starts
again and each of its windows dials again. The sheet opens on one
window of the connection, the key one if it is, and every other window
of the connection shows the banner with Reconnect. A connection has at
most one pending sheet (the mismatch sheet, or the TLS identity or
certificate sheet), which a window claims before it presents it. When
no window shows the connection, the sheet waits: a connect that the
session menu started closes the menu and opens the sheet on the menu's
window, and a later failure keeps its state and short reason on the
menu's host row or group and opens the sheet on the next window that
clicks it there. The sheet acts on the connection, so its Reconnect
dials every window of the host; the identity sheet's Close closes only
its own window. A failed restart is a banner, "Could not restart
the ko server", with Reconnect. The bundle's `Resources/ko/BUILD-ID` is
read at launch; a different value at a later connection means that the app
was replaced on disk and requires a relaunch.

**Refusal.** A server that refuses the hello (docs/protocol.md, section 3)
is usually another ko build of the same protocol and terminal revision,
so the version check passes. The core reports `KO_EVENT_FAILED` with
`KO_ERR_REFUSED` and the server's text, and does not retry
(`ko_client/include/ko_client.h`, "Reconnect"). The connection's state
becomes `refused` at once, without the welcome deadline: it keeps its last
snapshot read-only and shows the banner "The ko server refused the
connection" with the server's text. A local owner adds the mismatch
sheet's warning that a restart ends the server's sessions, panes, commands
and agents, and its button Restart Server, which does what the sheet's
Restart does: it
stops the server with `ko_client_stop_server`, and the local connection
starts again through `KoServer.launch`, so every local window dials a
fresh server. A remote window shows the text with Reconnect, which
dials again as after a remote mismatch: only Stop Server stops a remote
server.

### Stopping a server

The palette's Stop Local Server or Stop Server on HOST and the Dock
menu's Stop Local Server ([Command palette](#command-palette)) stop the
server of one place. `Connection.canStop` decides when they show: the
connection is up, and it is Local, or an SSH host whose master runs and
whose server directory is known. A TLS host has no stop path, because a
service such as kow owns its server, so it has no command. The app asks
first (`AppDelegate.confirmStopServer`): a sheet on the anchor window,
else an app-modal alert after the app activates. Its text is
`WindowOwner.restartWarning`, Cancel is the default button, and Stop
Server is destructive with no key, so Return does not stop. The answer
runs only when the connection's generation did not change while the
question was open.

`Connection.stopServer` first ends the connection's clients and tasks
and advances its generation, then sets the state `stopping`. Thus no
event of the dying server starts it again: the restart after
`KO_ERR_NO_SERVER` and the remote master's recovery belong to the old
generation. Local stops through `KoServer.stop`; an SSH host runs `ko
kill-server --server DIR` as one passenger of the existing master, which
the connection keeps until the command ends. A success sets
`stoppedByUser`; a failure starts the connection again and shows "Could
not stop the ko server" with the error: the transient notice of the
requesting window, else of another window of the place, else an
app-modal alert.

`stoppedByUser` is the one record of a stop by the user. Every window of
the place stays open, shows the banner "The local server is stopped." or
"The server on HOST is stopped." with Start or Reconnect, and hides its
floats; the sidebar and the session menu show the place's outage that
needs the user, with the reason "Stopped". `startServer` refuses the
state, so nothing starts the server by itself. The state ends only with
an action of the user that opens the place: the banner's button in any
window, New Local Window, Connect to Local Host, Connect to Remote Host,
a recent host's row (`AppDelegate.open` starts the connection before it
brings an existing window forward). Then every window of the place
attaches again, and the fresh welcome selects the session that the
window showed, as any fresh welcome does. A server that another client stops or that dies is an ordinary
outage, with the automatic start.

### The log

Each `note` line goes to stderr and to `~/Library/Logs/Kido/app.log`,
with a UTC timestamp in milliseconds and the app's pid, because a demo
build and the installed app share the file (`app/App/AppLog.swift`). A line
that would take the file over 8 MiB first renames it to `app.log.1`,
which replaces the older one. The test, visual and stress builds write
only to stderr, so they never write into the user's log. Rationale: an
app that Finder or the Dock started has no stderr that anyone reads, and
an outage that the user saw a while ago left no trace (2026-11-06).

The lines that are always written record changes, never each key: a
`/client` welcome (fresh or resume) and loss, each view's restore,
link up, link loss and close with its message, each selection sent and
received, each first-responder change of a pane, each focus request
refused because its pane is hidden, each close message sent to a
pane's program, each change of a
pane's alternate screen, the system's sleep and wake, the screens'
sleep and wake, the session's resign and activation, and the screen
lock and unlock (the distributed notifications
`com.apple.screenIsLocked` and `com.apple.screenIsUnlocked`). A key
that a pane cannot send logs `input to PANE dropped: REASON` once for
each pane and reason, until a key is sent again or the link is up.
Under `KIDO_APP_DEBUG=1`, each key also logs its key code, its pane and
the window's first responder. No line holds key content or pane text.

### Window frame

The app keeps one window frame, in its UserDefaults: it is local UI
state, not the server's or the configuration file's, and a window can
show any place, so the frame has one key for the app. A
move or resize saves the frame after a short pause without another
change; a miniaturize and a close save it at once. A fullscreen or
miniaturized window, or one in a fullscreen transition, never overwrites
it. A new window for a server with a frame gets it back, clamped onto the
visible frame of the screen that it overlaps most, else of the main
screen, and shrunk only when it does not fit; when an open window already has
that frame, the new one cascades from it
(`WindowFrames.place`). Without a frame, the window is centered.
Fullscreen, tabs and panes are not restored. NSWindow's frame autosave is
not used: an autosave name belongs to one window at a time, so two windows
cannot share it, and it does not cascade.

## Remote hosts

A remote connection reaches the ko server on the host through an SSH forward
of a unix socket. The app owns the SSH layer; the ko client connects to the
forward's local socket as to a local server, and its engine does the
reconnect, the resume by offset and the `instance` gate as for a local
server. The host's `Connection` has one `SSH`: one ControlMaster, one 0700
directory `/tmp/ka-<12>` with the control socket `c` and the forward's
local end `socket`. The directory client and every window that shows the host dial the one
forward, each with its own client; the connection ends the master at
Disconnect or quit. When no server runs on the host, the app starts one there with
the same step as `ko HOST` (docs/design-ko.md, "Remote").

The connect sequence (`open` in `app/App/Remote.swift`) runs on one
task of the connection, with each ssh child off main:

1. `ssh -G` for the resolved `user@host`, then the master (`-M -N -T`),
   ready when `-O check` succeeds, within 10 s.
2. A passenger `ko server --print-socket --ensure` (`SSH.ensure`), which
   starts the server when none runs. `ko_remote_socket` classifies its
   result with the same code and texts as `ko HOST`
   (`ko_client/src/remote.rs`): no `ko` on the PATH of ssh commands, an
   ssh failure, a failed start (a nonzero exit, "Could not start the ko
   server on HOST" with the server's log text), a reply that is not a
   socket path, or the remote socket.
3. `ssh -O forward -L <dir>/socket:<remote socket>`. Exit 255 is an ssh
   failure. Any other result goes on to the probe, because OpenSSH
   reports a missing remote socket and a refused forward with the same
   exit 0, and a connect through such a forward gets EOF.
4. The agent publication (below), in parallel with the probe.
5. `ko_client_probe`, a `GET /version` through the forward within 20 s.
   A compatible server is dialled; another protocol or terminal revision
   opens the mismatch sheet. A forward that leads nowhere runs the
   passenger `ko api --server <remote dir> /version`: exit 0 means that
   the host refuses unix-socket forwarding (`AllowStreamLocalForwarding`),
   else no server runs there. `ko_remote_unreachable` gives the text.

Each failure is a banner with Reconnect (`RemoteFailure.banner`). The
title is the app's; the detail is the core's text, so `ko HOST` and the
app name a failure alike.
"No ko server is running" remains only for a server that ends between
the start and the probe.

When the directory client reports `KO_ERR_NO_SERVER` (the server
on the host ended), the connection runs `SSH.ensure` once over the live
master (`Connection.startServer`, with the local start's rule for each
outage), and the core's next attempt attaches
with a fresh welcome. A failed start shows its banner with Reconnect. The
recovery after a lost master runs `SSH.ensure` before the forward too;
there a failed start is a recovery failure, with the detail of the start.

**Outage.** A `failed` event from the core shows "Disconnected from HOST"
with "The connection to HOST is down." for an absent socket and the
button Reconnect, which runs the whole sequence again. When the master
ends, the connection runs one recovery loop for all its windows: a new master at the same
`ControlPath` in the same directory, `-O check` within 15 s, the same
forward again (`StreamLocalBindUnlink=yes` lets ssh bind over the stale
socket file) and the agent publication again. The remote socket path is
kept; the engine's next retry finds the socket and its own version check
runs. Before the new master, the loop removes the old control socket:
a killed master leaves `c`, and ssh then starts a master that serves no
control socket and reports nothing. The loop's attempts back off from
1 s to 30 s with no deadline, so a Mac that slept for hours connects again
at wake (the master ends through `ServerAliveInterval=15` and
`ServerAliveCountMax=3`). A loss with `KO_ERR_SILENT` (the wake probe
or the watchdog, design-ko.md, section 5, "Liveness probe") on the directory client makes the
connection stop its master, unless a recovery runs: a
silent forward means a hung master, whose TCP connection can sit in
its retransmission backoff long after the network is back, and the
loop then starts a fresh master instead of the engine retrying
through the old one. A wake hint does not shorten the loop's backoff.
Only a terminal ssh failure (authentication, a
host key) stops it. `ko HOST` has a 60 s deadline instead, because it is a
foreground command. The banner shows the loop's last error, and a welcome
hides it. A welcome of another `instance` resets the session view as for a
local server.

**Mismatch.** A remote sheet has Reconnect and Close (the default and
Escape); nothing is destructive and the app stops no remote server: the
user decides on the host. A server of a lower protocol major reads "Update
ko on HOST", a higher one "Update Kido.app to connect to HOST", another
terminal revision "Kido.app and ko on HOST are from different releases".
The text gives both versions and builds, then tells the user to stop the
server on the host with `ko kill-server` (the selectable line) and run
`ko server`, and that its sessions and panes end.

**SSH agent forwarding.** `ko server` gives every pane
`SSH_AUTH_SOCK=<state dir>/agent.sock`. After the query, the app links that
path to the agent that its master forwards: one short passenger that keeps
the configured `ForwardAgent` of the destination runs `sh -c` with the
remote state directory. If `SSH_AUTH_SOCK` is a socket and `agent.sock` is
absent or a symlink, the script makes a link under a temporary name and
renames it over `agent.sock` without following a symlink there (`mv -h` on
BSD and macOS, `mv -T` on GNU); a regular file or a directory stays. It
exits 0, and its stderr goes to the log. The dial does not wait for it, and
it is skipped when `ssh -G` reports `forwardagent no`. OpenSSH sets up agent forwarding
once for each connection and keeps the forwarded socket until the
connection ends, so the short session suffices. The master itself honours
the configuration (`ForwardAgent` yes, no, a path); every other passenger
and the check have `ForwardAgent=no` and run under `env -u SSH_AUTH_SOCK`.
After a master loss the link dangles until the recovery loop publishes
again. The connection owns the master and its publication, so the
windows of one connection share one link; the last publication wins
across connections and Macs, and a connection's end leaves the link. Setting up the remote (the master, the query, the
forward, the link) is administrative and may write in the server's state
directory; the client actions (the dial, views, image fetches, API calls,
the probe) only connect to `<dir>/socket`.

**TLS servers.** A window can also reach a ko server behind Caddy over
HTTPS with mutual TLS (`Host.tls`, a validated DNS name, `ServerName` in
KidoPairing; the deployment is docs/kow.md). Its
validation is the core's `HostName` rule, so the two sides refuse the same
names. There is no SSH layer: the connection loads the server's identity off
main, probes within 20 s through a TLS endpoint, and dials the same
endpoint; the engine does the reconnect. The host has no administrative
step: systemd owns the server, so `KO_ERR_NO_SERVER` is an outage with
the engine's reconnect, never a start, and no agent is published.
`KO_ERR_IDENTITY` and `KO_ERR_TLS`, from the probe, the dial or a
`failed` event, are terminal: each window of the connection closes its
client and keeps the snapshot, and one of them opens a sheet
(`Connection.State.security`); the others show the banner with
Reconnect. The identity sheet offers
Pair Again (Pair mode with HOST; the window keeps a banner with
Reconnect, which uses the new identity) and Close (its window closes);
the server-certificate sheet
has only Close, because a reconnect fails in the same way. A mismatch
opens the remote sheet; when the app is the older side, it asks only for
an app update, else its host step names `kow NAME install`, run with
the kow of the app's release, not `ko kill-server`. A file drop uploads through ko's drop route, as in
every other window ("Uploads").

**KidoPairing** (`app/Packages/KidoPairing`) is the code of the TLS
servers that no platform owns: the payload, the request, the transport,
the identity store, `PairingSession` and its activation loop. It has no
AppKit or UIKit: each app passes in the store's directory and its
default device name (on the Mac `Host.current().localizedName`), and
keeps its own views. Kido.app and the iOS client use the same package,
so the two apps refuse the same codes and keep the same store layout.

The identity store (`IdentityStore`) keeps
one identity for each server under `~/Library/Application
Support/Kido/servers/<host>/`: `certificate.der`, `name` (the
server's friendly name from the pairing code) and `key`, the
`dataRepresentation` of a CryptoKit Secure Enclave P-256 key, which
only this Mac's enclave can use. The directory is 0700 and the files
0600. The key has the access `afterFirstUnlockThisDeviceOnly` with
`privateKeyUsage` and no user presence, so it never prompts. There is no
software key. `install-id` beside `servers/` is the install's UUID, the
SAN of every certificate. A commit writes and syncs the three files in a staging
directory, then renames it into place or exchanges it with the old one
(`renameatx_np` with `RENAME_SWAP`) and syncs `servers/`, so a reader
sees the old identity or the new one, never a mix. The sign closure of
`KoIdentity` reads the key from the store at each signature and checks
that the committed certificate is still the one it dials with; it keeps
no key in memory. So Forget or a new pairing makes the next handshake of
an open window fail with `KO_ERR_IDENTITY`. The signature itself runs
outside the store's lock: the handshakes of one window's links wait for
each other only for the two file reads.

**Pairing** (`PairingSession` and `PairingCode` in KidoPairing). The
code is the line that `sudo ko-pair` prints: JSON after an optional
`kido-pair:` prefix, with whitespace around it. Its `name` is the
server's friendly name, with the rules of the device name; a code
without a valid one is not a pairing code.

A remote host is named everywhere by the string that the user gave
(`Host.label`): the SSH destination as typed (an alias or
`user@hostname`) or the TLS host's DNS name, never the resolved SSH
`user@host` or the store's friendly `name`, and the name does not
change when the connection resolves (the user, 2026-12-07;
`app/design/sidebar/NOTES.md`, "How a remote host is named"). Only the
pairing lines show the friendly name, which they take from the code
being paired.
The session makes a new key and certificate (the profile of
`ko-pair`'s checks, in kow's payload), signs the enrollment message, and sends one
POST through an ephemeral `URLSession` with the system's trust, a
streamed body that is never sent twice, and no redirect. The result
decides what happens to the token and the key:

- 200 with the certificate's fingerprint: the identity is committed and
  the host enters the recent list. The session probes the host each
  second for at most 30 s, because Caddy restarts to load the device,
  then opens a window.
- Another HTTP status: the key is dropped; 403 is "used or expired".
- A failure before the request reached the server (a closed list of
  connection errors, with no body byte sent): Retry makes a new key and
  request from the same code.
- Anything else is an uncertain send: the token is spent, and the server
  most likely pinned the certificate. The identity is committed and the
  line says that HOST may have paired this Mac; Connect then finds out,
  and a refusal there shows the identity sheet.

The app keeps the hashes of the tokens it sent in memory (`AppDelegate`),
so a code is never posted twice, also after Escape or a new palette; only
a failure before the request left (making the key or the request, or the
pre-connection failure) releases it. Pair Again keeps the old identity
until the new one is committed. Forget (the recent row's context menu)
deletes the server's directory off main and removes the row; it does not
revoke the device on the server (`ko-revoke` does).

The entry points below follow one rule (`AppDelegate.open`): an outside
request never changes what an open window shows. It connects the host;
if a window shows a session of the host, the most recently key one
comes to the front; else a new window opens on the first session. A
repeated request while that window still attaches reuses it, and a
request for a host whose connection stopped after a failure connects it
again. A new window reserves its session from the start (the
directory's first session, or the session it was opened for), so no
other route opens a second window on it; when that session is gone, it
takes the first session, or, if a window shows that one, the new window
closes and the other comes to the front with a notice. An existing
window is never closed by this rule: after a reconnect it asks for its
own session again, and when a fresh server no longer has it, it shows
the first session.
`WindowRoutes` (`app/App/RemoteIntent.swift`) keeps the launch gate and
the recent list and hands each request to that rule.

The Shortcuts action **Connect to Remote Host in Kido**
(`app/App/RemoteIntent.swift`) has a required Host string in its parameter
summary. It works only in team-signed builds: Linkd rejects ad-hoc bundles
with `requiresValidatedBundle`. Spotlight does not list the action directly.

The unsigned alternative is `kido-app://<host>`: in Shortcuts use
**Ask for Input** with prompt **Host**, then **Open URLs** with
`kido-app://<Provided Input>`. It needs no signing. The percent-decoded
authority is the SSH destination: `kido-app://localhost` or
`kido-app://user@myhost`. An empty path or `/` connects to the default
session. A non-empty path is refused. Ports, passwords, queries, fragments,
empty hosts, whitespace, controls, SSH options and shell syntax are refused
with one stderr line (`app/App/Host.swift`).
URL delivery and the App Intent share Host validation and window routing.
Host is trimmed and accepts an SSH alias or user@hostname, not options,
whitespace, controls or shell syntax. Ports and jump hosts belong in SSH
config. File → **Connect to Remote Host…** (Shift-Command-K) opens the
[command palette](#command-palette) in its Connect mode; File → **Pair
Server…**, below it with no key equivalent and not in the Dock menu, opens
its Pair mode. The Connect mode uses the same
remote routing as URLs and the App Intent. File → **Connect to Local Host**,
directly above it and with no key equivalent, follows the same rule for
Local: it brings the most recently key Local window to the front, or
opens one when no window shows Local. The Dock menu has
the same two items, with the same actions, and the root palette has the same
two rows. While the local server runs, the Dock menu adds a separator and
Stop Local Server ([Stopping a server](#stopping-a-server)); a host has no
Dock item. A Dock menu item does not activate the app, so Connect to Remote
Host… activates it before it opens the palette. The cold remote-launch gate
holds back ordinary Local opens (launch, reopen, New Session); Connect
to Local Host is a new-window request, which the gate does not hold back. Dock
reopen follows AppKit: when a window is visible, the app does nothing and
AppKit activates it with the window order unchanged, so the last-used window
stays in front. When every live window is minimized or hidden, reopen restores
the most recently used one. With no live window it opens a Local window.
The app opts out of automatic termination at launch: AppKit marks a
windowless app as terminated by the transparent app lifecycle (TAL), and a
Dock reopen then does not reach the process. The recent list lives in
preferences (`recentHosts`, `RecentHosts` in `app/App/RecentHosts.swift`):
typed hosts, SSH and TLS, each with its last use. Every remote path,
palette, URL or intent alike refreshes it, and a pairing that commits an
identity adds its host. Clear Recent Hosts clears only the list; it
forgets no identity, and it ends a host attempt in flight
([The list filter](#the-list-filter)). The session menu and the
`all windows` list show the same list. There is no remote restore. The off-screen
`FileMenuTests` create inert window owners without a server.
The native window title (the Window menu, Mission Control) is
`SessionModel.title` (session and current window) locally; remote prefixes
it with the host's label and ` / `. Offline titles drop the session/window name.

`AppDelegate` owns shared Ghostty configuration, app lifecycle and menus.
Each `WindowOwner` owns its immutable Host's `Connection` (shared with
the other windows of that host), its generation, attachment, `KoClient`,
`LayoutEditor`, model, snapshot and SessionView/surface cache. The
connection's generation guards the transport's late callbacks, and the
window's generation guards its client's; a window's report to its
connection carries both. Main menu
actions target the key owner; source-pane actions stay with that pane's
owner. Configuration changes broadcast to live owners. Late callbacks
check liveness and generation. Surface disposal cancels find/gestures,
denies pending paste exactly once and rejects deferred actions and input.
Closing a native window closes only its client, never a pane, so it never
asks for confirmation; reopening dials again. Quit closes every owner and
connection and replies after the connections' cleanup. The terminate-later reply is a common-mode main RunLoop
block, not a main DispatchQueue block: AppKit's nested termination event
loop cannot re-enter a main-dispatch callback that called terminate.
Closing the last window leaves the app available for another intent.

Launch bootstrap initializes shared resources and drains queued Host requests;
it does not open Local. Ordinary AppKit untitled/reopen delivery opens Local
only when no live window exists.
There is no timer, debounce or compensating close of a Local window. Off-screen
routing tests prove queued cold and warm behavior. The launch gate requires
`launchIsDefaultUserInfoKey == true` and an initial `oapp` (if available);
non-default launches discard queued Local requests, except new-window
requests, and suppress ordinary-open until the requested remote arrives. Apple's
[launch key](https://developer.apple.com/documentation/appkit/nsapplication/launchisdefaultuserinfokey)
defines non-default launches as false. URL launch is a non-default `GURL`
request, handled by
[application(_:open:)](https://developer.apple.com/documentation/appkit/nsapplicationdelegate/application(_:open:)).
This uses the same gate without timers, whether URL delivery precedes or
follows launch completion. The off-screen routing tests do not measure the
order of a URL launch's notification and event; that check is on screen.

## Panes

A pane is drawn by a Ghostty surface in manual-IO mode
(`MANUAL_MIRROR`). Its view feeds it (see [Content](#content)), and typed
bytes leave through Ghostty's write callback as the bytes of
`ko_view_input`. The emulator's own query replies are suppressed, because
the server answers them.

The app encodes keys, mouse and paste with Ghostty, not the server. The
encoder reads the mirror's modes and kitty keyboard stack, which the
snapshot restores and the feed keeps current, so both encoders see the
same modes. The client knows more: the modifiers that AppKit consumed,
IME and dead keys, the user's option-as-alt and the pixel position that
SGR pixel mouse (1016) needs. `KeyBytesTests` measured both encoders on
the same keys under kitty flags 0, 1 and 3: they agree in every case but
Shift+Space, where the server's heuristic does not consume Shift and
sends `CSI 32;2u` and the app sends a space. Thus the ABI's input is bytes
only; the protocol keeps its key, mouse and paste kinds for `ko` and
`POST /panes/{id}/input`. The app's menus and Ghostty's split and tab
actions are the only pane commands. In linefeed mode (LNM), Ghostty's
termio write path turns each typed `\r` into `\r\n` once, with the same
routine for the manual and pty backends; the app and the server do not
convert again.

### Kept input

While a view's link is not up, `ko_view_input` returns `KO_ERR_CLOSED`
and sends nothing (`ko_client/include/ko_client.h`). The app, not the
core, decides what happens to that input, because only the app's side
knows the kind of an input, and the beep and the capsule are the app's.
`KeptInput` (`app/App/Ko/KeptInput.swift`) is the one owner of the rule;
the pane's terminal holds one, with one 2 s timer. The rule is the design
agent's (`app/design/pane/NOTES.md`, "Input to a
pane whose view has no link"): keep for 2 s, then refuse visibly.

- The link is not up from the view's open until its first
  `KO_EVENT_VIEW_LINK` with `KO_OK`, and from each link event with a
  failure code, or from a `KO_ERR_CLOSED` answer of a send that comes
  before that event, until the next link up. The input of that send is
  the first kept input.
- Ghostty's write callback gives bytes with no kind, so `KeptInput`
  classifies each write by its bytes. A write that is exactly one focus
  report or one mouse report (X10 and its UTF-8 form, SGR and SGR
  pixels, urxvt) is
  dropped; no key encoding has these forms. The writes from one that
  starts with `ESC [ 200 ~` to one that ends with `ESC [ 201 ~` are one
  bracketed paste: Ghostty writes its prefix, body and suffix
  separately. Each other write is one unit. A paste without brackets in
  linefeed mode arrives in chunks and can be kept in part.
- Units are kept in order, up to 4096 bytes. A unit that does not fit is
  refused whole with the beep, and the rest of a refused paste is
  swallowed to its end mark. After the first refusal of an outage,
  nothing more is kept, so what goes out at a link up is always a prefix
  of what the user typed.
- A link up within 2 s sends the kept input before any new input, and
  the outage leaves no mark. The app's sends and the link events are on
  the main queue, so this order needs no lock.
- At 2 s the kept input is discarded and never sent late: keys that
  arrive seconds late can answer another prompt. From then, each key or
  paste is refused. The beep sounds at most once a second.
- From 2 s until the frame of the link up, the pane shows a capsule of
  the pane's capsule family at its top left, right of COPY when COPY
  shows: "connecting" for a view that has had no link yet, else
  "reconnecting", with " · input not sent" when input was discarded or
  refused. It does not show while the window's outage banner shows,
  which the pane reads from its owner.
- A view that ended (`KO_EVENT_VIEW_CLOSED`) while the layout keeps
  its pane opens no link again: ko has no respawn. The surface keeps
  its last content, and the row gives the dead state. Each key or
  paste is refused with the beep, at most once a second; reports are
  dropped; no capsule shows, because the capsule means that the link
  will come back. A mismatch closes the views too, and its banner
  says why.

A send that the core accepted while the link was up, and that the
engine takes after the link dropped, is lost with no beep. The window is
at most the commands of one engine turn; the app has no way to see it.
The app's terminal settings are the `app:` key of ko's configuration
file, `$XDG_CONFIG_HOME/ko/config.yaml`, else `~/.config/ko/config.yaml`
(design-ko.md, 4.14). The app reads the Mac's file, also for a remote
window, through `ko_config_load` of `ko_client`, so it needs no server;
`ko_config_defaults` gives the default path and the defaults.
No Ghostty file reaches Ghostty: the app does not read Ghostty's own config
or `config-file` includes.
`app/App/GhosttyConf.swift` maps the typed `KoSchema.App` to one
Ghostty config string, and `GhosttyRuntime.loadConfig` loads only that
string (named `/kido`), then the theme override (`/kido-theme`).
`GhosttyConf.text` gives the order: the app's fixed lines, which no key
changes, come first; the mirror's clipboard deny comes last, because the
server, not the mirror, answers OSC 52. The cursor does not blink, and no
key changes that (design-ko.md, 4.14). A Ghostty diagnostic on the string is a
fault of the mapping, not of the user's file: the app writes it to
stderr, and the tests fail on it. An absent `font.family` is the
system's monospaced font: the family name of
`NSFont.monospacedSystemFont` (`.AppleSystemUIFontMonospaced`), which
Ghostty's CoreText discovery resolves to its Regular face.
`font.style` writes one `font-style*` line for each name that is set,
and `font.blending` writes `alpha-blending`, with `_` as `-`.
`copy_on_select` is a bool: Ghostty's `primary` has no effect on macOS,
so `true` is `clipboard` and `false` is `none`, Ghostty's macOS default.
`app.keys` becomes one `keybind` line for each binding; the visual
tests need bindings on menu keys, so they load a test-only string after
`/kido` (`GhosttyRuntime.loadTestBindings`, under `KIDO_VISUAL`).
Each pane reads the scroll multiplier and the clipboard policy from the
typed value, not from Ghostty's config.

If the file does not decode, the app writes `<file>:<line>:<column>:
<message>` to stderr. At launch it uses the defaults, so it starts; at a
reload it keeps the settings that it loaded. Every window then shows
the config card ([Notices](#notices)): "~/.config/ko/config.yaml has an
error", the `<line>:<column>: <message>` on one line, cut at its end,
and "Open config". The panes keep their size, and the card never
takes the first responder, so the user can fix the file in a pane. A
theme file that fails its check (below) shows the same card with the
theme file's path.

The window and pane chrome follow the effective Ghostty background and its light or dark
appearance. Colours derived from the theme stay in `GhosttyRuntime`.
Every other chrome colour, alpha and shadow is a named role in
`app/App/Chrome.swift`: system colours, the macOS accent, fixed values,
and the constants that are mixed with theme colours. A role is named for
its use, not for its value, so two roles can have the same value.
`app/scripts/lint.sh` runs first in `make test`. It refuses colour
constructors, system colour names, `withAlphaComponent` and literal
shadow values in `app/App` and `app/Packages/*/Sources` outside
`Chrome.swift`. A line with a trailing `// chrome-allow: <reason>` is
exempt; the theme derivations in `GhosttyRuntime` use this marker.
`app/VisualTests` is not checked. The `PromptMarkdown` package cannot
import the app, so the prompt view passes it its three ink roles.

The pane capsules (`PaneCapsule` in `app/App/PaneChrome.swift`: the
COPY and history pills, the runtime pill, the people capsule, the hover
toolbar and find) have one surface: an opaque fill, an edge outside the
fill, no inner highlight, and a contact shadow, not a lift shadow
(`Chrome.capsuleSurface` and `Chrome.capsuleShadow`;
`app/design/pane/NOTES.md`, "Capsule (shared)"). The edge and the shadow
have a light and a dark value, chosen by the pane background's
`isDark`, the rule of the sidebar's appearance, so they change with the
theme as the fill does. A lift shadow read as a gray smear under the
small pills on a light background. The notice cards keep the capsule
surface with the float's shadow; the palette card has no shadow.

The default theme pair is `kido-light` and `kido-dark`. A theme name
resolves in the app (`ThemePaths`): a bundled name to
`<bundle>/ghostty/themes/<name>`, else to `themes/<name>` beside the
config file (`~/.config/ko/themes`), and the string names the absolute
paths, quoted, so Ghostty's own theme search never runs and
`~/.config/ghostty/themes` is never read. A bundled name wins over a user
file of the same name. A user theme keeps Ghostty's theme syntax, so a
Ghostty export from iTerm2-Color-Schemes drops in unchanged.
`ThemeFile` (`app/App/ThemeFile.swift`) checks each file with
Ghostty's own parser before its path goes into the string: it loads the
file into a private config and compares its serialized lines with those
of a fresh config. Neither is finalized, because Ghostty's finalize
resolves a `theme` key and would search the user's Ghostty themes before
the check can refuse the key. Each line that differs
names a key that the file set, and the key must be one of the colour
keys of the check's list; another key, or a Ghostty diagnostic, fails
the file. The palette row builds the swatch from the same checked file. A side whose theme
fails gets Kido's default theme for that appearance. The time between
the check and Ghostty's read of the file is the user's own file system;
it is not a security boundary.
`main.swift` sets `GHOSTTY_RESOURCES_DIR` to the bundle's `ghostty`
folder before Ghostty starts, for Ghostty's other resources. The spawned
server and shells inherit the variable; Ghostty never starts a shell in
Kido, so it has no effect there.
`project.yml` ships `app/Resources/ghostty` whole as a folder resource. Its
`themes` folder holds `kido-light` and `kido-dark`, and also `ahrefs-light` and `ahrefs-dark`
(kido's own, notes in `app/design/themes/ahrefs/`) and `solarized-light`
and `solarized-dark`. The Solarized pair are iTerm2-Color-Schemes'
Ghostty exports "iTerm2 Solarized Light" and "iTerm2 Solarized Dark",
unchanged, from the release that the notice names.
`app/Resources/ghostty/themes/LICENSE-iTerm2-Color-Schemes` is their MIT
notice, with one line per copied file that names its original.

The app icon is the Icon Composer bundle `app/Resources/AppIcon.icon`,
because an asset catalog's mac icon set has no dark variant. Its one
layer has a light and a dark image; the system applies the mask and the
shadow, so the images are the full-bleed square art of
`website/brand/float/kido-appicon-ios.svg` and
`kido-appicon-dark-ios.svg`. actool compiles the bundle into
`Assets.car` and an `AppIcon.icns` for older systems. The app does not
set `applicationIconImage`, so the Dock follows the appearance. To
make the images again after the art changes, from the repository root:

    mkdir -p /tmp/kido-icon-source
    cp website/brand/float/kido-appicon{,-dark}-ios.svg /tmp/kido-icon-source/
    qlmanage -t -s 1024 -o /tmp/kido-icon-source /tmp/kido-icon-source/kido-appicon{,-dark}-ios.svg
    cp /tmp/kido-icon-source/kido-appicon-ios.svg.png app/Resources/AppIcon.icon/Assets/Light.png
    cp /tmp/kido-icon-source/kido-appicon-dark-ios.svg.png app/Resources/AppIcon.icon/Assets/Dark.png

`kido-light` and `kido-dark` are the one source of Kido's default
colours, also for a native client that does not run Ghostty's config.
The Swift package `app/Packages/KidoTheme` holds their background,
foreground, palette 1 (failure) and palette 4 (blue) as plain values,
so a client gets them without a parser or a copy of the files. Its
source is generated: `KidoThemeTests` (`app/KoTests`) parses the two
files with Ghostty, the one parser, and `make -C app kido-theme`
records the result. Without the record flag the same test fails when
the committed source differs from the parse, and `scripts/checks.sh`
runs it on every change under `app/Resources`. A client mixes its own
derived colours from these values. Kido.app does not use the package:
it reads the active theme, which can be a user theme, through Ghostty
(`GhosttyRuntime`).

The palette's Theme mode ([Command palette](#command-palette)) previews and
writes the theme. A preview never writes the file. `GhosttyRuntime` holds a
theme override: none, a preview or a session theme. `loadConfig` loads the
override last, as `theme = <value>` after the tiling block, so a single
value sets both appearances and a theme of the other appearance previews
anyway. Every reload applies the override, so an external edit of the file
during a preview keeps the preview. A preview step goes through the usual
reload path: every pane clones the new config, and the chrome and the open
palette card follow through `onConfigChange` (`PaletteView.themeChanged`).
The steps are debounced at 60 ms; the last selection wins. Closing the
palette ends the preview and goes back to the session theme if there is one,
else to the file. A session theme comes from the save step's "This session
only" row or from a failed write. It holds until the next successful write or
quit.

The picker writes through `ko_config_set_theme` (design-ko.md, 4.14),
which edits only `app.theme` and keeps every other byte. The written
value is always the pair; a pair equal to the file's pair writes nothing.
A file that changed during the write is not replaced (`SetError::Changed`);
the app shows it as a write failure (Theme mode, below), with the theme
kept for the session. The watcher sees the rename and reloads; the override
is cleared before, so the reload shows the written theme with no flash.

The fixed lines unbind Ghostty's `super+k`, `super+j`, `super+s` and
`super+shift+s`. The app has no Clear command, and Ghostty binds Command-K to
`clear_screen` by default. That action clears only the Ghostty surface,
which the server owns, so the key does nothing. Command-S and
Shift-Command-S are the sidebar's keys ([Sidebar](#sidebar)).

The sidebar list's background is the pure terminal background, the
paper of a focused pane, so the sidebar stands beside a pane or a Koa
page as one surface. AppKit's sidebar glass is not shown. The sidebar
has the terminal's light or dark appearance.

The sidebar's colours are the theme's, not the system's label colours:
one `Chrome.Theme` value, built from the terminal background (paper),
foreground (ink) and palette, holds every colour of the list. The
levels of ink (secondary, faint, strong, line, the edge) are the
foreground mixed into the paper; the accent, error, running and waiting
colours are palette colours 4, 1, 2 and 3; the band of the focused row
is the accent mixed into the paper. `app/App/Chrome.swift` holds the
amounts. A mix is per sRGB component (as CSS `color-mix(in srgb,
...)`). `NSColor.blended` is not used: it mixes in generic RGB and
gives a different colour. A reload gives the new value to the list and
its live cells. The command palette keeps the system's status colours.

A child row whose record has a `colour` draws its title in the ink of
that koa topic colour, so a topic reads the same in the sidebar and in
koa's page; nothing else in the row takes the colour, except the
label. The error colour wins over it, and a quiet title dims it as it
dims the ink.

A child row whose record has a `label` draws it in the clock's slot,
in place of the elapsed clock: the clock's font, gap to the mark and
centre line, never cut, so the title cuts before it. It is the
record's topic ink when the record has a colour, otherwise the
clock's faint tone, at full strength on an error or a quiet row,
because it is not status (design agent, 2026-12-13). The app does not
format it; koa writes "99+". The folded children line shows no
label.

A pane row shows its root record's `label` in the same slot, by the
same layout. koa in a page pane writes its unread total there (design-koa.md,
"Surfaces"); a root that OSC 7501 reports has none. Its ink is the
plain ink, never a topic ink or the error colour, with no pill: the
pane row has no topic, and red is only for errors (design agent,
2026-12-19). Its accessibility text is "N unread". At no label the
clock is back.
`webview/ui/topic-colour.css` is the one source of the hue rotations
and the ink rule: `app/scripts/gen-topic-colours.py` writes them into
`app/App/TopicColours.swift` (`make schemas`; lint compares). The
theme rotates the accent's hue in OKLCH and mixes in extended sRGB, as
WebKit does, so a colour outside sRGB is not clipped before the
display converts it.

The file reloads live, with no polling. The app watches the file and
its directory, so a save in place, a save by atomic rename, and the
creation or deletion of the file all cause a reload. A deleted file
gives the defaults. If the directory does not exist, the app watches the
nearest existing ancestor until the directory appears. If the file is a
symlink, the app also watches the directory of its target. A change to
another file in a watched directory does not cause a reload, and the
themes directory is not watched: an edited theme file applies at the
next reload of the config or Ghostty's reload action. A burst of events gives one reload. Ghostty's reload action
for the app also reloads the file.

Launch and reload build the config in the same way. A reload checks
each different theme path once, and compares the new string and the
bytes of the checked theme files with the loaded ones; if they differ, the reload applies
the new config to each live pane inside `PaneView.reflow`. A font change
changes the cell, not the grid: the surface keeps the server's grid at
the new cell, the new pixel size reaches the server as the window size,
and the grid comes back from the server. A change of only `window` or of
`clipboard.read` and `clipboard.write` leaves the string the same, so it
repaints without a reflow and does not end copy mode. The app gets the
config without surface propagation. The chrome of every window then
follows the new background and appearance.

The server has one grid per pane, so every pane has one font size. ⌘+, ⌘−
and ⌘0 change it on one surface, and `SessionView.fontChanged` gives that
size to every pane with Ghostty's `set_font_size:` action. Ghostty keeps a
size set in this way when the config reloads. Thus a reload that changes
`font.size` gives the new value to every pane of every window, hidden panes
included, after the pane gets the new config. The runtime compares the new
`font.size` with the one that it loaded last. A new pane starts at the
current size with the same action, so Ghostty also keeps its size. Thus a
reload that does not change `font.size` keeps one adjusted size in all
panes.

**The session's metric.** The cell and the font of a session do not come
from a pane: a session can show windows with no pane surface, and the
first attach, a cold window and a page need a cell to lay out and to
report a size. Each `SessionView` owns a `SessionMetric`
(`app/App/SessionMetric.swift`): one Ghostty surface in manual mirror
mode on an unattached view, which gets no bytes, no input, no pane
callbacks and no userdata, and whose renderer is not realized. Ghostty
gives its cell from the font and the scale alone, so the metric equals
the cell of a pane surface at the same font and scale. A font step,
`fontChanged` and a config reload act on the metric before the panes.
Its scale is the scale of the lowest-numbered retained pane (a detached
float included), else the session window's backing scale, else the
main screen's; the session reads it again before each read of the
metric and on a backing or window change. Ghostty calls back with nil
userdata for this surface, so the runtime's callbacks refuse a surface
action or a clipboard request with no pane. If the surface cannot be
made, the session has no cell and lays out nothing.

### Content

`PaneView.attach` calls `ko_view_open` with `history: true` for the
pane's surface. The core runs the view's restore
and feed callbacks on the view's own decoder thread, in the server's
order, so the surface never takes bytes of an older snapshot after a
newer restore. A restore is `ghostty_surface_restore_snapshot` with the
server's snapshot and its continuation limit for long APC sequences. The
feed gives bytes to `ghostty_surface_process_output` and a
`KO_FEED_RESIZE` to `ghostty_surface_set_grid_size`.

The server's size wins. The app never sizes a grid: only the decoder
thread does, at a restore and at a resize marker. A snapshot of another
size than the surface is swapped in at its own size, and then the
fork's `GridAdopter` gives the surface that size, off the renderer lock;
the old terminal is freed, not reflowed, and no second snapshot is
needed. The layout event on `/client` and the resize marker
on the view arrive in either order, so for one round trip a pane's frame
and its grid can differ. `PaneView.layout` draws the terminal at the
grid's size, anchored at the top left. That size is the columns and rows
of `PaneView.geometry` (`SurfaceGeometry`), which the decoder thread
reads after each restore and resize marker and hands to main, so main
never reads a grid that the decoder writes. Main refreshes only the cell
after a font, scale or config change. The pane's paper fills the rest,
and the pane's mask clips a larger grid.
`WindowView.present` sends the window's size at once, before it opens
the views. The `/client` link and the view links have no order on the
server, so a view can still take its snapshot at the old size; the
adoption and the resize markers that follow handle either case. A window
is ready for a visual test only when every shown surface grid is its
pane's size in the layout. A view closes only when its pane is gone or
the server restarted, and the pane then detaches. A lost view link
(`KO_EVENT_VIEW_LINK`, `ko_client/include/ko_client.h`) keeps the view
and its surface, and the core opens the link again by itself; input to
it follows [Kept input](#kept-input).
`PaneView.detach` runs `ko_view_close`
on a utility queue, because the close waits for a running restore or feed;
the pane, and its surface, stay alive until the close returns.

History is what the server's snapshot holds. The app loads no history of
its own and has no Load more. Copy mode freezes the content: entry moves
the feed state to entering, then frozen, and a frozen feed drops its bytes
and marks the pane dirty. Leaving copy mode asks for a new snapshot only
when the pane is dirty. Copy entry fails after `PaneView.copyEntryTimeout`
(2 s).

The surface's scrollback limits are the server's, from `welcome`
(`ko_client_limits`): the mirror contract (design-ko.md, "The pane's
terminal"). The app sets no scrollback of its own. Ghostty reads its
scrollback config only when it creates a surface, and one app config cannot
serve windows of several servers, so the decoder thread sets the limits on
the surface (`ghostty_surface_set_scrollback_limits`) after each restore: a
restore carries the snapshot's limits as adjusted to its size, not the
server's policy. A pane's history memory is thus bounded by the
server's limit under any output volume.

Each pane draws one thin overlay scroller, shown during scrolling or
hovering and fading afterwards. The scroller track spans the expanded content while its thumb and targets count whole grid rows. Ghostty's own scrollbar is disabled. The
thumb uses the mirror's history rows plus the screen, with a native-style
minimum knob size. The knob is one CALayer: a step moves it, and the scroller
never redraws a backing store. A hidden or faded scroller, or one in an
invisible window, does not move the knob, because each move commits a CA
transaction; a reveal or unhide moves it to the current geometry. Its colour resolves from the effective
appearance when the appearance changes, when it is shown and on hover or drag.
A reveal moves one fade deadline 1 s ahead. A burst arms one main-queue timer,
which re-arms only if the deadline moved, and then fades over 0.3 s.
Ghostty's SCROLLBAR action refreshes the scroller only while the app owns no
scroll target; while it owns one, the worker's applies publish the geometry.
The refresh is not a query on main: it queues one capture on the scroll
worker, at most one at a time, which publishes as output does
([Threads](#threads)).
Every precise wheel event adds its delta 1:1 to the
fractional target, including nonzero ended packets. At most one apply is
pending on the pane's serial scroll worker; it starts immediately and reads
the latest output-adjusted target when it runs. Its main callback coalesces
presentation, then applies a changed target.
Ghostty paces rendering with its own CVDisplayLink
(see [Threads](#threads)); token presentation remains immediate.
The app adds no deferred packet, easing or momentum filter.
The `mouse.scroll_multiplier` precision value is the user's speed
override. An active selection gesture uses integral wheel steps.
Thumb drags replace the target; a thumb press snaps once and suppresses
old momentum. Snaps apply the integral viewport directly on main before the
triggering input reaches Ghostty. A short viewport lock excludes worker applies
from that operation; pending applies retain their slot and read the aligned
target, while their obsolete presentation is rejected by the revision.
The pixel-scroll API returns geometry and signed whole-row viewport movement
from the same renderer lock as revision validation and mutation. A failed
attempt publishes neither; a committed move remains successful even if its
render wake fails. Snaps record only the successful attempt's movement, never
a separately sampled before/after difference.
Clicks, selection, typing, paste, IME, find, resize, font
changes and focus loss also snap and suppress momentum. Main publishes only the worker's successfully applied distance and
geometry to the thumb and presentation, not the requested target.
If all three revision attempts fail, presentation stays at the last success
and the target waits for another event or geometry update, with no idle retry.
A restore ends with a scroller refresh and one apply of the latest
target. Main snaps and resets stamp the revision captured before their
apply, so an older apply never appears current.
Live output shares the serial worker and pins a scrolled viewport,
adjusting its distance from the bottom; a zero target follows the bottom.
Hidden and occluded panes retain their renderer rules and do no idle
scrolling work.
`KIDO_APP_DEBUG=1` logs wheel timestamps, phases and deltas, and each applied
target's row and fractional pixel offset.
The thumb's range and size use the mirror's geometry. Colours resolve in the current
effective appearance when drawn.

Command-F opens a pane's native find bar. Find runs Ghostty's own search
over the mirror, which holds the whole history of the server's snapshot,
through the binding actions `search:<text>`, `navigate_search:next` and
`navigate_search:previous`, and `end_search`. Ghostty supplies the
highlights, the count and the selected match. The bar reads "i of N"
outside copy mode and "N matches" in copy mode. Each restart ends the
previous Ghostty lifetime. Ghostty tags totals and selected indices with
that lifetime's immutable generation and rejects queued events after it
ends. The surface's delivery epoch advances on each new search and both
public stop operations, including stops with no active search. Nonempty
edits in a live search keep its epoch. The runtime captures the main-only
epoch getter when accepting an action, then checks it again inside the
weak, asynchronous PaneView delivery. Clearing or invalidating without
restarting therefore rejects already accepted actions too. A replaced
search cannot inherit an old count or selection. End-search also captures
the find-view identity on main, so its queued close cannot close an empty
reopened bar, which has not issued a new Ghostty lifetime yet. Command-G
and Shift-Command-G (also Return and Shift-Return) navigate; Escape closes
the bar and clears highlights.

In copy mode, Command-F, `/` and `?` open or focus the same bar without leaving
copy mode. The bar searches the frozen mirror, with no restart on output. The count
reads “N matches”. `?` searches toward older text and `/` toward newer text;
`n` repeats that direction and `N` reverses it. The first result is the newest
match. Each selected-match event carries the match's first cell, and the copy
cursor (or the end of a `v` or `V` selection) moves there. Search never selects
the match or writes the pasteboard. A failed or empty query moves nothing. Return
in the field gives focus back to the pane and keeps the bar open. Escape or Done
closes the bar first and keeps copy mode; a second Escape exits. A query that is
open when copy mode starts stays, and it only highlights until a query edit or
`n`/`N`. After the bar closes, `n`/`N` reopen it with the same query and
direction. Copy mode exit closes the bar and starts no whole-history search.

In copy mode the app handles the mouse itself and forwards no mouse event to
Ghostty. Thus, no mouse report, `cursor-click-to-move` key or `copy-on-select`
write reaches the pty or the pasteboard, also under mouse-reporting and
alternate-screen programs. Mouse and keyboard share the copy cursor and the
`v`/`V` state. A click places the cursor. A drag selects. A double-click
selects a word and a triple-click selects the wrapped line (`V`). A drag after
a double or triple click extends by word or line. A Shift-click extends the
selection in its mode. A drag past the top or bottom edge scrolls every 50 ms
through the same scroll path as the keys, within the mirror's rows.

Outside copy mode, a left press with Shift as its only modifier enters copy
mode and starts a selection at the pressed cell. As a plain click does, the
press makes its pane the active pane and raises a floating pane. The app sends
that press, its drags and its release to neither Ghostty nor the program, so
the gesture works under every mouse-reporting mode and also when the program
requests shift capture (XTSHIFTESCAPE, `CSI > 1 s`). With shift capture, Ghostty reports a
Shift-click to the program and makes no selection (`Surface.zig`,
`mouseShiftCapture`). The drag then selects as in copy mode, and after the
release the selection and copy mode stay. A Ghostty selection that exists
before the press is extended from its start. Without one, a Shift double-click
or triple-click selects a word or a line. Entry is asynchronous. The app holds
the gesture and applies it when entry completes. If entry is refused or
cancelled, the app drops the gesture and does not send its drags and release
to Ghostty. A press with Shift and Command, Option or Control does not enter
copy mode. A Shift-Command press on a link or an image is the app's
([Image preview](#image-preview)). Other clicks and drags outside copy mode go
to Ghostty, which keeps its own mouse selection.

Ghostty's open-URL action sends links that it detects in terminal text and
OSC 8 links from the pane through its session to `WindowOwner.openLink`.
Links clicked in a webview page use the same policy. Before it calls the
app, Ghostty can replace matched text with an absolute path resolved
against the terminal's working directory. The action does not identify
whether the match was a path or a URL. The app requires an explicit file
URL rather than converting a bare path, so a resolved path cannot bypass
the URL scheme check.

A local window opens `http`, `https` and a `file` URL with an absolute
path, no user, password or port, and a host that is empty, `localhost` or
the `gethostname` of the Mac. A remote window opens only `http` and
`https`, because a file path there names a file of the remote host. The
owner refuses other links with a transient card, "Unsupported link"
([Notices](#notices)).

A right-click on a selection, in copy mode or not, opens a context menu with
two items: Copy (⌘C) and Prompt with Selection… (⌘O). The menu is built for each
click. Outside copy mode, Ghostty's `right-click-action` selects the word
before the menu opens. In copy mode, a right-click inside the selection or on
an empty cell keeps the selection, and a right-click on another word selects
that word. The copy cursor alone is not a selection. With no text and no
selection, no menu opens. Copy acts like `y` in copy mode and like Ghostty's
copy outside it. ⌘O is the key equivalent of an Edit menu item. In a
page that reports a composer state (koa's; [Webview panes](#webview-panes),
"The composer from a page") in an agent's view it reads "Quote
Selection" or "Focus Composer" and acts in the page, and the palette's
Prompt mode does not open; in a job view it reads as below and opens
Prompt mode with the job view's selection as the quote and the job's
owner preselected. Elsewhere it reads
"Prompt with Selection…" when the focused pane has a selection, in copy mode or
a Ghostty selection, and "Prompt…" otherwise. It enters the palette's Prompt
mode ([Command palette](#command-palette)), with the selection appended as a
markdown quote, or with no quote. ⌘O does nothing while copy mode is still entering. The title
follows the focused pane when the Edit menu opens. The item is disabled with no
focused pane, and when the pane's session has no agent that a prompt
can reach: no sidebar row of that session is an agent. Then ⌘O beeps and opens nothing, also in copy mode. In copy mode, `p`
enters Prompt mode only with a selection, and beeps without one. While copy
mode is still entering, mouse clicks are ignored, except that a held
Shift-press gesture continues. The wheel still scrolls.

### Images

Live kitty-graphics images from the view's feed reach Ghostty through
`process_output`, and Ghostty draws them. A mirror accepts only `t=d` on
every host (`kitty_image_media` is `DIRECT`): the pane's terminal reads
and unlinks a program's `t=s` object, so a mirror that also opened it
would race the pane, and a program can never make the app open, unlink or
read a shared-memory object or file. Every frame that the mirror cannot
fill (a refused `t=s`, a restored image, an edit of such a frame) is
pending with a stamp, and `PaneImages` completes it from the server's
frame resource (protocol.md, section 5).

After each restore and each feed of bytes, the decoder thread reads the
surface's pending generation; only when it moved does it list the pending
frames (`ghostty_surface_kitty_pending_frames`, the active screen first)
and queue the frames that are not already in flight. Every pending frame is fetched, not only the frames on screen: a
pending frame holds no pixels, and the list is bounded by the storage
limit. Each fetch runs on its own connection. A local
window asks for shared memory (`Ko-Accept-Shm`), maps the named object
read-only and gives the mapping to the surface
(`ghostty_surface_kitty_frame_adopt`), so a frame is never copied; on a
refusal the app unmaps it, and it never unlinks an object (the server
does). A remote window gets the pixels as a body and attaches a copy
(`_attach`); it keeps a bounded cache of recent bodies, so a copy-mode
resync does not download an animation again. A remote window runs at most
4 fetches at once (8 for a local one), because every fetch is one ssh
channel on the master's one TCP connection, and parallel fetches delay the
view's bytes. A fetch that failed after its retries, for example during an
outage, is queued again at the next welcome of the same instance. A local window keeps no
cache: a fetch by name is one small request. A not-found answer (evicted,
moved on) drops the key and leaves the frame blank, as the pane holds it;
a re-upload moves the stamp and fetches again. Another failure retries a
bounded number of times. The fetches of all panes of one client share
one bounded queue. Animations play from the
attached frames in Ghostty's renderer, with no app code.

The surface's `image-storage-limit` is the server's
`kitty_images_max_bytes` from `welcome` (`ko_client_limits`), not the
user's setting, so the mirror evicts what the pane evicts and a restore
keeps every image that the snapshot holds. An image that the mirror
cannot read yet (a shared-memory medium) takes the same replacement,
eviction and orphan rules as a read image, so the mirror's store stays
the pane's store until the pixels arrive.

### Image preview

A Shift-Command-click on a link or an image opens it. The app asks the
surface what is under the press (`ghostty_surface_content_at`). Ghostty finds
a link first: an OSC 8 link or a link that its `link` rules detect, without
their modifier rule. The link and the image are found at the same cell, with
the fractional scroll applied, and a point in a render band finds nothing. Else it finds the topmost kitty placement at the cell, in
the renderer's draw order (layer, z, image id). Thus, a link wins over an
image, and a placeholder placement is hit as the renderer draws it. When the
query finds something, the app takes the press, its drags and its release
away from Ghostty, also under mouse reporting, so the program gets no report.
A drag cancels the gesture, and only the release opens. A link opens through
Ghostty's open-URL action (`ghostty_surface_open_link_at`), as a
Command-click does. While Shift and Command are held over a link or an image,
the cursor is the pointing hand.

For an image, the hit holds the image's `transmission`, which stays during an
animation and changes when the program replaces the image. Ghostty's
`generation` changes at each animation step, so it is not the identity. At the
release, `ghostty_surface_image_copy` copies the pixels of the image's
current frame under the renderer lock, only while the transmission is the
same; the app frees the copy with `ghostty_image_free`. The preview is the
whole image at its own size, not the placement's crop or scale, and an
animation gives its current frame as a still image. Local and remote windows
do the same, because the pixels come from the mirror.

`ImagePreview` writes the PNG off main, in sRGB (gray for gray pixels). The
file is private to the user, in a private directory that the app sweeps at
launch and removes at quit, as it does for dropped file promises. One
`ImagePreview` for the app holds the one preview and is the panel's data
source and delegate, because the panel is shared. `OwnerWindow`, not the pane,
takes the panel's control, so the preview stays when its pane or image goes. The panel
opens with no source frame, and with an alpha of 0 when an `OwnerWindow` is key
(only it takes the panel's control, so the panel is never key and invisible): Quick Look shows a new file's panel
at a default frame before the preview loads and resizes it later, but it sets the
alpha to 1 only when it applies the fitted frame. A zoom from the placement's rect
would start at the default frame, so the panel does not zoom. Space and Escape close it while
it is key; Space never opens it. As in Finder, a click into the pane's window
or another Kido window keeps the panel open: every `OwnerWindow` takes the
panel's control while a preview is ready. A new preview, the panel's close and
a switch to another app end the preview and remove its file. The close of the
pane, the image or the window does not. The app removes the directory at quit.

### Focus treatment

In a window with two or more visible tiled panes, the focused pane is the
only one with the pure terminal background. Every other tiled pane gets
the shifted paper: the terminal background mixed 3% toward black on a light
background and 3% toward white on a dark one (relative luminance < 0.5), per
sRGB component. The titlebar and toolbar band does not: it is the pure
paper, as the sidebar is ([Sidebar](#sidebar)). Its own key, `window.unfocused_shift`, sets the amount, with a
3% default. A reload that changes only this key repaints the
panes. No pane draws a focus stroke, whether tiled or floating, in a
window or in full screen.
A single-pane window draws no shift on its pane while
its window is key, also under sidebar focus. Floating panes keep a 45%
theme-background overlay when they are not active.

Focus treatment follows the physical key window ([Float
windows](#float-windows)). The focused pane is the first responder's pane
of the key Kido window (`OwnerWindow.focusedPane`); a key sheet counts
as its parent window being key, and only the cursor turns hollow under
it, never the selection,
which is only navigation. Paper, overlay and Ghostty surface focus
all read it. While a float window is key,
its pane has pure paper and a solid cursor, every tiled pane of the main window takes the
shift, a sole tiled pane too, with a hollow cursor and no stroke, and the
other floats keep the overlay. A float's paper never takes the shift:
it is pure, under the overlay when the float is not focused. While the
main window is key, its focused tiled pane has pure paper and every
float has the overlay, the last active float too.

A key handoff between two Kido windows is one change, painted once.
AppKit sends resign-key to the old window before become-key to the new
one, and the state between them must not reach the screen. The app
records the key window (`OwnerWindow.keyWindow`) from every window's
become-key, sheets and panels included, and derives the input window
through the sheet's parents. A change of the input window, or of
whether the input window itself is key, repaints every window's panes
at once. A resign-key of the input window reads the key window one
run-loop turn later, so a become-key in that turn takes precedence.
A menu's window can become key while it tracks, and when the menu
closes AppKit makes the owner window key again without a become-key;
so the end of menu tracking reads the key window one run-loop turn
later, as for a resign-key.
The not-key rule applies only when neither a Kido window nor a sheet of
one is key.

A pane has Ghostty surface focus, and a solid cursor, only while it is its
window's first responder and that window is key (see the not-key rule
below). Thus, a key panel over the window, such as the
[command palette](#command-palette), or another frontmost app makes the
focused pane's cursor hollow without moving the window's first
responder.

The shift changes the paper, not the ink. Each tiled surface gets its own
clone of the app's Ghostty config with `background-opacity = 0` and
`background-opacity-cells = false`. Ghostty then leaves default-background
cells transparent and still draws explicit cell backgrounds, selection and
search highlights opaque. An opaque box under each tiled pane, the size of
its chrome rect, and the pane view's layer carry the pure or shifted paper.
Thus glyphs, the cursor, selection, find highlights and the COPY and
history pills keep their colours. A cell whose program sets an explicit
background equal to the default colour stays pure in an inactive pane.
A config reload clones the new config for each surface. On a
theme switch, Ghostty changes the app config, the app gives each surface
the new colour scheme, and each surface then asks for a reload of its own
config, which clones the current app config. The app sends the scheme
change only after it installs the new app config, so a clone never keeps
the old theme's foreground.

When the sidebar list is first responder, no pane looks focused: every
tiled pane takes the shift, and Ghostty draws the
active pane's cursor hollow because its surface is unfocused. Each
focus-treatment update, and each move of a pane view between windows, sets
every surface's Ghostty focus from the window's actual first responder, so
a reparented view does not keep a stale solid cursor. The sidebar has
no focus edge, docked or floating: the keyboard selection's outline on
its row is the one sign that the list has the keyboard. The active pane
stays remembered, and focus that returns to the terminal (a click, Escape)
restores its focused look. A mouse
action in the sidebar never makes a sidebar view first responder
([Sidebar focus](#sidebar-focus)), and a pane toolbar button does not
either. The pane grip is the
exception: it takes first responder for its drag and Escape.

The toolbar top line and the pane dividers use the terminal background
mixed 18% toward the terminal foreground, one device pixel, so they stay
visible between two shifted surfaces. A pane divider that meets the outer
edge of the tiled tree is drawn on through the outer margin to the
terminal area's edge; its hit area and the layout do not change. The sidebar's split divider uses the
same 18% on a dark background and 28% on a light one. An app-owned
one-device-pixel line covers AppKit's divider, through the toolbar band.
The docked sidebar casts no shadow. The separator and the floating
card's shadow are views of the theme frame. With the docked sidebar, the
separator's horizontal extent comes from the sidebar glass and its
vertical extent from the theme frame: after a change of the window's
height, the glass can still have its old height when the sidebar lays
out. The floating sidebar card has an ambient shadow, offset 4pt down,
around its 18pt corners. AppKit's glass shadow is cleared. Accent and
appearance-dependent colours resolve at draw time.

When the window is not key, no keyboard input goes to a pane, so no pane
looks focused. This occurs when another app is frontmost, another Kido
window is key, or a panel or sheet over the window is key, such as the
[command palette](#command-palette). Every tiled pane then takes the
shift, also in a single-pane window, the active floating pane takes the
inactive float overlay, and
the active pane's cursor is hollow. A change of key window
runs the same focus-treatment update as a change of first responder, so
when the window becomes key again, the previous look returns at once: the
focused pane's pure paper, or no focused pane if the sidebar list is still first
responder. A window that has never been key counts as key, so off-screen
test windows keep the focused look.

When a window becomes key (Command-Tab, a Dock click, a click on its
chrome), the active pane of the shown window becomes first responder,
unless the first responder is already a visible pane of that window or a
control inside it, such as its find field, which then becomes the active
pane on the server. A sheet over the window and docked sidebar keyboard
focus keep the first responder. The floating sidebar closes when the
window resigns key, except when a press on a float's Dock button
transfers key to a float of that owner. Then it stays open for the drop and closes when the
gesture ends. An open palette closes when the window becomes key. AppKit keeps a window's first
responder over resign and become key, so without this rule a stale
responder (the window itself, a hidden pane) survives the activation and
no pane takes typing. A window that becomes key while the session
applies a server change (a closing key float hands key to its main
window) selects nothing: the server's selection wins over the stale
responder. The palette's dismissal restores its saved
responder only while that view is visible and, when it belongs to a
pane, that pane is still the selected one; else the selected pane gets
the focus, as after a jump. The connection banner clears the first responder when it
shows; when a connection is ready and the banner was showing, the
selected pane gets the focus again in the same way.

Only a user action or a selection moves the focus between panes.
`OwnerWindow.makeFirstResponder`, which every focus change passes, applies
the rules for hidden panes, covered panes ("The selection of a page")
and focus requests from WebKit. A pane that is not shown (its ko
window is hidden, or another pane is zoomed) never becomes first
responder. A page does not take the focus from its script: when a script
focuses an element, WebKit asks the window for its web view, also for a
hidden page, and Koa's page does this at each load. The app itself
always asks for the pane's `inputResponder`, which passes the focus on
to the web view, so a direct request for the web view of a page without
the focus comes from WebKit and is refused. The page keeps its
`document.activeElement`, so the composer that it focused gets the keys
when the user selects the pane. A page that has the focus keeps it
through its own reload.

A pane command acts on the first responder's pane, and in sidebar focus
on the selected pane, a float too. Between the press of a key that
selects another window and the server's `selected` answer, the shown
window, the focused row and the first responder all still name the old
pane, so a command in that time acts on the pane that the user sees; the
answer changes all three in one run-loop turn.

One click on a pane in a window that is not key, or in an inactive app,
activates the window and focuses that pane, as in Ghostty's own app
(`SurfaceView_AppKit.swift`, `localEventLeftMouseDown`). A local
left-mouse-down monitor on each pane makes the pane first responder and
selects it on the server. The pane does not accept first mouse, so the click
itself reaches no program: no mouse report, no selection. A window with a
sheet or an open command palette does not take this focus. A click on a
pane in a key window goes to the terminal. The pane hover
toolbar's zoom, split, float and close buttons do not accept first mouse
either, so a first click on one only activates the window. The grip
accepts it, and the toolbar refuses window drags
(`mouseDownCanMoveWindow`): in the title bar band AppKit takes a
refused mouse-down as a window drag, which would move the window from
the top pane's grip. The window server starts other window drags itself
([Sidebar](#sidebar), "drag region").

### Runtime marks

A pane that runs in a runtime, or a routed pi's host pane whose tools
run in one, shows where it runs (design-runtimes.md, "Clients"; the
approved mockup is `app/design/runtime/`, `mockup.html` with its
`NOTES.md`). `RuntimeMark` (`KoModel/Runtime.swift`) is derived for
each pane from the model's `place` and the runtimes list once for each
model, and never stored: the runtime's record from the list and
whether the pane is routed, or, when the list does not have the
runtime, only its key (name and source) and whether the pane is
routed. The app turns it into
a colour (`App/RuntimeTint.swift`). A change of the panes that have a
mark moves grids and lays the window out again; a change of a mark's
state or colour only redraws its chrome and pill. A pane whose runtime is not in the list keeps the
name and the hashed colour and shows no state.

- **The stripe.** `PaneChrome` draws a 3pt band in the runtime's
  colour across the top of the chrome. It is at 55% in an unfocused pane, dashed (8pt on, 6pt at 35%
  of it, still) while the runtime starts, and at full colour when it
  failed: the pane's screen shows the message. A float has the band at
  the top of its content, under the title bar, and the bar has no mark
  of the runtime; a zoomed pane keeps its band.
- **The label pill.** `RuntimePill`, in the COPY pill's family, at the
  chrome's top-right (8pt in, 22pt high): a 6pt swatch, the name, then
  ` · tools` for a routed pi, ` · starting` with a spinner, or
  ` · failed: <message>` in red with the whole message as its tooltip.
  It is at most 300pt wide; the state text truncates, never the name.
  It is at 70% in an unfocused pane. It hides while the hover toolbar
  or the find capsule shows, and in copy mode when it would meet the
  COPY pill. It is not in the toolbar's hot zone.
- **The band is reserved** only for a runtime pane:
  `PaneLayout.tiled(_:alternate:band:)` moves the grid down by what the
  gap above it lacks of 3pt, through the render insets, so the band
  never covers a cell. The content frame, the chrome, the cell count
  and every coordinate conversion stay those of the grid, so a host
  pane's geometry is unchanged, and a runtime pane loses no row: the
  shortfall comes from the padding below the grid. A float's grid moves
  by the same rule.
- **The colour** is the configured `color` as given, else the hue
  `FNV-1a-32(name) mod 360` with saturation 0.73 and brightness 0.66
  on a light terminal background, 0.47 and 0.84 on a dark one
  (`Chrome.runtimeTint`). The stripe, both swatches and the palette's
  dot use it.
- **The limit of the band.** The band fits a pane whose cell is at
  least about 4pt high. Below that (Ghostty's 1pt minimum font gives a
  cell of about 2pt), the gaps above and below an inner pane's grid
  are less than 3pt together, and the stripe covers up to 0.5pt of
  the first row.

### Shutting down a runtime

File → **Runtimes**, after the connect items, is built when it opens
from the key window's runtimes, one item for each runtime of its
`Welcome`; the item of a session's runtime names the session after
the runtime. The palette's runtime step has the same action as its last
row ([Command palette](#command-palette)), and the sidebar's
[Runtimes section](#runtimes-section) has it on each row. All call
`WindowOwner.shutDownRuntime`, which `canShutDownRuntime` gates: the
action exists only while the runtime is starting or up. It sends
`ko_client_runtime_down`, `POST /runtimes/NAME/down` with `force` and,
for a session's runtime, its `session` query, so
the server ends the runtime's live panes and exec sessions first
(design-runtimes.md, "Down"). A remote window can do it too: its
forward reaches the remote server's host socket, not a runtime
listener, so the request acts as the user.

When live panes of the model name the runtime, the close
confirmation's window-modal warning asks first; dead panes and exec
sessions do not count, and with no live pane the request goes at once.
The confirmation and the close confirmation share one flow: a sheet
answered after a reconnect to another server instance sends nothing.
A failure shows a transient card with the server's text
([Notices](#notices)).

### Clipboard

A program's clipboard access (OSC 52 and the kitty protocol, OSC 5522)
reaches the app as server events, never through the mirror
(protocol.md, section 9). The surfaces get
`clipboard-read = deny`, `clipboard-write = deny` and
`kitty_clipboard = false`, so a mirror neither touches the pasteboard nor
writes a reply toward the pane; `ko-pane`'s terminal encodes every reply.
The app's policy is `clipboard.read` and `clipboard.write` of the
config: a read `deny` refuses every server read at once, `ask` asks
(below) and `allow` answers with no sheet; a write `allow` applies server
writes and `deny` ignores them.

A `clipboard_write` event writes the general pasteboard: every content
through `PasteboardMIME`, which refuses text with a NUL, text over 1 MiB
and an unknown type; one refused content drops the whole write. The
server sends writes only to clients whose window shows the pane, and `c`,
`p` and `s` share the one pasteboard. A `clipboard_read` event goes to the
one answerer that the server elects; the owner hands it to the pane's
`PaneView`, or refuses it when no pane of its session has that id. The
answer (`ko_client_clipboard_answer`) carries the requested types, the
available types when the read asks for the list, or nothing for a
refusal. The server's own limit (`MAX_CLIPBOARD` in
`ko_pane_wire/src/frame.rs`) refuses a
larger answer, and its 8 s timer makes the deadline exact. Clipboard
contents are not logged.

Before accessing the pasteboard, the first read asks: “Allow applications on “HOST” to read your Mac clipboard?” The sheet notes
that this also permits applications reached through SSH inside its panes.
**Allow for this connection**, **Always allow** and **Deny** grant or deny that
window's connection. A connection's Deny wins over its Allow, then persisted host grants; otherwise the read asks. A grant has one of three
capabilities (`ClipboardConsent.Capability` in `app/App/Host.swift`): a plain
clipboard read, a rich read of images, HTML and file lists, which asks with
its own sheet text, and an upload. Edit → Reset Clipboard and Upload
Permissions clears all persisted grants and every open window's connection
answer, without confirmation. Always allow is shared between windows and persisted in
UserDefaults by exact configured destination, with Local separately keyed.
SSH aliases are not merged with resolved hostnames; retargeting an allowed alias
retains its grant. Local is not implicitly trusted and includes SSH launched
inside local panes. Background test composition has no persistent grant store
and injects a named pasteboard; production supplies the general pasteboard.

The guarded WindowOwner presenter shows consent only in a visible window.
An unapproved hidden pane/window read is refused at once, never deferred;
the server can elect an occluded window's client, and the program then
gets its empty reply at once. There is one pending read per pane and at
most one consent sheet per host; additional reads are refused. Eight
seconds without a decision refuses; an overdue sheet answer does the same.
Pane removal, window close, eviction and connection retirement refuse the
pending read before freeing the surface. Late sheet responses are ignored.

A mode 5522 paste event stays in the app, because the mode is the
mirror's parser state: Cmd-V tells the program the available types, and
the program's next read of that pane within `PaneView.pasteEventTimeout`,
while the pasteboard is unchanged, is served without a sheet. A read in that window after the pasteboard
changed gets no contents.

Snapshot restore explicitly resets Ghostty's parser before it writes the
snapshot, including when its old state was mid-OSC. MANUAL_MIRROR
suppresses every other parser reply and every resize request
(design-ko.md, 4.3).

The server's election makes one answerer per read, so two attached apps
do not both answer.

Cmd-V and unsafe paste are separate from application reads. An unsafe paste is
asked about in a sheet showing its text, and completed exactly once: pasted,
or refused with an empty completion on Cancel or when its surface is freed.

**Uploads.** File drops prefer existing file URLs. A pane of the local
host that runs in no runtime pastes the original paths; every other pane
gets a copy. Dropped paths paste through
Ghostty's `paste_from_clipboard` binding like Cmd-V, not
`ghostty_surface_paste_text`, which completes a standard paste directly and
so skips the mode 5522 paste-event decision. If no file URLs exist, Kido
receives file promises on a dedicated operation queue into a private per-drop
directory in its process's private subdirectory of `$TMPDIR/kido-promises`
(all 0700). The process holds an exclusive flock on its subdirectory's open
file descriptor until exit. Reader callbacks are
nonisolated and send results to the main actor. A continuation and one
30-second timer wait for the source; there is no polling. Promise waits count
as uploads. Escape and pane disposal cancel them, and connection changes
prevent late results from pasting. Reader errors and timeouts show a
transient card ([Notices](#notices)).

Promised files use the same regular-file validation and copying limits as
other uploads: 64 MiB per file, 16 files, and 256 MiB total. Open file handles
keep their contents readable after Kido deletes the temporary directory.
Kido deletes it after validation and on failure, cancellation or timeout.
Late reader callbacks remove late writes and cannot paste. Owner invalidation
removes that owner's temporary files synchronously. At launch, Kido removes
only process directories whose exclusive lock it can acquire without waiting.
It holds the lock through removal and checks that the path still names the
locked directory. This clears crash and post-exit writes without deleting
another process's drops. Quit removes only this process's directory. Both
sweeps refuse symlinked parents and subdirectories. Cleanup does not depend
on cancelled tasks running in the termination loop.
Promised files never paste temporary paths, even in Local panes.

A copy is one request of ko's drop route for each file, in order,
through the window's own ko client (`ko_client_upload`), on the local
host, an SSH remote and a TLS server alike, over HTTP/1.1 or HTTP/3
(design-ko.md, section 5). The pane decides where the
file lands: on the server's host, inside the pane's runtime, or on the
target of a `ko ssh` in the pane, whose path the reply carries; the
app never names a folder
(design-runtimes.md, "A drop"). The client pulls the file through a
reader in bounded chunks, so a dropped or promised file is never held
in memory; a clipboard image is in memory already and is sent from
there. Escape stops
the paste at once; the transfer itself stops at the reader's next
call, so a file that the server already published stays until its
seven-day sweep. A server's refusal (`KO_ERR_REFUSED`) shows the
server's message, with the runtime's name when the pane runs in one.
A remote host asks for consent once per connection, or always allows
after "Always allow"; the local host never asks, also for a runtime
that is an ssh host, because the user chose where that pane runs.

A pane whose row is a `ko ssh` session (`.live(.ssh)`) asks before
every drop, in every window type, and the prompt names the target
and the destination; this prompt replaces the per-connection consent.
The app sends the foreground pid of the row that the prompt showed,
and the server refuses the drop when the pane's ssh session is no
longer that one; the server copies the file onward over ssh
(design-runtimes.md, "A drop"). A plain `ssh` is not detected, and
its drop lands on the server's host. Text and web links without files
or promises are refused.

Surfaces are kept per window, for the most recently shown windows of
any session while their retained panes total at most 32; the rest have
none. A window's retained panes are every pane view that it keeps,
shown or hidden ("Hidden pages"): a terminal pane's view has a
Ghostty surface, and a page pane's view has its web view in place of
one. A
window gains its surfaces when shown. Showing another window evicts the
least recent past the budget, never the shown one, off the switch path.
A surface is freed in `PaneView.deinit`, after the utility-queue
`ko_view_close` returned. A hidden surface is occluded and its renderer
released, but its view still feeds it; an evicted window opens its views
again when it is shown. Shown surfaces follow the app window's occlusion
during resize too. A visual test's presented-frame fence is an
asynchronous tokened render: its acknowledgement must match the pane's
backing dimensions, inset and viewport revision and target. Ghostty
discards a tokened presentation when the layer's pixel size changes
between the draw and the main-queue commit, when a newer surface
generation commits first, or when the surface is unrealized or zero-sized;
a current discarded request gets one asynchronous retry.

The ko layout document is authoritative: `Layout(window, visible:active:)`
builds the tree from the model's window (a zoomed window shows only its
zoomed pane, as the active one), every Ghostty surface is exactly its
pane's grid, and `PaneLayout` maps cells to points. On each axis a
pane's two inner paddings sum to one cell minus one device pixel, split
floor/ceil in physical pixels so surfaces and dividers stay on the pixel
grid. The border cell between two panes is then exactly their
paddings plus the one-pixel divider, so any tree, however asymmetric,
lines up with no surplus. Around the whole terminal area only, the
horizontal remainder is balanced over a 4pt minimum. Client rows are
floor((height - separator pixel - 12pt) / cell height), with device-pixel
rounding, reserving a 12pt bottom grid gap. The terminal area's top follows
the native safe area while the window has its band (sidebar closed or
floating), and is the window's top edge while the docked sidebar is
open, so the top panes resize on each toggle; PaneLayout reserves no
fixed titlebar height.
The tiled grid bottom is 12pt above the terminal area bottom, rounded upward
onto a whole device pixel if necessary: the gap is at least 12pt and less
than 12pt plus one device pixel. Left, right and bottom edge panes extend their chrome to the terminal
area bounds, owning the side margins and bottom gap as padding. Background,
focus treatment and padding input reach those edges; toolbar hot zones and scroller
strips follow the new pane boundary, with the knob still 4pt inward. The
content, chrome and divider tops respect the separator's bottom edge.
Below the separator, the global vertical subcell remainder sits above the
whole tiled tree. Only outer-top tiled panes expand upward into it, rendering
the bottom slice of their preceding history row through Ghostty's top render
inset in backing pixels. Every inner tiled top and bottom expands through its
vertical padding to the horizontal divider: the top uses the floor half and
the bottom the ceil half of a cell minus one device pixel. Following rows
and history are clipped at the divider, not the grid's padding edge; the
line remains above both panes and its hit/cursor zone wins over band input.
Outer-bottom tiled panes expand down to the window
content bottom through the bottom render inset, showing following rows when
scrolled up, clipped only at the window edge. At the live bottom there are no
following rows, so the band is plain background below the fully visible last
row. Empty history shows background. Alternate-screen panes keep their
unexpanded grid view and zero insets, leaving background in both bands. Zoom uses the same rule. Each top band runs from the grid top to the separator or split divider, possibly spanning several history rows. The full-width one-device-pixel separator sits at the supplied terminal-bounds top, rounded upward to a device pixel; outer-top vertical dividers meet its bottom edge. Dividers stay behind tiled panes and floats. During a stale-root shrink, terminal content is clipped below the separator without changing its grid. Committed floating chrome frames are bounded below the separator too; a float's local frame is not ([Float windows](#float-windows)).

PaneLayout returns the grid, expanded content, clipped chrome and paired render insets
for each tiled pane. Chrome uses the content rect for hit testing;
window-edge drops and their previews use the union of the visible tiled chrome.
Top and bottom band clicks only focus/select the pane once: no terminal mouse press or selection
starts there. Entering either band clears Ghostty's hover position. Band wheels
scroll primary history without sending application mouse reports.
Mouse and IME coordinates use the grid origin below the strip. Render insets
never enter set_size or set_grid_size, scroll distances, snaps, output pinning
or resize anchors; the live bottom remains distance zero. Floats stay inset-free
in the same shifted grid coordinate space. Floating bounds end at the same pixel-aligned 12pt bottom margin,
so a float's existing bottom padding remains above that margin. Dividers have
six-point hit areas; [Focus treatment](#focus-treatment) marks the focused pane; a
pane shows the window’s shared toolbar, a painted capsule, only in its top-right hot
zone: the toolbar frame plus 24pt to its left and below, clipped to the
pane. It splits, zooms and closes through the same commands as the menus.
The toolbar belongs to tiled panes: the grip, the splits, zoom, Float
Pane and close. A float has no toolbar; its commands are in its title bar
([Float windows](#float-windows)). Each button has its
label as its tooltip; Float Pane's follows its title. A button that can do
nothing is drawn disabled at 35%, never hidden (design:
`app/design/pane-drag/NOTES.md`). While Find is open,
the toolbar sits 48pt below the content's top, under the Find capsule. In
a float, Find, the capsule of a paused page and the pills are measured
from the content's top, which is the lower edge of the title bar.
The toolbar's grip drags a tiled pane: the target's outer quarters dock
left, right, above or below; its centre swaps. A 22pt
band inside the tiled area's outer edges takes precedence, docking across the whole
window. The grip is disabled while the window is zoomed, and for a sole
tiled pane when its session has no other window. Zoom has one predicate,
`effectiveZoom`: more than one tiled pane and a stored zoom. A single pane's
stored zoom, which ko_tui or `ko layout edit` can leave, counts as no zoom
in each test (the grip, Float Pane, Dock Pane, and a destination of a float).
Zoom Pane (the toolbar's button, the menu item and the palette entry) is
disabled for a window's only tiled pane, from one check
(`canZoom` in `App/Ko/LayoutEditor.swift`).
From its 4pt start the drag holds the closed hand, also over the source,
whose release puts the pane back; "not allowed" shows only over the chrome
where a release cancels. Window edges preview the resulting half-window;
centre drops preview the whole target for a swap. Pane edges show a 4pt
insertion bar, not a predicted size: the server computes the sizes, and a
prediction would duplicate its layout code. Window-edge drops let the
server handle already-spanning panes; one tiled pane has no drop targets
in its own window, and its grip reaches the session's other windows
through the sidebar (below).
The accent highlight follows
the effective appearance. A drop sends one `swap`, `dock` or `dock_window` edit, and
only the next layout moves the views; when it lands, the dragged pane is the
active pane, with no history entry. The mark on screen decides the release: a
ghost pops out, a bar or a tint docks or swaps, neither cancels. A click,
Escape, a plain release on the source, a release on a floating pane and a
release on chrome (the docked sidebar, the floating sidebar card, the tabs
band; with or without Option) cancel, send nothing and leave the layout as at
the press. A tiled pane does not drag while zoomed; a float does.
A tiled grip pops the pane out (design: `app/design/floats/NOTES.md`,
section A). Outside every target and outside the source, a ghost follows
the pointer after 4pt of movement. Its size is the pane's size, limited to
60% of the tiled area and not less than 20 columns × 6 rows, with the
height of the title bar above it. The pointer
keeps its position relative to the grip, thus it is in the bar. Option over a target or over the
source shows the ghost instead of the bar. The drop sends a `float` edit
with the cell geometry of the ghost below its bar (PaneLayout's inverse), and the float becomes
the active pane. The last tiled pane shows no ghost.

**The drop targets of a float** are in the main windows of its
connection. `WindowOwner.floatDropView` finds the main window by the
screen point, front to back in `NSApp.orderedWindows`, among the
visible main windows of the same server instance and session whose
shown ko window is not zoomed (a dock beside a pane hidden by the zoom
would hide the docked pane too); float windows are never targets. That WindowView computes the target in its own
coordinates and draws the one bar; the dragged float's WindowView
clears the bar of the previous destination when the pointer leaves
it. No window changes order, and no main window switches what it
shows: a ko window that no main window shows offers no target. The
drop goes through `SessionView.dockFloat`: a refused edit shows its
notice and the float settles back; when the edit succeeds,
the receiving owner selects the docked pane on its own client and
its main window becomes key. When another Kido window received the
drop, the source owner selects the server's repaired focus of the ko
window it showed (that window's `focus`, always a tiled pane) and keeps showing it,
because its client's selection would otherwise follow the moved pane
to the receiver's ko window. A float docks at a pane edge or at a window
edge, and it has no centre target, because a float cannot swap; a float never
shows the pop-out ghost.

**The drag of the Dock button.** A press of a float's Dock Pane button
starts a pane drag with the float as its source (`WindowView.beginDock`).
A release within 4pt is the click: it runs the button's command once.
After 4pt the float stays at its place, dimmed with `outageAlpha`, and
the chip with the pane's name follows the pointer with the closed hand.
The chip is a child window of the float, because the float can cover a
child of the main window. The targets are those of a tiled pane that
arrived in another window (pane edges, window edges, the rows of
another window of the session with their 600ms, and New Window), in
each main window that `floatDropView` finds. There is no swap and no
ghost. The float covers what is under it: a pointer over its frame has
no target, also where it stands on the sidebar. Escape, a second click,
the loss of the key window and a release on no target show the window
of the press again and send nothing. A refused dock shows it again too.
To show a window in this drag leaves the focus alone
(`showWindow(_:keepingFocus:)`): the float stays the key window, because
the loss of the key window ends the drag. A different Kido window in
front of the sidebar takes the drop, not the rows under it. A drop on
New Window shows the window of the press before it sends the edit, so
the history records that window as the one that the user left.
The drop holds the float in `awaitingDock` and goes through
`SessionView.dockFloat` with the window of the press, so a dock into a
window that the drag showed records one visit. The button takes the
first click of a float that is not key. Space, Return and VoiceOver run
the command without a drag.

A press on the title bar with Option held starts the same drag
(`FloatWindow.sendEvent`), but a release within 4pt then only selects the
float. The app cannot stop or follow the system's drag of a window, so
Option counts only at the press. While Option is held, `isMovable` is
false, and the window server does not start its own move. The window
reads Option when it changes and when the pointer moves over the float,
because an app that is not active gets no change of the modifiers. A
press that the system can take never starts the dock drag, so a float
does not move and dock in one gesture.

The dock drag makes the float's content first responder, so Escape
reaches it, and the end of the drag gives the first responder back to the
pane. While a dock waits (`awaitingDock`), the raise of the active float
sends no z-order `float` edit: the client core applies a `float` edit for
a tiled pane as a new float, so a late raise would float the docked pane
again. A drag holds its cursor, with the window's cursor rects disabled
until release or cancellation. Disconnect, removal from the window,
window resignation or closing, and app deactivation cancel the drag.

PaneLayout owns the point-to-cell inverse and floating bounds. Nothing is
persisted. Ghostty remains exactly the server's whole-cell grid, with the
fractional size remainder in the right and bottom padding. Full placement
assigns each pane's final frame once. Placement skips unchanged backing,
toolbar and scroller frames and retains an installed mask rather than
assigning it again. A refused edit shows a transient card.

Option means "the other layer" in each pane drag: on a tiled grip it
pops the pane out, on a float's title bar it docks the float. A drag that
moves a pane starts only at a tiled pane's grip, or at a float's title bar
or Dock button; a
drag that starts on a sidebar row or a tab changes the order of
windows only. So the marks never mix: a line is "between" (a pane
edge, a window's place in the order), a tint is "this region", an
outline on a window's rows is "into this window", and a ghost or a
chip is the dragged pane.

**Through the sidebar** (design: `app/design/pane-drag/NOTES.md`,
`sidebar-drop.html`). A tiled grip drag, and the drag of a float's Dock
button, reach another ko window of the session by the sidebar. The text
below describes the grip; "The drag of the Dock button" above gives the
differences of the float. `Sidebar.paneDrop(at:source:)` names the
place under the pointer as a `PaneDropPlace`: the pane area or
outside the window (the plain drag), the rows of a window that can take
the pane, New Window, or a place that refuses (the shown window's rows, the heads,
the rows of another session, host or stopped session, "+ new
session", gaps between entries, the fixed controls, the tabs band).
From the first frame over the
sidebar the drag's mark is a chip with the pane's name at the pointer,
to the end of the drag, with no ghost and no pop out; the route never
returns to the plain drag. The rows of every window that can take
the pane stay at full strength; what refuses by scope (other
sessions and hosts, stopped sessions, "+ new session", a zoomed
window's rows) and the pane's own row are faint
(`SidebarView.paneDrag`). "Not allowed" is the pointer over each
refusing place; the closed hand elsewhere. The pointer on a window's
rows gives them a 1pt accent outline and an 8% accent fill, and
after 600ms (`SessionView.springLoadDelay`, which a test shortens)
the main window shows that window (`WindowOwner.showWindow`): a
change of the shown window only, with no selection and no history
entry. Rows of another window start the time again. A layout that
zooms or removes the window under a still pointer only makes its
rows refuse: the timer asks `paneDrop` again when it fires. In the
shown destination the rows keep the outline for the rest of the
drag, and the destination's WindowView computes the target and
draws the mark, by the handover of a float's dock drag: pane
edges (the bar) and window edges (the tint), never the centre swap,
because the swapped pane would go to a window that is no longer
shown. The pointer can go back to the rows of another window. While
the destination is shown, the client's selection stays in the
source window, so `SessionView.springLoading` (derived from the
views' drags) keeps the owner's model update (`WindowOwner.receive`)
from showing the selected window again. The source WindowView owns the drag and its claim;
its grip is hidden with its window, so from the sidebar on, the drag
takes its events through a local event monitor of the source view,
which consumes them, so no pane or row gets a click or a key during
the drag. Every exit removes it. A release on a target sends `dock`
or `dock_window` for an edge, or `break_pane` for New Window. It
arrives as the palette's move does (below). A release elsewhere,
Escape and a second click cancel: the press
window is shown again and its pane gets the keyboard back, with no
history entry. A layout that removes the source pane, or removes or
zooms the shown destination, cancels too; inside a layout update the
press window is shown when the update ends, after the views adopted
their panes. The last tiled pane of a window may move: its window
goes with no alert, because no program ends.

**New Window in the sidebar.** After 4pt of movement by the Move
grip of a tiled pane, or by the Dock button or the Option drag of a float, all free space below the last entry
of the source owner's sidebar list becomes one drop target. It follows
all child rows, other groups, stopped sessions, recent hosts and
“+ new session”. None of those rows is part of the target.
The scroller, Runtimes and the fixed filter stay outside it. The rule
is the same in a docked or floating sidebar. A collapsed sidebar
stays closed. A sole tiled pane or a zoomed tiled source has no such
target, as in the palette. A float can move even if the shown window
is zoomed. A resize or reorder has no such target.

The first row of the target shows “+ New Window”. In either grouped
filter, “ · session name” identifies the source session, even when its
rows are folded or out of view. Only the name can truncate. The list
reserves at least one drop row after its last entry, including the
usual bottom padding. It adds scroll space without moving any row or
changing the size of the viewport. The bottom 24pt of the viewport
scroll the list down even under a still pointer, until the full drop
row is in view. `app/App/SidebarView.swift` sets the step and bounds;
`app/App/WindowView.swift` owns the timer.
Each step checks the pointer again. No row spring-loads during the
scroll. Leaving the edge, loss of eligibility or the end of the drag
stops the scroll. A row can then start a full 600ms wait again.

The closed hand, 1pt inset accent outline and 8% accent fill apply
to the entire visible target at once, with or without Option. Its
corners are square. It replaces all other destination marks. A tiled
drag keeps its chip, and a float stays dimmed at its place. The chip follows
the pointer. It moves above the pointer to avoid the screen edge or
the label and clears the label by 4pt. Away from the target the
usual drag rules apply.

The drop checks the source and target again. A different main window
or float in front of the target blocks the drop, and so does the float
of the drag. The chip does not. The drop sends one `break_pane` for the existing pane, not a
request to start a program or open a macOS window. The drag and the
palette name the source session and the unzoomed source window or
float. The client core checks the source again on each layout retry.
The new ko window follows the tiled source window, or comes last in
the float's session.
The end of the drag removes the extra scroll space. The list keeps
its offset unless it is past the new end.

**The arrival of a move to another window** (the drag and "Move Pane
to Window…"). `WindowOwner.submitSelecting` sends the edit, then
shows the destination and selects the moved pane. The source of the
move is the window where the moved pane is tiled before the edit (a
float's is the shown window); `Edit.movedPane` names the moved pane
of `dock`, `dock_window`, `break_pane`, `float`, `unfloat` and
`swap`. When a key float moves to New Window, the owner gives the
keyboard to the moved pane in its main window. The move must not take
key back from a different owner.

Not built: the title-bar tabs as spring-load targets; a tiled grip
into the ko window that another Kido window shows; a pop out after a spring-load
(the design keeps "no ghost after a spring-load"); the other palette
commands of the relayout review (Swap with Next or Previous Pane,
Equalize Panes, Move Window Left or Right).

The commit drags (a tiled grip and the dock drag of a float) send one edit
on the drop, so a cancel restores the layout and the shown
window of the press; a selection that the press made stays. The streamed
drags are the exception: a move or a resize of a float window and a divider
send their edits while they run. A cancel of a divider drag keeps what the
server applied, and the system's drag of a window has no cancel in the app.

Every gesture is one typed `Edit` (`KoSchema.Edit`) through the window's
`LayoutEditor` (`App/Ko/LayoutEditor.swift`). One edit is in flight, on
the editor's serial utility queue, because `ko_client_edit` waits for the
server; the core applies the edit to the newest layout and sends it again
after a conflict. A waiting edit with the same key (a divider or a float)
is replaced by a later one, so a drag sends only its latest step. A float
has a second key (`cell`) for the edit that sends a new cell size, because
that edit has no position and must not replace a waiting move. The
editor holds the gesture's optimistic state while an edit is in flight and
until a layout event shows the revision of the last accepted edit; then
it reports the gestures settled. A failure ends the hold and shows the
core's message. A divider drag is a `resize_pair` edit, a float move or
resize a `float` edit, a grip drop a `swap`, `dock`, `dock_window` or
`break_pane` edit.
The pane commands map to `split`, `resize_by`, `toggle_zoom`, `float`,
`unfloat` and `equalize` edits. One menu item (⌥⌘F) floats or docks the
focused pane. On a tiled pane its title is "Float Pane", and it sends
`float` without geometry, so the client core places the float. On a float its
title is "Dock Pane", and it sends `unfloat` into the ko window that the
main window shows when it shows the float's session, else into that
session's last shown window: to the right of the float's parent when the
parent is tiled in that window, else of the window's `focus`, the tiled
pane that was active last. The item is
disabled while zoomed and for the last tiled pane. The core evaluates `resize_by {pane, edge, delta}` and
`toggle_zoom` against the newest layout, so
two presses inside one round trip are two steps: the divider on the
`edge` side of the pane moves toward that edge (for the last pane of a
split, the divider before it), and a resize while zoomed unzooms first.
`ko_client_edit` returns the id of what an edit created with the new
layout;
a directional pane select is `ko_client_select`, not an edit. After a
split the new pane is selected, after a zoom the zoomed pane, and after a
float or a dock the pane that moved. When
the active pane changes while a pane of the window has focus, the focus
follows it. Session and window creation, session rename and window reorders are
edits too (`add_session`, `ensure_session`, `add_window`, `rename_session`,
`reorder_windows`); the app has no session reorder. A reorder keeps its order on
screen until the layout shows it. `App/Ko/LayoutEditor.swift` builds these
edits; `ko layout edit EDIT-JSON` sends the same typed edit from the
command line.

Frame changes place only the shown window; membership and stacking are
reconciled only when the layout's topology changes or the window's
visibility changes. A hidden window does not reconcile, and showing it
reconciles; a session's float layer, which is never shown, reconciles
on each change of its floats. Terminal focus survives resizing and sidebar collapse;
showing another window or creating the active pane’s view can move focus.

The standard window buttons are AppKit's: the toolbar re-lays them out
at will, so nothing moves them. The fixed top clears them and the
sidebar toggle, which AppKit keeps in the collapsed titlebar,
so the terminal never moves vertically when the sidebar collapses.

### Float windows

Each float is a `FloatWindow` (`App/FloatWindow.swift`), a titled macOS
window at the normal level (design: `app/design/floats/NOTES.md`, section
H). The system does its move, its resize, the zoom, the window tiling, the
shadow and the corners. The title bar has the system's height and
the terminal's paper, with no line under it. It has the traffic lights,
the title and the Dock Pane button (`NSTitlebarAccessoryViewController`),
whose box takes the presses over the height of the bar, so the strip above
the button does not move the window. The button hides when a narrow float
would put it nearer than 8pt to the zoom button. The red button asks the
close question of Close Pane (`windowShouldClose`). The green button
zooms. With Option, the system's red button asks every Kido window to
close. A float is independent of the main window: a move, a resize, a
miniaturize or a full-screen change of the main window, a tab or session
switch and a zoom leave it on screen. It is an ordinary window that
stays on the Space where it opened, with `fullScreenAuxiliary` for
full-screen Spaces. It takes part in ⌘\`
cycling, Mission Control and the Dock menu under its title, the pane's
title. It has no miniaturize, and no window of the app becomes its tab. Hide Kido hides
it with the app. The float window has the main window's `WindowOwner` as
its delegate, so the owner's callbacks that belong to the main window
(frame save, close, miniaturize, full screen) check that the
notification's object is the main window; otherwise the close of one
float would end the client.

**Full screen and the floats.** macOS moves the titled windows of an app
after one of its windows enters or leaves full screen, and the move comes
after the end of the change. It would change a float's place on the
server. So each full-screen change of any Kido window locks each float
(`isMovable` is false), and the next move of the pointer over the float
ends its lock. A different change of the screens moves a float as each
macOS window, and the float sends its new place.

**Which floats show.** A ko session has one list of floats, and no ko
window owns a float (docs/protocol.md, section 7). A `SessionView`
holds a `WindowView` for each ko window that it shows or showed
recently, with only that window's tiled panes, and one float layer for
each ko session with floats (`SessionView.floatLayers`): a `WindowView`
whose content is `.floats(session)`, never shown, laid out from
`Layout(floats:)` on the owner's own viewport (`PaneLayout(viewport:)`:
the cell grid of the pane area, never the extent of a ko window, so a
switch to a window of another size moves no float). The layers cover every session of the server,
not only the shown one, so every float of the server is on screen from
the layout that creates it until it is docked, closed or its pane goes,
whatever ko window or session the main window shows, and a close of the
ko window that showed it keeps it. A float of a session that the main
window does not show stays on screen (decided 2026-12-13): a float is
the user's own window, and session floats changed the model, not the
visibility. The eviction of hot surfaces is
only for the windows' views; a layer stays while its session has a
float or a remembered dock. The layer owns one float window for each
float of its session, keyed by the layout pane, and moves the float's
pane view and chrome into it. When a pane changes container (a
float docks, a tiled pane floats, a last-window promotion turns a float
into the window's pane), `SessionView.update` moves its pane view and
chrome from the source view to the destination view (`take` and
`adopt`), so the surface is not made again. While the owner is down and
the banner veils the panes, the float windows hide.

**The owner of the floats.** Of the Kido windows connected to one
server instance, the first in `owners` order (creation order, not the
AppKit order) shows the floats; the others show none
(`WindowOwner.reconcileFloats`, which runs on every snapshot, on a
close and on a switch to another place). When the owner closes or
switches away, the next window on that server takes its
float windows with their frames and the layers' dock memory, layer by
layer (`takeFloatHosts` and `adoptFloatHosts`): the native windows
move, and the destination makes
its own pane views and chrome, because the old ones belong to a client
that closes. A reconnect keeps the old SessionView until the new model
arrives and adopts its floats only when the server instance is the
same. When the last window on the server closes or switches to another
place, the float windows close; the panes live on, and the floats come
back when a window shows the place again. A relaunch starts with no local frames.

**Order.** A focus route that lands on a float orders that float front
(`FloatWindow.raise`), and the layout pass that applies the shown focus
(`WindowView.update`) sends a `float` edit of the z order when the new
active pane is a float under another, so other clients see the raise.
Only a change of the focus raises, and a press on the active float: a
layout that only changes the order, such as another client's raise,
sends nothing. A focus on a tiled pane leaves the float windows where
they are in the window order.

**Position.** The window's own frame is the place of a float; the app
keeps no copy. `FloatWindow.Position` says what the frame stands for: the
layout's cells, the user's place with the cells that were sent for it
(`local`), or a move or a dock that waits for its edit to settle. The
cells of a float count its content, never its title bar. A float with the layout's
position follows its cells in the owner's pane area; a move of the main
window turns it into a local one at its current place
(`freezeFloatOrigins`), so it does not follow the window, while a
resize or a full-screen change does not.

Each move or resize of the window that the app did not make goes to
`WindowView.hostChanged`. It sends one `float` edit when the cells change,
so a drag sends each new cell and needs no end of the drag, which the
system does not report for sure. That edit always has x, y, cols, rows and
the app's `cell_px`, so a later edit can replace a waiting one without
loss. AppKit also posts `didMove` with an unchanged frame when the main
window changes size around a float; `movedBySystem` refuses it. The position is clamped into the owner's own viewport (the cell grid
of the pane area, not a ko window); the size is rounded down to whole
cells and not clamped, so a float can be larger than the pane area. The
server stores the cells as given, so the echo equals what was sent. A
resize of the main window sends nothing and changes no float's cells.

A window that the system tiles or zooms has a size between two cell sizes, and the
app must not cut it, because that ends the tiling. So one rule gives the
frame of a local float: a frame that holds the layout's cells stays, and
the rest of less than one cell is paper at the right and the bottom; else
the top left corner stays and the window takes the size of the layout's
cells. The rule also serves a resize by another client, a refused edit and
a change of the font, which keeps the cells. When the edits settle, the
float stays local if the layout's x and y equal what it sent, else it
takes the layout's place. Because the server never moves a float, every
layout that changes x or y is another client's move and releases a
local place (`releaseMovedFloats`).

AppKit can correct a frame that the app sets, for example to keep the bar
on the screen. `FloatWindow.place` keeps the frame that it asked for and
the frame that it got, so the same request is no change. A corrected place
sends nothing: two Macs with different screens would correct each other
without end. A window that AppKit made smaller sends its cells once
(`fit`), because a size can only shrink.

A change of the app's cell
size sends one `float` edit with the new `cell_px` for each float that
this owner shows; a layout whose `cell_px` differs from this Mac's sends
nothing, so two Macs on one server do not alternate. A pop out holds the
ghost's frame until the float appears, and a dock holds the frame until
the layout shows the dock.

**Float again** (design: `app/design/floats/NOTES.md`, section F). A
session's float layer also remembers a docked float
(`WindowView.FloatMemory`): when a layout turns a float tiled, by any
route (Dock Pane, the dock drag, another client's `unfloat`), the
float's screen frame and its cells become `docked` in the layer,
whichever ko window the pane is tiled in now. Float Pane on such a pane, from
any Kido window, runs on the owner of the floats (`floatAgainEdit`): it
sends the remembered cols and rows, and x and y as a move of that
origin at the current cell size would send them, and the state waits as
`refloating`. The float that the layout then shows takes the remembered
top left corner as a local place at the layout's size; AppKit can move it
onto the screen. The memory
is the layer's, so a dock into any ko window of the session keeps it,
and no state moves between window views. The memory is used once: any layout that shows the pane as a float ends it,
also a float from another client, which shows at its cells. A failed
edit returns the state to `docked`. A pop out by drag replaces it with
the ghost's frame. It keeps the session's layer, it moves with the float
windows at an adoption, and it goes when its pane leaves the session.
A relaunch starts without it.

**A window, not a row.** A float's identity is its window title (the
Dock menu, Mission Control, ⌘\`); nothing is drawn over its content for
it, and a page's `--ko-inset-top` is 0 in a float. A float has no
sidebar row ([Sidebar rows of floats](#sidebar-rows-of-floats)). The
palette, ⌘\`, the Dock menu and Back/Forward are the ways to reach it;
Back and Forward act from the main window only ("Commands while a float
is key").

**One drag engine.** The state of a pane drag stays in WindowView, for a
tiled pane and for the dock drag of a float, and every point of a drag is
a screen point. Insertion bars draw in the main view;
the pop-out ghost is a transient, mouse-transparent child window, so it
can pass the main window's edge.

**Focus.** A float window can become key and main, as any macOS window, so
the title bar of the main window is then grey
([Focus treatment](#focus-treatment)). When a key float hides or goes, also
with its close question open, the app gives the key state to the front
main window of the same server on the active Space
(`FloatWindow.withdraw`), because AppKit would select any window in front. A float that becomes key makes
its pane the active pane; the main window keeps the ko window it shows
(`WindowOwner.shownWindow`), so the main window's tabs and title come
from the shown window, and the sidebar from the server's selection. A
focus route that lands on a tiled pane switches the main window to it;
one that lands on a float never does: a focus on a float changes no
ko window's `focus`, so the shown window keeps its active tiled pane.
When a focused float goes, the server's selection is the shown window
and its `focus`, and that pane takes the keyboard. A selection that moves
from a window's view to the float layer, or back, moves the keyboard with
it (`SessionView.update`) only while a pane of the SessionView has it, and
makes the target's native window key only when the old one was key; the
sidebar, the palette and a sheet keep their focus. Dock Pane from a
float whose session the main window does not show shows that session
at its last shown window first, and
the dock drag of a float offers the drop targets of the ko windows
that the main windows of its connection show (the drop targets of a float, above). `WindowOwner.owns` maps a window to its owner
(the main window or one of its float windows); `inputWindow` and
`inputResponder` give the key one of them and its first responder. The
menu commands, the palette, the attendance and the focus report use
them, so the Pane menu acts on the float's pane while the float is key.
A float on screen counts as attended while the app is active, whatever
the main window shows or whether it is key (`attendedPanes`), for the
seen marks and the clipboard-read prompt.
A sheet of the main window is modal for its float windows too. A
close alert for a float's pane is a sheet of that float's own window,
so it stays on the float wherever the float is, and it is modal to the
float only: the main window keeps its look and takes clicks. AppKit
places the sheet: on macOS 27 it centres a sheet on a window taller
than the sheet, so the app does not position it. A key sheet counts as its window being key
([Focus treatment](#focus-treatment)): the float keeps its pure paper and
the main window's tiled panes take the shift; the focus report goes false only while
the input window has a sheet. Hiding or detaching a float aborts its alert.

**Commands while a float is key.** Nothing acts on the main window
through a float (design: `app/design/floats/NOTES.md`, section F, which
gives the table). `CommandScope` (`App/Commands.swift`) classifies each
command and menu item as app-wide, the input pane's, or the main
window's; one classifier serves the menu validation of every target
(`PaneView`, `WindowOwner`, `AppDelegate`, `SessionMenus`, `Sidebar`),
the pane commands that a Ghostty binding sends, history and the
palette. A main-window command is unavailable while the input window
is a float; while the palette is open, the input window is that of its
saved responder, not the panel's. The main window's commands are the
splits, Select Pane, Next and Previous Pane, zoom, resize and equalize,
the Window and Session menus and their lists, Close Window, Hide and
Focus Sidebar, Back and Forward (also the mouse's buttons on a float)
and full screen. Close Pane and Dock Pane act on the float's pane;
New Session, New Window and New Agent create on the float's server and
show the result in the main window. A disabled item's key does
nothing in the float's program either: `OwnerWindow` consumes a key
event that matches the key equivalent of an unavailable main-window
item of the main menu before a terminal or a page receives it, and
matches it against the menu items, so a changed key equivalent needs
no second table. ⌘\` stays AppKit's and is the keyboard's way back to
the main window. `WindowOwner.perform(.jump)` is not a command of the
main window: the palette, links and the server's focus still navigate
to floats.

### Webview panes

A terminal pane whose row has `webview.page`, and every page pane,
shows its program's page
(protocol.md, section 16; the design is in
[design-webview.md](design-webview.md)). "Page panes" below gives
what differs for a pane with no terminal.
`app/App/WebviewPaneView.swift` holds one WKWebView as a chrome view of the
pane, below the copy label and the find bar, over the pane's whole
bounds. The surface keeps its view and its feed under the page, so
`leave` shows current terminal content with no snapshot. The owner's
hello declares `webview` as `inspect` when `app.webview.enabled` is on,
else `none`; a reload that changes `enabled`
reconnects the owner, so the server's `supported` stays true only while a
client shows pages. With `enabled: false` a pane in webview mode shows its
terminal content.

**Loads.** The page is `ko://pane_N/` plus the row's path. The `ko:`
scheme handler sends each request through `ko_client_webview_fetch` and
streams the response head, the body chunks and the end into the
`WKURLSchemeTask`; WebKit's `stop` cancels the fetch. A page has a cap
of fetches in flight and of fetches that wait, in arrival order
(`maxActiveFetches` and `maxPendingFetches` in `WebviewPaneView.swift`);
the next one fails with `resourceUnavailable`. WebKit does not decode a body that a
scheme handler delivers with a `Content-Encoding`, so the core refuses
a response whose encoding is not `identity`: through `ko webview
serve` the page gets `502`, and from a program that speaks the serve
stream itself the page's fetch fails. A row with
`serving: false` shows the pane's paper, then a spinner, in place of the
page ("Page panes" below, "Not serving"); the row is the one source of that state, so a fetch's status
does not change it. A change of the path or of `serving` loads the page again.
The document's state is one value (`Document` in
`WebviewPaneView.swift`). A document starts to load when WebKit starts
the provisional navigation, not when WebKit asks for the policy: for a
navigation in the same document (a fragment link, a change of
`location.hash`, or the history between fragments and `pushState`
entries), WebKit can ask for the policy but starts nothing, so the
document, its generation and its focus stay. A main-frame load that fails, or whose response is not `2xx`,
shows "The page did not load." with the reason and Reload in place of
the page (`app/App/PagePlaceholder.swift`), never the response body. WebKit gives the navigation response of a custom scheme
as a plain `URLResponse` without the status, so the scheme handler
fails the task of the loading URL when its status is not `2xx`. A
fetch of the old page for the same URL during that load is also
refused; that window is accepted. Reload, a script's reload and a
change of `serving` load again.

WebKit gives a scheme handler a request body only as `httpBody`, never
as `httpBodyStream`, and a `fetch` whose body is a `Blob` or a
`FormData` reaches the handler with no body at all; a string or a
byte array arrives whole. A page sends its bodies as strings or bytes.
`WebviewPaneTests` pins this, so it fails when WebKit changes.

**Sandbox.** Each pane has its own `WKWebsiteDataStore.nonPersistent()`,
which `SessionView` keeps for the pane, so a view that eviction
released and created again keeps the page's storage, such as koa's
drafts. The store ends when the pane leaves the open sessions, when
the client changes and at quit: the origin `ko://pane_N` names no
server, and two servers, or one server after a restart, can each have a
`pane_1`. Every view shares one compiled `WKContentRuleList` that blocks the other schemes
(the list in `WebviewPaneView.swift`), with one rule for each scheme, because WebKit refuses a
regex alternation ("Disjunctions are not supported yet"). The scheme handler, the navigation delegate and the
WebSocket shim accept only a `ko:` URL whose host is the view's pane,
with no port or user. The navigation delegate refuses every other
navigation, a new window, a download and a response that WebKit cannot
show. It gives a link that a real mouse click activated, also one with
a `_blank` target, to the
pane's `onURL`, the path of an OSC 8 link to `WindowOwner.openLink`
("Content"), and cancels the navigation. Link previews,
automatic windows and media autoplay are off. The UI delegate answers
`alert`, `confirm` and `prompt` with nothing, returns no web view for
`window.open`, and denies media capture and geolocation.
`isInspectable` follows `app.webview.inspector`. The CSP is the server's.

WebKit treats `ko:` as a secure context (`window.isSecureContext` is
true on macOS 27), so the secure-context APIs exist in the page. The app
does not remove them: a script that removes a property misses the first
document of a `srcdoc` frame, which a page reads before any user script
runs, and WebKit has no public switch for them. The app relies on
WebKit's own gates, and `WebviewPaneTests` fails when one of them opens:
`navigator.clipboard` reads and writes need a user gesture and reject
without one, with the general pasteboard unchanged; `mediaDevices` is
absent, because the app turns WebKit's private `_mediaDevicesEnabled` off
(with the microphone text that the voice chat needs in `Info.plist`,
WebKit would else ask macOS for the microphone before it asks the
delegate); geolocation reports `PERMISSION_DENIED` under the denying
delegate; `Notification.permission` is `denied`; a service worker
registration on `ko:` is refused. An `https` fetch from the page stops
at the CSP's `connect-src` before the content rule list sees it.

**WebSockets.** WKURLSchemeHandler does not see WebSocket connections,
so a document-start script in the page world replaces `window.WebSocket`
with a shim of the standard API. It posts `open`, `send`, `close` and
`buffer` to the script message handler `koSocket`, which opens the proxy
route through `ko_client_webview_ws_open` and answers through
`evaluateJavaScript`. Messages cross as base64. A message over 64 KiB
closes the socket with 1009 in the shim, as the server would.
`bufferedAmount` is the shim's unsent bytes plus the core's
`ko_webview_ws_buffered_amount`. The shim bounds the bytes and the
sends that the native side has not taken yet (`MAX_PENDING_BYTES` and
`MAX_PENDING_SENDS` in its script); a send past either limit, or one that the core refuses because its queue is full, closes
the socket abnormally (1006): a gap in the messages would be worse.
`close()` sends the accepted messages first. `close()` before the socket opens cancels it. A page has
at most 16 sockets, the server's cap for each pane. Each main-frame
document gets a new generation. The scripts carry the next generation
from the start of a navigation; the commit of the new document (after a
link to the same pane or a reload) cancels the old document's sockets,
and a failed navigation keeps the old generation. A bridge message or a
core event of another generation is dropped.

**Context menus.** A page can replace WebKit's menu for one right-click
or Control-click. Without a handler, WebKit keeps its menu and the
app's rule for Inspect Element. The page must cancel the default action
and ask for the menu during dispatch of the same `contextmenu` event.

The page does not have the native message handler. A document-start
script in a separate WebKit content world sees the trusted event and
accepts one request during that event. A page can send a DOM event
itself, but it cannot supply the trusted event in the other world.
The app also requires the original mouse event in the same web view,
window and document. A later press, Escape or loss of the key window
cancels a pending request. A record switch cancels menu requests from
the covered panes. They cannot open a menu while the cover is in place.
A late request cannot use a later press.
The app opens the menu at the native click, not at coordinates from
the page. A right-click need not make the web view first responder.

Each item has a plain title. All items send the same action to a
private target, never to the responder chain. The app answers with
the chosen id only after tracking ends. Dismissal, refusal or loss
of the page cancels the choice. The menu's own window can take key
while the menu is open.

**Quick Look from a page.** A page asks for a preview through
`window.ko.preview(url)`, which posts the document's generation and
the URL to the script message handler `koPreview`. The handler drops
the message silently, as `koSocket` does, unless the view is not
stopped, the message is the main frame's, the frame's URL is allowed,
the generation matches, no navigation is pending, the URL is on the
pane's own origin, whatever its path, the web view is the first
responder of a key window, and no other preview of the view is in
flight. It fetches the URL through the page's own fetch path,
so a remote server and a runtime work as for the page, and stops past
`Upload.fileLimit` or on a status other than 200 with the
pane's notice. The file's name is the base name of the response's
`filename*`, else `preview`. `ImagePreview` takes it as a `file` source
beside the terminal's `pixels`, so the panel, its control, its file and
its removal are the terminal's.

**Focus from a page.** `window.ko.focus(pane, record)` posts the
document's generation, the pane id and the optional record id to the
script message handler `koFocus`. Every page has it, not only koa's,
so the handler drops the message silently unless it passes
`koPreview`'s guards (not stopped, main frame, allowed URL, matching
generation, no pending navigation), the web view is the first
responder of a key window, so a background or unfocused page never
moves the selection, and the id names a pane of the window owner's
current projection. It then does exactly what a click on that pane's
sidebar row does, `perform(.jump)`, and nothing else. With a record id
it does what a click on that record's sidebar row does: the same
activation, with a pick of the record ("The selection of a page"). It
drops a message whose record id no record can have. It does not ask
whether the pane publishes the record, so a page can still open one
that has no row. A page can name a pane that its program has just
created, such as koa's editor float, before the snapshot that adds it
arrives: an unknown id becomes the window owner's one pending jump,
which the snapshot that places the pane performs, with its record. A
later `focus` replaces it, any other selection drops it, and it
expires after 2 s.

**The composer from a page.** A page that has a composer (koa's)
posts its ⌘O state to the script message handler `koComposer` with the
document's generation, at each record and selection change: `focus`
(no transcript selection) or `quote` (a transcript selection) in an
agent's view, `prompt` or `prompt_quote` (a selection) with the job's
record in a job view.
The handler keeps it on `WebviewPaneView` only when the generation
matches and no navigation is pending, and a committed navigation clears
it, so the Edit menu reads it synchronously when it opens. With a state,
the pane's ⌘O item calls the page's `window.__koQuoteSelection()`, as
find calls `window.__koFind`. In an agent's view the page acts and
answers nothing; in a job view it answers the job's record and its
selected text, and the app opens Prompt mode from the pane with that
quote and `PromptTarget(pane, record)` as the preselect, which the
palette resolves to the job's owner (the rules: app/design/koa/NOTES.md,
"⌘O in a koa pane").

**Drops on a page.** The app does not take a Finder drop on a page:
WebKit takes it, and the page receives the files as DOM `File`
objects and uploads their bytes (design-koa.md, "Images, attachments and previews"). The
app never gives a page's program a host path. A local koa could not
read it: koa runs under the ko server's launchd job, so macOS TCC
attributes its reads to `ko`, which has no grant for the Desktop,
Downloads or Documents, while WebKit reads the dropped file with
Kido.app's grant of the user's drop.

**Focus and keys.** A click in the page selects the pane through the
pane's left-mouse-down monitor and makes the web view first responder.
`PaneView.owner` maps the web view to its pane, so the window's active
pane, the focus treatment and the surface's focus report (the program
gets focus in and out) treat the page as the pane's input.
`PaneView.inputResponder` is the web view while a page is shown, and
every path that focuses a pane uses it. A path that makes the
`PaneView` itself first responder (a responder that a popup saved,
such as the prompt of "Prompt with Selection…", or a click on the
pane's band) gets the web view too: `PaneView.becomeFirstResponder`
passes the focus to it, so the hidden terminal never takes the keys of
a page. While the page has focus,
`OwnerWindow.performKeyEquivalent` first offers the key to the pane,
which runs a chord of the Ghostty triggers of `increase_font_size:1`,
`decrease_font_size:1` and `reset_font_size` on the session's metric
(only when the chord is a Ghostty binding), so the font keys change the
session's font and the page's `--ko-font-size` as in a terminal pane
(`--ko-font-size`, `--ko-cell-width`, `--ko-cell-height` and
`window.ko.cell` are the pane's font and cell size times
`webview.font_scale`, 1 by default, so a page can be larger than the
terminal and its cells stay the cells of its own font);
Ghostty's C API gives one trigger for each exact action, so a binding
with another amount does not act in a page. Then it offers a Command
key to the main menu before WebKit sees it, so Kido's menu keys win;
every other key, Escape
included, goes to the page. A key, text or paste that the page does not
handle comes back up the responder chain to the pane, which drops it
while a page is shown, with one exception: a plain Control-C (Control
only) that the page did not `preventDefault` goes to the terminal
through the key path of a terminal pane, so the program gets what
Control-C sends in the terminal's mode, as in a terminal pane. A page
that wants Control-C prevents its keydown. WebKit does not pass an
unhandled Control key up as a keydown: after the DOM dispatch, it
sends AppKit's `noop:` command. So the web view keeps the last plain
Control-C press (and its release, when that comes first), and
`WebviewPaneView` sends it to the pane when the `noop:` arrives. The
next keydown other than its autorepeat replaces it, so a prevented
press never reaches the terminal later. The pane takes the release of
a press that it sent and no other key release. WebKit's `noop:` does
not name its key, so this is a correlation by order, with an accepted
race: a key pressed before WebKit has answered the Control-C (one
round trip to the web process) drops the interrupt, and the late
`noop:` of another unhandled Control key can send a newer Control-C
that the page would prevent. Control-C is Control and the key that
types c, or the C key of the ANSI layout when the layout types no
ASCII there, as Ghostty decides it for a terminal pane. Command-C stays the menu's Copy. Copy mode is not available while the page
has focus, and showing a page ends copy mode. Writing Tools is off for
every page (`writingToolsBehavior` is `.none`), as a terminal pane has
none. The WebKit of macOS 27 does not consult that setting for its Siri
button in a focused field (WebKit bug 327446), so the web view also
answers AppKit's `allowsWritingToolsAffordance` with false, until the
installed WebKit has the fix.

While its program does not serve, the page is hidden and the web
view's container holds the focus, because AppKit drops the first
responder of a hidden view; the focus goes to the web view when the
page serves and back to the terminal when the page goes, also when the
program that entered it dies.

The terminal's layer is hidden while a page is shown, so it never shows
through the page. Its surface keeps its state, its feed and its
size, so `leave` shows current content at once. Ghostty still draws its
frames when the content changes: pausing the renderer (its occlusion
state) redraws asynchronously when it resumes, so the layer would show
an old frame after `leave`.

The page fills the pane's chrome, below the runtime stripe when the
pane has one, so the stripe, which the chrome draws,
is never under the page. The page does not keep the terminal's cell
grid: the grid's remainder at the chrome's edges would show as an empty
strip beside the page. A focus change does not resize the page.
Edit → Reload Page (⌘R) reloads the focused pane's page; it is enabled
only while the pane shows a page. Edit → Resume Page is enabled only while
the focused pane's page is paused ("Page inspection").

**Find.** Command-F opens the pane's find bar, which drives
`WKWebView.find(_:configuration:)` with wrapping. `WKFindResult` gives
only `matchFound`, so on a plain page the bar says "Match" or "No
matches", with no count. A page that defines `window.__koFind` (koa's,
which keeps only the rows near the viewport in its DOM) finds in its
own model first: `WebviewPaneView.prepareFind` calls it with
`callAsyncJavaScript`, the page mounts the match's row and collapses
the selection at it, and then the native find, which starts from the
selection, highlights it. The bar keeps its last status until the
native find returns, then shows the page's "i of N" or "No matches".
While the page still loads older history it answers `loading`: the
bar says "Searching…", disables its arrows and asks again every
100 ms, at most 600 times. A generation counter drops the answers of
an older request. A page without the hook gets the native find alone.

**Theme.** A document-start script sets `window.ko` (the pane id, the
theme properties and the cell size) and the `--ko-*` properties
(`WebviewPaneView.themeScript`) on `:root`, through a `MutationObserver` when the root
element does not exist yet. The colours come from the pane's effective
Ghostty config: `ghostty_config_get` does not read `cursor-color` or the
selection colours, so `GhosttyRuntime.webviewColors` reads them from
`ghostty_config_serialize`, with the foreground and background as their
defaults. `--ko-bg` is the pane's paper (`PaneView.paperColor`), so an
unfocused pane's page, such as koa's under a key float, gets the same
shifted paper as a terminal's default background; the other properties do not change with focus.
A change of the system colours applies the theme again. The
web view's appearance, its native backing and `underPageBackgroundColor`
follow the same paper. WebKit's own base background is off
(`drawsBackground`, a private property set before the view is attached
and before any navigation): it draws the system's control background,
white in light mode, until the page paints, which flashed white on a
pane switch. The script's text has sorted keys, so equal themes are
equal text, and only a changed theme reaches the page: it replaces the
user scripts and runs one `evaluateJavaScript` that sets the properties
again and dispatches `ko-theme` on `window`. `--ko-font-family` is a CSS
font list: the quoted family name, then `monospace`.

**Hidden pages.** A pane that hides keeps its web view: `WindowView`
keeps one view for each pane of its window, and its chrome, stored
once, by pane. `SessionView` keeps
the order in which pages hid, for the whole native window, and releases
the oldest beyond `app.webview.keep_hidden`; 0 releases a page when its
pane hides. A pane that comes back with its page at the same size
shows that live page in the same layout pass, so a switch shows no
frame of paper. A hidden view gets no layout, so a page whose size
changed while it was hidden (a window resize, then a tab switch) gets
its new frame only in the pass that shows it, and its old frame would
show while the page lays out again: koa's dock and scroll anchor follow
the size through `ResizeObserver`. Thus the first layout after an
unhide that changes the size covers the page with the pane's paper
(`WebviewPaneView.cover`): the browser's alpha is 0 until a page
script sees the inner size equal the browser's safe-area size, within
one point, and then two animation frames or 50 ms pass, whichever is
first. WebKit does not run animation frames for an offscreen page, so
the timer bounds that wait. A page that never matches shows after
0.5 s. A new size while covered starts the cover again. A first load
and a resize of a visible page are not covered. A record pick in a
retained hidden page uses the outgoing window's still image instead
("The selection of a page"). A released page loads again when its pane shows, in the same layout
pass that adds it, so no frame shows its terminal, and until WebKit
paints, the page shows the pane's paper.

**Page panes.** A pane's content is one case for its life
(`PaneView.Content` in `app/App/PaneView.swift`): a terminal, with
its Ghostty surface and an optional page over it, or a page, with no
surface, no view of the pane (`ko_view_open` refuses one) and no
feed. The look of each state is in `app/design/page-panes/NOTES.md`.

- The page is the row's location (`page.path`), and the web view
  is the pane's input for its life. A new web view loads it: at the
  first show, after a restore and after a release. A `surface` event
  that only changes the location does not navigate a live page.
  The view observes its web view's URL (a navigation, a `pushState`
  or a `replaceState`) and sends the path and the query, never the
  fragment, with `ko_client_page`, at most one report on the main
  queue at a time, with the newest URL when it runs
  (protocol.md, section 16). The cell and the font come from the session's metric
  ("The session's metric"), and the theme from the owner's Ghostty
  configuration and the pane's paper, as for a page over a terminal
  (`updateTheme` in `app/App/WebviewPaneView.swift`).
- Not serving. A page pane whose program does not serve shows the
  pane's paper for 400 ms, then a spinner alone, with no text. A
  page that was loaded when its program stops serving stays shown
  for the same 400 ms, so a program that replaces its process shows
  no blank frame. A load that fails shows "The page did not load."
  with the reason and Reload (`app/App/PagePlaceholder.swift`).
- Pages off. With `app.webview.enabled: false` the pane shows its
  title, one line and Open Configuration, which opens Kido's
  configuration file for a local session and shows a notice for a
  remote one: the file is this Mac's.
- The tab, the float title and a close alert use the status title,
  after `fixed_title`.

**Closing a page pane.** A page pane asks as every pane that is not
an idle shell. A program can take the close itself (protocol.md,
section 7, "Messages"): its root record is `closeable` and its
`inbox` is open. `closeScope` counts such a target as quiet and
still counts each of its descendants, in any window, because the
program's exit removes them. So the app first shows its alert when a
descendant runs, and only then sends the `close` message with the
empty record id. Close Window and Close Session keep the alert.

One close is one intent (`closeIntents` in `app/App/Connection.swift`)
and one message; the app never sends it again. `acked` ends the
intent: the program took the close, and a Cancel in the program's
own question keeps the pane. `refused` ends it and gives the normal
confirmation, then the delete. Every other answer, an `io` failure
included, leaves the intent pending: the app shows no alert and no
hint, because the message can still reach the program. An intent
also ends when its pane leaves the model, whatever the answer was.
Close Pane on a pane with a pending intent sends no second message:
it asks, with Force Close as the default button and Wait on Escape,
and Force Close sends the delete.

Force Close Pane exists only for a pane with a `closeable` root: the
Option alternate of Close Pane (Option-Command-W), a palette entry
and an Option-click on a close control. It always asks, because the
program can hold a draft that the app cannot see, then sends the
delete.

### The selection of a page

design-node-app.md, "The selection of a page", gives `ko.selected`,
`ko.select` and `ko.onSelect` as a page sees them. This section gives
the app's half: `WebviewPaneView` holds the selection of its page and
the serial, the count of the picks that the view got; `WindowOwner`
holds the window's one pick. The selection goes with the view, not with
the document. The location of a page is not part of this: the app reads
no parameter of it.

**The transport.** A document-start script for the main frame only
(`WebviewPaneView.selectionScript`) carries the document's generation,
the serial and the seed, the id that the document starts in. The app
writes the scripts at the start of each navigation, and again for a pick
that comes while a document loads.

- *Page to app.* `select` checks the record, stores it and posts the
  generation, the serial that the document knows and the record as JSON
  text to the handler `koSelect`. The handler passes the guards of
  `koPreview` that name the sender (not stopped, main frame, allowed
  URL, generation) and no other: a selection moves no focus, so it
  counts from a hidden page and in each phase of the document. A page can post to
  the handler without the script, so the parser of `ShownRecord` is the
  guard: the generated decoder of a server record, the limits that it
  does not have, and the refusal of the five fields that a page may not
  give. `app.log` gets one line for each document that sends a refused
  record. A message with a serial older than the held pick is dropped,
  because the page sent it before it saw the pick. The app applies a
  message at once; only the sidebar waits, with one update for each turn
  of the main queue, so a flood costs one parse for each message.
- *App to page.* The app calls `window.__koPick(generation, serial,
  id)`. It runs the listeners and waits for their promises, and returns
  the page's selection, so the return is the end of the pick and the
  answer, with no second message. For a serial that the document already
  has it runs no listener, so a second call is safe. A page with no
  listener refuses: it keeps only a selection that it made itself.

WebKit can report the end of a navigation before the page's inline
modules run. At that time the document can already be `interactive`.
If no listener is present, the document-start script keeps the seed
and checks again at `DOMContentLoaded`. A slow module must have the
same opportunity to read the seed as a fast one. Only the newest pick
can continue after that event. The serial that the page reports does
not advance until the script processes that pick, so an earlier
selection cannot answer it.

**A pick** is a click or Return on a row, a command to the page. The
clicked record is the only selection from the click on (user decision):
the window marks it while it holds the pick, and a cold page starts in
it without a restore. The record travels with the selection
(`WindowOwner.InitialTarget`) to the window that presents the pane after
the activation's routing (in All Sessions, the window that already shows
the session, not the window that was clicked). Each click is a new pick,
also on the marked row: a page can then drop a switch that it has
started. A document that starts to load gets the pick as its seed; a
document that already loads gets it at its finish, or as its seed when
the scripts come before its commit; a finished document gets the call at
once. The window holds the pick across a release of the webview and a
reconnect to the same server instance, because a cold page can go before
it applies it. The pick ends when the call returns, when the page selects
something with the pick's serial (it answers otherwise), at a newer
selection by the user, at another place or server instance, and when the
pane goes. Then the view's selection has the mark, so no state says who
owns the mark.

**A pick in a hidden page.** A page that the window kept can still show
the previous record when the app brings it back. The page's answer says
what it selected, not what WebKit has painted. For a record pick in such
a tiled page, even a pick of the same id, the owner marks the pick in the
sidebar and puts `RecordCover` above the tiled area. The cover takes
pane input, not sidebar input. While it is there, the tiled panes do
not count as shown or focused. A sheet, a float or the sidebar can keep
the focus. Only a cover that still has the focus gives it back to the
selected pane.

Before the owner sends the selection, the cover makes a still image of
the outgoing layout. AppKit alone cannot copy all the layers. Each
visible page supplies a WebKit snapshot and each terminal supplies a
copy of its surface, read off the main thread. The app combines these
with the views of the splits and their controls. It reads no other
window. Each attempt waits at most 300 ms for the copies. If the size
changes during the first attempt, the cover takes the image again.
Opaque paper backs the image, also where a copy is missing or a resize
adds space.

The app shows the new layout under the image with the browser at full
opacity. After the page answers with the requested id, the owner waits
for WebKit's private `_doAfterNextPresentationUpdate:`. Only a callback
for the current page, document, pick and size can remove the image. A
size change starts another presentation wait. A later pick keeps the
same image and invalidates the earlier answer and callback. Leaving
before presentation retires the browser, because a later click on the
pane row can carry no pick. A disconnect hides the unconfirmed page
before the cover goes and keeps the requested id for a reconnect.

No timer shows the old browser. If the page is still loading, the method
is absent, or the presentation wait fails or exceeds 2 s, the app
replaces the browser and gives the new document the requested id. A refusal or a page that must stay for an
inspection can show the load error and Reload instead. These limits do
not bound the time a running page can take to answer a pick.

**A page that does not run.** WebKit refuses a script in a paused page,
and the call fails. The app calls again when `PagePause` says that the
page runs, or when a message of the page arrives, which shows the same.
A pick that no call delivered ends 1 s after its first call that failed,
with a line in `app.log`; no call follows it. The time does not start at
the click, because the wait for the end of a pause has its own limit of
1 s. An exception of the page's own `__koPick` is an answer of a page
that runs, so it ends the pick at once, and a page cannot make the app
call in a loop. WebKit gives both failures one error code, so the app
compares the message of its refusal (`pickFailed` in
`app/App/WebviewPaneView.swift`). A call that fails because its document
goes ends nothing: the finish of the next document calls again. A call that
WebKit took has no limit: the page can wait for its server.

**The seed** of a document is the first of: the pick that the window
holds for the pane, the id of the view's selection, the memory of the
place. So a reload, koa's `/reload` and `/restart` and the end of the
web content process start in the view's own selection. The memory
(`Connection.wanted`) keeps, for each server instance and pane, the id
of the last selection of a view that the user opened, and not "no
record"; an entry of a gone pane goes at the next directory model. A new
view starts in it: after the release of a hidden page, a place switch or
a reconnect. After a relaunch of the app there is no seed, and the page
restores its view from its own location. A seed, a pick and the memory
are only ids: the page supplies the fields again. When a document with a
seed finishes, the app calls `__koPick` with the serial of its seed. A
document that started in it runs no listener and returns what it shows.
The page can thus read its seed before it registers its listener, even
when WebKit reports the end of the navigation first.

**The fields across a reload.** The selection stays at the commit of a
new document, with the fields of the old one, so the row and the mark do
not go and come back. The old fields end when the new document selects,
when the finish call returns no record or another id, when the pane has
no root record, so that they never show under the root of another
program, and 1 s after the finish: a page that holds the id and shows
another view keeps an old row only for this time.

**A page that lives only for an inspection** ("Page inspection") gets no
seed, and its selection reaches no sidebar and no memory. At its first
show the memory of the place is a pick without a cover, which `retryPick`
delivers also when the page was paused. A selection of a page that has no
document at that time is dropped, so the page starts in the memory.

**Security.** A page is untrusted. It can draw at most one row, under
its own pane, in the window of its view, with fields that the program of
the pane can publish already. It selects no pane, window or session.

**Two versions.** koa and Kido.app have their own releases. An older koa
in this app has no listener, so a click on a record row is refused and
no record row has the mark. This koa in an older app keeps the selection
for itself, and a pick does nothing. The page works in both.

### Page inspection

The app answers the asks of an agent for a page view (protocol.md,
section 19; the design is in
[design-webview.md](design-webview.md#page-inspection)). Every ask is
answered: there is no consent and no setting.

**The report.** `WebviewPaneView.pageView` derives the view from the
document, the browser's size, the background and the pause, and
`SessionView.reportPages` sends what differs from its last report,
once in a turn of the main queue. The size is the browser's, cut to
whole points, as WebKit cuts its viewport. A Welcome makes the app
report every view again.

**An answer** (`app/App/PageAnswer.swift`) is one connection for one
ask. It sends `ready` when the page has loaded or failed, or 5 s after
the connection opened, and when the inspector answered or was refused.
A picture is made whole before `ready`, because the server ends one
that makes no progress: `takeSnapshot` over the pane's paper, which
the web view itself does not paint, at 1 pixel for each point. It is
public API, so it works in a pause, beside a session and with no
inspector. The messages for the caller wait in the answer while the
core refuses them. More than 64 MiB of them, or of messages on their
way to WebKit, end the session with 1009, which bounds a flood.

**The inspector** (`app/App/PageInspector.swift`) is WebKit's private
`_WKInspector`, and only that file names its selectors. The app tests
each selector at its start and writes one log line. When one is
missing, or the front end does not answer in 2 s, `ready` says that
the inspector is not available in this macOS, and why; the list and
the picture still work. After `connect`, a document-start script in
the inspector's own web view stops WebKit's front end, which docks
itself into the page at a pause, and keeps only its channel. WebKit
sends its first messages, the page's target included, before the
script reports that it is ready. The script reads a message only when
it starts as one that starts or ends a pause.

- macOS suspends a web content process that looks idle, the front
  end's too, although a session is attached, and replies and events
  stop. So while a session is attached, the app keeps one script with a
  pending promise in the page and one in the front end, in its own
  content world and with no user gesture. A new document loses the
  page's, so the app takes it again at each commit. A pause refuses new
  scripts: the hold from before the pause stays, and the app takes it
  again at the resume. The end of the session resolves the page's, once
  the page runs.
- WebKit gives an inspector only to a view that had developer extras
  at its start, so each page view has them. They add Inspect Element
  to the page's menu; the app removes it unless `app.webview.inspector`
  is on, and always while a session is open.
- The user's own Web Inspector is the same inspector. While it is
  open, `ready` says so, and the app leaves it alone.
- After the page's process dies, WebKit sends nothing, `isConnected`
  stays true, and a close does nothing until the page has its next
  process. So the app loads the page first and then ends the session,
  and an attach first closes a connection that is still open.
- `connect` opens the front end in WebKit's reply, and a close before
  it does not stop that. A session that ends in this time keeps the
  script until the front end answers and closes then; else WebKit
  would open its own inspector at the user's page.
- The page's process answers a close with one more close. A session
  that connected before that answer would lose WebKit's order to keep
  its inspector hidden, and WebKit would dock it into the user's page.
  So the next session waits until the page's process has answered a
  script that the app sent after the close, also in the case above.
  The wait is part of that session's 2 s.

**A pause** has one state machine (`app/App/PagePause.swift`). The
look, the times and the places are in
`app/design/page-panes/NOTES.md`, "A paused page".

- *The shield.* WebKit does not hold the input of a paused page. In a
  pause outside an input event it applies the default actions at once
  and tells the page nothing: a click moves the focus, and a key or a
  paste changes the field with no `input` event. In a pause inside a
  click it delivers later clicks after the resume. So from the moment
  the app knows of the pause until the page runs, a view over the
  browser takes the mouse and the drops, and the browser drops keys,
  text and the edit commands. The browser stays first responder, so
  no focus rule changes. The wash is this view's fill.
- *The user outranks the agent.* Resume, find, Command-O, a pick of a
  record and a close of the pane end the session with `resumed`, then
  run once when the page runs (`WebviewPaneView.whenRunning`), also
  when its view goes first. A session that pauses the page in that
  time ends too. The page
  runs up to about 250 ms after the close of its inspector, and WebKit
  refuses scripts until then; the app waits at most 1 s. A reload ends
  the pause and keeps the session.
- *The app's own scripts.* WebKit refuses them in a pause. The theme
  and the events of the page's WebSockets go through one ordered queue
  while a session is open or the page is paused, and it waits for the
  end of the pause. In a pause, a socket that has more than 256 events
  or 1 MiB in it closes with 1006, as in the shim. A page that runs
  has no such bound.
- *A look* that pauses the page ends at once with `paused`. The end of
  the window's connection ends every session, so no pause outlives it.

**A page with no view.** An ask for a page that this client has not
loaded loads it (`SessionView.answer`): in the pane's own hidden view
when a window has one, else in a pane that `SessionView` parks: hidden,
in no window, with the pane's store and theme, at the size of its
cells. The window that shows the pane later takes the same view, and a
pane whose page has an open answer is parked when its window goes.
After the answer it is a hidden page under `keep_hidden`: a page with
an open answer does not count there, and a page that the user never saw
is released first, so an agent's look does not release the user's
pages. Until the page is shown, such a load sends no selection, size or
location, takes no focus, selects no record in the page and gives the
sidebar none.

A page in no window, as every hidden page, reports `visibilityState`
`hidden` and **runs no animation frames**, and its timers are slower.
A page that draws only in an animation frame is blank or old in its
picture, although it is correct on the screen. The picture's
`shown` tells the agent which case it has.

**Known limits.**

- Input that arrives between the real pause and the app's knowledge of
  it reaches WebKit.
- A message of a page's WebSocket is lost when the session ends while
  the page is paused and the app does not know it yet. The queue is
  not used for every message, because WebKit can suspend a page that
  is not on the screen and then answers no script, so the messages
  would gather with no bound.
- A key that is down when the pause starts gives the page no keyup.
- A page that the user saw and that is then parked counts as never
  seen, so `keep_hidden` releases it early.

## Threads

Client events arrive on the main queue (`ko_client_connect` with the main
queue), and the owner reads the model on main. Every ABI call that waits
for the server runs off main: `ko_client_edit` on the `LayoutEditor`'s
utility queue, `ko_client_delete`, `ko_client_prompt_resolve`,
`ko_client_prompt`, `ko_client_launch`, `ko_client_stop_server` and
`ko_client_probe` on detached tasks, and `ko_view_close` on a utility queue. A close of the
client ends a waiting call with `KO_ERR_CLOSED`. Each view has a
decoder thread in the core, which runs the restore and the feed in the
server's order. The feed hands bytes to the pane's serial scroll queue
(user-interactive), which serializes live output with asynchronous
viewport applies. The core joins queued byte records whose offsets follow each other
into one feed while the sum stays within `FEED_BATCH`
(`ko_client/src/ffi/view.rs`), never across a marker, a snapshot or a
gap. It never splits a record, so a larger record is one feed. After each parse the queue reads the scroll
position, the alternate screen and the mouse capture, and stores them in
the pane's one latest-state slot with a count of completed feeds. At most
one main hop is pending for each pane; it applies the latest state and the
count. Thus, the output volume of a pane sets neither the number of main
blocks nor the number of renderer-lock queries on main: main reads terminal
state only for an alternate-screen change, which snaps the viewport at most
once for each hop, and for copy-mode entry. Main must never wait for that queue: parsing can fill
Ghostty's app mailbox, whose surface messages are drained by
`ghostty_app_tick` on main. Ghostty's stream handler releases the renderer
mutex before waiting for mailbox capacity, so main can still take that
mutex through the thread-safe pixel-scroll API to snap before handling
input. The viewport lock serializes snaps with worker applies, but is never
held across output parsing. Its cumulative snap adjustment removes
snap-induced offset changes from feed's before/after output-pinning delta:
`D1 - D0 - sum(snap movements)`. A zero target still follows the bottom.
Lock order is viewport then target or renderer, with neither held while
waiting for viewport. Only the decoder moves a surface's grid; main
changes its cell, scale and insets, and the fork keeps the grid at a
cell change. The fork's `Surface.size_mutex` orders the two, so no
callback that runs under the renderer lock may call
`ghostty_surface_size` or `grid_metrics`. The decoder thread is the only writer of a surface's
terminal state: the restore, the grid and the parse run only from the view's
callbacks. The one exception is a fetched image frame: `PaneImages`
attaches or adopts it on the fetch's task, under the fork's renderer
lock. Its order against a restore needs no thread rule, because the
frame's stamp decides: a restore that replaced the terminal makes the
frame pending again, the pending generation moves, and the decoder queues
the fetch again, while the surface refuses an attach whose stamp no
longer matches a pending frame. `PaneImages.stop`, on main before the
surface is freed, waits for a running attach and lets none start.
`app/scripts/lint.sh` refuses a `restore_snapshot` or
`set_grid_size` call outside `app/App/Ko/KoClient.swift`, a
`process_output` call outside it and `app/App/PaneView.swift`, and a
`kitty_frame_attach` or `_adopt` call outside `app/App/PaneImages.swift`.
Image fetches (`ko_client_image`) block on global utility-queue work
items, never on main or the decoder thread. A `PaneView` is freed on main
(`dispatchPrecondition` in its `deinit`). Renderer callbacks publish asynchronously to main; runtime wakeups
coalesce main ticks.
Ghostty paces rendering with one CVDisplayLink for each surface, as
upstream does. The pane gives its surface the window's screen number
(`ghostty_surface_set_display_id`) each time it presents, so the link follows
the window to another display. The render thread creates a surface's CVDisplayLink the first time it
syncs the link, only if `window-vsync` is enabled. The renderer requests each start, stop and display
change of the link asynchronously, and the link changes only on main.
CoreVideo also stops and starts the link on main when a display reconfigures,
for example at wake. Thus, the two never run concurrently: a concurrent
`CVDisplayLinkStart` during `CVDisplayLinkStop` can hang the stop forever
(upstream Ghostty ffaaf5d7a). The link runs while the surface is visible
and the renderer has rebuilt cells or images or a custom shader animates.
A Kitty animation does not keep the link running. The render thread's
animation timer wakes at the next frame's deadline, and the frame update
rebuilds the images. Thus, without other render work, a Kitty animation
causes a draw only when a frame is due, at its own cadence. The link stops
when a frame has nothing to redraw. A Kitty frame's rebuild still starts
the link once; its next callback finds nothing to redraw and stops it.
A changed start or stop request always queues a sync on main, also when
the link's actual state already matches it. Thus, a sync that is
applying an earlier stop cannot lose a later start. The fork's renderer starts the cursor blink timer only while
the surface is focused and the terminal's cursor-blinking mode is set, and the
timer stops at its next tick when either ends. Thus, the default non-blinking
cursor costs no idle frames. Viewport moves and output do
not reset an active scrollback compression timer. Its callback samples the
PageList activity token every 250 ms, so compression normally starts
250–500 ms after the last activity, once it gets the terminal lock. Surface free joins the renderer and then
releases its display link on main.
If `Surface.init` fails after it started the renderer or IO threads, it
stops and joins them and releases the font grid reference before it returns.
Ghostty requests IO/process termination, marks search stopping and joins it,
then joins IO while the renderer still drains. Only after both producers have
stopped does it stop and join the renderer and release shared resources.
Search and PTY IO surface-message sends retry in 10ms intervals, checking their
stopping flag between attempts, so a full app mailbox cannot prevent these
joins on main. Canceled owning parser messages are freed. Renderer messages,
including ordinary end-search highlight clears, remain ordered and delivered;
blocking batches wake their consumer before enqueueing. Manual-output callers
must already be quiesced before destruction; joining Ghostty IO does not stop
an external parser caller.
Search input uses a mutex-protected growable FIFO. Producers append, release
the mutex and wake; the consumer detaches one batch and processes it outside
the mutex, freeing unprocessed needles on stop or failure. Main never waits
for search-input capacity, including navigation bursts while search is waiting
for main's app mailbox. Pending growth under an indefinite producer is the
tradeoff for preserving command order. The other blocking sends from main to
the renderer stay.

## Sidebar

The sidebar tree is a projection of the core's model:
`Snapshot(model:)` in `SidebarFeed/Projection.swift`. In the
`current session` filter ([The list filter](#the-list-filter)) the sidebar shows one session at a
time: the session of the window that the main window
shows (`WindowOwner.model`), which the title bar names (below). A
float of another window or session that has the input does not change
it; the client's selection only marks the focused row. A window with one pane is a pane item, a window with
more panes is a group. Every pane is a row of its window: a pane's
`parent` decides only its lifetime, never nesting. The order is the
core's `outline` (each item carries its window; design.md, "The
sidebar tree"); the app only groups it by window. A pane item holds the
core's pane record as decoded and adds only what the app derives: its
window group, its runtime mark and its lifecycle, which
comes from the pane's status and, for a dead pane, its `close` (below).
A live pane without a status is a terminal of the host in an unknown
phase. The title is the core's label, the indicator its seen mark, and
only a pane whose `inbox` is true (its message stream is open) takes a
prompt. The snapshot's
`ServerInstance` is the model's instance string. The Swift types of the
model are generated from the schemas (see [Testing](#testing)), so the app
has no hand-written decoder and no unknown values. The app keeps no
hand-written copy of a generated type: the sidebar, the palette's prompt
candidates, the probe's version and the cell size read the `KoSchema`
values themselves, and a conversion for display happens where the value
is shown. The configuration's C results (`App/AppConfig.swift`) are the
exception: their envelope has no schema, and their payload is
`KoSchema.App`. Ko ids (`pane_N`,
`window_N`, `session_N`) decode straight into `PaneID`, `WindowID` and
`SessionID` (`KoModel/ID.swift`), which the generator uses for the id
schemas; their string form is the ko id. `KoModel` also holds the session,
window and pane lookups and `KoModel.current`, the one rule for the
current session, window and pane: the selection, else the first
session. A node's identity is scoped
to its session.

A pane row of a runtime pane or a routed pi has a suffix after its
title ([Runtime marks](#runtime-marks)): 6pt gap, a 6pt swatch, 4pt
gap and the name in secondary colour at the detail size, on the title's
baseline, then ` · starting`, or
` · failed` in red with the message as the tooltip. The title
truncates first; the suffix keeps 96pt.

`Sidebar` is an `NSSplitViewController` with a sidebar item, which
supplies the floating glass, collapse animation and saved width
(`Sidebar.minSidebarWidth` to `Sidebar.maxSidebarWidth`, from the
[Sidebar metrics](#sidebar-metrics)). The minimum grows with the title
size, so that a large title keeps its rows readable, and its floor is
fixed, because the toolbar does not scale: at the floor the session
title truncates, and no toolbar item leaves the flow. The maximum grows only when the minimum
reaches it. The default width does not change with the sizes. The window has an icon-only compact unified toolbar
(`unifiedCompact`; the strip is the height that AppKit gives it, 40pt
on macOS 27) only because the
sidebar's glass reaches the top of the window, traffic lights inside it,
when there is one; without it AppKit adds a plain titlebar strip. The
chrome follows the Ghostty theme background. The header band and the
window background are the pure paper; the terminal host behind the panes
uses it with the inactive-pane shift ([Focus treatment](#focus-treatment)). The terminal
content view, banners and a single-pane window's paper and padding stay pure.
Full screen keeps the toolbar visible by removing `.autoHideToolbar` from
the presentation options. The toolbar is not customizable. Its first
item, directly after the traffic lights, is the session title: the shown
session's name, 14pt at weight 600 in the theme's ink, with the text
`⌄` after it: the code font at 13pt, faint, 6pt after the name's
ink, its ink's middle on the middle of the name's lowercase letters.
The strip follows one alignment rule, the approved design in
`app/design/sidebar/NOTES.md` ("The strip's height and its
alignment"): the strip's middle is its centre line; the name's and the
tab titles' capitals, and the ink of every control and mark, have their
middle on it; a window number and the connection string stand on their
title's baseline. The window buttons are AppKit's and stay where it puts
them. Under the pointer the name and the `⌄` take the ink. The
title is as wide as the name up to a limit, then truncated at its end
with the `⌄` after the ellipsis. The toolbar's sizes are fixed: they do
not follow the sidebar's text sizes, and the title's colours follow the
terminal's theme in every sidebar state. The title, the New Window + and the sidebar toggle are one
toolbar item (`ToolbarSectionHost`) that lays out its views by hand:
the controls (the +, 6pt, the toggle, and the toggle's 7pt trailing
inset) at its trailing edge, and the title at its natural width,
until the drawn `⌄` would come nearer than its gap to the
controls; only then the title truncates. Auto Layout compression
priorities gave other widths after a toggle, so they set no width
inside it. Each request for the item gets its own host, title and
controls, and the sidebar updates only the item in the toolbar: AppKit
asserts when one item view, with its constraints, moves to a second
toolbar item. NSToolbar overflows an item as a whole, decides
the overflow from the item views' current frames, never takes a dropped
item back, and spaces its items differently between macOS releases;
with separate items it dropped the controls behind a long title. With
the sidebar open (docked or floating) the item is flexible, so NSToolbar
gives it the room up to the tracking separator, and the title takes
what the controls leave. With the sidebar closed the item is as wide as
the title, at most 200pt with the `⌄`, plus the toggle. A remote session's
title is one line: the name, then the host's label (`Host.label`) in
the system font at the sidebar's detail size + 1 in the
secondary colour, on the name's baseline; the host is cut first, at its
end. The item and its controls are 28pt high, centred in the strip, for
a local and a remote title alike. The tooltip has the full name. A secondary click or a
Control-click on the title shows the stock context menu with Rename
Session… and Close Session for the window's session; it does not open
the session menu, and it does not move the window.
Before the first session a remote window keeps the one-line title. A
click opens the session menu (`SessionMenuPanel`), the app's own
borderless panel, not an `NSMenu`, because a row holds a second button
and a later unit keeps the menu open while a host connects. Its rows are
a pure function (`sessionMenuRows` in SidebarFeed) of the connections
with their directory models, the window's place and session, and the
sessions that other windows show (by connection, server instance and
session). They are a group for each connected place, Local first, then
the remote hosts in the order they connected: a header (Local, or the
`cloud` symbol and the host's label) with a + (New Session in that place,
the menu's only New Session control; a spinner instead while the place
has no model yet), the place's sessions in the server's order; after a
separator, a row for each recent host that is not connected
(`WindowRoutes.recent`) and Connect to Remote Host… (the palette's
Connect mode); then a separator, Rename Session… and Close Session
(disabled without a session). A click on a host row connects it in
place: the menu stays open, the row shows a spinner, and when the
directory client's first model arrives the host becomes a group after
the other connected hosts. A failure leaves the row with its short
reason in red; a click tries again. The connected remote header's
context menu has one item, Disconnect; a host row has none (Forget and
Clear Recent Hosts stay in the palette). A connected host in an outage
keeps its group with the sessions of its last model, in the secondary
colour, and a click on one still switches or focuses (the window then
shows the banner). While the link recovers by itself (also from the
transport's return until the directory client's welcome), a spinner
takes the +'s place; when it needs the user (a refusal, a mismatch, a
failed start), the short reason is under the header in red and
Reconnect takes the +'s place, which reconnects for every window of
the host and keeps the menu open. A session has at most one window. A session row has a
check on the window's session; a session that another window shows has
the window mark in the button column, which is not a control; a session
that no window shows has the Open in New Window button there (also
Option-click and Option-Return), which opens a window on the same
connection that selects that session once the server instance and the
session are checked; when the session is gone before the window shows
it, the window shows the
first session and a notice. On a session that a window shows,
Option-click and Option-Return act as the plain click, and no other
path (the palette, the menu bar) opens a second window on it. A
click on a session that another window shows brings the most recently
key such window to the front and changes nothing here; a click on any
other session switches this window, also to another place; a click on the window's own session
only closes the menu. The app keeps the order in which windows were key
for that rule. The panel shares the palette's dismissal
(`PanelLifecycle`: Escape, a click outside, another window becoming key,
the app's deactivation), takes its window's appearance, and closes the
palette when it opens and the reverse. A click on the title while the
menu is open closes it: the outside-click monitor passes that click to
the title's toggle instead of closing first, so the click does not
open the menu again. It opens with the window's session
selected; Up and Down skip headers and separators and stop at the ends,
typed text selects the first session with that prefix (case-insensitive,
cleared after 1 s), Return activates. The menu bar's Session menu stays,
with the sessions of the key window's place only; Next and Previous
Session stay in that place.
Each item acts on the window that owns the title, also when a float is
key. A session
has no activity mark, neither on the title nor in the menu. Then
comes the tracking separator, so the toggle (a borderless image button
targeting the split view controller) stands at the sidebar's right
edge. The toolbar's items are a function of the sidebar's state, and
`Sidebar` brings the toolbar to that list on each layout. Each window's
toolbar has its own identifier, because AppKit mirrors item inserts and
removals between toolbars that share one. With the docked sidebar
collapsed the tracking separator leaves the toolbar, so the toggle
follows the title directly; the title keeps its x in all states. While the
docked sidebar is open, also in full screen, the window has no band
over the panes: the list shows every window, the tabs item leaves the
toolbar, the terminal area starts at the window's top edge, and clicks,
drags and selections in the panes' first rows reach the terminal. The
window then drags only by the sidebar's top band; a drag that starts on
the title moves the window, and a click opens the session menu. Only
then the + shows; it acts as the tab strip's + (Option-click: New
Agent). AppKit gives the window server a drag region, in which the
server moves the window before a view gets the press. The region is the
title bar band of the whole window width, without the
`_opaqueRectForWindowMoveWhenInTitlebar` of each view under the title
bar, so the view that holds the panes, `Sidebar.content`, returns its
bounds there. Its `mouseDownCanMoveWindow` does not cut it out. AppKit
cuts out a view only where it overlaps the title bar container's frame, so
the container keeps the window's width. A synthetic event does not pass
the window server, so the test reads the region. With the sidebar closed or
floating, the band and the tabs with their own + come back. The
toolbar has no New Session, Back or Forward button; ⌘N and the menus
stay ([Navigation history](#navigation-history)).

Titlebar tabs occupy a flexible native
`NSToolbarItem` after `sidebarTrackingSeparator`, not a content overlay.
They follow the native separator when the floating sidebar opens.
`WindowOwner` computes the background and appearance once and assigns them
atomically to `WindowTabs.theme`. On theme assignment and
`viewDidMoveToWindow`, the tabs synchronize their own window's background,
appearance. Background and titlebar transparency are synchronized only in
the main window. An app-owned, non-hit-testing `HeaderBackground` is the
strip's backing, in the main window and, in full screen, in the separate
`NSToolbarFullScreenWindow`, whose native right-hand material draws
white or grey rather than the terminal theme. It lies below the toolbar's
controls. It fills the strip with the paper, draws the 1pt foot line in
the line colour across its width, and draws the active tab's cell: the
band over the strip's whole height and a 2pt accent line at its foot,
from the tab rects that `WindowTabs` gives it in its own coordinates,
clipped to the tabs' area. This gives the tab a cell of the strip's
whole height (40pt today), while the tabs' toolbar item is shorter:
AppKit sets an item's height, and the strip is the height that the
window gives. The backing exists only while the window has its band
(sidebar closed or floating): the docked sidebar removes the whole
band, backing and foot line included, so the panes reach the window's
top edge uncovered. AppKit resizes the full-screen toolbar window by
itself, without a layout of the sidebar, so the title item's host view
observes that window's resize and applies the width again: with the
docked sidebar open, the window ends at the sidebar's edge, or its
white material covers the top of the panes. AppKit rounds that window's
width up to whole points, so the window ends at the edge rounded down:
with a half-point sidebar width it would otherwise cover the separator's
top 40pt. A floating backing paints only to the right of the
live sidebar glass edge, leaving AppKit's own sidebar glass uncovered up
to the top of the screen; so the foot line spans the window with the
sidebar closed and starts at the sidebar's edge when it floats.
The main window's full-height sidebar already extends under that host. The docked list adds no rounding or outline to AppKit's
square sidebar. The floating list is a card inset 6pt from the
window's left, top and bottom edges (in full screen 6pt below the
strip's foot line), with its right edge at the sidebar's width; the
margin shows the pane's paper. The card is a rounded mask over AppKit's
own glass, 18pt radius, with a hairline edge on all four sides, and it
clips the rows. AppKit keeps its frame, the
collapse animation and the toolbar items; the window buttons, the title
and the toggle stay in their places, inside the card. A floating card
has no divider beside it. With the sidebar collapsed, the whole band is themed. No additional glass is installed. AppKit's glass shadow is cleared in both
modes. The docked sidebar has no shadow over the panes; the floating
card's shadow is the app's own `SidebarShadow`.
WindowTabs paints no background of its own.

Next Window and Previous Window (Command-} and Command-{, the menu, the
palette and Ghostty's tab actions) step through the tabs of the shown
session only, in tab order, and wrap within it; in a session with one
window they do nothing. The app computes the target from its tabs and
selects that window with `ko_client_select`; rapid presses queue, and
each step starts from the previous step's target. The server's
relative window switch, which crosses sessions in document order, is
the terminal client's.

The Window menu also has the standard Zoom item (`performZoom:`, no key in
code). A user App Shortcut for the title "Zoom" works on it. Zoom Pane has a
different title. The palette does not list it.

Tabs project the current session's windows from the snapshot, and the
client's current window is the active tab. Each title is
the sidebar row title of that window's focus pane, or of the client's active
pane in the shown window: one rule (`rowTitle` in SidebarFeed) gives both,
with its display-only @ prefix and its "Terminal" for a quiet shell. Every tab
label is regular, the active tab included: its cell and its ink mark it.
When the pane that gives the title has a root record `label`, the tab
draws it 5pt after the title, in the system font at 11pt semibold with
tabular digits, in the ink of the active tab on every tab. The title
cuts first and the count never cuts. When the title would keep less than
24pt, the tab draws no count. The index, the mark and the close control
do not move. The user chose a plain number over a capsule and a red
badge (2026-12-19). The accessibility label adds ", N unread".
WindowView's active
pane, from the layout and the client's selection, is shared with terminal
focus. Each tab combines the panes of its window into one status mark,
ranked error (including unseen failed outcomes, command exits
too) > waiting > running > done (unseen) > quiet. With the sidebar collapsed
or floating, tabs use the pane row marks: red dot, orange dot, green running
dot and green check. Docked tabs show only red and orange; quiet shows nothing.
Accessibility labels follow the visible mark with " — error", " — waiting",
" — running" or " — done". The marks are the sidebar rows' glyphs in the
theme's colours; a working agent's tab shows the running dot. A
tab is a square cell with no fill but the active tab's band. In it: the
window's number in the code font at 10pt, faint, 14pt from the cell's
start, on the name's baseline; 6pt after it the name, 12pt, secondary, left-aligned and cut at
its end, in ink on the active tab and under the pointer; at the cell's
end, 6pt from it, the 16pt mark slot. When the tabs are narrower than
110pt, no tab shows its number, and the name starts at 14pt. Hovering
the mark's slot, and only that slot, replaces the mark with a text × in
ink, with no fill; leaving the slot restores the mark. A faint text +,
ink under the pointer, at the trailing end of the strip, outside the
scrolling tabs, creates a window after the current one through the same
new-window request as Command-T; with Option, as File → New Agent. The
dragged tab is the same square cell in paper with a 1pt edge in the
strong ink, and in a light theme the popups' shadow.

`SidebarView` is a reusable `NSTableView` backed by the pure row model in
`SidebarFeed/Rows.swift`. `sidebarRows` takes the shown session as a
`SidebarScope` (the session, its shown window and the windows in tab
order); with no scope the list is empty. The list holds only pane and
record rows: every tiled pane of every window of the shown session, a
window as a block of consecutive rows. It has no session headers, no
window rows, no dividers and no control to make a session or a window.
Drawn order and navigation share the row-model traversal. The rows under
a pane show only while the pane's row is open ([Folded children](#folded-children)).
Non-root status records (OSC 7501 or the status route) follow their pane, in
the server's published order (design-program-status.md, "The record set");
the app does not sort them. A record row is indented one level
under its pane, plus one level for each ancestor id (a slash prefix) that is
present among the pane's non-root records. Thus
koa's topic rows (`topic/<key>`), which have no `topic` record, are
one level under the pane, and a child under a topic one level more. Each record is mapped to a program
row (title or full id, message as the second line, state mapped
working→running, blocked→waiting, error→failed, done→done, idle after the
parent's seen suppression for done/error) and drawn through the same row
path as every other row; there is no separate record view. A record
row has no @ prefix and no pane actions. The body of a record without
`selectable` is never a navigation or click target, and arrow
navigation skips it unless it has a fold mark, which only Right and Left
act on; only its fold mark and its close control below can act. A `selectable`
record (docs/protocol.md, section 6), on a pane whose `inbox` is
open, is a click and Return target in the arrow navigation, with the
accessibility role of a button. Its activation selects the pane as a
click on the pane row does and shows the record in the app's own
client of that pane; it sends no message to the program.

The shown record is client state of the app, not of the program:
another client of the same koa pane, such as a phone, shows its own
view. The page says what it shows, and the app keeps what the page said
last, its selection ("The selection of a page"). A window marks a pane
from its held pick, else from the selection of the webview that this
window keeps for the pane, shown or hidden ("Hidden pages"), and from
nothing else (`WindowOwner.shownRecords`; `ShownRecord` in
`SidebarFeed/Rows.swift`). Two windows of one place hold two pages, so
each marks its own; a shared mark could disagree with one of them. A
pane without a selection (no webview in this window, a page that shows
no record) is drawn as the root. While the pane is the focused pane and
its selection has a record row, that row is the focused row and the pane
row is not; otherwise the pane row is, as for every pane, and the path
to the marked record shows ([Folded children](#folded-children)). The
pane stays the focused pane: the tab and the title do not change. While
the pane has no selection or its selection is not the root, and the
pane's `inbox` is open, a click or Return on the pane row picks the
root: a cold page then opens the root, not its saved topic.

A page can give the fields of the record that it selects. While the
pane has a root record and no server record with that id, the sidebar
draws a row for it, from the same code as the row of a server record: it
nests by its id and shows its path when it is marked. It is the last of
its siblings and always a leaf, because only server records are
parents. The server record always wins, whole, so a page cannot change
what its program published; when a server record with the id arrives or
goes, the row keeps its identity and only its content changes. The row
is a selection, so its one action is Show, and it has no clock and no
close. Its state makes no outcome, pane mark or notification, because
the server makes those from its own set; it draws quiet when the pane's
outcome is seen. `sidebarRows` derives the row from the selection and
the snapshot, and nothing stores it. koa uses this for an archived topic
(design-koa.md, "Kido.app and browser embedding").

A record with `closeable` on a pane whose `inbox` is open has the pane
row's close button: hovering its status-indicator slot replaces the
indicator with the same ×, and the clock stays. A click sends
`ko_client_close_record` off the main queue, without the confirmation of
pane closes: the program owns the record and decides. Until the record
goes, the row is pending: its title, second line and indicator are
drawn at 50%, it has no ×, and a second close does nothing. A pending
row that still exists 5 s later is a closable row again. The pending set
lives in `SidebarView`, keyed by row, and ends when the row goes. In
sidebar focus, Delete and Command-W close a selected closable record
row and do nothing, without a beep, on any other record row. A record
row's context menu, on a pane whose `inbox` is open, has "Show" when
the record is `selectable` and "Close" when it is closable; a record
with neither, or on a pane whose `inbox` is closed, has no menu. The
× has no tooltip; its accessibility label is the record's title and its
action is "Close".

Hovering a pane row's status-indicator slot, the 12pt square of the
trailing column, replaces the indicator with a 12pt × close button; the rest of the row has no hover
treatment, and a record has the button only with `closeable` (above). Every app-issued
close goes through one confirmation: the row and tab ×, Close Pane (Command-W)
and the menu commands. A close proceeds at once only when every live pane in
the target (the pane, the window or the session, each with every descendant
through the `parent` links, also in another session, folded or not;
`closeScope` in `SidebarFeed/Windows.swift`) is a shell at an idle prompt
(a pane whose program takes the close is the exception; [Webview panes](#webview-panes), "Closing a page pane"): a terminal on the host, in a runtime or
over an interactive ssh whose phase is Idle and whose indicator is quiet, done
or failed. The decision comes from the status kind alone, in SidebarFeed's
`Rows.swift`; no foreground or pid is read, because a runtime pane's foreground
is its transport and a shell sends `C` before it forks. A Pending phase (the
server's 200 ms command debounce, design-program-status.md, "OSC
133") shows the row as idle, so a quick command does not flicker it,
but the close asks. Every other live pane makes the close ask: an agent, also
an idle one, a running command, a full-screen program such as nvim or less, a
shell with no integration, whose phase is unknown, and an ssh session without
a remote prompt. A dead or lingering pane has no process and does not ask. The
known limit: the decision is exact only for the OSC reports that reached the
server. A pane created with `close_confirm: never` closes at once
whatever runs in it (protocol.md, section 7), but its running
descendants still ask. The question is a stock `.warning`
NSAlert sheet `Close “name”?`, on one line with the name cut in the
middle to 40 characters (`closeTitle`), with "A program is still running in this pane.
Closing the pane will end it." or "Programs are still running in this window.
Closing the window will end them."; its Close (Return) and Cancel (Escape)
buttons sit side by side. Only one alert is prepared at a time.
`app.log` records `close asked <target>` when a close alert opens and
`close sent <target>` before the delete.

File → Close Window and Session → Close Session have no shortcut. They
use the same confirmation. Close Window deletes the key window's current
window. Its confirmation counts the window's tiled panes only, and the
session's floats stay. On a session's last window with no float this
also ends the session, with no extra warning; with floats, the lowest
float becomes the window's one pane, with no other alert text and no
notice (docs/protocol.md, section 7). Close Session checks every pane of every window of the
session, and asks with "Programs are still running in this session.
Closing the session will end them." Every close is one `ko_client_delete`
of the pane, window or session, on a detached task; the server deletes
the target with its descendants. A failed delete shows the transient
card "Pane command failed". The window of a closed session closes
unless it is the only window, and when the close leaves no session,
every window closes ("A gone session" and "The empty layout" in
[One ko client](#one-ko-client)). The native window's close button still only disconnects
([Remote hosts](#remote-hosts)). Close Window closes the native window
when the owner has no current ko window or is not connected: a
connecting, down, mismatch or refused window. The Window and Session
menus' items are disabled without a current session or while the owner
cannot navigate.
Second lines use a display-only 200ms debounce per row. A new line must
remain stable for 200ms before it replaces the old one, so a caption that
comes and goes does not flicker between it and the cwd. The first snapshot
after launch or reconnect shows second lines immediately. Accessibility
uses the displayed line. One timer serves the next pending deadline;
removed rows lose their state.

A row is one line, 23pt (2pt, the 19pt title line, 2pt), or two lines,
37pt, when it has text for its second line (`SidebarRow.secondText`):
the second line is 10pt on a 14pt line directly under the title line.
Height and drawing read the same text. The second line of a pane with a live
agent and a caption is that caption, and of an Ended pane of a failure
its cause, in the secondary ink; a live pane with a `fixed_title`
shows its foreground program's name (design-program-status.md, "The
pane title"); every other pane (a Terminal, an app,
an ssh pane, a job, an agent without a caption, a completed or lingering
pane) has no second line. A record row shows its `msg`; without one
(absent, empty or only white space) it is one line, except that a
blocked row shows "needs your input". The mark and the title's
colour already say the other states, so a topic row keeps its height
through a turn (user, 2026-12-13); the accessibility label still
names the state. Every
title is regular, also on the focused and the selected row. A row
whose status is error has its title and second line in the error
colour; a lingering failed row does not. A row has no kind icon: the
status mark, the @ and the dimmed `Terminal` title carry the
agent/shell distinction.

The row's grid has a 12pt left margin. The window number (the ⌘1–9
index of the window in tab order; a later window keeps a number without
a shortcut) stands only on the first pane row of its window,
right-aligned in a 14pt column at x=12–26, in the code font (the
system monospaced font at the detail size), faint, the same for the
active window and the others. The title and the second line of a pane
row start at x=32. A row's first line has one centre line, the middle
of the title's capitals: the number stands on the title's baseline,
and the ink of the status mark, of the working dots at rest and of the
clock's digits has its middle on the centre line (the alignment rule of
`app/design/sidebar/NOTES.md`, "The strip's height and its
alignment"). The trailing column holds, on the title line, the clock
(the code font, faint) and the status mark, whose right edge is 8pt from
the sidebar's right edge. The clock ends 6pt before the mark, and the
title keeps 8pt before the clock.
A row shows the clock only while its
run lives, and no final duration after the end: a pane row with a `parent`
whose program lives counts from the pane's `started`, and a record row in
the working or blocked state counts from the record's `started`. A
top-level pane, a dead pane and a record in another state have none. The
text is `sidebarElapsed` in `SidebarFeed/Rows.swift`: seconds under a
minute (`12s`), then minutes and seconds (`3m05s`), then hours and minutes
(`1h02m`). The starts stay server `Mono` nanoseconds through the row
model, so an unchanged start keeps a row equal across snapshots. The
snapshot keeps the model JSON's `now` (the core's estimate of the server's
`Mono` time, docs/protocol.md, section 2) with the local
`CLOCK_UPTIME_RAW` time of the projection, and the sidebar estimates the
server's time from that pair at each tick. Thus the clock does not follow a
change of the wall clock and, as the server's clock, does not count sleep.
One repeating 1 s timer, aligned to the second boundary, runs while a row
has a clock and updates only the visible cells. The `started` rule is in
`sidebarRows` alone. The second line is one
line, truncated with an ellipsis, from its row's title x to the trailing
margin. A record row has no window number; its title is at x=38 on the
first level and one title size (14pt) further in for each further
level; its clock and
indicator stay in the one trailing column. Nesting alone shows the
hierarchy: there are no tree guides and no brackets.

The rows of one window touch; consecutive windows are 6pt apart, with
no divider. With the sidebar floating, the list of the current-session
filter starts 8pt under the title bar, and the list of the two grouped
filters at 0, because the first session header has its own gap above it.
With the docked sidebar open, the list of every filter starts one pane
header (`Chrome.paneHeaderHeight`) below the top of the pane area, and
its first row has no gap above it: the first row starts where the
header of a page beside it ends. A page gets the same height as
`--ko-header-height`, so koa's title line and the list have one
source. The gap belongs to the
first row of the next window, which draws its content below it, so
drawing, hit rects and drag midpoints share one content rect. A row
spans the whole width of the list; nothing is rounded or inset. The
active window (the shown window of the shown session), when it has more
than one displayed row (a split, or shown records), has a 2pt bar in
the strong ink at x=0–2 along all its rows. A one-row active window has
no bar. The row model marks each of those rows (`SidebarRow.grouped`,
in `sidebarRows`, after the visibility of the records is known), and
each cell draws its own slice of the bar, so a change of the active
window reloads only the rows whose mark changed. The focused row has
the band over the whole row and a 3pt accent bar at x=0–3, which covers
the 2pt bar. The keyboard selection is a 1pt accent outline inside the
row, edge to edge, with no fill; on the focused row the band and the
outline show together. The selection clears on mouse press. Rows have
no hover fill, and sidebar focus does not change them.

The display-only @
prefix, never doubled, marks an agent that can be messaged, which is exactly
a live pi agent pane. A native agent pane (such as
Claude Code) and an agent over SSH (an Ssh pane with a remote agent, out of
reach of message_agent, which only reaches pi sessions on the same server)
cannot be messaged, so they have no @. Idle shell panes on the host or in a runtime
(Live Terminal at a known Idle prompt, idle/done/failed indicator) display secondary-colored
`Terminal`; an Unknown phase, full-screen programs and SSH keep their labels. Both display
rules leave raw pane labels and tab/window titles unchanged.

The app composes the row from the core's label. The label is the core's title,
except that a local shell without a program report shows a
non-empty running non-fullscreen command, and a remote terminal shows
`ssh <destination>`, adding `: command` only for an interactive, report-free,
non-fullscreen running command. The destination is the core's string as
it is, in the title, in the notification subtitle and for an upload. An agent's caption is its `msg`
and progress percentage, joined by a space; an Ended row of a failure
shows its cause (`exited with code 2`, the signal, the start failure),
and a completed one shows none: the green check alone marks
completion, while accessibility still reads "gone, completed". A live pane's indicator is its core `mark`
(running, waiting, done, failed, or none, which is quiet); the app adds
only the Ended and lingering cases. A pane with the default `close:
exit` goes when its program ends, so it shows Ended only after a start
failure. A dead pane with `close: keep` is
Ended with its exit: exit 0 is completed and done; another exit, a
signal or a start failure is failed and an error. A dead pane with
`close: on_exit` lingers until the sweep
removes it: its lifecycle carries the cause, it has no caption, and its
indicator is a dimmed checkmark for exit 0 and a dimmed × for any other
cause, so a finished child that ko is about to close reads as gone, not as
a fresh result; accessibility names the cause (`SidebarFeed/Rows.swift`).
The lingering statuses never reach a window tab. The indicator sits in the
trailing column at every depth.
Every pane and record row has a slot for its mark: a quiet row draws
none and keeps the slot ([Folded children](#folded-children)); running
(a job or a shell command) a 6pt dot in the running colour; waiting
rows of any kind and failures a dot in the waiting and error colours.
Done/completed is a plain checkmark in the running colour, about 6×4pt
at a 2pt stroke. The lingering checkmark and × have the same footprint
and stroke, in the secondary ink. A running agent has its own status,
`SidebarRow.Status.working` (an agent pane, or a record of a promptable
koa subagent or of an agent program), with the mark of a running job:
the dot in the running colour. The three animated dots (`WorkingDots`,
still under Reduce Motion) mark only a wait of the connection: a
location or a session that connects, reconnects, opens or starts. A mark's right edge is the
trailing edge for every mark width. The pointer on a closable row's mark
shows `×` in its place, a 12pt text glyph in ink with no fill; the title
does not change. In an outage, a row is drawn at 50% opacity (65% in a
dark theme) and stays clickable. Tabs aggregate the same statuses, the
worst first (a window with a working agent and a running job is
working), with running and done marks visible only when the sidebar is
collapsed or floating.

Every row has positive height. Colors resolve at drawing
time; fonts come from the metrics ([Sidebar metrics](#sidebar-metrics)). A snapshot or a fold changes the table by row identity, in one
update without animation: it removes the rows that went, inserts the rows
that came, and reloads only the surviving rows whose content changed, so a
fold that opens or closes record rows keeps every other row's
view. A switch of the shown session discards the scroll anchor and
reveals the focused row. Equal-width
clock ticks invalidate only the clock label; width changes invalidate the
first-line band from the title's leading edge through the clock, so title
truncation redraws. Indicator/title/activity draws outside the dirty rect are skipped.

Selection and scroll survive snapshots by session-scoped node identity.
Scroll anchors the first visible identity and its intra-row offset,
falling back to pixels only if that row disappears.

The sidebar never shows an error: the list starts at the top, and a
failure goes to a card ([Notices](#notices)). The sidebar has no text search. Jump
failures leave focus intact; a successful jump from Return, or from a
click outside sidebar focus, gives focus to the selected pane.
Selection changes from other clients update the selection without taking
keyboard focus.

The toolbar and Shift-Command-S toggle the sidebar; the View menu's
Show/Hide title follows its collapsed state. Focus Sidebar uses
Command-S. Control-Command-F enters full screen.
Command-{/} and Ghostty previous/next tab switch windows within the
shown session, as above, and Option-Command-]/[ switches sessions
with `ko_client_switch`, in the server's session order; both wrap around. Numbered and last tabs, absolute sessions and
the sidebar jump use `ko_client_select`. A jump to a pane that a zoom
hides first sends a zoom edit that ends the zoom. The server sends a
selected event for every select, also for the pane that is already
current, so the selection is only the server's; the core refuses an
unknown pane with `KO_ERR_NOT_FOUND` before it sends.
Command-N and the title menu's New Session create a session ([Command palette](#command-palette),
New session). File → New Session with no key window uses an open local
window that is not key, or opens a local window. The window that it opens
has the dial cause `newSession`: it makes a session on its first model,
once, also on an empty server. The intent belongs to that window. Closing
it before its model drops the intent, and a later ordinary open does not
make a session. The tab strip's plus and Command-T add a window after
that session's current window, made from its source pane, with an
`add_window` edit, and select it from the resulting layout. A user
selection made while the edit is in flight wins: the window is still
made, but not selected (`WindowOwner.create`; the same holds for a
new session). The
source pane is the pane that this client selected when the session's
current window is the client's, else that window's `focus`: another
client can move the document's focus. File → New Agent
(no key: Shift-Command-N belongs to koa's page, user decision) and an Option-click on the plus make the same
window with `koa` in place of the shell (`NewPaneProgram` in
`app/App/Ko/LayoutEditor.swift`); the button looks the same. The
request's command is the typed `koa` command with a new session and
nothing else, so the window's server runs the `koa` of the user's
login PATH, in a runtime as the runtime's setting says, and a missing
`koa` is a failed start whose row stays and whose screen says that
koa was not found on the login PATH.
Kido.app does not bundle koa. The server names the window "koa".
The pane is a page pane, with no terminal and no OSC title: its row
has no status until koa publishes its root record, and then takes
its title and state from that record
(design-program-status.md, "The record set"). The menu's splits make the new
pane from the pane they act on. The new pane takes the source row's
`runtime` (`KoModel.newPane`), so a routed pi's pane gives a host
pane. Its `cwd` names the source pane, and the server moves that
pane's directory into the new pane's place (docs/protocol.md,
section 15, "The cwd of a new pane"); a new session with no focused
pane sends no `cwd`, so it starts in the server's working directory on
the host that runs the server, never in a path of the Mac. In the table,
arrows and j/k move pane-only selection, Return activates with exactly one
select, and Escape releases side focus and returns to the pane, also
without a connection. While the table is first responder, docked or
floating, a pane menu command (Command-W, Command-T, the splits, pane
selection, zoom) first leaves the sidebar as Escape does and then acts on
the selected pane (`WindowOwner.selectedPane`: a float, else the active
pane), as it would without sidebar focus. When the selected float is in
another Kido window, the command is not available. The menu's
nil-target action otherwise finds no responder there. Right and Left
open and fold a row with a fold mark and do nothing on another row ([Folded
children](#folded-children)). Down from the last pane row goes to the Runtimes header when the
section exists ([Runtimes section](#runtimes-section)), and from the
section's last row, or from the last pane row without the section, to
the filter control ([The list filter](#the-list-filter)); Up goes back. Only the first selected event after a request installs deferred
focus; failures preserve focus. One monotonic UI-intent revision advances
on selection/focus changes and navigation. Each request captures it; only
a still-current completion leaves the sidebar or installs deferred focus.
Any new intent cancels deferred focus, which is consumed on pane changes
as well as window topology. Pending requests fail once on disconnect and
are never replayed.

Pane indicators come from the typed lifecycle and the core's mark, never
re-derived from raw program records. A tab's mark summarizes its window's
row statuses in error > waiting > running > unseen done > quiet
order; docked tabs show only error and waiting marks.

The core owns the seen marks. `Notifier.seen(host:instance:)` takes the
union of the panes that attended windows show for that host and server
instance. A window is attended while the app is active and the window
is key, not minimized and visible; a float window on screen counts while
the app is active ([Float windows](#float-windows)). A window that closes
or switches places leaves the old host's union.

The owner calls `ko_client_observe` with the displayed server instance,
the union and `attending` when any of them changes. After a fresh welcome
it waits until the window shows the panes. On a resume it calls again
at the welcome. The core ignores an observation if the instance differs
from the model's. It acknowledges new outcomes in attended panes as they
arrive and posts a model event when a mark changes.

Each pane's `mark` (none, running, waiting, done or failed) is
the core's, and a report wins over a full-screen program; an unseen
success draws a checkmark and an unseen failure red. A program record's
done or error outcome becomes quiet when the record set's serial matches
the one from the last visit (the core's `records_seen`).

When a window switches from place A to B, `WindowOwner` saves A's seen
marks (`KoSeen`) before it closes A's client. When the same window
returns to A, the new client restores the [exact keys and original start
time](design-program-status.md#clients) before its first snapshot, but
only if the server instance and `id_space` both match. An outcome that
the user saw stays quiet. New outcomes and command exits while the
window was away count as unseen. The window keeps the marks in memory
until the user disconnects the host or closes the window. They do not
go on the wire or into the configuration.

The sidebar is visible by default; it does not automatically collapse
at narrow widths.

### The list filter

The control at the foot of the sidebar selects what the list shows,
one of three filters (`SidebarFilter` in `app/App/SidebarSessions.swift`):
`current session` (the default), the session that the window shows;
`current location`, the sessions of the location of the window's
connection; `all windows`, every location and the recent hosts. The
approved design, with its states, is "What the list shows: the control
at the foot", "All sessions in the list" and "All sessions, grouped by
location" in `app/design/sidebar/NOTES.md`.

The filter is an app preference, not a setting of the configuration:
`AppDelegate.sidebarFilter` owns it, stores it in the user defaults
(`sidebarFilter`, beside `sidebarCollapsed` and `runtimesCollapsed`),
gives it to each new window and sends a change to every open window,
so every window shows the same filter. The control's menu, the View
menu's three items (after Focus Sidebar) and the palette's three
commands set it; the two menus show a check on the filter in use. A change
redraws the list at once and scrolls the focused pane's row into view.
The filter changes only the projection: never the selection, the
connection, the recent hosts, the session menu or the palette's
sessions.

The control is the last line of the sidebar, docked and floating, under
a full-width line; it does not scroll, and the list (and the Runtimes
footer) end at its line. A click anywhere on it opens a native menu
above it. A click takes no keyboard focus
([Sidebar focus](#sidebar-focus)); in sidebar focus, the arrow keys
reach it after the last row, it shows the selection outline, Return or
Space opens its menu, and Escape leaves the sidebar.

A location is a connection of the registry. The `current location`
filter shows the sections of the window's connection only: on Local,
Local's sessions and the row "+ new session"; on a remote host, its
location header, with no line above it because it is the first row,
then its sessions; never a recent host. When the window changes to a
session of another location, the list follows. The `all windows`
filter shows every section, as below. The two are the grouped
filters; everything below holds for both. In a grouped filter the list is a sequence of
sections (`SidebarSection` in `app/App/SidebarSessions.swift`), in the
session menu's order: Local's sessions first, with no location name,
then the row "+ new session" (`SidebarEntry.newSession`); then each
connected remote host, in the order it connected, as a location header
(the host's label in the code font, faint, under a full-width line at
the header's top), then its sessions; last, one row for each recent
host that is not connected (`WindowRoutes.recent`), its name only,
faint, in ink under the pointer. With no location the list is the ungrouped one. A connected
location with no session shows its header only; without a model yet,
its header shows the three dots. Every wait of the list (a location
that connects or recovers, a Local session that recovers) is the three
animated dots (`WorkingDots`), never a spinner.

A session header is the session's name, title size + 2 at weight 600
in ink, with 10pt above it, for a Local and a remote session alike: a
remote session's header has no host line, because its location's
header above it names the host. Its `+`, in
the code font, faint (ink under the pointer), stands at the right with
its ink 8pt from the sidebar's edge and is always visible, except in
an outage. A folded header shows the fold mark `›` and its dots
right-aligned before `+`; an open header has no mark. The pointer on
the header of a session that the window does not show shows `↗`
before the marks; the "shown in another window" mark takes the same
slot, faint. `SessionHeaderCell` holds the gaps between these glyphs,
measured on their ink.

The row "+ new session" stands after Local's last session, or alone
first in the list, with the header's 10pt above it, when Local has
no session. A click makes a session on Local through
`AppDelegate.locationAction`, as a location's `+` does on its host. It
shows only while Local is ready: in a Local outage, or without a Local
connection, there is no row. It is never selected, takes no drag, and
the arrow keys skip it. The Local connection's id is part of
`SidebarSection.local` for this row, also when Local has no session.

The list reads the connections of the registry, their directory models
and the recent list, and it never connects a host by itself: only a
direct click on a recent row, or its Connect or Reconnect, does, and it
goes through the session menu's host connect (`connectMenuHost`: the
app-owned host attempt, its sheets and the recent list). The session
menu and the sidebar take their places and recent hosts from one
presentation (`AppDelegate.sessionPresentation`), and their host
commands run through one dispatch (`AppDelegate.locationAction`). A
click on a recent row's name connects it, and the `×` at its right
under the pointer removes it from the recent list with no question. A
recent row keeps its place while it connects (the word `connecting`
and the three dots) and after a failure (as a location that needs the
user); a click does not move it in the recent
list, and the host's last use is refreshed when the attempt becomes a
connected location, which then follows the other connected locations.
A connected location's header always shows `+`, New Session on that
host, except during an outage. Its context menu, on the whole header row: New Session and
Disconnect; Reconnect and Disconnect during an outage. A recent row's:
Connect (Reconnect after a failure, disabled while it connects) and
Remove from Recent Hosts. Remove from Recent Hosts and the palette's
Clear Recent Hosts change the one recent list; each change reaches
every sidebar, the session menu and the palette
(`WindowRoutes.recentChanged`), and ends a host attempt whose host left
the list, so the row goes and no location appears. Disconnect is the
session menu's; the host then returns as a recent row.

The directory supplies the session list, order, names and open or closed
state. For each open session on the window's connection, the sidebar
uses the window client's snapshot if it has that session open on the
same server instance. Thus a change of session or a return to the same
place shows the window's seen marks on pane rows, program records and
folded summaries. For other connections, or if the window has no matching
session yet, the rows come from the directory. If only the window client
loses its link, the selected session keeps its read-only view. The live directory supplies
the other sessions until the window client reconnects. Each session's
snapshot also determines which record disclosures and pending closes
are still valid. Only the selected session gets the window's
selection. All other sessions have an unselected scope (`SidebarScope`
in `SidebarFeed/Rows.swift`), so no fallback selection marks a row. The entries
(`SidebarEntry` in `app/App/SidebarSessions.swift`) are a session
header or a pane row, each with the session's target (connection,
server instance and session); the folds, the record disclosures and
the closes are keyed by that target, because two
places can have the same ids. Each directory update refreshes the
session list and the rows that use the directory. A window client
update refreshes the rows that use that client, also for sessions
that are not selected.

A click on a header row, except on its controls, folds the session to
its name and one dot for each pane row of a tiled pane. The folds
belong to the window and last for the app's run; a new session starts
open, and an outage does not change a fold. A remote outage shows once,
on the location header: the word `reconnecting` and the three dots in
the place of `+` while the link recovers, or, when it needs the user,
the reason in the error colour under the name and the word `Reconnect`
in the accent, underlined, after it, with no `+`. During an outage the
sessions of the place, headers and rows, are drawn at 50% opacity (65%
in a dark theme) and stay clickable, without hover controls. Local has
no header, so each Local session header shows its own dots, or reason
and Reconnect. Folding the window's
session does not change its focus. Arrow keys move over the pane and
record rows of all open sessions; a header is never selected, and the
keyboard commands of the window's session do not change. A click on a
pane of another session shows that session in this window, or brings
forward the window that shows it, and then selects that pane; location
headers and recent rows are never selected and take no drag; the
target waits through an outage until the place is up again. The
header's + selects the session in its window the same way, waits for
the server's answer to that selection, then runs that window's New
Window (Option: New Agent), so the new window takes the directory and
the runtime of its active pane. Open in New Window is the session
menu's. The header's context menu has Rename Session… and Close
Session for its session, disabled during an outage. A rename and a
close of a session that the window does not show go through the
session's connection ([One ko client](#one-ko-client)).

In a grouped filter, with the docked sidebar open, the toolbar item
(`ToolbarSectionHost`) has no title, no session menu and no `+`: only
the sidebar toggle. The row "+ new session" takes the place of `+`. With the
sidebar closed or floating, the title bar is the one of the
`current session` filter. A grouped filter has no runtimes footer.

### Sidebar metrics

The sidebar has two text sizes, `app.sidebar.font_size` (the title)
and `app.sidebar.detail_font_size` (the detail, 10pt by default)
(design-ko.md, 4.14). Every font, length and glyph size of the list,
its rows, folded children, the runtimes footer, the
row heights, the grid's columns, the hit rects and the minimum and maximum width comes from
one `SidebarMetrics` value (`app/App/SidebarMetrics.swift`). It is
the only place that clamps the detail to the title and the only place
that knows a sidebar length. `SidebarFeed` rows carry their kind and
depth, not their size. The rules and their reasons are the approved
design, `app/design/sidebar/NOTES.md` ("Two text sizes" and "One
session at a time"); the code
holds the formulas. The rules that a change breaks most easily:

- At the default sizes every length is the number that the prose of
  this section gives. The pt values in this section are those
  defaults.
- The title size sets pane titles, the title line,
  the nesting step of records, the runtime footer's names and its
  config-error message. The detail size sets every other text: the
  window number and its column, second lines and their
  line, the runtime suffix, the clock, the fold mark, the
  `+N` of folded children and the footer's captions. Detail text on a
  title's line sits on the title's baseline (the window number, the
  suffix, a footer caption) or, beside the marks, has its digits'
  middle on the title's capitals' middle (the clock, `+N`), so the two
  sizes can differ freely. Row glyphs are offsets from the detail
  size; the status mark is centred on the capitals' middle.
- Marks are not text: the status marks and their gaps, the working
  dots, the folded-child circles, the row's `×`, the swatches, the 2pt
  insertion marker, the toolbar's title and buttons have a fixed size,
  as have the grid's margins and gaps, the bars and the outline, the
  2pt above and below a row's title line, the window gap and the
  list's top.
- A start/stop or chevron of the footer has a hit rect larger than
  its drawing, from its glyph size; drawing and hit-testing read the
  same rects.

A config reload that changes the metrics gives the new value to
`Sidebar.updateAppearance`, which sets the split item's minimum and
maximum, moves the divider only when the current width is outside
them, and gives the value to `SidebarView`. The view passes it to every
live cell and the footer, which drop their cached
measurements (the clock's width, the runtime suffix, the glyph images),
and then it re-measures the row heights, keeping the scroll anchor and
the insertion marker. A reload that does
not change the metrics does none of this. The sidebar settings are not
part of the Ghostty text, so they never reflow a pane.

### Sidebar focus

Sidebar focus is modal. Only Focus Sidebar (Command-S) enters it, and
not while a float is key ([Float windows](#float-windows)), and
Escape, Return, a pane menu command or a click in a pane leaves it. A
mouse action in the sidebar never takes keyboard focus from a pane: a
click, a double-click, a context menu (also Control-click), a drag, a
scroll or a resize of the sidebar's width, on a button, a row
of any kind or the Runtimes footer, docked or floating. The session
title's menu does not enter sidebar focus. The action does
its one effect (select a pane, toggle a section, start or stop a
runtime, open a menu), and keyboard focus stays in the pane, or moves
to the pane that the action selected. While the sidebar has focus, a
mouse action acts and the sidebar keeps its focus: a click on a pane
row selects that pane and the table stays first responder. An action
whose result is a palette or a sheet, such as a double-click on a
runtime row, leaves the sidebar for it as Return does.

The rule is one predicate of `Sidebar`, `allowsFirstResponder`. A
responder in the sidebar, or a field editor whose delegate is in it, is
admitted only while the sidebar already has focus or inside a grant
(`Sidebar.grantFocus`). The table and the Runtimes section answer
`acceptsFirstResponder` from it, so AppKit never asks them on a click
and still delivers the click. `OwnerWindow.makeFirstResponder` refuses
every other admission before AppKit changes the responder: a refusal
after the change would already have ended the pane's copy mode. The
grants are Focus Sidebar and the restore of a saved
responder that was in the sidebar (the palette's
dismissal), which comes back to the modal focus that the keyboard
entered.

A select request carries its focus outcome from its caller
(`SelectionFocus`): Return and a click outside sidebar focus give the
selected pane the focus at completion, a click in sidebar focus keeps it.
The context menu of a runtime row carries its runtime in each item and
does not move the keyboard selection.

### Runtimes section

`RuntimeSection` (`app/App/RuntimeSection.swift`) is a footer of
`SidebarView` below the table, above the filter control, in the
`current session` filter only ([The list filter](#the-list-filter)), not rows of the table: the sessions
scroll above it and it never scrolls, so the state of the runtimes and
the start and stop actions stay one click away in a long tree. The
approved design, with its strings and states, is
`app/design/runtimes-section/NOTES.md`; its geometry is the list's
grid (a full-width line, the fold mark in the mark column, the swatch
in the number column, the name at the titles' edge), from "What the
list shows: the control at the foot" in `app/design/sidebar/NOTES.md`; the snapshots of
`RuntimeSectionTests` pin each of its states in both themes.

The rows are the model JSON's runtimes whose `section` is true, in
the `Welcome`'s order. The core sets it (`Model::runtime_section` in
`ko_client/src/model.rs`, which the terminal client calls too) for the
configured runtimes and those of the current session, the session of
`KoModel.current`; another session's runtimes do not appear, and the
list follows a session switch. The core also counts each runtime's
live panes in one pass (`live_panes`); the rows read it, and so does
`runtimePaneCount` for the Shut Down sheet and File → Runtimes. A session's row has no suffix, because every row
belongs to this session or to the configuration. With no row and no
configuration error the section does not exist. A row shows the swatch
([Runtime marks](#runtime-marks)), the name and `kind · state`, plus
`· N panes` while the runtime is up and `live_panes` is not
zero; a failed row shows the message in red, truncated, whole in the
tooltip. The model's `runtimes_error` (docs/protocol.md, section 15,
"Clients") is one red row above the rows, which stay the last list
that decoded, and the header's aggregate then reads `config error`.
The aggregate otherwise counts the listed rows; when it does not fit,
it shows only its most urgent count.

The header is the one selectable header of the sidebar, because
collapse needs a key target. Its collapsed state is the app's
`runtimesCollapsed` default, not a fact of ko. In sidebar focus, a click
selects a row and nothing else: the user rejected a highlight of the
runtime's panes. Outside it, a click on a row does nothing
([Sidebar focus](#sidebar-focus)).
Return or a double-click opens the palette's runtime step for it
([Command palette](#command-palette)). The hover button, Space and the
context menu run Start for a down or failed runtime and Shut Down for
a starting or up one. Start is `ko_client_runtime_up`, `POST
/runtimes/NAME/up` with the `session` query for a session's runtime;
the row then follows the `runtime` events. Every runtime can start this
way, because no start reads user input (docs/design-runtimes.md, "No
user input"). Shut Down is the one flow of [Shutting down a
runtime](#shutting-down-a-runtime). The wire has no stopping state:
from the send of a Shut Down until the request completes, the runtime
is neither starting nor up, it leaves the list or the window
reconnects, the row shows `stopping` with a spinner and both actions
are disabled. The model's events coalesce, so the row cannot wait for a
`Down` that it may never see: another client can start the runtime
again before the next model read. The section is disabled while the window
has no connection.
### People section

Several people can use one ko server. `KoModel.people` has the others
(protocol.md, section 3), and never the viewer, also not on another
device. While it is empty, nothing of this section shows and nothing
has room for it. The design is in `app/design/multi-user/NOTES.md` of
the design branch.

- **The names.** The long form is the display name, or the login. The
  short form is the first word of the name, or the login. People with an
  equal short form all have the long one, and people with an equal long
  form have the login after it. A place shows at most three names and
  `+N`. Without room, names go from the end and `+N` counts them; only
  the last name that stays is cut. `SidebarFeed` has these rules.
- **Where a person is.** A person is at each pane that one of their
  clients shows, also when their app is in the background. The row of
  such a pane has the names in the place of the clock. The tab of its
  window has them after the title. The pane has the people capsule at
  its top right (`PeopleCapsule`), which takes no mouse event. Rows of a
  topic, a subagent, a job or an app record have no names.
- **The section** (`PeopleSection`) stands above the Runtimes section,
  in both list filters, with a row for each person: the name, and the
  place of the device used last. A click or Return goes there, also to a
  float or another session. A person who shows no pane has a row that
  does nothing. The header has the number of people, and its fold is the
  app's `peopleCollapsed` default. Both sections are a `FoldingSection`,
  which has the header, the keys and the hover.
- **The palette** has `Go to <name>` for each person with a place.

The names of a row are those of the row's own server. The section has
the people of the window's server.

### Sidebar rows of floats

The rows of a window are its tiled panes (design:
`app/design/floats/NOTES.md`, section F). The client model's outline
lists a session's floats after its windows, and the snapshot keeps them
in the open session's `floats`, apart from its `nodes`: a node is tiled
in its window, and the container is the one record of a pane's place
(`PaneProjection.Entry.placement`, tiled in a window or floating). The
rows and their folded records come from the nodes, so a float's OSC 7501
records have no row. A tab's status aggregate, a window's close scope
and its alert count its tiled panes only; the session's aggregate (the
session menu, a folded session head, the notifications and the Dock
badge), its close scope and the history include its floats. Rows and layout change in the
same snapshot. While the active pane is a float, no row has the focus
fill, and the sidebar keeps its keyboard selection and scroll.

### Folded children

A pane or record row with child records (OSC 7501 child records; panes
have no children in the sidebar) has a fold state of its own, keyed by
its row ID, folded by default. `SidebarView` holds the one set of open
IDs for its window while the app runs, bound to the server instance: a
new instance starts empty, and an ID whose pane or record has gone from
the whole snapshot (every session, floats included) leaves the set, so
a later row with that ID starts folded. Nothing persists it. Focus opens
and folds nothing. `sidebarRows` in `SidebarFeed/Rows.swift` takes the
set and computes the rows from it and the snapshot; a row with children
carries its explicit state and its hidden children
(`SidebarRow.Disclosure`).

The row's fold mark (the text `›` when folded and `⌄` when open, in
the code font, faint) stands 6pt after the title, on the title line;
the title truncates before it. It shows the explicit state,
never what is visible. One hit target covers the fold mark and the
circles after it: a click toggles the state and does nothing else: it
selects no row, sends no select, starts no drag and takes no focus. It
has a pointing-hand cursor and no hover or selection styling. In
sidebar focus, Right opens and Left folds the selected row when it has
a fold mark, a display-only record row included; such a row is a
keyboard stop for this, and Return does nothing on it. Accessibility
exposes the fold mark as a disclosure triangle with the expanded value.

The children of a folded row that do not show as rows appear as circles
on the row's title line, 4pt after the fold mark and 8pt before
the clock, centred as the status indicator: 6pt status indicators on
10pt centres, one for each such direct child. The circles are in the order of their status:
error, then running, then idle; children of one status keep their
sidebar order. The order applies always, before the cut to `+N`, so
the line summarises the progress of the work and a running or failed
child never hides in `+N` behind idle ones. A circle summarises the
child record's whole subtree: the record and its descendant records,
reduced by the order error > running > idle
(`SidebarRow.Status.folded`). A circle has no done: a clean end
(done) is idle, the gray dot; a failed end is error. So
an idle child with a running grandchild shows a running circle. Only the circles summarise; a
row's own indicator is its own status. An idle row draws no indicator but keeps
its slot, so the title and the clock do not move when its status changes.
An idle child keeps its gray dot in the folded-child cluster.
After six, the cluster shows `+N` in the code font, faint, 4pt after the
last circle, its digits' middle on the circles' middle. A hidden child is never named, also when it is the only
one. When the title line is short, circles go into `+N` from the end,
down to one circle and `+N`, then `+N` alone (the count of every hidden
child), then nothing; the fold mark stays. Nothing clips or reaches the clock.

A wait and the marked record open a path without changing the fold
state: a folded row whose descendant waits for input (a blocked record),
or whose descendant is the record that the focused pane shows (the
marked row), shows that descendant's row and the rows on the path to
it, and its circles list only the children that do not show as rows.
The fold mark of such a row still shows folded. When the wait clears or
the mark moves, the path folds back unless its rows are open. A
failure or a completion opens nothing: its circle shows it. When the
selected row folds away, the selection goes to the nearest visible
ancestor.

### Navigation history

Each window has a history of the panes that the user went to, for Back
and Forward (`SidebarFeed/NavigationHistory.swift`), for each place
that it showed. A switch to another place keeps the old place's
history, and a switch back restores it, so Back and Forward never
cross places. It is client state: ko knows nothing of it. A welcome
of another server instance keeps the place's history and its pane
memory while the welcome's `id_space` equals the one they were
recorded under, because such a server kept its ids (docs/protocol.md,
section 2); another id space clears them. An
entry is the position of the pane that the window shows. An entry of
a closed session stays in the history, and Back and Forward step over
it, so it works again when the session is open.

Beside the history, each window remembers for each session of a place
the last pane that it showed there (`WindowOwner.History`), with the
same instance rule: the app records the pane of every model that it
applies, and a switch to a session (session menu, palette, sidebar,
the restore after a place switch or a reconnect) selects that pane
when it still lives in that session, else it selects the session.
The window and the session derive from the pane. The server's
own memory of a client's last window in a session
(docs/protocol.md, section 3) is not sufficient: it ends with the
client, so a place switch or a reconnect loses it, and its pane is the
window's focus, which only a focused client moves. A pane intent and
a new window ignore the memory; it ends with the window and does not
survive a relaunch.

The history records only a selection that the user asked for and that
landed. Every user navigation goes through `WindowOwner.perform`, which
puts a `VisitCause` in the selection's wait; the one place that records is
the completion of the matched select request in `handle(.selected)`. So a
selection that fails, or that a later gesture supersedes, records nothing,
and a selection that the app makes on its own (the first selection, a
resume, the repair after a pane goes, a selection from another client,
`ensureSession`) has the cause `automatic` and records nothing. A new
session or window from `create`, and a click on a pane that has no
placement yet, wait in the same transaction. A window switch queued behind a pending selection
gives the selection its own cause, so a superseded Back does not move
the cursor. Before the first user navigation, the history takes the
window's active pane as its start, so the first Back returns there.

A relayout selects the pane that it moved (`selectedPane(by:)` in
`App/Ko/LayoutEditor.swift`: a float, a dock, a dock at a window edge, the
dragged pane of a swap). It records an entry only when the owner's shown ko
window changes with it: a relayout inside the shown window, Float Pane and Dock
Pane there included, has the cause `automatic`; Dock Pane into a window that the
owner does not show records one. A float's dock drag into another Kido
window records one entry in the receiving owner, from its current pane to the
docked pane; the source owner selects the server's repaired focus of the
window that it shows, a repair that records nothing. One relayout never
records two entries.

A move to another ko window by the sidebar drag (including a float
to New Window) or by "Move Pane to Window…" is one step of Back.
The selection wait carries the source window's `focus` from the
layout that the edit returned (the server's repaired focus). When the
selection is confirmed, the owner records the source position and the
arrival together, in that order. If the source pane left that window
in the meantime, the owner uses the window's current tiled focus.
The layout can arrive before the
edit reply, so a change of keyboard focus must not see a history that
records only the departure. An entry follows its pane, so without it, when the
moved pane was the selected one, its entry would follow it to the
destination and Back would have no target. Back after the move thus
returns to the source window; when the moved pane was its last tiled
pane, the window is gone and nothing is pushed for it. The
spring-load and its cancel record nothing. An older entry of the
moved pane follows it too, so a second Back can lead to it again.

A float has no window, so its entry's window is not a fact of the
float: `PaneProjection` gives a float of the shown session the window
that the owner shows, and a float of another session that session's
first window. Each model update recomputes it with the other entries.
Back or Forward to a float selects the pane alone, so the server keeps
the client's window (docs/protocol.md, section 3): the float comes up
over the window that is shown now, or over the client's last window
of its session, never over the window that was shown when the entry
was recorded. A float that is docked meanwhile is a tiled pane, and
its entry follows it into its window like any moved pane.

Back and Forward are a selection with the cause `history`, which carries
its target entry: when it lands, the cursor moves to that entry only if it
is still the step's target, and nothing is pushed. A push equal to the
current entry does nothing, a push after Back drops the entries ahead,
and the history keeps its last 100 entries. On each model update the
history drops the entries of gone panes, follows moved panes and merges
adjacent repeats, but not across the cursor. When the current entry goes, the cursor becomes a gap
between its surviving neighbours, so Back and Forward go to the nearest
live entries.

Back and Forward are in the Shell menu after Previous Pane, with
Control-Command-[ and Control-Command-] (Command-[ and Command-] are
Previous and Next Pane); `ko_config` reserves both, so a keybind cannot
take them. The menu items and the palette commands are enabled from the
same state; the toolbar has no Back or Forward button. The mouse's back and forward buttons
(`buttonNumber` 3 and 4) act on the press anywhere in the window, but not
while the palette or a sheet is up: `OwnerWindow.sendEvent` takes both
their press and release before a terminal can receive them. On a float
they do nothing: the history is the main window's. The actions are `navigateHistoryBack:` and `navigateHistoryForward:`, not `goBack:` and `goForward:`, because a focused webview implements those two itself and takes a responder-chain action of that name. ko_tui has no history.

The Shell menu's Split Up item opens a pane above the focused pane and
selects it, as Split Down does below. It has no key equivalent, so the user
can assign one in System Settings, Keyboard Shortcuts, App Shortcuts by its
title "Split Up". It is not a palette command; Ghostty's split-up action runs
the same command.

### Closed sessions

After a server restart each saved session is closed until a client
picks it (docs/design-ko.md, "Saved sessions" in 4.5). The user's
words for the two states are "stopped" and "starting" (decided
2026-12-12); the code and the protocol keep `closed` and `open`. The model
carries it as its case, and the sidebar projection gives it its own
node (`SessionNodes` in `SidebarFeed/Snapshot.swift`), not a second
list. A pick is a `select` of the session (`ko_client_select` with
`KO_SELECT_SESSION`), and the server opens it: from the sidebar, the
session menu, the palette's session rows or the context menu's Start.
The window keeps the opening state (`SessionOpening` in
`SidebarFeed/SessionOpening.swift`) from the request to the
`selected` with its request id; a second pick of the same session
meanwhile does nothing. A `selected` that does not name the session
is a failed opening: the notice "Kido did not start NAME" shows the
`error` of that `selected` (`ko_selected`'s error JSON), and points
to the server's log when it has none. A lost
connection drops every opening state.

The look is `app/design/sessions/closed.html` (user, 2026-12-12). In
the sidebar a closed session is its session head only, in the
server's order: no rows, fold mark, status or +, and no hover fill. A
click or Return starts it, and Left and Right do nothing on it; while
it starts, its head says "starting" with the working dots and ignores
clicks. The session title's menu lists a location's stopped sessions
after its open ones. The palette's row of a stopped session is the
open session's row in the secondary colour, without a status dot,
with "stopped" as its detail; the filter does not match that word.

A closed session has two actions: Start, and Delete Session…, which always
confirms (the saved session goes for good, even with no running
pane) and sends `DELETE /sessions/{id}`. It has no Rename, no Close
and no New Window. Next and Previous Window step over the windows
of open sessions, so they never enter a closed one.

The app keeps, in its preferences (`lastSessions`), the session that
a window showed last for each server: Local by its state
directory, a remote host by its ssh destination, a tls host by its
name, each with the id space that it was recorded under. Its first
hello names that session with its id space (`ko_hello`), so after a
restart the server opens it before the welcome, and a server of
another id space ignores it; a
reconnect names the model's selection. A window that has
no such session, or whose session is gone, takes the first open
session, else `EnsureSession` names the first closed one.

## Command palette

Command-P (View → Command Palette…) opens the palette and closes it.
Shift-Command-P does the same. It is Ghostty's `toggle_command_palette`
default, and from a pane it arrives through Ghostty's action hook. The sidebar
has no text search; the fuzzy scorer belongs to the palette.

`AppDelegate` owns the one palette: a `PalettePanel`, a borderless, floating
`NSPanel` the size of its card, and the focus to restore (the anchor owner and
the first responder of its key window, the main window or a float window).
The dismissal makes that window key again when the responder is still
shown. `WindowOwner` has no palette state. The palette
acts on windows only through the owner's own methods (`perform`,
`confirmClose`, `createSession`, `newSession`, `reveal`) and, for a
session that the anchor does not show, through the session's connection.
The anchor is the
key Kido window's owner when the palette opens.

The card is always 600pt wide. Over a window, it is centred horizontally on
the content area below the toolbar, also when the window is narrower, and its
top is 20% of that area's height below the area's top. With no window, it is
centred on the main screen's visible frame, with its top 20% below the top of
that frame. The frame is then clamped into the screen's visible frame. The
panel is not a child window and does not follow a window drag: a press on the
window makes that window key, which closes the palette. The card takes the
anchor's terminal theme, or the app's theme with no window: the terminal
background mixed 7% toward the foreground, a 0.5pt edge of the foreground at
14%, and a 12pt radius. The card draws no layer shadow: the panel is exactly
the card's size, so a layer shadow would be clipped to its square corners.
The panel is clear and not opaque, and the window server draws its shadow
around the rounded card.

One close path serves every trigger: the two keys, Escape at the root, a
choice, the anchor window's resign-key or close, another window becoming key,
and the app's deactivation. It restores the saved focus: the saved responder
if it is still a view in that window, else the owner's selected pane. It does
not restore focus when another window became key, because the user moved
there. A choice restores the focus before its action runs. Thus, an action
that reads the first responder (Find…, Copy Mode, Prompt…, Split) sees the
pane, and a jump's own focus target, installed later, wins. The pane under an
open palette draws a hollow cursor ([Focus treatment](#focus-treatment)).

The root list is built from live state, in this order:

- One row for each session of every ready place, in the session menu's
  order: Local, then each connected host
  (`AppDelegate.sessionEntries`). A row has the symbol `rectangle.stack`,
  the session's name and the detail "Session · Local" or "Session ·
  HOST", with " · this window" for the anchor's own session and " · in
  another window" for a session that another window shows. Return on
  the own session only closes the palette; on a session of another
  window it brings that window forward, as the session menu does, because
  a session has one window; on any other session it shows it in the
  anchor, or opens a window with no anchor. Command-Return opens the
  session in a new window, as the menu's row button does. The row is
  checked again when it runs ("That session is gone"). A host that is not
  connected has no session rows.
- The panes of the anchor's place only: its tiled panes in sidebar order, and
  every float of the anchor. Thus, the palette never jumps to another place.
  A row of a pane whose session another window shows brings that window to
  the front (the most recently key one) and selects the pane there; the
  anchor does not change, because a session has one window. With no anchor, there are
  no pane rows. The tiled panes are those of the snapshot's nodes
  ([Sidebar rows of floats](#sidebar-rows-of-floats)), child panes too;
  an OSC 7501 program record row is not in the list. The
  entries come from the snapshot, not from the sidebar's rows, and resolve
  their pane's current position when they run. A float's detail is its
  session only, in the form of a session row's place.
  A pane row has
  its status mark and jumps through one `ko_client_select`, as a sidebar row does. The
  anchor's window comes to the front first. The detail is the session name,
  after the host for a remote owner. An anchor that is offline or
  reconnecting adds no rows.
- `Host` (`desktopcomputer`, detail "this Mac"), only when the focused
  pane's row has a runtime, then one row for each runtime of the
  anchor's `Welcome` ([Runtime marks](#runtime-marks)): the title
  "Runtime: NAME", a 6pt swatch in the icon slot and the detail
  `kind · state` at the right, in the shortcut column; a failed
  runtime's detail is `kind · failed · <message>` in red, the message
  cut at 300pt. With an empty query, `Host` is selected.
- Each recent host that is not connected, newest first, with the
  `globe` symbol and the detail "Connect". This holds also when windows are
  open.
- A fixed list of commands, each read from its menu item (found by action and
  represented object, never by title) for its title, menu path and current
  key equivalent: New Session ("New Session…" with an anchor), Rename Session…, Close Session, New Window,
  New Agent, Close Window, Back, Forward, Split Right, Split Down, Close Pane, Zoom Pane, Float Pane or Dock Pane, Connect to
  Local Host, Connect to Remote Host…, Hide/Show Sidebar, Focus Sidebar,
  Enter Full Screen, Find…, Copy Mode, Prompt…, Reset Clipboard and Upload
  Permissions and Theme…. Two commands have no menu item: Switch to
  Session… enters the Sessions mode, and Stop Local Server or Stop Server
  on HOST, after Close Session, stops the server of the anchor's place, or
  the local server with no anchor, when `Connection.canStop` allows it
  ([Stopping a server](#stopping-a-server)). A command that `CommandScope` makes unavailable
  for the saved responder is not in the list, so the palette over a float
  has no window, session, sidebar, split or zoom commands
  ([Float windows](#float-windows)). The window
  commands need an anchor. The pane commands need a live focused pane: a
  connected anchor whose saved responder is a visible pane of that window, or
  a view inside one, such as its Find bar. Prompt… also needs an agent in the
  pane's session, as its menu item does.
  The other navigation items, Select Pane, the numbered lists, Find Next/Previous, Hide,
  Quit and the palette item are never in the list.

While the palette is open, each owner snapshot or model change and each window
close rebuilds the entries from the saved owner and responder. The panel stays
key. The query is applied again, and the selection is kept by entry identity,
else row 0. A row is checked again when it runs. A pane row needs its own
owner, still navigable, with the same `server_instance`, whose rows still
contain the target; else the palette shows "That pane is gone" and sends
nothing. A pane command needs a live focused pane again. Then a command
updates its menu and runs only if its item is enabled, through
`NSApp.sendAction`. Else the
palette shows "Not available now" and stays open.

Each row shows a detail (the host, session name or menu path) in secondary
colour, then ` › ` and the title; agents are semibold. Spaces, `>` and `›`
split the query into words. Each word must match the title or the detail, in
any order, so `main term` finds the Terminal pane of session main. A word uses
`fuzzyMatch` in SidebarFeed: the characters match in order, a run of adjacent
matches scores more, and a gap scores less. A word scores one less on the
detail than on the title, so a title match wins a tie. The row score is the
sum of its words, and equal scores keep the list order. Each run of matched
characters gets a fill of the terminal foreground at 14% with a 3pt radius;
the text keeps its colour and weight. With no match, the list shows "No
matches".

Each relayout has a palette command, because the palette is the
keyboard's route and a drag is never the only route; the Shell menu
holds only those with a default key. "Move Pane to Window…" has no
menu item: the root lists it after Float Pane or Dock Pane, for a
live focused tiled pane only. It is absent while a float has the
focus (Dock Pane is its route), while the window is zoomed, and for
the only tiled pane of the session's only window
(`OpenSession.moveTargets` in `app/App/Ko/LayoutEditor.swift`).

The palette has nine modes besides the root (`PaletteMode` in
`app/App/Palette.swift`). A mode shows a chip left of the
field (22pt, the mode's symbol and name) and a foot that names its keys.
Entering a mode clears the query and the error. An error is a red line between
the field and the list; an edit clears it.

- **Runtime** (`PaletteMode.runtime`, nil for `Host`; the chip is the swatch and the
  name, or "Host" without a swatch; the field reads "Open as…"). A
  runtime or `Host` row of the root enters it. Its rows are New Window
  and New Agent (in the anchor's current session) and, with a live focused pane,
  Split Right and Split Down; the detail follows the title. Return
  sends one layout edit whose new pane names the runtime, or none for
  `Host`; a runtime that is down starts with that pane. The foot names
  the kind and state and where the new pane runs. For a failed runtime
  a red line above the foot repeats the message and says "The new pane
  starts it again."; an edit of the query does not clear it. Each
  model change resolves the runtime again by its name and source, so the chip, the
  foot and the red line follow its state while the step is open, and
  the query and the selection stay. There is
  no New Session row: a session holds host and runtime windows
  together. While the runtime is starting or up, a last row "Shut
  Down Runtime" shuts it down
  ([Shutting down a runtime](#shutting-down-a-runtime)).
- **Move Pane** (`arrow.right.square`, `PaletteMode.move`; design:
  `app/design/pane-drag/move-palette.html`). Step 1, chip "Move
  Pane", field "Window": the session's other windows in the
  sidebar's order, each with its number in the icon column, its
  first pane's name as the title and its other panes' names as the
  detail; typing matches the names and the number. A zoomed window
  is faint with the detail "zoomed", and Return on it does nothing.
  The last row, "New Window · the pane alone" in the link colour,
  sends `break_pane`; it is absent when the pane is its window's only
  tiled pane. Step 2, chip "Move Pane › N", field "Place": Right of,
  Below, Left of and Above NAME, where NAME is the destination's
  `focus` (its last active tiled pane, the place of Dock Pane), then
  the right and bottom edges of the window, each with a 22×14pt
  picture of the side. The first row is the default, so Return,
  Return docks beside that pane. Escape, or Backspace in the empty
  field, goes back one step. The rows build one `PaneMove`, whose
  edit is `dock`, `dock_window` or `break_pane`, through the arrival
  of the drag ([Panes](#panes), "The arrival of a move to another
  window"): the palette closes, the destination is shown and the
  moved pane has the focus; a refused edit shows the pane-area card.
  No centre swap and no left or top window edge: the drag has them,
  and the list stays short.
- **Sessions** (`rectangle.stack`, chip "Session", "Session name"). Switch
  to Session… enters it. It lists only the root's session rows, built by
  the same function, with the same filter, Return and Command-Return.
- **Connect** (`globe`, "user@hostname or SSH alias"). The root row Connect
  to Remote Host…, File → Connect to Remote Host… and Shift-Command-K enter it.
  With text, the first row is "Connect to <text>", selected. The recent hosts
  that match follow, with their relative time and their kind ("ssh" or
  "https · " and the DNS host) after the name; a word matches the name
  or the DNS host. With no text, the last row is
  Clear Recent Hosts, which clears the list without confirmation, and the
  row before it is the hint "Paste a pairing code: Pair Server…", which
  enters Pair mode. A recent row's context menu has Remove from Recents for
  an SSH host and Forget NAME… for a TLS host, which asks with an alert
  first. Typed text is always an SSH destination. With no
  text and no recent hosts, the list shows only the hint. Return on the
  typed row validates the text as a `Host`. An invalid host keeps the text and
  shows the validation message as the error, and the typed row is absent until
  the text changes. A valid host or a host row connects through the same
  remote routing as URLs and opens a new window.
- **Pair** (`key`, `PaletteMode.pair`, with HOST for Pair Again). File →
  Pair Server…, its root row after Connect to Remote Host…, the Connect
  hint and the identity sheet's Pair Again enter it. The field takes the
  pairing code; a second row below it holds the device name, the Mac's
  name by default, and Tab moves between them. The mode replaces the list
  with its own view, `PalettePair`, which shows the state of the
  `PairingSession` ([TLS servers](#remote-hosts)) as one status line:
  the parsed HOST, the error, the progress with a spinner, Retry, or the
  uncertain send. While a request or the activation runs, the fields are
  inert. Escape returns to the root and does not cancel the request. A
  success opens the window also after Escape, because the window is the
  purpose of the pairing; the palette closes as for any window that
  becomes key.
  There is no `kido-app://` link for a pairing: a token in a URL stays in
  logs and history.
- **Rename session** (`pencil`). Session → Rename Session…, its root row
  and the title menu's Rename Session… enter it; the title menu targets
  its own window. It targets the anchor's current session, with the current name in
  the field, selected. Return commits through `SessionName`: an empty or unchanged name closes the palette with
  no change; a name with `:` or `.` or a duplicate name shows the rule's message
  and selects the text again; a refused edit shows the core's message. It
  sends a `rename_session` edit through the session's connection
  (`Connection.editSession`).
- **New session** (`plus`, "Session name", foot "↩ create"). The anchored root
  row "New Session…" enters it. With no anchor, the row is "New Session" and
  runs the menu action. When the anchor has no snapshot yet, the row is "New
  Session…" and shows "Not available now". File → New Session and Command-N do
  not enter the mode: they create a session with the first unused name of
  "session", "session 2", …. The mode has the same field, Return and error
  behaviour as Rename session, with an empty field. `SessionName` checks the
  name with the same rules, except that an empty name shows "Enter a session
  name." When the anchor window closed, is not navigable or its
  `server_instance` changed, the mode shows "That window is gone".
  `WindowOwner.createSession` sends one `add_session` edit with the name and
  one pane in the cwd of the anchor's focus pane, else with no `cwd`,
  and selects the new session from the resulting layout. A refused edit
  creates nothing; it shows the core's message and the mode stays open.
  Success closes the palette.
- **Prompt** (`bubble.left`). It sends a prompt to an agent through the core:
  `ko_client_prompt_resolve` and `ko_client_prompt`, with the source pane as
  the caller. It replaces the list with its own view, `PalettePrompt`,
  described below.
### Prompt mode

Prompt mode shows one prompt at a time. Its source is a `PromptSource`: the
owner, the server instance, the session, window and pane it was opened from,
the window name at open, the selection of this open as the quote, and an
optional preselected target: a pane and a record of it, as
`POST /prompt` takes it (protocol.md, section 11). The entry points are:

- ⌘O, "Prompt with Selection…" in a pane's context menu, and `p` in copy mode
  ([Panes](#panes)); in a koa pane, ⌘O only from a job view, with the
  job's record as the preselect. The source is the focused pane, and the quote is its
  selection, if any. With the palette closed, `WindowOwner` forwards the pane
  to `AppDelegate.openPrompt`, which opens the palette over the pane's window
  with the pane as the focus to restore.
- ⌘O in the root list. On a highlighted agent pane row,
  the source is that agent's own pane, preselected with its root record, with no quote, from the
  anchor, if the row's check still passes. On any
  other row, ⌘O acts as the Prompt… row. Only the highlighted agent row shows "⌘O prompt" in its
  shortcut column. In another mode, ⌘O does nothing.
- The root row Prompt…: the focused pane, with its current selection.

The pane entries first check for an agent in the source pane's session, from
the snapshot that the sidebar draws. Without one, a
key entry beeps and opens nothing, the context-menu item and the Edit item are
disabled, and the root list has no Prompt… row. Root ⌘O on an agent row needs
no other check, because the row is the agent. Thus, no entry opens Prompt mode
when its snapshot has no agent. Only a resolve with no candidate shows the no-agent state below.

The card's head row has the mode chip and the target picker, "Prompt
**@name** in this window ⌄" or "in window <name>", with the place in
secondary colour. For a subagent target it is "Prompt **@reviewer** in
@ko, this window ⌄" or "in @ko, window <name>": the record's title at
weight 600, then the pane's agent and the place in the place colour.
The user never sees a record id. Under it are the field, a status line and the foot. The
head is 47pt and the foot 40pt. The field is a plain TextKit 1 `NSTextView`
with 13pt text on 18pt lines, 9pt above and 12pt below, as the mockup render
measures. It has no placeholder. It grows with its text up to 6 lines, then it
scrolls and shows its scroller. The card keeps its top edge as it grows.

The field's text is markdown, and it is exactly the text that is sent. The
package `app/Packages/PromptMarkdown` parses it with apple/swift-markdown after
each edit and sets only display attributes; styling never changes the text.
Only the app links the package. `VisualTests` imports it with `link: false`
in `project.yml` and gets its symbols from the host app. When both targets
link it in one build, Xcode builds swift-cmark as a framework and warns that it has no
umbrella header.
The package also owns the quote-append rule below, as a text function. Quote
styling follows the parsed `BlockQuote` nodes, not lines that start with `>`:
the quote text is in the secondary label colour, its visible `>` marker and
the space after it in the tertiary label colour, and a 2pt bar in the
secondary label colour at 45% is drawn 8pt left of the text edge over each
quote line, so consecutive lines make one bar and a blank line breaks it.
Inline code is SF Mono 12pt over a fill of the label colour at 8% with a 3pt
radius. Strong text and headings are semibold at 13pt, and emphasis adds the
italic trait to the font it is in.
Every marker stays visible, and every line stays 18pt. Thus the field needs no
caret, selection or Backspace rules of its own: hidden markers would need one
for each editing gesture.

A selection is appended to the text as a quote: if the text is not empty and
does not end with a blank line, a blank line first; then an empty line for the
caret; then each selection line prefixed with `> `, or a bare `>` for an
empty line. The caret goes on the
empty line, scrolled into view. The blank line keeps the caret line out of an
earlier quote, because CommonMark makes a text line directly after a quote
line a lazy continuation of that quote. A quote may directly follow the caret
line, because a blockquote can interrupt a paragraph. An equal quote is
appended again.

The foot names the keys, "↩ send
· ⇧↩ new line · ⇥ agent · esc close, keeps draft", adds "· draft restored"
when a draft came back, and has Send at the right: 26pt, 8pt radius,
`controlAccentColor`, or the label colour at 14% when disabled.

An entry first resolves the candidates for the source pane with
`ko_client_prompt_resolve`, off main. Nothing
changes on screen until the reply: a closed palette stays closed, and the root
list stays as it is. Then the palette opens or enters Prompt mode with the
target, its draft and the appended quote at the final height. Thus, no field
accepts text before its target is known: a reply that arrives after the user
started to type would replace that text. A second entry while a resolve is
pending starts no other request. If no reply arrives in 5 s (`PalettePrompt.resolveTimeout`), the prompt
opens failed with "kido did not reply" and Retry. A palette close, a mode change, an owner close, a changed server
instance or a source pane that is gone cancels the pending open. A reply after
the cancel or the time limit does nothing. The chosen agent is the
preselected target if it is a candidate; else, among the candidates of the
preselected pane, the one whose record is the longest `/`-prefix of the
preselected record (the root is a prefix of every id), so a preselected job
record chooses its owner agent; else the source pane itself if it is
a candidate (⌘O in an agent's own pane), else the first candidate in the
source pane's window, else the first candidate. A reply with no candidate (the
agent ended after the check) disables the picker, the field and Send, and the
picker reads "No agent in this window or session". A failed resolve shows its
message and Retry, which resolves again, with the same time limit, in the open
prompt.

The picker is an `NSControl` that pops up a native `NSMenu`: "This window"
with its agents, then "Session <name>" with the others and their window
names, the chosen one checked. A candidate that floats in the session has
no window: its detail is "floating", and it is in the session's section. A subagent candidate is a row directly under
its pane's row, in the same section, titled with its record's title and
indented 16pt for each `/` level of its record under `agents`, at most the
sidebar's depth; the indentation names its pane, so the row has no pane
prefix. A section with no agent shows a disabled "No
agents". A click or Space or Return on the focused picker opens the menu. Left
and Right with the menu closed choose the previous or next candidate, flat in
resolve order: a pane, then its subagents, then the next pane. A
choice in the `invalid` state returns to ready.

Keys in the field go through the text view's `doCommandBy`: Return sends,
Shift-Return inserts a newline, Tab focuses the picker, Shift-Tab focuses
Send, and Escape closes the palette. Up and Down move the caret only. From the
picker, Shift-Tab returns to the field, Tab goes to Send (or the field when
Send is disabled) and Escape closes the palette. Tab from Send returns to the
field. An open menu handles its own keys, and Escape there closes only the
menu.

A send names the chosen target, and the source pane as its pane, or the
target itself when the source pane is gone. The text is the field's raw
markdown. Send is enabled for any text that is not blank, a quote alone
included. States:

- Sending: a spinner and "Sending to @name…", with the record's title for a
  subagent. The field, the picker and Send are disabled.
- Delivered: the draft is removed, and the palette closes and restores the
  focus. Then, if the source pane still exists, its selection clears and copy
  mode exits.
- `refused` (`KO_ERR_REFUSED`): a red triangle, the core's message, and Retry, which sends again. An
  edit returns to ready.
- `unknown` (`KO_ERR_UNKNOWN`: the server reported an `io` failure, which
  can be a partial delivery, or the request was written and no answer
  came): the core's message with
  " It may have arrived; not resent." and Copy Prompt, which puts the composed
  text on the pasteboard. The field is read-only and muted: all its text,
markers included, is in the secondary label colour. Send is hidden, and
  the palette never sends again by itself. The draft stays.
- `invalid` (every other error, also no connection): the message in red.
  The picker stays enabled. An edit or another target returns to ready.

A late reply after the mode changed or the palette closed does nothing.
While Prompt mode is open, each owner snapshot checks the source. A changed
`server_instance` or a closed owner closes the palette as `.moved`. A source
pane that is in no sidebar row of its session sets "pane closed". When the
chosen agent is in the source window, the picker reads "in window <name> (pane
closed)" with the window name captured at open. In the ready state, the status
reads "Source pane closed; agents resolved earlier stay available."; the other
states keep their own status. The candidates stay, and the palette does not resolve again. A
send to a target that is gone fails as `invalid`.

**Drafts.** Each `Connection` holds one draft per target agent
(`promptDrafts`), in memory only. The key is the server instance and the
target, pane and record, so a subagent's draft is apart from its pane's.
The value is the text. Thus, ⌘O from a pane, ⌘O in the agent's
own pane and root ⌘O on its row open the same draft. When the target becomes
known, from the resolve reply or a picker change, the field shows that
agent's draft with the caret at the end, and the foot adds "draft restored".
After the resolve reply only, this open's selection is appended to that text. Every close in Prompt mode, and the `unknown` state, stores
the field under the current target if its trimmed text is not empty, else
removes the key. A delivery removes it. A picker change from A to B stores the
field under A. If B has a draft, the field shows it. Else the field keeps its
text, A's key is removed, and the content belongs to B. Each model of
the connection's directory client drops the drafts whose instance differs
or whose pane is not in the model, and the connection's end drops its
drafts. A draft whose
record is gone stays until its pane goes: a subagent's record can clear and
return across a `/reload`. A pane
that stops being an agent for a while keeps its draft: pi clears its root
while it runs an external editor or is suspended.

While the palette is open, in every mode, no key reaches a pane. One
`OwnerWindow` check, the palette is closed or this window is key, guards each
place where a key enters a pane: the window's key delivery,
`PaneView.performKeyEquivalent`, a pane's menu validation, and the local
Command key-up monitor. Thus a main-menu item with a pane target, a Ghostty
binding or text input cannot act on a pane behind the palette.

The Edit menu has the standard nil-target text items (Undo, Redo, Cut, Copy,
Paste, Select All and the others that AppKit expects), so every text field in
the app, the prompt field included, gets the standard editing keys through the
responder chain. The prompt field supplies its own undo manager. A pane
answers Select All, Copy and Paste itself with Ghostty's `select_all`,
`copy_to_clipboard` and `paste_from_clipboard`. A pane offers a key whose
Ghostty binding is consumed, and neither `all` nor `performable`, to the main
menu first. Thus ⌘A, ⌘C and ⌘V with Ghostty's default bindings keep their
result, and the items also work from the menu. The items run these fixed
actions, not a binding that the user moved to another action
([known issue](known-issues-app.md#edit-items-can-take-a-custom-ghostty-binding)). A pane's validation
enables only these and the pane's own items.

Keys reach the panel first; no pane is in its responder chain. The panel's
`performKeyEquivalent` takes Command-P and Shift-Command-P (close),
Shift-Command-K (Connect) and Command-O (Prompt, in the root only) before the
field editor. With the palette closed, these keys keep their pane behaviour. Other Command keys go to the
main menu. The field's `control(_:textView:doCommandBy:)` handles the rest:
Up, Down, Control-P and Control-N move the selection with wraparound; Return
runs it; Escape returns from Connect, Rename or Runtime to the root and closes at
the root;
Backspace on an empty field in a mode returns to the root. Command-P has no
Ghostty default. From a pane, `PaneView.performKeyEquivalent` offers an
unbound Command key to the main menu, which is how Command-P reaches the
palette.

The field's accessibility label names the mode: "Command palette", "Connect
to remote host", "Rename session", "New session" or "Theme". In Prompt mode, the field is "Prompt",
the picker is a pop-up button "Send to @name", and the buttons are "Send
prompt", "Retry" and "Copy Prompt". Each row's label joins its title, detail
and shortcut, and adds the status as the tabs do (" — error", " — waiting",
" — running", " — done"). An error is announced at high priority. The panel's
subrole is a floating window.

New Session (Command-N) with no key window is described in
[Sidebar](#sidebar).

### Theme mode

Theme mode picks the terminal theme and shows it live. Its visuals are
`app/design/palette/` (NOTES.md "Theme mode"). The preview and the writer
are in [Panes](#panes). `PaletteTheme` reads the list once when the mode
opens:

- The bundled themes, in the fixed order of `ThemePaths.bundled`.
- Then the regular files of `~/.config/ko/themes` (the `themes` directory
  beside the config file), sorted with `localizedStandardCompare`. A name
  that is not a `ThemeName` of `ko_config` and the names of bundled
  themes are not listed; a symlink to a regular file is.

Every row is written by its name. Each row runs the `ThemeFile` check on its
file (Panes), which also gives the swatch: the background with "Aa" in
the foreground, and palette colours 4, 2, 1 and 3. The "light" or "dark"
tag is the background's luminance. The row shows the file name. "✓ Light"
and "✓ Dark" mark the rows that the loaded pair names. A file that is
missing or fails the check is a dimmed row with an empty swatch, no tag
and "theme file not found" or "invalid: <problem>" in red. It can be
selected and hovered; then the preview shows the theme that the config
sets now, not the broken file. Return and click on it do nothing. A
preview or a save checks the file again, so a file that disappears after
the list was read is dimmed then, and the save writes nothing. The marks
and the list are read once, when the mode opens; an external edit of the
config does not change them.

The mode's red status shows the config's error, if it has one. For a
theme of the pair that fails its check, it says "<name>: <problem>. The
current config names it for <Light|Dark>; Kido's default theme is shown
instead."

The selection starts on the theme of the current appearance, with no
preview. Each later selection change previews: Up/Down, a new query (its
row 0), and the pointer over the list. Hover does not move the selection;
leaving the list previews the selection again, and a scroll previews the row
now under the pointer. With no match, the last preview stays. The status
says "Previewing <name>. ↩ chooses where to use it, esc restores the current
theme." The preview is app-wide: every window and pane follow, whatever
copy mode, zoom or full screen they are in.

Return or a click on a row opens the save step. The head shows the theme as a
chip with its swatch, the field reads "Use for…" and takes no text, and three
radio rows follow: the current appearance (selected), the other one, Both,
and "This session only · not saved to config.yaml". Up/Down move the
radio. Return or a click writes, applies and closes. The session row writes
nothing and reads nothing: the theme becomes the session theme for both
appearances until quit or the next successful save, and its foot says
"applies until quit; <config path> is not changed".
Escape or ⌫ goes back to the list with the query, the selection and the
preview kept. The foot reads "writes theme: light: L, dark: D to <config path>",
with the merged pair that the save writes. Both writes the
one theme to both sides.

If the write fails, the list stays open with the red status "Could not write
<path>: <reason>. <name> is applied for this session only." and "Reveal in
Finder", which selects the config file or, if it is absent, its directory. The
theme becomes the session theme: a later preview is restored to it, not to
the file.

In the list, Escape, or ⌫ on an empty field, goes back to the root and
restores the theme. Tab and Shift-Tab do nothing in either step, and typing
does nothing in the save step. Command keys reach the menu as in the root.
Every other close path restores it too: Command-P, a click outside, another
window becoming key and the app's deactivation. The panel's `close` ends the
preview, so one place serves them all.

## Notices

A failure that has no UI of its own shows as a card over the bottom
right of the terminal area (`app/App/Notices.swift`); the design and its
mockup are in `app/design/notices/`. The sidebar never shows an error,
and no failure opens a sheet. Three other places stay: a control that
failed shows its own error inline (the palette, the sidebar's rename, a
runtime row); the connection state is the pane-area `Banner` alone; and a
system notification is for what happens while the user is away
([Notifications](#notifications)), never for a failure in the app, which
Kido suppresses while frontmost and the user can deny.

**The column.** Each `WindowOwner` owns one `Notices` view in its own
`NoticesWindow`, a borderless, transparent child window of the main
window that can become neither key nor main. It is ordered above the
main window, so a card draws above the panes and the banner's veil; the
float windows are independent windows and can cover it. The window covers only the cards and their
shadow, and follows the column's frame; a click anywhere else reaches
the window below. It hides with its main window at miniaturize. A
snapshot without floats draws the cards inline in the column
(`Notices.visualInline`), so those images keep their pixels. The
column belongs to the area, not to a pane:
it crosses dividers, takes no part in the layout and stays at the same
anchor in every sidebar mode and in full screen. Bottom-right was chosen
because the other corners hold the hover toolbar, find, the COPY pill and
a shell's prompt. The cards stack upward from the anchor, newest nearest
the edge, so nothing below moves when a card above leaves.

**Never the keyboard.** No view of the column accepts the first
responder, and the config card's buttons refuse it. A click on a card is
consumed by it and changes neither the first responder nor the focused
pane. A click on a card reaches its window before the floating sidebar's
outside-click catcher, so it does not dismiss the sidebar first. A new card
posts an accessibility announcement with its title and detail; the card is
a group with the two texts and its buttons. The card draws its text
itself, as the sidebar's rows do: an `NSTextField` in it renders the
secondary colour as full ink.

**Program cards.** A page pane's program that fails (the `failed`
event; protocol.md, section 6) gets a card in the window that shows
its session: the pane's title with the exit, and the last line of
the output. The core takes the title and the command line from the
row, which it still holds when the event arrives
(`ko_client/src/model.rs`). The card stays until the user closes it
and does not count among the transient cards. Show Output opens the
whole text in a sheet, with the command line and the mark of a cut
output (`app/App/ProgramOutput.swift`); a failure with no output has
no button. The app also writes the failure to `app.log`.

**Transient cards.** Every other failure gets a transient card of its
window: the edit that `LayoutEditor` reports through `onFailure` (only an
edit without a completion; an edit with an owner reports to that owner
alone), a failed navigation, a refused reorder, File → New Session, the
upload path, a failed runtime or close command, an unsupported link and the
first notification failure of a launch. A card goes 5 s after it shows, 8 s
when its detail wraps to three lines or more at the card's width. The
pointer over a card pauses its clock; a click dismisses it. At most three
show; a fourth pushes the oldest out. The same title and detail arriving
while its card shows resets that card's clock in place: a drag refused
twice does not stack. A replace rule (one card, the newer replaces the
older) was rejected, because a second failure then hides the first within
a second. With no connection the banner already says so, so a layout action
without a connection shows no card. Every card writes one `note` line,
`HOST: TITLE: DETAIL`, with the whole detail; the card cuts it at five
lines and has no tooltip, so the log is the one place for the full text.
The clipboard protocol's reads are not failures: a declined or timed-out
consent is a refusal and shows nothing.

**The config card.** A failed load of the app's configuration or a theme
file shows a persistent card in every window, with × and "Open config",
which opens the file with its default app: the file needs an edit, not a
Finder selection. It holds the anchor (transient cards stack above it),
and it stays over the banner's veil, because a user who fixes the file
while the server restarts needs its line number. `GhosttyRuntime` owns
the error and its dismissal: × in one window dismisses it in all, the same
error stays dismissed, a different error shows again, and a load that
succeeds clears both. A window opened while the error stands shows it.

## Notifications

Kido.app posts a native notification when a pane starts waiting on the
user or fails out of sight, and withdraws it when the reason is gone. The
server reports status and outcomes and the core keeps the seen marks; the
app decides what deserves a banner. `SidebarFeed/Notifications.swift` is the
pure step; `App/Notifications.swift` holds the two posters and the
app-wide `Notifier`; `main.swift` installs the delegate and routes clicks.

**Eligibility.** A pane wants a notification when its lifecycle is Live
and its core `mark` is waiting or failed. The reason
is the mark: a changed waiting kind does not repost, and a second failure
while the mark is still failed posts nothing. Done,
successes, running, Ended rows and a command exit of 130 never notify.

**One notifier, entries per connection.** Each connection has its own
entries, keyed by connection and pane, fed by its directory client's
model, so a connected host with no window notifies, and two windows of
one host post a notification once. The windows give only attendance:
`shown` is the union of the panes that the host's attended windows
display (app active, key, not miniaturized, visible). A window that
closes or switches to another place leaves that union and re-steps its
old host. Each window keeps its own seen marks for each place. The
directory client never observes, and an acknowledged reason does not
post again when its window goes away.
Per entry the states are absent, posted(reason) and acknowledged(reason).
On every error-free model of the directory client, for each wanting pane:

- a baseline snapshot, a pane whose window is shown, or a reason
  that starts or changes while Kido.app is active, acknowledges it,
  withdrawing any earlier post: it is on screen, or the user is present
  and what starts meanwhile counts as noticed;
- otherwise a new or changed reason posts, replacing an earlier post;
- an unchanged reason does nothing, posted or acknowledged.

A pane that stops wanting (seen, new work, success, not waiting,
or gone from the snapshot) is withdrawn and forgotten. Error snapshots
produce nothing and keep the baseline pending. Disconnect withdraws the
connection's entries, and quit withdraws everything, so Notification Center never
offers a jump that cannot be honoured. Attendance changes (key, active,
miniaturize, occlusion) re-step the host.

**Baseline.** The first model of a connection's directory client in which
every live pane has a status, and the first after a changed `server_instance`, records
what wants a notification as acknowledged and posts nothing. The server
sets a pane's status on its first tick, so an earlier model would set the
baseline too early. A model in which a live pane has no status yet changes no
entry, but attendance still acknowledges and withdraws a posted one.

**Content.** Title is the sidebar row's title. Subtitle is the session
name; for a remote window `host · session`, with the host's label; for a `ko ssh` remote agent in a Local
window, `session · destination`. Body: `Waiting` or
`Waiting: <caption>`, else `Exit <code>: <command>` for a command, else
`Failed` or `Failed: <caption>`. Nothing is truncated by the app.
Identifier is connection and pane, so a repost replaces; thread identifier is
the host key; category `waiting` or `failed` supplies the hidden-preview
placeholders "Waiting for input" and "Failed"; sound is the default; the
click target (host, server instance, session, window, pane) travels as
JSON in `userInfo`. Linked panes take the client's session.

**Frontmost and badge.** `willPresent` returns no options: nothing is
shown while Kido.app is frontmost. The Dock badge, through
`setBadgeCount`, is the number of posted entries across all connections, set
after every step and cleared on quit.

**Click.** The delegate decodes the target and calls `route`, which
picks a live owner of that host: one whose snapshot has the same server
instance and contains the pane, preferring a client already in the
target session, then the key window; else any window of the host, key
first. It activates the app, deminiaturizes and orders the window front
(not in background builds), and performs the jump, a `ko_client_select`
that moves that window's client; the pane's window shows
and its path in the sidebar opens, the pane becomes active in an
attended window, is seen, and the notification withdraws on its own. With no
window for the host, the click opens it through `WindowRoutes.connect`
(Local as a new-window cause) and keeps a pending jump for 30s, consumed
by the first error-free snapshot of that host whose instance matches and
contains the pane, dropped on a mismatch or at the deadline. The delegate
is installed in `applicationWillFinishLaunching`, because a click that
launches the app reaches only a handler already in place.

**Authorization and builds.** Alert, sound and badge permission is
requested once, when the first directory client connects, if still
undetermined. The
first denial or posting failure of a launch writes one log line and shows
one transient card, "Kido could not post a notification", in the key
window (or the next window that becomes key); later failures are silent.
There is no in-app toggle. `App/Notifications.swift` is the only file
that imports UserNotifications. Background, visual and stress builds use
`RecordedNotifications`, which records posts, withdrawals, badge counts
and authorization calls and never touches Notification Center.
`NotificationsTests` in SidebarFeed cover the step: attendance,
baselines, suppression and acknowledgement, reposts, every withdrawal,
exclusions, precedence and content; the hosted `NotificationTests` drive
two owners and `route` on a private ko server against the recording
poster.

## Voice chat

The user talks with GPT-Live, and a spoken request goes to the app or
the agent of the pane in focus.

GPT-Live fixes three things of the design. Its delegation event has an
id and no text or argument, so the model cannot name a target and the
focus is the only router. Its context is append-only, and it needs 1 to 3
s to take in an append, so a context is short. It costs $0.05 for each
minute, silence included.

**The parts.** `app/Packages/VoiceLive` owns the talk: the model
sessions, the audio, the captions and the requests. It imports nothing
of Kido, AppKit or UIKit, so the iOS client can use it unchanged. Its
two edges are protocols, `VoiceModel` (`GPTLive`) and `VoiceAudio`
(`DeviceAudio`), and the tests use fakes of both. `VoiceTarget` in
`SidebarFeed` says what takes a request, from the pane's row and the
answer of its page. `VoiceApp` (`app/App/VoiceApp.swift`) talks with
that page's server.
`VoiceController` (`app/App/Voice.swift`) connects them to the windows,
and `VoiceCard` shows the state. A `KIDO_VISUAL` build has no
`DeviceAudio`, `GPTLive` or Keychain in the controller, so a test that
injects no fake cannot open a microphone or a connection.

**One life.** The user's wish (running, paused, stopped) is one enum,
and one loop converges to it: it opens a model session, reads it to its
end and decides. An expiry, a loss and a first connect without a
network are thus one path: a new session at once, then after a backoff
that doubles to 30 s. The backoff starts again after a session that was
live for 60 s. A refusal ends the chat: a refused key, a
safety stop, or the third HTTP 429 in a row, which can also mean that
the account has no quota. No idle close and no time limit exist (user
decision). System sleep, a screen lock and a switch of the macOS user
pause the chat: they close the connection and the microphone.

- A new session starts with the present context, the last captions and
  the texts of the running requests, so that the model does not ask for
  them again.
- A request outlives its session. A delegation id does not, so a later
  update goes in for the talk as a whole and names its source. An update
  without a live session waits. A spoken result is given again in the
  next session unless a stretch of speech that began after it has ended:
  a result heard twice is better than a lost one. After a device
  change it is given again in the same session.
- The server ends a session that gets no audio after 30 s, with the same
  reason as the expiry (measured). So the library sends silence for each
  gap in the input, and 10 s without a chunk from the microphone end the
  chat. A muted microphone sends silence, at the full price.

**The devices.** The voice-processing unit starts only when its
microphone side and its speaker side have one sample rate
(`AVAudioIONode.h`), and the engine's own connection of the mixer can
have another one: the first trial failed so at 48000 Hz. So
`DeviceAudio` makes that connection itself, at the microphone's rate. A
headset can change its rate when the microphone opens: the first start
gets three tries, and restarts that fail or do not last end the chat
after 6 s, before the 10 s without input would end it with no reason.
The log has the rates of each start and the code of each failure, never
a device's name.

The server sends silence at real-time pace, so audio that is once ahead
in the playback queue stays ahead, and each later answer starts late
(up to 0.5 s in the second trial). So a chunk of silence is not queued
while the queue is long, from 0.6 s after the voice's last sound. Its
silence is digital zero (measured), and the start of a word never is, so
no sound is lost. The queue keeps the 60 ms that cover the network's
jitter.

**The focus** is the selected pane of the key window, a float included.
While another application is active the chat goes on and the last focus
stays, because voice is of most use when the hands are elsewhere (user
decision).

**Which words, to which pane.** GPT-Live does not say what it wants, so
the request is the transcript of the user, never of the voice, and a
delegation without new words of the user sends nothing. The
transcript stamps a first word up to 1.6 s after its sound (measured),
so the start of an utterance is the start of the stretch of sound that
the microphone gave, and the utterance belongs to the focus of that
moment. A request takes the user's last utterance and reaches back over the
earlier ones of the same focus, never past the last request; words that
it does not take go to nobody. It stops at a completed reply of the
voice, because that answered the words before it, unless the reply ends
with a question: "Fix the test." "Which one?" "The one in koa." is one
request. An interrupted reply and one without a caption do not stop it:
too much text is a smaller fault than lost words. Rejected: the focus at
the delegation event, which comes up to a second after the sentence and
after a click; every word since the last request, which sends answered
small talk with a task; and only the words after the last reply, which
loses the task when the voice asks back. The new context waits
while the user speaks, and then until the sentence is taken or answered,
at most 2.5 s after its last word, because the model would else name the
new pane for a request that goes to the old one. A click between two
sentences separates them; a click in a sentence, also in its pause, does
not.

**Interruptions.** The model needs 1.4 to 2.3 s to yield (measured), so
the client does not wait for it. Sustained sound from the
echo-cancelled input empties the player and closes a gate. The gate
opens when the user is quiet, and either the old speech has ended or
2.5 s have passed; then it opens at the next pause, at most 1 s after
the user's last word, so that no half word is heard. Sound counts from -40 dBFS and from 10 dB above the
background, so that a steady noise is not a user who never stops. What arrives at a closed gate is lost. Known limits: a short
sound of the user also cuts the voice, and in some interruptions the
model speaks on without a caption (4 of 22 in the recorded runs), which only Silence
stops. The captions cannot tell that speech from a good answer:
no limit on the time without one separates them, and a good answer can
start before its first caption (measured).

**An app's request.** A page whose server registers `onVoice`
(`webview/app/README.md`) gives the context and takes the requests of
its pane. `KoClient.webviewEvents` reads both event streams.

- The streams use the directory client of the connection, not the
  client of a window, so a request outlives its window, a place switch
  and a reload or a release of the page. A closed client drops its
  callbacks, so it ends its open streams as lost itself.
- The context stream is open only while a chat is live and the pane has
  the focus. The model gets no context until the app has answered, at
  most for 1 s. The app is asked again each 2 s after a loss, while it
  is not ready, and after a 410, which an expired client gets after a
  sleep.
- A page that answers 404 has no voice, and its pane is what it is
  without the page: an agent gets the prompt below, another pane takes
  no request. The card says of each agent that is reached by a prompt
  that it gives no spoken replies.
- The location of the loaded page wins over the pane's row, which can be
  behind it; while a page reloads, its last location stays.
- What the user looks at is the page's selection ("The selection of a
  page"), not a held pick, which the page does not show yet. The title is
  that of the server's record, else the one that the page gave. A new
  selection is a page move for the voice.
  A page that nobody has open, loaded only for an agent's inspection, has
  no location for the voice, so it neither becomes nor changes the target.
  `viewLocation` removes `at`, koa's scroll position: else a
  scroll would be a change of focus, open the stream again and split a
  request.
- A request goes out once. A 404 or another refusal means that the app
  did not get it. A loss says that the message may have arrived, because
  the client cannot know.
- A request keeps the connection, the server instance and the pane of
  its focus, because a pane's number exists on each server. A window
  that shows another server when the prompt is due sends nothing.
- An update with an id reaches the model once for each pane in a chat,
  because two requests in one topic both report its posts. After a
  request from koa's Inbox, `location` sends the later requests of that
  view to the new topic until the user sees another view.
- "Stop listening" closes the stream of one request. The work goes on.
- Several requests run at once, and a new one cancels none: a correction
  is a new message, and the agent reads both. A result is spoken also
  when the focus has left its source; it then names the source.

The model takes at most 500 tokens in one append (measured), which the
library cuts at 1400 bytes. The app's text has 800 of them and
`VoiceTarget` caps the names before it, so the end of the app's text,
which is koa's newest message, is never cut.

**Context is data.** Context and results never go in as instructions, and
the session's instructions say that only the user's speech asks for work.
So a text in a page can at most make the model send words that the user
spoke. No dialog is answered by voice, and a send has no confirmation
(user decision): the card shows the sent text at once.

**An agent's request** goes through the window's client to the pane's
root record, once: a send whose answer is lost is never repeated. The
voice then says that the agent finished, waits or failed, from the
status of the pane. An agent that starts and ends between two models
can end without that sentence.

**Privacy.** OpenAI gets the sound of the microphone, and the title,
window, server, program, directory and status of the pane in focus. It
gets the outcome of a request, with ko's error text, and a new session
gets the last captions and the running requests again. From an app it
gets what the app gives: from koa the messages of the shown topic and
the agent's posts (docs/design-koa.md, "What leaves the machine"). It
gets no screen text of a terminal, which can hold secrets (user
decision). The title and the window name of a pane can come
from a command line, which can hold a secret, so `VoiceTarget` replaces
them where they can.

**Local sessions only.** Nothing of a remote session goes to OpenAI (user
decision): the user's work key must stay on the remote host, so this key
must get nothing from there. Local is each session of the app's local
server, with the panes of its runtimes. A start in a window of a remote
session is refused. When the focus moves to one during a chat, the model
gets silence and a fixed sentence without a name, from the same turn of
the main queue as the change; the page of a remote pane is not asked. The
chat stays open, a request of a local pane still gives its result, and
words that were said before the change still go to the local pane. The
silence does not depend on the user's mute. After the return, sound that
was recorded before it stays silent, with 0.2 s for the delay of the
device (an estimate), so the first moment of speech can be lost. Known limit: a local pane that
runs `ssh` is local, so its title, directory and status go to OpenAI as
those of every local pane.

**The key** is one Keychain item for each bundle identifier. The Voice
menu, and so the palette, adds, replaces and removes it. A chat reads it
before the microphone opens and keeps it in memory for its reconnects,
because each read can ask the user. A replaced key counts from the next
connection. A removed key ends a live chat, because it must not be used
further. Rejected: short-lived credentials from a ko server, which Live
does not have for a WebSocket. A key from a command in the ko server's
settings was built and reverted as too complicated (user decision,
4827c8ffb); it can come later, for remote sessions.

**The log.** `VoiceTrace` has no text from the user, a pane or the key; a
code from the server passes only if it looks like an identifier; its lines are the `voice:` lines of the log. They hold the levels
of the input and the output, because the threshold for speech (-40
dBFS) is a guess until a real microphone has been measured.

**The keys** are Option-Command-V, -M and -Period, in the Voice menu,
the palette and `MENU_OWNED` of `ko_config/src/keys.rs`. They are defined
in `VoiceController.keys`, which the card's tooltips also read.

**The card** is a floating panel at the top right of the screen
(approved by the user, with its parts and measures in
`app/design/voice/NOTES.md`). It never becomes key,
so a click on it does not change the focus, and it stays over other
applications, because the microphone is open and nothing else ends the
chat. It always shows the last words of both sides, and the session's
time but no money (user decision), and the sheet for the key has no
price.

- Speech never changes the card's height: a longer text loses its start.
  Only a request or a problem changes it, and its top edge stays.
- A problem that does not end the chat goes with the user's first
  utterance that the model hears 5 s or more after it, or with a new
  connection, because a chat can run for hours. The log keeps its code.
- The two meters are the controls: a click on the microphone's mutes, a
  click on the voice's silences, and only while the voice speaks.
  "Silenced" is `VoiceLevels.silenced`, the state of the gate in
  `Floor`. It ends when the user speaks or a result comes, so it has no
  second click that ends it, and it does not look like a pressed button.
- A press on a control acts when the button goes up; a drag from it
  moves the card.
- The panel is larger than the card, for the shadow. So the card
  overrides AppKit's constraint to the screen, which would push it down
  by that margin, and keeps itself on a screen when the screens change.
- Its colours follow the terminal's configuration, not the system's
  appearance, as a notice card's do.

**Levels.** `VoiceSession.levels` answers with the last four samples of
80 ms of each side, for the meters of a view. A view asks at its own
pace, so without a view nothing runs. The output's samples are those
that are heard now, not those that arrived: the queue and the device's
latency are between them. The card asks each 80 ms, or each 250 ms with
Reduce Motion, only while the chat is live and the card can be seen. The
input's are those of the open
microphone, flat while muted; outside `live` no model gets them, so a
view shows them only then.

**The microphone's permission** belongs to the process that macOS holds
responsible, and a child of a shell is not that process. So
`app/scripts/demo.sh` opens the bundle through LaunchServices. A demo
build is ad-hoc signed: macOS can ask for the microphone and the
Keychain item again after each build; "Always Allow" ends the
Keychain's questions for that build. The
demo's session `voice` has a
koa of the checkout, in a clone, with the user's koa login
(`~/.config/koa`).

## Testing

CI's `app` job runs on GitHub's `xcode-27` image (macOS 27 and Xcode 27,
the toolchain of local development). It installs Homebrew's `rustup`,
because the Makefile finds cargo only there, `xcodegen`, and the Metal toolchain, which
Ghostty's build needs and Xcode downloads separately,
restores GhosttyKit from a cache keyed by the pin and
`app/scripts/build-ghosttykit.sh`, and runs `make test` and `make ko-test`.
`make visual` runs only locally (docs/known-issues-app.md, "Visual tests do
not run in CI"), and only in the guest VM (docs/build.md, "The visual-test
VM"): the host builds, and the guest runs the tests. Snapshots are recorded
and checked in the guest only, on its fixed macOS build. An assertion in a
visual test never holds a position or a size that AppKit's own layout
decides, because the guest's AppKit differs from the host's: the test reads
the live view (the traffic lights, the first measured gap) or checks the rule.

`app/Packages/PromptMarkdown/Package.resolved` pins only that package's graph,
for `swift test`. The project's graph, with SnapshotTesting and its
dependencies, has its own lock:
`app/Kido.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved`.
It is the only tracked file in `app/Kido.xcodeproj`; `xcodegen` does not write
it, and `make clean` keeps it. XcodeGen 2.46 adds each local package as a folder
reference. Thus, without the project lock, `xcodebuild
-resolvePackageDependencies` writes the project's whole graph into
PromptMarkdown's lock. Xcode 27.1 rejects `-packageResolvedPath`. When a remote
package version in `project.yml` changes, the next build updates the project
lock. Commit the lock with that change. The graph includes
`swift-certificates` and `swift-crypto`, which KidoPairing names for the
identity store.

KidoPairing's tests (`swift test` in the package, a step of `make
test`) read `Tests/KidoPairingTests/testdata` (a token, a device certificate and its
software key, the bytes of the enrollment message, and the payload line
of a pairing with that token) as a resource: `IdentityTests` decodes the payload
and compares the message, and `PairingTests` signs requests with the
key. `kow --test` checks the same message and the same payload
line against the real `ko-pair`, so the apps and the server cannot
agree on a wrong formula or shape. The enclave works for the package's
test process as for the hosted bundles. The software key exists only in that fixture; the app makes
only enclave keys, also in the visual-test VM. No Swift test reaches a TLS
server: the TLS paths of `WindowOwner` and the activation run on injected
probe results, and the transport's own TLS tests are in `ko_client`.

`make visual` runs hosted SnapshotTesting tests against private ko
servers (`VisualTestCase.koServerDir()`, a `mkdtemp` directory under
`/tmp`, stopped and removed at teardown), never activating a window. Clipboard sheets use visible windows placed
far off screen, as do native-button local-mismatch tests;
the other fixtures keep their windows unordered. The default font (the
system's monospaced font at 13) and the built-in
light/dark themes isolate terminal-area image and compact layout references:
single panes at three heights, splits, floats, zoom, fractional history,
alternate screen and settled resize. The shared visual runtime's Ghostty
config is its own `$TMPDIR/kido-visual-PID.yaml`, removed in the class
teardown. `testYAMLSettingsRendering` records the system font, a font
family and size, a dark theme and a user theme of the test's own
`themes` directory; `NoticesTests.testMockupStates` records each state
of the notices mockup in light and dark, windowed and in full screen
(a native header composed over the live content, not a Space
transition), with the sidebar docked, floating and collapsed; `testClientRefusalBanner` records the refusal banner of a
local owner (with Restart Server) and a remote one (with Reconnect), in light
and dark. A snapshot of a view composes its pixel image with the visible float
windows of its window in z order, by screen frame and blended source-over
(`familyImage` in `VisualTests/VisualTestCase.swift`), so a float past
the main window's edge is in the image. A float is captured with its title
bar; the capture has no shadow, no round corners and pale traffic lights,
because the window server draws them. A view with no visible float
window keeps the plain capture. A test-only
`KIDO_VISUAL` build condition exposes an occlusion bypass through
`@testable`; normal builds retain their occlusion policy. Each image waits
for a tokened Ghostty presented-frame callback, not a timed delay. The fence
applies pending window layout first and retries a discarded frame at most
twice: the settle poll can end before a pane takes its new size, and Ghostty
discards the frame drawn at the old size. A refused request or backend failure
fails the test. Native fixture
windows use Display P3, matching the references rather than the guest
display's profile, and `Snapshotting.pixels` compares the decoded pixel
values, so an embedded colour profile alone never fails a test. The off-screen floating-sidebar fill takes its
rounded corners from the sidebar layer; the transparent corners show the
underlying window/terminal, not a cached opaque material rectangle.
Each visual target also launches a private, background copy and sends SIGTERM
to its main-dispatch handler, checking natural exit after asynchronous quit
completion.
The sidebar's Liquid Glass and animation/scroll smoothness are
not covered; the pane toolbar is a painted capsule and has snapshots. Re-record with `make visual RECORD=1` after intentional visual
changes, a macOS update or a different backing scale, and review the images
and layout diffs. References live in `app/VisualTests/__Snapshots__`.

Each visual test file holds the classes of one area, and its references are in
the directory named after the file, so `ONLY=<Class>` selects one area and
`scripts/checks.sh` maps a changed reference to the classes of its file. The tests that
drive a private server and a session view inherit `AppWindowCase`, which holds
that fixture and has no test methods: XCTest runs an inherited test again in
each subclass. Its Ghostty configuration file lives until the process exits,
because the one process runtime reads it again on each appearance change.

A snapshot shows the component under its test, so that a change elsewhere does
not re-record it. The notice states crop to the pane
area or the notice host in backing pixels; a few full-window anchors in each
appearance and window mode keep the composition with the sidebar and the
header. See [dev-koa.md](dev-koa.md#replay-scenarios-and-snapshots) for koa captures. States that reach the
same pixels through different transitions compare against one baseline that
the test names explicitly; each transition keeps its actions and assertions.

`PaletteTests` records one image of the palette's content view for each
state of the approved mockup, `app/design/palette/` (`mockup.html` with its
`NOTES.md`), in light and dark, as `palette.<theme>-<state>.png`;
`app/VisualTests/PaletteTests.swift` names the states. The theme images are recorded last in the same test. Their
config lives in the visual scheme's private `HOME` (`XDG_CONFIG_HOME` is
`$HOME/.config`), so the paths read `~/.config/ko`; the test checks that
`HOME` is that private directory before it writes. theme-err-file removes the
built app's bundled theme file and restores its bytes in a `defer`.
`KoTests/GhosttyConfTests` checks the exact Ghostty string of every key,
that Ghostty reports no diagnostic on it, the theme resolution and
the `ThemeFile` check (the six bundled files pass, another key and a
diagnostic fail), and that `ko_config_load` refuses every key equivalent
of the app's menus, the window menu's Command-1 to Command-9 included,
as a key binding. The writer's cases are Rust tests of
`ko_config/src/theme.rs`.

`RuntimeWindowTests.swift` and `RuntimeTests.swift` record one image
for each decided state of the runtime mockup, `app/design/runtime/`, in light and dark:
`runtime.<theme>-<state>.png`. The two files name the states:
`RuntimeWindowTests.swift` has those of the terminal area, against a
private server, and `RuntimeTests.swift` those of the sidebar rows and
the palette, from a model fixture. The mockup's alternatives
(stripe-2pt, label-left, label-tag, tui-stripe) are not the design and
have no image. The server's runtimes are `command` runtimes: the
Visual scheme sets `KO_RUNTIME_COMMAND_KIND=1`, and a test writes
`config.yaml` under `ko/` in the scheme's private `XDG_CONFIG_HOME` and
removes it at teardown. A runtime is held `Starting` by an `up` step
that reads a FIFO, and made to fail by an `up` step that exits 255. A
test never sets or unsets its own environment: `setenv` in the test
process races Ghostty's threads, which read `environ`, and crashed
the host in `ghostty_config_finalize`.

`RuntimeActionTests` in `RuntimeTests.swift` runs the runtime step's rows,
the menu's splits and New Window against a private server and checks
each new pane's runtime and cwd. `KoTests/RuntimeTintTests` checks the
hash's hues against the mockup's and the hex parse.
`palette.light-window-root.png` records the card over a real two-pane window
at the mockup's 1100x740pt, with the panes' cursors hollow. The fixture
runs on a private ko server. It lays the window out completely before the
presented-frame fences, and it checks the pane frames against the layout: a layout pass
after the fences resizes the panes and the sidebar shadow after the captured
frames. The background
test app has the `.prohibited` activation policy, so AppKit does not make
the unordered panel key. The key tests therefore assert `canBecomeKey` and
the panel's field editor, not `isKeyWindow`. They send Command keys as real
events through the panel's `performKeyEquivalent`, the call that
`NSApplication` makes for a key window, and other keys through its
`sendEvent`.

`WebviewPaneTests` runs a pane whose program is `ko webview enter` and `ko
webview serve` against `WebviewToy`, a Swift HTTP and WebSocket server on a
private unix socket, so every page comes through the real proxy. The
sandbox checks run in the page's own script, before the test calls any
JavaScript: `callAsyncJavaScript` gives the page a user gesture, under
which a clipboard read waits for the user. The images come from WebKit's
`takeSnapshot`, because an unordered window does not composite a web
view. Geolocation answers only in an ordered window, so that check
orders the window far off screen. The Command-key check drives
`OwnerWindow.performKeyEquivalent` with the web view as first responder.

`WebviewPaneTests` also holds a record answer and the presentation
callback separately. It checks the outgoing split image, input, focus,
replacement picks, resize and the fallback to a new browser.
`KoTests/VoiceTests` opens a retained offline koa page from another
window and checks the topic and Inbox against the page and the sidebar.

`KoTests/PageInspectorTests` pins the private inspector and the calls of
`ko page` against a real page and a real server, with a raw WebSocket as the
caller (`PageCaller`). WebKit types only into the key window of an active app,
so the input test activates the test app in the VM; the process-end test kills
the page's own WebContent process. `PagePauseTests` records the states of
`app/design/page-panes/paused.html`. It sets the pause itself, and puts
WebKit's picture of the page under the wash, because an unordered window does
not composite a web view. The VM's image moves to each macOS release before
Kido's next release, because the inspector is private API.

See [dev-koa.md](dev-koa.md#choose-the-test-boundary) for koa's tests and their boundary with the app's tests.

`make ko-test` runs the `Ko` scheme (`app/KoTests/`): the client, view,
content bridge, layout editor, layout gesture, owner and owner-model
tests, each against its own private server in a `mktemp` directory under
`/tmp` that its teardown stops, also when the test fails. The make target
gives the host app a private `KIDO_APP_SERVER` and stops it afterwards.
Each test directory (`KoTestCase.stateDir`, `/tmp/ko-kp-*`) is listed in
`test-dirs` of that directory; its teardown waits for the app's launches
on the directory (`KoServer.finishLaunches`, a `KIDO_VISUAL` seam), stops
the server and only then removes the directory, because a launch that ends
after the stop leaves a server with no directory. After the suite,
`scripts/ko-test-leak-check.py` fails the target when a server of a listed
directory still runs. The incompatible server of the mismatch tests is
`ko-fake mismatch-server DIR` (`ko_e2e/fake/main.rs`), which answers `GET /version` without version headers with
another terminal revision and 409 `vt_mismatch` to every other request.
`make ko-fixtures` records, from a private server,
`SidebarFeedTests/Fixtures/ko-tree.json` and
`PaneGeometryTests/Fixtures/ko-layout.json`; the recorder tests skip
unless `KO_RECORD_FIXTURES` is set. Other tests build snapshots in Swift
(`SidebarFeedTests/Fixtures.swift`, `VisualTests/SidebarFixture.swift`).

`KoTests/RemoteTests.swift` connects remote owners over ssh only with
`KO_E2E_HOST_SSH=1` (`TEST_RUNNER_KO_E2E_HOST_SSH=1 make ko-test`), the
variable of ko's e2e; without it those tests skip, and with it a failed
ssh setup is a failure. The class starts one sshd on a loopback port
with its own host and client keys, `known_hosts` and an `-F` config
(the `testConfiguration` of `SSH`) whose aliases cover the cases; each test gets its
own remote home, state directory and ko server under `/tmp`. Only the
refused-forwarding case starts a second sshd. The
"remote" state directory and `ko` come from `SSH`'s test seam, which runs
each passenger under `/usr/bin/env` with a private `HOME`,
`XDG_STATE_HOME` and a `PATH` with the built `ko`; the master and its
helpers get a private local environment (`testLocalEnvironment`), so no
test uses the user's agent, `~/.ssh` or servers. The agent test runs a
private `ssh-agent` with a throwaway key and names it with
`IdentityAgent`: `IdentityAgent none` in the config would make forwarding
fail. macOS sshd puts the forwarded agent socket in the real
`~/.ssh/agent/` and removes it at disconnect; the test makes and removes
nothing there. The tests without ssh check the argv of the forward, the
helpers' agent policy, the relaunch, the remote mismatch wording and the
classifiers through the ABI.

`make rtt RTT_ARGS=...` builds the app with `KIDO_VISUAL` into
`derived-rtt` and runs `app/scripts/rtt.py`, the app's row of ko's RTT
table. With `KIDO_APP_TIMING=1`, which every
build honours, the app writes one JSON line to stderr for each attach step
from the start of the connect to the first layout, each view restore (bytes, first read, total) and each key
echo (from `ko_view_input` to the next bytes of that view). In VISUAL and
STRESS builds, `KIDO_APP_CONNECT=ALIAS` opens a remote window at launch,
`KIDO_APP_SSH_CONFIG` gives its master an `-F` config and
`KIDO_APP_RTT_REQUESTS` names a request file through which the script has
the app type keys. The script runs its own sshd, ko server and app state
under `/tmp`, with ko's delay proxy as the master's `ProxyCommand`, or
uses `--ssh-config` and `--host`; it refuses `localhost` without
`--allow-localhost`.

The Swift model types (`Packages/KoModel/Sources/KoModel/KoSchema.swift`)
are generated by `make ko-model` (`scripts/gen-ko-model.py`) from
`share/ko/openapi.json`, `share/ko/client-model.json` and
`share/ko/config-schema.json`, which `make schemas` writes from
`ko api-schema`. `scripts/lint.sh`
checks the schemas, and `KoSchemaTests` checks that the committed Swift
file is the generator's output. The generator refuses a schema shape that
it does not support. A struct with a bounded integer field (through its
`$ref`) gets an `init(from:)` that refuses a value out of the schema's
range with `DecodingError.dataCorrupted`; the typealiases stay `Int`.
A second form, `gen-ko-model.py --schema NAMESPACE ROOTS OPENAPI
OUTPUT`, writes the roots of another OpenAPI document, such as
`koa/openapi.json`, and what they reach, with the document's
`info.version` as `hash`.

`make -C app project` runs `make -C $KO_CHECKOUT ko-client-xcframework`
(`KO_CHECKOUT` defaults to the repository root) before xcodegen, into the
KoClientKit package, which the app and both test bundles depend on
(build.md, "The ko_client xcframework"). `bundle-ko.py`
puts `ko` and `ko-pane` with their `BUILD-ID` into `Resources/ko`.
A Release build (`make install`, the demo, `scripts/release.sh`) also
runs `make build-linux check-static LINUX_ARCHS=aarch64` and bundles
`share/ko/linux/aarch64`, the static Linux ko of a `container`
runtime's `ko: shipped` (docs/design-runtimes.md, "The ko inside").
A Debug build and the test
schemes never copy `share/ko/linux`, even when `build/ko` holds one,
so the bundle depends only on the configuration. When the layout that it
would copy is unchanged, the script leaves `Resources/ko` as it is, so
the app's seal stays valid without a new signature. When it replaces
the layout, its declared output `BUILD-ID` makes Xcode sign the app
again, also when the app did not relink. The script signs only
the Mach-O files; the Linux ELF needs no signature, and `codesign
--verify --strict --deep` of the app passes with it inside. No make
target starts two builds at once; `make -j` with several targets would
race on `Packages/KoClientKit/build/ko_client.xcframework`.

Test steps print one line per test case. Every build or test run that can
take more than 10 s runs under `quiet-limit 60`, which stops it after 60 s
without output. The cold GhosttyKit build uses `quiet-limit 600`; build it
and ko first, as agent-workflow.md requires.

`make tsan` and `make asan` build Debug with ReleaseSafe GhosttyKit into
`build/xcode.noindex/derived-{tsan,asan}`. ASan defaults to `use_sigaltstack=0` because Zig
threads replace its alternate signal stack with thread-local storage.

The Main Thread Checker needs no rebuild: launch a Debug build with
`DYLD_INSERT_LIBRARIES=$DEVELOPER_DIR/usr/lib/libMainThreadChecker.dylib`
and `MTC_RESET_INSERT_LIBRARIES=1`, which keeps it out of the ko server
that `ko_client_launch` starts. Leaks are checked with `MallocStackLogging=1` and `leaks`,
`footprint` and `heap` on the pid, compared after attaching, after
switching past the surface budget, and after closing all but one window.

`KIDO_APP_SERVER` (a private 0700 directory) points a VISUAL or STRESS
build at a private server. `KIDO_APP_BACKGROUND=1`
keeps a test launch off screen: it never activates, never takes focus
and keeps no preferences. The launch sets the activation policy
`.prohibited`: macOS retries the deferred launch activation of an
`.accessory` app when a window comes to the front, and then every later
visibility check that reads `NSApp.isActive` fails. A cascade of such
failures means activation, not leaks. The opt-in `testVsyncMeasurement`
sets `.regular`, because it needs an unoccluded window. `KIDO_APP_DEBUG=1` logs each switch, eviction
and free to stderr with its timing.

### Test speed

The test-speed rules in test-rules.md apply to the app's tests.
Each visual target runs one `xcodebuild test`, which builds the app, and then
`app/scripts/quit-check.py`:

- `make visual` runs every test. It is the pre-commit and release gate.
- `make visual-fast` skips the tests that `app/VisualTests/slow.txt` names,
  about 17 s of test time.
- `make visual-slow` runs only those tests.
- `ONLY='Class/testName ...'` limits any of the three to the named tests.

`slow.txt` names one `Class/testName` per line, followed by
`# inherent: <reason>` or `# fix: <cause>`. An `inherent` test needs its cost
for its check: real ssh, a large history, real child processes, or a fixed
window that is the check. A `fix` test is known debt: a test change can make it
fast. A name whose class or test does not exist in `app/VisualTests/*.swift`
stops the target before `xcodebuild` runs.

test-rules.md ("Verify what you touched; CI runs the whole" and "Which
verification") gives which tests an implementer and a manager run, and
when. An implementer works on a slow test only when the manager reports
that it fails.

A new test is fast by default: it is not in `slow.txt`. Write it to take less
than 0.5 s. It goes into `slow.txt` only as an `inherent` entry, when it is an
important check that cannot be made fast, and the manager approves the entry.

To profile the suite, read the per-test `durationInSeconds` of the newest
result bundle:

    xcrun xcresulttool get test-results tests --path \
      app/build/xcode.noindex/derived-visual/Logs/Test/Test-Visual-<timestamp>.xcresult

- A product deadline is not waited out. Under `KIDO_VISUAL`,
  the product's timeouts are settable (each is a `static var` under
  `#if KIDO_VISUAL` in its own file, such as
  `PaneView.copyEntryTimeout` in `app/App/PaneView.swift`).
  Production builds keep them constant.
  A test sets a short value only around the step that tests expiry, and waits
  for the expiry event.
- `wait` polls its predicate every 2 ms. Where the product can signal the
  event, a test waits for a `KIDO_VISUAL` probe instead of a fixed time.
  `PaneToolbar.visualAnimationsEnded` counts finished toolbar fades.
  `Upload.visualImagePreparation` holds image preparation at its start.
  `WindowOwner.visualPreparedUploads` counts upload preparations that ended,
  whatever the outcome.
- `drain` ticks Ghostty and fences the main queue. It ends after three rounds
  with no new `GhosttyRuntime.visualWakeups`, not after a fixed time.
  It does not wait for server replies or child processes, so it is not a quiet
  window: an absence check uses a fixed, bounded wait.
  `RendererTests` keeps its own fixed 200 ms `drainAnimation`, because its
  idle-CPU windows depend on that settle.
- A fixed wait remains only where it is the check ("never activates", quiet
  windows) or where no event exists.

### Stress harness

`make stress SEED=N DURATION=S [FIND=0]` builds the app with the
`KIDO_STRESS` compilation condition into `build/xcode.noindex/derived-stress`
and runs it for S seconds against a private ko server; `make tsan-stress`
and `make asan-stress` do the same with the sanitizers (own derived dirs).
The condition is set only by these targets: `App/Stress.swift` holds only a
typealias in every other build and `main.swift` has one `#if KIDO_STRESS`
call site.

`scripts/stress.py` (stdlib Python) starts `ko server` in a private
directory and puts a demo-like layout with `ko api`: four sessions of
windows with three panes, including 1M- and 100k-line history panes and a
float. Every 0.4 s it applies a server
action chosen from `SEED`: a client select, layout edits (split, zoom, add
or move a float, add or drop a session, add a window, rename, swap
windows) with `ko layout edit`; pane and window deletes; text input; `clear_history`; a
child pane (`POST /panes` with `parent` and `close: on_exit`); and server restarts at 40% and 80%. The stress build logs the
client id of each welcome, and the script reads it from the app's stderr
log to select for the app's client. Stress also resizes while a window is
hidden (`hidden-resize`). In the app `Stress` does the same on the main
queue, also seeded: wheel, scroller drags, scroll requests, find and next,
window resize bursts, pane grip drags (some deleted mid-drag), edge
resizes, layout edits through the `LayoutEditor`, appearance, tabs,
sidebar jumps and a new window whose pane enters webview mode with no serve
stream (`webview`), so its page shows the not-serving placeholder. After a sidebar jump it waits up to 5 s until the model
selects the row's pane (`jump-selects`). It writes one JSON line per action
to stderr (`build/bundle/stress/<target>-<seed>/stderr.log`; `actions.jsonl`
is the server side; `summary.json` the counts). `FIND=0` swaps the find actions
for scroll requests. A run fails, exits 1 and prints its replay command on
a sanitizer report, panic, non-zero exit, an app that did not finish, a new
`Kido*.ips`, a UI action that was never delivered, or a step that saw the
window visible, key, main or active. A seed is a best-effort reproduction:
choices also depend on the observed topology, and timing against live
output is not reproducible.

Off-screen rule: the window is never ordered in (`KIDO_APP_BACKGROUND=1`),
is a `StressWindow` that refuses key and main, and input is only
`NSWindow.sendEvent` with `NSEvent.mouseEvent`/`keyEvent` or a direct call.
App-local `NSApp.postEvent` queuing is allowed and needed by button tracking;
system-wide or pid-targeted CGEvent posting is forbidden. Nothing activates.
Every step logs `visible`, `key`, `main`, `active` and the number of this
process's windows in the on-screen window list. Wheel events do not reach a
view through `sendEvent` off screen, so the wheel action calls
`PaneView.scrollWheel` with an NSEvent made from a scroll CGEvent. Grip actions
expose the chosen chrome's toolbar through `mouseMoved`, then invoke that
enabled grip's existing `press` closure for down, drag, up and Escape.
Stress enumerates the float windows with the main window, sends each
event to the window under its screen point, and keeps the float windows
off screen as well.
A float moves and resizes through `setFrame`, which posts the
notifications of the system's gesture; its dock drag goes through the
button's `press`.
Scroller drags call their own mouse entry points: off-screen `sendEvent` does not reliably reach them. This covers the drag
logic, not AppKit event delivery or hover.
Set `KIDO_MTC_VERIFY=1` with `DEVELOPER_DIR` for Main Thread Checker: the runner
injects it only into Kido and verifies its mapped image in that PID. Injecting
it into the Python launcher with `MTC_RESET_INSERT_LIBRARIES=1` removes the
injection variable before Kido starts, so does not check Kido.

`scripts/quit-check.py` starts a private ko server with one pane, launches
the visual app off screen with `KIDO_APP_QUIT_VERIFY=1`, sends SIGTERM and
expects exit 0 within 8 s with `quit drain completed, children=[]`.

To cover a new feature, add a case to `Stress.Action` and its weighted array,
and an exhaustive branch in `Stress.perform` driving existing internal API; add
server actions in `scripts/stress.py` if the feature reacts to server state.
