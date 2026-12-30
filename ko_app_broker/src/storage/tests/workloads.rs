use std::{
    collections::{BTreeMap, btree_map::Entry},
    io::{self, Write},
    num::NonZeroU64,
};

use ko_wire::protocol::{
    decode, json,
    tools::{EnrollmentSecret, Service, ServiceName, data::Outcome},
};
use rusqlite::Transaction;
use rusqlite::types::Value;

use super::sales;
use super::{
    Database, Duration, Project, function_error, sql,
    watch::{Next, Peer, Registry, WatchPlan},
};
use consumer::Consumer;
use sales::{End, Rows, Statement, WORKLOADS, int, read, trace};

mod bench;
mod consumer;
mod prepared;
mod scale;

const BUDGET: Duration = Duration::from_secs(8);
const CUSTOMER: &str = r#"{"name":"Customer","schema":{"type":"object","additionalProperties":false,
    "properties":{"id":{"type":"string","format":"uuid"},"region":{"type":"string"},"name":{"type":"string"}},
    "required":["id","region","name"]}}"#;
const ORDER: &str = r#"{"name":"Order","schema":{"type":"object","additionalProperties":false,
    "properties":{"id":{"type":"string","format":"uuid"},"customerId":{"type":"string","format":"uuid"},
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
    db.store.transaction(BUDGET, |tx| {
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

fn write_batch(
    db: &mut Database,
    mut registry: Option<&mut Registry>,
    end: End,
    statements: &[sql::Statement],
) {
    let mut reached_end = false;
    let result = checked(db, |tx| {
        if let Some(registry) = &mut registry {
            registry.sample(tx)?;
            sql::begin_capture(tx)?;
        }
        for chunk in statements.chunks(32) {
            sql::execute_batch(tx, chunk)?;
        }
        let captured = registry
            .is_some()
            .then(|| sql::finish_capture(tx))
            .transpose()?;
        reached_end = true;
        match end {
            End::Commit => Ok(captured),
            End::Rollback => Err(function_error("sales trace rollback")),
        }
    });
    match end {
        End::Commit => {
            if let Some(changes) = result.unwrap() {
                registry.unwrap().commit(changes);
            }
        }
        End::Rollback => {
            assert_eq!(result.unwrap_err().kind(), io::ErrorKind::InvalidData);
            assert!(
                reached_end,
                "the sales trace failed before the requested rollback"
            );
        }
    }
}

fn pull(tx: &Transaction<'_>, registry: &mut Registry, peer: Peer, consumer: &Consumer) -> Outcome {
    match registry
        .next(tx, peer, consumer.watch, Some(consumer.version))
        .unwrap()
    {
        Next::Ready(outcome) => outcome,
        Next::Current(version) => Outcome::Idle {
            watch: consumer.watch,
            version,
        },
    }
}

fn verify_query(
    tx: &Transaction<'_>,
    query: &Statement,
    columns: &[&str],
    expected: &Rows,
    label: &str,
    consumer: &Consumer,
) -> rusqlite::Result<()> {
    let authorized = sql::execute(tx, &bind(query), sql::Mode::Watch)?;
    let raw = read(tx, query)?;
    assert_eq!(&raw, expected, "{label}: {}", query.sql);
    assert_eq!(authorized.columns, columns, "{label}: {}", query.sql);
    assert_eq!(
        authorized.rows,
        raw.iter()
            .map(|row| row.iter().map(scalar).collect::<Vec<_>>())
            .collect::<Vec<_>>(),
        "{label}: {}",
        query.sql
    );
    assert_eq!(authorized.row_count, raw.len());
    consumer.verify(columns, &raw, label);
    Ok(())
}

#[test]
fn sales_trace_matches_hand_snapshots_and_pinned_sql() {
    sales_trace(None);
}

#[test]
#[ignore = "print deterministic production watch outcomes and hand snapshots as JSONL"]
fn sales_watch_vectors() {
    sales_trace(Some(&mut io::stdout().lock()));
}

fn sales_trace(mut output: Option<&mut io::StdoutLock<'_>>) {
    let project = Project::new();
    let (mut db, service) = open(&project);
    let mut registry = Registry::new(db.id);
    let mut consumers = BTreeMap::new();
    let mut lagging = None;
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
        write_batch(&mut db, Some(&mut registry), batch.end, &statements);
        checked(&mut db, |tx| {
            for (index, workload) in WORKLOADS.iter().enumerate() {
                let peer = Peer::new(NonZeroU64::new((index as u64).saturating_add(1)).unwrap());
                let mut verify = |query: Statement, minimum, columns: &[&str], rows: &Rows| {
                    let (consumer, outcome) = match consumers.entry((query.sql, minimum)) {
                        Entry::Vacant(entry) => {
                            let reset = registry.watch(tx, peer, &service, bind(&query)).unwrap();
                            (entry.insert(Consumer::new(reset.clone())), reset)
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
                            consumer.deliver(outcome.clone()).unwrap();
                            (consumer, outcome)
                        }
                    };
                    if let Some(output) = &mut output {
                        let cells: Vec<_> = rows
                            .iter()
                            .map(|row| row.iter().map(scalar).collect::<Vec<_>>())
                            .collect();
                        writeln!(
                            output,
                            "{}",
                            json(&(
                                "delivery",
                                batch.label,
                                workload.name,
                                bind(&query),
                                columns,
                                cells,
                                outcome
                            ))
                        )
                        .unwrap();
                    }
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
            let peer = Peer::new(NonZeroU64::new(5).unwrap());
            let query = Statement::new(workload.select, vec![]);
            let rows = expected.rows(workload.kind);
            if step == 0 {
                let reset = registry.watch(tx, peer, &service, bind(&query)).unwrap();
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
                consumer.deliver(outcome).unwrap();
                verify_query(tx, &query, workload.columns, rows, batch.label, &consumer)?;
                assert!(registry.unwatch(peer, consumer.watch));
            }
            Ok(())
        })
        .unwrap();
    }
    assert!(patches > 0);
    assert_eq!(registry.stats().sqlite_queries, consumers.len() as u64);
    db.close().unwrap();
}
