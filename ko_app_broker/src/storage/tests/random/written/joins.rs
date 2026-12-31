//! Stage 2, joins.

use super::{ID, ID1, Plan, UNDECIDED, Written, of, unstable, window};
use Plan::{Joins as J, Never};

pub(super) static STATEMENTS: [Written; 17] = [
    of(
        "a0.id, upper(a1.s) AS u",
        "\"s0.t\" AS a0 LEFT JOIN \"s1.t\" AS a1 ON a1.id = a0.k AND a1.i > 0 \
         WHERE coalesce(a1.b, TRUE)",
        &[ID],
        J,
    ),
    window(
        of(
            "a0.id, a1.id AS j",
            "\"s0.t\" AS a0 JOIN \"s1.t\" AS a1 ON a0.i = a1.i + 0",
            &[("a0.s", "a0.s"), ID, ID1],
            J,
        ),
        3,
        2,
    ),
    // Joins: a term in ON and in WHERE.
    of(
        "a0.id, a1.id AS j",
        "\"s0.t\" AS a0 LEFT JOIN \"s1.t\" AS a1 ON a1.id = a0.k AND a0.b WHERE a0.b",
        &[ID, ID1],
        J,
    ),
    // A term of the left table in the ON of a LEFT JOIN.
    of(
        "a0.id, a1.id AS j",
        "\"s0.t\" AS a0 LEFT JOIN \"s1.t\" AS a1 ON a0.i = 1",
        &[ID, ID1],
        J,
    ),
    // An inner join on a padded column.
    of(
        "a0.id, a1.id AS j, a2.id AS l",
        "\"s0.t\" AS a0 LEFT JOIN \"s1.t\" AS a1 ON a1.id = a0.ko JOIN \"s2.t\" AS a2 ON a2.id = a1.k",
        &[ID, ID1, ("a2.id", "a2.id")],
        J,
    ),
    // An inner condition before a FULL JOIN, and WHERE after it.
    of(
        "a0.id, a1.id AS j, a2.id AS l",
        "\"s0.t\" AS a0 JOIN \"s1.t\" AS a1 ON a1.id = a0.k AND a1.i > 0 \
         FULL JOIN \"s2.t\" AS a2 ON a2.id = a1.k WHERE a2.b IS NOT FALSE",
        &[ID, ID1, ("a2.id", "a2.id")],
        J,
    ),
    // NULL keys on both sides.
    of(
        "a0.id, a1.id AS j",
        "\"s0.t\" AS a0 FULL OUTER JOIN \"s0.t\" AS a1 ON a0.ko = a1.ko",
        &[ID, ID1],
        J,
    ),
    of(
        "coalesce(a0.s, 'none') AS x, a0.id, a1.id AS j",
        "\"s0.t\" AS a0 RIGHT JOIN \"s1.t\" AS a1 ON a0.k = a1.id",
        &[ID, ID1],
        J,
    ),
    // Padded rows in aggregates, HAVING and ORDER BY.
    of(
        "a0.id AS g, COUNT(a1.id) AS n, TOTAL(a1.i) AS t, MIN(coalesce(a1.s, '-')) AS m",
        "\"s0.t\" AS a0 LEFT JOIN \"s1.t\" AS a1 ON a1.k = a0.id \
         GROUP BY a0.id HAVING COUNT(a1.id) < 2",
        &[("COUNT(a1.id)", "COUNT(a1.id)"), ("a0.id", "a0.id")],
        J,
    ),
    // One table three times, without a condition.
    of(
        "a0.id, a1.id AS j, a2.id AS l",
        "\"s0.t\" AS a0, \"s0.t\" AS a1 CROSS JOIN \"s0.t\" AS a2",
        &[ID, ID1, ("a2.id", "a2.id")],
        J,
    ),
    // WHERE decides a source for GROUP BY, and the ON of a LEFT JOIN does not
    // decide one on its left.
    of(
        "a1.k AS g, a0.s, COUNT(*) AS n",
        "\"s0.t\" AS a0 LEFT JOIN \"s1.t\" AS a1 ON a1.k = a0.id WHERE a0.id = a1.k GROUP BY a1.k",
        &[("a1.k", "a1.k")],
        J,
    ),
    unstable(
        of(
            "a1.k AS g, a0.s, COUNT(*) AS n",
            "\"s0.t\" AS a0 LEFT JOIN \"s1.t\" AS a1 ON a1.k = a0.id GROUP BY a1.k",
            &[("a1.k", "a1.k")],
            Never(UNDECIDED),
        ),
        1,
    ),
    unstable(
        of(
            "a2.k AS g, a0.s, COUNT(*) AS n",
            "\"s0.t\" AS a0 LEFT JOIN \"s1.t\" AS a1 ON a1.k = a0.id \
         LEFT JOIN \"s2.t\" AS a2 ON a2.k = a1.id GROUP BY a2.k",
            &[("a2.k", "a2.k")],
            Never(UNDECIDED),
        ),
        1,
    ),
    // SQLite alone.
    of(
        "a0.id, a1.id AS j",
        "\"s0.t\" AS a0 JOIN \"s1.t\" AS a1 USING (id)",
        &[ID, ID1],
        Never("USING"),
    ),
    of(
        "a0.id, a1.id AS j",
        "\"s0.t\" AS a0 NATURAL LEFT JOIN \"s1.t\" AS a1",
        &[ID, ID1],
        Never("NATURAL"),
    ),
    of(
        "a0.id, a1.id AS j, a2.id AS l",
        "\"s0.t\" AS a0 LEFT JOIN (\"s1.t\" AS a1 JOIN \"s2.t\" AS a2 ON a2.id = a1.k) ON a1.id = a0.k",
        &[ID, ID1, ("a2.id", "a2.id")],
        Never("a join in parentheses"),
    ),
    of(
        "a0.k AS x, a1.id AS j, a0.id",
        "\"s0.t\" AS a0 JOIN \"s1.t\" AS a1 ON a1.id = x",
        &[ID, ID1],
        Never("an output alias in ON"),
    ),
];
