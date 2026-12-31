use crate::storage::tests::js;
use std::{
    collections::BTreeMap,
    fmt::Write as _,
    io::{self, Write as _},
    num::NonZeroU64,
    time::Duration,
};

use ko_wire::protocol::{json, tools::data::Outcome};

use super::super::super::watch::WatchStats;
use super::prepared::Follower;
use super::sales::{Rows, WORKLOADS};
use super::scale::{Sample, queries, seed};
use super::{
    Consumer, End, Peer, Project, Registry, Time, WatchPlan, authorized_rows, bind, checked, open,
    pull, timed, write_batch,
};
use crate::storage::sql;

#[derive(Debug, Clone, Copy)]
enum Mode {
    Unobserved,
    PreparedFollower,
    SharedSqlite,
    Registry,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum Execution {
    Unobserved,
    PreparedFollower,
    SharedSqlite,
    Incremental,
    Direct,
    Mixed,
    SqliteFallback,
    GuardedFallback,
    Recovery,
}

#[derive(Debug)]
pub(super) struct RefreshDelta {
    pub(super) refreshes: u64,
    pub(super) key_probes: u64,
    pub(super) direct_rows: u64,
    pub(super) sqlite_queries: u64,
    pub(super) reseeds: u64,
}

impl RefreshDelta {
    pub(super) fn execution(
        &self,
        before: Option<WatchPlan>,
        after: WatchPlan,
        sqlite_only: bool,
    ) -> Execution {
        if self.reseeds > 0 {
            Execution::Recovery
        } else if sqlite_only {
            Execution::SharedSqlite
        } else if before == Some(WatchPlan::Incremental)
            && (after != WatchPlan::Incremental || self.sqlite_queries > 0)
        {
            Execution::GuardedFallback
        } else if after != WatchPlan::Incremental || self.sqlite_queries > 0 {
            Execution::SqliteFallback
        } else if self.direct_rows == 0 {
            Execution::Incremental
        } else if self.key_probes == 0 {
            Execution::Direct
        } else {
            Execution::Mixed
        }
    }

    pub(super) fn between(staged: WatchStats, current: WatchStats) -> Self {
        Self {
            refreshes: current.refreshes.saturating_sub(staged.refreshes),
            key_probes: current.key_probes.saturating_sub(staged.key_probes),
            direct_rows: current.direct_rows.saturating_sub(staged.direct_rows),
            sqlite_queries: current.sqlite_queries.saturating_sub(staged.sqlite_queries),
            reseeds: current.reseeds.saturating_sub(staged.reseeds),
        }
    }
}

#[derive(Debug)]
pub(super) struct Expected {
    pub(super) initial: [Rows; 4],
    pub(super) cases: Vec<[[Rows; 4]; 2]>,
}

pub(super) fn replay(size: u32, samples: &[Sample]) -> Expected {
    let project = Project::new();
    let (mut db, _) = open(&project);
    seed(&mut db, size);
    let queries = queries();
    let snapshot = |db: &mut super::Database| {
        checked(db, |tx| {
            queries
                .iter()
                .zip(&WORKLOADS)
                .map(|(query, workload)| authorized_rows(tx, query, workload.columns))
                .collect::<rusqlite::Result<Vec<_>>>()
        })
        .unwrap()
        .try_into()
        .unwrap()
    };
    let initial = snapshot(&mut db);
    let cases = samples
        .iter()
        .map(|sample| {
            let writes = sample.statements();
            let states = [false, true].map(|_| {
                write_batch(&mut db, None, End::Commit, &writes);
                snapshot(&mut db)
            });
            assert_eq!(states[1], initial, "{sample:?} did not restore the seed");
            states
        })
        .collect();
    db.close().unwrap();
    Expected { initial, cases }
}

pub(super) fn percentile(values: impl Iterator<Item = Duration>, percent: usize) -> u128 {
    let mut values: Vec<_> = values.collect();
    values.sort_unstable();
    let rank = values.len().saturating_mul(percent).div_ceil(100);
    values[rank.saturating_sub(1)].as_nanos()
}

#[test]
#[ignore = "release benchmark; set KO_IVM_SIZES, KO_IVM_PEERS and KO_IVM_SAMPLE_PAIRS"]
fn release_sales_benchmark() {
    if cfg!(debug_assertions) {
        panic!("run this benchmark with --release");
    }
    let sizes = std::env::var("KO_IVM_SIZES").unwrap_or_else(|_| "1000".to_owned());
    let peers = std::env::var("KO_IVM_PEERS").unwrap_or_else(|_| "2".to_owned());
    let pairs: usize = std::env::var("KO_IVM_SAMPLE_PAIRS")
        .map_or(Ok(10), |value| value.parse())
        .unwrap();
    assert!(pairs > 0);
    let mut modes = [
        Mode::Unobserved,
        Mode::PreparedFollower,
        Mode::SharedSqlite,
        Mode::Registry,
    ];
    if std::env::var_os("KO_IVM_REVERSE_MODES").is_some() {
        modes.reverse();
    }
    let mut output = io::stdout().lock();
    for size in sizes.split(',').map(|size| size.parse().unwrap()) {
        let expected = replay(size, &Sample::ALL);
        for peers in peers.split(',').map(|peers| peers.parse().unwrap()) {
            assert!((1..=100).contains(&peers));
            for mode in modes {
                for index in 0..WORKLOADS.len() {
                    benchmark(&mut output, size, peers, pairs, mode, index, &expected);
                }
            }
        }
    }
}

fn benchmark(
    output: &mut io::StdoutLock<'_>,
    size: u32,
    peers: u64,
    pairs: usize,
    mode: Mode,
    index: usize,
    expected: &Expected,
) {
    let workload = &WORKLOADS[index];
    let workload_name = workload.name;
    let query = &queries()[index];
    let project = Project::new();
    let (mut db, service) = open(&project);
    seed(&mut db, size);
    let mut registry = match mode {
        Mode::Unobserved | Mode::PreparedFollower => None,
        Mode::SharedSqlite => Some(Registry::sqlite_only(db.id)),
        Mode::Registry => Some(Registry::new(db.id)),
    };
    let mut follower = matches!(mode, Mode::PreparedFollower).then(|| Follower::open(&project));
    let mut clients = Vec::new();
    let mut peak = 0;
    if let Some(registry) = &mut registry {
        let (resets, startup) = timed(|| {
            checked(&mut db, |tx| {
                Ok((1..=peers)
                    .map(|generation| {
                        let peer = Peer::new(NonZeroU64::new(generation).unwrap());
                        (
                            peer,
                            registry
                                .watch(tx, &sql::compiled(tx), peer, &service, bind(query))
                                .unwrap(),
                        )
                    })
                    .collect::<Vec<_>>())
            })
            .unwrap()
        });
        clients = resets
            .into_iter()
            .map(|(peer, reset)| (peer, Consumer::new(reset)))
            .collect();
        for (_, client) in &clients {
            client.verify(workload.columns, &expected.initial[index], workload_name);
        }
        let stats = registry.stats();
        assert_eq!(stats.seeds, 1);
        peak = stats.retained_bytes;
        let (peer, client) = &clients[0];
        let plan = registry.plan(*peer, client.watch).unwrap();
        writeln!(output, "startup size={size} peers={peers} mode={mode:?} workload={workload_name} plan={plan:?} wall_ns={} cpu_ns={} stats={stats:?}", startup.wall.as_nanos(), startup.cpu.as_nanos()).unwrap();
    }
    if let Some(follower) = &mut follower {
        let ((rows, reprepares), first) = timed(|| follower.read(query));
        assert_eq!(
            js::table(&rows),
            js::table(&expected.initial[index]),
            "{workload_name} prepared first read"
        );
        writeln!(output, "first_read size={size} peers={peers} mode={mode:?} workload={workload_name} wall_ns={} cpu_ns={} reprepares={reprepares}", first.wall.as_nanos(), first.cpu.as_nanos()).unwrap();
    }
    for (sample, states) in Sample::ALL.into_iter().zip(&expected.cases) {
        let writes = sample.statements();
        let mut timings = BTreeMap::<(Execution, &str), Vec<Time>>::new();
        let mut records = String::new();
        for pair in 0..pairs {
            for (direction, expected) in states.iter().enumerate() {
                let expected = &expected[index];
                let reverse = direction != 0;
                let before_plan = registry.as_ref().map(|registry| {
                    let (peer, client) = &clients[0];
                    registry.plan(*peer, client.watch).unwrap()
                });
                let write = write_batch(&mut db, registry.as_mut(), End::Commit, &writes);
                let mut phases = write.phases().to_vec();
                let mut details = String::new();
                let execution = if let Some(follower) = &mut follower {
                    let ((rows, reprepares), select) = timed(|| follower.read(query));
                    assert_eq!(
                        js::table(&rows),
                        js::table(expected),
                        "{workload_name} {sample:?} reverse={reverse}"
                    );
                    phases.extend([
                        ("prepared_select", select),
                        ("write_plus_prepared_select", write.total.add(select)),
                    ]);
                    write!(details, " reprepares={reprepares}").unwrap();
                    Execution::PreparedFollower
                } else if let Some(registry) = &mut registry {
                    let staged = registry.stats();
                    let ((deliveries, maintenance, fanout), pinned) = timed(|| {
                        checked(&mut db, |tx| {
                            let ((peer, client), rest) = clients.split_first().unwrap();
                            let (first, maintenance) = timed(|| pull(tx, registry, *peer, client));
                            let (deliveries, fanout) =
                                timed(|| {
                                    std::iter::once(first)
                                        .chain(rest.iter().map(|(peer, client)| {
                                            pull(tx, registry, *peer, client)
                                        }))
                                        .collect::<Vec<_>>()
                                });
                            Ok((deliveries, maintenance, fanout))
                        })
                        .unwrap()
                    });
                    let (encoded, encode) =
                        timed(|| deliveries.iter().map(json).collect::<Vec<_>>());
                    let bytes: usize = encoded.iter().map(String::len).sum();
                    let (mut resets, mut patches, mut reset_rows, mut removes, mut puts) =
                        (0_usize, 0_usize, 0_usize, 0_usize, 0_usize);
                    for outcome in &deliveries {
                        match outcome {
                            Outcome::Reset { items, .. } => {
                                resets = resets.saturating_add(1);
                                reset_rows = reset_rows.saturating_add(items.len());
                            }
                            Outcome::Patch { remove, put, .. } => {
                                patches = patches.saturating_add(1);
                                removes = removes.saturating_add(remove.len());
                                puts = puts.saturating_add(put.len());
                            }
                            _ => {}
                        }
                    }
                    let (_, apply) = timed(|| {
                        for ((_, client), outcome) in clients.iter_mut().zip(deliveries) {
                            client.deliver(outcome).unwrap();
                        }
                    });
                    for (_, client) in &clients {
                        client.verify(workload.columns, expected, workload_name);
                    }
                    phases.extend([
                        ("pinned", pinned),
                        ("write_plus_pinned", write.total.add(pinned)),
                        ("first_pull", maintenance),
                        ("fanout", fanout),
                        ("encode", encode),
                        ("apply", apply),
                    ]);
                    let current = registry.stats();
                    peak = peak.max(staged.retained_bytes).max(current.retained_bytes);
                    let (peer, client) = &clients[0];
                    let plan = registry.plan(*peer, client.watch).unwrap();
                    let delta = RefreshDelta::between(staged, current);
                    let RefreshDelta {
                        refreshes,
                        key_probes,
                        sqlite_queries,
                        reseeds,
                        ..
                    } = delta;
                    write!(details, " bytes={bytes} resets={resets} patches={patches} reset_rows={reset_rows} removes={removes} puts={puts} before_plan={before_plan:?} plan={plan:?} refreshes={refreshes} key_probes={key_probes} sqlite_queries={sqlite_queries} reseeds={reseeds} retained_bytes={} staged_bytes={}", current.retained_bytes, staged.retained_bytes).unwrap();
                    delta.execution(before_plan, plan, matches!(mode, Mode::SharedSqlite))
                } else {
                    Execution::Unobserved
                };
                write!(records, "sample size={size} peers={peers} mode={mode:?} workload={workload_name} case={sample:?} pair={pair} reverse={reverse} execution={execution:?} rows={}{details}", expected.len()).unwrap();
                for (phase, time) in phases {
                    timings.entry((execution, phase)).or_default().push(time);
                    write!(
                        records,
                        " {phase}_ns={} {phase}_cpu_ns={}",
                        time.wall.as_nanos(),
                        time.cpu.as_nanos()
                    )
                    .unwrap();
                }
                writeln!(records).unwrap();
            }
        }
        write!(output, "{records}").unwrap();
        for ((execution, phase), series) in timings {
            writeln!(output, "summary size={size} peers={peers} mode={mode:?} workload={workload_name} case={sample:?} execution={execution:?} phase={phase} samples={} wall_p50_ns={} wall_p95_ns={} cpu_p50_ns={} cpu_p95_ns={}",
                series.len(), percentile(series.iter().map(|time| time.wall), 50), percentile(series.iter().map(|time| time.wall), 95), percentile(series.iter().map(|time| time.cpu), 50), percentile(series.iter().map(|time| time.cpu), 95)).unwrap();
        }
        output.flush().unwrap();
    }
    if registry.is_some() {
        writeln!(output, "peak size={size} peers={peers} mode={mode:?} workload={workload_name} logical_retained_bytes={peak} retained_cap_mib=256 scratch_cap_mib=256").unwrap();
    }
    drop(follower);
    db.close().unwrap();
}
