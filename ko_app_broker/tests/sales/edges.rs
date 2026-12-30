use rusqlite::types::Value::Null;

use super::{Batch, Rows, Statement, int, text};

#[derive(Debug)]
pub(crate) struct Fixture {
    pub(crate) query: Statement,
    pub(crate) steps: Vec<(Batch, Rows)>,
}

pub(crate) fn many_to_many() -> Fixture {
    let pair = vec![int(7), text("match")];
    let new = vec![int(7), text("new")];
    let other = vec![int(8), text("other")];
    let left = "INSERT INTO lhs VALUES (?, ?)";
    let right = "INSERT INTO rhs VALUES (?, ?, ?)";
    let delete_right = "DELETE FROM rhs WHERE id = ?";
    Fixture {
        query: Statement::new(
            "SELECT l.k, r.label FROM lhs AS l JOIN rhs AS r ON l.k = r.k WHERE r.id >= ? ORDER BY l.id, r.id",
            vec![int(2)],
        ),
        steps: vec![
            (
                Batch::commit(
                    "repeated, distinct, and null keys",
                    vec![
                        Statement::new(
                            "CREATE TABLE lhs (id INTEGER PRIMARY KEY, k INTEGER) STRICT",
                            vec![],
                        ),
                        Statement::new(
                            "CREATE TABLE rhs (id INTEGER PRIMARY KEY, k INTEGER, label TEXT NOT NULL) STRICT",
                            vec![],
                        ),
                        Statement::new(left, vec![int(1), int(7)]),
                        Statement::new(left, vec![int(2), int(7)]),
                        Statement::new(left, vec![int(3), Null]),
                        Statement::new(left, vec![int(4), int(8)]),
                        Statement::new(right, vec![int(1), int(7), text("excluded")]),
                        Statement::new(right, vec![int(2), int(7), text("match")]),
                        Statement::new(right, vec![int(3), int(7), text("match")]),
                        Statement::new(right, vec![int(4), Null, text("null")]),
                        Statement::new(right, vec![int(5), int(8), text("other")]),
                    ],
                ),
                vec![
                    pair.clone(),
                    pair.clone(),
                    pair.clone(),
                    pair.clone(),
                    other.clone(),
                ],
            ),
            (
                Batch::commit(
                    "insert on both sides",
                    vec![
                        Statement::new(left, vec![int(5), int(7)]),
                        Statement::new(right, vec![int(6), int(7), text("new")]),
                    ],
                ),
                vec![
                    pair.clone(),
                    pair.clone(),
                    new.clone(),
                    pair.clone(),
                    pair.clone(),
                    new.clone(),
                    other.clone(),
                    pair.clone(),
                    pair.clone(),
                    new,
                ],
            ),
            (
                Batch::commit(
                    "delete on both sides",
                    vec![
                        Statement::new("DELETE FROM lhs WHERE id = ?", vec![int(5)]),
                        Statement::new(delete_right, vec![int(1)]),
                        Statement::new(delete_right, vec![int(3)]),
                        Statement::new(delete_right, vec![int(6)]),
                    ],
                ),
                vec![pair.clone(), pair, other.clone()],
            ),
            (
                Batch::commit(
                    "delete last match",
                    vec![Statement::new(delete_right, vec![int(2)])],
                ),
                vec![other],
            ),
        ],
    }
}

pub(crate) fn nullable() -> Fixture {
    let insert = "INSERT INTO amounts VALUES (?, ?, ?)";
    let delete = "DELETE FROM amounts WHERE id = ?";
    let null_row = vec![vec![text("A"), int(1), Null]];
    Fixture {
        query: Statement::new(
            "SELECT bucket, COUNT(*) AS n, SUM(amount) AS cents FROM amounts WHERE id >= ? GROUP BY bucket ORDER BY bucket",
            vec![int(1)],
        ),
        steps: vec![
            (
                Batch::commit(
                    "all null",
                    vec![
                        Statement::new(
                            "CREATE TABLE amounts (id INTEGER PRIMARY KEY, bucket TEXT NOT NULL, amount INTEGER) STRICT",
                            vec![],
                        ),
                        Statement::new(insert, vec![int(1), text("A"), Null]),
                    ],
                ),
                null_row.clone(),
            ),
            (
                Batch::commit(
                    "null and zero",
                    vec![Statement::new(insert, vec![int(2), text("A"), int(0)])],
                ),
                vec![vec![text("A"), int(2), int(0)]],
            ),
            (
                Batch::commit(
                    "delete last non-null",
                    vec![Statement::new(delete, vec![int(2)])],
                ),
                null_row,
            ),
            (
                Batch::commit(
                    "delete final row",
                    vec![Statement::new(delete, vec![int(1)])],
                ),
                vec![],
            ),
        ],
    }
}
