use std::collections::{BTreeMap, btree_map::Entry};
use std::fmt;

mod bag;
mod builder;
mod group;

#[cfg(test)]
pub(crate) use builder::with_sorted_batches;
pub(crate) use builder::{BatchBuilder, BatchMode};
mod join;
mod number;
mod ordered;
mod ordered_bag;
mod outer;
mod partial;
mod real_sum;
mod semi;
mod set;
mod sides;
mod top_k;

pub use group::{Group, Totals, average};
pub use join::Join;
pub use number::Number;
pub use ordered::Ordered;
pub use ordered_bag::OrderedBag;
pub use outer::{OuterJoin, OuterKind};
pub use partial::{Metric, MetricKind, Numeric, PartialJoin, Tally};
pub use real_sum::{RealSum, average_real};
pub use semi::{SemiJoin, SemiKind};
pub use set::{SetKind, SetOperation};
pub use sides::{JoinIndex, JoinSide, Snapshot, Staged, join_sides};
pub use top_k::TopK;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Error {
    Overflow,
    Underflow,
    InvalidValue,
    InvalidOrderKey,
    InvalidGroupKey,
    WorkLimit,
}

impl fmt::Display for Error {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.write_str(match self {
            Self::Overflow => "incremental result overflow",
            Self::Underflow => "incremental result underflow",
            Self::InvalidValue => "invalid incremental value",
            Self::InvalidOrderKey => "invalid incremental order key",
            Self::InvalidGroupKey => "invalid incremental group key",
            Self::WorkLimit => "incremental work limit exceeded",
        })
    }
}

impl std::error::Error for Error {}

#[derive(Debug, Clone)]
pub struct Batch<R: Ord>(BatchRows<R>);

#[derive(Debug, Clone)]
enum BatchRows<R> {
    Tree(BTreeMap<R, i64>),
    Sorted(Vec<(R, i64, usize)>),
}

impl<R: Ord> PartialEq for Batch<R> {
    fn eq(&self, other: &Self) -> bool {
        self.iter().eq(other.iter())
    }
}

impl<R: Ord> Eq for Batch<R> {}

impl<R: Ord> Default for Batch<R> {
    fn default() -> Self {
        Self::new()
    }
}

impl<R: Ord> Batch<R> {
    pub fn new() -> Self {
        Self(BatchRows::Tree(BTreeMap::new()))
    }

    pub fn consolidate(rows: impl IntoIterator<Item = (R, i64)>) -> Result<Self, Error> {
        let mut changes = BTreeMap::new();
        for (row, weight) in rows {
            accumulate(&mut changes, row, i128::from(weight))?;
        }
        narrow(changes, std::convert::identity)
    }

    pub fn add(&mut self, row: R, weight: i64) -> Result<(), Error> {
        if weight == 0 {
            return Ok(());
        }
        let tree = match &mut self.0 {
            BatchRows::Tree(tree) => tree,
            BatchRows::Sorted(rows) => {
                self.0 = BatchRows::Tree(
                    std::mem::take(rows)
                        .into_iter()
                        .map(|(row, weight, _)| (row, weight))
                        .collect(),
                );
                return self.add(row, weight);
            }
        };
        match tree.entry(row) {
            Entry::Occupied(mut entry) => {
                let next = entry.get().checked_add(weight).ok_or(Error::Overflow)?;
                if next == 0 {
                    entry.remove();
                } else {
                    entry.insert(next);
                }
            }
            Entry::Vacant(entry) => {
                entry.insert(weight);
            }
        }
        Ok(())
    }

    pub fn iter(&self) -> impl Iterator<Item = (&R, i64)> {
        let (tree, sorted) = match &self.0 {
            BatchRows::Tree(tree) => (Some(tree.iter()), &[][..]),
            BatchRows::Sorted(rows) => (None, rows.as_slice()),
        };
        tree.into_iter()
            .flatten()
            .map(|(row, &weight)| (row, weight))
            .chain(sorted.iter().map(|(row, weight, _)| (row, *weight)))
    }

    pub fn union_all(&self, other: &Self) -> Result<Self, Error>
    where
        R: Clone,
    {
        let rows = self.iter().chain(other.iter());
        Self::consolidate(rows.map(|(row, weight)| (row.clone(), weight)))
    }

    pub fn filter_map<T: Ord>(
        &self,
        mut project: impl FnMut(&R) -> Result<Option<T>, Error>,
    ) -> Result<Batch<T>, Error> {
        let mut changes = BTreeMap::new();
        for (row, weight) in self.iter() {
            if let Some(value) = project(row)? {
                accumulate(&mut changes, value, i128::from(weight))?;
            }
        }
        narrow(changes, std::convert::identity)
    }
}

fn accumulate<R: Ord>(changes: &mut BTreeMap<R, i128>, row: R, weight: i128) -> Result<(), Error> {
    if weight != 0 {
        let next = changes.entry(row).or_default();
        *next = next.checked_add(weight).ok_or(Error::Overflow)?;
    }
    Ok(())
}

fn narrow<R: Ord, T: Ord>(
    changes: BTreeMap<R, i128>,
    mut own: impl FnMut(R) -> T,
) -> Result<Batch<T>, Error> {
    changes
        .into_iter()
        .filter(|(_, weight)| *weight != 0)
        .map(|(row, weight)| {
            let weight = i64::try_from(weight).map_err(|_| Error::Overflow)?;
            Ok((own(row), weight))
        })
        .collect::<Result<_, _>>()
        .map(|rows| Batch(BatchRows::Tree(rows)))
}

fn next_count(old: i64, delta: i64) -> Result<i64, Error> {
    let next = old.checked_add(delta).ok_or(Error::Overflow)?;
    if next < 0 {
        return Err(Error::Underflow);
    }
    Ok(next)
}

fn set_count<R: Ord + Clone>(counts: &mut BTreeMap<R, i64>, row: &R, next: i64) {
    if next == 0 {
        counts.remove(row);
    } else if let Some(count) = counts.get_mut(row) {
        *count = next;
    } else {
        counts.insert(row.clone(), next);
    }
}

#[derive(Debug)]
pub struct Distinct<R: Ord>(BTreeMap<R, i64>);

impl<R: Ord> Default for Distinct<R> {
    fn default() -> Self {
        Self::new()
    }
}

impl<R: Ord> Distinct<R> {
    pub fn new() -> Self {
        Self(BTreeMap::new())
    }
}

impl<R: Ord + Clone> Distinct<R> {
    pub fn step(&mut self, delta: &Batch<R>) -> Result<Batch<R>, Error> {
        let mut updates = Vec::new();
        let mut output = Batch::new();
        for (row, change) in delta.iter() {
            let old = self.0.get(row).copied().unwrap_or_default();
            let next = next_count(old, change)?;
            if old == 0 {
                output.add(row.clone(), 1)?;
            } else if next == 0 {
                output.add(row.clone(), -1)?;
            }
            updates.push((row, next));
        }
        for (row, next) in updates {
            set_count(&mut self.0, row, next);
        }
        Ok(output)
    }
}

#[cfg(test)]
mod tests;
