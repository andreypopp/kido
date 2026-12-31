//! `USING`.

use super::{ID, ID1, Plan, Written, of};
use Plan::{Joins as J, Never};

pub(super) static STATEMENTS: [Written; 13] = [
    of(
        "COUNT(*) AS i",
        "\"s0.t\" AS a0 FULL JOIN \"s1.t\" AS a1 USING (i) GROUP BY i HAVING i > 1",
        &[("+i", "+i")],
        Never("an expression of a merged FULL name"),
    ),
    of(
        "COUNT(*) AS i",
        "\"s0.t\" AS a0 JOIN \"s1.t\" AS a1 USING (i) GROUP BY i HAVING i > 1",
        &[("+i", "+i")],
        J,
    ),
    of(
        "COUNT(*) AS i, COUNT(a0.id) AS n",
        "\"s0.t\" AS a0 LEFT JOIN \"s1.t\" AS a1 USING (i) GROUP BY i HAVING i > 1",
        &[("+i", "+i")],
        J,
    ),
    of(
        "a0.id, a1.id AS j, i",
        "\"s0.t\" AS a0 FULL JOIN \"s1.t\" AS a1 USING (i) WHERE i = '2'",
        &[ID, ID1],
        J,
    ),
    of(
        "a0.id, a1.id AS j, k, a0.k AS l, a1.k AS m",
        "\"s0.t\" AS a0 RIGHT JOIN \"s1.t\" AS a1 USING (k)",
        &[ID, ID1],
        J,
    ),
    of(
        "a0.id, a1.id AS j, b",
        "\"s0.t\" AS a0 FULL JOIN \"s1.t\" AS a1 USING (b, ko)",
        &[ID, ID1],
        J,
    ),
    of(
        "a0.id, a1.id AS j, a2.id AS l, a0.k AS m",
        "\"s0.t\" AS a0 JOIN \"s1.t\" AS a1 ON a0.id = a1.id JOIN \"s2.t\" AS a2 USING (k)",
        &[ID, ID1, ("a2.id", "a2.id")],
        J,
    ),
    of(
        "a0.id, a1.id AS j, a2.id AS l",
        "\"s0.t\" AS a0 JOIN \"s1.t\" AS a1 USING (k) RIGHT JOIN \"s2.t\" AS a2 USING (k)",
        &[ID, ID1, ("a2.id", "a2.id")],
        Never("a name in three tables with RIGHT"),
    ),
    of(
        "a0.id",
        "\"s0.t\" AS a0 LEFT JOIN \"s1.t\" AS a1 USING (id)",
        &[ID],
        Never("a LEFT JOIN of which no column is read"),
    ),
    of(
        "a0.id, a1.id AS j",
        "\"s0.t\" AS a0 JOIN (SELECT id, s AS i FROM \"s1.t\") AS a1 USING (i)",
        &[ID, ID1],
        Never("a pair of different kinds"),
    ),
    of(
        "*",
        "(SELECT id, k FROM \"s0.t\") AS a0 FULL JOIN (SELECT id AS id1, k FROM \"s1.t\") AS a1 USING (k)",
        &[("a0.id", "a0.id"), ("a1.id1", "a1.id1")],
        Never("* over a FULL JOIN"),
    ),
    of(
        "*",
        "(SELECT id, k FROM \"s0.t\") AS a0 LEFT JOIN (SELECT id AS id1, k FROM \"s1.t\") AS a1 USING (k)",
        &[("a0.id", "a0.id"), ("a1.id1", "a1.id1")],
        J,
    ),
    of(
        "a0.id, a1.id AS j, COUNT(*) AS i",
        "\"s0.t\" AS a0 FULL JOIN \"s1.t\" AS a1 USING (i) GROUP BY a0.id, a1.id HAVING i > 0",
        &[("a0.id", "a0.id"), ("a1.id", "a1.id")],
        Never("a merged FULL name in a grouped query"),
    ),
];
