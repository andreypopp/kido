//! The second profile: the seeds from `HEAVY` on. `seed % 6` is the kind.

use std::{cell::Cell, collections::BTreeSet};

use super::data::{Commit, IDS, MANY_IDS, Model, Rng, value};
use super::query::{
    Column, Expected, FIELDS, ID, Item, Join, Operand, Order, Predicate, Query, TABLES, Term,
    Window, generate::generate,
};
use crate::storage::sql::{Scalar, Statement};

pub(super) const HEAVY: u64 = 1 << 32;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum Kind {
    Bulk,
    BulkLarge,
    Window,
    UniqueKeys,
    InList,
    ManyInputs,
    Thrown,
    Limits,
}

/// What one run of a case did.
#[derive(Debug, Clone, Copy, Default)]
pub(super) struct Seen {
    pub changed: bool,
    pub back: bool,
    pub zero_returns: u64,
    pub returns: u64,
    pub throws: u64,
    pub reseeds: u64,
    pub touches: u64,
    pub work_reseeds: u64,
    /// Of the third profile.
    pub work_errors: u64,
    pub timeouts: u64,
    pub no_memory: u64,
    pub value_errors: u64,
    /// The longest refresh of a view.
    pub slowest: std::time::Duration,
    /// Whether the view had a plan at the open, and whether a commit took it
    /// to SQLite after that.
    pub opened: bool,
    pub lost: bool,
    /// Cells equal in number and of another kind.
    pub kind_cells: u64,
    /// Cells of tied rows with another right value than the oracle's.
    pub tie_cells: u64,
    /// Whether a window order had tied rows at the open, and after a commit.
    pub tie_open: bool,
    pub tie_later: bool,
    /// Whether a row came into a limited source after one of its rows went.
    pub refill: bool,
    /// Whether a limited view with a tie at a cut opened on SQLite because the
    /// compared text could not be written.
    pub unwritten: bool,
    /// Whether SQLite numbered tied rows otherwise at the open.
    pub otherwise: bool,
    /// The expected plan, the plan of the view, whether at the open, and
    /// whether after a value error.
    pub unplanned: Option<(
        super::query::Expected,
        crate::storage::watch::WatchPlan,
        bool,
        bool,
    )>,
}

thread_local! {
    pub(super) static SEEN: Cell<Seen> = Cell::new(Seen::default());
}

pub(super) fn seen(change: impl FnOnce(&mut Seen)) {
    let mut now = SEEN.get();
    change(&mut now);
    SEEN.set(now);
}

pub(super) struct Heavy {
    pub kind: Kind,
    pub query: Query,
    pub setup: Vec<Statement>,
    pub commits: Vec<Commit>,
}

const I: usize = 3;
const R: usize = 5;
const K: usize = 9;

pub(super) fn big() -> f64 {
    2.0_f64.powi(960)
}

fn id(n: usize) -> String {
    format!("t_00000000{n:012}")
}

fn text(n: usize) -> Scalar {
    Scalar::Text(id(n))
}

fn number(n: usize) -> Scalar {
    Scalar::Integer(i64::try_from(n).unwrap())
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

fn col(input: usize, field: usize) -> Column {
    Column { input, field }
}

fn item(term: Term) -> Item {
    Item::Term { term, alias: true }
}

fn asc(input: usize, field: usize) -> Order {
    Order {
        term: Term::Column(col(input, field)),
        descending: false,
        nulls_first: None,
        by_alias: false,
    }
}

fn literal(value: Scalar) -> Operand {
    Operand {
        value,
        bound: false,
    }
}

fn plain(items: Vec<Item>, order: Vec<Order>) -> Query {
    Query {
        distinct: false,
        items,
        from: 0,
        joins: Vec::new(),
        filter: None,
        group: Vec::new(),
        having: None,
        order,
        window: None,
        numbered: false,
        form: None,
    }
}

fn columns(input: usize, fields: &[usize]) -> Vec<Item> {
    fields
        .iter()
        .map(|&f| item(Term::Column(col(input, f))))
        .collect()
}

/// A row with the given id and `i`, `r` and `k`.
fn row(table: usize, n: usize, i: Scalar, r: Scalar, k: usize, verb: &str) -> Statement {
    let names = FIELDS.map(|f| f.name).join(", ");
    statement(
        format!(
            r#"{verb} INTO "s{table}.t" ({names}) VALUES (?, 'a', NULL, ?, NULL, ?, NULL, TRUE, NULL, ?, NULL)"#
        ),
        vec![text(n), i, r, text(k)],
    )
}

fn eighth(rng: &mut Rng, limit: usize) -> Scalar {
    Scalar::Real(f64::from(u32::try_from(rng.below(limit)).unwrap()) / 8.0)
}

fn delete(table: usize, n: usize) -> Statement {
    statement(
        format!(r#"DELETE FROM "s{table}.t" WHERE id = ?"#),
        vec![text(n)],
    )
}

fn set(table: usize, field: usize, value: Scalar, n: usize) -> Statement {
    statement(
        format!(
            r#"UPDATE "s{table}.t" SET {} = ? WHERE id = ?"#,
            FIELDS[field].name
        ),
        vec![value, text(n)],
    )
}

fn nth(rng: &mut Rng, set: &BTreeSet<usize>) -> Option<usize> {
    (!set.is_empty()).then(|| *set.iter().nth(rng.below(set.len())).unwrap())
}

/// Commits that change more than a third of a small table.
fn bulk(rng: &mut Rng) -> Heavy {
    rng.1 = MANY_IDS;
    let query = loop {
        let query = generate(rng);
        if query.expected() == Expected::Incremental {
            break query;
        }
    };
    let mut model = Model::default();
    let setup = model.seed(rng);
    let used = query.reads();
    let commits = (0..8 + rng.below(8))
        .map(|_| {
            let table = used[rng.below(used.len())];
            let name = format!(r#""s{table}.t""#);
            let field = [1, I, 4, R, 6, K, 10][rng.below(7)];
            let column = FIELDS[field].name;
            let statements = match rng.below(5) {
                0 => vec![statement(
                    format!("UPDATE {name} SET {column} = ?"),
                    vec![value(rng, FIELDS[field].ty)],
                )],
                1 => vec![statement(
                    format!("DELETE FROM {name} WHERE id >= ? AND id < ?"),
                    vec![text(rng.below(15)), text(20 + rng.below(20))],
                )],
                2 => (0..32)
                    .map(|n| {
                        let k = rng.below(MANY_IDS);
                        let (i, r) = (number(rng.below(3)), eighth(rng, 12));
                        row(table, (n * 7 + 3) % MANY_IDS, i, r, k, "INSERT OR REPLACE")
                    })
                    .collect(),
                3 => vec![statement(
                    format!("UPDATE {name} SET {column} = ? WHERE i <> ?"),
                    vec![value(rng, FIELDS[field].ty), number(rng.below(3))],
                )],
                _ => vec![
                    statement(format!("DELETE FROM {name}"), Vec::new()),
                    row(
                        table,
                        rng.below(MANY_IDS),
                        number(1),
                        eighth(rng, 8),
                        1,
                        "INSERT",
                    ),
                ],
            };
            commit(statements)
        })
        .collect();
    Heavy {
        kind: Kind::Bulk,
        query,
        setup,
        commits,
    }
}

fn range(start: usize, end: usize) -> Statement {
    let names = FIELDS.map(|f| f.name).join(", ");
    let key = "printf('t_00000000%012d', ";
    statement(
        format!(
            r#"INSERT INTO "s0.t" ({names}) WITH RECURSIVE n(x) AS (VALUES ({start}) UNION ALL SELECT x + 1 FROM n WHERE x + 1 < {end}) SELECT {key}x), 'a', NULL, x % 20, NULL, (x % 9) * 0.125, NULL, x % 2, NULL, {key}x % 9), NULL FROM n"#
        ),
        Vec::new(),
    )
}

/// A table of about 10,000 rows and commits of more than 4,096 keys.
fn bulk_large(rng: &mut Rng) -> Heavy {
    let shape = rng.below(4);
    // The oracle reads the whole result, which can have 10,000 rows. The window
    // shape lists each row; the other shapes can hold more.
    let most = if shape < 2 { 10_000 } else { 20_000 };
    let start = if shape < 2 {
        7_000 + rng.below(3_001)
    } else {
        9_000 + rng.below(8_000)
    };
    let mut rows: BTreeSet<usize> = (0..start).collect();
    let mut setup = vec![range(0, rows.len())];
    setup.extend((0..9).map(|n| row(1, n, number(n % 3), Scalar::Real(1.0), 0, "INSERT")));
    let mut single = true;
    let query = match shape {
        0 | 1 => {
            let mut query = plain(columns(0, &[ID, I, R]), Vec::new());
            query.order = vec![asc(0, I), asc(0, ID)];
            if rng.chance(50) {
                query.order = vec![asc(0, ID)];
            }
            query.window = Some(Window {
                limit: literal(number(1 + rng.below(40))),
                offset: Some(literal(number(rng.below(9_000)))),
                comma: false,
            });
            query
        }
        2 => {
            let mut items = columns(0, &[I]);
            items.extend(
                [
                    Term::Count(None),
                    Term::Sum(col(0, R)),
                    Term::Min(col(0, ID)),
                    Term::Max(col(0, ID)),
                ]
                .map(item),
            );
            let mut query = plain(items, vec![asc(0, I)]);
            query.group = vec![col(0, I)];
            query
        }
        _ => {
            single = false;
            let mut items = columns(1, &[ID]);
            items.extend([Term::Count(None), Term::Sum(col(0, I))].map(item));
            let mut query = plain(items, vec![asc(1, ID)]);
            query.joins = vec![Join {
                left: false,
                table: 1,
                prior: col(0, K),
                new: col(1, ID),
                swapped: false,
            }];
            query.group = vec![col(1, ID)];
            query
        }
    };
    let mut next = rows.len();
    let commits = (0..5 + rng.below(4))
        .map(|_| {
            let held = rows.len();
            let want = match rng.below(6) {
                0 => 1 + rng.below(50),
                1 => 3_500 + rng.below(596),
                2 => 4_097 + rng.below(200),
                3 => (held / 3 + rng.below(3)).saturating_sub(1),
                _ => 4_097 + rng.below(6_000),
            }
            .min(held);
            let skip = rng.below(held - want + 1);
            let chosen: Vec<usize> = rows.iter().skip(skip).take(want).copied().collect();
            let mut operation = if held < 6_000 { 2 } else { rng.below(4) };
            let count = 4_097 + rng.below(1_500);
            if operation == 2 && held + count > most {
                operation = 1;
            }
            let (statements, keys) = match operation {
                0 => {
                    for n in &chosen {
                        rows.remove(n);
                    }
                    let sql = r#"DELETE FROM "s0.t" WHERE id >= ? AND id <= ?"#;
                    let params = vec![text(chosen[0]), text(chosen[want - 1])];
                    (vec![statement(sql.to_owned(), params)], want)
                }
                2 => {
                    rows.extend(next..next + count);
                    let insert = range(next, next + count);
                    next += count;
                    (vec![insert], count)
                }
                _ => {
                    let sql = r#"UPDATE "s0.t" SET i = (i + 1) % 20 WHERE id >= ? AND id <= ?"#;
                    let params = vec![text(chosen[0]), text(chosen[want - 1])];
                    (vec![statement(sql.to_owned(), params)], want)
                }
            };
            let mut commit = commit(statements);
            // With a join, the plan holds other rows too; the driver permits it.
            commit.reseed = single.then_some(keys > 4_096 && keys > held / 3);
            commit
        })
        .collect();
    Heavy {
        kind: Kind::BulkLarge,
        query,
        setup,
        commits,
    }
}

/// `LIMIT` and `OFFSET` over a large hidden part.
fn window(rng: &mut Rng) -> Heavy {
    let size = 50 + rng.below(400);
    let values = 1 + rng.below(60);
    let mut rows = BTreeSet::new();
    let mut setup = Vec::new();
    for n in 0..size {
        let (i, r) = (number(rng.below(values)), eighth(rng, 40));
        setup.push(row(0, n, i, r, 0, "INSERT"));
        rows.insert(n);
    }
    let mut query = plain(columns(0, &[ID, I, R]), Vec::new());
    let by = [I, R, ID][rng.below(3)];
    let mut first = asc(0, by);
    first.descending = rng.chance(50);
    query.order = vec![first];
    if by != ID {
        query.order.push(asc(0, ID));
    }
    let offset = match rng.below(5) {
        0 => size + rng.below(20),
        1 => size.saturating_sub(rng.below(8)),
        2 => rng.below(3),
        _ => rng.below(size),
    };
    query.window = Some(Window {
        limit: Operand {
            value: number(if rng.chance(5) { 0 } else { 1 + rng.below(12) }),
            bound: rng.chance(30),
        },
        offset: Some(Operand {
            value: number(offset),
            bound: rng.chance(30),
        }),
        comma: rng.chance(30),
    });
    let mut next = size;
    let commits = (0..12 + rng.below(20))
        .map(|_| {
            let mut statements = Vec::new();
            for _ in 0..1 + rng.below(4) {
                let (i, r) = (number(rng.below(values)), eighth(rng, 40));
                match (rng.below(8), nth(rng, &rows)) {
                    (0 | 1, _) | (_, None) => {
                        statements.push(row(0, next, i, r, 0, "INSERT"));
                        rows.insert(next);
                        next += 1;
                    }
                    (2 | 3, Some(n)) => {
                        statements.push(delete(0, n));
                        rows.remove(&n);
                    }
                    (4 | 5, Some(n)) => statements.push(set(0, I, i, n)),
                    (6, Some(n)) => statements.push(set(0, R, r, n)),
                    (_, Some(n)) => {
                        // Many rows go, so that the window can pass the end.
                        let sql = r#"DELETE FROM "s0.t" WHERE id > ?"#;
                        statements.push(statement(sql.to_owned(), vec![text(n)]));
                        rows.retain(|&row| row <= n);
                    }
                }
            }
            commit(statements)
        })
        .collect();
    Heavy {
        kind: Kind::Window,
        query,
        setup,
        commits,
    }
}

fn rekey(
    statements: &mut Vec<Statement>,
    rows: &mut BTreeSet<usize>,
    table: usize,
    a: usize,
    b: usize,
) {
    statements.push(set(table, ID, text(b), a));
    rows.remove(&a);
    rows.insert(b);
}

/// A join with one row for each key on both sides, and keys that move.
fn unique_keys(rng: &mut Rng) -> Heavy {
    const SPACE: usize = 30;
    let mut tables = [BTreeSet::new(), BTreeSet::new()];
    let mut setup = Vec::new();
    for (table, rows) in tables.iter_mut().enumerate() {
        for n in 0..SPACE {
            if rng.chance(55) {
                setup.push(row(
                    table,
                    n,
                    number(rng.below(4)),
                    eighth(rng, 8),
                    n,
                    "INSERT",
                ));
                rows.insert(n);
            }
        }
    }
    let mut query = plain(
        vec![
            item(Term::Column(col(0, ID))),
            item(Term::Column(col(0, I))),
            item(Term::Column(col(1, I))),
            item(Term::Column(col(1, ID))),
        ],
        vec![asc(0, ID)],
    );
    query.joins = vec![Join {
        left: rng.chance(50),
        table: 1,
        prior: col(0, if rng.chance(70) { ID } else { K }),
        new: col(1, ID),
        swapped: rng.chance(30),
    }];
    if rng.chance(50) {
        query.order.push(asc(1, ID));
    }
    let mut moved: Vec<(usize, usize, usize)> = Vec::new();
    let commits = (0..12 + rng.below(20))
        .map(|_| {
            let mut statements = Vec::new();
            for _ in 0..1 + rng.below(3) {
                let table = rng.below(2);
                let free = (0..SPACE).filter(|n| !tables[table].contains(n)).collect();
                let (old, new) = (nth(rng, &tables[table]), nth(rng, &free));
                match (rng.below(8), old, new) {
                    (0 | 1, Some(a), Some(b)) => {
                        rekey(&mut statements, &mut tables[table], table, a, b);
                        moved.push((table, a, b));
                    }
                    // Back to the old key, if both are still so.
                    (2 | 3, ..) => {
                        if let Some((table, a, b)) = moved.pop()
                            && tables[table].contains(&b)
                            && !tables[table].contains(&a)
                        {
                            rekey(&mut statements, &mut tables[table], table, b, a);
                        }
                    }
                    (4, Some(a), Some(b)) => {
                        rekey(&mut statements, &mut tables[table], table, a, b);
                        rekey(&mut statements, &mut tables[table], table, b, a);
                    }
                    (5, Some(a), _) => {
                        statements.push(delete(table, a));
                        tables[table].remove(&a);
                    }
                    (6, _, Some(b)) => {
                        let i = number(rng.below(4));
                        statements.push(row(table, b, i, eighth(rng, 8), b, "INSERT"));
                        tables[table].insert(b);
                    }
                    (_, Some(a), _) => statements.push(set(table, I, number(rng.below(4)), a)),
                    _ => {}
                }
            }
            if statements.is_empty() {
                statements.push(set(0, I, number(1), 0));
            }
            commit(statements)
        })
        .collect();
    Heavy {
        kind: Kind::UniqueKeys,
        query,
        setup,
        commits,
    }
}

/// `IN` and `NOT IN` with long lists.
fn in_list(rng: &mut Rng) -> Heavy {
    const SPACE: usize = 60;
    let length = if rng.chance(10) {
        1_000 + rng.below(3_000)
    } else {
        100 + rng.below(500)
    };
    let span = length + rng.below(length);
    let draw = |rng: &mut Rng, field: usize| match field {
        I => number(rng.below(span)),
        _ => eighth(rng, span * 2),
    };
    let field = [I, R][rng.below(2)];
    let mut list: Vec<Operand> = (0..length)
        .map(|_| {
            let n = rng.below(span);
            let value = match rng.below(6) {
                0 => Scalar::Real(f64::from(u32::try_from(n).unwrap())),
                1 => eighth(rng, span * 8),
                _ => number(n),
            };
            Operand {
                value,
                bound: rng.chance(3),
            }
        })
        .collect();
    if rng.chance(40) {
        let at = rng.below(list.len());
        list[at] = literal(Scalar::Null);
    }
    let mut rows = BTreeSet::new();
    let mut setup = Vec::new();
    for n in 0..SPACE {
        if rng.chance(70) {
            let (i, r) = (draw(rng, I), draw(rng, R));
            setup.push(row(0, n, i, r, rng.below(9), "INSERT"));
            rows.insert(n);
        }
    }
    let term = Term::Column(col(0, field));
    let mut query = plain(columns(0, &[ID, I, R]), vec![asc(0, ID)]);
    query.filter = Some(if rng.chance(30) {
        Predicate::NotIn(term, list.clone())
    } else {
        Predicate::In(term, list.clone())
    });
    // Values that are in the list and values beside them.
    let pick = |rng: &mut Rng| {
        let at = rng.below(list.len());
        match (&list[at].value, field) {
            _ if rng.chance(40) => draw(rng, field),
            (Scalar::Integer(n), R) => Scalar::Real(f64::from(i32::try_from(*n).unwrap())),
            (Scalar::Integer(n), _) => Scalar::Integer(*n),
            (Scalar::Real(r), I) => Scalar::Integer(*r as i64),
            (Scalar::Real(r), _) => Scalar::Real(*r),
            _ => draw(rng, field),
        }
    };
    let commits = (0..10 + rng.below(12))
        .map(|_| {
            let mut statements = Vec::new();
            for _ in 0..1 + rng.below(4) {
                let free = (0..SPACE).filter(|n| !rows.contains(n)).collect();
                match (rng.below(5), nth(rng, &rows), nth(rng, &free)) {
                    (0, _, Some(n)) => {
                        let (i, r) = (draw(rng, I), draw(rng, R));
                        statements.push(row(0, n, i, r, 1, "INSERT"));
                        rows.insert(n);
                    }
                    (1, Some(n), _) => {
                        statements.push(delete(0, n));
                        rows.remove(&n);
                    }
                    (_, Some(n), _) => statements.push(set(0, field, pick(rng), n)),
                    _ => {}
                }
            }
            if statements.is_empty() {
                statements.push(set(0, field, pick(rng), 0));
            }
            commit(statements)
        })
        .collect();
    Heavy {
        kind: Kind::InList,
        query,
        setup,
        commits,
    }
}

/// Five to eight inputs, with self-joins.
fn many_inputs(rng: &mut Rng) -> Heavy {
    rng.1 = IDS;
    let count = 5 + rng.below(4);
    let mut joins: Vec<Join> = Vec::new();
    let mut left = false;
    for at in 1..count {
        let earlier = if rng.chance(60) {
            at - 1
        } else {
            rng.below(at)
        };
        let (prior, new) = if rng.chance(92) {
            (col(earlier, K), col(at, ID))
        } else {
            (col(earlier, ID), col(at, K))
        };
        let outer = !left && rng.chance(20);
        left |= outer;
        joins.push(Join {
            left: outer,
            table: rng.below(TABLES),
            prior,
            new,
            swapped: rng.chance(30),
        });
    }
    let mut items = Vec::new();
    for input in 0..count {
        items.push(item(Term::Column(col(
            input,
            if input % 2 == 0 { ID } else { I },
        ))));
    }
    let mut query = plain(items, (0..count).map(|input| asc(input, ID)).collect());
    query.from = rng.below(TABLES);
    query.joins = joins;
    if rng.chance(25) {
        query.items = vec![
            item(Term::Column(col(0, I))),
            item(Term::Count(None)),
            item(Term::Sum(col(count - 1, I))),
        ];
        query.group = vec![col(0, I)];
        query.order = vec![asc(0, I)];
    }
    let mut setup = Vec::new();
    for table in 0..TABLES {
        for n in 0..IDS {
            let (i, k) = (number(rng.below(3)), rng.below(IDS));
            setup.push(row(table, n, i, eighth(rng, 8), k, "INSERT"));
        }
    }
    let used = query.reads();
    let commits = (0..10 + rng.below(16))
        .map(|_| {
            let statements = (0..1 + rng.below(3))
                .map(|_| {
                    let table = used[rng.below(used.len())];
                    let n = rng.below(IDS);
                    let (i, k) = (number(rng.below(3)), rng.below(IDS));
                    match rng.below(6) {
                        0 => delete(table, n),
                        1 => row(table, n, i, eighth(rng, 8), k, "INSERT OR REPLACE"),
                        2 => set(table, I, i, n),
                        _ => set(table, K, text(k), n),
                    }
                })
                .collect();
            commit(statements)
        })
        .collect();
    Heavy {
        kind: Kind::ManyInputs,
        query,
        setup,
        commits,
    }
}

/// The row that `touch` changes. It never holds a large value.
const TOUCHED: usize = 0;

/// A commit that changes the result, so that a view on SQLite queries again.
pub(super) fn touch(at: u64) -> Commit {
    let r = if at.is_multiple_of(2) { 0.5 } else { 1.5 };
    commit(vec![set(0, R, Scalar::Real(r), TOUCHED)])
}

/// `REAL` values of 2^960 in a sum, which come and go.
fn thrown(rng: &mut Rng) -> Heavy {
    const SPACE: usize = 20;
    let mut setup = vec![row(0, TOUCHED, number(0), Scalar::Real(1.0), 0, "INSERT")];
    for n in 1..4 + rng.below(SPACE - 4) {
        setup.push(row(
            0,
            n,
            number(rng.below(3)),
            eighth(rng, 16),
            0,
            "INSERT",
        ));
    }
    let large = |rng: &mut Rng| {
        let value = big() * [1.0, 1.0, 2.0, -1.0][rng.below(4)];
        Scalar::Real(value)
    };
    if rng.chance(15) {
        setup.push(row(0, SPACE, number(1), large(rng), 0, "INSERT"));
    }
    let sum = match rng.below(3) {
        0 => Term::Sum(col(0, R)),
        1 => Term::Average(col(0, R)),
        _ => Term::Total(col(0, R)),
    };
    let grouped = rng.chance(60);
    let mut query = plain(vec![item(sum), item(Term::Count(None))], Vec::new());
    if grouped {
        query.items.insert(0, item(Term::Column(col(0, I))));
        query.group = vec![col(0, I)];
        query.order = vec![asc(0, I)];
    }
    let normal = |rng: &mut Rng| {
        let n = 1 + rng.below(SPACE - 1);
        match rng.below(3) {
            0 => row(
                0,
                n,
                number(rng.below(3)),
                eighth(rng, 16),
                0,
                "INSERT OR REPLACE",
            ),
            1 => delete(0, n),
            _ => set(0, I, number(rng.below(3)), n),
        }
    };
    let remove = |rng: &mut Rng| {
        let params = vec![Scalar::Real(big())];
        let sql = if rng.chance(60) {
            r#"DELETE FROM "s0.t" WHERE abs(r) >= ?"#
        } else {
            r#"UPDATE "s0.t" SET r = 0.25 WHERE abs(r) >= ?"#
        };
        statement(sql.to_owned(), params)
    };
    let mut commits = Vec::new();
    for _ in 0..1 + rng.below(4) {
        for _ in 0..rng.below(3) {
            commits.push(commit(vec![normal(rng)]));
        }
        let n = 1 + rng.below(SPACE);
        let i = number(rng.below(3));
        commits.push(commit(vec![row(
            0,
            n,
            i,
            large(rng),
            0,
            "INSERT OR REPLACE",
        )]));
        for _ in 0..rng.below(3) {
            commits.push(commit(vec![normal(rng)]));
        }
        // A large value that comes and goes in one commit.
        if rng.chance(10) {
            commits.push(commit(vec![
                row(0, SPACE + 1, number(1), large(rng), 0, "INSERT"),
                delete(0, SPACE + 1),
            ]));
        }
        commits.push(commit(vec![remove(rng)]));
    }
    commits.push(commit(vec![normal(rng)]));
    Heavy {
        kind: Kind::Thrown,
        query,
        setup,
        commits,
    }
}

pub(super) fn case(seed: u64, rng: &mut Rng) -> Heavy {
    match seed % 6 {
        // One in 20 of these has the large table.
        0 if (seed / 6).is_multiple_of(20) => bulk_large(rng),
        0 => bulk(rng),
        1 => window(rng),
        2 => unique_keys(rng),
        3 => in_list(rng),
        4 => many_inputs(rng),
        _ => thrown(rng),
    }
}
