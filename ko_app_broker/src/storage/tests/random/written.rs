//! Statements written by hand, each with a total order and the plan that the
//! documented rules give it. Later stages add statements here.

use super::data::Domain;
use super::expr::STAGE;
use super::query::{Expected, Reason};
use crate::storage::sql::{Scalar, Statement};

#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) enum Plan {
    /// In the subset without expressions.
    Today,
    /// Needs stage 11, "expressions in each clause".
    Expressions,
    /// The rules do not say.
    Either,
    Never(&'static str),
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) enum Param {
    I(i64),
    T(&'static str),
    Null,
}

#[derive(Debug, PartialEq)]
pub(super) struct Written {
    select: &'static str,
    /// From `FROM` to `HAVING`, without the word `FROM`.
    from: &'static str,
    /// Each term of ORDER BY, and the expression that has its value.
    order: &'static [(&'static str, &'static str)],
    /// The limit and the offset.
    pub window: Option<(usize, usize)>,
    params: &'static [Param],
    pub domain: Domain,
    plan: Plan,
    /// The outputs of which SQL does not decide the value.
    pub skipped: u64,
}

impl Written {
    pub(super) fn sorted(&self) -> usize {
        self.order.len()
    }

    pub(super) fn expected(&self) -> Expected {
        match self.plan {
            Plan::Today => Expected::Incremental,
            Plan::Expressions | Plan::Either if STAGE != 0 => Expected::Incremental,
            Plan::Expressions | Plan::Either => Expected::Sqlite(Reason::Expression),
            Plan::Never(why) => Expected::Sqlite(Reason::Never(why)),
        }
    }

    /// Whether a view can have either plan.
    pub(super) fn either(&self) -> bool {
        self.plan == Plan::Either && STAGE != 0
    }

    pub(super) fn reads(&self) -> Vec<usize> {
        (0..super::query::TABLES)
            .filter(|table| self.from.contains(&format!("\"s{table}.t\"")))
            .collect()
    }

    fn text(&self, values: bool) -> Statement {
        let mut sql = format!("SELECT {}", self.select);
        if values {
            for (at, order) in self.order.iter().enumerate() {
                sql += &format!(", {} AS o{at}", order.1);
            }
        }
        sql += &format!(" FROM {}", self.from);
        let terms: Vec<&str> = self.order.iter().map(|order| order.0).collect();
        sql += &format!(" ORDER BY {}", terms.join(", "));
        let params = self
            .params
            .iter()
            .map(|param| match *param {
                Param::I(n) => Scalar::Integer(n),
                Param::T(s) => Scalar::Text(s.to_owned()),
                Param::Null => Scalar::Null,
            })
            .collect();
        Statement { sql, params }
    }

    pub(super) fn statement(&self) -> Statement {
        let mut statement = self.text(false);
        if let Some((limit, offset)) = self.window {
            statement.sql += &format!(" LIMIT {limit} OFFSET {offset}");
        }
        statement
    }

    /// The statement without the window, with the sort values as more columns.
    pub(super) fn full(&self) -> Statement {
        self.text(true)
    }
}

const ID: (&str, &str) = ("a0.id", "a0.id");
const ID1: (&str, &str) = ("a1.id", "a1.id");

const fn of(
    select: &'static str,
    from: &'static str,
    order: &'static [(&'static str, &'static str)],
    plan: Plan,
) -> Written {
    Written {
        select,
        from,
        order,
        window: None,
        params: &[],
        domain: Domain::Words,
        plan,
        skipped: 0,
    }
}

const fn window(mut query: Written, limit: usize, offset: usize) -> Written {
    query.window = Some((limit, offset));
    query
}

const fn params(mut query: Written, params: &'static [Param]) -> Written {
    query.params = params;
    query
}

/// SQLite takes the value of output `at` from any row of a group.
const fn unstable(mut query: Written, at: u32) -> Written {
    query.skipped = 1 << at;
    query
}

const fn over(mut query: Written, domain: Domain) -> Written {
    query.domain = domain;
    query
}

use Domain::{Dates, Digits, Json, Mixed};
use Plan::{Either, Expressions as E, Never, Today};

pub(super) static WRITTEN: [Written; 81] = [
    // Names: WHERE, GROUP BY and HAVING take a column before an alias; ORDER BY
    // takes an alias alone and a column inside of an expression.
    of("a0.i + 1 AS s", "\"s0.t\" AS a0 WHERE s = 'a'", &[ID], E),
    of("a0.i + 1 AS n", "\"s0.t\" AS a0 WHERE n > 2", &[ID], E),
    of("-a0.i AS i", "\"s0.t\" AS a0 WHERE i > 0", &[ID], E),
    of("-a0.i AS i", "\"s0.t\" AS a0", &[("i", "-a0.i"), ID], E),
    of(
        "-a0.i AS i",
        "\"s0.t\" AS a0",
        &[("i + 0", "a0.i + 0"), ID],
        E,
    ),
    of(
        "upper(a0.s) AS s",
        "\"s0.t\" AS a0",
        &[("s", "upper(a0.s)"), ID],
        E,
    ),
    of(
        "upper(a0.s) AS s",
        "\"s0.t\" AS a0",
        &[("s || ''", "a0.s || ''"), ID],
        E,
    ),
    of(
        "a0.io AS i, a0.i AS io",
        "\"s0.t\" AS a0 WHERE io IS NULL",
        &[ID],
        E,
    ),
    of(
        "a0.io AS i, a0.i AS io",
        "\"s0.t\" AS a0",
        &[("io", "a0.i"), ID],
        E,
    ),
    of(
        "upper(a0.s) AS s, COUNT(*) AS n",
        "\"s0.t\" AS a0 GROUP BY s",
        &[("a0.s", "a0.s")],
        E,
    ),
    of(
        "a0.i % 2 AS n, COUNT(*) AS c",
        "\"s0.t\" AS a0 GROUP BY n",
        &[("n", "a0.i % 2")],
        E,
    ),
    of(
        "a0.s, SUM(a0.i) AS t",
        "\"s0.t\" AS a0 GROUP BY a0.s HAVING t > 1",
        &[("a0.s", "a0.s")],
        E,
    ),
    of(
        "a0.s, COUNT(*) AS n",
        "\"s0.t\" AS a0 GROUP BY a0.s HAVING n > 1",
        &[("n", "COUNT(*)"), ("a0.s", "a0.s")],
        Today,
    ),
    // Precedence.
    of("NOT a0.i = 1 AS x", "\"s0.t\" AS a0", &[ID], E),
    of("a0.id", "\"s0.t\" AS a0 WHERE NOT a0.i = a0.io", &[ID], E),
    of(
        "a0.id",
        "\"s0.t\" AS a0 WHERE a0.s || a0.so = a0.k",
        &[ID],
        E,
    ),
    of("a0.s || a0.so = 'aa' AS x", "\"s0.t\" AS a0", &[ID], E),
    of(
        "- a0.s || a0.i AS x, -(a0.s || a0.i) AS y",
        "\"s0.t\" AS a0",
        &[ID],
        E,
    ),
    of("a0.i || a0.io + 1 AS x", "\"s0.t\" AS a0", &[ID], E),
    of(
        "a0.id",
        "\"s0.t\" AS a0 WHERE a0.i BETWEEN 0 AND 1 AND a0.b",
        &[ID],
        E,
    ),
    of(
        "a0.id",
        "\"s0.t\" AS a0 WHERE a0.i NOT BETWEEN a0.io AND 1 OR NOT a0.b",
        &[ID],
        E,
    ),
    of(
        "a0.id",
        "\"s0.t\" AS a0 WHERE a0.b OR a0.bo AND a0.i = 1",
        &[ID],
        E,
    ),
    // LIKE and GLOB.
    of(
        "a0.id, a0.s",
        "\"s0.t\" AS a0 WHERE a0.s LIKE 'a'",
        &[ID],
        E,
    ),
    over(
        of(
            "a0.id, a0.s",
            "\"s0.t\" AS a0 WHERE a0.s LIKE '%\\%%' ESCAPE '\\'",
            &[ID],
            E,
        ),
        Mixed,
    ),
    of(
        "a0.id, a0.s LIKE 'é' AS x, a0.s LIKE 'É' AS y",
        "\"s0.t\" AS a0",
        &[ID],
        E,
    ),
    of("a0.id", "\"s0.t\" AS a0 WHERE a0.s GLOB '[^a]*'", &[ID], E),
    of("a0.id", "\"s0.t\" AS a0 WHERE a0.so NOT LIKE '_'", &[ID], E),
    of(
        "a0.id",
        "\"s0.t\" AS a0 WHERE a0.s GLOB 'A*' OR a0.s GLOB '?本'",
        &[ID],
        E,
    ),
    // Comments.
    of(
        "a0.id /* id, */ , a0.i -- + 1\n",
        "\"s0.t\" AS a0 WHERE a0.i /* = 2 */ = 1 -- AND 0\n",
        &[ID],
        Today,
    ),
    of(
        "a0.i - -1 AS x, '--' || a0.s AS y",
        "\"s0.t\" AS a0",
        &[ID],
        E,
    ),
    // Parameters.
    params(
        of(
            "a0.i + $1 AS x",
            "\"s0.t\" AS a0 WHERE a0.i < $1 + 2",
            &[ID],
            E,
        ),
        &[Param::I(1)],
    ),
    params(
        of(
            "a0.id, ? AS p",
            "\"s0.t\" AS a0 WHERE a0.s = ? OR a0.so = ?",
            &[ID],
            E,
        ),
        &[Param::I(7), Param::T("a"), Param::Null],
    ),
    params(
        of(
            "a0.id",
            "\"s0.t\" AS a0 WHERE a0.i = $1 OR a0.io = $1",
            &[ID],
            Today,
        ),
        &[Param::I(1)],
    ),
    params(
        of(
            "a0.s, COUNT(*) FILTER (WHERE a0.i > $1) AS n",
            "\"s0.t\" AS a0 GROUP BY a0.s HAVING COUNT(*) > $1",
            &[("a0.s", "a0.s")],
            E,
        ),
        &[Param::I(0)],
    ),
    // FILTER and HAVING.
    of(
        "a0.s, COUNT(*) FILTER (WHERE a0.b) AS n, SUM(a0.i) FILTER (WHERE NOT a0.b) AS t",
        "\"s0.t\" AS a0 GROUP BY a0.s HAVING COUNT(*) FILTER (WHERE a0.b) > 0",
        &[("a0.s", "a0.s")],
        E,
    ),
    of(
        "COUNT(*) FILTER (WHERE a0.i = 1) AS n, MIN(a0.s) FILTER (WHERE a0.b) AS m, \
         TOTAL(a0.r) FILTER (WHERE a0.i > 5) AS t",
        "\"s0.t\" AS a0",
        &[("n", "COUNT(*) FILTER (WHERE a0.i = 1)")],
        E,
    ),
    of(
        "SUM(CASE WHEN a0.b THEN 1 ELSE 0 END) AS x, COUNT(CASE WHEN a0.b THEN 1 END) AS y",
        "\"s0.t\" AS a0",
        &[("x", "SUM(CASE WHEN a0.b THEN 1 ELSE 0 END)")],
        E,
    ),
    // A group key that is an expression, with other spacing.
    of(
        "a0.i+a0.io AS n, COUNT(*) AS c",
        "\"s0.t\" AS a0 GROUP BY a0.i + a0.io",
        &[("a0.i  +  a0.io", "a0.i + a0.io")],
        E,
    ),
    of(
        "LOWER( a0.s ) AS l, COUNT(*) AS c",
        "\"s0.t\" AS a0 GROUP BY lower(a0.s)",
        &[("l", "lower(a0.s)")],
        E,
    ),
    // COLLATE, in a filter and in a key.
    of(
        "a0.id",
        "\"s0.t\" AS a0 WHERE a0.s = 'a' COLLATE NOCASE",
        &[ID],
        E,
    ),
    of(
        "a0.id, a0.s",
        "\"s0.t\" AS a0",
        &[("a0.s COLLATE NOCASE", "a0.s"), ID],
        E,
    ),
    // COLLATE elsewhere in a key, and on an alias that hides a column.
    of(
        "a0.s, COUNT(*) AS n",
        "\"s0.t\" AS a0 GROUP BY a0.s COLLATE NOCASE",
        &[("a0.s COLLATE BINARY", "a0.s")],
        Never("COLLATE in a key"),
    ),
    of(
        "a0.so AS s",
        "\"s0.t\" AS a0",
        &[("s COLLATE NOCASE", "a0.so"), ID],
        E,
    ),
    // Numbers of outputs.
    of("a0.i, a0.s", "\"s0.t\" AS a0", &[("(2)", "a0.s"), ID], E),
    of("a0.i, a0.s", "\"s0.t\" AS a0", &[("+2", "a0.s"), ID], E),
    of(
        "a0.i, a0.s",
        "\"s0.t\" AS a0",
        &[("+(2)", "a0.s"), ID],
        Never("a signed expression as a column number"),
    ),
    of(
        "a0.i, a0.s",
        "\"s0.t\" AS a0",
        &[("0x2", "a0.s"), ID],
        Never("a hexadecimal column number"),
    ),
    of(
        "a0.i, a0.s",
        "\"s0.t\" AS a0",
        &[("2 COLLATE NOCASE", "a0.s"), ID],
        Either,
    ),
    of(
        "a0.i, COUNT(*) AS n",
        "\"s0.t\" AS a0 GROUP BY +1",
        &[("a0.i", "a0.i")],
        E,
    ),
    // A table that becomes empty.
    of(
        "7 AS c, 1 + 2 AS d, COUNT(*) AS n",
        "\"s0.t\" AS a0 WHERE a0.i = 1",
        &[("n", "COUNT(*)")],
        E,
    ),
    // Columns that a group key decides.
    of(
        "a0.id, a0.s, COUNT(*) AS n",
        "\"s0.t\" AS a0 GROUP BY a0.id",
        &[ID],
        E,
    ),
    of(
        "a0.s, a0.i, COUNT(*) AS n",
        "\"s0.t\" AS a0 JOIN \"s1.t\" AS a1 ON a1.k = a0.id GROUP BY a1.k",
        &[("a1.k", "a1.k")],
        E,
    ),
    of(
        "a1.k, MIN(a0.s) AS m, COUNT(*) AS n",
        "\"s0.t\" AS a0 LEFT JOIN \"s1.t\" AS a1 ON a1.k = a0.id GROUP BY a1.k",
        &[("a1.k", "a1.k")],
        Today,
    ),
    unstable(
        of(
            "a1.k, a0.s, COUNT(*) AS n",
            "\"s0.t\" AS a0 LEFT JOIN \"s1.t\" AS a1 ON a1.k = a0.id GROUP BY a1.k",
            &[("a1.k", "a1.k")],
            Never("a column that the group does not decide"),
        ),
        1,
    ),
    of(
        "a0.id, a1.id AS j",
        "\"s0.t\" AS a0 JOIN \"s1.t\" AS a1 ON (a0.k = a1.id)",
        &[ID, ID1],
        E,
    ),
    // Also the folded column numbers, and NOCASE before a NUL.
    of(
        "a0.i, a0.s",
        "\"s0.t\" AS a0",
        &[("likely(2)", "a0.s"), ID],
        Never("a constant that is no plain literal"),
    ),
    of(
        "a0.i, a0.s",
        "\"s0.t\" AS a0",
        &[("'x' IS NOT NULL", "a0.i"), ID],
        Never("a constant that is no plain literal"),
    ),
    over(
        of(
            "a0.id, a0.s",
            "\"s0.t\" AS a0",
            &[("a0.s COLLATE NOCASE", "a0.s"), ID],
            Either,
        ),
        Mixed,
    ),
    // One alias in two clauses, and $n twice and out of order.
    params(
        of(
            "a0.i + ? AS n",
            "\"s0.t\" AS a0 WHERE n > ? AND n < ?",
            &[ID],
            E,
        ),
        &[Param::I(1), Param::I(0), Param::I(9)],
    ),
    params(
        of(
            "a0.id, a0.i + $2 AS x",
            "\"s0.t\" AS a0 WHERE a0.i > $1 AND a0.i < $2 + 2 AND a0.i <> $1",
            &[ID],
            E,
        ),
        &[Param::I(-1), Param::I(1)],
    ),
    // The clock.
    of(
        "a0.id",
        "\"s0.t\" AS a0 WHERE date('now') > '2000-01-01'",
        &[ID],
        Never("the clock"),
    ),
    // Rounding and division.
    of(
        "round(a0.r / 3, 2) AS x, a0.i / 2 AS y, a0.i % -2 AS z",
        "\"s0.t\" AS a0",
        &[ID],
        E,
    ),
    of(
        "round(a0.r) AS x, a0.i / 2.0 AS y, a0.i / 0 AS z",
        "\"s0.t\" AS a0",
        &[ID],
        E,
    ),
    of(
        "AVG(a0.i) AS a, SUM(a0.i) / COUNT(*) AS d",
        "\"s0.t\" AS a0",
        &[("d", "SUM(a0.i) / COUNT(*)")],
        E,
    ),
    // Empty groups.
    of(
        "COUNT(*) AS n, SUM(a0.i) AS s, TOTAL(a0.i) AS t",
        "\"s0.t\" AS a0 WHERE a0.i > 100",
        &[("n", "COUNT(*)")],
        Today,
    ),
    of(
        "SUM(a0.i) * 2 + COUNT(*) AS x, coalesce(MAX(a0.s), '-') AS m",
        "\"s0.t\" AS a0 WHERE a0.b",
        &[("x", "SUM(a0.i) * 2 + COUNT(*)")],
        E,
    ),
    of(
        "a0.s, COUNT(*) AS n",
        "\"s0.t\" AS a0 WHERE a0.i > 100 GROUP BY a0.s",
        &[("a0.s", "a0.s")],
        Today,
    ),
    // Affinity.
    of("a0.id", "\"s0.t\" AS a0 WHERE a0.i = '1'", &[ID], E),
    of("a0.id", "\"s0.t\" AS a0 WHERE +a0.i = '1'", &[ID], E),
    over(
        of(
            "a0.id",
            "\"s0.t\" AS a0 WHERE a0.s < 5 OR a0.s = 10",
            &[ID],
            E,
        ),
        Digits,
    ),
    over(
        of(
            "a0.id, CAST(a0.s AS INTEGER) AS n",
            "\"s0.t\" AS a0",
            &[ID],
            E,
        ),
        Digits,
    ),
    // Mixed kinds, and a boolean column.
    of(
        "DISTINCT coalesce(a0.ro, a0.i) AS x",
        "\"s0.t\" AS a0",
        &[("x", "coalesce(a0.ro, a0.i)")],
        Either,
    ),
    of(
        "DISTINCT a0.b AS x, +a0.b AS y, coalesce(a0.b, 0) AS z",
        "\"s0.t\" AS a0",
        &[("x", "a0.b")],
        E,
    ),
    // Distinct aggregates.
    of(
        "a0.s, COUNT(DISTINCT a0.i) AS n, SUM(DISTINCT a0.i) AS t, AVG(DISTINCT a0.i % 2) AS m",
        "\"s0.t\" AS a0 GROUP BY a0.s",
        &[("a0.s", "a0.s")],
        Never("DISTINCT in SUM"),
    ),
    // Dates and JSON.
    over(
        of(
            "a0.id, date(a0.s, '+1 month', 'weekday 0') AS d, unixepoch(a0.s) AS u",
            "\"s0.t\" AS a0",
            &[ID],
            E,
        ),
        Dates,
    ),
    over(
        of(
            "strftime('%Y-%m', a0.s) AS m, COUNT(*) AS n",
            "\"s0.t\" AS a0 GROUP BY m",
            &[("m", "strftime('%Y-%m', a0.s)")],
            E,
        ),
        Dates,
    ),
    over(
        of(
            "a0.id, CASE WHEN json_valid(a0.s) THEN a0.s ->> '$.a' END AS x, json_valid(a0.s) AS v",
            "\"s0.t\" AS a0",
            &[ID],
            E,
        ),
        Json,
    ),
    over(
        of(
            "a0.id, json_object('k', CASE WHEN json_valid(a0.s) THEN json(a0.s) END, 't', a0.s) AS x",
            "\"s0.t\" AS a0",
            &[ID],
            E,
        ),
        Json,
    ),
    // Joins.
    of(
        "a0.id, upper(a1.s) AS u",
        "\"s0.t\" AS a0 LEFT JOIN \"s1.t\" AS a1 ON a1.id = a0.k AND a1.i > 0 \
         WHERE coalesce(a1.b, TRUE)",
        &[ID],
        Never("more than one equality in ON"),
    ),
    window(
        of(
            "a0.id, a1.id AS j",
            "\"s0.t\" AS a0 JOIN \"s1.t\" AS a1 ON a0.i = a1.i + 0",
            &[("a0.s", "a0.s"), ID, ID1],
            Never("more than one equality in ON"),
        ),
        3,
        2,
    ),
    window(
        of(
            "a0.id, a0.i",
            "\"s0.t\" AS a0",
            &[("a0.i", "a0.i"), ID],
            Today,
        ),
        2,
        1,
    ),
];
