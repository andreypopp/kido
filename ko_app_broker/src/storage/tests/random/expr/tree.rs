//! An expression tree and what a walk of it tells.

use super::{ExprQuery, Feature};
use crate::storage::sql::Scalar;
use crate::storage::tests::random::query::{Column, FIELDS, Operand, Ty};

#[derive(Debug, Clone, PartialEq)]
pub(in crate::storage::tests::random) enum Expr {
    Column(Column),
    Value(Operand),
    /// A literal in a spelling that no value gives.
    Literal(&'static str),
    /// A prefix operator: `-`, `+` or `NOT `.
    Unary(&'static str, Box<Expr>),
    /// `IS NULL` or `IS NOT NULL`.
    Postfix(Box<Expr>, &'static str),
    Binary(Box<Expr>, &'static str, Box<Expr>),
    /// The flag negates.
    Between(bool, Box<Expr>, Box<Expr>, Box<Expr>),
    In(bool, Box<Expr>, Vec<Expr>),
    /// `LIKE` or `GLOB`, with an optional `ESCAPE`.
    Like(&'static str, Box<Expr>, Box<Expr>, Option<Box<Expr>>),
    Case(Option<Box<Expr>>, Vec<(Expr, Expr)>, Option<Box<Expr>>),
    Cast(Box<Expr>, &'static str),
    /// A query over `json_each` of the row: its text, in which `{n}` is value n.
    List(&'static str, Vec<Expr>),
    Call(&'static str, Vec<Expr>),
    Aggregate {
        name: &'static str,
        distinct: bool,
        /// `None` for `COUNT(*)`.
        arg: Option<Box<Expr>>,
        filter: Option<Box<Expr>>,
    },
}

pub(super) const COMPARISONS: [&str; 8] = ["=", "==", "!=", "<>", "<", "<=", ">", ">="];

pub(super) const JSON: [&str; 9] = [
    "json",
    "json_object",
    "json_array",
    "json_extract",
    "->",
    "->>",
    "json_type",
    "json_array_length",
    "json_valid",
];

const DATES: [&str; 6] = [
    "date",
    "time",
    "datetime",
    "julianday",
    "strftime",
    "unixepoch",
];

impl Expr {
    pub(super) fn children(&self) -> Vec<&Expr> {
        match self {
            Expr::Column(_) | Expr::Value(_) | Expr::Literal(_) => Vec::new(),
            Expr::Unary(_, a) | Expr::Postfix(a, _) | Expr::Cast(a, _) => vec![a],
            Expr::Binary(a, _, b) => vec![a, b],
            Expr::Between(_, a, b, c) => vec![a, b, c],
            Expr::In(_, a, list) => std::iter::once(&**a).chain(list).collect(),
            Expr::Like(_, a, b, escape) => [Some(a), Some(b), escape.as_ref()]
                .into_iter()
                .flatten()
                .map(|e| &**e)
                .collect(),
            Expr::Case(base, arms, last) => base
                .as_deref()
                .into_iter()
                .chain(arms.iter().flat_map(|(when, then)| [when, then]))
                .chain(last.as_deref())
                .collect(),
            Expr::Call(_, args) | Expr::List(_, args) => args.iter().collect(),
            Expr::Aggregate { arg, filter, .. } => {
                [arg, filter].into_iter().flatten().map(|e| &**e).collect()
            }
        }
    }

    fn children_mut(&mut self) -> Vec<&mut Expr> {
        match self {
            Expr::Column(_) | Expr::Value(_) | Expr::Literal(_) => Vec::new(),
            Expr::Unary(_, a) | Expr::Postfix(a, _) | Expr::Cast(a, _) => vec![a],
            Expr::Binary(a, _, b) => vec![a, b],
            Expr::Between(_, a, b, c) => vec![a, b, c],
            Expr::In(_, a, list) => std::iter::once(&mut **a).chain(list).collect(),
            Expr::Like(_, a, b, escape) => [Some(a), Some(b), escape.as_mut()]
                .into_iter()
                .flatten()
                .map(|e| &mut **e)
                .collect(),
            Expr::Case(base, arms, last) => base
                .as_deref_mut()
                .into_iter()
                .chain(arms.iter_mut().flat_map(|(when, then)| [when, then]))
                .chain(last.as_deref_mut())
                .collect(),
            Expr::Call(_, args) | Expr::List(_, args) => args.iter_mut().collect(),
            Expr::Aggregate { arg, filter, .. } => [arg, filter]
                .into_iter()
                .flatten()
                .map(|e| &mut **e)
                .collect(),
        }
    }

    /// This tree with one node replaced by one of its children.
    pub(super) fn reductions(&self) -> Vec<Expr> {
        let mut all = Vec::new();
        for (at, child) in self.children().into_iter().enumerate() {
            all.push(child.clone());
            for smaller in child.reductions() {
                let mut copy = self.clone();
                *copy.children_mut()[at] = smaller;
                all.push(copy);
            }
        }
        all
    }

    pub(super) fn any(&self, found: &dyn Fn(&Expr) -> bool) -> bool {
        found(self) || self.children().iter().any(|child| child.any(found))
    }

    pub(super) fn aggregated(&self) -> bool {
        self.any(&|e| matches!(e, Expr::Aggregate { .. }))
    }

    pub(super) fn has_column(&self) -> bool {
        self.any(&|e| matches!(e, Expr::Column(_)))
    }

    /// Whether a column is read outside an aggregate and a group key.
    pub(super) fn bare(&self, group: &[Expr]) -> bool {
        match self {
            _ if group.contains(self) => false,
            // The key of a source in the group decides each of its columns.
            Expr::Column(c) => !group.contains(&ExprQuery::key(c.input)),
            Expr::Aggregate { .. } => false,
            _ => self.children().iter().any(|child| child.bare(group)),
        }
    }

    pub(super) fn features(
        &self,
        found: &mut std::collections::BTreeSet<Feature>,
        condition: bool,
    ) {
        let feature = match self {
            Expr::Column(_) if condition => Some(Feature::Logic),
            Expr::Column(_) | Expr::Value(_) | Expr::Literal(_) => None,
            Expr::List(..) => Some(Feature::List),
            e if is_call(e, &DATES) => Some(Feature::Date),
            e if is_call(e, &JSON) => Some(Feature::Json),
            Expr::Aggregate { distinct: true, .. } => Some(Feature::DistinctAggregate),
            Expr::Aggregate {
                filter: Some(_), ..
            } => Some(Feature::Filtered),
            Expr::Aggregate { arg: Some(arg), .. } if matches!(**arg, Expr::Case(..)) => {
                Some(Feature::Filtered)
            }
            Expr::Aggregate { .. } => None,
            Expr::Unary("NOT ", _) | Expr::Postfix(..) => Some(Feature::Logic),
            Expr::Binary(_, op, _) if ["AND", "OR", "IS", "IS NOT"].contains(op) => {
                Some(Feature::Logic)
            }
            _ => Some(Feature::Scalar),
        };
        found.extend(feature);
        if self.mixes() {
            found.insert(Feature::Mixed);
        }
        let logical = matches!(self, Expr::Unary("NOT ", _))
            || matches!(self, Expr::Binary(_, "AND" | "OR", _));
        for child in self.children() {
            child.features(found, logical);
        }
    }

    /// Whether the value can be an integer for one row and a real for another.
    pub(super) fn mixes(&self) -> bool {
        let real = |e: &Expr| match e {
            Expr::Column(c) => FIELDS[c.field].ty == Ty::Real,
            Expr::Value(v) => matches!(v.value, Scalar::Real(_)),
            Expr::Literal(t) => !t.starts_with("0x") && t.contains(['.', 'e']),
            _ => false,
        };
        let integer = |e: &Expr| match e {
            Expr::Column(c) => matches!(FIELDS[c.field].ty, Ty::Int | Ty::Bool),
            Expr::Value(v) => matches!(v.value, Scalar::Integer(_)),
            Expr::Literal(t) => t.starts_with("0x") || !t.contains(['.', 'e']),
            _ => false,
        };
        let results: Vec<&Expr> = match self {
            Expr::Call("coalesce" | "ifnull", args) => args.iter().collect(),
            Expr::Call("iif", args) => args.iter().skip(1).collect(),
            Expr::Case(_, arms, last) => arms
                .iter()
                .map(|(_, then)| then)
                .chain(last.as_deref())
                .collect(),
            _ => return false,
        };
        results.iter().any(|e| real(e)) && results.iter().any(|e| integer(e))
    }
}

/// Whether the value has an affinity, as a column of `json_each` does.
pub(super) fn typed(expr: &Expr) -> bool {
    matches!(expr, Expr::Cast(..))
        || matches!(expr, Expr::List(sql, _)
            if ["(SELECT value FROM", "(SELECT key FROM", "(SELECT type FROM", "(SELECT y.value FROM"]
                .iter()
                .any(|start| sql.starts_with(start)))
}

pub(super) fn is_call(expr: &Expr, names: &[&str]) -> bool {
    match expr {
        Expr::Call(name, _) | Expr::Binary(_, name, _) => names.contains(name),
        _ => false,
    }
}

/// Whether a value is of the kind that a comparison with `column` takes without
/// a conversion.
fn fits(column: Column, value: &Expr) -> bool {
    let Expr::Value(operand) = value else {
        return false;
    };
    matches!(
        (FIELDS[column.field].ty, &operand.value),
        (_, Scalar::Null)
            | (Ty::Int | Ty::Real, Scalar::Integer(_) | Scalar::Real(_))
            | (Ty::Bool, Scalar::Boolean(_))
            | (Ty::Text | Ty::Ref, Scalar::Text(_))
    )
}

/// A condition of the documented subset without expressions.
pub(super) fn plain_condition(expr: &Expr) -> bool {
    let term = |e: &Expr| match e {
        Expr::Column(c) => Some(*c),
        _ => None,
    };
    match expr {
        Expr::Binary(a, "AND" | "OR", b) => plain_condition(a) && plain_condition(b),
        Expr::Binary(a, op, b) => {
            COMPARISONS.contains(op) && term(a).is_some_and(|c| fits(c, b))
                || COMPARISONS.contains(op) && plain_aggregate(a) && matches!(**b, Expr::Value(_))
        }
        Expr::Postfix(a, "IS NULL" | "IS NOT NULL") => term(a).is_some() || plain_aggregate(a),
        Expr::In(false, a, list) => term(a).is_some_and(|c| list.iter().all(|v| fits(c, v))),
        _ => false,
    }
}

pub(super) fn plain_aggregate(expr: &Expr) -> bool {
    let Expr::Aggregate {
        name,
        distinct: false,
        filter: None,
        arg,
    } = expr
    else {
        return false;
    };
    arg.as_ref().is_none_or(|arg| {
        // A sum needs a number, and a minimum no boolean.
        matches!(**arg, Expr::Column(c) if match *name {
            "COUNT" => true,
            "MIN" | "MAX" => FIELDS[c.field].ty != Ty::Bool,
            _ => matches!(FIELDS[c.field].ty, Ty::Int | Ty::Real),
        })
    })
}

/// The number of the column that SQLite reads `expr` as, in ORDER BY.
pub(super) fn folded(expr: &Expr) -> Option<usize> {
    let number = |e: &Expr| match e {
        Expr::Value(Operand {
            value: Scalar::Integer(n),
            ..
        }) => usize::try_from(*n).ok(),
        _ => None,
    };
    match expr {
        Expr::Call("likely" | "unlikely" | "likelihood", args) => number(&args[0]),
        Expr::Postfix(a, "IS NOT NULL") if matches!(**a, Expr::Value(_)) => Some(1),
        _ => None,
    }
}

/// A constant that is no plain literal.
pub(super) fn constant_term(expr: &Expr) -> bool {
    !expr.has_column() && !expr.aggregated() && !matches!(expr, Expr::Value(_) | Expr::Literal(_))
}
