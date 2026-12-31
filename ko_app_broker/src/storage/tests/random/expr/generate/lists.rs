//! The queries over a list of the row, by the type of their value. `{0}` to
//! `{2}` are values of the row and `{3}` is a number.

pub(super) const INT: [&str; 16] = [
    "(SELECT count(*) FROM json_each(json_array({0}, {1}, {2})))",
    "(SELECT count(DISTINCT value) FROM json_each(json_array({0}, {1}, {0})))",
    "(SELECT sum(value) FROM json_each(json_array({0}, {1}, {2})) WHERE value <> {2})",
    "(SELECT max(value) FILTER (WHERE value < {2}) FROM json_each(json_array({0}, {1})))",
    "(SELECT value FROM json_each(json_array({0}, {1}, {2})) ORDER BY value LIMIT 1 OFFSET {3})",
    "(SELECT value FROM json_each(json_array({0}, {1}, {2})) WHERE value = {0})",
    "(SELECT key FROM json_each(json_array({0}, {1}, {2})) ORDER BY value DESC, key LIMIT 1)",
    "(SELECT count(*) FROM json_each(json_array({0}, {1}, {2})) GROUP BY value HAVING value = {0})",
    "(SELECT count(*) FROM json_each(json_array({0}, {1})) x, json_each(json_array({1}, {2})) y WHERE x.value = y.value)",
    "(SELECT count(y.value) FROM json_each(json_array({0}, {1})) x LEFT JOIN json_each(json_array({2}, {0})) y ON y.value = x.value AND y.key >= {3})",
    "(SELECT y.value FROM json_each(json_array(json_array({0}, {1}), json_array({2}))) x CROSS JOIN json_each(x.value) y ORDER BY x.key DESC, y.key LIMIT 1)",
    "(SELECT count(atom) FROM json_tree(json_array({0}, json_array({1}, {2}))))",
    "(SELECT max(x.key + y.key) FROM json_each(json_array({0}, {1})) x JOIN json_each(json_array({2})) y)",
    "(1 + (SELECT count(*) FROM json_each(json_array({0}, {1})) WHERE value = {2}))",
    "(SELECT count(*) FROM json_each(json_array({0}, {1}, {2})) WHERE typeof(id) = 'integer')",
    "(SELECT key AS i FROM json_each(json_array({0}, {1}, {2})) ORDER BY i DESC LIMIT 1 OFFSET {3})",
];

pub(super) const NUMBER: [&str; 6] = [
    "(SELECT total(value) FROM json_each(json_array({0}, {1}, {2})))",
    "(SELECT avg(value) FROM json_each(json_array({0}, {1}, {2})))",
    "(SELECT sum(value) FROM json_each(json_array({0}, {1}, {2})))",
    "(SELECT min(value) FROM json_each(json_array({0}, {1}, {2})))",
    "(SELECT value FROM json_each(json_array({0}, {1}, {2})) LIMIT 1 OFFSET {3})",
    "(SELECT DISTINCT max(value) FROM json_each(json_array({0}, {1}, {2})) GROUP BY type ORDER BY 1 LIMIT 1)",
];

pub(super) const TEXT: [&str; 10] = [
    "(SELECT group_concat(value) FROM json_each(json_array({0}, {1}, {2})))",
    "(SELECT group_concat(value, '+' ORDER BY value DESC, key) FROM json_each(json_array({0}, {1}, {2})))",
    "(SELECT group_concat(DISTINCT value) FROM json_each(json_array({0}, {1}, {0})))",
    "(SELECT json_group_array(value ORDER BY value) FROM json_each(json_array({0}, {1}, {2})))",
    "(SELECT json_group_object(key, value) FROM json_each(json_array({0}, {1})))",
    "(SELECT value FROM json_each(json_array({0}, {1}, {2})) ORDER BY value LIMIT 1 OFFSET {3})",
    "(SELECT type FROM json_each(json_array({0}, {1})) ORDER BY key DESC LIMIT 1)",
    "(SELECT group_concat(x.value || y.value) FROM json_each(json_array({0}, {1})) x, json_each(json_array({2})) y)",
    "(SELECT value AS s FROM json_each(json_array({0}, {1}, {2})) ORDER BY s LIMIT 1 OFFSET {3})",
    "(SELECT value || '' AS so FROM json_each(json_array({0}, {1}, {2})) GROUP BY value ORDER BY so COLLATE NOCASE DESC, value LIMIT 1)",
];

pub(super) const BOOL: [&str; 6] = [
    "EXISTS (SELECT 1 FROM json_each(json_array({0}, {1})) WHERE value = {2})",
    "EXISTS (SELECT 1 FROM json_each(json_array({0}, {1}, {2})) GROUP BY value HAVING count(*) > 1)",
    "EXISTS (SELECT value FROM json_each(json_array({0}, {1})) ORDER BY value LIMIT 1 OFFSET {3})",
    "({0} IN (SELECT value FROM json_each(json_array({1}, {2})) ORDER BY value DESC LIMIT 1))",
    "({0} NOT IN (SELECT x.value FROM json_each(json_array({1})) x, json_each(json_array({2}, {0})) y WHERE x.value = y.value))",
    "((SELECT count(*) FROM json_each(json_array({0}, {1}, {2})) WHERE value = {0}) > 1)",
];
