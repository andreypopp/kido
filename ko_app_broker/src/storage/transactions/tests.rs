#![allow(clippy::unwrap_used)]

use std::fs;

use ko_wire::protocol::{
    decode,
    tools::{EnrollmentSecret, ServiceName},
};

use super::*;
use crate::storage::tests::Project;

const ITEM: &str = "00000000-0000-4000-8000-000000000001";
const EVENT: &str = "00000000-0000-4000-8000-000000000002";
const DATE: &str = "2026-07-12T10:00:00Z";

const TODO: &str = r#"{"name":"todo","schema":{"type":"object","additionalProperties":false,
    "properties":{"id":{"type":"string","format":"uuid"},"eventId":{"type":"string","format":"uuid"},
    "dueTo":{"type":"string","format":"date-time"},"done":{"type":"boolean"}},
    "required":["id","eventId","dueTo","done"]}}"#;
const CALENDAR: &str = r#"{"name":"event","schema":{"type":"object","additionalProperties":false,
    "properties":{"id":{"type":"string","format":"uuid"},"startsAt":{"type":"string","format":"date-time"}},
    "required":["id","startsAt"]}}"#;

fn owner(db: &mut Database, name: &str, definition: &str) -> Service {
    let actor = db
        .enroll(
            &ServiceName::try_from(name.to_owned()).unwrap(),
            &EnrollmentSecret::try_from("1".repeat(64)).unwrap(),
            None,
            None,
        )
        .unwrap()
        .unwrap()
        .service;
    let definition = decode(definition.as_bytes()).unwrap();
    db.store
        .transaction(OPERATION, |tx| sql::define(tx, &actor, &definition))
        .unwrap();
    actor
}

fn key(n: u64) -> Key {
    Key::new(NonZeroU64::new(n).unwrap())
}

fn deadline() -> Instant {
    crate::ipc::until(LIFETIME).unwrap()
}

fn text(value: &str) -> data::Cell {
    data::Cell::Text {
        value: value.to_owned(),
    }
}

fn exec(
    slots: &mut Slots<'_>,
    db: &mut Database,
    key: Key,
    actor: &Service,
    sql: &str,
    params: Vec<data::Cell>,
) -> Job<data::Query> {
    slots.execute(
        db,
        &Registry::new(db.id()),
        key,
        actor,
        data::Statement {
            sql: sql.to_owned(),
            params,
        },
    )
}

fn end(slots: &mut Slots<'_>, db: &mut Database, key: Key, commit: bool) -> Job<bool> {
    slots.end(db, &mut Registry::new(db.id()), key, commit)
}

#[test]
fn dated_todo_calendar_commit_and_rollback() {
    let project = Project::new();
    let mut db = project.open();
    let todo = owner(&mut db, "todo", TODO);
    let calendar = owner(&mut db, "calendar", CALENDAR);
    let mut pool = Pool::open(&mut db).unwrap();
    let join = r#"SELECT todo.id AS todo_id, event.id AS event_id, event.startsAt, todo.dueTo, todo.done FROM "todo.todo" todo JOIN "calendar.event" event ON todo.eventId = event.id"#;
    let expected_todo = [data::Row(vec![
        text(ITEM),
        text(DATE),
        data::Cell::Bool { value: false },
        text(EVENT),
    ])];
    {
        let mut slots = pool.slots();
        for (root, reader, commit) in [(key(1), key(2), false), (key(3), key(4), true)] {
            assert_eq!(slots.begin(&mut db, root, deadline()).unwrap(), Ok(()));
            // Start the reader before the writes, but take its first snapshot after the writes.
            assert_eq!(slots.begin(&mut db, reader, deadline()).unwrap(), Ok(()));
            let event = exec(
                &mut slots,
                &mut db,
                root,
                &calendar,
                r#"INSERT INTO "calendar.event" (id, startsAt) VALUES ($1, $2) RETURNING id"#,
                vec![text(EVENT), text(DATE)],
            )
            .unwrap()
            .unwrap();
            assert_eq!(event.rows, [data::Row(vec![text(EVENT)])]);
            let link = event.rows.into_iter().next().unwrap().0;
            let item = exec(
                &mut slots,
                &mut db,
                root,
                &todo,
                r#"INSERT INTO "todo.todo" (id, dueTo, done, eventId) VALUES ($1, $2, false, $3) RETURNING id, dueTo, done, eventId"#,
                [vec![text(ITEM), text(DATE)], link].concat(),
            )
            .unwrap()
            .unwrap();
            assert_eq!(item.rows, expected_todo);
            let rows = exec(&mut slots, &mut db, root, &todo, join, vec![])
                .unwrap()
                .unwrap()
                .rows;
            assert_eq!(
                rows,
                [data::Row(vec![
                    text(ITEM),
                    text(EVENT),
                    text(DATE),
                    text(DATE),
                    data::Cell::Bool { value: false }
                ])]
            );
            assert_eq!(
                exec(&mut slots, &mut db, reader, &calendar, join, vec![])
                    .unwrap()
                    .unwrap()
                    .rows,
                []
            );
            assert_eq!(end(&mut slots, &mut db, root, commit).unwrap(), Ok(commit));
            assert_eq!(
                exec(&mut slots, &mut db, reader, &calendar, join, vec![])
                    .unwrap()
                    .unwrap()
                    .rows,
                []
            );
            assert_eq!(end(&mut slots, &mut db, reader, true).unwrap(), Ok(false));
            let counts = db.store.connection.query_row(
                r#"SELECT (SELECT count(*) FROM "todo.todo"), (SELECT count(*) FROM "calendar.event")"#,
                [], |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?))).unwrap();
            assert_eq!(counts, (i64::from(commit), i64::from(commit)));
        }
    }
    pool.close().unwrap();
    db.close().unwrap();
    let db = project.open();
    let result = db
        .store
        .connection
        .query_row(join, [], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, i64>(4)?,
            ))
        })
        .unwrap();
    assert_eq!(
        (
            result.0.as_str(),
            result.1.as_str(),
            result.2.as_str(),
            result.3.as_str(),
            result.4
        ),
        (ITEM, EVENT, DATE, DATE, 0)
    );
    db.close().unwrap();
}

const COUNTERS: &str = "SELECT CAST(changes() AS TEXT), CAST(last_insert_rowid() AS TEXT), \
    CAST(total_changes() AS TEXT)";

#[test]
fn counters_in_a_transaction_need_a_write_of_this_transaction() {
    let project = Project::new();
    let mut db = project.open();
    let calendar = owner(&mut db, "calendar", CALENDAR);
    let todo = owner(&mut db, "todo", TODO);
    let mut pool = Pool::open(&mut db).unwrap();
    let mut slots = pool.slots();
    let insert = format!(r#"INSERT INTO "calendar.event" VALUES ('{ITEM}', '{DATE}')"#);
    let nothing = r#"DELETE FROM "calendar.event" WHERE id = 'none'"#;
    // Each case begins on the connection that the case before it used.
    let cases: [(&[&str], bool); 4] = [
        // An error aborts the transaction, so each refusal ends its case.
        (&[nothing], true),
        (&[], false),
        (&[&insert], true),
        (&["SELECT total_changes()"], false),
    ];
    for (n, (first, allowed)) in (1..).zip(cases) {
        assert_eq!(slots.begin(&mut db, key(n), deadline()).unwrap(), Ok(()));
        for sql in first {
            let job = exec(&mut slots, &mut db, key(n), &calendar, sql, vec![]);
            assert!(job.unwrap().is_ok(), "{sql}");
        }
        // The write of the caller counts for a tool that joins the transaction.
        for sql in ["SELECT last_insert_rowid()", "SELECT changes()"] {
            let job = exec(&mut slots, &mut db, key(n), &todo, sql, vec![]);
            assert_eq!(job.unwrap().is_ok(), allowed, "case {n}: {sql}");
            if !allowed {
                break;
            }
        }
        if allowed {
            assert!(end(&mut slots, &mut db, key(n), false).unwrap().is_ok());
        }
    }
}

/// The values of `COUNTERS`, with total_changes() as a difference from the first.
fn differences(rows: &[[i64; 3]]) -> Vec<[i64; 3]> {
    rows.iter()
        .map(|[c, r, t]| [*c, *r, t.saturating_sub(rows[0][2])])
        .collect()
}

#[test]
fn a_transaction_counts_like_a_plain_connection_with_and_without_a_watch() {
    let row = |table: &str, n: u32| {
        format!(
            "INSERT INTO {table} (id, startsAt) VALUES ('00000000-0000-4000-8000-{n:012}', '{DATE}')"
        )
    };
    let statements = |table: &str| {
        vec![
            row(table, 1),
            COUNTERS.to_owned(),
            row(table, 2),
            row(table, 3),
            format!("UPDATE {table} SET startsAt = startsAt WHERE id = 'none'"),
            COUNTERS.to_owned(),
            format!("SELECT id FROM {table}"),
            format!("DELETE FROM {table} WHERE id > '00000000-0000-4000-8000-000000000001'"),
            COUNTERS.to_owned(),
        ]
    };
    let number = |text: &str| text.parse::<i64>().unwrap();
    let plain = rusqlite::Connection::open_in_memory().unwrap();
    plain
        .execute_batch("CREATE TABLE event (id TEXT PRIMARY KEY, startsAt TEXT); BEGIN")
        .unwrap();
    let mut expected = Vec::new();
    for sql in statements("event") {
        let mut prepared = plain.prepare(&sql).unwrap();
        let mut rows = prepared.raw_query();
        while let Some(row) = rows.next().unwrap() {
            if sql == COUNTERS {
                expected.push([0, 1, 2].map(|at| number(&row.get::<_, String>(at).unwrap())));
            }
        }
    }
    for watched in [false, true] {
        let project = Project::new();
        let mut db = project.open();
        let calendar = owner(&mut db, "calendar", CALENDAR);
        let mut registry = Registry::new(db.id());
        if watched {
            let events = sql::Statement {
                sql: r#"SELECT id FROM "calendar.event""#.to_owned(),
                params: Vec::new(),
            };
            let peer = crate::storage::watch::Peer::new(NonZeroU64::MIN);
            let Ok(_) = db.store.checked_transaction(
                rusqlite::TransactionBehavior::Deferred,
                OPERATION,
                |tx| {
                    let compiled = sql::compiled(tx);
                    Ok::<_, ()>(
                        registry
                            .watch(tx, &compiled, peer, &calendar, events)
                            .unwrap(),
                    )
                },
            ) else {
                panic!("cannot watch")
            };
        }
        let mut pool = Pool::open(&mut db).unwrap();
        let mut slots = pool.slots();
        assert_eq!(slots.begin(&mut db, key(1), deadline()).unwrap(), Ok(()));
        let mut found = Vec::new();
        for sql in statements(r#""calendar.event""#) {
            let counters = sql == COUNTERS;
            let statement = data::Statement {
                sql,
                params: Vec::new(),
            };
            let query = slots
                .execute(&mut db, &registry, key(1), &calendar, statement)
                .unwrap()
                .unwrap();
            if counters {
                found.push([0, 1, 2].map(|at| match &query.rows[0].0[at] {
                    data::Cell::Text { value } => number(value),
                    cell => panic!("{cell:?}"),
                }));
            }
        }
        assert_eq!(
            differences(&found),
            differences(&expected),
            "watch: {watched}"
        );
    }
}

#[test]
fn a_full_database_ends_the_transaction_and_keeps_the_connection() {
    let project = Project::new();
    let mut db = project.open();
    let calendar = owner(&mut db, "calendar", CALENDAR);
    let mut pool = Pool::open(&mut db).unwrap();
    let mut slots = pool.slots();
    let pages: i64 = db
        .store
        .connection
        .pragma_query_value(None, "page_count", |row| row.get(0))
        .unwrap();
    for slot in &slots.slots {
        slot.connection
            .pragma_update(None, "max_page_count", pages)
            .unwrap();
    }
    assert_eq!(slots.begin(&mut db, key(1), deadline()).unwrap(), Ok(()));
    let rows = r#"WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 500)
        INSERT INTO "calendar.event" SELECT gen_random_uuid(), $1 FROM c"#;
    let full = exec(
        &mut slots,
        &mut db,
        key(1),
        &calendar,
        rows,
        vec![text(DATE)],
    );
    assert_eq!(full.unwrap(), Err(Failure::Busy));
    let gone = exec(&mut slots, &mut db, key(1), &calendar, "SELECT 1", vec![]);
    assert_eq!(gone.unwrap(), Err(Failure::Refused));
    assert_eq!(slots.begin(&mut db, key(2), deadline()).unwrap(), Ok(()));
    let insert = r#"INSERT INTO "calendar.event" (id, startsAt) VALUES ($1, $2)"#;
    let params = vec![text(ITEM), text(DATE)];
    exec(&mut slots, &mut db, key(2), &calendar, insert, params)
        .unwrap()
        .unwrap();
    assert!(end(&mut slots, &mut db, key(2), true).unwrap().is_ok());
}

#[test]
fn begin_does_not_pin_a_snapshot_and_contended_writer_releases_slot() {
    let project = Project::new();
    let mut db = project.open();
    let calendar = owner(&mut db, "calendar", CALENDAR);
    let mut pool = Pool::open(&mut db).unwrap();
    let mut slots = pool.slots();
    let insert = r#"INSERT INTO "calendar.event" (id, startsAt) VALUES ($1, $2)"#;
    assert_eq!(slots.begin(&mut db, key(1), deadline()).unwrap(), Ok(()));
    assert_eq!(slots.begin(&mut db, key(2), deadline()).unwrap(), Ok(()));
    exec(
        &mut slots,
        &mut db,
        key(2),
        &calendar,
        insert,
        vec![text(EVENT), text(DATE)],
    )
    .unwrap()
    .unwrap();
    assert_eq!(end(&mut slots, &mut db, key(2), true).unwrap(), Ok(true));
    assert_eq!(
        exec(
            &mut slots,
            &mut db,
            key(1),
            &calendar,
            r#"SELECT id FROM "calendar.event""#,
            vec![]
        )
        .unwrap()
        .unwrap()
        .rows,
        [data::Row(vec![text(EVENT)])]
    );
    exec(
        &mut slots,
        &mut db,
        key(1),
        &calendar,
        insert,
        vec![text(ITEM), text(DATE)],
    )
    .unwrap()
    .unwrap();
    assert_eq!(
        slots
            .begin(
                &mut db,
                key(3),
                crate::ipc::until(Duration::from_millis(250)).unwrap()
            )
            .unwrap(),
        Ok(())
    );
    assert_eq!(
        exec(
            &mut slots,
            &mut db,
            key(3),
            &calendar,
            insert,
            vec![text(ITEM), text(DATE)]
        )
        .unwrap(),
        Err(Failure::Busy)
    );
    assert_eq!(
        end(&mut slots, &mut db, key(3), true).unwrap(),
        Err(Failure::Refused)
    );
    assert_eq!(end(&mut slots, &mut db, key(1), false).unwrap(), Ok(false));
    assert_eq!(slots.begin(&mut db, key(4), deadline()).unwrap(), Ok(()));
    exec(
        &mut slots,
        &mut db,
        key(4),
        &calendar,
        insert,
        vec![text(ITEM), text(DATE)],
    )
    .unwrap()
    .unwrap();
    assert_eq!(end(&mut slots, &mut db, key(4), true).unwrap(), Ok(true));
}

#[test]
fn capacity_expiry_and_shutdown() {
    let project = Project::new();
    let mut db = project.open();
    let calendar = owner(&mut db, "calendar", CALENDAR);
    let mut pool = Pool::open(&mut db).unwrap();
    {
        let mut slots = pool.slots();
        let early = crate::ipc::until(Duration::from_secs(10)).unwrap();
        assert_eq!(slots.begin(&mut db, key(1), early).unwrap(), Ok(()));
        for n in 2..=8 {
            assert_eq!(slots.begin(&mut db, key(n), deadline()).unwrap(), Ok(()));
        }
        assert_eq!(
            slots.begin(&mut db, key(9), deadline()).unwrap(),
            Err(Failure::Busy)
        );
        assert_eq!(slots.next_deadline(), Some(early));
        slots.expire(early).unwrap();
        assert_eq!(end(&mut slots, &mut db, key(1), false).unwrap(), Ok(false));
        assert_eq!(
            end(&mut slots, &mut db, key(1), true).unwrap(),
            Err(Failure::Refused)
        );
        assert_eq!(slots.begin(&mut db, key(9), deadline()).unwrap(), Ok(()));
        exec(
            &mut slots,
            &mut db,
            key(9),
            &calendar,
            r#"INSERT INTO "calendar.event" (id, startsAt) VALUES ($1, $2)"#,
            vec![text(EVENT), text(DATE)],
        )
        .unwrap()
        .unwrap();
        slots.abort_all().unwrap();
        assert_eq!(slots.next_deadline(), None);
    }
    pool.close().unwrap();
    db.close().unwrap();
    let db = project.open();
    assert_eq!(
        db.store
            .connection
            .query_row(r#"SELECT count(*) FROM "calendar.event""#, [], |row| row
                .get::<_, i64>(0))
            .unwrap(),
        0
    );
    db.close().unwrap();
}

#[test]
fn statement_and_actor_errors_abort_the_whole_transaction() {
    let project = Project::new();
    let mut db = project.open();
    let calendar = owner(&mut db, "calendar", CALENDAR);
    let mut impostor = calendar.clone();
    impostor.id = EVENT.to_owned().try_into().unwrap();
    let mut pool = Pool::open(&mut db).unwrap();
    let mut slots = pool.slots();
    let insert = r#"INSERT INTO "calendar.event" (id, startsAt) VALUES ($1, $2)"#;
    for (n, actor, sql, params, failure) in [
        (1, &calendar, "SELEC broken", vec![], Failure::Invalid),
        (
            2,
            &calendar,
            r#"INSERT INTO "calendar.event" (id, startsAt) VALUES ($1, $2) RETURNING x'01'"#,
            vec![text(ITEM), text(DATE)],
            Failure::Invalid,
        ),
        (
            3,
            &calendar,
            insert,
            vec![text(EVENT), text(DATE)],
            Failure::Conflict,
        ),
        (4, &impostor, "SELECT 1", vec![], Failure::Refused),
        (
            5,
            &calendar,
            r#"UPDATE "calendar.event" SET id = $1 WHERE id = $2 RETURNING id"#,
            vec![text("not-a-uuid"), text(EVENT)],
            Failure::Conflict,
        ),
    ] {
        assert_eq!(slots.begin(&mut db, key(n), deadline()).unwrap(), Ok(()));
        exec(
            &mut slots,
            &mut db,
            key(n),
            &calendar,
            insert,
            vec![text(EVENT), text(DATE)],
        )
        .unwrap()
        .unwrap();
        assert_eq!(
            exec(&mut slots, &mut db, key(n), actor, sql, params).unwrap(),
            Err(failure)
        );
        assert_eq!(
            end(&mut slots, &mut db, key(n), true).unwrap(),
            Err(Failure::Refused)
        );
    }
    assert_eq!(
        db.store
            .connection
            .query_row(r#"SELECT count(*) FROM "calendar.event""#, [], |row| row
                .get::<_, i64>(0))
            .unwrap(),
        0
    );
}

#[test]
fn interrupted_verification_rolls_back_only_the_affected_key() {
    let project = Project::new();
    let mut db = project.open();
    let calendar = owner(&mut db, "calendar", CALENDAR);
    let mut pool = Pool::open(&mut db).unwrap();
    let mut slots = pool.slots();
    let affected = key(1);
    let other = key(2);
    assert_eq!(slots.begin(&mut db, affected, deadline()).unwrap(), Ok(()));
    assert_eq!(slots.begin(&mut db, other, deadline()).unwrap(), Ok(()));
    exec(
        &mut slots,
        &mut db,
        affected,
        &calendar,
        r#"INSERT INTO "calendar.event" (id, startsAt) VALUES ($1, $2)"#,
        vec![text(EVENT), text(DATE)],
    )
    .unwrap()
    .unwrap();

    let slot = slots
        .slots
        .iter_mut()
        .find(|slot| slot.matches(affected))
        .unwrap();
    let active = slot.active.as_ref().unwrap();
    slot.connection.progress_handler(1, Some(|| true)).unwrap();
    let schema = db.store.schema.transaction();
    let result = convert(job::verify(&active.tx, &schema, db.id(), Some(&calendar)).map(drop));
    slot.connection
        .progress_handler(0, None::<fn() -> bool>)
        .unwrap();
    assert_eq!(
        complete(&mut db, slot, slots.poisoned, result, false).unwrap(),
        Err(Failure::Refused)
    );
    assert_eq!(
        end(&mut slots, &mut db, affected, false).unwrap(),
        Ok(false)
    );
    assert_eq!(
        end(&mut slots, &mut db, affected, false).unwrap(),
        Ok(false)
    );
    let rows = exec(
        &mut slots,
        &mut db,
        other,
        &calendar,
        r#"SELECT id FROM "calendar.event""#,
        vec![],
    )
    .unwrap()
    .unwrap()
    .rows;
    assert_eq!(rows, []);
    assert_eq!(end(&mut slots, &mut db, other, true).unwrap(), Ok(false));
}

#[test]
fn duplicate_begin_aborts_the_key() {
    let project = Project::new();
    let mut db = project.open();
    let mut pool = Pool::open(&mut db).unwrap();
    let mut slots = pool.slots();
    assert_eq!(slots.begin(&mut db, key(1), deadline()).unwrap(), Ok(()));
    assert_eq!(
        slots.begin(&mut db, key(1), deadline()).unwrap_err().kind(),
        io::ErrorKind::InvalidData
    );
    assert_eq!(slots.next_deadline(), None);
}

#[test]
fn pool_retains_owner_lock_and_prevents_primary_checkpoint() {
    let project = Project::new();
    let mut db = project.open();
    let id = db.id();
    let duplicate = db.store.files.directory.0.try_clone().unwrap();
    let pool = Pool::open(&mut db).unwrap();
    assert_eq!(
        Pool::open(&mut db).unwrap_err().kind(),
        io::ErrorKind::WouldBlock
    );
    assert_eq!(db.close().unwrap_err().kind(), io::ErrorKind::WouldBlock);
    assert_eq!(
        Database::open(&project.target()).unwrap_err().kind(),
        io::ErrorKind::WouldBlock
    );
    pool.close().unwrap();
    let db = project.open();
    assert_eq!(db.id(), id);
    drop(duplicate);
    db.close().unwrap();
}

#[test]
fn wrong_owner_and_replaced_path_are_fatal() {
    let project = Project::new();
    let mut db = project.open();
    let other = Project::new();
    let mut other_db = other.open();
    let mut pool = Pool::open(&mut db).unwrap();
    assert_eq!(
        pool.slots()
            .begin(&mut other_db, key(1), deadline())
            .unwrap_err()
            .kind(),
        io::ErrorKind::InvalidData
    );
    pool.close().unwrap();
    let mut pool = Pool::open(&mut db).unwrap();
    let mut slots = pool.slots();
    assert_eq!(slots.begin(&mut db, key(1), deadline()).unwrap(), Ok(()));
    fs::rename(project.state().join("db"), project.state().join("old-db")).unwrap();
    assert_eq!(
        end(&mut slots, &mut db, key(1), true).unwrap_err().kind(),
        io::ErrorKind::InvalidData
    );
    assert_eq!(slots.next_deadline(), None);
}

mod live {
    use ko_wire::protocol::tools::data::{Outcome, Row};

    use super::*;
    use crate::storage::{
        sql::{CapturePlan, Observer, Write},
        tests::workloads::consumer::Consumer,
        watch::{Next, Peer, WatchPlan},
    };

    const EVENTS: &str = r#"SELECT id, startsAt FROM "calendar.event" ORDER BY id"#;
    const IDS: &str = r#"SELECT id FROM "calendar.event" ORDER BY id"#;
    const COUNT: &str = r#"SELECT count(*) AS n FROM "calendar.event""#;
    const INSERT: &str = r#"INSERT INTO "calendar.event" (id, startsAt) VALUES ($1, $2)"#;
    const LATER: &str = "2026-08-01T10:00:00Z";

    fn peer() -> Peer {
        Peer::new(NonZeroU64::MIN)
    }

    fn id(n: u32) -> data::Cell {
        text(&format!("00000000-0000-4000-8000-{n:012}"))
    }

    #[derive(Debug)]
    struct Fixture {
        db: Database,
        todo: Service,
        calendar: Service,
        registry: Registry,
        _project: Project,
    }

    #[derive(Debug)]
    struct View {
        sql: &'static str,
        client: Consumer,
    }

    impl Fixture {
        fn new() -> (Self, Pool) {
            let project = Project::new();
            let mut db = project.open();
            let todo = owner(&mut db, "todo", TODO);
            let calendar = owner(&mut db, "calendar", CALENDAR);
            let registry = Registry::new(db.id());
            let pool = Pool::open(&mut db).unwrap();
            let fixture = Self {
                db,
                todo,
                calendar,
                registry,
                _project: project,
            };
            (fixture, pool)
        }

        fn begin(&mut self, slots: &mut Slots<'_>, n: u64) {
            assert_eq!(
                slots.begin(&mut self.db, key(n), deadline()).unwrap(),
                Ok(())
            );
        }

        fn run(
            &mut self,
            slots: &mut Slots<'_>,
            n: u64,
            sql: &str,
            params: Vec<data::Cell>,
        ) -> Result<Vec<Row>, Failure> {
            let actor = if sql.contains(r#"INTO "todo."#) {
                &self.todo
            } else {
                &self.calendar
            };
            let statement = data::Statement {
                sql: sql.to_owned(),
                params,
            };
            slots
                .execute(&mut self.db, &self.registry, key(n), actor, statement)
                .unwrap()
                .map(|query| query.rows)
        }

        fn end(&mut self, slots: &mut Slots<'_>, n: u64, commit: bool) {
            let result = slots
                .end(&mut self.db, &mut self.registry, key(n), commit)
                .unwrap();
            assert!(result.is_ok(), "{result:?}");
        }

        fn transact(&mut self, slots: &mut Slots<'_>, writes: &[(&str, Vec<data::Cell>)]) {
            self.begin(slots, 1);
            for (sql, params) in writes {
                self.run(slots, 1, sql, params.clone()).unwrap();
            }
            self.end(slots, 1, true);
        }

        fn primary(&mut self, sql: &str, params: Vec<data::Cell>) {
            let statement = sql::Statement::try_from(data::Statement {
                sql: sql.to_owned(),
                params,
            })
            .unwrap();
            let Ok(write) = self.db.sealed_write(
                OPERATION,
                &self.calendar,
                &mut self.registry,
                (CapturePlan::default(), Some(Write::One(&statement))),
                Observer::OFF,
                |_| Ok::<_, ()>(()),
            ) else {
                panic!("primary write failed: {sql}")
            };
            if let Some((changes, _charge)) = write.capture {
                self.registry.commit(changes);
            }
        }

        fn watch(&mut self, sql: &'static str) -> View {
            let statement = sql::Statement {
                sql: sql.to_owned(),
                params: Vec::new(),
            };
            let (registry, actor) = (&mut self.registry, &self.calendar);
            let Ok(reset) =
                self.db
                    .store
                    .checked_transaction(TransactionBehavior::Deferred, OPERATION, |tx| {
                        Ok::<_, ()>(
                            registry
                                .watch(tx, &sql::compiled(tx), peer(), actor, statement)
                                .unwrap(),
                        )
                    })
            else {
                panic!("cannot watch {sql}")
            };
            let view = View {
                sql,
                client: Consumer::new(reset),
            };
            assert_eq!(self.plan(&view), WatchPlan::Incremental, "{sql}");
            view
        }

        fn plan(&self, view: &View) -> WatchPlan {
            self.registry.plan(peer(), view.client.watch).unwrap()
        }

        fn dirty(&self, view: &View) -> bool {
            self.registry
                .needs_refresh(peer(), view.client.watch, Some(view.client.version))
                .unwrap()
        }

        fn refresh(&mut self, view: &mut View) -> Outcome {
            let statement = sql::Statement {
                sql: view.sql.to_owned(),
                params: Vec::new(),
            };
            let (registry, client) = (&mut self.registry, &view.client);
            let Ok((outcome, expected)) =
                self.db
                    .store
                    .checked_transaction(TransactionBehavior::Deferred, OPERATION, |tx| {
                        let next = registry
                            .next(
                                tx,
                                &sql::compiled(tx),
                                peer(),
                                client.watch,
                                Some(client.version),
                            )
                            .unwrap();
                        let outcome = match next {
                            Next::Ready(outcome) => outcome,
                            Next::Current(version) => Outcome::Idle {
                                watch: client.watch,
                                version,
                            },
                        };
                        let rows = sql::execute(tx, &statement, sql::Mode::Watch)?;
                        Ok::<_, rusqlite::Error>((
                            outcome,
                            data::Query::try_from(rows).unwrap().rows,
                        ))
                    })
            else {
                panic!("cannot read {}", view.sql)
            };
            view.client.deliver(outcome.clone()).unwrap();
            assert_eq!(view.client.rows(), expected, "{}", view.sql);
            outcome
        }

        /// A refresh which applies the captured changes. Returns the rows and probes used.
        fn patched(&mut self, view: &mut View) -> (u64, u64) {
            let before = self.registry.stats();
            let outcome = self.refresh(view);
            let after = self.registry.stats();
            assert!(matches!(outcome, Outcome::Patch { .. }), "{outcome:?}");
            assert_eq!(self.plan(view), WatchPlan::Incremental);
            assert_eq!(
                (after.reseeds, after.sqlite_queries, after.resets),
                (before.reseeds, before.sqlite_queries, before.resets)
            );
            (
                after.direct_rows.saturating_sub(before.direct_rows),
                after.key_probes.saturating_sub(before.key_probes),
            )
        }
    }

    #[test]
    fn commit_patches_live_watches() {
        let (mut f, mut pool) = Fixture::new();
        let mut slots = pool.slots();
        let mut events = f.watch(EVENTS);
        f.transact(
            &mut slots,
            &[
                (INSERT, vec![id(1), text(DATE)]),
                (INSERT, vec![id(2), text(DATE)]),
                (INSERT, vec![id(3), text(DATE)]),
            ],
        );
        assert_eq!(f.patched(&mut events), (3, 0));
        f.transact(
            &mut slots,
            &[
                (
                    r#"UPDATE "calendar.event" SET startsAt = $1 WHERE id = $2"#,
                    vec![text(LATER), id(1)],
                ),
                (r#"DELETE FROM "calendar.event" WHERE id = $1"#, vec![id(2)]),
                (INSERT, vec![id(4), text(DATE)]),
            ],
        );
        assert_eq!(f.patched(&mut events), (3, 0));
    }

    #[test]
    fn two_actors_in_one_transaction_patch_a_join() {
        let (mut f, mut pool) = Fixture::new();
        let mut slots = pool.slots();
        let mut join = f.watch(
            r#"SELECT todo.id, event.id AS event_id, event.startsAt, todo.done FROM "todo.todo" AS todo JOIN "calendar.event" AS event ON todo.eventId = event.id ORDER BY todo.id, event.id"#,
        );
        f.transact(
            &mut slots,
            &[
                (INSERT, vec![id(2), text(DATE)]),
                (
                    r#"INSERT INTO "todo.todo" (id, dueTo, done, eventId) VALUES ($1, $2, false, $3)"#,
                    vec![id(1), text(DATE), id(2)],
                ),
            ],
        );
        assert_eq!(f.patched(&mut join).1, 0);
        assert_eq!(join.client.rows().len(), 1);
    }

    #[test]
    fn abandoned_transactions_publish_nothing() {
        let (mut f, mut pool) = Fixture::new();
        let mut slots = pool.slots();
        let mut events = f.watch(EVENTS);
        let version = events.client.version;

        f.begin(&mut slots, 1);
        f.run(&mut slots, 1, INSERT, vec![id(1), text(DATE)])
            .unwrap();
        f.end(&mut slots, 1, false);

        f.begin(&mut slots, 1);
        f.run(&mut slots, 1, INSERT, vec![id(1), text(DATE)])
            .unwrap();
        assert_eq!(
            f.run(&mut slots, 1, INSERT, vec![id(1), text(DATE)]),
            Err(Failure::Conflict)
        );

        let early = crate::ipc::until(Duration::from_secs(10)).unwrap();
        assert_eq!(slots.begin(&mut f.db, key(1), early).unwrap(), Ok(()));
        f.run(&mut slots, 1, INSERT, vec![id(1), text(DATE)])
            .unwrap();
        slots.expire(early).unwrap();

        assert!(!f.dirty(&events));
        assert!(matches!(f.refresh(&mut events), Outcome::Idle { .. }));
        assert_eq!(events.client.version, version);
        // The same connection, with the installation which the rollbacks left.
        f.transact(&mut slots, &[(INSERT, vec![id(2), text(DATE)])]);
        assert_eq!(f.patched(&mut events), (1, 0));
        f.begin(&mut slots, 1);
        f.run(&mut slots, 1, IDS, vec![]).unwrap();
        f.end(&mut slots, 1, true);
        assert!(!f.dirty(&events));
    }

    #[test]
    fn repeated_and_moved_keys_reach_their_final_state() {
        let (mut f, mut pool) = Fixture::new();
        let mut slots = pool.slots();
        f.transact(
            &mut slots,
            &[
                (INSERT, vec![id(1), text(DATE)]),
                (INSERT, vec![id(2), text(DATE)]),
                (INSERT, vec![id(3), text(DATE)]),
            ],
        );
        let mut events = f.watch(EVENTS);
        let update = r#"UPDATE "calendar.event" SET startsAt = $1 WHERE id = $2"#;
        f.transact(
            &mut slots,
            &[
                (update, vec![text(DATE), id(1)]),
                (update, vec![text(LATER), id(1)]),
                (r#"DELETE FROM "calendar.event" WHERE id = $1"#, vec![id(2)]),
                (INSERT, vec![id(2), text(LATER)]),
                (
                    r#"UPDATE "calendar.event" SET id = $1 WHERE id = $2"#,
                    vec![id(4), id(3)],
                ),
            ],
        );
        assert_eq!(f.patched(&mut events).1, 0);
        assert_eq!(events.client.rows().len(), 3);
    }

    #[test]
    fn watches_which_open_during_a_transaction_see_the_commit() {
        let (mut f, mut pool) = Fixture::new();
        let mut slots = pool.slots();

        f.begin(&mut slots, 1);
        f.run(&mut slots, 1, IDS, vec![]).unwrap();
        let mut before = f.watch(EVENTS);
        f.run(&mut slots, 1, INSERT, vec![id(1), text(DATE)])
            .unwrap();
        f.end(&mut slots, 1, true);
        assert_eq!(f.patched(&mut before), (1, 0));
        f.registry.retire_peer(peer());

        f.begin(&mut slots, 1);
        f.run(&mut slots, 1, INSERT, vec![id(2), text(DATE)])
            .unwrap();
        let mut after = f.watch(EVENTS);
        assert_eq!(after.client.rows().len(), 1);
        f.end(&mut slots, 1, true);
        assert!(f.dirty(&after));
        f.refresh(&mut after);
        assert_eq!(after.client.rows().len(), 2);
    }

    #[test]
    fn a_wider_projection_probes_the_keys_of_a_pinned_capture() {
        let (mut f, mut pool) = Fixture::new();
        let mut slots = pool.slots();
        let mut ids = f.watch(IDS);
        f.begin(&mut slots, 1);
        f.run(&mut slots, 1, INSERT, vec![id(1), text(DATE)])
            .unwrap();
        let mut events = f.watch(EVENTS);
        f.run(&mut slots, 1, INSERT, vec![id(2), text(LATER)])
            .unwrap();
        f.end(&mut slots, 1, true);
        assert_eq!(f.patched(&mut ids), (2, 0));
        let (_, probes) = f.patched(&mut events);
        assert_eq!(probes, 2);
        assert_eq!(events.client.rows().len(), 2);
    }

    #[test]
    fn the_mutation_limit_covers_the_whole_transaction() {
        let (mut f, mut pool) = Fixture::new();
        let mut slots = pool.slots();
        let mut count = f.watch(COUNT);
        let values = |n| {
            (0..n)
                .map(|i| format!("({i})"))
                .collect::<Vec<_>>()
                .join(",")
        };
        let insert = format!(
            r#"INSERT INTO "calendar.event" (id, startsAt)
            SELECT gen_random_uuid(), $1 FROM (VALUES {}) AS a, (VALUES {}) AS b"#,
            values(100),
            values(60)
        );
        let before = f.registry.stats();
        f.transact(
            &mut slots,
            &[(&insert, vec![text(DATE)]), (&insert, vec![text(DATE)])],
        );
        f.refresh(&mut count);
        assert_eq!(f.registry.stats().reseeds, before.reseeds.saturating_add(1));
        assert_eq!(
            count.client.rows(),
            [Row(vec![data::Cell::Integer {
                value: "12000".to_owned().try_into().unwrap()
            }])]
        );
    }

    #[test]
    fn pool_and_primary_commits_on_one_row_keep_commit_order() {
        let (mut f, mut pool) = Fixture::new();
        let mut slots = pool.slots();
        let mut events = f.watch(EVENTS);
        let update = r#"UPDATE "calendar.event" SET startsAt = $1 WHERE id = $2"#;
        let date = |day: u32| text(&format!("2026-09-{day:02}T10:00:00Z"));
        f.primary(INSERT, vec![id(1), date(1)]);
        f.begin(&mut slots, 1);
        f.primary(update, vec![date(2), id(1)]);
        f.run(&mut slots, 1, update, vec![date(3), id(1)]).unwrap();
        f.end(&mut slots, 1, true);
        f.primary(update, vec![date(4), id(1)]);
        assert_eq!(f.patched(&mut events).1, 0);
        f.primary(update, vec![date(5), id(1)]);
        f.transact(&mut slots, &[(update, vec![date(6), id(1)])]);
        assert_eq!(f.patched(&mut events).1, 0);
        assert_eq!(events.client.rows()[0].0[1], text("2026-09-06T10:00:00Z"));
    }

    fn define_extra(f: &mut Fixture) {
        let definition = decode(
            br#"{"name":"extra","schema":{"type":"object","additionalProperties":false,
            "properties":{"id":{"type":"string","format":"uuid"}},"required":["id"]}}"#,
        )
        .unwrap();
        let actor = &f.calendar;
        f.db.store
            .transaction(OPERATION, |tx| sql::define(tx, actor, &definition))
            .unwrap();
        f.registry.invalidate();
    }

    #[test]
    fn a_real_column_is_patched_after_an_explicit_transaction() {
        const WRITE: &str = r#"INSERT INTO "calendar.reading" (id, x) VALUES ($1, $2)"#;
        let real = |x: f64| data::Cell::try_from(&crate::storage::sql::Scalar::Real(x)).unwrap();
        let (mut f, mut pool) = Fixture::new();
        let definition = decode(
            br#"{"name":"reading","schema":{"type":"object","additionalProperties":false,
            "properties":{"id":{"type":"string","format":"uuid"},"x":{"type":"number"}},
            "required":["id","x"]}}"#,
        )
        .unwrap();
        let actor = &f.calendar;
        f.db.store
            .transaction(OPERATION, |tx| sql::define(tx, actor, &definition))
            .unwrap();
        f.registry.invalidate();
        let mut slots = pool.slots();
        f.transact(
            &mut slots,
            &[
                (WRITE, vec![id(1), real(1.0)]),
                (WRITE, vec![id(2), real(2.5)]),
            ],
        );
        let mut sums = f.watch(r#"SELECT sum(x) AS s, avg(x) AS a FROM "calendar.reading""#);
        let mut high = f.watch(r#"SELECT id, x FROM "calendar.reading" WHERE x > 1.5 ORDER BY id"#);
        f.transact(
            &mut slots,
            &[
                (WRITE, vec![id(3), real(4.0)]),
                (
                    r#"UPDATE "calendar.reading" SET x = $1 WHERE id = $2"#,
                    vec![real(8.0), id(1)],
                ),
                (
                    r#"DELETE FROM "calendar.reading" WHERE id = $1"#,
                    vec![id(2)],
                ),
            ],
        );
        assert_eq!(f.patched(&mut sums), (3, 0));
        assert_eq!(f.patched(&mut high), (3, 0));
    }

    const EXTRA: &str = r#"SELECT id FROM "calendar.extra" ORDER BY id"#;

    #[test]
    fn an_old_snapshot_ignores_a_table_defined_after_it() {
        let (mut f, mut pool) = Fixture::new();
        let mut slots = pool.slots();
        for key in [1, 2] {
            f.begin(&mut slots, key);
            f.run(&mut slots, key, IDS, vec![]).unwrap();
        }
        define_extra(&mut f);
        let _extra = f.watch(EXTRA);
        assert_eq!(f.run(&mut slots, 1, IDS, vec![]), Ok(vec![]));
        f.end(&mut slots, 1, true);
        assert!(f.run(&mut slots, 2, EXTRA, vec![]).is_err());
    }

    #[test]
    fn a_define_between_transactions_replaces_the_installation() {
        let (mut f, mut pool) = Fixture::new();
        let mut slots = pool.slots();
        let mut events = f.watch(EVENTS);
        f.transact(&mut slots, &[(INSERT, vec![id(1), text(DATE)])]);
        assert_eq!(f.patched(&mut events), (1, 0));
        define_extra(&mut f);
        let mut extra = f.watch(EXTRA);
        f.refresh(&mut events);
        f.transact(
            &mut slots,
            &[
                (
                    r#"INSERT INTO "calendar.extra" (id) VALUES ($1)"#,
                    vec![id(7)],
                ),
                (INSERT, vec![id(2), text(DATE)]),
            ],
        );
        assert_eq!(f.patched(&mut extra), (1, 0));
        assert_eq!(f.patched(&mut events), (1, 0));
    }

    const TODOS: &str = r#"SELECT id, done FROM "todo.todo" ORDER BY id"#;
    const TODO_INSERT: &str =
        r#"INSERT INTO "todo.todo" (id, dueTo, done, eventId) VALUES ($1, $2, false, $3)"#;

    #[test]
    fn a_watch_on_an_unwatched_table_opens_during_a_capture() {
        let (mut f, mut pool) = Fixture::new();
        let mut slots = pool.slots();
        let _todos = f.watch(TODOS);
        f.begin(&mut slots, 1);
        f.run(&mut slots, 1, INSERT, vec![id(1), text(DATE)])
            .unwrap();
        let mut events = f.watch(EVENTS);
        f.end(&mut slots, 1, true);
        f.patched(&mut events);
        assert_eq!(events.client.rows().len(), 1);
    }

    #[test]
    fn a_watch_which_replaces_all_others_during_a_capture_sees_the_commit() {
        let (mut f, mut pool) = Fixture::new();
        let mut slots = pool.slots();
        let _todos = f.watch(TODOS);
        f.begin(&mut slots, 1);
        f.run(&mut slots, 1, INSERT, vec![id(1), text(DATE)])
            .unwrap();
        f.registry.retire_peer(peer());
        let mut events = f.watch(EVENTS);
        f.end(&mut slots, 1, true);
        f.patched(&mut events);
        assert_eq!(events.client.rows().len(), 1);
    }

    #[test]
    fn a_write_without_a_capture_starts_none_later() {
        for (sql, params) in [
            (INSERT, vec![id(2), text(DATE)]),
            (TODO_INSERT, vec![id(3), text(DATE), id(1)]),
        ] {
            let (mut f, mut pool) = Fixture::new();
            let mut slots = pool.slots();
            f.begin(&mut slots, 1);
            f.run(&mut slots, 1, INSERT, vec![id(1), text(DATE)])
                .unwrap();
            let mut events = f.watch(EVENTS);
            f.run(&mut slots, 1, sql, params).unwrap();
            let slot = slots
                .slots
                .iter()
                .find(|slot| slot.matches(key(1)))
                .unwrap();
            let triggers: u32 = slot
                .connection
                .query_row("SELECT count(*) FROM temp.sqlite_schema", [], |row| {
                    row.get(0)
                })
                .unwrap();
            assert_eq!(triggers, 0);
            let before = f.registry.stats();
            f.end(&mut slots, 1, true);
            assert!(f.dirty(&events));
            f.refresh(&mut events);
            assert_eq!(f.registry.stats().reseeds, before.reseeds.saturating_add(1));
        }
    }

    #[test]
    fn a_define_before_the_first_statement_is_part_of_its_snapshot() {
        let (mut f, mut pool) = Fixture::new();
        let mut slots = pool.slots();
        f.begin(&mut slots, 1);
        define_extra(&mut f);
        let mut extra = f.watch(EXTRA);
        let insert = r#"INSERT INTO "calendar.extra" (id) VALUES ($1)"#;
        f.run(&mut slots, 1, insert, vec![id(7)]).unwrap();
        f.end(&mut slots, 1, true);
        assert_eq!(f.patched(&mut extra), (1, 0));
    }

    #[test]
    fn a_define_after_the_first_read_refuses_the_write() {
        let (mut f, mut pool) = Fixture::new();
        let mut slots = pool.slots();
        f.begin(&mut slots, 1);
        f.run(&mut slots, 1, IDS, vec![]).unwrap();
        define_extra(&mut f);
        let events = f.watch(EVENTS);
        assert_eq!(
            f.run(&mut slots, 1, INSERT, vec![id(1), text(DATE)]),
            Err(Failure::Busy)
        );
        assert_eq!(slots.next_deadline(), None);
        assert!(!f.dirty(&events));
    }

    #[test]
    fn failed_statements_close_the_slot_and_publish_nothing() {
        let (mut f, mut pool) = Fixture::new();
        let mut slots = pool.slots();
        f.transact(&mut slots, &[(INSERT, vec![id(1), text(DATE)])]);
        let mut events = f.watch(EVENTS);
        for (sql, params, failure) in [
            (
                r#"INSERT OR FAIL INTO "calendar.event" (id, startsAt) VALUES ($1, $3), ($2, $3)"#,
                vec![id(2), id(1), text(DATE)],
                Failure::Conflict,
            ),
            (
                r#"INSERT INTO "calendar.event" (id, startsAt) VALUES ($1, $2) RETURNING x'01'"#,
                vec![id(2), text(DATE)],
                Failure::Invalid,
            ),
        ] {
            f.begin(&mut slots, 1);
            f.run(&mut slots, 1, INSERT, vec![id(3), text(DATE)])
                .unwrap();
            assert_eq!(f.run(&mut slots, 1, sql, params), Err(failure));
            assert_eq!(slots.next_deadline(), None);
            assert!(!f.dirty(&events), "{sql}");
        }
        f.transact(&mut slots, &[(INSERT, vec![id(4), text(DATE)])]);
        assert_eq!(f.patched(&mut events), (1, 0));
    }

    #[test]
    fn savepoints_are_refused_and_abort_the_transaction() {
        let (mut f, mut pool) = Fixture::new();
        let mut slots = pool.slots();
        let events = f.watch(EVENTS);
        for sql in ["SAVEPOINT nested", "ROLLBACK TO nested", "RELEASE nested"] {
            f.begin(&mut slots, 1);
            f.run(&mut slots, 1, INSERT, vec![id(1), text(DATE)])
                .unwrap();
            assert_eq!(
                f.run(&mut slots, 1, sql, vec![]),
                Err(Failure::Refused),
                "{sql}"
            );
            assert_eq!(slots.next_deadline(), None);
            assert!(!f.dirty(&events), "{sql}");
        }
    }

    #[test]
    fn a_replace_which_deletes_two_rows_patches_them() {
        let (mut f, mut pool) = Fixture::new();
        let mut slots = pool.slots();
        f.transact(
            &mut slots,
            &[
                (INSERT, vec![id(1), text(DATE)]),
                (INSERT, vec![id(2), text(DATE)]),
            ],
        );
        let mut events = f.watch(EVENTS);
        f.transact(
            &mut slots,
            &[(
                r#"INSERT OR REPLACE INTO "calendar.event" (id, startsAt) VALUES ($1, $3), ($2, $3)"#,
                vec![id(1), id(2), text(LATER)],
            )],
        );
        assert_eq!(f.patched(&mut events).1, 0);
        assert_eq!(events.client.rows().len(), 2);
    }

    #[test]
    fn values_over_the_dirty_image_budget_probe_their_keys() {
        let (mut f, mut pool) = Fixture::new();
        let definition = decode(
            br#"{"name":"note","schema":{"type":"object","additionalProperties":false,
            "properties":{"id":{"type":"string","format":"uuid"},"body":{"type":"string"}},
            "required":["id","body"]}}"#,
        )
        .unwrap();
        let actor = &f.calendar;
        f.db.store
            .transaction(OPERATION, |tx| sql::define(tx, actor, &definition))
            .unwrap();
        let mut slots = pool.slots();
        let mut count =
            f.watch(r#"SELECT count(*) AS n FROM "calendar.note" WHERE body != 'none'"#);
        let insert = r#"INSERT INTO "calendar.note" (id, body)
            SELECT gen_random_uuid(), $1 FROM (VALUES (0),(1),(2),(3),(4),(5),(6),(7),(8),(9))"#;
        let body = text(&"x".repeat(512 * 1024));
        let before = f.registry.stats();
        f.transact(
            &mut slots,
            &[(insert, vec![body.clone()]), (insert, vec![body])],
        );
        f.refresh(&mut count);
        let after = f.registry.stats();
        // The dirty keys hold 1 MiB of images: one value fits.
        assert_eq!(after.key_probes.saturating_sub(before.key_probes), 19);
        assert_eq!(after.reseeds, before.reseeds);
        assert_eq!(f.plan(&count), WatchPlan::Incremental);
    }

    #[test]
    fn dropped_slots_leave_the_connections_ready_to_capture() {
        let (mut f, mut pool) = Fixture::new();
        let mut events = f.watch(EVENTS);
        let mut slots = pool.slots();
        f.begin(&mut slots, 1);
        f.run(&mut slots, 1, INSERT, vec![id(1), text(DATE)])
            .unwrap();
        drop(slots);
        assert!(!f.dirty(&events));
        let mut slots = pool.slots();
        f.transact(&mut slots, &[(INSERT, vec![id(2), text(DATE)])]);
        assert_eq!(f.patched(&mut events), (1, 0));
    }

    /// Production begins deferred. This takes the writer lock before the first statement.
    fn begin_immediate(f: &mut Fixture, slots: &mut Slots<'_>) {
        f.begin(slots, 1);
        let slot = slots
            .slots
            .iter()
            .find(|slot| slot.matches(key(1)))
            .unwrap();
        slot.connection
            .execute_batch("COMMIT; BEGIN IMMEDIATE")
            .unwrap();
    }

    #[test]
    fn an_immediate_transaction_records_its_first_statement() {
        let (mut f, mut pool) = Fixture::new();
        let mut slots = pool.slots();
        let mut events = f.watch(EVENTS);
        begin_immediate(&mut f, &mut slots);
        f.run(&mut slots, 1, INSERT, vec![id(1), text(DATE)])
            .unwrap();
        f.end(&mut slots, 1, true);
        assert_eq!(f.patched(&mut events), (1, 0));
    }

    fn commit(f: &mut Fixture, slots: &mut Slots<'_>) -> bool {
        slots
            .end(&mut f.db, &mut f.registry, key(1), true)
            .unwrap()
            .unwrap()
    }

    #[test]
    fn an_immediate_write_without_a_capture_rebuilds() {
        let (mut f, mut pool) = Fixture::new();
        let mut slots = pool.slots();
        begin_immediate(&mut f, &mut slots);
        f.run(&mut slots, 1, INSERT, vec![id(1), text(DATE)])
            .unwrap();
        let mut events = f.watch(EVENTS);
        f.run(&mut slots, 1, INSERT, vec![id(2), text(DATE)])
            .unwrap();
        let before = f.registry.stats();
        assert!(commit(&mut f, &mut slots));
        f.refresh(&mut events);
        assert_eq!(f.registry.stats().reseeds, before.reseeds.saturating_add(1));
    }

    #[test]
    fn an_immediate_transaction_which_changes_no_row_publishes_nothing() {
        let (mut f, mut pool) = Fixture::new();
        let mut slots = pool.slots();
        let events = f.watch(EVENTS);
        let update = r#"UPDATE "calendar.event" SET startsAt = $1 WHERE id = $2"#;
        for (sql, params) in [(IDS, vec![]), (update, vec![text(LATER), id(9)])] {
            begin_immediate(&mut f, &mut slots);
            f.run(&mut slots, 1, sql, params).unwrap();
            assert!(!commit(&mut f, &mut slots), "{sql}");
            assert!(!f.dirty(&events), "{sql}");
        }
    }

    #[test]
    fn every_kind_of_write_counts_as_a_write() {
        let (mut f, mut pool) = Fixture::new();
        let mut slots = pool.slots();
        f.transact(&mut slots, &[(INSERT, vec![id(1), text(DATE)])]);
        for (sql, params) in [
            (
                r#"INSERT OR REPLACE INTO "calendar.event" (id, startsAt) VALUES ($1, $2)"#,
                vec![id(1), text(LATER)],
            ),
            (
                r#"INSERT INTO "calendar.event" (id, startsAt) VALUES ($1, $2)
                ON CONFLICT (id) DO UPDATE SET startsAt = excluded.startsAt"#,
                vec![id(1), text(DATE)],
            ),
            (
                r#"INSERT INTO "calendar.event" (id, startsAt) VALUES ($1, $2) RETURNING id"#,
                vec![id(2), text(DATE)],
            ),
            (
                r#"UPDATE "calendar.event" SET id = $1 WHERE id = $2"#,
                vec![id(3), id(2)],
            ),
            (r#"DELETE FROM "calendar.event""#, vec![]),
        ] {
            // Without a watch there are no triggers.
            f.begin(&mut slots, 1);
            f.run(&mut slots, 1, sql, params).unwrap();
            assert!(commit(&mut f, &mut slots), "{sql}");
        }
    }
}

#[test]
fn a_transaction_inserts_rows_with_the_default_row_id() {
    const NOTE: &str = r#"{"name":"note","schema":{"type":"object","additionalProperties":false,
        "properties":{"id":{"type":"string","pattern":"^note_[0-9a-hjkmnp-tv-z]{20}$"},
        "title":{"type":"string"}},"required":["id","title"]}}"#;
    let project = Project::new();
    let mut db = project.open();
    let notes = owner(&mut db, "notes", NOTE);
    let mut pool = Pool::open(&mut db).unwrap();
    let mut slots = pool.slots();
    assert_eq!(slots.begin(&mut db, key(1), deadline()).unwrap(), Ok(()));
    let mut run = |sql: &str, params| {
        exec(&mut slots, &mut db, key(1), &notes, sql, params)
            .unwrap()
            .unwrap()
    };
    let made = run(
        r#"INSERT INTO "notes.note" (title) VALUES ('a') RETURNING id"#,
        vec![],
    );
    let id = made.rows[0].0[0].clone();
    assert!(
        matches!(&id, data::Cell::Text { value } if value.starts_with("note_") && value.len() == 25)
    );
    let upserted = run(
        r#"INSERT INTO "notes.note" (id, title) VALUES ($1, 'b')
           ON CONFLICT(id) DO UPDATE SET title = excluded.title RETURNING id, title"#,
        vec![id.clone()],
    );
    assert_eq!(upserted.rows, [data::Row(vec![id.clone(), text("b")])]);
    let new = run(
        r#"INSERT INTO "notes.note" (title) VALUES ('c') ON CONFLICT DO NOTHING RETURNING id"#,
        vec![],
    );
    assert_ne!(new.rows[0].0[0], id);
    assert_eq!(end(&mut slots, &mut db, key(1), true).unwrap(), Ok(true));
}
