mod sales;

use rusqlite::Connection;
use sales::trace::{Step, Trace, order_id};
use sales::{Statement, WORKLOADS, WorkloadKind, apply, edges, int, read, text, trace};

fn sales_db() -> rusqlite::Result<Connection> {
    let mut db = Connection::open_in_memory()?;
    db.pragma_update(None, "foreign_keys", true)?;
    apply(&mut db, &trace::schema())?;
    db.execute(trace::AMOUNT_INDEX, [])?;
    Ok(db)
}

#[test]
fn sales_workloads_after_each_transaction() -> rusqlite::Result<()> {
    let Trace { seed, changes } = trace::small();
    let mut db = sales_db()?;
    for Step {
        batch,
        expected,
        bound,
    } in std::iter::once(seed).chain(changes)
    {
        let label = batch.label;
        apply(&mut db, &batch)?;
        let tx = db.transaction()?;
        for workload in &WORKLOADS {
            let name = workload.name;
            assert_eq!(
                tx.prepare_cached(workload.select)?
                    .column_names()
                    .collect::<Vec<_>>(),
                workload.columns,
                "{name}"
            );
            assert_eq!(
                &read(&tx, &Statement::new(workload.select, vec![]))?,
                expected.rows(workload.kind),
                "{label}: {name}"
            );
            for (minimum, expected) in &bound {
                assert_eq!(
                    &read(&tx, &Statement::new(workload.bound, vec![int(*minimum)]))?,
                    expected.rows(workload.kind),
                    "{label}: {name}, minimum {minimum}"
                );
                let counts = workload
                    .count
                    .map(|sql| read(&tx, &Statement::new(sql, vec![int(*minimum)])))
                    .transpose()?;
                assert_eq!(
                    counts.as_ref(),
                    expected.counts(workload.kind),
                    "{label}: {name}, count at minimum {minimum}"
                );
            }
        }
        tx.commit()?;
    }
    Ok(())
}

#[test]
fn scalable_sales_cold_and_hot_region_moves() -> rusqlite::Result<()> {
    let (seed, [cold, hot]) = trace::scalable(21);
    let mut db = sales_db()?;
    for (batch, totals, filtered, regions) in [
        (
            seed,
            vec![("East", 63, 7500), ("West", 42, 4200)],
            vec![("East", 3, 1500)],
            ["East", "East", "East"],
        ),
        (
            cold,
            vec![("East", 62, 7000), ("West", 43, 4700)],
            vec![("East", 2, 1000), ("West", 1, 500)],
            ["East", "West", "East"],
        ),
        (
            hot,
            vec![("East", 41, 4100), ("West", 64, 7600)],
            vec![("West", 3, 1500)],
            ["West", "West", "West"],
        ),
    ] {
        apply(&mut db, &batch)?;
        let tx = db.transaction()?;
        for workload in &WORKLOADS {
            match workload.kind {
                WorkloadKind::SalesByRegion => {
                    for (query, expected) in [
                        (Statement::new(workload.select, vec![]), &totals),
                        (Statement::new(workload.bound, vec![int(401)]), &filtered),
                    ] {
                        let rows: Vec<_> = expected
                            .iter()
                            .map(|(key, n, cents)| vec![text(key), int(*n), int(*cents)])
                            .collect();
                        assert_eq!(read(&tx, &query)?, rows, "{}", batch.label);
                    }
                }
                WorkloadKind::CustomerOrders => {
                    let rows: Vec<_> = [1_000_000, 1_000_001, 1_000_100]
                        .into_iter()
                        .zip(regions)
                        .map(|(number, region)| {
                            vec![order_id(number), text(region), text("open"), int(500)]
                        })
                        .collect();
                    assert_eq!(
                        read(&tx, &Statement::new(workload.bound, vec![int(401)]))?,
                        rows,
                        "{}",
                        batch.label
                    );
                }
                WorkloadKind::OrderBook | WorkloadKind::OrdersByStatus => {}
            }
        }
        tx.commit()?;
    }
    Ok(())
}

#[test]
fn sqlite_many_to_many_and_nullable_sum() -> rusqlite::Result<()> {
    for edges::Fixture { query, steps } in [edges::many_to_many(), edges::nullable()] {
        let mut db = Connection::open_in_memory()?;
        for (batch, expected) in steps {
            apply(&mut db, &batch)?;
            let tx = db.transaction()?;
            assert_eq!(read(&tx, &query)?, expected, "{}", batch.label);
            tx.commit()?;
        }
    }
    Ok(())
}
