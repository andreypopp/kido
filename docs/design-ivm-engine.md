# Incremental query operators

`ko_app_broker/src/ivm.rs` defines the Rust interface. The operators
use the weighted changes of [DBSP](https://www.vldb.org/pvldb/vol16/p1601-budiu.pdf).
They do not read SQLite, interpret SQL or own a subscription.

## A step is one commit

Seed a query from one consistent snapshot. Feed its rows as insertions
through the same operators that process subsequent commits. Keep the
result, the operator state and the position in the change stream together.
Do not apply a commit that the snapshot already contains.

For each source, subtract the old tuple and add the new tuple. Include
fields that only a filter, join, group or sort uses. Combine all changes
of the commit before the step. Do not send uncommitted changes or changes
that SQLite rolled back. A batch sums the signed weights of equal tuples
and omits zero weights. A projection can thus cancel a replacement or
produce more than one copy of a row. Use `Batch::consolidate` for a
sequence of weighted contributions. It checks the signed 64-bit limit
after cancellation. Each call to `Batch::add` instead leaves a complete
batch, so its result must fit that limit immediately.

A watch counts distinct changed keys by physical table and raw primary
key since its last refresh. Repeated changes to one key count once.
When the watch has all projected rows and at least 64 changed keys,
sort contributions in place by tuple and then by input position.
Combine adjacent equal tuples. The input position preserves the order
of signed addition checks. For smaller changes, the initial seed, or
any refresh that must read a changed row from SQLite, add contributions
to a tree as they arrive. Both paths use the same limits on input,
temporary work, join pairs and output.

The caller must supply valid changes to the source bags. The operators
check the state they retain. For example, a count alone cannot show
whether the caller removed a particular input row that never existed.
Each stateful operator checks the affected entries before it publishes
the step. A query can have several operators. If a later operator fails,
discard the whole query state. Do not publish a partial result or apply
the next commit to that state. Read the result from SQLite and seed again
from a consistent snapshot before incremental processing resumes.

## From SQL to tuples

Use the operators only when the caller can represent SQLite equality,
order and arithmetic exactly. Otherwise use SQLite. A Rust key must
include the effects of affinity, collation, sort direction and null
placement that apply to it. Do not use a JSON encoding for equality or
convert integer identities to floating point. Exclude null keys from
an ordinary equality join. In a group, null keys belong together.

A filter passes the weight of each matching tuple. `AND` binds more
tightly than `OR`. A comparison with null is unknown. A `WHERE` clause
keeps only true results. With only `AND` and `OR` to combine tests, a
false or unknown test can use the same nonmatching state. This rule
does not extend to general negation. Evaluate filters on a left join
after adding nulls for missing matches. A right row that matches the
join but fails the filter must not generate an unmatched left row.

A projection adds weights when outputs coincide. `DISTINCT` retains the
number of copies but changes its output only when that number crosses
zero.

A group change retracts the old aggregate row and inserts the new one.
An empty group disappears. A global aggregate instead has one row even
on an empty input. The first step publishes this row even when the seed
batch is empty. `COUNT(*)` includes every row. `COUNT(column)` counts
only rows with a non-null value in that column. `SUM(column)` is null
without a non-null amount. Keep the row count separate from the count
for each column. A group can still exist when every column count is
zero. Apply all changes to each affected group and check all counts and
sums before replacing any group result. If one fails, discard the step
and use SQLite for the query.

For `MIN` and `MAX`, retain the number of copies of each distinct
non-null value in each group. When the last copy of the current minimum
or maximum is removed, take the next value from this ordered map. Do not
read the group again. Charge each distinct value and its text to the
retained state budget before storing it. Two outputs that need the same
aggregate of the same column share one map.

Apply `HAVING` to the complete old and new rows of a changed group, after
the group operator. Keep the state of a hidden group, because a later
change can make it visible. A group that crosses the boundary enters or
leaves the ordered result as an ordinary insertion or retraction.

Only nonnegative integer amounts are eligible for an incremental sum.
If the total fits a signed SQLite integer, every partial sum of the
current rows fits too, in any scan order. A check of the total alone
would not establish this for mixed signs. The caller must also check
the range of the result codec.

An equality join indexes both inputs by join key. Join the left changes
with the old right input and the right changes with the new left input.
This includes each pair of simultaneous changes exactly once. A change
to one row can still affect all rows with the same key. For example,
when a customer changes region, all matching orders contribute to the
change in sales by region. Feed the joined changes to the group operator
as one batch, not as intermediate results for individual orders.

A join chain starts with the first table. Each subsequent join compares
one column from the preceding inputs with one column from the new table.
Pass the complete change from each join to the next join. Do not refresh
one table at a time: an insertion on one side and a deletion on the
other could otherwise publish a row that was never in a committed
snapshot.

For a left join, a left row with no matching right row contributes one
copy with nulls in the right columns. A null join key never matches,
even when both inputs have a null key. When the first match arrives,
retract the row with nulls. When the last match disappears, insert it
again. Replacing the only match in one step must not create an extra
row. Count the matches for the join key, not the number of different
values in the output.

Use the bounded join for production queries. A chain shares one limit
of 250,000 pair contributions across all stages of a step. Charge
intermediate tuples to the work and retained state budgets. Before a
chain indexes a tuple or combines a pair, charge for the text in the
tuple or pair. A shared text value can need a comparison for each
match. Include the output width in the charge at the last stage. Count
pairs before the join adds them to the output, including pairs whose
changes cancel. A small final result does not imply a small join. If the budget
runs out, the join rejects the step without changing either index. As
with an arithmetic error, invalidate the query and use SQLite. A pair
limit does not bound bytes. The caller must bound the input batches and
row sizes for both the seed and subsequent steps. For large payloads,
index compact row identities or shared row handles.

## Ordered results

Order is a property of the query result, not of a weighted batch. Use a
total key that the query guarantees is unique. For example, the order
book sorts by status, due date with nulls last, then order ID. Equal
display rows can have different keys. Include the key in the change until
the ordered result has processed it, or a move can disappear when the
display values do not change.

For `LIMIT`, retain the full order and a map of the visible window.
The row, cell and byte limits apply to the full result. Skip the first
`OFFSET` rows before taking up to `LIMIT` rows. An insertion or a
deletion before the window can change which rows are visible. Give
each row a fresh public key when it enters the window, even if it was
visible before. Compare the new window with the old one in order.
Do not advance the version for changes that affect only hidden rows.
If the window is full and all changes sort after its last row, skip the
comparison.

Without `LIMIT`, do not infer positions from the order of changes in a
batch. To place an inserted or moved row, find its immediate predecessor
in the final index. The tree path looks up one predecessor per insertion.
The sorted path looks up the first insertion and then walks the final
index in order. If the next insertion is not among the next eight
entries, it starts again with a lookup. This bounds the work for gaps
between changed rows. Retractions keep the old output keys. Each new
insertion gets a fresh key, including a replacement at a different
position.
