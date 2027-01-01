//! Watches of queries in FROM with LIMIT.

use super::joins::{self, check, commit, commits, first_rows, fixture, follow, sql, watch};
use super::*;

const PLANNED: &[&str] = &[
    // The order of SQLite, without an ORDER BY of the whole.
    "SELECT o.*, c.name FROM (SELECT * FROM orders ORDER BY amountCents DESC LIMIT 2) o
     JOIN customer c ON c.id = o.customerId",
    "SELECT t.id i_id FROM (SELECT id FROM item ORDER BY id LIMIT 2) t ORDER BY t.id",
    // Totals, without and with groups, over the newest rows.
    "SELECT count(*), sum(t.amountCents), min(t.amountCents), max(t.amountCents)
     FROM (SELECT * FROM orders ORDER BY amountCents DESC LIMIT 2) t",
    "SELECT t.customerId, count(*), sum(t.amountCents) FROM (SELECT * FROM orders ORDER BY amountCents
     DESC LIMIT 3) t GROUP BY t.customerId ORDER BY t.customerId",
    // The top groups, joined.
    "SELECT c.name, t.n, t.s, t.lo, t.hi FROM (SELECT customerId, count(*) n, sum(amountCents) s,
     min(amountCents) lo, max(amountCents) hi FROM orders GROUP BY customerId
     ORDER BY count(*) DESC, customerId LIMIT 2) t JOIN customer c ON c.id = t.customerId
     ORDER BY c.name",
    // LIMIT offset, count.
    "SELECT t.id i_id FROM (SELECT id, qty FROM item ORDER BY qty LIMIT 1, 2) t ORDER BY t.id",
    // A CTE, also one that is read twice, and a limited query in one.
    "WITH t AS (SELECT * FROM orders ORDER BY amountCents LIMIT 3)
     SELECT t.id o_id, t.amountCents FROM t ORDER BY t.id",
    "WITH t AS (SELECT id, amountCents a FROM orders ORDER BY a DESC LIMIT 2)
     SELECT x.id o_id, y.id p_id FROM t x JOIN t y ON x.a >= y.a ORDER BY x.id, y.id",
    "SELECT u.id i_id FROM (SELECT * FROM (SELECT * FROM item ORDER BY qty DESC LIMIT 3) t
     ORDER BY t.id LIMIT 2) u ORDER BY u.id",
    // A limited source of an arm, and LIMIT on a compound query.
    "SELECT * FROM (SELECT id FROM item ORDER BY id LIMIT 2)
     UNION ALL SELECT * FROM (SELECT id FROM orders ORDER BY id LIMIT 2) ORDER BY 1",
    "SELECT t.x, t.n FROM (SELECT id x, qty n FROM item UNION ALL SELECT id, amountCents
     FROM orders ORDER BY n DESC LIMIT 4) t ORDER BY t.x",
    "SELECT t.n FROM (SELECT qty n FROM item UNION SELECT amountCents FROM orders
     ORDER BY 1 LIMIT 3 OFFSET 1) t ORDER BY t.n",
    // DISTINCT and window functions, then LIMIT.
    "SELECT t.qty FROM (SELECT DISTINCT qty FROM item ORDER BY qty DESC LIMIT 2) t ORDER BY t.qty",
    "SELECT t.id i_id, t.r FROM (SELECT id, row_number() OVER (ORDER BY qty, id) r FROM item
     ORDER BY r DESC LIMIT 3) t ORDER BY t.r",
    // Without an ORDER BY, and no rows.
    "SELECT t.id i_id FROM (SELECT id FROM item LIMIT 2) t ORDER BY t.id",
    "SELECT count(*) FROM (SELECT id FROM item LIMIT 2) t",
    "SELECT count(*) n FROM item WHERE (SELECT count(*) FROM (SELECT id FROM item LIMIT 1) t) > 0",
    "SELECT t.n FROM (SELECT count(*) n FROM item LIMIT 0) t",
    "SELECT t.n FROM (SELECT count(*) n FROM item LIMIT 1 OFFSET 1) t",
    "SELECT c.id c_id, t.n FROM customer c LEFT JOIN (SELECT parent, count(*) n FROM item
     GROUP BY parent ORDER BY n DESC, parent LIMIT 1) t ON t.parent = c.id ORDER BY c.id",
];

#[test]
fn limited_queries_in_from() {
    check(PLANNED, WatchPlan::Incremental);
}

#[test]
fn limits_of_parameters() {
    for text in [
        "SELECT t.id i_id FROM (SELECT id FROM item ORDER BY id LIMIT ? OFFSET ?) t ORDER BY t.id",
        "SELECT t.id i_id FROM (SELECT id FROM item ORDER BY id LIMIT $1 OFFSET $2) t ORDER BY t.id",
        "SELECT t.id i_id FROM (SELECT id FROM item ORDER BY id LIMIT ?, ?) t ORDER BY t.id",
    ] {
        for readers in [false, true] {
            let mut f = fixture();
            commit(&mut f, &first_rows());
            let query = statement(&sql(text), vec![Scalar::Integer(2), Scalar::Integer(1)]);
            let mut watched = watch(&mut f, 100, query, readers);
            follow(&mut f, &mut watched, readers, WatchPlan::Incremental);
            for commands in commits() {
                commit(&mut f, &commands);
                follow(&mut f, &mut watched, readers, WatchPlan::Incremental);
            }
        }
    }
}

#[test]
fn limits_that_sqlite_keeps() {
    check(
        &[
            "SELECT t.id i_id FROM (SELECT id FROM item ORDER BY id LIMIT 1 + 1) t ORDER BY t.id",
            "SELECT t.id i_id FROM (SELECT id FROM item ORDER BY id LIMIT -1) t ORDER BY t.id",
            "SELECT t.id i_id FROM (SELECT id FROM item ORDER BY id LIMIT 1 OFFSET -1) t ORDER BY t.id",
            // A sum of reals orders the rows that LIMIT takes.
            "SELECT t.parent FROM (SELECT parent, sum(price) s FROM item GROUP BY parent
             ORDER BY s LIMIT 2) t ORDER BY t.parent",
            // A compound query orders its rows by all its columns.
            "SELECT t.k FROM (SELECT parent k, sum(price) s FROM item GROUP BY parent UNION ALL
             SELECT parent, sum(price) FROM item GROUP BY parent ORDER BY k LIMIT 2) t ORDER BY t.k",
            "SELECT t.k FROM (SELECT parent k, sum(price) s FROM item GROUP BY parent UNION ALL
             SELECT parent, sum(price) FROM item GROUP BY parent LIMIT 2) t ORDER BY t.k",
            // A query in an expression.
            "SELECT c.id c_id, (SELECT count(*) FROM item i WHERE i.parent = c.id LIMIT 2) n
             FROM customer c ORDER BY c.id",
            "SELECT c.id c_id FROM customer c WHERE c.id IN (SELECT parent FROM item ORDER BY id
             LIMIT 2) ORDER BY c.id",
            "SELECT c.id c_id FROM customer c WHERE EXISTS (SELECT 1 FROM item i
             WHERE i.parent = c.id LIMIT 1 OFFSET 1) ORDER BY c.id",
        ],
        WatchPlan::Sqlite,
    );
}

/// Each statement, and the same with the order of its tied rows.
const TIED: &[(&str, &str)] = &[
    (
        "SELECT t.id i_id FROM (SELECT id, done FROM item ORDER BY done LIMIT 2) t ORDER BY t.id",
        "SELECT t.id i_id FROM (SELECT id, done FROM item ORDER BY done, id LIMIT 2) t ORDER BY t.id",
    ),
    (
        "SELECT t.id i_id FROM (SELECT id FROM item ORDER BY done DESC LIMIT 1, 2) t ORDER BY t.id",
        "SELECT t.id i_id FROM (SELECT id FROM item ORDER BY done DESC, id LIMIT 1, 2) t
         ORDER BY t.id",
    ),
    (
        "SELECT t.done, t.id i_id FROM (SELECT done, id FROM item LIMIT 2) t ORDER BY t.id",
        "SELECT t.done, t.id i_id FROM (SELECT done, id FROM item ORDER BY id LIMIT 2) t
         ORDER BY t.id",
    ),
    (
        "SELECT t.qty FROM (SELECT DISTINCT done, qty FROM item ORDER BY done LIMIT 2) t
         ORDER BY t.qty",
        "SELECT t.qty FROM (SELECT DISTINCT done, qty FROM item ORDER BY done, qty LIMIT 2) t
         ORDER BY t.qty",
    ),
    (
        "SELECT t.id x FROM (SELECT id, qty FROM item UNION ALL SELECT id, amountCents FROM orders
         ORDER BY qty LIMIT 3) t ORDER BY t.id",
        "SELECT t.id x FROM (SELECT id, qty FROM item UNION ALL SELECT id, amountCents FROM orders
         ORDER BY qty, id LIMIT 3) t ORDER BY t.id",
    ),
    (
        "SELECT t.id i_id, t.n FROM (SELECT id, count(*) OVER () n FROM item ORDER BY done LIMIT 2) t
         ORDER BY t.id",
        "SELECT t.id i_id, t.n FROM (SELECT id, count(*) OVER () n FROM item ORDER BY done, id
         LIMIT 2) t ORDER BY t.id",
    ),
];

#[test]
fn a_tie_at_the_cut_at_the_open() {
    for (text, total) in TIED {
        for readers in [false, true] {
            let mut f = fixture();
            let mut rows = first_rows();
            rows.extend(
                (10..30)
                    .rev()
                    .map(|n| joins::item(n, None, u8::from(n % 3 == 0), "1", "1.0")),
            );
            commit(&mut f, &rows);
            let query = statement(&sql(text), vec![]);
            let mut watched = watch(&mut f, 100, query, readers);
            assert_eq!(
                f.registry.plan(peer(100), watched.client.watch).unwrap(),
                WatchPlan::Incremental,
                "{text}"
            );
            assert_eq!(watched.query.sql, sql(text));
            watched.query = statement(&sql(total), vec![]);
            joins::same_rows(&mut f, &watched);
        }
    }
}

#[test]
fn a_row_of_one_portion_of_a_seed_reaches_no_program() {
    // Rows come in the order of their ids, two in a portion. No program can read
    // the first two, and one of them is in the window until the third comes.
    let text = "SELECT json_extract(t.name, '$.a') a FROM (SELECT id, name FROM customer
         ORDER BY id DESC LIMIT 1) t";
    let mut f = fixture();
    commit(
        &mut f,
        &[
            joins::customer(1, "no json"),
            joins::customer(2, "nor this"),
            joins::customer(3, r#"{"a":2}"#),
        ],
    );
    let mut watched = watch(&mut f, 100, statement(&sql(text), vec![]), true);
    follow(&mut f, &mut watched, true, WatchPlan::Incremental);
}

/// A held limit or window gives its rows before the rows of a source that joins
/// them: no row is padded and then taken back.
#[test]
fn a_held_node_pads_no_row() {
    for (text, orders, customers) in [
        (
            "SELECT c.id, (SELECT o.id FROM orders o ORDER BY o.amountCents DESC, o.id LIMIT 1) x
             FROM customer c ORDER BY c.id LIMIT 10",
            10,
            100_000,
        ),
        (
            "SELECT DISTINCT coalesce((SELECT o.amountCents FROM orders o ORDER BY o.id LIMIT 1), 10.0) x
             FROM customer c",
            1,
            50,
        ),
        (
            "SELECT c.id FROM customer c LEFT JOIN (SELECT region r, id x FROM customer ORDER BY id
             LIMIT 1) t ON t.r = c.region ORDER BY c.id LIMIT 10",
            1,
            100_000,
        ),
        (
            "SELECT DISTINCT coalesce(t.n, 10.0) x FROM customer c LEFT JOIN (SELECT id x, row_number()
             OVER (PARTITION BY id ORDER BY id) n FROM customer) t ON t.x = c.id",
            1,
            50,
        ),
    ] {
        for readers in [false, true] {
            let mut f = fixture();
            super::scale::fill(&mut f.db, orders, customers, 0);
            // Each customer then matches the one row of a LEFT JOIN.
            f.db.store
                .transaction(WAIT, |tx| {
                    tx.execute_batch(r#"UPDATE "sales.customer" SET region = 'one'"#)
                })
                .unwrap();
            let watched = watch(&mut f, 100, statement(&sql(text), vec![]), readers);
            assert_eq!(
                f.registry.plan(peer(100), watched.client.watch).unwrap(),
                WatchPlan::Incremental,
                "{readers} {text}"
            );
        }
    }
}

/// The changed text can take other tied rows than the statement does, so the
/// number of the rows around a LIMIT can differ.
#[test]
fn a_tie_at_the_cut_can_change_the_number_of_rows() {
    let newest = "(SELECT * FROM orders ORDER BY amountCents LIMIT 10)";
    let plain = "(SELECT * FROM orders LIMIT 10)";
    let statements = [
        format!("SELECT t.customerId, count(*) FROM {newest} t GROUP BY t.customerId ORDER BY 1"),
        format!("SELECT DISTINCT t.customerId FROM {newest} t ORDER BY 1"),
        format!(
            "SELECT t.id o_id FROM {newest} t WHERE t.customerId < 'customer_00000000000000000003' ORDER BY 1"
        ),
        format!(
            "SELECT t.id o_id FROM {newest} t JOIN customer c ON c.id = t.customerId ORDER BY 1"
        ),
        format!("SELECT t.customerId, count(*) FROM {plain} t GROUP BY t.customerId ORDER BY 1"),
    ];
    for text in &statements {
        for readers in [false, true] {
            let mut f = fixture();
            let mut rows: Vec<_> = (1..=5).map(|n| joins::customer(n, "c")).collect();
            // Four orders for each sort value, in another order than the ids.
            // The orders that SQLite takes at the cut have other customers
            // than those with the first ids, and one of them does not exist.
            rows.extend((0..40).map(|n| {
                let id = (n * 17) % 40;
                let customer = match id {
                    0..10 => id % 2 + 1,
                    10 => 6,
                    _ => 3,
                };
                joins::order(id, customer, i64::from(id / 4))
            }));
            commit(&mut f, &rows);
            let watched = watch(&mut f, 100, statement(&sql(text), vec![]), readers);
            assert_eq!(
                f.registry.plan(peer(100), watched.client.watch).unwrap(),
                WatchPlan::Incremental,
                "{readers} {text}"
            );
        }
    }
}

#[test]
fn a_limit_by_an_expression_has_a_plan() {
    check(
        &[
            "SELECT t.id c_id FROM (SELECT id FROM customer ORDER BY lower(name), id LIMIT 2) t
             ORDER BY t.id",
            "SELECT t.id i_id FROM (SELECT id FROM item ORDER BY qty * price, id LIMIT 2) t
             ORDER BY t.id",
            "SELECT t.id i_id FROM (SELECT id FROM item ORDER BY coalesce(qty, done) DESC, id
             LIMIT 2) t ORDER BY t.id",
        ],
        WatchPlan::Incremental,
    );
}
