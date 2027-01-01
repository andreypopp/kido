//! Window functions of one window, with the default frame.

use std::collections::{BTreeMap, BTreeSet, btree_map};
use std::mem;

use super::sort::{Sort, SortKey};
use super::{Computation, INDEX_KEY_BYTES, Real, Row, Sorted, Value, charge, step::Ledger};
use crate::ivm::{Batch, Error, RealSum, average_real};
use crate::ivm_plan::logical::WindowFunction as Function;

/// The fixed memory of a kept row: its entry, its keys and the headers.
const ROW_BYTES: usize = 192;
/// About how many rows a batch of a seed computes.
pub(super) const FLUSH_ROWS: usize = 4096;

/// A step must not go through most of a large table, because each write of the
/// app waits for it: it stops before the work if the partitions that it touches
/// have more rows than this, or more than the large number and also a third of
/// all rows. A seed stops at such a partition, as each change there ends a step.
const MOST_ROWS: usize = 100_000;
const LARGE_ROWS: usize = 10_000;

pub(super) fn heavy(rows: usize, all: usize) -> bool {
    rows > MOST_ROWS || rows > LARGE_ROWS && rows > all / 3
}

#[derive(Debug)]
pub(super) struct Spec {
    pub(super) partition: Vec<usize>,
    /// The terms of the window, then those that tell each two rows apart.
    pub(super) order: Vec<Sort<usize>>,
    /// How many of them are of the window.
    pub(super) peers: usize,
    /// The frame is the whole partition.
    pub(super) whole: bool,
    pub(super) functions: Vec<Function>,
    /// The cells that follow the values of the functions.
    pub(super) program: Option<Computation<usize>>,
    /// The order of the sink and its columns, over all of these.
    pub(super) sink: Vec<Sort<usize>>,
    pub(super) outputs: Vec<usize>,
}

#[derive(Debug)]
struct Kept {
    row: Row,
    /// The row of the sink that is out, `None` before the first pass.
    out: Option<Sorted>,
}

#[derive(Debug)]
pub(super) struct Window {
    spec: Spec,
    /// The rows of all partitions.
    rows: usize,
    partitions: BTreeMap<Row, BTreeMap<SortKey, Kept>>,
    /// Those with rows that a seed has not computed.
    pending: BTreeSet<Row>,
}

fn cell(row: &[Value], at: usize) -> Result<&Value, Error> {
    row.get(at).ok_or(Error::InvalidValue)
}

fn kept_bytes(key: &SortKey, row: &Row) -> Result<usize, Error> {
    charge(row.iter(), ROW_BYTES, 1)?
        .checked_add(key.retained_bytes()?)
        .ok_or(Error::Overflow)
}

fn out_bytes(out: &Sorted) -> Result<usize, Error> {
    charge(out.1.iter(), ROW_BYTES, 1)?
        .checked_add(out.0.retained_bytes()?)
        .ok_or(Error::Overflow)
}

fn integer(value: usize) -> Result<Value, Error> {
    i64::try_from(value)
        .map(Value::Integer)
        .map_err(|_| Error::Overflow)
}

/// A function of SQLite has no declared type, so it shows a boolean as a number.
fn plain(value: &Value) -> Value {
    match value {
        Value::Bool(value) => Value::Integer(i64::from(*value)),
        value => value.clone(),
    }
}

fn real(value: f64) -> Result<Value, Error> {
    // -0.0 is another row than 0.0.
    Real::new(value + 0.0)
        .map(Value::Real)
        .ok_or(Error::InvalidValue)
}

/// What an aggregate has of the rows of the frame.
#[derive(Debug, Default)]
struct Total {
    count: usize,
    integer: i64,
    real: Option<RealSum>,
    extreme: Option<Value>,
}

impl Total {
    fn add(&mut self, function: &Function, row: &[Value]) -> Result<(), Error> {
        let argument = match *function {
            Function::Count(None) => None,
            Function::Count(Some(at))
            | Function::Sum(at)
            | Function::Average(at)
            | Function::Total(at)
            | Function::Min(at)
            | Function::Max(at) => Some(cell(row, at)?),
            _ => return Ok(()),
        };
        if argument == Some(&Value::Null) {
            return Ok(());
        }
        self.count = self.count.checked_add(1).ok_or(Error::Overflow)?;
        let Some(value) = argument.map(plain) else {
            return Ok(());
        };
        match function {
            Function::Sum(_) | Function::Average(_) | Function::Total(_) => match &value {
                &Value::Integer(value) if self.real.is_none() => {
                    self.integer = self.integer.checked_add(value).ok_or(Error::Overflow)?;
                }
                &Value::Integer(value) => self.add_real(value as f64)?,
                Value::Real(value) => {
                    let before = mem::take(&mut self.integer);
                    if before != 0 {
                        self.add_real(before as f64)?;
                    }
                    self.add_real(value.get())?;
                }
                _ => return Err(Error::InvalidValue),
            },
            Function::Min(_) | Function::Max(_) => {
                if let Some(old) = &self.extreme
                    && mem::discriminant(old) != mem::discriminant(&value)
                {
                    return Err(Error::InvalidValue);
                }
                let smaller = matches!(function, Function::Min(_));
                if self
                    .extreme
                    .as_ref()
                    .is_none_or(|old| if smaller { value < *old } else { value > *old })
                {
                    self.extreme = Some(value);
                }
            }
            _ => {}
        }
        Ok(())
    }

    fn add_real(&mut self, value: f64) -> Result<(), Error> {
        self.real.get_or_insert_default().add(value, 1)
    }

    fn value(&self, function: &Function) -> Result<Value, Error> {
        let sum = || match &self.real {
            Some(sum) => sum.total(),
            None => Ok(self.integer as f64),
        };
        Ok(match function {
            Function::Count(_) => integer(self.count)?,
            Function::Total(_) => real(sum()?)?,
            _ if self.count == 0 => Value::Null,
            Function::Sum(_) if self.real.is_none() => Value::Integer(self.integer),
            Function::Sum(_) => real(sum()?)?,
            Function::Average(_) => {
                let count = i64::try_from(self.count).map_err(|_| Error::Overflow)?;
                real(average_real(sum()?, count).ok_or(Error::InvalidValue)?)?
            }
            _ => self.extreme.clone().ok_or(Error::InvalidValue)?,
        })
    }
}

/// The values of the functions for each row of a partition.
fn values(spec: &Spec, rows: &BTreeMap<SortKey, Kept>) -> Result<Vec<Vec<Value>>, Error> {
    let entries: Vec<(&SortKey, &Row)> = rows.iter().map(|(key, kept)| (key, &kept.row)).collect();
    let mut values = vec![Vec::with_capacity(spec.functions.len()); entries.len()];
    let mut totals: Vec<Total> = spec.functions.iter().map(|_| Total::default()).collect();
    let (mut start, mut groups) = (0_usize, 0_usize);
    while start < entries.len() {
        let &(first, _) = entries.get(start).ok_or(Error::InvalidValue)?;
        // The rows that the order of the window does not tell apart.
        let tied = entries
            .iter()
            .skip(start)
            .take_while(|(key, _)| first.ties(key, spec.peers))
            .count();
        let end = start.checked_add(tied).ok_or(Error::Overflow)?;
        groups = groups.checked_add(1).ok_or(Error::Overflow)?;
        let frame = if spec.whole { entries.len() } else { end };
        let added = if spec.whole {
            start..if start == 0 { frame } else { start }
        } else {
            start..end
        };
        for &(_, row) in entries.get(added).ok_or(Error::InvalidValue)? {
            for (function, total) in spec.functions.iter().zip(&mut totals) {
                total.add(function, row)?;
            }
        }
        for at in start..end {
            let &(_, row) = entries.get(at).ok_or(Error::InvalidValue)?;
            let of = |index: Option<usize>, column: usize| {
                index
                    .and_then(|index| entries.get(index))
                    .map(|(_, row)| cell(row, column).map(plain))
                    .transpose()
            };
            let output = values.get_mut(at).ok_or(Error::InvalidValue)?;
            for (function, total) in spec.functions.iter().zip(&totals) {
                output.push(match *function {
                    Function::RowNumber => integer(at.saturating_add(1))?,
                    Function::Rank => integer(start.saturating_add(1))?,
                    Function::DenseRank => integer(groups)?,
                    Function::Lag {
                        value,
                        offset,
                        other,
                    } => match of(at.checked_add_signed(offset.saturating_neg()), value)? {
                        Some(found) => found,
                        None => match other {
                            Some(other) => plain(cell(row, other)?),
                            None => Value::Null,
                        },
                    },
                    Function::First(column) => of(Some(0), column)?.ok_or(Error::InvalidValue)?,
                    Function::Last(column) => {
                        of(frame.checked_sub(1), column)?.ok_or(Error::InvalidValue)?
                    }
                    _ => total.value(function)?,
                });
            }
        }
        start = end;
    }
    Ok(values)
}

impl Window {
    pub(super) fn new(spec: Spec) -> Self {
        Self {
            spec,
            partitions: BTreeMap::new(),
            rows: 0,
            pending: BTreeSet::new(),
        }
    }

    /// Takes the change of the input. A seed only keeps the rows.
    pub(super) fn step(
        &mut self,
        delta: &Batch<Sorted>,
        seed: bool,
        ledger: &mut Ledger,
    ) -> Result<Batch<Sorted>, Error> {
        let mut touched = BTreeSet::new();
        let mut output = Vec::new();
        if delta.iter().any(|(_, weight)| weight.unsigned_abs() != 1) {
            return Err(Error::InvalidValue);
        }
        // Removals first, so that a changed row does not meet itself.
        for sign in [-1, 1] {
            for ((_, row), weight) in delta.iter().filter(|(_, weight)| *weight == sign) {
                let partition = self
                    .spec
                    .partition
                    .iter()
                    .map(|&at| cell(row, at).cloned())
                    .collect::<Result<Row, _>>()?;
                let key = SortKey::new(&self.spec.order, |at| cell(row, at).cloned())?;
                let bytes = kept_bytes(&key, row)?;
                ledger.spend(bytes)?;
                ledger.retained.record(weight, bytes)?;
                let index = charge(partition.iter(), INDEX_KEY_BYTES, 1)?;
                if weight > 0 {
                    if !self.partitions.contains_key(&partition) {
                        ledger.retained.record(1, index)?;
                    }
                    let rows = self.partitions.entry(partition.clone()).or_default();
                    let btree_map::Entry::Vacant(entry) = rows.entry(key) else {
                        return Err(Error::InvalidValue);
                    };
                    entry.insert(Kept {
                        row: row.clone(),
                        out: None,
                    });
                    self.rows = self.rows.saturating_add(1);
                } else {
                    let rows = self
                        .partitions
                        .get_mut(&partition)
                        .ok_or(Error::InvalidValue)?;
                    let kept = rows.remove(&key).ok_or(Error::InvalidValue)?;
                    self.rows = self.rows.saturating_sub(1);
                    if let Some(out) = kept.out {
                        ledger.retained.record(-1, out_bytes(&out)?)?;
                        output.push((out, -1));
                    }
                    if rows.is_empty() {
                        self.partitions.remove(&partition);
                        ledger.retained.record(-1, index)?;
                    }
                }
                touched.insert(partition);
            }
        }
        if seed {
            self.pending.append(&mut touched);
        } else {
            let rows = touched
                .iter()
                .filter_map(|partition| self.partitions.get(partition))
                .fold(0_usize, |sum, rows| sum.saturating_add(rows.len()));
            if heavy(rows, self.rows) {
                return Err(Error::WorkLimit);
            }
            for partition in touched {
                self.pass(&partition, &mut output, ledger)?;
            }
        }
        Batch::consolidate(output)
    }

    pub(super) fn pending(&self) -> bool {
        !self.pending.is_empty()
    }

    /// Computes the next partitions of a seed.
    pub(super) fn flush(&mut self, ledger: &mut Ledger) -> Result<Batch<Sorted>, Error> {
        let mut output = Vec::new();
        while output.len() < FLUSH_ROWS {
            let Some(partition) = self.pending.pop_first() else {
                break;
            };
            let rows = self.partitions.get(&partition).map_or(0, BTreeMap::len);
            if heavy(rows, self.rows) {
                return Err(Error::WorkLimit);
            }
            self.pass(&partition, &mut output, ledger)?;
        }
        Batch::consolidate(output)
    }

    /// Computes one partition again and gives the change of its rows.
    fn pass(
        &mut self,
        partition: &Row,
        output: &mut Vec<(Sorted, i64)>,
        ledger: &mut Ledger,
    ) -> Result<(), Error> {
        let Some(rows) = self.partitions.get_mut(partition) else {
            return Ok(());
        };
        // All of the work of a partition is paid before it is done.
        let width = self
            .spec
            .functions
            .len()
            .saturating_add(self.spec.outputs.len());
        ledger.spend(rows.len().saturating_mul(width.saturating_mul(64)))?;
        let values = values(&self.spec, rows)?;
        for (kept, values) in rows.values_mut().zip(values) {
            // A charge of nothing still looks at the deadline.
            ledger.spend(0)?;
            let mut row: Vec<Value> = kept.row.iter().cloned().chain(values).collect();
            if let Some(program) = &mut self.spec.program {
                let args = program
                    .args
                    .iter()
                    .map(|&at| row.get(at).ok_or(Error::InvalidValue))
                    .collect::<Result<Vec<_>, _>>()?;
                let cells = ledger
                    .compute(program.program, &mut program.seen, &args)?
                    .ok_or(Error::InvalidValue)?;
                row.extend(cells);
            }
            let sort = SortKey::new(&self.spec.sink, |at| cell(&row, at).cloned())?;
            let outputs = self
                .spec
                .outputs
                .iter()
                .map(|&at| cell(&row, at).cloned())
                .collect::<Result<Row, _>>()?;
            let new = (sort, outputs);
            if kept.out.as_ref() == Some(&new) {
                continue;
            }
            ledger.retained.record(1, out_bytes(&new)?)?;
            if let Some(old) = kept.out.replace(new.clone()) {
                ledger.retained.record(-1, out_bytes(&old)?)?;
                output.push((old, -1));
            }
            output.push((new, 1));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::heavy;

    #[test]
    fn the_rows_that_a_step_must_not_go_through() {
        assert!(!heavy(10_000, 10_000));
        assert!(heavy(10_001, 30_002));
        assert!(!heavy(10_001, 30_003));
        assert!(!heavy(100_000, 10_000_000));
        assert!(heavy(100_001, 10_000_000));
    }
}
