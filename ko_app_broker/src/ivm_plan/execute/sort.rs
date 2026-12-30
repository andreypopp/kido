use std::cmp::Ordering;
use std::rc::Rc;

use super::{Row, Value, spend, text_len};
use crate::ivm::Error;
use crate::ivm_plan::Column;

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(super) struct SortValue {
    null_rank: bool,
    value: Direction,
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Direction {
    Asc(Value),
    Desc(std::cmp::Reverse<Value>),
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(super) struct SortKey(Rc<[SortValue]>);

impl SortKey {
    /// The order of two keys, or `None` if a term that `undecided` names comes
    /// before the first difference.
    pub(super) fn compare(
        &self,
        other: &Self,
        undecided: impl Fn(usize, &Value, &Value) -> bool,
    ) -> Option<Ordering> {
        for (index, (a, b)) in self.0.iter().zip(other.0.iter()).enumerate() {
            let (Direction::Asc(left) | Direction::Desc(std::cmp::Reverse(left))) = &a.value;
            let (Direction::Asc(right) | Direction::Desc(std::cmp::Reverse(right))) = &b.value;
            if undecided(index, left, right) {
                return None;
            }
            let order = a.cmp(b);
            if order.is_ne() {
                return Some(order);
            }
        }
        Some(Ordering::Equal)
    }

    /// Whether the first `terms` terms do not tell the two rows apart.
    pub(super) fn ties(&self, other: &Self, terms: usize) -> bool {
        self.0
            .iter()
            .zip(other.0.iter())
            .take(terms)
            .all(|(a, b)| a == b)
    }

    pub(super) fn retained_bytes(&self) -> Result<usize, Error> {
        self.0.iter().try_fold(0usize, |total, term| {
            let (Direction::Asc(value) | Direction::Desc(std::cmp::Reverse(value))) = &term.value;
            text_len(value)
                .checked_mul(2)
                .and_then(|bytes| total.checked_add(bytes))
                .and_then(|total| total.checked_add(size_of::<SortValue>()))
                .ok_or(Error::Overflow)
        })
    }
}

#[derive(Clone, Copy, Debug)]
pub(super) enum Rows<'a> {
    Single(&'a Row),
    Pair(&'a Row, &'a Row),
    Chain(&'a [Option<Row>]),
}

impl<'a> Rows<'a> {
    pub(super) fn get(self, column: Column) -> Result<&'a Value, Error> {
        let row = match self {
            Self::Single(row) if column.source == 0 => row,
            Self::Pair(left, _) if column.source == 0 => left,
            Self::Pair(_, right) if column.source == 1 => right,
            Self::Chain(rows) => match rows.get(column.source).ok_or(Error::InvalidValue)? {
                Some(row) => row,
                None => return Ok(&Value::Null),
            },
            _ => return Err(Error::InvalidValue),
        };
        row.get(column.index).ok_or(Error::InvalidValue)
    }
}
#[derive(Clone, Copy, Debug)]
pub(super) struct Sort<T> {
    pub(super) slot: T,
    pub(super) descending: bool,
    pub(super) nulls_first: bool,
}

impl SortKey {
    pub(super) fn new<T: Copy>(
        terms: &[Sort<T>],
        mut read: impl FnMut(T) -> Result<Value, Error>,
    ) -> Result<Self, Error> {
        terms
            .iter()
            .map(|term| {
                let value = read(term.slot)?;
                let null_rank = (value == Value::Null) != term.nulls_first;
                let value = if term.descending {
                    Direction::Desc(std::cmp::Reverse(value))
                } else {
                    Direction::Asc(value)
                };
                Ok(SortValue { null_rank, value })
            })
            .collect::<Result<_, _>>()
            .map(Self)
    }
}

pub(super) fn sum_value(value: &Value) -> Result<Option<i64>, Error> {
    match value {
        Value::Integer(value) => Ok(Some(*value)),
        Value::Null => Ok(None),
        _ => Err(Error::InvalidValue),
    }
}

pub(super) fn charge_groups<'a>(
    keys: impl Iterator<Item = &'a Row>,
    global: bool,
    remaining: &mut usize,
    sink_cost: usize,
) -> Result<(), Error> {
    let mut previous = None;
    for key in keys {
        if previous != Some(key) {
            spend(remaining, sink_cost)?;
            previous = Some(key);
        }
    }
    if previous.is_none() && global {
        spend(remaining, sink_cost)?;
    }
    Ok(())
}
