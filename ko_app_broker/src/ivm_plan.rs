#![deny(clippy::indexing_slicing, clippy::arithmetic_side_effects)]

pub mod execute;
mod logical;
mod predicate;
mod resolve;
pub mod scalar;
mod syntax;
use crate::TableName;
pub use predicate::{Atom, Comparison, Operand, Predicate, Test};

/// The length of the longest text of SQLite.
pub const MAX_TEXT: usize = 16 * 1024 * 1024;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SourceSpec {
    pub name: TableName,
    pub columns: Vec<ColumnSpec>,
    pub primary_key: usize,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ColumnSpec {
    pub name: String,
    pub kind: Kind,
    pub nullable: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Text,
    Bool,
    Integer,
    Real,
}

/// The integers that every client of a watch can hold exactly.
pub(crate) const INTEGERS: std::ops::RangeInclusive<i64> =
    -9_007_199_254_740_991..=9_007_199_254_740_991;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ParameterKind {
    Null,
    Bool,
    Integer,
    Real,
    Text,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WindowValue {
    Constant(usize),
    Parameter(usize),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Window {
    pub limit: WindowValue,
    pub offset: WindowValue,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Source {
    pub schema: usize,
    pub required: Vec<usize>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Column {
    pub source: usize,
    pub index: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum JoinKind {
    Inner,
    Left,
    Right,
    Full,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Extreme {
    Min,
    Max,
}

#[cfg(test)]
mod tests;
