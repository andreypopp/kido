//! Per-row scalar evaluation that SQLite does for the engine.

use std::error::Error;
use std::fmt;

use super::execute::Value;

/// The table alias of a replaced span: span n is written `"koapp_ivm"."vn"` and
/// has an [`Input`] with this alias and the name `vn`.
pub const ALIAS: &str = "koapp_ivm";

/// The aggregates that a subquery over `json_each` of a program can call.
pub const AGGREGATES: [&str; 10] = [
    "avg",
    "count",
    "group_concat",
    "json_group_array",
    "json_group_object",
    "max",
    "min",
    "string_agg",
    "sum",
    "total",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Affinity {
    Integer,
    Real,
    Text,
    /// A column of `json_each`: comparing it with a TEXT column converts nothing.
    Blob,
    None,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Input {
    pub alias: String,
    pub name: String,
    pub affinity: Affinity,
    pub subtype: Subtype,
}

/// What is known of the JSON subtype of a value that is read from a place that
/// is no table.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Subtype {
    /// It can have had one, which is now lost.
    Unknown,
    /// It never has one.
    Plain,
    /// It always has one. The text of the program reads it with `json()`.
    Json,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Parameters {
    /// In the order of the statement text: all expressions in order, then the filter.
    Positional(Vec<Value>),
    /// The number is the zero-based index of `$n` in the parameters of the query.
    Numbered(Vec<(usize, Value)>),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Program {
    pub expressions: Vec<String>,
    /// A program without expressions tests only its filter.
    pub filter: Option<String>,
    pub inputs: Vec<Input>,
    pub parameters: Parameters,
    /// The table function after the inputs in FROM. Such a program gives its
    /// rows with [`Scalars::rows`].
    pub table: Option<String>,
    /// The subqueries over `json_each` that the texts have.
    pub queries: usize,
}

#[derive(Debug)]
pub enum ScalarError {
    /// The caller discards the view and queries SQLite.
    Evaluation,
    /// The caller discards the view and queries SQLite.
    Budget,
    /// The caller propagates the error.
    Deadline,
    /// The caller propagates the error.
    Storage(Box<dyn Error + Send + Sync>),
}

impl fmt::Display for ScalarError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Evaluation => f.write_str("scalar evaluation failed"),
            Self::Budget => f.write_str("scalar budget exceeded"),
            Self::Deadline => f.write_str("scalar deadline exceeded"),
            Self::Storage(error) => write!(f, "scalar storage failed: {error}"),
        }
    }
}

impl Error for ScalarError {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        match self {
            Self::Storage(error) => Some(error.as_ref()),
            Self::Evaluation | Self::Budget | Self::Deadline => None,
        }
    }
}

pub trait Scalars: fmt::Debug {
    /// The calls from now on fail after this time.
    fn set_deadline(&mut self, deadline: std::time::Instant);

    /// The memory that the evaluator holds.
    fn retained_bytes(&self) -> usize;

    /// Evaluates `program` for one row. `args` follow the order of its inputs: a
    /// Bool is bound as integer 0 or 1, and a missed outer join is Null in every
    /// input of that source.
    ///
    /// Returns false when the filter excludes the row. On false or on an error,
    /// `out` is unchanged. Charges `budget` for the bytes of the results before
    /// it copies them.
    fn eval(
        &mut self,
        program: usize,
        args: &[&Value],
        budget: &mut usize,
        out: &mut Vec<Value>,
    ) -> Result<bool, ScalarError>;

    /// Gives each row of a program with a table function. Charges `budget` for
    /// each row before it copies it.
    fn rows(
        &mut self,
        program: usize,
        args: &[&Value],
        budget: &mut usize,
    ) -> Result<Vec<Vec<Value>>, ScalarError>;
}
