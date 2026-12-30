//! The smallest case that fails in the same way, printed as SQL.

use std::fmt::Write;

use super::query::{self, Query, Term};
use super::{Case, Kind, attempt};
use crate::storage::sql::Statement;

fn predicates(predicate: &query::Predicate) -> Vec<query::Predicate> {
    match predicate {
        query::Predicate::And(terms) | query::Predicate::Or(terms) => terms.clone(),
        _ => Vec::new(),
    }
}

/// Smaller trees of the same query.
pub(super) fn simpler(query: &Query) -> Vec<Query> {
    let mut all = Vec::new();
    let mut edit = |change: &dyn Fn(&mut Query)| {
        let mut next = query.clone();
        change(&mut next);
        if next != *query {
            all.push(next);
        }
    };
    edit(&|q| q.form = None);
    edit(&|q| q.window = None);
    edit(&|q| q.filter = None);
    edit(&|q| q.having = None);
    for part in query.filter.iter().flat_map(predicates) {
        edit(&|q| q.filter = Some(part.clone()));
    }
    for part in query.having.iter().flat_map(predicates) {
        edit(&|q| q.having = Some(part.clone()));
    }
    for at in 0..query.order.len() {
        edit(&|q| {
            q.order.remove(at);
        });
    }
    if query.items.len() > 1 {
        for at in 0..query.items.len() {
            edit(&|q| {
                q.items.remove(at);
            });
        }
    }
    edit(&|q| q.distinct = false);
    edit(&|q| q.numbered = false);
    if let Some(last) = query.joins.len().checked_sub(1) {
        // Without the join, if nothing else reads its input.
        let mut next = query.clone();
        next.joins.pop();
        let gone = |term: &Term| term.column().is_some_and(|c| c.input > last);
        let mentions =
            |p: &query::Predicate| format!("{p:?}").contains(&format!("input: {}", last + 1));
        if !next.outputs().iter().any(gone)
            && !next.order.iter().any(|o| gone(&o.term))
            && !next.group.iter().any(|c| c.input > last)
            && !next.filter.iter().chain(&next.having).any(mentions)
            && !next.items.contains(&query::Item::Star(Some(last + 1)))
        {
            all.push(next);
        }
    }
    all
}

/// A smaller case that fails in the same way.
pub(super) fn reduce(mut case: Case, kind: Kind) -> Case {
    let fails = |case: &Case| attempt(case, None).is_err_and(|f| f.kind == kind);
    loop {
        let mut changed = false;
        let alone = Case {
            second: None,
            ..case.clone()
        };
        if case.second.is_some() && fails(&alone) {
            case = alone;
            changed = true;
        }
        let mut at = 0;
        while at < case.commits.len() {
            let mut next = case.clone();
            next.commits.remove(at);
            if fails(&next) {
                case = next;
                changed = true;
            } else {
                at += 1;
            }
        }
        for commit in 0..case.commits.len() {
            let mut at = 0;
            while at < case.commits[commit].statements.len() {
                let mut next = case.clone();
                next.commits[commit].statements.remove(at);
                if fails(&next) {
                    case = next;
                    changed = true;
                } else {
                    at += 1;
                }
            }
        }
        let mut at = 0;
        while at < case.setup.len() {
            let mut next = case.clone();
            next.setup.remove(at);
            if fails(&next) {
                case = next;
                changed = true;
            } else {
                at += 1;
            }
        }
        if let Some(next) = case.query.simpler().into_iter().find_map(|query| {
            let next = Case {
                query,
                ..case.clone()
            };
            fails(&next).then_some(next)
        }) {
            case = next;
            changed = true;
        }
        if !changed {
            return case;
        }
    }
}

fn line(statement: &Statement) -> String {
    format!("{}  -- {:?}", statement.sql, statement.params)
}

pub(super) fn report(seed: u64, case: &Case) -> String {
    let mut out = String::new();
    let failure = attempt(case, None).expect_err("a reduced case fails");
    writeln!(out, "seed {seed}, {:?} path, {:?}", case.path, failure.kind).unwrap();
    for statement in &case.setup {
        writeln!(out, "setup: {}", line(statement)).unwrap();
    }
    writeln!(out, "watch: {}", line(&case.query.statement())).unwrap();
    if let Some(second) = &case.second {
        writeln!(out, "second watch: {}", line(&second.statement())).unwrap();
    }
    for (at, commit) in case.commits.iter().enumerate() {
        let rollback = if commit.rollback { " (rolls back)" } else { "" };
        writeln!(out, "commit {at}{rollback}:").unwrap();
        for statement in &commit.statements {
            writeln!(out, "  {}", line(statement)).unwrap();
        }
    }
    writeln!(out, "{}", failure.detail).unwrap();
    out
}
