//! A query as nodes in topological order. A column is its position in the output
//! row of its node.

use super::{Atom, Extreme, JoinKind, Operand, Predicate, Source, Window};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Metric {
    Count(usize),
    Sum(usize),
    Average(usize),
    Total(usize),
    Extreme(Extreme, usize),
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Node {
    Scan {
        source: usize,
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
        left_key: usize,
        right_key: usize,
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
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct SortColumn {
    pub column: usize,
    pub descending: bool,
    pub nulls_first: bool,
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
    pub sources: Vec<Source>,
    pub nodes: Vec<Node>,
    pub sink: Sink,
}

impl Plan {
    /// Appends a node and returns its index.
    pub(super) fn push(&mut self, node: Node) -> usize {
        self.nodes.push(node);
        self.nodes.len().saturating_sub(1)
    }
}
