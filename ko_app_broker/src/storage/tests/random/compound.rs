//! Random compound queries, as text with the plan that the rules give it.
//! Nothing here asks the planner.

use std::collections::BTreeSet;

use super::expr::STAGE;
use super::query::{Expected, Reason, TABLES};
use crate::storage::sql::Statement;

/// Whether `UNION ALL` as the statement takes arms of different kinds.
const UNION_ALL_WIDE: bool = true;

mod generate;

pub(super) use generate::generate;

#[derive(Debug, Clone, Copy, PartialEq)]
enum Op {
    UnionAll,
    Union,
    Intersect,
    Except,
}

impl Op {
    fn word(self) -> &'static str {
        match self {
            Op::UnionAll => "UNION ALL",
            Op::Union => "UNION",
            Op::Intersect => "INTERSECT",
            Op::Except => "EXCEPT",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum Shape {
    Plain,
    Distinct,
    Grouped,
    Joined,
    Nested,
}

#[derive(Debug, Clone, PartialEq)]
struct Arm {
    shape: Shape,
    table: usize,
    key: &'static str,
    number: &'static str,
    filter: Option<&'static str>,
    /// The columns keep their own names, which `ORDER BY` can then use.
    bare: bool,
    /// Both columns have one name, which only the first arm's names matter for.
    repeated: bool,
    /// `FULL` or `RIGHT`, the kind of the join of a joined arm.
    outer_join: Option<&'static str>,
}

impl Arm {
    fn from(&self) -> String {
        let table = self.table;
        let mut sql = format!("FROM \"s{table}.t\" AS a0");
        if self.shape == Shape::Joined {
            let kind = self
                .outer_join
                .map_or(String::new(), |kind| format!(" {kind}"));
            sql += &format!("{kind} JOIN \"s{table}.t\" AS a1 ON a1.id = a0.k");
        }
        let mut terms = Vec::new();
        terms.extend(self.filter.map(str::to_owned));
        if self.shape == Shape::Nested {
            let other = (table + 1) % TABLES;
            terms.push(format!(
                "EXISTS (SELECT 1 FROM \"s{other}.t\" AS q WHERE q.k = a0.k)"
            ));
        }
        if !terms.is_empty() {
            sql += &format!(" WHERE {}", terms.join(" AND "));
        }
        sql
    }

    /// The columns that are the identity of a row in an arm of `UNION ALL`.
    fn hidden(&self) -> [&'static str; 2] {
        match self.shape {
            Shape::Plain | Shape::Nested => ["a0.id", "NULL"],
            Shape::Joined => ["a0.id", "a1.id"],
            Shape::Grouped => [self.key, "NULL"],
            Shape::Distinct => ["NULL", "NULL"],
        }
    }

    fn sql(&self, before: &str, after: &str) -> String {
        let distinct = if self.shape == Shape::Distinct {
            "DISTINCT "
        } else {
            ""
        };
        let number = match self.shape {
            Shape::Grouped => "COUNT(*)",
            _ => self.number,
        };
        let group = if self.shape == Shape::Grouped {
            format!(" GROUP BY {}", self.key)
        } else {
            String::new()
        };
        if self.bare {
            return format!(
                "SELECT {before}{}, {number}{after} {}",
                self.key,
                self.from()
            );
        }
        let second = if self.repeated { "x0" } else { "x1" };
        format!(
            "SELECT {distinct}{before}{} AS x0, {number} AS {second}{after} {}{group}",
            self.key,
            self.from()
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum Place {
    Statement,
    Derived,
    Cte,
}

#[derive(Debug, Clone, PartialEq)]
pub(super) struct Compound {
    arms: Vec<Arm>,
    /// One between each two arms; SQLite reads them from the left.
    ops: Vec<Op>,
    place: Place,
    /// An output by number or alias, and whether it descends.
    order: Vec<(&'static str, bool)>,
    window: Option<(usize, usize)>,
    /// A condition of the query around a compound on `x1`, and whether it
    /// shows `x1` in an expression.
    outer: Option<(Option<&'static str>, bool)>,
    refused: Option<&'static str>,
    /// The table of which a later commit turns rows, so that one arm gets a
    /// value of another kind.
    turns: Option<usize>,
}

#[derive(Clone, Copy, PartialEq)]
enum Text {
    Watch,
    Full,
    Identity,
}

impl Compound {
    /// The first arm after the last operator that is not `UNION ALL`, or 0 if
    /// the last operator is another, so that the whole has no arms.
    fn split(&self) -> Option<usize> {
        if self.ops.last() != Some(&Op::UnionAll) {
            return None;
        }
        Some(
            self.ops
                .iter()
                .rposition(|&op| op != Op::UnionAll)
                .map_or(0, |at| at + 2),
        )
    }

    fn chain(&self, to: usize) -> String {
        let mut sql = self.arms[0].sql("", "");
        for (arm, op) in self.arms[1..to].iter().zip(&self.ops) {
            sql += &format!(" {} {}", op.word(), arm.sql("", ""));
        }
        sql
    }

    /// Each arm of the last run of `UNION ALL` with its number and hidden
    /// terms. What comes before it is one arm.
    fn numbered(&self, split: usize) -> String {
        let mut parts = Vec::new();
        if split > 0 {
            parts.push(format!(
                "SELECT 0 AS h0, NULL AS h1, NULL AS h2, x0, x1 FROM ({})",
                self.chain(split)
            ));
        }
        for (at, arm) in self.arms.iter().enumerate().skip(split) {
            let [one, two] = arm.hidden();
            parts.push(arm.sql(&format!("{at} AS h0, {one} AS h1, {two} AS h2, "), ""));
        }
        parts.join(" UNION ALL ")
    }

    /// The statement itself with the sort values and, for `identity`, the
    /// number and the hidden terms of each arm as more columns. A compound
    /// around it would take the declared types from its last arm, and not
    /// from the first one.
    fn widened(&self, identity: bool) -> String {
        let split = self.split().filter(|_| identity);
        let mut sql = String::new();
        for (at, arm) in self.arms.iter().enumerate() {
            let mut after = String::new();
            let sorted = self.order.iter().enumerate();
            for (n, (term, _)) in sorted {
                let value = match *term {
                    // In the second arm, `ko` is the first column.
                    "1" | "x0" | "ko" => arm.key,
                    _ if arm.shape == Shape::Grouped => "COUNT(*)",
                    _ => arm.number,
                };
                after += &format!(", {value} AS o{n}");
            }
            if let Some(split) = split {
                // The arms before the split are one, and equal in these.
                let [one, two] = if at < split {
                    ["NULL", "NULL"]
                } else {
                    arm.hidden()
                };
                let number = if at < split { 0 } else { at };
                after += &format!(", {number} AS h0, {one} AS h1, {two} AS h2");
            }
            if at > 0 {
                sql += &format!(" {} ", self.ops[at - 1].word());
            }
            sql += &arm.sql("", &after);
        }
        sql
    }

    fn text(&self, kind: Text) -> Statement {
        let order: Vec<String> = self
            .order
            .iter()
            .map(|(term, desc)| format!("{term}{}", if *desc { " DESC" } else { "" }))
            .collect();
        let limit = match self.window {
            Some((limit, offset)) if kind == Text::Watch => {
                format!(" LIMIT {limit} OFFSET {offset}")
            }
            _ => String::new(),
        };
        let ordered = |terms: &[String]| {
            if terms.is_empty() {
                String::new()
            } else {
                format!(" ORDER BY {}", terms.join(", "))
            }
        };
        // What the query around a compound shows.
        let shown = match self.outer {
            Some((_, true)) => "x0, x1, x1 + 1 AS x2, x1 = 1 AS x3",
            _ => "x0, x1",
        };
        let test = match self.outer {
            Some((Some(test), _)) => format!(" WHERE {test}"),
            _ => String::new(),
        };
        let sql = if kind != Text::Watch && self.place == Place::Statement {
            let mut terms = order;
            if kind == Text::Identity && self.split().is_some() {
                terms.extend(["h0", "h1", "h2"].map(str::to_owned));
            }
            terms.extend(["1", "2"].map(str::to_owned));
            format!(
                "{}{}",
                self.widened(kind == Text::Identity),
                ordered(&terms)
            )
        } else if kind == Text::Watch {
            let chain = self.chain(self.arms.len());
            match self.place {
                Place::Statement => format!("{chain}{}{limit}", ordered(&order)),
                Place::Derived => format!(
                    "SELECT {shown} FROM ({chain}){test}{}{limit}",
                    ordered(&order)
                ),
                Place::Cte => format!(
                    "WITH d AS ({chain}) SELECT {shown} FROM d{test}{}{limit}",
                    ordered(&order)
                ),
            }
        } else {
            let mut outputs = vec![shown.to_owned()];
            // The sort values, which are outputs.
            for (at, (term, _)) in self.order.iter().enumerate() {
                let column = match *term {
                    "1" | "x0" => "x0",
                    _ => "x1",
                };
                outputs.push(format!("{column} AS o{at}"));
            }
            // The wrapped compound has the names of its first arm only.
            let mut terms: Vec<String> = order
                .iter()
                .map(|term| match term.split_once(' ') {
                    Some((name, rest)) => format!("{} {rest}", named(name)),
                    None => named(term).to_owned(),
                })
                .collect();
            let source = match self.split().filter(|_| kind == Text::Identity) {
                Some(split) => {
                    for at in 0..3 {
                        outputs.push(format!("h{at}"));
                        terms.push(format!("h{at}"));
                    }
                    self.numbered(split)
                }
                None => self.chain(self.arms.len()),
            };
            terms.extend(["x0".to_owned(), "x1".to_owned()]);
            format!(
                "SELECT {} FROM ({source}){test}{}",
                outputs.join(", "),
                ordered(&terms)
            )
        };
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

    /// The number of the columns that `identity` adds to `full`.
    pub(super) fn hidden_count(&self) -> usize {
        if self.split().is_some() { 3 } else { 0 }
    }

    pub(super) fn sorted(&self) -> usize {
        self.order.len()
    }

    pub(super) fn total(&self) -> bool {
        // Equal rows of a compound are one, but for `UNION ALL`.
        self.split().is_none() && self.order.len() == 2
    }

    pub(super) fn window(&self) -> (usize, Option<usize>) {
        self.window
            .map_or((0, None), |(limit, offset)| (offset, Some(limit)))
    }

    pub(super) fn reads(&self) -> Vec<usize> {
        let sql = self.statement().sql;
        (0..TABLES)
            .filter(|table| sql.contains(&format!("\"s{table}.t\"")))
            .collect()
    }

    pub(super) fn forms(&self) -> BTreeSet<String> {
        let mut forms: BTreeSet<String> = self.ops.iter().map(|op| op.word().to_owned()).collect();
        forms.extend(self.arms.iter().map(|arm| format!("arm {:?}", arm.shape)));
        forms.insert(format!("as {:?}", self.place));
        forms.insert(format!("{} arms", self.arms.len()));
        if self.turns.is_some() {
            forms.insert("a column that turns".to_owned());
        }
        let joins = self.arms.iter().filter(|arm| arm.shape == Shape::Joined);
        forms.extend(
            joins.filter_map(|arm| Some(format!("{} JOIN arm, {:?}", arm.outer_join?, self.place))),
        );
        forms
    }

    pub(super) fn turns(&self) -> Option<usize> {
        self.turns
    }

    /// Whether an arm has `number` as its second column.
    fn shows(&self, number: &str) -> bool {
        self.arms.iter().any(|arm| arm.number == number)
    }

    /// Whether the second columns differ in kind or affinity.
    fn mixed(&self) -> bool {
        let of = |arm: &Arm| {
            if arm.shape == Shape::Grouped {
                return ("integer", false);
            }
            match arm.number {
                "a0.i" | "a0.io" => ("integer", true),
                "a0.r" => ("real", true),
                "a0.s" => ("text", true),
                "a0.b" => ("boolean", true),
                "1" | "a0.i - a0.i" => ("integer", false),
                "NULL" => ("null", false),
                _ => ("real", false),
            }
        };
        self.arms.iter().any(|arm| of(arm) != of(&self.arms[0]))
    }

    pub(super) fn expected(&self) -> Expected {
        let wide = UNION_ALL_WIDE
            && self.place == Place::Statement
            && self.ops.iter().all(|&op| op == Op::UnionAll)
            // Not beside booleans.
            && self.arms.iter().all(|arm| arm.number != "a0.b");
        if STAGE < 4 {
            Expected::Sqlite(Reason::Never("compound queries, before stage 4"))
        } else if let Some(why) = self.refused {
            Expected::Sqlite(Reason::Never(why))
        } else if self.place != Place::Statement && self.shows("a0.b") && self.shows("NULL") {
            Expected::Sqlite(Reason::Never("booleans beside NULL below a query"))
        } else if self.arms.iter().any(|arm| arm.bare) {
            Expected::Sqlite(Reason::Never("ORDER BY a name of another arm"))
        } else if self.mixed() && !wide {
            Expected::Sqlite(Reason::Never("arms of different kinds"))
        } else {
            Expected::Incremental
        }
    }

    pub(super) fn simpler(&self) -> Vec<Compound> {
        let mut all = Vec::new();
        let mut edit = |change: &dyn Fn(&mut Compound)| {
            let mut next = self.clone();
            change(&mut next);
            if next != *self {
                all.push(next);
            }
        };
        edit(&|q| q.window = None);
        edit(&|q| q.place = Place::Statement);
        edit(&|q| q.order.clear());
        if self.arms.len() > 2 {
            edit(&|q| {
                q.arms.pop();
                q.ops.pop();
            });
            edit(&|q| {
                q.arms.remove(0);
                q.ops.remove(0);
                q.arms[0].repeated = false;
            });
        }
        for at in 0..self.arms.len() {
            edit(&|q| q.arms[at].filter = None);
            edit(&|q| {
                if !q.arms[at].bare {
                    q.arms[at].shape = Shape::Plain;
                }
            });
        }
        all
    }
}

fn named(term: &str) -> &str {
    match term {
        "k" => "x0",
        "i" => "x1",
        other => other,
    }
}
