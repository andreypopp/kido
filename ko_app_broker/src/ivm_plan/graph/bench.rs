//! Step CPU of the old executor and of the graph on the same changes.
// Test data is computed with constants, which cannot overflow.
#![allow(clippy::arithmetic_side_effects, clippy::indexing_slicing)]

use std::hint::black_box;
use std::io::Write;
use std::time::Duration;

use ko_sys::clock::thread_cpu_time;

use super::super::Executable as Old;
use super::Executable as New;
use super::tests::{Data, Dirty, changes, put, specs, text};
use crate::ivm::BatchMode;
use crate::ivm_plan::Source;
use crate::ivm_plan::execute::{Change, Limits, Value};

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
        let compile_old = || Old::compile(sql, &[], &specs(), limits).unwrap();
        let compile_new = || New::compile(sql, &[], &specs(), limits).unwrap();
        let inputs = compile_old().inputs().to_vec();
        let seeds = |data: &Data| changes(&inputs, data, None).into_iter().map(Ok).collect();
        let first: Vec<_> = seeds(&data);
        let second: Vec<_> = seeds(&data);
        let (old_plan, old_compile) = timed(compile_old);
        let (new_plan, new_compile) = timed(compile_new);
        // The side that seeds first alternates between repetitions.
        let ((old, old_seed), (new, new_seed)) = if rep.is_multiple_of(2) {
            let old = timed(|| old_plan.seed(first).unwrap());
            (old, timed(|| new_plan.seed(second).unwrap()))
        } else {
            let new = timed(|| new_plan.seed(second).unwrap());
            (timed(|| old_plan.seed(first).unwrap()), new)
        };
        let (mut old, mut new) = (Some(old), Some(new));
        let heavy = scenario == Scenario::Many || scenario == Scenario::Hot;
        let (samples, warmup) = match (size >= 1_000_000, heavy) {
            (false, false) => (600, 20),
            (false, true) => (120, 20),
            (true, false) => (200, 10),
            (true, true) => (20, 2),
        };
        let (mut before, mut after) = (Times(Vec::new()), Times(Vec::new()));
        for step in 0..samples + warmup {
            let dirty = edit(&mut data, scenario, step);
            let mode = BatchMode::for_dirty_keys(dirty.len());
            let batch = || -> Vec<_> {
                changes(&inputs, &data, Some(&dirty))
                    .into_iter()
                    .map(Ok)
                    .collect()
            };
            let (left, right) = (batch(), batch());
            let run_old =
                |live: super::super::Live| timed(|| live.step_with_mode(left, mode).unwrap());
            let run_new = |live: super::Live| timed(|| live.step_with_mode(right, mode).unwrap());
            let (live_old, live_new) = (old.take().unwrap(), new.take().unwrap());
            let (a, b) = if (step + rep).is_multiple_of(2) {
                let a = run_old(live_old);
                (a, run_new(live_new))
            } else {
                let b = run_new(live_new);
                (run_old(live_old), b)
            };
            let (((next_old, left), a), ((next_new, right), b)) = (a, b);
            assert_eq!(left, right);
            old = Some(next_old);
            new = Some(next_new);
            if step >= warmup {
                before.0.push(a);
                after.0.push(b);
            }
        }
        let (old, new) = (old.unwrap(), new.unwrap());
        let (old_med, new_med) = (before.at(50), after.at(50));
        writeln!(
            out,
            "{rep} {size} {name} {label} {old_med:.2} {:.2} {new_med:.2} {:.2} {:.3} {} {}",
            before.at(95),
            after.at(95),
            new_med / old_med,
            old.retained_bytes(),
            new.retained_bytes(),
        )
        .unwrap();
        if scenario == Scenario::One {
            writeln!(
                out,
                "once {rep} {size} {name} compile_us old {:.2} new {:.2} seed_us old {:.0} new {:.0}",
                old_compile.as_secs_f64() * 1e6,
                new_compile.as_secs_f64() * 1e6,
                old_seed.as_secs_f64() * 1e6,
                new_seed.as_secs_f64() * 1e6,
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
    writeln!(
        out,
        "rep rows query scenario old_med old_p95 new_med new_p95 new/old old_bytes new_bytes (step CPU us)"
    )
    .unwrap();
    for rep in 0..3 {
        for size in [1_000, 10_000, 100_000] {
            for (name, sql) in QUERIES {
                step_case(&mut out, rep, size, name, sql);
            }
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
/// a fresh process. `step` compares the executors; `full` and `portions` seed
/// the graph in one batch or through steps.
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
        // An odd repetition seeds the graph first.
        let rep = std::env::var("KO_GRAPH_REP").map_or(0, |rep| rep.parse().unwrap());
        step_case(&mut out, rep, size, name, sql);
        return;
    }
    let data = data(size);
    let compile = || New::compile(sql, &[], &specs(), raised()).unwrap();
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
fn benchmark_scenarios_change_both_executors_alike() {
    for (_, sql) in QUERIES {
        for scenario in [Scenario::One, Scenario::Many, Scenario::Same, Scenario::Hot] {
            let mut data = data(1_000);
            let compile_old = || Old::compile(sql, &[], &specs(), Limits::default()).unwrap();
            let inputs = compile_old().inputs().to_vec();
            let seeds = || changes(&inputs, &data, None).into_iter().map(Ok);
            let mut old = compile_old().seed(seeds()).unwrap();
            let mut new = New::compile(sql, &[], &specs(), Limits::default())
                .unwrap()
                .seed(seeds())
                .unwrap();
            for step in 0..3 {
                let dirty = edit(&mut data, scenario, step);
                let batch = || changes(&inputs, &data, Some(&dirty)).into_iter().map(Ok);
                let (next_old, left) = old.step(batch()).unwrap();
                let (next_new, right) = new.step(batch()).unwrap();
                assert_eq!(left, right, "{sql}");
                old = next_old;
                new = next_new;
            }
        }
    }
}
