//! Random window functions, as text with the plan that the documented rules
//! give it. Nothing here asks the planner.
//!
//! Tied rows of a window order are numbered by their identity, which SQL does
//! not do by itself. The oracle's text says it: `row_number`, `lag`, `lead`
//! and `first_value` get the identity as last terms of their order. That would
//! end the peers, which `rank`, `dense_rank`, the aggregates and `last_value`
//! read, so those keep their window, and `last_value` is the first of its
//! peers by the identity, descending.

use std::collections::BTreeSet;

use super::expr::STAGE;
use super::query::{Expected, Reason, TABLES};
use super::ties::{Asked, Rule, Tie};
use crate::storage::sql::Statement;

mod generate;

pub(super) use generate::{generate, generate_tied};

#[derive(Debug, Clone, Copy, PartialEq)]
enum Source {
    Table,
    /// A left join, which can pad the second table.
    Join,
    /// Grouped by `k`.
    Group,
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum Place {
    Statement,
    Derived,
    Cte,
    /// Two arms of `UNION ALL`, each with its own table.
    Arms,
}

#[derive(Debug, Clone, PartialEq)]
struct Spec {
    partition: Vec<&'static str>,
    /// A term and what follows it: `DESC`, `NULLS LAST`.
    order: Vec<(&'static str, &'static str)>,
}

#[derive(Debug, Clone, PartialEq)]
struct Function {
    name: &'static str,
    /// The arguments inside the parentheses.
    arguments: String,
    spec: usize,
    /// Text around the call, with `W` in its place.
    around: &'static str,
}

#[derive(Debug, Clone, PartialEq)]
pub(super) struct Windows {
    source: Source,
    /// The tables of `a0` and of `a1`, and of the other arm.
    tables: [usize; 3],
    filter: Option<&'static str>,
    specs: Vec<Spec>,
    functions: Vec<Function>,
    /// The window order ends with the identity.
    decided: bool,
    /// Written in a `WINDOW` clause.
    named: bool,
    /// An explicit frame.
    frame: Option<&'static str>,
    place: Place,
    /// `WHERE w0 <= n` around it.
    top: Option<usize>,
    /// The table of the parents, joined to what is around.
    parent: Option<usize>,
    /// `DISTINCT` around it, over the values of the functions.
    distinct: bool,
    /// Ordered by the first value before the identity.
    by_value: bool,
    window: Option<(usize, usize)>,
    refused: Option<&'static str>,
    /// Each name has another definition before its own, written `W` when
    /// `true`.
    repeated: Option<bool>,
}

impl Windows {
    /// The columns that are the identity of an input row.
    fn identity_terms(&self) -> Vec<&'static str> {
        match self.source {
            Source::Table => vec!["a0.id"],
            Source::Join => vec!["a0.id", "a1.id"],
            Source::Group => vec!["a0.k"],
        }
    }

    fn over(&self, spec: &Spec, extra: &[&str]) -> String {
        let mut parts = Vec::new();
        if !spec.partition.is_empty() {
            parts.push(format!("PARTITION BY {}", spec.partition.join(", ")));
        }
        let mut order: Vec<String> = spec
            .order
            .iter()
            .map(|(term, after)| format!("{term}{after}"))
            .collect();
        order.extend(extra.iter().map(|&term| term.to_owned()));
        if self.decided {
            order.extend(self.identity_terms().iter().map(|&term| term.to_owned()));
        }
        if !order.is_empty() {
            parts.push(format!("ORDER BY {}", order.join(", ")));
        }
        if let Some(frame) = self.frame {
            parts.push(frame.to_owned());
        }
        parts.join(" ")
    }

    fn call(&self, function: &Function, oracle: bool) -> String {
        let spec = &self.specs[function.spec];
        let Function {
            name, arguments, ..
        } = function;
        let call = match *name {
            "row_number" | "lag" | "lead" | "first_value" if oracle => {
                let identity: Vec<&str> = if self.decided {
                    Vec::new()
                } else {
                    self.identity_terms()
                };
                format!("{name}({arguments}) OVER ({})", self.over(spec, &identity))
            }
            // The last of the peers by the identity.
            "last_value" if oracle && !spec.order.is_empty() && !self.decided => {
                let mut peers = spec.partition.clone();
                peers.extend(spec.order.iter().map(|o| o.0));
                let identity: Vec<String> = self
                    .identity_terms()
                    .iter()
                    .map(|term| format!("{term} DESC"))
                    .collect();
                format!(
                    "first_value({arguments}) OVER (PARTITION BY {} ORDER BY {})",
                    peers.join(", "),
                    identity.join(", ")
                )
            }
            // Without an order the partition ends with its last identity.
            "last_value" if oracle && spec.order.is_empty() && !self.decided => {
                let identity: Vec<String> = self
                    .identity_terms()
                    .iter()
                    .map(|term| format!("{term} DESC"))
                    .collect();
                let partition = if spec.partition.is_empty() {
                    String::new()
                } else {
                    format!("PARTITION BY {} ", spec.partition.join(", "))
                };
                format!(
                    "first_value({arguments}) OVER ({partition}ORDER BY {})",
                    identity.join(", ")
                )
            }
            _ if self.named && !oracle => format!("{name}({arguments}) OVER w{}", function.spec),
            _ => format!("{name}({arguments}) OVER ({})", self.over(spec, &[])),
        };
        function.around.replace('W', &call)
    }

    /// The names of the identity among the outputs.
    fn ids(&self) -> Vec<String> {
        (0..self.identity_terms().len())
            .map(|at| format!("x{at}"))
            .collect()
    }

    fn values(&self) -> Vec<String> {
        (0..self.functions.len())
            .map(|at| format!("w{at}"))
            .collect()
    }

    /// From `FROM` to `GROUP BY`.
    fn from(&self, first: usize) -> String {
        let mut sql = format!(" FROM \"s{first}.t\" AS a0");
        if self.source == Source::Join {
            let other = self.tables[1];
            sql += &format!(" LEFT JOIN \"s{other}.t\" AS a1 ON a1.k = a0.id");
        }
        if let Some(filter) = self.filter {
            sql += &format!(" WHERE {filter}");
        }
        if self.source == Source::Group {
            sql += " GROUP BY a0.k";
        }
        sql
    }

    /// The query with the windows, over the table `first`.
    fn core(&self, first: usize, tag: &str, oracle: bool) -> String {
        let mut outputs: Vec<String> = self
            .identity_terms()
            .iter()
            .enumerate()
            .map(|(at, term)| format!("{term} AS x{at}"))
            .collect();
        for (at, function) in self.functions.iter().enumerate() {
            outputs.push(format!("{} AS w{at}", self.call(function, oracle)));
        }
        if self.parent.is_some() {
            outputs.push("a0.k AS up".to_owned());
        }
        let mut sql = format!("SELECT {tag}{}{}", outputs.join(", "), self.from(first));
        if self.named && !oracle {
            let mut windows: Vec<String> = Vec::new();
            if let Some(capital) = self.repeated {
                let w = if capital { "W" } else { "w" };
                let other = format!("ORDER BY {} DESC", self.identity_terms().join(" DESC, "));
                windows.extend((0..self.specs.len()).map(|at| format!("{w}{at} AS ({other})")));
            }
            let own = self
                .specs
                .iter()
                .enumerate()
                .map(|(at, spec)| format!("w{at} AS ({})", self.over(spec, &[])));
            windows.extend(own);
            sql += &format!(" WINDOW {}", windows.join(", "));
        }
        sql
    }

    /// The statement without its order.
    fn body(&self, oracle: bool) -> String {
        let core = self.core(self.tables[0], "", oracle);
        let top = self
            .top
            .map_or(String::new(), |n| format!(" WHERE w0 <= {n}"));
        let shown = if self.distinct {
            format!("DISTINCT {}", self.values().join(", "))
        } else {
            let mut names = self.ids();
            names.extend(self.values());
            names.join(", ")
        };
        let (shown, join) = match self.parent {
            Some(parent) => (
                format!("{shown}, p.s AS up"),
                format!(" JOIN \"s{parent}.t\" AS p ON p.id = d.up"),
            ),
            None => (shown, String::new()),
        };
        match self.place {
            Place::Statement => core,
            Place::Derived => format!("SELECT {shown} FROM ({core}) AS d{join}{top}"),
            Place::Cte => format!("WITH d AS ({core}) SELECT {shown} FROM d{join}{top}"),
            Place::Arms => {
                let first = self.core(self.tables[0], "'a' AS t, ", oracle);
                let second = self.core(self.tables[2], "'b' AS t, ", oracle);
                format!("{first} UNION ALL {second}")
            }
        }
    }

    fn order(&self) -> Vec<String> {
        let mut order = if self.distinct {
            self.values()
        } else {
            self.ids()
        };
        if self.place == Place::Arms {
            order.insert(0, "t".to_owned());
        }
        if self.by_value && !self.distinct {
            order.insert(0, "w0".to_owned());
        }
        order
    }

    pub(super) fn statement(&self) -> Statement {
        let body = self.body(false);
        let mut sql = format!("{body} ORDER BY {}", self.order().join(", "));
        if let Some((limit, offset)) = self.window {
            sql += &format!(" LIMIT {limit} OFFSET {offset}");
        }
        Statement {
            sql,
            params: Vec::new(),
        }
    }

    /// Each row is told apart by its values, so this is the identity too.
    pub(super) fn full(&self) -> Statement {
        let body = self.body(true);
        let order = self.order();
        let values: String = order
            .iter()
            .enumerate()
            .map(|(at, name)| format!(", {name} AS o{at}"))
            .collect();
        Statement {
            sql: format!(
                "SELECT *{values} FROM ({body}) ORDER BY {}",
                order.join(", ")
            ),
            params: Vec::new(),
        }
    }

    pub(super) fn tied(&self) -> bool {
        !self.decided
    }

    /// Whether `row_number` shares one `WINDOW` name with a sum or a rank.
    pub(super) fn shared(&self) -> bool {
        self.named && !self.decided && self.functions.iter().any(|f| f.name == "row_number")
    }

    /// The columns that SQLite's numbering of tied rows can change, and
    /// `last_value`, which a plan gives any peer's value too.
    pub(super) fn ties(&self) -> Vec<Asked> {
        if self.decided || self.distinct || self.place == Place::Arms {
            return Vec::new();
        }
        let identity = self.identity_terms();
        self.functions
            .iter()
            .enumerate()
            .filter(|(_, f)| f.around == "W")
            .filter_map(|(at, function)| {
                let spec = &self.specs[function.spec];
                let mut arguments = function.arguments.splitn(3, ", ");
                let value = arguments.next().filter(|v| !v.is_empty());
                let offset: i64 = arguments.next().map_or(1, |k| k.parse().unwrap_or(1));
                let default = arguments.next();
                let rule = match function.name {
                    "row_number" => Rule::Number,
                    "lag" => Rule::Shift(-offset),
                    "lead" => Rule::Shift(offset),
                    "first_value" => Rule::First,
                    "last_value" => Rule::Peer,
                    _ => return None,
                };
                let tie = Tie {
                    column: identity.len() + at,
                    identity: identity.len(),
                    rule,
                    planned: rule == Rule::Peer && !spec.order.is_empty(),
                };
                let rank = |terms: Vec<String>| match terms.is_empty() {
                    true => "1".to_owned(),
                    false => format!("dense_rank() OVER (ORDER BY {})", terms.join(", ")),
                };
                let partition: Vec<String> =
                    spec.partition.iter().map(|&term| term.to_owned()).collect();
                let order: Vec<String> = spec
                    .order
                    .iter()
                    .map(|(term, after)| format!("{term}{after}"))
                    .collect();
                let mut group = partition.clone();
                group.extend(order.clone());
                let mut within = order;
                within.extend(identity.iter().map(|&term| term.to_owned()));
                let mut over = format!("ORDER BY {}", within.join(", "));
                if !partition.is_empty() {
                    over = format!("PARTITION BY {} {over}", partition.join(", "));
                }
                let sql = format!(
                    "SELECT {}, {} AS p, {} AS g, {} AS v, row_number() OVER ({over}) AS n, {} AS d{}",
                    identity
                        .iter()
                        .enumerate()
                        .map(|(at, term)| format!("{term} AS t{at}"))
                        .collect::<Vec<_>>()
                        .join(", "),
                    rank(partition),
                    rank(group),
                    value.unwrap_or("NULL"),
                    default.unwrap_or("NULL"),
                    self.from(self.tables[0])
                );
                let statement = Statement {
                    sql,
                    params: Vec::new(),
                };
                Some((tie, statement))
            })
            .collect()
    }

    pub(super) fn sorted(&self) -> usize {
        self.order().len()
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

    /// Gives 1 if a window order has tied rows now.
    pub(super) fn tie_probe(&self) -> Statement {
        let tied: Vec<String> = self
            .specs
            .iter()
            .map(|spec| {
                let mut terms = spec.partition.clone();
                terms.extend(spec.order.iter().map(|order| order.0));
                let over = if terms.is_empty() {
                    String::new()
                } else {
                    format!("PARTITION BY {}", terms.join(", "))
                };
                format!(
                    "EXISTS (SELECT 1 FROM (SELECT count(*) OVER ({over}) AS c{}) WHERE c > 1)",
                    self.from(self.tables[0])
                )
            })
            .collect();
        Statement {
            sql: format!("SELECT ({}) AS tied", tied.join(" OR ")),
            params: Vec::new(),
        }
    }

    pub(super) fn forms(&self) -> BTreeSet<String> {
        let mut forms: BTreeSet<String> = self
            .functions
            .iter()
            .map(|f| format!("function {}", f.name))
            .collect();
        forms.insert(format!("windows of {:?}", self.source));
        forms.insert(format!("windows as {:?}", self.place));
        forms.insert(
            if self.decided {
                "window order with the identity"
            } else {
                "window order with ties"
            }
            .to_owned(),
        );
        if let Some(n) = self.top {
            forms.insert("window top".to_owned());
            forms.insert(format!("window top {n}"));
            if self.parent.is_some() {
                forms.insert("window top joined to the parent".to_owned());
            }
        }
        if self.specs.len() > 1 && self.specs[0] != self.specs[1] {
            forms.insert("two windows".to_owned());
        }
        if self.shared() {
            forms.insert("shared window name".to_owned());
        }
        forms
    }

    pub(super) fn expected(&self) -> Expected {
        if STAGE < 5 {
            Expected::Sqlite(Reason::Never("window functions, before stage 5"))
        } else if let Some(why) = self.refused {
            Expected::Sqlite(Reason::Never(why))
        } else {
            Expected::Incremental
        }
    }

    pub(super) fn simpler(&self) -> Vec<Windows> {
        let mut all = Vec::new();
        let mut edit = |change: &dyn Fn(&mut Windows)| {
            let mut next = self.clone();
            change(&mut next);
            if next != *self {
                all.push(next);
            }
        };
        edit(&|q| q.window = None);
        edit(&|q| q.filter = None);
        if self.functions.len() > 1 {
            edit(&|q| {
                q.functions.pop();
            });
        }
        if !self.distinct && self.top.is_none() {
            edit(&|q| q.place = Place::Statement);
        }
        all
    }
}
