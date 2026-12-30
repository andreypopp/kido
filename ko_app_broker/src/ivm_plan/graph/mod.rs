//! The physical graph of a logical plan. Nodes are in topological order, and
//! each takes one complete delta per step. A filter or a projection is part of
//! the node that reads or produces its rows and builds no batch of its own.

use std::collections::BTreeMap;
use std::rc::Rc;

use super::layout::{Rows, Sort, SortKey};
use super::multi_group::Groups;
use super::{Atom, Column, Input, Key, Limits, Predicate, Row, Source, Value, chain, prefix};
use crate::ivm::{self, Batch, BatchBuilder, Distinct, Group, Join, Ordered};

mod compile;
mod step;

#[cfg(test)]
mod bench;
#[cfg(test)]
mod tests;

/// Why a step failed. The scalar evaluator adds its deadline and storage errors.
#[derive(Debug)]
pub(super) enum Error {
    Ivm(ivm::Error),
}

impl From<ivm::Error> for Error {
    fn from(error: ivm::Error) -> Self {
        Self::Ivm(error)
    }
}

impl Error {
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
        metrics: Vec<(Column, super::multi_group::Aggregate)>,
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
pub(super) struct Executable {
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
pub(super) struct Live {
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
