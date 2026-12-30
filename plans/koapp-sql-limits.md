# Limits of the SQL transport

Status: approved by @ko on 2026-12-30. This unit owns all five steps.
Step 1 is in work. Base: `ac92bd13a`.

A limit stays only if a crash, unbounded memory of a process or a wrong
result would follow without it. Such a limit comes from memory or from
SQLite, and its error names it. A limit on incremental plans only causes
a requery with SQLite.

## Why the present limits exist

- The storage process has one thread. It runs SQL, reads the link and
  handles cancels. A query thus blocks all apps and cannot be stopped.
  The 2 s and 8 s budgets hide this.
- The supervisor and the storage process share one link with one active
  job. A job that does not settle in 15 s ends the link for all apps.
- A result is one JSON frame. Each hop holds all of it, so rows, cells
  and bytes need caps.
- Fixed reserves for each connection make the counts of connections,
  requests and calls small.

The design removes these four causes. Larger constants alone would make
the blocking worse.

## Memory budgets

`P` is the physical memory, or the cgroup limit if that is lower. The
last column is for 16 GiB. A budget is an upper limit, not a reservation:
an idle broker uses little memory. The sum for one project is 27% of `P`.

| Budget | Process | Size | 16 GiB |
| --- | --- | --- | --- |
| Watch state, changes that wait for a plan, seed portions | storage | P/8 | 2 GiB |
| SQLite heap (`hard_heap_limit`), with all page caches | storage | P/16 | 1 GiB |
| Statements and parameters in transit | storage | P/32 | 512 MiB |
| Result windows | storage | P/64 | 256 MiB |
| Input buffers | supervisor | P/64 | 256 MiB |
| Output buffers | supervisor | P/64 | 256 MiB |

The SQLite heap is one limit for the process. The query of one app can
thus make the write of another app fail. Roll that write back and report
it as `busy`, which the app can retry.

## Table of limits

"None" means that the code has no such check.

### Statements and results

| Limit now | New rule | Reason |
| --- | --- | --- |
| SQL text 64 KiB | SQLite: 1,000,000,000 bytes | SQLite |
| 256 parameters, 1 MiB in total | SQLite: 32,766; bytes from the transit budget | SQLite, memory |
| 128 columns, names of 256 bytes | SQLite: 2,000; names: none | SQLite |
| `SQLITE_LIMIT_LENGTH` 16 MiB | SQLite default: 1,000,000,000 bytes for a value or row | SQLite |
| Batch: 32 statements, 8 MiB | No count; bytes from the transit budget | memory |
| 10,000 rows, 250,000 cells, 8 MiB | None. Memory is constant for each result; the rest goes to a temporary file. | Free disk space, less a reserve of 1 GiB or 5%, the larger one |
| Duplicate result column names refused | Keep | A row is an object, so a column would be lost |
| Frame 16 MiB | Frame 1 MiB, but no value has to fit in one frame | Memory for each connection |

A string in V8 holds about 2^29 characters. The SDK reports a longer
value as `limit`. The value stays usable in SQL.

### Watches

| Limit now | New rule | Reason |
| --- | --- | --- |
| 16 for each connection, 128 in total | None | |
| 16 and 128 parked `next` requests | One for each watch | A second one has no meaning |
| Retained state 256 MiB, then an error | P/8, then the plan falls back to SQLite | memory; fallback only |
| SQLite watch keeps all its rows | It keeps a SHA-256 digest of the result | Removes the memory limit |
| 10,000 changed keys, 1 MiB of row images, 8 MiB of stage work, 2 s of seeding | Keep the kind of limit. The IVM owners tune the values. | fallback only |
| Page: 3 watches, 12 for an app | None | |

A SQLite watch always sends a reset, because its keys are row positions.
The old rows serve only to detect "no change". A digest does that in
constant memory.

### Requests, calls and connections

| Limit now | New rule | Reason |
| --- | --- | --- |
| 32 operations for each connection, then an error | The SDK queues. It sends at most 1,024 data requests at a time. | |
| 256 operations in total | 16,384 open requests for each connection, then `limit` | Broker memory with a faulty client: about 8 MiB |
| 8 calls for each peer, 64 in total | Counts as an open request only | See below |
| Arguments and results 1 MiB | They use parts, as SQL values do | memory |
| 64 tools, 4 KiB of names, 1 MiB of definitions | None. The list goes in parts. One schema fits one frame. | |
| 128 connections | From the descriptor limit. Raise the soft limit at start. | descriptors |
| 8 open transactions | 64. Later ones queue. | A connection for each |
| 31 nested calls in a transaction | 256 | Endless recursion |
| Page: 4 requests, 1 MiB body | The page queues. A body uses parts. | The app permits 6 fetches |

Do not queue tool calls behind a cap. If A calls B and B calls A, the
inner call would wait for a slot that its own ancestor holds.

### Time

| Limit now | New rule | Reason |
| --- | --- | --- |
| Statement 2 s, in a transaction 8 s | None. Cancel, disconnect or stop ends it. | |
| Transaction 30 s | Roll back only if it holds the write lock, no statement of it runs for 10 s **and** another write waits. Then `expired`. | One silent app would block all writers |
| Wait for the write lock 1 s, then `busy` | Queue until cancel | |
| Broker: 10 s in the queue, 5 s for admission, 25 or 40 s for the result | None | Work queues; the heartbeat finds a hung process |
| Call 30 s, SDK timers of 50, 55 and 65 s | None. The caller uses its abort signal. | |
| Link settlement 15 and 30 s | A heartbeat each 10 s. No reply for 30 s ends the storage process. | A hung process would hang all apps |
| Output stalled for 10 s ends the connection | None for results. A stopped reader costs one window. | |
| Partial frame 10 s | 30 s, only while another connection waits for input memory | It holds a reservation |

## Threads of the storage process

| Thread | Owns | Runs |
| --- | --- | --- |
| Link | Both links, job table, queues, budgets | No SQL, so cancel and ping always work |
| Storage | Primary and transaction connections, `Registry`, all plans | Writes, `define`, catalog, transactions, plan steps, checkpoints |
| Readers | One `query_only` connection each | Reads, requeries, seed scans |

- The pool has as many readers as CPUs, at least four. They start on
  demand and end after 60 s without work. More reads queue, and services
  take turns. The last free reader takes only a job of a service without
  a running read.
- Page cache: P/64 for the primary, 16 MiB for each other connection.
- Prepare the statement on a reader and ask `readonly()`; do not look at
  the text. A statement that writes moves to the storage thread, at its
  place in the order of its connection. `define` uses the same path: it
  compares in a read and moves only for a difference. The storage thread
  compares again.
- A job starts after all earlier writes of its connection. Its snapshot
  starts after its dispatch. A read thus sees each write that the app
  awaited, also on another connection. A write does not wait for a read.
- Each job has a cancel flag, which the SQLite progress handler reads. Do
  not use `sqlite3_interrupt`: it has no effect before the statement
  starts, and a late call can stop the next job of that connection. A
  write that stops before `COMMIT` rolls back and is `cancelled`. After
  `COMMIT` starts, the real result counts.

A long write still blocks other writes, transactions and plan steps. It
does not block reads, cancel or ping.

**Write lock.** The storage thread never waits inside SQLite. The
transaction that holds the lock runs on the same thread, so both would
wait forever. All its connections have a busy timeout of 0, which also
makes a hidden wait visible in tests.

`transact()` takes the lock at its start (`BEGIN IMMEDIATE`). Change this
only after the "has written" flag of broker-core-mgr is merged: until then
capture reads the held lock as a write and resets all watches. With the
lock, it never fails because another transaction committed after its first read.
The scheduler knows the holder. While there is one, no other write and no
other `transact()` starts. One queue in order of arrival holds everything
that needs the lock: writes, batches, `define`, `transact()`, enrollment,
authentication and tool registration. A job waits before it takes a slot
or a connection, and the time of a transaction starts at `begun`. Thus a
busy app does not make the start of another app fail.

Roll the holder back with `expired` after 10 s of silence. Count from the
later of two moments: the end of its last statement, and the moment when
the first job began to wait for the lock. A running statement is not
silence. `SQLITE_BUSY` and `SQLITE_BUSY_SNAPSHOT` are then faults of the
broker.

`transact({ readOnly: true }, fn)` has one snapshot and no lock, and
refuses a write. Its connection belongs to the transaction, not to a
reader thread. Any free reader runs each statement with it, so an idle
transaction holds no reader. A write in it gives `refused` with a text
that names `readOnly`, and a nested write `transact()` fails at once. A
nested `transact({ readOnly: true })` in a write transaction joins it and
sees its writes. The snapshot of an idle read-only transaction stops
`RESTART`: above 256 MiB of WAL, end one that ran no statement for 10 s,
with `expired`.

**Transactions in the SDK.** Inside the callback of `transact()`, the
outer objects refuse `execute`, `transact`, `call` and `watch` at once:
"Use tx.execute inside transact()". Without this, such a write waits for
its own transaction. The outer objects are the service, `ctx`, and each
proxy that `client<T>()` made before the callback.

- `AsyncLocalStorage` holds a transaction object with an `open` flag. The
  flag ends before the SDK sends commit or rollback. Refuse only while it
  is open: work that continues after the transaction is accepted again.
- The handler of a tool call starts with an empty store. Otherwise a call
  in the same process refuses the correct `ctx` calls of the handler.
- A page has no `AsyncLocalStorage`, and the store does not pass to
  another process. There the 10 s rule applies, and the text of `expired`
  gives the same hint. The wire does not change for this.

`ctx.transact()` commits when its callback ends, if the tool did not
inherit a transaction. Else it joins the inherited one, and the outermost
owner commits. After the callback, `ctx.execute` and `ctx.call` do not
carry the ended handle; with an inherited transaction they use that one.

- One invocation can thus begin several transactions, one after the
  other. The broker must remove its limit of one `begin` for each
  invocation (`call.began` in `tools/invoke.rs`) and allow one at a time.
- A callback that throws rolls back its own transaction. In an inherited
  one it aborts the invocation and everything rolls back, also when the
  outer callback catches the error, as today. There are no savepoints:
  capture cannot undo a part of the recorded changes.
- A tool that must undo everything puts all its work into one callback. A
  result that fails validation after the callback does not undo the
  commit. Document this.

**Checkpoints.** Only the storage thread checkpoints, as its own job
between other jobs. With more than 1,000 pages in the WAL, run it when no
other job waits; above 16,384 pages (64 MiB), run it also when jobs wait.
A commit of 512 rows with random keys and one index writes 1,100 to 1,450
pages, so a checkpoint after each such commit would delay the next one. All connections have `wal_autocheckpoint=0`, and to
close a reader does not checkpoint. `RESTART` waits for readers and for a
transaction. Run it only when none is open, else `PASSIVE`, and read the
busy column of the result: the statement itself succeeds. Overlapping
reads can prevent `RESTART` forever. Above 256 MiB, hold back new reads
for at most 1 s to make such a moment. If a running read is already older
than 1 s, do not hold others back: try again when it ends.

A read of an hour with steady writes makes the WAL file grow without a
bound. Above 4 GiB, stop the seeds that hold an old snapshot and queue
them again. Stop a plain read or a read-only transaction only when free
disk space falls below the reserve: the oldest one first, with `limit`.

The upgrade of SQLite to 3.51.3 or later, which ivm-workloads-mgr does,
corrects the WAL-reset bug. Step 1 lands after it.

### Exact start of a watch

No other program writes the database. The project lock is the guard, so
there is no check of `data_version`.

Changes will carry old and new values. A change that is already in the
snapshot would then count twice, with a wrong result and no error.

1. The capture of the columns of a watch is on from its request.
2. The storage thread gives the read to a free reader and waits for its
   acknowledgement after `BEGIN` and one read of the database. No commit
   can run between. If no reader is free, the watch queues and commits
   continue. Without an acknowledgement in 100 ms, retire that reader and
   queue the watch again.
3. Start to stage changes at the acknowledgement. Drop earlier ones.
4. `COMMIT` and its publication are one step, before the next job and
   before the reply. An unknown outcome, a definition and a new owner
   publish a reset.
5. A change names the columns that its transaction recorded. A view that
   needs another column treats each key of that table as unknown.
6. A reset, or an unknown key of a table without rows in the plan, stops
   a running seed. Queue it again and count it in `WatchStats`.

The reader sends `Start { columns, sources }`, `Rows` portions of 256 KiB
and `End { rows }` or `Failed` through a bounded channel. One row has no
limit. For a plan, one snapshot serves the query for the client, the
scans and a second run of the query, which accepts the plan row by row.
The storage thread applies a portion in slices of a few ms between other
jobs, with a minimum share. A SQLite watch publishes its snapshot and
then does one requery for all changes since the start.

If waiting changes do not fit the budget, drop the row images first, then
the keys of the largest table.

## A result larger than one frame

One scheme serves results, resets, patches, statements and arguments:

```
{"type":"part","id":7,"part":{"type":"rows","statement":0,"columns":[…],"rows":[…]}}
{"type":"part","id":7,"part":{"type":"text","value":"…"}}
{"type":"data","id":7,"outcome":{…}}      the last frame, as today
```

- A part extends the list that the last frame ends. A small result is
  one frame with the present shape. The first part has the columns, so
  the SDK converts rows as they arrive.
- The sender ends a part at 256 KiB. A longer text goes in `text` parts,
  and its cell is `{"type":"parts","count":n}`.
- Parts of different requests alternate on a connection.
- Only the last frame makes a result valid. An error can come instead of
  it. The SDK then drops the parts. It never shows a partial result.
- The SDK API does not change.

**Order.** The last frame has the number of parts, and the receiver
compares it. A newer version of a watch cannot start between the frames
of an older one, because each watch has one open request.

**Flow control.** On the shared link, each result has its own credit of
1 MiB. The supervisor gives credit only if the output of that peer has
room. The link thread sends one frame of each result in turn. Control
records go before parts. On the app's socket, the broker also takes the
requests in turn, and the backpressure of the socket is sufficient,
because the SDK always reads.

**Watch results.** The storage thread cuts one portion in each turn into
the window or the file, at its own speed and not at the speed of the
client. The view keeps its version until the last cut. Members of one
view can share the file.

**Large requests.** A request over 256 KiB first sends its size. The
broker reserves the full size and replies `send`; until then the request
waits in a queue. The reservation is complete or absent, so two half
uploads cannot block each other. A size above the budget gets `limit`.

**Dispatch.** Several jobs can be prepared at once. The byte `+` becomes
`{"type":"go","sequence":n}`. The supervisor still checks the lease and
the ticket immediately before it sends that record. `-` and `!` go away.

## Cost of a slow reader

The read never waits for the client. The result goes to a 1 MiB window
and the rest to an unlinked temporary file in `.koapp`. A slow client thus
holds no reader and no snapshot, and needs no deadline. A write with
a result needs the same store, because its rows cannot leave before
`COMMIT`.

| Place | Cost |
| --- | --- |
| Storage process | At most 1 MiB for each open result. Zero if the window budget is used: then all goes to the file. |
| Disk | The rest of the result, until the client reads it or disconnects |
| Supervisor | At most 2 MiB for each connection |
| Watches | One update for each watch. The next one starts on demand, so changes merge. |

A write with a result writes the file before `COMMIT`. A full disk thus
rolls the write back. The app still holds its complete result; that is
the promise of the API.

A long read stops the reset of the WAL file. The file grows with the
writes, which costs disk space and makes later reads slower. After the
last old reader ends, a checkpoint copies all pages and the next write
starts at the head of the file again. See "Checkpoints". Set
`journal_size_limit`, so that the file also shrinks then.

## Page with 100 watches

A page can have 6 fetches at a time, so one request for each watch
cannot work. All watches of a document use one `EventSource` with tagged
records. The app server sends the next update of a watch only after the
stream accepted the last one.

## Errors

| Kind | When | Message has |
| --- | --- | --- |
| `limit` (new) | A budget, a SQLite limit, a full disk, too many open requests | The limit, its value and the size of the request |
| `expired` (new) | The broker ended a silent transaction | The idle time and that nothing was saved |
| `busy` | No SQLite heap for a write | That a retry can succeed |
| `cancelled` | The app stopped the job before it had an effect | |
| `invalid`, `conflict` | An error in the statement or a constraint | See below |
| `refused` | The authorizer denied it | What is not permitted, for example "function load_extension is not available" |
| `unknown_outcome` | The storage process ended after `COMMIT` started | |

An error of a statement has the text of SQLite. If SQLite gives an
offset, add the line, the column and the token. For a `CHECK`, name the
table and the column: `define` gives each constraint the name
`table.column`, which SQLite then puts in its text. A batch adds the index
of the statement. An error of the storage itself keeps a fixed text,
because it can contain a path.

A full queue is not an error. A limit on an incremental plan is not an
error; `WatchStats` counts it.

## Build of the broker for Linux

It is not part of this plan: it comes with the release packaging.
`make build-linux` does not build `ko_app_broker`, whose SQLite needs a C
compiler for the target. This worked on 2026-12-30 with the installed `zig`,
for clippy, the build and the test build; no test ran on Linux. `cc` is a
script that removes each `--target=` argument, which `zig` does not accept
in this form, and then runs `zig cc -target aarch64-linux-musl "$@"`. `ar`
is a script that runs `zig ar "$@"`. Give them to `make cargo` as
`CC_aarch64_unknown_linux_musl` and `AR_aarch64_unknown_linux_musl`, with
`ARGS='build -p ko_app_broker -p ko_sys --target
aarch64-unknown-linux-musl'`.

## Order of work

1. Link thread, read pool, checkpoints, cancel flag, several jobs on the
   link, ping, text of errors. Remove the time limits. Apart from the
   error text and `expired`, the wire to the apps does not change.
   - 1a, 1b: done. Cancel flag, scheduler, link thread, several jobs on
     the link, `go`, ping, cancel of a running job.
   - 1c, readers and checkpoints; no time limits for statements outside of
     transactions. It merges after the upgrade of SQLite. It comes before
     1d: without readers, each plain read and each watch would wait for the
     write lock of an open transaction.
     A statement reports after its prepare, before its first step, if it
     only reads. A batch only reads if each of its statements does.
     `changes()`, `total_changes()` and `last_insert_rowid()` are values of
     one connection. They work as in SQLite inside a batch and
     `transact()`. A single `execute` outside of them and a watch refuse
     them, because the value would be wrong without an error. The error
     names `transact()` and `RETURNING`. `changes()` and
     `last_insert_rowid()` are also refused before the first write
     statement of the batch or transaction, because the value then comes
     from another app. A write statement is one whose `readonly()` is
     false, also if it changes no row. `total_changes()` has no such rule:
     an app uses it as a difference. The authorizer finds the names, but
     not in a trigger of the change capture. Test all three with an active
     watch against a plain connection. If the capture or the broker changes
     a value and it cannot be restored cheaply, refuse that function.
   - 1d, the queue for write transactions, `expired`, `readOnly`, and the
     SDK. No time limits for transactions and calls. A transaction that
     waits for the lock must not end by a timer of Tools or of the SDK.
   - 1e, the text of SQL errors on the wire. `define` already names each
     `CHECK` `service.table.field`. The name gives the field, not the rule
     that failed. A table name contains a dot, so split from the right.
     For a refused row id, broker-storage-mgr supplies one call that
     returns the finished text.
2. Exact start, seeds in portions, watch counts. ivm-sql-mgr builds the
   registry side, broker-core-mgr the old values and the recorded columns.
3. Parts, windows and temporary files. Remove the row, cell and value
   limits. Set the SQLite limits. Digest for SQLite watches: hash column
   names, types, lengths and values. A second member needs a new query.
   A full disk in a statement is `busy` since 1c. In a `COMMIT`, in the
   service catalog or in the tool catalog it still ends the process: make
   it an error of the job there too, if SQLite confirms the rollback.
4. Requests, calls, tools and connections. SDK queue.
   Give each service a share of the request memory of the link (`HELD`):
   eight endless reads with batches of 8 MiB now stop the requests of all
   apps.
5. Page stream and page queue.

Move the lasting parts of this plan to `docs/` when a step lands.

Tests for each step, with a failure before the change:

- A read of 10 s runs while other apps read, write and cancel.
- A cancel of a long write, also `CREATE INDEX`, rolls back completely and
  the connection stays usable. Ping works during that write.
- A silent transaction with the write lock, with and without a waiter.
- Two transactions read and then write at the same time. Both succeed.
- In a callback, each outer object refuses at once, also from the realm of
  a service module. Work that continues after the end is accepted.
- Two `ctx.transact()` calls make two commits, and an error in the second
  keeps the first. In an inherited transaction nothing stays.
- Todo to Calendar: an abort or an SQL error leaves both tables empty.
- A transaction that only reads publishes no change.
- A holder that was silent for a minute is not rolled back at the moment
  when the first writer arrives, and not while its statement runs.
- An enrollment waits for a long transaction and then succeeds.
- More idle read-only transactions than readers do not stop a plain read.
- `RESTART` beside an open read or transaction does not wait. A read
  older than 1 s does not hold back others.
- A commit between the request, the acknowledgement and the end of a seed
  counts exactly once.
- An endless recursive `SELECT` stops at the free-disk reserve.
- A result of 1,000,000 rows goes to a client that stops. The memory of
  both processes stays below the window. Other apps continue.
- A read fails after its first part. The app sees only the error.
- 1,000 watches on one connection; 100 on a page.
- 32,766 parameters, 2,000 columns, a value of 100 MiB, a batch of
  10,000 statements.
- A full disk and a full heap give `limit`, and the process continues.

## Not verified

- The heap limits must give a clean error through `rusqlite` on each
  path, also in the private connections of the evaluators, where no
  memory must cause a fallback of the plan.
- `Files::verify` needs `&mut self` now. The threads need a shared form.
- How fast the progress handler sees a cancel in the sort of a
  `CREATE INDEX`.
- The speed of 100 watches on one `EventSource` in WebKit.
