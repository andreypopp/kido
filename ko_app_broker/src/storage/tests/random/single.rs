//! Random queries of one row beside an aggregate or without `FROM`, sums of
//! reals that only the output reads, and groups by the key of a padded
//! derived table, with the plan that the documented rules give them. Nothing
//! here asks the planner.

use std::collections::BTreeSet;

use super::query::{Expected, Reason, TABLES};
use crate::storage::sql::{Scalar, Statement};

mod generate;

pub(super) use generate::generate;

pub(super) const EITHER: &str = "one parameter in two aggregates";

#[derive(Debug, Clone, PartialEq)]
pub(super) struct Single {
    with: String,
    outputs: Vec<String>,
    /// From `FROM` to `HAVING`, or nothing.
    rest: String,
    /// Each term of `ORDER BY`, and the expression that has its value.
    order: Vec<(String, String)>,
    params: Vec<i64>,
    /// Arms of `UNION ALL` after this one, which the oracle wraps.
    arms: String,
    refused: Option<&'static str>,
    /// The outputs of which SQL does not decide the value.
    skipped: u64,
    form: &'static str,
}

impl Single {
    fn text(&self, values: bool) -> Statement {
        let order: Vec<&str> = self.order.iter().map(|o| o.0.as_str()).collect();
        let order = if order.is_empty() {
            String::new()
        } else {
            format!(" ORDER BY {}", order.join(", "))
        };
        let added: String = self
            .order
            .iter()
            .enumerate()
            .filter(|_| values)
            .map(|(at, o)| format!(", {} AS o{at}", o.1))
            .collect();
        let outputs = self.outputs.join(", ");
        let Self {
            with, rest, arms, ..
        } = self;
        let sql = if !arms.is_empty() && values {
            // A compound takes no more columns, so a query around it does.
            format!("{with}SELECT *{added} FROM (SELECT {outputs}{rest}{arms}){order}")
        } else {
            format!("{with}SELECT {outputs}{added}{rest}{arms}{order}")
        };
        Statement {
            sql,
            params: self.params.iter().map(|&n| Scalar::Integer(n)).collect(),
        }
    }

    pub(super) fn statement(&self) -> Statement {
        self.text(false)
    }

    /// Each row is told apart by its values, so this is the identity too.
    pub(super) fn full(&self) -> Statement {
        self.text(true)
    }

    pub(super) fn sorted(&self) -> usize {
        self.order.len()
    }

    pub(super) fn skipped(&self) -> u64 {
        self.skipped
    }

    pub(super) fn reads(&self) -> Vec<usize> {
        let sql = self.statement().sql;
        (0..TABLES)
            .filter(|table| sql.contains(&format!("\"s{table}.t\"")))
            .collect()
    }

    pub(super) fn forms(&self) -> BTreeSet<String> {
        [self.form.to_owned()].into()
    }

    /// The product has a plan for this form also without a query that would
    /// refuse it, so either plan counts.
    pub(super) fn either(&self) -> bool {
        self.refused == Some(EITHER)
    }

    pub(super) fn expected(&self) -> Expected {
        match self.refused.filter(|_| !self.either()) {
            Some(why) => Expected::Sqlite(Reason::Never(why)),
            None => Expected::Incremental,
        }
    }

    pub(super) fn simpler(&self) -> Vec<Single> {
        let mut all = Vec::new();
        // An output that no term of `ORDER BY` names.
        for at in 0..self.outputs.len() {
            let name = self.outputs[at].rsplit(" AS ").next().unwrap_or_default();
            if self.outputs.len() > 1
                && self.arms.is_empty()
                && self.skipped == 0
                && self.order.iter().all(|o| o.0 != name && o.1 != name)
            {
                let mut next = self.clone();
                next.outputs.remove(at);
                all.push(next);
            }
        }
        all
    }
}
