# Incremental watches for koapp

Build on `koapp-dashboard` in the `koapp-ivm` branch. SQLite owns the data and defines the result. The broker selects the execution plan. A caller uses the same watch API for either plan.

## Units

1. Add authorized service SQL in the storage child. Protect the catalog. Keep data definitions, bound values, result metadata and error limits consistent with kodb. Distinguish integers from booleans. Support an atomic batch of statements.
2. Implement Rust operators for signed changes, filtering, projection, ordered results, DISTINCT, counts, checked nonnegative integer sums and indexed inner joins. Consolidate a transaction before publication. Include changes to both join inputs exactly once.
3. Build independent sales workloads. Use all four for examples, comparison with SQLite and benchmarks: `order-book`, `orders-by-status`, `customer-orders`, and `sales-by-region`. Include skew, NULL dates, repeated keys, changes to both sides, the last match in a group and many-to-many joins.
4. Share a watch only within the same database, schema, authority, SQL and typed parameters. Seed the result and change position from one snapshot. Capture old and new keys transactionally. Apply changes only after commit. Rebuild on missed changes or uncertainty. Do not retain incremental state without a bound.
5. Compile supported SQL into reusable operators. Keep SQLite requery for all other valid watches. Do not select a plan by example name or assume that a table dependency proves a query shape. Check the original SELECT and parameters against the maintained result on the same committed snapshot in tests.
6. Integrate with the broker after service host integration. Use one authenticated connection and the shared dispatcher. Bound watch, next and unwatch operations. Coalesce slow consumers. Send an initial snapshot and revisioned changes. Reset on a gap. Check the independent SDK reconstruction after every commit. Release resources on cancellation and disconnect.
7. Run release benchmarks against shared prepared SQLite requery and an unobserved write baseline. Use identical file-backed databases, indexes and transaction traces. Separate startup, maintenance, write latency, memory, encoding and delivery. Label fallback. Publish the commands, environment, sample counts and results, including cases where SQLite wins. Do not put wall-clock assertions in CI.

## Completion

Require zero oracle mismatches. Aim for at least 2x lower broker CPU on sparse changes and at most 10% additional p95 write latency against shared requery. Use measured costs to select fast paths. Verify the integrated branch and show the examples before merge. Move the final design and benchmark instructions to the docs and remove this plan.
