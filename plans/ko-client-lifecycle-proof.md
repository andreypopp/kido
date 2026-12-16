# The client's links: the 1001 stop

The lifecycle of the `/client` link and of each view link of
`ko_client` is one proved machine, `ko_client/src/links.rs`
(docs/verification.md, "Verus"; docs/design-ko.md, section 5;
docs/design-app.md, "One ko client"). One unit of that feature is
not built: the Apple engine reads a 1001 close of the `/client` link
as an outage and connects again, and the terminal client detaches on
it (docs/protocol.md, section 1). The feature's branch merges into
`main` after this unit and the closing demo.

## The decision

The user decided this on 2026-12-15.

A 1001 close of the
`/client` link at a unix endpoint (Local, and an SSH forward)
stops the engine: it is a deliberate stop of the server (`ko
kill-server`). The engine posts `KO_EVENT_FAILED` with a new code,
`KO_ERR_STOPPED`, closes each view and does not connect again.
The code is one more terminal code (`Code::class`), so the
machine gets no new input: the engine gives `Class::Terminal` for
a 1001 at a unix endpoint, and the proved rules of a stop (it is
final and has no view) hold as for the other stops. At a TLS endpoint a 1001 stays a lost link, because the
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
frame and the `/client` link with 1001. Today a view's hangup that
the engine reads first makes it dial the view again; the dial finds
no socket, and the failed upgrade loses the client with
`KO_ERR_NO_SERVER` before the 1001 is read. Then the app starts
the server. So: a view dial that fails with no answer from the
server (not a refusal) while the client is `Up` is not a loss of
the client. The view waits again with its backoff
(docs/design-ko.md, section 5, "Reconnect"), and the `/client` link gets a probe (`Verdict`
gets the case `NoAnswer`; `upgrade_failed` returns
`Step::Probe`). The `/client` link then gives the 1001, a hangup
or, within 3 s, `KO_ERR_SILENT`. A terminal fault (TLS, identity)
of a view dial is still a loss.

Two consequences that the user accepted:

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

The terminal client is out of scope.

## The unit

It changes `ko_client` (the code `KO_ERR_STOPPED`, its class,
`Verdict::NoAnswer` and `Step::Probe` in `ko_client/src/links.rs`
with their proofs), `ko_client.h`
("Reconnect"), KoClientKit and the app (`Connection`'s stopped
state from the directory client's code).

- Tests that fail first, in `ko_client/src/ffi.rs`:
  `a_1001_close_at_a_unix_socket_stops_the_client_and_closes_its_views`;
  `a_view_hangup_before_the_1001_does_not_report_no_server` (the
  fake server removes its socket, closes the view, then sends 1001).
  In `ffi/tests/tls.rs`, a test that only passes:
  `a_1001_close_at_a_tls_endpoint_is_an_outage`.
- KoTests that change to the stopped state with Start or Reconnect:
  the tests of `WindowOwnerTests` and `RemoteTests` that stop a
  server with `ko kill-server` and expect the automatic start. They
  get a twin in which the server ends with no 1001 (the test
  ends its process through the harness's own signal path with
  `SIGKILL`, or closes the fake server with no close frame) and
  starts again, so the automatic start stays pinned.
- Docs: docs/protocol.md, section 1 (both clients detach on 1001 at
  a unix socket); docs/design-app.md, "One ko client" and "Stopping
  a server" (a `ko kill-server` by another client is a stop, not an
  outage); docs/design-ko.md, 4.11 and section 5;
  `.pi/prompts/release.md` (after `ko kill-server` the app shows
  the stopped state; `ko` or the banner's Start starts the server).

**The closing demo.** Kido.app on a remote host and on Local: sleep
and wake, a network change, `ko kill-server` in a terminal, a pane
that ends during an outage, typing directly after each.
