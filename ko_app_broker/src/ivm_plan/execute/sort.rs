use std::cmp::Ordering;
use std::rc::Rc;

use super::{JOINED, Row, Value, spend, text_len};
use crate::ivm::{Error, Number};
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
    /// A computed value, whose numbers compare by value.
    AscComputed(Computed),
    DescComputed(std::cmp::Reverse<Computed>),
}

/// NULL stays a plain value: the rank of the term parts it from these.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Computed {
    Number(Number),
    Text(Rc<str>),
}

impl Direction {
    /// The value, and the text that it holds.
    fn text_len(&self) -> usize {
        match self {
            Self::Asc(value) | Self::Desc(std::cmp::Reverse(value)) => text_len(value),
            Self::AscComputed(value) | Self::DescComputed(std::cmp::Reverse(value)) => {
                match value {
                    Computed::Text(text) => text.len(),
                    Computed::Number(_) => 0,
                }
            }
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(super) struct SortKey(Rc<[SortValue]>);

impl SortValue {
    /// The value, if near sums of reals can put it in another place.
    fn real(&self) -> Option<&Value> {
        match &self.value {
            Direction::Asc(value) | Direction::Desc(std::cmp::Reverse(value)) => Some(value),
            Direction::AscComputed(_) | Direction::DescComputed(_) => None,
        }
    }
}

impl SortKey {
    /// The order of two keys, or `None` if a term that `undecided` names comes
    /// before the first difference.
    pub(super) fn compare(
        &self,
        other: &Self,
        undecided: impl Fn(usize, &Value, &Value) -> bool,
    ) -> Option<Ordering> {
        for (index, (a, b)) in self.0.iter().zip(other.0.iter()).enumerate() {
            if let (Some(left), Some(right)) = (a.real(), b.real())
                && undecided(index, left, right)
            {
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
            term.value
                .text_len()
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
    /// A candidate pair of a chain: a tuple and a row of the next source.
    Joining(&'a [Option<Row>], Option<&'a Row>),
    /// A tuple with the values of the program after the joins.
    With(&'a Rows<'a>, &'a [Value]),
}

impl<'a> Rows<'a> {
    /// The tuple and its computed cells, if it has some.
    pub(super) fn with<'b>(&'b self, cells: &'b [Value]) -> Rows<'b>
    where
        'a: 'b,
    {
        if cells.is_empty() {
            *self
        } else {
            Rows::With(self, cells)
        }
    }

    pub(super) fn get(self, column: Column) -> Result<&'a Value, Error> {
        let row = match self {
            Self::With(rows, cells) => {
                return if column.source == JOINED {
                    cells.get(column.index).ok_or(Error::InvalidValue)
                } else {
                    rows.get(column)
                };
            }
            Self::Single(row) if column.source == 0 => row,
            Self::Pair(left, _) if column.source == 0 => left,
            Self::Pair(_, right) if column.source == 1 => right,
            Self::Chain(rows) => match rows.get(column.source).ok_or(Error::InvalidValue)? {
                Some(row) => row,
                None => return Ok(&Value::Null),
            },
            Self::Joining(rows, new) => {
                let row = if column.source == rows.len() {
                    new
                } else {
                    rows.get(column.source).ok_or(Error::InvalidValue)?.as_ref()
                };
                match row {
                    Some(row) => row,
                    None => return Ok(&Value::Null),
                }
            }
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
    pub(super) computed: bool,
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
                let number = match &value {
                    _ if !term.computed => None,
                    Value::Integer(value) => Some(Computed::Number(Number::from_integer(*value))),
                    Value::Real(value) => Some(Computed::Number(
                        Number::from_real(value.get()).ok_or(Error::InvalidValue)?,
                    )),
                    Value::Text(text) => Some(Computed::Text(text.clone())),
                    Value::Null | Value::Bool(_) => None,
                };
                let value = match number {
                    Some(value) if term.descending => {
                        Direction::DescComputed(std::cmp::Reverse(value))
                    }
                    Some(value) => Direction::AscComputed(value),
                    None if term.descending => Direction::Desc(std::cmp::Reverse(value)),
                    None => Direction::Asc(value),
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
