//! Random joins with `USING`, as text with the plan that the rules give it.
//! Nothing here asks the planner.

use std::collections::BTreeSet;

use super::data::Rng;
use super::query::{Expected, Reason, TABLES};
use super::written::UNDECIDED;
use crate::storage::sql::Statement;

/// The columns that a join can merge: integers, a boolean and text keys, two of
/// them with NULL.
const MERGED: [&str; 6] = ["i", "io", "b", "k", "ko", "id"];

#[derive(Debug, Clone, Copy, PartialEq)]
enum Kind {
    Inner,
    Left,
    Right,
    Full,
}

#[derive(Debug, Clone, PartialEq)]
struct Input {
    table: usize,
    /// A derived table with these columns beside its key, `id{n}`.
    derived: Option<Vec<&'static str>>,
    /// Its column of this name is a text where the others have an integer.
    other_kind: bool,
}

#[derive(Debug, Clone, PartialEq)]
struct Join {
    kind: Kind,
    /// The columns of `USING`; without any, the join has `ON`.
    using: Vec<&'static str>,
}

#[derive(Debug, Clone, PartialEq)]
struct Output {
    text: String,
    refused: Option<&'static str>,
}

fn output(text: impl Into<String>) -> Output {
    Output {
        text: text.into(),
        refused: None,
    }
}

#[derive(Debug, Clone, PartialEq)]
pub(super) struct Using {
    inputs: Vec<Input>,
    /// One for each input after the first.
    joins: Vec<Join>,
    star: bool,
    outputs: Vec<Output>,
    filter: Vec<String>,
    group: Option<&'static str>,
    /// An output takes the name of the group key, and `HAVING` reads it.
    alias: bool,
    having: Option<String>,
    order: Vec<(String, bool)>,
    window: Option<(usize, usize)>,
}

#[derive(Clone, Copy, PartialEq)]
enum Text {
    Watch,
    Full,
    Identity,
}

impl Using {
    fn full_join(&self) -> bool {
        self.joins.iter().any(|join| join.kind == Kind::Full)
    }

    fn id(&self, at: usize) -> String {
        if self.inputs[at].derived.is_some() && at > 0 {
            format!("a{at}.id{at}")
        } else {
            format!("a{at}.id")
        }
    }

    fn identity_terms(&self) -> Vec<String> {
        match self.group {
            Some(key) if key.contains(',') => vec![self.id(0), self.id(1)],
            // An expression reads the column, and not the output of its name.
            Some(key) if self.alias => vec![format!("+{key}")],
            Some(key) => vec![key.to_owned()],
            None => (0..self.inputs.len()).map(|at| self.id(at)).collect(),
        }
    }

    pub(super) fn hidden(&self) -> Vec<String> {
        self.identity_terms()
            .into_iter()
            .filter(|term| !self.order.iter().any(|o| o.0 == *term))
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

    pub(super) fn forms(&self) -> BTreeSet<String> {
        let mut forms: BTreeSet<String> = self
            .joins
            .iter()
            .map(|join| match join.using.len() {
                0 => format!("{:?} ON", join.kind),
                n => format!("{:?} USING {n}", join.kind),
            })
            .collect();
        if self.star {
            forms.insert("*".to_owned());
        }
        if self.group.is_some() {
            forms.insert(if self.alias {
                "an alias of the merged name".to_owned()
            } else {
                "grouped by a merged name".to_owned()
            });
        }
        forms
    }

    pub(super) fn expected(&self) -> Expected {
        let outer = self
            .joins
            .iter()
            .any(|join| matches!(join.kind, Kind::Right | Kind::Full));
        if let Some(why) = self.outputs.iter().find_map(|o| o.refused) {
            Expected::Sqlite(Reason::Never(why))
        } else if self.inputs.iter().any(|input| input.other_kind) {
            Expected::Sqlite(Reason::Never("a pair of different kinds"))
        } else if outer && self.inputs.len() > 2 {
            Expected::Sqlite(Reason::Never("a name in three tables with RIGHT or FULL"))
        } else if self.having.is_some() && self.full_join() {
            // As the key alone it has a plan, in an expression of a group not.
            Expected::Sqlite(Reason::Never(
                "a merged FULL name in an expression of a group",
            ))
        } else if self.star && self.full_join() {
            Expected::Sqlite(Reason::Never("* over a FULL JOIN"))
        } else {
            Expected::Incremental
        }
    }

    pub(super) fn undecided_outputs(&self) -> u64 {
        self.outputs
            .iter()
            .enumerate()
            .filter(|(_, o)| o.refused == Some(UNDECIDED))
            .fold(0, |bits, (at, _)| bits | 1 << at)
    }

    fn source(&self, at: usize) -> String {
        let input = &self.inputs[at];
        let table = input.table;
        let Some(names) = &input.derived else {
            return format!("\"s{table}.t\" AS a{at}");
        };
        let id = if at > 0 {
            format!("id AS id{at}")
        } else {
            "id".to_owned()
        };
        let mut columns = vec![id];
        for name in names {
            columns.push(if input.other_kind && *name == "i" {
                "s AS i".to_owned()
            } else {
                (*name).to_owned()
            });
        }
        format!(
            "(SELECT {} FROM \"s{table}.t\") AS a{at}",
            columns.join(", ")
        )
    }

    fn text(&self, kind: Text) -> Statement {
        let mut outputs: Vec<String> = self
            .outputs
            .iter()
            .enumerate()
            .map(|(at, o)| {
                if o.text == "*" || o.text.contains(" AS ") {
                    o.text.clone()
                } else {
                    format!("{} AS x{at}", o.text)
                }
            })
            .collect();
        let hidden = if kind == Text::Identity {
            self.hidden()
        } else {
            Vec::new()
        };
        if kind != Text::Watch {
            let sorted = self.order.iter().enumerate();
            outputs.extend(sorted.map(|(at, (term, _))| {
                // A whole term of ORDER BY takes the name of an output first.
                let alias = format!(" AS {term}");
                let mut named = self.outputs.iter();
                let value = named.find_map(|o| o.text.strip_suffix(&alias));
                format!("{} AS o{at}", value.unwrap_or(term))
            }));
            let kept = hidden.iter().enumerate();
            outputs.extend(kept.map(|(at, term)| format!("{term} AS h{at}")));
        }
        let mut sql = format!("SELECT {} FROM {}", outputs.join(", "), self.source(0));
        for (at, join) in (1..).zip(&self.joins) {
            let word = match join.kind {
                Kind::Inner => "JOIN",
                Kind::Left => "LEFT JOIN",
                Kind::Right => "RIGHT JOIN",
                Kind::Full => "FULL JOIN",
            };
            sql += &format!(" {word} {}", self.source(at));
            sql += &if join.using.is_empty() {
                format!(" ON {} = a0.k", self.id(at))
            } else {
                format!(" USING ({})", join.using.join(", "))
            };
        }
        for (at, term) in self.filter.iter().enumerate() {
            let word = if at == 0 { " WHERE" } else { " AND" };
            sql += &format!("{word} ({term})");
        }
        if let Some(key) = self.group {
            sql += &format!(" GROUP BY {key}");
        }
        if let Some(having) = &self.having {
            sql += &format!(" HAVING {having}");
        }
        let terms: Vec<String> = self
            .order
            .iter()
            .map(|(term, desc)| format!("{term}{}", if *desc { " DESC" } else { "" }))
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
        (0..TABLES)
            .filter(|&table| self.inputs.iter().any(|input| input.table == table))
            .collect()
    }

    pub(super) fn simpler(&self) -> Vec<Using> {
        let mut all = Vec::new();
        let mut edit = |change: &dyn Fn(&mut Using)| {
            let mut next = self.clone();
            change(&mut next);
            if next != *self && !next.outputs.is_empty() {
                all.push(next);
            }
        };
        edit(&|q| q.window = None);
        edit(&|q| q.having = None);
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

fn pick<T: Copy>(rng: &mut Rng, values: &[T]) -> T {
    values[rng.below(values.len())]
}

/// A condition or a value that reads the column `name`.
fn term(rng: &mut Rng, name: &str) -> String {
    let test = match name.rsplit('.').next().unwrap_or(name) {
        "b" => pick(rng, &["", " IS NULL", " = 1", " = '1'", " IN (0)"]),
        "i" | "io" => pick(
            rng,
            &[
                " = '2'",
                " > 0",
                " IS NULL",
                " IN (1, '2')",
                " || 'x' = '1x'",
            ],
        ),
        _ => pick(
            rng,
            &[" IS NULL", " IS NOT NULL", " > '1'", " || 'x' > '2'"],
        ),
    };
    format!("{name}{test}")
}

pub(super) fn generate(rng: &mut Rng) -> Using {
    let count = pick(rng, &[2, 2, 2, 3, 3, 4]);
    let derived = rng.chance(20).then(|| MERGED[..5].to_vec());
    let inputs: Vec<Input> = (0..count)
        .map(|_| Input {
            table: rng.below(TABLES),
            derived: derived.clone(),
            other_kind: false,
        })
        .collect();
    let first = pick(rng, &MERGED[..5]);
    let second = pick(rng, &MERGED[..5]);
    let joins: Vec<Join> = (1..count)
        .map(|_| {
            let kind = pick(rng, &[Kind::Inner, Kind::Left, Kind::Right, Kind::Full]);
            // RIGHT and FULL over three tables stay on SQLite, so they are few.
            let kind = if count > 2 && rng.chance(75) {
                pick(rng, &[Kind::Inner, Kind::Left])
            } else {
                kind
            };
            let mut using = vec![first];
            if second != first && rng.chance(25) {
                using.push(second);
            }
            if count > 2 && rng.chance(20) {
                using.clear();
            }
            Join { kind, using }
        })
        .collect();
    let mut joins = joins;
    // With RIGHT or FULL in three tables, SQLite refuses a name that a table on
    // the left has without a merge.
    if count > 2
        && joins
            .iter()
            .any(|join| matches!(join.kind, Kind::Right | Kind::Full))
    {
        let using = match joins[0].using.is_empty() {
            true => vec![first],
            false => joins[0].using.clone(),
        };
        for join in &mut joins {
            join.using.clone_from(&using);
        }
    }
    let mut query = Using {
        inputs,
        joins,
        star: false,
        outputs: Vec::new(),
        filter: Vec::new(),
        group: None,
        alias: false,
        having: None,
        order: Vec::new(),
        window: None,
    };
    if count == 2 && rng.chance(5) {
        query.inputs[1].derived = Some(MERGED[..5].to_vec());
        query.inputs[1].other_kind = query.joins[0].using.contains(&"i");
    }
    // A name without a qualifier needs each table with it to be merged.
    let everywhere = query.joins.iter().all(|join| join.using.contains(&first));
    let name = if everywhere {
        first.to_owned()
    } else {
        format!("a0.{first}")
    };
    let last = count - 1;
    let shape = rng.below(100);
    if everywhere
        && count == 2
        && query.inputs[1].derived.is_none()
        && query.full_join()
        && rng.chance(50)
    {
        // `HAVING` reads the column of the name, and not the output.
        query.group = Some("a0.id, a1.id");
        query.alias = true;
        query.outputs = vec![
            output(query.id(0)),
            output(query.id(1)),
            output(format!("COUNT(*) AS {first}")),
        ];
        query.having = Some(match first {
            "i" | "io" => format!("{first} > 1"),
            "b" => format!("{first} = 0"),
            _ => format!("{first} > '0'"),
        });
        query.order = vec![(query.id(0), false), (query.id(1), false)];
    } else if shape < 30 && everywhere {
        query.group = Some(first);
        query.alias = rng.chance(50) && first != "b";
        query.outputs.push(if query.alias {
            output(format!("COUNT(*) AS {first}"))
        } else {
            output(first)
        });
        query.outputs.push(output("COUNT(*)"));
        for at in 0..count {
            query
                .outputs
                .push(output(format!("COUNT({})", query.id(at))));
        }
        if query.full_join() && rng.chance(30) {
            query.outputs.push(Output {
                text: format!("a0.{first}"),
                refused: Some(UNDECIDED),
            });
        }
        if query.full_join() && rng.chance(15) {
            query.outputs.push(Output {
                text: format!("{first} IS NULL"),
                refused: Some("a merged FULL name inside of an expression of a group"),
            });
        }
        if rng.chance(if query.alias { 80 } else { 30 }) {
            query.having = Some(match first {
                "i" | "io" => format!("{first} > {}", pick(rng, &["0", "1", "'1'"])),
                _ => format!("{first} > '{}'", pick(rng, &["0", "1", "b"])),
            });
        }
        if rng.chance(50) {
            query.order.push((first.to_owned(), rng.chance(40)));
        }
        // A merged FULL name in an expression would send the query to SQLite.
        if !(query.alias && query.full_join()) {
            for term in query.hidden() {
                query.order.push((term, false));
            }
        }
    } else if shape < 42 && count == 2 && everywhere && query.joins[0].using.len() == 1 {
        // Only derived tables have no other name twice.
        for input in &mut query.inputs {
            input.derived = Some(vec![first]);
        }
        query.star = true;
        query.outputs.push(output("*"));
        query.order = vec![(query.id(0), false), (query.id(1), false)];
    } else {
        query.outputs = (0..count).map(|at| output(query.id(at))).collect();
        query.outputs.push(output(name.clone()));
        for _ in 0..rng.below(3) {
            let side = if rng.chance(50) { 0 } else { last };
            let text = match rng.below(4) {
                0 => term(rng, &name),
                1 => term(rng, &format!("a{side}.{first}")),
                2 => format!("a{side}.{first}"),
                _ => name.clone(),
            };
            query.outputs.push(output(text));
        }
        if rng.chance(50) {
            let left = if rng.chance(75) {
                name.clone()
            } else {
                format!("a{last}.{first}")
            };
            query.filter.push(term(rng, &left));
        }
        if rng.chance(40) {
            query.order.push((name.clone(), rng.chance(40)));
        }
        if rng.chance(75) {
            for term in query.identity_terms() {
                query.order.push((term, false));
            }
        }
    }
    if rng.chance(if query.order.is_empty() { 3 } else { 20 }) {
        query.window = Some((1 + rng.below(5), rng.below(3)));
    }
    query
}
