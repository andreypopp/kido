// Test data is computed with constants, which cannot overflow.
#![allow(clippy::arithmetic_side_effects, clippy::indexing_slicing)]

use std::time::Instant;

use super::super::{Executable, Failure, Live};
use super::sqlite::{
    Data, Dirty, apply, assert_sqlite, changes, database, put, remove, specs, text,
};
use crate::ivm::{BatchMode, Error};
use crate::ivm_plan::execute::{Change, Limits, Real, Value};

fn order(data: &mut Data, dirty: &mut Dirty, n: usize, status: &str, amount: i64) {
    let row = vec![
        text(format!("o{n:05}")),
        text(format!("c{:05}", n % 7)),
        Value::Integer(amount),
        text(status),
        Value::Bool(n.is_multiple_of(2)),
        text(format!("2026-{:02}", n % 12)),
    ];
    put(data, dirty, 0, row);
}

fn real(value: f64) -> Value {
    Value::Real(Real::new(value).unwrap())
}

fn data(orders: usize) -> Data {
    let mut data = Data::default();
    let dirty = &mut Dirty::new();
    for n in 0..orders {
        order(&mut data, dirty, n, ["a", "b", "c"][n % 3], (n % 11) as i64);
    }
    for n in 0..5 {
        let row = vec![
            text(format!("c{n:05}")),
            text(["north", "south"][n % 2]),
            text(format!("name {n}")),
            real(n as f64 / 10.0),
        ];
        put(&mut data, dirty, 1, row);
    }
    let readings = [0.1, 0.2, 0.3, 1e16, 1.0, -1e16, 3.5, 0.7, 1e-3, 2.5];
    for (n, x) in readings.into_iter().enumerate() {
        let row = vec![text(format!("r{n}")), text(["p", "q"][n % 2]), real(x)];
        put(&mut data, dirty, 2, row);
    }
    data
}

fn compile(sql: &str, limits: Limits) -> Executable {
    Executable::compile(sql, &[], &specs(), limits).unwrap_or_else(|| panic!("refused: {sql}"))
}

fn rows(live: &Live) -> Vec<(super::super::Key, super::super::Row)> {
    live.rows().map(|(key, row)| (key, row.clone())).collect()
}

fn values(live: &Live) -> Vec<super::super::Row> {
    live.rows().map(|(_, row)| row.clone()).collect()
}

fn seed_in_portions(plan: Executable, changes: Vec<Change>, size: usize) -> Live {
    let mut seed = plan.seeding().unwrap();
    for portion in changes.chunks(size) {
        seed = seed.portion(portion.iter().cloned().map(Ok)).unwrap();
    }
    seed.finish().unwrap()
}

/// The sources in seed order, and the rows of each in the order of `arrange`.
fn arranged(plan: &Executable, data: &Data, arrange: usize) -> Vec<Change> {
    let all = changes(plan.inputs(), data, None);
    let mut out = Vec::new();
    for source in plan.seed_order() {
        let mut rows: Vec<_> = all
            .iter()
            .filter(|change| change.source == source)
            .cloned()
            .collect();
        match arrange {
            0 => {}
            1 => rows.reverse(),
            _ => {
                let len = rows.len();
                rows = (0..len)
                    .map(|n| rows[(n * 7919 + 3) % len].clone())
                    .collect();
            }
        }
        out.extend(rows);
    }
    out
}

#[test]
fn the_order_of_the_seed_does_not_change_rows_or_steps() {
    let statements = [
        r#"SELECT status FROM "sales.order" ORDER BY status, id LIMIT 4 OFFSET 3"#,
        r#"SELECT DISTINCT status FROM "sales.order" ORDER BY status"#,
        r#"SELECT tag, sum(x), avg(x), total(x), min(x), max(x) FROM "sales.reading" GROUP BY tag ORDER BY tag"#,
        r#"SELECT sum(x), avg(x) FROM "sales.reading""#,
        r#"SELECT status, min(dueAt), max(amountCents), count(*) FROM "sales.order" GROUP BY status ORDER BY status"#,
        r#"SELECT o.id, c.name FROM "sales.order" AS o JOIN "sales.customer" AS c ON o.customerId=c.id ORDER BY o.id"#,
        r#"SELECT o.id, c.name FROM "sales.order" AS o LEFT JOIN "sales.customer" AS c ON o.customerId=c.id ORDER BY o.id"#,
        r#"SELECT c.region, sum(c.score), count(*) FROM "sales.order" AS o JOIN "sales.customer" AS c ON o.customerId=c.id GROUP BY c.region ORDER BY c.region"#,
        r#"SELECT o.id FROM "sales.order" AS o JOIN "sales.customer" AS c ON o.customerId=c.id JOIN "sales.order" AS p ON p.id=o.id ORDER BY o.id, c.id, p.id LIMIT 9"#,
    ];
    let first = data(101);
    let mut next = first.clone();
    let mut dirty = Dirty::new();
    order(&mut next, &mut dirty, 0, "c", 40);
    order(&mut next, &mut dirty, 200, "a", 2);
    remove(&mut next, &mut dirty, 0, "o00003");
    remove(&mut next, &mut dirty, 2, "r3");
    remove(&mut next, &mut dirty, 1, "c00002");
    for sql in statements {
        let plan = compile(sql, Limits::default());
        let batch = changes(plan.inputs(), &first, None);
        let expected = plan.seed(batch.into_iter().map(Ok)).unwrap();
        assert_sqlite(&database(&first), sql, &[], &rows(&expected));
        // The keys are opaque: a seed in portions can give others.
        let seeded = values(&expected);
        // A projection has the same keys for its window from each seed.
        let keyed = rows(&expected);
        let step = changes(
            compile(sql, Limits::default()).inputs(),
            &next,
            Some(&dirty),
        );
        let (expected, _) = expected.step(step.iter().cloned().map(Ok)).unwrap();
        assert_sqlite(&database(&next), sql, &[], &rows(&expected));
        for arrange in 0..3 {
            for size in [1, 7, usize::MAX] {
                let plan = compile(sql, Limits::default());
                let all = arranged(&plan, &first, arrange);
                let live = seed_in_portions(plan, all, size);
                assert_eq!(values(&live), seeded, "{sql} {arrange} {size}");
                if sql.contains("LIMIT") && !sql.contains("GROUP BY") {
                    assert_eq!(rows(&live), keyed, "{sql} {arrange} {size}");
                }
                let mut client = rows(&live);
                let (live, edits) = live.step(step.iter().cloned().map(Ok)).unwrap();
                apply(&mut client, edits);
                assert_eq!(client, rows(&live), "{sql} {arrange} {size}");
                assert_eq!(values(&live), values(&expected), "{sql} {arrange} {size}");
            }
        }
    }
}

#[test]
fn a_seed_reads_the_looked_up_side_of_a_join_first() {
    let order = |sql| compile(sql, Limits::default()).seed_order();
    assert_eq!(
        order(
            r#"SELECT o.id, c.name FROM "sales.order" AS o JOIN "sales.customer" AS c ON o.customerId=c.id ORDER BY o.id"#
        ),
        [1, 0]
    );
    assert_eq!(
        order(
            r#"SELECT o.id, c.name FROM "sales.customer" AS c JOIN "sales.order" AS o ON c.id=o.customerId ORDER BY o.id, c.id"#
        ),
        [0, 1]
    );
}

fn check(sql: &str, data: &Data, limits: Limits) {
    let plan = compile(sql, limits);
    let all = changes(plan.inputs(), data, None);
    let live = seed_in_portions(plan, all, 4096);
    assert_sqlite(&database(data), sql, &[], &rows(&live));
}

#[test]
fn a_join_of_six_tables_and_a_limit_of_20_000_match_sqlite() {
    let mut sql = String::from(r#"SELECT t0.id FROM "sales.order" AS t0"#);
    for n in 1..6 {
        sql.push_str(&format!(
            r#" JOIN "sales.order" AS t{n} ON t{n}.id=t{}.id"#,
            n - 1
        ));
    }
    sql.push_str(" ORDER BY t0.id, t1.id, t2.id, t3.id, t4.id, t5.id");
    check(&sql, &data(50), Limits::default());

    let limits = Limits {
        result_rows: 20_000,
        ..Limits::default()
    };
    let data = data(30_000);
    check(
        r#"SELECT id FROM "sales.order" ORDER BY id LIMIT 20000"#,
        &data,
        limits,
    );
    check(
        r#"SELECT id FROM "sales.order" ORDER BY id LIMIT 3 OFFSET 25000"#,
        &data,
        Limits::default(),
    );
    check(
        r#"SELECT id FROM "sales.order" ORDER BY id LIMIT 9223372036854775807 OFFSET 29998"#,
        &data,
        Limits::default(),
    );
}

#[test]
fn the_result_limits_count_the_visible_rows_only() {
    let data = data(40);
    let seed = |sql: &str| {
        let limits = Limits {
            result_rows: 5,
            result_cells: 5,
            ..Limits::default()
        };
        let plan = compile(sql, limits);
        let all = changes(plan.inputs(), &data, None);
        plan.seed(all.into_iter().map(Ok))
            .map(|live| rows(&live).len())
    };
    assert_eq!(
        seed(r#"SELECT id FROM "sales.order" ORDER BY id LIMIT 5"#),
        Ok(5)
    );
    assert_eq!(
        seed(r#"SELECT id FROM "sales.order" ORDER BY id LIMIT 100 OFFSET 37"#),
        Ok(3)
    );
    for sql in [
        r#"SELECT id FROM "sales.order" ORDER BY id LIMIT 6"#,
        r#"SELECT id FROM "sales.order" ORDER BY id"#,
        r#"SELECT id, status FROM "sales.order" ORDER BY id LIMIT 3"#,
    ] {
        assert_eq!(seed(sql), Err(Error::WorkLimit), "{sql}");
    }
}

#[test]
fn long_in_lists_compare_as_sqlite() {
    let data = data(60);
    let list = |start: i64| {
        let mut list: Vec<_> = (start..start + 3000).map(|n| n.to_string()).collect();
        list.extend(["NULL", "3", "3.0", "4.0", "4.5"].map(String::from));
        list.join(",")
    };
    for sql in [
        format!(
            r#"SELECT id FROM "sales.order" WHERE amountCents IN ({}) ORDER BY id"#,
            list(100)
        ),
        format!(
            r#"SELECT id FROM "sales.order" WHERE amountCents IN ({},7,9.0) ORDER BY id"#,
            list(-4000)
        ),
        format!(
            r#"SELECT id FROM "sales.reading" WHERE x IN ({},1,0.1,10000000000000000) ORDER BY id"#,
            list(100)
        ),
    ] {
        check(&sql, &data, Limits::default());
    }
}

/// SQLite's expression depth. A thread that calls the planner has a stack of
/// 2 MiB or more.
#[test]
fn an_expression_of_the_greatest_depth_fits_the_stack() {
    let nested = |depth: usize| {
        let mut sql = String::from(r#"SELECT id FROM "sales.order" WHERE "#);
        for n in 0..depth {
            sql.push_str(if n.is_multiple_of(2) {
                "(done = TRUE OR "
            } else {
                "(amountCents > 2 AND "
            });
        }
        sql.push_str("status = 'a'");
        sql.push_str(&")".repeat(depth));
        sql.push_str(" ORDER BY id");
        sql
    };
    std::thread::Builder::new()
        .stack_size(2 * 1024 * 1024)
        .spawn(move || {
            let data = data(12);
            // Each pair of levels repeats the one before it, so a small depth
            // of the same parity has the same rows.
            let plan = compile(&nested(1000), Limits::default());
            let all = changes(plan.inputs(), &data, None);
            let live = seed_in_portions(plan, all, 4096);
            assert_sqlite(&database(&data), &nested(4), &[], &rows(&live));
            check(&nested(600), &data, Limits::default());
            assert!(Executable::compile(&nested(1001), &[], &specs(), Limits::default()).is_none());
        })
        .unwrap()
        .join()
        .unwrap();
}

#[test]
fn a_step_stops_at_a_passed_deadline_but_a_small_step_does_not_read_it() {
    let first = data(20_000);
    let mut next = first.clone();
    let mut dirty = Dirty::new();
    let row = vec![text("c00000"), text("west"), text("renamed"), real(0.5)];
    put(&mut next, &mut dirty, 1, row);
    let mut small = first.clone();
    let mut one = Dirty::new();
    order(&mut small, &mut one, 7, "c", 3);
    let pair = r#"SELECT o.status, count(c.name) FROM "sales.order" AS o JOIN "sales.customer" AS c ON o.customerId=c.id GROUP BY o.status ORDER BY o.status"#;
    let chain = r#"SELECT o.id, c.name FROM "sales.order" AS o JOIN "sales.customer" AS c ON o.customerId=c.id JOIN "sales.order" AS p ON p.id=o.id ORDER BY o.id, c.id, p.id LIMIT 9"#;
    for sql in [pair, chain] {
        let run = |data: &Data, dirty: &Dirty, deadline| {
            let plan = compile(sql, Limits::default());
            let batch = changes(plan.inputs(), &first, None);
            let step = changes(plan.inputs(), data, Some(dirty));
            let mut live = plan.seed(batch.into_iter().map(Ok)).unwrap();
            live.set_limits(1 << 30, 1 << 30, deadline);
            live.try_step(step.into_iter().map(Ok), BatchMode::Tree)
                .map(drop)
        };
        let passed = Some(Instant::now());
        assert_eq!(run(&next, &dirty, None), Ok(()), "{sql}");
        assert_eq!(run(&next, &dirty, passed), Err(Failure::Time), "{sql}");
        assert_eq!(run(&small, &one, passed), Ok(()), "{sql}");
    }
}
