//! The third profile: the seeds from `LIMITS` on, whose cases reach the work
//! limits. It does not say when a plan refuses.

use std::time::Duration;

use super::data::{Commit, Rng};
use super::heavy::{Heavy, Kind};
use super::query::{Column, ID, Item, Join, Order, Query, Term};
use crate::storage::sql::{Scalar, Statement};

pub(super) const LIMITS: u64 = 1 << 33;

const S: usize = 1;
const I: usize = 3;
const K: usize = 9;

const HUB: usize = 0;

/// The oracle reads a long text once for each match, within its time limit.
const READ: usize = 200_000_000;

fn id(n: usize) -> String {
    format!("t_00000000{n:012}")
}

fn text(n: usize) -> Scalar {
    Scalar::Text(id(n))
}

fn number(n: usize) -> Scalar {
    Scalar::Integer(i64::try_from(n).unwrap())
}

fn long(length: usize, variant: usize) -> Scalar {
    Scalar::Text(format!(
        "{variant:02}{}",
        "x".repeat(length.saturating_sub(2))
    ))
}

fn statement(sql: String, params: Vec<Scalar>) -> Statement {
    Statement { sql, params }
}

fn commit(statements: Vec<Statement>) -> Commit {
    Commit {
        statements,
        rollback: false,
        reseed: None,
    }
}

/// Rows `start..end`; `k` is an SQL expression of the row number `x`.
fn range(table: usize, start: usize, end: usize, k: &str) -> Statement {
    let key = "printf('t_00000000%012d', ";
    statement(
        format!(
            r#"INSERT INTO "s{table}.t" (id, s, so, i, io, r, ro, b, bo, k, ko) WITH RECURSIVE n(x) AS (VALUES ({start}) UNION ALL SELECT x + 1 FROM n WHERE x + 1 < {end}) SELECT {key}x), 'a', NULL, x % 5, NULL, 1.0, NULL, TRUE, NULL, {key}{k}), NULL FROM n"#
        ),
        Vec::new(),
    )
}

fn set(table: usize, field: &str, value: Scalar, n: usize) -> Statement {
    statement(
        format!(r#"UPDATE "s{table}.t" SET {field} = ? WHERE id = ?"#),
        vec![value, text(n)],
    )
}

fn col(input: usize, field: usize) -> Column {
    Column { input, field }
}

fn join(table: usize, prior: Column, new: Column) -> Join {
    Join {
        left: false,
        table,
        prior,
        new,
        swapped: false,
    }
}

/// A light commit changes one row of the first table.
fn light(rng: &mut Rng, rows: usize) -> Commit {
    let n = rng.below(rows);
    commit(vec![set(0, "i", number(rng.below(5)), n)])
}

/// The commit of the calm phase: each one changes the result.
pub(super) fn touch(at: u64) -> Commit {
    let i = number(if at.is_multiple_of(2) { 1 } else { 2 });
    commit(vec![set(0, "i", i, 1)])
}

fn grouped(rng: &mut Rng, joins: Vec<Join>, short: bool) -> Query {
    let last = joins.len();
    let measured = 1 + rng.below(last);
    let text = col(measured, S);
    let mut items = vec![Item::Term {
        term: Term::Column(col(0, I)),
        alias: true,
    }];
    let mut terms = vec![Term::Count(None), Term::Count(Some(text))];
    // SQLite compares equal long texts byte by byte.
    if short && rng.chance(50) {
        terms.push(if rng.chance(50) {
            Term::Min(text)
        } else {
            Term::Max(text)
        });
    }
    if rng.chance(50) {
        terms.push(Term::Sum(col(last, I)));
    }
    items.extend(
        terms
            .into_iter()
            .map(|term| Item::Term { term, alias: true }),
    );
    Query {
        distinct: false,
        items,
        from: 0,
        joins,
        filter: None,
        group: vec![col(0, I)],
        having: None,
        order: vec![Order {
            term: Term::Column(col(0, I)),
            descending: false,
            nulls_first: None,
            by_alias: false,
        }],
        window: None,
        numbered: false,
        form: None,
    }
}

/// Many rows of the first table with one key, and a chain of single rows with
/// long texts behind it.
fn hot(rng: &mut Rng, calm: bool) -> Heavy {
    let counts = [1_000, 1_000, 2_000, 4_000, 8_000, 20_000];
    let matches = counts[rng.below(if calm { 3 } else { 6 })];
    let lengths = [1_024, 4_096, 16_384, 40_000, 70_000, 102_400];
    let inputs = 3 + rng.below(3);
    // The chain goes t1 row 0, t2 row 0, t1 row 0 again, and so on.
    let mut joins = vec![join(1, col(0, K), col(1, ID))];
    for at in 2..inputs {
        let table = if at.is_multiple_of(2) { 2 } else { 1 };
        joins.push(join(table, col(at - 1, K), col(at, ID)));
    }
    let first = if rng.chance(70) {
        1_024
    } else {
        lengths[rng.below(lengths.len())].min(READ / matches)
    };
    let mut setup = vec![
        range(1, HUB, HUB + 1, "0"),
        range(2, HUB, HUB + 1, "0"),
        range(0, 0, matches, "0"),
        set(1, "s", long(first, 0), HUB),
        set(2, "s", long(1_024, 0), HUB),
    ];
    // A second key, so that rows can leave the hot one.
    setup.push(range(1, 1, 2, "0"));
    let query = grouped(rng, joins, matches * first < 20_000_000);
    let short = query.items.iter().any(|item| {
        matches!(
            item,
            Item::Term {
                term: Term::Min(_) | Term::Max(_),
                ..
            }
        )
    });
    let mut commits = Vec::new();
    let mut variant = 0;
    // A waiting case has few commits, because each failure doubles the wait.
    let count = if calm {
        1 + rng.below(3)
    } else {
        3 + rng.below(8)
    };
    for _ in 0..count {
        variant += 1;
        let mut length = lengths[rng.below(lengths.len())];
        length = length.min(if short { 20_000_000 } else { READ } / matches);
        let table = 1 + rng.below(2);
        commits.push(match rng.below(8) {
            0..=3 => commit(vec![set(table, "s", long(length, variant), HUB)]),
            4 => commit(vec![set(table, "s", long(1_024, variant), HUB)]),
            5 => commit(vec![statement(
                r#"UPDATE "s0.t" SET k = ? WHERE i = ?"#.to_owned(),
                vec![text(rng.below(2)), number(rng.below(5))],
            )]),
            6 => commit(vec![statement(
                r#"UPDATE "s0.t" SET i = (i + 1) % 5"#.to_owned(),
                Vec::new(),
            )]),
            _ => light(rng, matches),
        });
        // Rarely, so many steps that the first work reseed is forgotten.
        if !calm && matches <= 2_000 && rng.chance(2) {
            commits.extend((0..66).map(|_| light(rng, matches)));
        }
    }
    // The calm end: short texts.
    if calm {
        commits.push(commit(vec![
            set(1, "s", long(8, 1), HUB),
            set(2, "s", long(8, 1), HUB),
        ]));
    }
    Heavy {
        kind: Kind::Limits,
        query,
        setup,
        commits,
    }
}

/// Three to five inputs on a column that is not a key, with several matches for
/// each value.
fn several(rng: &mut Rng) -> Heavy {
    let inputs = 3 + rng.below(3);
    let each = match inputs {
        3 => 5 + rng.below(30),
        4 => 3 + rng.below(8),
        _ => 2 + rng.below(5),
    };
    let keys = 1 + rng.below(4);
    let rows = keys * each;
    let tuples = keys * each.pow(u32::try_from(inputs).unwrap());
    // With one long row, and with a fifth of the rows long.
    let one = READ / (tuples / rows).max(1);
    let many = (READ / tuples).max(16);
    let lengths = [1_024, 4_096, 16_384, 40_000, 102_400];
    let joins = (1..inputs)
        .map(|at| join(at % 3, col(at - 1, K), col(at, K)))
        .collect();
    let mut setup: Vec<Statement> = (0..3)
        .map(|table| range(table, 0, rows, &format!("x % {keys}")))
        .collect();
    let first = if rng.chance(70) {
        1_024
    } else {
        lengths[rng.below(lengths.len())].min(many)
    };
    for table in 0..3 {
        setup.push(set(table, "s", long(first, 0), 0));
    }
    let query = grouped(rng, joins, false);
    let mut commits = Vec::new();
    for variant in 1..4 + rng.below(8) {
        let table = rng.below(3);
        let length = lengths[rng.below(lengths.len())];
        commits.push(match rng.below(6) {
            0 | 1 => commit(vec![set(
                table,
                "s",
                long(length.min(one), variant),
                rng.below(rows),
            )]),
            2 => commit(vec![statement(
                format!(r#"UPDATE "s{table}.t" SET s = ? WHERE i = ?"#),
                vec![long(length.min(many), variant), number(rng.below(5))],
            )]),
            3 => commit(vec![set(
                table,
                "k",
                text(rng.below(keys)),
                rng.below(rows),
            )]),
            _ => light(rng, rows),
        });
    }
    Heavy {
        kind: Kind::Limits,
        query,
        setup,
        commits,
    }
}

/// A limit below that of production, so that cases also reach it.
#[derive(Debug, Clone, Copy)]
pub(super) enum Tight {
    Memory(usize),
    Time(Duration),
}

/// A case, whether to wait at its end for the return of a view, and its limit.
pub(super) fn case(seed: u64, rng: &mut Rng) -> (Heavy, bool, Option<Tight>) {
    let calm = seed.is_multiple_of(4);
    let case = if calm || rng.chance(66) {
        hot(rng, calm)
    } else {
        several(rng)
    };
    let tight = match rng.below(20) {
        _ if calm => None,
        0..=3 => Some(Tight::Memory(16_384 << rng.below(10))),
        4 | 5 => Some(Tight::Time(Duration::from_millis(1 << rng.below(7)))),
        _ => None,
    };
    (case, calm, tight)
}
