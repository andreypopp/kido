# Sales watch measurements

This test measures the [watch registry](design-ivm-registry.md) in the
storage process. It does not measure worker IPC, a service host, the
JavaScript SDK or a web view. The consumer is an independent Rust test
implementation. There are no timing assertions in CI.

## Run the test

Run these commands from the repository root. The release runs use the
same build settings for all modes. The second run keeps one subscriber
per query to measure the cost of the large input separately from the cost
of delivery to many subscribers.

```sh
args='test --config profile.release.package.ko_app_broker.opt-level=2 --config profile.release.package.ko_app_broker.incremental=true --release -p ko_app_broker --lib release_sales_benchmark -- --ignored --nocapture --test-threads=1'
KO_IVM_PEERS=1,10,100 KO_IVM_SIZES=1000,10000 KO_IVM_SAMPLE_PAIRS=10 \
  scripts/quiet-limit 60 -- make cargo ARGS="$args"
KO_IVM_PEERS=1 KO_IVM_SIZES=100000 KO_IVM_SAMPLE_PAIRS=10 \
  scripts/quiet-limit 60 -- make cargo ARGS="$args"
```

The small trace checks all four original queries, three bound variants
of each query and the two grouped COUNT-only queries. To print the
transaction and delivery records for an SDK replay, run:

```sh
scripts/quiet-limit 60 -- make cargo ARGS='test -p ko_app_broker --lib sales_watch_vectors -- --ignored --nocapture --test-threads=1 --format terse' | grep '^\['
```

The stream has 10 write records and 222 delivery records. Each write
has a label, a commit flag and the SQL statements with their parameters.
Each delivery has a label, a workload name, a subscriber number, the
previous version, the bound query, column names, expected rows and the
wire outcome. Subscriber 5 skips a revision and receives a reset.

## What the test measures

Each run uses one query and a new file-backed WAL database. The test
enrolls the sales service, defines the same two tables and loads the same
rows through authorized SQL. It uses the production indexes only. It
does not install the amount index from the standalone SQLite test.

- **Unobserved:** Execute the writes without capture or a registry.
- **PreparedFollower:** Use the same unobserved writes. After each
  commit, execute one cached SELECT on a persistent read-only connection
  to the same file. Bind the original parameters and read all typed
  rows. End the read transaction before the next write. The writer is
  idle during the read. This is a lower bound, not a production watch.
  It omits capture, registry checks, result publication and delivery.
- **SharedSqlite:** Use `Registry::sqlite_only`. Capture changes and
  share one authorized requery across the subscribers. The SQLite
  authorizer collects sources when it prepares the query. This mode
  does not cache a prepared SELECT across refreshes.
- **Registry:** Let the broker choose the plan. Check the actual plan,
  key probes, SQLite queries and recovery seeds for each commit. A
  requery or recovery is not incremental work.

The detail queries, `order-book` and `customer-orders`, use
`amountCents >= 401`. The grouped queries, `orders-by-status` and
`sales-by-region`, use COUNT and SUM over all orders. For N orders,
there are 4N/5 + 1 customers. One customer owns N/5 orders. Each other
customer owns one. The initial result of each detail query has N/100
rows. The test never truncates a result.

Each pair applies a change and then reverses it. The quiet write sets
a customer name to its current value. The sparse write changes one
order from 400 to 401 cents and changes its status and due date. The
cold and hot writes change a customer's region and an order in the
same commit. The cold customer has one qualifying order. The hot
customer has N/100 − 1 qualifying orders. The bulk write changes 512
orders. Ten pairs give 20 samples per case, mode, workload and peer
count. All subscribers use the same authority, SQL and arguments.
Set `KO_IVM_REVERSE_MODES=1` to repeat the run in reverse mode order.

An untimed replay on a separate database checks authorized SQL against
SQLite in the same transaction. It saves the ordered, typed rows for
each direction of each change. The test compares every measured result
with those rows outside the timed intervals. It does not execute an
extra SELECT on the measured database for this comparison.

Write time includes the checked transaction and, for watches, sampling,
capture and staging after commit. The two defined tables require six
TEMP triggers, one each for insert, update and delete on each table.
Capture setup includes schema checks, the TEMP table and the six trigger
creations. The DML interval includes SQL authorization and trigger
execution. Capture finish checks the schema again, reads the changed
keys and drops the triggers and the TEMP table. These are timings of
production calls, not isolated SQLite DDL costs. The transaction tail
includes file and TEMP schema checks as well as `COMMIT`. The database
uses `synchronous=FULL`.

Refresh runs on demand, in the next checked transaction. The first pull and the other subscribers' pulls
are parts of that transaction. Do not add them to its duration. Compare
per-sample sums of write and full read CPU, not sums of percentiles.
Report encoding and Rust replay separately. The logical retained size
is a registry charge, not resident memory. The retained limit and the
scratch limit are 256 MiB each. The test does not measure peak RSS.

## Write cost at 10,000 orders

This run used `0597cae42` with the write timers added. The host was an
Apple M5 Max with 64 GiB of RAM, macOS 27.0.1 and Rust 1.99.1. The
broker used release optimization level 2 with incremental compilation.
Other builds stopped for the run. Use the commands above with
`KO_IVM_PEERS=1 KO_IVM_SIZES=10000 KO_IVM_SAMPLE_PAIRS=50`.
The table pools 100 sparse writes from each of the four queries, or
400 writes per mode. Times are elapsed microseconds. The write stops
before any query refresh.

| Mode | p50 | p95 |
| --- | ---: | ---: |
| Unobserved | 208.4 | 251.9 |
| Prepared follower, no capture | 212.2 | 242.9 |
| Shared SQLite watch | 464.8 | 495.0 |
| Incremental watch | 451.8 | 477.8 |

| Incremental write phase | p50 | p95 |
| --- | ---: | ---: |
| Sample database and change position | 38.3 | 43.0 |
| Start capture | 123.0 | 127.0 |
| Execute authorized DML | 84.2 | 88.5 |
| Finish capture | 84.9 | 88.9 |
| Stage committed keys in the registry | 0.4 | 0.5 |
| Other work, including transaction entry and commit | 119.5 | 137.1 |

Start and finish together took 208.1 µs at p50 and 216.3 µs at p95.
These are percentiles of the sum for each write. The mean was 208.7 µs,
or 85.5% of the 244.0 µs mean increase over unobserved writes. Both
registry modes paid for capture. Incremental write p95 exceeded the
no-capture prepared baseline by 97%, more than the 10% target. The
unobserved DML interval alone took 76.9 µs at p50 and 94.5 µs at p95.
This run did not separate the schema checks from the trigger DDL.

## Results across sizes

A second quiet run used `0597cae42` with the reviewed test driver and
the same compiler settings. It used the two release commands above,
large input first, in default mode order. It included 11,200 writes
across seven size and peer combinations, five cases, four modes and
four queries. Each cell below is the median thread CPU in microseconds
for 20 sparse samples with one subscriber. It includes the write and
the full read transaction, without encoding or consumer replay.

| Orders | Query | Prepared follower | Shared SQLite | Incremental |
| ---: | --- | ---: | ---: | ---: |
| 1,000 | order-book | 220 | 638 | 607 |
| 1,000 | orders-by-status | 274 | 711 | 602 |
| 1,000 | customer-orders | 225 | 633 | 622 |
| 1,000 | sales-by-region | 390 | 815 | 635 |
| 10,000 | order-book | 425 | 782 | 625 |
| 10,000 | orders-by-status | 980 | 1,329 | 652 |
| 10,000 | customer-orders | 616 | 928 | 613 |
| 10,000 | sales-by-region | 2,543 | 2,780 | 607 |
| 100,000 | order-book | 2,483 | 3,295 | 625 |
| 100,000 | orders-by-status | 12,095 | 12,041 | 588 |
| 100,000 | customer-orders | 4,527 | 4,943 | 591 |
| 100,000 | sales-by-region | 29,066 | 29,532 | 588 |

Prepared SQLite used less CPU on all four small queries. At 10,000
orders the detail join was close, and only the grouped join met the
2× target against the prepared follower. At 100,000 orders all four
met the CPU target. The write target still failed. The incremental
write p95 range was 483–524 µs against 245–400 µs without capture on
the prepared path at that size. The test did not use these results to
select a plan.

The second run measured transaction entry and exit separately. At
10,000 orders and one peer, the 80 incremental sparse writes took
49.6/52.4 µs for entry and 67.0/91.9 µs for exit (p50/p95). Without
a watch these intervals took 51.4/69.2 and 74.6/88.1 µs. Total write
p95 was 507.6 µs incremental, 507.0 µs shared SQLite, 238.2 µs with
the prepared follower and 238.0 µs unobserved.

All 2,800 automatic plan samples used the incremental plan. There was
no fallback or recovery. Each of the 560 sparse commits caused one
shared refresh, one probe, no requery and one patch per subscriber.
No observed result differed from the oracle. At 10,000 orders, CPU for
write and refresh rose from 607–652 µs with one peer to 965–1,058 µs
with ten and 4,389–4,501 µs with 100. The registry still processes
each subscriber's pull.

At 100,000 orders the hot customer's move affected 999 qualifying
orders in the detail join and 20,000 orders in the grouped join. The
cold move affected one order. The hot detail join needed 999 puts.
The hot grouped join needed only two puts but used 13,064 µs of CPU,
against 610 µs for the cold change. The number of output rows alone
does not describe the cost of a join.

The following measurements use one peer at 100,000 orders. Startup is
one observation of the initial watch, not a percentile. The peak is
the maximum logical size sampled after staging and refresh across all
five cases, including bulk writes. Encoding and replay are median
elapsed times for the sparse case. They exclude transport and decoding.

| Query | Startup, ms | Peak, MiB | Encode, µs | Rust replay, µs |
| --- | ---: | ---: | ---: | ---: |
| order-book | 58.8 | 3.8 | 0.75 | 6.38 |
| orders-by-status | 91.5 | 93.5 | 0.83 | 0.92 |
| customer-orders | 139.3 | 75.7 | 0.50 | 7.29 |
| sales-by-region | 262.2 | 172.0 | 0.63 | 0.79 |

## Compare capture methods

The capture test uses the same file-backed fixtures and a separate
SQLite replay. It calls the checked storage write operation, not a
worker socket. It includes actor checks but excludes the worker reply
encoding. Each run has one query and one subscriber, except the
no-capture control. That control uses an empty registry and checks the
result on the prepared follower. Compare write time, not follower read
time, to isolate the capture cost.

- `PerWrite` installs and removes the TEMP log and triggers for each
  write. It checks the table definitions at several points.
- `PerWriteShared` still installs and removes the objects but shares
  the checked definitions across the write.
- `PersistentHeap` reuses TEMP triggers and stores events in SQLite.
- `PersistentRust` reuses TEMP triggers that call a Rust scalar
  function to record the raw keys. The sealed write method does not
  expose savepoints. This test does not use a callback in the general
  transaction API.

The shared paths move some checks into the entry interval. The phase
markers do not isolate the cost of each DDL statement. Compare the full
checked write plus registry staging across paths. No stage includes
query refresh. The driver checks the touched keys, affected row counts
and every ordered result outside the timers.

```sh
args='test --config profile.release.package.ko_app_broker.opt-level=2 --config profile.release.package.ko_app_broker.incremental=true --release -p ko_app_broker --lib release_sales_capture_benchmark -- --ignored --nocapture --test-threads=1 --format terse'
export KO_IVM_CAPTURE_MODES=NoCapture,PerWrite,PerWriteShared,PersistentHeap,PersistentRust
export KO_IVM_SIZES=10000 KO_IVM_CAPTURE_NO_CHURN=1 KO_IVM_SAMPLE_PAIRS=10
export KO_IVM_CAPTURE_CASES=Sparse,Bulk,RepeatedKey,WideRow
export KO_IVM_CAPTURE_TABLES=2,16 KO_IVM_CAPTURE_COLD=0
scripts/quiet-limit 60 -- make cargo ARGS="$args"
KO_IVM_REVERSE_MODES=1 scripts/quiet-limit 60 -- make cargo ARGS="$args"
KO_IVM_CAPTURE_TABLES=2 KO_IVM_CAPTURE_CASES=Sparse,Bulk KO_IVM_CAPTURE_COLD=5 \
  scripts/quiet-limit 60 -- make cargo ARGS="$args"
```

### Key capture results

These runs used `cda738c35` with the capture driver on the same host
and compiler settings as above. Phase timers were on in all modes.
Each warm cell combines 160 writes: four queries, two mode orders and
ten forward and reverse pairs per query and order. The repeated-key
batch changes one order 31 times. The wide-row pair sets a 4 KiB status
and restores it. Both directions count in the distribution. The test
with 16 tables adds 14 empty unrelated definitions.

Elapsed write time in microseconds, p50/p95, with two tables:

| Method | Sparse | Bulk (512) | Repeated key | Wide row |
| --- | ---: | ---: | ---: | ---: |
| No capture | 218/307 | 699/977 | 361/597 | 208/358 |
| Per write | 470/541 | 1,537/1,818 | 726/1,016 | 459/506 |
| Per write, shared checks | 298/371 | 1,410/1,737 | 549/780 | 282/324 |
| Persistent TEMP heap | 217/252 | 1,313/1,559 | 497/698 | 214/235 |
| Rust keys | 203/235 | 872/1,156 | 403/545 | 200/231 |

The Rust callback reduced median write time by 7% for sparse changes
and 34% for bulk changes relative to the persistent heap. Both paths
still read the affected rows on refresh. Each sparse, repeated or wide
write needed one probe. Each bulk write needed 512. All 5,120 warm
watched samples stayed incremental without a requery or recovery.
There were no mismatches. The control and the watches use different read
connections. Small differences from the control do not establish that
capture makes a write faster.

With 16 tables, sparse p50/p95 was 307/356 µs without capture,
1,389/1,620 µs per write, 934/1,373 µs with shared checks, 419/584 µs
with the persistent heap and 360/446 µs with Rust keys. The bulk median
was lower with Rust keys (1,040 vs 1,542 µs), but the p95 was higher
(4,002 vs 2,450 µs).

The last command measured the first write after reopen and watch
registration. These times exclude opening the database and seeding the
watch. With two tables, five trials per query gave 20 observations per
case and method. Sparse write p50/p95 was 465/578 µs with the persistent
heap and 395/465 µs with Rust keys. Bulk write p50/p95 was 1,561/1,740 µs
and 1,090/1,144 µs respectively.

### Projected values versus Rust keys

At `a47d22e7c` the driver also tested `Projected`. This mode copies
the final column values needed by the watch. It stages them with the
keys after commit. The registry can use these values instead of reading
the changed rows by key. Both modes use the same checked read path.
The read time includes the remaining storage and actor checks.

Use the capture test arguments above. This comparison disables the
individual write phase timers. It still measures the whole transaction,
registry staging, the checked read and the combined cost. The two
commands reverse the order of the strategies, not the order of the
writes. Use `KO_IVM_CAPTURE_WORKLOADS` to select individual query names.

```sh
export KO_IVM_CAPTURE_PHASES=0 KO_IVM_SIZES=1000,10000,100000
export KO_IVM_CAPTURE_MODES=PersistentRust,Projected KO_IVM_CAPTURE_TABLES=2
export KO_IVM_CAPTURE_NO_CHURN=1 KO_IVM_CAPTURE_COLD=0 KO_IVM_SAMPLE_PAIRS=10
export KO_IVM_CAPTURE_CASES=Sparse,Bulk,RepeatedKey,WideRow,Cold,Hot
scripts/quiet-limit 60 -- make cargo ARGS="$args"
KO_IVM_REVERSE_MODES=1 scripts/quiet-limit 60 -- make cargo ARGS="$args"
```

Each cell below shows Rust keys first and projected values second.
Each method has 160 warm samples per case at 10,000 orders, pooled
across the four queries. The first three columns are median thread CPU
in microseconds. The last column is elapsed write p95 in microseconds.
The total uses the sum for each sample before the median calculation.

| Change | Write | Read | Total | Write p95 |
| --- | ---: | ---: | ---: | ---: |
| Sparse | 182 / 182 | 192 / 112 | 375 / 296 | 237 / 242 |
| Bulk | 778 / 1,012 | 1,178 / 793 | 1,947 / 1,790 | 916 / 1,163 |
| Repeated key | 370 / 397 | 205 / 118 | 577 / 516 | 487 / 673 |
| Wide row | 165 / 176 | 193 / 116 | 360 / 292 | 222 / 231 |

Across all three sizes, all 2,880 warm projected deliveries used the
direct path. They made no key probes, requeries or recovery seeds.
The result checks passed. The sparse, repeated and wide writes each
supplied one final row. The bulk write supplied 512. The dimension
changes supplied one row to single-table watches and two to joins.
The highest additional logical charge for staging a bulk write rose
from 50 KiB to 344 KiB. Median bulk staging CPU at 10,000 orders rose
from 63 to 183 µs.

At 1,000 orders the median combined CPU for sparse changes fell from
371 to 290 µs. At 100,000 it fell from 371 to 289 µs. For bulk writes
at 100,000 orders the combined CPU fell from 1,981 to 1,782 µs, but
write p95 rose from 957 to 1,532 µs. The hot customer still required
join work. At 100,000 orders the median total CPU for the hot change
in `sales-by-region` was 13.42 ms with keys and 13.01 ms with values.
The direct path avoids probes, not the cost of updating the join.

To measure schema changes, unset `KO_IVM_CAPTURE_NO_CHURN`. The test
measures the definition transaction separately from the next write.
It reports a requery after a schema change as recovery, not direct
refresh. To measure first use after reopen, set `KO_IVM_CAPTURE_COLD`
to the number of trials per query. Groups with fewer than 20 samples
have no p95 in the driver summary.

## Explicit transactions

At `ac92bd13a` the driver also has the mode `Transact`. It begins a
transaction on a pool connection, runs each statement of the case as a
separate job and commits. `Projected` is the path of `execute()`. Each
of the two cases here has one statement, so both paths run the same
SQL. `Transact` also includes the conversion of the statement and its
result to the wire types. `Rebuild` is for comparison only. It commits
a transaction without capture and then invalidates the views, as the
worker did before.

```sh
export KO_IVM_CAPTURE_MODES=Projected,Transact,Rebuild
export KO_IVM_CAPTURE_CASES=Sparse,Bulk KO_IVM_SIZES=10000,100000
export KO_IVM_CAPTURE_TABLES=2 KO_IVM_CAPTURE_COLD=0 KO_IVM_CAPTURE_NO_CHURN=1
export KO_IVM_CAPTURE_PHASES=0 KO_IVM_SAMPLE_PAIRS=10
scripts/quiet-limit 60 -- make cargo ARGS="$args"
KO_IVM_REVERSE_MODES=1 scripts/quiet-limit 60 -- make cargo ARGS="$args"
```

Other builds ran on the host during these runs. The times are thus
higher than in the tables above, and p95 is not reliable. Compare the
modes only with each other. Each cell pools 160 warm samples over the
four queries and shows median thread CPU in microseconds for the write
and staging, the next read, and their sum.

| Orders | Change | `execute()` | `transact()` | Rebuild |
| ---: | --- | ---: | ---: | ---: |
| 10,000 | 1 row | 532 / 313 / 924 | 698 / 341 / 1,046 | 1,447 / 20,498 / 21,852 |
| 10,000 | 512 rows | 2,452 / 1,394 / 3,791 | 1,911 / 1,162 / 3,264 | 2,405 / 19,587 / 22,450 |
| 100,000 | 1 row | 448 / 302 / 769 | 658 / 349 / 1,027 | 5,993 / 216,042 / 221,808 |
| 100,000 | 512 rows | 1,872 / 1,381 / 3,232 | 2,282 / 1,300 / 3,566 | 7,334 / 215,959 / 222,822 |

All 640 warm `Transact` samples used the direct path, with no key
probe, requery or recovery seed. Each `Rebuild` sample needed one
requery and one recovery seed. For one row, a transaction used about
0.1 to 0.3 ms more CPU than `execute()` in total. For 512 rows, the
difference changed sign between the sizes and is within the noise.

### One commit of 100,000 rows

`release_bulk_commit_hold_benchmark` measures how long one commit
holds the storage thread. One `UPDATE` changes `amountCents` in all
100,000 orders. The watch is `orders-by-status`. The write time is from
begin to the end of staging. Each cell has ten samples and shows
elapsed milliseconds, median and maximum, on the same busy host.

| Path | Watch | Write | Next read |
| --- | --- | ---: | ---: |
| `execute()` | none | 68 / 98 | |
| `execute()` | one | 208 / 248 | 409 / 503 |
| `transact()` | none | 139 / 287 | |
| `transact()` | one | 213 / 343 | 475 / 563 |

This write exceeded the limit of 10,000 mutations that the recorder
had then. It dropped its keys, and the next read rebuilt the watch.
The next section has the numbers for a complete recording.

## Old values

`release_old_values_benchmark` compares writes with and without old
values at `892f9c213`. Production does not record old values yet. Each
mode has its own database with one incremental watch. The two modes
alternate for each sample and swap their order in each pair, because
other work kept the host busy (load average 26 to 31). The writes are
updates. The time is for the write and staging, without the next read.
Each row pools the four queries and both sizes, with 1,600 samples per
mode, in microseconds of thread CPU.

| Path | Change | p50 off / on | p95 off / on | p95 change |
| --- | --- | ---: | ---: | ---: |
| `execute()` | 1 row | 458 / 461 | 742 / 747 | +0.7% |
| `execute()` | 512 rows | 1,348 / 1,398 | 2,844 / 2,922 | +2.7% |
| `transact()` | 1 row | 567 / 567 | 777 / 774 | -0.3% |
| `transact()` | 512 rows | 1,337 / 1,423 | 2,959 / 3,051 | +3.1% |

The target is at most 10% at p95. By CPU time the pooled results meet
it: resampling puts each of these changes below 6%. Of the 32 single
groups with 200 samples, 31 are below 7%. One group, `execute()` of one
row for `sales-by-region` at 100,000 orders, shows 14.5%. Its median
difference is 1 µs, so this is probably noise. The p95 of elapsed time
for 512 rows is too noisy for an answer.

### A complete recording of 100,000 rows

This repeats the measurement of one commit above, with ten samples per
cell, in elapsed milliseconds, median and maximum. The recorder now
keeps all keys and row values.

| Path | Watch | Write | Next read | Recording |
| --- | --- | ---: | ---: | ---: |
| `execute()` | none | 117 / 222 | | |
| `execute()` | one | 257 / 319 | 241 / 272 | 29.2 MB |
| `execute()` | one, old values | 187 / 272 | 176 / 247 | 40.4 MB |
| `transact()` | none | 105 / 151 | | |
| `transact()` | one | 240 / 328 | 241 / 514 | 29.2 MB |
| `transact()` | one, old values | 206 / 302 | 191 / 218 | 40.4 MB |

These cells ran one after the other on the busy host. Do not conclude
that old values make the write faster. The next read still rebuilds the
watch, because a view keeps at most 10,000 changed keys.

## Expressions and joins

Measured on 2026-12-31 at `1e63fb14e` in one session, without other
builds or test runs. One changed order, 200 refreshes for a plan and for
SQLite at 10,000 orders, and 21 for SQLite at 1,000,000. Median thread CPU
time of one refresh:

| Query | 10,000: plan / SQLite | 1,000,000: plan / SQLite |
| --- | ---: | ---: |
| `LEFT JOIN` with a second condition, grouped | 129 µs / 1.08 ms | 121 µs / 133 ms |
| Two `LEFT JOIN`s, `LIMIT 50` | 118 µs / 2.33 ms | 120 µs / 260 ms |
| `LIKE`, `LIMIT 50` | 116 µs / 0.47 ms | 118 µs / 31.6 ms |
| Totals by month, `strftime` | 113 µs / 1.95 ms | 112 µs / 212 ms |
| `sum(a * b)` over a join | 121 µs / 1.62 ms | 121 µs / 196 ms |
| `sum(CASE ...)` | 112 µs / 0.37 ms | 121 µs / 25.9 ms |
| `count(DISTINCT x)` by month | 115 µs / 2.53 ms | 113 µs / 317 ms |

A write with its refresh at 10,000 orders, p95 of 1,000 samples in
elapsed time, takes 0.09 to 0.50 of the time with SQLite. The limit is
1.10. This was not measured at 1,000,000 orders.

Queries with plain columns, against `1d64703d8`, the state before
expressions. Median of three runs, CPU time of one refresh:

| Query | 10,000: old / new | 1,000,000: old / new |
| --- | ---: | ---: |
| `order-book` | 136.9 / 124.0 µs | 128.0 / 128.2 µs |
| `orders-by-status` | 109.5 / 110.0 µs | 110.1 / 111.4 µs |
| `customer-orders` | 117.9 / 120.8 µs | 118.3 / 121.5 µs |
| `sales-by-region` | 109.9 / 113.1 µs | 111.0 / 121.2 µs |
| Filter | 116.3 / 116.7 µs | 117.0 / 117.9 µs |
| Order by an amount | 113.5 / 112.2 µs | 114.0 / 115.2 µs |

`sales-by-region` misses the limit of 5% at 1,000,000 orders, with 9%.
Its three runs differ by 10.4, 10.3 and 3.2 µs. The cause is not known. The
difference between two later states, below, is 0.3 µs.

## Nested queries, set operations and windows

Measured on 2026-12-31 at `86754cb0d` with the window functions, in two
sessions without other builds or test runs. One changed order, 200 refreshes for
a plan and for SQLite at 10,000 orders, and 21 for SQLite at 1,000,000. Each
customer has 10 orders. Median thread CPU time of one refresh:

| Query | 10,000: plan / SQLite | 1,000,000: plan / SQLite |
| --- | ---: | ---: |
| Orders for each customer, `count(*)`, with an index | 126 µs / 0.25 ms | 129 µs / 3.06 ms |
| The same without an index | 140 µs / 42.5 ms | 125 µs / 8.70 s |
| Latest order of each customer, with an index | 123 µs / 0.46 ms | 127 µs / 3.43 ms |
| The same without an index | 125 µs / 42.5 ms | 123 µs / 8.67 s |
| `UNION ALL` of two tables, newest 50 | 120 µs / 0.53 ms | 118 µs / 34.3 ms |
| `UNION` of two tables, `LIMIT 100` | 126 µs / 1.13 ms | 128 µs / 161 ms |
| `count(*)`, a sum, and a count of another table | 117 µs / 0.28 ms | 121 µs / 16.1 ms |
| Two totals without `FROM` | 117 µs / 0.27 ms | 112 µs / 14.9 ms |
| `round(avg(price), 2)` from a derived table | 120 µs / 1.23 ms | 123 µs / 125 ms |

The index is on the column of the order that has the customer. The list
shows the first 100 customers by name, which has no index. The rows with an
index are the usual case. Without it, SQLite reads the orders again for each
customer in the list.

Windows over 1,000,000 orders, for partitions of two sizes:

| Query | 10 rows: plan / SQLite | 10,000 rows: plan / SQLite |
| --- | ---: | ---: |
| Latest 3 by `row_number()` | 123 µs / 368 ms | 4.68 ms / 533 ms |
| Running total | 125 µs / 381 ms | 9.41 ms / 491 ms |
| `lag()` | 118 µs / 310 ms | 1.18 ms / 521 ms |

The change is in the first row of its partition, so a running total changes in
each row of it. This is the worst case.

A write with its refresh at 10,000 orders, p95 of 1,000 samples in elapsed
time (228 for the count without an index on SQLite). The limit is 1.10 of the
time with SQLite:

| Query | Plan | SQLite | Ratio |
| --- | ---: | ---: | ---: |
| Orders for each customer, with an index | 0.24 ms | 0.37 ms | 0.66 |
| The same without an index | 0.24 ms | 43.7 ms | 0.01 |
| `UNION ALL`, newest 50 | 0.21 ms | 0.65 ms | 0.32 |
| Latest 3, partitions of 10 rows | 0.23 ms | 3.91 ms | 0.06 |
| Running total, partitions of 10 rows | 0.21 ms | 4.08 ms | 0.05 |
| `lag()`, partitions of 10 rows | 0.21 ms | 3.31 ms | 0.06 |
| Latest 3, one partition | 3.74 ms | 4.15 ms | 0.90 |
| Running total, one partition | 6.64 ms | 4.12 ms | 1.61 |
| `lag()`, one partition | 1.20 ms | 4.45 ms | 0.27 |

A running total misses the limit if one partition is the whole table and its
first row changes: each output row then changes.
This is the worst case. A row that comes at the end of the order, the usual
case, changes no other total. The plan still computes the partition again, but
gives one changed row, as `lag()` does here. Its time should thus be near the
1.20 ms of `lag()`. This was not measured.

Queries with plain columns against `dda467216`, the state before set
operations. Median of three runs, CPU time of one refresh:

| Query | 10,000: old / new | 1,000,000: old / new |
| --- | ---: | ---: |
| `order-book` | 124.4 / 124.9 µs | 126.0 / 136.8 µs |
| `orders-by-status` | 109.8 / 110.1 µs | 112.3 / 110.0 µs |
| `customer-orders` | 117.4 / 117.6 µs | 118.0 / 118.0 µs |
| `sales-by-region` | 109.8 / 109.8 µs | 111.0 / 111.3 µs |
| Filter | 116.0 / 120.2 µs | 116.7 / 118.0 µs |
| Order by an amount | 111.8 / 113.7 µs | 113.8 / 113.7 µs |

`order-book` at 1,000,000 orders missed the limit of 5% with 9%. Five more
runs of each state gave 131.2 and 131.8 µs, so this was noise.
