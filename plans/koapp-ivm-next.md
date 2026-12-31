# Next stages of incremental watches

This plan holds what is decided and not yet in `docs/`. When a part
lands, its owner moves it to `docs/` and deletes it here. For the
operators, see [Incremental query operators](../docs/design-ivm-engine.md).
For the present behaviour of watches, see
[Shared query watches](../docs/design-ivm-registry.md).
`plans/koapp-sql-limits.md` of tools-wire-mgr has the details of the
threads, the queue for writes, checkpoints and the transport.

Two rules apply to all stages:

- SQLite is the authority. It authorizes and runs a query first. A limit
  or a missing feature of incremental plans only causes a requery.
- A watch can be slow to open and to close. Optimize the cost of a commit
  and of a refresh, and the memory of a live watch.

## Threads and snapshots

| Thread | Work |
| --- | --- |
| Link | Messages, queues, cancel, ping. No SQL. |
| Storage | All writes, commits, transactions and checkpoints. The registry and all plans. |
| Readers | Reads, requeries and the scans of a seed. |

A plan uses `Rc` and never leaves the storage thread. A refresh there
sees exactly the commits that the registry has staged.

With old and new values, a change is a delta. If it is applied twice, the
result is wrong and there is no error. A seed in a reader thus needs an
exact start:

1. Capture is on from the request of the watch.
2. The storage thread gives the seed to a free reader. It waits for the
   acknowledgement of the reader, after `BEGIN` and one read of the
   database. `BEGIN` alone takes no snapshot. No commit runs in between.
3. If no reader is free, the seed waits and commits continue.
4. Staging starts at the acknowledgement. Drop earlier changes: the
   snapshot has them.
5. `COMMIT` and the publication of its changes are one step, before the
   next job and before the reply.
6. A reset stops a seed that runs. So does an unknown old row of a table
   whose rows the plan does not keep. Queue the seed again and count it
   in `WatchStats`. Wait longer after each restart.

No other program writes the database. The project lock is the guard.

## Seed of a large table

The reader scans in table order, not in `id` order, and sends portions of
plain rows. The storage thread applies them in slices of a few
milliseconds between other jobs, with a minimum share of time.

- SQLite answers the client from the same snapshot before the plan is
  ready.
- Feed the lookup side of a join first. Publish nothing before the end.
- A part of a table can cause a value error that the full table does not.
  After such an error, try one seed in one step.
- At the end, run the authorized query again in the same snapshot and
  compare it row by row with the plan. Do this for each new seed.
- The change from SQLite to the plan gives new row keys, thus one reset.

## Old and new values

An aggregate over one table must not keep a copy of its source rows.
Capture thus records the old values of a row in addition to the new ones.

```rust
enum Changes { Tables(BTreeMap<String, TableChanges>), Reset }
enum TableChanges { All, Keys { recorded: Option<Recorded>, keys: BTreeMap<String, RowChange> } }
struct Recorded { spec: SourceSpec, old: bool }
enum RowChange { Unchanged, Changed { before: Image, after: Image } }
enum Image { Unknown, Absent, Row(Vec<Scalar>) }
```

- A table that is missing from `Tables` is proven not changed. The
  recorder has triggers on all service tables. A transaction that wrote
  before its recording started gives `Reset`.
- `Unchanged` means that no recorded column changed. If a view needs a
  column outside `recorded`, each key of that table is `Unknown` for it.
- `before` is the row at the first touch, `after` the row at the last.

| First | Then | Result |
| --- | --- | --- |
| `before` is `Unknown` | any | `before` stays `Unknown` |
| `Changed` | `Changed` | first `before`, last `after` |
| `Changed` | `Unchanged` | no difference |
| `Changed` | unknown | `before` stays, `after` is `Unknown` |
| `Unchanged` | `Changed` | the second change |
| `Unchanged` | unknown | both `Unknown` |

- Two commits can have different recorded columns. The registry first
  converts a change to the columns of the view and then combines it.
- The registry drops a key if `before` equals `after` for the view.
- Read an unknown `after` by key in the snapshot of the refresh. An
  unknown `before` needs a new seed if the plan does not keep that row.
- A scan filters `before` and `after`, retracts the first and inserts the
  second. It has no cache. An underflow discards the plan.
- There are no savepoints in a recorded transaction: the callback cannot
  undo a part.

The registry asks for old values with `old`. Measure the p95 of a watched
write. If it grows by more than 10%, record old values only for tables
that need them.

## Joins without a copy

Each side of a join either stays in memory or is read from SQLite:

```text
out = dL x R + L x dR + c * dL x dR
```

`R` and `L` are the rows that each side gives. A memory index has the
state before the step, and SQLite has the state after it. `c` is 1 if
both sides have the old state, -1 if both have the new state, and 0
otherwise. If the rows of a key contradict its changes, there is a gap:
discard the plan. `docs/design-ivm-engine.md` describes the operator.

- A side that is read needs its primary key, or a declared index that
  starts with the join column. Do not create an index without the app.
- Rows from SQLite pass the same filter as the changes. Read each key at
  most once for each side and step. Do not read if the other side has no
  change. Charge each row and each pair before use.
- For an outer join, read the old and the new rows of each touched key
  and compare the number of matches.
- Do not seed through this operator. Send the rows of one SQL join in the
  seed snapshot to the operators after the join.
- An aggregate over the join keeps only its groups. A plain join still
  keeps its result.
- A chain of joins comes after two tables.

Results for a group over a join, in microseconds of CPU for one step of
the operators, at 1,000,000 orders. The hot customer has 100,000 orders.
The host was busy, so differences below about 30% are not reliable.

| Form | One order | 512 orders | Hot customer |
| --- | ---: | ---: | ---: |
| Tree of all pairs, then the group | 1.7 | 875 | 45,000–96,000 |
| Memory, pairs go directly to the group | 0.6–1.1 | 530 | 1,700–3,300 |
| Count and sum for each customer, differences | 0.2–0.4 | 150–220 | 0.6 |
| SQLite, index on the customer | 3–7 | 810 | 57,000 |
| SQLite, index with all columns | 4 | 730 | 13,000 |

1. Send the pairs of a join directly to the group above it. This needs no
   new state.
2. Keep partial aggregates for each join key if the query permits it. The
   state is one entry for each key: about 48 MB instead of 157 MB here.
   One operator does the partial aggregate and the join.
3. Read a side from SQLite only to save memory. It is slower than memory
   in all cases. A refresh that reads SQLite also pays for the checked
   query context, 175 to 455 µs in the first measurement.

An index makes writes slower. Inserting 512 orders took 5 ms without an
index and 27 ms with an index on the customer. An index with all columns
is also written when an amount changes. The benchmark is in
`ko_app_broker/src/ivm/sides/bench.rs`.

## Memory and the cost of a step

The state of all watches in one storage process has a cap of one eighth
of physical memory, or of the cgroup limit. There is no fixed share for a
watch and no limit on their number. Plans, staged changes, seed portions
and temporary work use it.

- Recordings have a reserve that plans cannot take: 1/16 of the cap, at
  least 16 MiB. Without it, a small write would reset all plans when they
  fill the cap. A recording can also use free shared memory, but never
  takes memory from a plan.
- If a recording does not fit, drop its images, then set its largest
  table to `All`.
- A plan that does not fit uses SQLite. If it is smaller than half of the
  largest plan, move the largest to SQLite instead.
- Measure real allocations and correct the charges. They are too high now.

A ledger counts the work of a seed and of a step in the same units: rows
read, lookups, pairs, tuples and compared text. The charge for compared
text is an estimate, not a bound. A step can use as much work as the last
seed, scaled by the present number of rows. If it needs more, seed again.
If changed keys pass about one third of a table, skip the step. Confirm
this fraction with the benchmark.

| Reason for SQLite | Return to a plan |
| --- | --- |
| Not supported, or the first result differs | After a schema change or a new watch |
| No memory | When the memory is free again |
| Error that depends on a value | After requeries that cost twice a seed, doubled each time |
| Step too large, capture overflow, unknown commit | New seed at once |

Storage errors and deadlines are never a reason for a requery.

## Rules for expressions and nested queries

- A nested query is an input of the evaluator, as an aggregate is now. See
  `docs/design-ivm-registry.md`, "Expressions".
- Give each evaluator input without an affinity a `vN` name. `text()` in
  `storage/sql/scalar.rs` finds such an input only if its name is one
  plain word, and a missed one skips the check of the JSON subtype.
- An aggregate, `EXISTS` and `IN` have no affinity. A scalar subquery and
  a derived column have that of their first output expression. Arms of a
  compound query must agree. `NUMERIC` uses SQLite.
- `COLLATE` inside a replaced part or in a key uses SQLite. So does an
  input that can carry a JSON subtype into a JSON function. The results
  of `COUNT`, `SUM`, `AVG`, `TOTAL`, `EXISTS` and `IN`, and stored
  columns, cannot carry one.
- Refuse an unknown table, table function, aggregate or window function.
  The columns that the authorizer reports must be a subset of the columns
  that the resolver used. This check does not see swapped aliases.
- Columns that depend on a real `SUM`, `AVG` or `TOTAL` have a tolerance
  in that comparison. All other values are exact.
- A `LIMIT` in a derived table can make another valid cut. Compare the
  outer result. If it differs, use SQLite.

These stay on SQLite: recursive CTEs, columns outside `GROUP BY` that are
not in an aggregate, and `group_concat` or JSON aggregates without a
total order. So do volatile functions.

## Order of the stages

| Stage | Owner | Depends on |
| --- | --- | --- |
| 1. The graph replaces the old executor, with equal results and speed, also at 1,000,000 rows | ivm-sql-mgr | |
| 2. Memory cap, ledger, return rules; no fixed limits | ivm-sql-mgr | 1 |
| 3. Upgrade of SQLite to 3.51.3 or later | ivm-workloads-mgr | |
| 4. Link thread, reader pool, exact start | tools-wire-mgr | 3 for the pool |
| 5. Declared indexes, also unique ones | broker-storage-mgr | |
| 6. Capture of old and new values | broker-core-mgr | |
| 7. Registry and plans without source rows | ivm-sql-mgr | 2, 6 |
| 8. Join operator that reads a side, and its benchmark | ivm-engine-mgr | |
| 9. Seeds in portions | ivm-sql-mgr, with the pool of tools-wire-mgr | 4, 7 |
| 10. Such joins in plans | ivm-sql-mgr | 5, 7, 8 |
| 12. Derived tables, CTEs, outer joins, set operations, subqueries | ivm-sql-mgr, ivm-engine-mgr | 7 |
| 13. Window functions: compute only the changed partitions again | ivm-sql-mgr | 12 |
| 14. Upgrade of SQLite, see below. Not decided | not assigned | 13 |

Stages without a common dependency can run at the same time. Each stage
passes the generator, which compares random queries and commits with
SQLite after each commit and checks that the plan was incremental.

## Upgrade of SQLite

Not decided. SQLite 3.53.2, which `libsqlite3-sys` 0.38.2 has, gives wrong
results for two rare forms, in plain queries too. The plans are right.

1. A `WHERE` around a nested `UNION ALL` can be lost if an arm has a `FULL`
   or `RIGHT JOIN`. The application then gets rows that the `WHERE` excludes.
   This fault is the reason for an upgrade. 3.54.0 still has it, 3.55.0 gave
   the right rows. With the `item` rows (`qty`, `parent`) (1, p), (2, q),
   (NULL, r) and the `orders` rows (`id`, `amountCents`) (o1, 1), (o2, 9), this
   returns a row with `u0` = 1:

   ```sql
   SELECT x.u0, x.u1 FROM (
     SELECT x.qty u0, i.parent u1 FROM item x LEFT JOIN item i ON x.qty = i.qty
     UNION ALL
     SELECT qty, i.id FROM item b FULL JOIN orders i ON i.amountCents = b.qty
   ) x WHERE x.u0 > 1 OR x.u0 IS NULL
   ```

2. A whole `REAL` group key can become an integer. 3.54.0 still has this
   fault, 3.55.0 does not. JavaScript sees no difference between `2` and
   `2.0`, but text made of the value differs:

   ```sql
   CREATE TABLE t(p REAL NOT NULL) STRICT;
   INSERT INTO t VALUES (2.0);
   -- 2, not 2.0
   SELECT p, p IN (0, '1.0', 1) x FROM t GROUP BY p ORDER BY x, p;
   ```

An upgrade must thus go to 3.55.0 or later. What it needs:

- `rusqlite` 0.41 and later need `&mut Connection` for the authorizer and the
  progress handler (`docs/build.md`). Check first which `rusqlite` has 3.55.0.
- 3.55.0 keeps `-0.0` in a `REAL` column. Today SQLite stores it as `0.0`, and
  a plan ends when it reads a `-0.0`. Decide this case again. The test
  `sqlite_drops_the_sign_of_a_stored_zero` in `ivm/real_sum.rs` must fail.
- Run all tests of `ko_app_broker`. These pin facts of the version:
  - `storage/sql/tests.rs`: the function list and
    `the_opcode_list_allows_no_opening_of_a_table`. Read the list of opcodes
    by hand too (`docs/design-node-app.md`), because the read check uses it.
  - `storage/sql/scalar.rs`: the classes of the functions, the date functions
    and the memory of the evaluator
  - `ivm_plan/syntax.rs`:
    `accepted_decimal_literals_have_the_bits_that_sqlite_reads`
  - `storage/watch/wire.rs`:
    `sqlite_keeps_negative_zero_in_results_but_not_in_storage`
  - `ivm_plan/execute/multi_group.rs`:
    `integer_averages_and_totals_have_the_bits_of_sqlite`
  - `storage/watch/tests.rs`: the two tests of a real sum, average and total
    one ulp from SQLite. If only their `assert_ne` fails, change the values.
- Run the ignored random tests in release, for each kind of statement, and
  through the reader calls.
