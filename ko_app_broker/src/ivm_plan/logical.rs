//! A query as nodes in topological order. A column is its position in the output
//! row of its node.

use crate::ivm::SetKind;
use std::rc::Rc;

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
    /// The members at the column, joined as the list of the aggregate node says.
    List(usize, usize),
    /// A sum of computed values, which can be integers and reals.
    Mixed(Fold, usize),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum ListKind {
    Concat,
    Array,
    Object,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum Separator<T> {
    Constant(Rc<str>),
    Value(T),
}

/// An aggregate that joins the texts of its members in order. `T` names a value
/// and `O` a term of the order.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Listing<T, O> {
    pub kind: ListKind,
    /// The members with equal order are one.
    pub distinct: bool,
    pub separator: Separator<T>,
    /// The terms of the aggregate, then those that tell each two rows apart.
    pub order: Vec<O>,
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
    pub queries: usize,
    /// As [`scalar::Program::table`].
    pub table: Option<String>,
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
        lists: Vec<Listing<usize, SortColumn>>,
    },
    Map {
        input: usize,
        columns: Vec<usize>,
    },
    /// The output is the columns of the input, then the values of the
    /// functions.
    Window {
        input: usize,
        window: Box<Windowing>,
    },
    Distinct {
        input: usize,
    },
    /// The rows that the window takes, in the order of the sink, for each
    /// value of the columns at `keys`.
    Limit {
        input: usize,
        keys: Vec<usize>,
        window: crate::ivm_plan::Window,
    },
    /// The output is the columns of the input, then the values of the program,
    /// whose filter can drop the row.
    Compute {
        input: usize,
        program: usize,
    },
}

/// A function and the positions of its arguments in an input row.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum WindowFunction {
    RowNumber,
    Rank,
    DenseRank,
    /// The value `offset` rows before, or after if negative, else that of the
    /// second argument.
    Lag {
        value: usize,
        offset: isize,
        other: Option<usize>,
    },
    First(usize),
    Last(usize),
    /// `None` counts the rows.
    Count(Option<usize>),
    Sum(usize),
    Average(usize),
    Total(usize),
    Min(usize),
    Max(usize),
}

impl WindowFunction {
    /// The columns that it reads.
    pub(super) fn arguments(self) -> impl Iterator<Item = usize> {
        let (first, second) = match self {
            Self::RowNumber | Self::Rank | Self::DenseRank => (None, None),
            Self::Lag { value, other, .. } => (Some(value), other),
            Self::Count(value) => (value, None),
            Self::First(value)
            | Self::Last(value)
            | Self::Sum(value)
            | Self::Average(value)
            | Self::Total(value)
            | Self::Min(value)
            | Self::Max(value) => (Some(value), None),
        };
        first.into_iter().chain(second)
    }
}

/// The functions of one window. The positions are of the columns of the input.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Windowing {
    pub partition: Vec<usize>,
    /// The terms of the window, then those that tell each two rows apart.
    pub order: Vec<SortColumn>,
    /// How many of them are of the window.
    pub peers: usize,
    /// The frame is the whole partition.
    pub whole: bool,
    pub functions: Vec<WindowFunction>,
    /// Whether the value of each function is from a sum of reals.
    pub inexact: Vec<bool>,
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
    /// The text to add at a byte of the statement, so that SQLite orders tied
    /// rows of a window as the plan does.
    pub inserts: Vec<(usize, String, bool)>,
}

/// What gives the rows of a source.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum Relation {
    Table(Source),
    Query(Box<Nested>),
    /// `json_each` or `json_tree` of the row before it. The program of the
    /// arguments gives its columns but the last, which is the ordinal.
    Each {
        program: usize,
        width: usize,
    },
}

impl Relation {
    /// The number of its columns.
    pub(super) fn width(&self) -> usize {
        match self {
            Self::Table(source) => source.required.len(),
            Self::Query(nested) => nested.kinds.len(),
            Self::Each { width, .. } => *width,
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
