use std::{
    io::{self, Write},
    num::NonZeroU64,
    time::{Duration, Instant},
};

use ko_sys::clock::thread_cpu_time;
use ko_wire::protocol::{json, tools::data::Outcome};

use super::prepared::Follower;
use super::sales::{WORKLOADS, read};
use super::scale::{Sample, queries, seed};
use super::{Consumer, End, Peer, Project, Registry, bind, checked, open, pull, write_batch};

#[derive(Debug, Clone, Copy)]
enum Mode {
    Unobserved,
    PreparedFollower,
    SharedSqlite,
    Registry,
}

#[derive(Debug, Default, Clone, Copy)]
struct Time {
    wall: Duration,
    cpu: Duration,
}

fn timed<T>(run: impl FnOnce() -> T) -> (T, Time) {
    let wall = Instant::now();
    let cpu = thread_cpu_time();
    let result = run();
    (
        result,
        Time {
            wall: wall.elapsed(),
            cpu: thread_cpu_time().saturating_sub(cpu),
        },
    )
}

fn percentile(values: impl Iterator<Item = Duration>, percent: usize) -> u128 {
    let mut values: Vec<_> = values.collect();
    values.sort_unstable();
    let rank = values.len().saturating_mul(percent).div_ceil(100);
    values[rank.saturating_sub(1)].as_nanos()
}

#[test]
#[ignore = "release benchmark; set KO_IVM_SIZES, KO_IVM_PEERS and KO_IVM_SAMPLE_PAIRS"]
fn release_sales_benchmark() {
    let sizes = std::env::var("KO_IVM_SIZES").unwrap_or_else(|_| "1000".to_owned());
    let peers = std::env::var("KO_IVM_PEERS").unwrap_or_else(|_| "2".to_owned());
    let pairs: usize = std::env::var("KO_IVM_SAMPLE_PAIRS")
        .map_or(Ok(1), |value| value.parse())
        .unwrap();
    assert!(pairs > 0);
    let mut output = io::stdout().lock();
    for size in sizes.split(',').map(|size| size.parse().unwrap()) {
        for peers in peers.split(',').map(|peers| peers.parse().unwrap()) {
            assert!((1..=100).contains(&peers));
            for mode in [
                Mode::Unobserved,
                Mode::PreparedFollower,
                Mode::SharedSqlite,
                Mode::Registry,
            ] {
                for index in 0..WORKLOADS.len() {
                    if !matches!(mode, Mode::Unobserved) {
                        benchmark(&mut output, size, peers, 1, mode, index, true);
                    }
                    benchmark(&mut output, size, peers, pairs, mode, index, false);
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
    verify: bool,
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
                let resets: Vec<_> = (1..=peers)
                    .map(|generation| {
                        let peer = Peer::new(NonZeroU64::new(generation).unwrap());
                        (
                            peer,
                            registry.watch(tx, peer, &service, bind(query)).unwrap(),
                        )
                    })
                    .collect();
                if verify {
                    let expected = read(tx, query)?;
                    for (_, reset) in &resets {
                        Consumer::new(reset.clone()).verify(
                            workload.columns,
                            &expected,
                            workload_name,
                        );
                    }
                }
                Ok(resets)
            })
            .unwrap()
        });
        clients = resets
            .into_iter()
            .map(|(peer, reset)| (peer, Consumer::new(reset)))
            .collect();
        assert_eq!(registry.stats().seeds, 1);
        peak = registry.stats().retained_bytes;
        if !verify {
            let (peer, client) = &clients[0];
            let plan = registry.plan(*peer, client.watch).unwrap();
            writeln!(output, "startup size={size} peers={peers} mode={mode:?} workload={workload_name} plan={plan:?} wall_ns={} cpu_ns={} stats={:?}", startup.wall.as_nanos(), startup.cpu.as_nanos(), registry.stats()).unwrap();
        }
    }
    if let Some(follower) = &mut follower {
        let ((rows, reprepares), startup) = timed(|| follower.read(query));
        if verify {
            super::prepared::verify(&mut db, query, workload.columns, &rows);
        } else {
            writeln!(output, "startup size={size} peers={peers} mode={mode:?} workload={workload_name} wall_ns={} cpu_ns={} reprepares={reprepares}", startup.wall.as_nanos(), startup.cpu.as_nanos()).unwrap();
        }
    }
    for sample in Sample::ALL {
        let writes = sample.statements();
        let mut timings: [_; 5] = std::array::from_fn(|_| Vec::new());
        for pair in 0..pairs {
            for reverse in [false, true] {
                let (_, write) =
                    timed(|| write_batch(&mut db, registry.as_mut(), End::Commit, &writes));
                if !verify {
                    timings[0].push(write);
                    write!(output, "sample size={size} peers={peers} mode={mode:?} workload={workload_name} case={sample:?} pair={pair} reverse={reverse} write_ns={} write_cpu_ns={}", write.wall.as_nanos(), write.cpu.as_nanos()).unwrap();
                }
                if let Some(follower) = &mut follower {
                    let ((rows, reprepares), select) = timed(|| follower.read(query));
                    if verify {
                        super::prepared::verify(&mut db, query, workload.columns, &rows);
                    } else {
                        timings[1].push(select);
                        write!(
                            output,
                            " rows={} reprepares={reprepares} select_ns={} select_cpu_ns={}",
                            rows.len(),
                            select.wall.as_nanos(),
                            select.cpu.as_nanos()
                        )
                        .unwrap();
                    }
                }
                if let Some(registry) = &mut registry {
                    let staged = registry.stats();
                    let ((deliveries, maintenance, fanout), pinned) = timed(|| {
                        checked(&mut db, |tx| {
                            let ((peer, client), rest) = clients.split_first_mut().unwrap();
                            let (first, maintenance) = timed(|| pull(tx, registry, *peer, client));
                            let (deliveries, fanout) =
                                timed(|| {
                                    std::iter::once(first)
                                        .chain(rest.iter().map(|(peer, client)| {
                                            pull(tx, registry, *peer, client)
                                        }))
                                        .collect::<Vec<_>>()
                                });
                            if verify {
                                let rows = read(tx, query)?;
                                for ((_, client), outcome) in clients.iter_mut().zip(&deliveries) {
                                    client.deliver(outcome.clone()).unwrap();
                                    client.verify(workload.columns, &rows, workload_name);
                                }
                            }
                            Ok((deliveries, maintenance, fanout))
                        })
                        .unwrap()
                    });
                    if !verify {
                        let (encoded, encode) =
                            timed(|| deliveries.iter().map(json).collect::<Vec<_>>());
                        let bytes: usize = encoded.iter().map(String::len).sum();
                        let resets = deliveries
                            .iter()
                            .filter(|outcome| matches!(outcome, Outcome::Reset { .. }))
                            .count();
                        let patches = deliveries
                            .iter()
                            .filter(|outcome| matches!(outcome, Outcome::Patch { .. }))
                            .count();
                        let (_, apply) = timed(|| {
                            for ((_, client), outcome) in clients.iter_mut().zip(deliveries) {
                                client.deliver(outcome).unwrap();
                            }
                        });
                        for (series, value) in
                            timings[1..]
                                .iter_mut()
                                .zip([maintenance, fanout, encode, apply])
                        {
                            series.push(value);
                        }
                        let current = registry.stats();
                        peak = peak.max(staged.retained_bytes).max(current.retained_bytes);
                        let (peer, client) = &clients[0];
                        let plan = registry.plan(*peer, client.watch).unwrap();
                        write!(output, " pinned_ns={} pinned_cpu_ns={} pull_ns={} pull_cpu_ns={} fanout_ns={} fanout_cpu_ns={} encode_ns={} encode_cpu_ns={} apply_ns={} apply_cpu_ns={} bytes={bytes} resets={resets} patches={patches} plan={plan:?} key_probes={} sqlite_queries={} reseeds={} retained_bytes={} staged_bytes={}",
                            pinned.wall.as_nanos(), pinned.cpu.as_nanos(),
                            maintenance.wall.as_nanos(), maintenance.cpu.as_nanos(),
                            fanout.wall.as_nanos(), fanout.cpu.as_nanos(),
                            encode.wall.as_nanos(), encode.cpu.as_nanos(), apply.wall.as_nanos(), apply.cpu.as_nanos(),
                            current.key_probes.saturating_sub(staged.key_probes),
                            current.sqlite_queries.saturating_sub(staged.sqlite_queries),
                            current.reseeds.saturating_sub(staged.reseeds), current.retained_bytes, staged.retained_bytes).unwrap();
                    }
                }
                if !verify {
                    writeln!(output).unwrap();
                    output.flush().unwrap();
                }
            }
        }
        if !verify {
            let read_stage = if matches!(mode, Mode::PreparedFollower) {
                "prepared_select"
            } else {
                "first_pull"
            };
            for (phase, series) in ["write", read_stage, "fanout", "encode", "apply"]
                .into_iter()
                .zip(&timings)
            {
                if !series.is_empty() {
                    writeln!(output, "summary size={size} peers={peers} mode={mode:?} workload={workload_name} case={sample:?} phase={phase} samples={} wall_p50_ns={} wall_p95_ns={} cpu_p50_ns={} cpu_p95_ns={}",
                        series.len(), percentile(series.iter().map(|time| time.wall), 50), percentile(series.iter().map(|time| time.wall), 95), percentile(series.iter().map(|time| time.cpu), 50), percentile(series.iter().map(|time| time.cpu), 95)).unwrap();
                }
            }
        }
    }
    if !verify && registry.is_some() {
        writeln!(output, "peak size={size} peers={peers} mode={mode:?} workload={workload_name} logical_retained_bytes={peak} retained_cap_mib=256 scratch_cap_mib=256").unwrap();
    }
    drop(follower);
    db.close().unwrap();
}
