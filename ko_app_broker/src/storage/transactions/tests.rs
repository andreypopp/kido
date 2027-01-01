#![allow(clippy::unwrap_used)]

use crate::storage::tests::js;
use std::fs;

use ko_wire::protocol::{
    decode,
    tools::{EnrollmentSecret, ServiceName},
};

use super::*;
use crate::ipc::GUARD;
use crate::storage::tests::Project;

const ITEM: &str = "todo_00000000000000000001";
const EVENT: &str = "event_00000000000000000002";
const DATE: &str = "2026-07-12T10:00:00Z";

const TODO: &str = r#"{"name":"todo","schema":{"type":"object","additionalProperties":false,
    "properties":{"id":{"type":"string","pattern":"^todo_[0-9a-hjkmnp-tv-z]{20}$"},"eventId":{"type":"string","pattern":"^event_[0-9a-hjkmnp-tv-z]{20}$"},
    "dueTo":{"type":"string","format":"date-time"},"done":{"type":"boolean"}},
    "required":["id","eventId","dueTo","done"]}}"#;
const CALENDAR: &str = r#"{"name":"event","schema":{"type":"object","additionalProperties":false,
    "properties":{"id":{"type":"string","pattern":"^event_[0-9a-hjkmnp-tv-z]{20}$"},"startsAt":{"type":"string","format":"date-time"}},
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
        .transaction(GUARD, |tx| sql::define(tx, &actor, &definition))
        .unwrap();
    actor
}

fn key(n: u64) -> Key {
    Key::new(NonZeroU64::new(n).unwrap())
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
        for (root, commit) in [(key(1), false), (key(3), true)] {
            assert_eq!(slots.begin(&mut db, root).unwrap(), Ok(()));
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
            assert_eq!(js::cells(&item.rows), js::cells(&expected_todo));
            let rows = exec(&mut slots, &mut db, root, &todo, join, vec![])
                .unwrap()
                .unwrap()
                .rows;
            assert_eq!(
                js::cells(&rows),
                js::cells(&[data::Row(vec![
                    text(ITEM),
                    text(EVENT),
                    text(DATE),
                    text(DATE),
                    data::Cell::Bool { value: false }
                ])])
            );
            assert_eq!(end(&mut slots, &mut db, root, commit).unwrap(), Ok(commit));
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
    let insert = format!(r#"INSERT INTO "calendar.event" VALUES ('{EVENT}', '{DATE}')"#);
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
        assert_eq!(slots.begin(&mut db, key(n)).unwrap(), Ok(()));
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
        format!("INSERT INTO {table} (id, startsAt) VALUES ('event_00000000{n:012}', '{DATE}')")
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
            format!("DELETE FROM {table} WHERE id > 'event_00000000000000000001'"),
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
                GUARD,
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
        assert_eq!(slots.begin(&mut db, key(1)).unwrap(), Ok(()));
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
    slots
        .connection
        .pragma_update(None, "max_page_count", pages)
        .unwrap();
    assert_eq!(slots.begin(&mut db, key(1)).unwrap(), Ok(()));
    let rows = r#"WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 500)
        INSERT INTO "calendar.event" (startsAt) SELECT $1 FROM c"#;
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
    assert_eq!(slots.begin(&mut db, key(2)).unwrap(), Ok(()));
    let insert = r#"INSERT INTO "calendar.event" (id, startsAt) VALUES ($1, $2)"#;
    let params = vec![text(EVENT), text(DATE)];
    exec(&mut slots, &mut db, key(2), &calendar, insert, params)
        .unwrap()
        .unwrap();
    assert!(end(&mut slots, &mut db, key(2), true).unwrap().is_ok());
}

#[test]
fn statement_and_actor_errors_abort_the_whole_transaction() {
    let project = Project::new();
    let mut db = project.open();
    let calendar = owner(&mut db, "calendar", CALENDAR);
    let mut impostor = calendar.clone();
    impostor.id = "00000000-0000-4000-8000-000000000002"
        .to_owned()
        .try_into()
        .unwrap();
    let mut pool = Pool::open(&mut db).unwrap();
    let mut slots = pool.slots();
    let insert = r#"INSERT INTO "calendar.event" (id, startsAt) VALUES ($1, $2)"#;
    for (n, actor, sql, params, failure) in [
        (1, &calendar, "SELEC broken", vec![], Failure::Invalid),
        (
            2,
            &calendar,
            r#"INSERT INTO "calendar.event" (id, startsAt) VALUES ($1, $2) RETURNING x'01'"#,
            vec![text("event_00000000000000000001"), text(DATE)],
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
            vec![text("not-a-row-id"), text(EVENT)],
            Failure::Conflict,
        ),
    ] {
        assert_eq!(slots.begin(&mut db, key(n)).unwrap(), Ok(()));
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
fn a_failed_commit_saves_nothing_and_keeps_the_connection() {
    let project = Project::new();
    let mut db = project.open();
    let calendar = owner(&mut db, "calendar", CALENDAR);
    let mut pool = Pool::open(&mut db).unwrap();
    let mut slots = pool.slots();
    assert_eq!(slots.begin(&mut db, key(1)).unwrap(), Ok(()));
    // A deferred foreign key fails the `COMMIT` itself and leaves the transaction open.
    slots
        .connection
        .execute_batch(
            "CREATE TEMP TABLE p(id INTEGER PRIMARY KEY);
             CREATE TEMP TABLE c(p REFERENCES p(id) DEFERRABLE INITIALLY DEFERRED);
             INSERT INTO c VALUES (1);
             INSERT INTO \"calendar.event\" (id, startsAt) VALUES ('event_00000000000000000001', '2026-01-01T00:00:00Z')",
        )
        .unwrap();
    assert_eq!(
        end(&mut slots, &mut db, key(1), true).unwrap(),
        Err(Failure::Busy)
    );
    assert_eq!(slots.begin(&mut db, key(2)).unwrap(), Ok(()));
    let rows = exec(
        &mut slots,
        &mut db,
        key(2),
        &calendar,
        r#"SELECT id FROM "calendar.event""#,
        vec![],
    )
    .unwrap()
    .unwrap()
    .rows;
    assert_eq!(rows, []);
}

#[test]
#[ignore = "needs KOAPP_SMALL_VOLUME, a directory on an empty volume of a few MB"]
fn a_full_volume_in_commit_is_busy_and_the_next_write_works() {
    let volume = std::path::PathBuf::from(std::env::var_os("KOAPP_SMALL_VOLUME").unwrap());
    let project = Project::new_in(&volume);
    let mut db = project.open();
    let calendar = owner(&mut db, "calendar", CALENDAR);
    let mut pool = Pool::open(&mut db).unwrap();
    let mut slots = pool.slots();
    let rows = r#"WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 5000)
        INSERT INTO "calendar.event" (startsAt) SELECT $1 FROM c"#;
    let count = r#"SELECT id FROM "calendar.event" LIMIT 1"#;
    let write = |slots: &mut Slots<'_>, db: &mut Database, n| {
        assert_eq!(slots.begin(db, key(n)).unwrap(), Ok(()));
        exec(slots, db, key(n), &calendar, rows, vec![text(DATE)])
            .unwrap()
            .unwrap();
    };
    write(&mut slots, &mut db, 1);

    let filler = volume.join("filler");
    let mut file = fs::File::create(&filler).unwrap();
    for size in [65_536, 4096, 1] {
        let block = vec![1_u8; size];
        while std::io::Write::write_all(&mut file, &block).is_ok() {}
    }
    assert_eq!(
        end(&mut slots, &mut db, key(1), true).unwrap(),
        Err(Failure::Busy)
    );
    drop(file);
    fs::remove_file(filler).unwrap();

    assert_eq!(slots.begin(&mut db, key(2)).unwrap(), Ok(()));
    let saved = exec(&mut slots, &mut db, key(2), &calendar, count, vec![])
        .unwrap()
        .unwrap();
    assert_eq!(saved.rows, []);
    assert_eq!(end(&mut slots, &mut db, key(2), false).unwrap(), Ok(false));
    write(&mut slots, &mut db, 3);
    assert!(end(&mut slots, &mut db, key(3), true).unwrap().is_ok());
}

#[test]
fn duplicate_begin_aborts_the_key() {
    let project = Project::new();
    let mut db = project.open();
    let mut pool = Pool::open(&mut db).unwrap();
    let mut slots = pool.slots();
    assert_eq!(slots.begin(&mut db, key(1)).unwrap(), Ok(()));
    assert_eq!(
        slots.begin(&mut db, key(1)).unwrap_err().kind(),
        io::ErrorKind::InvalidData
    );
    assert!(!slots.active());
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
            .begin(&mut other_db, key(1))
            .unwrap_err()
            .kind(),
        io::ErrorKind::InvalidData
    );
    pool.close().unwrap();
    let mut pool = Pool::open(&mut db).unwrap();
    let mut slots = pool.slots();
    assert_eq!(slots.begin(&mut db, key(1)).unwrap(), Ok(()));
    fs::rename(project.state().join("db"), project.state().join("old-db")).unwrap();
    assert_eq!(
        end(&mut slots, &mut db, key(1), true).unwrap_err().kind(),
        io::ErrorKind::InvalidData
    );
    assert!(!slots.active());
}

mod live {
    use crate::storage::tests::js;
    use ko_wire::protocol::tools::data::{Outcome, Row};

    use super::*;
    use crate::storage::{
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
        text(&format!("event_00000000{n:012}"))
    }

    fn reading(n: u32) -> data::Cell {
        text(&format!("reading_00000000{n:012}"))
    }

    fn todo(n: u32) -> data::Cell {
        text(&format!("todo_00000000{n:012}"))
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
            let mut registry = Registry::new(db.id());
            // A loaded machine must not end a plan.
            registry.time_limit(None);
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
            assert_eq!(slots.begin(&mut self.db, key(n)).unwrap(), Ok(()));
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

        fn watch(&mut self, sql: &'static str) -> View {
            let statement = sql::Statement {
                sql: sql.to_owned(),
                params: Vec::new(),
            };
            let (registry, actor) = (&mut self.registry, &self.calendar);
            let Ok(reset) =
                self.db
                    .store
                    .checked_transaction(TransactionBehavior::Deferred, GUARD, |tx| {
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
                    .checked_transaction(TransactionBehavior::Deferred, GUARD, |tx| {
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
            assert_eq!(
                js::cells(&view.client.rows()),
                js::cells(&expected),
                "{}",
                view.sql
            );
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
                    vec![todo(1), text(DATE), id(2)],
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

        assert_eq!(slots.begin(&mut f.db, key(1)).unwrap(), Ok(()));
        f.run(&mut slots, 1, INSERT, vec![id(1), text(DATE)])
            .unwrap();
        slots.expire(&mut f.db, key(1)).unwrap();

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
    fn the_changed_keys_of_all_statements_count_together() {
        let (mut f, mut pool) = Fixture::new();
        f.registry.time_limit(None);
        let mut slots = pool.slots();
        let mut count = f.watch(COUNT);
        let values = |n| {
            (0..n)
                .map(|i| format!("({i})"))
                .collect::<Vec<_>>()
                .join(",")
        };
        let insert = format!(
            r#"INSERT INTO "calendar.event" (startsAt)
            SELECT $1 FROM (VALUES {}) AS a, (VALUES {}) AS b"#,
            values(100),
            values(60)
        );
        let before = f.registry.stats();
        f.transact(
            &mut slots,
            &[(&insert, vec![text(DATE)]), (&insert, vec![text(DATE)])],
        );
        f.refresh(&mut count);
        let after = f.registry.stats();
        assert_eq!(
            after.changed_reseeds,
            before.changed_reseeds.saturating_add(1)
        );
        assert_eq!(after.reseeds, before.reseeds);
        assert_eq!(
            js::cells(&count.client.rows()),
            js::cells(&[Row(vec![data::Cell::Integer {
                value: "12000".to_owned().try_into().unwrap()
            }])])
        );
    }

    fn define_extra(f: &mut Fixture) {
        let definition = decode(
            br#"{"name":"extra","schema":{"type":"object","additionalProperties":false,
            "properties":{"id":{"type":"string","pattern":"^extra_[0-9a-hjkmnp-tv-z]{20}$"}},"required":["id"]}}"#,
        )
        .unwrap();
        let actor = &f.calendar;
        f.db.store
            .transaction(GUARD, |tx| sql::define(tx, actor, &definition))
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
            "properties":{"id":{"type":"string","pattern":"^reading_[0-9a-hjkmnp-tv-z]{20}$"},"x":{"type":"number"}},
            "required":["id","x"]}}"#,
        )
        .unwrap();
        let actor = &f.calendar;
        f.db.store
            .transaction(GUARD, |tx| sql::define(tx, actor, &definition))
            .unwrap();
        f.registry.invalidate();
        let mut slots = pool.slots();
        f.transact(
            &mut slots,
            &[
                (WRITE, vec![reading(1), real(1.0)]),
                (WRITE, vec![reading(2), real(2.5)]),
            ],
        );
        let mut sums = f.watch(r#"SELECT sum(x) AS s, avg(x) AS a FROM "calendar.reading""#);
        let mut high = f.watch(r#"SELECT id, x FROM "calendar.reading" WHERE x > 1.5 ORDER BY id"#);
        f.transact(
            &mut slots,
            &[
                (WRITE, vec![reading(3), real(4.0)]),
                (
                    r#"UPDATE "calendar.reading" SET x = $1 WHERE id = $2"#,
                    vec![real(8.0), reading(1)],
                ),
                (
                    r#"DELETE FROM "calendar.reading" WHERE id = $1"#,
                    vec![reading(2)],
                ),
            ],
        );
        assert_eq!(f.patched(&mut sums), (3, 0));
        assert_eq!(f.patched(&mut high), (3, 0));
    }

    const EXTRA: &str = r#"SELECT id FROM "calendar.extra" ORDER BY id"#;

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
                    vec![text("extra_00000000000000000007")],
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
            (TODO_INSERT, vec![todo(3), text(DATE), id(1)]),
        ] {
            let (mut f, mut pool) = Fixture::new();
            let mut slots = pool.slots();
            f.begin(&mut slots, 1);
            f.run(&mut slots, 1, INSERT, vec![id(1), text(DATE)])
                .unwrap();
            let mut events = f.watch(EVENTS);
            f.run(&mut slots, 1, sql, params).unwrap();
            let triggers: u32 = slots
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
            assert!(!slots.active());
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
            assert!(!slots.active());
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
    fn large_images_that_fit_need_no_probe() {
        let (mut f, mut pool) = Fixture::new();
        f.registry.time_limit(None);
        let definition = decode(
            br#"{"name":"note","schema":{"type":"object","additionalProperties":false,
            "properties":{"id":{"type":"string","pattern":"^note_[0-9a-hjkmnp-tv-z]{20}$"},"body":{"type":"string"}},
            "required":["id","body"]}}"#,
        )
        .unwrap();
        let actor = &f.calendar;
        f.db.store
            .transaction(GUARD, |tx| sql::define(tx, actor, &definition))
            .unwrap();
        let mut slots = pool.slots();
        let mut count =
            f.watch(r#"SELECT count(*) AS n FROM "calendar.note" WHERE body != 'none'"#);
        let insert = r#"INSERT INTO "calendar.note" (body)
            SELECT $1 FROM (VALUES (0),(1),(2),(3),(4),(5),(6),(7),(8),(9))"#;
        let body = text(&"x".repeat(512 * 1024));
        let before = f.registry.stats();
        f.transact(
            &mut slots,
            &[(insert, vec![body.clone()]), (insert, vec![body])],
        );
        f.refresh(&mut count);
        let after = f.registry.stats();
        assert_eq!(after.key_probes, before.key_probes);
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
        slots
            .connection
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
fn a_cancelled_statement_keeps_no_text() {
    let text = || Some(Message::try_from("no such column: n".to_owned()).unwrap());
    let mut message = text();
    let result = cancelled_if::<()>(true, Err(Failure::Invalid), &mut message);
    assert_eq!((result, message), (Err(Failure::Cancelled), None));
    let mut message = text();
    let result = cancelled_if::<()>(false, Err(Failure::Invalid), &mut message);
    assert_eq!((result, message), (Err(Failure::Invalid), text()));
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
    assert_eq!(slots.begin(&mut db, key(1)).unwrap(), Ok(()));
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

mod source {
    use std::num::NonZeroU64;

    use ko_wire::protocol::tools::data::{Cell, Row, RowChange, Rows, TableChange};
    use ko_wire::protocol::{decode, tools::Service, tools::data};
    use rusqlite::TransactionBehavior;

    use super::{key, owner, text};
    use crate::ipc::GUARD;
    use crate::storage::sql;
    use crate::storage::tests::{Project, workloads::consumer::Consumer};
    use crate::storage::transactions::{Pool, Slots};
    use crate::storage::watch::{Peer, Registry};
    use crate::storage::worker::data::{Command, Failure, Refused};
    use crate::storage::{Database, sql::Allowance};

    const NOTE: &str = r#"{"name":"Note","source":true,"schema":{"type":"object","additionalProperties":false,"properties":{"id":{"type":"string"},"n":{"type":"integer"},"text":{"type":"string"}},"required":["id","text"]},"indexes":[{"unique":true,"on":[{"field":"text","desc":false}]}]}"#;
    const TAG: &str = r#"{"name":"Tag","source":true,"schema":{"type":"object","additionalProperties":false,"properties":{"id":{"type":"string"}},"required":["id"]}}"#;

    /// A row of `Note` as its columns `id`, `n` and `text`.
    fn note(id: &str, n: Option<&str>, value: &str) -> Row {
        let n = n.map_or(Cell::Null {}, |n| Cell::Integer {
            value: n.to_owned().try_into().unwrap(),
        });
        Row(vec![text(id), n, text(value)])
    }

    fn notes(rows: Vec<(Option<Row>, Option<Row>)>) -> TableChange {
        TableChange {
            table: "Note".to_owned(),
            columns: ["id", "n", "text"].map(str::to_owned).to_vec(),
            rows: rows
                .into_iter()
                .map(|(before, after)| RowChange { before, after })
                .collect(),
        }
    }

    #[derive(Debug, Clone, Copy, PartialEq)]
    enum Mode {
        Single,
        Batch,
        Transact,
    }

    struct Fixture {
        db: Database,
        actor: Service,
        registry: Registry,
        watched: Option<Consumer>,
        _project: Project,
    }

    fn peer() -> Peer {
        Peer::new(NonZeroU64::MIN)
    }

    impl Fixture {
        /// `pressure`: the capture has no memory, so it gives `All`.
        #[allow(clippy::fn_params_excessive_bools)]
        fn new(watched: bool, pressure: bool) -> Self {
            let project = Project::new();
            let mut db = project.open();
            let actor = owner(&mut db, "notes", NOTE);
            let definition = decode(TAG.as_bytes()).unwrap();
            db.store
                .transaction(GUARD, |tx| sql::define(tx, &actor, &definition))
                .unwrap();
            let allowance = Allowance::new(1 << 30);
            let mut registry = Registry::with_allowance(db.id(), allowance.clone());
            registry.time_limit(None);
            let mut this = Self {
                db,
                actor,
                registry,
                watched: None,
                _project: project,
            };
            if watched {
                this.watched = Some(this.watch());
            }
            if pressure {
                // The views take all the memory, so the recording keeps no key.
                allowance.set_views(1 << 30);
            }
            this
        }

        fn query() -> sql::Statement {
            sql::Statement {
                sql: r#"SELECT id, n, text FROM "notes.Note" ORDER BY id"#.to_owned(),
                params: Vec::new(),
            }
        }

        fn watch(&mut self) -> Consumer {
            let (registry, actor) = (&mut self.registry, &self.actor);
            let reset =
                self.db
                    .store
                    .checked_transaction(TransactionBehavior::Deferred, GUARD, |tx| {
                        let compiled = sql::compiled(tx);
                        let reset = registry
                            .watch(tx, &compiled, peer(), actor, Self::query())
                            .unwrap();
                        Ok::<_, ()>(reset)
                    });
            Consumer::new(reset.ok().unwrap())
        }

        fn rows(&mut self) -> Vec<Row> {
            let result = self
                .db
                .store
                .transaction(GUARD, |tx| {
                    sql::execute(tx, &Self::query(), sql::Mode::Watch)
                })
                .unwrap();
            data::Query::try_from(result).unwrap().rows
        }

        fn check_watch(&mut self, client: &mut Consumer) {
            let registry = &mut self.registry;
            let dirty = registry
                .needs_refresh(peer(), client.watch, Some(client.version))
                .unwrap();
            if dirty {
                let next =
                    self.db
                        .store
                        .checked_transaction(TransactionBehavior::Deferred, GUARD, |tx| {
                            let next = registry
                                .next(
                                    tx,
                                    &sql::compiled(tx),
                                    peer(),
                                    client.watch,
                                    Some(client.version),
                                )
                                .unwrap();
                            Ok::<_, ()>(next)
                        });
                match next.ok().unwrap() {
                    crate::storage::watch::Next::Ready(outcome) => {
                        client.deliver(outcome).unwrap();
                    }
                    crate::storage::watch::Next::Current(_) => (),
                }
            }
            assert_eq!(client.rows(), self.rows());
        }

        /// Runs the statements up to the first change.
        fn start(
            &mut self,
            slots: &mut Slots<'_>,
            mode: Mode,
            statements: &[&str],
        ) -> Result<Option<sql::Change>, Failure> {
            let key = key(1);
            assert_eq!(slots.begin(&mut self.db, key).unwrap(), Ok(()));
            let statement = |sql: &&str| sql::Statement {
                sql: (*sql).to_owned(),
                params: Vec::new(),
            };
            let parsed: Vec<_> = statements.iter().map(statement).collect();
            let db = &mut self.db;
            let result = match mode {
                Mode::Single => {
                    assert_eq!(parsed.len(), 1);
                    let write = sql::Write::One(&parsed[0]);
                    slots
                        .run(db, &self.registry, key, &self.actor, write, |_| Ok(()))
                        .unwrap()
                }
                Mode::Batch => {
                    let write = sql::Write::Batch(&parsed);
                    slots
                        .run(db, &self.registry, key, &self.actor, write, |_| Ok(()))
                        .unwrap()
                }
                Mode::Transact => parsed.iter().try_for_each(|one| {
                    let command = Command::Statement(data::Statement {
                        sql: one.sql.clone(),
                        params: Vec::new(),
                    });
                    slots
                        .command(db, &self.registry, key, &self.actor, command)
                        .unwrap()
                        .map(|_| ())
                }),
            };
            result?;
            slots.commit(db, &mut self.registry, key).unwrap()
        }

        /// Runs and accepts everything. Gives the changes.
        fn write(
            &mut self,
            slots: &mut Slots<'_>,
            mode: Mode,
            statements: &[&str],
        ) -> Vec<TableChange> {
            let mut changes = Vec::new();
            let mut next = self.start(slots, mode, statements).unwrap();
            while let Some(change) = next {
                assert_eq!(change.owner, self.actor);
                changes.push(change.change);
                next = slots
                    .settle(&mut self.db, &mut self.registry, key(1), None)
                    .unwrap()
                    .unwrap();
            }
            changes
        }
    }

    const SEED: &str = r#"INSERT INTO "notes.Note" VALUES ('a', 1, 'x'), ('b', NULL, 'y')"#;

    type Pairs = Vec<(Option<Row>, Option<Row>)>;

    /// Each kind of change: the statements, and the changes of `Note` from the seed.
    fn cases() -> Vec<(Vec<&'static str>, Pairs)> {
        let a = || Some(note("a", Some("1"), "x"));
        let b = || Some(note("b", None, "y"));
        vec![
            (
                vec![r#"INSERT INTO "notes.Note" VALUES ('c', 2, 'z')"#],
                vec![(None, Some(note("c", Some("2"), "z")))],
            ),
            (
                vec![r#"UPDATE "notes.Note" SET n = 5 WHERE id = 'b'"#],
                vec![(b(), Some(note("b", Some("5"), "y")))],
            ),
            (
                vec![r#"DELETE FROM "notes.Note" WHERE id = 'a'"#],
                vec![(a(), None)],
            ),
            (
                vec![r#"DELETE FROM "notes.Note""#],
                vec![(a(), None), (b(), None)],
            ),
            (
                vec![
                    r#"INSERT INTO "notes.Note" VALUES ('a', 7, 'x') ON CONFLICT (id) DO UPDATE SET n = excluded.n"#,
                ],
                vec![(a(), Some(note("a", Some("7"), "x")))],
            ),
            (
                // Removes `b` by the unique index.
                vec![r#"INSERT OR REPLACE INTO "notes.Note" VALUES ('c', NULL, 'y')"#],
                vec![(b(), None), (None, Some(note("c", None, "y")))],
            ),
            (
                vec![r#"UPDATE "notes.Note" SET id = 'd' WHERE id = 'a'"#],
                vec![(a(), None), (None, Some(note("d", Some("1"), "x")))],
            ),
            (
                vec![
                    r#"WITH v AS (SELECT 3 AS n) UPDATE "notes.Note" SET n = v.n FROM v WHERE id = 'a'"#,
                ],
                vec![(a(), Some(note("a", Some("3"), "x")))],
            ),
        ]
    }

    #[test]
    fn each_write_gives_the_net_change_and_commits_after_settle() {
        // All modes with one setup of the capture, and the other setups with one mode.
        let runs = [
            (true, false, Mode::Single),
            (true, false, Mode::Batch),
            (true, false, Mode::Transact),
            (false, false, Mode::Transact),
            (true, true, Mode::Transact),
        ];
        for (watched, pressure, mode) in runs {
            for (statements, expected) in cases() {
                let mut f = Fixture::new(watched, pressure);
                let mut pool = Pool::open(&mut f.db).unwrap();
                let mut slots = pool.slots();
                f.write(&mut slots, Mode::Single, &[SEED]);
                let before = f.rows();
                let changes = f.write(&mut slots, mode, &statements);
                let label = (watched, pressure, mode, &statements);
                assert_eq!(changes, [notes(expected)], "{label:?}");
                assert_ne!(f.rows(), before, "{label:?}");
                if let Some(mut client) = f.watched.take() {
                    f.check_watch(&mut client);
                }
            }
        }
    }

    #[test]
    fn a_row_changed_twice_gives_its_ends_and_one_changed_back_gives_no_change() {
        for mode in [Mode::Batch, Mode::Transact] {
            let mut f = Fixture::new(true, false);
            let mut pool = Pool::open(&mut f.db).unwrap();
            let mut slots = pool.slots();
            f.write(&mut slots, Mode::Single, &[SEED]);
            let twice = [
                r#"UPDATE "notes.Note" SET n = 2 WHERE id = 'a'"#,
                r#"UPDATE "notes.Note" SET n = 3 WHERE id = 'a'"#,
            ];
            let a = Some(note("a", Some("1"), "x"));
            let changed = vec![(a, Some(note("a", Some("3"), "x")))];
            assert_eq!(f.write(&mut slots, mode, &twice), [notes(changed)]);
            let back = [
                r#"UPDATE "notes.Note" SET n = 9 WHERE id = 'a'"#,
                r#"UPDATE "notes.Note" SET n = 3 WHERE id = 'a'"#,
            ];
            assert_eq!(f.write(&mut slots, mode, &back), []);
            let mut client = f.watched.take().unwrap();
            f.check_watch(&mut client);
        }
    }

    #[test]
    fn two_source_tables_ask_in_name_order_and_a_refusal_saves_nothing() {
        let mut f = Fixture::new(true, false);
        let mut pool = Pool::open(&mut f.db).unwrap();
        let mut slots = pool.slots();
        let statements = [
            r#"INSERT INTO "notes.Tag" VALUES ('t')"#,
            r#"INSERT INTO "notes.Note" VALUES ('c', 2, 'z')"#,
        ];
        let first = f.start(&mut slots, Mode::Transact, &statements).unwrap();
        assert_eq!(first.unwrap().change.table, "Note");
        let second = slots
            .settle(&mut f.db, &mut f.registry, key(1), None)
            .unwrap()
            .unwrap();
        assert_eq!(second.unwrap().change.table, "Tag");
        let refused = Refused {
            kind: Failure::Refused,
            message: "no".to_owned().try_into().ok(),
        };
        let end = slots
            .settle(&mut f.db, &mut f.registry, key(1), Some(refused))
            .unwrap();
        assert_eq!(end.unwrap_err(), Failure::Refused);
        assert_eq!(slots.take_message().unwrap().as_ref(), "no");
        assert!(!slots.holds(key(1)));
        assert_eq!(f.rows(), []);
        let mut client = f.watched.take().unwrap();
        assert!(
            !f.registry
                .needs_refresh(peer(), client.watch, Some(client.version))
                .unwrap()
        );
        f.check_watch(&mut client);
    }

    #[test]
    fn a_watch_which_opens_before_the_settle_sees_the_commit() {
        let mut f = Fixture::new(false, false);
        let mut pool = Pool::open(&mut f.db).unwrap();
        let mut slots = pool.slots();
        f.start(&mut slots, Mode::Single, &[SEED]).unwrap().unwrap();
        let mut client = f.watch();
        assert_eq!(client.rows(), []);
        let end = slots
            .settle(&mut f.db, &mut f.registry, key(1), None)
            .unwrap()
            .unwrap();
        assert!(end.is_none());
        f.check_watch(&mut client);
        assert_eq!(client.rows().len(), 2);
    }

    #[test]
    fn a_change_which_does_not_fit_a_frame_is_refused() {
        let mut f = Fixture::new(false, false);
        let mut pool = Pool::open(&mut f.db).unwrap();
        let mut slots = pool.slots();
        let large = r#"WITH RECURSIVE s(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM s WHERE i < 20)
            INSERT INTO "notes.Note" SELECT 'id' || i, NULL, i || hex(zeroblob(500000)) FROM s"#;
        let end = f.start(&mut slots, Mode::Single, &[large]);
        assert_eq!(end.unwrap_err(), Failure::Refused);
        assert_eq!(
            slots.take_message().unwrap().as_ref(),
            r#"the change of "notes.Note" is larger than 15.9 MiB; write fewer rows at a time"#
        );
        assert_eq!(f.rows(), []);
    }

    #[test]
    fn sql_and_rows_cannot_write_source_tables_in_one_transaction() {
        let mixed = "SQL and rows cannot write a table with a source in one transaction";
        let rows = || {
            Command::Rows(Rows {
                table: "Tag".to_owned(),
                columns: vec!["id".to_owned()],
                put: vec![Row(vec![text("r")])],
                delete: Vec::new(),
            })
        };
        let insert = || {
            Command::Statement(data::Statement {
                sql: r#"INSERT INTO "notes.Tag" VALUES ('s')"#.to_owned(),
                params: Vec::new(),
            })
        };
        for [first, second] in [[rows(), insert()], [insert(), rows()]] {
            let mut f = Fixture::new(false, false);
            let mut pool = Pool::open(&mut f.db).unwrap();
            let mut slots = pool.slots();
            let key = key(1);
            slots.begin(&mut f.db, key).unwrap().unwrap();
            slots
                .command(&mut f.db, &f.registry, key, &f.actor, first)
                .unwrap()
                .unwrap();
            let end = slots
                .command(&mut f.db, &f.registry, key, &f.actor, second)
                .unwrap();
            assert_eq!(end.unwrap_err(), Failure::Refused);
            assert_eq!(slots.take_message().unwrap().as_ref(), mixed);
        }
        // `rows` alone commits at once.
        let mut f = Fixture::new(false, false);
        let mut pool = Pool::open(&mut f.db).unwrap();
        let mut slots = pool.slots();
        slots.begin(&mut f.db, key(1)).unwrap().unwrap();
        slots
            .command(&mut f.db, &f.registry, key(1), &f.actor, rows())
            .unwrap()
            .unwrap();
        let end = slots
            .commit(&mut f.db, &mut f.registry, key(1))
            .unwrap()
            .unwrap();
        assert!(end.is_none());
    }
}
