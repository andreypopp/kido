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
2. `logical.rs` is the result: a list of nodes (scan, filter, compute,
   join, aggregate, map, distinct) in which each node names its inputs by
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

- Use ASCII identifiers and double quotes around a dotted table name. A
  query can include `--` line comments, `/* ... */` block comments and a
  trailing semicolon. An alias can come with or without `AS`.
- Use a `SELECT`, or several with `UNION ALL`, `UNION`, `INTERSECT` or
  `EXCEPT` between them. See [Compound queries](#compound-queries). The
  sources can be tables, queries in
  parentheses and the members of a `WITH` list. Expressions can hold
  queries. See [Nested queries](#nested-queries). The sources come
  together with a comma, `JOIN`, `INNER JOIN`, `CROSS JOIN`, or `LEFT`,
  `RIGHT` or `FULL JOIN`, also with `OUTER`. `ON` can be any expression
  or absent, or `USING` names the columns. Give the inputs different
  names. A self-join needs aliases. See [Joins](#joins).
- Select `*`, `alias.*` and expressions. Expand `*` in source order.
  Within each source, use the order of the columns in the verified
  SQLite table. The name of an output without an alias is its text.
- An expression can combine columns, literals and parameters with each
  operator and each scalar function of SQLite that gives the same result
  for the same arguments. It can be in the output, `WHERE`, `GROUP BY`,
  `HAVING`, `ORDER BY` and in the argument of an aggregate. SQLite
  computes it from its original text. See
  [Expressions](#expressions).
- The aggregates are `COUNT`, `SUM`, `AVG`, `TOTAL`, and `MIN` and `MAX`
  with one argument, each also with `FILTER (WHERE ...)`, and
  `COUNT(DISTINCT x)`. A query can combine several. A sum, an average or
  a total of a column needs an integer or `REAL` column. An average and
  a total are always real. Without non-null values, a sum and an average
  are `NULL` and a total is `0.0`. A minimum or maximum of a boolean is
  an integer.
- With grouping, a term can use group keys, aggregates and expressions of
  them. It can also use each column of a source that a group key
  decides. A plain column in `GROUP BY` decides a source if it is the
  primary key of that source. An equality of an inner join or of `WHERE`
  decides a source if it equates its primary key with a group key or
  with a column of a decided source. The `ON` of a `LEFT JOIN` can decide
  only the joined source, in the same way and only without another
  condition. It never decides a source on the left. In a query with a
  `RIGHT` or `FULL JOIN`, only the primary key itself decides. A
  global aggregate has at most one row. `DISTINCT` applies only to a
  projection without grouping or aggregates, and its order terms must be
  selected.
- The engine itself tests a `WHERE` or `HAVING` term that compares a
  column or an aggregate with a value of its kind, by `=`, `==`, `!=`,
  `<>`, `<`, `<=`, `>` or `>=`, or that uses `IS NULL`, `IS NOT NULL` or
  `IN` with a list of values, and `AND` and `OR` of such terms. The
  other terms go to SQLite, and run after these. In a term that the
  engine tests, a number with a fraction or an exponent can have up to
  15 significant digits and a power of ten from -10 to 19 after the
  digits become one integer. Beyond these limits Rust and SQLite can
  read different values. An integer and a real compare by exact value.
- Names follow SQLite. A name in `WHERE`, `GROUP BY` or `HAVING` is first
  a column, then an alias of the output. A complete `ORDER BY` term is
  first an alias, also in parentheses or with `COLLATE`. A bare integer
  in `ORDER BY` or `GROUP BY` is the number of an output column.
- `ORDER BY` terms can specify direction and null placement. `COLLATE
  NOCASE` on a text column is possible there. The order need not be
  total, and a query needs no `ORDER BY`. [Tied rows](#tied-rows) tells
  which rows the plan then shows. Groups that `HAVING` hides still count
  against the state limits.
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
does not. A `REAL` column keeps it, so a view of such a table uses SQLite
until the value is gone. It also includes a value of 2^960 or more, positive or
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

## Joins

An equality of two columns of one kind is the key of a join. Without such
an equality, a join compares each pair of rows. It has a plan while its
work stays below the limit of a step. The engine never changes the order
of the joins, so `FROM a, b, c` without an equality between `a` and `b`
compares all their pairs.

| Condition | Where it runs |
| --- | --- |
| `ON` of an inner join, and `WHERE` | One set of terms. An equality is a key or a part of the join of its later source. |
| A term of this set that reads one source which no join can pad | On the rows of that source, before the joins |
| `ON` of a `LEFT JOIN` | In the join. A term that reads only the joined source runs on its rows before the join. |
| Each `ON` in a query with a `RIGHT` or `FULL JOIN` | In its own join, and `WHERE` runs after all joins |

`USING (k)` is an equality of the joined table and of the leftmost table
that has `k`. The unqualified name then means one column:

| Join | The value of `k` |
| --- | --- |
| Inner, `LEFT` | The leftmost column |
| `RIGHT` | The column of the joined table |
| `FULL` | The one that is not `NULL`, with the affinity of the columns, but shown as a number for a boolean |

SQLite does not report that it reads the columns of `USING`. The plan must
have them for both tables, and each table that SQLite opens must be in the
plan (`storage/sql/query.rs`, `reads`). `NATURAL` names no columns, so this
check is not possible for it.

These joins use SQLite: `NATURAL`, joins in parentheses, an output alias or
an aggregate in `ON`, an outer join whose `ON` reads a later table, and
these forms of `USING`:

- two columns of different kinds
- a name that three or more tables have, in a query with a `RIGHT` or
  `FULL JOIN`
- with a `FULL JOIN`, `*`, and in a query with groups the merged name in an
  expression, or a column of one table beside the merged group key

A seed reads the joined sources of each `LEFT JOIN` first. Padded rows
that no snapshot has then do not reach the expressions.

## Nested queries

A nested query is a source of the query around it. It has its own scans,
joins, filters and aggregate, and gives its changed rows to the join
chain around it. No operator of the engine knows about subqueries.

The queries over `json_each` and `json_tree` in
[Expressions](#expressions) are no nested queries.

| Form | How it joins |
| --- | --- |
| Query in `FROM` or `JOIN`, member of `WITH` | At its place, as a table. A member that is used twice becomes two sources. |
| Query in an expression | After all joins, with a `LEFT JOIN` that finds at most one row |

A query in an expression can be in the output, `WHERE`, `HAVING` and
`ORDER BY`. It can read the query directly around it only by equalities
between an inner and an outer column of one kind, as `AND` terms of its
`WHERE`. The inner columns become the group keys of the nested query and
the keys of the join. One changed child then changes only the rows of its
parent. A nested query without such a term gives one value, and its change
touches all rows around it.

| Expression | What the nested query keeps for each key |
| --- | --- |
| `(SELECT count(*) ...)` and other aggregates, also in expressions | The aggregates. The query around computes the expression, so that a parent without children has a count of 0 and a total of 0.0. |
| `EXISTS`, `NOT EXISTS` | A count. A `LIMIT` of 1 or more has no effect. |
| `x IN (SELECT y ...)`, `NOT IN` | A group for each `y`, and a count of the rows and of the values that are not `NULL`. With these the result can be `NULL` as in SQL. |
| `(SELECT col ... WHERE id = outer.col)`, `id` is the primary key | The row |
| `(SELECT col ... ORDER BY ... LIMIT 1)` | All rows in order. Ties go by the primary key. |

A query can stand beside an aggregate without `GROUP BY`, as in `SELECT
count(*), (SELECT count(*) FROM b) FROM a`. The aggregate then becomes a
nested query with one row, the block around it joins the other queries, and
`HAVING` is its `WHERE`. The queries in a `SELECT` without `FROM` are joined
in the same way.

The compiler follows the names of SQLite: a column of the nested query
comes first, then its output alias, then a column around it. The names of
a `WITH` list hide tables in all its members.

A column of a nested query keeps its kind if it is a plain column, a
count or a sum of integers. Other columns have no known kind. They cannot
be the key of a join, and SQLite computes each expression with them. A
sum, an average or a total of reals can go only to the output, where it
has the same tolerance as in a query without nesting.

These forms use SQLite:

- a query in `ON`, `RECURSIVE`, and a member that reads itself or a later one
- in a query in `FROM`, a `LIMIT` or `OFFSET` that is an expression, negative
  or `NULL`, and one after an `ORDER BY` of a sum or an average of reals
- a condition with the query around that is not such an equality, or that
  skips a level
- `GROUP BY` or `HAVING` in a query in an expression, and an aggregate
  whose argument reads the query around, because SQLite can give this
  aggregate to that query
- `IN` between other values than plain columns of one kind or a text column
  and an element of a list, or over a
  query with an aggregate, `DISTINCT` or `LIMIT`, and
  `x IN ((SELECT ...))`, which SQLite reads as a list with one value
- in a query in an expression, `OFFSET`, a `LIMIT` other than 1, and no
  `LIMIT` if several rows are possible
- a correlated aggregate inside an expression with a parameter
- `CAST` or `COLLATE` in an output column of a nested query, and other
  uses of a sum of reals than the output. The output can also be an
  expression, such as `round(avg(price), 2)`, through several levels
- a column outside the aggregates of a query without `GROUP BY`, and in its
  `HAVING` a name that is a column and also an alias
- a `SELECT` without `FROM` in which no query always has one row, and with
  `WHERE`
- in a query with groups, a column of a nested query that no group key
  decides. If a join can pad the nested query, its own key decides it only
  if it is the primary key of the one table there
- a string literal with the text `koapp_ivm`, the name that the compiler
  uses in its programs
- more than 12 levels or 64 nested queries, with each member of `WITH`
  counted at each place that reads it

### LIMIT in a query in `FROM`

A query in `FROM` or `JOIN`, a member of `WITH` and a nested compound query
can have `LIMIT` and `OFFSET`. `ivm_plan/execute/limit.rs` keeps all input
rows of that `LIMIT` in order, as the outermost `LIMIT` does, and passes on
only the changes of its window. A deleted row is thus replaced by the next one
without a read of the table. A change behind the window costs no walk. A
change in it or before it walks `OFFSET` and `LIMIT` rows. The latest-row form
`(SELECT col ... ORDER BY ... LIMIT 1)` uses the same node, with one window
for each key.

The portions of a seed only store the rows. When all tables below the node are
read, and before the rows of the next table, the seed gives the window in
parts. A row that is in the window of the first portion only thus does not
reach a join or a program, where a bad value would end the plan, and the rows
around it are not first joined without their match. The windows of "Window
functions" are computed at the same point.

Rows that are tied at the edge go by the hidden terms of "Tied rows", so the
choice is stable. Without `ORDER BY`, these terms alone are the order. The
first comparison adds them to the `ORDER BY` of that query, as it does for
windows, and the rows of this changed text never go to the client. Other tied
rows can change the number of the rows around them, so the plan must have as
many rows as the changed text, not as the statement. If SQL cannot name a term, the text stays as it is, and SQLite answers if a tie at the
edge gives other rows.

A seed reads the tables of the deepest queries first.

## Compound queries

Each arm is a nested query. The operators run from left to right, as in
SQLite. `UNION ALL` passes the changes of its arms on. The other operators
count each different row for both sides, and give a change when the row
enters or leaves the result (`ivm/set.rs`). A compound query can be the
statement, a source in `FROM` or `JOIN`, or a member of `WITH`.

The number of the arm is a part of the identity of a row after `UNION
ALL`: equal rows of two arms are two rows, and a row that moves to another
arm gets a new key. After the other operators only the visible columns
count, so such a row keeps its key.

SQL takes `1` and `1.0` for one row. All arms share one check for this,
because the two values can come from different arms and commits. If a
computed column gets both, the plan ends.

These forms use SQLite:

- a compound query in an expression, `VALUES`, and an arm without `FROM`
- a column with different kinds or affinities in two arms, for example a
  column and a computed value. `UNION ALL` as the statement can have them,
  because it only shows the values, but not if one of them is a boolean
- a boolean column and a literal `NULL`, if the `NULL` is in the first arm,
  or in any arm of a nested query. SQLite then shows the boolean as a number
- a literal `NULL` in an arm of another operator than `UNION ALL`
- a sum of reals, but for the output of `UNION ALL`
- `COLLATE`
- `ORDER BY` with an expression, with a name of a later arm, or with a
  column name without an alias if the first arm has several sources

## Window functions

The plan computes `row_number`, `rank`, `dense_rank`, `lag`, `lead`,
`first_value`, `last_value`, and `count`, `sum`, `avg`, `total`, `min` and
`max` with `OVER`. The windows can be inline or in a `WINDOW` clause, also in
nested queries and arms. The usual form is the latest rows for each parent:
`row_number() OVER (PARTITION BY ... ORDER BY ...)` with `WHERE n <= 3` around
it.

One node for each different window (`ivm_plan/execute/window.rs`) stands after
the joins, `GROUP BY` and `HAVING`, and before `DISTINCT`, the order and
`LIMIT`. It keeps its input rows by partition. A step computes each partition
that a change touches again, and passes on the rows whose value differs. Sums
of reals are computed new from the rows, so no error adds up.

The portions of a seed only store the rows. The last part of the seed computes
the partitions in several calls, and other work of the storage thread can run
between them.

A step on a very large partition would make each write of the app wait. It
stops before this work if the partitions that it touches have more than 100,000
rows, or more than 10,000 rows and also more than a third of all rows. A seed
stops at such a partition. The view then uses SQLite, and tries a plan again by
the third row of the table in [Seeds, work and the return to a
plan](#seeds-work-and-the-return-to-a-plan).

These forms use SQLite:

- a frame other than the default one or the whole partition, `FILTER`,
  `DISTINCT` and `COLLATE` in a window
- other functions, for example `ntile`, `nth_value`, and `group_concat` or a JSON
  aggregate with `OVER`
- an offset of `lag` or `lead` that is not a constant and at least zero, and
  a default of another type than the value
- a window name that occurs two times. SQLite takes the last one
- a window in a query in an expression
- a window function over reals that adds them, but for the output

## Lists in FROM

`json_each` and `json_tree` can be a source of `FROM` after another one:

    SELECT j.value AS tag, count(*) AS n
    FROM "todo.Todo" t, json_each(t.tags) j
    GROUP BY j.value

The join is a comma, `JOIN`, `CROSS JOIN` or `LEFT JOIN`, with or without
`ON`. The arguments are expressions over the sources before it, also over an
earlier list. Everything that a query can do with the rows of a join it can
do with these rows, also in a query in `FROM`, a `WITH` member and an arm of a
compound query.

The rows of a list depend only on the row before it. So it is a stage of the
join chain without an index and without memory of its own (`Each` in
`execute/chain.rs`). A changed row goes through it with its old and its new
list. SQLite reads the list on the private connection, in a program that
gives many rows (`Scalars::rows`).

The identity of a row is that of the rows before it and the place of the
element in its list. An element that stays at its place keeps its key when
another element changes. `id` of `json_each` does not have this property, but
it has the same order, so the changed text for tied rows uses it.

The columns of a list have no known kind and the BLOB affinity. SQLite
converts nothing when it compares such a column with a TEXT column, so only
an equal text matches. This makes `p.id = m.value` in `json_each(t.memberIds) m
JOIN "team.Person" p ON p.id = m.value` a key of the join. The same holds for
`p.id IN (SELECT m.value ...)`, for `m.value IN (SELECT p.id ...)` and for a
query in an expression with `WHERE p.id = m.value`. SQLite computes the other
comparisons, and `Affinity::Blob` keeps the difference to a value
without affinity. The guards for computed values, such as 1 and 1.0 in one
group key, hold for these columns.

These forms use SQLite:

- a list as the first source of `FROM`
- a `RIGHT` or `FULL JOIN` or `USING` in the same query
- `jsonb_each` and `jsonb_tree`
- the hidden columns `json`, `root` and `rowid`, and in the arguments an
  unqualified name of a column of the list
- a list beside a table, in a query in an expression that reads the query
  around it
- an expression with an element and a JSON function that is not in the list
  under [Expressions](#expressions), because SQLite could see that the
  element was JSON
- a compound query that puts a text column and an element in one column

## Lists over groups

`group_concat`, `string_agg`, `json_group_array` and `json_group_object` join
the values of a group. The usual use is a row with its children:

    SELECT t.id, (SELECT json_group_array(json_object('id', i.id, 'title', i.title)
                         ORDER BY i.n)
                  FROM "todo.Item" i WHERE i.todoId = t.id) AS items
    FROM "todo.Todo" t

They can be in each place where a plan can have another aggregate, with
`ORDER BY`, `FILTER` and `DISTINCT` in the call.

SQLite computes the text of each member in a program, and the engine only
joins the texts (`execute/list.rs`). A group keeps its members in order and
its joined text. A change of one member joins the text of its group again, and
no other group does work. The first load joins the texts after it has all
rows. A step or a first load that must join too many members stops by the
rules of a large partition ([Window functions](#window-functions)), and SQLite
answers. Each member counts with its texts as memory of the plan.

SQL gives tied members, or all members of a call without `ORDER BY`, no order.
The plan orders them by the primary keys of the joined rows, so the order is
stable. The comparison of the first result adds the same terms to the `ORDER
BY` of the call, as for [tied rows in a window](#ties-in-a-window). SQLite can
show another order when it answers.

**A list in a query in an expression is a text.** SQLite 3.55.0 drops the JSON
subtype where a value leaves a query. Earlier versions kept it, thus also most
`sqlite3` programs:

| Expression | Result |
| --- | --- |
| `json_object('items', (SELECT json_group_array(n) ...))` | `{"items":"[1,2]"}` |
| `json_object('items', json((SELECT json_group_array(n) ...)))` | `{"items":[1,2]}` |
| `json_object('items', json_group_array(n))` | `{"items":[1,2]}` |

Beside a window function a list in the output is a text too, because SQLite
then computes the groups in an inner query: `json_array(json_group_array(n))`
gives `["[1]"]` there. `HAVING` still sees JSON.

The plan gives the same as SQLite for each. Without members,
`json_group_array` gives `[]`, `json_group_object` gives `{}`, and the others
give `NULL`. A `LEFT JOIN` without a match has one member, `[null]`.

These forms use SQLite:

- `jsonb_group_array` and `jsonb_group_object`
- `DISTINCT` with an `ORDER BY` of another value than the argument
- a JSON aggregate over an element of `json_each` or `json_tree` in `FROM`, if
  SQLite could see that the element was JSON, as in `json_group_array(j.value)`
- a list in a JSON function in the arguments or the `OVER` of a window
  function. SQLite keeps the subtype there for only one of several windows
- `group_concat` over a sum of reals
- a list from a query in `FROM` in a JSON function, or a JSON function in a
  query in `FROM` that a JSON aggregate reads
- `json_object` around a query in an expression, in a `SELECT` without `FROM`

These values discard the plan: with `DISTINCT`, an integer and a whole real
that are equal, or a value that is JSON in one row and the same text in
another, because SQLite keeps the text of one of them; a name in
`json_group_object` with a NUL character; and a joined text over 16 MiB.

## Expressions

The compiler collects the expressions of a query into at most one
program for each of these places. A program has a list of expressions
and one filter, and SQLite computes both in one call.

| Place | Expressions |
| --- | --- |
| With the rows of one source | They read only this source, and no `LEFT JOIN` can pad it. The cached row keeps the values, so SQLite computes them once for each change of the row. |
| In a join | The terms of its `ON` that the engine does not test itself. |
| After the joins | They read several sources, or a source that can be padded. |
| After the aggregate | They read group keys and aggregates. |

After the joins and the aggregate, SQLite computes the values again for a
row that leaves. The result is the same, because each function of a
program depends only on its arguments.

`storage/sql/scalar.rs` runs the programs on a private connection in
memory without tables, where only `json_each` and `json_tree` can be read,
and only a program with such a query can call an aggregate. Each plan with
programs has its own, about 100 KB to 200 KB, which counts as memory of the plan. Its errors in a value
discard the plan. A failure of the connection itself ends the read with
an error and is no reason to use SQLite.

A query that reads only `json_each` or `json_tree` of the row around it is
also a computed expression, alone, in `EXISTS` or in `IN`: `(SELECT count(*)
FROM json_each(t.tags))`, `EXISTS (SELECT ... FROM json_each(t.tags) WHERE
...)` and `x IN (SELECT ... FROM json_each(t.tags))`. It joins nothing and
SQLite computes it with the row. It can have:

- `WHERE`, `GROUP BY`, `HAVING`, `DISTINCT`, `ORDER BY`, `LIMIT` and `OFFSET`
- the aggregates `count`, `sum`, `total`, `avg`, `min`, `max`,
  `group_concat`, `string_agg`, `json_group_array` and `json_group_object`,
  with `DISTINCT`, `FILTER` and `ORDER BY`
- several lists of the row, with a comma, `JOIN`, `CROSS JOIN` or `LEFT
  JOIN`. A list can read an element of an earlier one, as in
  `json_each(t.items) a, json_each(a.value, '$.tags') b`

Without `ORDER BY` the elements come in the order of the list, as in SQLite.
A sum of reals is exact here, because each change of the row computes it
again.

The compiler (`ivm_plan/syntax/each.rs`) reads names as SQLite does: a name
of a column of `json_each`, such as `id`, means that column, not a column of
the row. These queries use SQLite:

- an aggregate that reads columns of the row and none of a list, as in
  `(SELECT max(t.n) FROM json_each(t.tags))`. SQLite gives it to the query
  around
- a query alone whose output is only a column of the row
- another table, another query, a compound query, `WITH` or a window
  function inside, and `USING`, `NATURAL`, `RIGHT` and `FULL`
- in the arguments of `json_each`, the name of one of its columns without
  its source, which SQLite reads as a column of that `json_each`, and with
  several lists such a name in any place
- a source around it with the name of a source inside, and an alias inside
  or in the output that takes the name of an outer column. A whole term of
  the inner `ORDER BY` can name an output of that query
- `json_each` or `json_tree` as a name of a table, of a `WITH` member or of a
  source around it
- a query beside `x IN ()`, `TRUE OR` or `FALSE AND`, which SQLite removes
  before it compiles the query

An element of a list, as in `(SELECT value FROM json_each(t.tags) LIMIT 1)`,
has an affinity, as a `CAST` has. The rules for a `CAST` hold for it: no plan
as a group key inside a larger expression, or as an output column of a
query in `FROM` or `WITH`. Aggregates have no affinity and no such limit.

These forms use SQLite:

- table functions other than those in
  [Lists in FROM](#lists-in-from), and the forms that
  [Nested queries](#nested-queries), [Compound queries](#compound-queries)
  and [Window functions](#window-functions) list
- the other aggregates, and `DISTINCT` in an aggregate other than `COUNT`
- functions that read the clock or the time zone or give random values.
  The rows show the values of the last refresh, which only a change of a
  source table causes
- `COLLATE` in an output of `DISTINCT`, a group key or the argument of an
  aggregate, and in `ORDER BY` other than `NOCASE` on a text column
- a column that no group key decides
- a group key that is a `CAST` or an element of a list, inside a larger
  expression
- an expression that has an aggregate or a computed group key and also
  `COLLATE`, `subtype` or a function whose name starts with `json`, other
  than `json_each`, `json_tree`, `json_extract`, `json_type` and
  `json_array_length`, which read a text and JSON in the same way.
  SQLite does not see the collation of the replaced value or whether it
  was JSON. Another expression of the query can have them. `->` and `->>`
  read a text and JSON in the same way, so they have a plan
- a group key that an expression repeats with other parentheses inside,
  as in `abs((x))` for `abs(x)`. Parentheses around the whole key are
  ignored
- the same group key twice, and output columns with equal names
- in `ORDER BY` and `GROUP BY`, a constant that is not a plain literal,
  and `likely`, `unlikely` or `likelihood` around the term, because
  SQLite can read them as the number of a column. `+2` is a plain number
- an expression that is more than 200 levels deep. Chains of `AND`, `OR`,
  `+` and `||` are one level, and parentheses are none

A plan can start and then meet values that it cannot treat as SQLite
does. It is then discarded, and the view uses SQLite until its next try:

- A computed group key, `DISTINCT` column or argument of
  `COUNT(DISTINCT x)` had an integer and a whole real, or `-0.0`. They
  can be in different rows and at different times. SQL takes `1` and
  `1.0` for one value.
- A computed argument of `MIN` or `MAX` had an integer and a real, or
  `-0.0`.
- A computed argument of `SUM`, `AVG` or `TOTAL` had a text.
- The absolute values of the integers in a sum, an average or a total,
  also of a plain column, add up to more than an `i64` holds. SQLite then
  fails or not by the order of the rows.
- An expression gives an error or a blob for a row. SQLite can have
  skipped this row or this part, and then it gives a result.
- `ORDER BY ... COLLATE NOCASE` meets a text with a NUL character.
- A date function gets the word `now`, `localtime` or `utc` from a
  column.

If one commit changes both sides of a join, a step also computes the
expressions for pairs of a new row and an old row, and then removes these
pairs. No snapshot has them, but their values can discard the plan too.

If an expression is an error for a row that a term of the engine or a
join already dropped, SQLite can report the error while the plan still
gives rows.

A computed value that depends on a sum of reals has the tolerance of that
sum. In the first result this applies only to a real value. After a step,
a text or a branch of `CASE` that depends on such a sum can also differ
from a new query.

## Tied rows

Rows are tied if all terms of `ORDER BY` are equal. SQL gives them no
order, so each order is a valid result, also at an edge of a window.
Without `ORDER BY`, all rows are tied.

If the order is not total, the compiler adds hidden last terms, in
ascending order:

| Query | Hidden terms |
| --- | --- |
| Projection | The primary keys of all inputs |
| Grouping | The group keys as written, not the columns that they decide |
| `DISTINCT` | The selected columns |
| Source that is a query | The hidden terms of that query, at each level |
| Projection of a source with `LIMIT` | The `ORDER BY` terms of that source, then the primary keys. The rows thus keep the order of the source, which SQLite usually shows too. |
| `UNION ALL` | The number of the arm, then the hidden terms of this arm. In a nested query with `LIMIT`, the visible columns come first. |
| `UNION`, `INTERSECT`, `EXCEPT` | The visible columns |

A query in an expression adds no hidden term.

Each row thus has one place, which does not depend on the order of the
seed. The hidden terms are part of the identity of a row, but not of the
output. A computed cell that changes only between `2` and `2.0`, or between `0`
and `-0.0`, gives its row a new key, though JavaScript sees equal values. If the order is already total, there are no hidden terms: the
sort values and the visible cells alone are the identity. A row then
keeps its key even if another joined row now supplies the same cells. A
change to a tied row outside the window changes nothing for the client
and gives no new version.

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

### Ties in a window

Rows with an equal window order have no order either, so `row_number()` can
number them in several right ways. The plan orders them by the identity of the
input row: the hidden terms of the table above. `rank`, `dense_rank` and the
sums with the default frame give all tied rows one value, and do not depend on
this.

SQLite can number the rows in another way, and a right plan would then fail the
comparison. If a function depends on the order of tied rows, the comparison
thus runs a changed text, which adds the identity to the terms of that `OVER`.
It does not do this for a window that also has a rank or a running sum, whose
values would change, or if SQL cannot name the identity. It then runs the
original text, and SQLite answers if the rows differ.

The changed text goes through the same authorizer and the same check of the
opened tables as the original. It is only compared: an application never gets
its rows.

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

## Testing

A test that compares rows of a query or a watch compares the values that
the app receives, as `===` does: `NULL`, texts, booleans and numbers. An
integer `2` equals a real `2.0`. The first result of a plan is not a test:
the registry compares it with that of SQLite by kind too.
