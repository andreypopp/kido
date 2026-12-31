use std::{
    collections::{BTreeMap, btree_map::Entry},
    io::{self, Write},
    num::NonZeroU64,
    time::Instant,
};

use ko_sys::clock::thread_cpu_time;

use crate::storage::hooks::Transaction;
use ko_wire::protocol::{
    decode, json,
    tools::{
        EnrollmentSecret, Service, ServiceName,
        data::{self, Outcome, Version},
    },
};
use rusqlite::types::Value;

use super::super::transactions::{Key, Pool, Slots};
use super::sales;
use super::{
    Database, Duration, Project, function_error, sql,
    watch::{Next, Peer, Registry, WatchPlan},
};
use crate::ipc::GUARD;
use crate::storage::tests::js;
use consumer::Consumer;
use sales::{End, Rows, Statement, WORKLOADS, int, read, trace};

mod bench;
mod capture_bench;
pub(in crate::storage) mod consumer;
mod prepared;
mod refresh_bench;
mod scale;

const CUSTOMER: &str = r#"{"name":"Customer","schema":{"type":"object","additionalProperties":false,
    "properties":{"id":{"type":"string","pattern":"^customer_[0-9a-hjkmnp-tv-z]{20}$"},"region":{"type":"string"},"name":{"type":"string"}},
    "required":["id","region","name"]}}"#;
const ORDER: &str = r#"{"name":"Order","schema":{"type":"object","additionalProperties":false,
    "properties":{"id":{"type":"string","pattern":"^order_[0-9a-hjkmnp-tv-z]{20}$"},"customerId":{"type":"string","pattern":"^customer_[0-9a-hjkmnp-tv-z]{20}$"},
    "amountCents":{"type":"integer"},"status":{"type":"string"},
    "dueAt":{"type":"string","format":"date-time"}},
    "required":["id","customerId","amountCents","status"]}}"#;

fn open(project: &Project) -> (Database, Service) {
    let mut db = project.open();
    let service = db
        .enroll(
            &ServiceName::try_from("sales".to_owned()).unwrap(),
            &EnrollmentSecret::try_from("1".repeat(64)).unwrap(),
            None,
            None,
        )
        .unwrap()
        .unwrap()
        .service;
    checked(&mut db, |tx| {
        for definition in [CUSTOMER, ORDER] {
            sql::define(tx, &service, &decode(definition.as_bytes()).unwrap())?;
        }
        Ok(())
    })
    .unwrap();
    (db, service)
}

fn checked<T>(
    db: &mut Database,
    work: impl FnOnce(&Transaction<'_>) -> rusqlite::Result<T>,
) -> io::Result<T> {
    let id = db.id;
    db.store.transaction(GUARD, |tx| {
        if sql::check_transaction(tx)? != id {
            return Err(function_error("database identity changed"));
        }
        work(tx)
    })
}

fn scalar(value: &Value) -> sql::Scalar {
    match value {
        Value::Null => sql::Scalar::Null,
        Value::Integer(value) => sql::Scalar::Integer(*value),
        Value::Real(value) => sql::Scalar::Real(*value),
        Value::Text(value) => sql::Scalar::Text(value.clone()),
        Value::Blob(_) => panic!("sales workload does not use blobs"),
    }
}

fn bind(statement: &Statement) -> sql::Statement {
    sql::Statement {
        sql: statement.sql.to_owned(),
        params: statement.args.iter().map(scalar).collect(),
    }
}

#[derive(Debug, Default, Clone, Copy)]
struct Time {
    wall: Duration,
    cpu: Duration,
}

impl Time {
    fn add(self, other: Self) -> Self {
        Self {
            wall: self.wall.saturating_add(other.wall),
            cpu: self.cpu.saturating_add(other.cpu),
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct Stamp {
    wall: Instant,
    cpu: Duration,
}

impl Stamp {
    fn now() -> Self {
        Self {
            wall: Instant::now(),
            cpu: thread_cpu_time(),
        }
    }

    fn elapsed(self) -> Time {
        Time {
            wall: self.wall.elapsed(),
            cpu: thread_cpu_time().saturating_sub(self.cpu),
        }
    }
}

fn timed<T>(run: impl FnOnce() -> T) -> (T, Time) {
    let start = Stamp::now();
    (run(), start.elapsed())
}

#[derive(Debug, Default)]
struct WriteTiming {
    total: Time,
    checked_entry: Time,
    checked_tail: Time,
    sample: Time,
    begin_capture: Time,
    dml: Time,
    finish_capture: Time,
    stage: Time,
}

impl WriteTiming {
    fn phases(&self) -> [(&'static str, Time); 9] {
        let inside = self
            .sample
            .add(self.begin_capture)
            .add(self.dml)
            .add(self.finish_capture)
            .add(self.checked_entry)
            .add(self.checked_tail)
            .add(self.stage);
        let residual = Time {
            wall: self.total.wall.saturating_sub(inside.wall),
            cpu: self.total.cpu.saturating_sub(inside.cpu),
        };
        [
            ("write", self.total),
            ("checked_entry", self.checked_entry),
            ("checked_tail", self.checked_tail),
            ("sample", self.sample),
            ("begin_capture", self.begin_capture),
            ("dml", self.dml),
            ("finish_capture", self.finish_capture),
            ("stage", self.stage),
            ("write_residual", residual),
        ]
    }
}

fn write_batch(
    db: &mut Database,
    mut registry: Option<&mut Registry>,
    end: End,
    statements: &[sql::Statement],
) -> WriteTiming {
    let mut times = WriteTiming::default();
    (_, times.total) = timed(|| {
        let mut tail_start = None;
        let entry_start = Stamp::now();
        let result = checked(db, |tx| {
            times.checked_entry = entry_start.elapsed();
            if let Some(registry) = &mut registry {
                let (sample, time) = timed(|| registry.sample(tx, &sql::compiled(tx)));
                times.sample = time;
                sample?;
                let (capture, time) = timed(|| sql::begin_capture(tx));
                times.begin_capture = time;
                capture?;
            }
            let (dml, time) = timed(|| {
                for chunk in statements.chunks(32) {
                    sql::execute_batch(tx, chunk)?;
                }
                Ok::<_, rusqlite::Error>(())
            });
            times.dml = time;
            dml?;
            let captured = if registry.is_some() {
                let (capture, time) = timed(|| sql::finish_capture(tx));
                times.finish_capture = time;
                Some(capture?)
            } else {
                None
            };
            tail_start = Some(Stamp::now());
            match end {
                End::Commit => Ok(captured),
                End::Rollback => Err(function_error("sales trace rollback")),
            }
        });
        if let Some(start) = tail_start {
            times.checked_tail = start.elapsed();
        }
        match end {
            End::Commit => {
                if let Some(changes) = result.unwrap() {
                    (_, times.stage) = timed(|| registry.unwrap().commit(changes));
                }
            }
            End::Rollback => {
                assert_eq!(result.unwrap_err().kind(), io::ErrorKind::InvalidData);
                assert!(
                    tail_start.is_some(),
                    "the sales trace failed before the requested rollback"
                );
            }
        }
    });
    times
}

/// One transaction across tool calls, with one call for each statement.
fn transact(
    db: &mut Database,
    slots: &mut Slots<'_>,
    registry: &mut Registry,
    actor: &Service,
    statements: &[sql::Statement],
    end: End,
) -> Vec<data::Query> {
    let key = Key::new(NonZeroU64::MIN);
    slots.begin(db, key).unwrap().unwrap();
    let results = statements
        .iter()
        .map(|statement| {
            let params = statement
                .params
                .iter()
                .map(|value| match value {
                    sql::Scalar::Null => data::Cell::Null {},
                    sql::Scalar::Boolean(value) => data::Cell::Bool { value: *value },
                    sql::Scalar::Integer(value) => data::Cell::Integer {
                        value: value.to_string().try_into().unwrap(),
                    },
                    sql::Scalar::Text(value) => data::Cell::Text {
                        value: value.clone(),
                    },
                    sql::Scalar::Real(_) => panic!("sales workload does not use reals"),
                })
                .collect();
            let statement = data::Statement {
                sql: statement.sql.clone(),
                params,
            };
            slots
                .execute(db, registry, key, actor, statement)
                .unwrap()
                .unwrap()
        })
        .collect();
    let commit = end == End::Commit;
    let wrote = slots.end(db, registry, key, commit).unwrap().unwrap();
    assert_eq!(wrote, commit);
    results
}

fn pull(tx: &Transaction<'_>, registry: &mut Registry, peer: Peer, consumer: &Consumer) -> Outcome {
    match registry
        .next(
            tx,
            &sql::compiled(tx),
            peer,
            consumer.watch,
            Some(consumer.version),
        )
        .unwrap()
    {
        Next::Ready(outcome) => outcome,
        Next::Current(version) => Outcome::Idle {
            watch: consumer.watch,
            version,
        },
    }
}

fn typed_rows(rows: &Rows) -> Vec<Vec<sql::Scalar>> {
    rows.iter()
        .map(|row| row.iter().map(scalar).collect())
        .collect()
}

fn authorized_rows(
    tx: &Transaction<'_>,
    query: &Statement,
    columns: &[&str],
) -> rusqlite::Result<Rows> {
    let authorized = sql::execute(tx, &bind(query), sql::Mode::Watch)?;
    let raw = read(tx, query)?;
    assert_eq!(authorized.columns, columns, "{}", query.sql);
    assert_eq!(
        js::table(&authorized.rows),
        js::table(&typed_rows(&raw)),
        "{}",
        query.sql
    );
    assert_eq!(authorized.row_count, raw.len());
    Ok(raw)
}

fn verify_query(
    tx: &Transaction<'_>,
    query: &Statement,
    columns: &[&str],
    expected: &Rows,
    label: &str,
    consumer: &Consumer,
) -> rusqlite::Result<()> {
    let raw = authorized_rows(tx, query, columns)?;
    assert_eq!(
        js::table(&raw),
        js::table(expected),
        "{label}: {}",
        query.sql
    );
    consumer.verify(columns, &raw, label);
    Ok(())
}

fn emit_delivery(
    output: &mut Option<&mut io::StdoutLock<'_>>,
    source: (&str, &str, u64),
    query: &Statement,
    columns: &[&str],
    rows: &Rows,
    previous: Option<Version>,
    outcome: &Outcome,
) {
    if let Some(output) = output {
        let (label, workload, subscriber) = source;
        writeln!(
            output,
            "{}",
            json(&(
                "delivery",
                label,
                workload,
                subscriber,
                previous,
                bind(query),
                columns,
                typed_rows(rows),
                outcome
            ))
        )
        .unwrap();
    }
}

#[test]
fn sales_trace_matches_hand_snapshots_and_pinned_sql() {
    sales_trace(None, false);
}

#[test]
fn sales_trace_through_the_transaction_pool_matches_hand_snapshots() {
    sales_trace(None, true);
}

#[test]
#[ignore = "print deterministic production watch outcomes and hand snapshots as JSONL"]
fn sales_watch_vectors() {
    sales_trace(Some(&mut io::stdout().lock()), false);
}

fn sales_trace(mut output: Option<&mut io::StdoutLock<'_>>, pooled: bool) {
    let project = Project::new();
    let (mut db, service) = open(&project);
    let mut pool = pooled.then(|| Pool::open(&mut db).unwrap());
    let mut slots = pool.as_mut().map(Pool::slots);
    let mut registry = Registry::new(db.id);
    let mut consumers = BTreeMap::new();
    let mut lagging = None;
    let mut fallback = None;
    let fallback_query = Statement::new(
        r#"SELECT DISTINCT lower(status) AS status FROM "sales.order" WHERE EXISTS (SELECT 1) ORDER BY status"#,
        vec![],
    );
    let fallback_peer = Peer::new(NonZeroU64::MAX);
    let mut fallback_queries = 0;
    let mut patches = 0_usize;
    let trace::Trace { seed, changes } = trace::small();
    for (
        step,
        trace::Step {
            batch,
            expected,
            bound,
        },
    ) in std::iter::once(seed).chain(changes).enumerate()
    {
        let statements: Vec<_> = batch.statements.iter().map(bind).collect();
        if let Some(output) = &mut output {
            writeln!(
                output,
                "{}",
                json(&("write", batch.label, batch.end == End::Commit, &statements))
            )
            .unwrap();
        }
        if let Some(slots) = &mut slots {
            transact(
                &mut db,
                slots,
                &mut registry,
                &service,
                &statements,
                batch.end,
            );
        } else {
            let write = db.sealed_write(
                GUARD,
                &service,
                &mut registry,
                (
                    sql::CapturePlan::default(),
                    Some(sql::Write::Batch(&statements)),
                ),
                sql::Observer::OFF,
                |_| match batch.end {
                    End::Commit => Ok(()),
                    End::Rollback => Err(()),
                },
            );
            match (batch.end, write) {
                (End::Commit, Ok(write)) => {
                    if let Some((changes, _charge)) = write.capture {
                        registry.commit(changes);
                    }
                }
                (
                    End::Rollback,
                    Err(super::super::TxnFailure::Rejected(sql::WriteError::Preflight(()))),
                ) => (),
                (end, _) => panic!("unexpected outcome for {end:?}: {}", batch.label),
            }
        }
        checked(&mut db, |tx| {
            let before = registry.stats().sqlite_queries;
            if let Some(consumer) = &mut fallback {
                let outcome = pull(tx, &mut registry, fallback_peer, consumer);
                consumer.deliver(outcome).unwrap();
            } else {
                let reset = registry
                    .watch(
                        tx,
                        &sql::compiled(tx),
                        fallback_peer,
                        &service,
                        bind(&fallback_query),
                    )
                    .unwrap();
                fallback = Some(Consumer::new(reset));
            }
            let consumer = fallback.as_ref().unwrap();
            assert_eq!(
                registry.plan(fallback_peer, consumer.watch).unwrap(),
                WatchPlan::Sqlite
            );
            let raw = authorized_rows(tx, &fallback_query, &["status"])?;
            consumer.verify(&["status"], &raw, batch.label);
            fallback_queries = registry
                .stats()
                .sqlite_queries
                .saturating_sub(before)
                .saturating_add(fallback_queries);
            for (index, workload) in WORKLOADS.iter().enumerate() {
                let subscriber = (index as u64).saturating_add(1);
                let peer = Peer::new(NonZeroU64::new(subscriber).unwrap());
                let mut verify = |query: Statement, minimum, columns: &[&str], rows: &Rows| {
                    let (consumer, previous, outcome) = match consumers.entry((query.sql, minimum))
                    {
                        Entry::Vacant(entry) => {
                            let reset = registry
                                .watch(tx, &sql::compiled(tx), peer, &service, bind(&query))
                                .unwrap();
                            (entry.insert(Consumer::new(reset.clone())), None, reset)
                        }
                        Entry::Occupied(entry) => {
                            let consumer = entry.into_mut();
                            let outcome = pull(tx, &mut registry, peer, consumer);
                            if batch.end == End::Rollback {
                                assert!(matches!(outcome, Outcome::Idle { .. }), "{}", query.sql);
                            }
                            patches = patches.saturating_add(usize::from(matches!(
                                outcome,
                                Outcome::Patch { .. }
                            )));
                            let previous = consumer.version;
                            consumer.deliver(outcome.clone()).unwrap();
                            (consumer, Some(previous), outcome)
                        }
                    };
                    emit_delivery(
                        &mut output,
                        (batch.label, workload.name, subscriber),
                        &query,
                        columns,
                        rows,
                        previous,
                        &outcome,
                    );
                    assert_eq!(
                        registry.plan(peer, consumer.watch).unwrap(),
                        WatchPlan::Incremental,
                        "{}",
                        query.sql
                    );
                    verify_query(tx, &query, columns, rows, batch.label, consumer)
                };
                verify(
                    Statement::new(workload.select, vec![]),
                    None,
                    workload.columns,
                    expected.rows(workload.kind),
                )?;
                for (minimum, expected) in &bound {
                    verify(
                        Statement::new(workload.bound, vec![int(*minimum)]),
                        Some(*minimum),
                        workload.columns,
                        expected.rows(workload.kind),
                    )?;
                    if let Some(count) = workload.count {
                        verify(
                            Statement::new(count, vec![int(*minimum)]),
                            Some(*minimum),
                            &workload.columns[..2],
                            expected.counts(workload.kind).unwrap(),
                        )?;
                    }
                }
            }
            let workload = &WORKLOADS[0];
            let subscriber = 5;
            let peer = Peer::new(NonZeroU64::new(subscriber).unwrap());
            let query = Statement::new(workload.select, vec![]);
            let rows = expected.rows(workload.kind);
            if step == 0 {
                let reset = registry
                    .watch(tx, &sql::compiled(tx), peer, &service, bind(&query))
                    .unwrap();
                emit_delivery(
                    &mut output,
                    (batch.label, workload.name, subscriber),
                    &query,
                    workload.columns,
                    rows,
                    None,
                    &reset,
                );
                let consumer = Consumer::new(reset);
                verify_query(tx, &query, workload.columns, rows, batch.label, &consumer)?;
                lagging = Some(consumer);
            } else if step == 2 {
                let mut consumer = lagging.take().unwrap();
                let outcome = pull(tx, &mut registry, peer, &consumer);
                let Outcome::Reset { version, .. } = &outcome else {
                    panic!("lagging watch did not reset");
                };
                assert!(
                    NonZeroU64::from(consumer.version).get().saturating_add(1)
                        < NonZeroU64::from(*version).get()
                );
                emit_delivery(
                    &mut output,
                    (batch.label, workload.name, subscriber),
                    &query,
                    workload.columns,
                    rows,
                    Some(consumer.version),
                    &outcome,
                );
                consumer.deliver(outcome).unwrap();
                verify_query(tx, &query, workload.columns, rows, batch.label, &consumer)?;
                assert!(registry.unwatch(peer, consumer.watch));
            }
            Ok(())
        })
        .unwrap();
    }
    assert!(patches > 0);
    let stats = registry.stats();
    assert!(fallback_queries > 1);
    assert_eq!(
        stats.sqlite_queries,
        (consumers.len() as u64).saturating_add(fallback_queries)
    );
    assert_eq!(stats.key_probes, 0);
    assert!(stats.direct_rows > 0);
    drop(slots);
    if let Some(pool) = pool {
        pool.close().unwrap();
    }
    db.close().unwrap();
}
