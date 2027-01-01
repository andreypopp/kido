#![allow(clippy::unwrap_used)]

use crate::TableName;
use std::{
    collections::{BTreeMap, BTreeSet},
    io::ErrorKind,
    time::Duration,
};

use crate::storage::hooks::{Connection, Transaction};
use ko_wire::protocol::{
    decode,
    tools::{EnrollmentSecret, Service, ServiceName},
};

mod json;

use super::*;
use super::{Compiled, QueryContext, SchemaStore, define_in, verdicts};
use crate::ipc::GUARD;
use crate::ivm_plan::SourceSpec;
use crate::storage::tests::js;
use crate::storage::{
    Database,
    cancel::Cancel,
    tests::Project,
    watch::{Peer, Registry},
};
use ko_wire::protocol::tools::data::{Index, IndexColumn, Operation};

type Rows = BTreeMap<String, Option<Vec<Scalar>>>;

fn images(changes: &Changes, table: &str) -> (SourceSpec, Rows) {
    let Changes::Tables(tables) = changes else {
        panic!("expected images, not a reset");
    };
    let TableChanges::Keys {
        recorded: Some(recorded),
        keys,
    } = &tables[&table.into()]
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
        .transaction(GUARD, |tx| {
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
    let budget = GUARD;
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
                        r#"SELECT lower(id) AS id FROM "sales.item" WHERE EXISTS (SELECT 1) ORDER BY id"#,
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
            if matches!(tables[&"sales.item".into()], TableChanges::Keys { recorded: None, .. })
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
    let (_, changes) = write(&mut db, &mut registry, &[&format!(r#"INSERT INTO "sales.item" (rowid,id,done,amount) VALUES (1,'{BEFORE_A}',1,10),(2,'{B}',0,20)"#)]).unwrap();
    let (spec, rows) = images(&changes, "sales.item");
    assert_eq!(
        spec.columns
            .iter()
            .map(|c| c.name.as_str())
            .collect::<Vec<_>>(),
        ["done", "id"]
    );
    assert_eq!(
        rows[BEFORE_A],
        Some(vec![Scalar::Boolean(true), Scalar::Text(BEFORE_A.into())])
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
            (BEFORE_A.into(), None),
            (
                B.into(),
                Some(vec![Scalar::Boolean(false), Scalar::Text(B.into())])
            ),
        ])
    );
    registry.commit(changes);
    db.store
        .transaction(GUARD, |tx| {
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
        &[r#"UPDATE "sales.item" SET label='set'"#],
    )
    .unwrap();
    assert_eq!(
        images(&changes, "sales.item").1[B],
        Some(vec![
            Scalar::Boolean(false),
            Scalar::Text(B.into()),
            Scalar::Text("set".into())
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
                .transaction(GUARD, |tx| {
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
            GUARD,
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
            GUARD,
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
            js::table(
                &db.store
                    .transaction(GUARD, |tx| {
                        execute(
                            tx,
                            &statement(r#"SELECT done FROM "sales.item""#, vec![]),
                            Mode::Watch,
                        )
                    })
                    .unwrap()
                    .rows
            ),
            js::table(&[vec![Scalar::Boolean(false)]])
        );
        let tampered = db.store.transaction(GUARD, |tx| {
            tx.execute_batch(&format!(r#"DROP TRIGGER temp."{accessor}""#))
        });
        assert_eq!(tampered.unwrap_err().kind(), ErrorKind::InvalidData);
        assert_eq!(layout(&mut db), original);
        let def = item_named("Other");
        let aborted = db.store.checked_capture_transaction(GUARD, |tx, capture| {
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
                .checked_capture_transaction(GUARD, |tx, capture| {
                    capture.uninstall(tx)?;
                    define(tx, &actor, &def)
                })
                .is_ok()
        );
        assert!(layout(&mut db).is_empty());
        let writes = [statement(
            &format!(
                r#"INSERT INTO "sales.other" (id,done,amount) VALUES ('{}',0,20)"#,
                of("other", B)
            ),
            vec![],
        )];
        let (_, changes) = db
            .capture_write(strategy, &actor, &mut registry, &writes)
            .unwrap();
        assert_eq!(
            changes.key_sets(),
            BTreeMap::from([("sales.other".into(), BTreeSet::from([of("other", B)]))])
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
        let (_, changes) = write(&mut db, &mut registry, &[&format!(r#"INSERT INTO "sales.item" (rowid,id,done,amount) VALUES (1,'{BEFORE_A}',1,10),(2,'{B}',0,20)"#)]).unwrap();
        assert_eq!(
            changes.key_sets(),
            BTreeMap::from([(
                "sales.item".into(),
                BTreeSet::from([BEFORE_A.into(), B.into()])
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
            format!(r#"UPDATE "sales.item" SET id='{C}' WHERE id='{BEFORE_A}' RETURNING x'01'"#),
        ];
        for sql in &forbidden {
            assert!(
                write(&mut db, &mut registry, &[sql]).is_err(),
                "{strategy:?}: {sql}"
            );
        }
        let preserved = db
            .store
            .transaction(GUARD, |tx| {
                execute(
                    tx,
                    &statement(r#"SELECT id,done FROM "sales.item" ORDER BY rowid"#, vec![]),
                    Mode::Watch,
                )
            })
            .unwrap();
        assert_eq!(
            js::table(&preserved.rows),
            js::table(&[
                vec![Scalar::Text(BEFORE_A.into()), Scalar::Boolean(true)],
                vec![Scalar::Text(B.into()), Scalar::Boolean(false)]
            ])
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
                BTreeSet::from([BEFORE_A.into(), B.into()])
            )])
        );
        registry.commit(changes);
        let count = db
            .store
            .transaction(GUARD, |tx| {
                execute(
                    tx,
                    &statement(r#"SELECT id,amount FROM "sales.item""#, vec![]),
                    Mode::Watch,
                )
            })
            .unwrap();
        assert_eq!(
            js::table(&count.rows),
            js::table(&[vec![Scalar::Text(B.into()), Scalar::Integer(90)]])
        );
        db.close().unwrap();
    }
}

const A: &str = "item_0000000000000000000a";
const B: &str = "item_0000000000000000000b";
const C: &str = "item_0000000000000000000c";
const D: &str = "item_0000000000000000000d";
const BEFORE_A: &str = "item_00000000000000000009";
const ITEM: &str = r#"{"name":"Item","schema":{"type":"object","additionalProperties":false,
    "properties":{"id":{"type":"string","pattern":"^item_[0-9a-hjkmnp-tv-z]{20}$"},"done":{"type":"boolean"},
    "amount":{"type":"integer"},"label":{"type":"string","minLength":2,"pattern":"\\S"},
    "dueAt":{"type":"string","format":"date-time"},"koapp_capture_note":{"type":"string"}},
    "required":["id","done","amount"]}}"#;

/// The row id `id` of the table `item`, for another table.
fn of(table: &str, id: &str) -> String {
    id.replacen("item", table, 1)
}

/// `ITEM` under another table name.
fn item_named(name: &str) -> Definition {
    let pattern = format!("^{}_", crate::table_name::row_prefix(name));
    let json = ITEM.replace("\"Item\"", &format!("\"{name}\""));
    decode(json.replace("^item_", &pattern).as_bytes()).unwrap()
}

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
        .transaction(GUARD, |tx| define(tx, &service, &def))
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
        .transaction(GUARD, |tx| {
            let mut reordered = def.clone();
            reordered.schema.required.reverse();
            let changes = tx.total_changes();
            define(tx, &service, &reordered)?;
            assert_eq!(tx.total_changes(), changes);
            assert_eq!(
                active_definitions(tx)?.into_keys().collect::<Vec<_>>(),
                [TableName::from("sales.item")]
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
            wrong.id = "00000000-0000-4000-8000-00000000000a"
                .to_owned()
                .try_into()
                .unwrap();
            assert!(define(tx, &wrong, &def).is_err());
            assert!(define(tx, &suffixed, &def).is_err());
            insert(tx, A)?;
            Ok(())
        })
        .unwrap();
    db.close().unwrap();
    let mut db = project.open();
    db.store
        .transaction(GUARD, |tx| {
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
        "properties":{"id":{"type":"string","pattern":"^rule_[0-9a-hjkmnp-tv-z]{20}$"},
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
                ("id", format!("'{}'", of("rule", B))),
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
                    error
                        .to_string()
                        .contains(&format!("field \"{column}\" of table \"sales.rule\"")),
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
        .transaction(GUARD, |tx| {
            let definition = decode(RULE.as_bytes()).unwrap();
            define(tx, &service, &definition)?;
            exec(
                tx,
                &format!(
                    r#"INSERT INTO "sales.rule" (id,kind,size,name,day)
                    VALUES ('{}','a',9,'abc','2024-02-29')"#,
                    of("rule", A)
                ),
            )?;
            check(tx);
            define(tx, &service, &described)?;
            let bound = decode(RULE.replace(r#""maximum":9"#, r#""maximum":8"#).as_bytes());
            assert_eq!(
                define(tx, &service, &bound.unwrap())
                    .unwrap_err()
                    .to_string(),
                "table \"sales.rule\" exists: field \"size\" has another type or constraint. \
                 Write the SQL and run koapp migrate."
            );
            Ok(())
        })
        .unwrap();
    db.close().unwrap();
    let mut db = project.open();
    db.store
        .transaction(GUARD, |tx| {
            let mut stored = described.clone();
            stored.schema.required.sort();
            assert_eq!(active_definitions(tx)?[&"sales.rule".into()], stored);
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
                .transaction(GUARD, |tx| exec(tx, "SELECT 1"))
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
fn open_does_not_check_the_stored_rows() {
    for (column, value, stored) in [
        ("id", "'bad-id'", Some("bad-id")),
        ("dueAt", "'not a timestamp'", Some("not a timestamp")),
        ("koapp_capture_note", "CAST(x'feff' AS TEXT)", None),
    ] {
        let project = Project::new();
        let (mut db, _, _) = item(&project);
        db.store.transaction(GUARD, |tx| insert(tx, A)).unwrap();
        db.store
            .connection
            .execute_batch(&format!(
                r#"PRAGMA ignore_check_constraints=ON;
                UPDATE "sales.item" SET {column}={value};
                PRAGMA ignore_check_constraints=OFF;"#
            ))
            .unwrap();
        db.close().unwrap();
        let mut db = project.open();
        let read = db.store.transaction(GUARD, |tx| {
            exec(tx, &format!(r#"SELECT {column} FROM "sales.item""#))
        });
        match stored {
            Some(text) => assert_eq!(read.unwrap().rows, [[Scalar::Text(text.to_owned())]]),
            None => assert_eq!(read.unwrap_err().kind(), ErrorKind::InvalidData),
        }
    }
}

#[test]
fn checks_access_statement_shape_and_parameters() {
    let project = Project::new();
    let (mut db, _, _) = item(&project);
    db.store
        .transaction(GUARD, |tx| {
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
            let denied = r#"INSERT INTO "sales.item" VALUES (1, 0, 'id', 'ok') RETURNING id"#;
            assert!(
                execute(tx, &statement(denied, vec![]), Mode::Watch).is_err(),
                "{denied}"
            );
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
                js::table(
                    &check(
                        r#"SELECT '?1' AS "?2", ? AS [?3] /* ?4 */ -- ?5"#,
                        vec![Scalar::Integer(1)]
                    )?
                    .rows
                ),
                js::table(&[vec![Scalar::Text("?1".into()), Scalar::Integer(1)]])
            );
            let result = check(
                "SELECT $2 AS b, $1 AS a, $2 AS c; /* end */",
                vec![Scalar::Integer(42), Scalar::Integer(1)],
            )?;
            assert_eq!(result.columns, ["b", "a", "c"]);
            assert_eq!(
                js::table(&result.rows),
                js::table(&[vec![
                    Scalar::Integer(1),
                    Scalar::Integer(42),
                    Scalar::Integer(1)
                ]])
            );
            assert_eq!(
                js::table(
                    &check(
                        "SELECT ? AS a, ? AS b",
                        vec![Scalar::Null, Scalar::Real(0.5)]
                    )?
                    .rows
                ),
                js::table(&[vec![Scalar::Null, Scalar::Real(0.5)]])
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
            assert_eq!(
                js::table(&result.rows),
                js::table(&[vec![Scalar::Integer(0)]])
            );
            let count = exec(tx, r#"SELECT count(*) FROM "Sales.Item""#)?;
            assert_eq!(count.sources, BTreeSet::from(["sales.item".into()]));
            assert_eq!(
                js::table(&count.rows),
                js::table(&[vec![Scalar::Integer(0)]])
            );
            Ok(())
        })
        .unwrap();
    db.close().unwrap();
}

#[test]
fn checks_types_constraints_and_returning() {
    let project = Project::new();
    let (mut db, _, _) = item(&project);
    db.store.transaction(GUARD, |tx| {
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
        assert_eq!(js::table(&exec(tx, r#"SELECT amount FROM "sales.item""#)?.rows), js::table(&[vec![Scalar::Integer(-9_007_199_254_740_991)]]));
        exec(tx, r#"DELETE FROM "sales.item""#)?;
        let result = exec(tx, &format!(r#"INSERT INTO "sales.item" (id,done,amount) VALUES ('{A}',1,9007199254740991) RETURNING rowid AS r, done AS d, +done AS e, amount AS a, label AS l"#))?;
        assert_eq!(result.row_count, 1);
        assert_eq!(js::table(&result.rows), js::table(&[vec![Scalar::Integer(1), Scalar::Boolean(true), Scalar::Integer(1), Scalar::Integer(9_007_199_254_740_991), Scalar::Null]]));
        let result = exec(tx, r#"SELECT count(*) AS n, sum(amount) AS cents FROM "sales.item""#)?;
        assert_eq!(js::table(&result.rows), js::table(&[vec![Scalar::Integer(1), Scalar::Integer(9_007_199_254_740_991)]]));
        assert_eq!(exec(tx, r#"UPDATE "sales.item" SET done=0, amount=1"#)?.row_count, 1);
        let result = exec(tx, r#"SELECT a.done AS d,b.amount AS n FROM "sales.item" a JOIN "sales.item" b ON a.id=b.id"#)?;
        assert_eq!(js::table(&result.rows), js::table(&[vec![Scalar::Boolean(false), Scalar::Integer(1)]]));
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
    let changes = db.store.transaction(GUARD, |tx| {
        define(tx, &pragma, &def)?;
        define(tx, &prefixed, &item_named("Item_Insert"))?;
        for (source, id) in [("koapp_capture_sales.item_insert", of("item_insert", A)), ("pragma_sales.item", A.to_owned())] {
            exec(tx, &format!(r#"INSERT INTO "{source}" (id,done,amount) VALUES ('{id}',1,10)"#))?;
        }
        insert(tx, BEFORE_A)?;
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
            [vec![Scalar::Text(of("item_insert", A)),Scalar::Null]]);
        let count = exec(tx, r#"SELECT count(*) FROM "pragma_sales.item""#)?;
        assert_eq!(js::table(&count.rows), js::table(&[vec![Scalar::Integer(1)]]));
        assert_eq!(count.sources, BTreeSet::from(["pragma_sales.item".into()]));
        assert!(exec(tx, "SELECT * FROM temp.koapp_capture").is_err());
        tx.execute_batch("SAVEPOINT nested")?;
        insert(tx, D)?;
        tx.execute_batch("ROLLBACK TO nested; RELEASE nested")?;
        exec(tx, r#"UPDATE "sales.item" SET done=0 WHERE rowid=1"#)?;
        exec(tx, r#"DELETE FROM "sales.item" WHERE rowid=1"#)?;
        insert(tx, BEFORE_A)?;
        exec(tx, &format!(r#"UPDATE "sales.item" SET id='{A}' WHERE id='{BEFORE_A}'"#))?;
        exec(tx, &format!(r#"INSERT OR REPLACE INTO "sales.item" (rowid,id,done,amount) VALUES (2,'{C}',1,10)"#))?;
        finish_capture(tx)
    }).unwrap();
    assert_eq!(
        changes.key_sets(),
        BTreeMap::from([(
            "sales.item".into(),
            BTreeSet::from([A.into(), BEFORE_A.into(), B.into(), C.into()])
        )])
    );
    let empty = db
        .store
        .transaction(GUARD, |tx| {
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
    let result = db.store.transaction(GUARD, |tx| {
        begin_capture(tx)?;
        insert(tx, A)
    });
    assert_eq!(result.unwrap_err().kind(), ErrorKind::InvalidData);
    db.store
        .transaction(GUARD, |tx| {
            assert_eq!(
                js::table(&exec(tx, r#"SELECT count(*) FROM "sales.item""#)?.rows),
                js::table(&[vec![Scalar::Integer(0)]])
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
    let changes = db.store.transaction(GUARD, |tx| {
        begin_capture(tx)?;
        exec(tx, r#"WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<10100)
            INSERT OR REPLACE INTO "sales.item" (id,done,amount) SELECT 'item_0000000000000000000a',1,i FROM n"#)?;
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
    db.store.transaction(GUARD, |tx| insert(tx, A)).unwrap();
    for sql in [
        format!(
            r#"INSERT OR FAIL INTO "sales.item" (id,done,amount) VALUES ('{B}',0,1),('{A}',0,1)"#
        ),
        format!(r#"UPDATE "sales.item" SET id='{B}' WHERE id='{A}' RETURNING x'01'"#),
    ] {
        let result = db.store.transaction(GUARD, |tx| {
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
            .transaction(GUARD, |tx| {
                begin_capture(tx)?;
                assert_eq!(finish_capture(tx)?.key_sets(), BTreeMap::new());
                assert_eq!(
                    js::table(&exec(tx, r#"SELECT id,done FROM "sales.item""#)?.rows),
                    js::table(&[vec![Scalar::Text(A.into()), Scalar::Boolean(true)]])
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
    db.store.transaction(GUARD, |tx| {
        let repeat = |n| format!("WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<{n}) SELECT $1 AS text FROM n");
        let text = Scalar::Text("a".repeat(128 * 1024));
        let too_many = statement(&repeat(11), vec![text.clone()]);
        assert!(execute(tx, &too_many, Mode::Execute).is_err());
        assert!(exec(tx, &repeat(10001).replace("$1", "i")).is_err());
        let job = statement(&repeat(6), vec![text]);
        assert_eq!(execute(tx, &job, Mode::Execute)?.row_count, 6);
        assert!(execute_batch(tx, &[job.clone(), job]).is_err());
        assert_eq!(execute_batch(tx, &vec![statement("SELECT 1", vec![]); 1_000])?.len(), 1_000);
        Ok(())
    }).unwrap();
    db.close().unwrap();
}

/// A permanent authorizer expires no statement, so SQL of an app must be prepared under it.
#[test]
fn a_text_prepared_without_an_authorizer_is_refused_to_an_app() {
    let project = Project::new();
    let mut db = project.open();
    db.store
        .transaction(GUARD, |tx| {
            let sql = "SELECT name FROM koapp_services";
            tx.prepare_cached(sql)?.exists([])?;
            let query = QueryContext::new(tx)?;
            let statements = [statement(sql, vec![])];
            for error in [
                query.watch(&statements[0]).unwrap_err().into_sql(),
                query
                    .run_batch(&statements, &mut 1024, &Cancel::new())
                    .unwrap_err()
                    .into_sql(),
            ] {
                let error = error.to_string();
                assert!(
                    error.contains("\"koapp_services\" is not available"),
                    "{error}"
                );
            }
            Ok(())
        })
        .unwrap();
}

#[test]
fn a_cancelled_batch_stops_before_its_next_statement() {
    let project = Project::new();
    let mut db = project.open();
    db.store.connection.steps(1);
    db.store
        .transaction(GUARD, |tx| {
            let statements = [statement("SELECT 1", vec![]), statement("SELECT 2", vec![])];
            let query = QueryContext::new(tx)?;
            for read in [false, true] {
                let cancel = Cancel::new();
                // It sets the flag during a step of the first statement, which still ends.
                let set = cancel.clone();
                let stop = tx.hooks().stop_when(move || {
                    set.cancel();
                    false
                });
                let result = if read {
                    query.run_prepared(&statements, true, &cancel, &mut |_| Ok(()))
                } else {
                    query.run_batch(&statements, &mut 1024, &cancel)
                };
                drop(stop);
                let error = result.unwrap_err().into_sql();
                assert_eq!(
                    error.sqlite_error_code(),
                    Some(rusqlite::ErrorCode::OperationInterrupted)
                );
                assert!(cancel.interrupted());
            }
            let cancel = Cancel::new();
            cancel.cancel();
            let error = query.only_reads(&statements, true, &cancel).unwrap_err();
            assert_eq!(
                error.into_sql().sqlite_error_code(),
                Some(rusqlite::ErrorCode::OperationInterrupted)
            );
            Ok(())
        })
        .unwrap();
    db.close().unwrap();
}

#[test]
fn reference_queries_cover_the_four_sales_shapes() {
    let project = Project::new();
    let mut db = project.open();
    let sales = owner(&mut db, "sales");
    let customer = decode(br#"{"name":"Customer","schema":{"type":"object","additionalProperties":false,
        "properties":{"id":{"type":"string","pattern":"^customer_[0-9a-hjkmnp-tv-z]{20}$"},"region":{"type":"string"},"name":{"type":"string"}},
        "required":["id","region","name"]}}"#).unwrap();
    let order = decode(br#"{"name":"Order","schema":{"type":"object","additionalProperties":false,
        "properties":{"id":{"type":"string","pattern":"^order_[0-9a-hjkmnp-tv-z]{20}$"},"customerId":{"type":"string","pattern":"^customer_[0-9a-hjkmnp-tv-z]{20}$"},
        "amountCents":{"type":"integer"},"status":{"type":"string"},
        "dueAt":{"anyOf":[{"type":"string","format":"date-time"},{"type":"null"}]}},
        "required":["id","customerId","amountCents","status","dueAt"]}}"#).unwrap();
    let date = "2026-03-01T10:00:00Z";
    let [ca, cb] = [A, B].map(|id| of("customer", id));
    let [oa, ob, oc] = [A, B, C].map(|id| of("order", id));
    db.store.transaction(GUARD, |tx| {
        define(tx, &sales, &customer)?;
        define(tx, &sales, &order)?;
        exec(tx, &format!(r#"INSERT INTO "sales.customer" (id,region,name) VALUES ('{ca}','west','Ada'),('{cb}','east','Bea')"#))?;
        exec(tx, &format!(r#"INSERT INTO "sales.order" (id,customerId,amountCents,status,dueAt) VALUES
            ('{oa}','{ca}',10,'open',NULL),('{ob}','{ca}',20,'open','{date}'),('{oc}','{cb}',30,'paid',NULL)"#))?;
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
        assert_eq!(js::table(&book.rows), js::table(&[vec![text(&ob),text("open"),text(date)],vec![text(&oa),text("open"),Scalar::Null],vec![text(&oc),text("paid"),Scalar::Null]]));
        assert_eq!(js::table(&statuses.rows), js::table(&[vec![text("open"),n(2),n(30)],vec![text("paid"),n(1),n(30)]]));
        assert_eq!(statuses.sources, BTreeSet::from(["sales.order".into()]));
        assert_eq!(js::table(&customers.rows), js::table(&[vec![text(&oa),text("Ada")],vec![text(&ob),text("Ada")],vec![text(&oc),text("Bea")]]));
        assert_eq!(customers.sources, both);
        assert_eq!(js::table(&regions.rows), js::table(&[vec![text("east"),n(1),n(30)],vec![text("west"),n(2),n(30)]]));
        assert_eq!(regions.sources, both);
        begin_capture(tx)?;
        exec(tx, &format!(r#"UPDATE "sales.customer" SET region='east',name='Ava' WHERE id='{ca}'"#))?;
        exec(tx, &format!(r#"UPDATE "sales.order" SET status='paid',amountCents=40 WHERE id='{ob}'"#))?;
        exec(tx, &format!(r#"DELETE FROM "sales.order" WHERE id IN ('{oa}','{oc}')"#))?;
        assert_eq!(finish_capture(tx)?.key_sets(), BTreeMap::from([
            ("sales.customer".into(),BTreeSet::from([ca.clone()])), ("sales.order".into(),BTreeSet::from([oa.clone(),ob.clone(),oc.clone()])),
        ]));
        let [book, statuses, customers, regions]: [QueryResult; 4] = snapshots()?.try_into().unwrap();
        assert_eq!(js::table(&book.rows), js::table(&[vec![text(&ob),text("paid"),text(date)]]));
        assert_eq!(js::table(&statuses.rows), js::table(&[vec![text("paid"),n(1),n(40)]]));
        assert_eq!(js::table(&customers.rows), js::table(&[vec![text(&ob),text("Ava")]]));
        assert_eq!(js::table(&regions.rows), js::table(&[vec![text("east"),n(1),n(40)]]));
        exec(tx, r#"DELETE FROM "sales.customer""#)?;
        assert_eq!(snapshots()?.into_iter().map(|r| r.row_count).collect::<Vec<_>>(), [1,1,0,0]);
        Ok(())
    }).unwrap();
    db.close().unwrap();
}

#[test]
fn reports_the_columns_that_a_query_reads() {
    let project = Project::new();
    let (mut db, _, _) = item(&project);
    let cases: [(&str, &[&str]); 9] = [
        (
            r#"SELECT AMOUNT, label FROM "sales.item""#,
            &["amount", "label"],
        ),
        (r#"SELECT id FROM "sales.item" WHERE done"#, &["done", "id"]),
        (
            r#"SELECT id FROM "sales.item" ORDER BY dueat"#,
            &["dueAt", "id"],
        ),
        (
            r#"SELECT a.id, b.amount FROM "sales.item" a JOIN "sales.item" b ON a.label = b.label"#,
            &["amount", "id", "label"],
        ),
        (r#"SELECT count(*) FROM "sales.item""#, &[]),
        (
            r#"WITH i AS (SELECT id FROM "sales.item") SELECT count(*) FROM i"#,
            &["id"],
        ),
        (
            r#"SELECT amount FROM (SELECT amount, label FROM "sales.item")"#,
            &["amount", "label"],
        ),
        (
            r#"SELECT (SELECT max(amount) FROM "sales.item") AS top"#,
            &["amount"],
        ),
        (r#"SELECT rowid FROM "sales.item""#, &["ROWID"]),
    ];
    db.store
        .transaction(GUARD, |tx| {
            for (sql, columns) in cases {
                let reads = QueryContext::new(tx)?
                    .reads(&statement(sql, vec![]))
                    .map_err(QueryError::into_sql)?
                    .unwrap();
                let columns = columns.iter().map(|c| (*c).to_owned()).collect();
                assert_eq!(
                    reads,
                    BTreeMap::from([("sales.item".into(), columns)]),
                    "{sql}"
                );
            }
            Ok(())
        })
        .unwrap();
    db.close().unwrap();
}

#[test]
fn allows_builtin_functions_and_refuses_private_ones() {
    let project = Project::new();
    let (mut db, _, _) = item(&project);
    db.store
        .transaction(GUARD, |tx| {
            insert(tx, A)?;
            let run = |sql: &str, mode| execute(tx, &statement(sql, vec![]), mode);
            for sql in [
                "SELECT format('%d', 1), printf('%d', 1), json_set('{}', '$.a', 1), length(zeroblob(2))",
                r#"SELECT lag(id) OVER (ORDER BY id), string_agg(label, ',') OVER () FROM "sales.item""#,
            ] {
                run(sql, Mode::Execute)?;
                run(sql, Mode::Watch)?;
            }
            for call in [
                "random()",
                "randomblob(1)",
                "CURRENT_DATE",
                "CURRENT_TIMESTAMP",
                "date('now')",
                "timediff('now', 'now')",
                "gen_random_uuid()",
                "new_id('todo')",
            ] {
                let sql = format!("SELECT typeof({call})");
                run(&sql, Mode::Execute)?;
                run(&sql, Mode::Watch)?;
            }
            for name in ["changes", "total_changes", "last_insert_rowid"] {
                for mode in [Mode::Execute, Mode::Watch] {
                    let error = run(&format!("SELECT {name}()"), mode).unwrap_err();
                    let text = format!("{name}() works only");
                    assert!(error.to_string().contains(&text), "{error}");
                }
            }
            for call in [
                "load_extension('x')",
                "fts3_tokenizer('simple')",
                "rtreecheck('sales.item')",
                "rtreenode(2, x'00000000')",
                "sqlite_log(1, 'x')",
                "fts5(1)",
            ] {
                let error = run(&format!("SELECT {call}"), Mode::Execute).unwrap_err();
                assert!(error.to_string().contains("is not available"), "{call}: {error}");
            }
            Ok(())
        })
        .unwrap();
    db.close().unwrap();
}

#[test]
fn an_interrupted_load_of_the_schema_is_no_failure_of_it() {
    let project = Project::new();
    let (mut db, _, _) = item(&project);
    db.store.connection.steps(1);
    db.store
        .transaction(GUARD, |tx| {
            let schema = super::SchemaStore::default().transaction();
            let stop = tx.hooks().stop_when(|| true);
            let loaded = schema.load(tx);
            drop(stop);
            assert_eq!(
                loaded.unwrap_err().sqlite_error_code(),
                Some(rusqlite::ErrorCode::OperationInterrupted)
            );
            assert!(!schema.failed());
            Ok(())
        })
        .unwrap();
    db.close().unwrap();
}

// The check of the opened tables runs EXPLAIN on a reader.
#[test]
fn explain_of_a_write_on_a_query_only_connection_changes_nothing() {
    let db = rusqlite::Connection::open_in_memory().unwrap();
    db.execute_batch("CREATE TABLE t (x); PRAGMA query_only = ON")
        .unwrap();
    for sql in [
        "EXPLAIN INSERT INTO t VALUES (1)",
        "EXPLAIN DELETE FROM t",
        "EXPLAIN UPDATE t SET x = 2",
    ] {
        let mut statement = db.prepare(sql).unwrap();
        let mut rows = statement.raw_query();
        while rows.next().unwrap().is_some() {}
    }
    let count = db.query_row("SELECT count(*) FROM t", [], |row| row.get::<_, i64>(0));
    assert_eq!(count, Ok(0));
}

#[test]
fn reads_json_table_functions_and_no_private_table() {
    let project = Project::new();
    let (mut db, _, _) = item(&project);
    db.store
        .transaction(GUARD, |tx| {
            insert(tx, A)?;
            let context = QueryContext::new(tx)?;
            let item = BTreeSet::from([TableName::from("sales.item")]);
            for (sql, rows, sources) in [
                ("SELECT value FROM json_each('[1,2]')", 2, BTreeSet::new()),
                ("SELECT * FROM main.json_each('[1]')", 1, BTreeSet::new()),
                (
                    "SELECT count(*) FROM json_tree('[1,2]')",
                    1,
                    BTreeSet::new(),
                ),
                (
                    "SELECT 1 WHERE 1 IN (SELECT value FROM json_each('[1]'))",
                    1,
                    BTreeSet::new(),
                ),
                (
                    r#"SELECT j.key FROM "sales.item" i, json_each(json_array(i.amount)) j"#,
                    1,
                    item.clone(),
                ),
                (
                    r#"SELECT count(*) FROM "sales.item", json_each('[1]')"#,
                    1,
                    item,
                ),
                (
                    "WITH json_each(x) AS (SELECT 7) SELECT x FROM json_each",
                    1,
                    BTreeSet::new(),
                ),
            ] {
                let query = statement(sql, vec![]);
                for mode in [Mode::Execute, Mode::Watch] {
                    let result = execute(tx, &query, mode)?;
                    assert_eq!(
                        (result.row_count, &result.sources),
                        (rows, &sources),
                        "{sql}"
                    );
                }
                let reads = context.reads(&query).map_err(QueryError::into_sql)?;
                assert!(reads.unwrap().keys().eq(&sources), "{sql}");
            }
            for sql in [
                "SELECT * FROM pragma_table_info('sales.item')",
                "SELECT * FROM pragma_function_list",
                "SELECT count(*) FROM pragma_module_list",
                "SELECT * FROM sqlite_schema",
                "SELECT * FROM dbstat",
                "SELECT count(*) FROM dbstat",
                "SELECT * FROM fts3tokenize('simple', 'a')",
                "SELECT * FROM generate_series(1, 2)",
            ] {
                assert!(
                    execute(tx, &statement(sql, vec![]), Mode::Execute).is_err(),
                    "{sql}"
                );
            }
            Ok(())
        })
        .unwrap();
    db.close().unwrap();
}

const READING: &str = r#"{"name":"reading","schema":{"type":"object","additionalProperties":false,
    "properties":{"id":{"type":"string","pattern":"^reading_[0-9a-hjkmnp-tv-z]{20}$"},"x":{"type":"number"},
    "y":{"anyOf":[{"type":"number"},{"type":"null"}]}},"required":["id","x"]}}"#;

fn reading(tx: &Transaction<'_>, x: &str, y: &str) -> rusqlite::Result<QueryResult> {
    exec(
        tx,
        &format!(
            r#"INSERT OR REPLACE INTO "sales.reading" (id,x,y) VALUES ('{}',{x},{y})"#,
            of("reading", A)
        ),
    )
}

#[test]
fn number_columns_store_finite_reals_only() {
    let project = Project::new();
    let mut db = project.open();
    let service = owner(&mut db, "sales");
    db.store
        .transaction(GUARD, |tx| {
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
                matches!(rows.as_slice(), [row] if matches!(row.as_slice(), [Scalar::Real(x)] if x.to_bits() == (-0.0_f64).to_bits())),
                "{rows:?}"
            );
            Ok(())
        })
        .unwrap();
    db.close().unwrap();
    let mut db = project.open();
    let mut registry = Registry::new(db.id());
    let definition = decode(br#"{"name":"both","schema":{"type":"object","additionalProperties":false,
        "properties":{"id":{"type":"string","pattern":"^both_[0-9a-hjkmnp-tv-z]{20}$"},"n":{"type":"integer"},"x":{"type":"number"}},
        "required":["id","n","x"]}}"#).unwrap();
    db.store
        .transaction(GUARD, |tx| {
            assert_eq!(
                exec(tx, r#"SELECT x,y FROM "sales.reading""#)?.rows,
                [vec![Scalar::Real(0.0), Scalar::Null]]
            );
            exec(
                tx,
                &format!(
                    r#"INSERT INTO "sales.reading" (id,x) VALUES ('{}',2)"#,
                    of("reading", B)
                ),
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
                &format!(
                    r#"INSERT INTO "sales.both" VALUES ('{}',-1,-1)"#,
                    of("both", A)
                ),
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
        "properties":{"id":{"type":"string","pattern":"^reading_[0-9a-hjkmnp-tv-z]{20}$"},"n":{"type":"integer"},"x":{"type":"number"}},
        "required":["id","n","x"]}}"#).unwrap();
    db.store
        .transaction(GUARD, |tx| define(tx, &service, &definition))
        .unwrap();
    let mut registry = Registry::new(db.id());
    let peer = Peer::new(std::num::NonZeroU64::MIN);
    db.store
        .transaction(GUARD, |tx| {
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
            &format!(
                r#"INSERT OR REPLACE INTO "sales.reading" (id,n,x) VALUES ('{}',{n},{x})"#,
                of("reading", A)
            ),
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
            .transaction(GUARD, |tx| {
                exec(tx, &format!(r#"SELECT {columns} FROM "sales.reading""#))
            })
            .unwrap()
            .rows;
        // Debug text tells -0.0 from 0.0 and a real from an integer.
        assert_eq!(
            format!("{:?}", rows[&of("reading", A)]),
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
        "properties":{{"id":{{"type":"string","pattern":"^extra_[0-9a-hjkmnp-tv-z]{{20}}$"}},{field}}},"required":["id"]}}}}"#
    );
    decode(json.as_bytes()).unwrap()
}

fn table(name: &str) -> Definition {
    let prefix = name.to_ascii_lowercase();
    let json = format!(
        r#"{{"name":"{name}","schema":{{"type":"object","additionalProperties":false,
        "properties":{{"id":{{"type":"string","pattern":"^{prefix}_[0-9a-hjkmnp-tv-z]{{20}}$"}},
        "a":{{"type":"string"}}}},"required":["id"]}}}}"#
    );
    decode(json.as_bytes()).unwrap()
}

fn second(db: &mut Database) -> Connection {
    let entropy = std::fs::File::open("/dev/urandom").unwrap();
    db.store.files.connect(entropy).unwrap()
}

fn write(db: &Connection) -> Transaction<'_> {
    Transaction::new_unchecked(db, rusqlite::TransactionBehavior::Immediate).unwrap()
}

fn read(db: &Connection) -> Transaction<'_> {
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
        let columns = &compiled.schema.tables[&"sales.extra".into()]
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
    assert!(!old.schema.tables.contains_key(&"sales.extra".into()));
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
                "SELECT sql FROM sqlite_schema WHERE name = 'sales.Extra'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        (
            compiled.schema.tables[&"sales.extra".into()]
                .definition
                .clone(),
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
    const JSON_TABLES: [&str; 4] = ["json_each", "json_tree", "jsonb_each", "jsonb_tree"];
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
    let pooled = pool.connection();
    for connection in [&db.store.connection, pooled] {
        // SQLite registers some modules at their first use.
        for module in JSON_TABLES {
            let _ = connection.prepare(&format!("SELECT * FROM {module}('[]')"));
        }
        let names = names(connection);
        // The readers of the set decide on these by name.
        let missing = names
            .iter()
            .filter(|name| !JSON_TABLES.contains(&name.as_str()))
            .filter(|name| !name.starts_with("pragma_"))
            .filter(|name| !compiled.schema.non_ctes.contains(&name.as_str().into()))
            .collect::<Vec<_>>();
        assert!(missing.is_empty(), "{missing:?}");
    }
    let listed = &compiled.schema.non_ctes;
    assert!(
        listed.contains(&"koapp_capture".into()) && listed.contains(&"koapp_capture_ctl".into())
    );
    assert!(
        !JSON_TABLES
            .iter()
            .any(|name| listed.contains(&(*name).into()))
    );
    assert!(!listed.iter().any(|name| name.has_prefix("pragma_")));
    assert!(names(&db.store.connection).contains("koapp_capture_ctl"));
    pool.close().unwrap();
    db.store
        .transaction(GUARD, |tx| {
            exec(tx, "SELECT key FROM json_each('[1]')")?;
            for sql in [
                "SELECT count(*) FROM jsonb_each('[1]')",
                "SELECT count(*) FROM jsonb_tree('[1]')",
                "SELECT count(*) FROM json_each('[1]'), jsonb_each('[1]')",
            ] {
                exec(tx, sql)?;
            }
            for sql in [
                "SELECT count(*) FROM pragma_table_list",
                "SELECT count(*) FROM json_each('[1]'), pragma_table_list",
            ] {
                assert!(exec(tx, sql).is_err(), "{sql}");
            }
            Ok(())
        })
        .unwrap();
}

#[test]
fn a_rolled_back_define_leaves_no_root_page() {
    let project = Project::new();
    let (mut db, actor, _) = item(&project);
    let other = second(&mut db);
    let store = SchemaStore::default();
    let tx = write(&db.store.connection);
    define_new(&store, &tx, &actor, &table("A"));
    define_new(&store, &tx, &actor, &table("B"));
    store.transaction().load(&tx).unwrap();
    drop(tx);
    let tx = write(&db.store.connection);
    define_new(&store, &tx, &actor, &table("B"));
    define_new(&store, &tx, &actor, &table("A"));
    tx.commit().unwrap();

    for connection in [&db.store.connection, &other] {
        let tx = read(connection);
        let compiled = latest(&store, &tx);
        for source in ["sales.A", "sales.B", "sales.Item"] {
            let root: i64 = tx
                .query_one(
                    "SELECT rootpage FROM sqlite_schema WHERE type = 'table' AND name = ?1",
                    [source],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(compiled.schema.roots[&root].as_str(), source);
            let context = QueryContext::reading(&tx, &compiled).unwrap();
            let query = statement(&format!(r#"SELECT id FROM "{source}""#), vec![]);
            assert_eq!(
                context.watch(&query).unwrap().sources,
                [source.into()].into()
            );
        }
        let context = QueryContext::reading(&tx, &compiled).unwrap();
        let private = statement("SELECT name FROM koapp_services", vec![]);
        assert!(context.watch(&private).is_err());
    }
}

/// The sources of a run of `sql`, and the hits and misses of the verdicts.
fn counted(
    store: &SchemaStore,
    tx: &Transaction<'_>,
    sql: &str,
    params: Vec<Scalar>,
) -> (Option<BTreeSet<TableName>>, usize, usize) {
    let compiled = latest(store, tx);
    verdicts::HITS.set(0);
    verdicts::MISSES.set(0);
    let result = QueryContext::with(tx, &compiled).unwrap().run(
        &statement(sql, params),
        Mode::Execute,
        &mut (1 << 20),
    );
    (
        result.ok().map(|result| result.sources),
        verdicts::HITS.get(),
        verdicts::MISSES.get(),
    )
}

fn stored(compiled: &Compiled, sql: &str) -> bool {
    compiled.schema.verdicts.get(sql).is_some()
}

fn sources(names: &[&str]) -> Option<BTreeSet<TableName>> {
    Some(names.iter().map(|&name| name.into()).collect())
}

const BY_ID: &str = r#"SELECT done FROM "sales.item" WHERE id = ?"#;

#[test]
fn the_second_run_of_a_text_is_a_hit_on_every_connection() {
    let project = Project::new();
    let (mut db, _, _) = item(&project);
    let crm = owner(&mut db, "crm");
    let other = second(&mut db);
    let pool = crate::storage::transactions::Pool::open(&mut db).unwrap();
    let store = db.store.schema.clone();
    let id = || vec![Scalar::Text(A.to_owned())];
    let item = sources(&["sales.item"]);
    // A write transaction does not store the schema that it compiles.
    latest(&store, &read(&db.store.connection));
    let tx = write(&db.store.connection);
    assert_eq!(
        counted(&store, &tx, BY_ID, id()),
        (item.clone(), 0, 1),
        "first"
    );
    assert_eq!(
        counted(&store, &tx, BY_ID, id()),
        (item.clone(), 1, 0),
        "second"
    );
    tx.commit().unwrap();
    for connection in [&other, pool.connection()] {
        let tx = read(connection);
        assert_eq!(counted(&store, &tx, BY_ID, id()), (item.clone(), 1, 0));
    }
    let mut registry = Registry::new(db.id());
    verdicts::HITS.set(0);
    let (results, _) = db
        .capture_write_projected(&crm, &mut registry, &[statement(BY_ID, id())])
        .unwrap();
    assert_eq!(Some(results[0].sources.clone()), item);
    assert_eq!(verdicts::HITS.get(), 1);
    pool.close().unwrap();
}

#[test]
fn each_text_and_each_schema_has_its_own_verdict() {
    let project = Project::new();
    let (mut db, actor, _) = item(&project);
    let store = db.store.schema.clone();
    let id = || vec![Scalar::Text(A.to_owned())];
    let item = sources(&["sales.item"]);
    let texts = [
        BY_ID.to_owned(),
        BY_ID.replace("SELECT", "select"),
        BY_ID.replace(" = ", "  = "),
        format!("{BY_ID} -- one"),
    ];
    let tx = read(&db.store.connection);
    for text in &texts {
        assert_eq!(counted(&store, &tx, text, id()), (item.clone(), 0, 1));
        assert_eq!(counted(&store, &tx, text, id()), (item.clone(), 1, 0));
    }
    drop(tx);
    db.store
        .transaction(GUARD, |tx| {
            define(tx, &actor, &extra("", r#""a":{"type":"string"}"#))
        })
        .unwrap();
    let tx = read(&db.store.connection);
    assert_eq!(counted(&store, &tx, BY_ID, id()), (item, 0, 1));
}

#[test]
fn a_refused_or_failing_text_stores_nothing() {
    let project = Project::new();
    let (db, _, _) = item(&project);
    let store = db.store.schema.clone();
    let tx = read(&db.store.connection);
    let private = r#"SELECT i.id FROM "sales.item" i JOIN koapp_services USING (id)"#;
    for sql in [
        "SELECT name FROM koapp_services",
        r#"SELECT nope FROM "sales.item""#,
        private,
    ] {
        for _ in 0..2 {
            assert_eq!(counted(&store, &tx, sql, vec![]).0, None, "{sql}");
            assert!(!stored(&latest(&store, &tx), sql), "{sql}");
        }
    }
    // Without the name scan, the program check is what refuses, at each run.
    super::query::NAME_GUARD_OFF.set(true);
    for _ in 0..2 {
        assert_eq!(counted(&store, &tx, private, vec![]), (None, 0, 1));
    }
    super::query::NAME_GUARD_OFF.set(false);
    assert!(!stored(&latest(&store, &tx), private));
}

#[test]
fn parameters_that_choose_an_index_open_the_same_tables() {
    let project = Project::new();
    let (mut db, actor, _) = item(&project);
    db.store
        .transaction(GUARD, |tx| {
            define(tx, &actor, &extra("", r#""a":{"type":"string"}"#))
        })
        .unwrap();
    let store = db.store.schema.clone();
    let tx = read(&db.store.connection);
    let sql = r#"SELECT i.id FROM "sales.item" AS i LEFT JOIN "sales.extra" AS e ON e.id = i.id
        WHERE i.id LIKE ? OR e.a GLOB ?"#;
    let both = sources(&["sales.extra", "sales.item"]);
    let text = |value: &str| Scalar::Text(value.to_owned());
    // Each hit reads the program again with these parameters.
    for (at, params) in [
        vec![text("00%"), text("a*")],
        vec![text("%a"), text("*a")],
        vec![Scalar::Null, Scalar::Integer(1)],
        vec![text(""), Scalar::Null],
    ]
    .into_iter()
    .enumerate()
    {
        let hit = usize::from(at > 0);
        assert_eq!(
            counted(&store, &tx, sql, params),
            (both.clone(), hit, 1 - hit)
        );
    }
}

#[test]
fn a_verdict_is_not_carried_over_a_rolled_back_define() {
    let project = Project::new();
    let (mut db, actor, _) = item(&project);
    let other = second(&mut db);
    let store = SchemaStore::default();
    let sql = r#"SELECT id FROM "sales.a""#;
    let a = sources(&["sales.a"]);
    let tx = write(&db.store.connection);
    define_new(&store, &tx, &actor, &table("A"));
    define_new(&store, &tx, &actor, &table("B"));
    let rolled_back = latest(&store, &tx);
    let context = QueryContext::with(&tx, &rolled_back).unwrap();
    context
        .run(&statement(sql, vec![]), Mode::Execute, &mut (1 << 20))
        .unwrap();
    assert!(stored(&rolled_back, sql));
    drop(tx);
    let tx = write(&db.store.connection);
    define_new(&store, &tx, &actor, &table("B"));
    define_new(&store, &tx, &actor, &table("A"));
    tx.commit().unwrap();

    for (connection, hit) in [(&db.store.connection, 0), (&other, 1)] {
        let tx = read(connection);
        assert_eq!(latest(&store, &tx).version, rolled_back.version);
        assert_eq!(counted(&store, &tx, sql, vec![]), (a.clone(), hit, 1 - hit));
    }
}

#[test]
fn an_error_has_the_same_text_with_a_verdict_as_with_a_full_check() {
    let project = Project::new();
    let (db, _, _) = item(&project);
    let store = db.store.schema.clone();
    latest(&store, &read(&db.store.connection));
    let tx = write(&db.store.connection);
    insert(&tx, A).unwrap();
    let copy = r#"INSERT INTO "sales.item" SELECT * FROM "sales.item""#;
    // Each text, and whether the guard accepts it, so that only its run fails.
    for (sql, accepted) in [
        (copy, true),
        (r#"UPDATE "sales.item" SET done = 5"#, true),
        (r#"UPDATE "sales.item" SET id = 'x'"#, true),
        (
            r#"SELECT abs(-9223372036854775807 - 1) FROM "sales.item""#,
            true,
        ),
        (r#"SELECT nothing FROM "sales.item""#, false),
        (r#"SELECT id, id FROM "sales.item""#, false),
        (r#"SELECT id FROM "sales.item" WHERE id = ?"#, false),
        ("SELECT * FROM \"sales.nothing\"", false),
        ("SELECT * FROM koapp_services", false),
        ("SELECT load_extension('x')", false),
        ("SELECT changes()", false),
        ("SELECT\n 1 +", false),
    ] {
        let failing = statement(sql, vec![]);
        let single = |compiled: &Compiled| {
            let context = QueryContext::with(&tx, compiled).unwrap();
            let result = context.run(&failing, Mode::Execute, &mut (1 << 20));
            format!("{:?}", result.unwrap_err())
        };
        let batch = |compiled: &Compiled| {
            let context = QueryContext::with(&tx, compiled).unwrap();
            let statements = [statement("SELECT 1 AS n", vec![]), failing.clone()];
            let result = context.run_prepared(&statements, true, &Cancel::new(), &mut |_| Ok(()));
            format!("{:?}", result.unwrap_err())
        };
        let runs: [&dyn Fn(&Compiled) -> String; 2] = [&single, &batch];
        for run in runs {
            let full = run(&compiled(&tx));
            let kept = latest(&store, &tx);
            for _ in 0..3 {
                assert_eq!(run(&kept), full, "{sql}");
            }
            assert_eq!(stored(&kept, sql), accepted, "{sql}: {full}");
        }
    }
}

#[test]
fn a_schema_of_a_ddl_transaction_has_verdicts_of_its_own() {
    let project = Project::new();
    let (mut db, actor, _) = item(&project);
    let other = second(&mut db);
    let store = SchemaStore::default();
    let sql = r#"SELECT done FROM "sales.item""#;
    let tx = read(&other);
    let before = latest(&store, &tx);
    drop(tx);
    let tx = write(&db.store.connection);
    let run = |compiled: &Compiled| {
        verdicts::MISSES.set(0);
        QueryContext::with(&tx, compiled)
            .unwrap()
            .run(&statement(sql, vec![]), Mode::Execute, &mut (1 << 20))
            .unwrap();
        verdicts::MISSES.get()
    };
    assert_eq!(run(&before), 1);
    let schema = store.transaction();
    define_in(&schema, &tx, &actor, &extra("", r#""a":{"type":"string"}"#)).unwrap();
    let after = schema.load(&tx).unwrap();
    assert!(!stored(&after, sql));
    assert_eq!((run(&after), run(&after)), (1, 0));
    assert!(!stored(&schema.load(&tx).unwrap(), sql));
    drop(tx);
    // Nothing of the DDL transaction is visible to another one.
    let tx = read(&other);
    assert!(std::sync::Arc::ptr_eq(&latest(&store, &tx), &before));
}

/// The opcodes of the trigger programs of `sql` which open a b-tree or a module.
fn trigger_opens(db: &rusqlite::Connection, sql: &str) -> (bool, Vec<String>) {
    let mut program = db.prepare(&format!("EXPLAIN {sql}")).unwrap();
    let mut rows = program.raw_query();
    let (mut first, mut trigger, mut opens) = (true, false, Vec::new());
    while let Some(row) = rows.next().unwrap() {
        trigger |= !first && row.get::<_, i64>(0).unwrap() == 0;
        first = false;
        let opcode: String = row.get(1).unwrap();
        if trigger && (opcode.starts_with("Open") && opcode != "OpenEphemeral")
            || trigger && ["ReopenIdx", "Clear", "TableLock", "VOpen"].contains(&opcode.as_str())
        {
            opens.push(opcode);
        }
    }
    (trigger, opens)
}

#[test]
fn a_rust_capture_shares_the_verdicts() {
    let project = Project::new();
    let (mut db, actor, mut registry, first) = watched_item(&project);
    let store = db.store.schema.clone();
    let id = || vec![Scalar::Text(A.to_owned())];
    let item = sources(&["sales.item"]);
    let run = |db: &Database| {
        let tx = write(&db.store.connection);
        counted(&store, &tx, BY_ID, id())
    };
    let write_row = |db: &mut Database, registry: &mut Registry| {
        let insert = format!(
            r#"INSERT OR REPLACE INTO "sales.item" (id, done, amount) VALUES ('{A}', 1, 2)"#
        );
        verdicts::HITS.set(0);
        let (results, changes) = db
            .capture_write_projected(
                &actor,
                registry,
                &[statement(&insert, vec![]), statement(BY_ID, id())],
            )
            .unwrap();
        registry.commit(changes);
        (Some(results[1].sources.clone()), verdicts::HITS.get())
    };
    latest(&store, &read(&db.store.connection));
    assert_eq!(run(&db), (item.clone(), 0, 1), "without a capture");
    assert_eq!(
        write_row(&mut db, &mut registry),
        (item.clone(), 1),
        "starts"
    );
    assert_eq!(run(&db), (item.clone(), 1, 0), "installed");
    for sql in [
        r#"INSERT INTO "sales.item" (id, done, amount) VALUES ('x', 1, 1)"#,
        r#"UPDATE "sales.item" SET amount = 3"#,
        r#"DELETE FROM "sales.item""#,
    ] {
        let (trigger, opens) = trigger_opens(&db.store.connection, sql);
        assert!(trigger, "{sql} runs no capture trigger");
        assert!(
            opens.is_empty(),
            "a capture trigger opens a table: put the capture into the key of sql/verdicts.rs, \
             or this cache can hide a table from the opened-table guard: {sql}: {opens:?}"
        );
    }
    let second = Peer::new(std::num::NonZeroU64::MAX);
    db.store
        .transaction(GUARD, |tx| {
            let query = statement(r#"SELECT id, amount FROM "sales.item" ORDER BY id"#, vec![]);
            registry
                .watch(tx, &compiled(tx), second, &actor, query)
                .map_err(|_| crate::storage::function_error("watch failed"))?;
            Ok(())
        })
        .unwrap();
    assert_eq!(write_row(&mut db, &mut registry).1, 2, "changes");
    assert_eq!(run(&db), (item.clone(), 1, 0), "changed");
    registry.retire_peer(first);
    registry.retire_peer(second);
    write_row(&mut db, &mut registry);
    assert_eq!(run(&db), (item, 1, 0), "stopped");
}

#[test]
fn a_program_is_the_same_on_each_connection() {
    let project = Project::new();
    let (mut db, actor, _) = item(&project);
    db.store
        .transaction(GUARD, |tx| {
            define(tx, &actor, &extra("", r#""a":{"type":"string"}"#))
        })
        .unwrap();
    let reader = second(&mut db);
    reader.pragma_update(None, "query_only", true).unwrap();
    let pool = crate::storage::transactions::Pool::open(&mut db).unwrap();
    let store = db.store.schema.clone();
    let item = r#""sales.item""#;
    let extra = r#""sales.extra""#;
    for sql in [
        format!("SELECT i.id FROM {item} AS i JOIN {extra} AS e ON e.id = i.id"),
        format!("UPDATE {item} SET amount = 1 FROM {extra} AS e WHERE e.id = {item}.id"),
        format!("DELETE FROM {item} WHERE id IN (SELECT id FROM {extra})"),
        format!("INSERT INTO {extra} (id, a) SELECT id, label FROM {item} RETURNING id"),
        format!("WITH c AS (SELECT id FROM {extra}) SELECT count(*) FROM c, {item}"),
        format!("SELECT j.value FROM {item}, json_each('[1]') AS j"),
    ] {
        let tables = [&db.store.connection, &reader, pool.connection()].map(|connection| {
            let tx = read(connection);
            let compiled = latest(&store, &tx);
            QueryContext::reading(&tx, &compiled)
                .unwrap()
                .opened(&sql, Some(&[]))
                .unwrap()
        });
        assert!(!tables[0].is_empty(), "{sql}");
        assert_eq!(tables, [(); 3].map(|()| tables[0].clone()), "{sql}");
    }
    pool.close().unwrap();
}

#[test]
fn a_context_for_reading_refuses_writes() {
    let project = Project::new();
    let (mut db, actor, mut registry, _) = watched_item(&project);
    // Leaves the triggers of the recorder installed.
    db.capture_write_projected(
        &actor,
        &mut registry,
        &[statement(
            r#"INSERT INTO "sales.item" (id, done, amount) VALUES ($1, 1, 10)"#,
            vec![Scalar::Text(A.to_owned())],
        )],
    )
    .unwrap();
    let tx = write(&db.store.connection);
    let context = QueryContext::reading(&tx, &compiled(&tx)).unwrap();
    for sql in [
        r#"INSERT INTO "sales.item" (id, done, amount) VALUES ('item_0000000000000000000b', 1, 10)"#,
        r#"UPDATE "sales.item" SET amount = 1"#,
        r#"DELETE FROM "sales.item""#,
    ] {
        let result = context.run(&statement(sql, vec![]), Mode::Execute, &mut (1 << 20));
        assert!(result.is_err(), "{sql}");
    }
    let query = statement(r#"SELECT id FROM "sales.item""#, vec![]);
    assert_eq!(context.watch(&query).unwrap().row_count, 1);
}

/// The defined and private tables that the program of `sql` opens, without any guard.
fn opened_tables(tx: &Transaction<'_>, sql: &str) -> rusqlite::Result<BTreeSet<TableName>> {
    let mut roots = BTreeMap::new();
    let mut statement = tx.prepare("SELECT rootpage, tbl_name FROM main.sqlite_schema")?;
    let mut rows = statement.query([])?;
    while let Some(row) = rows.next()? {
        roots.insert(row.get::<_, i64>(0)?, row.get::<_, String>(1)?);
    }
    roots.insert(1, "sqlite_schema".to_owned());
    let mut program = tx.prepare(&format!("EXPLAIN {sql}"))?;
    let mut rows = program.raw_query();
    let mut opened = BTreeSet::new();
    while let Some(row) = rows.next()? {
        let (opcode, database): (String, i64) = (row.get(1)?, row.get(4)?);
        if matches!(opcode.as_str(), "OpenRead" | "ReopenIdx" | "OpenWrite") && database == 0 {
            opened.insert(TableName::from(roots[&row.get::<_, i64>(3)?].as_str()));
        }
    }
    Ok(opened)
}

/// `@` is the table as it is spelled and `#` the column that the join shares.
const READS: &[&str] = &[
    "SELECT # FROM @",
    "SELECT * FROM @",
    "SELECT count(*) FROM @",
    "SELECT rowid FROM @",
    "SELECT 1 WHERE 'n' IN (SELECT # FROM @)",
    "SELECT (SELECT count(*) FROM @) AS c",
    "WITH h AS (SELECT * FROM @) SELECT count(*) FROM h",
    "SELECT 'n' AS c UNION SELECT # FROM @",
    "SELECT count(*) OVER () AS c FROM @",
    "WITH g(#) AS (SELECT 'n') SELECT hex(#) AS d FROM g FULL JOIN @ USING (#)",
    "SELECT * FROM (SELECT 'n' AS #) AS g RIGHT JOIN @ USING (#)",
    "SELECT g.# FROM (SELECT 'n' AS #) AS g LEFT JOIN @ USING (#)",
    "SELECT * FROM (SELECT 'n' AS #) AS g JOIN @ AS b USING (#)",
    "SELECT * FROM (SELECT 'n' AS #) NATURAL JOIN @",
    "SELECT * FROM (SELECT 'n' AS #) NATURAL FULL JOIN @",
    "SELECT * FROM (SELECT 'n' AS #) natural/* a */left/* b */JOIN/* c */@",
    "SELECT * FROM (SELECT 'n' AS #) FULL-- a\nJOIN @ uSiNg/**/(#)",
    "SELECT * FROM (SELECT * FROM (SELECT 'n' AS #) FULL JOIN @ USING (#))",
    "SELECT 1 WHERE EXISTS (SELECT 1 FROM (SELECT 'n' AS #) JOIN @ USING (#))",
    "WITH h AS (SELECT * FROM (SELECT 'n' AS #) RIGHT JOIN @ USING (#)) SELECT count(*) FROM h",
    "SELECT 1 AS c UNION ALL SELECT count(*) FROM (SELECT 'n' AS #) JOIN @ USING (#)",
];

const WRITES: &[&str] = &[
    r#"INSERT INTO "sales.item" (id, done, amount) SELECT 'item_00000000000000000002', 0, 1
       FROM (SELECT 'n' AS #) NATURAL FULL JOIN @ WHERE hex(#) = '6E'"#,
    r#"INSERT INTO "sales.item" (id, done, amount) SELECT 'item_00000000000000000003', 0, count(*)
       FROM (SELECT 'n' AS #) FULL JOIN @ USING (#) RETURNING id"#,
    r#"UPDATE "sales.item" SET amount = 2 FROM (SELECT # AS v FROM (SELECT 'n' AS #)
       FULL JOIN @ USING (#)) AS s RETURNING id"#,
    r#"UPDATE "sales.item" SET amount = (SELECT count(*) FROM @)"#,
    r#"DELETE FROM "sales.item" WHERE id IN (SELECT # FROM (SELECT 'n' AS #) FULL JOIN @ USING (#))"#,
];

fn spellings(name: &str) -> Vec<String> {
    let upper = name.to_ascii_uppercase();
    let mut spellings = vec![
        format!("\"{name}\""),
        format!("[{name}]"),
        format!("`{name}`"),
        format!("'{name}'"),
        format!("\"{upper}\""),
        format!("main.\"{name}\""),
        format!("main . /* c */ '{name}'"),
    ];
    if !name.contains('.') {
        spellings.extend([name.to_owned(), upper, format!("main.{name}")]);
    }
    spellings
}

#[test]
fn a_full_join_using_reads_ctes_and_subqueries_but_no_private_name() {
    let project = Project::new();
    let (mut db, _, _) = item(&project);
    db.store
        .transaction(GUARD, |tx| {
            for sql in [
                r#"WITH g(id) AS (SELECT 'n') SELECT hex(id) FROM g FULL JOIN "sales.item" USING (id)"#,
                "SELECT hex(id) FROM (SELECT 'n' AS id) FULL JOIN (SELECT 'm' AS id) USING (id)",
            ] {
                exec(tx, sql)?;
            }
            for name in ["koapp_services", "sqlite_schema"] {
                let sql = format!(
                    r#"WITH {name}(id) AS (SELECT 'n')
                       SELECT hex(id) FROM {name} FULL JOIN "sales.item" USING (id)"#
                );
                assert!(exec(tx, &sql).is_err(), "{sql}");
            }
            Ok(())
        })
        .unwrap();
}

#[test]
fn each_table_that_a_program_opens_is_a_source_or_refuses_the_statement() {
    use super::query::{NAME_GUARD_OFF, PROGRAM_GUARD_OFF};

    let project = Project::new();
    let (mut db, _, definition) = item(&project);
    let other = owner(&mut db, "crm");
    db.store
        .transaction(GUARD, |tx| define(tx, &other, &definition))
        .unwrap();
    let defined = ["sales.item", "crm.item"].map(TableName::from);
    let private = [
        ("koapp_services", "name"),
        ("koapp_services", "digest"),
        ("koapp_definitions", "source"),
        ("koapp_tools", "name"),
        ("koapp_database", "id"),
        ("sqlite_schema", "sql"),
        ("sqlite_master", "name"),
        ("pragma_table_list", "name"),
    ];
    db.store
        .transaction(Duration::from_secs(600), |tx| {
            insert(tx, A)?;
            // One for all statements: it compiles the schema.
            let streaming = QueryContext::new(tx)?;
            let forms = READS
                .iter()
                .map(|form| (form, false))
                .chain(WRITES.iter().map(|form| (form, true)));
            for (form, write) in forms {
                let modes: &[Mode] = if write {
                    &[Mode::Execute]
                } else {
                    &[Mode::Execute, Mode::Watch]
                };
                let text =
                    |table: &str, column: &str| form.replace('@', table).replace('#', column);
                for name in &defined {
                    for table in spellings(name.as_str()) {
                        let sql = text(&table, "id");
                        for &mode in modes {
                            tx.execute_batch("SAVEPOINT form")?;
                            let opened = opened_tables(tx, &sql)?;
                            let result = execute(tx, &statement(&sql, vec![]), mode);
                            tx.execute_batch("ROLLBACK TO form; RELEASE form")?;
                            assert!(result.is_ok(), "{sql} {mode:?}: {result:?}");
                            let result = result?;
                            assert!(opened.is_subset(&result.sources), "{sql}: {opened:?}");
                            assert!(
                                result.sources.iter().all(|source| defined.contains(source)),
                                "{sql}"
                            );
                        }
                    }
                }
                for (name, column) in private {
                    for table in spellings(name) {
                        let sql = text(&table, column);
                        for &mode in modes {
                            let run = || execute(tx, &statement(&sql, vec![]), mode);
                            assert!(run().is_err(), "{sql}");
                            if mode == Mode::Watch {
                                let streamed = streaming
                                    .watch_rows(&statement(&sql, vec![]), &mut |_| {
                                        std::ops::ControlFlow::Break(())
                                    });
                                assert!(streamed.is_err(), "rows: {sql}");
                            }
                            PROGRAM_GUARD_OFF.set(true);
                            let by_name = run();
                            PROGRAM_GUARD_OFF.set(false);
                            assert!(by_name.is_err(), "name guard: {sql}");
                            NAME_GUARD_OFF.set(true);
                            let by_program = run();
                            NAME_GUARD_OFF.set(false);
                            // SQLite can omit a join that nothing needs, and then reads nothing.
                            if by_program.is_ok() {
                                let opened = opened_tables(tx, &sql)?;
                                assert!(
                                    opened.iter().all(|table| defined.contains(table)),
                                    "program guard: {sql}: {opened:?}"
                                );
                            }
                        }
                    }
                }
            }
            let quoted = r#"SELECT id AS "using", 'koapp_services' AS "natural" FROM "sales.item""#;
            for mode in [Mode::Execute, Mode::Watch] {
                execute(tx, &statement(quoted, vec![]), mode)?;
            }
            let context = QueryContext::new(tx)?;
            // USING names its columns, so the table counts without one. NATURAL does not.
            let using = statement(
                r#"SELECT count(*) FROM "sales.item" AS a JOIN "sales.item" AS b USING (id)"#,
                vec![],
            );
            let reads = context.reads(&using).map_err(QueryError::into_sql)?;
            assert!(reads.is_some_and(|reads| reads.contains_key(&TableName::from("sales.item"))));
            let natural = statement(
                r#"SELECT * FROM "sales.item" NATURAL JOIN "crm.item""#,
                vec![],
            );
            let reads = context.reads(&natural).map_err(QueryError::into_sql)?;
            assert!(reads.is_none());
            Ok(())
        })
        .unwrap();
    db.close().unwrap();
}

/// The list is searched by halves, and these are its only names that look like an open.
#[test]
fn the_opcode_list_allows_no_opening_of_a_table() {
    use super::query::OPCODES;

    assert!(OPCODES.is_sorted_by(|a, b| a < b));
    let openers = OPCODES
        .iter()
        .filter(|name| name.starts_with("Open") || name.starts_with('V'))
        .collect::<Vec<_>>();
    assert_eq!(
        openers,
        [
            &"OpenAutoindex",
            &"OpenDup",
            &"OpenEphemeral",
            &"OpenPseudo",
            &"VColumn",
            &"VFilter",
            &"VInitIn",
            &"VNext",
            &"Variable"
        ]
    );
}

#[test]
fn the_program_check_accepts_the_text_that_runs_without_it() {
    use super::query::PROGRAM_GUARD_OFF;

    let project = Project::new();
    let (mut db, _, _) = item(&project);
    db.store
        .transaction(GUARD, |tx| {
            for sql in [
                "; SELECT 1",
                " ;; SELECT 1",
                "-- a\n; SELECT 1",
                "/* a */;SELECT 1",
                "\u{feff}SELECT 1",
                ";\u{feff}; SELECT 1",
                "SELECT 1;",
                "SELECT 1; -- a",
                "; SELECT id FROM \"sales.item\"",
                "SELECT 1; SELECT 2",
                "EXPLAIN SELECT 1",
                "; EXPLAIN SELECT 1",
            ] {
                let query = statement(sql, vec![]);
                let refused = sql.contains("SELECT 2") || sql.contains("EXPLAIN");
                for mode in [Mode::Execute, Mode::Watch] {
                    let checked = execute(tx, &query, mode);
                    PROGRAM_GUARD_OFF.set(true);
                    let unchecked = execute(tx, &query, mode);
                    PROGRAM_GUARD_OFF.set(false);
                    assert_eq!(checked.is_ok(), unchecked.is_ok(), "{sql:?}: {checked:?}");
                    assert_eq!(checked.is_err(), refused, "{sql:?}: {checked:?}");
                }
                // `reads` only prepares, and a watch calls it after the statement ran.
                if refused {
                    continue;
                }
                let reads = || QueryContext::new(tx).map(|context| context.reads(&query).is_ok());
                let checked = reads()?;
                PROGRAM_GUARD_OFF.set(true);
                let unchecked = reads()?;
                PROGRAM_GUARD_OFF.set(false);
                assert_eq!(checked, unchecked, "reads {sql:?}");
            }
            Ok(())
        })
        .unwrap();
    db.close().unwrap();
}

/// SQLite registers each of these modules at its first use, so each one has a new database.
#[test]
fn the_binary_table_functions_read_only_their_arguments() {
    for name in ["json_each", "json_tree", "jsonb_each", "jsonb_tree"] {
        for mode in [Mode::Execute, Mode::Watch] {
            let count = if name.ends_with("tree") { 3 } else { 2 };
            for (sql, rows) in [
                (format!("SELECT count(*) FROM {name}('[1,2]')"), count),
                (
                    format!(
                        "SELECT count(*) FROM {name}('[1,2]') AS a
                         JOIN {name}('[1,2]') AS b USING (fullkey)"
                    ),
                    count,
                ),
            ] {
                let project = Project::new();
                let (mut db, ..) = item(&project);
                db.store
                    .transaction(GUARD, |tx| {
                        let result = execute(tx, &statement(&sql, vec![]), mode)?;
                        assert_eq!(
                            js::table(&result.rows),
                            js::table(&[[Scalar::Integer(rows)]]),
                            "{sql}"
                        );
                        assert!(result.sources.is_empty(), "{sql}");
                        Ok(())
                    })
                    .unwrap();
                db.close().unwrap();
            }
            let project = Project::new();
            let (mut db, ..) = item(&project);
            db.store
                .transaction(GUARD, |tx| {
                    let columns = format!(
                        r#"SELECT key, type, atom, json(value) AS value
                           FROM {name}('{{"b":2}}') WHERE key IS NOT NULL"#
                    );
                    let result = execute(tx, &statement(&columns, vec![]), mode)?;
                    assert_eq!(
                        result.rows,
                        [[
                            Scalar::Text("b".into()),
                            Scalar::Text("integer".into()),
                            Scalar::Integer(2),
                            Scalar::Text("2".into())
                        ]],
                        "{name}"
                    );
                    let nested = format!("SELECT value FROM {name}('[[1]]')");
                    let result = execute(tx, &statement(&nested, vec![]), mode);
                    // The binary functions give a container as a BLOB, which is no result.
                    assert_eq!(result.is_err(), name.starts_with("jsonb"), "{name}");
                    Ok(())
                })
                .unwrap();
            db.close().unwrap();
        }
    }
}

#[test]
fn a_literal_after_an_operator_is_not_a_name() {
    use super::query::PROGRAM_GUARD_OFF;

    let project = Project::new();
    let (mut db, ..) = item(&project);
    db.store
        .transaction(GUARD, |tx| {
            let values = [
                "a.value = 'rtree'",
                "a.value <> 'koapp_x'",
                "a.value || 'sqlite_y' = ''",
                "a.value = /* c */ 'koapp_x'",
                "a.value =\n'rtree'",
                "a.value >\n-- c\n'koapp_x'",
                "a.value < 'koapp_services'",
            ];
            let joins = [
                "json_each('[1]') AS a JOIN json_each('[1]') AS b USING (key)",
                r#""sales.item" AS i JOIN "sales.item" AS j USING (id), json_each('[1]') AS a"#,
            ];
            let mut private = [
                "FROM 'koapp_services' JOIN (SELECT 'n' AS name) USING (name)",
                "FROM (SELECT 'n' AS name) JOIN/* = */'koapp_services' USING (name)",
                "FROM (SELECT 'n' AS name) NATURAL JOIN 'koapp_services'",
                "FROM (SELECT 'n' AS name) JOIN (SELECT 'n' AS name) USING (name), 'koapp_services'",
                "FROM (SELECT 'n' AS name) JOIN main.'koapp_services' USING (name)",
                // The token before this literal is IN, and it is no operator.
                "FROM (SELECT 'n' AS name) JOIN (SELECT 'n' AS name) USING (name)
                 WHERE name IN 'koapp_services'",
                "FROM json_each('[1]') AS a JOIN json_each('[1]') AS b USING (key)
                 WHERE a.value = 'x' UNION SELECT name FROM 'koapp_services'",
            ]
            .map(str::to_owned)
            .to_vec();
            // The qualifier is not collected, but the name in FROM is.
            private.extend(spellings("koapp_services").iter().map(|table| {
                format!(
                    "FROM {table} JOIN (SELECT 'n' AS name) USING (name)
                     WHERE name = 'koapp_services'.name"
                )
            }));
            PROGRAM_GUARD_OFF.set(true);

                for mode in [Mode::Execute, Mode::Watch] {
                    for join in joins {
                        for value in values {
                            let sql = format!("SELECT count(*) FROM {join} WHERE {value}");
                            let result = execute(tx, &statement(&sql, vec![]), mode);
                            assert!(result.is_ok(), "{sql}: {result:?}");
                        }
                    }
                    for from in &private {
                        let sql = format!("SELECT count(*) {from}");
                        let result = execute(tx, &statement(&sql, vec![]), mode);
                        let error = result.err().map(|error| error.to_string());
                        assert!(
                            error.is_some_and(|error| error.contains("is not available to apps")),
                            "{sql}"
                        );
                    }
                }

            PROGRAM_GUARD_OFF.set(false);
            Ok(())
        })
        .unwrap();
    db.close().unwrap();
}

/// A definition of `name` with a row id and the given other fields, all required but `link`.
fn rows_of(name: &str, id: &str, fields: &str) -> Definition {
    let id = id.replace('\\', "\\\\");
    decode(
        format!(
            r#"{{"name":"{name}","schema":{{"type":"object","additionalProperties":false,
            "properties":{{"id":{id},"title":{{"type":"string"}}{fields}}},"required":["id","title"]}}}}"#
        )
        .as_bytes(),
    )
    .unwrap()
}

fn row_id_field(table: &str) -> String {
    format!(r#"{{"type":"string","pattern":"^{table}_[0-9a-hjkmnp-tv-z]{{20}}$"}}"#)
}

fn assert_row_id(value: &Scalar, table: &str) -> String {
    let Scalar::Text(id) = value else {
        panic!("{value:?}")
    };
    let text = id.strip_prefix(&format!("{table}_")).unwrap();
    assert_eq!(text.len(), 20, "{id}");
    assert!(
        text.bytes()
            .all(|b| b"0123456789abcdefghjkmnpqrstvwxyz".contains(&b))
    );
    id.clone()
}

#[test]
fn a_row_id_is_the_default_of_the_id_column() {
    let project = Project::new();
    let mut db = project.open();
    let service = owner(&mut db, "sales");
    let link = format!(
        r#","link":{{"anyOf":[{},{{"type":"null"}}]}}"#,
        row_id_field("elsewhere")
    );
    let long = "A".repeat(63);
    let budget = GUARD;
    db.store
        .transaction(budget, |tx| {
            define(
                tx,
                &service,
                &rows_of("Todo_item", &row_id_field("todo_item"), &link),
            )?;
            define(
                tx,
                &service,
                &rows_of(&long, &row_id_field(&long.to_ascii_lowercase()), ""),
            )?;
            for (id, fields) in [
                (
                    r#"{"type":"string","format":"uuid"}"#.to_owned(),
                    String::new(),
                ),
                (row_id_field("other"), String::new()),
                (
                    row_id_field("bad").replace("\"string\"", r#""string","enum":["a"]"#),
                    String::new(),
                ),
                (
                    row_id_field("bad").replace("\"string\"", r#""string","minLength":1"#),
                    String::new(),
                ),
                (
                    row_id_field("bad").replace("\"string\"", r#""string","maxLength":40"#),
                    String::new(),
                ),
                (
                    row_id_field("bad").replace("\"string\"", r#""string","format":"uuid""#),
                    String::new(),
                ),
                (
                    r#"{"type":"string","pattern":"\\S"}"#.to_owned(),
                    String::new(),
                ),
                (
                    format!(r#"{{"anyOf":[{},{{"type":"null"}}]}}"#, row_id_field("bad")),
                    String::new(),
                ),
                (
                    row_id_field("bad"),
                    r#","x":{"type":"string","pattern":"a"}"#.to_owned(),
                ),
                (
                    row_id_field("bad"),
                    format!(r#","x":{}"#, row_id_field("Bad")),
                ),
            ] {
                let fields = fields.replace('\\', "\\\\");
                assert!(
                    define(tx, &service, &rows_of("bad", &id, &fields)).is_err(),
                    "{id} {fields}"
                );
            }

            let one = exec(
                tx,
                r#"INSERT INTO "sales.todo_item" (title) VALUES ('a') RETURNING id"#,
            )?;
            let first = assert_row_id(&one.rows[0][0], "todo_item");
            let many = exec(
                tx,
                r#"INSERT INTO "sales.todo_item" (title) WITH RECURSIVE n(i) AS
                   (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1000)
                   SELECT CAST(i AS TEXT) FROM n RETURNING id"#,
            )?;
            let mut before = first.clone();
            for row in &many.rows {
                let id = assert_row_id(&row[0], "todo_item");
                assert!(id > before, "{before} {id}");
                before = id;
            }
            let of_long = long.to_ascii_lowercase();
            let row = exec(
                tx,
                &format!(r#"INSERT INTO "sales.{of_long}" (title) VALUES ('a') RETURNING id"#),
            )?;
            assert_row_id(&row.rows[0][0], &of_long);

            let own = "todo_item_00000000000000000000";
            exec(
                tx,
                &format!(r#"INSERT INTO "sales.todo_item" (id, title) VALUES ('{own}', 'b')"#),
            )?;
            for id in [
                "todo_00000000000000000001".to_owned(),
                A.to_owned(),
                own.to_ascii_uppercase(),
                format!("{own}\n"),
            ] {
                let error = exec(
                    tx,
                    &format!(r#"INSERT INTO "sales.todo_item" (id, title) VALUES ('{id}', 'b')"#),
                )
                .unwrap_err();
                assert_eq!(
                    error.sqlite_error_code(),
                    Some(rusqlite::ErrorCode::ConstraintViolation),
                    "{id}"
                );
            }
            // Without an id, nothing conflicts: the row is new.
            let replaced = exec(
                tx,
                r#"INSERT OR REPLACE INTO "sales.todo_item" (title) VALUES ('a') RETURNING id"#,
            )?;
            assert!(assert_row_id(&replaced.rows[0][0], "todo_item") > before);
            let count = exec(tx, r#"SELECT count(*) FROM "sales.todo_item""#)?;
            assert_eq!(
                js::table(&count.rows),
                js::table(&[[Scalar::Integer(1003)]])
            );

            let selected = exec(tx, "SELECT new_id('Todo'), new_id('todo')")?;
            assert!(
                assert_row_id(&selected.rows[0][0], "todo")
                    < assert_row_id(&selected.rows[0][1], "todo")
            );
            for bad in ["NULL", "1", "''", "'a.b'", "'1a'", "x'61'"] {
                assert!(exec(tx, &format!("SELECT new_id({bad})")).is_err(), "{bad}");
            }
            Ok(())
        })
        .unwrap();
    db.close().unwrap();
    // The schema comparison accepts the stored DEFAULT.
    let mut db = project.open();
    db.store
        .transaction(budget, |tx| {
            exec(
                tx,
                r#"INSERT INTO "sales.todo_item" (title) VALUES ('after')"#,
            )
            .map(drop)
        })
        .unwrap();
    db.close().unwrap();
}

#[test]
fn capture_and_watches_see_the_row_id_of_the_default() {
    use crate::storage::watch::Next;
    use ko_wire::protocol::tools::data::{Cell, Outcome};

    let project = Project::new();
    let mut db = project.open();
    let actor = owner(&mut db, "sales");
    let mut registry = Registry::new(db.id());
    let budget = GUARD;
    let peers = [std::num::NonZeroU64::MIN, std::num::NonZeroU64::MAX].map(Peer::new);
    db.store
        .transaction(budget, |tx| {
            define(tx, &actor, &rows_of("todo", &row_id_field("todo"), ""))
        })
        .unwrap();
    // The first watch is incremental, the second one runs its query again.
    let watches: Vec<_> = [
        r#"SELECT id, title FROM "sales.todo" ORDER BY id"#,
        r#"SELECT lower(id) AS id, title FROM "sales.todo" ORDER BY id"#,
    ]
    .into_iter()
    .zip(peers)
    .map(|(sql, peer)| {
        let outcome = db.store.transaction(budget, |tx| {
            registry
                .watch(tx, &compiled(tx), peer, &actor, statement(sql, vec![]))
                .map_err(|_| crate::storage::function_error("watch failed"))
        });
        let Outcome::Reset { watch, version, .. } = outcome.unwrap() else {
            panic!("expected a reset")
        };
        (peer, watch, version)
    })
    .collect();
    let write = |db: &mut Database, registry: &mut Registry, sql: &str| {
        let command = statement(sql, vec![]);
        let sealed = db
            .sealed_write(
                budget,
                &actor,
                registry,
                (CapturePlan::default(), Some(Write::One(&command))),
                Observer::OFF,
                Ok::<_, ()>,
            )
            .ok()
            .unwrap();
        sealed.capture.unwrap().0
    };
    let changes = write(
        &mut db,
        &mut registry,
        r#"INSERT INTO "sales.todo" (title) VALUES ('a')"#,
    );
    let (_, rows) = images(&changes, "sales.todo");
    let (id, row) = rows.first_key_value().unwrap();
    assert_row_id(&Scalar::Text(id.clone()), "todo");
    assert!(row.as_ref().unwrap().contains(&Scalar::Text(id.clone())));
    let (id, inserted) = (id.clone(), row.clone());
    registry.commit(changes);
    for (peer, watch, version) in watches {
        let next = db
            .store
            .transaction(budget, |tx| {
                registry
                    .next(tx, &compiled(tx), peer, watch, Some(version))
                    .map_err(|_| crate::storage::function_error("watch refresh failed"))
            })
            .unwrap();
        let found = match next {
            Next::Ready(Outcome::Patch { put, .. }) => put[0].row.0[0].clone(),
            Next::Ready(Outcome::Reset { items, .. }) => items[0].row.0[0].clone(),
            _ => panic!("expected the row"),
        };
        assert_eq!(found, Cell::Text { value: id.clone() });
    }
    let changes = write(
        &mut db,
        &mut registry,
        r#"UPDATE "sales.todo" SET title = 'b'"#,
    );
    let Changes::Tables(tables) = &changes else {
        panic!("expected images")
    };
    let TableChanges::Keys { keys, .. } = &tables[&"sales.todo".into()] else {
        panic!("expected keys")
    };
    let Some(RowChange::Changed {
        after: Image::Row(after),
        ..
    }) = keys.get(&id)
    else {
        panic!("expected the new image: {keys:?}")
    };
    assert!(after.contains(&Scalar::Text(id.clone())));
    assert_ne!(Some(after), inserted.as_ref());
}

#[test]
fn open_refuses_a_table_with_a_uuid_id_and_leaves_the_files() {
    let project = Project::new();
    let mut db = project.open();
    let service = owner(&mut db, "sales");
    db.store
        .transaction(GUARD, |tx| {
            define(tx, &service, &rows_of("todo", &row_id_field("todo"), ""))
        })
        .unwrap();
    // The stored definition of a database from before the row ids.
    db.close().unwrap();
    // The definition and the DDL of a database from before the row ids.
    let old = rusqlite::Connection::open(project.state().join("db")).unwrap();
    old.pragma_update(None, "writable_schema", true).unwrap();
    for sql in [
        r#"UPDATE koapp_definitions SET definition = replace(definition,
           '"pattern":"^todo_[0-9a-hjkmnp-tv-z]{20}$"', '"format":"uuid"')"#,
        r#"UPDATE sqlite_schema SET sql = replace(replace(sql,
           '"pattern":"^todo_[0-9a-hjkmnp-tv-z]{20}$"', '"format":"uuid"'),
           ' DEFAULT (new_id(''todo''))', '')
           WHERE name = 'sales.todo' AND instr(sql, 'new_id')"#,
    ] {
        assert_eq!(old.execute(sql, []).unwrap(), 1, "{sql}");
    }
    old.close().unwrap();
    let files = || {
        let mut files: Vec<_> = std::fs::read_dir(project.state())
            .unwrap()
            .map(|entry| entry.unwrap().path())
            // The shared memory index of the WAL is rebuilt by each open.
            .filter(|path| !path.to_string_lossy().ends_with("-shm"))
            .map(|path| (std::fs::read(&path).unwrap(), path))
            // SQLite creates an empty WAL when it opens a database.
            .filter(|(bytes, _)| !bytes.is_empty())
            .collect();
        files.sort_by(|a, b| a.1.cmp(&b.1));
        files
    };
    let before = files();
    let error = Database::open(&project.target()).unwrap_err();
    assert_eq!(error.kind(), ErrorKind::InvalidData);
    assert_eq!(error.to_string(), crate::storage::INCOMPATIBLE);
    assert_eq!(files(), before);
}

fn index(unique: bool, on: &[(&str, bool)], condition: Option<&str>) -> Index {
    Index {
        unique,
        on: on
            .iter()
            .map(|&(field, desc)| IndexColumn {
                field: field.to_owned(),
                desc,
            })
            .collect(),
        condition: condition.map(str::to_owned),
    }
}

fn indexed(mut definition: Definition, mut indexes: Vec<Index>) -> Definition {
    indexes.sort();
    definition.indexes = indexes;
    definition
}

fn try_define(db: &mut Database, service: &Service, definition: &Definition) -> Result<(), String> {
    let mut outcome = None;
    let _ = db.store.transaction(Duration::from_secs(8), |tx| {
        let defined = define(tx, service, definition);
        // The kind, and behind it the text for the app.
        outcome = Some(defined.as_ref().map(drop).map_err(|error| match error {
            rusqlite::Error::UserFunctionError(source) => {
                match source.downcast_ref::<super::Refused>() {
                    Some(refused) => format!("{}: {}", refused.kind, refused.text),
                    None => error.to_string(),
                }
            }
            error => error.to_string(),
        }));
        defined
    });
    outcome.unwrap()
}

/// The stored DDL of the secondary indexes.
fn index_ddl(db: &mut Database) -> Vec<String> {
    db.store
        .transaction(Duration::from_secs(8), |tx| {
            tx.prepare(
                "SELECT sql FROM sqlite_schema WHERE type = 'index' AND sql IS NOT NULL
                 AND instr(name, '.') != 0 ORDER BY sql",
            )?
            .query_map([], |row| row.get(0))?
            .collect()
        })
        .unwrap()
}

fn run(db: &mut Database, sql: &str) {
    db.store
        .transaction(Duration::from_secs(8), |tx| exec(tx, sql))
        .unwrap();
}

#[test]
fn the_index_list_is_the_complete_set_of_a_table() {
    let project = Project::new();
    let mut db = project.open();
    let service = owner(&mut db, "sales");
    let plain = rows_of("todo", &row_id_field("todo"), "");
    let ascending = index(false, &[("title", false)], None);
    let first = indexed(
        plain.clone(),
        vec![
            ascending.clone(),
            index(true, &[("title", true), ("id", false)], Some("title != ''")),
        ],
    );
    try_define(&mut db, &service, &first).unwrap();
    let ddl = index_ddl(&mut db);
    assert_eq!(ddl.len(), 2, "{ddl:?}");
    assert!(
        ddl[1].ends_with(r#"("title" DESC, "id") WHERE title != ''"#),
        "{ddl:?}"
    );
    run(
        &mut db,
        r#"INSERT INTO "sales.todo" (title) VALUES ('a'), ('a')"#,
    );
    try_define(&mut db, &service, &first).unwrap();

    let unique = index(true, &[("title", false)], None);
    let conflict = "SQL request conflicts with stored data";
    let duplicates = indexed(plain.clone(), vec![unique.clone()]);
    assert_eq!(
        try_define(&mut db, &service, &duplicates).unwrap_err(),
        format!("{conflict}: unique index on title: two rows have the same values")
    );
    assert_eq!(index_ddl(&mut db), ddl, "a refused change drops nothing");

    let mut other_columns = indexed(plain.clone(), vec![ascending.clone()]);
    other_columns.schema.required.retain(|name| name == "id");
    assert_eq!(
        try_define(&mut db, &service, &other_columns).unwrap_err(),
        format!(
            "{conflict}: table \"sales.todo\" exists: field \"title\" differs in whether it is \
             required. Write the SQL and run koapp migrate."
        )
    );

    let mut annotated = indexed(plain.clone(), vec![ascending]);
    annotated.schema.description = Some("d".into());
    try_define(&mut db, &service, &annotated).unwrap();
    assert_eq!(index_ddl(&mut db).len(), 1);

    db.close().unwrap();
    let mut db = project.open();
    try_define(&mut db, &service, &annotated).unwrap();
    try_define(&mut db, &service, &plain).unwrap();
    assert_eq!(index_ddl(&mut db), Vec::<String>::new());
    try_define(&mut db, &service, &duplicates).unwrap_err();
    run(&mut db, r#"DELETE FROM "sales.todo""#);
    try_define(&mut db, &service, &duplicates).unwrap();

    // A new table with indexes, and a list in another order than the canonical one.
    let mut reversed = indexed(
        rows_of("note", &row_id_field("note"), ""),
        vec![unique.clone(), index(false, &[("title", false)], None)],
    );
    try_define(&mut db, &service, &reversed).unwrap();
    assert_eq!(index_ddl(&mut db).len(), 3);
    reversed.indexes.reverse();
    try_define(&mut db, &service, &reversed).unwrap_err();
}

#[test]
fn the_condition_of_an_index_can_only_be_a_condition() {
    let project = Project::new();
    let mut db = project.open();
    let service = owner(&mut db, "sales");
    let plain = rows_of("todo", &row_id_field("todo"), "");
    try_define(&mut db, &service, &plain).unwrap();
    run(&mut db, r#"INSERT INTO "sales.todo" (title) VALUES ('a')"#);
    let with = |condition: &str| {
        indexed(
            plain.clone(),
            vec![index(false, &[("title", false)], Some(condition))],
        )
    };
    let deep = format!("title = {}1", "1+".repeat(5_000));
    let nested = format!("title = {}1{}", "(".repeat(5_000), ")".repeat(5_000));
    for condition in [
        r#"1) ; DROP TABLE "sales.todo""#,
        r#"1; DROP TABLE "sales.todo""#,
        "1;",
        "title = 'open",
        "(1",
        "1)",
        r#"title = "no such column""#,
        "title = (SELECT 1)",
        "title IN (SELECT id FROM koapp_services)",
        "title IN koapp_services",
        "koapp_services.name = title",
        "title = ?1",
        "title = :name",
        "random() > 0",
        "title > new_id('a')",
        "title > gen_random_uuid()",
        "title > datetime('now')",
        "title > CURRENT_TIMESTAMP",
        "koapp_utf8(title)",
        "to_uuid(title) IS NULL",
        "to_timestamp(title) IS NULL",
        "title != sqlite_version()",
        "title != sqlite_source_id()",
        "sqlite_compileoption_used(title)",
        "title != sqlite_compileoption_get(0)",
        "title != fts5_source_id()",
        "changes() > 0",
        "total_changes() > 0",
        "last_insert_rowid() > 0",
        "koapp_valid('{\"type\":\"string\"}', title)",
        "load_extension(title)",
        "no_such_function(title)",
        "count(*) > 0",
        "max(title) OVER () > 0",
        "rowid > 0",
        "title = 'a' COLLATE no_such_collation",
        deep.as_str(),
        nested.as_str(),
    ] {
        let refused = try_define(&mut db, &service, &with(condition)).unwrap_err();
        assert!(
            refused.starts_with("invalid SQL request: index on title: "),
            "{condition}: {refused}"
        );
        assert_eq!(index_ddl(&mut db), Vec::<String>::new(), "{condition}");
    }
    let long = format!("title != '{}'", "x".repeat(20_000));
    for condition in [
        "title != '' AND length(title) < 10",
        "title LIKE 'a%' OR title IS NULL",
        "title /* inside */ = 'x;--'",
        long.as_str(),
        // Nothing follows a comment, so the stored text is the whole text.
        "1 -- a comment",
        "1 /* open",
    ] {
        try_define(&mut db, &service, &with(condition)).expect(condition);
        db.close().unwrap();
        db = project.open();
        try_define(&mut db, &service, &with(condition)).expect(condition);
    }
}

#[test]
fn open_refuses_a_foreign_index_and_names_the_files_to_delete() {
    let project = Project::new();
    let mut db = project.open();
    let service = owner(&mut db, "sales");
    let plain = rows_of("todo", &row_id_field("todo"), "");
    try_define(&mut db, &service, &plain).unwrap();
    db.close().unwrap();
    let other = rusqlite::Connection::open(project.state().join("db")).unwrap();
    // Without new_id, only an index can be made by another connection.
    other
        .execute(r#"CREATE INDEX extra ON "sales.todo" (title)"#, [])
        .unwrap();
    other.close().unwrap();
    let error = Database::open(&project.target()).unwrap_err();
    assert_eq!(error.to_string(), crate::storage::INCOMPATIBLE);
}

#[test]
fn a_transaction_from_before_an_index_change_reads_on_and_cannot_write() {
    let project = Project::new();
    let mut db = project.open();
    let service = owner(&mut db, "sales");
    let plain = rows_of("todo", &row_id_field("todo"), "");
    try_define(&mut db, &service, &plain).unwrap();
    run(&mut db, r#"INSERT INTO "sales.todo" (title) VALUES ('a')"#);
    let other = second(&mut db);
    let old = read(&other);
    let count = r#"SELECT count(*) FROM "sales.todo""#;
    let rows = |tx: &Transaction<'_>| tx.query_one(count, [], |row| row.get::<_, i64>(0));
    assert_eq!(rows(&old).unwrap(), 1);
    let indexes = vec![index(true, &[("title", false)], None)];
    try_define(&mut db, &service, &indexed(plain, indexes)).unwrap();
    run(&mut db, r#"INSERT INTO "sales.todo" (title) VALUES ('b')"#);
    assert_eq!(rows(&old).unwrap(), 1);
    let error = old.execute(r#"DELETE FROM "sales.todo""#, []).unwrap_err();
    assert_eq!(
        error.sqlite_error().map(|error| error.extended_code.get()),
        Some(rusqlite::ffi::SQLITE_BUSY_SNAPSHOT)
    );
}

#[test]
fn a_definition_that_is_no_json_is_damage_and_other_json_is_another_version() {
    for (definition, text) in [
        ("{", "invalid database data"),
        (r#"{"name":"todo","later":1}"#, crate::storage::INCOMPATIBLE),
    ] {
        let project = Project::new();
        let mut db = project.open();
        let service = owner(&mut db, "sales");
        try_define(
            &mut db,
            &service,
            &rows_of("todo", &row_id_field("todo"), ""),
        )
        .unwrap();
        db.close().unwrap();
        let other = rusqlite::Connection::open(project.state().join("db")).unwrap();
        other
            .execute("UPDATE koapp_definitions SET definition = ?1", [definition])
            .unwrap();
        other.close().unwrap();
        let error = Database::open(&project.target()).unwrap_err();
        assert_eq!(error.to_string(), text, "{definition}");
    }
}

/// 256 tables with 650 indexes each, more than a definition has room for. Only the rows of
/// the schema are written: SQLite takes too long to create so many indexes.
#[test]
fn the_names_of_the_largest_number_of_indexes_fit_the_budget() {
    let project = Project::new();
    let mut db = project.open();
    let other = second(&mut db);
    other.pragma_update(None, "writable_schema", true).unwrap();
    let tx = write(&other);
    tx.execute(
        "WITH RECURSIVE c(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM c WHERE i < 256 * 650 - 1)
         INSERT INTO sqlite_schema SELECT 'index', printf('sales.t%d:%016x', i / 650, i),
         printf('sales.%.55c%03d', 't', i / 650), i + 1000, NULL FROM c",
        [],
    )
    .unwrap();
    let schema = super::query::schema(&tx, Default::default()).unwrap();
    assert!(schema.roots.len() > 256 * 650);
}

/// The texts for an app, one of each refusal.
#[test]
fn each_refusal_of_a_define_says_what_is_wrong() {
    let project = Project::new();
    let mut db = project.open();
    let service = owner(&mut db, "sales");
    let plain = rows_of("todo", &row_id_field("todo"), "");
    try_define(&mut db, &service, &plain).unwrap();
    run(
        &mut db,
        r#"INSERT INTO "sales.todo" (title) VALUES ('secret'), ('secret')"#,
    );
    let mut said = |definition: &Definition| try_define(&mut db, &service, definition).unwrap_err();
    let invalid = "invalid SQL request";
    let conflict = "SQL request conflicts with stored data";
    let other = |fields: &str| rows_of("note", &row_id_field("note"), fields);
    let on_title = |unique, condition| {
        indexed(
            plain.clone(),
            vec![index(unique, &[("title", false)], condition)],
        )
    };
    let mut large = plain.clone();
    large.schema.description = Some("d".repeat(1_100_000));
    let mut changed = plain.clone();
    changed.schema.properties.remove("title");
    changed.schema.required.retain(|name| name != "title");
    for (definition, kind, text) in [
        (
            rows_of("Note", &row_id_field("todo"), ""),
            invalid,
            r#"field "id": must be the required row id of the table: id: id("Note")"#,
        ),
        (
            other(r#","a":{"type":"string","pattern":"x+"}"#),
            invalid,
            r#"field "a": keyword "pattern" is not supported, only "\S" and the row id pattern of a table"#,
        ),
        (
            other(r#","a-b":{"type":"string"}"#),
            invalid,
            r#"field name "a-b" must be a letter or _, then letters, digits and _, at most 63"#,
        ),
        (
            large,
            invalid,
            "the definition is too large, the limit is 1 MiB",
        ),
        (
            changed,
            conflict,
            r#"table "sales.todo" exists: field "title" is missing. Write the SQL and run koapp migrate."#,
        ),
        (
            indexed(plain.clone(), vec![index(false, &[("nope", false)], None)]),
            invalid,
            r#"index on nope: "nope" is not a field of the table"#,
        ),
        (
            on_title(false, Some("nope > 1")),
            invalid,
            r#"index on title: no such column: nope, in where "nope > 1""#,
        ),
        (
            on_title(false, Some("title > random()")),
            invalid,
            r#"index on title: function random is not available, in where "title > random()""#,
        ),
        (
            on_title(false, Some("title IN (SELECT name FROM koapp_services)")),
            invalid,
            r#"index on title: subqueries prohibited in partial index WHERE clauses, in where "title IN (SELECT name FROM koapp_services)""#,
        ),
        (
            on_title(true, None),
            conflict,
            "unique index on title: two rows have the same values",
        ),
        (
            on_title(false, Some("length(zeroblob(20000000)) > 1")),
            invalid,
            r#"index on title: string or blob too big, in where "length(zeroblob(20000000)) > 1""#,
        ),
    ] {
        assert_eq!(said(&definition), format!("{kind}: {text}"));
    }
    // 255 copies without a compile of the schema for each, which `define` would do.
    db.store
        .transaction(Duration::from_secs(8), |tx| {
            for n in 1..256 {
                let values = [
                    format!("sales.t{n}"),
                    format!("new_id('t{n}')"),
                    format!("^t{n}_"),
                    format!("\"t{n}\""),
                ];
                let ddl: String = tx.query_one(
                    "SELECT replace(replace(replace(sql, 'sales.todo', ?1),
                     'new_id(''todo'')', ?2), '^todo_', ?3)
                     FROM sqlite_schema WHERE name = 'sales.todo'",
                    [&values[0], &values[1], &values[2]],
                    |row| row.get(0),
                )?;
                tx.execute(&ddl, [])?;
                tx.execute(
                    "INSERT INTO koapp_definitions SELECT ?1, service_name, service_id,
                     replace(replace(definition, '\"todo\"', ?3), '^todo_', ?2)
                     FROM koapp_definitions WHERE source = 'sales.todo'",
                    [&values[0], &values[2], &values[3]],
                )?;
            }
            Ok(())
        })
        .unwrap();
    assert_eq!(
        try_define(&mut db, &service, &other("")).unwrap_err(),
        format!("{invalid}: too many tables, the limit is 256")
    );
}

#[test]
fn an_index_change_empties_the_verdicts() {
    let project = Project::new();
    let mut db = project.open();
    let service = owner(&mut db, "sales");
    let plain = rows_of("todo", &row_id_field("todo"), "");
    try_define(&mut db, &service, &plain).unwrap();
    let other = second(&mut db);
    let pool = crate::storage::transactions::Pool::open(&mut db).unwrap();
    let store = db.store.schema.clone();
    let sql = r#"SELECT title FROM "sales.todo" ORDER BY title"#;
    let todo = sources(&["sales.todo"]);
    let with_index = indexed(plain.clone(), vec![index(false, &[("title", false)], None)]);
    for definition in [&plain, &with_index, &plain] {
        try_define(&mut db, &service, definition).unwrap();
        latest(&store, &read(&db.store.connection));
        let check = |connection: &Connection| counted(&store, &read(connection), sql, vec![]);
        // A change gives a new schema, so the first run checks the program again.
        assert_eq!(check(&db.store.connection), (todo.clone(), 0, 1));
        for connection in [&db.store.connection, &other, pool.connection()] {
            assert_eq!(check(connection), (todo.clone(), 1, 0));
        }
    }
    pool.close().unwrap();
}

/// The connection has the schema of before, and the root page of its index is now of another
/// table. Its check of a program must not read it so.
#[test]
fn a_stale_connection_records_the_tables_of_the_new_indexes() {
    let project = Project::new();
    let mut db = project.open();
    let service = owner(&mut db, "sales");
    let todo = rows_of("todo", &row_id_field("todo"), "");
    let note = rows_of("note", &row_id_field("note"), "");
    let by_title = |definition: &Definition| {
        indexed(
            definition.clone(),
            vec![index(false, &[("title", false)], None)],
        )
    };
    try_define(&mut db, &service, &note).unwrap();
    try_define(&mut db, &service, &by_title(&todo)).unwrap();
    let stale = second(&mut db);
    let store = db.store.schema.clone();
    let sql = r#"SELECT title FROM "sales.todo" ORDER BY title"#;
    let only_todo = sources(&["sales.todo"]);
    latest(&store, &read(&db.store.connection));
    for connection in [&db.store.connection, &stale] {
        assert_eq!(counted(&store, &read(connection), sql, vec![]).0, only_todo);
    }
    let root = |db: &Database, table: &str| -> i64 {
        db.store
            .connection
            .query_row(
                "SELECT rootpage FROM sqlite_schema WHERE tbl_name = ?1 AND sql LIKE 'CREATE INDEX%'",
                [table],
                |row| row.get(0),
            )
            .unwrap()
    };
    let freed = root(&db, "sales.todo");
    try_define(&mut db, &service, &todo).unwrap();
    try_define(&mut db, &service, &by_title(&note)).unwrap();
    assert_eq!(root(&db, "sales.note"), freed);
    // The store has the new schema, so the stale connection does not read it itself.
    latest(&store, &read(&db.store.connection));
    for (connection, hits) in [(&stale, 0), (&db.store.connection, 1), (&stale, 1)] {
        let (found, hit, miss) = counted(&store, &read(connection), sql, vec![]);
        assert_eq!((found, hit, miss), (only_todo.clone(), hits, 1 - hits));
    }
}

#[test]
fn a_refused_row_id_has_a_text_without_the_value() {
    use super::check::refusal;

    let project = Project::new();
    let mut db = project.open();
    let service = owner(&mut db, "sales");
    let fields = format!(
        r#","eventId":{{"anyOf":[{},{{"type":"null"}}]}},"amount":{{"anyOf":[{{"type":"integer"}},{{"type":"null"}}]}}"#,
        row_id_field("event")
    );
    db.store
        .transaction(GUARD, |tx| {
            define(tx, &service, &rows_of("todo", &row_id_field("todo"), &fields))?;
            define(tx, &service, &rows_of("Todo_item", &row_id_field("todo_item"), ""))?;
            let schema = compiled(tx);
            let run = |sql: &str, value: &str| {
                execute(tx, &statement(sql, vec![Scalar::Text(value.to_owned())]), Mode::Execute)
            };
            let fail = |sql: &str, value: &str| {
                let error = run(sql, value).unwrap_err().to_string();
                (!error.starts_with("CHECK constraint failed: ")).then_some(error)
            };
            let event = r#"INSERT INTO "sales.todo" (title, eventId) VALUES ('a', $1)"#;
            let text = |got: &str| {
                Some(format!(
                    "sales.todo.eventId: expected an id of \"event\" (event_ and 20 characters), got {got}"
                ))
            };
            let long = "b".repeat(63);
            assert_eq!(fail(event, "todo_00000000000000000001"), text("one with the prefix \"todo\""));
            assert_eq!(fail(event, &format!("{long}_1")), text(&format!("one with the prefix \"{long}\"")));
            let neutral = text("one without a table prefix");
            for value in ["secret", "a\nb_1", &format!("{long}b_1"), "a secret_1", "_1"] {
                assert_eq!(fail(event, value), neutral, "{value:?}");
            }
            let other = text("one with other characters or another length after \"event_\"");
            for value in ["event_1", "event_0000000000000000000i", "event_00000000000000000001 "] {
                assert_eq!(fail(event, value), other, "{value}");
            }
            let item = r#"INSERT INTO "sales.todo_item" (id, title) VALUES ($1, 'a')"#;
            let item_text = |got: &str| {
                Some(format!(
                    "sales.Todo_item.id: expected an id of \"todo_item\" (todo_item_ and 20 characters), got {got}"
                ))
            };
            assert_eq!(
                fail(item, "todo_item_1"),
                item_text("one with other characters or another length after \"todo_item_\"")
            );
            assert_eq!(fail(item, "todo_00000000000000000001"), item_text("one with the prefix \"todo\""));

            // A skipped row leaves its note until the next statement.
            let skipped = run(r#"INSERT OR IGNORE INTO "sales.todo" (title, eventId) VALUES ('a', $1)"#, "x")?;
            assert_eq!(skipped.row_count, 0);
            assert!(refusal(&schema.schema.tables, "sales.todo.eventId").is_some());
            assert_eq!(refusal(&schema.schema.tables, "sales.todo.amount"), None);
            assert_eq!(refusal(&schema.schema.tables, "sales.todo.id"), None);
            run(r#"INSERT INTO "sales.todo" (title) VALUES ($1)"#, "a")?;
            assert_eq!(refusal(&schema.schema.tables, "sales.todo.eventId"), None);
            // A call of the service itself leaves a note for the CHECK of another column.
            let call = format!(
                r#"UPDATE "sales.todo" SET amount = 9007199254740992 + koapp_valid('{}', $1)"#,
                row_id_field("event")
            );
            assert_eq!(fail(&call, "bad"), None);
            Ok(())
        })
        .unwrap();
    db.close().unwrap();
}

/// `sales.Todo` and `sales.Note`, declared with a capital.
fn declared(db: &mut Database) -> (Service, Definition, Definition) {
    let service = owner(db, "sales");
    let fields = r#","n":{"type":"integer","minimum":0}"#;
    let todo = rows_of("Todo", &row_id_field("todo"), fields);
    let note = rows_of("Note", &row_id_field("note"), "");
    try_define(db, &service, &todo).unwrap();
    try_define(db, &service, &note).unwrap();
    (service, todo, note)
}

/// Each row of the schema and of the definitions.
fn catalog_text(db: &mut Database) -> Vec<String> {
    db.store
        .transaction(Duration::from_secs(8), |tx| {
            tx.prepare(
                "SELECT concat_ws('|', type, name, tbl_name, sql) FROM sqlite_schema
                 UNION ALL SELECT concat_ws('|', source, definition) FROM koapp_definitions",
            )?
            .query_map([], |row| row.get(0))?
            .collect()
        })
        .unwrap()
}

#[test]
fn a_name_that_differs_only_in_case_is_refused() {
    let project = Project::new();
    let mut db = project.open();
    let (service, todo, _) = declared(&mut db);
    let before = catalog_text(&mut db);
    for (name, title) in [("todo", None), ("TODO", Some("Only a title"))] {
        let mut other = todo.clone();
        other.name = name.into();
        other.schema.title = title.map(str::to_owned);
        assert_eq!(
            try_define(&mut db, &service, &other).unwrap_err(),
            format!(
                "SQL request conflicts with stored data: table \"sales.Todo\" exists: \
                 \"{name}\" differs from its name only in case"
            )
        );
        assert_eq!(catalog_text(&mut db), before);
    }
    // The key of the definitions takes no second spelling either.
    let error = db
        .store
        .connection
        .execute(
            "INSERT INTO koapp_definitions SELECT upper(source), service_name, service_id,
             definition FROM koapp_definitions WHERE source = 'sales.Todo'",
            [],
        )
        .unwrap_err();
    assert_eq!(
        error.to_string(),
        "UNIQUE constraint failed: koapp_definitions.source"
    );
}

/// What the bundled SQLite tells the authorizer and writes into the schema.
#[test]
fn sqlite_gives_the_declared_spelling_except_for_an_empty_read() {
    use rusqlite::hooks::{AuthAction, AuthContext, Authorization};
    use std::sync::{Arc, Mutex};

    let project = Project::new();
    let mut db = project.open();
    declared(&mut db);
    let connection = second(&mut db);
    let seen = Arc::new(Mutex::new(BTreeSet::<(String, Option<String>)>::new()));
    let log = Arc::clone(&seen);
    let _guard = connection.hooks().authorize(move |ctx: AuthContext<'_>| {
        use AuthAction::*;
        if let Read { table_name, .. }
        | Insert { table_name }
        | Update { table_name, .. }
        | Delete { table_name } = ctx.action
            && table_name.contains('.')
        {
            let database = ctx.database_name.map(str::to_owned);
            log.lock().unwrap().insert((table_name.into(), database));
        }
        Authorization::Allow
    });
    let main = Some("main".to_owned());
    for (sql, table, database) in [
        (r#"SELECT TITLE FROM "SALES.TODO""#, "sales.Todo", &main),
        (
            r#"INSERT INTO "SALES.TODO" (title) VALUES ('a')"#,
            "sales.Todo",
            &main,
        ),
        (
            r#"UPDATE "sales.TODO" SET TITLE = 'b'"#,
            "sales.Todo",
            &main,
        ),
        (r#"DELETE FROM "Sales.todo" WHERE 0"#, "sales.Todo", &main),
        (r#"SELECT count(*) FROM "SALES.TODO""#, "SALES.TODO", &None),
    ] {
        seen.lock().unwrap().clear();
        connection.prepare(sql).unwrap();
        assert_eq!(
            *seen.lock().unwrap(),
            BTreeSet::from([(table.to_owned(), database.clone())]),
            "{sql}"
        );
    }
}

#[test]
fn errors_and_indexes_show_the_declared_spelling() {
    let project = Project::new();
    let mut db = project.open();
    let (service, todo, _) = declared(&mut db);
    let unique = indexed(todo, vec![index(true, &[("title", false)], None)]);
    try_define(&mut db, &service, &unique).unwrap();
    db.close().unwrap();
    let mut db = project.open();
    assert!(
        index_ddl(&mut db)
            .iter()
            .any(|ddl| ddl.contains("ON \"sales.Todo\""))
    );
    run(&mut db, r#"INSERT INTO "SALES.TODO" (title) VALUES ('a')"#);
    for (sql, text) in [
        (
            r#"INSERT INTO "SALES.TODO" (title) VALUES ('a')"#,
            "UNIQUE constraint failed: sales.Todo.title",
        ),
        (
            r#"INSERT INTO "SALES.TODO" (n) VALUES (1)"#,
            "NOT NULL constraint failed: sales.Todo.title",
        ),
        (
            r#"INSERT INTO "SALES.TODO" (title, n) VALUES ('b', -1)"#,
            "field \"n\" of table \"sales.Todo\"",
        ),
        (
            r#"INSERT INTO "SALES.TODO" (id, title) VALUES ('x', 'b')"#,
            "sales.Todo.id: expected an id of \"todo\"",
        ),
    ] {
        let error = db
            .store
            .transaction(Duration::from_secs(8), |tx| {
                let error = execute(tx, &statement(sql, vec![]), Mode::Execute).unwrap_err();
                Ok(error.to_string())
            })
            .unwrap();
        assert!(error.contains(text), "{sql}: {error}");
    }
}

#[test]
fn watches_in_any_spelling_follow_a_write_of_another_service() {
    use crate::storage::watch::{Next, WatchPlan};
    use ko_wire::protocol::tools::data::Outcome;

    let project = Project::new();
    let mut db = project.open();
    declared(&mut db);
    let other = owner(&mut db, "crm");
    let mut registry = Registry::new(db.id());
    let peer = Peer::new(std::num::NonZeroU64::MIN);
    let budget = Duration::from_secs(8);
    run(&mut db, r#"INSERT INTO "sales.Note" (title) VALUES ('a')"#);
    let tables = BTreeSet::from([TableName::from("sales.Todo")]);
    let mut watches = Vec::new();
    for sql in [
        r#"SELECT id, title FROM "sales.Todo" ORDER BY id"#,
        r#"SELECT id, title FROM "SALES.TODO" ORDER BY id"#,
        r#"SELECT lower(title) AS t FROM "SALES.todo" ORDER BY t"#,
        r#"SELECT count(*) AS c FROM "SALES.TODO""#,
        r#"SELECT title FROM "sales.NOTE" JOIN "SALES.TODO" USING (title)"#,
        r#"SELECT title FROM "sales.NOTE" NATURAL JOIN (SELECT title FROM "SALES.TODO")"#,
    ] {
        let query = statement(sql, vec![]);
        let (outcome, sources) = db
            .store
            .transaction(budget, |tx| {
                let outcome = registry
                    .watch(tx, &compiled(tx), peer, &other, query.clone())
                    .map_err(|_| crate::storage::function_error("watch failed"))?;
                Ok((outcome, execute(tx, &query, Mode::Watch)?.sources))
            })
            .unwrap();
        let Outcome::Reset { watch, version, .. } = outcome else {
            panic!("{sql}")
        };
        let found = sources.iter().filter(|name| tables.contains(*name));
        // The spelling of the schema, not of the statement.
        assert_eq!(
            found.map(TableName::as_str).collect::<Vec<_>>(),
            ["sales.Todo"],
            "{sql}"
        );
        watches.push((sql, watch, version));
    }
    let plans: BTreeSet<_> = watches
        .iter()
        .map(|&(_, watch, _)| registry.plan(peer, watch).unwrap() == WatchPlan::Incremental)
        .collect();
    assert_eq!(plans, BTreeSet::from([false, true]));
    let command = statement(r#"INSERT INTO "SaLeS.tOdO" (title) VALUES ('a')"#, vec![]);
    let (changes, _) = db
        .sealed_write(
            budget,
            &other,
            &mut registry,
            (CapturePlan::default(), Some(Write::One(&command))),
            Observer::OFF,
            Ok::<_, ()>,
        )
        .ok()
        .unwrap()
        .capture
        .unwrap();
    let captured = changes.key_sets();
    assert_eq!(
        captured.keys().map(TableName::as_str).collect::<Vec<_>>(),
        ["sales.Todo"]
    );
    registry.commit(changes);
    for (sql, watch, version) in watches {
        let next = db
            .store
            .transaction(budget, |tx| {
                registry
                    .next(tx, &compiled(tx), peer, watch, Some(version))
                    .map_err(|_| crate::storage::function_error("watch refresh failed"))
            })
            .unwrap();
        assert!(matches!(next, Next::Ready(_)), "{sql}: {next:?}");
    }
}

#[test]
fn a_private_table_in_another_spelling_stays_refused_by_each_guard() {
    use super::query::{NAME_GUARD_OFF, PROGRAM_GUARD_OFF};

    let project = Project::new();
    let mut db = project.open();
    declared(&mut db);
    let store = db.store.schema.clone();
    let connection = second(&mut db);
    // Only a read transaction stores the schema, and with it the verdicts.
    latest(&store, &read(&connection));
    let tx = &read(&connection);
    for sql in [
        r#"SELECT id FROM "Koapp_Definitions""#,
        r#"SELECT count(*) FROM "KOAPP_DATABASE""#,
        r#"SELECT count(*) FROM "Koapp_Services""#,
        r#"SELECT count(*) FROM "SQLITE_SCHEMA""#,
        r#"SELECT count(*) FROM "SALES.TODO", "KOAPP_TOOLS""#,
        r#"SELECT title FROM "SALES.TODO" JOIN "KOAPP_SERVICES" USING (title)"#,
    ] {
        // With no guard off, then with each of the two off alone.
        for off in [None, Some(&PROGRAM_GUARD_OFF), Some(&NAME_GUARD_OFF)] {
            if let Some(guard) = off {
                guard.set(true);
            }
            // The second call can find what the first one stored.
            let found = [(); 2].map(|()| counted(&store, tx, sql, vec![]).0);
            let watched = execute(tx, &statement(sql, vec![]), Mode::Watch);
            if let Some(guard) = off {
                guard.set(false);
            }
            assert_eq!(found, [None, None], "{sql}");
            assert!(watched.is_err(), "{sql}");
        }
    }
}

#[test]
fn two_spellings_have_the_declared_sources_on_a_miss_and_on_a_hit() {
    use super::query::{NAME_GUARD_OFF, PROGRAM_GUARD_OFF};

    let project = Project::new();
    let mut db = project.open();
    declared(&mut db);
    let store = db.store.schema.clone();
    let connection = second(&mut db);
    // Only a read transaction stores the schema, and with it the verdicts.
    latest(&store, &read(&connection));
    let todo: &[&str] = &["sales.Todo"];
    let both: &[&str] = &["sales.Note", "sales.Todo"];
    let tx = &read(&connection);
    for (texts, expected) in [
        (
            [
                r#"SELECT title FROM "sales.Todo""#,
                r#"SELECT title FROM "SALES.TODO""#,
            ],
            todo,
        ),
        (
            [
                r#"SELECT count(*) FROM "sales.Todo""#,
                r#"SELECT count(*) FROM "SALES.TODO""#,
            ],
            todo,
        ),
        (
            [
                r#"SELECT title FROM "sales.Todo" JOIN "sales.Note" USING (title)"#,
                r#"SELECT title FROM "SALES.TODO" JOIN "sales.NOTE" USING (title)"#,
            ],
            both,
        ),
    ] {
        // With the program guard off, no run uses the verdicts.
        for (off, runs) in [
            (None, [(0, 1), (1, 0)]),
            (Some(&NAME_GUARD_OFF), [(1, 0), (1, 0)]),
            (Some(&PROGRAM_GUARD_OFF), [(0, 0), (0, 0)]),
        ] {
            for sql in texts {
                if let Some(guard) = off {
                    guard.set(true);
                }
                let found = [(); 2].map(|()| counted(&store, tx, sql, vec![]));
                if let Some(guard) = off {
                    guard.set(false);
                }
                for ((sources, hits, misses), run) in found.into_iter().zip(runs) {
                    let sources = sources.unwrap();
                    let names = sources.iter().map(TableName::as_str);
                    assert_eq!(names.collect::<Vec<_>>(), expected, "{sql}");
                    assert_eq!((hits, misses), run, "{sql}");
                }
            }
        }
    }
}

// What the SDK sent for the calendar fixture before table() and after it: only the place of id differs.
const EVENT_ID_LAST: &str = r#"{"type":"define","definition":{"name":"Event","schema":{"type":"object","properties":{"title":{"type":"string","minLength":1,"pattern":"\\S"},"startsAt":{"type":"string","format":"date-time"},"tripId":{"anyOf":[{"type":"string"},{"type":"null"}]},"id":{"type":"string","description":"Id of a event row, for example event_01jgc3k9x2v7m4q8t5wz","pattern":"^event_[0-9a-hjkmnp-tv-z]{20}$"},"createdBy":{"type":"string"}},"required":["title","startsAt","id","createdBy"],"additionalProperties":false},"indexes":[{"unique":false,"on":[{"field":"startsAt","desc":false},{"field":"id","desc":false}]}]}}"#;
const EVENT_ID_FIRST: &str = r#"{"type":"define","definition":{"name":"Event","schema":{"type":"object","properties":{"id":{"type":"string","description":"Id of a event row, for example event_01jgc3k9x2v7m4q8t5wz","pattern":"^event_[0-9a-hjkmnp-tv-z]{20}$"},"title":{"type":"string","minLength":1,"pattern":"\\S"},"startsAt":{"type":"string","format":"date-time"},"tripId":{"anyOf":[{"type":"string"},{"type":"null"}]},"createdBy":{"type":"string"}},"required":["id","title","startsAt","createdBy"],"additionalProperties":false},"indexes":[{"unique":false,"on":[{"field":"startsAt","desc":false},{"field":"id","desc":false}]}]}}"#;

#[test]
fn the_place_of_id_does_not_change_a_table() {
    let define_text = |db: &mut Database, actor: &Service, text: &str| {
        let Operation::Define { definition } = decode(text.as_bytes()).unwrap() else {
            panic!("expected a define");
        };
        db.store
            .transaction(GUARD, |tx| define(tx, actor, &definition))
            .unwrap();
    };
    let stored = |db: &mut Database| {
        db.store
            .transaction(GUARD, |tx| {
                Ok([
                    "SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY name",
                    "SELECT source, service_name, service_id, definition FROM koapp_definitions",
                    r#"SELECT * FROM "sales.Event""#,
                ]
                .map(|sql| {
                    let mut statement = tx.prepare(sql).unwrap();
                    let columns = statement.column_count();
                    statement
                        .query_map([], |row| {
                            (0..columns)
                                .map(|at| row.get::<_, rusqlite::types::Value>(at))
                                .collect::<rusqlite::Result<Vec<_>>>()
                        })
                        .unwrap()
                        .collect::<rusqlite::Result<Vec<_>>>()
                        .unwrap()
                }))
            })
            .unwrap()
    };
    let project = Project::new();
    let mut db = project.open();
    let actor = owner(&mut db, "sales");
    define_text(&mut db, &actor, EVENT_ID_LAST);
    db.store
        .transaction(GUARD, |tx| {
            exec(
                tx,
                r#"INSERT INTO "sales.Event" (title, "startsAt", "createdBy")
                   VALUES ('t', to_timestamp('2031-06-07T08:09:10Z'), 'me')"#,
            )
        })
        .unwrap();
    let before = stored(&mut db);
    assert_eq!(before[2].len(), 1);
    db.close().unwrap();
    let mut db = project.open();
    define_text(&mut db, &actor, EVENT_ID_FIRST);
    assert_eq!(stored(&mut db), before);
    db.close().unwrap();
}

fn function(name: &str, field: &str) -> Definition {
    let json = format!(
        r#"{{"name":"{name}","schema":{{"type":"object","additionalProperties":false,
        "properties":{{"{field}":{{"type":"string"}}}},"required":["{field}"]}},
        "args":[{{"name":"state","schema":{{"type":"string"}},"optional":false}}]}}"#
    );
    decode(json.as_bytes()).unwrap()
}

#[test]
fn an_equal_set_of_functions_writes_nothing_and_a_change_is_a_new_schema_version() {
    let project = Project::new();
    let (mut db, actor, _) = item(&project);
    let other = second(&mut db);
    let store = SchemaStore::default();
    let define = |functions: &[Definition]| {
        let tx = write(&db.store.connection);
        let schema = store.transaction();
        let before = schema.load(&tx).unwrap().version;
        let equal = super::functions_defined(&schema, &tx, &actor, functions).unwrap();
        super::define_functions(&schema, &tx, &actor, functions).unwrap();
        let after = schema.load(&tx).unwrap().version;
        tx.commit().unwrap();
        assert_eq!(equal, before == after);
        !equal
    };
    let (issues, pulls) = (function("issues", "title"), function("pulls", "title"));
    assert!(!define(&[]));
    assert!(define(std::slice::from_ref(&issues)));
    assert!(!define(std::slice::from_ref(&issues)));
    assert!(define(&[issues.clone(), pulls.clone()]));
    assert!(define(&[pulls, function("issues", "body")]));
    assert!(define(&[]));

    // The change of another connection, and a rollback.
    let seen = || {
        let compiled = latest(&store, &read(&other));
        compiled.schema.functions.keys().count()
    };
    assert!(define(std::slice::from_ref(&issues)));
    assert_eq!(seen(), 1);
    let tx = write(&db.store.connection);
    super::define_functions(&store.transaction(), &tx, &actor, &[]).unwrap();
    drop(tx);
    assert_eq!(seen(), 1);
    assert!(!define(&[issues]));
}

#[test]
fn a_table_and_a_function_cannot_share_a_name() {
    let project = Project::new();
    let (db, actor, _) = item(&project);
    let store = SchemaStore::default();
    let conflict = |result: rusqlite::Result<()>| match result {
        Err(rusqlite::Error::UserFunctionError(error)) => {
            error.downcast_ref::<super::Refused>().unwrap().text.clone()
        }
        other => panic!("{other:?}"),
    };
    let tx = write(&db.store.connection);
    let schema = store.transaction();
    assert_eq!(
        conflict(super::define_functions(
            &schema,
            &tx,
            &actor,
            &[function("ITEM", "title")]
        )),
        "table function \"sales.ITEM\": a table has this name. Remove it with koapp migrate \
         --drop sales.ITEM."
    );
    super::define_functions(&schema, &tx, &actor, &[function("issues", "title")]).unwrap();
    assert_eq!(
        conflict(define_in(&schema, &tx, &actor, &table("Issues"))),
        "table \"sales.Issues\": a table function has this name"
    );
}
