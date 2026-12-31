//! Random queries with subqueries, derived tables and CTEs, as text with the
//! plan that the documented rules give it. Nothing here asks the planner.

use std::cell::RefCell;
use std::collections::BTreeSet;

use super::expr::STAGE;
use super::query::{Expected, Reason, TABLES};
use super::written::UNDECIDED;
use crate::storage::sql::{self, Scalar, Statement};

thread_local! {
    /// The keys of the rows that the first limited source showed last.
    static SHOWN: RefCell<Option<BTreeSet<String>>> = const { RefCell::new(None) };
}

/// Starts a run of a case.
pub(super) fn forget() {
    SHOWN.set(None);
}

/// Reads which rows the first limited source shows, and counts a tie at one of
/// its cuts and a row that came after one of them went.
pub(super) fn observe(rows: &sql::QueryResult) -> bool {
    let number = |value: &Scalar| matches!(value, Scalar::Integer(1));
    let mut all = BTreeSet::new();
    let mut shown = BTreeSet::new();
    let mut tie = false;
    for row in &rows.rows {
        let Scalar::Text(key) = &row[0] else {
            continue;
        };
        all.insert(key.clone());
        if number(&row[1]) {
            shown.insert(key.clone());
        }
        tie |= number(&row[2]);
    }
    let refill = SHOWN.with_borrow(|before| {
        before.as_ref().is_some_and(|before| {
            before.iter().any(|key| !all.contains(key)) && !shown.is_subset(before)
        })
    });
    super::heavy::seen(|seen| seen.refill |= refill);
    SHOWN.set(Some(shown));
    tie
}

mod generate;

pub(super) use generate::{generate, generate_limited};

/// The value of `i` that only the added commit of a case writes.
pub(super) const TURN: i64 = 77;

/// Whole reals beside integers, `-0.0`, and a text in a sum.
fn turning(table: usize, kind: usize) -> String {
    let (turned, before) = [("1.0", "1"), ("-0.0", "0.0"), ("'x'", "i")][kind];
    format!(
        "(SELECT id, k, i, CASE WHEN i = {TURN} THEN {turned} ELSE {before} END AS z \
         FROM \"s{table}.t\")"
    )
}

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
    /// Grouped by a key that can be `NULL`.
    GroupedNullable(usize),
    Distinct(usize),
    /// Columns that are expressions, grouped by `k` or not.
    Computed(usize, bool),
    /// A column `z` that changes its kind once a row has `TURN` in `i`.
    Turning(usize, usize),
    /// An ungrouped aggregate, which is one row.
    Counted(usize),
    Joined(usize, usize),
    Over(Box<Source>),
    /// The rows that LIMIT takes: ordered by one column or none, and then by
    /// the identity, as the plan orders tied rows.
    Limited {
        inner: Box<Source>,
        order: Option<(&'static str, bool)>,
        limit: usize,
        offset: usize,
    },
    /// The two halves of a table, only in a limited source.
    Halves(usize),
    /// A chain of CTEs, each one reading the one before once or twice.
    Chain {
        table: usize,
        length: usize,
        twice: bool,
    },
}

impl Source {
    fn has_id(&self) -> bool {
        match self {
            Source::Distinct(_) | Source::GroupedNullable(_) | Source::Counted(_) => false,
            Source::Plain { id, .. } => *id,
            Source::Over(inner) | Source::Limited { inner, .. } => inner.has_id(),
            _ => true,
        }
    }

    /// The columns that are its identity, and whether the text selects them.
    fn keys(&self) -> Vec<(&'static str, bool)> {
        match self {
            Source::Table(_) | Source::Grouped(_) => vec![("id", true)],
            Source::Plain { id: true, .. } => vec![("id", true)],
            Source::Plain { id: false, .. } => vec![("hk", false)],
            Source::GroupedNullable(_) => vec![("g", true)],
            Source::Counted(_) => Vec::new(),
            Source::Computed(..) | Source::Turning(..) => vec![("id", true)],
            Source::Distinct(_) => COLUMNS.iter().map(|&c| (c, true)).collect(),
            Source::Joined(..) => vec![("id", true), ("id2", true)],
            Source::Over(inner) | Source::Limited { inner, .. } => inner.keys(),
            Source::Halves(_) => vec![("id", true)],
            // Both reads of a member have the same row.
            Source::Chain { .. } => vec![("id", true)],
        }
    }

    /// The members of a chain before its last one, and the last one.
    fn chain(table: usize, length: usize, twice: bool, at: usize) -> Vec<(String, String)> {
        let columns = COLUMNS.join(", ");
        let mut members = vec![(
            format!("e{at}_1"),
            format!("(SELECT id, {columns} FROM \"s{table}.t\")"),
        )];
        let read = COLUMNS.map(|c| format!("x.{c}")).join(", ");
        for n in 2..=length {
            let before = format!("e{at}_{}", n - 1);
            let join = if twice {
                format!(" JOIN {before} AS y ON y.id = x.id")
            } else {
                String::new()
            };
            members.push((
                format!("e{at}_{n}"),
                format!("(SELECT x.id, {read} FROM {before} AS x{join})"),
            ));
        }
        members.last_mut().unwrap().0 = format!("d{at}");
        members
    }

    /// The columns that order the rows, without their ties.
    fn written_order(&self) -> Option<(&'static str, bool)> {
        match self {
            Source::Limited { order, .. } => *order,
            _ => None,
        }
    }

    /// The terms that order all rows of a limited source as the plan does.
    fn total_order(&self) -> Vec<String> {
        let Source::Limited { inner, order, .. } = self else {
            return Vec::new();
        };
        let mut terms: Vec<String> = order
            .iter()
            .map(|&(by, desc)| format!("{by}{}", if desc { " DESC" } else { "" }))
            .collect();
        match &**inner {
            // A compound query orders by its columns.
            Source::Halves(_) => terms.extend((1..=COLUMNS.len() + 1).map(|at| at.to_string())),
            _ => {
                if let Some((by, desc)) = inner.written_order() {
                    terms.push(format!("{by}{}", if desc { " DESC" } else { "" }));
                }
                terms.extend(inner.keys().iter().map(|key| key.0.to_owned()));
            }
        }
        terms
    }

    /// The query of a limited source. `ties` writes the order of tied rows,
    /// which is left to SQLite in the watched statement.
    fn limited(&self, ties: bool, bounded: bool) -> String {
        let Source::Limited {
            inner,
            order,
            limit,
            offset,
        } = self
        else {
            unreachable!()
        };
        let mut names = COLUMNS.to_vec();
        if inner.has_id() {
            names.insert(0, "id");
        }
        let columns = names.join(", ");
        let mut sql = match &**inner {
            Source::Halves(table) => format!(
                "SELECT {columns} FROM \"s{table}.t\" WHERE i > 0 UNION ALL \
                 SELECT {columns} FROM \"s{table}.t\" WHERE i IS NULL OR i <= 0"
            ),
            inner => format!("SELECT {columns} FROM {} AS l", inner.sql(false, ties)),
        };
        let terms: Vec<String> = if ties {
            self.total_order()
        } else {
            order
                .iter()
                .map(|&(by, desc)| format!("{by}{}", if desc { " DESC" } else { "" }))
                .collect()
        };
        if bounded {
            if !terms.is_empty() {
                sql += &format!(" ORDER BY {}", terms.join(", "));
            }
            sql += &format!(" LIMIT {limit} OFFSET {offset}");
        }
        sql
    }

    /// Each row of the source before LIMIT: its key, whether it is taken, and
    /// whether it is tied with the row behind one of the cuts.
    fn probe(&self) -> Option<Statement> {
        let Source::Limited {
            inner,
            order,
            limit,
            offset,
        } = self
        else {
            return None;
        };
        let key = if inner.has_id() {
            "quote(id)".to_owned()
        } else {
            COLUMNS
                .map(|column| format!("quote({column})"))
                .join(" || ")
        };
        let value = order.map_or("1", |order| order.0);
        let end = offset + limit;
        let terms = self.total_order().join(", ");
        // The window function orders by names, not by the numbers of columns.
        let terms = if matches!(**inner, Source::Halves(_)) {
            let mut names = vec!["id"];
            names.extend(COLUMNS);
            order
                .iter()
                .map(|&(by, desc)| format!("{by}{}", if desc { " DESC" } else { "" }))
                .chain(names.iter().map(|&name| name.to_owned()))
                .collect::<Vec<_>>()
                .join(", ")
        } else {
            terms
        };
        let all = self.limited(true, false);
        Some(Statement {
            sql: format!(
                "SELECT key, n > {offset} AND n <= {end}, n IN ({offset}, {end}) AND n < c AND nx IS v \
                 FROM (SELECT {key} AS key, {value} AS v, lead({value}) OVER w AS nx, \
                 row_number() OVER w AS n, count(*) OVER () AS c FROM ({all}) \
                 WINDOW w AS (ORDER BY {terms}))"
            ),
            params: Vec::new(),
        })
    }

    fn sql(&self, identity: bool, ties: bool) -> String {
        let columns = COLUMNS.join(", ");
        match self {
            Source::Limited { .. } => format!("({})", self.limited(ties, true)),
            Source::Halves(_) => unreachable!(),
            // Only as a CTE.
            Source::Chain { .. } => unreachable!(),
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
            Source::GroupedNullable(table) => format!(
                "(SELECT ko AS g, ko, MIN(k) AS k, COUNT(*) AS i, SUM(io) AS io, MAX(s) AS s \
                 FROM \"s{table}.t\" GROUP BY ko)"
            ),
            Source::Counted(table) => format!(
                "(SELECT MAX(k) AS k, MIN(ko) AS ko, COUNT(*) AS i, SUM(io) AS io, MAX(s) AS s \
                 FROM \"s{table}.t\")"
            ),
            Source::Computed(table, false) => format!(
                "(SELECT id, k, ko, i + 1 AS i, io - k AS io, s || 'x' AS s FROM \"s{table}.t\")"
            ),
            Source::Computed(table, true) => format!(
                "(SELECT k AS id, k, MIN(ko) - 1 AS ko, COUNT(*) + 1 AS i, SUM(io) - k AS io, \
                 MAX(s) || 'x' AS s FROM \"s{table}.t\" GROUP BY k)"
            ),
            Source::Turning(table, kind) => turning(*table, *kind),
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
                    inner.sql(identity, ties)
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
    materialized: bool,
    sources: Vec<Source>,
    /// The position in `sources` of each input `a0`, `a1`; twice is one CTE
    /// used twice.
    inputs: Vec<usize>,
    left: bool,
    /// The condition of a left join that is not by a key.
    on: Option<String>,
    /// The table of which a later commit turns rows.
    turn: Option<usize>,
    /// The group key.
    group: Option<String>,
    /// An aggregate without a group key: one row.
    single: bool,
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
        if self.single {
            return Vec::new();
        }
        if let Some(key) = &self.group {
            return vec![(key.clone(), true)];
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

    /// The terms after those of ORDER BY that give each row its place by
    /// values that can change while it stays: the ORDER BY of a limited source,
    /// and the half that a row is in.
    pub(super) fn moving(&self) -> Vec<(String, bool)> {
        if self.group.is_some() || self.single || self.identity_is_ordered() {
            return Vec::new();
        }
        let mut terms = Vec::new();
        for (at, &source) in self.inputs.iter().enumerate() {
            if let Some((by, desc)) = self.sources[source].written_order() {
                terms.push((format!("a{at}.{by}"), desc));
            }
        }
        for (at, &source) in self.inputs.iter().enumerate() {
            if matches!(&self.sources[source], Source::Limited { inner, .. } if matches!(**inner, Source::Halves(_)))
            {
                terms.push((format!("(a{at}.i IS NULL OR a{at}.i <= 0)"), false));
            }
        }
        terms.retain(|term| !self.order.iter().any(|o| o.0.text == term.0));
        terms
    }

    /// Whether ORDER BY has all of the identity.
    fn identity_is_ordered(&self) -> bool {
        let halves = self.inputs.iter().any(|&source| {
            matches!(&self.sources[source], Source::Limited { inner, .. } if matches!(**inner, Source::Halves(_)))
        });
        !halves
            && self
                .identity_terms()
                .iter()
                .all(|term| self.order.iter().any(|o| o.0.text == term.0))
    }

    /// The terms after those of ORDER BY that give each row its place, and
    /// whether each is descending.
    pub(super) fn hidden(&self) -> Vec<(String, bool)> {
        let mut hidden = self.moving();
        for (term, _) in self.identity_terms() {
            if !self.order.iter().any(|o| o.0.text == term) && hidden.iter().all(|h| h.0 != term) {
                hidden.push((term, false));
            }
        }
        hidden
    }

    pub(super) fn probe(&self) -> Option<Statement> {
        self.sources.iter().find_map(Source::probe)
    }

    /// Whether SQLite can take other tied rows than a plan does.
    pub(super) fn limited(&self) -> bool {
        self.probe().is_some()
    }

    /// A bit for each output that SQLite takes from any row of its group.
    pub(super) fn undecided_outputs(&self) -> u64 {
        self.outputs
            .iter()
            .enumerate()
            .filter(|(_, part)| part.refused == Some(UNDECIDED))
            .fold(0, |bits, (at, _)| bits | 1 << at)
    }

    pub(super) fn turns(&self) -> Option<usize> {
        self.turn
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
        if self.single {
            forms.insert("a single row".to_owned());
        }
        if self.on.is_some() {
            let plain = self.group.as_deref() == Some("a1.id")
                && matches!(self.sources[self.inputs[1]], Source::Plain { .. });
            forms.insert(if plain {
                "c group by the key of a plain derived table".to_owned()
            } else {
                "c group over a left join".to_owned()
            });
        }
        if self.turn.is_some() {
            forms.insert("g a column that turns".to_owned());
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
        let ties = kind != Text::Watch;
        let mut sql = String::new();
        let mut tables: Vec<String> = Vec::new();
        for (at, source) in self.sources.iter().enumerate() {
            match *source {
                Source::Chain {
                    table,
                    length,
                    twice,
                } => tables.extend(
                    Source::chain(table, length, twice, at)
                        .into_iter()
                        .map(|(name, sql)| format!("{name} AS {sql}")),
                ),
                Source::Table(_) => {}
                _ if self.with => tables.push(format!("d{at} AS {}", source.sql(identity, ties))),
                _ => {}
            }
        }
        if !tables.is_empty() {
            sql = format!("WITH {} ", tables.join(", "));
            if self.materialized {
                sql = sql.replace(" AS (", " AS MATERIALIZED (");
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
            outputs.extend(kept.map(|(at, term)| format!("{} AS h{at}", term.0)));
        }
        sql += &format!("SELECT {}", outputs.join(", "));
        for (at, &source) in self.inputs.iter().enumerate() {
            let from = match &self.sources[source] {
                table @ Source::Table(_) => table.sql(identity, ties),
                Source::Chain { .. } => format!("d{source}"),
                _ if self.with => format!("d{source}"),
                derived => derived.sql(identity, ties),
            };
            sql += &match at {
                0 => format!(" FROM {from} AS a0"),
                _ if let Some(on) = &self.on => format!(" LEFT JOIN {from} AS a{at} ON {on}"),
                _ if self.left => format!(" LEFT JOIN {from} AS a{at} ON a{at}.id = a0.k"),
                _ => format!(" JOIN {from} AS a{at} ON a{at}.id = a0.k"),
            };
        }
        for (at, part) in self.filter.iter().enumerate() {
            let word = if at == 0 { " WHERE" } else { " AND" };
            sql += &format!("{word} ({})", part.text);
        }
        if let Some(key) = &self.group {
            sql += &format!(" GROUP BY {key}");
        }
        let terms: Vec<String> = self
            .order
            .iter()
            .map(|(part, desc)| format!("{}{}", part.text, if *desc { " DESC" } else { "" }))
            .chain(
                hidden
                    .iter()
                    .enumerate()
                    .map(|(at, term)| format!("h{at}{}", if term.1 { " DESC" } else { "" })),
            )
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
