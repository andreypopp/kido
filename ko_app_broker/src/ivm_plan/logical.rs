//! A query as nodes in topological order. A column is its position in the output
//! row of its node.

use super::{Atom, Extreme, JoinKind, Kind, Operand, Predicate, Source, Window, scalar::Affinity};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Type {
    pub affinity: Affinity,
    /// `None` when it is not known statically.
    pub kind: Option<Kind>,
    pub nullable: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Metric {
    Count(usize),
    Sum(usize),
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
    pub window: Option<Window>,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) struct Plan {
    pub sources: Vec<Source>,
    pub nodes: Vec<(Node, Vec<Type>)>,
    pub sink: Sink,
}

impl Plan {
    /// Appends a node and returns its index.
    pub(super) fn push(&mut self, node: Node, columns: Vec<Type>) -> usize {
        self.nodes.push((node, columns));
        self.nodes.len().saturating_sub(1)
    }

    pub(super) fn columns(&self, node: usize) -> Option<&[Type]> {
        self.nodes.get(node).map(|(_, columns)| columns.as_slice())
    }
}
