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

An incremental sum accepts signed integers. For each group, keep the
sum and the magnitude, which is the sum of the absolute values. If the
magnitude fits a signed SQLite integer, every partial sum of the
current rows fits too, in any scan order. Otherwise fail the step.
With mixed signs a total can fit while SQLite reports an overflow for
a partial sum, and that depends on the scan order. The caller must also
check the range of the column type and of the result codec.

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

## Subqueries, set operations and averages

`SemiJoin` maintains `x IN (SELECT ...)` and `EXISTS` with an equality
correlation. `Anti` gives `NOT EXISTS`. The operator indexes the left
rows by key and counts the right rows of each key. Only a change between
zero and more than zero right rows affects the other rows of a key. An
additional match does no work on the left rows. When a key becomes
visible, insert its new left rows. When it becomes hidden, retract its
old left rows. This rule includes changes to both sides in one step.

A key of `None` represents a null in an equality comparison. It matches
nothing, not another null. A semi-join drops such a left row and an
anti-join keeps it. For a key of more than one column, use `None` if any
of the columns is null. For `IS`, use a key that contains the null as a
value.

`NOT IN` is not an anti-join on its value. The rules here apply to a
single value on the left. Use SQLite for a `NOT IN` with a row of more
than one value. If the subquery has no rows,
the test is true, even for a null on the left. Otherwise, a null on
either side makes the test unknown when there is no match. Compose three
anti-joins to get this result in a `WHERE` clause. Use the correlation
key, or one constant key if the subquery has no correlation:

1. Test the left rows with a null value against all subquery rows, by
   correlation key only.
2. Test the other left rows against the subquery rows with a null value,
   by correlation key only.
3. Test the output of step 2 against the subquery rows with a value, by
   correlation key and value.

Add the outputs of steps 1 and 3. A left row occurs in only one of them.
This composition keeps rows for which `NOT IN` is true. It does not tell
false from unknown, so do not use it for the value of the expression in
a select list. A correlation that is not an equality needs another plan.

`SemiJoin::step_bounded` charges one unit for each left row that it
contributes, including rows whose changes cancel. One subquery row can
affect all left rows of its key. If the budget runs out, the step changes
no state. Discard the query and use SQLite, as for a join. The limit does
not bound the input batches, the indexes or their bytes.

`Batch::union_all` adds the weights of two batches. `SetOperation` gives
`UNION`, `INTERSECT` and `EXCEPT`. It counts the copies of a row on each
side and emits the row at most once. In a set operation, two nulls are
equal, unlike in a join key. The two inputs must have the same columns.
The caller must supply rows whose Rust equality is the equality that
SQLite uses for the operation. SQLite evaluates a sequence of set
operations from left to right, so connect the operators in that order.

An aggregate with `DISTINCT` counts the copies of each value in a group.
Only the first copy and the last copy change the aggregate. Remove the
nulls first, because `Totals::count` includes them. Then `Distinct` on
the group and value, followed by `Group`, gives this result. Count all
rows of the group separately: a group with only nulls still exists, with
a count of zero and a null sum and average. A plan with
more than one aggregate per group can count the values in its own state
instead. `DISTINCT` does not change `MIN` or `MAX`.

For `AVG`, retain the exact integer sum and the count of values that are
not null. `Totals::count` is that count only if the input has no nulls.
Call `average` only for output. It divides as SQLite does when
all inputs are integers and the sum of their absolute values fits a
signed 64-bit integer. Do not store the quotient or compute a new
average from an old one. If that sum does not fit, use SQLite, which
can continue with an approximation.

## Duplicates, ties and nested limits

A query can return equal rows, and its `ORDER BY` need not decide between
different rows. `OrderedBag` keeps the number of copies of each pair of
sort key and visible row. It orders rows by sort key and then by the row
itself. Its output gives each copy a number, from zero. Use the sort key,
the row and this number as the key of `Ordered`. Remove the copy with the
highest number first. Equal copies are interchangeable, so the choice is
not visible.

A tie is one sort key with two or more different rows. Copies of one row
are not a tie. SQL does not define the order in a tie, and SQLite can
return an order that is different from the one here. A watch can use any
valid order in a tie. Without `ORDER BY`, all rows have the same sort key.
The contents of the row decide a tie, so a row that does not change
keeps its place after each step and after a new seed. The visible row
must not contain hidden columns, because they would affect the order.

With `LIMIT` or `OFFSET`, the same order decides which tied rows are
visible. The window is thus a valid result of the query, but SQLite can
show different rows of a tie that an edge of the window divides. A new
row in such a tie can replace a visible row if its contents sort first.

When you compare a result with SQLite, divide the rows into groups with
the same sort key. The groups must have the same order and the same
number of rows. If all rows of a group are visible, the rows and their
numbers of copies must be equal. If an edge of the window divides a
group, each visible row must belong to that group, with no more copies
than exist. Do not ignore the order of the groups.

`TopK` applies `LIMIT` and `OFFSET` in a derived table. It retains all
rows but outputs a batch with only the changes of the window. It has no
row order, because the outer query sets its own.

A step compares the old window with the new one from the first row, so
its cost includes the rows that `OFFSET` skips. If the window is full and
all changes sort after its last row, by sort key and then by row, the
step does not examine the window.

`OrderedBag::step_bounded` charges each copy that it adds or removes,
before it creates the copy. `TopK::step_bounded` charges each different
pair of sort key and row that it visits, once for the old window and
once for the new one. This includes the pairs that `OFFSET` skips. If
either budget runs out, the state does not change.

## Outer joins with a condition

`OuterJoin` maintains `LEFT`, `RIGHT` and `FULL` joins with an equality
key and an additional `ON` condition. A left row can have right rows with
the same key and still have no match, because the condition is not true
for any of them. For each row of a side that the join preserves, the
index keeps the total number of matching copies on the other side. The
row appears with nulls if and only if this number is zero.

A step visits the same pairs as an inner join. For an existing row, it
adds the change of its matches. For a new row, it counts all matches.
It then compares the old and the new number, so a step that replaces the
only match does not emit a row with nulls. A chain of an inner join, a
filter and an anti-join gives the same result, but keeps each preserved
row a second time.

A key of `None` matches nothing. If the join preserves its side, the row
appears with nulls. Without an equality in `ON`, use one constant key.
The step then visits all pairs of changed rows with the other input, and
the budget limits this work.

The condition must be true, not unknown, for a match. It must always give
the same answer for the same two rows. For a pair that the step retracts, the
condition gets the old rows, so it must not read current data. If both
sides change, it can also get a new left row with an old right row that
never occurred in one snapshot. The changes of such a pair cancel, but
an error from the condition still fails the step. The condition can
return an error type of the caller, for example a storage failure that
must not lead to a fallback. Do not apply an `ON` condition to
the input of a side that the join preserves: a row that fails it must
still appear with nulls. A condition on only the right input can filter
that input before a `LEFT` join, but not before a `FULL` join. Apply
`WHERE` to the output of the join.

The budget charges each visited pair before it evaluates the condition,
including pairs that do not match. For each key, it also charges each
row whose copies with nulls change, even if the changes of two keys
cancel. If the step fails, the state does not change.

## Real numbers

`RealSum` keeps an exact sum of real values as a short list of doubles
that do not overlap. It rounds only when it gives the total. A removal
thus subtracts the exact value and leaves no error. The total depends
only on the current rows, not on the sequence of changes or on the row
order, so a new seed gives the same result.

SQLite keeps an approximate sum with an error term, and its result can
depend on the row order. `SUM` and `AVG` can thus differ from the result
here. Usually only the last digits differ. If large values cancel, the
complete result can differ, so a tolerance relative to the result is not
sufficient. For `n` rows with the sum `S` and the sum `T` of the absolute
values, allow `4u|S| + 4(nu)²T`, where `u` is 2⁻⁵³. For `AVG`, divide this
by `n` and add `u` times the average. Allow a difference only in a column
that contains such an aggregate. Compare all other values exactly.

If the sum or an intermediate value is not finite, the step fails and
the plan uses SQLite. The order of the changes can decide whether this
occurs, but it never changes a result that the step gives.

`average_real` divides the rounded sum by the number of values that are
not null. If no value remains, the sum must be exactly zero. Otherwise,
the changes are not valid.

`Number` is a key for integers and real numbers. It compares their
mathematical values without rounding, as SQLite does: 1 equals 1.0, and
negative zero equals zero. Use it for the keys of joins, groups,
`DISTINCT`, set operations and the order. It does not keep the type or
the sign of zero, so keep the visible value separately.

## Joins with rows outside the operator

`join_sides` gives the change of an inner join without a copy of its
inputs. Each input has a side that supplies the rows of one key.
`JoinIndex` is a side in memory. A side can also read SQLite through an
index. The two sides of a join can be of different kinds.

A side in memory has the state before the step, and SQLite has the state
after it. With the changes `dL` and `dR`, and the rows `L` and `R` that
the sides give, the output is:

```text
dL x R + L x dR + c * dL x dR
```

If both sides have the state before the step, `c` is 1. If both have the
state after it, `c` is -1. Otherwise it is 0. The step does not need to
build the old rows of a key.

Both changes must be complete and consolidated. Two sides that read
SQLite must read the same snapshot, the one at which the changes end. A
side must apply the same filter to its rows as to its changes. The
operator reads a key at most once for each side, in ascending order. It
does not read a side if the other input has no change. If both inputs
change a key, it checks that the rows agree with the changes. This check
does not find all missing changes, so a gap that the caller knows of
always needs a new seed.

The output is a sequence of weighted pairs. The same pair can occur with
opposite weights in any order. A group can add the pairs directly and
check its counts after the step. A tree of all pairs is not necessary
there, and it takes most of the time when one key has many rows. The
reader and the receiver of the pairs charge their work. After an error,
discard the plan. `JoinIndex::apply_delta` is faster than `stage` and
`apply`, but an error can leave a part of the change.

`RealSum::add_sum` adds the exact value of another sum. Two sums are
equal if their exact values are equal, but they have no order. Do not
use a sum as a key or as part of a row in a batch.

## Aggregates before a join

`PartialJoin` aggregates one input of an inner equality join before the
join. It keeps one `Tally` for each join key and each value of the
`GROUP BY` columns of that input, and none of the rows. A `Tally` has the
number of rows, and the count and the sum of each argument.

The counts and sums are linear. Thus, the operator passes on the
difference of a `Tally` and not its old and new values. The change of the
result is the sum of `weight` times `Tally` over all outputs. With the
difference `dT` and the rows `R` of the other side:

- if `R` has the state before the step: `dT x R + T_new x dR`;
- if `R` has the state after the step: `dT x R + T_old x dR`.

Use it only if each argument and filter reads one input. An argument of
the other input uses the number of rows of the `Tally`. `MIN`, `MAX`,
`DISTINCT` and outer joins need another state.

A sum of one key can leave the range of `i64`, because the key possibly
has no partner. Check the range only in the group above the join, and
check the sum of the absolute values: SQLite can overflow at an
intermediate sum. A real sum or difference that is not finite fails the
step, also for a key without a partner. The
caller gives the type of each argument, and a value of another type is an
error.

The operator needs the old and new row of each change. An impossible
state, for example a negative count, is `Underflow`. But a missing old
value can also give a wrong sum that looks possible. Thus, an unknown old
value always needs a new seed.
