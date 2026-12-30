use crate::TableName;
use std::collections::{BTreeMap, BTreeSet};

use super::sales::{Rows, Statement, WORKLOADS, WorkloadKind, int, read, text, trace};
use super::{Database, End, Project, bind, checked, open, scalar, sql, write_batch};

pub(super) fn seed(db: &mut Database, size: u32) {
    assert!([1_000, 10_000, 100_000].contains(&size));
    let (seed, _) = trace::scalable(u16::try_from(size / 5).unwrap());
    let mut groups = BTreeMap::<_, Vec<_>>::new();
    for statement in seed.statements {
        groups
            .entry(statement.sql)
            .or_default()
            .push(statement.args);
    }
    for (sql, rows) in groups {
        let (prefix, tuple) = sql.split_once(" VALUES ").unwrap();
        let width = rows[0].len();
        let writes: Vec<_> = rows
            .chunks(256_usize.checked_div(width).unwrap())
            .map(|rows| sql::Statement {
                sql: format!("{prefix} VALUES {}", vec![tuple; rows.len()].join(", ")),
                params: rows.iter().flatten().map(scalar).collect(),
            })
            .collect();
        for chunk in writes.chunks(32) {
            write_batch(db, None, End::Commit, chunk);
        }
    }
    write_batch(
        db,
        None,
        End::Commit,
        &[bind(&Statement::new(
            r#"UPDATE "sales.order" SET amountCents = ? WHERE id = ?"#,
            vec![int(400), trace::order_id(1_000_100)],
        ))],
    );
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Sample {
    Quiet,
    Sparse,
    Cold,
    Hot,
    Bulk,
    RepeatedKey,
    WideRow,
}

impl Sample {
    pub(super) const ALL: [Self; 5] =
        [Self::Quiet, Self::Sparse, Self::Cold, Self::Hot, Self::Bulk];

    pub(super) fn expected_write_count(self) -> usize {
        match self {
            Self::Bulk => 512,
            Self::Cold | Self::Hot => 2,
            Self::RepeatedKey => 31,
            Self::Quiet | Self::Sparse | Self::WideRow => 1,
        }
    }

    pub(super) fn expected_keys(self) -> BTreeMap<TableName, BTreeSet<String>> {
        let groups: &[(&str, std::ops::RangeInclusive<u32>)] = match self {
            Self::Quiet => &[("sales.customer", 3..=3)],
            Self::Sparse | Self::RepeatedKey => &[("sales.order", 1_000_100..=1_000_100)],
            Self::WideRow => &[("sales.order", 1_000_001..=1_000_001)],
            Self::Cold => &[
                ("sales.customer", 3..=3),
                ("sales.order", 1_000_001..=1_000_001),
            ],
            Self::Hot => &[
                ("sales.customer", 1..=1),
                ("sales.order", 1_000_000..=1_000_000),
            ],
            Self::Bulk => &[("sales.order", 1_000_200..=1_000_711)],
        };
        groups
            .iter()
            .map(|(table, ids)| {
                let row_id = if *table == "sales.order" {
                    trace::order_id
                } else {
                    trace::customer_id
                };
                let keys = ids
                    .clone()
                    .map(|id| match row_id(id) {
                        rusqlite::types::Value::Text(value) => value,
                        _ => unreachable!(),
                    })
                    .collect();
                ((*table).into(), keys)
            })
            .collect()
    }

    pub(super) fn statements(self) -> Vec<sql::Statement> {
        let mut writes = Vec::new();
        let (first, last, shift, owner) = match self {
            Self::Quiet => {
                return vec![bind(&Statement::new(
                    r#"UPDATE "sales.customer" SET name = name WHERE id = ?"#,
                    vec![trace::customer_id(3)],
                ))];
            }
            Self::Sparse => (1_000_100, 1_000_100, 1, None),
            Self::Cold => (1_000_001, 1_000_001, 50, Some(3)),
            Self::Hot => (1_000_000, 1_000_000, 50, Some(1)),
            Self::Bulk => (1_000_200, 1_000_711, 350, None),
            Self::RepeatedKey => return vec![Self::Sparse.statements().pop().unwrap(); 31],
            Self::WideRow => {
                return vec![bind(&Statement::new(
                    r#"UPDATE "sales.order" SET amountCents = CASE status WHEN 'open' THEN amountCents + 1 ELSE amountCents - 1 END,
                       status = CASE status WHEN 'open' THEN $1 ELSE 'open' END WHERE id = $2"#,
                    vec![text(&"w".repeat(4096)), trace::order_id(1_000_001)],
                ))];
            }
        };
        if let Some(owner) = owner {
            writes.push(bind(&Statement::new(
                r#"UPDATE "sales.customer" SET region = CASE region WHEN 'East' THEN 'West' ELSE 'East' END WHERE id = ?"#,
                vec![trace::customer_id(owner)],
            )));
        }
        writes.push(bind(&Statement::new(
            r#"UPDATE "sales.order" SET amountCents = CASE status WHEN 'open' THEN amountCents + $1 ELSE amountCents - $1 END,
               status = CASE status WHEN 'open' THEN 'paid' ELSE 'open' END,
               dueAt = CASE status WHEN 'open' THEN $2 ELSE NULL END WHERE id BETWEEN $3 AND $4"#,
            vec![int(shift), text("2026-01-01T00:00:00.000000Z"), trace::order_id(first), trace::order_id(last)],
        )));
        writes
    }
}

pub(super) fn queries() -> [Statement; 4] {
    WORKLOADS.each_ref().map(|workload| match workload.kind {
        WorkloadKind::OrderBook | WorkloadKind::CustomerOrders => {
            Statement::new(workload.bound, vec![int(401)])
        }
        WorkloadKind::OrdersByStatus | WorkloadKind::SalesByRegion => {
            Statement::new(workload.select, vec![])
        }
    })
}

fn snapshot(db: &mut Database, queries: &[Statement; 4]) -> Vec<Rows> {
    checked(db, |tx| {
        queries.iter().map(|query| read(tx, query)).collect()
    })
    .unwrap()
}

#[test]
fn scale_samples_change_every_workload_and_restore_the_seed() {
    let project = Project::new();
    let (mut db, service) = open(&project);
    seed(&mut db, 1_000);
    let queries = queries();
    let initial = snapshot(&mut db, &queries);
    assert_eq!(initial[0].len(), 10);
    assert_eq!(initial[1], [vec![text("open"), int(1_000), int(104_300)]]);
    for sample in Sample::ALL
        .into_iter()
        .chain([Sample::RepeatedKey, Sample::WideRow])
    {
        let writes = sample.statements();
        let write = |db: &mut Database| {
            let captured = checked(db, |tx| {
                sql::verify_owner(tx, &service)?;
                sql::begin_capture(tx)?;
                sql::execute_batch(tx, &writes)?;
                sql::finish_capture(tx)
            })
            .unwrap();
            assert_eq!(captured.key_sets(), sample.expected_keys(), "{sample:?}");
        };
        write(&mut db);
        let changed = snapshot(&mut db, &queries);
        match sample {
            Sample::RepeatedKey => {
                assert_eq!(writes.len(), 31);
                assert!(
                    changed[0]
                        .iter()
                        .any(|row| row[0] == trace::order_id(1_000_100))
                );
            }
            Sample::WideRow => {
                assert!(
                    changed[0]
                        .iter()
                        .any(|row| row[0] == trace::order_id(1_000_001)
                            && row[3] == text(&"w".repeat(4096)))
                );
            }
            _ => {}
        }
        for ((workload, before), after) in WORKLOADS.iter().zip(&initial).zip(changed) {
            assert_eq!(
                before == &after,
                matches!(sample, Sample::Quiet),
                "{sample:?}: {}",
                workload.name
            );
        }
        write(&mut db);
        assert_eq!(snapshot(&mut db, &queries), initial, "{sample:?}");
    }
    db.close().unwrap();
}
