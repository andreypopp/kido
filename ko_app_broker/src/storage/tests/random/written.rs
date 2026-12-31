//! Statements written by hand, each with a total order and the plan that the
//! documented rules give it. Later stages add statements here.

use std::sync::LazyLock;

use super::data::Domain;
use super::expr::STAGE;
use super::query::{Expected, Reason};
use crate::storage::sql::{Scalar, Statement};

#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) enum Plan {
    /// In the subset without expressions.
    Today,
    /// Needs stage 11, "expressions in each clause".
    Expressions,
    /// Needs stage 2, joins.
    Joins,
    /// Needs stage 3, derived tables, CTEs and subqueries.
    Nested,
    /// The rules do not say.
    Either,
    Never(&'static str),
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) enum Param {
    I(i64),
    T(&'static str),
    Null,
}

#[derive(Debug, PartialEq)]
pub(super) struct Written {
    /// A `WITH` clause before `SELECT`, or nothing.
    pub with: &'static str,
    select: &'static str,
    /// From `FROM` to `HAVING`, without the word `FROM`.
    from: &'static str,
    /// Each term of ORDER BY, and the expression that has its value.
    order: &'static [(&'static str, &'static str)],
    /// The limit and the offset.
    pub window: Option<(usize, usize)>,
    params: &'static [Param],
    pub domain: Domain,
    plan: Plan,
    /// The outputs of which SQL does not decide the value.
    pub skipped: u64,
}

impl Written {
    pub(super) fn sorted(&self) -> usize {
        self.order.len()
    }

    pub(super) fn expected(&self) -> Expected {
        match self.plan {
            Plan::Today => Expected::Incremental,
            Plan::Expressions | Plan::Either if STAGE != 0 => Expected::Incremental,
            Plan::Expressions | Plan::Either => Expected::Sqlite(Reason::Expression),
            Plan::Joins if STAGE >= 2 => Expected::Incremental,
            Plan::Joins => Expected::Sqlite(Reason::On),
            Plan::Nested if STAGE >= 3 => Expected::Incremental,
            Plan::Nested => Expected::Sqlite(Reason::Never("nested queries, before stage 3")),
            Plan::Never(why) => Expected::Sqlite(Reason::Never(why)),
        }
    }

    /// Whether a view can have either plan.
    pub(super) fn either(&self) -> bool {
        self.plan == Plan::Either && STAGE != 0
    }

    pub(super) fn reads(&self) -> Vec<usize> {
        (0..super::query::TABLES)
            .filter(|table| {
                let name = format!("\"s{table}.t\"");
                self.from.contains(&name) || self.with.contains(&name)
            })
            .collect()
    }

    fn text(&self, values: bool) -> Statement {
        let mut sql = format!("{}SELECT {}", self.with, self.select);
        if values {
            for (at, order) in self.order.iter().enumerate() {
                sql += &format!(", {} AS o{at}", order.1);
            }
        }
        sql += &format!(" FROM {}", self.from);
        let terms: Vec<&str> = self.order.iter().map(|order| order.0).collect();
        sql += &format!(" ORDER BY {}", terms.join(", "));
        let params = self
            .params
            .iter()
            .map(|param| match *param {
                Param::I(n) => Scalar::Integer(n),
                Param::T(s) => Scalar::Text(s.to_owned()),
                Param::Null => Scalar::Null,
            })
            .collect();
        Statement { sql, params }
    }

    pub(super) fn statement(&self) -> Statement {
        let mut statement = self.text(false);
        if let Some((limit, offset)) = self.window {
            statement.sql += &format!(" LIMIT {limit} OFFSET {offset}");
        }
        statement
    }

    /// The statement without the window, with the sort values as more columns.
    pub(super) fn full(&self) -> Statement {
        self.text(true)
    }
}

/// The reason of a statement of which a plan would give wrong rows.
pub(super) const UNDECIDED: &str = "a column that no group key decides";

const ID: (&str, &str) = ("a0.id", "a0.id");
const ID1: (&str, &str) = ("a1.id", "a1.id");

const fn of(
    select: &'static str,
    from: &'static str,
    order: &'static [(&'static str, &'static str)],
    plan: Plan,
) -> Written {
    Written {
        with: "",
        select,
        from,
        order,
        window: None,
        params: &[],
        domain: Domain::Words,
        plan,
        skipped: 0,
    }
}

const fn window(mut query: Written, limit: usize, offset: usize) -> Written {
    query.window = Some((limit, offset));
    query
}

const fn params(mut query: Written, params: &'static [Param]) -> Written {
    query.params = params;
    query
}

/// SQLite takes the value of output `at` from any row of a group.
const fn unstable(mut query: Written, at: u32) -> Written {
    query.skipped = 1 << at;
    query
}

const fn over(mut query: Written, domain: Domain) -> Written {
    query.domain = domain;
    query
}

mod expressions;
mod joins;
mod nested;
mod using;

/// The statements of all stages, in the order of the stages.
pub(super) static WRITTEN: LazyLock<Vec<&'static Written>> = LazyLock::new(|| {
    expressions::STATEMENTS
        .iter()
        .chain(&joins::STATEMENTS)
        .chain(&nested::STATEMENTS)
        .chain(&using::STATEMENTS)
        .collect()
});
