//! Random queries with `json_each` and `json_tree` of earlier sources in FROM.
//! Each of them has a plan. A part of them has lists with two values that SQL
//! takes for one and the engine for two, so that a guard can end the plan there.
//! Nothing here asks the planner.

use super::data::Rng;
use super::query::{Expected, Reason, TABLES};
use crate::storage::sql::{Scalar, Statement};

/// The texts of `s` and `so`: each is JSON. Elements match ids, texts that are
/// JSON, numbers and booleans of the other columns.
pub(super) const LISTS: &[&str] = &[
    "[]",
    "1",
    r#""a""#,
    r#"["a","b","a"]"#,
    r#"[0,1,2,"1"]"#,
    r#"[true,false,null,""]"#,
    r#"["t_00000000000000000000","t_00000000000000000001","a"]"#,
    r#"["t_00000000000000000002","t_00000000000000000003","t_00000000000000000002"]"#,
    r#"{"a":[1,"a"],"b":"t_00000000000000000004"}"#,
    r#"{"a":1,"a":["t_00000000000000000005",{"a":2}]}"#,
    r#"[[1,[2]],{"a":["a","[]"]},"[1]"]"#,
    r#"["[\"a\"]","1","\"a\"","é"]"#,
];

/// `LISTS` with 1 beside 1.0 and 0 beside -0.0.
pub(super) const MIXED: &[&str] = &[
    "[]",
    "[1]",
    "[1.0]",
    "[0]",
    "[-0.0]",
    r#"[1,1.0,"1"]"#,
    r#"[0,-0.0,true,false]"#,
    r#"[2.0,2,"a","a"]"#,
    r#"{"a":[1,1.0],"b":-0.0}"#,
    r#"["t_00000000000000000000","t_00000000000000000001",1]"#,
    r#"[[1],[1.0],"a"]"#,
];

const COLUMNS: [&str; 11] = ["id", "s", "so", "i", "io", "r", "ro", "b", "bo", "k", "ko"];

/// A source of FROM.
#[derive(Debug, Clone, PartialEq)]
struct Source {
    /// `None` is the first one.
    join: Option<&'static str>,
    /// The table or the call, without the alias.
    call: String,
    alias: String,
    list: bool,
    on: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub(super) struct Unnest {
    sources: Vec<Source>,
    filter: Option<String>,
    distinct: bool,
    outputs: Vec<String>,
    group: Vec<String>,
    having: Option<&'static str>,
    /// The terms of ORDER BY, descending if set.
    order: Vec<(String, bool)>,
    limit: Option<(usize, usize)>,
    /// The query is in FROM, or in WITH if set, and the query around it reads
    /// and orders its outputs.
    nested: Option<bool>,
    /// The query around counts the rows for each value of its first output.
    counted: bool,
    params: Vec<String>,
    /// The lists are of `MIXED`.
    pub(super) mixed: bool,
    /// The query around joins a table and compares the output of this number
    /// with a column of it.
    outer: Option<(usize, usize, &'static str, &'static str)>,
    /// A second arm of a compound.
    compound: Option<(&'static str, Box<Unnest>)>,
}

impl Unnest {
    fn from(&self) -> String {
        let mut text = String::new();
        for source in &self.sources {
            if let Some(join) = source.join {
                text += join;
            }
            text += &format!("{} {}", source.call, source.alias);
            if let Some(on) = &source.on {
                text += &format!(" ON {on}");
            }
        }
        text
    }

    /// What tells two rows of the joins apart: the id of a table and the place
    /// of an element in its list.
    fn keys(&self) -> Vec<String> {
        self.sources
            .iter()
            .map(|source| {
                let alias = &source.alias;
                if source.list {
                    let call = &source.call;
                    format!(
                        "CASE WHEN {alias}.id IS NOT NULL THEN \
                         (SELECT count(*) FROM {call} o WHERE o.id < {alias}.id) END"
                    )
                } else {
                    format!("{alias}.id")
                }
            })
            .collect()
    }

    /// What tells two rows of the result apart beside the terms of ORDER BY.
    fn hidden(&self) -> Vec<String> {
        let hidden = if self.outer.is_some() {
            (0..self.sources.len())
                .map(|at| format!("d.h{at}"))
                .chain(["u.id".to_owned()])
                .collect()
        } else if self.counted {
            vec!["d.x0".to_owned()]
        } else if self.distinct {
            self.outputs.clone()
        } else if !self.group.is_empty() {
            self.group.clone()
        } else if self.nested.is_some() {
            (0..self.sources.len())
                .map(|at| format!("d.h{at}"))
                .collect()
        } else {
            self.keys()
        };
        hidden
            .into_iter()
            .filter(|term| self.order.iter().all(|order| order.0 != *term))
            .collect()
    }

    /// The select list and what follows, with `added` after the outputs of the
    /// query and `tail` after its ORDER BY terms.
    fn text(&self, added: &[String], tail: &[String], limit: bool) -> Statement {
        let list = |outputs: &[String], name: &str| -> Vec<String> {
            outputs
                .iter()
                .enumerate()
                .map(|(at, output)| format!("{output} AS {name}{at}"))
                .collect()
        };
        let mut inner = list(&self.outputs, "x");
        let filter = self
            .filter
            .as_ref()
            .map_or(String::new(), |filter| format!(" WHERE {filter}"));
        let group = if self.group.is_empty() {
            String::new()
        } else {
            format!(" GROUP BY {}", self.group.join(", "))
        };
        let having = self
            .having
            .map_or(String::new(), |having| format!(" HAVING {having}"));
        let distinct = if self.distinct { "DISTINCT " } else { "" };
        let from = self.from();
        let mut terms: Vec<String> = self
            .order
            .iter()
            .map(|(term, descending)| format!("{term}{}", if *descending { " DESC" } else { "" }))
            .collect();
        terms.extend_from_slice(tail);
        let order = if terms.is_empty() {
            String::new()
        } else {
            format!(" ORDER BY {}", terms.join(", "))
        };
        let limit = match self.limit.filter(|_| limit) {
            Some((limit, offset)) => format!(" LIMIT {limit} OFFSET {offset}"),
            None => String::new(),
        };
        let added = list(added, "o").into_iter();
        let sql = if let Some(with) = self.nested {
            // The keys of the rows go through the query around.
            if !tail.is_empty() && !self.counted {
                inner.extend(list(&self.keys(), "h"));
            }
            let inner = format!(
                "SELECT {distinct}{} FROM {from}{filter}{group}{having}",
                inner.join(", ")
            );
            let joined = self.outer.map_or(String::new(), |(at, table, column, op)| {
                format!(", \"s{table}.t\" u WHERE d.x{at} {op} u.{column}")
            });
            let (outputs, group) = if self.counted {
                (
                    vec!["d.x0".to_owned(), "count(*)".to_owned()],
                    " GROUP BY d.x0",
                )
            } else {
                let mut outputs: Vec<String> = (0..self.outputs.len())
                    .map(|at| format!("d.x{at}"))
                    .collect();
                if self.outer.is_some() {
                    outputs.push("u.id".to_owned());
                }
                (outputs, "")
            };
            let outputs: Vec<String> = list(&outputs, "y").into_iter().chain(added).collect();
            let outputs = outputs.join(", ");
            if with {
                format!("WITH d AS ({inner}) SELECT {outputs} FROM d{joined}{group}{order}{limit}")
            } else {
                format!("SELECT {outputs} FROM ({inner}) d{joined}{group}{order}{limit}")
            }
        } else {
            inner.extend(added);
            format!(
                "SELECT {distinct}{} FROM {from}{filter}{group}{having}{order}{limit}",
                inner.join(", ")
            )
        };
        Statement {
            sql,
            params: self.params.iter().cloned().map(Scalar::Text).collect(),
        }
    }

    /// The keys of both arms of a `UNION ALL` behind the number of the arm.
    fn numbers(&self, arm: usize) -> Vec<String> {
        let Some((op, second)) = &self.compound else {
            return Vec::new();
        };
        if *op != "UNION ALL" {
            return Vec::new();
        }
        let mut keys = [self, second.as_ref()][arm].keys();
        keys.resize(
            self.sources.len().max(second.sources.len()),
            "NULL".to_owned(),
        );
        std::iter::once(arm.to_string()).chain(keys).collect()
    }

    /// A compound, ordered by its two outputs and then by `numbers`.
    fn compound_text(&self, sorts: bool, identity: bool, limit: bool) -> Statement {
        let (op, second) = self.compound.as_ref().unwrap();
        let arms = [self, second.as_ref()]
            .into_iter()
            .enumerate()
            .map(|(n, arm)| {
                let mut outputs = vec![
                    format!("{} AS x0", arm.outputs[0]),
                    format!("{} AS x1", arm.outputs[1]),
                ];
                if sorts {
                    outputs.push(format!("{} AS o0", arm.outputs[0]));
                    outputs.push(format!("{} AS o1", arm.outputs[1]));
                }
                if identity {
                    let numbers = self.numbers(n).into_iter().enumerate();
                    outputs.extend(numbers.map(|(at, number)| format!("{number} AS h{at}")));
                }
                let filter = arm
                    .filter
                    .as_ref()
                    .map_or(String::new(), |filter| format!(" WHERE {filter}"));
                format!("SELECT {} FROM {}{filter}", outputs.join(", "), arm.from())
            });
        let mut sql = arms.collect::<Vec<_>>().join(&format!(" {op} "));
        sql += " ORDER BY 1, 2";
        if identity {
            for at in 0..self.hidden_count() {
                sql += &format!(", h{at}");
            }
        }
        if let Some((count, offset)) = self.limit.filter(|_| limit) {
            sql += &format!(" LIMIT {count} OFFSET {offset}");
        }
        Statement {
            sql,
            params: self
                .params
                .iter()
                .chain(&second.params)
                .cloned()
                .map(Scalar::Text)
                .collect(),
        }
    }

    pub(super) fn statement(&self) -> Statement {
        if self.compound.is_some() {
            return self.compound_text(false, false, true);
        }
        self.text(&[], &[], true)
    }

    fn sorts(&self) -> Vec<String> {
        self.order.iter().map(|order| order.0.clone()).collect()
    }

    pub(super) fn full(&self) -> Statement {
        if self.compound.is_some() {
            return self.compound_text(true, false, false);
        }
        self.text(&self.sorts(), &[], false)
    }

    pub(super) fn identity(&self) -> Statement {
        if self.compound.is_some() {
            return self.compound_text(true, true, false);
        }
        let hidden = self.hidden();
        let added: Vec<String> = self.sorts().into_iter().chain(hidden.clone()).collect();
        self.text(&added, &hidden, false)
    }

    pub(super) fn hidden_count(&self) -> usize {
        match self.compound {
            Some(_) => self.numbers(0).len(),
            None => self.hidden().len(),
        }
    }

    pub(super) fn sorted(&self) -> usize {
        match self.compound {
            Some(_) => 2,
            None => self.order.len(),
        }
    }

    pub(super) fn window(&self) -> (usize, Option<usize>) {
        (
            self.limit.map_or(0, |limit| limit.1),
            self.limit.map(|limit| limit.0),
        )
    }

    /// `IN` takes an element and a TEXT column only.
    pub(super) fn expected(&self) -> Expected {
        let second = self.compound.as_ref().and_then(|c| c.1.filter.as_ref());
        let refused = |filter: &String| {
            let text = |rest: &str| {
                TEXTS
                    .iter()
                    .any(|column| rest.split(' ').next() == Some(column))
            };
            let element = filter.split_once("IN (SELECT x.");
            let column = filter
                .strip_prefix("t0.")
                .filter(|_| filter.contains("IN (SELECT m.value"));
            element.is_some_and(|(_, rest)| !text(rest)) || column.is_some_and(|rest| !text(rest))
        };
        if self.filter.iter().chain(second).any(refused) {
            Expected::Sqlite(Reason::Never("IN of an element and another kind"))
        } else {
            Expected::Incremental
        }
    }

    /// Whether a guard can end the plan. `SUM` and `AVG` of a text end it.
    pub(super) fn either(&self) -> bool {
        let sum = |output: &String| {
            (output.starts_with("sum(") || output.starts_with("avg("))
                && output.ends_with(".value)")
        };
        self.mixed || self.outputs.iter().any(sum)
    }

    pub(super) fn reads(&self) -> Vec<usize> {
        let sql = self.statement().sql;
        (0..TABLES)
            .filter(|table| sql.contains(&format!("\"s{table}.t\"")))
            .collect()
    }

    pub(super) fn simpler(&self) -> Vec<Unnest> {
        let mut all = Vec::new();
        let mut with = |change: &dyn Fn(&mut Unnest)| {
            let mut next = self.clone();
            change(&mut next);
            if next != *self {
                all.push(next);
            }
        };
        with(&|next| next.filter = None);
        with(&|next| next.limit = None);
        with(&|next| next.having = None);
        with(&|next| (next.nested, next.counted, next.outer) = (None, false, None));
        with(&|next| next.outer = None);
        for at in 1..self.sources.len() {
            with(&|next| next.sources[at].on = None);
        }
        all
    }
}

fn pick<'a>(rng: &mut Rng, from: &'a [String]) -> &'a String {
    &from[rng.below(from.len())]
}

/// A condition of the last source and the ones before it.
fn condition(rng: &mut Rng, sources: &[Source], last: &Source) -> String {
    let mut all = sources.to_vec();
    all.push(last.clone());
    let lists: Vec<String> = all
        .iter()
        .filter(|source| source.list)
        .map(|source| source.alias.clone())
        .collect();
    let tables: Vec<String> = all
        .iter()
        .filter(|source| !source.list)
        .map(|source| source.alias.clone())
        .collect();
    let (list, table) = if last.list {
        (last.alias.clone(), pick(rng, &tables).clone())
    } else {
        (pick(rng, &lists).clone(), last.alias.clone())
    };
    let other = pick(rng, &lists);
    let column = ["id", "s", "so", "i", "b", "r", "k", "ko"][rng.below(8)];
    match rng.below(8) {
        0 => format!("{list}.value = {table}.{column}"),
        1 => format!("{table}.{column} = {list}.value"),
        2 => format!("{table}.id = {list}.value"),
        3 => format!("{list}.value <> {table}.{column}"),
        4 => format!("{list}.type = 'text'"),
        5 => format!("{list}.value = {other}.value"),
        6 => format!("{list}.key >= {table}.i"),
        _ => format!("({list}.value IS NULL OR {table}.{column} IS NOT NULL)"),
    }
}

fn sources(rng: &mut Rng, params: &mut Vec<String>) -> Vec<Source> {
    let table = |rng: &mut Rng, at: usize, join| Source {
        join,
        call: format!("\"s{}.t\"", rng.below(TABLES)),
        alias: format!("t{at}"),
        list: false,
        on: None,
    };
    let mut sources = vec![table(rng, 0, None)];
    let count = 1 + rng.below(3);
    // Where the first list goes.
    let first = 1 + rng.below(count);
    for at in 1..=count {
        let join = [", ", " JOIN ", " CROSS JOIN ", " LEFT JOIN "][rng.below(4)];
        let mut next = if at == first || at > first && rng.chance(50) {
            let tables: Vec<String> = sources
                .iter()
                .filter(|source| !source.list)
                .map(|source| source.alias.clone())
                .collect();
            let t = pick(rng, &tables).clone();
            let lists: Vec<&Source> = sources.iter().filter(|source| source.list).collect();
            let argument = match rng.below(8) {
                0 => format!("{t}.so"),
                1 => format!("{t}.so, '$.a'"),
                2 => format!("json_array({t}.s, {t}.i, {t}.k)"),
                3 => format!("CASE WHEN {t}.b THEN {t}.s ELSE {t}.so END"),
                4 if lists.is_empty() => {
                    params.push(LISTS[rng.below(LISTS.len())].to_owned());
                    "$1".to_owned()
                }
                4..=6 if !lists.is_empty() => {
                    let list = &lists[rng.below(lists.len())].alias;
                    format!("CASE WHEN {list}.type IN ('array', 'object') THEN {list}.value END")
                }
                _ => format!("{t}.s"),
            };
            let function = if rng.chance(25) {
                "json_tree"
            } else {
                "json_each"
            };
            Source {
                join: Some(join),
                call: format!("{function}({argument})"),
                alias: format!("l{at}"),
                list: true,
                on: None,
            }
        } else {
            table(rng, at, Some(join))
        };
        // A join of tables needs a condition to stay small.
        if join != ", " && join != " CROSS JOIN " && (!next.list || rng.chance(50))
            || join == " JOIN " && !next.list
        {
            next.on = Some(if sources.iter().all(|source| !source.list) && !next.list {
                format!("{}.id = t0.k", next.alias)
            } else {
                condition(rng, &sources, &next)
            });
        }
        sources.push(next);
    }
    sources
}

/// A query of the lists with no clause on top.
fn plain(rng: &mut Rng) -> Unnest {
    let mut params = Vec::new();
    let sources = sources(rng, &mut params);
    Unnest {
        filter: None,
        distinct: false,
        outputs: Vec::new(),
        group: Vec::new(),
        having: None,
        order: Vec::new(),
        limit: None,
        nested: None,
        counted: false,
        params,
        sources,
        mixed: false,
        outer: None,
        compound: None,
    }
}

fn lists(query: &Unnest) -> Vec<String> {
    query
        .sources
        .iter()
        .filter(|source| source.list)
        .map(|source| source.alias.clone())
        .collect()
}

/// The TEXT columns, which alone compare with an element.
const TEXTS: [&str; 5] = ["id", "s", "so", "k", "ko"];

/// A column of any kind, more often a TEXT one.
fn column(rng: &mut Rng) -> &'static str {
    if rng.chance(70) {
        TEXTS[rng.below(TEXTS.len())]
    } else {
        COLUMNS[rng.below(COLUMNS.len())]
    }
}

/// `IN` of a query over lists, of an element in a query of a column, or
/// `EXISTS` of a row with a TEXT column equal to an element.
fn within(rng: &mut Rng, query: &Unnest) -> String {
    let list = pick(rng, &lists(query)).clone();
    let table = rng.below(TABLES);
    let not = if rng.chance(25) { "NOT " } else { "" };
    let argument = ["s", "so"][rng.below(2)];
    match rng.below(4) {
        0 => format!(
            "{list}.value {not}IN (SELECT x.{} FROM \"s{table}.t\" x)",
            column(rng)
        ),
        1 => format!(
            "t0.{} {not}IN (SELECT m.value FROM \"s{table}.t\" x, json_each(x.{argument}) m)",
            column(rng)
        ),
        2 => format!(
            "t0.{} {not}IN (SELECT m.value FROM json_each(t0.{argument}) m)",
            column(rng)
        ),
        _ => format!(
            "{not}EXISTS (SELECT 1 FROM \"s{table}.t\" x WHERE x.{} = {list}.value)",
            TEXTS[rng.below(TEXTS.len())]
        ),
    }
}

/// Makes two arms of `query`. A set operation takes elements only, since it
/// needs the same kind in both arms.
fn compound(rng: &mut Rng, mut query: Unnest) -> Unnest {
    let op = ["UNION", "UNION ALL", "INTERSECT", "EXCEPT"][rng.below(4)];
    let mut second = plain(rng);
    if op == "UNION ALL" && rng.chance(30) {
        second.sources.truncate(1);
        second.params.clear();
    }
    if !query.params.is_empty() {
        for source in &mut second.sources {
            source.call = source.call.replace("$1", "$2");
        }
    }
    let mixed = query.mixed;
    for arm in [&mut query, &mut second] {
        let lists = lists(arm);
        let mut columns: Vec<String> = Vec::new();
        for list in &lists {
            for column in ["value", "value", "value", "type", "key", "atom", "id"] {
                columns.push(format!("{list}.{column}"));
            }
        }
        if op == "UNION ALL" {
            columns.extend(["t0.id", "t0.s", "t0.i"].map(str::to_owned));
            // 1.0 of a column beside 1 of an element.
            if mixed {
                columns.push("t0.r".to_owned());
            }
        }
        if columns.is_empty() {
            columns = ["t0.id", "t0.s", "t0.i"].map(str::to_owned).to_vec();
        }
        arm.outputs = vec![pick(rng, &columns).clone(), pick(rng, &columns).clone()];
        if rng.chance(20) && !lists.is_empty() {
            arm.filter = Some(within(rng, arm));
        }
    }
    if rng.chance(30) {
        query.limit = Some((1 + rng.below(6), rng.below(3)));
    }
    second.mixed = query.mixed;
    query.compound = Some((op, Box::new(second)));
    query
}

pub(super) fn generate(rng: &mut Rng) -> Unnest {
    let mut query = plain(rng);
    query.mixed = rng.chance(30);
    if rng.chance(15) {
        return compound(rng, query);
    }
    let mut values = Vec::new();
    for source in &query.sources {
        let alias = &source.alias;
        if source.list {
            for column in ["value", "value", "type", "key", "atom", "id"] {
                values.push(format!("{alias}.{column}"));
            }
        } else {
            for column in ["id", "s", "i", "b", "r"] {
                values.push(format!("{alias}.{column}"));
            }
        }
    }
    let lists = lists(&query);
    if rng.chance(40) {
        let (last, before) = query.sources.split_last().unwrap();
        query.filter = Some(condition(rng, before, last));
    }
    if rng.chance(12) {
        query.filter = Some(within(rng, &query));
    }
    let list = pick(rng, &lists).clone();
    match rng.below(10) {
        // Groups and totals.
        0..3 => {
            let keys = [
                "t0.id".to_owned(),
                format!("{list}.value"),
                format!("{list}.type"),
                format!("{list}.key"),
            ];
            query.group.push(pick(rng, &keys).clone());
            if rng.chance(30) {
                let key = pick(rng, &keys).clone();
                if !query.group.contains(&key) {
                    query.group.push(key);
                }
            }
            query.outputs.clone_from(&query.group);
            let aggregates = [
                "count(*)".to_owned(),
                format!("count({list}.value)"),
                format!("count(DISTINCT {list}.value)"),
                format!("sum({list}.id)"),
                format!("total({list}.id)"),
                format!("max({list}.type)"),
                format!("sum({list}.value)"),
                format!("avg({list}.value)"),
                format!("min({list}.value)"),
                format!("max({list}.value)"),
                "min(t0.i)".to_owned(),
            ];
            for _ in 0..1 + rng.below(3) {
                let aggregate = pick(rng, &aggregates).clone();
                if !query.outputs.contains(&aggregate) {
                    query.outputs.push(aggregate);
                }
            }
            if rng.chance(25) {
                query.having = Some("count(*) > 1");
            }
        }
        3 => {
            query.distinct = true;
            query.outputs.push(format!("{list}.value"));
            if rng.chance(50) {
                query.outputs.push(pick(rng, &values).clone());
                query.outputs.dedup();
            }
        }
        shape => {
            for _ in 0..2 + rng.below(3) {
                query.outputs.push(pick(rng, &values).clone());
            }
            if rng.chance(12) {
                let (table, column) = (rng.below(TABLES), TEXTS[rng.below(TEXTS.len())]);
                query.outputs.push(format!(
                    "(SELECT count(*) FROM \"s{table}.t\" x WHERE x.{column} = {list}.value)"
                ));
            }
            if shape == 4 || shape == 5 {
                // Ties go by the whole identity of a row, as in the plan.
                let ids: Vec<String> = query
                    .sources
                    .iter()
                    .map(|source| format!("{}.id", source.alias))
                    .collect();
                let ids = ids.join(", ");
                query.outputs.push(match rng.below(4) {
                    0 => format!(
                        "row_number() OVER (PARTITION BY t0.id ORDER BY {list}.type, {ids})"
                    ),
                    1 => format!("count(*) OVER (PARTITION BY {list}.value)"),
                    2 => format!("sum({list}.id) OVER (PARTITION BY t0.id)"),
                    _ => format!("rank() OVER (ORDER BY {list}.type)"),
                });
            } else if (6..8).contains(&shape) {
                query.nested = Some(rng.chance(30));
                query.counted = rng.chance(30);
                if !query.counted && rng.chance(50) {
                    // An element of the query in FROM, against a column.
                    query.outputs[0] = format!("{list}.value");
                    // An unequal one makes too many rows of a large join.
                    let ops = if query.sources.len() > 2 { 3 } else { 5 };
                    let op = ["=", "=", "=", "<>", "<"][rng.below(ops)];
                    let column = COLUMNS[rng.below(COLUMNS.len())];
                    query.outer = Some((0, rng.below(TABLES), column, op));
                }
            }
        }
    }
    // A term of ORDER BY is a term of the query around, if there is one.
    let terms: Vec<String> = if query.counted {
        vec!["d.x0".to_owned(), "count(*)".to_owned()]
    } else if query.nested.is_some() {
        let joined = query.outer.map(|_| "u.id".to_owned());
        (0..query.outputs.len())
            .map(|at| format!("d.x{at}"))
            .chain(joined)
            .collect()
    } else {
        query
            .outputs
            .iter()
            .filter(|output| !output.contains("OVER") && !output.starts_with('('))
            .cloned()
            .collect()
    };
    for _ in 0..rng.below(3) {
        let term = pick(rng, &terms).clone();
        if query.order.iter().all(|order| order.0 != term) {
            query.order.push((term, rng.chance(30)));
        }
    }
    if rng.chance(30) {
        query.limit = Some((1 + rng.below(6), rng.below(3)));
    }
    query
}
