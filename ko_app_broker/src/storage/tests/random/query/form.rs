//! The forms that SQLite serves today: each adds one of them to a query tree.

use std::fmt::Write;

use super::{ID, Predicate, Query, Text};
use crate::storage::tests::random::expr::STAGE;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(in crate::storage::tests::random) enum Shape {
    Expression,
    Case,
    Date,
    Window,
    DistinctAggregate,
    Derived,
    Cte,
    Compound,
    Exists,
    InSelect,
    JsonEach,
    Using,
    Natural,
    OuterJoin,
    /// A value of the row with an affinity, as an output of a derived table or
    /// a CTE that the query compares with the other type.
    Affinity,
}

impl Shape {
    /// Whether the query with this form is valid and has one result.
    pub(super) fn fits(self, query: &Query) -> bool {
        match self {
            Shape::Expression | Shape::Case | Shape::Date | Shape::Window => {
                !query.grouped() && !query.distinct
            }
            Shape::DistinctAggregate => query.grouped(),
            // The joined table has the names that `*` would give twice.
            Shape::JsonEach
            | Shape::Using
            | Shape::Natural
            | Shape::OuterJoin
            | Shape::Affinity => !query.star(),
            Shape::Derived | Shape::Cte | Shape::Compound | Shape::Exists | Shape::InSelect => true,
        }
    }

    /// Whether the form keeps a total order total.
    pub(super) fn keeps_rows_apart(self) -> bool {
        !matches!(
            self,
            Shape::Compound | Shape::Using | Shape::Natural | Shape::OuterJoin | Shape::JsonEach
        )
    }

    pub(super) const ALL: [Shape; 15] = [
        Shape::Expression,
        Shape::Case,
        Shape::Date,
        Shape::Window,
        Shape::DistinctAggregate,
        Shape::Derived,
        Shape::Cte,
        Shape::Compound,
        Shape::Exists,
        Shape::InSelect,
        Shape::JsonEach,
        Shape::Using,
        Shape::Natural,
        Shape::OuterJoin,
        Shape::Affinity,
    ];
}

#[derive(Debug, Clone, PartialEq)]
pub(in crate::storage::tests::random) struct Form {
    pub shape: Shape,
    /// The table that the form reads, if it reads one more.
    pub table: usize,
    pub variant: usize,
    pub number: usize,
    /// The filter of the second arm of a compound.
    pub arm: Option<Predicate>,
}

impl Form {
    /// Whether the form is only an expression, which a plan takes.
    pub(super) fn planned(&self) -> bool {
        match self.shape {
            Shape::Expression | Shape::Case | Shape::Date => true,
            // The first is `COUNT(DISTINCT)`.
            Shape::DistinctAggregate => self.variant.is_multiple_of(3),
            Shape::OuterJoin => STAGE >= 2,
            // The second is `IN` over `json_each` in WHERE.
            Shape::JsonEach => self.variant % 2 == 1,
            _ => false,
        }
    }

    pub(in crate::storage::tests::random) fn reads(&self) -> Option<usize> {
        matches!(
            self.shape,
            Shape::Exists | Shape::InSelect | Shape::Using | Shape::Natural | Shape::OuterJoin
        )
        .then_some(self.table)
    }
}

impl Text<'_> {
    fn form(&self, shape: Shape) -> Option<(usize, usize, usize)> {
        let form = self.query.form.as_ref().filter(|f| f.shape == shape)?;
        Some((form.table, form.variant, form.number))
    }

    /// The first input with the output `v` of an `Affinity` form, and the other
    /// type to compare it with.
    fn affinity(&self) -> Option<(String, String)> {
        let (_, variant, n) = self.form(Shape::Affinity)?;
        let (value, other) = match variant % 3 {
            0 => (
                "(SELECT CAST(count(*) AS TEXT) FROM json_each(json_array(t.i, t.io)))",
                (n % 3).to_string(),
            ),
            1 => (
                "(SELECT value FROM json_each(json_array(t.i)))",
                "CAST(t0.i AS TEXT)".into(),
            ),
            _ => ("CAST(t.i AS TEXT)", (n % 3).to_string()),
        };
        let from = self.query.from;
        Some((
            format!("SELECT *, {value} AS v FROM \"s{from}.t\" AS t"),
            other.replace("t0.", "a0."),
        ))
    }

    pub(super) fn with(&mut self) {
        if let Some((inner, _)) = self.affinity()
            && self.form(Shape::Affinity).is_some_and(|f| f.1 % 2 == 0)
        {
            write!(self.sql, "WITH c AS ({inner}) ").unwrap();
        }
        if let Some((_, _, n)) = self.form(Shape::Cte) {
            let from = self.query.from;
            write!(
                self.sql,
                "WITH c AS (SELECT * FROM \"s{from}.t\" WHERE i <> {n}) "
            )
            .unwrap();
        }
    }

    /// The source of the first input.
    pub(super) fn source(&mut self) {
        let from = self.query.from;
        if let Some((inner, _)) = self.affinity() {
            if self.form(Shape::Affinity).is_some_and(|f| f.1 % 2 == 0) {
                self.sql.push('c');
            } else {
                write!(self.sql, "({inner})").unwrap();
            }
        } else if self.form(Shape::Cte).is_some() {
            self.sql.push('c');
        } else if let Some((_, variant, n)) = self.form(Shape::Derived) {
            let inner = match variant % 3 {
                0 => String::new(),
                1 => format!(" WHERE i <> {n}"),
                // A window needs a total order to have one result.
                _ => format!(" ORDER BY io DESC, s, id LIMIT {}", n + 3),
            };
            write!(self.sql, "(SELECT * FROM \"s{from}.t\"{inner})").unwrap();
        } else {
            write!(self.sql, "\"s{from}.t\"").unwrap();
        }
    }

    /// One more output, under the name `e`.
    pub(super) fn item(&mut self) {
        let text = if let Some((_, variant, n)) = self.form(Shape::Expression) {
            match variant % 5 {
                0 => format!("a0.i * 2 + {n}"),
                1 => "upper(a0.s) || a0.so".into(),
                2 => "coalesce(a0.io, a0.i)".into(),
                3 => "abs(a0.r)".into(),
                _ => "length(a0.so)".into(),
            }
        } else if let Some((_, _, n)) = self.form(Shape::Case) {
            format!("CASE WHEN a0.i > {n} THEN a0.s WHEN a0.bo THEN a0.so ELSE 'x' END")
        } else if self.form(Shape::Date).is_some() {
            "date('2024-02-27', a0.i || ' days')".into()
        } else if let Some((_, variant, _)) = self.form(Shape::Window) {
            let ids: Vec<String> = (0..=self.query.joins.len())
                .map(|input| format!("a{input}.id"))
                .collect();
            let ids = ids.join(", ");
            match variant % 3 {
                0 => format!("row_number() OVER (ORDER BY {ids})"),
                1 => "sum(a0.i) OVER (PARTITION BY a0.bo)".into(),
                _ => format!("lag(a0.s) OVER (ORDER BY {ids})"),
            }
        } else if let Some((_, variant, _)) = self.form(Shape::DistinctAggregate) {
            [
                "COUNT(DISTINCT a0.so)",
                "SUM(DISTINCT a0.i)",
                "AVG(DISTINCT a0.r)",
            ][variant % 3]
                .into()
        } else {
            return;
        };
        write!(self.sql, ", {text} AS e").unwrap();
    }

    pub(super) fn join_form(&mut self) {
        let text = if let Some((table, variant, _)) = self.form(Shape::Using) {
            let left = if variant % 2 == 0 { "" } else { " LEFT" };
            format!("{left} JOIN \"s{table}.t\" AS u USING (id)")
        } else if let Some((table, variant, _)) = self.form(Shape::Natural) {
            let left = if variant % 2 == 0 { "" } else { " LEFT" };
            format!(" NATURAL{left} JOIN (SELECT id FROM \"s{table}.t\") AS u")
        } else if let Some((table, variant, _)) = self.form(Shape::OuterJoin) {
            let side = if variant % 2 == 0 { "RIGHT" } else { "FULL" };
            // Under the name of an input, for its key in the identity.
            let u = self.query.joins.len() + 1;
            format!(" {side} JOIN \"s{table}.t\" AS a{u} ON a{u}.k = a{}.id", ID)
        } else if let Some((_, variant, n)) = self.form(Shape::JsonEach)
            && variant % 2 == 0
        {
            format!(" JOIN json_each('[0, 1, 1, {n}]') AS j ON j.value = a0.i")
        } else {
            return;
        };
        self.sql.push_str(&text);
    }

    pub(super) fn condition(&self) -> Option<String> {
        if let Some((_, other)) = self.affinity() {
            Some(format!("a0.v = {other}"))
        } else if let Some((table, variant, n)) = self.form(Shape::Exists) {
            let not = if variant % 2 == 0 { "" } else { "NOT " };
            Some(format!(
                "{not}EXISTS (SELECT 1 FROM \"s{table}.t\" AS e WHERE e.k = a0.id AND e.i <> {n})"
            ))
        } else if let Some((table, variant, n)) = self.form(Shape::InSelect) {
            let (field, not) = (["id", "s", "i", "r"][variant % 4], ["", "NOT "][n % 2]);
            Some(format!(
                "a0.{field} {not}IN (SELECT e.{field} FROM \"s{table}.t\" AS e WHERE e.b)"
            ))
        } else if let Some((_, variant, n)) = self.form(Shape::JsonEach)
            && variant % 2 == 1
        {
            Some(format!("a0.i IN (SELECT value FROM json_each('[{n}, 2]'))"))
        } else {
            None
        }
    }

    /// The statement up to its window.
    pub(super) fn body(&mut self, keys: bool) {
        let query = self.query;
        self.with();
        let all = query.compound_all() == Some(true);
        self.arm = all.then_some(0);
        self.head(keys, query.filter.as_ref());
        if let Some(form) = &query.form
            && form.shape == Shape::Compound
        {
            self.sql
                .push_str([" UNION ", " UNION ALL ", " INTERSECT ", " EXCEPT "][form.variant % 4]);
            self.arm = all.then_some(1);
            self.head(keys, form.arm.as_ref());
            if self.hidden && all {
                let names: Vec<String> = (0..query.hidden_count())
                    .map(|at| format!("h{at}"))
                    .collect();
                self.sql.push_str(" ORDER BY ");
                self.sql.push_str(&names.join(", "));
            }
        }
    }
}
