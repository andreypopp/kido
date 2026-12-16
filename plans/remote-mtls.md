# A ko server behind HTTPS with mTLS: open work

Status: built, on TCP and on HTTP/3. The design is in
docs/design-ko.md, section 5 (the transports, the transport choice,
migration), docs/protocol.md, section 1 (the endpoints),
docs/kow.md (the deployment, pairing and the threat model),
docs/design-app.md ("Remote hosts", "One ko client") and
docs/build.md (the static server, BoringSSL and `quiche`). Three
items are open. iOS is out of scope.

## Field measurements

The user runs these with a short-lived droplet and a Mac that
changes networks. All numbers so far are from loopback or one host.
Three values of `ko_client` are provisional until then: the QUIC
handshake limit (`QUIC_HANDSHAKE_LIMIT`) and the keep-alive interval
(`KEEP_ALIVE`) in `ko_client/src/ffi/engine.rs`, and the limit of a
path validation (`VALIDATION` in `ko_client/src/wire/quic.rs`).
The results go into docs/design-ko.md, section 5.

- UDP 443 from the user's networks (home Wi-Fi, a phone hotspot, an
  office or a café), and the time of the fall back to TCP where UDP
  is blocked.
- A real switch between Wi-Fi and cellular in the middle of a view:
  the time to resume, and that the stream is intact.
- A NAT rebinding on a real NAT, and the expiry of a NAT binding
  with a keep-alive of 10, 15 and 25 s.
- A sleep of the Mac for 10 s, 60 s and 10 min, and the wake.
- MTU and loss: path MTU discovery on cellular.
- The time of one request and of a window open (N views) at 50, 150
  and 300 ms RTT against the SSH remote, on TCP and on HTTP/3; the
  outage that a Caddy restart causes; the number of concurrent image
  fetches for a TLS server.

A keep-alive pool for control requests on TCP is a possible result
of the numbers; it is not designed.

## Transport display

What a window shows for its transport (QUIC or TCP) is not designed
and not built: the app reads no transport from the core today. The
owner of the design is `@kido-app-design`; the unit adds a visual
snapshot for each state that the design names.

## Device checks

Two checks stay with the user, on real Macs. Neither can run in the
visual-test VM, whose enclave API works but whose hardware isolation
is not proven.

- A signature while the screen is locked. The key has the access
  `afterFirstUnlockThisDeviceOnly` with `privateKeyUsage` and no
  user presence, so no prompt is expected.
- A copy of the key blob fails on another Mac.

## Not decided

- **Server certificate pinning.** The client trusts WebPKI for the
  ko host. A pin of the server's key in the pairing payload would
  remove the public CAs from the trust; the payload's `v` allows it
  later.
- **A terminal client for a TLS server** (`ko` on another machine,
  with a software key in a file). It would give the e2e suite a real
  client for the whole path through the proxy. It must treat a 1001
  close as a lost link, as the engine does on a TLS endpoint
  (docs/protocol.md, section 1).
- **Certificate expiry and renewal**, more than one user for each
  server, and a pairing from one device to another device are
  non-goals.
