# Shared query watches

The storage child owns one registry for one database connection. A
registry cannot survive a reopen. Read watch results only on that
connection. Never pass a transaction from a second connection, even if
it opens the same database. A second connection can supply only the
changes that it captured and committed. The database UUID check rejects
a different database. It cannot detect a second connection to the same
database.
`ko_app_broker/src/storage/watch.rs`
defines its transaction interface. The registry does not wait for a
change or keep transport requests. The caller must authenticate the
service and supply a fresh peer generation for each connection.

## Who can read a result

A token identifies one subscription, not a permission to read it. Each
operation must match the peer that opened the subscription. A new
connection for the same service cannot use the old connection's tokens.
On disconnect, retire the peer. Remove a shared view when its last
subscriber leaves. Admit at most 16,384 subscriptions per peer. This is
only a guard against a faulty client: the memory budget is the limit.

The views and the open recordings of changes share one memory budget:
an eighth of the memory of the host or of its cgroup, but at least 64
MiB (`ko_app_broker/src/storage/sql/capture/allowance.rs`).
A part of it, 1/16 but at least 16 MiB, is only for recordings. Without
this part, views that fill the budget would make each recording lose
its keys, and each commit would rebuild the views. A recording can use
all that the views leave free, but it never takes memory from a view.
The limit for views does not count open recordings: a large transaction
must not make another view fail. The sum can thus exceed the budget
until the open transactions end.

Share a result only within the same database, schema and authority, for
the exact query text and typed arguments. In particular, a boolean and
an integer are different arguments. Compare real arguments by their
bits. A new subscriber gets the current result, including an empty one.
Do not use the first subscriber's original snapshot.

## The transaction boundary

Verify the database identity and SQLite's schema version inside a
pinned transaction. Invalidate all views after a schema change, a
commit with an unknown outcome or a storage error.

No other program writes the database. The broker holds the project
lock, and its storage child makes every commit. The registry does not
look for commits that it did not get. Each commit in the child must
thus be one of these:

- A write by service SQL. It supplies its captured changes, or it
  invalidates all views if capture did not cover the whole transaction.
- A definition. It invalidates all views.
- A catalog change. An SQLite authorizer refuses a write to any table
  other than the service and tool catalogs.
- A read. The child checks before commit that it did not write.

One storage thread runs all writes, all commits and all calls of the
registry. It gives the changes of a commit to the registry before it
starts the next job. Read threads run plain reads and the queries of the
watches on `query_only` connections and do not touch the registry. SQLite permits one writer
at a time and refuses a write from an old snapshot. The registry thus
gets the changes in commit order, also when commits come from different
connections.

For writes use the capture rules in
[Service SQL in storage](design-node-app.md#change-capture).
The worker selects projected Rust capture for a watched statement,
batch or explicit transaction. The recorder needs only keys for sources
with no live incremental plan. A write with no subscriptions needs
neither capture nor sampling.
Publish the changed keys only after the outer transaction commits.
Never publish a rolled-back batch. A failure to maintain a view cannot
turn a committed write into a failed write.

A view collects changed primary keys for its source tables until the
next read. A key need occur only once: the maintained state has the old
row and the new snapshot supplies the final row. A missing row is a
deletion. A move needs both keys. A self-join needs the changes at both
logical inputs. If the keys exceed the budget, discard the list and
rebuild instead. If a commit reports that all rows of a table can have
changed, rebuild only the views that read this table. The memory budget
is the only limit on the keys. They can exceed the limit for views by
1/64, so that a plan at that limit does not lose its state with each
small commit. A slow reader does not need a log of commits.

If more than 4,096 keys changed, and more than a third of the rows that
the plan holds, seed the plan again instead of a step.

## Capturing projected rows

Before the first captured statement, `Registry::capture_projection` supplies
the union of the columns that live incremental plans need. A physical
table occurs once. The columns include the primary key and any values
used only for a filter, join, group or sort. A self-join can need
different columns on its two inputs. A SQLite-only view needs no
projected values, but its source changes still matter.

`Registry::commit` gets the changes of each table: its changed keys,
the recorded columns and, for each key, the row before and after the
transaction. The changed keys are authoritative, and the rows are
optional. A table that is not listed did not change. Pass the changes
only after a successful commit. Two commits can record different
columns. Convert their rows to the columns of the view before you
combine them. The registry now uses only the row after the
transaction. It reads a key without one from SQLite.

This path requires a capture that can prove the final value for each
key. In particular, if a statement can roll back to a savepoint without
discarding the corresponding callback records, use the transactional
key log instead. Never infer a final value from an unordered event list.
A primary key change removes the old key and sets the new one. A
replacement can delete more than one row before the final insertion.

For each key, distinguish a missing image, a known deletion and a row
that contains SQL nulls. A later change replaces the earlier image,
even when only a key is available. If an image is missing, incompatible
or too large, read the current row by key in the next snapshot. If key
coverage is uncertain, rebuild instead. Charge the projected rows
against the registry budget. If they do not fit, drop them before any
key. If a dirty input lacks an image, probe only that key for the
logical input that needs it. Keep the valid images for other keys.
Charge each view only for the values it retains, not for the wider
projection that other views need.

Refresh only on demand. Check the snapshot even when all images are
available. In that case the incremental step needs no source query.
Apply the changes to all logical inputs in one step. The output version
does not advance for a change that leaves the result and identities
unchanged.

## Choosing the result

Execute the authorized watch query in SQLite. This supplies the columns,
source tables and authoritative result. On the same snapshot, try to
seed the [incremental operators](design-ivm-engine.md) for a supported
plan. Use only the approved schema to generate source reads. Keep the
SQLite authorizer active during preparation and execution. Compare the
ordered, typed result with SQLite before using the plan.

The values must be equal, with one exception. SQLite rounds a sum of
`REAL` values in scan order, so its last digits can differ from those of
the engine. Accept a relative difference of up to 1e-12 for the output
columns that are such sums, or averages and totals made from them. This
is far above the usual rounding error of a few units in the last place.
A larger difference selects SQLite. An average or a total of integers
must be equal.

A value that is this close to a `HAVING` limit, or to another such value
in `ORDER BY`, can show, hide or order a row differently from a direct
query. This is an accepted difference, also at the edge of a window. If
the rows are not equal, and only then, compare them again with such a
value as undecided:

- A group whose `HAVING` result is undecided can be present or absent.
  Each other group must be as in the plan.
- Two rows can have either order if the first term that can decide it
  is undecided. Equal sums are also undecided, because SQLite can round
  them differently and then does not read the next term. Each other pair
  must have the order of the plan.
- With `LIMIT` or `OFFSET`, a row can be in or out of the window only if
  undecided rows can move it across the edge.

If this comparison accepts the plan, publish the rows of the plan, not
those of SQLite. Each other difference selects SQLite. Later results are
not compared.

The incremental path is the default when these checks pass. The query
goes through three forms in `ko_app_broker/src/ivm_plan/`:

1. `syntax.rs` reads the text and `resolve.rs` binds each name to a
   column of the approved schema. They decline what they do not know.
2. `logical.rs` is the result: a list of nodes (scan, filter, join,
   aggregate, map, distinct) in which each node names its inputs by
   position, and one sink with the output names, the order and the
   window.
3. `execute/` compiles that list to a second list of nodes that hold
   state. A filter becomes a part of the node that reads its rows. A
   filter that needs all inputs, such as an `OR` over two tables, runs
   after the last join. The selected columns of a grouped query are a
   part of the aggregate. An inner join of two inputs also holds the
   aggregate or the projection that reads it, and gives each pair to it
   without storing the pair. The compiler declines a list if this would
   change the result.

One step takes the changes of one refresh for all sources. Each node
reads the complete delta of its inputs once and gives its own delta, and
the sink turns the last one into edits. A step takes the plan by value.
After an error the plan is gone, because its nodes can hold a part of
the step.

The compiler accepts a subset of SQL:

- Use ASCII identifiers and double quotes around a dotted table name. A query can include `--`
  line comments, `/* ... */` block comments and a trailing semicolon.
- Use a single `SELECT`. Each `JOIN` or
  `INNER JOIN` adds one table. At most one join can be `LEFT JOIN` or
  `LEFT OUTER JOIN`. Each `ON` clause must compare one qualified column
  from the new table with one from an earlier input. Use equality and
  the same column kind. Give the inputs different names. A self-join
  needs aliases.
- Select columns, `*`, `alias.*`, `COUNT(*)`, `COUNT(column)`,
  `SUM(column)`, `AVG(column)`, `TOTAL(column)`, `MIN(column)` or
  `MAX(column)`. Expand `*` in source order. Within each source, use the
  order of the columns in the verified SQLite table. A sum, an average
  or a total needs an integer or `REAL` column. An average and a total
  are always real. Without non-null values, a sum and an average are
  `NULL` and a total is `0.0`. A minimum or maximum needs a text,
  integer or `REAL` column. A query can combine several aggregates. An
  aggregate with `DISTINCT` uses SQLite. Use `AS` for aliases. With
  grouping, select only group columns and aggregates. A global aggregate
  has at most one row. `DISTINCT` applies only to a projection without
  grouping or aggregates.
- Combine `WHERE` terms with `AND`, `OR` and up to 1,000 levels of
  parentheses, which is the limit of SQLite. Compare a column to a value with `=`, `==`, `!=`, `<>`,
  `<`, `<=`, `>` or `>=`. A term can also test `IS NULL`, `IS NOT NULL`
  or `IN` with a list of values. Use typed parameters, signed decimal
  numbers, single-quoted text, `TRUE`, `FALSE` or `NULL`. Write two
  single quotes for a quote inside a text literal. A number with a
  fraction or an exponent can have up to 15 significant digits and a
  power of ten from -10 to 19 after the digits become one integer.
  Beyond these limits Rust and SQLite can read different values, because
  SQLite does not always round to the nearest one. Other forms use
  SQLite. A parameter has no such limit. An integer and a real compare
  by exact value. Other non-null values must match the column kind.
  Other conversions and general negation use SQLite.
- With grouping or an aggregate output, `HAVING` accepts the same terms
  as `WHERE`. A term can test a group column, an aggregate or an alias
  of one. The aggregate need not be in the output. Compare counts,
  sums, averages and totals only with numbers or `NULL`. A minimum or
  maximum has the kind of its column. If a name is both a source column
  and the alias of a different output, the query uses SQLite. Groups
  that `HAVING` hides still count against the state limits.
- `ORDER BY` can use source columns, group columns, aggregates and
  their aliases. An aggregate need not be in the output. Terms can
  specify direction and null placement. For `DISTINCT`, each order
  column must be a selected column. The order need not be total, and a
  query needs no `ORDER BY`. [Tied rows](#tied-rows) tells which rows
  the plan then shows.
- Use `LIMIT` with an optional `OFFSET`. Supply integers from 0 as
  constants or parameters. In `LIMIT offset, count`, the offset comes
  first. Bind `?` parameters in the order they occur: `WHERE`,
  `HAVING`, then the window. The plan keeps the entire ordered result
  in the watch memory. The limits of a result count only the visible
  rows.

These are eligibility conditions, not a second SQL dialect for clients.
The compiler can decline a query, for example if names are ambiguous,
or the database encoding is not UTF-8.
The worker does not infer a plan from an example query or accept a
client request to force one.

An unsupported plan uses the shared SQLite result. Rerun the query on a
relevant change and compare the rows before publishing a new version.
If incremental processing fails, discard the plan and use SQLite on the
same snapshot. [Seeds, work and the return to a plan](#seeds-work-and-the-return-to-a-plan)
says when the view gets a plan again. A failure can come from a value,
for example a `REAL` value of negative zero in any
source column of the plan, because the engine tells it from zero and SQL
does not. It also includes a value of 2^960 or more, positive or
negative, in a sum, an average or a total of `REAL` values. Below that
limit no scan order can overflow. If the result in SQLite is infinite,
storage refuses it, and the watch ends with an error. The application
can open it again when the data allow a finite result. Do not use this
recovery path to hide a storage integrity or authorization failure.
Keep statement errors separate from failures to check the schema or the
database identity. Report a busy database or an interrupted read as
such, including during projection reads. Do not send a result before the
checked read transaction succeeds. If the read transaction fails after a
registry operation, invalidate the registry. Release any new
subscription that the caller did not receive. Handle a `WatchError` as a
failed operation, not a successful transaction with an error as its
return value.

## Tied rows

Rows are tied if all terms of `ORDER BY` are equal. SQL gives them no
order, so each order is a valid result, also at an edge of a window.
Without `ORDER BY`, all rows are tied.

If the order is not total, the compiler adds hidden last terms, in
ascending order:

| Query | Hidden terms |
| --- | --- |
| Projection | The primary keys of all inputs |
| Grouping | The group columns |
| `DISTINCT` | The selected columns |

Each row thus has one place, which does not depend on the order of the
seed. The hidden terms are part of the identity of a row, but not of the
output. If the order is already total, there are no hidden terms: the
sort values and the visible cells alone are the identity. A row then
keeps its key even if another joined row now supplies the same cells. A change to a tied row outside the window changes nothing for
the client and gives no new version.

The plan and SQLite can show different tied rows. Compare the first
result of a plan as follows, and use SQLite if it fails:

1. The numbers of visible rows must be equal.
2. A tie group that the window shows completely must have the same rows,
   with the same number of each, at the same positions.
3. An edge of the window can cut a tie group. If its visible rows
   differ, run the authorized statement without its window on the same
   snapshot. Each visible row of the plan must be a different row of
   that group. Read the rows one by one without the limits of a result,
   and stop as soon as each row is found.
4. If this fails and a sum of `REAL` values decides the place of a row
   or whether `HAVING` shows it, compare again with the tolerance for
   such sums. `WatchStats::near_ties` counts only this case.

To remove the window, replace a limit `v` with `-1-0*(v)` and an offset
`v` with `0*(v)`, so that the parameters stay the same.

When a view changes between a plan and SQLite, it can show other tied
rows. An application that needs a certain order must add a unique column
to `ORDER BY`.

## Seeds, work and the return to a plan

A plan has no limit on the number of rows that it reads or joins. Its
limits are memory, work and time.

A seed takes the rows in portions of at most 4,096 rows or 1 MiB. The
rows can come in any order. If a join looks up one side by its primary
key, that side comes first. Otherwise a late row could join a very large
number of rows in one portion. A seed publishes nothing and checks no
result limit before its last portion.

A ledger estimates the work of each portion and step. A portion can use
the watch memory. If it used more than 64 MiB, the next portion has half
as many rows. A step can use four times the work of its seed, scaled by
the present number of rows, because a change of all rows costs about
twice a seed. Each limit is at least 64 MiB, and that of a step is at
most the watch memory.

A rebuild and a refresh have 1 second, which includes the SQLite query
of a rebuild. A refresh whose step fails shares this time with its
rebuild. The storage worker ends a watch job after 2 seconds, and then
all views lose their state. A plan that needs more time must thus
stop before. `Registry` runs on the only thread that can write, so a
long seed also makes other writes wait.

`ko_app_broker/src/storage/watch/fallback.rs` decides when a view on
SQLite tries a plan again:

| Reason for SQLite | Next plan |
| --- | --- |
| The query is not supported, or the first result differs | After a schema change, or for a new view |
| Not enough memory | When the view can have a quarter more than the plan had |
| An error of a value, or too much time or work in a seed | After requeries that together took twice the time of the seed. Each failure doubles this. |

If a step needs too much work, seed again in the same refresh, but only
once. If it occurs again before 64 steps succeeded, the third row of the
table applies. Otherwise a key with very many matches would cause a seed
for each commit. A storage
error or an interrupted read is never a reason for a requery.

A view can lose its state because of data, for example after a commit
with too many changed keys or an unknown outcome. It then keeps the
number of failures, the steps since a seed for work, and the wait time
on SQLite. Only a new schema version clears them.

## Watches that read in other threads

`ko_app_broker/src/storage/watch/start.rs` has a second set of calls, in
which the registry starts no SQL query. One registry uses either these
calls or `watch` and `next`, and refuses the other set.

`open` and `refresh` give the rows at once, a read for another thread, or
the number of a run to wait for. A run gets its snapshot between two
commits, and `acknowledged` tells the registry so. From then on, the
registry stages each commit for the run. A client can join a run only if
no commit changed its view since the snapshot. Otherwise it could get rows
from before its own write.

If the statement can have a plan, the read also has scans and a check
statement:

1. `answered` publishes the rows of SQLite. The client does not wait for
   the plan.
2. `portion` adds scanned rows to the plan.
3. `check` compares the plan with a second read of the same snapshot,
   without the window, by the rules of [Tied rows](#tied-rows). It stops
   the read as soon as the answer is known.
4. `finish` applies the staged keys, a limited number in each call. The
   plan takes the view over only in a call that leaves no key staged. The
   client then gets a reset.

A key is staged with its present row, and the plan replaces the row of
that key. A change that is staged twice thus counts once.

A commit that does not tell its keys ends the seed, and so does a
definition. A seed that ends early, or that commits restart too often,
waits before the next one. The wait follows from the time since the
snapshot.

A live plan with more than 4,096 changed keys steps in parts, also with
`finish`. The view has no result until the last part, and then the client
gets a reset. [Delivery](#delivery) says what this does to row keys. If
more than a third of its rows changed, the view gets a new seed. A step
has 500 ms. After that, the view loses its plan and SQLite answers in the
other thread.

Live plans have the memory before seeds. If the memory does not suffice,
the largest seed ends first. `take_ended` names the runs that the registry
ended, and `take_changed` the subscriptions with a changed view. A commit
reads only the views of its tables.

## Delivery

Keep at most one patch per shared view. A reader at its base version
can remove the old keys and then insert the new rows in final order.
Each insertion names its immediate predecessor, or the head of the
result. A change to row identities matters even if the display values
are equal. A new seed replaces all identities. It thus always gives a new
version and a reset, even if the visible rows are the same.

A step in parts can do the same for some rows. A row can leave the result
in one part and return in another. It then has a new key, and the view
has a new version, even if the visible rows are the same. All other steps
keep the key of a row that stays visible.

A plan never gives a row a key that the view had before, also after a
new seed or a time on SQLite. While the view uses SQLite, the key of a
row is its position, so the same key can name another row in the next
version. An application that keeps state for a row must thus use the
row's own id, not the key.

A reader with no version or a gap gets the complete result. A future
version is invalid. If the version is current, the caller can wait
without a transaction. Check both dirty state and published version
before waiting again: a different subscriber might already have
refreshed the view. Never reuse a token or wrap a version counter.

## Measurement

Trusted Rust callers can use `Registry::sqlite_only` to measure shared
SQLite queries on the same workload. There is no plan selector in the
wire protocol. Check `Registry::plan` for the subscription after each
refresh before reporting an incremental measurement. `Registry::stats`
counts shared seeds, refreshes, direct input rows, key probes, SQLite
queries, recovery seeds, generated resets, seed portions, and the
views that went to SQLite for each reason. Direct inputs include
known deletions and count each logical slot of a self-join. The registry
also reports the current retained bytes. A second subscriber can receive
a reset without a second seed.
