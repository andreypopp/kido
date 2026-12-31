use super::EITHER;
use super::Single;
use crate::storage::tests::random::data::Rng;
use crate::storage::tests::random::query::TABLES;
use crate::storage::tests::random::written::UNDECIDED;

fn pick<'a>(rng: &mut Rng, values: &[&'a str]) -> &'a str {
    values[rng.below(values.len())]
}

fn table(rng: &mut Rng) -> String {
    format!("\"s{}.t\"", rng.below(TABLES))
}

fn case(form: &'static str) -> Single {
    Single {
        with: String::new(),
        outputs: Vec::new(),
        rest: String::new(),
        order: Vec::new(),
        params: Vec::new(),
        arms: String::new(),
        refused: None,
        skipped: 0,
        form,
    }
}

/// Adds the output `expression` with the name `x` and its position.
fn output(query: &mut Single, expression: &str) {
    let at = query.outputs.len();
    query.outputs.push(format!("{expression} AS x{at}"));
}

fn by_first(query: &mut Single, value: &str) {
    query.order = vec![("x0".to_owned(), value.to_owned())];
}

/// A query without correlation that always gives one row, or else one that
/// can give none.
fn scalar(rng: &mut Rng, table: &str, one_row: bool) -> String {
    if !one_row {
        return format!("(SELECT q.s FROM {table} AS q ORDER BY q.i, q.s, q.id LIMIT 1)");
    }
    let query = pick(
        rng,
        &[
            "(SELECT COUNT(*) FROM T AS q)",
            "(SELECT MAX(q.k) FROM T AS q)",
            "(SELECT SUM(q.io) FROM T AS q WHERE q.i > 0)",
            "(SELECT TOTAL(q.r) FROM T AS q)",
            "(SELECT coalesce(avg(q.r), 0) FROM T AS q)",
            "(SELECT coalesce(avg(q.i), 0) FROM T AS q WHERE q.b)",
            "EXISTS (SELECT 1 FROM T AS q WHERE q.i > 0)",
            "NOT EXISTS (SELECT 1 FROM T AS q WHERE q.b)",
        ],
    );
    query
        .replace(" T ", &format!(" {table} "))
        .replace(" T)", &format!(" {table})"))
}

/// A row beside an aggregate without `GROUP BY`.
fn beside(rng: &mut Rng) -> Single {
    let mut query = case("h one row beside an aggregate");
    let outer = table(rng);
    // Often the table of the queries is the one around them.
    let inner = if rng.chance(50) {
        outer.clone()
    } else {
        table(rng)
    };
    let aggregate = pick(
        rng,
        &[
            "COUNT(*)",
            "SUM(a0.io)",
            "MAX(a0.i)",
            "COUNT(a0.ko)",
            "MIN(a0.k)",
        ],
    );
    output(&mut query, aggregate);
    by_first(&mut query, aggregate);
    let in_having = rng.chance(20);
    let count = if in_having { 0 } else { 1 + rng.below(2) };
    for _ in 0..count {
        let text = scalar(rng, &inner, true);
        output(&mut query, &text);
    }
    if rng.chance(15) {
        output(&mut query, "COUNT(*) FILTER (WHERE a0.i > $1)");
        query.params.push(rng.below(3) as i64);
    }
    query.rest = format!(" FROM {outer} AS a0");
    if rng.chance(35) {
        let filter = pick(rng, &["a0.i > 0", "a0.b", "a0.i > 99", "a0.s = 'a'"]);
        query.rest += &format!(" WHERE {filter}");
    }
    if in_having || rng.chance(35) {
        let having = match rng.below(5) {
            0 => "COUNT(*) > 1".to_owned(),
            1 => "COUNT(*) > 0".to_owned(),
            2 => format!("(SELECT COUNT(*) FROM {inner} AS q) > 2"),
            3 => format!("EXISTS (SELECT 1 FROM {inner} AS q WHERE q.b)"),
            _ => "x0 IS NOT NULL".to_owned(),
        };
        query.rest += &format!(" HAVING {having}");
    } else if rng.chance(30) {
        query.order = vec![(
            format!("(SELECT COUNT(*) FROM {inner} AS q) + x0"),
            format!("(SELECT COUNT(*) FROM {inner} AS q) + {aggregate}"),
        )];
    }
    let special = rng.below(20);
    // These rename the first output.
    if matches!(special, 1 | 2) {
        query.rest = query.rest.replace(" HAVING x0 IS NOT NULL", "");
    }
    match special {
        // A column outside the aggregates.
        0 => {
            query.skipped = 1 << query.outputs.len();
            output(&mut query, "a0.s");
            query.refused = Some(UNDECIDED);
        }
        // A name that is a column and an alias.
        1 => {
            query.outputs[0] = format!("{aggregate} AS i");
            query.order = vec![("i".to_owned(), aggregate.to_owned())];
            let from = query.rest.split(" HAVING ").next().unwrap_or_default();
            query.rest = format!("{from} HAVING i > 0");
            query.refused = Some(UNDECIDED);
        }
        2 => {
            query.outputs[0] = format!("{aggregate} AS i");
            query.order = vec![("i + 1".to_owned(), "a0.i + 1".to_owned())];
            query.refused = Some("an alias that is a column, in ORDER BY");
        }
        3 => {
            let text = format!("MAX(a0.k) IN (SELECT q.k FROM {inner} AS q)");
            output(&mut query, &text);
            query.refused = Some("IN after an aggregate");
        }
        4 => {
            query.params.clear();
            query.params.push(rng.below(3) as i64);
            query.outputs.retain(|o| !o.contains("$1"));
            output(&mut query, "COUNT(*) FILTER (WHERE a0.i > $1)");
            output(&mut query, "SUM(a0.io) FILTER (WHERE a0.i > $1)");
            query.refused = Some(EITHER);
        }
        _ => {}
    }
    query
}

/// `SELECT` without `FROM`.
fn without_from(rng: &mut Rng) -> Single {
    let mut query = case("i SELECT without FROM");
    let shared = table(rng);
    let count = 1 + rng.below(3);
    let none_always = rng.chance(10);
    for at in 0..count {
        let inner = if rng.chance(60) {
            shared.clone()
        } else {
            table(rng)
        };
        let one_row = !none_always && (at == 0 || rng.chance(75));
        let text = scalar(rng, &inner, one_row);
        output(&mut query, &text);
    }
    let first = query.outputs[0].trim_end_matches(" AS x0").to_owned();
    by_first(&mut query, &first);
    if none_always {
        query.refused = Some("no query that always has one row");
    } else if rng.chance(10) {
        query.rest = format!(" WHERE EXISTS (SELECT 1 FROM {shared} AS q)");
        query.refused = Some("SELECT without FROM with WHERE");
    } else if rng.chance(10) {
        let text = format!("(SELECT (SELECT COUNT(*) FROM {shared} AS q))");
        output(&mut query, &text);
        query.refused = Some("SELECT without FROM in an expression");
    }
    // A real average or total that decides the order.
    if query.refused.is_none()
        && ["TOTAL(q.r)", "avg(q.r)"]
            .iter()
            .any(|sum| first.contains(sum))
    {
        query.refused = Some("a sum of reals in ORDER BY");
    }
    query
}

/// A sum of reals of a nested query in an expression.
fn reals(rng: &mut Rng) -> Single {
    let mut query = case("j a sum of reals in an expression");
    let inner = table(rng);
    let outer = if rng.chance(50) {
        inner.clone()
    } else {
        table(rng)
    };
    let sum = pick(rng, &["SUM(r)", "AVG(r)", "TOTAL(r)"]);
    let shown = pick(
        rng,
        &[
            "round(d.t * 2, 3)",
            "d.t + 1",
            "coalesce(d.t, 0) - d.n",
            "CASE WHEN d.n > 1 THEN d.t END",
            "-d.t",
        ],
    );
    let grouped = format!("SELECT k AS g, {sum} AS t, COUNT(*) AS n FROM {inner} GROUP BY k");
    // As a derived table, a CTE, or through two levels.
    let source = match rng.below(4) {
        0 => {
            query.with = format!("WITH c AS ({grouped}) ");
            "c AS d".to_owned()
        }
        1 => format!("(SELECT g, t * 2 AS t, n FROM ({grouped})) AS d"),
        _ => format!("({grouped}) AS d"),
    };
    if rng.chance(25) {
        // A query in an expression, for each row or for all.
        let filter = pick(rng, &[" WHERE q.k = a0.id", ""]);
        let text = format!("(SELECT {sum} FROM {inner} AS q{filter})");
        output(&mut query, "a0.id");
        output(&mut query, &format!("{text} * 2"));
        query.rest = format!(" FROM {outer} AS a0");
        by_first(&mut query, "a0.id");
        if rng.chance(30) {
            query.rest += &format!(" WHERE {text} > 0");
            query.refused = Some("a sum of reals in WHERE");
        }
        return query;
    }
    output(&mut query, "d.g");
    output(&mut query, shown);
    query.rest = format!(" FROM {source}");
    by_first(&mut query, "d.g");
    match rng.below(14) {
        0 => {
            query.rest += " WHERE d.t > 0";
            query.refused = Some("a sum of reals in WHERE");
        }
        1 => {
            query.order.insert(0, ("d.t".to_owned(), "d.t".to_owned()));
            query.refused = Some("a sum of reals in ORDER BY");
        }
        2 => {
            query.outputs = vec!["d.t AS x0".to_owned(), "COUNT(*) AS x1".to_owned()];
            query.rest += " GROUP BY d.t";
            by_first(&mut query, "d.t");
            query.refused = Some("a sum of reals in GROUP BY");
        }
        3 => {
            query.outputs = vec!["DISTINCT d.t AS x0".to_owned()];
            by_first(&mut query, "d.t");
            query.refused = Some("a sum of reals in DISTINCT");
        }
        4 => {
            query.outputs = vec!["d.g AS x0".to_owned(), "COUNT(*) AS x1".to_owned()];
            query.rest += " GROUP BY d.g HAVING SUM(d.t) > 0";
            query.refused = Some("a sum of reals in HAVING");
        }
        5 => {
            query.outputs.push("a0.id AS x2".to_owned());
            query.rest += &format!(" JOIN {outer} AS a0 ON a0.r = d.t");
            query.order.push(("x2".to_owned(), "a0.id".to_owned()));
            query.refused = Some("a sum of reals in ON");
        }
        6..10 => {
            let all = if rng.chance(75) { " ALL" } else { "" };
            query.outputs = vec![
                "'a' AS x0".to_owned(),
                "d.g AS x1".to_owned(),
                format!("{shown} AS x2"),
            ];
            query.arms = format!(" UNION{all} SELECT 'b', id, r FROM {outer}");
            query.order = vec![
                ("x0".to_owned(), "x0".to_owned()),
                ("x1".to_owned(), "x1".to_owned()),
            ];
            if all.is_empty() {
                query.refused = Some("a sum of reals in UNION");
            }
        }
        _ => {}
    }
    query
}

/// Groups by the primary key of a derived table that a left join can pad.
fn padded(rng: &mut Rng) -> Single {
    let mut query = case("k group by the key of a padded derived table");
    let outer = table(rng);
    let inner = if rng.chance(40) {
        outer.clone()
    } else {
        table(rng)
    };
    let joined = rng.chance(10);
    let filter = pick(rng, &["", "", " WHERE i > 0", " WHERE b"]);
    let derived = if joined {
        format!("(SELECT x.id, x.k, y.s FROM {inner} AS x JOIN {inner} AS y ON y.id = x.k)")
    } else {
        format!("(SELECT id, k, s FROM {inner}{filter})")
    };
    let on = pick(rng, &["d.k = a0.id", "d.k = a0.id", "d.id = a0.k"]);
    output(&mut query, "d.id");
    output(&mut query, "COUNT(*)");
    output(&mut query, "d.s");
    for text in ["d.k", "MIN(a0.s)", "SUM(a0.io)", "COUNT(d.k)"] {
        if rng.chance(40) {
            output(&mut query, text);
        }
    }
    query.rest = format!(" FROM {outer} AS a0 LEFT JOIN {derived} AS d ON {on} GROUP BY d.id");
    by_first(&mut query, "d.id");
    if rng.chance(20) {
        let at = query.outputs.len();
        output(&mut query, "a0.id");
        query.rest += ", a0.id";
        query.order.push((format!("x{at}"), "a0.id".to_owned()));
    }
    if rng.chance(20) {
        query.rest += " HAVING COUNT(*) > 1";
    }
    if joined {
        query.refused = Some("a paddable derived column the key does not decide");
    }
    query
}

pub(in crate::storage::tests::random) fn generate(rng: &mut Rng) -> Single {
    match rng.below(10) {
        0..4 => beside(rng),
        4..6 => without_from(rng),
        6..8 => reals(rng),
        _ => padded(rng),
    }
}
