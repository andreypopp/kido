//! A query as nodes in topological order. A column is its position in the output
//! row of its node.

use crate::ivm::SetKind;

use super::{Atom, Extreme, JoinKind, Kind, Operand, Predicate, Source, Window, scalar};

/// What a sum gives.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Fold {
    Sum,
    Average,
    Total,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Metric {
    Count(usize),
    Sum(usize),
    Average(usize),
    Total(usize),
    Extreme(Extreme, usize),
    Distinct(usize),
    /// A sum of computed values, which can be integers and reals.
    Mixed(Fold, usize),
}

/// The values that SQL takes for one and the engine for two.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct Guard {
    /// The values decide groups or equal rows: 1 and 1.0 are one value.
    pub equal: bool,
    /// The values decide a minimum or a maximum.
    pub extreme: bool,
}

/// A program for SQLite. The parameters are indices into those of the query.
#[derive(Debug, Default, PartialEq, Eq)]
pub(super) struct Program {
    pub expressions: Vec<String>,
    pub guards: Vec<Guard>,
    pub filter: Option<String>,
    pub inputs: Vec<scalar::Input>,
    /// The position of each input in the row of the node's input.
    pub args: Vec<usize>,
    /// In the order of the marks in the texts, or the used numbers.
    pub parameters: Vec<usize>,
    pub numbered: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Node {
    Scan {
        source: usize,
    },
    /// The rows of the inputs as `kind` combines them, `None` for UNION ALL.
    /// The cells of an input give the output columns from its columns.
    Set {
        kind: Option<SetKind>,
        inputs: Vec<(usize, Vec<Cell>)>,
        guards: Vec<Guard>,
    },
    Filter {
        input: usize,
        predicate: Predicate<Atom<usize, Operand>>,
    },
    /// The output is the columns of `left`, then those of `right`.
    Join {
        kind: JoinKind,
        left: usize,
        right: usize,
        /// A column of `left` and one of `right`. Without a key, every pair
        /// is a candidate.
        key: Option<(usize, usize)>,
        /// The condition, with `equal`, `terms` and the filter of `program`
        /// over the columns of the output.
        equal: Vec<(usize, usize)>,
        terms: Vec<Predicate<Atom<usize, Operand>>>,
        program: Option<usize>,
    },
    /// Drops the rows that do not have equal values, NULL equals nothing.
    Equal {
        input: usize,
        equal: Vec<(usize, usize)>,
    },
    /// The output is the keys, the row count, then the metrics.
    Aggregate {
        input: usize,
        keys: Vec<usize>,
        metrics: Vec<Metric>,
    },
    Map {
        input: usize,
        columns: Vec<usize>,
    },
    Distinct {
        input: usize,
    },
    /// The first row in the order of the sink for each value of the columns at
    /// `keys`.
    First {
        input: usize,
        keys: Vec<usize>,
    },
    /// The output is the columns of the input, then the values of the program,
    /// whose filter can drop the row.
    Compute {
        input: usize,
        program: usize,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Cell {
    Column(usize),
    Null,
    /// The number of the arm of a UNION ALL.
    Arm(i64),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct SortColumn {
    pub column: usize,
    pub descending: bool,
    pub nulls_first: bool,
    /// The values of the column can be of any class.
    pub computed: bool,
}

/// Names the first columns of the last node and orders its rows. The columns
/// after the named ones serve only the order.
#[derive(Debug, PartialEq, Eq)]
pub(super) struct Sink {
    pub names: Vec<String>,
    pub order: Vec<SortColumn>,
    /// The terms of the statement. The terms after them only give each row its
    /// own place among rows that are tied in the statement.
    pub ties: usize,
    pub window: Option<Window>,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) struct Plan {
    pub sources: Vec<Relation>,
    pub nodes: Vec<Node>,
    pub programs: Vec<Program>,
    pub sink: Sink,
}

/// What gives the rows of a source.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum Relation {
    Table(Source),
    Query(Box<Nested>),
}

impl Relation {
    /// The number of its columns.
    pub(super) fn width(&self) -> usize {
        match self {
            Self::Table(source) => source.required.len(),
            Self::Query(nested) => nested.kinds.len(),
        }
    }
}

/// A query as a source. The last node of its plan gives its rows.
#[derive(Debug, PartialEq, Eq)]
pub(super) struct Nested {
    /// The kind of each column, `None` if it can be of any class.
    pub kinds: Vec<Option<Kind>>,
    /// The columns that come from a sum of reals.
    pub approximate: Vec<bool>,
    pub plan: Plan,
}

impl Plan {
    /// Appends a node and returns its index.
    pub(super) fn push(&mut self, node: Node) -> usize {
        self.nodes.push(node);
        self.nodes.len().saturating_sub(1)
    }
}
