#![allow(clippy::unwrap_used)]

use std::{
    collections::{BTreeMap, BTreeSet},
    io::ErrorKind,
    time::Duration,
};

use ko_wire::protocol::{
    decode,
    tools::{EnrollmentSecret, Service, ServiceName},
};
use rusqlite::Transaction;

use super::*;
use super::{Compiled, SchemaStore, define_in};
use crate::ivm_plan::SourceSpec;
use crate::storage::{
    Database,
    tests::Project,
    watch::{Peer, Registry},
};

type Rows = BTreeMap<String, Option<Vec<Scalar>>>;

fn images(changes: &Changes, table: &str) -> (SourceSpec, Rows) {
    let Changes::Tables(tables) = changes else {
        panic!("expected images, not a reset");
    };
    let TableChanges::Keys {
        recorded: Some(recorded),
        keys,
    } = &tables[table]
    else {
        panic!("expected images of {table}");
    };
    let rows = keys.iter().filter_map(|(id, change)| match change {
        RowChange::Changed {
            after: Image::Row(row),
            ..
        } => Some((id.clone(), Some(row.clone()))),
        RowChange::Changed {
            after: Image::Absent,
            ..
        } => Some((id.clone(), None)),
        _ => None,
    });
    (recorded.spec.clone(), rows.collect())
}

fn watched_item(project: &Project) -> (Database, Service, Registry, Peer) {
    let (mut db, actor, _) = item(project);
    let mut registry = Registry::new(db.id());
    let peer = Peer::new(std::num::NonZeroU64::MIN);
    db.store
        .transaction(Duration::from_secs(8), |tx| {
            registry
                .watch(
                    tx,
                    &compiled(tx),
                    peer,
                    &actor,
                    statement(r#"SELECT id, done FROM "sales.item" ORDER BY id"#, vec![]),
                )
                .map_err(|_| crate::storage::function_error("watch failed"))?;
            Ok(())
        })
        .unwrap();
    (db, actor, registry, peer)
}

#[test]
fn default_capture_drops_images_then_triggers_as_watches_leave() {
    use crate::storage::watch::{Next, WatchPlan};
    use ko_wire::protocol::tools::data::{Cell, Outcome};

    let project = Project::new();
    let (mut db, actor, mut registry, incremental_peer) = watched_item(&project);
    let peer = Peer::new(std::num::NonZeroU64::MAX);
    let budget = Duration::from_secs(8);
    let Outcome::Reset { watch, version, .. } = db
        .store
        .transaction(budget, |tx| {
            registry
                .watch(
                    tx,
                    &compiled(tx),
                    peer,
                    &actor,
                    statement(
                        r#"SELECT lower(id) AS id FROM "sales.item" ORDER BY id"#,
                        vec![],
                    ),
                )
                .map_err(|_| crate::storage::function_error("watch failed"))
        })
        .unwrap()
    else {
        panic!("expected fallback reset")
    };
    assert_eq!(registry.plan(peer, watch).unwrap(), WatchPlan::Sqlite);

    let write = |db: &mut Database, registry: &mut Registry, sql: &str| {
        let command = statement(sql, vec![]);
        db.sealed_write(
            budget,
            &actor,
            registry,
            (CapturePlan::default(), Some(Write::One(&command))),
            Observer::OFF,
            Ok::<_, ()>,
        )
        .ok()
        .unwrap()
        .capture
        .map(|(changes, _)| changes)
    };
    let changes = write(
        &mut db,
        &mut registry,
        &format!(r#"INSERT INTO "sales.item" (id, done, amount) VALUES ('{A}', 1, 10)"#),
    )
    .unwrap();
    assert!(!images(&changes, "sales.item").1.is_empty());
    registry.commit(changes);
    registry.retire_peer(incremental_peer);
    let changes = write(
        &mut db,
        &mut registry,
        &format!(r#"UPDATE "sales.item" SET id='{B}'"#),
    )
    .unwrap();
    assert_eq!(
        changes.key_sets(),
        BTreeMap::from([("sales.item".into(), BTreeSet::from([A.into(), B.into()]))])
    );
    assert!(matches!(
        &changes,
        Changes::Tables(tables)
            if matches!(tables["sales.item"], TableChanges::Keys { recorded: None, .. })
    ));
    registry.commit(changes);
    let Next::Ready(Outcome::Reset { items, .. }) = db
        .store
        .transaction(budget, |tx| {
            registry
                .next(tx, &compiled(tx), peer, watch, Some(version))
                .map_err(|_| crate::storage::function_error("watch refresh failed"))
        })
        .unwrap()
    else {
        panic!("expected refreshed fallback result")
    };
    assert_eq!(
        items.into_iter().map(|item| item.row.0).collect::<Vec<_>>(),
        [vec![Cell::Text { value: B.into() }]]
    );

    assert!(registry.unwatch(peer, watch));
    assert!(write(&mut db, &mut registry, r#"DELETE FROM "sales.item""#).is_none());
    assert_eq!(
        db.store
            .transaction(budget, |tx| tx.query_one(
                "SELECT count(*) FROM temp.sqlite_schema",
                [],
                |row| row.get::<_, i64>(0)
            ))
            .unwrap(),
        0
    );
    db.close().unwrap();
}

#[test]
fn projected_capture_orders_images_and_keeps_a_large_value() {
    let project = Project::new();
    let (mut db, actor, mut registry, peer) = watched_item(&project);
    let write = |db: &mut Database, registry: &mut Registry, commands: &[&str]| {
        db.capture_write_projected(
            &actor,
            registry,
            &commands
                .iter()
                .map(|sql| statement(sql, vec![]))
                .collect::<Vec<_>>(),
        )
    };
    let (_, changes) = write(&mut db, &mut registry, &[&format!(r#"INSERT INTO "sales.item" (rowid,id,done,amount) VALUES (1,'{A_RAW}',1,10),(2,'{B}',0,20)"#)]).unwrap();
    let (spec, rows) = images(&changes, "sales.item");
    assert_eq!(
        spec.columns
            .iter()
            .map(|c| c.name.as_str())
            .collect::<Vec<_>>(),
        ["done", "id"]
    );
    assert_eq!(
        rows[A_RAW],
        Some(vec![Scalar::Boolean(true), Scalar::Text(A_RAW.into())])
    );
    registry.commit(changes);
    let (_, changes) = write(&mut db, &mut registry, &[
        &format!(r#"INSERT INTO "sales.item" (id,done,amount) VALUES ('{B}',0,20) ON CONFLICT(id) DO NOTHING"#),
        &format!(r#"INSERT OR REPLACE INTO "sales.item" (rowid,id,done,amount) VALUES (1,'{B}',1,90)"#),
        &format!(r#"UPDATE "sales.item" SET id='{A}' WHERE id='{B}'"#),
        &format!(r#"UPDATE "sales.item" SET id='{B}',done=0 WHERE id='{A}'"#),
    ]).unwrap();
    assert_eq!(
        images(&changes, "sales.item").1,
        BTreeMap::from([
            (A.into(), None),
            (A_RAW.into(), None),
            (
                B.into(),
                Some(vec![Scalar::Boolean(false), Scalar::Text(B.into())])
            ),
        ])
    );
    registry.commit(changes);
    db.store
        .transaction(Duration::from_secs(8), |tx| {
            registry
                .watch(
                    tx,
                    &compiled(tx),
                    peer,
                    &actor,
                    statement(r#"SELECT id, label FROM "sales.item" ORDER BY id"#, vec![]),
                )
                .map_err(|_| crate::storage::function_error("watch failed"))?;
            Ok(())
        })
        .unwrap();
    let (_, changes) = write(
        &mut db,
        &mut registry,
        &[r#"UPDATE "sales.item" SET label=NULL"#],
    )
    .unwrap();
    assert_eq!(
        images(&changes, "sales.item").1[B],
        Some(vec![
            Scalar::Boolean(false),
            Scalar::Text(B.into()),
            Scalar::Null
        ])
    );
    registry.commit(changes);
    let (_, changes) = write(
        &mut db,
        &mut registry,
        &[r#"WITH RECURSIVE s(t, i) AS (
        VALUES('abc', 0) UNION ALL SELECT t || t, i+1 FROM s WHERE i < 22
    ) UPDATE "sales.item" SET label=(SELECT t FROM s WHERE i=22)"#],
    )
    .unwrap();
    let label = images(&changes, "sales.item").1[B].clone().unwrap().pop();
    assert!(matches!(label, Some(Scalar::Text(text)) if text.len() == 3 << 22));
    db.close().unwrap();
}

#[test]
fn reusable_layout_survives_aborted_teardown_and_rebuilds_after_definition() {
    for strategy in [
        CaptureStrategy::PersistentHeap,
        CaptureStrategy::PersistentRust,
    ] {
        let project = Project::new();
        let (mut db, actor, mut registry, peer) = watched_item(&project);
        let layout = |db: &mut Database| {
            db.store
                .transaction(Duration::from_secs(8), |tx| {
                    let mut query = tx.prepare(
                        "SELECT name FROM temp.sqlite_schema WHERE type='trigger' ORDER BY name",
                    )?;
                    query
                        .query_map([], |row| row.get::<_, String>(0))?
                        .collect::<rusqlite::Result<Vec<_>>>()
                })
                .unwrap()
        };
        let cold = [statement(
            &format!(r#"INSERT INTO "sales.item" (id,done,amount) VALUES ('{A}',1,10)"#),
            vec![],
        )];
        let warm = [statement(r#"UPDATE "sales.item" SET done=0"#, vec![])];
        db.capture_write(strategy, &actor, &mut registry, &cold)
            .unwrap();
        let original = layout(&mut db);
        db.capture_write(strategy, &actor, &mut registry, &warm)
            .unwrap();
        assert_eq!(layout(&mut db), original);
        let accessor = original.first().unwrap();
        let body = match strategy {
            CaptureStrategy::PersistentRust => "SELECT koapp_capture_record(0, NULL, 'fake')",
            _ => "SELECT rowid FROM temp.koapp_capture",
        };
        let spoof = [statement(
            &format!(r#"WITH "{accessor}" AS ({body}) SELECT * FROM "{accessor}""#),
            vec![],
        )];
        let rejected = db.sealed_write(
            Duration::from_secs(8),
            &actor,
            &mut registry,
            (CapturePlan::Keys(strategy), Some(Write::Batch(&spoof))),
            Observer::OFF,
            Ok::<_, ()>,
        );
        assert!(
            matches!(rejected, Err(crate::storage::TxnFailure::Rejected(WriteError::Query(QueryError::Statement(error)))) if error.to_string() == "reserved SQL capture name")
        );
        let update = [statement(r#"UPDATE "sales.item" SET done=1"#, vec![])];
        let rejected = db.sealed_write(
            Duration::from_secs(8),
            &actor,
            &mut registry,
            (CapturePlan::Keys(strategy), Some(Write::Batch(&update))),
            Observer::OFF,
            |_| Err::<(), _>("too large"),
        );
        assert!(matches!(
            rejected,
            Err(crate::storage::TxnFailure::Rejected(WriteError::Preflight(
                "too large"
            )))
        ));
        assert_eq!(
            db.store
                .transaction(Duration::from_secs(8), |tx| {
                    execute(
                        tx,
                        &statement(r#"SELECT done FROM "sales.item""#, vec![]),
                        Mode::Watch,
                    )
                })
                .unwrap()
                .rows,
            [vec![Scalar::Boolean(false)]]
        );
        let tampered = db.store.transaction(Duration::from_secs(8), |tx| {
            tx.execute_batch(&format!(r#"DROP TRIGGER temp."{accessor}""#))
        });
        assert_eq!(tampered.unwrap_err().kind(), ErrorKind::InvalidData);
        assert_eq!(layout(&mut db), original);
        let mut def: Definition = decode(ITEM.as_bytes()).unwrap();
        def.name = "Other".into();
        let aborted =
            db.store
                .checked_capture_transaction(Duration::from_secs(8), |tx, capture| {
                    capture.uninstall(tx)?;
                    define(tx, &actor, &def)?;
                    Err::<(), _>(crate::storage::function_error("abort definition"))
                });
        assert!(matches!(
            aborted,
            Err(crate::storage::TxnFailure::Rejected(_))
        ));
        assert_eq!(layout(&mut db), original);
        assert!(
            db.store
                .checked_capture_transaction(Duration::from_secs(8), |tx, capture| {
                    capture.uninstall(tx)?;
                    define(tx, &actor, &def)
                })
                .is_ok()
        );
        assert!(layout(&mut db).is_empty());
        let writes = [statement(
            &format!(r#"INSERT INTO "sales.other" (id,done,amount) VALUES ('{B}',0,20)"#),
            vec![],
        )];
        let (_, changes) = db
            .capture_write(strategy, &actor, &mut registry, &writes)
            .unwrap();
        assert_eq!(
            changes.key_sets(),
            BTreeMap::from([("sales.other".into(), BTreeSet::from([B.into()]))])
        );
        assert_eq!(layout(&mut db).len(), 6);
        registry.retire_peer(peer);
        assert!(
            db.capture_write(strategy, &actor, &mut registry, &spoof)
                .is_err()
        );
        assert_eq!(layout(&mut db).len(), 6);
        let (_, changes) = db
            .capture_write(strategy, &actor, &mut registry, &warm)
            .unwrap();
        assert_eq!(changes.key_sets(), BTreeMap::new());
        assert!(layout(&mut db).is_empty());
        db.close().unwrap();
    }
}

#[test]
fn reusable_capture_preserves_events_and_transaction_boundaries() {
    use CaptureStrategy::*;
    for strategy in [PerWrite, PerWriteShared, PersistentHeap, PersistentRust] {
        let project = Project::new();
        let (mut db, actor, mut registry, _) = watched_item(&project);
        let write = |db: &mut Database, registry: &mut Registry, commands: &[&str]| {
            db.capture_write(
                strategy,
                &actor,
                registry,
                &commands
                    .iter()
                    .map(|sql| statement(sql, vec![]))
                    .collect::<Vec<_>>(),
            )
        };
        let (_, changes) = write(&mut db, &mut registry, &[&format!(r#"INSERT INTO "sales.item" (rowid,id,done,amount) VALUES (1,'{A_RAW}',1,10),(2,'{B}',0,20)"#)]).unwrap();
        assert_eq!(
            changes.key_sets(),
            BTreeMap::from([(
                "sales.item".into(),
                BTreeSet::from([A_RAW.into(), B.into()])
            )])
        );
        registry.commit(changes);
        let forbidden = [
            "SAVEPOINT nested".to_owned(),
            "SELECT koapp_capture_record(0, NULL, 'a')".to_owned(),
            "SELECT active FROM temp.koapp_capture_ctl".to_owned(),
            format!(
                r#"INSERT OR FAIL INTO "sales.item" (id,done,amount) VALUES ('{C}',1,10),('{B}',0,10)"#
            ),
            format!(r#"INSERT OR ROLLBACK INTO "sales.item" (id,done,amount) VALUES ('{B}',0,10)"#),
            format!(r#"UPDATE "sales.item" SET id='{C}' WHERE id='{A_RAW}' RETURNING x'01'"#),
        ];
        for sql in &forbidden {
            assert!(
                write(&mut db, &mut registry, &[sql]).is_err(),
                "{strategy:?}: {sql}"
            );
        }
        let preserved = db
            .store
            .transaction(Duration::from_secs(8), |tx| {
                execute(
                    tx,
                    &statement(r#"SELECT id,done FROM "sales.item" ORDER BY rowid"#, vec![]),
                    Mode::Watch,
                )
            })
            .unwrap();
        assert_eq!(
            preserved.rows,
            [
                vec![Scalar::Text(A_RAW.into()), Scalar::Boolean(true)],
                vec![Scalar::Text(B.into()), Scalar::Boolean(false)]
            ]
        );
        let replacement = format!(
            r#"INSERT OR REPLACE INTO "sales.item" (rowid,id,done,amount) VALUES (1,'{B}',1,90)"#
        );
        let ignore =
            format!(r#"INSERT OR IGNORE INTO "sales.item" (id,done,amount) VALUES ('{B}',0,10)"#);
        let (results, changes) = write(&mut db, &mut registry, &[&ignore, &replacement]).unwrap();
        assert_eq!(
            results
                .iter()
                .map(|result| result.row_count)
                .collect::<Vec<_>>(),
            [0, 1]
        );
        assert_eq!(
            changes.key_sets(),
            BTreeMap::from([(
                "sales.item".into(),
                BTreeSet::from([A_RAW.into(), B.into()])
            )])
        );
        registry.commit(changes);
        let count = db
            .store
            .transaction(Duration::from_secs(8), |tx| {
                execute(
                    tx,
                    &statement(r#"SELECT id,amount FROM "sales.item""#, vec![]),
                    Mode::Watch,
                )
            })
            .unwrap();
        assert_eq!(
            count.rows,
            [vec![Scalar::Text(B.into()), Scalar::Integer(90)]]
        );
        db.close().unwrap();
    }
}

const A: &str = "00000000-0000-4000-8000-00000000000a";
const B: &str = "00000000-0000-4000-8000-00000000000b";
const C: &str = "00000000-0000-4000-8000-00000000000c";
const D: &str = "00000000-0000-4000-8000-00000000000d";
const A_RAW: &str = "00000000-0000-4000-8000-00000000000A";
const ITEM: &str = r#"{"name":"Item","schema":{"type":"object","additionalProperties":false,
    "properties":{"id":{"type":"string","format":"uuid"},"done":{"type":"boolean"},
    "amount":{"type":"integer"},"label":{"type":"string","minLength":2,"pattern":"\\S"},
    "dueAt":{"type":"string","format":"date-time"},"koapp_capture_note":{"type":"string"}},
    "required":["id","done","amount"]}}"#;

fn owner(db: &mut Database, name: &str) -> Service {
    db.enroll(
        &ServiceName::try_from(name.to_owned()).unwrap(),
        &EnrollmentSecret::try_from("1".repeat(64)).unwrap(),
        None,
        None,
    )
    .unwrap()
    .unwrap()
    .service
}

fn item(project: &Project) -> (Database, Service, Definition) {
    let mut db = project.open();
    let service = owner(&mut db, "sales");
    let def = decode(ITEM.as_bytes()).unwrap();
    db.store
        .transaction(Duration::from_secs(8), |tx| define(tx, &service, &def))
        .unwrap();
    (db, service, def)
}

fn statement(sql: &str, params: Vec<Scalar>) -> Statement {
    Statement {
        sql: sql.to_owned(),
        params,
    }
}

fn exec(tx: &Transaction<'_>, sql: &str) -> rusqlite::Result<QueryResult> {
    execute(tx, &statement(sql, vec![]), Mode::Execute)
}

fn insert(tx: &Transaction<'_>, id: &str) -> rusqlite::Result<QueryResult> {
    execute(
        tx,
        &statement(
            r#"INSERT INTO "sales.item" (id, done, amount) VALUES ($1, 1, 10)"#,
            vec![Scalar::Text(id.to_owned())],
        ),
        Mode::Execute,
    )
}

#[test]
fn schema_is_closed_persistent_and_owned() {
    for invalid in [
        ITEM.replace(r#""type":"boolean""#, r#""type":"boolean","format":"uuid""#),
        ITEM.replace(
            r#""type":"boolean""#,
            r#""anyOf":[{"type":"boolean"},{"type":"null","extra":1}]"#,
        ),
        ITEM.replace(r#""minLength":2"#, r#""minLength":null"#),
        ITEM.replace(r#""minLength":2"#, r#""minLength":-1"#),
    ] {
        assert!(
            decode::<Definition>(invalid.as_bytes()).is_err(),
            "{invalid}"
        );
    }
    let project = Project::new();
    let (mut db, service, def) = item(&project);
    let suffixed = owner(&mut db, "sales:team");
    db.store
        .transaction(Duration::from_secs(8), |tx| {
            let mut reordered = def.clone();
            reordered.schema.required.reverse();
            let changes = tx.total_changes();
            define(tx, &service, &reordered)?;
            assert_eq!(tx.total_changes(), changes);
            assert_eq!(
                active_definitions(tx)?.into_keys().collect::<Vec<_>>(),
                ["sales.item"]
            );
            for invalid in [
                ITEM.replace("Item", "item"),
                ITEM.replace("Item", "not.local"),
                ITEM.replace("\"done\":{", "\"ID\":{"),
                ITEM.replace("[\"id\",", "["),
                ITEM.replace("[\"id\",", "[\"id\",\"id\","),
            ] {
                let invalid = decode(invalid.as_bytes()).unwrap();
                assert!(define(tx, &service, &invalid).is_err());
            }
            let mut wrong = service.clone();
            wrong.id = A.to_owned().try_into().unwrap();
            assert!(define(tx, &wrong, &def).is_err());
            assert!(define(tx, &suffixed, &def).is_err());
            insert(tx, A)?;
            Ok(())
        })
        .unwrap();
    db.close().unwrap();
    let mut db = project.open();
    db.store
        .transaction(Duration::from_secs(8), |tx| {
            assert_eq!(
                exec(tx, r#"SELECT id FROM "sales.item""#)?.rows,
                [vec![Scalar::Text(A.into())]]
            );
            Ok(())
        })
        .unwrap();
    db.close().unwrap();
}

#[test]
fn keywords_constrain_writes_and_annotations_do_not_conflict() {
    const RULE: &str = r#"{"name":"rule","schema":{"type":"object","additionalProperties":false,
        "properties":{"id":{"type":"string","format":"uuid"},
        "kind":{"type":"string","enum":["a","b"]},
        "size":{"type":"integer","minimum":1,"maximum":9},
        "name":{"type":"string","maxLength":3},
        "day":{"anyOf":[{"type":"string","format":"date"},{"type":"null"}]}},
        "required":["id","kind","size","name"]}}"#;
    let broken = [
        "kind='c'",
        "size=0",
        "size=10",
        "name='abcd'",
        "day='2025-02-29'",
    ];
    let check = |tx: &Transaction<'_>| {
        for assignment in broken {
            let (column, value) = assignment.split_once('=').unwrap();
            let mut row = [
                ("id", format!("'{B}'")),
                ("kind", "'a'".into()),
                ("size", "1".into()),
                ("name", "'abc'".into()),
                ("day", "NULL".into()),
            ];
            row.iter_mut().find(|(name, _)| *name == column).unwrap().1 = value.into();
            let (columns, values): (Vec<_>, Vec<_>) = row.into_iter().unzip();
            for sql in [
                format!(
                    r#"INSERT INTO "sales.rule" ({}) VALUES ({})"#,
                    columns.join(","),
                    values.join(",")
                ),
                format!(r#"UPDATE "sales.rule" SET {assignment}"#),
            ] {
                let error = exec(tx, &sql).unwrap_err();
                assert_eq!(
                    error.sqlite_error_code(),
                    Some(rusqlite::ErrorCode::ConstraintViolation),
                    "{sql}"
                );
                assert!(
                    error.to_string().contains(&format!("sales.rule.{column}")),
                    "{error}"
                );
            }
        }
    };
    let project = Project::new();
    let mut db = project.open();
    let service = owner(&mut db, "sales");
    let described: Definition = decode(
        RULE.replace(r#""maxLength":3"#, r#""maxLength":3,"description":"new""#)
            .as_bytes(),
    )
    .unwrap();
    db.store
        .transaction(Duration::from_secs(8), |tx| {
            let definition = decode(RULE.as_bytes()).unwrap();
            define(tx, &service, &definition)?;
            exec(
                tx,
                &format!(
                    r#"INSERT INTO "sales.rule" (id,kind,size,name,day)
                    VALUES ('{A}','a',9,'abc','2024-02-29')"#
                ),
            )?;
            check(tx);
            define(tx, &service, &described)?;
            let bound = decode(RULE.replace(r#""maximum":9"#, r#""maximum":8"#).as_bytes());
            assert_eq!(
                define(tx, &service, &bound.unwrap())
                    .unwrap_err()
                    .to_string(),
                "SQL request conflicts with stored data"
            );
            Ok(())
        })
        .unwrap();
    db.close().unwrap();
    let mut db = project.open();
    db.store
        .transaction(Duration::from_secs(8), |tx| {
            let mut stored = described.clone();
            stored.schema.required.sort();
            assert_eq!(active_definitions(tx)?["sales.rule"], stored);
            check(tx);
            Ok(())
        })
        .unwrap();
    db.close().unwrap();
}

#[test]
fn rejects_modified_schema_at_reopen_and_execution() {
    for ddl in [
        "DROP TABLE koapp_definitions",
        "UPDATE koapp_definitions SET service_name='unknown'",
        "UPDATE koapp_definitions SET definition='{}'",
        "DELETE FROM koapp_definitions",
        r#"CREATE INDEX rogue ON "sales.item"(amount)"#,
        r#"CREATE TRIGGER rogue AFTER DELETE ON "sales.item" BEGIN DELETE FROM koapp_database; END"#,
        r#"CREATE TRIGGER "koapp_capture:sales.item:delete" AFTER DELETE ON other BEGIN SELECT 1; END"#,
        "CREATE TABLE pragma_module_list (name TEXT)",
        "CREATE TABLE pragma_database_list (name TEXT)",
        "CREATE TABLE pragma_foreign_key_list (name TEXT)",
        r#"CREATE TABLE dependent (id TEXT REFERENCES "sales.item"(id) ON DELETE CASCADE)"#,
        r#"DROP TABLE "sales.item"; CREATE VIEW "sales.item" AS SELECT * FROM other"#,
    ] {
        let project = Project::new();
        let (mut db, _, _) = item(&project);
        db.store
            .connection
            .execute_batch("CREATE TABLE other (id TEXT)")
            .unwrap();
        db.store.connection.execute_batch(ddl).unwrap();
        assert_eq!(
            db.store
                .transaction(Duration::from_secs(8), |tx| exec(tx, "SELECT 1"))
                .unwrap_err()
                .kind(),
            ErrorKind::InvalidData,
            "{ddl}"
        );
        db.close().unwrap();
        assert_eq!(
            Database::open(&project.target()).unwrap_err().kind(),
            ErrorKind::InvalidData,
            "{ddl}"
        );
    }
}

#[test]
fn integrity_check_rejects_rows_written_without_checks() {
    for value in [
        "id='bad-id'",
        "dueAt='not a timestamp'",
        "koapp_capture_note=CAST(x'feff' AS TEXT)",
    ] {
        let project = Project::new();
        let (mut db, _, _) = item(&project);
        db.store
            .transaction(Duration::from_secs(8), |tx| insert(tx, A))
            .unwrap();
        db.store
            .connection
            .execute_batch(&format!(
                r#"PRAGMA ignore_check_constraints=ON;
                UPDATE "sales.item" SET {value};
                PRAGMA ignore_check_constraints=OFF;"#
            ))
            .unwrap();
        db.close().unwrap();
        assert_eq!(
            Database::open(&project.target()).unwrap_err().kind(),
            ErrorKind::InvalidData,
            "{value}"
        );
    }
}

#[test]
fn checks_access_statement_shape_and_parameters() {
    let project = Project::new();
    let (mut db, _, _) = item(&project);
    db.store
        .transaction(Duration::from_secs(8), |tx| {
            tx.execute("CREATE TABLE other (id TEXT)", [])?;
            for denied in [
                "PRAGMA recursive_triggers=OFF",
                "CREATE TABLE no (id TEXT)",
                "SAVEPOINT x",
                "COMMIT",
                "ATTACH ':memory:' AS x",
                "SELECT name FROM sqlite_schema",
                "SELECT * FROM koapp_services",
                "SELECT * FROM main.koapp_definitions",
                "SELECT count(*) FROM other",
                "DELETE FROM koapp_database",
                "SELECT load_extension('missing')",
                "SELECT randomblob(1)",
                "SELECT * FROM pragma_table_info('other')",
                "SELECT count(*) FROM pragma_table_info('other')",
                "SELECT count(*) FROM json_each('[1,2]')",
                "SELECT count(*) FROM sqlite_schema",
                "SELECT count(*) FROM koapp_definitions",
                "WITH p AS (SELECT * FROM koapp_services) SELECT count(*) FROM p",
                "SELECT 1; SELECT 2",
                "SELECT 1; not sql",
                "SELECT 1\0",
                " ; -- only comment",
                "SELECT 1 AS dup, 2 AS dup WHERE FALSE",
                "SELECT x'00'",
                "SELECT CAST(x'ff' AS TEXT)",
                "SELECT 1e999",
            ] {
                assert!(exec(tx, denied).is_err(), "{denied}");
            }
            for denied in [
                "SELECT gen_random_uuid()",
                "SELECT datetime('now')",
                "SELECT CURRENT_TIMESTAMP",
                r#"INSERT INTO "sales.item" VALUES (1, 0, 'id', 'ok') RETURNING id"#,
            ] {
                assert!(
                    execute(tx, &statement(denied, vec![]), Mode::Watch).is_err(),
                    "{denied}"
                );
            }
            for sql in [
                "SELECT :a, :b",
                "SELECT $1, ?",
                "SELECT $1, $3",
                "SELECT ?2, ?1",
                "SELECT $01,$2",
                "SELECT $0,$2",
                "SELECT ?",
            ] {
                let params = vec![Scalar::Integer(1), Scalar::Integer(2)];
                assert!(
                    execute(tx, &statement(sql, params), Mode::Execute).is_err(),
                    "{sql}"
                );
            }
            let check = |sql, params| execute(tx, &statement(sql, params), Mode::Execute);
            for sql in ["SELECT $1, ?1", "SELECT ?, ?1"] {
                assert!(check(sql, vec![Scalar::Integer(1)]).is_err(), "{sql}");
            }
            assert_eq!(
                check(
                    r#"SELECT '?1' AS "?2", ? AS [?3] /* ?4 */ -- ?5"#,
                    vec![Scalar::Integer(1)]
                )?
                .rows,
                [vec![Scalar::Text("?1".into()), Scalar::Integer(1)]]
            );
            let result = check(
                "SELECT $2 AS b, $1 AS a, $2 AS c; /* end */",
                vec![Scalar::Integer(42), Scalar::Integer(1)],
            )?;
            assert_eq!(result.columns, ["b", "a", "c"]);
            assert_eq!(
                result.rows,
                [vec![
                    Scalar::Integer(1),
                    Scalar::Integer(42),
                    Scalar::Integer(1)
                ]]
            );
            assert_eq!(
                check(
                    "SELECT ? AS a, ? AS b",
                    vec![Scalar::Null, Scalar::Real(0.5)]
                )?
                .rows,
                [vec![Scalar::Null, Scalar::Real(0.5)]]
            );
            let result = execute(
                tx,
                &statement(
                    r#"WITH i AS (SELECT id FROM "sales.item") SELECT count(*) n FROM i"#,
                    vec![],
                ),
                Mode::Watch,
            )?;
            assert_eq!(result.sources, BTreeSet::from(["sales.item".into()]));
            assert_eq!(result.rows, [vec![Scalar::Integer(0)]]);
            let count = exec(tx, r#"SELECT count(*) FROM "Sales.Item""#)?;
            assert_eq!(count.sources, BTreeSet::from(["sales.item".into()]));
            assert_eq!(count.rows, [vec![Scalar::Integer(0)]]);
            Ok(())
        })
        .unwrap();
    db.close().unwrap();
}

#[test]
fn checks_types_constraints_and_returning() {
    let project = Project::new();
    let (mut db, _, _) = item(&project);
    db.store.transaction(Duration::from_secs(8), |tx| {
        for (id, done, amount, label) in [
            ("bad", "1", "10", "'ok'"), (A, "2", "10", "'ok'"), (A, "1", "-9007199254740992", "'ok'"),
            (A, "1", "9007199254740992", "'ok'"), (A, "1", "1.5", "'ok'"),
            (A, "1", "0", "'a'"), (A, "1", "0", "char(32,160)"),
            (A, "1", "0", "CAST(x'ff61' AS TEXT)"),
        ] {
            assert!(exec(tx, &format!(r#"INSERT INTO "sales.item" (id,done,amount,label) VALUES ('{id}',{done},{amount},{label})"#)).is_err());
        }
        for amount in [1e20, 9_007_199_254_740_992.0] {
            let insert = format!(r#"INSERT INTO "sales.item" (id,done,amount) VALUES ('{B}',1,?)"#);
            assert!(execute(tx, &statement(&insert, vec![Scalar::Real(amount)]), Mode::Execute).is_err(), "{amount}");
        }
        exec(tx, &format!(r#"INSERT INTO "sales.item" (id,done,amount) VALUES ('{B}',1,-9007199254740991)"#))?;
        assert_eq!(exec(tx, r#"SELECT amount FROM "sales.item""#)?.rows, [vec![Scalar::Integer(-9_007_199_254_740_991)]]);
        exec(tx, r#"DELETE FROM "sales.item""#)?;
        let result = exec(tx, &format!(r#"INSERT INTO "sales.item" (id,done,amount) VALUES ('{A}',1,9007199254740991) RETURNING rowid AS r, done AS d, +done AS e, amount AS a, label AS l"#))?;
        assert_eq!(result.row_count, 1);
        assert_eq!(result.rows, [vec![Scalar::Integer(1), Scalar::Boolean(true), Scalar::Integer(1), Scalar::Integer(9_007_199_254_740_991), Scalar::Null]]);
        let result = exec(tx, r#"SELECT count(*) AS n, sum(amount) AS cents FROM "sales.item""#)?;
        assert_eq!(result.rows, [vec![Scalar::Integer(1), Scalar::Integer(9_007_199_254_740_991)]]);
        assert_eq!(exec(tx, r#"UPDATE "sales.item" SET done=0, amount=1"#)?.row_count, 1);
        let result = exec(tx, r#"SELECT a.done AS d,b.amount AS n FROM "sales.item" a JOIN "sales.item" b ON a.id=b.id"#)?;
        assert_eq!(result.rows, [vec![Scalar::Boolean(false), Scalar::Integer(1)]]);
        Ok(())
    }).unwrap();
    db.close().unwrap();
}

#[test]
fn captures_raw_keys_rowid_replace_and_savepoint_rollback() {
    let project = Project::new();
    let (mut db, _, def) = item(&project);
    let prefixed = owner(&mut db, "koapp_capture_sales");
    let pragma = owner(&mut db, "pragma_sales");
    let changes = db.store.transaction(Duration::from_secs(8), |tx| {
        define(tx, &pragma, &def)?;
        let mut suffixed = def.clone();
        suffixed.name = "Item_Insert".into();
        define(tx, &prefixed, &suffixed)?;
        for source in ["koapp_capture_sales.item_insert", "pragma_sales.item"] {
            exec(tx, &format!(r#"INSERT INTO "{source}" (id,done,amount) VALUES ('{A}',1,10)"#))?;
        }
        insert(tx, A_RAW)?;
        insert(tx, B)?;
        begin_capture(tx)?;
        for name in [r#""koapp_capture:sales.item:insert""#, "[koapp_capture:sales.item:insert]", "'koapp_capture:sales.item:insert'", "`KOAPP_CAPTURE:sales.item:insert`"] {
            let spoof = format!("WITH {name} AS (SELECT rowid FROM temp.koapp_capture) SELECT * FROM {name}");
            assert_eq!(exec(tx, &spoof).unwrap_err().to_string(), "reserved SQL capture name");
        }
        let safe = exec(tx, r#"SELECT 'ordinary koapp_capture:sales.item:insert string' AS text
            /* "koapp_capture:sales.item:insert" */"#)?;
        assert_eq!(safe.rows, [vec![Scalar::Text("ordinary koapp_capture:sales.item:insert string".into())]]);
        assert_eq!(exec(tx, r#"SELECT id,koapp_capture_note FROM "koapp_capture_sales.item_insert""#)?.rows,
            [vec![Scalar::Text(A.into()),Scalar::Null]]);
        let count = exec(tx, r#"SELECT count(*) FROM "pragma_sales.item""#)?;
        assert_eq!(count.rows, [vec![Scalar::Integer(1)]]);
        assert_eq!(count.sources, BTreeSet::from(["pragma_sales.item".into()]));
        assert!(exec(tx, "SELECT * FROM temp.koapp_capture").is_err());
        tx.execute_batch("SAVEPOINT nested")?;
        insert(tx, D)?;
        tx.execute_batch("ROLLBACK TO nested; RELEASE nested")?;
        exec(tx, r#"UPDATE "sales.item" SET done=0 WHERE rowid=1"#)?;
        exec(tx, r#"DELETE FROM "sales.item" WHERE rowid=1"#)?;
        insert(tx, A_RAW)?;
        exec(tx, &format!(r#"UPDATE "sales.item" SET id='{A}' WHERE id='{A_RAW}'"#))?;
        exec(tx, &format!(r#"INSERT OR REPLACE INTO "sales.item" (rowid,id,done,amount) VALUES (2,'{C}',1,10)"#))?;
        finish_capture(tx)
    }).unwrap();
    assert_eq!(
        changes.key_sets(),
        BTreeMap::from([(
            "sales.item".into(),
            BTreeSet::from([A.into(), A_RAW.into(), B.into(), C.into()])
        )])
    );
    let empty = db
        .store
        .transaction(Duration::from_secs(8), |tx| {
            begin_capture(tx)?;
            finish_capture(tx)
        })
        .unwrap();
    assert_eq!(empty.key_sets(), BTreeMap::new());
    db.close().unwrap();
    project.open().close().unwrap();
}

#[test]
fn unfinished_capture_prevents_commit() {
    let project = Project::new();
    let (mut db, _, _) = item(&project);
    let result = db.store.transaction(Duration::from_secs(8), |tx| {
        begin_capture(tx)?;
        insert(tx, A)
    });
    assert_eq!(result.unwrap_err().kind(), ErrorKind::InvalidData);
    db.store
        .transaction(Duration::from_secs(8), |tx| {
            assert_eq!(
                exec(tx, r#"SELECT count(*) FROM "sales.item""#)?.rows,
                [vec![Scalar::Integer(0)]]
            );
            begin_capture(tx)?;
            assert_eq!(finish_capture(tx)?.key_sets(), BTreeMap::new());
            Ok(())
        })
        .unwrap();
    db.close().unwrap();
}

#[test]
fn capture_overflow_is_bounded_even_if_keys_repeat() {
    let project = Project::new();
    let (mut db, _, _) = item(&project);
    let changes = db.store.transaction(Duration::from_secs(8), |tx| {
        begin_capture(tx)?;
        exec(tx, r#"WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<10100)
            INSERT OR REPLACE INTO "sales.item" (id,done,amount) SELECT '00000000-0000-4000-8000-00000000000a',1,i FROM n"#)?;
        assert_eq!(tx.query_one("SELECT count(*) FROM temp.koapp_capture", [], |row| row.get::<_, i64>(0))?, 10001);
        finish_capture(tx)
    }).unwrap();
    assert_eq!(changes, Changes::Reset);
    db.close().unwrap();
}

#[test]
fn errors_roll_back_batch_partial_fail_and_returning_conversion() {
    let project = Project::new();
    let (mut db, _, _) = item(&project);
    db.store
        .transaction(Duration::from_secs(8), |tx| insert(tx, A))
        .unwrap();
    for sql in [
        format!(
            r#"INSERT OR FAIL INTO "sales.item" (id,done,amount) VALUES ('{B}',0,1),('{A}',0,1)"#
        ),
        format!(r#"UPDATE "sales.item" SET id='{B}' WHERE id='{A}' RETURNING x'01'"#),
    ] {
        let result = db.store.transaction(Duration::from_secs(8), |tx| {
            begin_capture(tx)?;
            execute_batch(
                tx,
                &[
                    statement(r#"UPDATE "sales.item" SET done=0"#, vec![]),
                    statement(&sql, vec![]),
                ],
            )?;
            finish_capture(tx)
        });
        assert!(result.is_err());
        db.store
            .transaction(Duration::from_secs(8), |tx| {
                begin_capture(tx)?;
                assert_eq!(finish_capture(tx)?.key_sets(), BTreeMap::new());
                assert_eq!(
                    exec(tx, r#"SELECT id,done FROM "sales.item""#)?.rows,
                    [vec![Scalar::Text(A.into()), Scalar::Boolean(true)]]
                );
                Ok(())
            })
            .unwrap();
    }
    db.close().unwrap();
}

#[test]
fn bounds_individual_and_batch_results() {
    let project = Project::new();
    let mut db = project.open();
    db.store.transaction(Duration::from_secs(8), |tx| {
        let repeat = |n| format!("WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<{n}) SELECT $1 AS text FROM n");
        let text = Scalar::Text("a".repeat(128 * 1024));
        let too_many = statement(&repeat(11), vec![text.clone()]);
        assert!(execute(tx, &too_many, Mode::Execute).is_err());
        assert!(exec(tx, &repeat(10001).replace("$1", "i")).is_err());
        let job = statement(&repeat(6), vec![text]);
        assert_eq!(execute(tx, &job, Mode::Execute)?.row_count, 6);
        assert!(execute_batch(tx, &[job.clone(), job]).is_err());
        assert!(execute_batch(tx, &vec![statement("SELECT 1", vec![]); 33]).is_err());
        Ok(())
    }).unwrap();
    db.close().unwrap();
}

#[test]
fn reference_queries_cover_the_four_sales_shapes() {
    let project = Project::new();
    let mut db = project.open();
    let sales = owner(&mut db, "sales");
    let customer = decode(br#"{"name":"Customer","schema":{"type":"object","additionalProperties":false,
        "properties":{"id":{"type":"string","format":"uuid"},"region":{"type":"string"},"name":{"type":"string"}},
        "required":["id","region","name"]}}"#).unwrap();
    let order = decode(br#"{"name":"Order","schema":{"type":"object","additionalProperties":false,
        "properties":{"id":{"type":"string","format":"uuid"},"customerId":{"type":"string","format":"uuid"},
        "amountCents":{"type":"integer"},"status":{"type":"string"},
        "dueAt":{"anyOf":[{"type":"string","format":"date-time"},{"type":"null"}]}},
        "required":["id","customerId","amountCents","status","dueAt"]}}"#).unwrap();
    let date = "2026-03-01T10:00:00Z";
    db.store.transaction(Duration::from_secs(8), |tx| {
        define(tx, &sales, &customer)?;
        define(tx, &sales, &order)?;
        exec(tx, &format!(r#"INSERT INTO "sales.customer" (id,region,name) VALUES ('{A}','west','Ada'),('{B}','east','Bea')"#))?;
        exec(tx, &format!(r#"INSERT INTO "sales.order" (id,customerId,amountCents,status,dueAt) VALUES
            ('{A}','{A}',10,'open',NULL),('{B}','{A}',20,'open','{date}'),('{C}','{B}',30,'paid',NULL)"#))?;
        assert!(exec(tx, r#"UPDATE "sales.order" SET dueAt='not a date'"#).is_err());
        let text = |s: &str| Scalar::Text(s.to_owned());
        let n = Scalar::Integer;
        let snapshots = || {
            let queries = [
                r#"SELECT o.id,o.status,o.dueAt FROM "sales.order" o ORDER BY o.status,o.dueAt NULLS LAST,o.id"#,
                r#"SELECT o.status,COUNT(*) AS n,SUM(o.amountCents) AS cents FROM "sales.order" o GROUP BY o.status ORDER BY o.status"#,
                r#"SELECT o.id,c.name FROM "sales.order" o JOIN "sales.customer" c ON o.customerId=c.id ORDER BY o.id"#,
                r#"SELECT c.region,COUNT(*) AS n,SUM(o.amountCents) AS cents FROM "sales.order" o JOIN "sales.customer" c ON o.customerId=c.id GROUP BY c.region ORDER BY c.region"#,
            ];
            queries.iter().map(|sql| execute(tx, &statement(sql, vec![]), Mode::Watch)).collect::<rusqlite::Result<Vec<_>>>()
        };
        let [book, statuses, customers, regions]: [QueryResult; 4] = snapshots()?.try_into().unwrap();
        let both = BTreeSet::from(["sales.customer".into(), "sales.order".into()]);
        assert_eq!(book.rows, [vec![text(B),text("open"),text(date)],vec![text(A),text("open"),Scalar::Null],vec![text(C),text("paid"),Scalar::Null]]);
        assert_eq!(statuses.rows, [vec![text("open"),n(2),n(30)],vec![text("paid"),n(1),n(30)]]);
        assert_eq!(statuses.sources, BTreeSet::from(["sales.order".into()]));
        assert_eq!(customers.rows, [vec![text(A),text("Ada")],vec![text(B),text("Ada")],vec![text(C),text("Bea")]]);
        assert_eq!(customers.sources, both);
        assert_eq!(regions.rows, [vec![text("east"),n(1),n(30)],vec![text("west"),n(2),n(30)]]);
        assert_eq!(regions.sources, both);
        begin_capture(tx)?;
        exec(tx, &format!(r#"UPDATE "sales.customer" SET region='east',name='Ava' WHERE id='{A}'"#))?;
        exec(tx, &format!(r#"UPDATE "sales.order" SET status='paid',amountCents=40 WHERE id='{B}'"#))?;
        exec(tx, &format!(r#"DELETE FROM "sales.order" WHERE id IN ('{A}','{C}')"#))?;
        assert_eq!(finish_capture(tx)?.key_sets(), BTreeMap::from([
            ("sales.customer".into(),BTreeSet::from([A.into()])), ("sales.order".into(),BTreeSet::from([A.into(),B.into(),C.into()])),
        ]));
        let [book, statuses, customers, regions]: [QueryResult; 4] = snapshots()?.try_into().unwrap();
        assert_eq!(book.rows, [vec![text(B),text("paid"),text(date)]]);
        assert_eq!(statuses.rows, [vec![text("paid"),n(1),n(40)]]);
        assert_eq!(customers.rows, [vec![text(B),text("Ava")]]);
        assert_eq!(regions.rows, [vec![text("east"),n(1),n(40)]]);
        exec(tx, r#"DELETE FROM "sales.customer""#)?;
        assert_eq!(snapshots()?.into_iter().map(|r| r.row_count).collect::<Vec<_>>(), [1,1,0,0]);
        Ok(())
    }).unwrap();
    db.close().unwrap();
}

const READING: &str = r#"{"name":"reading","schema":{"type":"object","additionalProperties":false,
    "properties":{"id":{"type":"string","format":"uuid"},"x":{"type":"number"},
    "y":{"anyOf":[{"type":"number"},{"type":"null"}]}},"required":["id","x"]}}"#;

fn reading(tx: &Transaction<'_>, x: &str, y: &str) -> rusqlite::Result<QueryResult> {
    exec(
        tx,
        &format!(r#"INSERT OR REPLACE INTO "sales.reading" (id,x,y) VALUES ('{A}',{x},{y})"#),
    )
}

#[test]
fn number_columns_store_finite_reals_only() {
    let project = Project::new();
    let mut db = project.open();
    let service = owner(&mut db, "sales");
    db.store
        .transaction(Duration::from_secs(8), |tx| {
            define(tx, &service, &decode(READING.as_bytes()).unwrap())?;
            for (input, stored) in [
                ("1", 1.0),
                ("1.7976931348623157e308", f64::MAX),
                ("-1.7976931348623157e308", f64::MIN),
            ] {
                reading(tx, input, "NULL")?;
                assert_eq!(
                    exec(tx, r#"SELECT x,y FROM "sales.reading""#)?.rows,
                    [vec![Scalar::Real(stored), Scalar::Null]]
                );
            }
            for bad in ["9e999", "-9e999", "'abc'"] {
                assert!(reading(tx, bad, "NULL").is_err(), "{bad}");
                assert!(reading(tx, "1", bad).is_err(), "{bad}");
            }
            assert!(reading(tx, "NULL", "NULL").is_err());
            let real = |sql: &str, value| {
                execute(
                    tx,
                    &statement(sql, vec![Scalar::Real(value)]),
                    Mode::Execute,
                )
            };
            real(r#"UPDATE "sales.reading" SET x=?"#, 1e20)?;
            assert_eq!(
                exec(tx, r#"SELECT x FROM "sales.reading""#)?.rows,
                [vec![Scalar::Real(1e20)]]
            );
            execute(
                tx,
                &statement(
                    r#"UPDATE "sales.reading" SET x=?"#,
                    vec![Scalar::Real(-0.0)],
                ),
                Mode::Execute,
            )?;
            let rows = exec(tx, r#"SELECT x FROM "sales.reading""#)?.rows;
            assert!(
                matches!(rows.as_slice(), [row] if matches!(row.as_slice(), [Scalar::Real(x)] if x.to_bits() == 0.0_f64.to_bits())),
                "{rows:?}"
            );
            Ok(())
        })
        .unwrap();
    db.close().unwrap();
    let mut db = project.open();
    let mut registry = Registry::new(db.id());
    let definition = decode(br#"{"name":"both","schema":{"type":"object","additionalProperties":false,
        "properties":{"id":{"type":"string","format":"uuid"},"n":{"type":"integer"},"x":{"type":"number"}},
        "required":["id","n","x"]}}"#).unwrap();
    db.store
        .transaction(Duration::from_secs(8), |tx| {
            assert_eq!(
                exec(tx, r#"SELECT x,y FROM "sales.reading""#)?.rows,
                [vec![Scalar::Real(0.0), Scalar::Null]]
            );
            exec(
                tx,
                &format!(r#"INSERT INTO "sales.reading" (id,x) VALUES ('{B}',2)"#),
            )?;
            registry
                .watch(
                    tx,
                    &compiled(tx),
                    Peer::new(std::num::NonZeroU64::MIN),
                    &service,
                    statement(r#"SELECT id, x FROM "sales.reading" ORDER BY id"#, vec![]),
                )
                .map_err(|_| crate::storage::function_error("watch failed"))?;
            define(tx, &service, &definition)?;
            exec(
                tx,
                &format!(r#"INSERT INTO "sales.both" VALUES ('{A}',-1,-1)"#),
            )?;
            assert_eq!(
                exec(tx, r#"SELECT n,x FROM "sales.both""#)?.rows,
                [vec![Scalar::Integer(-1), Scalar::Real(-1.0)]]
            );
            Ok(())
        })
        .unwrap();
    db.close().unwrap();
}

#[test]
fn projected_images_equal_the_stored_values_bit_for_bit() {
    let project = Project::new();
    let mut db = project.open();
    let service = owner(&mut db, "sales");
    let definition = decode(br#"{"name":"reading","schema":{"type":"object","additionalProperties":false,
        "properties":{"id":{"type":"string","format":"uuid"},"n":{"type":"integer"},"x":{"type":"number"}},
        "required":["id","n","x"]}}"#).unwrap();
    db.store
        .transaction(Duration::from_secs(8), |tx| {
            define(tx, &service, &definition)
        })
        .unwrap();
    let mut registry = Registry::new(db.id());
    let peer = Peer::new(std::num::NonZeroU64::MIN);
    db.store
        .transaction(Duration::from_secs(8), |tx| {
            registry
                .watch(
                    tx,
                    &compiled(tx),
                    peer,
                    &service,
                    statement(
                        r#"SELECT id, n, x FROM "sales.reading" ORDER BY id"#,
                        vec![],
                    ),
                )
                .map_err(|_| crate::storage::function_error("watch failed"))?;
            Ok(())
        })
        .unwrap();
    let insert = |n: i64, x: &str, params| {
        statement(
            &format!(r#"INSERT OR REPLACE INTO "sales.reading" (id,n,x) VALUES ('{A}',{n},{x})"#),
            params,
        )
    };
    for write in [
        insert(-3, "?", vec![Scalar::Real(-0.0)]),
        insert(4, "-0.0", vec![]),
        insert(-9_007_199_254_740_991, "5", vec![]),
        statement(
            r#"UPDATE "sales.reading" SET x=?"#,
            vec![Scalar::Real(-0.0)],
        ),
        insert(7, "1.5", vec![]),
    ] {
        let (_, changes) = db
            .capture_write_projected(&service, &mut registry, &[write])
            .unwrap();
        let (spec, rows) = images(&changes, "sales.reading");
        let columns = spec
            .columns
            .iter()
            .map(|column| column.name.as_str())
            .collect::<Vec<_>>()
            .join(",");
        let stored = db
            .store
            .transaction(Duration::from_secs(8), |tx| {
                exec(tx, &format!(r#"SELECT {columns} FROM "sales.reading""#))
            })
            .unwrap()
            .rows;
        // Debug text tells -0.0 from 0.0 and a real from an integer.
        assert_eq!(
            format!("{:?}", rows[A]),
            format!("{:?}", stored.first()),
            "{columns}"
        );
        registry.commit(changes);
    }
    db.close().unwrap();
}

const _: fn() = || {
    fn shared<T: Send + Sync>() {}
    shared::<store::Compiled>();
    shared::<store::SchemaStore>();
};

fn extra(annotations: &str, field: &str) -> Definition {
    let json = format!(
        r#"{{"name":"Extra","schema":{{"type":"object","additionalProperties":false,{annotations}
        "properties":{{"id":{{"type":"string","format":"uuid"}},{field}}},"required":["id"]}}}}"#
    );
    decode(json.as_bytes()).unwrap()
}

fn second(db: &mut Database) -> rusqlite::Connection {
    let entropy = std::fs::File::open("/dev/urandom").unwrap();
    db.store.files.connect(entropy).unwrap()
}

fn write(db: &rusqlite::Connection) -> Transaction<'_> {
    Transaction::new_unchecked(db, rusqlite::TransactionBehavior::Immediate).unwrap()
}

fn read(db: &rusqlite::Connection) -> Transaction<'_> {
    Transaction::new_unchecked(db, rusqlite::TransactionBehavior::Deferred).unwrap()
}

fn latest(store: &SchemaStore, tx: &Transaction<'_>) -> std::sync::Arc<Compiled> {
    store.transaction().load(tx).unwrap()
}

fn define_new(store: &SchemaStore, tx: &Transaction<'_>, actor: &Service, definition: &Definition) {
    define_in(&store.transaction(), tx, actor, definition).unwrap();
}

fn select(
    tx: &Transaction<'_>,
    compiled: &std::sync::Arc<Compiled>,
    column: &str,
) -> Result<QueryResult, QueryError> {
    QueryContext::with(tx, compiled).unwrap().run(
        &statement(&format!(r#"SELECT {column} FROM "sales.extra""#), vec![]),
        Mode::Execute,
        &mut (1 << 20),
    )
}

fn stored_json(tx: &Transaction<'_>, source: &str) -> String {
    tx.query_one(
        "SELECT definition FROM koapp_definitions WHERE source = ?1",
        [source],
        |row| row.get(0),
    )
    .unwrap()
}

#[test]
fn a_rolled_back_define_leaves_nothing_at_its_schema_version() {
    let project = Project::new();
    let (mut db, actor, _) = item(&project);
    let other = second(&mut db);
    let store = SchemaStore::default();
    let first = extra("", r#""a":{"type":"string"}"#);
    let tx = write(&db.store.connection);
    let schema = store.transaction();
    define_in(&schema, &tx, &actor, &first).unwrap();
    let compiled = schema.load(&tx).unwrap();
    let version = compiled.version;
    select(&tx, &compiled, "a").unwrap();
    // A second view of the same transaction has no DDL mark.
    store.transaction().load(&tx).unwrap();
    drop(tx);

    let tx = write(&db.store.connection);
    let schema = store.transaction();
    define_in(&schema, &tx, &actor, &extra("", r#""b":{"type":"string"}"#)).unwrap();
    assert_eq!(schema.load(&tx).unwrap().version, version);
    tx.commit().unwrap();

    for connection in [&db.store.connection, &other] {
        let tx = read(connection);
        let compiled = latest(&store, &tx);
        assert_eq!(compiled.version, version);
        assert_eq!(compiled.database, db.id);
        select(&tx, &compiled, "b").unwrap();
        assert!(select(&tx, &compiled, "a").is_err());
        let columns = &compiled.schema.tables["sales.extra"]
            .definition
            .schema
            .properties;
        assert_eq!(columns.keys().collect::<Vec<_>>(), ["b", "id"]);
    }
}

#[test]
fn a_load_after_ddl_stores_nothing() {
    let project = Project::new();
    let (db, actor, _) = item(&project);
    let store = SchemaStore::default();
    let tx = write(&db.store.connection);
    let schema = store.transaction();
    define_in(&schema, &tx, &actor, &extra("", r#""a":{"type":"string"}"#)).unwrap();
    let first = schema.load(&tx).unwrap();
    let again = schema.load(&tx).unwrap();
    assert!(!std::sync::Arc::ptr_eq(&first, &again));
    tx.commit().unwrap();
    let tx = read(&db.store.connection);
    assert!(!std::sync::Arc::ptr_eq(&first, &latest(&store, &tx)));
}

#[test]
fn a_store_with_old_annotations_does_not_hide_a_change() {
    let project = Project::new();
    let (mut db, actor, _) = item(&project);
    let other = second(&mut db);
    let store = SchemaStore::default();
    let old = extra(r#""description":"old","#, r#""a":{"type":"string"}"#);
    let new = extra(r#""description":"new","#, r#""a":{"type":"string"}"#);
    let tx = write(&db.store.connection);
    define_new(&store, &tx, &actor, &old);
    tx.commit().unwrap();
    let held = latest(&store, &read(&other));

    for (definition, description) in [(&new, "new"), (&old, "old")] {
        let tx = write(&db.store.connection);
        define_new(&store, &tx, &actor, definition);
        assert!(stored_json(&tx, "sales.extra").contains(description));
        tx.commit().unwrap();
    }
    assert!(std::sync::Arc::ptr_eq(
        &held,
        &latest(&store, &read(&other))
    ));
}

#[test]
fn a_long_read_keeps_its_definitions_and_does_not_replace_the_newest() {
    let project = Project::new();
    let (mut db, actor, _) = item(&project);
    let other = second(&mut db);
    let store = SchemaStore::default();
    let long = read(&other);
    let old_version: i64 = long
        .query_one("PRAGMA schema_version", [], |row| row.get(0))
        .unwrap();

    let tx = write(&db.store.connection);
    define_new(&store, &tx, &actor, &extra("", r#""a":{"type":"string"}"#));
    tx.commit().unwrap();
    let newest = latest(&store, &read(&db.store.connection));

    let old = latest(&store, &long);
    assert_ne!(old.version, newest.version);
    assert_eq!(
        long.query_one("PRAGMA schema_version", [], |row| row.get::<_, i64>(0))
            .unwrap(),
        old_version
    );
    assert!(!old.schema.tables.contains_key("sales.extra"));
    assert!(select(&long, &old, "a").is_err());
    assert!(std::sync::Arc::ptr_eq(
        &newest,
        &latest(&store, &read(&db.store.connection))
    ));
}

#[test]
fn compiled_definitions_change_only_with_the_ddl() {
    let project = Project::new();
    let (db, actor, _) = item(&project);
    let compile = |definition: &Definition| {
        let tx = write(&db.store.connection);
        let schema = SchemaStore::default().transaction();
        define_in(&schema, &tx, &actor, definition).unwrap();
        let compiled = schema.load(&tx).unwrap();
        let ddl: String = tx
            .query_one(
                "SELECT sql FROM sqlite_schema WHERE name = 'sales.extra'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        (
            compiled.schema.tables["sales.extra"].definition.clone(),
            ddl,
        )
    };
    let string = r#""a":{"type":"string"},"b":{"type":"integer"}"#;
    let base = compile(&extra("", string));
    for field in [
        r#""a":{"type":"boolean"},"b":{"type":"integer"}"#,
        r#""a":{"type":"string","enum":["x"]},"b":{"type":"integer"}"#,
        r#""a":{"type":"string","minLength":1},"b":{"type":"integer"}"#,
        r#""a":{"type":"string","maxLength":1},"b":{"type":"integer"}"#,
        r#""a":{"type":"string","pattern":"\\S"},"b":{"type":"integer"}"#,
        r#""a":{"type":"string","format":"email"},"b":{"type":"integer"}"#,
        r#""a":{"type":"string","title":"t"},"b":{"type":"integer"}"#,
        r#""a":{"type":"string","description":"d"},"b":{"type":"integer"}"#,
        r#""a":{"type":"string"},"b":{"type":"integer","minimum":1}"#,
        r#""a":{"type":"string"},"b":{"type":"integer","maximum":1}"#,
        r#""a":{"type":"string"},"b":{"type":"integer","exclusiveMinimum":1}"#,
        r#""a":{"type":"string"},"b":{"type":"integer","exclusiveMaximum":1}"#,
        r#""a":{"type":"string"},"b":{"type":"integer","multipleOf":2}"#,
        r#""b":{"type":"integer"},"a":{"type":"string"}"#,
    ] {
        let (definition, ddl) = compile(&extra("", field));
        assert!(ddl != base.1 || definition == base.0, "{field}");
    }
    // The one exception. `define` refuses this change for an existing table.
    let nullable = r#""a":{"anyOf":[{"type":"string"},{"type":"null"}]},"b":{"type":"integer"}"#;
    let (definition, ddl) = compile(&extra("", nullable));
    assert!(ddl == base.1 && definition != base.0);
    let (definition, _) = compile(&extra(r#""title":"t","description":"d","#, string));
    assert_eq!(definition, base.0);
    let mut required = extra("", string);
    required.schema.required.push("a".into());
    assert_ne!(compile(&required).1, base.1);
}

#[test]
fn a_failed_load_stores_nothing() {
    let project = Project::new();
    let (db, _, _) = item(&project);
    let store = SchemaStore::default();
    db.store
        .connection
        .execute(r#"ALTER TABLE "sales.item" ADD COLUMN other TEXT"#, [])
        .unwrap();
    for _ in 0..2 {
        let tx = read(&db.store.connection);
        let schema = store.transaction();
        assert!(schema.load(&tx).is_err());
        assert!(schema.failed());
    }
    db.store
        .connection
        .execute(r#"ALTER TABLE "sales.item" DROP COLUMN other"#, [])
        .unwrap();
    latest(&store, &read(&db.store.connection));
}

/// Names of one connection which the authorizer must not take for a CTE.
fn names(db: &rusqlite::Connection) -> BTreeSet<String> {
    let mut statement = db
        .prepare(
            "SELECT lower(name) FROM main.sqlite_schema WHERE type IN ('table', 'view')
             UNION SELECT lower(name) FROM temp.sqlite_schema WHERE type IN ('table', 'view')
             UNION SELECT lower(name) FROM pragma_module_list",
        )
        .unwrap();
    statement
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap()
}

#[test]
fn compiled_names_cover_every_connection() {
    let project = Project::new();
    let (mut db, actor, mut registry, _) = watched_item(&project);
    let plain = second(&mut db);
    let compiled = latest(&SchemaStore::default(), &read(&plain));
    db.capture_write(
        CaptureStrategy::PersistentHeap,
        &actor,
        &mut registry,
        &[statement(
            r#"INSERT INTO "sales.item" (id, done, amount) VALUES ($1, 1, 10)"#,
            vec![Scalar::Text(A.to_owned())],
        )],
    )
    .unwrap();
    let pool = crate::storage::transactions::Pool::open(&mut db).unwrap();
    let pooled = pool.connections().next().unwrap();
    for connection in [&db.store.connection, pooled] {
        // SQLite registers some modules at their first use.
        for module in ["json_each", "json_tree", "jsonb_each", "jsonb_tree"] {
            let _ = connection.prepare(&format!("SELECT * FROM {module}('[]')"));
        }
        let names = names(connection);
        let missing = names
            .iter()
            .filter(|name| !compiled.schema.non_ctes.contains(*name))
            .collect::<Vec<_>>();
        assert!(missing.is_empty(), "{missing:?}");
    }
    assert!(names(&db.store.connection).contains("koapp_capture_ctl"));
    pool.close().unwrap();
}
