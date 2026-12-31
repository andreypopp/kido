//! The query of a case: a tree of the first profiles, an expression tree or a
//! statement written by hand.

use super::compound::Compound;
use super::concat::Concat;
use super::expr::ExprQuery;
use super::nested::Nested;
use super::query::{Expected, Query, Reason};
use super::reduce;
use super::single::Single;
use super::ties::Asked;
use super::unnest::Unnest;
use super::using::Using;
use super::window::Windows;
use super::written::{UNDECIDED, Written};
use crate::storage::sql::{Scalar, Statement};

#[derive(Debug, Clone, PartialEq)]
pub(super) enum Watched {
    Tree(Box<Query>),
    Expr(Box<ExprQuery>),
    Written(&'static Written),
    Nested(Box<Nested>),
    Using(Box<Using>),
    Compound(Box<Compound>),
    Single(Box<Single>),
    Windows(Box<Windows>),
    Unnest(Box<Unnest>),
    Concat(Box<Concat>),
}

impl Watched {
    pub(super) fn tree(&self) -> Option<&Query> {
        match self {
            Watched::Tree(query) => Some(query),
            _ => None,
        }
    }

    pub(super) fn statement(&self) -> Statement {
        match self {
            Watched::Concat(query) => query.statement(),
            Watched::Unnest(query) => query.statement(),
            Watched::Tree(query) => query.statement(),
            Watched::Expr(query) => query.statement(),
            Watched::Written(query) => query.statement(),
            Watched::Nested(query) => query.statement(),
            Watched::Using(query) => query.statement(),
            Watched::Compound(query) => query.statement(),
            Watched::Single(query) => query.statement(),
            Watched::Windows(query) => query.statement(),
        }
    }

    /// The statement without the window, with the sort values at the end.
    pub(super) fn full(&self) -> Statement {
        match self {
            Watched::Concat(query) => query.full(),
            Watched::Unnest(query) => query.full(),
            Watched::Tree(query) => query.full(),
            Watched::Expr(query) => query.full(),
            Watched::Written(query) => query.full(),
            Watched::Nested(query) => query.full(),
            Watched::Using(query) => query.full(),
            Watched::Compound(query) => query.full(),
            Watched::Single(query) => query.full(),
            Watched::Windows(query) => query.full(),
        }
    }

    /// `full` with the hidden values, in the one order of the rows.
    pub(super) fn identity(&self) -> Statement {
        match self {
            Watched::Concat(query) => query.full(),
            Watched::Unnest(query) => query.identity(),
            Watched::Tree(query) => query.identity(),
            Watched::Expr(query) => query.identity(),
            Watched::Written(query) => query.full(),
            Watched::Nested(query) => query.identity(),
            Watched::Using(query) => query.identity(),
            Watched::Compound(query) => query.identity(),
            Watched::Single(query) => query.full(),
            Watched::Windows(query) => query.full(),
        }
    }

    /// The number of hidden values of `identity`.
    pub(super) fn hidden_count(&self) -> usize {
        match self {
            Watched::Concat(_) => 0,
            Watched::Unnest(query) => query.hidden_count(),
            Watched::Tree(query) => query.hidden_count(),
            Watched::Expr(query) => query.hidden().len(),
            Watched::Written(_) => 0,
            Watched::Nested(query) => query.hidden().len(),
            Watched::Using(query) => query.hidden().len(),
            Watched::Compound(query) => query.hidden_count(),
            Watched::Single(_) | Watched::Windows(_) => 0,
        }
    }

    /// How many of the first hidden values can change while their row stays.
    pub(super) fn moving_count(&self) -> usize {
        match self {
            Watched::Nested(query) => query.moving().len(),
            _ => 0,
        }
    }

    /// Whether a source has a LIMIT.
    pub(super) fn limited(&self) -> bool {
        matches!(self, Watched::Nested(query) if query.probe().is_some())
    }

    /// The number of sort values.
    pub(super) fn sorted(&self) -> usize {
        match self {
            Watched::Concat(_) => 0,
            Watched::Unnest(query) => query.sorted(),
            Watched::Tree(query) => query.order.len(),
            Watched::Expr(query) => query.order.len(),
            Watched::Written(query) => query.sorted(),
            Watched::Nested(query) => query.sorted(),
            Watched::Using(query) => query.sorted(),
            Watched::Compound(query) => query.sorted(),
            Watched::Single(query) => query.sorted(),
            Watched::Windows(query) => query.sorted(),
        }
    }

    pub(super) fn window(&self) -> (usize, Option<usize>) {
        match self {
            Watched::Concat(_) => (0, None),
            Watched::Unnest(query) => query.window(),
            Watched::Tree(query) => {
                let number = |operand: &super::query::Operand| match operand.value {
                    Scalar::Integer(value) => usize::try_from(value).unwrap(),
                    _ => unreachable!(),
                };
                let window = query.window.as_ref();
                (
                    window.and_then(|w| w.offset.as_ref()).map_or(0, number),
                    window.map(|w| number(&w.limit)),
                )
            }
            Watched::Expr(query) => (
                query.window.and_then(|w| w.1).unwrap_or(0),
                query.window.map(|w| w.0),
            ),
            Watched::Written(query) => (query.window.map_or(0, |w| w.1), query.window.map(|w| w.0)),
            Watched::Nested(query) => query.window(),
            Watched::Using(query) => query.window(),
            Watched::Compound(query) => query.window(),
            Watched::Single(_) => (0, None),
            Watched::Windows(query) => query.window(),
        }
    }

    pub(super) fn total(&self) -> bool {
        match self {
            Watched::Concat(_) => false,
            Watched::Unnest(_) => false,
            Watched::Tree(query) => query.total(),
            Watched::Expr(query) => query.total(),
            Watched::Written(_) => true,
            Watched::Nested(query) => query.total(),
            Watched::Using(query) => query.total(),
            Watched::Compound(query) => query.total(),
            Watched::Single(_) => true,
            // Another peer's value can give a version the oracle does not see.
            Watched::Windows(query) => !query.ties().iter().any(|tie| tie.0.planned),
        }
    }

    /// Whether a window order can have ties that SQLite numbers on its own.
    pub(super) fn tied(&self) -> bool {
        match self {
            // Members that tie in an aggregate can have any order in SQLite.
            Watched::Concat(_) => true,
            Watched::Written(query) => query.tied.is_some(),
            Watched::Nested(query) => query.limited(),
            Watched::Windows(query) => query.tied(),
            _ => false,
        }
    }

    pub(super) fn probe(&self) -> Option<Statement> {
        match self {
            Watched::Nested(query) => query.probe(),
            _ => None,
        }
    }

    pub(super) fn tie_probe(&self) -> Option<Statement> {
        match self {
            Watched::Windows(query) => Some(query.tie_probe()),
            _ => None,
        }
    }

    pub(super) fn ties(&self) -> Vec<Asked> {
        match self {
            Watched::Windows(query) => query.ties(),
            _ => Vec::new(),
        }
    }

    /// `nul` says that a text of the case can have a NUL.
    pub(super) fn either(&self, nul: bool) -> bool {
        match self {
            Watched::Concat(query) => query.either(),
            // The order of texts with a NUL differs, and the plan is left.
            Watched::Expr(query) => nul && query.order.iter().any(|o| o.nocase),
            Watched::Written(query) => query.either(),
            Watched::Single(query) => query.either(),
            Watched::Unnest(query) => query.either(),
            Watched::Tree(_)
            | Watched::Nested(_)
            | Watched::Using(_)
            | Watched::Compound(_)
            | Watched::Windows(_) => false,
        }
    }

    pub(super) fn expected(&self) -> Expected {
        match self {
            Watched::Concat(query) => query.expected(),
            Watched::Unnest(query) => query.expected(),
            Watched::Tree(query) => query.expected(),
            Watched::Expr(query) => query.expected(),
            Watched::Written(query) => query.expected(),
            Watched::Nested(query) => query.expected(),
            Watched::Using(query) => query.expected(),
            Watched::Compound(query) => query.expected(),
            Watched::Single(query) => query.expected(),
            Watched::Windows(query) => query.expected(),
        }
    }

    /// The outputs of which SQL does not decide the value, on SQLite.
    pub(super) fn skipped(&self) -> u64 {
        match self {
            Watched::Concat(_) => 0,
            Watched::Unnest(_) => 0,
            Watched::Written(query) => query.skipped,
            Watched::Expr(query) => query.undecided_outputs(),
            Watched::Nested(query) => query.undecided_outputs(),
            Watched::Using(query) => query.undecided_outputs(),
            Watched::Compound(_) => 0,
            Watched::Single(query) => query.skipped(),
            Watched::Windows(_) => 0,
            Watched::Tree(_) => 0,
        }
    }

    /// Whether a plan would give wrong rows, so that it is a failure.
    pub(super) fn strict(&self) -> bool {
        matches!(
            self.expected(),
            Expected::Sqlite(Reason::Undecided | Reason::Never(UNDECIDED))
        )
    }

    pub(super) fn reads(&self) -> Vec<usize> {
        match self {
            Watched::Concat(query) => query.reads(),
            Watched::Unnest(query) => query.reads(),
            Watched::Tree(query) => query.reads(),
            Watched::Expr(query) => query.reads(),
            Watched::Written(query) => query.reads(),
            Watched::Nested(query) => query.reads(),
            Watched::Using(query) => query.reads(),
            Watched::Compound(query) => query.reads(),
            Watched::Single(query) => query.reads(),
            Watched::Windows(query) => query.reads(),
        }
    }

    pub(super) fn simpler(&self) -> Vec<Watched> {
        match self {
            Watched::Concat(query) => query
                .simpler()
                .into_iter()
                .map(|q| Watched::Concat(Box::new(q)))
                .collect(),
            Watched::Tree(query) => reduce::simpler(query)
                .into_iter()
                .map(|q| Watched::Tree(Box::new(q)))
                .collect(),
            Watched::Expr(query) => query
                .simpler()
                .into_iter()
                .map(|q| Watched::Expr(Box::new(q)))
                .collect(),
            Watched::Written(_) => Vec::new(),
            Watched::Unnest(query) => query
                .simpler()
                .into_iter()
                .map(|q| Watched::Unnest(Box::new(q)))
                .collect(),
            Watched::Compound(query) => query
                .simpler()
                .into_iter()
                .map(|q| Watched::Compound(Box::new(q)))
                .collect(),
            Watched::Single(query) => query
                .simpler()
                .into_iter()
                .map(|q| Watched::Single(Box::new(q)))
                .collect(),
            Watched::Windows(query) => query
                .simpler()
                .into_iter()
                .map(|q| Watched::Windows(Box::new(q)))
                .collect(),
            Watched::Using(query) => query
                .simpler()
                .into_iter()
                .map(|q| Watched::Using(Box::new(q)))
                .collect(),
            Watched::Nested(query) => query
                .simpler()
                .into_iter()
                .map(|q| Watched::Nested(Box::new(q)))
                .collect(),
        }
    }
}
