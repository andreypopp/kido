use std::collections::BTreeMap;

use super::sales::{Rows, Statement, WORKLOADS, WorkloadKind, int, read, text, trace};
use super::{Database, End, Project, Registry, bind, checked, open, scalar, sql, write_batch};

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
            vec![int(400), trace::id(1_000_100)],
        ))],
    );
}

#[derive(Debug, Clone, Copy)]
pub(super) enum Sample {
    Quiet,
    Sparse,
    Cold,
    Hot,
    Bulk,
}

impl Sample {
    pub(super) const ALL: [Self; 5] =
        [Self::Quiet, Self::Sparse, Self::Cold, Self::Hot, Self::Bulk];

    pub(super) fn statements(self) -> Vec<sql::Statement> {
        let mut writes = Vec::new();
        let (first, last, shift) = match self {
            Self::Quiet => {
                return vec![bind(&Statement::new(
                    r#"UPDATE "sales.customer" SET name = name WHERE id = ?"#,
                    vec![trace::id(3)],
                ))];
            }
            Self::Sparse => (1_000_100, 1_000_100, 1),
            Self::Cold => (1_000_001, 1_000_001, 50),
            Self::Hot => (1_000_000, 1_000_000, 50),
            Self::Bulk => (1_000_200, 1_000_711, 350),
        };
        if let Some(owner) = match self {
            Self::Cold => Some(3),
            Self::Hot => Some(1),
            Self::Quiet | Self::Sparse | Self::Bulk => None,
        } {
            writes.push(bind(&Statement::new(
                r#"UPDATE "sales.customer" SET region = CASE region WHEN 'East' THEN 'West' ELSE 'East' END WHERE id = ?"#,
                vec![trace::id(owner)],
            )));
        }
        writes.push(bind(&Statement::new(
            r#"UPDATE "sales.order" SET amountCents = CASE status WHEN 'open' THEN amountCents + $1 ELSE amountCents - $1 END,
               status = CASE status WHEN 'open' THEN 'paid' ELSE 'open' END,
               dueAt = CASE status WHEN 'open' THEN $2 ELSE NULL END WHERE id BETWEEN $3 AND $4"#,
            vec![int(shift), text("2026-01-01T00:00:00.000000Z"), trace::id(first), trace::id(last)],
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
    let (mut db, _) = open(&project);
    let mut registry = Registry::new(db.id);
    seed(&mut db, 1_000);
    let queries = queries();
    let initial = snapshot(&mut db, &queries);
    assert_eq!(initial[0].len(), 10);
    assert_eq!(initial[1], [vec![text("open"), int(1_000), int(104_300)]]);
    for sample in Sample::ALL {
        let writes = sample.statements();
        write_batch(&mut db, Some(&mut registry), End::Commit, &writes);
        let changed = snapshot(&mut db, &queries);
        for ((workload, before), after) in WORKLOADS.iter().zip(&initial).zip(changed) {
            assert_eq!(
                before == &after,
                matches!(sample, Sample::Quiet),
                "{sample:?}: {}",
                workload.name
            );
        }
        write_batch(&mut db, Some(&mut registry), End::Commit, &writes);
        assert_eq!(snapshot(&mut db, &queries), initial, "{sample:?}");
    }
    db.close().unwrap();
}
