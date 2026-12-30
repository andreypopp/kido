#![allow(clippy::unwrap_used)]
#![allow(
    clippy::print_stdout,
    reason = "the timing table is the output of this benchmark"
)]

use std::{hint::black_box, time::Instant};

use ko_sys::clock::thread_cpu_time;
use ko_wire::protocol::decode;
use rusqlite::{Connection, Statement, params, types::Value};
use serde::{Deserialize, Serialize};

const SAMPLES: usize = 7;
const ROWS_PER_SAMPLE: usize = 16_384;
const WARMUP_ROWS: usize = 1_024;

#[derive(Debug)]
struct Captured {
    id: i64,
    label: Option<&'static str>,
    amount: Option<i64>,
    doc: &'static str,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(untagged)]
enum JsonScalar {
    Integer(i64),
    Text(String),
}

#[derive(Debug, Deserialize, Serialize)]
struct Document {
    value: Option<JsonScalar>,
}

#[derive(Clone, Copy, Debug)]
enum Case {
    Identity,
    Lower,
    Numeric,
    CoalesceLike,
    Json,
}

impl Case {
    fn sql(self) -> (&'static str, &'static str, usize) {
        match self {
            Self::Identity => ("SELECT ?1", "SELECT id FROM captured WHERE id=?1", 1),
            Self::Lower => (
                "SELECT CASE WHEN ?2 >= 0 THEN lower(?1) ELSE ?1 END",
                "SELECT CASE WHEN amount >= 0 THEN lower(label) ELSE label END FROM captured WHERE id=?1",
                2,
            ),
            Self::Numeric => (
                "SELECT (?1 * 7) + 3",
                "SELECT (amount * 7) + 3 FROM captured WHERE id=?1",
                1,
            ),
            Self::CoalesceLike => (
                "SELECT coalesce(?1, 'none') LIKE 'a%'",
                "SELECT coalesce(label, 'none') LIKE 'a%' FROM captured WHERE id=?1",
                1,
            ),
            Self::Json => (
                "SELECT json_extract(?1, '$.value')",
                "SELECT json_extract(doc, '$.value') FROM captured WHERE id=?1",
                1,
            ),
        }
    }

    fn bound(self, stmt: &mut Statement<'_>, row: &Captured) -> Value {
        let get = |row: &rusqlite::Row<'_>| row.get(0);
        match self {
            Self::Identity => stmt.query_row([row.id], get),
            Self::Lower => stmt.query_row(params![row.label, row.amount], get),
            Self::Numeric => stmt.query_row([row.amount], get),
            Self::CoalesceLike => stmt.query_row([row.label], get),
            Self::Json => stmt.query_row([row.doc], get),
        }
        .unwrap()
    }

    fn rust(self, row: &Captured) -> Value {
        match self {
            Self::Identity => Value::Integer(row.id),
            Self::Lower => row.label.map_or(Value::Null, |label| {
                Value::Text(if row.amount.is_some_and(|amount| amount >= 0) {
                    label.to_ascii_lowercase()
                } else {
                    label.to_owned()
                })
            }),
            Self::Numeric => row.amount.map_or(Value::Null, |amount| {
                Value::Integer(amount.checked_mul(7).unwrap().checked_add(3).unwrap())
            }),
            Self::CoalesceLike => Value::Integer(i64::from(matches!(
                row.label.unwrap_or("none").as_bytes().first(),
                Some(b'a' | b'A')
            ))),
            Self::Json => match decode::<Document>(row.doc.as_bytes()).unwrap().value {
                Some(JsonScalar::Integer(value)) => Value::Integer(value),
                Some(JsonScalar::Text(value)) => Value::Text(value),
                None => Value::Null,
            },
        }
    }
}

#[derive(Clone, Copy, Debug)]
struct Timing {
    cpu: f64,
    wall: f64,
}

fn measure<T>(run: impl FnOnce() -> T) -> (T, Timing) {
    let wall = Instant::now();
    let cpu = thread_cpu_time();
    let value = run();
    let cpu = thread_cpu_time().saturating_sub(cpu).as_secs_f64();
    let wall = wall.elapsed().as_secs_f64();
    (value, Timing { cpu, wall })
}

fn benchmark(
    case: Case,
    mode: &str,
    binds: usize,
    input: &[Captured],
    batch: usize,
    mut evaluate: impl FnMut(&Captured) -> Value,
) {
    let mut run = |n: usize| {
        for chunk in input
            .chunks_exact(batch)
            .cycle()
            .take(n.checked_div(batch).unwrap())
        {
            for row in chunk {
                black_box(evaluate(black_box(row)));
            }
        }
    };
    run(WARMUP_ROWS);
    let timing = std::array::from_fn::<_, SAMPLES, _>(|_| measure(|| run(ROWS_PER_SAMPLE)).1);
    let mut cpu = timing.map(|sample| sample.cpu);
    let mut wall = timing.map(|sample| sample.wall);
    cpu.sort_unstable_by(f64::total_cmp);
    wall.sort_unstable_by(f64::total_cmp);
    let middle = SAMPLES.checked_div(2).unwrap();
    let (cpu, wall) = (cpu.get(middle).unwrap(), wall.get(middle).unwrap());
    let rows = ROWS_PER_SAMPLE as f64;
    let batch = batch as f64;
    println!(
        "{case:?},{mode},{batch:.0},{binds},CPU {:.1} ns/row {:.3} us/batch,wall {:.1} ns/row {:.3} us/batch",
        cpu / rows * 1e9,
        cpu / rows * batch * 1e6,
        wall / rows * 1e9,
        wall / rows * batch * 1e6
    );
}

#[test]
#[ignore = "standalone release benchmark; run with --ignored --nocapture"]
fn sqlite_scalars() {
    let (mut db, open) = measure(|| Connection::open_in_memory().unwrap());
    let (input, setup) = measure(|| {
        let labels = [
            None,
            Some("Alpha"),
            Some("alpha"),
            Some("BETA"),
            Some("a"),
            Some("ÜPPER"),
            Some(""),
            Some("a8"),
        ];
        let amounts = [None, Some(-3), Some(0), Some(12), Some(17)];
        let docs = [
            r#"{"value":42}"#,
            r#"{"value":"hello"}"#,
            r#"{"value":null}"#,
            r#"{"other":1}"#,
        ];
        let input = (0..512)
            .map(|i: usize| Captured {
                id: i64::try_from(i).unwrap(),
                label: labels[i % labels.len()],
                amount: amounts[i % amounts.len()],
                doc: docs[i % docs.len()],
            })
            .collect::<Vec<_>>();
        let tx = db.transaction().unwrap();
        tx.execute_batch("CREATE TABLE captured (id INTEGER PRIMARY KEY, label TEXT, amount INTEGER, doc TEXT) STRICT").unwrap();
        {
            let mut stmt = tx
                .prepare("INSERT INTO captured VALUES (?1,?2,?3,?4)")
                .unwrap();
            for row in &input {
                stmt.execute(params![row.id, row.label, row.amount, row.doc])
                    .unwrap();
            }
        }
        tx.commit().unwrap();
        input
    });
    let read = |sql, args| {
        db.query_row(sql, args, |row| row.get::<_, Value>(0))
            .unwrap()
    };
    db.execute_batch("CREATE TABLE comparison (label TEXT COLLATE NOCASE, amount INTEGER) STRICT; INSERT INTO comparison VALUES ('A',5)").unwrap();
    assert_eq!(
        read("SELECT label = ?1 FROM comparison", ["a"]),
        Value::Integer(1)
    );
    assert_eq!(read("SELECT 'A' = ?1", ["a"]), Value::Integer(0));
    assert_eq!(
        read("SELECT amount = ?1 FROM comparison", ["5"]),
        Value::Integer(1)
    );
    assert_eq!(read("SELECT 5 = ?1", ["5"]), Value::Integer(0));
    assert_eq!(read("SELECT NULL = ?1", ["5"]), Value::Null);

    println!(
        "SQLite {}; in-memory STRICT table, {} captured rows, {SAMPLES} samples/mode/size, {ROWS_PER_SAMPLE} rows/sample, {WARMUP_ROWS} warmup rows; independent CPU/wall medians",
        rusqlite::version(),
        input.len()
    );
    println!(
        "Input cycles: 8 labels (NULL, ASCII case, Unicode, empty), 5 amounts (NULL, -3, 0, 12, 17), 4 JSON documents (integer, text, null, missing); owned Value extraction in all modes"
    );
    println!(
        "setup open CPU {:.1} us wall {:.1} us; fixture+table+512 inserts CPU {:.1} us wall {:.1} us",
        open.cpu * 1e6,
        open.wall * 1e6,
        setup.cpu * 1e6,
        setup.wall * 1e6
    );
    println!("case,mode,batch_rows,binds/row,CPU,wall");
    for case in [
        Case::Identity,
        Case::Lower,
        Case::Numeric,
        Case::CoalesceLike,
        Case::Json,
    ] {
        let (bound, keyed, binds) = case.sql();
        let (result, prepare_bound) = measure(|| db.prepare(bound));
        let mut bound = match result {
            Ok(stmt) => stmt,
            Err(error)
                if matches!(case, Case::Json) && error.to_string().contains("no such function") =>
            {
                println!("Json skipped: {error}");
                continue;
            }
            Err(error) => panic!("cannot prepare {case:?}: {error}"),
        };
        let (mut keyed, prepare_keyed) = measure(|| db.prepare_cached(keyed).unwrap());
        let keyed_read = |stmt: &mut Statement<'_>, row: &Captured| {
            stmt.query_row([row.id], |row| row.get::<_, Value>(0))
                .unwrap()
        };
        for row in &input {
            let expected = case.rust(row);
            assert_eq!(
                case.bound(&mut bound, row),
                expected,
                "{case:?} bound {row:?}"
            );
            assert_eq!(
                keyed_read(&mut keyed, row),
                expected,
                "{case:?} keyed {row:?}"
            );
        }
        println!(
            "prepare {case:?}: bound CPU {:.1} us wall {:.1} us; keyed CPU {:.1} us wall {:.1} us",
            prepare_bound.cpu * 1e6,
            prepare_bound.wall * 1e6,
            prepare_keyed.cpu * 1e6,
            prepare_keyed.wall * 1e6
        );
        for batch in [1, 512] {
            benchmark(case, "bound", binds, &input, batch, |row| {
                case.bound(&mut bound, row)
            });
            benchmark(case, "keyed", 1, &input, batch, |row| {
                keyed_read(&mut keyed, row)
            });
            benchmark(case, "rust", 0, &input, batch, |row| case.rust(row));
        }
    }
}
