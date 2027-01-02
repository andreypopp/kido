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
patch. An idle reply carries no changes. A repair can return the same
version or a later version, never an earlier one. A failed repair ends
the watch. So does an unsafe integer: report `RangeError` instead of
requesting a reset that could hide the unsupported value.

## Data client

`webview/app/tools/data-client.ts` adapts a `DataPort` to four methods:
`define`, `execute`, `executeBatch` and `watch`. The port supplies the
connection lifetime and sends one operation per request. It owns request
IDs, deadlines and cancellation. The adapter does not retry writes. After
dispatch, the result from the port takes precedence over a later abort.
An abort does not prove that a write failed to commit.

`execute` returns `columns`, `rows` and a numeric `rowCount`. `columns` has
the names in the order of the statement, also when there are no rows. It
is empty for a write without `RETURNING`. A batch returns one
result per statement, in order. It has no limit of the number of
statements, only of its bytes; a larger one fails before the client sends
it, with the size in the error. Each row has an own property for each
column, even for a name such as `__proto__`. The SDK accepts null,
boolean, text, finite numbers, lists and plain objects as parameters
("Lists and objects"). It sends a safe integer
as an integer, and negative zero and any other finite number as a real.
Reject an unsafe integer result or count instead of rounding it. A
tagged real is already binary64. Preserve its bits, even for negative
zero or an integer-valued real such as `1e20`.

In a definition, `int()` makes a column of signed safe integers and
`num()` makes a column of finite reals. Both can be required, optional
or nullable. The SDK sends 1 as an integer, and a `num()` column stores
it as a real. A read returns a JavaScript number in both cases. The
SDK sends an integer-valued number outside the safe range, such as 1e20,
as a real with its exact bits. A `num()` column stores it. An `int()`
column refuses it. A `num()` column, a parameter and an expression keep
the sign of negative zero. JavaScript takes `-0` and `0` as equal.

`define` takes a pi-schema object schema, which
`webview/app/tools/table-schema.ts` makes canonical. A field is a
boolean, an integer, a number, a string, a list or an object, alone or
nullable. The four scalar types
support `enum`, `const`, `title` and `description`. Integers and numbers
also support `minimum`, `maximum`, `exclusiveMinimum`,
`exclusiveMaximum` and `multipleOf`. Strings also support `minLength`,
`maxLength`, the `pattern` `\S` or of a row id and the `format` `uuid`, `date-time`,
`date`, `time`, `email` or `uri`. An `anyOf` can contain only literal
values and null, or one schema and null. `define` refuses all other
keywords and forms. The error names the field, the path in it and the
keyword.

An optional or nullable field is a column that can be NULL. SQLite
converts a value to the column type before the check. For example, the
text "1" becomes 1 in an integer column. An integer must be in the safe
range, also inside a list or an object, although pi-schema accepts larger
ones.

### Lists and objects

A list has `items` and can have `minItems` and `maxItems`. An object has
`properties`, `required` and `additionalProperties`, which is true,
false or a schema, as in JSON Schema; `obj()` and `map()` of pi-schema
give both forms. Property names can be any string. Each value inside is a
field of its own: it can be nullable and takes the keywords of its type,
also `id("Event")`.

The column is `TEXT` with one `CHECK`, which calls `koapp_valid` with the
canonical field type. The value must be strict JSON text of a list or an
object that pi-schema accepts after `JSON.parse`. It is not JSON5, and an
object cannot have a name twice, because `json_extract` reads the first
one and `JSON.parse` the last one. The text `null` is refused: null is SQL
`NULL`. A value nested deeper than 127 levels is refused, and the SDK
takes a schema of at most 64 levels. A definition has at most 1 MiB.

The column keeps the text as written, and SQL compares, sorts and groups
it as text. The SDK writes compact JSON with the keys sorted at each
level. Thus `address = $1`, `DISTINCT` and `GROUP BY` find equal values
that the SDK wrote, but not the same value with other spaces or another
order of keys, such as one from SQL text or `json_set`. Use `->>` for a
part of a value, for example `WHERE address ->> 'city' = $1`.

A write of a string to such a column is taken as JSON text, and refused if
it is no JSON of the right shape. In a part without a schema the broker
also refuses a number beyond binary64, such as `1e400`, and an escaped
lone surrogate. For TypeScript a value of an `interface` is no
`SqlValue`; use a `type` or `Static<>`.

A result column is a list or an object if SQLite reports that it comes
from such a column of a table: directly, through an alias, a join, a
derived table, a common table expression, a scalar subquery or
`RETURNING`. In a compound query at the top level the first arm decides;
in a nested one (derived table, scalar subquery, common table
expression, also a recursive one) the last arm, as for booleans. The SDK parses and
freezes such a value. All other columns are text: `json(address)`,
`address -> 'x'`, `max(tags)` and `coalesce(tags, '[]')` give the JSON
text, as is the merged column of a `FULL JOIN ... USING`, and `json_object('a', address)` embeds `address` as a string,
whereas `json_object('a', json(address))` embeds the object. If another
arm of a `UNION` gives a text that is no list or object to such a column,
the SDK fails with `JsonColumnError`: the statement ran.

`ORDER BY` sorts the stored text of a `date-time`. Offsets, lower-case
letters or different numbers of fraction digits can thus sort out of
time order. The column keeps the text as written. `to_timestamp($1)`
on the write gives UTC text with six fraction digits, which sorts by
time. It refuses some texts that the column accepts: a lower-case `t` or
`z`, and a time before year 0001 or after year 9999 in UTC. It accepts a
leap second only on the last day of a month, and writes it as
`23:59:59.999999`.

`watch` returns a handle synchronously. Its one iterator starts the
query at the first `next()`, not when the caller creates the handle.
Closing before that call sends nothing. A client has no fixed number of
watches: the broker refuses only a faulty one, with more than 16,384 on one
connection. It opens 32 at a time, so slow first queries do not hold back its
writes. The first snapshot includes all rows, even when
the array is empty. Later snapshots also contain all rows. The caller
does not receive keys, patches or versions. A pending pull can renew an
idle request or skip an unchanged snapshot. There is no background poll
or queue of pending pulls. In a page the server pushes the rows instead
([design-node-app.md](design-node-app.md#page-tools), `page-watch.ts`).

The adapter takes responsibility for a watch as soon as the port hands
it the initial reset with a valid watch ID. It must release the watch
even if it cannot convert a cell in that reset. An abort, `close()` and
iterator `return()` share one cleanup operation. Cleanup must not use
the cancelled pull signal. If the hosted port has sent the initial
request, it waits for the reply even after cancellation. It passes
a successful reset to the adapter even then. The adapter takes the ID
before it checks for cancellation. It does not publish a cancelled
snapshot. Only the adapter sends `unwatch`. The port must
reserve capacity for cleanup and bound its duration. Only an
`unwatched` reply for the same ID permits reuse of the slot on a
live connection. If the port cannot confirm removal, it must end
that connection.

The query of a watch runs on a read thread of the broker. A slow one
does not delay a write. At most half of these threads run watches, and
the last of these places is for a service that has no watch query in work.
On a computer with four processors, one service thus runs one watch query at
a time, and its other watches wait. A large table gets its first rows from
SQLite. The incremental plan starts after that, from the same database state,
and takes over later. The client then gets all rows once more.

## The table catalog

`tables(query?)` finds the tables of all services, and `describeTable(name)`
gives one of them. A service, a tool handler and a page can use both. They
answer when the owner of a table is not connected. They do not wait for the
write lock, so a transaction callback can use them too. There is one
exception, also for `search` and `describe`: do not use them in a callback
while a `register()` of the same connection waits. The registration waits
for the lock of the callback, and the broker holds back later requests
until it ends. The time limit of a silent transaction then ends the
transaction.

The query is one literal text. It matches the name, the title or the
description of a table or of one of its fields, without regard to case. An
empty query matches all tables. A match returns the table with all its
fields and a short type for each, for example `string(date-time) | null`, or
`string(id:order)` for the id of a row in a table `order`. The description
has the complete schema as the service defined it.

Both show a table name as its service declared it, for example
`sales.Order`. SQL and `describeTable` accept another case of the letters. A
name without a table is `unavailable`. A list that does not fit into one
reply is `busy`, with a text that asks for a narrower query.

`ko_app_broker/src/storage/catalog/tables.rs` reads the stored definitions.
The compiled schema has no titles and descriptions, because their change
runs no DDL. The private tables of the broker have no stored definition, so
these reads cannot show them. The reads take the path of the tool search
and check the compiled schema against the same snapshot first.

A title or a description is a text of an app. A program that gives it to a
model must keep it as data.

## Migration

`define` creates a table and changes its indexes and annotations. It
refuses another change of columns. `koapp migrate` makes that change with
SQL of the user (`storage/sql/migrate.rs`, `storage/worker/data/migrate.rs`,
`webview/app/migrate.ts`).

The command reads the definitions from the service files, not from the
services. A service with a changed table cannot start, and its file is the
definition that the SQL is written for. It sends them with the SQL in one
request. The broker does not keep them.

The new tables are in an attached database `new`, under their real names.
So the SQL reads each old table by its name, and `new."service.Table"`
cannot be confused with it. The statements pass the checks of service SQL.
The only difference is that writes go to `new` and `main` is read-only. Two
checks refuse a write of `main`: the authorizer and the check of the
compiled program. Verdicts of this mode are not cached.

The job runs on the storage thread as a writer, so no transaction is open:

1. Read the stored definitions and compute the changes. A table is rebuilt
   if its columns differ. If the SQL has a statement, `new` also has each
   declared table with the same columns, because a service makes a renamed or
   split table before the user can fill it. Such a table is filled only if it
   is empty, and is ignored if no statement writes it.
2. Copy the database with the backup API to `.koapp/backups/`, as a
   `.partial` file.
3. Attach `new`. In one transaction: create the new tables, run the
   statements, count the rows, replace each old table by its new one with
   the exact DDL of a fresh table, create its indexes and store the
   definitions.
4. Give the backup its name, then commit. A commit thus always has its
   backup. A failure before the commit leaves none. A kill between the two
   leaves a named backup of the unchanged database.

At `COMMIT` SQLite can still write `new`, after `main` is durable. So each
error of the `COMMIT` of a migration is an unknown outcome, and the backup
stays.

A rebuilt table that had rows and keeps none of their ids is refused
without `--empty`. An `INSERT` without `id` would give each row a new one.
`--check` does all but the backup and the commit. `DETACH` follows every
outcome; if it fails, storage ends.

Each DDL is followed by `registry.invalidate()`, so all watches start
again. A trigger of change capture cannot be dropped after its table is
gone, so the write connection of transactions removes its triggers before
the job.

After a commit the broker ends the connections of the services with a
changed table which are not ready. The service host starts a service again
when such a connection ends.

## Tables with a source

A table can get its rows from outside of the database: from files, a network
service or another program. Its service gives `table()` a `source` with a
`start(rows, signal)` function (`webview/app/tools/rows.ts`). The table is a
normal SQLite table with a copy of the outside data, not a SQLite virtual
table. Thus indexes, joins and incremental watches work as for each other
table. SQLite scans a virtual table synchronously, and it allows no trigger
for change capture on one. When the service does not run, a read gives the
last copy.

Such a table can declare its own `id`, a required string such as a file
path. A reference to it is a `str()`. Without an own `id` it has the usual
row id.

The operation `rows` of the service that owns the table writes what comes
from outside. SQL writes take another path ("SQL writes to such a table").
SQLite asks the authorizer when it compiles a statement, so the broker
compiles the statements of `rows` for each operation and keeps them in no
statement cache. SQL of an app with the same text is still a SQL write, and
goes to the source first.

`rows` first deletes by `id` and then inserts or updates by `id`, in one
write. The update has a condition that leaves an equal row alone, so such a
row causes no change for a watch. The change capture is the one of each
other write.

`put` and `delete` send one operation if it fits into one frame, and a
transaction of parts if not. `replace` is always one transaction. In it, the
client reads the ids of the table, deletes those that are not in the new set
and then puts the rows. So a watch never shows a part of a `replace`. The
calls of one table run one after the other, in the order in which the source
made them. The client encodes the rows at the call, so a later change of a
row object by the source has no effect. One row must fit into one frame, and
an `id` has at most 128 KiB, because a page of ids must fit into one result.

With a unique index, the order of the rows can refuse a valid set, for
example when two rows swap a value. After a conflict the client thus tries
once more. It first deletes the rows with the ids of a `put`, or all rows of
the table for a `replace`, and then puts the new ones. The net change of
such a row is still only its difference.

The host starts the sources after the tables and tools exist, and before
`start()` of the service. Readiness does not wait for a source: until the
first `replace` ends, the table has the last copy. A source that returns has
done its work. One that throws stops only its own service, which starts
again with the wait times of a lost connection. At the stop the signal
aborts. If a source does not end in time, its service stays stopped until
the dashboard starts again.

`define` refuses to add `source` to a stored table or to remove it, because
the first `replace` deletes each row that is not outside. `koapp migrate`
makes this change. It needs `--empty` if the SQL keeps no row of the old
table. A table that had a source and keeps it does not need `--empty`,
because the source fills it again.

### SQL writes to such a table

A source with a `write(changes, signal)` function accepts SQL writes. The
outside gets the change first, and the table only after that:

1. The statements run in a write transaction of the storage process. Their
   results, also those of `RETURNING`, wait there.
2. Before the commit, the broker computes the net change of each source
   table: one entry for each id, with the row before and after. Rows that are
   equal in both are left out. If nothing changed, no `write` runs.
3. The service that owns the table gets the change. The transaction stays
   open and keeps the write lock, but the storage thread is free and reads
   go on.
4. If `write` returns, the transaction commits and the caller gets its
   result. If it throws, the transaction rolls back and the caller gets the
   message as `refused`.

The authorizer finds such a write when SQLite compiles the statement, and
the statement stops before its first step. Thus no cached fact about a text
can let it pass on the usual path. The change does not come from the images
of the change capture, because that drops them under memory pressure. The
capture gives only the ids. The rows come from the open transaction and from
a connection that sees the last commit. If the ids are dropped too, the
broker compares all ids.

Each transaction has one `write` for each table, in name order, also when a
tool joined it. `write` does not get the caller, because the same row must
give the same file. The change of one table must fit into one frame. SQL
writes to a source table and `rows` cannot be in one transaction.

Until the commit, all reads see the old rows. A read that the caller starts
without waiting for its write can thus also see them, as with `transact()`.

`write` cannot use the database, and each call in it fails at once: it would
wait for the lock that its own caller holds. One such wait stays possible in
the code of an app: `write` waits for a lock of the service, and the holder
of this lock waits for `rows`. The rule for a silent transaction ends it:
when another job waits for the write lock, a `write` has 10 seconds. There
is no other time limit.

The event for `write` has a place of its own in the broker and in the
client. All calls of a service can wait for the write lock, and the writer
which holds it must still get through.

A table takes SQL writes after its first `replace`, or after `start()`
returned and its calls ended. Before that the copy can be old. When the
service does not run, its tables are read-only. The definition does not say
if a source has `write`; the service itself refuses when it has none. So a
change of this needs no migration.

After the service has the change, a cancel or a lost connection of the
caller has no effect, because a stop would leave the outside changed. The
outside can still be ahead of the table: the commit fails, the 10 seconds
end, or the `write` of a second table throws. The broker then ends the
connection of each service that wrote or was still writing, after the reply
to the caller. The host starts it again, and `start` reads all. A service
whose `write` only threw does not start again. A `write` that throws must
thus leave the outside as it was, or the source must see its own change, as
a source that watches files does, and bring it into the table with `rows`.

The stop of a service waits for a `write` that runs, so that the next
`start` does not read while the old service still writes. A `write` that
comes after the stop began is refused.

## Table functions

A table function gives a query the rows that a service returns for some
arguments, such as `"github.issues"('open', $1)`. It is for data that is too
large to copy. Nothing of it is stored but its definition: a `Definition`
with `args`, whose schema is the output. Functions and tables have one name
space and one limit for their number.

SQLite reads a virtual table synchronously, and no thread, lock or snapshot
can wait for a service. So a query with a function runs more than once:

1. Each function is an eponymous virtual table on each connection that runs
   SQL of an app. The query starts as each other one.
2. SQLite gives the arguments to the module. If the job has the rows of this
   call, the query reads them.
3. If not, the statement stops and its transaction rolls back. The job
   leaves its thread and waits in the relay, without a lock or a snapshot.
4. The service gets the event `fetch` and calls `run`. The job gets the rows
   and runs again from its start.

Each run finds one call, so the different calls of one query go one after
the other. Equal calls are one call. Each call gives one result to a query,
and a call that SQLite does not reach is not made. A write works in the same
way, because it stops before the commit.

The arguments must be values or parameters. With a column as an argument,
SQLite could call the function once for each row of another table. The
broker looks for this in the text, but it takes the values of a call only
from SQLite. So an error in this check cannot give wrong rows. The arguments
of one call must fit into one frame. Two calls are
equal if their values are equal without a conversion: `1` and `1.0` are two
calls. A missing argument and NULL are the same.

The columns of the arguments are hidden, have numbers as names, and the
authorizer refuses them in the SQL. It does not see a join with `USING`, so
the check of the text refuses a number as a name there. The module tells SQLite not to compare
the arguments again. SQLite obeys this only for the first 16 conditions.
After that, NULL would not be equal to NULL and the result would be empty,
so the module refuses such a call.

The SDK checks the arguments against `input` and the rows against `output`.
The broker checks only that the rows fit the columns. The rows of a job
belong to its definition: after a change of the function they do not match,
and the job makes the call again. They go away with the job. The rows of one
call must fit into one frame, and those of all jobs into 64 MiB. Above this
a query gets `busy`.

`run` cannot use the database or call a tool, and a fetch has no part in the
limits of the tool calls. So a tool can read a function of its own service,
also when all places of the service are in use. One service gets at most 8
fetches at a time, and more wait. `run` has no time limit, because nothing
waits for it but its query. Its signal aborts when the query ends.

A transaction that is open keeps its lock or snapshot, so a function is
refused in `transact()` and in a tool that joined a transaction. A batch is
permitted, because its transaction starts again with the rows.

A service sends its complete set of functions at each start, also an empty
one. An equal set writes nothing. A change writes only the definitions,
which is no DDL, so the broker adds one to the schema version and each
connection reads the schema again. SQLite has no safe call that removes a
module, so a module that refuses takes the place of a removed function. The
functions of a service that does not run stay defined, and a query gets
`unavailable`, as there is no last copy.

### Live queries over a function

A `Next` of a client ends after 20 seconds without a change, and `run` can
need more time. Two clients can also share one view. So the view owns each
call, not a job, and the view keeps the rows of each call. A view uses
SQLite for such a query, never a plan, and each change is a complete reset.

A commit to a table of the query runs the query again with the kept rows. It
makes no fetch. `changed()` of the service marks the calls of a function in
each view, and returns before a fetch. The SDK sends it for all functions
after each `ready`, so the broker needs no record of a start. A fetch starts
only when a client waits for the next result. Thus a client that does not
read causes no fetch, and no other mechanism holds back a service.

A view has at most one fetch at a time for each call. A mark that comes
during a fetch gives one more fetch after it, and more marks give no more.
All marked calls of a view start together, and each answer runs the query.
Two views with equal calls make two fetches, because `run` gets the caller.
A call of a job goes before the calls of views in the 8 places of a service.

The first fetch of a view waits for a service that is not ready: the start
of the service answers it. Without this a page that opens with the dashboard
would fail, and no client starts a failed watch again. A throw in the first
fetch fails the watch with its message. An error of a later fetch, of any
kind, never ends a watch of a view that has rows, also a watch that opens
then: the old rows stay and the client sees nothing. The log of the service
has the throw. The next try is at the next mark, so a table that changes
often does not send a failing service one request for each commit. Arguments
that are too large for a call are no error of a fetch but of the query: they
end the watch, as each other query that fails.

The kept rows of a call go only with the view, or when the function gets
another definition. A call that the query no longer reaches stays, or a row
that goes and comes back would cause an outside call each time. A view goes
at an unwatch, at the cancel of its first `watch`, and when its last client
disconnects. Then the signal of a running `run` aborts. The kept rows and
the arguments of the calls count in the memory of the watches, not in the
64 MiB of the jobs. Rows that do not fit there at the first fetch give
`busy`.

## Transaction callbacks

`webview/app/tools/transactions.ts` manages callback lifetimes. The
service that starts a transaction owns its commit or rollback. The
callback gets a `Transaction` handle. It cannot commit, define a
table or start a watch through that handle. When the callback returns,
the handle expires. A client made from the handle expires with it.
An abort stops the wait even if the callback does not stop.

`tx.execute` and `tx.call` of one transaction run one after the other, also
if the callback starts several at once. When the callback returns, the
owner waits for each one that the callback did not await, and then
commits. If one fails, the whole transaction fails with the first error,
also if the callback caught it or did not await it.

A tool joins the transaction of its caller if there is one, and the
outermost owner commits. Otherwise each `context.transact` starts a
transaction for that invocation and commits it when the callback ends.
Wait for one callback to finish before starting another. If the handler
returns before its callback, the call fails, and the transaction ends
before the return is sent. `context.execute` and `context.call` use an
inherited transaction, never one that the handler started.

A callback that throws rolls back its own transaction, and the handler can
catch the error. In a joined transaction it aborts the invocation and the
whole transaction, even if the handler catches the error. There are no
savepoints, because capture cannot undo a part of the recorded changes.
Rollback must not hide the original error.

`transact(work, { readOnly: true })` gives one snapshot and takes no lock.
The broker refuses a write in it. A nested write transaction in a
read-only one fails before its callback runs. In a write transaction,
both forms join.

In Node, the outer objects refuse work inside a callback: the service, the
tool context, and each client made from them. The error names the correct
form. Such a write would wait for the lock that its own caller holds.
`webview/app/tools/node-guard.ts` keeps this state in one
`AsyncLocalStorage` for all services of the process. The state closes
before the commit or rollback, so later work of the same code is accepted.
A tool handler starts outside of each callback.

A page has no `AsyncLocalStorage`. Its guard covers only the part of the
callback before its first `await`. An outer write after that waits until
the broker ends the silent transaction with `expired`. If an outer call
waited for as long as this limit, the text of the error says so. An
unrelated call that took this long gives the same text.

The invocation adapter gives the handler only `context`. It keeps
`finish` private and calls it once. A participant cannot commit the
caller's transaction.

The port must report a successful `begin` even after cancellation.
This lets the owner roll back with an independent request. If the
port cannot confirm `begin` or rollback, it must end the connection.
When the owner asks the port to commit, the port takes responsibility
for ending the transaction. If it cannot queue the commit, the port
must roll back or end the connection. Wait for the commit result even
if the caller cancels. If the outcome is unknown, the port must end
the connection. The owner never retries or sends rollback after it
hands the commit to the port.
