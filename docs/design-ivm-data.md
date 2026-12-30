# Service data

## Build boundary

The broker enables the `koapp` feature of `ko_wire`. It includes the
local tools protocol and its data codecs. The workspace tests include
the broker, so Cargo also enables these codecs for the wire tests.
A separate `make cargo ARGS='test -p ko_wire protocol::tools'` also
includes the codecs in the unit test build.

Cargo combines features across packages in one build. The separate
`make ko-client-xcframework` build selects only `ko_client` with `tls`.
It loads all objects before it checks the private archive size. Unused
broker codecs would also increase that size. See the `ko_client`
xcframework section of `docs/build.md`.

## Nested protocol

`ko_wire/src/protocol/tools/data.rs` and `webview/app/tools/data-wire.ts`
define the data payloads. Both test suites use
`webview/app/tools/data-wire.json`. These payloads are not frames.
The local tools protocol owns framing, request IDs, authentication,
transaction scope and errors. A data payload cannot select a peer or
grant access to a transaction. The payload budget leaves space for the
frame header and final LF. Reject an oversized response. Do not truncate
it or send a partial result. Rust producers must call `validate()`
before they encode a payload. Deserialization runs the same check.

Use the column order from SQL for every row. Do not send internal
source names. Keep null, boolean, integer, real and text distinct. A
stored boolean gets its type from the column declaration, not from a
value of zero or one. An integer sum must survive a round trip even if
JavaScript cannot represent it exactly as a number. Use decimal text
for integers and the exact binary64 bits for finite real values. The
outer codec does not have to parse a floating-point JSON number.
For a result with columns, count the returned rows. Without columns,
return no rows and report the number of affected rows instead.

Check the input and result budgets independently at the wire boundary.
Only the SQL executor sees both sides of a batch and its internal
sources. It must check the combined budget and the encoded reply size
before commit. Row and cell counts apply to each query separately.
A patch omits column names.
The client must check the resulting set with its stored columns, not
only the incoming patch.

## Watch order and identity

A watch belongs to the authenticated connection. An item key identifies
one occurrence in that watch, not its public row values. Two equal rows
can have different keys. Use canonical positive decimal text for watch
IDs, versions and keys. Neither the watch ID nor a key is a credential.
A reset replaces the complete ordered set and its columns. It needs no
identity agreement with the previous set. A producer without stable
identities must send a reset, not infer identity from projected values.

A patch advances one version. Remove all the specified old keys first,
including those for moves and replacements. Then insert the new items
in final SQL order. Each insertion names its immediate predecessor in
that order. An absent predecessor means the head. This lets a client
apply changes without reproducing SQLite comparison rules. An identity
change advances the version even when all visible rows stay equal.
Only suppress a duplicate public result after the new identities and
version have taken effect.

The nested codecs check the shape of an operation and its possible
reply kinds. The client must also check the watch ID, the version and
the references to its current items. On a gap, request a reset by
omitting the version from the next request. Never publish part of a
patch. An idle reply carries no changes.
