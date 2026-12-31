//! What is right beside the oracle's rows when a window order has ties.

use std::ops::Deref;

use ko_wire::protocol::tools::data::Cell;

use super::compare::Keyed;
use crate::storage::sql::{Scalar, Statement};
use crate::storage::tests::js;

type Row = Vec<Cell>;

/// Which values a column can have in a tied row.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) enum Rule {
    /// `row_number`: each number of the peer group once.
    Number,
    /// `lag` and `lead`, by the offset to the target.
    Shift(i64),
    /// `first_value`: a value of the first peer group.
    First,
    /// `last_value`: a value of its own peer group, the same for the group.
    Peer,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) struct Tie {
    pub column: usize,
    /// The columns before it that are the identity of a row.
    pub identity: usize,
    pub rule: Rule,
    /// Whether a view with a plan has this freedom too.
    pub planned: bool,
}

/// The oracle's result. It reads as its rows in the oracle's order.
#[derive(Debug, Clone, Default, PartialEq)]
pub(super) struct Full {
    pub rows: Vec<Keyed>,
    /// A window order has tied rows on this snapshot.
    pub has_ties: bool,
    /// The rows of the statement itself, only when its order can have ties
    /// that SQLite decides on its own: a view on SQLite has those.
    pub native: Option<Vec<Row>>,
    /// Each tie with, of each input row: its identity, partition, peer group,
    /// own value, position in the partition and the default of the call.
    pub ties: Vec<(Tie, Vec<Row>)>,
}

impl Deref for Full {
    type Target = [Keyed];

    fn deref(&self) -> &[Keyed] {
        &self.rows
    }
}

fn same(a: &Cell, b: &Cell) -> bool {
    js::row(std::slice::from_ref(a)) == js::row(std::slice::from_ref(b))
}

fn same_all(a: &[Cell], b: &[Cell]) -> bool {
    js::row(a) == js::row(b)
}

/// The position in an input row of a tie.
fn position(row: &[Cell], n: usize) -> i64 {
    match Scalar::try_from(row[n + 3].clone()) {
        Ok(Scalar::Integer(at)) => at,
        _ => 0,
    }
}

/// Whether each client row has a value that the rule allows.
fn allowed(tie: Tie, inputs: &[Row], client: &[Row]) -> bool {
    let n = tie.identity;
    let mut used: Vec<(&Cell, i64)> = Vec::new();
    let mut chosen: Vec<(&Cell, &Cell, &Cell)> = Vec::new();
    client.iter().all(|row| {
        let Some(input) = inputs.iter().find(|p| same_all(&p[..n], &row[..n])) else {
            return false;
        };
        let (partition, group, value) = (&input[n], &input[n + 1], &row[tie.column]);
        let of_partition: Vec<&Row> = inputs.iter().filter(|p| same(&p[n], partition)).collect();
        let of_group: Vec<i64> = of_partition
            .iter()
            .filter(|p| same(&p[n + 1], group))
            .map(|p| position(p, n))
            .collect();
        let (first, last) = (
            of_group.iter().copied().min().unwrap_or(0),
            of_group.iter().copied().max().unwrap_or(0),
        );
        // The value of any row of the group that holds the position `at`.
        let held_at = |at: i64| {
            let Some(holder) = of_partition.iter().find(|p| position(p, n) == at) else {
                return false;
            };
            of_partition
                .iter()
                .filter(|p| same(&p[n + 1], &holder[n + 1]))
                .any(|p| same(&p[n + 2], value))
        };
        match tie.rule {
            Rule::Number => {
                let number = (first..=last).find(|&at| {
                    let cell = Cell::try_from(&Scalar::Integer(at));
                    cell.is_ok_and(|cell| same(value, &cell))
                });
                number.is_some_and(|at| {
                    let new = !used.iter().any(|u| same(u.0, partition) && u.1 == at);
                    used.push((partition, at));
                    new
                })
            }
            Rule::Shift(0) => same(value, &input[n + 2]),
            Rule::Shift(offset) => (first + offset..=last + offset).any(|at| {
                if at < 1 || at > of_partition.len() as i64 {
                    same(value, &input[n + 4])
                } else {
                    held_at(at)
                }
            }),
            Rule::First => held_at(1),
            Rule::Peer => {
                let had = chosen
                    .iter()
                    .find(|c| same(c.0, partition) && same(c.1, group));
                let one = had.is_none_or(|c| same(c.2, value));
                chosen.push((partition, group, value));
                one && held_at(first)
            }
        }
    })
}

impl Full {
    /// Whether SQLite numbers or takes a cell in another way than the
    /// identity does.
    pub(super) fn otherwise(&self, offset: usize) -> bool {
        self.native
            .iter()
            .flatten()
            .zip(self.rows.iter().skip(offset))
            .any(|(native, oracle)| !same_all(native, &oracle.1))
    }

    pub(super) fn is_native(&self, client: &[Row]) -> bool {
        self.native.as_ref().is_some_and(|native| {
            client.len() == native.len() && client.iter().zip(native).all(|(a, b)| same_all(a, b))
        })
    }

    /// Puts the oracle's value where the client has another right one, and
    /// gives the number of such cells. A wrong value stays, and so fails the
    /// comparison.
    pub(super) fn settle(&self, client: &mut [Row], sqlite: bool) -> u64 {
        let mut settled = 0;
        for (tie, inputs) in &self.ties {
            if !(tie.planned || sqlite) || !allowed(*tie, inputs, client) {
                continue;
            }
            let n = tie.identity;
            for row in client.iter_mut() {
                let oracle = self.rows.iter().find(|o| same_all(&o.1[..n], &row[..n]));
                if let Some(oracle) = oracle
                    && !same(&row[tie.column], &oracle.1[tie.column])
                {
                    row[tie.column] = oracle.1[tie.column].clone();
                    settled += 1;
                }
            }
        }
        settled
    }
}

/// The query of a tie and its empty rows.
pub(super) type Asked = (Tie, Statement);
