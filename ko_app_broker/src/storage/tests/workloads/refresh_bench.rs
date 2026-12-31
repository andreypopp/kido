//! The fixed cost of a refresh that must read SQLite.

use super::*;
use crate::ivm_plan::{ColumnSpec, Kind, SourceSpec};

const WARMUP: usize = 200;
const SAMPLES: usize = 4_000;
const PARTS: [&str; 6] = ["context", "prepare", "lookup", "release", "sum", "with_txn"];

#[test]
#[ignore = "release benchmark"]
fn release_refresh_cost_benchmark() {
    if cfg!(debug_assertions) {
        panic!("run this benchmark with --release");
    }
    let column = |name: &str, kind| ColumnSpec {
        name: name.to_owned(),
        kind,
        nullable: false,
    };
    let spec = SourceSpec {
        name: "sales.order".into(),
        primary_key: 0,
        columns: vec![
            column("id", Kind::Text),
            column("customerId", Kind::Text),
            column("amountCents", Kind::Integer),
            column("status", Kind::Text),
        ],
    };
    let mut output = io::stdout().lock();
    for tables in [2usize, 16] {
        let project = Project::new();
        let (mut db, service) = open(&project);
        checked(&mut db, |tx| {
            for n in 2..tables {
                let definition = ORDER
                    .replace("\"Order\"", &format!("\"Extra{n}\""))
                    .replace("^order_", &format!("^extra{n}_"));
                sql::define(tx, &service, &decode(definition.as_bytes()).unwrap())?;
            }
            Ok(())
        })
        .unwrap();
        scale::seed(&mut db, 1_000);
        let id: String = checked(&mut db, |tx| {
            tx.query_row(
                "SELECT id FROM main.\"sales.order\" ORDER BY id LIMIT 1 OFFSET 500",
                [],
                |row| row.get(0),
            )
        })
        .unwrap();
        let schema = db.store.schema.clone();
        // As in production, a read keeps the schema that the write transactions use.
        let tx = crate::storage::hooks::Transaction::new_unchecked(
            &db.store.connection,
            rusqlite::TransactionBehavior::Deferred,
        )
        .unwrap();
        schema.transaction().load(&tx).unwrap();
        drop(tx);
        let mut samples: [Vec<std::time::Duration>; 6] = Default::default();
        for sample in 0..WARMUP + SAMPLES {
            let outer = thread_cpu_time();
            let marks = checked(&mut db, |tx| {
                let start = thread_cpu_time();
                let compiled = schema.transaction().load(tx)?;
                let context = sql::QueryContext::reading(tx, &compiled)?;
                let built = thread_cpu_time();
                let (prepared, read) = context.with_projections(
                    [Some(&spec)],
                    sql::Projection::Probe,
                    |statements| {
                        let prepared = thread_cpu_time();
                        let statement = statements[0].as_mut().unwrap();
                        let row = statement.query_row([&id], |row| {
                            (0..spec.columns.len())
                                .map(|at| row.get::<_, Value>(at))
                                .collect::<rusqlite::Result<Vec<_>>>()
                        })?;
                        std::hint::black_box(row);
                        Ok((prepared, thread_cpu_time()))
                    },
                )?;
                let released = thread_cpu_time();
                Ok([
                    built - start,
                    prepared - built,
                    read - prepared,
                    released - read,
                    released - start,
                ])
            })
            .unwrap();
            let whole = thread_cpu_time() - outer;
            if sample >= WARMUP {
                for (all, time) in samples.iter_mut().zip(marks.into_iter().chain([whole])) {
                    all.push(time);
                }
            }
        }
        for (name, mut times) in PARTS.into_iter().zip(samples) {
            times.sort_unstable();
            let at = |percent: usize| times[(times.len() - 1) * percent / 100].as_secs_f64() * 1e6;
            writeln!(
                output,
                "refresh tables {tables} {name} median_us {:.2} p95_us {:.2}",
                at(50),
                at(95)
            )
            .unwrap();
        }
    }
}
