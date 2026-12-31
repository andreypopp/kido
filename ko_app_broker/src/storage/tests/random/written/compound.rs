//! Stage 4, compound queries.

use super::{Plan, Written, compound, of, window};
use Plan::{Compound as C, Never};

pub(super) static STATEMENTS: [Written; 35] = [
    compound(of(
        "k AS x",
        "\"s0.t\" UNION SELECT k FROM \"s1.t\"",
        &[("x", "x")],
        C,
    )),
    compound(of(
        "k AS x",
        "\"s0.t\" WHERE i > 0 UNION SELECT k FROM \"s0.t\" WHERE i < 2",
        &[("x", "x")],
        C,
    )),
    compound(of(
        "ko AS x",
        "\"s0.t\" UNION SELECT ko FROM \"s1.t\"",
        &[("x", "x")],
        C,
    )),
    compound(of(
        "i AS x",
        "\"s0.t\" UNION SELECT 1.0 FROM \"s1.t\"",
        &[("x", "x")],
        C,
    )),
    compound(of(
        "k AS x",
        "\"s0.t\" INTERSECT SELECT k FROM \"s1.t\"",
        &[("x", "x")],
        C,
    )),
    compound(of(
        "k AS x",
        "\"s0.t\" WHERE i > 0 INTERSECT SELECT k FROM \"s0.t\" WHERE i < 2",
        &[("x", "x")],
        C,
    )),
    compound(of(
        "ko AS x",
        "\"s0.t\" INTERSECT SELECT ko FROM \"s1.t\"",
        &[("x", "x")],
        C,
    )),
    compound(of(
        "i AS x",
        "\"s0.t\" INTERSECT SELECT 1.0 FROM \"s1.t\"",
        &[("x", "x")],
        C,
    )),
    compound(of(
        "k AS x",
        "\"s0.t\" EXCEPT SELECT k FROM \"s1.t\"",
        &[("x", "x")],
        C,
    )),
    compound(of(
        "k AS x",
        "\"s0.t\" WHERE i > 0 EXCEPT SELECT k FROM \"s0.t\" WHERE i < 2",
        &[("x", "x")],
        C,
    )),
    compound(of(
        "ko AS x",
        "\"s0.t\" EXCEPT SELECT ko FROM \"s1.t\"",
        &[("x", "x")],
        C,
    )),
    compound(of(
        "i AS x",
        "\"s0.t\" EXCEPT SELECT 1.0 FROM \"s1.t\"",
        &[("x", "x")],
        C,
    )),
    compound(of(
        "k AS x",
        "\"s0.t\" UNION ALL SELECT k FROM \"s1.t\" EXCEPT SELECT k FROM \"s0.t\" WHERE i > 0",
        &[("x", "x")],
        C,
    )),
    compound(of(
        "k AS x",
        "\"s0.t\" UNION ALL SELECT k FROM \"s0.t\" UNION SELECT k FROM \"s1.t\"",
        &[("x", "x")],
        C,
    )),
    compound(of(
        "k AS x",
        "\"s0.t\" EXCEPT SELECT k FROM \"s1.t\" INTERSECT SELECT ko FROM \"s0.t\"",
        &[("x", "x")],
        C,
    )),
    compound(window(
        of(
            "k AS x",
            "\"s0.t\" UNION SELECT k FROM \"s1.t\"",
            &[("1", "x")],
            C,
        ),
        2,
        1,
    )),
    compound(of(
        "r AS x",
        "\"s0.t\" UNION SELECT i FROM \"s1.t\"",
        &[("x", "x")],
        Never("arms of different kinds"),
    )),
    of(
        "x",
        "(SELECT k AS x FROM \"s0.t\" UNION SELECT k FROM \"s1.t\" ORDER BY 1 LIMIT 2)",
        &[("x", "x")],
        Never("LIMIT in a derived compound"),
    ),
    of(
        "x",
        "(SELECT k AS x FROM \"s0.t\" UNION VALUES ('a'))",
        &[("x", "x")],
        Never("VALUES"),
    ),
    compound(of(
        "k AS x",
        "\"s0.t\" UNION SELECT 'a'",
        &[("x", "x")],
        Never("an arm without FROM"),
    )),
    compound(of(
        "x, x = 1 AS c, x + 1 AS p",
        "(SELECT b AS x FROM \"s0.t\" UNION SELECT NULL FROM \"s1.t\")",
        &[("x", "x")],
        Never("booleans beside NULL below a query"),
    )),
    compound(of(
        "x",
        "(SELECT b AS x FROM \"s0.t\" UNION SELECT NULL FROM \"s1.t\") WHERE x = 1",
        &[("x", "x")],
        Never("booleans beside NULL below a query"),
    )),
    compound(of(
        "x, x = 1 AS c, x + 1 AS p",
        "(SELECT NULL AS x FROM \"s1.t\" UNION SELECT b FROM \"s0.t\")",
        &[("x", "x")],
        Never("booleans beside NULL below a query"),
    )),
    compound(of(
        "x",
        "(SELECT NULL AS x FROM \"s1.t\" UNION SELECT b FROM \"s0.t\") WHERE x = 1",
        &[("x", "x")],
        Never("booleans beside NULL below a query"),
    )),
    compound(of(
        "x, x = 1 AS c, x + 1 AS p",
        "(SELECT b AS x FROM \"s0.t\" UNION SELECT NULL FROM \"s1.t\" UNION SELECT NULL FROM \"s2.t\")",
        &[("x", "x")],
        Never("booleans beside NULL below a query"),
    )),
    compound(of(
        "x",
        "(SELECT b AS x FROM \"s0.t\" UNION SELECT NULL FROM \"s1.t\" UNION SELECT NULL FROM \"s2.t\") WHERE x = 1",
        &[("x", "x")],
        Never("booleans beside NULL below a query"),
    )),
    compound(of(
        "a0.k, a1.ko",
        "\"s0.t\" AS a0 JOIN \"s1.t\" AS a1 ON a1.id = a0.k UNION SELECT ko, k FROM \"s2.t\"",
        &[("ko", "k"), ("k", "ko")],
        Never("ORDER BY a name of another arm"),
    )),
    compound(of(
        "a0.k, a1.ko",
        "\"s0.t\" AS a0 JOIN \"s1.t\" AS a1 ON a1.id = a0.k INTERSECT SELECT ko, k FROM \"s2.t\"",
        &[("ko", "k"), ("k", "ko")],
        Never("ORDER BY a name of another arm"),
    )),
    compound(of(
        "x, x = 1 AS c, x + 1 AS p",
        "(SELECT b AS x FROM \"s0.t\" UNION ALL SELECT NULL FROM \"s1.t\")",
        &[("x", "x")],
        Never("booleans beside NULL below a query"),
    )),
    compound(of(
        "x",
        "(SELECT b AS x FROM \"s0.t\" UNION ALL SELECT NULL FROM \"s1.t\") WHERE x = 1",
        &[("x", "x")],
        Never("booleans beside NULL below a query"),
    )),
    compound(of(
        "x, x = 1 AS c, x + 1 AS p",
        "(SELECT b AS x FROM \"s0.t\" UNION ALL SELECT NULL FROM \"s1.t\" UNION ALL SELECT NULL FROM \"s2.t\")",
        &[("x", "x")],
        Never("booleans beside NULL below a query"),
    )),
    compound(of(
        "id AS x, 0 AS y, 0 AS z",
        "\"s0.t\" UNION ALL SELECT id, 1, 1 FROM \"s1.t\"",
        &[("x", "x"), ("y", "y"), ("z", "z")],
        C,
    )),
    compound(of(
        "k AS x, i AS y",
        "\"s0.t\" UNION SELECT k AS y, i AS y FROM \"s1.t\"",
        &[("x", "x"), ("y", "y")],
        C,
    )),
    // Equal values of `x` are told apart by the rows that give them.
    compound(of(
        "a0.k AS x, a0.id AS y, a1.id AS z, 0 AS t",
        "\"s0.t\" AS a0 FULL JOIN \"s1.t\" AS a1 ON a1.id = a0.k \
         UNION ALL SELECT k, id, s, 1 FROM \"s2.t\"",
        &[("x", "x"), ("y", "y"), ("z", "z"), ("t", "t")],
        C,
    )),
    compound(of(
        "x, y, z",
        "(SELECT a1.k AS x, a0.id AS y, a1.id AS z FROM \"s0.t\" AS a0 RIGHT JOIN \"s1.t\" AS a1 \
         ON a1.id = a0.k UNION ALL SELECT k, id, s FROM \"s2.t\")",
        &[("x", "x"), ("y", "y"), ("z", "z")],
        C,
    )),
];
