//! The physical graph of a logical plan. Nodes are in topological order, and
//! each takes one complete delta per step. A filter, or the map after an
//! aggregate, is part of another node and builds no batch of its own. A map
//! without an aggregate is its own node and builds the sorted batch.

use std::collections::BTreeMap;
use std::num::NonZeroU64;
use std::rc::Rc;
use std::time::{Duration, Instant};

use super::logical::{Cell, Guard};
use super::scalar::{Program, Scalars};
use super::{Atom, Column, Comparison, INTEGERS, Kind, Operand, Predicate, Source, Test};
use crate::ivm::{
    self, Batch, BatchBuilder, Distinct, Error, Group, JoinIndex, Number, Ordered, SetKind,
    SetOperation,
};

mod candidates;
mod chain;
mod compile;
mod limit;
mod list;
mod multi_group;
mod prefix;
mod sort;
mod step;
mod window;

pub(crate) use candidates::near;
pub use compile::Seed;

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

#[derive(Clone, Debug)]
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
    /// The memory that the plan can hold.
    pub retained_bytes: usize,
    /// The work of one step or one portion of a seed.
    pub scratch_bytes: usize,
    /// The result limits count the rows that are visible.
    pub result_rows: usize,
    pub result_cells: usize,
    pub result_bytes: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            retained_bytes: 256 * 1024 * 1024,
            scratch_bytes: 256 * 1024 * 1024,
            result_rows: 10_000,
            result_cells: 250_000,
            result_bytes: 8 * 1024 * 1024,
        }
    }
}

/// The node of a UNION ALL, UNION, INTERSECT or EXCEPT.
#[derive(Debug)]
struct SetNode {
    /// `None` is UNION ALL, which keeps no rows.
    state: Option<SetOperation<Row>>,
    /// For each input, what gives each column.
    cells: Vec<Vec<Cell>>,
    /// The values of each column, of all inputs together.
    seen: Vec<Seen>,
}

impl SetNode {
    fn new(kind: Option<SetKind>, cells: Vec<Vec<Cell>>, guards: &[Guard]) -> Self {
        Self {
            state: kind.map(SetOperation::new),
            cells,
            seen: guards
                .iter()
                .map(|&guard| Seen {
                    guard,
                    ..Seen::default()
                })
                .collect(),
        }
    }
}

#[derive(Debug)]
struct Input {
    /// `None` for the rows of a nested query.
    pk: Option<usize>,
    columns: Vec<(Kind, bool)>,
    filters: Vec<Atom<usize, Value>>,
    filter_cost: usize,
    /// Its values follow the columns in the cached rows.
    program: Option<Computation<usize>>,
}

/// The source of the columns that the program after the joins computes.
const JOINED: usize = usize::MAX;

/// The values that a guarded result of a program has had.
#[derive(Debug, Default)]
struct Seen {
    guard: Guard,
    integer: bool,
    whole: bool,
    real: bool,
}

impl Seen {
    /// Fails if SQLite takes two of the values for one and the engine does not.
    fn see(&mut self, value: &Value) -> Result<(), Error> {
        let mut negative_zero = false;
        match value {
            Value::Integer(_) => self.integer = true,
            Value::Real(value) => {
                let value = value.get();
                self.real = true;
                negative_zero = value.to_bits() == (-0.0f64).to_bits();
                // The bounds are -2^63 and 2^63.
                self.whole |= value.fract() == 0.0
                    && (-9.223_372_036_854_776e18..9.223_372_036_854_776e18).contains(&value);
            }
            _ => {}
        }
        let equal = self.guard.equal && (negative_zero || self.integer && self.whole);
        let extreme = self.guard.extreme && (negative_zero || self.integer && self.real);
        if equal || extreme {
            return Err(Error::InvalidValue);
        }
        Ok(())
    }
}

/// A program as a node runs it. `T` names an input of the node.
#[derive(Debug)]
struct Computation<T> {
    program: usize,
    args: Vec<T>,
    seen: Vec<Seen>,
}

impl Input {
    fn accepts(&self, id: &str, row: &Row) -> Result<bool, Error> {
        if row.len() != self.columns.len()
            || !matches!(self.pk.and_then(|at| row.get(at)), Some(Value::Text(key)) if key.as_ref() == id)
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
    .map(|mut test| {
        if let Test::In(values) = &mut test {
            values.retain(|value| *value != Value::Null);
            values.sort_by(order);
            values.dedup_by(|a, b| order(a, b).is_eq());
        }
        test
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
            // Sorted, without NULL and without equal values.
            Self::In(values) => {
                *value != Value::Null && values.binary_search_by(|rhs| order(rhs, value)).is_ok()
            }
        }
    }
}

#[derive(Debug, Default)]
struct Delta {
    remove: usize,
    add: usize,
    /// A limit of this delta was too small: memory, when it counts retained bytes.
    full: bool,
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

    fn apply(&mut self, current: usize, limit: usize) -> Result<usize, Error> {
        let next = current
            .checked_sub(self.remove)
            .ok_or(Error::Underflow)?
            .checked_add(self.add)
            .ok_or(Error::Overflow)?;
        if next > limit {
            self.full = true;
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
/// The fixed memory of a cached source row: its map entry and the headers of
/// its ID and row. Each cell adds 32 bytes and its text.
const CACHE_ROW_BYTES: usize = 128;
/// The memory of a row in the entry of a key of a join index.
const INDEX_ROW_BYTES: usize = 48;
/// The memory of a key of a join index, with the node that holds its rows. A
/// key with one row takes a whole node. The text of the key adds its own.
const INDEX_KEY_BYTES: usize = 384;
/// The fixed memory of a result row: its entry in the ordered map and the
/// headers of its row and sort key. Cells and sort terms add their own.
const SINK_ROW_BYTES: usize = 96;
/// The memory of a row of a set operator: its entry, its counts and the
/// headers of its row. Cells add their own.
const SET_ROW_BYTES: usize = 128;
const JOIN_STAGE_BYTES: usize = 512;
fn allocate_key(next: &mut u64) -> Result<Key, Error> {
    *next = next.checked_add(1).ok_or(Error::Overflow)?;
    Key::new(*next).ok_or(Error::Overflow)
}

/// Reads the clock for the deadline once in many charges, so a small step
/// does not read it.
#[derive(Debug)]
struct Clock {
    deadline: Option<Instant>,
    calls: u32,
    passed: bool,
}

impl Clock {
    fn new(deadline: Option<Instant>) -> Self {
        Self {
            deadline,
            calls: 0,
            passed: false,
        }
    }

    fn tick(&mut self) -> Result<(), Error> {
        self.calls = self.calls.wrapping_add(1);
        if self.calls.is_multiple_of(4096)
            && self
                .deadline
                .is_some_and(|deadline| Instant::now() >= deadline)
        {
            self.passed = true;
            return Err(Error::WorkLimit);
        }
        Ok(())
    }
}

/// Why a step or a portion of a seed failed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Failure {
    /// The plan does not fit the memory that it can hold.
    Memory,
    /// The work is more than the limit of one step.
    Work,
    /// The deadline passed during the work.
    Time,
    /// An error of the values, also a result past the wire limits.
    Value(ivm::Error),
    /// The evaluator of the programs failed. No query of SQLite replaces it.
    Storage(String),
}

impl From<ivm::Error> for Failure {
    fn from(error: ivm::Error) -> Self {
        match error {
            ivm::Error::WorkLimit => Self::Work,
            error => Self::Value(error),
        }
    }
}

impl Failure {
    fn into_ivm(self) -> ivm::Error {
        match self {
            Self::Memory | Self::Work | Self::Time => ivm::Error::WorkLimit,
            Self::Value(error) => error,
            Self::Storage(_) => ivm::Error::InvalidValue,
        }
    }
}

/// The tuple of a chain of joins.
type Tuple = Rc<[Option<Row>]>;
type Sorted = (SortKey, Row);

/// The delta of one node, or the delta that a scan is collecting.
#[derive(Debug, Default)]
enum Stream {
    #[default]
    Empty,
    Rows(Batch<Row>),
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
            Self::Tuples(batch) => batch.iter().next().is_none(),
            Self::Sorted(batch) => batch.iter().next().is_none(),
            Self::Collect(_) | Self::CollectKeyed(_) => false,
        }
    }

    /// The delta of a scan or a join as borrowed tuples.
    fn tuples(&self) -> impl Iterator<Item = (Rows<'_>, i64)> {
        let mut views = match self {
            Self::Rows(batch) => Views::Rows(batch.iter()),
            Self::Tuples(batch) => Views::Tuples(batch.iter()),
            _ => Views::None,
        };
        std::iter::from_fn(move || match &mut views {
            Views::Rows(rows) => rows.next().map(|(row, weight)| (Rows::Single(row), weight)),
            Views::Tuples(tuples) => tuples
                .next()
                .map(|(row, weight)| (Rows::Chain(row), weight)),
            Views::None => None,
        })
    }
}

/// The batch behind the tuples of one stream.
enum Views<R, T> {
    Rows(R),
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
    /// Columns that must have equal values. NULL equals nothing.
    equal: Vec<(Column, Column)>,
    terms: Vec<Predicate<Atom<Column, Value>>>,
    cost: usize,
    /// The program after the joins.
    program: Option<Computation<Column>>,
}

/// A column of an aggregate's output.
#[derive(Clone, Copy, Debug)]
enum Field {
    Key(usize),
    Count,
    Metric(usize),
    /// A value of the program after the aggregate.
    Computed(usize),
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
        /// The values that the lists read, which follow those of the metrics.
        read: Vec<Column>,
        state: Groups,
    },
}

#[derive(Debug)]
struct Aggregation {
    filters: Filters,
    keys: Vec<Column>,
    aggregator: Aggregator,
    having: Vec<Predicate<Atom<Field, Value>>>,
    program: Option<Computation<Field>>,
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
    /// The rows that a nested plan gives, as those of a source.
    Source {
        input: Input,
        form: Form,
    },
    ChainJoin {
        stages: Vec<chain::Stage>,
        /// The values of a row after the last stage.
        width: usize,
    },
    Aggregate(Box<Aggregation>),
    /// The inner join of two inputs with its aggregate or projection. The join
    /// gives each pair to it and stores none.
    PairJoin {
        left: JoinIndex<Value, Row>,
        right: JoinIndex<Value, Row>,
        consumer: Consumer,
    },
    Project(Projection),
    Set(Box<SetNode>),
    Distinct {
        state: Distinct<Sorted>,
    },
    Limit(limit::Limit),
    Window(Box<window::Window>),
}

/// What reads the pairs of a pair join.
#[derive(Debug)]
enum Consumer {
    Aggregate(Box<Aggregation>),
    Project(Projection),
}

#[derive(Debug)]
struct Node {
    /// The nodes that feed this one. A scan has none.
    inputs: Vec<usize>,
    operator: Operator,
}

#[derive(Debug)]
pub struct Executable {
    sources: Vec<Source>,
    /// How deep in nested queries each source is.
    depths: Vec<usize>,
    columns: Vec<String>,
    approximate: Vec<bool>,
    /// Whether a sum of real numbers is in the output, the order or HAVING.
    real_sums: bool,
    nodes: Vec<Node>,
    prefix: Option<prefix::Prefix>,
    /// The sort terms of the statement, before the hidden ones.
    ties: usize,
    /// The statement without its window.
    unwindowed: Option<String>,
    /// The statement that SQLite runs for the comparison, if tied rows of a
    /// window would make the statement itself differ.
    compared: Option<(String, bool)>,
    /// The window node that the finish of a seed computes now.
    flushing: Option<usize>,
    /// Row keys start after this one.
    last_key: u64,
    limits: Limits,
    /// When a step or a portion stops its work.
    deadline: Option<Instant>,
    metadata: usize,
    base: usize,
    /// The charge for one row that enters the sink.
    sink_cost: usize,
    programs: Vec<Program>,
    /// Runs the programs.
    scalars: Option<Box<dyn Scalars>>,
}

/// The time of an evaluator without a deadline.
fn without_deadline(deadline: Option<Instant>) -> Instant {
    deadline
        .or_else(|| Instant::now().checked_add(Duration::from_secs(24 * 60 * 60)))
        .unwrap_or_else(Instant::now)
}

#[derive(Debug)]
pub struct Live {
    plan: Executable,
    cache: Vec<BTreeMap<Rc<str>, Row>>,
    /// One place for the delta of each node. Empty between steps.
    streams: Vec<Stream>,
    ordered: Ordered<SortKey, (Key, Row)>,
    next_key: u64,
    /// All rows of the sink, also those that a window hides.
    result_rows: usize,
    result_bytes: usize,
    retained: usize,
    /// The work of the last step or portion.
    work: usize,
}

#[cfg(test)]
mod tests;
