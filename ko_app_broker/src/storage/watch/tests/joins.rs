//! Watches of joins: several outer joins, any condition, and joins without a key.

#![allow(clippy::arithmetic_side_effects)]

use super::start::{Fixture, Opened, Progress};
use super::*;
use crate::storage::tests::js;

const ITEM: &[u8] = br#"{"name":"item","schema":{"type":"object","additionalProperties":false,
    "properties":{"id":{"type":"string","pattern":"^item_[0-9a-hjkmnp-tv-z]{20}$"},
    "done":{"type":"boolean"},"qty":{"type":"integer"},"price":{"type":"number"},
    "parent":{"type":"string"}},"required":["id","done"]}}"#;

/// `customer`, `item` and `orders` stand for the tables.
pub(super) fn sql(text: &str) -> String {
    let text = format!("{} ", text.replace('\n', " "));
    [
        ("customer", "customer"),
        ("item", "item"),
        ("orders", "order"),
    ]
    .iter()
    .fold(text, |text, (word, table)| {
        [" ", ",", ")"].iter().fold(text, |text, end| {
            text.replace(
                &format!(" {word}{end}"),
                &format!(" \"sales.{table}\"{end}"),
            )
        })
    })
}

pub(super) fn fixture() -> Fixture {
    let mut f = Fixture::planned();
    let service = &f.service;
    f.db.store
        .transaction(WAIT, |tx| sql::define(tx, service, &decode(ITEM).unwrap()))
        .unwrap();
    f
}

pub(super) fn commit(f: &mut Fixture, statements: &[String]) {
    let statements: Vec<_> = statements
        .iter()
        .map(|text| statement(&sql(text), vec![]))
        .collect();
    let (_, changes) =
        f.db.capture_write_projected(&f.service, &mut f.registry, &statements)
            .unwrap();
    f.registry.commit(changes);
}

pub(super) fn id(table: &str, n: u32) -> String {
    format!("'{table}_{n:020}'")
}

pub(super) fn customer(n: u32, name: &str) -> String {
    format!(
        "INSERT INTO customer (id,name,region) VALUES ({},'{name}','r')",
        id("customer", n)
    )
}

pub(super) fn item(n: u32, parent: Option<u32>, done: u8, qty: &str, price: &str) -> String {
    let parent = parent.map_or("NULL".to_owned(), |parent| id("customer", parent));
    format!(
        "INSERT INTO item (id,parent,done,qty,price) VALUES ({},{parent},{done},{qty},{price})",
        id("item", n)
    )
}

pub(super) fn order(n: u32, customer: u32, cents: i64) -> String {
    format!(
        "INSERT INTO orders (id,customerId,amountCents,status) VALUES ({},{},{cents},'s')",
        id("order", n),
        id("customer", customer)
    )
}

pub(super) fn update(table: &str, set: &str, n: u32) -> String {
    let name = if table == "order" { "orders" } else { table };
    format!("UPDATE {name} SET {set} WHERE id = {}", id(table, n))
}

pub(super) fn delete(table: &str, n: u32) -> String {
    let name = if table == "order" { "orders" } else { table };
    format!("DELETE FROM {name} WHERE id = {}", id(table, n))
}

/// Parents with no, one and several children, and children with no parent or a
/// NULL key.
pub(super) fn first_rows() -> Vec<String> {
    vec![
        customer(1, "Ann"),
        customer(2, "Bo"),
        customer(3, "Cy"),
        item(1, Some(1), 0, "2", "2.0"),
        item(2, Some(1), 1, "5", "1.5"),
        item(3, Some(2), 0, "NULL", "NULL"),
        item(4, Some(9), 1, "1", "5.0"),
        item(5, None, 0, "3", "3.0"),
        order(1, 1, 10),
        order(2, 1, 20),
        order(3, 3, 30),
        order(4, 8, 40),
    ]
}

pub(super) fn commits() -> Vec<Vec<String>> {
    vec![
        // The first match of a parent, and a parent for a child.
        vec![item(6, Some(3), 0, "4", "4.0"), customer(9, "Ida")],
        // Only what a condition reads.
        vec![update("item", "done = 1, qty = 9", 1)],
        vec![update("customer", "name = 'Bob'", 2)],
        // A key.
        vec![update(
            "item",
            "parent = 'customer_00000000000000000002'",
            2,
        )],
        vec![update("item", "parent = NULL", 1)],
        vec![update(
            "order",
            "customerId = 'customer_00000000000000000002'",
            3,
        )],
        // Both sides.
        vec![
            customer(8, "Hal"),
            item(7, Some(8), 1, "8", "8.0"),
            delete("order", 4),
        ],
        // The last match.
        vec![delete("item", 3), delete("item", 6)],
        vec![delete("customer", 1), delete("customer", 9)],
        vec!["DELETE FROM item".to_owned()],
        vec![item(8, Some(2), 0, "2", "2.0")],
        vec![
            "DELETE FROM customer".to_owned(),
            "DELETE FROM orders".to_owned(),
        ],
        vec![customer(1, "Ann"), order(1, 1, 10)],
    ]
}

pub(super) struct Watched {
    who: u64,
    pub(super) query: Statement,
    pub(super) client: Client,
}

pub(super) fn watch(f: &mut Fixture, who: u64, query: Statement, readers: bool) -> Watched {
    let (registry, service) = (&mut f.registry, &f.service);
    let client = if readers {
        let (watch, opened) =
            f.db.store
                .transaction(WAIT, |tx| {
                    let compiled = sql::compiled(tx);
                    Ok(registry.open(tx, &compiled, peer(who), service, query.clone()))
                })
                .unwrap()
                .unwrap_or_else(|error| panic!("{}: {error:?}", query.sql));
        let Opened::Read(read) = opened else {
            panic!("no read: {opened:?}")
        };
        let snapshot = f.snapshot(&read);
        assert_eq!(
            f.deliver(snapshot, 2, &mut |_| {}),
            Progress::Live,
            "{}",
            query.sql
        );
        match f.registry.outcome(peer(who), watch, None).unwrap() {
            Next::Ready(outcome) => Client::new(outcome),
            other => panic!("no rows: {other:?}"),
        }
    } else {
        let outcome =
            f.db.store
                .transaction(WAIT, |tx| {
                    Ok(registry.watch(tx, &sql::compiled(tx), peer(who), service, query.clone()))
                })
                .unwrap()
                .unwrap_or_else(|error| panic!("{}: {error:?}", query.sql));
        Client::new(outcome)
    };
    Watched { who, query, client }
}

/// The rows of the watch are the rows of SQLite now.
pub(super) fn same_rows(f: &mut Fixture, watched: &Watched) {
    let Watched { query, client, .. } = watched;
    let result =
        f.db.store
            .transaction(WAIT, |tx| sql::execute(tx, query, sql::Mode::Watch))
            .unwrap();
    assert_eq!(client.columns, result.columns);
    let received: Vec<_> = client
        .items
        .iter()
        .map(|item| js::row(&item.row.0))
        .collect();
    let expected: Vec<_> = result
        .rows
        .iter()
        .map(|row| {
            let cells: Vec<_> = row
                .iter()
                .map(|value| Cell::try_from(value).unwrap())
                .collect();
            js::row(&cells)
        })
        .collect();
    assert_eq!(received, expected, "{}", query.sql);
}

pub(super) fn follow(f: &mut Fixture, watched: &mut Watched, readers: bool, plan: WatchPlan) {
    let (who, id) = (peer(watched.who), watched.client.watch);
    let next = if readers {
        let opened = f.refresh(watched.who, id);
        assert!(matches!(opened, Opened::Ready), "{opened:?}");
        f.registry
            .outcome(who, id, Some(watched.client.version))
            .unwrap()
    } else {
        pull(
            &mut f.db,
            &mut f.registry,
            who,
            id,
            Some(watched.client.version),
        )
    };
    watched.client.apply(next);
    assert_eq!(
        f.registry.plan(who, id).unwrap(),
        plan,
        "{}",
        watched.query.sql
    );
    same_rows(f, watched);
}

/// Watches from empty and from filled tables, in one step and through the
/// readers, and compares after each commit.
pub(super) fn check(statements: &[&str], plan: WatchPlan) {
    for (readers, full) in [(false, false), (false, true), (true, false), (true, true)] {
        // A statement that SQLite runs has no seed in the readers.
        if readers && plan == WatchPlan::Sqlite {
            continue;
        }
        let mut f = fixture();
        if full {
            commit(&mut f, &first_rows());
        }
        let mut watched: Vec<_> = (100..)
            .zip(statements)
            .map(|(who, text)| watch(&mut f, who, statement(&sql(text), vec![]), readers))
            .collect();
        let first = (!full).then(first_rows);
        for commands in std::iter::once(None).chain(first.into_iter().chain(commits()).map(Some)) {
            if let Some(commands) = commands {
                commit(&mut f, &commands);
            }
            for watched in &mut watched {
                follow(&mut f, watched, readers, plan);
            }
        }
    }
}

#[test]
fn several_left_joins() {
    check(
        &[
            "SELECT c.id c_id, i.id i_id, o.id o_id FROM customer c LEFT JOIN item i ON i.parent = c.id
             LEFT JOIN orders o ON o.customerId = c.id ORDER BY c.id, i.id, o.id",
            // On a padded column.
            "SELECT c.id c_id, i.id i_id, o.id o_id, d.name FROM customer c LEFT JOIN item i ON i.parent = c.id
             LEFT JOIN orders o ON o.customerId = i.parent LEFT JOIN customer d
             ON d.id = o.customerId ORDER BY c.id, i.id, o.id, d.id",
            "SELECT c.id c_id, i.id i_id, o.id o_id FROM customer c LEFT JOIN item i ON i.parent = c.id
             JOIN orders o ON o.customerId = i.parent ORDER BY c.id, i.id, o.id",
        ],
        WatchPlan::Incremental,
    );
}

#[test]
fn left_joins_with_conditions() {
    let joined = |on: &str| {
        format!(
            "SELECT c.id c_id, c.name, i.id i_id, i.qty FROM customer c LEFT JOIN item i {on}
             ORDER BY c.id, i.id"
        )
    };
    let texts: Vec<_> = [
        "ON i.parent = c.id AND i.done",
        "ON i.parent = c.id AND (i.done = TRUE OR i.qty > 2)",
        "ON i.parent = c.id AND i.qty + 1 > 3",
        "ON i.parent = c.id AND c.name <> 'Bo'",
        "ON i.parent = c.id AND i.qty > length(c.name)",
        "ON i.parent = c.id AND (c.name = 'Ann' OR i.done)",
        "ON i.qty > length(c.name)",
        "ON i.parent = c.id AND FALSE",
        "ON 0",
        "",
    ]
    .map(joined)
    .into();
    check(
        &texts.iter().map(String::as_str).collect::<Vec<_>>(),
        WatchPlan::Incremental,
    );
    // The same term drops rows in WHERE and only matches in ON.
    check(
        &[
            "SELECT c.id c_id, i.id i_id FROM customer c LEFT JOIN item i ON i.parent = c.id AND i.qty > 2
             ORDER BY c.id, i.id",
            "SELECT c.id c_id, i.id i_id FROM customer c LEFT JOIN item i ON i.parent = c.id
             WHERE i.qty > 2 ORDER BY c.id, i.id",
            "SELECT c.id c_id, i.id i_id FROM customer c LEFT JOIN item i ON i.parent = c.id
             WHERE i.id IS NULL OR c.name = 'Bo' ORDER BY c.id, i.id",
        ],
        WatchPlan::Incremental,
    );
}

#[test]
fn joins_without_on_and_with_any_condition() {
    check(
        &[
            "SELECT c.id c_id, i.id i_id FROM customer c, item i WHERE i.parent = c.id ORDER BY c.id, i.id",
            "SELECT c.id c_id, i.id i_id FROM customer c CROSS JOIN item i WHERE i.parent = c.id
             ORDER BY c.id, i.id",
            "SELECT c.id c_id, i.id i_id FROM customer c JOIN item i WHERE parent = c.id AND i.done
             ORDER BY c.id, i.id",
            "SELECT c.id c_id, o.id o_id FROM customer c, orders o ORDER BY c.id, o.id",
            "SELECT c.id c_id, i.id i_id, o.id o_id FROM customer c, item i, orders o
             WHERE i.parent = c.id AND o.customerId = c.id ORDER BY c.id, i.id, o.id",
            // Two equalities for one join.
            "SELECT c.id c_id, i.id i_id, o.id o_id FROM customer c JOIN item i ON i.parent = c.id
             JOIN orders o ON o.customerId = c.id AND o.customerId = i.parent
             ORDER BY c.id, i.id, o.id",
            // Integer against real is no key.
            "SELECT a.id a_id, b.id b_id FROM item a JOIN item b ON a.qty = b.price ORDER BY a.id, b.id",
            "SELECT a.id a_id, b.id b_id FROM item a JOIN item b ON a.qty < b.qty AND b.done
             ORDER BY a.id, b.id",
            "SELECT i.id i_id, c.name FROM item i JOIN customer c ON parent = c.id OR i.parent IS NULL
             ORDER BY i.id, c.id",
        ],
        WatchPlan::Incremental,
    );
}

#[test]
fn right_and_full_joins() {
    check(
        &[
            "SELECT c.id c_id, i.id i_id FROM item i RIGHT JOIN customer c ON i.parent = c.id
             ORDER BY c.id, i.id",
            "SELECT c.id c_id, i.id i_id FROM item i FULL OUTER JOIN customer c ON i.parent = c.id
             ORDER BY c.id, i.id",
            "SELECT c.id c_id, i.id i_id FROM customer c FULL JOIN item i ON i.parent = c.id AND i.done
             WHERE c.name IS NULL OR c.name <> 'Cy' ORDER BY c.id, i.id",
            "SELECT c.id c_id, i.id i_id, o.id o_id FROM customer c RIGHT JOIN item i ON i.parent = c.id
             LEFT JOIN orders o ON o.customerId = i.parent ORDER BY c.id, i.id, o.id",
            "SELECT c.id c_id, i.id i_id, o.id o_id FROM customer c LEFT JOIN item i ON i.parent = c.id
             RIGHT JOIN orders o ON o.customerId = c.id ORDER BY c.id, i.id, o.id",
            "SELECT c.id c_id, i.id i_id, o.id o_id FROM customer c JOIN item i ON i.parent = c.id
             FULL JOIN orders o ON o.customerId = c.id WHERE i.done IS NOT TRUE
             ORDER BY c.id, i.id, o.id",
            "SELECT c.id c_id, i.id i_id, o.id o_id FROM customer c FULL JOIN item i ON i.parent = c.id
             JOIN orders o ON o.customerId = i.parent ORDER BY c.id, i.id, o.id",
            "SELECT c.id c_id, o.id o_id FROM customer c FULL JOIN orders o ON FALSE ORDER BY c.id, o.id",
        ],
        WatchPlan::Incremental,
    );
}

#[test]
fn groups_of_joined_sources() {
    check(
        &[
            "SELECT c.id c_id, c.name, count(*), count(i.id), sum(i.qty) FROM customer c
             LEFT JOIN item i ON i.parent = c.id GROUP BY c.id ORDER BY c.id",
            "SELECT o.id o_id, c.name, count(i.id) FROM orders o JOIN customer c ON c.id = o.customerId
             LEFT JOIN item i ON i.parent = c.id GROUP BY o.id ORDER BY o.id",
            "SELECT i.id i_id, c.name, count(*) FROM item i LEFT JOIN customer c ON c.id = i.parent
             GROUP BY i.id ORDER BY i.id",
            "SELECT i.id i_id, c.name, count(*) FROM item i, customer c WHERE c.id = i.parent
             GROUP BY i.id ORDER BY i.id",
        ],
        WatchPlan::Incremental,
    );
    // A second condition, or a join that pads both sides, decides no source.
    check(
        &[
            "SELECT i.id i_id, c.name, count(*) FROM item i LEFT JOIN customer c ON c.id = i.parent
             AND c.name <> 'Bo' GROUP BY i.id ORDER BY i.id",
            "SELECT i.id i_id, c.name, count(*) FROM item i LEFT JOIN customer c ON c.id = i.parent
             AND i.done GROUP BY i.id ORDER BY i.id",
            // The ON of a LEFT JOIN never decides a source on its left.
            "SELECT i.parent, c.name, count(*) FROM customer c LEFT JOIN item i
             ON i.parent = c.id GROUP BY i.parent ORDER BY i.parent",
            "SELECT i.parent, c.name, count(*) FROM customer c JOIN orders o
             ON o.customerId = c.id LEFT JOIN item i ON i.parent = c.id
             GROUP BY i.parent ORDER BY i.parent",
        ],
        WatchPlan::Sqlite,
    );
    check(
        &[
            "SELECT i.id i_id, c.name, count(*) FROM item i FULL JOIN customer c ON c.id = i.parent
             GROUP BY i.id ORDER BY i.id, c.name",
        ],
        WatchPlan::Sqlite,
    );
}

/// Parents read first would be padded, and their 0 beside a real price would
/// discard the plan.
#[test]
fn a_seed_reads_the_joined_source_of_a_left_join_first() {
    let mut f = fixture();
    let rows: Vec<_> = (1..=5)
        .flat_map(|n| [customer(n, "c"), item(n, Some(n), 0, "1", "1.5")])
        .collect();
    commit(&mut f, &rows);
    let text = "SELECT max(coalesce(i.price, 0)) m FROM customer c
        LEFT JOIN item i ON i.parent = c.id";
    let mut watched = watch(&mut f, 1, statement(&sql(text), vec![]), true);
    follow(&mut f, &mut watched, true, WatchPlan::Incremental);
}

const PARENTS: &str = "SELECT c.id c_id, count(o.id) FROM customer c LEFT JOIN orders o
    ON o.customerId = c.id AND o.status <> 'done' GROUP BY c.id ORDER BY c.id LIMIT 100";

/// Prints a one-row refresh of a statement over parents and their orders, on a
/// plan and on SQLite. `change` gives the statement that changes one order.
pub(super) fn release_one_row(text: &str, change: impl Fn(usize) -> String) {
    release_orders(text, 10, change);
}

/// [`release_one_row`] with `per_parent` orders for each parent.
pub(super) fn release_orders(text: &str, per_parent: usize, change: impl Fn(usize) -> String) {
    use std::io::Write as _;
    use std::time::Instant;

    if cfg!(debug_assertions) {
        panic!("run this benchmark with --release");
    }
    let long = Duration::from_secs(600);
    for children in [10_000, 1_000_000] {
        for sqlite in [false, true] {
            let mut f = fixture();
            let parents = (children / per_parent).max(1);
            f.db.store
                .transaction(long, |tx| {
                    tx.execute_batch(&format!(
                        r#"WITH RECURSIVE c(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM c WHERE n < {parents} - 1)
                           INSERT INTO "sales.customer" (id, region, name)
                           SELECT 'customer_' || printf('%020d', n), 'r', 'c' FROM c;
                           WITH RECURSIVE c(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM c WHERE n < {children} - 1)
                           INSERT INTO "sales.order" (id, customerId, amountCents, status)
                           SELECT 'order_' || printf('%020d', n),
                                  'customer_' || printf('%020d', n % {parents}), n, 'open' FROM c"#
                    ))
                })
                .unwrap();
            f.registry = Registry::with_allowance(f.db.id(), Allowance::new(8 << 30));
            f.registry.time_limit(None);
            f.registry.sqlite_only = sqlite;
            let mut watched = watch(&mut f, 1, statement(&sql(text), vec![]), false);
            let mut times: Vec<_> = (0..21)
                .map(|i| {
                    commit(&mut f, &[change(i)]);
                    let start = Instant::now();
                    let next = pull(
                        &mut f.db,
                        &mut f.registry,
                        peer(1),
                        watched.client.watch,
                        Some(watched.client.version),
                    );
                    let time = start.elapsed();
                    watched.client.apply(next);
                    time
                })
                .collect();
            times.sort_unstable();
            same_rows(&mut f, &watched);
            let plan = f.registry.plan(peer(1), watched.client.watch).unwrap();
            writeln!(
                std::io::stderr(),
                "{children} children, {per_parent} a parent: {plan:?}, one row {:?}: {text}",
                times.get(10)
            )
            .unwrap();
        }
    }
}

/// The counts of open children.
#[test]
#[ignore = "release benchmark"]
fn release_open_children() {
    release_one_row(PARENTS, |i| {
        let status = if i % 2 == 0 { "done" } else { "open" };
        update("order", &format!("status = '{status}'"), 0)
    });
}

/// `a(x, k)` and `b(k, y)` have the integer `qty` as `k`, with NULL keys.
const QTY: &str = "WITH a AS (SELECT id x, qty k FROM item), b AS (SELECT qty k, id y FROM item
    WHERE done), d AS (SELECT qty k, parent z FROM item)";

#[test]
fn joins_with_using() {
    let texts: Vec<_> = [
        "SELECT * FROM a JOIN b USING (k) ORDER BY x, y",
        "SELECT * FROM a LEFT JOIN b USING (k) ORDER BY x, y",
        "SELECT * FROM a RIGHT JOIN b USING (k) ORDER BY x, y",
        "SELECT x, k, a.k ak, b.k bk, y FROM a RIGHT JOIN b USING (k) WHERE k > 1 ORDER BY k, x, y",
        "SELECT x, k, a.k ak, b.k bk, y FROM a FULL JOIN b USING (k) ORDER BY k, x, y",
        // The name has the affinity of the column, also over a FULL JOIN.
        "SELECT x, k, y FROM a FULL JOIN b USING (k) WHERE k = '2' ORDER BY x, y",
        "SELECT x, y FROM a FULL JOIN b USING (k) WHERE k + 1 > 3 OR k IS NULL ORDER BY x, y",
        "SELECT k, count(*) n, count(x) m FROM a FULL JOIN b USING (k) GROUP BY k ORDER BY k",
        "SELECT k, count(*) n FROM a LEFT JOIN b USING (k) GROUP BY k ORDER BY k",
        "SELECT x, k, y FROM a JOIN b USING (k) WHERE k > 1 ORDER BY k, x, y",
        // Three tables.
        "SELECT x, y, z FROM a JOIN b USING (k) LEFT JOIN d USING (k) ORDER BY x, y, z",
        // The leftmost table that has the name, also if a table before the join
        // is not merged on it.
        "SELECT x, y, z FROM a JOIN b ON a.x = b.y JOIN d USING (k) ORDER BY x, y, z",
    ]
    .iter()
    .map(|text| format!("{QTY} {text}"))
    .chain(
        [
            "SELECT a.name, b.name other FROM customer a JOIN customer b USING (id) ORDER BY a.name",
            "SELECT id, c.name, o.status FROM customer c LEFT JOIN orders o USING (id) ORDER BY id",
            "SELECT i.id i_id, done, j.qty FROM item i FULL JOIN item j USING (id, done)
             ORDER BY i.id, j.id",
            "SELECT x.id i_id, done, y.id j_id FROM item x RIGHT JOIN item y USING (done)
             ORDER BY x.id, y.id",
        ]
        .map(str::to_owned),
    )
    .collect();
    check(
        &texts.iter().map(String::as_str).collect::<Vec<_>>(),
        WatchPlan::Incremental,
    );
    // A boolean of both sides of a FULL JOIN is a number.
    check(
        &[
            "SELECT x.id i_id, done, y.id j_id FROM item x FULL JOIN item y USING (done)
           ORDER BY x.id, y.id",
        ],
        WatchPlan::Incremental,
    );
}

#[test]
fn joins_with_using_that_sqlite_keeps() {
    let texts: Vec<_> = [
        // HAVING takes the merged name, not the alias.
        "SELECT count(*) AS k FROM a FULL JOIN b USING (k) GROUP BY k HAVING k > 1 ORDER BY 1",
        "SELECT a.x, count(*) AS k FROM a FULL JOIN b USING (k) GROUP BY a.x HAVING k > 1
         ORDER BY a.x",
        "SELECT * FROM a FULL JOIN b USING (k) ORDER BY x, y",
        // A name in three tables beside a RIGHT JOIN.
        "SELECT x, y, z FROM a JOIN b USING (k) RIGHT JOIN d USING (k) ORDER BY x, y, z",
        // The name does not decide the column of one side.
        "SELECT k, a.k ak, count(*) FROM a FULL JOIN b USING (k) GROUP BY k ORDER BY k",
    ]
    .iter()
    .map(|text| format!("{QTY} {text}"))
    .collect();
    check(
        &texts.iter().map(String::as_str).collect::<Vec<_>>(),
        WatchPlan::Sqlite,
    );
}
