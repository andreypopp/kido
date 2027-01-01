//! A random query whose clauses hold expression trees, its SQL text and the plan
//! that the documented rules give it. Nothing here asks the planner.

use std::fmt::Write;

use super::query::{Column, Expected, FIELDS, ID, Reason, Ty};
use crate::storage::sql::{Scalar, Statement};

pub(super) mod generate;
mod rules;
mod text;
mod tree;

use text::{Names, Out};
pub(super) use tree::Expr;
use tree::{COMPARISONS, constant_term, folded, plain_aggregate, plain_condition, typed};

/// The stage of `plans/koapp-ivm-next.md` whose SQL has incremental plans: 0
/// for none, 1 for "expressions in each clause", 2 for joins too, 3 for
/// subqueries, derived tables and CTEs, 4 for compound queries too.
pub(super) const STAGE: u8 = 5;

/// The use of a computed value, which decides which kinds it may mix.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Checked {
    /// A group key, a `DISTINCT` column or the value of `COUNT(DISTINCT)`.
    Key,
    /// Of `MIN` or `MAX`.
    Extreme,
    /// Of `SUM`, `AVG` or `TOTAL`.
    Sum,
}

/// What a case uses of SQL, each form counted on its own.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum Feature {
    Scalar,
    Logic,
    Mixed,
    Date,
    Json,
    Filtered,
    DistinctAggregate,
    List,
}

#[derive(Debug, Clone, PartialEq)]
pub(super) struct Join {
    pub kind: JoinKind,
    pub table: usize,
    pub on: Option<Expr>,
    pub parens: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum JoinKind {
    Comma,
    Cross,
    Inner,
    Left,
    Right,
    Full,
}

impl JoinKind {
    pub(super) fn outer(self) -> bool {
        matches!(self, Self::Left | Self::Right | Self::Full)
    }
}

impl Join {
    /// One equality of two columns of one kind, which is all that stage 1 runs.
    fn equality(&self) -> bool {
        matches!(&self.on, Some(Expr::Binary(a, "=", b)) if match (&**a, &**b) {
            (Expr::Column(a), Expr::Column(b)) =>
                FIELDS[a.field].ty.kind() == FIELDS[b.field].ty.kind(),
            _ => false,
        })
    }
}

#[derive(Debug, Clone, PartialEq)]
pub(super) struct Order {
    pub expr: Expr,
    pub descending: bool,
    pub nulls_first: Option<bool>,
    /// Name the output that is this expression, if there is one.
    pub by_alias: bool,
    /// `COLLATE NOCASE`.
    pub nocase: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub(super) struct ExprQuery {
    pub distinct: bool,
    /// Aliases with the word `AS`.
    pub with_as: bool,
    /// Name an output by its number in ORDER BY and GROUP BY.
    pub numbered: bool,
    /// Columns without their input outside of the outputs and ORDER BY.
    pub bare: bool,
    /// Columns of the outputs in another spelling than elsewhere.
    pub quoted: bool,
    /// Output names that are names of columns.
    pub renamed: bool,
    /// Parameters as `$n`.
    pub dollars: bool,
    pub items: Vec<Expr>,
    pub from: usize,
    pub joins: Vec<Join>,
    pub filter: Option<Expr>,
    pub group: Vec<Expr>,
    pub having: Option<Expr>,
    pub order: Vec<Order>,
    /// The limit and the offset.
    pub window: Option<(usize, Option<usize>)>,
}

#[derive(Clone, Copy, PartialEq)]
enum Text {
    Watch,
    Full,
    Identity,
}

impl ExprQuery {
    /// A query of these sources and no other clause.
    pub(super) fn shape(from: usize, joins: Vec<Join>) -> Self {
        ExprQuery {
            distinct: false,
            with_as: true,
            numbered: false,
            bare: false,
            quoted: false,
            renamed: false,
            dollars: false,
            items: Vec::new(),
            from,
            joins,
            filter: None,
            group: Vec::new(),
            having: None,
            order: Vec::new(),
            window: None,
        }
    }

    /// The name of output `at`.
    fn alias(&self, at: usize) -> String {
        if self.renamed && at < FIELDS.len() {
            FIELDS[(at * 3 + 1) % FIELDS.len()].name.to_owned()
        } else {
            format!("x{at}")
        }
    }

    /// Whether a join can give the columns of `input` as NULL for no row.
    pub(super) fn padded(&self, input: usize) -> bool {
        let own = |join: &Join| matches!(join.kind, JoinKind::Left | JoinKind::Full);
        input > 0 && own(&self.joins[input - 1])
            || self.joins[input..]
                .iter()
                .any(|join| matches!(join.kind, JoinKind::Right | JoinKind::Full))
    }

    pub(super) fn grouped(&self) -> bool {
        !self.group.is_empty() || self.items.iter().any(Expr::aggregated)
    }

    pub(super) fn reads(&self) -> Vec<usize> {
        std::iter::once(self.from)
            .chain(self.joins.iter().map(|join| join.table))
            .collect()
    }

    pub(super) fn key(input: usize) -> Expr {
        Expr::Column(Column { input, field: ID })
    }

    /// The expression that gives the sort value of a term.
    fn sorted_by<'a>(&'a self, order: &'a Order) -> &'a Expr {
        folded(&order.expr)
            .and_then(|n| self.items.get(n.wrapping_sub(1)))
            .unwrap_or(&order.expr)
    }

    pub(super) fn total(&self) -> bool {
        let ordered = |expr: &Expr| {
            self.order
                .iter()
                .any(|o| !o.nocase && self.sorted_by(o) == expr)
        };
        if self.grouped() {
            return self.group.iter().all(ordered);
        }
        if self.distinct {
            return self.items.iter().all(ordered);
        }
        if let [join] = self.joins.as_slice()
            && !matches!(join.kind, JoinKind::Right | JoinKind::Full)
            && let Some(Expr::Binary(prior, "=", new)) = &join.on
        {
            let (left, right) = (Self::key(0), Self::key(1));
            let inner = join.kind != JoinKind::Left;
            if ordered(&left) && **new == right || inner && ordered(&right) && **prior == left {
                return true;
            }
        }
        (0..=self.joins.len()).all(|input| ordered(&Self::key(input)))
    }

    /// The terms that give a tied row its one place, as "Tied rows" says.
    pub(super) fn hidden(&self) -> Vec<Expr> {
        if self.total() {
            return Vec::new();
        }
        let mut terms = if self.grouped() {
            self.group.clone()
        } else if self.distinct {
            self.items.clone()
        } else {
            (0..=self.joins.len()).map(Self::key).collect()
        };
        terms.retain(|term| !self.order.iter().any(|o| o.expr == *term));
        terms
    }

    fn exprs(&self) -> impl Iterator<Item = &Expr> {
        self.items
            .iter()
            .chain(self.joins.iter().filter_map(|join| join.on.as_ref()))
            .chain(&self.filter)
            .chain(&self.group)
            .chain(&self.having)
            .chain(self.order.iter().map(|o| &o.expr))
    }

    pub(super) fn features(&self) -> std::collections::BTreeSet<Feature> {
        let mut found = std::collections::BTreeSet::new();
        for expr in self.exprs() {
            let condition =
                self.filter.as_ref() == Some(expr) || self.having.as_ref() == Some(expr);
            expr.features(&mut found, condition);
        }
        found
    }

    /// The distinct aggregates of the select list.
    pub(super) fn distinct_aggregates(&self) -> Vec<&Expr> {
        self.items
            .iter()
            .filter(|e| matches!(e, Expr::Aggregate { distinct: true, .. }))
            .collect()
    }

    /// A query of the present rows that reach the aggregates.
    pub(super) fn rows_of(&self, expr: &Expr) -> Statement {
        let mut out = Out::new();
        out.sql.push_str("SELECT ");
        out.expr(expr);
        // The group, for a sum that holds in each group.
        for (at, key) in self.group.iter().enumerate() {
            write!(out.sql, ", ").unwrap();
            out.expr(key);
            write!(out.sql, " AS g{at}").unwrap();
        }
        self.from(&mut out);
        self.filter(&mut out);
        out.finish()
    }

    /// `rows_of` with the rows that no result holds: a plan can compute
    /// `expr` with each row of its one source, or before `WHERE`.
    pub(super) fn all_rows_of(&self, expr: &Expr) -> Statement {
        let reads = |input| expr.any(&|e| matches!(e, Expr::Column(c) if c.input == input));
        let inputs: Vec<usize> = (0..=self.joins.len()).filter(|&i| reads(i)).collect();
        let mut out = Out::new();
        out.sql.push_str("SELECT ");
        out.expr(expr);
        match inputs.as_slice() {
            &[input] if !self.padded(input) => {
                let table = self.reads()[input];
                write!(out.sql, " FROM \"s{table}.t\" AS a{input}").unwrap();
            }
            _ => self.from(&mut out),
        }
        out.finish()
    }

    /// For each group, the number of different values of a distinct aggregate.
    pub(super) fn distinct_counts(&self, aggregate: &Expr) -> Statement {
        let mut out = Out::new();
        let mut count = aggregate.clone();
        let named = ExprQuery {
            numbered: false,
            ..self.clone()
        };
        if let Expr::Aggregate { name, .. } = &mut count {
            *name = "COUNT";
        }
        out.sql.push_str("SELECT ");
        out.expr(&count);
        // Two columns of a watch cannot have one name.
        out.sql.push_str(" AS c");
        for (at, expr) in self.group.iter().enumerate() {
            out.sql.push_str(", ");
            out.expr(expr);
            write!(out.sql, " AS g{at}").unwrap();
        }
        self.from(&mut out);
        self.filter(&mut out);
        named.group(&mut out);
        out.finish()
    }

    pub(super) fn statement(&self) -> Statement {
        self.text(Text::Watch)
    }

    pub(super) fn full(&self) -> Statement {
        self.text(Text::Full)
    }

    pub(super) fn identity(&self) -> Statement {
        self.text(Text::Identity)
    }

    fn from(&self, out: &mut Out) {
        write!(out.sql, " FROM \"s{}.t\" AS a0", self.from).unwrap();
        for (at, join) in self.joins.iter().enumerate() {
            let word = match join.kind {
                JoinKind::Comma => ",",
                JoinKind::Cross => " CROSS JOIN",
                JoinKind::Inner if join.parens => " INNER JOIN",
                JoinKind::Inner => " JOIN",
                JoinKind::Left if join.parens => " LEFT OUTER JOIN",
                JoinKind::Left => " LEFT JOIN",
                JoinKind::Right => " RIGHT JOIN",
                JoinKind::Full if join.parens => " FULL OUTER JOIN",
                JoinKind::Full => " FULL JOIN",
            };
            write!(out.sql, "{word} \"s{}.t\" AS a{}", join.table, at + 1).unwrap();
            let Some(on) = &join.on else {
                continue;
            };
            out.sql.push_str(" ON ");
            // Often without parentheses around the whole condition.
            match on {
                Expr::Binary(a, op, b) if !join.parens => {
                    out.expr(a);
                    out.part(&format!(" {op} "), b);
                }
                on => out.expr(on),
            }
        }
    }

    fn filter(&self, out: &mut Out) {
        if let Some(filter) = &self.filter {
            out.sql.push_str(" WHERE ");
            out.expr(filter);
        }
    }

    fn group(&self, out: &mut Out) {
        for (at, expr) in self.group.iter().enumerate() {
            out.sql.push_str(if at == 0 { " GROUP BY " } else { ", " });
            match self.items.iter().position(|item| item == expr) {
                Some(item) if self.numbered => write!(out.sql, "{}", item + 1).unwrap(),
                _ => out.expr(expr),
            }
        }
    }

    fn text(&self, kind: Text) -> Statement {
        let mut out = Out::new();
        out.numbered = self.dollars;
        out.sql.push_str("SELECT ");
        if self.quoted {
            out.names = Names::Quoted;
        }
        if self.distinct {
            out.sql.push_str("DISTINCT ");
        }
        for (at, item) in self.items.iter().enumerate() {
            if at > 0 {
                out.sql.push_str(", ");
            }
            out.expr(item);
            let word = if self.with_as { " AS" } else { "" };
            write!(out.sql, "{word} {}", self.alias(at)).unwrap();
        }
        let hidden = if kind == Text::Identity {
            self.hidden()
        } else {
            Vec::new()
        };
        out.names = Names::Qualified;
        if kind != Text::Watch {
            for (at, order) in self.order.iter().enumerate() {
                out.sql.push_str(", ");
                out.expr(self.sorted_by(order));
                write!(out.sql, " AS o{at}").unwrap();
            }
            for (at, expr) in hidden.iter().enumerate() {
                out.sql.push_str(", ");
                out.expr(expr);
                write!(out.sql, " AS h{at}").unwrap();
            }
        }
        self.from(&mut out);
        if self.bare && self.joins.is_empty() {
            out.names = Names::Bare;
        }
        self.filter(&mut out);
        self.group(&mut out);
        if let Some(having) = &self.having {
            out.sql.push_str(" HAVING ");
            out.expr(having);
        }
        // A bare name alone would name an output.
        out.names = Names::Qualified;
        for (at, order) in self.order.iter().enumerate() {
            out.sql.push_str(if at == 0 { " ORDER BY " } else { ", " });
            let alias = self.items.iter().position(|item| *item == order.expr);
            match alias.filter(|_| order.by_alias) {
                Some(alias) if self.numbered => write!(out.sql, "{}", alias + 1).unwrap(),
                Some(alias) => out.sql.push_str(&self.alias(alias)),
                None => out.expr(&order.expr),
            }
            if order.nocase {
                out.sql.push_str(" COLLATE NOCASE");
            }
            if order.descending {
                out.sql.push_str(" DESC");
            }
            if let Some(first) = order.nulls_first {
                out.sql
                    .push_str(if first { " NULLS FIRST" } else { " NULLS LAST" });
            }
        }
        for at in 0..hidden.len() {
            let first = at == 0 && self.order.is_empty();
            out.sql.push_str(if first { " ORDER BY " } else { ", " });
            write!(out.sql, "h{at}").unwrap();
        }
        if kind == Text::Watch
            && let Some((limit, offset)) = self.window
        {
            write!(out.sql, " LIMIT {limit}").unwrap();
            if let Some(offset) = offset {
                write!(out.sql, " OFFSET {offset}").unwrap();
            }
        }
        out.finish()
    }

    fn valid(&self) -> bool {
        let group = &self.group;
        let joined =
            |e: &Expr| !e.any(&|e| matches!(e, Expr::Column(c) if c.input > self.joins.len()));
        !self.items.is_empty()
            && self.exprs().all(joined)
            // A number names a column of the result.
            && group
                .iter()
                .chain(self.order.iter().map(|o| &o.expr))
                .all(|e| !matches!(e, Expr::Value(v) if matches!(v.value, Scalar::Integer(_))))
            && (!self.grouped()
                || !self
                    .items
                    .iter()
                    .chain(&self.having)
                    .chain(self.order.iter().map(|o| &o.expr))
                    .any(|e| e.bare(group)))
            && (!self.distinct || self.order.iter().all(|o| self.items.contains(&o.expr)))
    }

    /// Smaller trees of the same query.
    pub(super) fn simpler(&self) -> Vec<ExprQuery> {
        let mut all = Vec::new();
        let mut edit = |change: &dyn Fn(&mut ExprQuery)| {
            let mut next = self.clone();
            change(&mut next);
            if next != *self && next.valid() {
                all.push(next);
            }
        };
        edit(&|q| q.window = None);
        edit(&|q| q.filter = None);
        edit(&|q| q.having = None);
        edit(&|q| q.distinct = false);
        edit(&|q| {
            q.joins.pop();
        });
        for at in 0..self.joins.len() {
            edit(&|q| q.joins[at].on = None);
            edit(&|q| q.joins[at].kind = JoinKind::Inner);
        }
        for at in 0..self.order.len() {
            edit(&|q| {
                q.order.remove(at);
            });
        }
        for at in 0..self.items.len() {
            edit(&|q| {
                q.items.remove(at);
            });
        }
        for at in 0..self.group.len() {
            edit(&|q| {
                q.group.remove(at);
            });
        }
        for (slot, expr) in self.exprs().enumerate() {
            for smaller in expr.reductions() {
                // A group key and its uses change together.
                let old = expr.clone();
                edit(&|q| q.replace(slot, &old, &smaller));
            }
        }
        all
    }

    fn replace(&mut self, slot: usize, old: &Expr, new: &Expr) {
        let grouped = self.group.contains(old);
        let slots = self
            .items
            .iter_mut()
            .chain(self.joins.iter_mut().filter_map(|join| join.on.as_mut()))
            .chain(&mut self.filter)
            .chain(&mut self.group)
            .chain(&mut self.having)
            .chain(self.order.iter_mut().map(|o| &mut o.expr));
        for (at, expr) in slots.enumerate() {
            if at == slot || grouped && expr == old {
                *expr = new.clone();
            }
        }
    }
}
