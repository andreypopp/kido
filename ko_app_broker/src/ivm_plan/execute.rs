//! The physical graph of a logical plan. Nodes are in topological order, and
//! each takes one complete delta per step. A filter, or the map after an
//! aggregate, is part of another node and builds no batch of its own. A map
//! without an aggregate is its own node and builds the sorted batch.

use std::collections::BTreeMap;
use std::num::NonZeroU64;
use std::rc::Rc;

use super::{Atom, Column, Comparison, INTEGERS, Kind, Operand, Predicate, Source, Test};
use crate::ivm::{self, Batch, BatchBuilder, Distinct, Error, Group, Join, Number, Ordered};

mod candidates;
mod chain;
mod compile;
mod multi_group;
mod prefix;
mod sort;
mod step;

pub(crate) use candidates::near;
use multi_group::Groups;
use sort::{Rows, Sort, SortKey};

/// `Eq` and `Ord` are the identity of rows in batches, not SQL comparison.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Value {
    Null,
    Bool(bool),
    Integer(i64),
    Real(Real),
    Text(Rc<str>),
}

/// A finite number. Identity and order are by bits, so `-0.0` is not `0.0`.
#[derive(Clone, Copy, Debug)]
pub struct Real(f64);

impl Real {
    pub fn new(value: f64) -> Option<Self> {
        value.is_finite().then_some(Self(value))
    }

    pub fn get(self) -> f64 {
        self.0
    }
}

impl Ord for Real {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        self.0.total_cmp(&other.0)
    }
}

impl PartialOrd for Real {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

impl PartialEq for Real {
    fn eq(&self, other: &Self) -> bool {
        self.cmp(other).is_eq()
    }
}

impl Eq for Real {}

pub type Row = Rc<[Value]>;
pub type Key = NonZeroU64;

#[derive(Debug)]
pub struct Change {
    pub source: usize,
    pub id: Rc<str>,
    pub current: Option<Row>,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Edits {
    pub remove: Vec<Key>,
    pub put: Vec<Put>,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Put {
    pub key: Key,
    pub after: Option<Key>,
    pub row: Row,
}

#[derive(Clone, Copy, Debug)]
pub struct Limits {
    pub input_rows: usize,
    pub retained_bytes: usize,
    pub scratch_bytes: usize,
    pub max_pairs: usize,
    pub result_rows: usize,
    pub result_cells: usize,
    pub result_bytes: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            input_rows: 250_000,
            retained_bytes: 256 * 1024 * 1024,
            scratch_bytes: 256 * 1024 * 1024,
            max_pairs: 250_000,
            result_rows: 10_000,
            result_cells: 250_000,
            result_bytes: 8 * 1024 * 1024,
        }
    }
}

#[derive(Debug)]
struct Input {
    pk: usize,
    columns: Vec<(Kind, bool)>,
    filters: Vec<Atom<usize, Value>>,
    filter_cost: usize,
}

impl Input {
    fn accepts(&self, id: &str, row: &Row) -> Result<bool, Error> {
        if row.len() != self.columns.len()
            || !matches!(row.get(self.pk), Some(Value::Text(key)) if key.as_ref() == id)
        {
            return Err(Error::InvalidValue);
        }
        for (value, &(kind, nullable)) in row.iter().zip(&self.columns) {
            let valid = match (value, kind) {
                (Value::Null, _) => nullable,
                (Value::Text(_), Kind::Text) | (Value::Bool(_), Kind::Bool) => true,
                // SQL equates -0.0 and 0.0, but the identity of rows is by bits.
                (Value::Real(n), Kind::Real) => n.get().to_bits() != (-0.0f64).to_bits(),
                (Value::Integer(n), Kind::Integer) => INTEGERS.contains(n),
                _ => false,
            };
            if !valid {
                return Err(Error::InvalidValue);
            }
        }
        Ok(self.filters.iter().all(|atom| {
            row.get(atom.column)
                .is_some_and(|value| atom.test.accepts(value))
        }))
    }
}

fn bind_test(test: Test<Operand>, params: &[Value], size: &mut usize) -> Option<Test<Value>> {
    *size = size.checked_add(128)?;
    test.map(|operand| {
        let value = match operand {
            Operand::Parameter(index) => params.get(index)?.clone(),
            Operand::Bool(value) => Value::Bool(value),
            Operand::Integer(value) => Value::Integer(value),
            Operand::Real(value) => Value::Real(value),
            Operand::Text(value) => Value::Text(value.into()),
            Operand::Null => Value::Null,
        };
        *size = size.checked_add(64)?.checked_add(text_len(&value))?;
        Some(value)
    })
}

/// SQL comparison of two values that are not NULL. Numbers compare by value.
fn order(left: &Value, right: &Value) -> std::cmp::Ordering {
    let number = |value: &Value| match value {
        Value::Integer(value) => Some(Number::from_integer(*value)),
        Value::Real(value) => Number::from_real(value.get()),
        _ => None,
    };
    match (number(left), number(right)) {
        (Some(left), Some(right)) => left.cmp(&right),
        _ => left.cmp(right),
    }
}

impl Test<Value> {
    fn accepts(&self, value: &Value) -> bool {
        let comparable = |rhs: &Value| *value != Value::Null && *rhs != Value::Null;
        match self {
            Self::Compare(op, rhs) => {
                comparable(rhs) && {
                    let order = order(value, rhs);
                    match op {
                        Comparison::Equal => order.is_eq(),
                        Comparison::NotEqual => order.is_ne(),
                        Comparison::Less => order.is_lt(),
                        Comparison::LessOrEqual => order.is_le(),
                        Comparison::Greater => order.is_gt(),
                        Comparison::GreaterOrEqual => order.is_ge(),
                    }
                }
            }
            Self::Null { negated } => (*value == Value::Null) != *negated,
            Self::In(values) => values
                .iter()
                .any(|rhs| comparable(rhs) && order(value, rhs).is_eq()),
        }
    }
}

#[derive(Debug, Default)]
struct Delta {
    remove: usize,
    add: usize,
}

impl Delta {
    fn record(&mut self, weight: i64, size: usize) -> Result<(), Error> {
        let target = match weight {
            -1 => &mut self.remove,
            1 => &mut self.add,
            _ => return Err(Error::InvalidValue),
        };
        *target = target.checked_add(size).ok_or(Error::Overflow)?;
        Ok(())
    }

    fn apply(&self, current: usize, limit: usize) -> Result<usize, Error> {
        let next = current
            .checked_sub(self.remove)
            .ok_or(Error::Underflow)?
            .checked_add(self.add)
            .ok_or(Error::Overflow)?;
        if next > limit {
            return Err(Error::WorkLimit);
        }
        Ok(next)
    }
}

fn label_charge(name: &str) -> Option<usize> {
    cell_charge(name.len(), 6)
}

fn cell_charge(text: usize, factor: usize) -> Option<usize> {
    text.checked_mul(factor)?.checked_add(32)
}

fn text_len(v: &Value) -> usize {
    match v {
        Value::Text(text) => text.len(),
        _ => 0,
    }
}

fn charge<'a>(
    values: impl IntoIterator<Item = &'a Value>,
    base: usize,
    text_factor: usize,
) -> Result<usize, Error> {
    values.into_iter().try_fold(base, |size, value| {
        cell_charge(text_len(value), text_factor)
            .and_then(|bytes| size.checked_add(bytes))
            .ok_or(Error::Overflow)
    })
}

fn spend(remaining: &mut usize, cost: usize) -> Result<(), Error> {
    *remaining = remaining.checked_sub(cost).ok_or(Error::WorkLimit)?;
    Ok(())
}

const INPUT_DELTA_BYTES: usize = 256;
const JOIN_STAGE_BYTES: usize = 512;
const JOIN_PAIR_BYTES: usize = 256;

fn pair_budget(limit: usize, deltas: usize, max_pairs: usize) -> Result<usize, Error> {
    let mut remaining = limit;
    spend(
        &mut remaining,
        deltas
            .checked_mul(JOIN_STAGE_BYTES)
            .ok_or(Error::Overflow)?,
    )?;
    Ok(max_pairs.min(
        remaining
            .checked_div(JOIN_PAIR_BYTES)
            .ok_or(Error::Overflow)?,
    ))
}

fn allocate_key(next: &mut u64) -> Result<Key, Error> {
    *next = next.checked_add(1).ok_or(Error::Overflow)?;
    Key::new(*next).ok_or(Error::Overflow)
}

/// Why a step failed. The scalar evaluator adds its deadline and storage errors.
#[derive(Debug)]
enum StepError {
    Ivm(ivm::Error),
}

impl From<ivm::Error> for StepError {
    fn from(error: ivm::Error) -> Self {
        Self::Ivm(error)
    }
}

impl StepError {
    fn into_ivm(self) -> ivm::Error {
        match self {
            Self::Ivm(error) => error,
        }
    }
}

/// The rows of two inner-joined inputs stay a pair; a longer chain is a tuple.
type Tuple = Rc<[Option<Row>]>;
type Sorted = (SortKey, Row);

/// The delta of one node, or the delta that a scan is collecting.
#[derive(Debug, Default)]
enum Stream {
    #[default]
    Empty,
    Rows(Batch<Row>),
    Pairs(Batch<(Row, Row)>),
    Tuples(Batch<Tuple>),
    Sorted(Batch<Sorted>),
    Collect(BatchBuilder<Row>),
    CollectKeyed(BatchBuilder<(Value, Row)>),
}

impl Stream {
    fn is_empty(&self) -> bool {
        match self {
            Self::Empty => true,
            Self::Rows(batch) => batch.iter().next().is_none(),
            Self::Pairs(batch) => batch.iter().next().is_none(),
            Self::Tuples(batch) => batch.iter().next().is_none(),
            Self::Sorted(batch) => batch.iter().next().is_none(),
            Self::Collect(_) | Self::CollectKeyed(_) => false,
        }
    }

    /// The delta of a scan or a join as borrowed tuples.
    fn tuples(&self) -> impl Iterator<Item = (Rows<'_>, i64)> {
        let mut views = match self {
            Self::Rows(batch) => Views::Rows(batch.iter()),
            Self::Pairs(batch) => Views::Pairs(batch.iter()),
            Self::Tuples(batch) => Views::Tuples(batch.iter()),
            _ => Views::None,
        };
        std::iter::from_fn(move || match &mut views {
            Views::Rows(rows) => rows.next().map(|(row, weight)| (Rows::Single(row), weight)),
            Views::Pairs(pairs) => pairs
                .next()
                .map(|((left, right), weight)| (Rows::Pair(left, right), weight)),
            Views::Tuples(tuples) => tuples
                .next()
                .map(|(row, weight)| (Rows::Chain(row), weight)),
            Views::None => None,
        })
    }
}

/// The batch behind the tuples of one stream.
enum Views<R, P, T> {
    Rows(R),
    Pairs(P),
    Tuples(T),
    None,
}

/// How a scan hands its rows to its consumer.
#[derive(Clone, Copy, Debug)]
enum Form {
    Rows,
    /// By the join key at this position, without the NULL keys.
    Keyed(usize),
    /// One ordered batch in every mode, as the chain reads it.
    Chain,
}

/// The conditions that no scan could take.
#[derive(Debug, Default)]
struct Filters {
    terms: Vec<Predicate<Atom<Column, Value>>>,
    cost: usize,
}

/// A column of an aggregate's output.
#[derive(Clone, Copy, Debug)]
enum Field {
    Key(usize),
    Count,
    Metric(usize),
}

#[derive(Debug)]
enum Aggregator {
    /// The row count and at most one sum, over the column.
    Single {
        sum: Option<Column>,
        state: Group<Row>,
    },
    Multi {
        metrics: Vec<(Column, multi_group::Aggregate)>,
        state: Groups,
    },
}

#[derive(Debug)]
struct Aggregation {
    filters: Filters,
    keys: Vec<Column>,
    aggregator: Aggregator,
    having: Vec<Predicate<Atom<Field, Value>>>,
    outputs: Vec<Field>,
    sort: Vec<Sort<Field>>,
    input_cost: usize,
    state_cost: usize,
}

#[derive(Debug)]
struct Projection {
    filters: Filters,
    outputs: Vec<Column>,
    sort: Vec<Sort<Column>>,
}

#[derive(Debug)]
enum Operator {
    /// Its state is the cache of its source in `Live`.
    Scan {
        input: Input,
        form: Form,
    },
    PairJoin {
        index: Join<Value, Row, Row>,
    },
    ChainJoin {
        stages: Vec<chain::Stage>,
    },
    Aggregate(Box<Aggregation>),
    Project(Projection),
    Distinct {
        state: Distinct<Sorted>,
    },
}

#[derive(Debug)]
struct Node {
    /// The position of the first node that feeds this one. A join reads the
    /// scans from the start of the list.
    input: usize,
    operator: Operator,
}

#[derive(Debug)]
pub struct Executable {
    sources: Vec<Source>,
    columns: Vec<String>,
    approximate: Vec<bool>,
    nodes: Vec<Node>,
    prefix: Option<prefix::Prefix>,
    limits: Limits,
    metadata: usize,
    base: usize,
    /// The charge for one row that enters the sink.
    sink_cost: usize,
    /// The number of values that the last node before the sink handles.
    width: usize,
}

#[derive(Debug)]
pub struct Live {
    plan: Executable,
    cache: Vec<BTreeMap<Rc<str>, Row>>,
    /// One place for the delta of each node. Empty between steps.
    streams: Vec<Stream>,
    ordered: Ordered<SortKey, (Key, Row)>,
    next_key: u64,
    input_rows: usize,
    result_rows: usize,
    result_bytes: usize,
    retained: usize,
}

#[cfg(test)]
mod tests;
