//! Watches of window functions.

use super::joins::{check, commit, delete, fixture, follow, item, same_rows, sql, update, watch};
use super::*;

fn incremental(texts: &[&str]) {
    check(texts, WatchPlan::Incremental);
}

#[test]
fn numbers_and_ranks() {
    incremental(&[
        "SELECT id, row_number() OVER (PARTITION BY parent ORDER BY qty, id) n FROM item ORDER BY id",
        "SELECT id, rank() OVER (ORDER BY qty) r, dense_rank() OVER (ORDER BY qty DESC NULLS LAST) d
         FROM item ORDER BY id",
        "SELECT id, rank() OVER w r, count(*) OVER w n FROM item
         WINDOW w AS (PARTITION BY done ORDER BY qty NULLS FIRST) ORDER BY id",
        "SELECT id, row_number() OVER (ORDER BY id) + 1 n FROM item ORDER BY n DESC LIMIT 3",
    ]);
}

#[test]
fn aggregates_over_a_window() {
    incremental(&[
        "SELECT id, sum(qty) OVER (PARTITION BY parent ORDER BY id) s, count(qty) OVER () n
         FROM item ORDER BY id",
        "SELECT id, min(qty) OVER (PARTITION BY parent) a, max(qty) OVER (ORDER BY done) b
         FROM item ORDER BY id",
        "SELECT id, avg(price) OVER (PARTITION BY parent) a, total(qty) OVER (PARTITION BY parent) t,
         sum(price) OVER (ORDER BY id) s FROM item ORDER BY id",
        "SELECT id, sum(qty) OVER (PARTITION BY parent ORDER BY id RANGE BETWEEN UNBOUNDED
         PRECEDING AND CURRENT ROW) s FROM item ORDER BY id",
        "SELECT id, sum(qty) OVER (PARTITION BY parent ORDER BY id ROWS BETWEEN UNBOUNDED PRECEDING
         AND UNBOUNDED FOLLOWING) s FROM item ORDER BY id",
    ]);
}

#[test]
fn sums_of_booleans() {
    incremental(&[
        "SELECT id, sum(done) OVER (ORDER BY id) s, avg(done) OVER (PARTITION BY parent) a,
         total(done) OVER () t FROM item ORDER BY id",
        "SELECT i.id i_id, c.id c_id, sum(i.done) OVER (PARTITION BY c.id) s,
         avg(i.done) OVER (ORDER BY c.id) a FROM customer c LEFT JOIN item i ON i.parent = c.id
         ORDER BY c.id, i.id",
    ]);
}

#[test]
fn values_of_other_rows() {
    incremental(&[
        "SELECT id, lag(qty) OVER (ORDER BY id) a, lead(qty, 2, -1) OVER (ORDER BY id) b
         FROM item ORDER BY id",
        "SELECT id, first_value(id) OVER (PARTITION BY parent ORDER BY qty, id) f,
         last_value(qty) OVER (PARTITION BY parent ORDER BY qty, id) l FROM item ORDER BY id",
        "SELECT id, lag(done) OVER (ORDER BY id) a, max(done) OVER () b, first_value(done)
         OVER (ORDER BY id) c FROM item ORDER BY id",
    ]);
}

#[test]
fn the_latest_rows_of_each_parent() {
    incremental(&[
        "SELECT t.id, t.n FROM (SELECT id, row_number() OVER (PARTITION BY parent ORDER BY qty DESC,
         id) n FROM item) t WHERE t.n <= 1 ORDER BY t.id",
        "WITH t AS (SELECT id, parent, row_number() OVER (PARTITION BY parent ORDER BY id DESC) n
         FROM item) SELECT c.name, t.id FROM customer c JOIN t ON t.parent = c.id WHERE t.n <= 3
         ORDER BY t.id",
    ]);
}

#[test]
fn windows_after_joins_and_groups() {
    incremental(&[
        "SELECT i.done, sum(i.qty) s, rank() OVER (ORDER BY sum(i.qty)) r FROM item i
         GROUP BY i.done ORDER BY i.done",
        "SELECT parent, count(*) n, sum(count(*)) OVER () total FROM item GROUP BY parent
         ORDER BY parent",
        "SELECT c.id c_id, i.id i_id, count(i.id) OVER (PARTITION BY c.id) n FROM customer c
         LEFT JOIN item i ON i.parent = c.id ORDER BY c.id, i.id",
        "SELECT DISTINCT parent, count(*) OVER (PARTITION BY parent) n FROM item ORDER BY parent",
    ]);
}

#[test]
fn peers_that_come_later() {
    let mut f = fixture();
    let text = "SELECT id, rank() OVER (PARTITION BY parent ORDER BY qty) r,
        sum(qty) OVER (PARTITION BY parent ORDER BY qty) s,
        count(*) OVER (ORDER BY done) n, lag(id) OVER (ORDER BY id) p FROM item ORDER BY id";
    let mut watched = watch(&mut f, 100, statement(&sql(text), vec![]), false);
    let commits = [
        vec![
            item(1, Some(1), 0, "2", "1.0"),
            item(2, Some(1), 0, "2", "1.0"),
        ],
        vec![
            item(3, Some(1), 1, "2", "1.0"),
            item(4, None, 0, "NULL", "NULL"),
        ],
        vec![item(5, None, 0, "NULL", "NULL")],
        vec![update("item", "qty = 7", 2)],
        vec![update("item", "parent = NULL", 1)],
        vec![update("item", "price = 3.0", 3)],
        vec![delete("item", 1)],
    ];
    for commands in commits {
        commit(&mut f, &commands);
        follow(&mut f, &mut watched, false, WatchPlan::Incremental);
    }
}

#[test]
fn outer_queries_of_a_window() {
    incremental(&[
        "SELECT t.id FROM (SELECT id, qty, lag(qty) OVER (ORDER BY id) p FROM item) t
         WHERE t.p = t.qty OR t.p > 2 ORDER BY t.id",
        "SELECT t.id, t.r FROM (SELECT id, rank() OVER (ORDER BY qty) r FROM item) t
         WHERE t.r > '1' ORDER BY t.id",
        "SELECT t.d, count(*) n FROM (SELECT lag(done) OVER (ORDER BY id) d FROM item) t
         GROUP BY t.d ORDER BY t.d",
        "SELECT id, sum(qty) OVER (ORDER BY id) s FROM item ORDER BY id LIMIT 2 OFFSET 1",
        "SELECT id, coalesce(lag(parent) OVER (ORDER BY id), 'none') p FROM item ORDER BY id",
    ]);
}

#[test]
fn windows_that_sqlite_keeps() {
    check(
        &[
            // SQLite takes the last window of a repeated name.
            "SELECT id, row_number() OVER w n FROM item WINDOW w AS (ORDER BY id),
             w AS (ORDER BY id DESC) ORDER BY id",
            "SELECT id, row_number() OVER w n FROM item WINDOW w AS (ORDER BY id),
             W AS (ORDER BY id DESC) ORDER BY id",
            "SELECT id, sum(qty) OVER (ORDER BY id ROWS UNBOUNDED PRECEDING) s FROM item ORDER BY id",
            "SELECT id, group_concat(qty) OVER () s FROM item ORDER BY id",
            "SELECT id, count(*) FILTER (WHERE done) OVER () s FROM item ORDER BY id",
            "SELECT id FROM item ORDER BY sum(price) OVER (ORDER BY id), id",
            "SELECT t.id FROM (SELECT id, sum(price) OVER () s FROM item) t WHERE t.s > 1
             ORDER BY t.id",
            "SELECT c.id c_id, (SELECT count(*) OVER () FROM item i WHERE i.parent = c.id
             ORDER BY i.id LIMIT 1) n FROM customer c ORDER BY c.id",
        ],
        WatchPlan::Sqlite,
    );
}

/// One changed row, in partitions of 10 and of 10,000 rows.
#[test]
#[ignore = "release benchmark"]
fn release_windows() {
    let latest = "SELECT t.id FROM (SELECT id, row_number() OVER (PARTITION BY customerId
        ORDER BY amountCents DESC, id) n FROM orders) t WHERE t.n <= 3 ORDER BY t.id LIMIT 50";
    let total = "SELECT id, sum(amountCents) OVER (PARTITION BY customerId ORDER BY id) s
        FROM orders ORDER BY id LIMIT 50";
    let previous = "SELECT id, lag(amountCents) OVER (PARTITION BY customerId ORDER BY id) p
        FROM orders ORDER BY id LIMIT 50";
    for text in [latest, total, previous] {
        for per_parent in [10, 10_000] {
            super::joins::release_orders(text, per_parent, |i| {
                update("order", &format!("amountCents = {i}"), 0)
            });
        }
    }
}

#[test]
fn a_partition_over_the_memory_limit_does_not_seed_again() {
    let mut f = fixture();
    let reserve = 16 << 20;
    f.registry = Registry::with_allowance(
        f.db.id(),
        Allowance::with_reserve(reserve + (256 << 10), reserve),
    );
    f.registry.time_limit(None);
    let text = "SELECT id, row_number() OVER (ORDER BY id) n FROM item ORDER BY id LIMIT 3";
    let mut watched = watch(&mut f, 100, statement(&sql(text), vec![]), false);
    follow(&mut f, &mut watched, false, WatchPlan::Incremental);
    let rows: Vec<_> = (0..400).map(|n| item(n, None, 0, "1", "1.0")).collect();
    commit(&mut f, &rows);
    follow(&mut f, &mut watched, false, WatchPlan::Sqlite);
    let seeds = f.registry.stats().seeds;
    for n in 400..410 {
        commit(&mut f, &[item(n, None, 0, "1", "1.0")]);
        follow(&mut f, &mut watched, false, WatchPlan::Sqlite);
    }
    assert_eq!(f.registry.stats().seeds, seeds);
}

/// SQLite has tied rows in the order in which it reads them, the plan in that
/// of their ids. The first comparison adds the ids to the windows.
#[test]
fn rows_that_are_tied_in_a_window_at_the_start() {
    // Each text with the same one, its windows in the order of the ids.
    let pairs = [
        (
            "SELECT id, row_number() OVER (ORDER BY qty) n FROM item ORDER BY id",
            "SELECT id, row_number() OVER (ORDER BY qty, id) n FROM item ORDER BY id",
        ),
        (
            "SELECT id, lag(price) OVER () p, first_value(price) OVER (PARTITION BY done) f
             FROM item ORDER BY id LIMIT 2",
            "SELECT id, lag(price) OVER (ORDER BY id) p, first_value(price) OVER
             (PARTITION BY done ORDER BY id) f FROM item ORDER BY id LIMIT 2",
        ),
        (
            "SELECT t.id, t.n FROM (SELECT id, row_number() OVER (PARTITION BY done ORDER BY qty
             DESC) n FROM item) t WHERE t.n = 1 ORDER BY t.id",
            "SELECT t.id, t.n FROM (SELECT id, row_number() OVER (PARTITION BY done ORDER BY qty
             DESC, id) n FROM item) t WHERE t.n = 1 ORDER BY t.id",
        ),
        (
            "SELECT id, row_number() OVER w a, lead(id) OVER w b FROM item
             WINDOW w AS (ORDER BY done) ORDER BY id",
            "SELECT id, row_number() OVER w a, lead(id) OVER w b FROM item
             WINDOW w AS (ORDER BY done, id) ORDER BY id",
        ),
        // Only the changed text reads the ids.
        (
            "SELECT price, row_number() OVER (ORDER BY done) n FROM item ORDER BY n",
            "SELECT price, row_number() OVER (ORDER BY done, id) n FROM item ORDER BY n",
        ),
    ];
    for readers in [false, true] {
        for (text, ordered) in pairs {
            let mut f = fixture();
            for n in [4, 3, 2, 1] {
                commit(&mut f, &[item(n, None, 0, "2", &format!("{n}.0"))]);
            }
            let mut watched = watch(&mut f, 100, statement(&sql(text), vec![]), readers);
            assert_eq!(
                f.registry.plan(peer(100), watched.client.watch).unwrap(),
                WatchPlan::Incremental,
                "{text}"
            );
            watched.query = statement(&sql(ordered), vec![]);
            same_rows(&mut f, &watched);
        }
    }
}

/// Items `from` to `to`, all in the partition of one `done`.
fn items(from: u32, to: u32) -> String {
    format!(
        "WITH RECURSIVE c(n) AS (SELECT {from} UNION ALL SELECT n + 1 FROM c WHERE n < {to})
         INSERT INTO item (id, done, qty) SELECT 'item_' || printf('%020d', n), 0, n FROM c"
    )
}

/// A change in such a partition would go through most of the table.
#[test]
fn a_large_partition_uses_sqlite_and_does_not_seed_again() {
    let text = "SELECT id, row_number() OVER (PARTITION BY done ORDER BY id) n FROM item
        ORDER BY id LIMIT 3";
    for (at_the_open, added) in [(10_001, 0), (9_995, 10)] {
        let mut f = fixture();
        f.registry.time_limit(None);
        commit(&mut f, &[items(1, at_the_open)]);
        let mut watched = watch(&mut f, 100, statement(&sql(text), vec![]), false);
        if added > 0 {
            follow(&mut f, &mut watched, false, WatchPlan::Incremental);
            commit(&mut f, &[items(at_the_open + 1, at_the_open + added)]);
        }
        follow(&mut f, &mut watched, false, WatchPlan::Sqlite);
        let seeds = f.registry.stats().seeds;
        for n in 0..10 {
            commit(&mut f, &[item(20_000 + n, None, 0, "1", "1.0")]);
            follow(&mut f, &mut watched, false, WatchPlan::Sqlite);
        }
        assert_eq!(f.registry.stats().seeds, seeds);
    }
}
