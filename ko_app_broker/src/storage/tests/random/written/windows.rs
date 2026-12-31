//! Stage 5, window functions. Each window order ends with the identity.

use super::{ID, Plan, Written, of, reversed, tied, window};
use Plan::{Never, Window as W};

const D: (&str, &str) = ("d.id", "d.id");

pub(super) static STATEMENTS: [Written; 27] = [
    // The latest N rows of each parent.
    of(
        "d.id, d.k",
        "(SELECT id, k, row_number() OVER (PARTITION BY k ORDER BY i DESC, id) AS rn \
         FROM \"s0.t\") AS d WHERE d.rn <= 1",
        &[D],
        W,
    ),
    of(
        "d.id, d.k, d.rn",
        "(SELECT id, k, row_number() OVER (PARTITION BY k ORDER BY s DESC, id) AS rn \
         FROM \"s0.t\") AS d WHERE d.rn <= 3",
        &[D],
        W,
    ),
    // A running total.
    of(
        "a0.id, sum(a0.i) OVER (PARTITION BY a0.k ORDER BY a0.s, a0.id) AS t",
        "\"s0.t\" AS a0",
        &[ID],
        W,
    ),
    // Peers without the identity.
    of(
        "a0.id, sum(a0.i) OVER (ORDER BY a0.i) AS t, rank() OVER (ORDER BY a0.i) AS r, \
         dense_rank() OVER (ORDER BY a0.i) AS d, count(*) OVER (ORDER BY a0.i) AS n",
        "\"s0.t\" AS a0",
        &[ID],
        W,
    ),
    of(
        "a0.id, lag(a0.s) OVER (PARTITION BY a0.k ORDER BY a0.s, a0.id) AS before, \
         lead(a0.s, 2, 'none') OVER (PARTITION BY a0.k ORDER BY a0.s, a0.id) AS after",
        "\"s0.t\" AS a0",
        &[ID],
        W,
    ),
    // Booleans, also from empty and NULL-only tables.
    of(
        "a0.id, first_value(a0.b) OVER (PARTITION BY a0.k ORDER BY a0.id) AS f, \
         last_value(a0.b) OVER (PARTITION BY a0.k ORDER BY a0.id) AS l, \
         min(a0.b) OVER (PARTITION BY a0.k) AS n, max(a0.b) OVER (PARTITION BY a0.k) AS x, \
         lag(a0.b) OVER (ORDER BY a0.id) AS g",
        "\"s0.t\" AS a0",
        &[ID],
        W,
    ),
    // 1 beside 1.0 and -0.0 beside 0 are one partition.
    of(
        "a0.id, count(*) OVER (PARTITION BY CASE WHEN a0.i > 0 THEN 1 ELSE 1.0 END) AS n, \
         count(*) OVER (PARTITION BY a0.r * 0) AS z",
        "\"s0.t\" AS a0",
        &[ID],
        W,
    ),
    // A rank over a grouped sum.
    of(
        "a0.k, rank() OVER (ORDER BY sum(a0.i) DESC NULLS LAST) AS r",
        "\"s0.t\" AS a0 GROUP BY a0.k",
        &[("a0.k", "a0.k")],
        W,
    ),
    // Padded rows of a join.
    of(
        "a0.id, a1.id AS j, \
         row_number() OVER (PARTITION BY a0.id ORDER BY a1.s NULLS FIRST, a1.id) AS n",
        "\"s0.t\" AS a0 LEFT JOIN \"s1.t\" AS a1 ON a1.k = a0.id",
        &[ID, ("a1.id", "a1.id")],
        W,
    ),
    // Two windows, by name, and two equal ones.
    of(
        "a0.id, row_number() OVER one AS a, rank() OVER two AS b, count(*) OVER two AS c",
        "\"s0.t\" AS a0 WHERE a0.i IS NOT 2 \
         WINDOW one AS (PARTITION BY a0.k ORDER BY a0.id), two AS (ORDER BY a0.i DESC)",
        &[ID],
        W,
    ),
    // A CTE with a window that is joined.
    Written {
        with: "WITH c AS (SELECT id, k, count(*) OVER (PARTITION BY k) AS n FROM \"s0.t\") ",
        ..of(
            "d.id, d.n, t.s",
            "c AS d JOIN \"s1.t\" AS t ON t.id = d.k",
            &[D],
            W,
        )
    },
    window(
        of(
            "a0.id, row_number() OVER (ORDER BY a0.s, a0.id) AS n",
            "\"s0.t\" AS a0",
            &[ID],
            W,
        ),
        3,
        1,
    ),
    // An expression over a window, and an explicit default frame.
    of(
        "a0.id, a0.i - avg(a0.i) OVER (PARTITION BY a0.k) AS d, \
         count(*) OVER (ORDER BY a0.id RANGE BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS n",
        "\"s0.t\" AS a0",
        &[ID],
        W,
    ),
    of(
        "a0.id, count(*) OVER (ORDER BY a0.id ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) AS n",
        "\"s0.t\" AS a0",
        &[ID],
        Never("ROWS"),
    ),
    of(
        "a0.id, count(*) FILTER (WHERE a0.b) OVER (PARTITION BY a0.k) AS n",
        "\"s0.t\" AS a0",
        &[ID],
        Never("FILTER with OVER"),
    ),
    of(
        "a0.id, group_concat(a0.s, ',') OVER (PARTITION BY a0.k ORDER BY a0.id) AS n",
        "\"s0.t\" AS a0",
        &[ID],
        Never("group_concat"),
    ),
    of(
        "a0.id, (SELECT count(*) OVER () FROM \"s1.t\" AS q WHERE q.id = a0.k) AS n",
        "\"s0.t\" AS a0",
        &[ID],
        Never("a window in a query in an expression"),
    ),
    // One `WINDOW` name with ties, at the open and only later.
    tied(
        of(
            "a0.id, row_number() OVER w AS n, sum(a0.i) OVER w AS t",
            "\"s0.t\" AS a0 WINDOW w AS (ORDER BY a0.b)",
            &[ID],
            Plan::Either,
        ),
        "a0.id, row_number() OVER (ORDER BY a0.b, a0.id) AS n, sum(a0.i) OVER (ORDER BY a0.b) AS t",
        false,
    ),
    tied(
        of(
            "a0.id, row_number() OVER w AS n, rank() OVER w AS t",
            "\"s0.t\" AS a0 WINDOW w AS (ORDER BY a0.i)",
            &[ID],
            Plan::Either,
        ),
        "a0.id, row_number() OVER (ORDER BY a0.i, a0.id) AS n, rank() OVER (ORDER BY a0.i) AS t",
        false,
    ),
    tied(
        of(
            "a0.id, row_number() OVER w AS n, sum(a0.i) OVER w AS t",
            "\"s0.t\" AS a0 WINDOW w AS (ORDER BY a0.b)",
            &[ID],
            Plan::Either,
        ),
        "a0.id, row_number() OVER (ORDER BY a0.b, a0.id) AS n, sum(a0.i) OVER (ORDER BY a0.b) AS t",
        true,
    ),
    tied(
        of(
            "a0.id, row_number() OVER w AS n, rank() OVER w AS t",
            "\"s0.t\" AS a0 WINDOW w AS (ORDER BY a0.i)",
            &[ID],
            Plan::Either,
        ),
        "a0.id, row_number() OVER (ORDER BY a0.i, a0.id) AS n, rank() OVER (ORDER BY a0.i) AS t",
        true,
    ),
    // A repeated name: SQLite takes the last definition.
    tied(
        of(
            "a0.id, row_number() OVER w AS n",
            "\"s0.t\" AS a0 WINDOW w AS (ORDER BY a0.id), w AS (ORDER BY a0.id DESC)",
            &[ID],
            Never("a repeated window name"),
        ),
        "a0.id, row_number() OVER (ORDER BY a0.id DESC) AS n",
        true,
    ),
    tied(
        of(
            "a0.id, row_number() OVER w AS n",
            "\"s0.t\" AS a0 WINDOW w AS (ORDER BY a0.id), W AS (ORDER BY a0.id DESC)",
            &[ID],
            Never("a repeated window name"),
        ),
        "a0.id, row_number() OVER (ORDER BY a0.id DESC) AS n",
        true,
    ),
    // Tied rows inserted from the last id to the first.
    reversed(tied(
        of(
            "a0.id, row_number() OVER (ORDER BY a0.b) AS n",
            "\"s0.t\" AS a0",
            &[ID],
            W,
        ),
        "a0.id, row_number() OVER (ORDER BY a0.b, a0.id) AS n",
        false,
    )),
    reversed(tied(
        of(
            "a0.id, row_number() OVER (ORDER BY a0.b) AS n, sum(a0.i) OVER (ORDER BY a0.b) AS t",
            "\"s0.t\" AS a0",
            &[ID],
            W,
        ),
        "a0.id, row_number() OVER (ORDER BY a0.b, a0.id) AS n, sum(a0.i) OVER (ORDER BY a0.b) AS t",
        false,
    )),
    reversed(tied(
        of(
            "a0.id, row_number() OVER w AS n, sum(a0.i) OVER w AS t",
            "\"s0.t\" AS a0 WINDOW w AS (ORDER BY a0.b)",
            &[ID],
            Never("a shared window name over ties numbered otherwise"),
        ),
        "a0.id, row_number() OVER (ORDER BY a0.b, a0.id) AS n, sum(a0.i) OVER (ORDER BY a0.b) AS t",
        false,
    )),
    reversed(tied(
        of(
            "a0.id, row_number() OVER w AS n, rank() OVER w AS t",
            "\"s0.t\" AS a0 WINDOW w AS (ORDER BY a0.b)",
            &[ID],
            Never("a shared window name over ties numbered otherwise"),
        ),
        "a0.id, row_number() OVER (ORDER BY a0.b, a0.id) AS n, rank() OVER (ORDER BY a0.b) AS t",
        false,
    )),
];
