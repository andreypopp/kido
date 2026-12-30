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
        key,
        actor,
        data::Statement {
            sql: sql.to_owned(),
            params,
        },
    )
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
            assert_eq!(slots.end(&mut db, root, commit).unwrap(), Ok(commit));
            assert_eq!(
                exec(&mut slots, &mut db, reader, &calendar, join, vec![])
                    .unwrap()
                    .unwrap()
                    .rows,
                []
            );
            assert_eq!(slots.end(&mut db, reader, true).unwrap(), Ok(false));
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
    assert_eq!(slots.end(&mut db, key(2), true).unwrap(), Ok(true));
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
        slots.end(&mut db, key(3), true).unwrap(),
        Err(Failure::Refused)
    );
    assert_eq!(slots.end(&mut db, key(1), false).unwrap(), Ok(false));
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
    assert_eq!(slots.end(&mut db, key(4), true).unwrap(), Ok(true));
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
        assert_eq!(slots.end(&mut db, key(1), false).unwrap(), Ok(false));
        assert_eq!(
            slots.end(&mut db, key(1), true).unwrap(),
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
            slots.end(&mut db, key(n), true).unwrap(),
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
    slot.connection.progress_handler(1, Some(|| true));
    let result = convert(job::verify(&active.tx, db.id(), Some(&calendar)));
    slot.connection.progress_handler(0, None::<fn() -> bool>);
    assert_eq!(
        complete(&mut db, slot, slots.poisoned, result, false).unwrap(),
        Err(Failure::Refused)
    );
    assert_eq!(slots.end(&mut db, affected, false).unwrap(), Ok(false));
    assert_eq!(slots.end(&mut db, affected, false).unwrap(), Ok(false));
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
    assert_eq!(slots.end(&mut db, other, true).unwrap(), Ok(false));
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
        slots.end(&mut db, key(1), true).unwrap_err().kind(),
        io::ErrorKind::InvalidData
    );
    assert_eq!(slots.next_deadline(), None);
}
