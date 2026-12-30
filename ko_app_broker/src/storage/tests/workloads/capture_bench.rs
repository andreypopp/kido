use std::{
    collections::BTreeMap,
    io::{self, Write},
    num::NonZeroU64,
};

use super::super::super::TxnFailure;
use super::bench::{Execution, Expected, RefreshDelta, percentile, replay};
use super::prepared::Follower;
use super::sales::{Rows, WORKLOADS};
use super::scale::{Sample, queries, seed};
use super::{
    BUDGET, Consumer, Database, Peer, Project, Registry, Service, Stamp, Time, WatchPlan, bind,
    checked, decode, function_error, json, open, pull, sql, timed, typed_rows,
};
use sql::{CapturePhase, CaptureStrategy};

use super::Outcome;
use crate::ivm::with_sorted_batches;

const CASES: [Sample; 6] = [
    Sample::Sparse,
    Sample::Bulk,
    Sample::Cold,
    Sample::Hot,
    Sample::RepeatedKey,
    Sample::WideRow,
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Mode {
    NoCapture,
    PerWrite,
    PerWriteShared,
    PersistentHeap,
    PersistentRust,
    Projected,
}

impl Mode {
    const ALL: [Self; 6] = [
        Self::NoCapture,
        Self::PerWrite,
        Self::PerWriteShared,
        Self::PersistentHeap,
        Self::PersistentRust,
        Self::Projected,
    ];

    fn strategy(self) -> CaptureStrategy {
        match self {
            Self::NoCapture | Self::PerWrite => CaptureStrategy::PerWrite,
            Self::PerWriteShared => CaptureStrategy::PerWriteShared,
            Self::PersistentHeap => CaptureStrategy::PersistentHeap,
            Self::PersistentRust | Self::Projected => CaptureStrategy::PersistentRust,
        }
    }
}

#[derive(Debug)]
enum Reader {
    Follower(Follower),
    Watch { peer: Peer, client: Consumer },
}

#[derive(Debug)]
struct Run {
    mode: Mode,
    reader: Reader,
    registry: Registry,
}

impl Run {
    fn start(
        db: &mut Database,
        project: &Project,
        actor: &Service,
        mode: Mode,
        index: usize,
        initial: &Rows,
    ) -> Self {
        let mut registry = Registry::new(db.id);
        let workload = &WORKLOADS[index];
        let query = &queries()[index];
        let reader = if mode == Mode::NoCapture {
            let writer_rows = checked(db, |tx| {
                sql::verify_owner(tx, actor)?;
                sql::execute(tx, &bind(query), sql::Mode::Watch)
            })
            .unwrap();
            assert_eq!(writer_rows.rows, typed_rows(initial));
            let mut follower = Follower::open(project);
            assert_eq!(&follower.read(query).0, initial);
            Reader::Follower(follower)
        } else {
            let peer = Peer::new(NonZeroU64::MIN);
            let client = Consumer::new(
                checked(db, |tx| {
                    sql::verify_owner(tx, actor)?;
                    Ok(registry.watch(tx, peer, actor, bind(query)).unwrap())
                })
                .unwrap(),
            );
            client.verify(workload.columns, initial, workload.name);
            assert_eq!(registry.stats().seeds, 1);
            Reader::Watch { peer, client }
        };
        Self {
            mode,
            reader,
            registry,
        }
    }

    fn step(
        &mut self,
        db: &mut Database,
        actor: &Service,
        case: &Case<'_>,
        index: usize,
        direction: usize,
    ) -> Measurement {
        let workload = &WORKLOADS[index];
        let expected = &case.states[direction][index];
        let before_plan = match &self.reader {
            Reader::Follower(_) => None,
            Reader::Watch { peer, client } => {
                Some(self.registry.plan(*peer, client.watch).unwrap())
            }
        };
        let before_retained_bytes = self.registry.stats().retained_bytes;
        let mut phases = Vec::with_capacity(16);
        let start = Stamp::now();
        let mut previous = start;
        let observer = |phase| {
            let name = match phase {
                CapturePhase::Entry => return,
                CapturePhase::Checked => "checked_entry",
                CapturePhase::Sampled => "sample",
                CapturePhase::Armed => "begin_capture",
                CapturePhase::Executed => "dml",
                CapturePhase::Finished => "finish_capture",
                CapturePhase::Committed => "checked_tail",
            };
            let now = Stamp::now();
            phases.push((
                name,
                Time {
                    wall: now.wall.duration_since(previous.wall),
                    cpu: now.cpu.saturating_sub(previous.cpu),
                },
            ));
            previous = now;
        };
        let (results, changes, projected) = if self.mode == Mode::Projected {
            let (results, changes, projected) = if case.measure_phases {
                db.capture_write_projected_timed(actor, &mut self.registry, &case.writes, observer)
            } else {
                db.capture_write_projected(actor, &mut self.registry, &case.writes)
            }
            .unwrap();
            (results, changes, Some(projected))
        } else {
            let strategy = self.mode.strategy();
            let (results, changes) = if case.measure_phases {
                db.capture_write_timed(strategy, actor, &mut self.registry, &case.writes, observer)
            } else {
                db.capture_write(strategy, actor, &mut self.registry, &case.writes)
            }
            .unwrap();
            (results, changes, None)
        };
        let transaction = start.elapsed();
        let capture = matches!(self.reader, Reader::Watch { .. });
        let stage = if capture {
            assert_eq!(changes, case.keys, "{:?} {:?}", self.mode, case.sample);
            timed(|| match projected {
                Some(projected) => self.registry.commit_projected(changes, projected),
                None => self.registry.commit(changes),
            })
            .1
        } else {
            assert_eq!(changes, sql::Changes::Keys(BTreeMap::new()));
            Time::default()
        };
        let write = transaction.add(stage);
        phases.extend([
            ("transaction", transaction),
            ("stage", stage),
            ("write", write),
        ]);
        assert_eq!(results.len(), case.writes.len());
        assert_eq!(
            results.iter().map(|result| result.row_count).sum::<usize>(),
            case.sample.expected_write_count()
        );

        let mut measurement = Measurement {
            phases,
            reverse: direction != 0,
            plan: None,
            before_plan,
            before_retained_bytes,
            staged_bytes: 0,
            retained_bytes: 0,
            delta: None,
            execution: Execution::PreparedFollower,
        };
        match &mut self.reader {
            Reader::Follower(follower) => {
                let query = &queries()[index];
                let ((rows, _), select) = timed(|| follower.read(query));
                assert_eq!(&rows, expected, "{} {:?}", workload.name, case.sample);
                measurement.phases.extend([
                    ("prepared_select", select),
                    ("write_plus_read", write.add(select)),
                ]);
            }
            Reader::Watch { peer, client } => {
                let staged = self.registry.stats();
                let ((outcome, refresh), pinned) = timed(|| {
                    checked(db, |tx| {
                        sql::verify_owner(tx, actor)?;
                        Ok(timed(|| pull(tx, &mut self.registry, *peer, client)))
                    })
                    .unwrap()
                });
                let projected_incremental =
                    self.mode == Mode::Projected && before_plan == Some(WatchPlan::Incremental);
                if projected_incremental && matches!(case.sample, Sample::Sparse | Sample::Bulk) {
                    assert!(
                        matches!(outcome, Outcome::Patch { .. }),
                        "{} {:?}",
                        workload.name,
                        case.sample
                    );
                }
                let (_, encode) = timed(|| json(&outcome));
                let (_, apply) = timed(|| client.deliver(outcome).unwrap());
                client.verify(workload.columns, expected, workload.name);
                measurement.phases.extend([
                    ("pinned", pinned),
                    ("first_pull", refresh),
                    ("encode", encode),
                    ("apply", apply),
                    ("write_plus_read", write.add(pinned)),
                ]);
                let plan = self.registry.plan(*peer, client.watch).unwrap();
                let current = self.registry.stats();
                let delta = RefreshDelta::between(staged, current);
                measurement.staged_bytes = staged.retained_bytes;
                measurement.retained_bytes = current.retained_bytes;
                measurement.plan = Some(plan);
                measurement.execution = delta.execution(before_plan, plan, false);
                if projected_incremental
                    && matches!(
                        case.sample,
                        Sample::Sparse | Sample::Bulk | Sample::RepeatedKey | Sample::WideRow
                    )
                {
                    assert_eq!(
                        measurement.execution,
                        Execution::Direct,
                        "{} {:?}: {delta:?}",
                        workload.name,
                        case.sample
                    );
                    assert_eq!(
                        delta.direct_rows,
                        if case.sample == Sample::Bulk { 512 } else { 1 }
                    );
                    assert_eq!(delta.key_probes, 0);
                }
                measurement.delta = Some(delta);
            }
        }
        measurement
    }
}

#[derive(Debug)]
struct Case<'a> {
    sample: Sample,
    writes: Vec<sql::Statement>,
    keys: sql::Changes,
    states: &'a [[Rows; 4]; 2],
    measure_phases: bool,
}

#[derive(Debug)]
struct Measurement {
    phases: Vec<(&'static str, Time)>,
    reverse: bool,
    plan: Option<WatchPlan>,
    before_plan: Option<WatchPlan>,
    before_retained_bytes: usize,
    staged_bytes: usize,
    retained_bytes: usize,
    delta: Option<RefreshDelta>,
    execution: Execution,
}

fn report(output: &mut io::StdoutLock<'_>, label: &str, samples: &[Measurement]) {
    let mut groups = BTreeMap::<_, Vec<Time>>::new();
    for (sample, measurement) in samples.iter().enumerate() {
        write!(
            output,
            "capture_sample {label} sample={sample} reverse={} execution={:?} before_plan={:?} plan={:?}",
            measurement.reverse, measurement.execution, measurement.before_plan, measurement.plan
        )
        .unwrap();
        if let Some(delta) = &measurement.delta {
            write!(
                output,
                " refreshes={} key_probes={} direct_rows={} sqlite_queries={} reseeds={} before_retained_bytes={} staged_bytes={} retained_bytes={}",
                delta.refreshes, delta.key_probes, delta.direct_rows, delta.sqlite_queries, delta.reseeds,
                measurement.before_retained_bytes, measurement.staged_bytes, measurement.retained_bytes
            )
            .unwrap();
        }
        for (phase, time) in &measurement.phases {
            groups
                .entry((measurement.execution, *phase))
                .or_default()
                .push(*time);
            write!(
                output,
                " {phase}_ns={} {phase}_cpu_ns={}",
                time.wall.as_nanos(),
                time.cpu.as_nanos()
            )
            .unwrap();
        }
        writeln!(output).unwrap();
    }
    for ((execution, phase), series) in groups {
        write!(output, "capture_summary {label} execution={execution:?} phase={phase} samples={} wall_p50_ns={} cpu_p50_ns={}",
            series.len(), percentile(series.iter().map(|time| time.wall), 50), percentile(series.iter().map(|time| time.cpu), 50)).unwrap();
        if series.len() >= 20 {
            write!(
                output,
                " wall_p95_ns={} cpu_p95_ns={}",
                percentile(series.iter().map(|time| time.wall), 95),
                percentile(series.iter().map(|time| time.cpu), 95)
            )
            .unwrap();
        }
        writeln!(output).unwrap();
    }
    output.flush().unwrap();
}

fn define_extra(db: &mut Database, actor: &Service, ids: std::ops::Range<usize>) {
    let database = db.id;
    db.store
        .checked_capture_transaction(BUDGET, |tx, capture| {
            if sql::check_transaction(tx)? != database {
                return Err(function_error("database identity changed"));
            }
            sql::verify_owner(tx, actor)?;
            capture.uninstall(tx)?;
            for id in ids {
                let definition = format!(
                    r#"{{"name":"Extra{id}","schema":{{"type":"object","additionalProperties":false,
                "properties":{{"id":{{"type":"string","format":"uuid"}}}},"required":["id"]}}}}"#
                );
                sql::define(tx, actor, &decode(definition.as_bytes()).unwrap())?;
            }
            Ok(())
        })
        .unwrap_or_else(|error| match error {
            TxnFailure::Rejected(error) | TxnFailure::Commit(error) => panic!("define: {error}"),
            TxnFailure::Storage(error) => panic!("define storage: {error}"),
            TxnFailure::BeginBusy => panic!("define: database is locked"),
        });
}

#[derive(Debug)]
struct Config {
    pairs: usize,
    cold_trials: usize,
    tables: usize,
    schema_transition: bool,
}

fn benchmark(
    output: &mut io::StdoutLock<'_>,
    size: u32,
    mode: Mode,
    index: usize,
    config: &Config,
    batch: &str,
    cases: &[Case<'_>],
    expected: &Expected,
) {
    let workload = WORKLOADS[index].name;
    writeln!(
        output,
        "capture_start size={size} mode={mode:?} batch={batch} workload={workload} tables={}",
        config.tables
    )
    .unwrap();
    output.flush().unwrap();
    let project = Project::new();
    let (mut db, actor) = open(&project);
    seed(&mut db, size);
    define_extra(&mut db, &actor, 2..config.tables);
    let mut run = Run::start(
        &mut db,
        &project,
        &actor,
        mode,
        index,
        &expected.initial[index],
    );
    let first = &cases[0];
    let base = format!(
        "size={size} mode={mode:?} batch={batch} workload={workload} phases={}",
        first.measure_phases
    );
    let lazy = run.step(&mut db, &actor, first, index, 0);
    report(
        output,
        &format!(
            "{base} tables={} case={:?} temperature=first",
            config.tables, first.sample
        ),
        &[lazy],
    );
    run.step(&mut db, &actor, first, index, 1);
    for case in cases {
        let warm: Vec<_> = (0..config.pairs.checked_mul(2).unwrap())
            .map(|i| run.step(&mut db, &actor, case, index, i % 2))
            .collect();
        report(
            output,
            &format!(
                "{base} tables={} case={:?} temperature=warm",
                config.tables, case.sample
            ),
            &warm,
        );
    }
    drop(run);
    db.close().unwrap();

    for case in cases {
        let mut cold = Vec::with_capacity(config.cold_trials);
        for _ in 0..config.cold_trials {
            let mut db = project.open();
            let mut run = Run::start(
                &mut db,
                &project,
                &actor,
                mode,
                index,
                &expected.initial[index],
            );
            cold.push(run.step(&mut db, &actor, case, index, 0));
            run.step(&mut db, &actor, case, index, 1);
            drop(run);
            db.close().unwrap();
        }
        if !cold.is_empty() {
            report(
                output,
                &format!(
                    "{base} tables={} case={:?} temperature=reopened",
                    config.tables, case.sample
                ),
                &cold,
            );
        }
    }

    if !config.schema_transition {
        return;
    }
    let mut db = project.open();
    let mut run = Run::start(
        &mut db,
        &project,
        &actor,
        mode,
        index,
        &expected.initial[index],
    );
    run.step(&mut db, &actor, first, index, 0);
    run.step(&mut db, &actor, first, index, 1);
    let changed_tables = config.tables.checked_add(1).unwrap();
    let (_, define) = timed(|| define_extra(&mut db, &actor, config.tables..changed_tables));
    writeln!(
        output,
        "capture_define {base} tables={changed_tables} define_ns={} define_cpu_ns={}",
        define.wall.as_nanos(),
        define.cpu.as_nanos()
    )
    .unwrap();
    run.registry.invalidate();
    let transition = run.step(&mut db, &actor, first, index, 0);
    report(
        output,
        &format!(
            "{base} tables={} case={:?} temperature=first_write_after_define",
            changed_tables, first.sample
        ),
        &[transition],
    );
    run.step(&mut db, &actor, first, index, 1);
    drop(run);
    db.close().unwrap();
}

#[test]
fn capture_modes_match_pinned_sales_rows() {
    let samples = [Sample::RepeatedKey, Sample::WideRow];
    let expected = replay(1_000, &samples);
    for mode in Mode::ALL {
        let project = Project::new();
        let (mut db, actor) = open(&project);
        seed(&mut db, 1_000);
        let index = 0;
        let mut run = Run::start(
            &mut db,
            &project,
            &actor,
            mode,
            index,
            &expected.initial[index],
        );
        for (sample, states) in samples.into_iter().zip(&expected.cases) {
            let case = Case {
                sample,
                writes: sample.statements(),
                keys: sample.expected_keys(),
                states,
                measure_phases: true,
            };
            run.step(&mut db, &actor, &case, index, 0);
            let restored = run.step(&mut db, &actor, &case, index, 1);
            if mode == Mode::Projected {
                assert_eq!(restored.execution, Execution::Direct, "{sample:?}");
            }
            if sample == Sample::RepeatedKey {
                define_extra(&mut db, &actor, 2..3);
                run.registry.invalidate();
            }
        }
        drop(run);
        db.close().unwrap();
    }
}

#[test]
fn projected_batch_paths_match_pinned_sales_rows() {
    let size = 10_000;
    let samples = [Sample::Sparse, Sample::Bulk];
    let expected = replay(size, &samples);
    for index in 0..WORKLOADS.len() {
        for sorted in [false, true] {
            with_sorted_batches(sorted, || {
                let project = Project::new();
                let (mut db, actor) = open(&project);
                seed(&mut db, size);
                let mut run = Run::start(
                    &mut db,
                    &project,
                    &actor,
                    Mode::Projected,
                    index,
                    &expected.initial[index],
                );
                for (sample, states) in samples.into_iter().zip(&expected.cases) {
                    let case = Case {
                        sample,
                        writes: sample.statements(),
                        keys: sample.expected_keys(),
                        states,
                        measure_phases: false,
                    };
                    for direction in 0..2 {
                        run.step(&mut db, &actor, &case, index, direction);
                    }
                }
                drop(run);
                db.close().unwrap();
            });
        }
    }
}

#[test]
#[ignore = "release capture benchmark; set KO_IVM_SIZES, KO_IVM_CAPTURE_CASES, KO_IVM_CAPTURE_TABLES, KO_IVM_CAPTURE_COLD, KO_IVM_SAMPLE_PAIRS"]
fn release_sales_capture_benchmark() {
    if cfg!(debug_assertions) {
        panic!("run this benchmark with --release");
    }
    let sizes = std::env::var("KO_IVM_SIZES").unwrap_or_else(|_| "1000,10000,100000".to_owned());
    let tables = std::env::var("KO_IVM_CAPTURE_TABLES").unwrap_or_else(|_| "2".to_owned());
    let pairs = std::env::var("KO_IVM_SAMPLE_PAIRS")
        .map_or(Ok(10_usize), |value| value.parse())
        .unwrap();
    let cold_trials = std::env::var("KO_IVM_CAPTURE_COLD")
        .map_or(Ok(3_usize), |value| value.parse())
        .unwrap();
    let workloads = match std::env::var("KO_IVM_CAPTURE_WORKLOADS") {
        Ok(names) => names
            .split(',')
            .map(|name| {
                WORKLOADS
                    .iter()
                    .position(|workload| workload.name == name)
                    .unwrap()
            })
            .collect(),
        Err(_) => (0..WORKLOADS.len()).collect::<Vec<_>>(),
    };
    let selected = std::env::var("KO_IVM_CAPTURE_CASES").ok();
    let samples: Vec<_> = match selected {
        None => CASES.to_vec(),
        Some(selected) => selected
            .split(',')
            .map(|name| {
                CASES
                    .into_iter()
                    .find(|sample| format!("{sample:?}").eq_ignore_ascii_case(name))
                    .unwrap()
            })
            .collect(),
    };
    assert!(pairs >= 10);
    let mut modes = match std::env::var("KO_IVM_CAPTURE_MODES") {
        Ok(names) => names
            .split(',')
            .map(|name| {
                Mode::ALL
                    .into_iter()
                    .find(|mode| format!("{mode:?}").eq_ignore_ascii_case(name))
                    .unwrap()
            })
            .collect(),
        Err(_) => Mode::ALL.to_vec(),
    };
    let reverse = std::env::var_os("KO_IVM_REVERSE_MODES").is_some();
    if reverse {
        modes.reverse();
    }
    let schema_transition = std::env::var_os("KO_IVM_CAPTURE_NO_CHURN").is_none();
    let measure_phases = std::env::var("KO_IVM_CAPTURE_PHASES").as_deref() != Ok("0");
    let mut output = io::stdout().lock();
    for size in sizes.split(',').map(|size| size.parse().unwrap()) {
        let expected = replay(size, &samples);
        let cases: Vec<_> = samples
            .iter()
            .zip(&expected.cases)
            .map(|(&sample, states)| Case {
                sample,
                writes: sample.statements(),
                keys: sample.expected_keys(),
                states,
                measure_phases,
            })
            .collect();
        for tables in tables.split(',').map(|tables| tables.parse().unwrap()) {
            assert!([2, 16].contains(&tables));
            let config = Config {
                pairs,
                cold_trials,
                tables,
                schema_transition,
            };
            for &mode in &modes {
                for &index in &workloads {
                    let batches = match (mode, reverse) {
                        (Mode::Projected, false) => &[false, true][..],
                        (Mode::Projected, true) => &[true, false][..],
                        _ => &[false][..],
                    };
                    for &sorted in batches {
                        with_sorted_batches(sorted, || {
                            let batch = if sorted { "SortedMerge" } else { "Tree" };
                            benchmark(
                                &mut output,
                                size,
                                mode,
                                index,
                                &config,
                                batch,
                                &cases,
                                &expected,
                            );
                        });
                    }
                }
            }
        }
    }
}
