//! Random queries with subqueries, derived tables and CTEs, as text with the
//! plan that the documented rules give it. Nothing here asks the planner.

use std::collections::BTreeSet;

use super::data::Rng;
use super::expr::STAGE;
use super::query::{Expected, Reason, TABLES};
use crate::storage::sql::Statement;

/// The columns of each derived table, also of a table. `id` is not one of
/// `Distinct`.
const COLUMNS: [&str; 5] = ["k", "ko", "i", "io", "s"];

#[derive(Debug, Clone, PartialEq)]
enum Source {
    Table(usize),
    /// Its own primary key is selected, or only a part of the identity.
    Plain {
        table: usize,
        id: bool,
    },
    Grouped(usize),
    Distinct(usize),
    Joined(usize, usize),
    Over(Box<Source>),
}

impl Source {
    fn has_id(&self) -> bool {
        match self {
            Source::Distinct(_) => false,
            Source::Plain { id, .. } => *id,
            Source::Over(inner) => inner.has_id(),
            _ => true,
        }
    }

    /// The columns that are its identity, and whether the text selects them.
    fn keys(&self) -> Vec<(&'static str, bool)> {
        match self {
            Source::Table(_) | Source::Grouped(_) => vec![("id", true)],
            Source::Plain { id: true, .. } => vec![("id", true)],
            Source::Plain { id: false, .. } => vec![("hk", false)],
            Source::Distinct(_) => COLUMNS.iter().map(|&c| (c, true)).collect(),
            Source::Joined(..) => vec![("id", true), ("id2", true)],
            Source::Over(inner) => inner.keys(),
        }
    }

    fn sql(&self, identity: bool) -> String {
        let columns = COLUMNS.join(", ");
        match self {
            Source::Table(table) => format!("\"s{table}.t\""),
            Source::Plain { table, id } => {
                let key = match (id, identity) {
                    (true, _) => "id, ",
                    (false, true) => "id AS hk, ",
                    (false, false) => "",
                };
                format!("(SELECT {key}{columns} FROM \"s{table}.t\")")
            }
            Source::Grouped(table) => format!(
                "(SELECT k AS id, k, MIN(ko) AS ko, COUNT(*) AS i, SUM(io) AS io, MAX(s) AS s \
                 FROM \"s{table}.t\" GROUP BY k)"
            ),
            Source::Distinct(table) => {
                format!("(SELECT DISTINCT {columns} FROM \"s{table}.t\")")
            }
            Source::Joined(table, other) => format!(
                "(SELECT x.id, y.id AS id2, x.k, y.ko, x.i, y.io, x.s FROM \"s{table}.t\" AS x \
                 JOIN \"s{other}.t\" AS y ON y.id = x.k)"
            ),
            Source::Over(inner) => {
                let mut names: Vec<&str> = COLUMNS.to_vec();
                names.extend(
                    inner
                        .keys()
                        .iter()
                        .filter(|key| !COLUMNS.contains(&key.0) && (key.1 || identity))
                        .map(|key| key.0),
                );
                let names = names.join(", ");
                format!(
                    "(SELECT {names} FROM {} AS z WHERE z.i IS NOT 2)",
                    inner.sql(identity)
                )
            }
        }
    }
}

/// An expression of the query, the form that it counts for, and why it sends
/// the query to SQLite.
#[derive(Debug, Clone, PartialEq)]
struct Part {
    text: String,
    form: &'static str,
    refused: Option<&'static str>,
}

fn plain(text: &str) -> Part {
    Part {
        text: text.to_owned(),
        form: "column",
        refused: None,
    }
}

#[derive(Debug, Clone, PartialEq)]
pub(super) struct Nested {
    /// The sources with these positions are CTEs.
    with: bool,
    sources: Vec<Source>,
    /// The position in `sources` of each input `a0`, `a1`; twice is one CTE
    /// used twice.
    inputs: Vec<usize>,
    left: bool,
    grouped: bool,
    outputs: Vec<Part>,
    filter: Vec<Part>,
    order: Vec<(Part, bool)>,
    window: Option<(usize, usize)>,
}

#[derive(Clone, Copy, PartialEq)]
enum Text {
    Watch,
    Full,
    Identity,
}

impl Nested {
    /// The terms that make a row of the outer query its own.
    fn identity_terms(&self) -> Vec<(String, bool)> {
        if self.grouped {
            return vec![("a0.k".to_owned(), true)];
        }
        self.inputs
            .iter()
            .enumerate()
            .flat_map(|(at, &source)| {
                self.sources[source]
                    .keys()
                    .into_iter()
                    .map(move |(key, shown)| (format!("a{at}.{key}"), shown))
            })
            .collect()
    }

    pub(super) fn hidden(&self) -> Vec<String> {
        self.identity_terms()
            .into_iter()
            .map(|term| term.0)
            .filter(|term| !self.order.iter().any(|o| o.0.text == *term))
            .collect()
    }

    pub(super) fn total(&self) -> bool {
        self.hidden().is_empty()
    }

    pub(super) fn sorted(&self) -> usize {
        self.order.len()
    }

    pub(super) fn window(&self) -> (usize, Option<usize>) {
        self.window
            .map_or((0, None), |(limit, offset)| (offset, Some(limit)))
    }

    fn parts(&self) -> impl Iterator<Item = &Part> {
        self.outputs
            .iter()
            .chain(&self.filter)
            .chain(self.order.iter().map(|o| &o.0))
    }

    pub(super) fn forms(&self) -> BTreeSet<String> {
        let mut forms: BTreeSet<String> = self.parts().map(|p| p.form.to_owned()).collect();
        for source in &self.sources {
            let name = format!("{source:?}");
            let kind = name.split(['(', ' ']).next().unwrap_or_default();
            forms.insert(format!("source {kind}"));
        }
        if self.with {
            forms.insert("cte".to_owned());
        }
        forms
    }

    pub(super) fn expected(&self) -> Expected {
        if STAGE < 3 {
            Expected::Sqlite(Reason::Never("nested queries, before stage 3"))
        } else if let Some(why) = self.parts().find_map(|p| p.refused) {
            Expected::Sqlite(Reason::Never(why))
        } else {
            Expected::Incremental
        }
    }

    fn text(&self, kind: Text) -> Statement {
        let identity = kind == Text::Identity;
        let mut sql = String::new();
        if self.with {
            let tables: Vec<String> = self
                .sources
                .iter()
                .enumerate()
                .filter(|(_, source)| !matches!(source, Source::Table(_)))
                .map(|(at, source)| format!("d{at} AS {}", source.sql(identity)))
                .collect();
            if !tables.is_empty() {
                sql = format!("WITH {} ", tables.join(", "));
            }
        }
        let mut outputs: Vec<String> = self
            .outputs
            .iter()
            .enumerate()
            .map(|(at, part)| format!("{} AS x{at}", part.text))
            .collect();
        let hidden = if identity { self.hidden() } else { Vec::new() };
        if kind != Text::Watch {
            let sorted = self.order.iter().enumerate();
            outputs.extend(sorted.map(|(at, o)| format!("{} AS o{at}", o.0.text)));
            let kept = hidden.iter().enumerate();
            outputs.extend(kept.map(|(at, term)| format!("{term} AS h{at}")));
        }
        sql += &format!("SELECT {}", outputs.join(", "));
        for (at, &source) in self.inputs.iter().enumerate() {
            let from = match &self.sources[source] {
                table @ Source::Table(_) => table.sql(identity),
                _ if self.with => format!("d{source}"),
                derived => derived.sql(identity),
            };
            sql += &match at {
                0 => format!(" FROM {from} AS a0"),
                _ if self.left => format!(" LEFT JOIN {from} AS a{at} ON a{at}.id = a0.k"),
                _ => format!(" JOIN {from} AS a{at} ON a{at}.id = a0.k"),
            };
        }
        for (at, part) in self.filter.iter().enumerate() {
            let word = if at == 0 { " WHERE" } else { " AND" };
            sql += &format!("{word} ({})", part.text);
        }
        if self.grouped {
            sql += " GROUP BY a0.k";
        }
        let terms: Vec<String> = self
            .order
            .iter()
            .map(|(part, desc)| format!("{}{}", part.text, if *desc { " DESC" } else { "" }))
            .chain((0..hidden.len()).map(|at| format!("h{at}")))
            .collect();
        if !terms.is_empty() {
            sql += &format!(" ORDER BY {}", terms.join(", "));
        }
        if kind == Text::Watch
            && let Some((limit, offset)) = self.window
        {
            sql += &format!(" LIMIT {limit} OFFSET {offset}");
        }
        Statement {
            sql,
            params: Vec::new(),
        }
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

    pub(super) fn reads(&self) -> Vec<usize> {
        let sql = self.statement().sql;
        (0..TABLES)
            .filter(|table| sql.contains(&format!("\"s{table}.t\"")))
            .collect()
    }

    pub(super) fn simpler(&self) -> Vec<Nested> {
        let mut all = Vec::new();
        let mut edit = |change: &dyn Fn(&mut Nested)| {
            let mut next = self.clone();
            change(&mut next);
            if next != *self && !next.outputs.is_empty() {
                all.push(next);
            }
        };
        edit(&|q| q.window = None);
        edit(&|q| q.with = false);
        for at in 0..self.filter.len() {
            edit(&|q| {
                q.filter.remove(at);
            });
        }
        for at in 0..self.order.len() {
            edit(&|q| {
                q.order.remove(at);
            });
        }
        for at in 0..self.outputs.len() {
            edit(&|q| {
                q.outputs.remove(at);
            });
        }
        all
    }
}

fn pick<'a>(rng: &mut Rng, values: &[&'a str]) -> &'a str {
    values[rng.below(values.len())]
}

fn source(rng: &mut Rng, depth: usize) -> Source {
    let table = rng.below(TABLES);
    match rng.below(12) {
        0..=3 => Source::Table(table),
        4 | 5 => Source::Plain {
            table,
            id: rng.chance(60),
        },
        6 | 7 => Source::Grouped(table),
        8 => Source::Distinct(table),
        9 => Source::Joined(table, rng.below(TABLES)),
        _ if depth < 2 => Source::Over(Box::new(source(rng, depth + 1))),
        _ => Source::Grouped(table),
    }
}

/// A subquery as a value, and whether it is a truth value.
fn subquery(rng: &mut Rng, has_id: bool) -> (Part, bool) {
    let table = format!("\"s{}.t\"", rng.below(TABLES));
    // Sometimes the inner name hides the outer one, without a correlation.
    let hides = rng.chance(8);
    let q = if hides { "a0" } else { "q" };
    let mut refused = None;
    let mut terms = Vec::new();
    if !hides {
        let correlation = match rng.below(12) {
            0..=3 if has_id => Some(("k", "id")),
            4 | 5 => Some(("ko", "ko")),
            6 | 7 => Some(("id", "k")),
            8 => {
                refused = Some("another correlation");
                terms.push("q.i > a0.i".to_owned());
                None
            }
            9 => None,
            _ => Some(("k", "k")),
        };
        if let Some((inner, outer)) = correlation {
            terms.push(format!("q.{inner} = a0.{outer}"));
        }
    }
    if rng.chance(30) {
        // `> 5` leaves no row.
        let extra = pick(rng, &["i > 0", "s = 'a'", "io IS NULL", "i > 5", "b"]);
        terms.push(format!("{q}.{extra}"));
    }
    let condition = if terms.is_empty() {
        String::new()
    } else {
        format!(" WHERE {}", terms.join(" AND "))
    };
    let from = format!("FROM {table} AS {q}{condition}");
    let not = if rng.chance(45) { "NOT " } else { "" };
    let (text, form, truth) = match rng.below(12) {
        0..=2 => (format!("{not}EXISTS (SELECT 1 {from})"), "exists", true),
        3..=5 => {
            let (outer, inner) = [
                ("id", "k"),
                ("k", "id"),
                ("ko", "ko"),
                ("ko", "id"),
                ("i", "io"),
                ("io", "i"),
                ("io", "io"),
            ][rng.below(7)];
            let outer = if outer == "id" && !has_id { "k" } else { outer };
            let mut left = format!("a0.{outer}");
            if rng.chance(6) {
                left = format!("+{left}");
                refused = Some("IN without two plain columns");
            }
            (
                format!("{left} {not}IN (SELECT {q}.{inner} {from})"),
                "in",
                true,
            )
        }
        6..=8 => {
            let aggregate = pick(
                rng,
                &[
                    "COUNT(*)",
                    "COUNT(q.io)",
                    "COUNT(DISTINCT q.io)",
                    "SUM(q.io)",
                    "coalesce(SUM(q.io), 0)",
                    "MIN(q.i)",
                    "MAX(q.s)",
                    "TOTAL(q.io)",
                ],
            )
            .replace("q.", &format!("{q}."));
            (
                format!("(SELECT {aggregate} {from})"),
                "scalar aggregate",
                false,
            )
        }
        9 => {
            let text = format!("(SELECT {q}.s FROM {table} AS {q} WHERE {q}.id = a0.k)");
            refused = None;
            (text, "scalar by key", false)
        }
        10 => {
            let column = pick(rng, &["s", "i", "ko"]);
            let desc = if rng.chance(50) { " DESC" } else { "" };
            let text =
                format!("(SELECT {q}.{column} {from} ORDER BY {q}.i{desc}, {q}.s, {q}.id LIMIT 1)");
            (text, "scalar first", false)
        }
        _ => {
            let (text, why) = match rng.below(3) {
                0 => (
                    format!("(SELECT COUNT(*) {from} GROUP BY {q}.k ORDER BY 1 LIMIT 1)"),
                    "a scalar subquery with GROUP BY",
                ),
                1 => (
                    format!("EXISTS (SELECT COUNT(*) {from})"),
                    "EXISTS over an aggregate",
                ),
                _ => (
                    format!("(SELECT {q}.s FROM {table} AS {q} WHERE {q}.id = a0.k LIMIT 1)"),
                    "LIMIT 1 without ORDER BY",
                ),
            };
            refused = Some(why);
            (text, "refused", why.starts_with("EXISTS"))
        }
    };
    let part = Part {
        text,
        form,
        refused,
    };
    (part, truth)
}

/// A subquery alone or inside of an expression.
fn value(rng: &mut Rng, has_id: bool) -> Part {
    let (mut part, truth) = subquery(rng, has_id);
    if rng.chance(30) {
        let text = &part.text;
        part.text = match (truth, rng.below(3)) {
            (true, 0) => format!("CASE WHEN {text} THEN a0.i END"),
            (true, _) => format!("coalesce({text}, FALSE) OR a0.i > 0"),
            (false, 0) => format!("coalesce({text}, 0)"),
            (false, 1) => format!("{text} IS NULL"),
            (false, _) => format!("a0.i || '-' || {text}"),
        };
    }
    part
}

pub(super) fn generate(rng: &mut Rng) -> Nested {
    let mut sources = vec![source(rng, 0)];
    let mut inputs = vec![0];
    if rng.chance(30) {
        let second = if rng.chance(30) {
            sources[0].clone()
        } else {
            source(rng, 0)
        };
        // One source twice is one CTE used twice.
        if second.has_id() {
            let at = if second == sources[0] {
                0
            } else {
                sources.push(second);
                1
            };
            inputs.push(at);
        }
    }
    let has_id = sources[0].has_id();
    let grouped = rng.chance(12);
    let mut outputs = Vec::new();
    let mut filter = Vec::new();
    let mut order = Vec::new();
    if grouped {
        outputs = vec![plain("a0.k"), plain("COUNT(*)"), plain("SUM(a0.io)")];
    } else {
        if has_id {
            outputs.push(plain("a0.id"));
        }
        for at in 0..inputs.len() {
            let column = pick(rng, &COLUMNS);
            outputs.push(plain(&format!("a{at}.{column}")));
        }
        for _ in 0..rng.below(3) {
            outputs.push(value(rng, has_id));
        }
        if rng.chance(55) {
            let (part, truth) = subquery(rng, has_id);
            filter.push(if truth {
                part
            } else {
                let test = pick(rng, &["IS NULL", "IS NOT NULL", "> 0", "= 0"]);
                Part {
                    text: format!("{} {test}", part.text),
                    ..part
                }
            });
        }
        if rng.chance(15) {
            order.push((value(rng, has_id), rng.chance(40)));
        } else if rng.chance(30) {
            let column = pick(rng, &COLUMNS);
            order.push((plain(&format!("a0.{column}")), rng.chance(40)));
        }
    }
    let mut query = Nested {
        with: rng.chance(35),
        sources,
        inputs,
        left: rng.chance(50),
        grouped,
        outputs,
        filter,
        order,
        window: None,
    };
    if rng.chance(75) {
        for (term, shown) in query.identity_terms() {
            if shown && !query.order.iter().any(|o| o.0.text == term) {
                query.order.push((plain(&term), false));
            }
        }
    }
    if rng.chance(if query.order.is_empty() { 3 } else { 25 }) {
        query.window = Some((1 + rng.below(5), rng.below(3)));
    }
    query
}
