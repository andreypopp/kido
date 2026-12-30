//! Whether the rows of a client are a result of the query, with any order among
//! rows that ORDER BY does not tell apart.

use std::num::NonZeroU64;

use ko_wire::protocol::tools::data::{Cell, Item, Outcome, Version, Watch};
use rusqlite::Transaction;

use super::query::{self, FIELDS, Query, Term, Ty};
use super::{End, Failure, Kind, failure, invalid};
use crate::storage::{
    sql::{self, Scalar},
    watch::Next,
};

pub(super) type Row = Vec<Cell>;

/// The values of the ORDER BY terms of a row, and the row. Without ORDER BY the
/// key is empty.
pub(super) type Keyed = (Row, Row);

#[derive(Debug, Clone, Copy)]
pub(super) struct Bounds {
    pub offset: usize,
    pub limit: Option<usize>,
}

impl Bounds {
    pub(super) fn of<'a, T>(&self, rows: &'a [T]) -> &'a [T] {
        let start = self.offset.min(rows.len());
        let end = self.limit.map_or(rows.len(), |limit| {
            start.saturating_add(limit).min(rows.len())
        });
        &rows[start..end]
    }
}

/// `Ok` if `client` is the window of `full` in one of the orders that the keys
/// permit: in each run of equal keys, the rows of the client are distinct rows
/// of the run.
pub(super) fn check(client: &[Row], full: &[Keyed], bounds: Bounds) -> Result<(), String> {
    let window = bounds.of(full);
    if client.len() != window.len() {
        return Err(format!(
            "{} rows where SQLite has {}",
            client.len(),
            window.len()
        ));
    }
    let start = bounds.offset.min(full.len());
    let mut group = 0;
    while group < full.len() {
        let end = group
            + full[group..]
                .iter()
                .take_while(|(key, _)| *key == full[group].0)
                .count();
        let (from, to) = (group.max(start), end.min(start + window.len()));
        if from < to {
            let mut left: Vec<&Row> = full[group..end].iter().map(|(_, row)| row).collect();
            for (at, row) in client
                .iter()
                .enumerate()
                .take(to - start)
                .skip(from - start)
            {
                let Some(found) = left.iter().position(|&other| other == row) else {
                    return Err(format!("row {at} is {row:?}; SQLite permits {left:?}"));
                };
                left.swap_remove(found);
            }
        }
        group = end;
    }
    Ok(())
}

fn cells(row: &[Scalar]) -> Option<Row> {
    row.iter().map(|value| Cell::try_from(value).ok()).collect()
}

/// SQLite 3.53.2 can give an INTEGER from a `STRICT` REAL column, and 3.55.0 does
/// not:
///
/// `create table t(r real not null, ro real) strict; insert into t values (1.0, null);`
/// `select r from t group by r having (r < 1.0 or avg(ro) <> 1.0 or r in (0.5, 1.0))`
/// `order by r desc, r desc;`
///
/// The rows are those of `statement`, whose first columns are the outputs and
/// whose last ones are the values of `sorted`.
fn integer_from_real(rows: &[Vec<Scalar>], outputs: &[Term], sorted: &[Term]) -> bool {
    let real = |term: &Term| matches!(term, Term::Column(c) if FIELDS[c.field].ty == Ty::Real);
    let integer = |value: Option<&Scalar>| matches!(value, Some(Scalar::Integer(_)));
    rows.iter().any(|row| {
        let keys = row.len().saturating_sub(sorted.len());
        outputs
            .iter()
            .enumerate()
            .any(|(at, term)| real(term) && integer(row.get(at)))
            || sorted
                .iter()
                .enumerate()
                .any(|(at, term)| real(term) && integer(row.get(keys + at)))
    })
}

/// The whole result of SQLite on this snapshot, with the sort values, or why the
/// case ends here.
pub(super) fn oracle(
    tx: &Transaction<'_>,
    query: &Query,
) -> Result<Result<Vec<Keyed>, End>, Failure> {
    let run = |statement| match sql::execute(tx, &statement, sql::Mode::Watch) {
        Ok(result) => Ok(Ok(result.rows)),
        // A sum of integers can overflow in SQLite.
        Err(error) if error.to_string().contains("overflow") => Ok(Err(End::Unrepresentable)),
        Err(error) => Err(invalid(format!("oracle: {error}"))),
    };
    let (full, window) = match (run(query.full())?, run(query.statement())?) {
        (Ok(full), Ok(window)) => (full, window),
        (Err(end), _) | (_, Err(end)) => return Ok(Err(end)),
    };
    let outputs = query.outputs();
    let sorted: Vec<Term> = query.order.iter().map(|order| order.term).collect();
    if integer_from_real(&full, &outputs, &sorted) || integer_from_real(&window, &outputs, &[]) {
        return Ok(Err(End::SqliteKind));
    }
    Ok(full
        .iter()
        .map(|row| {
            let mut row = cells(row)?;
            let key = row.split_off(row.len() - query.order.len());
            Some((key, row))
        })
        .collect::<Option<_>>()
        .ok_or(End::Unrepresentable))
}

pub(super) fn bounds(query: &Query) -> Bounds {
    let number = |operand: &query::Operand| match operand.value {
        Scalar::Integer(value) => usize::try_from(value).unwrap(),
        _ => unreachable!(),
    };
    Bounds {
        offset: query
            .window
            .as_ref()
            .and_then(|w| w.offset.as_ref())
            .map_or(0, number),
        limit: query.window.as_ref().map(|w| number(&w.limit)),
    }
}

/// What a client holds: the rows that it built from the outcomes.
#[derive(Debug)]
pub(super) struct Client {
    pub watch: Watch,
    pub version: Version,
    pub items: Vec<Item>,
}

impl Client {
    pub(super) fn new(outcome: Outcome) -> Self {
        let Outcome::Reset {
            watch,
            version,
            items,
            ..
        } = outcome
        else {
            unreachable!("a new watch gives a reset")
        };
        Self {
            watch,
            version,
            items,
        }
    }

    pub(super) fn apply(&mut self, next: Next) -> Result<(), Failure> {
        let broken = |what: &str| failure(Kind::Rows, format!("broken patch: {what}"));
        match next {
            Next::Current(version) if version == self.version => {}
            Next::Ready(Outcome::Reset { version, items, .. }) => {
                self.version = version;
                self.items = items;
            }
            Next::Ready(Outcome::Patch {
                from,
                to,
                remove,
                put,
                ..
            }) if from == self.version => {
                for key in remove {
                    let at = self.items.iter().position(|item| item.key == key);
                    self.items
                        .remove(at.ok_or_else(|| broken("removes no row"))?);
                }
                for put in put {
                    if self.items.iter().any(|item| item.key == put.key) {
                        return Err(broken("puts a key twice"));
                    }
                    let at = match put.after {
                        Some(after) => {
                            let at = self.items.iter().position(|item| item.key == after);
                            at.ok_or_else(|| broken("puts after no row"))? + 1
                        }
                        None => 0,
                    };
                    self.items.insert(
                        at,
                        Item {
                            key: put.key,
                            row: put.row,
                        },
                    );
                }
                self.version = to;
            }
            other => return Err(broken(&format!("{other:?} at {:?}", self.version))),
        }
        Ok(())
    }

    pub(super) fn rows(&self) -> Vec<Row> {
        self.items.iter().map(|item| item.row.0.clone()).collect()
    }
}

pub(super) fn rows_match(client: &Client, full: &[Keyed], query: &Query) -> Result<(), Failure> {
    let rows = client.rows();
    check(&rows, full, bounds(query)).map_err(|difference| {
        failure(
            Kind::Rows,
            format!(
                "{difference}\nclient: {rows:?}\nSQLite (sort values, row): {:?}",
                bounds(query).of(full)
            ),
        )
    })
}

/// The rows of the window with their sort values and, for the last one, the key
/// that the client has for each.
pub(super) type Held = Vec<(Keyed, Option<NonZeroU64>)>;

pub(super) fn remember(client: &Client, full: &[Keyed], query: &Query) -> Held {
    bounds(query)
        .of(full)
        .iter()
        .zip(&client.items)
        .map(|(row, item)| (row.clone(), Some(item.key.into())))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(values: &[Scalar]) -> Row {
        values.iter().map(|v| Cell::try_from(v).unwrap()).collect()
    }

    fn int(n: i64) -> Row {
        row(&[Scalar::Integer(n)])
    }

    /// Keys 1, 2, 2, 2, 3 with the rows 10, 20, 21, 22, 30.
    fn full() -> Vec<Keyed> {
        [(1, 10), (2, 20), (2, 21), (2, 22), (3, 30)]
            .map(|(key, value)| (int(key), int(value)))
            .to_vec()
    }

    fn all(client: &[i64], offset: usize, limit: Option<usize>) -> bool {
        let client: Vec<Row> = client.iter().map(|&n| int(n)).collect();
        check(&client, &full(), Bounds { offset, limit }).is_ok()
    }

    #[test]
    fn a_permutation_in_a_tie_passes() {
        assert!(all(&[10, 22, 20, 21, 30], 0, None));
    }

    #[test]
    fn a_lost_or_doubled_row_fails() {
        assert!(!all(&[10, 20, 21, 30], 0, None));
        assert!(!all(&[10, 20, 20, 22, 30], 0, None));
        assert!(!all(&[10, 20, 21, 22, 22, 30], 0, None));
    }

    #[test]
    fn rows_of_different_keys_cannot_change_places() {
        assert!(!all(&[20, 10, 21, 22, 30], 0, None));
    }

    #[test]
    fn a_cut_group_takes_any_of_its_rows_once() {
        assert!(all(&[22, 21], 2, Some(2)));
        assert!(all(&[10, 22], 0, Some(2)));
        assert!(!all(&[10, 30], 0, Some(2)));
        assert!(!all(&[22, 22], 2, Some(2)));
    }

    /// When this fails, the bundled SQLite is right and `End::SqliteKind` can go.
    #[test]
    fn the_bundled_sqlite_gives_an_integer_from_a_real_column() {
        let db = rusqlite::Connection::open_in_memory().unwrap();
        db.execute_batch(
            "create table t(r real not null, ro real) strict; insert into t values (1.0, null)",
        )
        .unwrap();
        let value: rusqlite::types::Value = db
            .query_one(
                "select r from t group by r having (r < 1.0 or avg(ro) <> 1.0 \
                 or r in (0.5, 1.0, -1.0)) order by r desc, r desc",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            value,
            rusqlite::types::Value::Integer(1),
            "{}",
            rusqlite::version()
        );
    }

    #[test]
    fn an_integer_is_not_a_real() {
        let client = [row(&[Scalar::Real(10.0)])];
        let full = [(int(1), int(10))];
        let bounds = Bounds {
            offset: 0,
            limit: None,
        };
        assert!(check(&client, &full, bounds).is_err());
    }
}
