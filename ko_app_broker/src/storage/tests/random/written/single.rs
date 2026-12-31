//! One row beside an aggregate or without `FROM`, sums of reals that only the
//! output reads, and groups by the key of a padded derived table.

use super::{Param, Plan, UNDECIDED, Written, compound, empty, of, params, unstable};
use Plan::{Nested as N, Never};

pub(super) static STATEMENTS: [Written; 24] = [
    of(
        "COUNT(*) AS n, (SELECT COUNT(*) FROM \"s1.t\") AS m",
        "\"s0.t\" AS a0 HAVING COUNT(*) > 1",
        &[("n", "COUNT(*)")],
        N,
    ),
    of(
        "COUNT(*) AS n, EXISTS (SELECT 1 FROM \"s0.t\" AS q WHERE q.b) AS e",
        "\"s0.t\" AS a0 HAVING (SELECT COUNT(*) FROM \"s0.t\") > 2",
        &[("n", "COUNT(*)")],
        N,
    ),
    of(
        "SUM(a0.io) AS t, (SELECT coalesce(avg(q.r), 0) FROM \"s0.t\" AS q) AS v",
        "\"s0.t\" AS a0",
        &[("t", "SUM(a0.io)")],
        N,
    ),
    of(
        "COUNT(*) AS rows_seen, (SELECT MAX(q.k) FROM \"s1.t\" AS q) AS m",
        "\"s0.t\" AS a0 HAVING rows_seen > 1",
        &[("rows_seen", "COUNT(*)")],
        N,
    ),
    of(
        "COUNT(*) AS i, (SELECT COUNT(*) FROM \"s1.t\") AS m",
        "\"s0.t\" AS a0 HAVING i > 0",
        &[("m", "(SELECT COUNT(*) FROM \"s1.t\")")],
        Never(UNDECIDED),
    ),
    unstable(
        of(
            "a0.s, COUNT(*) AS n, (SELECT COUNT(*) FROM \"s1.t\") AS m",
            "\"s0.t\" AS a0",
            &[("n", "COUNT(*)")],
            Never(UNDECIDED),
        ),
        0,
    ),
    of(
        "COUNT(*) AS n",
        "\"s0.t\" AS a0",
        &[(
            "(SELECT COUNT(*) FROM \"s1.t\")",
            "(SELECT COUNT(*) FROM \"s1.t\")",
        )],
        N,
    ),
    of(
        "MAX(a0.k) IN (SELECT q.k FROM \"s1.t\" AS q) AS x",
        "\"s0.t\" AS a0",
        &[("x", "MAX(a0.k) IN (SELECT q.k FROM \"s1.t\" AS q)")],
        Never("IN after an aggregate"),
    ),
    params(
        of(
            "COUNT(*) FILTER (WHERE a0.i > $1) AS n, \
             SUM(a0.io) FILTER (WHERE a0.i > $1) AS t, (SELECT COUNT(*) FROM \"s1.t\") AS m",
            "\"s0.t\" AS a0",
            &[("m", "(SELECT COUNT(*) FROM \"s1.t\")")],
            Plan::Either,
        ),
        &[Param::I(0)],
    ),
    // Without `FROM`.
    of(
        "(SELECT COUNT(*) FROM \"s0.t\") AS n, (SELECT COUNT(*) FROM \"s1.t\") AS m",
        "",
        &[("n", "(SELECT COUNT(*) FROM \"s0.t\")")],
        N,
    ),
    of(
        "EXISTS (SELECT 1 FROM \"s0.t\") AS e, \
         (SELECT q.s FROM \"s0.t\" AS q ORDER BY q.i, q.s, q.id LIMIT 1) AS f",
        "",
        &[("e", "EXISTS (SELECT 1 FROM \"s0.t\")")],
        N,
    ),
    of(
        "(SELECT q.s FROM \"s0.t\" AS q ORDER BY q.i, q.s, q.id LIMIT 1) AS f",
        "",
        &[(
            "f",
            "(SELECT q.s FROM \"s0.t\" AS q ORDER BY q.i, q.s, q.id LIMIT 1)",
        )],
        Never("no query that always has one row"),
    ),
    // A sum of reals that only the output reads.
    of(
        "d.g, round(d.t * 2, 3) AS v",
        "(SELECT k AS g, SUM(r) AS t FROM \"s0.t\" GROUP BY k) AS d",
        &[("d.g", "d.g")],
        N,
    ),
    Written {
        with: "WITH c AS (SELECT k AS g, AVG(r) AS t FROM \"s0.t\" GROUP BY k) ",
        ..of(
            "d.g, coalesce(d.t, 0) + 1 AS v",
            "(SELECT g, t * 2 AS t FROM c) AS d",
            &[("d.g", "d.g")],
            N,
        )
    },
    of(
        "a0.id, (SELECT TOTAL(q.r) FROM \"s1.t\" AS q WHERE q.k = a0.id) * 2 AS v",
        "\"s0.t\" AS a0",
        &[("a0.id", "a0.id")],
        N,
    ),
    compound(of(
        "'a' AS x0, d.g AS x1, d.t + 1 AS x2",
        "(SELECT k AS g, SUM(r) AS t FROM \"s0.t\" GROUP BY k) AS d \
         UNION ALL SELECT 'b', id, r FROM \"s1.t\"",
        &[("x0", "x0"), ("x1", "x1")],
        N,
    )),
    of(
        "d.g, d.t AS v",
        "(SELECT k AS g, SUM(r) AS t FROM \"s0.t\" GROUP BY k) AS d WHERE d.t > 0",
        &[("d.g", "d.g")],
        Never("a sum of reals in WHERE"),
    ),
    of(
        "d.g, d.t AS v",
        "(SELECT k AS g, SUM(r) AS t FROM \"s0.t\" GROUP BY k) AS d",
        &[("d.t", "d.t"), ("d.g", "d.g")],
        Never("a sum of reals in ORDER BY"),
    ),
    // The key of a derived table that a left join can pad.
    of(
        "d.id, COUNT(*) AS n, d.s, d.k",
        "\"s0.t\" AS a0 LEFT JOIN (SELECT id, k, s FROM \"s1.t\") AS d ON d.k = a0.id \
         GROUP BY d.id",
        &[("d.id", "d.id")],
        N,
    ),
    of(
        "d.id, COUNT(*) AS n, d.s, SUM(a0.io) AS t",
        "\"s0.t\" AS a0 LEFT JOIN (SELECT id, k, s FROM \"s0.t\" WHERE i > 0) AS d \
         ON d.id = a0.k GROUP BY d.id",
        &[("d.id", "d.id")],
        N,
    ),
    of(
        "a0.id, d.id AS j, COUNT(d.k) AS n, d.s",
        "\"s0.t\" AS a0 LEFT JOIN (SELECT id, k, s FROM \"s1.t\" WHERE b) AS d ON d.k = a0.id \
         GROUP BY d.id, a0.id",
        &[("d.id", "d.id"), ("a0.id", "a0.id")],
        N,
    ),
    of(
        "d.id, COUNT(*) AS n, d.s",
        "\"s0.t\" AS a0 LEFT JOIN (SELECT x.id, x.k, y.s FROM \"s1.t\" AS x \
         JOIN \"s1.t\" AS y ON y.id = x.k) AS d ON d.k = a0.id GROUP BY d.id",
        &[("d.id", "d.id")],
        Never("a paddable derived column the key does not decide"),
    ),
    // The column, not the alias, which shows in the rows after commits.
    empty(of(
        "count(*) AS i, sum(i) AS m, EXISTS (SELECT 1 FROM \"s1.t\") AS e",
        "\"s0.t\" HAVING i > 1",
        &[("i", "count(*)")],
        Never("an alias that is a column, in HAVING"),
    )),
    empty(of(
        "count(*) AS i, sum(i) AS m, EXISTS (SELECT 1 FROM \"s1.t\") AS e",
        "\"s0.t\" HAVING i + 0 > 1",
        &[("i", "count(*)")],
        Never("an alias that is a column, in HAVING"),
    )),
];
