//! Stage 3, subqueries, derived tables and CTEs.

use super::{ID, ID1, Plan, Written, of, over, unstable};
use crate::storage::tests::random::data::Domain::{Digits, Json};
use Plan::{Nested as N, Never};

pub(super) static STATEMENTS: [Written; 23] = [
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
];
