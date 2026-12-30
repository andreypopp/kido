//! Step CPU and memory of the executor.
// Test data is computed with constants, which cannot overflow.
#![allow(clippy::arithmetic_side_effects, clippy::indexing_slicing)]

use std::hint::black_box;
use std::io::Write;
use std::time::Duration;

use ko_sys::clock::thread_cpu_time;

use super::super::step::clock;
use super::super::{Change, Executable, Limits, Live, Value};
use super::sqlite::{Data, Dirty, changes, put, specs, text};
use crate::ivm::BatchMode;
use crate::ivm_plan::Source;

const QUERIES: [(&str, &str); 6] = [
    (
        "order-book",
        r#"SELECT o.id, o.customerId, o.amountCents, o.status, o.dueAt FROM "sales.order" AS o ORDER BY o.status, o.dueAt NULLS LAST, o.id"#,
    ),
    (
        "orders-by-status",
        r#"SELECT o.status, COUNT(*) AS n, SUM(o.amountCents) AS cents FROM "sales.order" AS o GROUP BY o.status ORDER BY o.status"#,
    ),
    (
        "customer-orders",
        r#"SELECT o.id, c.region, o.status, o.amountCents FROM "sales.order" AS o JOIN "sales.customer" AS c ON o.customerId = c.id ORDER BY o.id"#,
    ),
    (
        "sales-by-region",
        r#"SELECT c.region, COUNT(*) AS n, SUM(o.amountCents) AS cents FROM "sales.order" AS o JOIN "sales.customer" AS c ON o.customerId = c.id GROUP BY c.region ORDER BY c.region"#,
    ),
    (
        "filter",
        r#"SELECT o.id FROM "sales.order" AS o WHERE o.amountCents >= 500 ORDER BY o.id"#,
    ),
    (
        "limit",
        r#"SELECT o.id, o.amountCents FROM "sales.order" AS o ORDER BY o.status, o.id LIMIT 50"#,
    ),
];

#[derive(Clone, Copy, PartialEq)]
enum Scenario {
    /// One row, another one in each step.
    One,
    Many,
    /// The same row in every step.
    Same,
    /// The customer of a tenth of the orders.
    Hot,
}

fn data(orders: usize) -> Data {
    let customers = (orders / 10).max(1);
    let mut data = Data::default();
    let mut dirty = Dirty::new();
    for n in 0..orders {
        let customer = if n % 10 == 0 { 0 } else { n % customers };
        put(
            &mut data,
            &mut dirty,
            0,
            vec![
                text(format!("o{n:06}")),
                text(format!("c{customer:05}")),
                Value::Integer((n * 7919 % 1000) as i64),
                text(["new", "open", "paid", "done"][n % 4]),
                Value::Bool(n % 2 == 0),
                text(format!("2026-{:02}", n % 12 + 1)),
            ],
        );
    }
    for n in 0..customers {
        put(
            &mut data,
            &mut dirty,
            1,
            vec![
                text(format!("c{n:05}")),
                text(["north", "south", "east", "west", "mid"][n % 5]),
                text(format!("name {n}")),
                Value::Null,
            ],
        );
    }
    data
}

/// Changes the rows of one step and returns them.
fn edit(data: &mut Data, scenario: Scenario, step: usize) -> Dirty {
    let mut dirty = Dirty::new();
    let orders = data[0].len();
    let (table, ids): (usize, Vec<usize>) = match scenario {
        Scenario::One => (0, vec![step * 7907 % orders]),
        Scenario::Many => (0, (0..512).map(|n| (step + n * 13) % orders).collect()),
        Scenario::Same => (0, vec![orders / 2]),
        Scenario::Hot => (1, vec![0]),
    };
    for n in ids {
        let id = if table == 0 {
            format!("o{n:06}")
        } else {
            format!("c{n:05}")
        };
        let mut row = data[table][id.as_str()].to_vec();
        if table == 0 {
            let Value::Integer(amount) = row[2] else {
                panic!("an amount");
            };
            row[2] = Value::Integer((amount + 501) % 1000);
        } else {
            row[1] = text(if step.is_multiple_of(2) {
                "east"
            } else {
                "west"
            });
        }
        put(data, &mut dirty, table, row);
    }
    dirty
}

struct Times(Vec<Duration>);

impl Times {
    fn at(&mut self, percent: usize) -> f64 {
        self.0.sort_unstable();
        self.0[(self.0.len() - 1) * percent / 100].as_secs_f64() * 1e6
    }
}

fn timed<T>(run: impl FnOnce() -> T) -> (T, Duration) {
    let start = thread_cpu_time();
    let result = black_box(run());
    (result, thread_cpu_time() - start)
}

fn release_only() {
    if cfg!(debug_assertions) {
        panic!("run this benchmark with --release");
    }
}

fn raised() -> Limits {
    Limits {
        input_rows: 10_000_000,
        retained_bytes: 64 << 30,
        scratch_bytes: 64 << 30,
        max_pairs: 10_000_000,
        result_rows: 10_000_000,
        result_cells: 100_000_000,
        result_bytes: 64 << 30,
    }
}

/// Times the steps of one query at one size, in every scenario.
fn step_case(out: &mut impl Write, rep: usize, size: usize, name: &str, sql: &str) {
    let limits = raised();
    for (scenario, label) in [
        (Scenario::One, "one"),
        (Scenario::Many, "512"),
        (Scenario::Same, "same"),
        (Scenario::Hot, "hot"),
    ] {
        if scenario == Scenario::Hot && !sql.contains("JOIN") {
            continue;
        }
        let mut data = data(size);
        let compile = || Executable::compile(sql, &[], &specs(), limits).unwrap();
        let inputs = compile().inputs().to_vec();
        let first: Vec<_> = changes(&inputs, &data, None).into_iter().map(Ok).collect();
        let (plan, compile_time) = timed(compile);
        let (live, seed_time) = timed(|| plan.seed(first).unwrap());
        let mut live = Some(live);
        let heavy = scenario == Scenario::Many || scenario == Scenario::Hot;
        let (samples, warmup) = match (size >= 1_000_000, heavy) {
            (false, false) => (600, 20),
            (false, true) => (120, 20),
            (true, false) => (200, 10),
            (true, true) => (20, 2),
        };
        let mut times = Times(Vec::new());
        for step in 0..samples + warmup {
            let dirty = edit(&mut data, scenario, step);
            let mode = BatchMode::for_dirty_keys(dirty.len());
            let batch: Vec<_> = changes(&inputs, &data, Some(&dirty))
                .into_iter()
                .map(Ok)
                .collect();
            let current: Live = live.take().unwrap();
            let ((next, edits), time) = timed(|| current.step_with_mode(batch, mode).unwrap());
            drop(edits);
            live = Some(next);
            if step >= warmup {
                times.0.push(time);
            }
        }
        let median = times.at(50);
        writeln!(
            out,
            "{rep} {size} {name} {label} {median:.2} {:.2} {}",
            times.at(95),
            live.unwrap().retained_bytes(),
        )
        .unwrap();
        if scenario == Scenario::One {
            writeln!(
                out,
                "once {rep} {size} {name} compile_us {:.2} seed_us {:.0}",
                compile_time.as_secs_f64() * 1e6,
                seed_time.as_secs_f64() * 1e6,
            )
            .unwrap();
        }
        out.flush().unwrap();
    }
}

#[test]
#[ignore = "release benchmark"]
fn release_step_benchmark() {
    release_only();
    let mut out = std::io::stdout().lock();
    writeln!(out, "rep rows query scenario med p95 bytes (step CPU us)").unwrap();
    for rep in 0..3 {
        for size in [1_000, 10_000, 100_000] {
            for (name, sql) in QUERIES {
                step_case(&mut out, rep, size, name, sql);
            }
        }
    }
}

/// The median time of each part of a step. `rest` is mostly the release of the
/// deltas of the step.
#[test]
#[ignore = "release benchmark"]
fn release_stage_benchmark() {
    release_only();
    let mut out = std::io::stdout().lock();
    let (name, sql) = QUERIES[2];
    writeln!(
        out,
        "rows query scenario total scan join node sink ordered edits rest (median step CPU us)"
    )
    .unwrap();
    for size in [100_000, 1_000_000] {
        for (scenario, label) in [(Scenario::One, "one"), (Scenario::Hot, "hot")] {
            let mut data = data(size);
            let compile = || Executable::compile(sql, &[], &specs(), raised()).unwrap();
            let inputs = compile().inputs().to_vec();
            let first = changes(&inputs, &data, None).into_iter().map(Ok);
            let mut live = compile().seed(first).unwrap();
            let samples = if scenario == Scenario::Hot && size >= 1_000_000 {
                20
            } else {
                100
            };
            let mut columns: Vec<Times> = (0..8).map(|_| Times(Vec::new())).collect();
            for step in 0..samples {
                let dirty = edit(&mut data, scenario, step);
                let mode = BatchMode::for_dirty_keys(dirty.len());
                let batch: Vec<_> = changes(&inputs, &data, Some(&dirty))
                    .into_iter()
                    .map(Ok)
                    .collect();
                clock::start();
                let ((next, edits), total) = timed(|| live.step_with_mode(batch, mode).unwrap());
                drop(edits);
                live = next;
                let parts = clock::times();
                columns[0].0.push(total);
                let mut rest = total;
                for (column, time) in columns[1..].iter_mut().zip(parts) {
                    column.0.push(time);
                    rest = rest.saturating_sub(time);
                }
                columns[7].0.push(rest);
            }
            let medians: Vec<_> = columns
                .iter_mut()
                .map(|column| format!("{:.2}", column.at(50)))
                .collect();
            writeln!(out, "{size} {name} {label} {}", medians.join(" ")).unwrap();
            out.flush().unwrap();
        }
    }
}

/// The resident set of this process.
fn resident_bytes() -> usize {
    let output = std::process::Command::new("ps")
        .args(["-o", "rss=", "-p", &std::process::id().to_string()])
        .output()
        .unwrap();
    let kib: usize = String::from_utf8(output.stdout)
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    kib * 1024
}

/// All rows as changes that own their ids and texts, as decoded rows do, so
/// that the executor's memory shares nothing with the benchmark's table.
fn owned<'a>(
    inputs: &'a [Source],
    data: &'a Data,
) -> impl Iterator<Item = Result<Change, crate::ivm::Error>> + 'a {
    inputs.iter().enumerate().flat_map(move |(slot, input)| {
        data[input.schema].iter().map(move |(id, row)| {
            let current = input
                .required
                .iter()
                .map(|&column| match &row[column] {
                    Value::Text(value) => text(value),
                    value => value.clone(),
                })
                .collect();
            Ok(Change {
                source: slot,
                id: id.as_ref().into(),
                current: Some(current),
            })
        })
    })
}

const PORTION: usize = 4_096;

/// One case, chosen by the environment, so that each memory reading comes from
/// a fresh process. `step` times the steps; `full` and `portions` seed in one
/// batch or through steps.
#[test]
#[ignore = "release benchmark"]
fn release_scale_benchmark() {
    release_only();
    let variable = |name| std::env::var(name).unwrap();
    let size: usize = variable("KO_GRAPH_ROWS").parse().unwrap();
    let query = variable("KO_GRAPH_QUERY");
    let mode = variable("KO_GRAPH_MODE");
    let (name, sql) = QUERIES
        .into_iter()
        .find(|(name, _)| *name == query)
        .unwrap();
    let mut out = std::io::stdout().lock();
    if mode == "step" {
        let rep = std::env::var("KO_GRAPH_REP").map_or(0, |rep| rep.parse().unwrap());
        step_case(&mut out, rep, size, name, sql);
        return;
    }
    let data = data(size);
    let compile = || Executable::compile(sql, &[], &specs(), raised()).unwrap();
    let plan = compile();
    let inputs = plan.inputs().to_vec();
    let rows: usize = inputs.iter().map(|input| data[input.schema].len()).sum();
    let start = resident_bytes();
    let (live, total, longest) = match mode.as_str() {
        "full" => {
            let (live, total) = timed(|| plan.seed(owned(&inputs, &data)).unwrap());
            (live, total, total)
        }
        "portions" => {
            let (mut live, mut total) = timed(|| plan.seed([]).unwrap());
            let mut longest = total;
            let mut changes = owned(&inputs, &data).peekable();
            while changes.peek().is_some() {
                // Making the changes is not part of the step.
                let portion: Vec<_> = changes.by_ref().take(PORTION).collect();
                let step_mode = BatchMode::for_dirty_keys(portion.len());
                let ((next, edits), time) =
                    timed(|| live.step_with_mode(portion, step_mode).unwrap());
                drop(edits);
                live = next;
                total += time;
                longest = longest.max(time);
            }
            (live, total, longest)
        }
        other => panic!("unknown mode {other}"),
    };
    let real = resident_bytes().saturating_sub(start);
    let charged = live.retained_bytes();
    writeln!(
        out,
        "seed {mode} {size} {name} source_rows {rows} total_ms {:.1} longest_ms {:.2} real_bytes {real} charged_bytes {charged} real_per_row {:.0} charged_per_row {:.0}",
        total.as_secs_f64() * 1e3,
        longest.as_secs_f64() * 1e3,
        real as f64 / rows as f64,
        charged as f64 / rows as f64,
    )
    .unwrap();
    out.flush().unwrap();
    if mode == "portions" {
        let whole = compile().seed(owned(&inputs, &data)).unwrap();
        assert!(
            live.rows()
                .map(|(_, row)| row)
                .eq(whole.rows().map(|(_, row)| row)),
            "the two seeds differ"
        );
        assert_eq!(live.retained_bytes(), whole.retained_bytes());
        writeln!(
            out,
            "seed equal {size} {name} rows {}",
            whole.rows().count()
        )
        .unwrap();
    }
}

/// The benchmark's edits must reach the results, in a small size.
#[test]
fn benchmark_scenarios_step_as_a_fresh_seed() {
    for (_, sql) in QUERIES {
        for scenario in [Scenario::One, Scenario::Many, Scenario::Same, Scenario::Hot] {
            let mut data = data(1_000);
            let compile = || Executable::compile(sql, &[], &specs(), Limits::default()).unwrap();
            let inputs = compile().inputs().to_vec();
            let seed = |data: &Data| {
                compile()
                    .seed(changes(&inputs, data, None).into_iter().map(Ok))
                    .unwrap()
            };
            let mut live = seed(&data);
            for step in 0..3 {
                let dirty = edit(&mut data, scenario, step);
                let batch = changes(&inputs, &data, Some(&dirty)).into_iter().map(Ok);
                live = live.step(batch).unwrap().0;
                let fresh = seed(&data);
                assert!(
                    live.rows()
                        .map(|(_, row)| row)
                        .eq(fresh.rows().map(|(_, row)| row)),
                    "{sql}"
                );
            }
        }
    }
}
