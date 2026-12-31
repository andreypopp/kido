//! Watches of nested queries: derived tables and CTEs.

use super::joins::{self, check};
use super::*;

#[test]
fn derived_tables() {
    check(
        &[
            // Grouped, joined and filtered outside.
            "SELECT c.id c_id, c.name, t.n, t.total FROM customer c LEFT JOIN
             (SELECT customerId, count(*) n, sum(amountCents) total FROM orders
             GROUP BY customerId) t ON t.customerId = c.id ORDER BY c.id",
            "SELECT t.customerId, t.n FROM (SELECT customerId, count(*) n FROM orders
             GROUP BY customerId) t WHERE t.n > 1 ORDER BY t.customerId",
            // Equal rows.
            "SELECT t.done FROM (SELECT done FROM item) t ORDER BY t.done",
            "SELECT * FROM (SELECT qty, price FROM item WHERE done) t",
            "SELECT t.qty FROM (SELECT DISTINCT qty FROM item) t ORDER BY t.qty",
            // An aggregate over a grouped table.
            "SELECT count(*), max(t.n), min(t.n) FROM (SELECT parent, count(*) n FROM item
             GROUP BY parent) t",
            "SELECT t.n, count(*) FROM (SELECT parent, count(*) n FROM item GROUP BY parent) t
             GROUP BY t.n ORDER BY t.n",
            "SELECT sum(t.n) FROM (SELECT parent, count(*) n FROM item GROUP BY parent) t",
            "SELECT sum(t.p), avg(t.q) FROM (SELECT price p, qty q FROM item) t",
            // Computed values, without a kind.
            "SELECT t.x, count(*) FROM (SELECT qty + 1 x FROM item) t GROUP BY t.x ORDER BY t.x",
            "SELECT t.x FROM (SELECT qty * 2 x FROM item) t WHERE t.x > 3 ORDER BY t.x",
            "SELECT sum(t.x), max(t.x) FROM (SELECT coalesce(qty, 0) x FROM item) t",
            // Two levels, and a name that only the outer query has.
            "SELECT u.name, u.done FROM (SELECT t.name name, t.done done FROM
             (SELECT c.name, i.done FROM customer c JOIN item i ON i.parent = c.id) t) u
             ORDER BY u.name, u.done",
            "SELECT a.name, b.name b FROM (SELECT id, name FROM customer) a JOIN
             (SELECT id, name FROM customer) b ON a.id = b.id ORDER BY a.name",
            "SELECT i.id i_id, t.name FROM item i JOIN (SELECT id, name FROM customer) t
             ON t.id = i.parent ORDER BY i.id",
            "SELECT i.id i_id, t.name FROM item i FULL JOIN (SELECT id, name FROM customer) t
             ON t.id = i.parent ORDER BY i.id, t.name",
        ],
        WatchPlan::Incremental,
    );
}

#[test]
fn common_table_expressions() {
    check(
        &[
            "WITH open AS (SELECT parent, count(*) n FROM item WHERE NOT done GROUP BY parent)
             SELECT c.id c_id, o.n FROM customer c LEFT JOIN open o ON o.parent = c.id ORDER BY c.id",
            "WITH a AS (SELECT id, parent FROM item), b AS MATERIALIZED (SELECT parent, count(*) n
             FROM a GROUP BY parent) SELECT * FROM b ORDER BY parent",
            "WITH a(k, label) AS (SELECT id, name FROM customer)
             SELECT x.label, y.label other FROM a x JOIN a y ON x.k = y.k ORDER BY x.label",
            "WITH c AS (SELECT c.id, c.name FROM customer c)
             SELECT c.name FROM c ORDER BY c.name",
        ],
        WatchPlan::Incremental,
    );
}

#[test]
fn nested_queries_that_sqlite_keeps() {
    check(
        &[
            "SELECT t.id i_id FROM (SELECT id FROM item ORDER BY id LIMIT 2) t ORDER BY t.id",
            // The collation of a column holds for the query around.
            "SELECT t.x FROM (SELECT name COLLATE NOCASE x FROM customer) t WHERE t.x = 'ANN' ORDER BY 1",
            // The affinity of a CAST.
            "SELECT t.z FROM (SELECT CAST(qty AS TEXT) z FROM item) t WHERE t.z = 5 ORDER BY t.z",
        ],
        WatchPlan::Sqlite,
    );
}

#[test]
fn queries_in_expressions() {
    check(
        &[
            "SELECT c.id c_id, (SELECT count(*) FROM item i WHERE i.parent = c.id) n FROM customer c
             ORDER BY c.id",
            "SELECT c.id c_id, (SELECT coalesce(sum(o.amountCents), 0) FROM orders o
             WHERE c.id = o.customerId) total, (SELECT max(i.qty) FROM item i WHERE i.parent = c.id
             AND NOT i.done) top FROM customer c ORDER BY c.id",
            "SELECT i.id i_id, (SELECT name FROM customer c WHERE c.id = i.parent) name FROM item i
             ORDER BY i.id",
            "SELECT c.id c_id FROM customer c WHERE EXISTS (SELECT 1 FROM item i WHERE i.parent = c.id)
             ORDER BY c.id",
            "SELECT c.id c_id FROM customer c WHERE NOT EXISTS (SELECT * FROM item WHERE parent = c.id
             AND done) OR c.name = 'Bo' ORDER BY c.id",
            "SELECT c.id c_id, EXISTS (SELECT 1 FROM orders o WHERE o.customerId = c.id) has,
             EXISTS (SELECT 1 FROM item WHERE done) some FROM customer c ORDER BY c.id",
            // Not correlated, also over no rows.
            "SELECT c.id c_id, (SELECT count(*) FROM item) n, (SELECT sum(qty) + 1 FROM item) q
             FROM customer c ORDER BY c.id",
            "SELECT c.id c_id FROM customer c WHERE (SELECT count(*) FROM item i WHERE i.parent = c.id)
             > 1 ORDER BY c.id",
            "SELECT c.id c_id, (SELECT count(*) FROM item i WHERE i.parent = c.id) n FROM customer c
             ORDER BY n DESC, c.id LIMIT 3",
            "SELECT c.id c_id, (SELECT count(i.qty) FROM item i JOIN orders o ON o.customerId = i.parent
             WHERE i.parent = c.id) n FROM customer c ORDER BY c.id",
            // In a grouped query, decided by the group.
            "SELECT c.id c_id, count(o.id), (SELECT count(*) FROM item i WHERE i.parent = c.id) n
             FROM customer c LEFT JOIN orders o ON o.customerId = c.id GROUP BY c.id ORDER BY c.id",
            "SELECT i.done, count(*), (SELECT count(*) FROM customer) n FROM item i GROUP BY i.done
             ORDER BY i.done",
        ],
        WatchPlan::Incremental,
    );
}

/// The text of an aggregate stays one operand of the expression around it.
const OPERANDS: [&str; 7] = [
    "SELECT c.id c_id, (SELECT max(i.qty) + 1 FROM item i WHERE i.parent = c.id) * 2 n
     FROM customer c ORDER BY c.id",
    "SELECT c.id c_id, (SELECT max(i.qty) IS NULL FROM item i WHERE i.id = c.id) < c.qty n
     FROM item c ORDER BY c.id",
    "SELECT c.id c_id, -(SELECT count(*) - 1 FROM item i WHERE i.parent = c.id) n
     FROM customer c ORDER BY c.id",
    "SELECT c.id c_id, NOT (SELECT count(*) > 1 FROM item i WHERE i.parent = c.id) n
     FROM customer c ORDER BY c.id",
    "SELECT c.id c_id, NOT (SELECT count(*) > 1 OR count(*) = 0 FROM item i
     WHERE i.parent = c.id) n FROM customer c ORDER BY c.id",
    "SELECT c.id c_id, (SELECT max(i.qty) + 1 FROM item i WHERE i.parent = c.id) || 'x' n
     FROM customer c ORDER BY c.id",
    "SELECT c.id c_id FROM customer c
     ORDER BY (SELECT count(*) - 1 FROM item i WHERE i.parent = c.id) * 0, c.id",
];

#[test]
fn an_aggregate_of_a_key_is_one_operand() {
    check(&OPERANDS, WatchPlan::Incremental);
}

#[test]
fn queries_in_expressions_that_sqlite_keeps() {
    check(
        &[
            // A literal with the name of the values that a program reads.
            "SELECT c.id c_id, (SELECT '\"koapp_ivm\".\"v1\"' || count(i.qty)
                || coalesce(max(i.qty), 'v') FROM item i WHERE i.parent = c.id) n
             FROM customer c ORDER BY 1",
            "SELECT c.id c_id FROM customer c WHERE EXISTS (SELECT count(*) FROM item i
             WHERE i.parent = c.id) ORDER BY c.id",
            "SELECT c.id c_id, (SELECT count(*) FROM item i WHERE i.parent = c.id GROUP BY i.done
             ORDER BY 1 LIMIT 1) n FROM customer c ORDER BY c.id",
            "SELECT c.id c_id, (SELECT count(*) FROM item i WHERE i.parent <> c.id) n FROM customer c
             ORDER BY c.id",
            "SELECT c.id c_id, (SELECT sum(length(c.name)) FROM item i) n FROM customer c ORDER BY c.id",
            "SELECT c.id c_id, (SELECT count(*) FROM item i WHERE i.parent = c.id HAVING count(*) > 1) n
             FROM customer c ORDER BY c.id",
            "SELECT i.name, count(*), (SELECT count(*) FROM item x WHERE x.parent = i.id) n
             FROM customer i GROUP BY i.name ORDER BY i.name",
        ],
        WatchPlan::Sqlite,
    );
}

#[test]
fn nested_names_kinds_and_identities() {
    check(
        &[
            // A column or a CAST keeps its affinity, a sum does not.
            "SELECT t.z FROM (SELECT qty z FROM item) t WHERE t.z = '5' ORDER BY t.z",
            "SELECT t.z FROM (SELECT qty + 0 z FROM item) t WHERE t.z = '5' ORDER BY t.z",
            "SELECT i.id i_id FROM item i WHERE (SELECT name FROM customer c WHERE c.id = i.parent)
             = 'Ann' ORDER BY i.id",
            "SELECT c.id c_id, (SELECT count(*) FROM item i WHERE i.parent = c.id) = '2' two
             FROM customer c ORDER BY c.id",
            // A boolean stays one.
            "SELECT c.id c_id, (SELECT done FROM item i WHERE i.id = c.id) done FROM customer c
             ORDER BY c.id",
            "SELECT t.done FROM (SELECT done FROM item WHERE parent IS NULL) t ORDER BY 1",
            // The name of a CTE hides the table.
            "WITH item AS (SELECT id, name FROM customer) SELECT name FROM item ORDER BY name",
            // A query in a query, each with its own query around.
            "SELECT c.id c_id FROM customer c WHERE EXISTS (SELECT 1 FROM item i WHERE i.parent = c.id
             AND EXISTS (SELECT 1 FROM orders o WHERE o.customerId = i.parent)) ORDER BY c.id",
            "SELECT t.id i_id, t.n FROM (SELECT c.id, (SELECT count(*) FROM item i
             WHERE i.parent = c.id) n FROM customer c) t WHERE t.n > 0 ORDER BY t.id",
            "SELECT c.id c_id, (WITH x AS (SELECT parent FROM item WHERE done)
             SELECT count(*) FROM x WHERE x.parent = c.id) n FROM customer c ORDER BY c.id",
            // Equal rows: no query in an expression tells them apart.
            "SELECT i.done, (SELECT count(*) FROM customer c WHERE c.id = i.parent) n FROM item i
             ORDER BY i.done",
            "SELECT c.name, o.n FROM customer c FULL JOIN (SELECT parent, count(*) n FROM item
             GROUP BY parent) o ON o.parent = c.id ORDER BY c.name, o.n",
        ],
        WatchPlan::Incremental,
    );
    check(
        &[
            // The sum is one of the query around.
            "SELECT c.id c_id, (SELECT sum(length(c.name)) FROM item) n FROM customer c ORDER BY c.id",
            // A name of the query itself hides the one around.
            "SELECT c.id c_id, (SELECT count(*) FROM (SELECT qty name FROM item) i
             WHERE i.name = c.name) n FROM customer c ORDER BY c.id",
            // A later name of a WITH list is no table.
            "WITH a AS (SELECT id FROM item), item AS (SELECT id FROM customer)
             SELECT id FROM a ORDER BY id",
        ],
        WatchPlan::Sqlite,
    );
}

#[test]
fn parameters_in_nested_queries() {
    for text in [
        r#"SELECT c.id, (SELECT count(*) FROM "sales.item" i WHERE i.parent = c.id AND i.qty > ?) n,
           ? mark FROM "sales.customer" c WHERE c.name <> ? ORDER BY c.id"#,
        r#"SELECT t.id, t.q + $1 q FROM (SELECT id, qty + $2 q FROM "sales.item") t
           WHERE t.q > $3 ORDER BY t.id"#,
    ] {
        let mut f = joins::fixture();
        let params = vec![Scalar::Integer(1), Scalar::Integer(2), Scalar::Integer(3)];
        let params = if text.contains('?') {
            vec![
                params[0].clone(),
                params[1].clone(),
                Scalar::Text("Bo".into()),
            ]
        } else {
            params
        };
        let mut watched = joins::watch(&mut f, 1, statement(text, params), false);
        for commands in std::iter::once(joins::first_rows()).chain(joins::commits()) {
            joins::commit(&mut f, &commands);
            joins::follow(&mut f, &mut watched, false, WatchPlan::Incremental);
        }
    }
}

/// A list of parents with a query in the output, after one child moved.
#[test]
#[ignore = "release benchmark"]
fn release_counts_in_the_output() {
    for text in [
        "SELECT c.id, (SELECT count(*) FROM orders o WHERE o.customerId = c.id) n
         FROM customer c ORDER BY c.id LIMIT 100",
        "SELECT c.id, (SELECT o.id FROM orders o WHERE o.customerId = c.id
         ORDER BY o.amountCents DESC LIMIT 1) n FROM customer c ORDER BY c.id LIMIT 100",
    ] {
        joins::release_one_row(text, |i| {
            let customer = joins::id("customer", u32::from(i % 2 == 0));
            joins::update("order", &format!("customerId = {customer}"), 0)
        });
    }
}

#[test]
fn exists_with_a_limit_and_tables_without_an_alias() {
    check(
        &[
            "SELECT c.id c_id FROM customer c WHERE EXISTS (SELECT 1 FROM item i
             WHERE i.parent = c.id LIMIT 1) ORDER BY c.id",
            "SELECT c.id c_id, (SELECT name FROM customer d WHERE d.id = c.id LIMIT 1) n
             FROM customer c ORDER BY c.id",
            "SELECT n FROM (SELECT count(*) n FROM item)",
            "SELECT x, y FROM (SELECT qty x FROM item WHERE qty > 1),
             (SELECT name y FROM customer) ORDER BY x, y",
            "SELECT x + 1 more FROM (SELECT qty x FROM item) ORDER BY 1",
        ],
        WatchPlan::Incremental,
    );
}

#[test]
fn aggregates_of_a_key_in_any_expression() {
    check(
        &[
            "SELECT c.id c_id, (SELECT round(avg(i.qty)) FROM item i WHERE i.parent = c.id) a,
             (SELECT max(i.qty) + 1 FROM item i WHERE i.parent = c.id) m FROM customer c ORDER BY c.id",
            "SELECT c.id c_id, (SELECT sum(i.qty) / count(*) FROM item i WHERE i.parent = c.id) a,
             (SELECT coalesce(sum(i.qty), -1) * 2 + count(i.qty) FROM item i WHERE i.parent = c.id) b
             FROM customer c ORDER BY c.id",
            // A total of no rows is 0.0, a count 0, the others NULL.
            "SELECT c.id c_id, (SELECT total(i.qty) FROM item i WHERE i.parent = c.id) t,
             (SELECT coalesce(total(i.qty), 5) FROM item i WHERE i.parent = c.id) u,
             (SELECT count(*) || 'x' FROM item i WHERE i.parent = c.id) n,
             (SELECT min(i.qty) IS NULL FROM item i WHERE i.parent = c.id) z
             FROM customer c ORDER BY c.id",
        ],
        WatchPlan::Incremental,
    );
}

/// The rows have a NULL among the values on each side, no rows and some.
#[test]
fn in_and_not_in() {
    check(
        &[
            "SELECT c.id c_id FROM customer c WHERE c.id IN (SELECT parent FROM item) ORDER BY c.id",
            "SELECT c.id c_id FROM customer c WHERE c.id IN (SELECT parent FROM item WHERE done)
             OR c.name = 'Bo' ORDER BY c.id",
            "SELECT c.id c_id FROM customer c WHERE c.id NOT IN (SELECT parent FROM item)
             ORDER BY c.id",
        ],
        WatchPlan::Incremental,
    );
    check(
        &[
            "SELECT i.id i_id, i.parent IN (SELECT id FROM customer) a,
             i.parent NOT IN (SELECT id FROM customer WHERE name > 'B') b FROM item i ORDER BY i.id",
            // A NULL among the values, and no values.
            "SELECT c.id c_id, c.id IN (SELECT parent FROM item) a,
             c.id NOT IN (SELECT parent FROM item WHERE done) b FROM customer c ORDER BY c.id",
            "SELECT i.id i_id, i.qty IN (SELECT x.qty FROM item x WHERE x.done) a FROM item i
             ORDER BY i.id",
            // Correlated.
            "SELECT c.id c_id, c.id IN (SELECT i.parent FROM item i WHERE i.parent = c.id AND i.done) a,
             c.name IN (SELECT d.name FROM customer d WHERE d.id = c.id) b FROM customer c
             ORDER BY c.id",
            "SELECT i.id i_id, i.qty NOT IN (SELECT x.qty FROM item x WHERE x.parent = i.parent
             AND x.done) a FROM item i ORDER BY i.id",
            "SELECT c.id c_id FROM customer c WHERE c.id IN (SELECT o.customerId FROM orders o
             WHERE o.customerId = c.id) ORDER BY c.id",
        ],
        WatchPlan::Incremental,
    );
}

/// Also through two and three levels, where each level passes on its identity
/// and the mark of a sum of reals.
#[test]
fn sums_of_reals_go_only_to_the_output() {
    check(
        &[
            "SELECT c.id c_id, (SELECT sum(price) FROM item i WHERE i.parent = c.id) s,
             (SELECT avg(price) FROM item) a FROM customer c ORDER BY c.id",
            "SELECT t.s FROM (SELECT sum(price) s FROM item) t",
            "SELECT v.s, v.done FROM (SELECT u.s, u.done FROM (SELECT sum(price) s, done FROM item
             GROUP BY done) u) v ORDER BY v.done",
            "SELECT v.p FROM (SELECT u.p FROM (SELECT price p FROM item) u) v ORDER BY 1",
        ],
        WatchPlan::Incremental,
    );
    check(
        &[
            "SELECT t.s FROM (SELECT sum(price) s FROM item) t WHERE t.s > 1",
            "SELECT DISTINCT t.s FROM (SELECT sum(price) s FROM item) t",
            "SELECT t.s, count(*) FROM (SELECT sum(price) s FROM item) t GROUP BY t.s",
            "SELECT max(t.s) FROM (SELECT sum(price) s FROM item GROUP BY done) t",
            "SELECT v.s FROM (SELECT u.s FROM (SELECT sum(price) s, done FROM item GROUP BY done) u) v
             ORDER BY v.s",
            "SELECT t.done FROM (SELECT done FROM item GROUP BY done HAVING sum(price) > 1) t
             ORDER BY 1",
            "SELECT c.id c_id FROM customer c WHERE (SELECT sum(price) FROM item i
             WHERE i.parent = c.id) > 1 ORDER BY c.id",
        ],
        WatchPlan::Sqlite,
    );
}

#[test]
fn first_in_an_order_for_each_key() {
    let of = |select: &str, rest: &str| {
        format!("(SELECT {select} FROM item i WHERE i.parent = c.id {rest} LIMIT 1)")
    };
    let list = |first: String, second: String| {
        format!("SELECT c.id c_id, {first} a, {second} b FROM customer c ORDER BY c.id")
    };
    let texts = [
        list(
            of("i.id", "ORDER BY i.qty DESC, i.id"),
            of("i.price", "ORDER BY i.qty"),
        ),
        // NULL order values, a filter and a value from an expression.
        list(
            of(
                "i.qty",
                "AND NOT i.done ORDER BY i.price DESC NULLS LAST, i.id DESC",
            ),
            of("i.qty * 10", "ORDER BY i.price NULLS FIRST, i.qty DESC"),
        ),
        list(
            of("i.done", "ORDER BY i.id DESC"),
            "(SELECT o.amountCents FROM orders o JOIN item i ON i.parent = o.customerId
             WHERE o.customerId = c.id ORDER BY o.amountCents DESC, i.id LIMIT 1)"
                .to_owned(),
        ),
        "SELECT c.id c_id, (SELECT name FROM customer ORDER BY name LIMIT 1) n FROM customer c
         ORDER BY c.id"
            .to_owned(),
        "SELECT c.id c_id FROM customer c WHERE (SELECT i.done FROM item i WHERE i.parent = c.id
         ORDER BY i.id LIMIT 1) ORDER BY c.id"
            .to_owned(),
    ];
    check(
        &texts.iter().map(String::as_str).collect::<Vec<_>>(),
        WatchPlan::Incremental,
    );
    check(
        &[
            "SELECT c.id c_id, (SELECT id FROM item i WHERE i.parent = c.id LIMIT 1) a FROM customer c
             ORDER BY c.id",
            "SELECT c.id c_id, (SELECT id FROM item i WHERE i.parent = c.id ORDER BY i.id LIMIT 1
             OFFSET 1) a FROM customer c ORDER BY c.id",
            "SELECT c.id c_id, (SELECT id FROM item i WHERE i.parent = c.id ORDER BY i.id) a
             FROM customer c ORDER BY c.id",
        ],
        WatchPlan::Sqlite,
    );
}

#[test]
fn keys_that_groups_must_not_take() {
    check(
        &[
            // Without GROUP BY there is a row over no rows.
            "SELECT count(*) n, t.m FROM item, (SELECT count(*) m FROM customer) t",
            // A join pads the rows of a nested query.
            "SELECT i.done, t.n, count(*) FROM item i LEFT JOIN (SELECT count(*) n FROM orders) t
             ON i.qty > 1 GROUP BY i.done ORDER BY i.done",
            "SELECT t.p, t.n, count(*) FROM item i LEFT JOIN (SELECT parent p, count(*) n FROM item
             GROUP BY parent) t ON t.p IS NULL AND i.done GROUP BY t.p ORDER BY t.p",
            // The key of the nested query does not tell its padded row apart.
            "SELECT t.customerId, t.n, count(*) FROM customer c LEFT JOIN (SELECT customerId,
             count(*) n FROM orders GROUP BY customerId) t ON t.customerId = c.id
             GROUP BY t.customerId ORDER BY t.customerId",
            // A list with the first value of a query.
            "SELECT c.id c_id FROM customer c WHERE c.id IN ((SELECT parent FROM item ORDER BY id
             LIMIT 1)) ORDER BY c.id",
        ],
        WatchPlan::Sqlite,
    );
    check(
        &[
            "SELECT i.done, (SELECT name FROM customer ORDER BY name LIMIT 1) n, count(*) FROM item i
             GROUP BY i.done ORDER BY i.done",
            // One row of the nested query for each customer, or none and NULL.
            "SELECT c.id c_id, t.n, count(o.id) m FROM customer c LEFT JOIN (SELECT customerId,
             count(*) n FROM orders GROUP BY customerId) t ON t.customerId = c.id
             LEFT JOIN orders o ON o.customerId = c.id GROUP BY c.id ORDER BY c.id",
        ],
        WatchPlan::Incremental,
    );
}

#[test]
fn queries_beside_an_aggregate_of_all_rows() {
    check(
        &[
            "SELECT count(*) a, (SELECT count(*) FROM orders) b FROM item",
            "SELECT count(*) + (SELECT count(*) FROM orders) n, max(qty) m, count(*) FROM item",
            "SELECT count(*) a FROM item HAVING count(*) > (SELECT count(*) FROM orders)",
            "SELECT sum(qty) s, EXISTS (SELECT 1 FROM orders) e FROM item WHERE done ORDER BY s",
            "SELECT count(*) a, (SELECT name FROM customer ORDER BY name LIMIT 1) f FROM item",
            "SELECT t.a, t.b FROM (SELECT count(*) a, (SELECT count(*) FROM orders) b FROM item) t",
            // Without FROM.
            "SELECT (SELECT count(*) FROM item) x, (SELECT sum(qty) FROM item) y",
            "SELECT (SELECT name FROM customer ORDER BY name LIMIT 1) f,
             EXISTS (SELECT 1 FROM orders) e, (SELECT max(amountCents) FROM orders) m",
            "SELECT (SELECT coalesce(avg(price), 0) FROM item) a",
            "SELECT count(*) + (SELECT count(*) FROM customer) n FROM item i",
            "SELECT count(*) n, EXISTS (SELECT 1 FROM customer) e FROM item",
            "SELECT count(*) n FROM item HAVING EXISTS (SELECT 1 FROM customer)",
        ],
        WatchPlan::Incremental,
    );
    check(
        &[
            "SELECT count(*) a, qty + (SELECT count(*) FROM orders) b FROM item",
            "SELECT count(*) a, (SELECT count(*) FROM orders o WHERE o.customerId = i.parent) b
             FROM item i",
            "SELECT (SELECT name FROM customer ORDER BY name LIMIT 1) f",
            "SELECT (SELECT count(*) FROM item) x WHERE 0",
            "SELECT count(*) a, (SELECT count(*) FROM item) b",
        ],
        WatchPlan::Sqlite,
    );
}

/// SQLite reads a name in HAVING as a column of FROM before an alias.
#[test]
fn a_name_of_a_column_beside_a_query_is_the_column() {
    check(
        &[
            "SELECT count(*) AS qty, sum(qty) m, EXISTS (SELECT 1 FROM orders) e FROM item
             HAVING qty > 1",
            "SELECT (SELECT count(*) FROM orders) AS qty, sum(qty) m FROM item HAVING qty > 1",
            "SELECT count(*) AS qty, sum(qty) m, EXISTS (SELECT 1 FROM orders) e FROM item
             HAVING qty + 0 > 1",
            "SELECT count(*) AS qty, sum(qty) m FROM item
             HAVING EXISTS (SELECT 1 FROM orders o WHERE o.amountCents > qty)",
            "SELECT count(*) AS qty, (SELECT count(*) FROM orders WHERE amountCents > qty) b
             FROM item",
            "SELECT count(*) AS qty, (SELECT count(*) FROM orders) o FROM item ORDER BY qty + 1",
        ],
        WatchPlan::Sqlite,
    );
    check(
        &[
            "SELECT count(*) AS n, (SELECT count(*) FROM orders) o FROM item HAVING n > 1",
            "SELECT count(*) AS qty, (SELECT count(*) FROM orders) o FROM item ORDER BY qty",
            "SELECT count(*) a, (SELECT count(*) FROM orders WHERE id > '') b FROM item",
            "WITH w AS (SELECT amountCents qty FROM orders)
             SELECT count(*) k, sum(qty) m, (SELECT max(qty) FROM w) e FROM item",
        ],
        WatchPlan::Incremental,
    );
}

#[test]
fn expressions_of_inexact_sums_in_the_output() {
    check(
        &[
            "SELECT count(*) n, sum(price) s, round(avg(price), 2) r, (SELECT count(*) FROM orders) o
             FROM item",
            "SELECT c.id c_id, (SELECT round(avg(price), 2) FROM item i WHERE i.parent = c.id) a,
             coalesce((SELECT sum(price) FROM item i WHERE i.parent = c.id), 0) s,
             (SELECT total(price) FROM item i WHERE i.parent = c.id) t FROM customer c ORDER BY c.id",
            "SELECT t.s * 2 d, t.s + t.n e FROM (SELECT sum(price) s, count(*) n FROM item) t",
            "SELECT v.d FROM (SELECT u.s * 2 d FROM (SELECT sum(price) s FROM item) u) v",
        ],
        WatchPlan::Incremental,
    );
    check(
        &[
            "SELECT t.d FROM (SELECT u.s * 2 d FROM (SELECT sum(price) s FROM item) u) t
             WHERE t.d > 1",
            "SELECT c.id c_id, (SELECT round(avg(price)) FROM item i WHERE i.parent = c.id) a
             FROM customer c ORDER BY a, c.id",
            "SELECT round(avg(price), 2) a, (SELECT count(*) FROM orders) o FROM item
             HAVING avg(price) > 1",
        ],
        WatchPlan::Sqlite,
    );
}

#[test]
fn groups_by_the_key_of_a_left_joined_query() {
    check(
        &["SELECT t.id t_id, t.name, count(*) n FROM item i
           LEFT JOIN (SELECT id, name FROM customer WHERE name <> 'Bo') t ON t.id = i.parent
           GROUP BY t.id ORDER BY t.id"],
        WatchPlan::Incremental,
    );
    check(
        &[
            // The key of the query can be NULL.
            "SELECT t.p, t.qty, count(*) FROM customer c
             LEFT JOIN (SELECT DISTINCT parent p, qty FROM item) t ON t.p = c.id
             GROUP BY t.p ORDER BY t.p",
            "SELECT t.id, t.name, count(*) FROM item i
             LEFT JOIN (SELECT c.id, c.name FROM customer c JOIN orders o ON o.customerId = c.id) t
             ON t.id = i.parent GROUP BY t.id ORDER BY t.id",
            // A grouped key that can be NULL.
            "SELECT t.p, t.m, count(*) FROM customer c
             LEFT JOIN (SELECT parent p, max(qty) m FROM item GROUP BY parent) t ON t.p = c.id
             GROUP BY t.p ORDER BY t.p",
            // A primary key that a join in the query pads.
            "SELECT t.p, t.m, count(*) FROM item i
             LEFT JOIN (SELECT c.id p, max(o.amountCents) m FROM customer c
             RIGHT JOIN orders o ON c.id = o.customerId GROUP BY c.id) t
             ON t.p IS NULL AND i.done
             GROUP BY t.p ORDER BY t.p",
        ],
        WatchPlan::Sqlite,
    );
}

/// `round(avg(price), 2)` and `avg(price) * 2` of a nested query carry their
/// tolerance to each use, and only the output takes it.
#[test]
fn an_expression_of_an_inexact_value_goes_only_to_the_output() {
    for value in ["round(avg(price), 2)", "avg(price) * 2"] {
        let table = format!("(SELECT done d, {value} r FROM item GROUP BY done)");
        let with = |texts: &[&str]| -> Vec<String> {
            texts
                .iter()
                .map(|text| text.replace('@', &table).replace('$', value))
                .collect()
        };
        let checked = |texts: Vec<String>, plan| {
            check(&texts.iter().map(String::as_str).collect::<Vec<_>>(), plan);
        };
        checked(
            with(&[
                "SELECT t.r FROM @ t ORDER BY t.d",
                "WITH t AS @ SELECT r FROM t ORDER BY d",
                "SELECT v.r FROM (SELECT t.r, t.d FROM @ t) v ORDER BY v.d",
                "SELECT t.r FROM @ t UNION ALL SELECT u.r FROM @ u",
                "SELECT $ r FROM item UNION ALL SELECT price FROM item",
            ]),
            WatchPlan::Incremental,
        );
        checked(
            with(&[
                "SELECT t.r FROM @ t WHERE t.r > 1",
                "SELECT t.r FROM @ t WHERE t.r + 1 > 1",
                "SELECT c.id c_id, t.d FROM customer c LEFT JOIN @ t ON c.id <> '' AND t.r > 1",
                "SELECT t.r, count(*) FROM @ t GROUP BY t.r",
                "SELECT DISTINCT t.r FROM @ t",
                "SELECT t.r FROM @ t ORDER BY t.r",
                "SELECT sum(t.r) FROM @ t",
                "SELECT max(t.r) FROM @ t",
                "SELECT i.id i_id FROM item i WHERE i.price IN (SELECT t.r FROM @ t)",
                "SELECT t.r FROM @ t UNION SELECT price FROM item",
                "SELECT t.r FROM @ t INTERSECT SELECT price FROM item",
                "SELECT $ r FROM item UNION SELECT price FROM item",
                "SELECT v.r FROM (SELECT t.r FROM @ t) v WHERE v.r > 1",
                "SELECT c.id c_id FROM customer c WHERE (SELECT $ FROM item) > 1",
            ]),
            WatchPlan::Sqlite,
        );
    }
}
