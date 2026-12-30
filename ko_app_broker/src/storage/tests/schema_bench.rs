#![allow(clippy::arithmetic_side_effects, clippy::indexing_slicing)]

use std::{
    fs::File,
    io::{self, BufRead, BufReader, Write as _},
    os::unix::net::UnixStream,
    thread,
    time::{Duration, Instant},
};

use ko_sys::clock::thread_cpu_time;
use ko_wire::protocol::{
    self,
    tools::data::{Cell, Definition, Statement},
};

use super::*;
use crate::storage::{
    tests::Project,
    transactions::{Key, Pool, Slots},
    watch::WatchPlan,
};

const WARMUP: usize = 200;
const SAMPLES: usize = 2_000;
const NEW_CONNECTIONS: usize = 50;
const ROWS: usize = 1_000;
const SEQUENCE: NonZeroU64 = NonZeroU64::MIN;
const TABLE: &str = r#""sales.t0""#;

#[derive(Debug, Clone, Copy)]
struct Time {
    wall: Duration,
    cpu: Duration,
}

fn timed<T>(run: impl FnOnce() -> T) -> (T, Time) {
    let wall = Instant::now();
    let cpu = thread_cpu_time();
    let value = run();
    let time = Time {
        cpu: thread_cpu_time().saturating_sub(cpu),
        wall: wall.elapsed(),
    };
    (value, time)
}

/// The reader thread lets an output larger than the socket buffer drain.
fn decode(mut output: Output) -> Reply {
    let (sender, receiver) = UnixStream::pair().unwrap();
    let line = thread::scope(|scope| {
        let reader = scope.spawn(move || {
            receiver
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut line = String::new();
            BufReader::new(receiver).read_line(&mut line).unwrap();
            line
        });
        sender
            .set_write_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        while !output.write(&sender).unwrap() {}
        reader.join().unwrap()
    });
    protocol::decode(line.as_bytes()).unwrap()
}

fn outcome(output: Output) -> Outcome {
    match decode(output) {
        Reply::Result { outcome, .. } => outcome,
        reply => panic!("unexpected reply {reply:?}"),
    }
}

fn id(row: usize) -> String {
    format!("00000000-0000-4000-8000-{row:012}")
}

fn definition(table: usize) -> Definition {
    let text = format!(
        r#"{{"name":"T{table}","schema":{{"type":"object","additionalProperties":false,"properties":{{
        "id":{{"type":"string","format":"uuid"}},
        "name":{{"type":"string"}},
        "kind":{{"type":"string","enum":["a","b","c"]}},
        "qty":{{"type":"integer"}},
        "score":{{"type":"number"}},
        "dueAt":{{"anyOf":[{{"type":"string","format":"date-time"}},{{"type":"null"}}]}}
        }},"required":["id","name","kind","qty","score"]}}}}"#
    );
    protocol::decode(text.as_bytes()).unwrap()
}

fn point(row: usize) -> Statement {
    Statement {
        sql: format!("SELECT * FROM {TABLE} WHERE id = $1"),
        params: vec![Cell::Text { value: id(row) }],
    }
}

fn update(row: usize, qty: usize) -> Statement {
    Statement {
        sql: format!("UPDATE {TABLE} SET qty = $1 WHERE id = $2"),
        params: vec![
            Cell::Integer {
                value: qty.to_string().try_into().unwrap(),
            },
            Cell::Text { value: id(row) },
        ],
    }
}

struct Server {
    db: Database,
    registry: Registry,
    actor: Service,
    peer: Peer,
}

impl Server {
    fn open(project: &Project, tables: usize) -> Self {
        let mut db = project.open();
        let actor = db
            .enroll(
                &"sales".to_owned().try_into().unwrap(),
                &"1".repeat(64).try_into().unwrap(),
                None,
                None,
            )
            .unwrap()
            .unwrap()
            .service;
        let registry = Registry::new(db.id());
        let mut server = Self {
            db,
            registry,
            actor,
            peer: Peer::new(SEQUENCE),
        };
        for table in 0..tables {
            let output = server.run(Operation::Define {
                definition: definition(table),
            });
            assert!(matches!(outcome(output), Outcome::Defined {}));
        }
        let statements = (0..ROWS)
            .collect::<Vec<_>>()
            .chunks(100)
            .map(|rows| {
                let values = rows
                    .iter()
                    .map(|&row| {
                        format!(
                            "('{}','name {row}','a',{row},0.5,'2030-01-02T03:04:05Z')",
                            id(row)
                        )
                    })
                    .collect::<Vec<_>>()
                    .join(",");
                Statement {
                    sql: format!(
                        r#"INSERT INTO {TABLE} (id,name,kind,qty,score,"dueAt") VALUES {values}"#
                    ),
                    params: Vec::new(),
                }
            })
            .collect();
        let output = server.run(Operation::ExecuteBatch { statements });
        assert!(matches!(outcome(output), Outcome::Batch { .. }));
        server
    }

    fn run(&mut self, op: Operation) -> Output {
        execute(
            &mut self.db,
            &mut self.registry,
            SEQUENCE,
            self.peer,
            &self.actor,
            op,
            &crate::storage::cancel::Cancel::new(),
        )
        .unwrap()
    }

    /// The time of one `execute` job, and its checked result outside the time.
    fn job(&mut self, op: Operation) -> (Outcome, Time) {
        let (output, time) = timed(|| self.run(op));
        (outcome(output), time)
    }
}

fn samples<const CASES: usize>(
    mut sample: impl FnMut(usize) -> [Time; CASES],
) -> Vec<[Time; CASES]> {
    for n in 0..WARMUP {
        sample(n);
    }
    (WARMUP..WARMUP + SAMPLES).map(sample).collect()
}

fn percentile(values: impl Iterator<Item = Duration>, percent: usize) -> f64 {
    let mut values: Vec<_> = values.collect();
    values.sort_unstable();
    values[(values.len() * percent).div_ceil(100) - 1].as_nanos() as f64 / 1_000.0
}

fn report(case: &str, tables: usize, times: impl Iterator<Item = Time> + Clone) {
    writeln!(
        io::stdout().lock(),
        "{case:<24} {tables:>6} {:>12.1} {:>12.1} {:>12.1} {:>12.1}",
        percentile(times.clone().map(|time| time.wall), 50),
        percentile(times.clone().map(|time| time.wall), 99),
        percentile(times.clone().map(|time| time.cpu), 50),
        percentile(times.map(|time| time.cpu), 99),
    )
    .unwrap();
}

fn read(slots: &mut Slots<'_>, server: &mut Server, key: Key, statement: Statement) -> Time {
    let (result, time) = timed(|| {
        slots.execute(
            &mut server.db,
            &server.registry,
            key,
            &server.actor,
            statement,
        )
    });
    assert_eq!(result.unwrap().unwrap().rows.len(), 1);
    time
}

fn benchmark(tables: usize) {
    let project = Project::new();
    let mut server = Server::open(&project, tables);

    let times = samples(|n| {
        let (result, time) = server.job(Operation::Execute {
            statement: point(n % ROWS),
        });
        assert!(matches!(result, Outcome::Executed { result } if result.rows.len() == 1));
        [time]
    });
    report("point", tables, times.iter().map(|[time]| *time));

    let times = samples(|n| {
        let (result, time) = server.job(Operation::Execute {
            statement: update(n % ROWS, n),
        });
        assert!(matches!(result, Outcome::Executed { .. }));
        [time]
    });
    report("write", tables, times.iter().map(|[time]| *time));

    let output = server.run(Operation::Watch {
        statement: Statement {
            sql: format!("SELECT * FROM {TABLE} ORDER BY id"),
            params: Vec::new(),
        },
    });
    let Outcome::Reset {
        watch, mut version, ..
    } = outcome(output)
    else {
        panic!("expected a watch")
    };
    let times = samples(|n| {
        // A value that no earlier write used, so that each write changes the result.
        let (result, write) = server.job(Operation::Execute {
            statement: update(n % ROWS, 10_000 + n),
        });
        assert!(matches!(result, Outcome::Executed { .. }));
        let (result, pull) = timed(|| {
            next(
                &mut server.db,
                &mut server.registry,
                server.peer,
                &server.actor,
                SEQUENCE,
                (watch, Some(version)),
            )
            .unwrap()
        });
        let Next::Ready(output) = result else {
            panic!("expected a changed result")
        };
        version = match outcome(output) {
            Outcome::Patch { to, .. } => to,
            Outcome::Reset { version, .. } => version,
            other => panic!("unexpected outcome {other:?}"),
        };
        [write, pull]
    });
    report(
        "write, one watch",
        tables,
        times.iter().map(|[write, _]| *write),
    );
    report(
        "next after a write",
        tables,
        times.iter().map(|[_, pull]| *pull),
    );
    assert!(server.registry.unwatch(server.peer, watch));

    // The planner does not maintain this query, and the writes leave the triggers.
    let output = server.run(Operation::Watch {
        statement: Statement {
            sql: format!(
                "SELECT id FROM {TABLE} WHERE id IN (SELECT id FROM {TABLE} WHERE qty < 0)"
            ),
            params: Vec::new(),
        },
    });
    let Outcome::Reset {
        watch, mut version, ..
    } = outcome(output)
    else {
        panic!("expected a watch")
    };
    assert_eq!(
        server.registry.plan(server.peer, watch).unwrap(),
        WatchPlan::Sqlite
    );
    let times = samples(|n| {
        let (result, _) = server.job(Operation::Execute {
            statement: update(n % ROWS, n),
        });
        assert!(matches!(result, Outcome::Executed { .. }));
        let (result, pull) = timed(|| {
            next(
                &mut server.db,
                &mut server.registry,
                server.peer,
                &server.actor,
                SEQUENCE,
                (watch, Some(version)),
            )
            .unwrap()
        });
        if let Next::Ready(output) = result
            && let Outcome::Reset { version: next, .. } = outcome(output)
        {
            version = next;
        }
        [pull]
    });
    report(
        "next, SQLite query",
        tables,
        times.iter().map(|[time]| *time),
    );
    assert!(server.registry.unwatch(server.peer, watch));

    let mut pool = Pool::open(&mut server.db).unwrap();
    let mut slots = pool.slots();
    let key = Key::new(SEQUENCE);
    let mut open = false;
    let times = samples(|n| {
        // A new transaction now and then keeps each one below its lifetime.
        if n % 500 == 0 {
            if open {
                slots
                    .end(&mut server.db, &mut server.registry, key, false)
                    .unwrap()
                    .unwrap();
            }
            slots
                .begin(
                    &mut server.db,
                    key,
                    crate::ipc::until(Duration::from_secs(30)).unwrap(),
                )
                .unwrap()
                .unwrap();
            open = true;
            read(&mut slots, &mut server, key, point(0));
        }
        [read(&mut slots, &mut server, key, point(n % ROWS))]
    });
    report(
        "point in a transaction",
        tables,
        times.iter().map(|[time]| *time),
    );
    slots
        .end(&mut server.db, &mut server.registry, key, false)
        .unwrap()
        .unwrap();
    drop(slots);
    pool.close().unwrap();

    // Pool::open reads the database identity, so SQLite has loaded its schema before the time starts.
    let times = (0..NEW_CONNECTIONS)
        .map(|n| {
            let mut pool = Pool::open(&mut server.db).unwrap();
            let mut slots = pool.slots();
            slots
                .begin(
                    &mut server.db,
                    key,
                    crate::ipc::until(Duration::from_secs(30)).unwrap(),
                )
                .unwrap()
                .unwrap();
            let time = read(&mut slots, &mut server, key, point(n % ROWS));
            slots
                .end(&mut server.db, &mut server.registry, key, false)
                .unwrap()
                .unwrap();
            drop(slots);
            pool.close().unwrap();
            time
        })
        .collect::<Vec<_>>();
    report("point, new connection", tables, times.iter().copied());

    let times = (0..NEW_CONNECTIONS)
        .map(|_| {
            let entropy = File::open("/dev/urandom").unwrap();
            let (connection, time) = timed(|| {
                let connection = server.db.store.files.connect(entropy).unwrap();
                let objects: usize = connection
                    .query_one("SELECT count(*) FROM main.sqlite_schema", [], |row| {
                        row.get(0)
                    })
                    .unwrap();
                assert!(objects > tables);
                connection
            });
            drop(connection);
            time
        })
        .collect::<Vec<_>>();
    report("open and read schema", tables, times.iter().copied());

    let same = definition(0);
    let times = samples(|_| {
        let (result, time) = server.job(Operation::Define {
            definition: same.clone(),
        });
        assert!(matches!(result, Outcome::Defined {}));
        [time]
    });
    report(
        "define, identical",
        tables,
        times.iter().map(|[time]| *time),
    );
    server.db.close().unwrap();
}

#[test]
#[ignore = "release benchmark of the jobs that read the stored schema"]
fn release_schema_benchmark() {
    if cfg!(debug_assertions) {
        panic!("run this benchmark with --release");
    }
    writeln!(
        io::stdout().lock(),
        "{:<24} {:>6} {:>12} {:>12} {:>12} {:>12}",
        "case",
        "tables",
        "wall_p50_us",
        "wall_p99_us",
        "cpu_p50_us",
        "cpu_p99_us"
    )
    .unwrap();
    for tables in [2, 16, 200] {
        benchmark(tables);
    }
}
