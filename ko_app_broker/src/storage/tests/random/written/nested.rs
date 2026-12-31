//! Stage 3, subqueries, derived tables and CTEs.

use super::{ID, ID1, Plan, UNDECIDED, Written, of, over, unstable};
use crate::storage::tests::random::data::Domain::{Digits, Json};
use crate::storage::tests::random::nested::BESIDE_AGGREGATE;
use Plan::{Nested as N, Never};

pub(super) static STATEMENTS: [Written; 66] = [
    // The aggregate belongs to the outer query, which has one row.
    unstable(
        of(
            "a0.id, (SELECT SUM(a0.i) FROM \"s1.t\") AS n",
            "\"s0.t\" AS a0",
            &[("n", "(SELECT SUM(a0.i) FROM \"s1.t\")")],
            Never("an aggregate argument that reads an outer column"),
        ),
        0,
    ),
    // NULL and not 0.
    of(
        "a0.id, (SELECT COUNT(*) FROM \"s1.t\" AS q WHERE q.k = a0.id HAVING COUNT(*) > 1) AS n",
        "\"s0.t\" AS a0",
        &[ID],
        Never("a scalar subquery with HAVING"),
    ),
    of(
        "a0.id",
        "\"s0.t\" AS a0 WHERE EXISTS (SELECT COUNT(*) FROM \"s1.t\" AS q WHERE q.k = a0.id)",
        &[ID],
        Never("EXISTS over an aggregate"),
    ),
    // An inner alias with the name of an outer column.
    of(
        "a0.id, (SELECT COUNT(*) FROM \"s1.t\" AS k WHERE k.k = a0.id) AS n",
        "\"s0.t\" AS a0",
        &[ID],
        N,
    ),
    of(
        "a0.id, a0.i",
        "\"s0.t\" AS a0 WHERE a0.k IN (SELECT q.id FROM \"s0.t\" AS q WHERE q.i > 0)",
        &[ID],
        N,
    ),
    // NULL on the left, NULL in the subquery and an empty subquery.
    of(
        "a0.id, a0.ko IN (SELECT q.ko FROM \"s1.t\" AS q WHERE q.k = a0.id) AS x, \
         a0.ko NOT IN (SELECT q.ko FROM \"s1.t\" AS q) AS y",
        "\"s0.t\" AS a0",
        &[ID],
        N,
    ),
    of(
        "a0.id, (SELECT COUNT(*) FROM \"s1.t\" AS q WHERE q.k = a0.id) AS n, \
         coalesce((SELECT SUM(q.io) FROM \"s1.t\" AS q WHERE q.k = a0.id), 0) AS t",
        "\"s0.t\" AS a0",
        &[ID],
        N,
    ),
    // Equal rows of a derived table.
    of(
        "a0.s",
        "(SELECT s FROM \"s0.t\") AS a0",
        &[("a0.s", "a0.s")],
        N,
    ),
    // A CTE with the name of a table, and one that reads a later one.
    Written {
        with: "WITH \"s1.t\" AS (SELECT id, i FROM \"s0.t\") ",
        ..of("a0.id, a0.i", "\"s1.t\" AS a0", &[ID], N)
    },
    Written {
        with: "WITH c AS (SELECT id FROM d), d AS (SELECT id FROM \"s0.t\") ",
        ..of(
            "a0.id",
            "c AS a0",
            &[ID],
            Never("a CTE that reads a later one"),
        )
    },
    // A derived column has no kind of its own.
    over(
        of(
            "a0.id, a0.z",
            "(SELECT id, s AS z FROM \"s0.t\") AS a0 WHERE a0.z = '5'",
            &[ID],
            N,
        ),
        Digits,
    ),
    of(
        "a0.id, a0.z",
        "(SELECT id, i + 0 AS z FROM \"s0.t\") AS a0 WHERE a0.z = '1'",
        &[ID],
        N,
    ),
    over(
        of(
            "a0.id, json_valid(a0.\"my col\") AS v",
            "(SELECT id, s AS \"my col\" FROM \"s0.t\") AS a0",
            &[ID],
            N,
        ),
        Json,
    ),
    // Tied rows of ORDER BY ... LIMIT 1: each value of them is right.
    unstable(
        of(
            "a0.id, (SELECT q.s FROM \"s1.t\" AS q WHERE q.k = a0.id ORDER BY q.i LIMIT 1) AS f",
            "\"s0.t\" AS a0",
            &[ID],
            N,
        ),
        1,
    ),
    // Forms that stay on SQLite.
    of(
        "a0.id, a0.i",
        "(SELECT id, i FROM \"s0.t\" ORDER BY i, id LIMIT 3) AS a0",
        &[ID],
        Never("LIMIT in a derived table"),
    ),
    Written {
        with: "WITH c AS (SELECT id, i FROM \"s0.t\" ORDER BY i, id LIMIT 3) ",
        ..of("a0.id, a0.i", "c AS a0", &[ID], Never("LIMIT in a CTE"))
    },
    Written {
        with: "WITH RECURSIVE n(x) AS (SELECT 0 UNION ALL SELECT x + 1 FROM n WHERE x < 2) ",
        ..of(
            "a0.id, a0.i",
            "\"s0.t\" AS a0 WHERE a0.i IN (SELECT x FROM n)",
            &[ID],
            Never("RECURSIVE"),
        )
    },
    of(
        "a0.id",
        "\"s0.t\" AS a0 WHERE (a0.k, a0.i) IN (SELECT q.id, q.i FROM \"s1.t\" AS q)",
        &[ID],
        Never("a row value"),
    ),
    of(
        "a0.id, a1.id AS j",
        "\"s0.t\" AS a0 LEFT JOIN \"s1.t\" AS a1 ON a1.id = a0.k \
         AND EXISTS (SELECT 1 FROM \"s2.t\" AS q WHERE q.k = a0.id)",
        &[ID, ID1],
        Never("a subquery in ON"),
    ),
    // A REAL sum of a nested block, used for more than the output.
    of(
        "a0.id, a0.t",
        "(SELECT k AS id, SUM(r) AS t FROM \"s0.t\" GROUP BY k) AS a0 WHERE a0.t > 1",
        &[ID],
        Never("a filter on a REAL sum of a nested block"),
    ),
    of(
        "a0.id, a0.t",
        "(SELECT k AS id, SUM(r) AS t FROM \"s0.t\" GROUP BY k) AS a0",
        &[("a0.t", "a0.t"), ID],
        Never("an order by a REAL sum of a nested block"),
    ),
    of(
        "a0.t, COUNT(*) AS n",
        "(SELECT k AS id, SUM(r) AS t FROM \"s0.t\" GROUP BY k) AS a0 GROUP BY a0.t",
        &[("a0.t", "a0.t")],
        Never("a group by a REAL sum of a nested block"),
    ),
    // Only the output shows it.
    of(
        "a0.id, a0.t",
        "(SELECT k AS id, SUM(r) AS t FROM \"s0.t\" GROUP BY k) AS a0",
        &[ID],
        N,
    ),
    // CTEs: a column list, MATERIALIZED and a member that reads an earlier one.
    Written {
        with: "WITH c(a, b) AS (SELECT id, i FROM \"s0.t\") ",
        ..of("a0.a, a0.b", "c AS a0", &[("a0.a", "a0.a")], N)
    },
    Written {
        with: "WITH c AS MATERIALIZED (SELECT id, i FROM \"s0.t\") ",
        ..of("a0.id, a0.i", "c AS a0", &[ID], N)
    },
    Written {
        with: "WITH c AS (SELECT id, i FROM \"s0.t\"), d AS (SELECT id FROM c WHERE i > 0) ",
        ..of("a0.id", "d AS a0", &[ID], N)
    },
    of("id, i", "(SELECT id, i FROM \"s0.t\")", &[("id", "id")], N),
    of(
        "a0.id",
        "\"s0.t\" AS a0 WHERE EXISTS (SELECT 1 FROM \"s1.t\" AS q WHERE q.k = a0.id LIMIT 1)",
        &[ID],
        N,
    ),
    of(
        "a0.id, (SELECT COUNT(*) FROM \"s1.t\" AS q WHERE q.k = a0.id) * 2 AS n",
        "\"s0.t\" AS a0",
        &[ID],
        N,
    ),
    // Always on SQLite.
    of(
        "a0.id, (SELECT COUNT(*) FROM \"s1.t\" AS q WHERE q.i > a0.i) AS n",
        "\"s0.t\" AS a0",
        &[ID],
        Never("a correlation by another operator"),
    ),
    of(
        "a0.id",
        "\"s0.t\" AS a0 WHERE EXISTS (SELECT 1 FROM \"s1.t\" AS q WHERE q.k = a0.id \
         AND EXISTS (SELECT 1 FROM \"s2.t\" AS p WHERE p.k = a0.id))",
        &[ID],
        Never("a correlation over two levels"),
    ),
    of(
        "a0.id, a0.z",
        "(SELECT id, CAST(i AS TEXT) AS z FROM \"s0.t\") AS a0",
        &[ID],
        Never("a nested CAST column"),
    ),
    of(
        "a0.id, a0.z",
        "(SELECT id, s COLLATE NOCASE AS z FROM \"s0.t\") AS a0 WHERE a0.z = 'a'",
        &[ID],
        Never("a nested COLLATE column"),
    ),
    // (a) One row of an aggregate with a nested value, over no rows.
    of(
        "COUNT(*) AS n, (SELECT COUNT(*) FROM \"s1.t\") AS m",
        "\"s0.t\" AS a0 WHERE a0.i > 5",
        &[("n", "COUNT(*)")],
        Never(BESIDE_AGGREGATE),
    ),
    of(
        "SUM(a0.i) AS t, EXISTS (SELECT 1 FROM \"s1.t\") AS e",
        "\"s0.t\" AS a0 WHERE a0.i > 5",
        &[("t", "SUM(a0.i)")],
        Never(BESIDE_AGGREGATE),
    ),
    // (b) A total without rows is 0.0.
    of(
        "a0.id, (SELECT COUNT(q.io) FROM \"s1.t\" AS q WHERE q.k = a0.id) AS n, \
         (SELECT SUM(q.io) FROM \"s1.t\" AS q WHERE q.k = a0.id) AS s, \
         (SELECT TOTAL(q.io) FROM \"s1.t\" AS q WHERE q.k = a0.id) AS t",
        "\"s0.t\" AS a0",
        &[ID],
        N,
    ),
    // (c) The key of a derived table that can be NULL.
    of(
        "a1.id AS g, a1.k, a1.i, COUNT(*) AS n",
        "\"s0.t\" AS a0 LEFT JOIN (SELECT id, k, i FROM \"s1.t\") AS a1 ON a1.k = a0.id \
         GROUP BY a1.id",
        &[("a1.id", "a1.id")],
        N,
    ),
    // (d) A scalar subquery, of which only the first row counts.
    of(
        "a0.id, a0.k IN ((SELECT q.id FROM \"s1.t\" AS q)) AS x",
        "\"s0.t\" AS a0",
        &[ID],
        Never("a scalar subquery of many rows"),
    ),
    // (e) Chains of CTEs.
    Written {
        with: "WITH c1 AS (SELECT id, i FROM \"s0.t\"), \
               c2 AS (SELECT x.id, x.i FROM c1 AS x JOIN c1 AS y ON y.id = x.id) ",
        ..of("a0.id, a0.i", "c2 AS a0", &[ID], N)
    },
    Written {
        with: "WITH c1 AS (SELECT id, i FROM \"s0.t\"), \
               c2 AS (SELECT x.id, x.i FROM c1 AS x JOIN c1 AS y ON y.id = x.id), \
               c3 AS (SELECT x.id, x.i FROM c2 AS x JOIN c2 AS y ON y.id = x.id), \
               c4 AS (SELECT x.id, x.i FROM c3 AS x JOIN c3 AS y ON y.id = x.id), \
               c5 AS (SELECT x.id, x.i FROM c4 AS x JOIN c4 AS y ON y.id = x.id), \
               c6 AS (SELECT x.id, x.i FROM c5 AS x JOIN c5 AS y ON y.id = x.id) ",
        ..of("a0.id, a0.i", "c6 AS a0", &[ID], N)
    },
    // (a) without a `WHERE`.
    of(
        "COUNT(*) AS n, (SELECT COUNT(*) FROM \"s1.t\") AS m",
        "\"s0.t\" AS a0",
        &[("n", "COUNT(*)")],
        Never(BESIDE_AGGREGATE),
    ),
    // (c) A derived table with a key that can be NULL.
    Written {
        skipped: 0b110,
        ..of(
            "a1.g, a1.i, a1.s, COUNT(*) AS n",
            "\"s0.t\" AS a0 LEFT JOIN (SELECT ko AS g, MIN(k) AS k, COUNT(*) AS i, MAX(s) AS s \
             FROM \"s1.t\" GROUP BY ko) AS a1 ON a1.k = a0.id GROUP BY a1.g",
            &[("a1.g", "a1.g")],
            Never(UNDECIDED),
        )
    },
    // A column beside an aggregate without GROUP BY.
    unstable(
        of(
            "a0.s, COUNT(*) AS n",
            "\"s0.t\" AS a0",
            &[("n", "COUNT(*)")],
            Never(UNDECIDED),
        ),
        0,
    ),
    // (d) More forms of the double parentheses.
    of(
        "a0.id",
        "\"s0.t\" AS a0 WHERE a0.id IN ((SELECT q.k FROM \"s1.t\" AS q))",
        &[ID],
        Never("a scalar subquery of many rows"),
    ),
    of(
        "a0.id, a0.i IN ((SELECT q.i FROM \"s1.t\" AS q WHERE q.k = a0.id)) AS x",
        "\"s0.t\" AS a0",
        &[ID],
        Never("a scalar subquery of many rows"),
    ),
    of(
        "a0.id",
        "\"s0.t\" AS a0 WHERE a0.i NOT IN ((SELECT q.i FROM \"s1.t\" AS q ORDER BY q.i LIMIT 1))",
        &[ID],
        Never("IN with a scalar subquery"),
    ),
    // (b) The outer source is a derived table.
    of(
        "a0.id, (SELECT TOTAL(q.io) FROM \"s2.t\" AS q WHERE q.k = a0.id) AS t",
        "(SELECT k AS id, COUNT(*) AS n FROM \"s0.t\" GROUP BY k) AS a0",
        &[ID],
        N,
    ),
    // (c1) One row of an aggregate, joined on the left side only.
    Written {
        skipped: 0b10,
        ..of(
            "a0.ko, a1.n, COUNT(*) AS c",
            "\"s0.t\" AS a0 LEFT JOIN (SELECT COUNT(*) AS n FROM \"s1.t\") AS a1 ON a0.i > 1 \
             GROUP BY a0.ko",
            &[("a0.ko", "a0.ko")],
            Never(UNDECIDED),
        )
    },
    // (c2) The group of NULL has the padded rows too.
    Written {
        skipped: 0b10,
        ..of(
            "a1.p, a1.n, COUNT(*) AS c",
            "\"s0.t\" AS a0 LEFT JOIN (SELECT ko AS p, COUNT(*) AS n FROM \"s0.t\" GROUP BY ko) \
             AS a1 ON a1.p IS NULL AND a0.i > 0 GROUP BY a1.p",
            &[("a1.p", "a1.p")],
            Never(UNDECIDED),
        )
    },
    // The key of the left side decides the derived table on its key.
    of(
        "a0.id, a1.n, COUNT(*) AS c",
        "\"s0.t\" AS a0 LEFT JOIN (SELECT k, COUNT(*) AS n FROM \"s1.t\" GROUP BY k) AS a1 \
         ON a1.k = a0.id GROUP BY a0.id",
        &[("a0.id", "a0.id")],
        N,
    ),
    // (d) x can be equal to a row that is not the first.
    of(
        "a0.id",
        "\"s0.t\" AS a0 WHERE a0.id IN ((SELECT q.k FROM \"s1.t\" AS q ORDER BY q.id))",
        &[ID],
        Never("IN with a scalar subquery"),
    ),
    of(
        "a0.id",
        "\"s0.t\" AS a0 WHERE a0.id IN ((SELECT q.k FROM \"s1.t\" AS q ORDER BY q.id LIMIT 1))",
        &[ID],
        Never("IN with a scalar subquery"),
    ),
    of(
        "a0.id, a0.id NOT IN ((SELECT q.k FROM \"s1.t\" AS q ORDER BY q.id)) AS x",
        "\"s0.t\" AS a0",
        &[ID],
        Never("IN with a scalar subquery"),
    ),
    // (f) Operators inside and outside of a scalar subquery and a column.
    of(
        "a0.id, (SELECT MAX(q.i) + 1 FROM \"s1.t\" AS q WHERE q.k = a0.k) * 2 AS x",
        "\"s0.t\" AS a0",
        &[ID],
        N,
    ),
    of(
        "a0.id, 10 - (SELECT MAX(q.i) - MIN(q.i) FROM \"s1.t\" AS q WHERE q.k = a0.k) AS x",
        "\"s0.t\" AS a0",
        &[ID],
        N,
    ),
    of(
        "a0.id, - (SELECT COUNT(*) + 1 FROM \"s1.t\" AS q WHERE q.k = a0.k) AS x",
        "\"s0.t\" AS a0",
        &[ID],
        N,
    ),
    of(
        "a0.id, (SELECT MAX(q.i) IS NULL FROM \"s1.t\" AS q WHERE q.k = a0.k) < a0.i AS x",
        "\"s0.t\" AS a0",
        &[ID],
        N,
    ),
    of(
        "a0.id, NOT (SELECT COUNT(*) > 1 OR MAX(q.i) > 0 FROM \"s1.t\" AS q WHERE q.k = a0.k) AS x",
        "\"s0.t\" AS a0",
        &[ID],
        N,
    ),
    of(
        "a0.id, a0.i * (SELECT CASE WHEN COUNT(*) > 1 THEN 1 ELSE MAX(q.i) END + 1 FROM \"s1.t\" AS q WHERE q.k = a0.k) AS x",
        "\"s0.t\" AS a0",
        &[ID],
        N,
    ),
    of(
        "a0.id",
        "\"s0.t\" AS a0 WHERE (SELECT MAX(q.i) - 1 FROM \"s1.t\" AS q WHERE q.k = a0.k) * 2 > a0.i",
        &[ID],
        N,
    ),
    of(
        "a0.id",
        "\"s0.t\" AS a0",
        &[
            (
                "(SELECT MAX(q.i) + 1 FROM \"s1.t\" AS q WHERE q.k = a0.k) * -1",
                "(SELECT MAX(q.i) + 1 FROM \"s1.t\" AS q WHERE q.k = a0.k) * -1",
            ),
            ID,
        ],
        N,
    ),
    of(
        "a0.id, a0.z * 2 AS x",
        "(SELECT id, i + 1 AS z FROM \"s0.t\") AS a0",
        &[ID],
        N,
    ),
    of(
        "a0.id, 10 - a0.z AS x",
        "(SELECT id, i + 1 AS z FROM \"s0.t\") AS a0",
        &[ID],
        N,
    ),
    of(
        "a0.id, NOT a0.z AS x",
        "(SELECT id, i + 1 AS z FROM \"s0.t\") AS a0",
        &[ID],
        N,
    ),
    of(
        "a0.id, a0.z < a0.id AS x",
        "(SELECT id, i + 1 AS z FROM \"s0.t\") AS a0",
        &[ID],
        N,
    ),
    Written {
        with: "WITH c AS (SELECT id, i - k AS z FROM \"s0.t\") ",
        ..of(
            "a0.id, - a0.z * 2 AS x",
            "c AS a0 WHERE a0.z * 2 > 0",
            &[ID],
            N,
        )
    },
];
