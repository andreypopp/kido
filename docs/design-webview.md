# Webview panes

A program can show an HTML page in its pane in two ways. In **webview
mode**, a program in a terminal pane shows a page over the terminal
and can leave it. A **page pane** has only the page: no pty, no
`ko-pane`, no ring, no view stream and no mirror in a client. In both,
the program serves the document and data through ko; the client does
not read a socket path supplied by the program.

A pane's surface is a fact of the pane for its life (`Surface` in
`ko_wire/src/protocol.rs`): terminal or page. No pane converts. The
mode of a terminal pane is server state, so every attached client
sees the same mode.

The contracts and owners are:

- [protocol.md](protocol.md), section 16: the escape, support query,
  serve stream, proxy route and webview commands; sections 6 and 7:
  the page pane's row, events, commands and close.
- [protocol.md](protocol.md), section 19: the page views, the picture
  and the inspector session.
- [design-app.md](design-app.md#webview-panes): the native view,
  sandbox, keys, find, theme, previews and hidden-page retention, and
  the page pane's states, close and failure notice.
- [design-program-status.md](design-program-status.md): a page pane's
  status and kind.
- [design-runtimes.md](design-runtimes.md), "A page pane in a
  runtime".
- [design-koa.md](design-koa.md#the-webview-sdk): the Node SDK,
  browser target and page-authoring constraints.
- [design-koa.md](design-koa.md#page-and-transport): koa's page and
  delivery model.

## Webview mode

`ko_pane_wire/src/webview.rs` owns escape parsing and encoding.
`ko-pane` receives the escape through libghostty-vt's unknown-sequence
callback. That callback's reply path orders query answers with the
terminal's own replies. The coordinator receives typed state rather
than parsing terminal bytes again.

Leaving the mode, pane death, terminal reset and a primary shell
prompt end the page. A prompt means that the foreground program that
showed the page has ended. The alternate screen is independent.
Program status does not come from webview mode: the sidebar still
reports the pane's program.

Support means that at least one connected client can show webviews.
It does not mean that a client currently shows this pane. The client
hello supplies capability; the server reports its aggregate through
the query and serve stream. A terminal client keeps the terminal
content and its webview status word. It does not render HTML.

The page is not a DOM terminal, an inline history block or a document
that outlives its program. Keeping the terminal surface underneath
lets the native client return to current terminal content on leave.
A host with no ko serve path cannot supply an HTML document merely
by writing the escape.

## Page panes

A page pane uses the pane model unchanged: the layout document,
floats, `parent`, variables, messages, status records, the pane
token, the serve stream and the proxy route. Its first user is koa
(design.md, "Starting a koa agent"). `ko:app` builds page
programs whose page calls Node functions over plain HTTP
(design-node-app.md). For a shared app, such as an installed koa, the
page program that the coordinator supervises is the stub `ko webview
attach` (protocol.md, section 16); the lifetime pipe ends the stub,
and the closed connection ends the pane's tree in the session's
host. The budgets and `MAX_IN_FLIGHT` stay for each pane.

**The command decides the surface.** `Command` in
`ko_wire/src/protocol.rs` names the cases, and `birth` in
`ko_server/src/state/runtime_ops.rs` maps a command to its surface.
`CreatePane` has no surface field, so a request cannot ask for a koa
with a terminal that no client shows. A `page` command gives its
caller what an `argv` command gives; `koa` takes no argv from the
caller. A page pane has no `close` choice, because it lives as long
as its program and no client shows a dead one (protocol.md, section
7).

**The coordinator starts and supervises the program.**
`ko_server/src/page_program.rs` owns it, as the `Page` case of the
pane's `Body` (`ko_server/src/pane.rs`), beside the terminal's
`PaneProc`.

- Start. `ko_sys::spawn::grouped` gives the program its own session
  and group, the pane's environment without the terminal variables,
  and the launch directory. A spawn failure is the failure of the
  request (design.md, "Failure leaves no pane").
- Signals. The coordinator signals the group only through the
  `Program` that the spawn returned. No pid from a row or a request
  reaches a signal call.
- Output. stdout and stderr are one pipe. The coordinator always
  reads it in its loop, so the program never blocks on it, and keeps
  only the last 16 KiB. The output goes to no log, which has no
  bound, and no route returns it.
- The lifetime pipe. stdin is the read end of a pipe on which the
  coordinator writes nothing. The coordinator closes the write end
  when the pane goes, and the OS closes it when the coordinator
  ends. The end of stdin is thus the only link that ends a host page
  program after a coordinator crash. The SDK reports it as the `end`
  event, and the program runs its own shutdown, as a whole and not
  only its view (design-koa.md, "The webview SDK").
- Death. On `SIGCHLD` the coordinator first collects every page pane
  whose program ended, then handles each one that still exists: a
  removal takes descendants, so one pass over the panes could miss a
  second page that ended in the same coalesced signal. For each, it
  reads the pipe without a wait, at most 1 MiB, closes it, and
  removes the pane with its descendants. The removal follows the
  exit, never the pipe's end, so a descendant that holds the pipe
  delays nothing; its later write fails with `EPIPE`. The drain
  keeps the last bytes: a descendant that writes after the leader's
  exit can displace the leader's last output.
- Removal. On every path (a delete, the stop, the cascade, a
  session's end, the server's stop, the rollback of a failed `PUT`)
  the pane leaves the document at once and its body becomes an
  ending record of `ko_server/src/panes.rs`, a state machine on the
  loop with no blocking call: close the lifetime pipe and hang the
  group up; kill the group after `PAGE_ESCALATION`
  (`ko_server/src/config.rs`); at each `SIGCHLD` read `peek_exit`,
  and kill the rest of the group and reap only when it shows the
  exit. `Program::reap` blocks in `waitpid`, and a `SIGKILL` that
  was sent is not an exit. The reap consumes the `Program`, so no
  signal follows it. The server's stop waits for these records with
  a bound (`ko_server/src/server.rs`).

**A program that fails.** No dead pane shows an error, so the
failure travels with the removal: the `failed` client event
(protocol.md, section 6). Its text is the kept output through one
function (`output_text` in `page_program.rs`): it is text, never
terminal input, and no client parses it or writes it to a terminal.
The output can hold secrets that the program printed; it goes only
to the clients of the server's user. A missing `koa` on the login
PATH is an exit 1 of `ko shell` with its line, and a crash is its
stack.

**The program's contract.** The page shows from birth: there is no
`enter`, no `leave` and no way to remove the page. The program
serves through the pane's serve stream, whose first message is the
pane's surface, with the page's location; the SDK reads it and makes `show()` and
`hide()` do nothing in a page pane. `supported` keeps its meaning,
and the program continues to serve when no client can show the page.
The status route is the program's only status edge and carries its
title (design-program-status.md, "The record set" and "The pane
title"). A program can take its pane's close with a `closeable` root
record and an open inbox (protocol.md, section 7, "Messages"). The
program answers every path and query that its page ever set, also
after its own upgrade, and ignores a query that it does not know.

**The location.** What a page shows is its location: the program
puts its view state into the page's path and query, and ko brings it
back after a restart. The client that shows the page reports it,
because the server cannot see a `replaceState` or a fragment; the
server only stores it in the pane's `PaneWebview`
(`ko_server/src/webview.rs`) and in the saved session (protocol.md,
section 16, "The location of a page pane"). The creation command
of a saved page pane (design-ko.md, "Saved sessions", gives which
panes are saved) runs again at each restore, and the program reads the location from
the first surface message before it serves. Limits: 2048 bytes of
printable ASCII, no fragment, visible to every client of the user and
stored in the session's file, and a page that no client showed after
its last change has its older location. `ko_tui` shows no page and
reports nothing.

**What does not exist.** A view, input, a screen, a search, images,
a history, drops and a visit need a terminal, and the server refuses
them for a page pane. A paste is refused; a prompt reaches an agent
page pane only as a message. The terminal's events (resize, focus,
clipboard, bell, notification, progress, title, pwd, foreground)
never occur. The layout's cells stay the geometry of every pane.
`ko_tui` draws no page: it shows the row title and one line in the
pane's area, and ignores the `failed` event.

**Not built.** A page pane with no program, whose page a parent pane
serves, would be a third case of the body. The server stays a proxy
and serves no page itself.

**Known limits.** After a coordinator crash, a host page program
that does not follow its stdin lives on; the SDK follows it, and a
program without the SDK must do the same. A program that takes the
close and then hangs keeps its pane until the user forces the close.

## Reverse transport

The program opens the serve stream with its pane identity. The
client fetches through the proxy route. A runtime socket path has no
meaning on the host, and letting a pane choose a server-side socket
would grant the wrong authority. An outbound authenticated stream
works for local, remote and runtime panes without that authority.

`ko webview serve` adapts an ordinary HTTP server on a private Unix
socket to this stream. The SDK starts it only after the program's
server listens. The server marks serving when the stream opens, so
reversing that order could make the first document request fail.

The serve stream is separate from the pane's message queue. HTTP
needs bodies, streaming, upgrades and cancellation; the message queue
has delivery acknowledgements. Neither contract is a substitute for
the other.

Back-pressure stops a reader while the next queue is full. Requests
in flight have a pane-local cap. Waiting requests remain connections
and waiters under the server's loop rule, not worker threads. A slow
page affects its pane's requests, not unrelated server work.

A remote client uses its existing ko endpoint for the proxy: each
proxy request is one more connection through the same socket or
forward, or one more stream of the client's QUIC connection. It
needs no additional SSH port forward. A runtime program uses the
runtime listener and its pane token for serving; the proxy remains a
host-client route. A pane's parent changes none of these rules, and a page pane uses
the same two streams: on a remote server its program runs on the
server's host.

## Sandbox boundary

The page is untrusted code, even on a local host. The app's WebKit
process and navigation gates enforce the native sandbox; host trust
cannot loosen it. The server's CSP is defined in `ko_wire/src/http.rs`.
A program can send a stricter CSP, not weaken the server's policy.
Inline scripts permit a one-document page, so an author must still
escape text it did not produce.

Each pane has its own non-persistent store, which its native views
reuse while the pane lives on one client. A pane origin does
not name its server: sharing stores would join equal pane names from
two servers or two server lifetimes, so the store ends with the pane
and with the client. Page-to-page communication and
general network access are not features of this transport.

A real clicked external link follows the app's terminal-link policy;
a scripted click cannot open another application. The app supplies
only the native bridge in `app/App/WebviewPaneView.swift`, not a
message bus to ko. A page can replace the menu for a real
right-click or Control-click with plain items. The choice goes back
to the page, not to an app command.

A page pane adds no authority to a page. A pane identity can open a
page pane, also as a float, as it can open a
terminal float that enters webview mode; such a page can imitate the
app's look, which is accepted, because the float's title bar names
the pane. Browser development has different security gates
and must not be treated as a native sandbox test.

## Page inspection

An agent that opens or builds a page cannot see what the pane shows:
a blank page, a script error and a wrong layout are invisible to it.
Page inspection lets it look at the real view and debug it.
protocol.md, section 19, gives the behaviour of the routes.

**The target is one client's view.** The row knows only that a program
serves; what a page shows is a fact of one web view, and two clients
can show the same pane at two sizes. So every answer names its view,
and a session ends with it instead of moving to another client.

**The server is a relay.** It joins the caller's and the client's
connections and never reads an inspector message, so WebKit's protocol
is known only to the two ends. The client answers an ask on its own
connection, because `/client` has a limit of 1 MiB for each message
and carries the user's selection.

**The agent speaks the WebKit Inspector Protocol (WIP),** which is
what the web view has. The Chrome DevTools Protocol would need a
second protocol table that follows WebKit.

**`ko page`.** `ko page --help` is the agent's manual. `ko_client`'s
`page.rs` runs the session and `page/wip.rs` follows the page's target
and wraps the messages.

- `list` and `picture` are one request. `console` and `eval` open a
  look for one command.
- `ko page debug` holds a debug session, because an agent's shell
  command ends and a session must not. `ko page send` reaches it over
  a unix socket of mode `0600`, in the private directory
  `$XDG_RUNTIME_DIR/ko-page` or `/tmp/ko-page-UID`. The socket's name
  is a hash of the server's directory and the pane, then the client. A
  loopback port would be open to every local process.
  `send` waits for that socket within its `--for` time, because an
  agent sends right after it started the holder in the background, and
  the server does not know the session in the first moment either.
- The holder keeps the events that no `send` printed yet, at most
  1,000 and 4 MiB, and says how many it dropped. It ends after
  `--idle` with no command, on a signal, and with the session; each
  end closes the inspector, so a paused page runs again. Its socket
  file goes before the session closes, so the next holder can bind.
- One command cannot end the session of the others. The holder drops a
  command that does not send its request, or takes no output, for 5 s;
  the events that it already gave to that command are lost.
- What the page sends stays its own text. The holder reads only the
  envelope of a message, so a value that serde refuses, such as a cut
  surrogate pair or a very deep tree, passes through. It skips a
  message whose envelope does not decode, and says so on stderr.
- While a holder has a view, `console` and `eval` for that pane go
  through it, because the view has one session. An agent also starts
  them right after the holder, and then the server knows the session
  before the socket exists. So on `inspected` they look for the socket
  and ask again, for at most 3 s, or `--for` when that is shorter; a
  session with no socket gives the refusal after it. `debug` waits in
  the same way, because a short `console` or `eval` can be first; it is
  refused at once when a holder answers, whose session does not end by
  itself.
- `console` in a held session sends `Console.disable`, then
  `Console.enable`: WebKit replays its kept messages only when the
  domain goes from off to on. The replay goes to the asker and not to
  the unread events, and the domain is off again after it when it was
  off before.
- `eval` in a pause runs a plain function, because an `await` can need
  the page to run. WebKit gives the value of a promise that was
  resolved before the pause; one that is pending can wait until the
  resume, so the time limit of the command is its bound.

**Kido.app's side** is in
[design-app.md](design-app.md#page-inspection): the private inspector
and its absence, the pause, and a page with no view. No animation
frame runs in a page that is not on the screen, so a page that draws
only in one can be blank in its picture.

**What a page prints is untrusted input for the agent.** A script runs
with the page's rights, in koa's page as the user. That gives a host
caller nothing new, because it can already type into every pane; a
runtime caller reaches only the pages of its own runtime.

## Verification

The e2e suite checks the real webview bridge. Kido.app's
`WebviewPaneTests` checks the sandbox and WebKit constraints,
including the open-ended fetch-body constraint (design-koa.md,
"Requests and delivery"). The e2e tests of page inspection use raw
`/client` connections and a fake page that answers WIP; they do not
show that WebKit answers in the same way; Kido.app's
`PageInspectorTests` does. See [dev-koa.md](dev-koa.md) for the SDK
and page tests and the replay fixtures.
