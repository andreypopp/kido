//! Random `group_concat` and JSON aggregates, with and without groups, over
//! joins, lists and nested queries, and as values of a row. The oracle has the
//! full order in each aggregate. Each query has a plan. Nothing here asks the
//! planner.

use super::data::Rng;
use super::query::{Expected, TABLES};
use crate::storage::sql::Statement;

/// The columns, apart from `id`.
const VALUES: [&str; 11] = ["id", "s", "so", "i", "io", "r", "ro", "b", "bo", "k", "ko"];
const TEXTS: [&str; 5] = ["id", "s", "so", "k", "ko"];

/// An aggregate. `ties` follow the terms of its ORDER BY in the oracle only.
#[derive(Debug, Clone, PartialEq)]
struct Aggregate {
    name: &'static str,
    args: String,
    order: Vec<String>,
    ties: Vec<String>,
    filter: Option<String>,
}

impl Aggregate {
    fn text(&self, full: bool) -> String {
        let mut order = self.order.clone();
        if full {
            order.extend(self.ties.iter().cloned());
        }
        let order = if order.is_empty() {
            String::new()
        } else {
            format!(" ORDER BY {}", order.join(", "))
        };
        let filter = self
            .filter
            .as_ref()
            .map_or(String::new(), |filter| format!(" FILTER (WHERE {filter})"));
        format!("{}({}{order}){filter}", self.name, self.args)
    }
}

/// What reads the aggregates.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Shape {
    All,
    Grouped,
    Join(&'static str),
    Elements,
    From,
    With,
    Arms,
    Row,
}

#[derive(Debug, Clone, PartialEq)]
pub(super) struct Concat {
    shape: Shape,
    /// Each with `@`, which stands for the aggregate of the same place.
    outputs: Vec<String>,
    aggregates: Vec<Aggregate>,
    having: bool,
    /// An aggregate with its own ORDER BY in a query in an expression, between
    /// the outputs.
    inner: Option<Aggregate>,
    /// A window over the rows that the aggregates give.
    window: bool,
    /// A list in a call of a second window, which leaves the plan.
    called: bool,
    filter: Option<String>,
    tables: [usize; 2],
}

fn pick<'a, T>(rng: &mut Rng, items: &'a [T]) -> &'a T {
    &items[rng.below(items.len())]
}

const MIXED: &str = "json('[1]')";

/// An aggregate over the rows of `q`, whose rows the `ids` tell apart.
fn aggregate(rng: &mut Rng, sources: &[&str], ids: &[String]) -> Aggregate {
    let column =
        |rng: &mut Rng, columns: &[&str]| format!("{}.{}", pick(rng, sources), pick(rng, columns));
    let mut value = column(rng, &VALUES);
    let filter = rng
        .chance(20)
        .then(|| format!("{} IS NOT NULL", column(rng, &VALUES)));
    let distinct = rng.chance(15);
    let mut order = Vec::new();
    for _ in 0..rng.below(3) {
        let mut term = column(rng, &VALUES);
        if rng.chance(15) {
            term = column(rng, &TEXTS) + " COLLATE NOCASE";
        }
        term += pick(rng, &["", " ASC", " DESC"]);
        term += pick(rng, &["", "", " NULLS FIRST", " NULLS LAST"]);
        order.push(term);
    }
    let mut ties = ids.to_vec();
    let mut name = "json_group_array";
    let args = if distinct {
        name = pick(rng, &["group_concat", "json_group_array"]);
        ties = Vec::new();
        // One value with and without the subtype of JSON.
        if rng.chance(20) {
            value = format!("CASE WHEN {}.b THEN {MIXED} ELSE '[1]' END", sources[0]);
            name = "json_group_array";
        }
        let written = !order.is_empty();
        order = Vec::new();
        if written {
            order.push(value.clone() + pick(rng, &["", " DESC"]));
        } else {
            // The members of a plan are then in the order of the values.
            ties = vec![value.clone()];
        }
        format!("DISTINCT {value}")
    } else {
        match rng.below(7) {
            0 => {
                name = "group_concat";
                value
            }
            1 => {
                name = "group_concat";
                format!("{value}, '{}'", pick(rng, &["", "; ", "''"]))
            }
            2 => {
                name = pick(rng, &["group_concat", "string_agg"]);
                format!("{value}, {}", column(rng, &TEXTS))
            }
            3 => value,
            4 => format!("json_object('a', {value}, 'b', {})", column(rng, &VALUES)),
            _ => {
                name = "json_group_object";
                format!("{}, {value}", column(rng, &TEXTS))
            }
        }
    };
    Aggregate {
        name,
        args,
        order,
        ties,
        filter,
    }
}

impl Concat {
    fn render(&self, full: bool) -> Statement {
        let outputs: Vec<String> = self
            .outputs
            .iter()
            .zip(&self.aggregates)
            .enumerate()
            .map(|(at, (output, aggregate))| {
                format!("{} AS a{at}", output.replace('@', &aggregate.text(full)))
            })
            .collect();
        let [first, second] = self.tables.map(|table| format!("\"s{table}.t\""));
        let mut outputs = outputs;
        if let Some(inner) = &self.inner {
            let inner = inner.text(full);
            outputs.insert(
                1.min(outputs.len()),
                format!("(SELECT {inner} FROM {second} q) AS u"),
            );
        }
        if self.window {
            outputs.push(match self.shape {
                Shape::Grouped => "row_number() OVER (ORDER BY q.k) AS w".to_owned(),
                _ => "count(*) OVER (ORDER BY count(*)) AS w".to_owned(),
            });
        }
        if self.called {
            let partition = match self.shape {
                Shape::Grouped => "q.k",
                _ => "count(*)",
            };
            // SQLite keeps the subtype in the last window only, so the call is
            // before `w` here.
            let at = outputs.len().saturating_sub(usize::from(self.window));
            outputs.insert(
                at,
                format!(
                    "max(json_array(json_group_array(q.s ORDER BY q.s))) \
                     OVER (PARTITION BY {partition}) AS v"
                ),
            );
        }
        let outputs = outputs.join(", ");
        let filter = self
            .filter
            .as_ref()
            .map_or(String::new(), |filter| format!(" WHERE {filter}"));
        let having = if self.having && self.window {
            // SQLite computes this below the window, where the subtype stays.
            " HAVING json_array(json_group_array(q.s)) LIKE '[[%'"
        } else if self.having {
            " HAVING count(*) > 1"
        } else {
            ""
        };
        let groups =
            format!("SELECT q.k AS g, {outputs} FROM {first} q{filter} GROUP BY q.k{having}");
        let shown: Vec<String> = (0..self.outputs.len())
            .map(|at| format!("d.a{at}"))
            .collect();
        let shown = shown.join(", ");
        let sql = match self.shape {
            Shape::All => {
                format!("SELECT {outputs}, count(*) AS n, sum(q.i) AS m FROM {first} q{filter}")
            }
            Shape::Grouped => format!("{groups} ORDER BY g"),
            Shape::Join(join) => format!(
                "SELECT q.id, {outputs} FROM {first} q {join} {second} p ON p.k = q.id \
                 GROUP BY q.id ORDER BY q.id"
            ),
            Shape::Elements => format!(
                "SELECT q.id, {outputs} FROM {first} q, json_each(json_array(q.s, q.i, q.so)) j \
                 GROUP BY q.id ORDER BY q.id"
            ),
            Shape::From => {
                format!("SELECT d.g, {shown}, length(d.a0) AS l FROM ({groups}) d ORDER BY d.g")
            }
            Shape::With => {
                format!("WITH d AS ({groups}) SELECT d.g, {shown} FROM d ORDER BY d.g")
            }
            Shape::Arms => format!(
                "SELECT 1 AS arm, {outputs} FROM {first} q{filter} UNION ALL \
                 SELECT 2 AS arm, {outputs} FROM {second} q"
            ),
            Shape::Row => {
                let values: Vec<String> = self
                    .outputs
                    .iter()
                    .zip(&self.aggregates)
                    .enumerate()
                    .map(|(at, (output, aggregate))| {
                        // `around` is what takes the query, at its `#`.
                        let (around, output) = output.split_once('§').unwrap_or(("#", output));
                        let value = output.replace('@', &aggregate.text(full));
                        let query = format!("(SELECT {value} FROM {second} q WHERE q.k = t.id)");
                        format!("{} AS a{at}", around.replace('#', &query))
                    })
                    .collect();
                format!(
                    "SELECT t.id, {} FROM {first} t ORDER BY t.id",
                    values.join(", ")
                )
            }
        };
        Statement {
            sql,
            params: Vec::new(),
        }
    }

    pub(super) fn statement(&self) -> Statement {
        self.render(false)
    }

    pub(super) fn full(&self) -> Statement {
        self.render(true)
    }

    /// Two texts for one value of DISTINCT and a list in a call of a window can
    /// leave the plan.
    pub(super) fn either(&self) -> bool {
        self.called || self.aggregates.iter().any(|one| one.args.contains(MIXED))
    }

    pub(super) fn starts_empty(&self) -> bool {
        self.called
    }

    pub(super) fn expected(&self) -> Expected {
        Expected::Incremental
    }

    pub(super) fn reads(&self) -> Vec<usize> {
        let sql = self.statement().sql;
        (0..TABLES)
            .filter(|table| sql.contains(&format!("\"s{table}.t\"")))
            .collect()
    }

    pub(super) fn simpler(&self) -> Vec<Concat> {
        let mut all = Vec::new();
        for at in 0..self.outputs.len() {
            if self.outputs.len() > 1 {
                let mut less = self.clone();
                less.outputs.remove(at);
                less.aggregates.remove(at);
                all.push(less);
            }
        }
        if self.filter.is_some() || self.having {
            all.push(Concat {
                filter: None,
                having: false,
                ..self.clone()
            });
        }
        all
    }
}

pub(super) fn generate(rng: &mut Rng) -> Concat {
    let shape = match rng.below(12) {
        0 => Shape::All,
        1 => Shape::Grouped,
        2 => Shape::Join(pick(rng, &["JOIN", "LEFT JOIN"])),
        3 => Shape::Elements,
        4 => Shape::From,
        5 => Shape::With,
        6 => Shape::Arms,
        _ => Shape::Row,
    };
    let id = |alias: &str| format!("{alias}.id");
    let (sources, ids): (&[&str], Vec<String>) = match shape {
        Shape::Join(_) => (&["q", "p"], vec![id("q"), id("p")]),
        Shape::Elements => (&["q"], vec![id("q"), "j.id".to_owned()]),
        _ => (&["q"], vec![id("q")]),
    };
    let window = matches!(shape, Shape::All | Shape::Grouped) && rng.chance(30);
    let mut aggregates = Vec::new();
    let mut outputs = Vec::new();
    for _ in 0..1 + rng.below(3) {
        let mut one = aggregate(rng, sources, &ids);
        // An element can have been an array, which the aggregates of JSON read.
        if shape == Shape::Elements {
            one.name = "group_concat";
            one.args = if rng.chance(30) {
                "DISTINCT j.value".to_owned()
            } else {
                "j.value".to_owned()
            };
            if one.args.starts_with("DISTINCT") {
                one.order.clear();
                one.ties = vec!["j.value".to_owned()];
            } else {
                one.ties = ids.clone();
            }
        }
        let json = one.name.starts_with("json");
        let forms: &[&str] = match shape {
            // Only these read a value of a nested query.
            Shape::From | Shape::With => &["@"],
            _ if json => &[
                "@",
                "@",
                "json_object('x', @)",
                "length(@)",
                "json_array_length(@, '$')",
            ],
            _ => &[
                "@",
                "@",
                "length(@)",
                "upper(@)",
                "@ = 'a'",
                "coalesce(@, '-')",
            ],
        };
        outputs.push(match shape {
            // Expressions in the query and around it, which SQLite separates
            // by the subtype of JSON.
            Shape::Row if rng.chance(60) => {
                let within: &[&str] = if json {
                    &[
                        "@",
                        "json_object('x', @)",
                        "json_array(@)",
                        "json(@)",
                        "coalesce(@, 'x')",
                        "@ -> 0",
                    ]
                } else {
                    &["@", "json_array(@)", "json_object('x', @)"]
                };
                let within = *pick(rng, within);
                let mut around = vec![
                    "#",
                    "json_object('id', t.id, 'y', #)",
                    "json_array(#)",
                    "json_quote(#)",
                ];
                // Only the text of a list is JSON here.
                if json && within == "@" {
                    around.push("json_object('items', json(#))");
                }
                format!("{}§{within}", pick(rng, &around))
            }
            _ if window && rng.chance(50) => {
                let forms: &[&str] = &["json_array(@)", "json_object('x', @)"];
                (*pick(rng, forms)).to_owned()
            }
            _ => (*pick(rng, forms)).to_owned(),
        });
        aggregates.push(one);
    }
    // Two aggregates with their own orders around a query that has one.
    let inner = (matches!(shape, Shape::All | Shape::Grouped) && rng.chance(40)).then(|| {
        let ids = [id("q")];
        let mut two = aggregate(rng, sources, &ids);
        two.name = "group_concat";
        two.args = "q.s".to_owned();
        two.order = vec!["q.i DESC".to_owned()];
        two.ties = ids.to_vec();
        outputs.push("@".to_owned());
        aggregates.push(two.clone());
        two.order = vec!["q.s".to_owned()];
        two
    });
    let filtered = !matches!(shape, Shape::Join(_) | Shape::Elements | Shape::Row);
    Concat {
        shape,
        outputs,
        aggregates,
        having: matches!(shape, Shape::Grouped | Shape::From | Shape::With) && rng.chance(20),
        inner,
        window,
        called: window && rng.chance(40),
        filter: (filtered && rng.chance(25))
            .then(|| format!("q.{} IS NOT NULL", pick(rng, &VALUES))),
        tables: [rng.below(TABLES), rng.below(TABLES)],
    }
}
