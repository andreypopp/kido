#![allow(clippy::unwrap_used)]

use crate::TableName;
use std::{
    collections::{BTreeMap, BTreeSet},
    num::NonZeroU64,
    time::Duration,
};

use ko_wire::protocol::{
    decode,
    tools::{
        EnrollmentSecret, Service, ServiceName,
        data::{self, Outcome},
    },
};

use crate::storage::hooks::Transaction;
use rusqlite::TransactionBehavior;

use super::*;
use crate::storage::{
    Database,
    sql::{self, CapturePlan, Mode, Observer, Statement, Write},
    tests::{Project, workloads::consumer::Consumer},
    transactions::{Key, Pool},
    watch::{Next, Peer, Registry, WatchPlan},
};

const WAIT: Duration = Duration::from_secs(60);
const SEEDS: [u64; 4] = [1, 7, 42, 1009];
const A: &str = "p.a";
const B: &str = "p.b";

type Rows = BTreeMap<String, Vec<Scalar>>;

#[derive(Debug)]
struct Fixture {
    db: Database,
    actor: Service,
    registry: Registry,
    pool: Option<Pool>,
    views: Vec<Consumer>,
    _project: Project,
}

fn peer() -> Peer {
    Peer::new(NonZeroU64::MIN)
}

fn id(table: &str, n: u64) -> String {
    let name = table.trim_start_matches("p.");
    format!("{name}_00000000{n:012}")
}

fn statement(sql: String) -> Statement {
    Statement {
        sql,
        params: Vec::new(),
    }
}

/// Rows `first..first + count`, with `n` equal to the number of the row.
fn fill(table: &str, first: u64, count: u64) -> String {
    let last = first.saturating_add(count).saturating_sub(1);
    let name = table.trim_start_matches("p.");
    format!(
        r#"WITH RECURSIVE s(i) AS (VALUES({first}) UNION ALL SELECT i+1 FROM s WHERE i<{last})
        INSERT INTO "{table}" (id,n) SELECT '{name}_00000000' || substr('000000000000' || i,-12), i FROM s"#
    )
}

fn tables(changes: Changes) -> BTreeMap<TableName, TableChanges> {
    let Changes::Tables(tables) = changes else {
        panic!("expected tables, not a reset");
    };
    tables
}

fn keys(table: &TableChanges) -> (&Option<Recorded>, &BTreeMap<String, RowChange>) {
    let TableChanges::Keys { recorded, keys } = table else {
        panic!("expected keys");
    };
    (recorded, keys)
}

/// Reads with a deferred transaction, which an open writer does not block.
fn read<T>(db: &mut Database, work: impl FnOnce(&Transaction<'_>) -> T) -> T {
    let Ok(value) = db
        .store
        .checked_transaction(TransactionBehavior::Deferred, WAIT, |tx| {
            Ok::<_, ()>(work(tx))
        })
    else {
        panic!("read failed");
    };
    value
}

fn row(n: u64, value: i64) -> Image {
    Image::Row(vec![Scalar::Text(id(A, n)), Scalar::Integer(value)])
}

fn changed(before: Image, after: Image) -> RowChange {
    RowChange::Changed { before, after }
}

impl Fixture {
    fn new(cap: Option<(usize, usize)>) -> Self {
        let project = Project::new();
        let mut db = project.open();
        let actor = db
            .enroll(
                &ServiceName::try_from("p".to_owned()).unwrap(),
                &EnrollmentSecret::try_from("1".repeat(64)).unwrap(),
                None,
                None,
            )
            .unwrap()
            .unwrap()
            .service;
        db.store
            .transaction(WAIT, |tx| {
                for name in ["a", "b"] {
                    let definition = format!(
                        r#"{{"name":"{name}","schema":{{"type":"object","additionalProperties":false,
                        "properties":{{"id":{{"type":"string","pattern":"^{name}_[0-9a-hjkmnp-tv-z]{{20}}$"}},"n":{{"type":"integer"}},
                        "spare":{{"type":"string"}}}},"required":["id","n"]}}}}"#
                    );
                    sql::define(tx, &actor, &decode(definition.as_bytes()).unwrap())?;
                }
                Ok(())
            })
            .unwrap();
        let mut registry = match cap {
            Some((cap, reserve)) => {
                Registry::with_allowance(db.id(), Allowance::with_reserve(cap, reserve))
            }
            None => Registry::new(db.id()),
        };
        // A loaded machine must not end a plan.
        registry.time_limit(None);
        let pool = Pool::open(&mut db).unwrap();
        registry.observe_commits();
        Self {
            db,
            actor,
            registry,
            pool: Some(pool),
            views: Vec::new(),
            _project: project,
        }
    }

    fn watch(&mut self, table: &str) {
        let query = statement(format!(r#"SELECT id, n FROM "{table}" ORDER BY id"#));
        let (registry, actor) = (&mut self.registry, &self.actor);
        let reset = read(&mut self.db, |tx| {
            registry
                .watch(tx, &sql::compiled(tx), peer(), actor, query)
                .unwrap()
        });
        self.views.push(Consumer::new(reset));
    }

    fn watched(cap: Option<(usize, usize)>) -> Self {
        let mut fixture = Self::new(cap);
        fixture.watch(A);
        fixture.watch(B);
        fixture
    }

    /// Refreshes a view and compares it with a direct read.
    fn pull(&mut self, view: usize, table: &str) -> Outcome {
        let registry = &mut self.registry;
        let consumer = &mut self.views[view];
        let query = statement(format!(r#"SELECT id, n FROM "{table}" ORDER BY id"#));
        let (outcome, expected) = read(&mut self.db, |tx| {
            let next = registry
                .next(
                    tx,
                    &sql::compiled(tx),
                    peer(),
                    consumer.watch,
                    Some(consumer.version),
                )
                .unwrap();
            let outcome = match next {
                Next::Ready(outcome) => outcome,
                Next::Current(version) => Outcome::Idle {
                    watch: consumer.watch,
                    version,
                },
            };
            (outcome, sql::execute(tx, &query, Mode::Watch).unwrap().rows)
        });
        consumer.deliver(outcome.clone()).unwrap();
        let actual: Vec<Vec<Scalar>> = consumer
            .rows()
            .into_iter()
            .map(|row| {
                row.0
                    .into_iter()
                    .map(|cell| match cell {
                        data::Cell::Text { value } => Scalar::Text(value),
                        data::Cell::Integer { value } => {
                            Scalar::Integer(value.as_ref().parse().unwrap())
                        }
                        other => panic!("unexpected cell {other:?}"),
                    })
                    .collect()
            })
            .collect();
        assert_eq!(actual, expected, "{table}");
        outcome
    }

    fn snapshot(&mut self, table: &str) -> Rows {
        let query = statement(format!(r#"SELECT id, n FROM "{table}""#));
        self.db
            .store
            .transaction(WAIT, |tx| sql::execute(tx, &query, Mode::Watch))
            .unwrap()
            .rows
            .into_iter()
            .map(|row| {
                let Some(Scalar::Text(id)) = row.first() else {
                    panic!("no id");
                };
                (id.clone(), row)
            })
            .collect()
    }

    /// Commits through `execute()` or through an explicit transaction, and publishes.
    fn commit(&mut self, pooled: bool, statements: &[String]) -> Changes {
        if pooled {
            let key = Key::new(NonZeroU64::MIN);
            let mut slots = self.pool.as_mut().unwrap().slots();
            slots.begin(&mut self.db, key).unwrap().unwrap();
            for sql in statements {
                let statement = data::Statement {
                    sql: sql.clone(),
                    params: Vec::new(),
                };
                slots
                    .execute(&mut self.db, &self.registry, key, &self.actor, statement)
                    .unwrap()
                    .unwrap();
            }
            slots
                .end(&mut self.db, &mut self.registry, key, true)
                .unwrap()
                .unwrap();
        } else {
            let statements: Vec<_> = statements.iter().cloned().map(statement).collect();
            let Ok(write) = self.db.sealed_write(
                WAIT,
                &self.actor,
                &mut self.registry,
                (CapturePlan::Projected, Some(Write::Batch(&statements))),
                Observer::OFF,
                Ok::<_, ()>,
            ) else {
                panic!("write failed: {statements:?}");
            };
            if let Some((changes, _charge)) = write.capture {
                self.registry.commit(changes);
            }
        }
        self.registry
            .take_committed()
            .unwrap_or_else(|| Changes::Tables(BTreeMap::new()))
    }
}

fn random(state: &mut u64, below: u64) -> u64 {
    *state = state
        .wrapping_mul(6_364_136_223_846_793_005)
        .wrapping_add(1);
    (*state >> 33).checked_rem(below).unwrap()
}

fn random_statements(state: &mut u64) -> Vec<String> {
    let mut statements = Vec::new();
    while statements.len() < 8 {
        let table = if random(state, 2) == 0 { A } else { B };
        let key = id(table, random(state, 6));
        let other = id(table, random(state, 6));
        let rowid = random(state, 6);
        let n = random(state, 3);
        let insert = format!(r#"INSERT OR IGNORE INTO "{table}" (id,n) VALUES ('{key}',{n})"#);
        let delete = format!(r#"DELETE FROM "{table}" WHERE id='{key}'"#);
        match random(state, 10) {
            0 => statements.push(insert),
            1 => statements.push(format!(r#"UPDATE "{table}" SET n={n} WHERE id='{key}'"#)),
            // The rowid of one row and the id of another give two victims.
            2 => statements.push(format!(
                r#"INSERT OR REPLACE INTO "{table}" (rowid,id,n) VALUES ({rowid},'{key}',{n})"#
            )),
            3 => statements.push(format!(
                r#"UPDATE OR REPLACE "{table}" SET id='{other}' WHERE id='{key}'"#
            )),
            4 => {
                let away = id(table, 99);
                statements.push(format!(
                    r#"UPDATE "{table}" SET id='{away}' WHERE id='{key}'"#
                ));
                statements.push(format!(
                    r#"UPDATE "{table}" SET id='{key}' WHERE id='{away}'"#
                ));
            }
            5 => statements.extend([delete, insert]),
            6 => statements.push(format!(
                r#"INSERT INTO "{table}" (id,n) VALUES ('{key}',{n}) ON CONFLICT(id) DO UPDATE SET n=excluded.n"#
            )),
            7 => statements.push(format!(
                r#"UPDATE "{table}" SET spare='s{n}' WHERE id='{key}'"#
            )),
            8 => {
                let third = id(table, random(state, 6));
                let fourth = id(table, random(state, 6));
                statements.push(format!(
                    r#"UPDATE OR REPLACE "{table}" SET id=CASE id WHEN '{key}' THEN '{other}' WHEN '{other}' THEN '{third}' ELSE '{fourth}' END WHERE id IN ('{key}','{other}','{third}')"#
                ));
            }
            _ => statements.push(delete),
        }
    }
    statements
}

fn image_matches(image: &Image, row: Option<&Vec<Scalar>>) -> bool {
    match image {
        Image::Unknown => true,
        Image::Absent => row.is_none(),
        Image::Row(values) => Some(values) == row,
    }
}

#[test]
fn random_sequences_record_the_committed_rows() {
    let mut seen_unchanged = false;
    for (seed, pooled, old) in SEEDS.into_iter().flat_map(|seed| {
        [(false, false), (false, true), (true, false), (true, true)]
            .map(|(pooled, old)| (seed, pooled, old))
    }) {
        let mut fixture = Fixture::watched(None);
        fixture.registry.record_old(old);
        let mut state = seed;
        for round in 0..12 {
            let before = [fixture.snapshot(A), fixture.snapshot(B)];
            let statements = random_statements(&mut state);
            let changes = tables(fixture.commit(pooled, &statements));
            let label = format!("seed {seed} pooled {pooled} old {old} round {round}");
            for (view, (table, before)) in [A, B].into_iter().zip(&before).enumerate() {
                let after = fixture.snapshot(table);
                let listed = changes.get(&table.into()).map(|table| {
                    let (recorded, keys) = keys(table);
                    assert_eq!(recorded.as_ref().unwrap().old, old, "{label}");
                    keys
                });
                let all: BTreeSet<_> = before.keys().chain(after.keys()).collect();
                for key in all {
                    if before.get(key) != after.get(key) {
                        assert!(
                            listed.is_some_and(|keys| keys.contains_key(key)),
                            "{label}: {key} is not listed"
                        );
                    }
                }
                for (key, change) in listed.into_iter().flatten() {
                    let (first, last) = (before.get(key), after.get(key));
                    match change {
                        RowChange::Unchanged => {
                            assert!(old, "{label}");
                            assert_eq!(first, last, "{label}: {key}");
                            seen_unchanged = true;
                        }
                        RowChange::Changed {
                            before: was,
                            after: is,
                        } => {
                            assert!(image_matches(was, first), "{label}: {key} {was:?}");
                            assert!(image_matches(is, last), "{label}: {key} {is:?}");
                            assert_ne!(*is, Image::Unknown, "{label}: {key}");
                            assert!(!old || *was != Image::Unknown, "{label}: {key}");
                        }
                    }
                }
                fixture.pull(view, table);
            }
        }
    }
    assert!(seen_unchanged);
}

#[test]
fn each_fold_rule_gives_the_documented_change() {
    for pooled in [false, true] {
        let mut fixture = Fixture::watched(None);
        fixture.registry.record_old(true);
        fixture.commit(pooled, &[fill(A, 1, 4), fill(A, 6, 2)]);
        let update = |set: &str, n| format!(r#"UPDATE "p.a" SET {set} WHERE id='{}'"#, id(A, n));
        let changes = tables(fixture.commit(
            pooled,
            &[
                // Back to the first values.
                update("n=9", 1),
                update("n=1", 1),
                // Unchanged, then changed.
                update("spare='x'", 2),
                update("n=8", 2),
                // Changed, then unchanged.
                update("n=7", 3),
                update("spare='x'", 3),
                // Unchanged, then deleted.
                update("spare='x'", 6),
                format!(r#"DELETE FROM "p.a" WHERE id='{}'"#, id(A, 6)),
                // Deleted, then inserted.
                format!(r#"DELETE FROM "p.a" WHERE id='{}'"#, id(A, 7)),
                format!(r#"INSERT INTO "p.a" (id,n) VALUES ('{}',70)"#, id(A, 7)),
                // Inserted, then deleted.
                fill(A, 5, 1),
                format!(r#"DELETE FROM "p.a" WHERE id='{}'"#, id(A, 5)),
            ],
        ));
        let (_, keys) = keys(&changes[&A.into()]);
        assert_eq!(
            *keys,
            BTreeMap::from([
                (id(A, 1), changed(row(1, 1), row(1, 1))),
                (id(A, 2), changed(row(2, 2), row(2, 8))),
                (id(A, 3), changed(row(3, 3), row(3, 7))),
                (id(A, 5), changed(Image::Absent, Image::Absent)),
                (id(A, 6), changed(row(6, 6), Image::Absent)),
                (id(A, 7), changed(row(7, 7), row(7, 70))),
            ]),
            "pooled {pooled}"
        );
        let changes = tables(fixture.commit(pooled, &[update("spare='y'", 4)]));
        let (recorded, keys) = self::keys(&changes[&A.into()]);
        assert_eq!(*keys, BTreeMap::from([(id(A, 4), RowChange::Unchanged)]));
        assert!(recorded.as_ref().unwrap().old);
    }
}

#[test]
fn a_flag_change_reinstalls_the_triggers() {
    for pooled in [false, true] {
        let mut fixture = Fixture::watched(None);
        fixture.commit(pooled, &[fill(A, 1, 1)]);
        for (old, n) in [(false, 2), (true, 3), (false, 4)] {
            fixture.registry.record_old(old);
            let changes = tables(fixture.commit(pooled, &[format!(r#"UPDATE "p.a" SET n={n}"#)]));
            let before = if old { row(1, n - 1) } else { Image::Unknown };
            let (_, keys) = keys(&changes[&A.into()]);
            assert_eq!(
                keys[&id(A, 1)],
                changed(before, row(1, n)),
                "pooled {pooled}"
            );
        }
    }
}

#[test]
fn memory_pressure_drops_images_then_the_largest_table() {
    for pooled in [false, true] {
        // All keys and images fit.
        let mut fixture = Fixture::watched(Some((1 << 20, 0)));
        let changes = tables(fixture.commit(pooled, &[fill(B, 1, 200), fill(A, 1, 1200)]));
        assert!(matches!(
            keys(&changes[&A.into()]).1[&id(A, 1)],
            RowChange::Changed {
                after: Image::Row(_),
                ..
            }
        ));

        // The keys fit, the images do not.
        let mut fixture = Fixture::watched(Some((1 << 18, 0)));
        let changes = tables(fixture.commit(pooled, &[fill(B, 1, 100), fill(A, 1, 1000)]));
        for table in [A, B] {
            for change in keys(&changes[&table.into()]).1.values() {
                assert_eq!(*change, changed(Image::Absent, Image::Unknown), "{table}");
            }
        }
        assert_eq!(keys(&changes[&A.into()]).1.len(), 1000);

        // The largest table gives up its keys, and the other keeps them.
        let mut fixture = Fixture::watched(Some((1 << 19, 0)));
        fixture.commit(pooled, &[fill(B, 1, 200)]);
        fixture.pull(1, B);
        assert_eq!(
            fixture
                .registry
                .plan(peer(), fixture.views[1].watch)
                .unwrap(),
            WatchPlan::Incremental
        );
        let before = fixture.registry.stats();
        let update = r#"UPDATE "p.b" SET n=n+1000 WHERE n<=100"#.to_owned();
        let changes = tables(fixture.commit(
            pooled,
            &[
                update,
                fill(A, 1, 5000),
                r#"DELETE FROM "p.a" WHERE n>10"#.to_owned(),
            ],
        ));
        assert_eq!(changes[&A.into()], TableChanges::All, "pooled {pooled}");
        assert_eq!(keys(&changes[&B.into()]).1.len(), 100);
        assert_eq!(fixture.registry.allowance().recorded(), 0);
        assert!(matches!(fixture.pull(1, B), Outcome::Patch { .. }));
        assert_eq!(fixture.registry.stats().reseeds, before.reseeds);
        fixture.pull(0, A);
        assert!(fixture.registry.stats().reseeds > before.reseeds);
    }
}

#[test]
fn abandoned_transactions_release_their_memory() {
    let mut fixture = Fixture::watched(None);
    let allowance = fixture.registry.allowance().clone();
    let key = Key::new(NonZeroU64::MIN);
    let insert = data::Statement {
        sql: fill(A, 1, 100),
        params: Vec::new(),
    };
    for ending in ["rollback", "failed", "expired", "dropped"] {
        let mut slots = fixture.pool.as_mut().unwrap().slots();
        slots.begin(&mut fixture.db, key).unwrap().unwrap();
        slots
            .execute(
                &mut fixture.db,
                &fixture.registry,
                key,
                &fixture.actor,
                insert.clone(),
            )
            .unwrap()
            .unwrap();
        assert!(allowance.recorded() > 0, "{ending}");
        match ending {
            "rollback" => {
                slots
                    .end(&mut fixture.db, &mut fixture.registry, key, false)
                    .unwrap()
                    .unwrap();
            }
            "failed" => {
                let result = slots
                    .execute(
                        &mut fixture.db,
                        &fixture.registry,
                        key,
                        &fixture.actor,
                        insert.clone(),
                    )
                    .unwrap();
                assert!(result.is_err());
            }
            "expired" => slots.expire(&mut fixture.db, key).unwrap(),
            _ => drop(slots),
        }
        assert_eq!(allowance.recorded(), 0, "{ending}");
        assert_eq!(fixture.registry.take_committed(), None, "{ending}");
    }
    let statements = [statement(fill(A, 1, 100)), statement(fill(A, 1, 1))];
    let result = fixture.db.sealed_write(
        WAIT,
        &fixture.actor,
        &mut fixture.registry,
        (CapturePlan::Projected, Some(Write::Batch(&statements))),
        Observer::OFF,
        Ok::<_, ()>,
    );
    assert!(result.is_err());
    assert_eq!(allowance.recorded(), 0);
}

#[test]
fn views_at_the_cap_leave_room_for_a_small_write() {
    const RESERVE: usize = 1 << 14;
    // A view also needs room for its dirty keys.
    const DIRTY: usize = 1 << 10;
    let mut measured = Fixture::new(None);
    measured.commit(false, &[fill(A, 1, 200)]);
    measured.watch(A);
    let retained = measured.registry.stats().retained_bytes;
    for pooled in [false, true] {
        let mut fixture = Fixture::new(Some((
            retained.saturating_add(DIRTY).saturating_add(RESERVE),
            RESERVE,
        )));
        fixture.commit(false, &[fill(A, 1, 200)]);
        fixture.watch(A);
        assert_eq!(fixture.registry.stats().retained_bytes, retained);
        let before = fixture.registry.stats();
        let changes = tables(fixture.commit(
            pooled,
            &[format!(r#"UPDATE "p.a" SET n=999 WHERE id='{}'"#, id(A, 1))],
        ));
        assert_eq!(
            keys(&changes[&A.into()]).1[&id(A, 1)],
            changed(row(1, 1), row(1, 999))
        );
        assert!(matches!(fixture.pull(0, A), Outcome::Patch { .. }));
        assert_eq!(fixture.registry.stats().reseeds, before.reseeds);
    }
}

#[test]
fn a_commit_of_100000_rows_keeps_keys() {
    for pooled in [false, true] {
        let mut fixture = Fixture::watched(None);
        let changes = tables(fixture.commit(pooled, &[fill(A, 1, 100_000)]));
        let (_, keys) = keys(&changes[&A.into()]);
        assert_eq!(keys.len(), 100_000, "pooled {pooled}");
        assert_eq!(
            keys[&id(A, 100_000)],
            changed(Image::Absent, row(100_000, 100_000))
        );
        assert_eq!(fixture.registry.allowance().recorded(), 0);
    }
}

/// Takes all free memory but `spare` bytes, as a large open recording does.
fn hold_all_but(allowance: &Allowance, cap: usize, spare: usize) -> Charge {
    let mut charge = allowance.charge();
    let (mut held, mut step) = (0_usize, cap);
    while step > 0 {
        if charge.resize(held, held.saturating_add(step)) {
            held = held.saturating_add(step);
        } else {
            step /= 2;
        }
    }
    charge.release(spare);
    charge
}

#[test]
fn a_large_recording_takes_no_room_from_the_views() {
    const CAP: usize = 1 << 20;
    let mut fixture = Fixture::watched(None);
    let allowance = Allowance::with_reserve(CAP, 1 << 14);
    fixture.registry = Registry::with_allowance(fixture.db.id(), allowance.clone());
    fixture.registry.time_limit(None);
    fixture.views.clear();
    fixture.watch(A);
    fixture.commit(false, &[fill(A, 1, 10), fill(B, 1, 50)]);
    fixture.pull(0, A);
    let before = fixture.registry.stats();

    // Room for the recording of one row, and nothing else.
    let held = hold_all_but(&allowance, CAP, 1 << 10);
    fixture.commit(false, &[r#"UPDATE "p.a" SET n=n+100 WHERE n=1"#.to_owned()]);
    assert!(matches!(fixture.pull(0, A), Outcome::Patch { .. }));
    assert_eq!(fixture.registry.stats().reseeds, before.reseeds);
    fixture.watch(B);
    drop(held);

    // A real transaction which fills the memory, while the views are read and one is added.
    fixture.commit(false, &[r#"UPDATE "p.a" SET n=n+100 WHERE n=2"#.to_owned()]);
    let mut pool = fixture.pool.take().unwrap();
    let mut slots = pool.slots();
    let key = Key::new(NonZeroU64::MIN);
    slots.begin(&mut fixture.db, key).unwrap().unwrap();
    let large = data::Statement {
        sql: fill(B, 101, 5000),
        params: Vec::new(),
    };
    slots
        .execute(
            &mut fixture.db,
            &fixture.registry,
            key,
            &fixture.actor,
            large,
        )
        .unwrap()
        .unwrap();
    assert!(
        allowance.recorded() > CAP / 4 * 3,
        "{}",
        allowance.recorded()
    );
    assert!(matches!(fixture.pull(0, A), Outcome::Patch { .. }));
    assert_eq!(fixture.registry.stats().reseeds, before.reseeds);
    let query = statement(r#"SELECT id FROM "p.b" ORDER BY id"#.to_owned());
    let (registry, actor) = (&mut fixture.registry, &fixture.actor);
    read(&mut fixture.db, |tx| {
        registry
            .watch(tx, &sql::compiled(tx), peer(), actor, query)
            .unwrap()
    });
    let delete = data::Statement {
        sql: r#"DELETE FROM "p.b" WHERE n>150"#.to_owned(),
        params: Vec::new(),
    };
    slots
        .execute(
            &mut fixture.db,
            &fixture.registry,
            key,
            &fixture.actor,
            delete,
        )
        .unwrap()
        .unwrap();
    slots
        .end(&mut fixture.db, &mut fixture.registry, key, true)
        .unwrap()
        .unwrap();
    assert_eq!(allowance.recorded(), 0);
    fixture.pull(1, B);
    assert_eq!(fixture.views[1].rows().len(), 100);
}

/// Sixty-one letters and three digits, so that the triggers have long names.
fn column(n: usize) -> String {
    format!("{}{n:03}", "c".repeat(60))
}

#[test]
fn a_wide_table_records_what_fits_in_the_arguments() {
    // 120 columns: 123 arguments with NEW, and 243 with OLD and NEW.
    for (limit, old, new) in [(1000, true, true), (200, false, true), (100, false, false)] {
        let mut fixture = Fixture::new(None);
        let columns: Vec<_> = (0..119).map(column).collect();
        let properties: String = columns
            .iter()
            .map(|name| format!(r#","{name}":{{"type":"integer"}}"#))
            .collect();
        let definition = format!(
            r#"{{"name":"w","schema":{{"type":"object","additionalProperties":false,
            "properties":{{"id":{{"type":"string","pattern":"^w_[0-9a-hjkmnp-tv-z]{{20}}$"}}{properties}}},"required":["id"]}}}}"#
        );
        let actor = &fixture.actor;
        fixture
            .db
            .store
            .transaction(WAIT, |tx| {
                sql::define(tx, actor, &decode(definition.as_bytes()).unwrap())
            })
            .unwrap();
        fixture
            .db
            .store
            .connection
            .set_limit(rusqlite::limits::Limit::SQLITE_LIMIT_FUNCTION_ARG, limit)
            .unwrap();
        let query = format!(
            r#"SELECT id, {} FROM "p.w" ORDER BY id"#,
            columns.join(", ")
        );
        let (registry, actor) = (&mut fixture.registry, &fixture.actor);
        let watch = fixture
            .db
            .store
            .transaction(WAIT, |tx| {
                let query = statement(query.clone());
                Ok(Consumer::new(
                    registry
                        .watch(tx, &sql::compiled(tx), peer(), actor, query)
                        .unwrap(),
                ))
            })
            .unwrap()
            .watch;
        assert_eq!(
            fixture.registry.plan(peer(), watch).unwrap(),
            WatchPlan::Incremental
        );
        fixture.registry.record_old(true);
        let first = &columns[0];
        fixture.commit(
            false,
            &[format!(
                r#"INSERT INTO "p.w" (id,{first}) VALUES ('{}',1)"#,
                id("p.w", 1)
            )],
        );
        // The second write starts from the triggers which the first one left.
        for value in [2, 3] {
            let changes =
                tables(fixture.commit(false, &[format!(r#"UPDATE "p.w" SET {first}={value}"#)]));
            let (recorded, keys) = keys(&changes[&"p.w".into()]);
            assert_eq!(
                recorded.as_ref().map(|recorded| recorded.old),
                new.then_some(old),
                "limit {limit}"
            );
            let RowChange::Changed { before, after } = &keys[&id("p.w", 1)] else {
                panic!("limit {limit}: unchanged");
            };
            assert_eq!(matches!(before, Image::Row(_)), old, "limit {limit}");
            assert_eq!(matches!(after, Image::Row(_)), new, "limit {limit}");
            // A read on this connection opens the manifest again from the triggers.
            fixture.snapshot(A);
        }
        let longest: usize = fixture
            .db
            .store
            .transaction(WAIT, |tx| {
                tx.query_one(
                    "SELECT max(length(sql)) FROM temp.sqlite_schema",
                    [],
                    |row| row.get(0),
                )
            })
            .unwrap();
        if old {
            assert!(longest > 16 * 1024, "{longest}");
        }
    }
}
