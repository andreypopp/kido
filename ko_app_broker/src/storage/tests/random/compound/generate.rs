use super::{Arm, Compound, Op, Place, Shape};
use crate::storage::tests::random::data::Rng;
use crate::storage::tests::random::query::TABLES;

/// The second column of an arm. The first is a text key.
const NUMBERS: [&str; 10] = [
    "a0.i",
    "a0.io",
    "1",
    "1.0",
    "a0.i * 1.0",
    "-0.0",
    "0.0",
    "a0.b",
    "a0.i - a0.i",
    "NULL",
];

/// A column of another declared kind than the integers.
const OTHER: [&str; 2] = ["a0.r", "a0.s"];

/// The second columns for arms of one kind and affinity.
const UNIFORM: [&str; 12] = [
    "a0.i",
    "a0.i",
    "a0.i",
    "a0.i",
    "a0.io",
    "a0.r",
    "a0.s",
    "a0.b",
    "1",
    "1.0",
    "a0.i - a0.i",
    "NULL",
];

fn pick<T: Copy>(rng: &mut Rng, values: &[T]) -> T {
    values[rng.below(values.len())]
}

pub(in crate::storage::tests::random) fn generate(rng: &mut Rng) -> Compound {
    let count = pick(rng, &[2, 2, 3, 3, 4]);
    // The same table in the arms, so that rows are equal and move.
    let table = rng.below(TABLES);
    let number = pick(rng, &NUMBERS);
    let arms = (0..count)
        .map(|_| Arm {
            shape: pick(
                rng,
                &[
                    Shape::Plain,
                    Shape::Plain,
                    Shape::Plain,
                    Shape::Distinct,
                    Shape::Grouped,
                    Shape::Joined,
                    Shape::Nested,
                ],
            ),
            table: if rng.chance(70) {
                table
            } else {
                rng.below(TABLES)
            },
            key: pick(rng, &["a0.k", "a0.k", "a0.ko"]),
            number: if rng.chance(4) {
                pick(rng, &OTHER)
            } else if rng.chance(50) {
                number
            } else {
                pick(rng, &NUMBERS)
            },
            filter: rng.chance(55).then(|| {
                pick(
                    rng,
                    &[
                        "a0.i > 0",
                        "a0.i <= 0",
                        "a0.i > 1",
                        "a0.b",
                        "a0.s = 'a'",
                        "a0.i > 99",
                    ],
                )
            }),
            bare: false,
            repeated: false,
            outer_join: None,
        })
        .collect();
    let ops: Vec<Op> = (1..count)
        .map(|_| {
            pick(
                rng,
                &[
                    Op::UnionAll,
                    Op::UnionAll,
                    Op::Union,
                    Op::Intersect,
                    Op::Except,
                ],
            )
        })
        .collect();
    let mut order = Vec::new();
    if rng.chance(75) {
        let first = pick(rng, &["1", "x0", "2", "x1"]);
        order.push((first, rng.chance(40)));
        if rng.chance(70) {
            let second = if matches!(first, "1" | "x0") {
                "2"
            } else {
                "1"
            };
            order.push((second, rng.chance(40)));
        }
    }
    let mut query = Compound {
        arms,
        ops,
        place: pick(
            rng,
            &[
                Place::Statement,
                Place::Statement,
                Place::Derived,
                Place::Cte,
            ],
        ),
        window: rng
            .chance(if order.is_empty() { 3 } else { 30 })
            .then(|| (1 + rng.below(5), rng.below(3))),
        order,
        outer: None,
        refused: None,
        turns: None,
    };
    match rng.below(100) {
        // One kind and affinity in each column.
        0..75 => {
            let number = pick(rng, &UNIFORM);
            let grouped = rng.chance(10);
            for arm in &mut query.arms {
                arm.number = number;
                if grouped {
                    (arm.shape, arm.number) = (Shape::Grouped, "1");
                } else if arm.shape == Shape::Grouped && !matches!(number, "1" | "a0.i - a0.i") {
                    arm.shape = Shape::Plain;
                }
            }
        }
        // `UNION ALL` as the statement, with arms of any kinds.
        75..90 => {
            query.place = Place::Statement;
            query.ops.fill(Op::UnionAll);
            for arm in &mut query.arms {
                if arm.number == "a0.b" {
                    arm.number = "1.0";
                }
            }
        }
        // A boolean beside `NULL` below a query that reads it: SQLite takes
        // the declared type from the last arm.
        90..94 => {
            let boolean = if rng.chance(70) {
                0
            } else {
                rng.below(query.arms.len())
            };
            if rng.chance(70) {
                query.ops.fill(Op::UnionAll);
            }
            for (at, arm) in query.arms.iter_mut().enumerate() {
                arm.shape = Shape::Plain;
                arm.number = if at == boolean { "a0.b" } else { "NULL" };
            }
            query.place = pick(rng, &[Place::Derived, Place::Cte]);
            let test = pick(rng, &[None, Some("x1"), Some("x1 = 1"), Some("x1 IS NULL")]);
            query.outer = Some((test, rng.chance(60)));
        }
        // A name that two tables of the first arm have, and the second arm
        // as one column.
        94..98 => {
            query.place = Place::Statement;
            query.arms.truncate(2);
            query.ops.truncate(1);
            for (arm, (shape, key, number)) in query.arms.iter_mut().zip([
                (Shape::Joined, "a0.k", "a1.ko"),
                (Shape::Plain, "a0.ko", "a0.k"),
            ]) {
                (arm.shape, arm.key, arm.number, arm.bare) = (shape, key, number, true);
            }
            query.order = vec![("ko", rng.chance(40)), ("2", rng.chance(40))];
        }
        _ => {}
    }
    for arm in query.arms.iter_mut().skip(1) {
        arm.repeated = !arm.bare && rng.chance(20);
    }
    if rng.chance(10) && !query.arms[0].bare {
        let at = rng.below(query.arms.len());
        query.arms[at].shape = Shape::Joined;
        query.arms[at].outer_join = Some(pick(rng, &["FULL", "RIGHT"]));
        query.place = pick(rng, &[Place::Statement, Place::Derived]);
        query.outer = match query.place {
            Place::Statement => None,
            _ => {
                let test = pick(rng, &[None, Some("x1"), Some("x1 = 1"), Some("x1 IS NULL")]);
                Some((test, rng.chance(50)))
            }
        };
    }
    if rng.chance(10) {
        turn(&mut query, rng, table);
    }
    let decides = match query.place {
        Place::Statement => 0,
        Place::Derived | Place::Cte => query.arms.len() - 1,
    };
    if query.arms[decides].number == "a0.b" {
        for arm in &mut query.arms {
            if arm.shape == Shape::Grouped {
                arm.shape = Shape::Plain;
            }
            if !["a0.b", "a0.i - a0.i", "1", "NULL"].contains(&arm.number) {
                arm.number = "1";
            }
        }
    }
    query
}

/// Gives each arm the same computed column, which is of another kind for the
/// rows that a later commit writes to the table of one arm.
fn turn(query: &mut Compound, rng: &mut Rng, table: usize) {
    let number = pick(
        rng,
        &[
            "CASE WHEN a0.i = 77 THEN 1.0 ELSE 1 END",
            "CASE WHEN a0.i = 77 THEN -0.0 ELSE 0 END",
            "CASE WHEN a0.i = 77 THEN 'x' ELSE a0.i END",
        ],
    );
    let turned = rng.below(query.arms.len());
    for (at, arm) in query.arms.iter_mut().enumerate() {
        arm.shape = Shape::Plain;
        arm.table = if at == turned {
            table
        } else {
            (table + 1) % TABLES
        };
        (arm.number, arm.filter, arm.bare, arm.outer_join) = (number, None, false, None);
    }
    query.order = vec![("1", rng.chance(40)), ("2", rng.chance(40))];
    query.outer = None;
    query.turns = Some(table);
}
