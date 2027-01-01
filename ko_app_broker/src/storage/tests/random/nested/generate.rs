//! The random choices of a nested query.

use super::{COLUMNS, Nested, Part, Source, plain, turning};
use crate::storage::tests::random::data::Rng;
use crate::storage::tests::random::query::TABLES;
use crate::storage::tests::random::written::UNDECIDED;

fn undecided(text: &str) -> Part {
    Part {
        refused: Some(UNDECIDED),
        ..plain(text)
    }
}

fn pick<'a>(rng: &mut Rng, values: &[&'a str]) -> &'a str {
    values[rng.below(values.len())]
}

fn source(rng: &mut Rng, depth: usize) -> Source {
    let table = rng.below(TABLES);
    match rng.below(14) {
        12 | 13 => Source::Computed(table, rng.chance(40)),
        0..=3 => Source::Table(table),
        4 | 5 => Source::Plain {
            table,
            id: rng.chance(60),
        },
        6 | 7 => Source::Grouped(table),
        8 if rng.chance(50) => Source::Distinct(table),
        8 => Source::Chain {
            table,
            length: 2 + rng.below(5),
            twice: rng.chance(60),
        },
        9 => Source::Joined(table, rng.below(TABLES)),
        _ if depth < 2 => match source(rng, depth + 1) {
            chain @ Source::Chain { .. } => chain,
            inner => Source::Over(Box::new(inner)),
        },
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
    let (text, form, truth) = match rng.below(14) {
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
            refused = hides.then_some("by a key without a correlation");
            (text, "scalar by key", false)
        }
        10 => {
            let column = pick(rng, &["s", "i", "ko"]);
            let desc = if rng.chance(50) { " DESC" } else { "" };
            let text =
                format!("(SELECT {q}.{column} {from} ORDER BY {q}.i{desc}, {q}.s, {q}.id LIMIT 1)");
            (text, "scalar first", false)
        }
        11 => {
            // (d) Only the first row counts, so most of these have many rows.
            let column = pick(rng, &["k", "ko", "i", "io"]);
            let mut inner = format!("SELECT {q}.{column} FROM {table} AS {q}");
            if rng.chance(25) {
                inner += &format!(" {}", condition.trim_start());
            }
            if rng.chance(60) {
                inner += &format!(" ORDER BY {q}.id");
                if rng.chance(30) {
                    inner += " LIMIT 1";
                }
            }
            refused = Some("IN with a scalar subquery");
            let outer = if column == "k" && has_id {
                "id"
            } else {
                column
            };
            (
                format!("a0.{outer} {not}IN (({inner}))"),
                "d in a scalar subquery",
                true,
            )
        }
        12 => {
            let text = format!("(SELECT {q}.s FROM {table} AS {q} WHERE {q}.id = a0.k LIMIT 1)");
            refused = hides.then_some("by a key without a correlation");
            (text, "scalar by key with LIMIT 1", false)
        }
        _ => {
            let ordered = format!("SELECT {q}.s {from} ORDER BY {q}.i, {q}.s, {q}.id");
            let (text, why) = match rng.below(6) {
                0 => (
                    format!("(SELECT COUNT(*) {from} GROUP BY {q}.k ORDER BY 1 LIMIT 1)"),
                    "a scalar subquery with GROUP BY",
                ),
                1 => (
                    format!("EXISTS (SELECT COUNT(*) {from})"),
                    "EXISTS over an aggregate",
                ),
                2 => (
                    format!("({ordered} LIMIT 1 OFFSET 1)"),
                    "a scalar subquery with OFFSET",
                ),
                3 => (
                    format!("({ordered} LIMIT 2)"),
                    "a scalar subquery with LIMIT 2",
                ),
                4 => (
                    format!("a0.k IN (SELECT DISTINCT {q}.id {from})"),
                    "IN over DISTINCT",
                ),
                5 => (
                    format!("a0.k IN (SELECT MAX({q}.id) {from})"),
                    "IN over an aggregate",
                ),
                _ => (
                    format!("a0.k IN (SELECT {q}.id {from} LIMIT 1)"),
                    "IN with a LIMIT",
                ),
            };
            refused = Some(why);
            let truth = !why.starts_with("a scalar");
            (text, "refused", truth)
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
        let wrapper = rng.below(3);
        let text = &part.text;
        part.text = match (truth, wrapper) {
            (true, 0) => format!("CASE WHEN {text} THEN a0.i END"),
            (true, _) => format!("coalesce({text}, FALSE) OR a0.i > 0"),
            (false, 0) => format!("coalesce({text}, 0)"),
            (false, 1) => format!("{text} IS NULL"),
            (false, _) => format!("a0.i || '-' || {text}"),
        };
    }
    part
}

/// An operator around `value`, which shows lost parentheses.
fn around(rng: &mut Rng, value: &str) -> String {
    match rng.below(10) {
        0 => format!("{value} * 2"),
        1 => format!("10 - {value}"),
        2 => format!("{value} - a0.i"),
        3 => format!("a0.i * {value}"),
        4 => format!("- {value}"),
        5 => format!("NOT {value}"),
        6 => format!("{value} < a0.i"),
        7 => format!("a0.k < {value}"),
        8 => format!("{value} || 'x'"),
        _ => format!("{value} = 0"),
    }
}

/// A correlated scalar subquery with an operator of its own, under another.
fn operated(rng: &mut Rng, has_id: bool) -> Part {
    let inner = pick(
        rng,
        &[
            "MAX(q.i) + 1",
            "MAX(q.i) - MIN(q.i)",
            "COUNT(*) * 2 + 1",
            "- MAX(q.i)",
            "MAX(q.s) || 'a'",
            "MAX(q.i) IS NULL",
            "MAX(q.i) > 1",
            "COUNT(*) > 1 AND MAX(q.i) > 0",
            "COUNT(*) > 1 OR MAX(q.i) > 0",
            "NOT COUNT(*)",
            "CASE WHEN COUNT(*) > 1 THEN 1 ELSE MAX(q.i) END",
        ],
    );
    let table = rng.below(TABLES);
    let key = if has_id && rng.chance(50) { "id" } else { "k" };
    let value = format!("(SELECT {inner} FROM \"s{table}.t\" AS q WHERE q.k = a0.{key})");
    Part {
        text: around(rng, &value),
        form: "f operator around a scalar",
        refused: None,
    }
}

/// A query whose plan is right until a column below it changes its kind.
fn turns(rng: &mut Rng) -> Nested {
    let table = rng.below(TABLES);
    let kind = rng.below(3);
    let inner = turning(table, kind);
    let aggregate = if kind == 2 { "SUM" } else { "MAX" };
    let mut query = Nested {
        with: rng.chance(50),
        materialized: rng.chance(25),
        sources: vec![Source::Turning(table, kind)],
        inputs: vec![0],
        left: false,
        on: None,
        turn: Some(table),
        group: None,
        single: false,
        outputs: vec![plain("a0.id"), plain("a0.z")],
        filter: Vec::new(),
        order: Vec::new(),
        window: None,
    };
    match rng.below(4) {
        // The column of a derived table or a CTE decides groups.
        0 => {
            query.group = Some("a0.z".to_owned());
            query.outputs = vec![plain("a0.z"), plain("COUNT(*)")];
        }
        1 => {
            query.group = Some("a0.k".to_owned());
            query.outputs = vec![plain("a0.k"), plain(&format!("{aggregate}(a0.z)"))];
        }
        shape => {
            query.sources = vec![Source::Table(rng.below(TABLES))];
            query.outputs = vec![plain("a0.id")];
            let part = if shape == 2 {
                format!("(SELECT {aggregate}(q.z) FROM {inner} AS q WHERE q.k = a0.k)")
            } else {
                format!("a0.i IN (SELECT q.z FROM {inner} AS q)")
            };
            query.outputs.push(Part {
                text: part,
                form: if shape == 2 { "scalar aggregate" } else { "in" },
                refused: None,
            });
        }
    }
    for (term, _) in query.identity_terms() {
        query.order.push((plain(&term), false));
    }
    query
}

pub(in crate::storage::tests::random) fn generate(rng: &mut Rng) -> Nested {
    if rng.chance(15) {
        return turns(rng);
    }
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
    let shape = rng.below(100);
    let mut group = None;
    let mut single = false;
    let mut on = None;
    let mut outputs = Vec::new();
    let mut filter = Vec::new();
    let mut order = Vec::new();
    if shape < 10 {
        group = Some("a0.k".to_owned());
        outputs = vec![plain("a0.k"), plain("COUNT(*)"), plain("SUM(a0.io)")];
    } else if shape < 18 {
        // (a) An aggregate with a nested value, often over no rows.
        single = true;
        outputs = vec![plain("COUNT(*)"), plain("SUM(a0.io)")];
        let table = format!("\"s{}.t\"", rng.below(TABLES));
        let (text, form) = match rng.below(4) {
            0 => (format!("EXISTS (SELECT 1 FROM {table} AS q)"), "exists"),
            1 => (
                format!("(SELECT COUNT(*) FROM {table} AS q)"),
                "scalar aggregate",
            ),
            2 => (
                format!("(SELECT MAX(q.s) FROM {table} AS q)"),
                "scalar aggregate",
            ),
            _ => (
                format!("COUNT(*) + (SELECT COUNT(q.io) FROM {table} AS q)"),
                "scalar aggregate",
            ),
        };
        outputs.push(Part {
            text,
            form,
            refused: None,
        });
        if rng.chance(20) {
            outputs.push(undecided("a0.s"));
        }
        if rng.chance(60) {
            let test = pick(rng, &["a0.i > 5", "a0.i > 0", "a0.s = 'a'"]);
            filter.push(plain(test));
        }
    } else if shape < 26 {
        // (c) The key of a derived table that the left join pads.
        let second = match rng.below(5) {
            3 | 4 => Source::GroupedNullable(rng.below(TABLES)),
            0 => Source::Grouped(rng.below(TABLES)),
            1 => Source::Plain {
                table: rng.below(TABLES),
                id: true,
            },
            _ => Source::Joined(rng.below(TABLES), rng.below(TABLES)),
        };
        let key = match second {
            Source::GroupedNullable(_) => "g",
            _ => "id",
        };
        group = Some(format!("a1.{key}"));
        // Not by its key, so that the key can be `NULL`.
        on = Some("a1.k = a0.id".to_owned());
        sources.truncate(1);
        if !sources[0].has_id() {
            sources[0] = Source::Table(rng.below(TABLES));
        }
        sources.push(second);
        inputs = vec![0, 1];
        outputs = [
            &format!("a1.{key}"),
            "a1.k",
            "a1.i",
            "a1.s",
            "COUNT(*)",
            &format!("COUNT(a1.{key})"),
        ]
        .map(plain)
        .to_vec();
        if key == "g" {
            for part in &mut outputs[1..4] {
                *part = undecided(&part.text);
            }
        }
    } else if shape < 36 {
        // A derived column that the groups of a left join mix or not.
        sources.truncate(1);
        if !sources[0].has_id() {
            sources[0] = Source::Table(rng.below(TABLES));
        }
        let table = rng.below(TABLES);
        let left = pick(
            rng,
            &["a0.i > 0", "a0.i > 1", "a0.s = 'a'", "a0.io IS NULL"],
        );
        let (second, term, key, column) = match rng.below(3) {
            // (c1) One row for all, joined on the left side only.
            0 => (
                Source::Counted(table),
                left.to_owned(),
                pick(rng, &["a0.ko", "a0.i", "a0.s"]),
                undecided("a1.i"),
            ),
            // (c2) The group of `NULL` has the padded rows too.
            1 => (
                Source::GroupedNullable(table),
                format!("a1.g IS NULL AND {left}"),
                "a1.g",
                undecided("a1.i"),
            ),
            _ => (
                Source::Grouped(table),
                "a1.id = a0.id".to_owned(),
                "a0.id",
                plain("a1.i"),
            ),
        };
        sources.push(second);
        inputs = vec![0, 1];
        on = Some(term);
        group = Some(key.to_owned());
        outputs = vec![plain(key), column, plain("COUNT(*)")];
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
        if rng.chance(20) {
            outputs.push(operated(rng, has_id));
        }
        // The same around a derived column that is an expression.
        let computed = matches!(sources[0], Source::Computed(..));
        let column = |rng: &mut Rng| {
            let name = pick(rng, &["k", "ko", "i", "io", "s"]);
            plain(&around(rng, &format!("a0.{name}")))
        };
        if computed {
            outputs.push(column(rng));
            if rng.chance(30) {
                filter.push(column(rng));
            }
            if rng.chance(30) {
                order.push((column(rng), rng.chance(40)));
            }
        }
        if rng.chance(8) {
            filter.push(operated(rng, has_id));
        }
        if rng.chance(8) {
            order.push((operated(rng, has_id), rng.chance(40)));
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
    // (b) The aggregates of one correlation, also over no rows.
    if group.is_none() && !single && has_id && rng.chance(10) {
        let table = format!("\"s{}.t\"", rng.below(TABLES));
        for aggregate in ["COUNT(q.io)", "SUM(q.io)", "TOTAL(q.io)"] {
            outputs.push(Part {
                text: format!("(SELECT {aggregate} FROM {table} AS q WHERE q.k = a0.id)"),
                form: "b total",
                refused: None,
            });
        }
    }
    let mut query = Nested {
        with: rng.chance(35),
        materialized: rng.chance(25),
        sources,
        inputs,
        left: rng.chance(50),
        group,
        single,
        on,
        turn: None,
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

fn limited(rng: &mut Rng, inner: Source) -> Source {
    let order = rng
        .chance(85)
        .then(|| (pick(rng, &COLUMNS), rng.chance(40)));
    Source::Limited {
        inner: Box::new(inner),
        order,
        limit: if rng.chance(4) { 0 } else { 1 + rng.below(6) },
        offset: if rng.chance(65) { 0 } else { 1 + rng.below(3) },
    }
}

/// A query over the rows that a LIMIT in FROM takes.
pub(in crate::storage::tests::random) fn generate_limited(rng: &mut Rng) -> Nested {
    let table = rng.below(TABLES);
    let inner = match rng.below(12) {
        0..=3 => Source::Table(table),
        4 => Source::Plain { table, id: true },
        5 => Source::Grouped(table),
        6 => Source::Distinct(table),
        7 | 8 => Source::Halves(table),
        _ => limited(rng, Source::Table(table)),
    };
    let halves = matches!(inner, Source::Halves(_));
    let mut sources = vec![limited(rng, inner)];
    let mut inputs = vec![0];
    let has_id = sources[0].has_id();
    let shape = rng.below(100);
    if shape >= 40 && rng.chance(30) {
        if has_id && !halves && rng.chance(40) {
            inputs.push(0);
        } else {
            sources.push(Source::Table(rng.below(TABLES)));
            inputs.push(1);
        }
    }
    let mut group = None;
    let mut single = false;
    let mut outputs = Vec::new();
    let mut order = Vec::new();
    if shape < 25 {
        group = Some("a0.k".to_owned());
        outputs = vec![plain("a0.k"), plain("COUNT(*)"), plain("SUM(a0.io)")];
        if rng.chance(60) {
            order.push((plain("a0.k"), rng.chance(40)));
        }
    } else if shape < 40 {
        single = true;
        outputs = vec![plain("COUNT(*)"), plain("SUM(a0.io)"), plain("MAX(a0.s)")];
    } else {
        if has_id {
            outputs.push(plain("a0.id"));
        }
        for at in 0..inputs.len() {
            let column = pick(rng, &COLUMNS);
            outputs.push(plain(&format!("a{at}.{column}")));
        }
        if rng.chance(40) {
            let column = pick(rng, &COLUMNS);
            order.push((plain(&format!("a0.{column}")), rng.chance(40)));
        }
    }
    let mut query = Nested {
        with: inputs == [0, 0] || rng.chance(40),
        materialized: rng.chance(25),
        sources,
        inputs,
        left: rng.chance(50),
        group,
        single,
        on: None,
        turn: None,
        outputs,
        filter: Vec::new(),
        order,
        window: None,
    };
    // Also a total order, which `a0.id` alone is not for the two halves.
    if !query.single && query.group.is_none() && (halves || rng.chance(40)) {
        for (term, shown) in query.identity_terms() {
            if shown && !query.order.iter().any(|o| o.0.text == term) {
                query.order.push((plain(&term), false));
            }
        }
    }
    if !query.order.is_empty() && rng.chance(15) {
        query.window = Some((1 + rng.below(5), rng.below(3)));
    }
    query
}
