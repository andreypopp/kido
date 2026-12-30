//! Watches over large tables, checked by the registry's counters.

#![allow(clippy::arithmetic_side_effects, clippy::indexing_slicing)]

use std::io::Write as _;
use std::time::Instant;

use super::*;

const LONG: Duration = Duration::from_secs(600);

/// The four sales queries. The two that list all orders show a window, because
/// a result of SQLite has at most 10,000 rows.
const QUERIES: [(&str, &str); 5] = [
    (
        "order-book",
        r#"SELECT o.id, o.customerId, o.amountCents, o.status, o.dueAt FROM "sales.order" AS o ORDER BY o.status, o.dueAt NULLS LAST, o.id LIMIT 100"#,
    ),
    (
        "orders-by-status",
        r#"SELECT o.status, COUNT(*) AS n, SUM(o.amountCents) AS cents FROM "sales.order" AS o GROUP BY o.status ORDER BY o.status"#,
    ),
    (
        "customer-orders",
        r#"SELECT o.id, c.region, o.status, o.amountCents FROM "sales.order" AS o JOIN "sales.customer" AS c ON o.customerId = c.id ORDER BY o.id LIMIT 100"#,
    ),
    (
        "sales-by-region",
        r#"SELECT c.region, COUNT(*) AS n, SUM(o.amountCents) AS cents FROM "sales.order" AS o JOIN "sales.customer" AS c ON o.customerId = c.id GROUP BY c.region ORDER BY c.region"#,
    ),
    (
        "filter",
        r#"SELECT o.id, o.amountCents FROM "sales.order" AS o WHERE o.amountCents >= 0 ORDER BY o.id LIMIT 100"#,
    ),
];

/// Shapes that only the benchmark measures: a join with one row for each key
/// on both sides, and a long text.
const SHAPES: [(&str, &str, usize, usize, usize); 5] = [
    (
        "chain",
        r#"SELECT a.id, c.name, b.amountCents FROM "sales.order" AS a JOIN "sales.customer" AS c ON a.customerId = c.id JOIN "sales.order" AS b ON a.id = b.id ORDER BY a.id, c.id, b.id LIMIT 100"#,
        1_000_000,
        100_000,
        100,
    ),
    (
        "self-join",
        r#"SELECT a.id, b.status FROM "sales.order" AS a JOIN "sales.order" AS b ON a.id = b.id ORDER BY a.id, b.id LIMIT 100"#,
        1_000_000,
        1,
        0,
    ),
    (
        "one-order-each",
        r#"SELECT o.id, c.region, o.status, o.amountCents FROM "sales.order" AS o JOIN "sales.customer" AS c ON o.customerId = c.id ORDER BY o.id LIMIT 100"#,
        1_000_000,
        1_000_000,
        0,
    ),
    (
        "left-self-join",
        r#"SELECT a.id, b.status FROM "sales.order" AS a LEFT JOIN "sales.order" AS b ON a.id = b.id ORDER BY a.id LIMIT 100"#,
        1_000_000,
        1,
        0,
    ),
    (
        "long-text",
        r#"SELECT id, name FROM "sales.customer" ORDER BY id LIMIT 100"#,
        1,
        100_000,
        1_024,
    ),
];

/// The memory of this process in bytes, with the compressed pages.
fn footprint() -> usize {
    let out = std::process::Command::new("/usr/bin/vmmap")
        .args(["-summary", &std::process::id().to_string()])
        .output()
        .unwrap();
    let text = String::from_utf8(out.stdout).unwrap();
    let size = text
        .lines()
        .find_map(|line| line.strip_prefix("Physical footprint:"))
        .unwrap()
        .trim();
    let (number, unit) = size.split_at(size.len() - 1);
    let unit = match unit {
        "K" => f64::from(1 << 10),
        "M" => f64::from(1 << 20),
        "G" => f64::from(1 << 30),
        _ => panic!("{size}"),
    };
    (number.parse::<f64>().unwrap() * unit) as usize
}

/// `name` is the least length of the name of a customer.
fn fill(db: &mut Database, orders: usize, customers: usize, name: usize) {
    db.store
        .transaction(LONG, |tx| {
            tx.execute_batch(&format!(
                r#"WITH RECURSIVE c(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM c WHERE n < {customers} - 1)
                   INSERT INTO "sales.customer" (id, region, name)
                   SELECT printf('00000000-0000-4000-9000-%012d', n), 'region ' || (n % 8), printf('%-{name}s', 'customer ' || n) FROM c;
                   WITH RECURSIVE c(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM c WHERE n < {orders} - 1)
                   INSERT INTO "sales.order" (id, customerId, amountCents, status)
                   SELECT printf('00000000-0000-4000-8000-%012d', n),
                          printf('00000000-0000-4000-9000-%012d', n % {customers}),
                          n % 1000, 'status ' || (n % 4) FROM c"#
            ))
        })
        .unwrap();
}

/// Seeds the query, commits one row and, with enough orders, 512 rows, and
/// checks that the plan took them without SQLite. `seeded` runs after the seed.
fn stays_incremental(
    db: &mut Database,
    service: &Service,
    sql: &str,
    orders: usize,
    memory: usize,
    seeded_at: &mut dyn FnMut(&WatchStats),
) -> Vec<Duration> {
    let query = statement(sql, vec![]);
    let mut registry = Registry::with_allowance(db.id(), Allowance::new(memory));
    registry.time_limit(None);
    let mut client = Client::new(
        db.store
            .transaction(LONG, |tx| {
                Ok(registry
                    .watch(tx, &sql::compiled(tx), peer(1), service, query.clone())
                    .unwrap())
            })
            .unwrap(),
    );
    let seeded = registry.stats();
    seeded_at(&seeded);
    let mut changed = 0;
    let mut refreshes = Vec::new();
    for rows in [1_usize, 512] {
        if rows > orders {
            continue;
        }
        refreshes.push(update_rows(db, service, &mut registry, &mut client, rows));
        changed += rows;
        assert_eq!(
            registry.plan(peer(1), client.watch).unwrap(),
            WatchPlan::Incremental,
            "{sql}"
        );
    }
    let stats = registry.stats();
    assert_eq!(stats.sqlite_queries, seeded.sqlite_queries, "{sql}");
    assert_eq!(
        (stats.reseeds, stats.changed_reseeds, stats.work_reseeds),
        (0, 0, 0),
        "{sql}"
    );
    // Each source of the changed table records the row. A query that does not
    // read the changed column records no change.
    let sources = if sql.contains("amountCents") {
        sql.matches(r#""sales.order""#).count()
    } else {
        0
    };
    assert_eq!(
        stats.direct_rows,
        u64::try_from(changed * sources).unwrap(),
        "{sql}"
    );
    assert_eq!(stats.key_probes, 0, "{sql}");
    db.store
        .transaction(LONG, |tx| oracle(tx, &query, &client))
        .unwrap();
    refreshes
}

/// Joins whose portions of a seed need much work.
const HEAVY: [(&str, usize, usize, usize); 3] = [
    (
        r#"SELECT a.id, c.name, b.amountCents FROM "sales.order" AS a JOIN "sales.customer" AS c ON a.customerId = c.id JOIN "sales.order" AS b ON a.id = b.id ORDER BY a.id, c.id, b.id LIMIT 50"#,
        10_000,
        1_000,
        100,
    ),
    (
        r#"SELECT a.id, b.amountCents FROM "sales.order" AS a JOIN "sales.order" AS b ON a.customerId = b.customerId ORDER BY a.id, b.id LIMIT 50"#,
        5_000,
        1_000,
        0,
    ),
    (
        r#"SELECT a.customerId, sum(b.amountCents) FROM "sales.order" AS a JOIN "sales.order" AS b ON a.customerId = b.customerId GROUP BY a.customerId ORDER BY a.customerId"#,
        5_000,
        50,
        0,
    ),
];

fn heavy(shape: usize) {
    let (sql, orders, customers, name) = HEAVY[shape];
    let project = Project::new();
    let (mut db, service, _) = setup(&project);
    fill(&mut db, orders, customers, name);
    stays_incremental(&mut db, &service, sql, orders, 2 << 30, &mut |_| {});
}

#[test]
fn a_chain_of_three_joins_has_a_plan() {
    heavy(0);
}

#[test]
fn a_self_join_with_five_matches_has_a_plan() {
    heavy(1);
}

#[test]
fn a_grouped_self_join_with_a_hundred_matches_has_a_plan() {
    heavy(2);
}

#[test]
fn large_tables_stay_incremental() {
    let project = Project::new();
    let (mut db, service, _) = setup(&project);
    fill(&mut db, 30_000, 3_000, 0);
    for (_, sql) in QUERIES {
        stays_incremental(&mut db, &service, sql, 30_000, 512 << 20, &mut |_| {});
    }
}

/// Prints for each shape the charge and the real memory of its plan. One shape
/// in a process, named by `KO_QUERY`, gives the memory without the others.
#[test]
#[ignore = "release benchmark"]
fn release_registry_at_a_million_orders() {
    if cfg!(debug_assertions) {
        panic!("run this benchmark with --release");
    }
    let only = std::env::var("KO_QUERY").ok();
    let mut out = std::io::stderr().lock();
    let shapes = QUERIES
        .map(|(name, sql)| (name, sql, 1_000_000, 100_000, 0))
        .into_iter()
        .chain(SHAPES);
    for (name, sql, orders, customers, long) in shapes {
        if only.as_deref().is_some_and(|only| only != name) {
            continue;
        }
        let project = Project::new();
        let (mut db, service, _) = setup(&project);
        fill(&mut db, orders, customers, long);
        let rows = if name == "long-text" {
            customers
        } else {
            orders
        };
        let before = footprint();
        let start = Instant::now();
        let refreshes = stays_incremental(&mut db, &service, sql, orders, 8 << 30, &mut |stats| {
            let seed = start.elapsed();
            let real = footprint().saturating_sub(before);
            let charged = stats.retained_bytes;
            write!(
                out,
                "{name}: {rows} rows, seed {seed:?}, {charged} bytes charged, {real} footprint, {} and {} a row",
                charged / rows,
                real / rows
            )
            .unwrap();
        });
        writeln!(out, ", refreshes {refreshes:?}").unwrap();
    }
}
