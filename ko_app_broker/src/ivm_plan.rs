#![deny(clippy::indexing_slicing, clippy::arithmetic_side_effects)]

pub mod execute;
mod logical;
mod lower;
mod predicate;
mod resolve;
pub mod scalar;
mod syntax;
pub use predicate::{Atom, Comparison, Operand, Predicate, Test};

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SourceSpec {
    pub name: String,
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

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Plan {
    pub sources: Vec<Source>,
    pub joins: Vec<JoinSpec>,
    pub filters: Vec<Predicate<Atom<Column, Operand>>>,
    pub outputs: Vec<Output>,
    pub group_by: Vec<Column>,
    pub having: Vec<Predicate<Atom<Expr, Operand>>>,
    pub distinct: bool,
    pub order_by: Vec<Order>,
    pub window: Option<Window>,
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
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct JoinSpec {
    pub kind: JoinKind,
    pub prior: Column,
    pub new: Column,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Output {
    pub name: String,
    pub expr: Expr,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Extreme {
    Min,
    Max,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Expr {
    Column(Column),
    Count(Option<Column>),
    Sum(Column),
    Average(Column),
    Total(Column),
    Extreme(Extreme, Column),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Order {
    pub expr: Expr,
    pub descending: bool,
    pub nulls_first: bool,
}

pub fn compile(sql: &str, params: &[ParameterKind], sources: &[SourceSpec]) -> Option<Plan> {
    lower::lower(resolve::resolve(sql, params, sources)?)
}

#[cfg(test)]
mod tests;
