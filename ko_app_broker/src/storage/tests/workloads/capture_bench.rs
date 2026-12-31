use crate::TableName;
use crate::storage::tests::js;
use std::{
    collections::{BTreeMap, BTreeSet},
    io::{self, Write},
    num::NonZeroU64,
};

use super::super::super::TxnFailure;
use super::bench::{Execution, Expected, RefreshDelta, percentile, replay};
use super::prepared::Follower;
use super::sales::{Rows, WORKLOADS};
use super::scale::{Sample, queries, seed};
use super::{
    Consumer, Database, End, Peer, Pool, Project, Registry, Service, Stamp, Time, WatchPlan,
    authorized_rows, bind, checked, decode, function_error, json, open, pull, sql, timed, transact,
    typed_rows,
};
use crate::ipc::GUARD;
use sql::{CapturePhase, CaptureStrategy};

use super::{Key, Outcome, data};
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
    /// The transaction pool: begin, one call for each statement, commit.
    Transact,
    /// The transaction pool without capture, then a rebuild of the watch.
    Rebuild,
    /// `Projected` with old values recorded.
    ProjectedOld,
    /// `Transact` with old values recorded.
    TransactOld,
}

impl Mode {
    const ALL: [Self; 10] = [
        Self::NoCapture,
        Self::PerWrite,
        Self::PerWriteShared,
        Self::PersistentHeap,
        Self::PersistentRust,
        Self::Projected,
        Self::Transact,
        Self::Rebuild,
        Self::ProjectedOld,
        Self::TransactOld,
    ];

    fn records_old(self) -> bool {
        matches!(self, Self::ProjectedOld | Self::TransactOld)
    }

    fn pooled(self) -> bool {
        matches!(self, Self::Transact | Self::Rebuild | Self::TransactOld)
    }

    fn projected(self) -> bool {
        matches!(
            self,
            Self::Projected | Self::Transact | Self::ProjectedOld | Self::TransactOld
        )
    }

    fn strategy(self) -> CaptureStrategy {
        match self {
            Self::NoCapture | Self::PerWrite => CaptureStrategy::PerWrite,
            Self::PerWriteShared => CaptureStrategy::PerWriteShared,
            Self::PersistentHeap => CaptureStrategy::PersistentHeap,
            Self::PersistentRust
            | Self::Projected
            | Self::Transact
            | Self::Rebuild
            | Self::ProjectedOld
            | Self::TransactOld => CaptureStrategy::PersistentRust,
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
    pool: Option<Pool>,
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
        registry.record_old(mode.records_old());
        let workload = &WORKLOADS[index];
        let query = &queries()[index];
        let reader = if mode == Mode::NoCapture {
            let writer_rows = checked(db, |tx| {
                sql::verify_owner(tx, actor)?;
                sql::execute(tx, &bind(query), sql::Mode::Watch)
            })
            .unwrap();
            assert_eq!(
                js::table(&writer_rows.rows),
                js::table(&typed_rows(initial))
            );
            let mut follower = Follower::open(project);
            assert_eq!(js::table(&follower.read(query).0), js::table(initial));
            Reader::Follower(follower)
        } else {
            let peer = Peer::new(NonZeroU64::MIN);
            let client = Consumer::new(
                checked(db, |tx| {
                    sql::verify_owner(tx, actor)?;
                    Ok(registry
                        .watch(tx, &sql::compiled(tx), peer, actor, bind(query))
                        .unwrap())
                })
                .unwrap(),
            );
            client.verify(workload.columns, initial, workload.name);
            assert_eq!(registry.stats().seeds, 1);
            Reader::Watch { peer, client }
        };
        let pool = mode.pooled().then(|| Pool::open(db).unwrap());
        Self {
            mode,
            reader,
            registry,
            pool,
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
        let mut slots = self.pool.as_mut().map(Pool::slots);
        let mut unwatched = Registry::new(db.id);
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
        let (row_counts, captured) = if let Some(slots) = &mut slots {
            let registry = if self.mode == Mode::Rebuild {
                &mut unwatched
            } else {
                &mut self.registry
            };
            let results = transact(db, slots, registry, actor, &case.writes, End::Commit);
            if self.mode == Mode::Rebuild {
                self.registry.invalidate();
            }
            let counts = results
                .iter()
                .map(|result| result.row_count.as_ref().parse().unwrap())
                .collect::<Vec<usize>>();
            (counts, None)
        } else {
            let (results, changes) = if self.mode.projected() {
                if case.measure_phases {
                    db.capture_write_projected_timed(
                        actor,
                        &mut self.registry,
                        &case.writes,
                        observer,
                    )
                } else {
                    db.capture_write_projected(actor, &mut self.registry, &case.writes)
                }
                .unwrap()
            } else {
                let strategy = self.mode.strategy();
                if case.measure_phases {
                    db.capture_write_timed(
                        strategy,
                        actor,
                        &mut self.registry,
                        &case.writes,
                        observer,
                    )
                } else {
                    db.capture_write(strategy, actor, &mut self.registry, &case.writes)
                }
                .unwrap()
            };
            let counts = results.iter().map(|result| result.row_count).collect();
            (counts, Some(changes))
        };
        let transaction = start.elapsed();
        drop(slots);
        let stage = match captured {
            Some(changes) if matches!(self.reader, Reader::Watch { .. }) => {
                assert_eq!(
                    changes.key_sets(),
                    case.keys,
                    "{:?} {:?}",
                    self.mode,
                    case.sample
                );
                timed(|| self.registry.commit(changes)).1
            }
            Some(changes) => {
                assert!(changes.key_sets().is_empty());
                Time::default()
            }
            None => Time::default(),
        };
        let write = transaction.add(stage);
        phases.extend([
            ("transaction", transaction),
            ("stage", stage),
            ("write", write),
        ]);
        assert_eq!(row_counts.len(), case.writes.len());
        assert_eq!(
            row_counts.iter().sum::<usize>(),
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
                assert_eq!(
                    js::table(&rows),
                    js::table(expected),
                    "{} {:?}",
                    workload.name,
                    case.sample
                );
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
                    self.mode.projected() && before_plan == Some(WatchPlan::Incremental);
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
    keys: BTreeMap<TableName, BTreeSet<String>>,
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
        .checked_capture_transaction(GUARD, |tx, capture| {
            if sql::check_transaction(tx)? != database {
                return Err(function_error("database identity changed"));
            }
            sql::verify_owner(tx, actor)?;
            capture.uninstall(tx)?;
            for id in ids {
                let definition = format!(
                    r#"{{"name":"Extra{id}","schema":{{"type":"object","additionalProperties":false,
                "properties":{{"id":{{"type":"string","pattern":"^extra{id}_[0-9a-hjkmnp-tv-z]{{20}}$"}}}},"required":["id"]}}}}"#
                );
                sql::define(tx, actor, &decode(definition.as_bytes()).unwrap())?;
            }
            Ok(())
        })
        .unwrap_or_else(|error| match error {
            TxnFailure::Rejected(error) => panic!("define: {error}"),
            TxnFailure::Commit(error) => panic!("define: {error}"),
            TxnFailure::Storage(error) => panic!("define storage: {error}"),
            TxnFailure::Cancelled => panic!("cancelled"),
            TxnFailure::Busy => panic!("define: database is locked"),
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
    (mode, batch): (Mode, &str),
    index: usize,
    config: &Config,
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
            if mode.projected() {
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
                                (mode, batch),
                                index,
                                &config,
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

/// Checks, outside the timers, that a run records what its mode says.
fn verify_recorded(
    db: &mut Database,
    run: &mut Run,
    actor: &Service,
    case: &Case<'_>,
    index: usize,
) {
    run.registry.observe_commits();
    let changes = if run.mode.pooled() {
        run.step(db, actor, case, index, 0);
        run.registry.take_committed().unwrap()
    } else {
        let (_, changes) = db
            .capture_write_projected(actor, &mut run.registry, &case.writes)
            .unwrap();
        changes
    };
    let sql::Changes::Tables(tables) = changes else {
        panic!("expected keys");
    };
    let sql::TableChanges::Keys { keys, .. } = &tables[&"sales.order".into()] else {
        panic!("expected keys of sales.order");
    };
    for change in keys.values() {
        let sql::RowChange::Changed { before, after } = change else {
            panic!("unexpected unchanged row");
        };
        assert!(matches!(after, sql::Image::Row(_)));
        assert_eq!(
            matches!(before, sql::Image::Row(_)),
            run.mode.records_old(),
            "{:?}",
            run.mode
        );
    }
}

#[test]
#[ignore = "release benchmark: the cost of old values; set KO_IVM_SIZES, KO_IVM_SAMPLE_PAIRS"]
fn release_old_values_benchmark() {
    if cfg!(debug_assertions) {
        panic!("run this benchmark with --release");
    }
    let sizes = std::env::var("KO_IVM_SIZES").unwrap_or_else(|_| "10000,100000".to_owned());
    // Each pair gives one sample of each direction for both modes.
    let pairs: usize = std::env::var("KO_IVM_SAMPLE_PAIRS")
        .map_or(Ok(100), |value| value.parse())
        .unwrap();
    let samples = [Sample::Sparse, Sample::Bulk];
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
                measure_phases: false,
            })
            .collect();
        for (index, definition) in WORKLOADS.iter().enumerate() {
            for (path, modes) in [
                ("execute", [Mode::Projected, Mode::ProjectedOld]),
                ("transact", [Mode::Transact, Mode::TransactOld]),
            ] {
                let workload = definition.name;
                let mut runs = modes.map(|mode| {
                    let project = Project::new();
                    let (mut db, actor) = open(&project);
                    seed(&mut db, size);
                    let run = Run::start(
                        &mut db,
                        &project,
                        &actor,
                        mode,
                        index,
                        &expected.initial[index],
                    );
                    (project, db, actor, run)
                });
                for case in &cases {
                    for (_, db, actor, run) in &mut runs {
                        run.step(db, actor, case, index, 0);
                        run.step(db, actor, case, index, 1);
                    }
                    let mut series = [Vec::new(), Vec::new()];
                    for pair in 0..pairs {
                        for direction in 0..2 {
                            let order = if pair % 2 == 0 { [0, 1] } else { [1, 0] };
                            for mode in order {
                                let (_, db, actor, run) = &mut runs[mode];
                                let measurement = run.step(db, actor, case, index, direction);
                                let (_, write) = measurement
                                    .phases
                                    .into_iter()
                                    .find(|(phase, _)| *phase == "write")
                                    .unwrap();
                                series[mode].push(write);
                            }
                        }
                    }
                    let label = format!(
                        "size={size} path={path} workload={workload} case={:?}",
                        case.sample
                    );
                    report_pairs(&mut output, &label, &series);
                }
                for (_, mut db, actor, mut run) in runs {
                    verify_recorded(&mut db, &mut run, &actor, &cases[0], index);
                    drop(run);
                    db.close().unwrap();
                }
            }
        }
    }
}

fn report_pairs(output: &mut io::StdoutLock<'_>, label: &str, series: &[Vec<Time>; 2]) {
    let [off, on] = series;
    for (sample, (off, on)) in off.iter().zip(on).enumerate() {
        writeln!(
            output,
            "old_sample {label} sample={sample} off_ns={} off_cpu_ns={} on_ns={} on_cpu_ns={}",
            off.wall.as_nanos(),
            off.cpu.as_nanos(),
            on.wall.as_nanos(),
            on.cpu.as_nanos()
        )
        .unwrap();
    }
    for (clock, time) in [
        (
            "wall",
            (|time: &Time| time.wall) as fn(&Time) -> std::time::Duration,
        ),
        ("cpu", |time: &Time| time.cpu),
    ] {
        let at = |series: &[Time], percent| percentile(series.iter().map(time), percent) as f64;
        let mut difference: Vec<i128> = off
            .iter()
            .zip(on)
            .map(|(off, on)| {
                let (on, off) = (time(on).as_nanos(), time(off).as_nanos());
                i128::try_from(on)
                    .unwrap()
                    .saturating_sub(i128::try_from(off).unwrap())
            })
            .collect();
        difference.sort_unstable();
        let quantile = |percent: usize| {
            let rank = difference.len().saturating_sub(1).saturating_mul(percent) / 100;
            difference.get(rank).copied().unwrap()
        };
        writeln!(
            output,
            "old_summary {label} clock={clock} samples={} off_p50_us={:.1} off_p95_us={:.1} on_p50_us={:.1} on_p95_us={:.1} p95_change_pct={:.1} diff_p25_us={:.1} diff_p50_us={:.1} diff_p75_us={:.1}",
            off.len(),
            at(off, 50) / 1e3,
            at(off, 95) / 1e3,
            at(on, 50) / 1e3,
            at(on, 95) / 1e3,
            (at(on, 95) / at(off, 95) - 1.0) * 100.0,
            quantile(25) as f64 / 1e3,
            quantile(50) as f64 / 1e3,
            quantile(75) as f64 / 1e3,
        )
        .unwrap();
    }
    output.flush().unwrap();
}

#[test]
#[ignore = "release benchmark: how long one commit of 100,000 rows holds the storage thread"]
fn release_bulk_commit_hold_benchmark() {
    if cfg!(debug_assertions) {
        panic!("run this benchmark with --release");
    }
    let pairs = std::env::var("KO_IVM_SAMPLE_PAIRS")
        .map_or(Ok(5_usize), |value| value.parse())
        .unwrap();
    assert!(pairs >= 1);
    // The budget of execute() in worker/data/job.rs.
    let execute_budget = std::time::Duration::from_secs(2);
    let index = 1;
    let workload = &WORKLOADS[index];
    let query = &queries()[index];
    let mut output = io::stdout().lock();
    // `None` is no watch, `Some(old)` is one watch.
    for (pooled, watch) in [false, true]
        .into_iter()
        .flat_map(|pooled| [None, Some(false), Some(true)].map(|watch| (pooled, watch)))
    {
        let watched = watch.is_some();
        let old = watch == Some(true);
        let project = Project::new();
        let (mut db, actor) = open(&project);
        seed(&mut db, 100_000);
        let orders: usize = checked(&mut db, |tx| {
            tx.query_row(r#"SELECT count(*) FROM "sales.order""#, [], |row| {
                row.get(0)
            })
        })
        .unwrap();
        let mut registry = Registry::new(db.id);
        registry.record_old(old);
        let allowance = registry.allowance().clone();
        let mut peak = 0;
        let peer = Peer::new(NonZeroU64::MIN);
        let mut client = watched.then(|| {
            let reset = checked(&mut db, |tx| {
                Ok(registry
                    .watch(tx, &sql::compiled(tx), peer, &actor, bind(query))
                    .unwrap())
            })
            .unwrap();
            assert_eq!(
                registry.plan(peer, peer_watch(&reset)).unwrap(),
                WatchPlan::Incremental
            );
            Consumer::new(reset)
        });
        let mut pool = pooled.then(|| Pool::open(&mut db).unwrap());
        let mut slots = pool.as_mut().map(Pool::slots);
        let mut writes = Vec::new();
        let mut reads = Vec::new();
        let mut exceeded = false;
        let mut recorded = "none";
        // The last iteration is not timed: it shows what the recording holds.
        'samples: for pair in 0..=pairs {
            for shift in ["+", "-"] {
                let inspect = pair == pairs;
                if inspect {
                    registry.observe_commits();
                }
                let statement = sql::Statement {
                    sql: format!(r#"UPDATE "sales.order" SET amountCents = amountCents {shift} 1"#),
                    params: Vec::new(),
                };
                let start = Stamp::now();
                let rows = if let Some(slots) = &mut slots {
                    let key = Key::new(NonZeroU64::MIN);
                    slots.begin(&mut db, key).unwrap().unwrap();
                    let statement = data::Statement {
                        sql: statement.sql.clone(),
                        params: Vec::new(),
                    };
                    let result = slots
                        .execute(&mut db, &registry, key, &actor, statement)
                        .unwrap()
                        .unwrap();
                    // One UPDATE touches each key once, so this is the peak.
                    peak = peak.max(allowance.recorded());
                    slots
                        .end(&mut db, &mut registry, key, true)
                        .unwrap()
                        .unwrap();
                    result.row_count.as_ref().parse::<usize>().unwrap()
                } else {
                    let result = db.sealed_write(
                        execute_budget,
                        &actor,
                        &mut registry,
                        (
                            sql::CapturePlan::default(),
                            Some(sql::Write::One(&statement)),
                        ),
                        sql::Observer::OFF,
                        Ok::<_, ()>,
                    );
                    let Ok(write) = result else {
                        exceeded = true;
                        writeln!(
                            output,
                            "hold_failed pooled={pooled} watched={watched} old={old} after_ms={}",
                            start.elapsed().wall.as_millis()
                        )
                        .unwrap();
                        break 'samples;
                    };
                    if let Some((changes, _charge)) = write.capture {
                        peak = peak.max(allowance.recorded());
                        registry.commit(changes);
                    }
                    write.value[0].row_count
                };
                let held = start.elapsed().wall;
                assert_eq!(rows, orders);
                if !inspect {
                    writes.push(held);
                } else if let Some(changes) = registry.take_committed()
                    && watched
                {
                    recorded = images(&changes, orders, old);
                }
                let Some(client) = &mut client else {
                    continue;
                };
                let before = registry.stats();
                let (outcome, read) = timed(|| {
                    checked(&mut db, |tx| Ok(pull(tx, &mut registry, peer, client))).unwrap()
                });
                if !inspect {
                    reads.push(read.wall);
                }
                // More than 10,000 dirty keys: the view is rebuilt.
                assert_eq!(registry.stats().reseeds, before.reseeds.saturating_add(1));
                client.deliver(outcome).unwrap();
                let expected =
                    checked(&mut db, |tx| authorized_rows(tx, query, workload.columns)).unwrap();
                client.verify(workload.columns, &expected, workload.name);
            }
        }
        for (phase, series) in [("begin_to_staged", writes), ("next_read", reads)] {
            if series.is_empty() {
                continue;
            }
            writeln!(
                output,
                "hold_summary pooled={pooled} watched={watched} old={old} rows={orders} rebuild={watched} exceeded={exceeded} peak_charge_bytes={peak} recording={recorded} phase={phase} samples={} p50_ms={:.1} max_ms={:.1}",
                series.len(),
                percentile(series.iter().copied(), 50) as f64 / 1e6,
                percentile(series.iter().copied(), 100) as f64 / 1e6,
            )
            .unwrap();
        }
        output.flush().unwrap();
        drop(slots);
        drop(pool);
        db.close().unwrap();
    }
}

/// Whether the budget cost the recording its images or its keys.
fn images(changes: &sql::Changes, orders: usize, old: bool) -> &'static str {
    let sql::Changes::Tables(tables) = changes else {
        return "reset";
    };
    let sql::TableChanges::Keys { keys, .. } = &tables[&"sales.order".into()] else {
        return "table_all";
    };
    assert_eq!(keys.len(), orders);
    let complete = keys.values().all(|change| {
        matches!(change, sql::RowChange::Changed { before, after }
            if matches!(after, sql::Image::Row(_)) && matches!(before, sql::Image::Row(_)) == old)
    });
    if complete {
        "complete_images"
    } else {
        "images_dropped"
    }
}

fn peer_watch(outcome: &Outcome) -> ko_wire::protocol::tools::data::Watch {
    let Outcome::Reset { watch, .. } = outcome else {
        panic!("expected a reset");
    };
    *watch
}
