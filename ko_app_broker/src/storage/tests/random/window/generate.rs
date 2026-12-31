use super::{Function, Place, Source, Spec, Windows};
use crate::storage::tests::random::data::Rng;
use crate::storage::tests::random::query::TABLES;

/// 1 beside 1.0 and -0.0 beside 0 are one partition and peers, as `NULL`s are.
const PARTITIONS: [&str; 8] = [
    "a0.k",
    "a0.ko",
    "a0.b",
    "a0.i",
    "a0.r",
    "a0.i % 2",
    "a0.r * 0",
    "CASE WHEN a0.i > 0 THEN 1 ELSE 1.0 END",
];

const TERMS: [&str; 8] = [
    "a0.i",
    "a0.io",
    "a0.s",
    "a0.r",
    "a0.b",
    "a0.i + a0.io",
    "a0.r * 0",
    "a0.so",
];

const AFTER: [&str; 5] = ["", " DESC", " NULLS LAST", " DESC NULLS FIRST", " ASC"];

fn pick<T: Copy>(rng: &mut Rng, values: &[T]) -> T {
    values[rng.below(values.len())]
}

fn spec(rng: &mut Rng, source: Source) -> Spec {
    if source == Source::Group {
        let partition = if rng.chance(30) {
            vec!["COUNT(*)"]
        } else {
            Vec::new()
        };
        let order = vec![(
            pick(rng, &["SUM(a0.i)", "COUNT(*)", "a0.k", "MAX(a0.s)"]),
            pick(rng, &AFTER),
        )];
        return Spec { partition, order };
    }
    let mut partition = Vec::new();
    if rng.chance(70) {
        partition.push(pick(rng, &PARTITIONS));
        if rng.chance(15) {
            partition.push(pick(rng, &PARTITIONS));
        }
    }
    let count = pick(rng, &[0, 1, 1, 1, 2]);
    let order = (0..count)
        .map(|_| (pick(rng, &TERMS), pick(rng, &AFTER)))
        .collect();
    Spec { partition, order }
}

/// A function over a window, and whether its value is a sum of reals.
fn function(rng: &mut Rng, source: Source, specs: usize) -> (Function, bool) {
    let values: &[&str] = match source {
        Source::Group => &["a0.k", "SUM(a0.i)", "COUNT(*)", "MAX(a0.s)"],
        Source::Table => &["a0.i", "a0.s", "a0.b", "a0.r", "a0.ko", "a0.io"],
        Source::Join => &["a0.i", "a0.s", "a1.b", "a1.s", "a1.i", "a1.id"],
    };
    let value = pick(rng, values);
    let number = match source {
        Source::Group => "SUM(a0.i)",
        Source::Table => "a0.i",
        Source::Join => "a1.i",
    };
    // A sum, an average and a total of booleans too.
    let summed = match source {
        Source::Table if rng.chance(20) => "a0.b",
        Source::Join if rng.chance(20) => "a1.b",
        _ => number,
    };
    let (name, arguments, real) = match rng.below(14) {
        0 => ("row_number", String::new(), false),
        1 => ("rank", String::new(), false),
        2 => ("dense_rank", String::new(), false),
        3 | 4 => {
            let name = pick(rng, &["lag", "lead"]);
            let arguments = match rng.below(3) {
                0 => value.to_owned(),
                1 => format!("{value}, {}", rng.below(3)),
                _ => format!(
                    "{value}, {}, {}",
                    rng.below(3),
                    pick(rng, &["0", "'no'", "1.0"])
                ),
            };
            (name, arguments, false)
        }
        5 => ("first_value", value.to_owned(), false),
        6 => ("last_value", value.to_owned(), false),
        7 => ("count", pick(rng, &["*", value]).to_owned(), false),
        8 => ("sum", summed.to_owned(), false),
        9 => ("avg", summed.to_owned(), true),
        10 => ("total", summed.to_owned(), true),
        11 if source == Source::Table => ("sum", "a0.r".to_owned(), true),
        12 => ("min", value.to_owned(), false),
        _ => ("max", value.to_owned(), false),
    };
    let function = Function {
        name,
        arguments,
        spec: rng.below(specs),
        around: pick(rng, &["W", "W", "W", "W", "coalesce(W, -1)", "W IS NULL"]),
    };
    (function, real)
}

/// The first rows of each parent: `WHERE rn <= N` over a rank.
fn latest(rng: &mut Rng) -> Windows {
    let first = rng.below(TABLES);
    let spec = Spec {
        partition: vec!["a0.k"],
        order: vec![(
            pick(rng, &["a0.i", "a0.io", "a0.s", "a0.r", "a0.id"]),
            pick(rng, &AFTER),
        )],
    };
    let name = pick(rng, &["row_number", "row_number", "rank"]);
    let mut functions = vec![Function {
        name,
        arguments: String::new(),
        spec: 0,
        around: "W",
    }];
    if rng.chance(30) {
        functions.push(Function {
            name: pick(rng, &["sum", "count", "max"]),
            arguments: "a0.i".to_owned(),
            spec: 0,
            around: "W",
        });
    }
    Windows {
        source: Source::Table,
        tables: [first, rng.below(TABLES), rng.below(TABLES)],
        filter: rng.chance(15).then_some("a0.i > 0"),
        specs: vec![spec],
        functions,
        decided: rng.chance(60),
        named: false,
        frame: None,
        place: pick(rng, &[Place::Derived, Place::Cte]),
        top: Some(1 + rng.below(3)),
        parent: rng.chance(35).then(|| rng.below(TABLES)),
        distinct: false,
        by_value: false,
        window: rng.chance(10).then(|| (1 + rng.below(5), rng.below(3))),
        refused: None,
        repeated: None,
    }
}

pub(in crate::storage::tests::random) fn generate(rng: &mut Rng) -> Windows {
    if rng.chance(13) {
        return latest(rng);
    }
    let source = pick(
        rng,
        &[
            Source::Table,
            Source::Table,
            Source::Table,
            Source::Join,
            Source::Group,
        ],
    );
    let first = rng.below(TABLES);
    let specs: Vec<Spec> = {
        let one = spec(rng, source);
        match rng.below(10) {
            0..3 => vec![one, spec(rng, source)],
            // Two equal windows.
            3 => vec![one.clone(), one],
            _ => vec![one],
        }
    };
    let count = 1 + rng.below(3);
    let mut real = Vec::new();
    let functions: Vec<Function> = (0..count)
        .map(|at| {
            let (function, sum) = function(rng, source, specs.len());
            if sum {
                real.push(at);
            }
            function
        })
        .collect();
    let mut query = Windows {
        source,
        tables: [first, rng.below(TABLES), rng.below(TABLES)],
        filter: rng
            .chance(30)
            .then(|| pick(rng, &["a0.i > 0", "a0.b", "a0.s = 'a'", "a0.i > 99"])),
        specs,
        functions,
        decided: !rng.chance(20),
        named: rng.chance(20),
        frame: None,
        place: pick(
            rng,
            &[
                Place::Statement,
                Place::Statement,
                Place::Statement,
                Place::Derived,
                Place::Derived,
                Place::Cte,
                Place::Arms,
            ],
        ),
        top: None,
        parent: None,
        distinct: false,
        by_value: false,
        window: None,
        refused: None,
        repeated: None,
    };
    // The explicit frame that says the default.
    if rng.chance(5) && query.specs.iter().all(|s| !s.order.is_empty()) {
        query.frame = Some("RANGE BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW");
    }
    // A rank to keep the first rows of each partition by.
    if matches!(query.place, Place::Derived | Place::Cte) && rng.chance(60) {
        query.functions[0] = Function {
            name: pick(rng, &["row_number", "row_number", "rank", "dense_rank"]),
            arguments: String::new(),
            spec: 0,
            around: "W",
        };
        real.retain(|&at| at != 0);
    }
    let counted = matches!(
        query.functions[0].name,
        "row_number" | "rank" | "dense_rank"
    ) && query.functions[0].around == "W";
    let around = matches!(query.place, Place::Derived | Place::Cte);
    if around && counted && rng.chance(65) {
        query.top = Some(1 + rng.below(3));
    } else if around && !real.contains(&0) && rng.chance(20) {
        query.distinct = true;
    } else if !real.contains(&0) && rng.chance(25) {
        query.by_value = true;
    }
    // A sum of integers is exact, also as a real.
    if query.distinct
        && real
            .iter()
            .any(|&at| query.functions[at].arguments == "a0.r")
    {
        query.refused = Some("a real sum of a window in DISTINCT");
    }
    if rng.chance(25) {
        query.window = Some((1 + rng.below(5), rng.below(3)));
    }
    if rng.chance(12) {
        refuse(&mut query, rng);
    }
    // One `WINDOW` name for `row_number` and a sum or a rank, with ties.
    if query.refused.is_none() && query.place != Place::Arms && rng.chance(20) {
        share(&mut query, rng);
    }
    // A repeated name, where SQLite takes the last definition.
    if query.refused.is_none() && query.place != Place::Arms && rng.chance(3) {
        (query.named, query.repeated) = (true, Some(rng.chance(50)));
        query.refused = Some("a repeated window name");
    }
    // `last_value` takes any peer, so only the identity tells a row apart and
    // the column has the call's own value.
    let any_peer = query
        .functions
        .iter()
        .any(|f| f.name == "last_value" && !query.specs[f.spec].order.is_empty());
    if !query.decided && any_peer {
        (query.distinct, query.by_value, query.top) = (false, false, None);
        if query.place == Place::Arms {
            query.place = Place::Statement;
        }
        for function in &mut query.functions {
            function.around = "W";
        }
    }
    // On SQLite the numbering of tied rows can differ from the oracle's. Only
    // the value of a bare call is checked by its peer group, so nothing else
    // can depend on it.
    if query.refused.is_some() && !query.decided {
        (query.distinct, query.by_value, query.top) = (false, false, None);
        if query.place == Place::Arms {
            query.place = Place::Statement;
        }
        for function in &mut query.functions {
            function.around = "W";
        }
    }
    query
}

fn share(query: &mut Windows, rng: &mut Rng) {
    let term = match query.source {
        Source::Group => "COUNT(*)",
        _ => pick(rng, &["a0.b", "a0.i", "a0.i % 2", "a0.so"]),
    };
    query.specs = vec![Spec {
        partition: Vec::new(),
        order: vec![(term, pick(rng, &AFTER))],
    }];
    let number = match query.source {
        Source::Group => "SUM(a0.i)",
        Source::Table => "a0.i",
        Source::Join => "a1.i",
    };
    let second = pick(rng, &[("sum", number), ("rank", "")]);
    query.functions = [("row_number", ""), second]
        .map(|(name, arguments)| Function {
            name,
            arguments: arguments.to_owned(),
            spec: 0,
            around: "W",
        })
        .to_vec();
    (query.named, query.decided, query.frame) = (true, false, None);
    (query.top, query.distinct, query.by_value) = (None, false, false);
}

/// Mostly one `WINDOW` name over tied rows, for tables with rows at the open.
pub(in crate::storage::tests::random) fn generate_tied(rng: &mut Rng) -> Windows {
    let mut query = generate(rng);
    if query.refused.is_none() && query.place != Place::Arms && rng.chance(80) {
        query.parent = None;
        share(&mut query, rng);
        // The same two calls with an `OVER` each, which keep their plan.
        query.named = rng.chance(50);
    }
    query
}

/// Turns a query into one that stays on SQLite.
fn refuse(query: &mut Windows, rng: &mut Rng) {
    let ordered = query.specs.iter().all(|s| !s.order.is_empty());
    query.named = false;
    let (name, arguments, why) = match rng.below(7) {
        0 if ordered => {
            query.frame = Some("ROWS BETWEEN 1 PRECEDING AND CURRENT ROW");
            query.refused = Some("ROWS");
            query.decided = true;
            return;
        }
        1 if ordered => {
            query.frame = Some("GROUPS BETWEEN CURRENT ROW AND UNBOUNDED FOLLOWING");
            query.refused = Some("GROUPS");
            query.decided = true;
            return;
        }
        2 if ordered => {
            query.frame = Some("RANGE BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW EXCLUDE TIES");
            query.refused = Some("EXCLUDE");
            query.decided = true;
            return;
        }
        3 => ("ntile", "2", "another function with OVER"),
        4 => ("group_concat", "a0.s", "group_concat"),
        5 => ("cume_dist", "", "another function with OVER"),
        _ => ("percent_rank", "", "another function with OVER"),
    };
    let function = &mut query.functions[0];
    function.name = name;
    function.arguments = if query.source == Source::Group && arguments == "a0.s" {
        "a0.k".to_owned()
    } else {
        arguments.to_owned()
    };
    function.around = "W";
    (query.top, query.by_value) = (None, false);
    query.refused = Some(why);
    query.decided |= matches!(name, "ntile" | "group_concat");
}
