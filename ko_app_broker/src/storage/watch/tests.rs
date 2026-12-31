use crate::TableName;
use std::time::Duration;

use ko_wire::protocol::{
    decode,
    tools::{
        EnrollmentSecret, ServiceName,
        data::{Cell, Index, IndexColumn, Item},
    },
};
use rusqlite::types::Value as SqlValue;

use super::*;
use crate::storage::tests::js;
use crate::storage::{Database, function_error, tests::Project};

use crate::storage::tests::sales;

use crate::ivm_plan::SourceSpec;
use crate::storage::sql::{self, Image, Recorded, RowChange, TableChanges};

mod compound;
mod concat;
mod expressions;
mod joins;
mod json;
mod limited;
mod lists;
mod nested;
mod start;
mod ties;
mod unnest;

const WAIT: Duration = Duration::from_secs(60);
const CUSTOMER: &[u8] = br#"{"name":"customer","schema":{"type":"object","additionalProperties":false,
    "properties":{"id":{"type":"string","pattern":"^customer_[0-9a-hjkmnp-tv-z]{20}$"},"region":{"type":"string"},"name":{"type":"string"}},
    "required":["id","region","name"]}}"#;
const ORDER: &[u8] = br#"{"name":"order","schema":{"type":"object","additionalProperties":false,
    "properties":{"id":{"type":"string","pattern":"^order_[0-9a-hjkmnp-tv-z]{20}$"},"customerId":{"type":"string","pattern":"^customer_[0-9a-hjkmnp-tv-z]{20}$"},
    "amountCents":{"type":"integer"},"status":{"type":"string"},"dueAt":{"type":"string","format":"date-time"}},
    "required":["id","customerId","amountCents","status"]}}"#;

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

fn setup(project: &Project) -> (Database, Service, Registry) {
    let mut db = project.open();
    let service = owner(&mut db, "sales");
    db.store
        .transaction(WAIT, |tx| {
            for definition in [CUSTOMER, ORDER] {
                sql::define(tx, &service, &decode(definition).unwrap())?;
            }
            Ok(())
        })
        .unwrap();
    let mut registry = Registry::new(db.id());
    // A loaded machine must not end a plan. A test of the limit sets its own.
    registry.time_limit(None);
    (db, service, registry)
}

fn peer(generation: u64) -> Peer {
    Peer::new(NonZeroU64::new(generation).unwrap())
}

fn statement(sql: &str, params: Vec<Scalar>) -> Statement {
    Statement {
        sql: sql.to_owned(),
        params,
    }
}

fn scalar(value: &SqlValue) -> Scalar {
    match value {
        SqlValue::Null => Scalar::Null,
        SqlValue::Integer(value) => Scalar::Integer(*value),
        SqlValue::Real(value) => Scalar::Real(*value),
        SqlValue::Text(value) => Scalar::Text(value.clone()),
        SqlValue::Blob(_) => unreachable!(),
    }
}

struct ProjectedSource {
    spec: SourceSpec,
    rows: BTreeMap<String, Option<Vec<Scalar>>>,
}

type ProjectedRows = BTreeMap<TableName, ProjectedSource>;

fn attach(changes: &mut Changes, images: ProjectedRows) {
    let Changes::Tables(tables) = changes else {
        return;
    };
    for (name, source) in images {
        let Some(TableChanges::Keys { recorded, keys }) = tables.get_mut(&name) else {
            panic!("images of a table without keys");
        };
        *recorded = Some(Recorded {
            spec: source.spec,
            old: false,
        });
        for (id, row) in source.rows {
            let after = row.map_or(Image::Absent, Image::Row);
            let before = Image::Unknown;
            keys.insert(id, RowChange::Changed { before, after });
        }
    }
}

fn publish(db: &mut Database, registry: &mut Registry, statements: &[Statement], commit: bool) {
    publish_images(db, registry, statements, commit, false, |_| {});
}

fn publish_images(
    db: &mut Database,
    registry: &mut Registry,
    statements: &[Statement],
    commit: bool,
    direct: bool,
    amend: impl FnOnce(&mut ProjectedRows),
) {
    let result = db.store.transaction(WAIT, |tx| {
        registry.sample(tx, &sql::compiled(tx))?;
        let specs = if direct {
            registry.capture_projection()
        } else {
            Vec::new()
        };
        sql::begin_capture(tx)?;
        sql::execute_batch(tx, statements)?;
        let mut changes = sql::finish_capture(tx)?;
        let mut images = ProjectedRows::new();
        if let Changes::Tables(tables) = &changes {
            for Recorded { spec, .. } in specs {
                let Some(TableChanges::Keys { keys: ids, .. }) = tables.get(&spec.name) else {
                    continue;
                };
                let quote = |name: &str| format!("\"{}\"", name.replace('"', "\"\""));
                let columns = spec
                    .columns
                    .iter()
                    .map(|column| quote(&column.name))
                    .collect::<Vec<_>>()
                    .join(", ");
                let query = format!(
                    "SELECT {columns} FROM {} WHERE {} = ?",
                    quote(spec.name.as_str()),
                    quote(&spec.columns.get(spec.primary_key).unwrap().name)
                );
                let mut rows = BTreeMap::new();
                for id in ids.keys() {
                    let result = sql::execute(
                        tx,
                        &statement(&query, vec![Scalar::Text(id.clone())]),
                        sql::Mode::Watch,
                    )?;
                    assert!(result.rows.len() <= 1);
                    rows.insert(id.clone(), result.rows.into_iter().next());
                }
                images.insert(spec.name.clone(), ProjectedSource { spec, rows });
            }
        }
        amend(&mut images);
        attach(&mut changes, images);
        if commit {
            Ok(changes)
        } else {
            Err(function_error("test rollback"))
        }
    });
    if commit {
        registry.commit(result.unwrap());
    } else {
        assert_eq!(result.unwrap_err().kind(), std::io::ErrorKind::InvalidData);
    }
}

fn batch(db: &mut Database, registry: &mut Registry, batch: &sales::Batch) {
    publish_sales(db, registry, batch, false);
}

fn publish_sales(db: &mut Database, registry: &mut Registry, batch: &sales::Batch, direct: bool) {
    let statements = batch
        .statements
        .iter()
        .map(|stmt| statement(stmt.sql, stmt.args.iter().map(scalar).collect()))
        .collect::<Vec<_>>();
    publish_images(
        db,
        registry,
        &statements,
        batch.end == sales::End::Commit,
        direct,
        |_| {},
    );
}

fn open_watch(
    db: &mut Database,
    registry: &mut Registry,
    peer: Peer,
    service: &Service,
    query: Statement,
) -> Outcome {
    db.store
        .transaction(WAIT, |tx| {
            Ok(registry
                .watch(tx, &sql::compiled(tx), peer, service, query)
                .unwrap())
        })
        .unwrap()
}

fn pull(
    db: &mut Database,
    registry: &mut Registry,
    peer: Peer,
    watch: Watch,
    after: Option<Version>,
) -> Next {
    db.store
        .transaction(WAIT, |tx| {
            Ok(registry
                .next(tx, &sql::compiled(tx), peer, watch, after)
                .unwrap())
        })
        .unwrap()
}

#[derive(Debug)]
struct Client {
    watch: Watch,
    version: Version,
    columns: Vec<String>,
    items: Vec<Item>,
}

impl Client {
    fn new(outcome: Outcome) -> Self {
        let Outcome::Reset {
            watch,
            version,
            columns,
            items,
        } = outcome
        else {
            panic!("expected reset")
        };
        Self {
            watch,
            version,
            columns,
            items,
        }
    }

    fn apply(&mut self, next: Next) {
        match next {
            Next::Current(version) => assert_eq!(version, self.version),
            Next::Ready(Outcome::Reset {
                watch,
                version,
                columns,
                items,
            }) => {
                assert_eq!(watch, self.watch);
                self.version = version;
                self.columns = columns;
                self.items = items;
            }
            Next::Ready(Outcome::Patch {
                watch,
                from,
                to,
                remove,
                put,
            }) => {
                assert_eq!((watch, from), (self.watch, self.version));
                for key in remove {
                    let index = self.items.iter().position(|item| item.key == key).unwrap();
                    self.items.remove(index);
                }
                for put in put {
                    assert!(!self.items.iter().any(|item| item.key == put.key));
                    let index = put.after.map_or(0, |after| {
                        self.items
                            .iter()
                            .position(|item| item.key == after)
                            .unwrap()
                            .saturating_add(1)
                    });
                    self.items.insert(
                        index,
                        Item {
                            key: put.key,
                            row: put.row,
                        },
                    );
                }
                self.version = to;
            }
            other => panic!("unexpected outcome: {other:?}"),
        }
    }
}

fn oracle(tx: &Transaction<'_>, query: &Statement, client: &Client) -> rusqlite::Result<()> {
    let result = sql::execute(tx, query, sql::Mode::Watch)?;
    assert_eq!(client.columns, result.names());
    assert_eq!(client.items.len(), result.rows.len(), "{}", query.sql);
    let expected = ko_wire::protocol::tools::data::Query::try_from(result)
        .unwrap()
        .rows;
    for (item, expected) in client.items.iter().zip(&expected) {
        assert_eq!(js::row(&item.row.0), js::row(&expected.0), "{}", query.sql);
    }
    Ok(())
}

#[test]
fn sales_workloads_reconstruct_every_commit() {
    for direct in [false, true] {
        check_sales_workloads(direct, &[]);
    }
}

fn check_sales_workloads(direct: bool, extra: &[&str]) {
    let project = Project::new();
    let (mut db, service, mut registry) = setup(&project);
    let trace = sales::trace::small();
    batch(&mut db, &mut registry, &trace.seed.batch);
    let mut watchers = Vec::new();
    for workload in &sales::WORKLOADS {
        for (sql, params) in [
            (workload.select, vec![]),
            (workload.bound, vec![Scalar::Integer(100)]),
        ]
        .into_iter()
        .chain(workload.count.map(|sql| (sql, vec![Scalar::Integer(100)])))
        {
            let query = statement(sql, params);
            let client = Client::new(open_watch(
                &mut db,
                &mut registry,
                peer(1),
                &service,
                query.clone(),
            ));
            assert_eq!(
                registry.plan(peer(1), client.watch).unwrap(),
                WatchPlan::Incremental,
                "{}",
                workload.name
            );
            watchers.push((query, client));
        }
    }
    assert_eq!(registry.stats().read_misses, 0);
    let mut patches = 0;
    let steps = trace
        .changes
        .into_iter()
        .map(|step| Ok(step.batch))
        .chain(extra.iter().map(|sql| Err(statement(sql, vec![]))));
    for step in steps {
        match step {
            Ok(batch) => publish_sales(&mut db, &mut registry, &batch, direct),
            Err(write) => {
                publish_images(&mut db, &mut registry, &[write], true, direct, |_| {});
            }
        }
        db.store
            .transaction(WAIT, |tx| {
                for (query, client) in &mut watchers {
                    let next = registry
                        .next(
                            tx,
                            &sql::compiled(tx),
                            peer(1),
                            client.watch,
                            Some(client.version),
                        )
                        .unwrap();
                    if matches!(next, Next::Ready(Outcome::Patch { .. })) {
                        patches = usize::saturating_add(patches, 1);
                    }
                    client.apply(next);
                    assert_eq!(
                        registry.plan(peer(1), client.watch).unwrap(),
                        WatchPlan::Incremental,
                        "{}",
                        query.sql
                    );
                    oracle(tx, query, client)?;
                }
                Ok(())
            })
            .unwrap();
    }
    assert!(patches > 0);
    assert_eq!(registry.stats().sqlite_queries, watchers.len() as u64);
    assert_eq!(registry.stats().key_probes > 0, !direct);
    assert_eq!(registry.stats().direct_rows > 0, direct);
}

#[test]
fn mixed_images_probe_only_missing_keys() {
    let project = Project::new();
    let (mut db, service, mut registry) = setup(&project);
    batch(&mut db, &mut registry, &sales::trace::small().seed.batch);
    let query = statement(r#"SELECT name FROM "sales.customer" ORDER BY id"#, vec![]);
    let mut client = Client::new(open_watch(
        &mut db,
        &mut registry,
        peer(1),
        &service,
        query.clone(),
    ));
    publish_images(
        &mut db,
        &mut registry,
        &[
            statement(
                r#"DELETE FROM "sales.customer" WHERE id=?"#,
                vec![scalar(&sales::trace::customer_id(1))],
            ),
            statement(
                r#"UPDATE "sales.customer" SET name='updated' WHERE id=?"#,
                vec![scalar(&sales::trace::customer_id(2))],
            ),
        ],
        true,
        true,
        |images| {
            let source = images.get_mut(&"sales.customer".into()).unwrap();
            source.rows.retain(|_, row| row.is_none());
            assert_eq!(source.rows.len(), 1);
        },
    );
    client.apply(pull(
        &mut db,
        &mut registry,
        peer(1),
        client.watch,
        Some(client.version),
    ));
    db.store
        .transaction(WAIT, |tx| oracle(tx, &query, &client))
        .unwrap();
    assert_eq!(
        (registry.stats().direct_rows, registry.stats().key_probes),
        (1, 1)
    );
}

#[test]
fn wide_union_does_not_consume_narrow_image_budget() {
    let project = Project::new();
    let (mut db, service, mut registry) = setup(&project);
    batch(&mut db, &mut registry, &sales::trace::small().seed.batch);
    let watches = [
        r#"SELECT name FROM "sales.customer" ORDER BY id"#,
        r#"SELECT id FROM "sales.customer" ORDER BY region, id"#,
    ]
    .map(|text| {
        let query = statement(text, vec![]);
        let client = Client::new(open_watch(
            &mut db,
            &mut registry,
            peer(1),
            &service,
            query.clone(),
        ));
        assert_eq!(
            registry.plan(peer(1), client.watch).unwrap(),
            WatchPlan::Incremental
        );
        (query, client)
    });
    publish_images(
        &mut db,
        &mut registry,
        &[
            statement(
                r#"UPDATE "sales.customer" SET region=?, name='wide' WHERE id=?"#,
                vec![
                    Scalar::Text("x".repeat(600_000)),
                    scalar(&sales::trace::customer_id(1)),
                ],
            ),
            statement(
                r#"UPDATE "sales.customer" SET region=region||? WHERE id=?"#,
                vec![
                    Scalar::Text("x".repeat(600_000)),
                    scalar(&sales::trace::customer_id(1)),
                ],
            ),
        ],
        true,
        true,
        |_| {},
    );
    for (query, mut client) in watches {
        client.apply(pull(
            &mut db,
            &mut registry,
            peer(1),
            client.watch,
            Some(client.version),
        ));
        db.store
            .transaction(WAIT, |tx| oracle(tx, &query, &client))
            .unwrap();
    }
    assert_eq!(
        (registry.stats().direct_rows, registry.stats().key_probes),
        (2, 0)
    );
}

#[test]
fn projected_keys_coalesce_and_invalid_images_probe() {
    let project = Project::new();
    let (mut db, service, mut registry) = setup(&project);
    batch(&mut db, &mut registry, &sales::trace::small().seed.batch);
    let query = statement(r#"SELECT name FROM "sales.customer" ORDER BY id"#, vec![]);
    let mut client = Client::new(open_watch(
        &mut db,
        &mut registry,
        peer(1),
        &service,
        query.clone(),
    ));
    let fallback = statement(
        r#"SELECT upper(region) AS region FROM "sales.customer" WHERE EXISTS (SELECT 1) ORDER BY id"#,
        vec![],
    );
    let mut sqlite = Client::new(open_watch(
        &mut db,
        &mut registry,
        peer(1),
        &service,
        fallback.clone(),
    ));
    let update = |name| {
        statement(
            r#"UPDATE "sales.customer" SET name=? WHERE id=?"#,
            vec![
                Scalar::Text(String::from(name)),
                scalar(&sales::trace::customer_id(1)),
            ],
        )
    };
    assert_eq!(
        registry
            .capture_projection()
            .first()
            .unwrap()
            .spec
            .columns
            .iter()
            .map(|column| column.name.as_str())
            .collect::<Vec<_>>(),
        ["id", "name"]
    );
    let check = |db: &mut Database, registry: &mut Registry, client: &mut Client| {
        client.apply(pull(
            db,
            registry,
            peer(1),
            client.watch,
            Some(client.version),
        ));
        db.store
            .transaction(WAIT, |tx| oracle(tx, &query, client))
            .unwrap();
    };
    for (first, last, expected_direct, expected_probes) in
        [(true, false, 0, 1), (false, true, 1, 0), (true, true, 1, 0)]
    {
        let before = registry.stats();
        publish_images(
            &mut db,
            &mut registry,
            &[update("first")],
            true,
            first,
            |_| {},
        );
        publish_images(
            &mut db,
            &mut registry,
            &[update("last")],
            true,
            last,
            |images| {
                for source in images.values_mut() {
                    source.spec.columns.reverse();
                    source.spec.primary_key = 1;
                    for row in source.rows.values_mut().flatten() {
                        row.reverse();
                    }
                }
            },
        );
        publish_images(
            &mut db,
            &mut registry,
            &[update("rollback")],
            false,
            true,
            |_| {},
        );
        publish_images(
            &mut db,
            &mut registry,
            &[statement(
                r#"UPDATE "sales.order" SET amountCents=amountCents+1"#,
                vec![],
            )],
            true,
            true,
            |_| {},
        );
        check(&mut db, &mut registry, &mut client);
        let after = registry.stats();
        assert_eq!(
            after.direct_rows.checked_sub(before.direct_rows),
            Some(expected_direct)
        );
        assert_eq!(
            after.key_probes.checked_sub(before.key_probes),
            Some(expected_probes)
        );
    }
    let version = client.version;
    publish_images(
        &mut db,
        &mut registry,
        &[update("last")],
        true,
        true,
        |_| {},
    );
    let late = Client::new(open_watch(
        &mut db,
        &mut registry,
        peer(2),
        &service,
        query.clone(),
    ));
    assert_eq!((late.version, &late.items), (version, &client.items));
    assert_eq!(registry.stats().seeds, 2);
    let probes = registry.stats().key_probes;
    let direct = registry.stats().direct_rows;
    for bad in [Scalar::Real(0.0), Scalar::Boolean(true), Scalar::Null] {
        publish_images(
            &mut db,
            &mut registry,
            &[update("stale image")],
            true,
            true,
            |_| {},
        );
        publish_images(
            &mut db,
            &mut registry,
            &[update("after malformed")],
            true,
            true,
            |images| {
                let source = images.get_mut(&"sales.customer".into()).unwrap();
                *source
                    .rows
                    .values_mut()
                    .next()
                    .unwrap()
                    .as_mut()
                    .unwrap()
                    .get_mut(1)
                    .unwrap() = bad;
            },
        );
        check(&mut db, &mut registry, &mut client);
    }
    assert_eq!(registry.stats().direct_rows, direct);
    assert_eq!(registry.stats().key_probes, probes.checked_add(3).unwrap());
    let sql_queries = registry.stats().sqlite_queries;
    sqlite.apply(pull(
        &mut db,
        &mut registry,
        peer(1),
        sqlite.watch,
        Some(sqlite.version),
    ));
    assert_eq!(
        registry.stats().sqlite_queries,
        sql_queries.checked_add(1).unwrap()
    );
    db.store
        .transaction(WAIT, |tx| oracle(tx, &fallback, &sqlite))
        .unwrap();

    let direct = registry.stats().direct_rows;
    for (sql, params, count) in [
        (
            r#"UPDATE "sales.customer" SET id=? WHERE id=?"#,
            vec![
                scalar(&sales::trace::customer_id(99)),
                scalar(&sales::trace::customer_id(1)),
            ],
            2,
        ),
        (
            r#"INSERT OR REPLACE INTO "sales.customer" (id,region,name) VALUES (?,'North','replaced')"#,
            vec![scalar(&sales::trace::customer_id(99))],
            1,
        ),
        (
            r#"DELETE FROM "sales.customer" WHERE id=?"#,
            vec![scalar(&sales::trace::customer_id(99))],
            1,
        ),
    ] {
        let before = registry.stats().direct_rows;
        publish_images(
            &mut db,
            &mut registry,
            &[statement(sql, params)],
            true,
            true,
            |_| {},
        );
        check(&mut db, &mut registry, &mut client);
        assert_eq!(
            registry.stats().direct_rows,
            before.checked_add(count).unwrap()
        );
    }
    assert_eq!(registry.stats().direct_rows, direct.checked_add(4).unwrap());
    assert_eq!(registry.stats().key_probes, probes.checked_add(3).unwrap());
    registry.retire_peer(peer(2));
    assert_eq!(registry.capture_projection().len(), 1);
    publish_images(
        &mut db,
        &mut registry,
        &[statement(
            r#"UPDATE "sales.customer" SET name='invalidate'"#,
            vec![],
        )],
        true,
        true,
        |_| {},
    );
    registry.commit(Changes::Reset);
    assert_eq!(registry.capture_projection(), Vec::new());
    check(&mut db, &mut registry, &mut client);
    registry.retire_peer(peer(1));
    assert_eq!(registry.capture_projection(), Vec::new());
    assert_eq!(registry.stats().retained_bytes, 0);
}

#[test]
fn shared_fallback_refresh_and_recovery() {
    let project = Project::new();
    let (mut db, service, _) = setup(&project);
    let mut registry = Registry::sqlite_only(db.id());
    let trace = sales::trace::small();
    batch(&mut db, &mut registry, &trace.seed.batch);
    let query = statement(sales::WORKLOADS.first().unwrap().select, vec![]);
    let mut a = Client::new(open_watch(
        &mut db,
        &mut registry,
        peer(1),
        &service,
        query.clone(),
    ));
    let mut b = Client::new(open_watch(
        &mut db,
        &mut registry,
        peer(2),
        &service,
        query.clone(),
    ));
    assert_eq!(registry.stats().seeds, 1);
    assert!(matches!(
        registry.needs_refresh(peer(2), a.watch, Some(a.version)),
        Err(WatchError::Unknown)
    ));
    assert!(matches!(
        registry.needs_refresh(
            peer(1),
            a.watch,
            Some(NonZeroU64::from(a.version).checked_add(1).unwrap().into())
        ),
        Err(WatchError::Future)
    ));
    batch(
        &mut db,
        &mut registry,
        &trace.changes.first().unwrap().batch,
    );
    assert!(
        registry
            .needs_refresh(peer(1), a.watch, Some(a.version))
            .unwrap()
    );
    let next = pull(&mut db, &mut registry, peer(1), a.watch, Some(a.version));
    a.apply(next);
    assert!(
        registry
            .needs_refresh(peer(2), b.watch, Some(b.version))
            .unwrap()
    );
    let next = pull(&mut db, &mut registry, peer(2), b.watch, Some(b.version));
    b.apply(next);
    assert_eq!(
        (registry.stats().refreshes, registry.stats().sqlite_queries),
        (1, 2)
    );
    assert_eq!((&a.items, a.version), (&b.items, b.version));
    db.store
        .transaction(WAIT, |tx| {
            let extra = br#"{"name":"extra","schema":{"type":"object","additionalProperties":false,
                "properties":{"id":{"type":"string","pattern":"^extra_[0-9a-hjkmnp-tv-z]{20}$"}},"required":["id"]}}"#;
            sql::define(tx, &service, &decode(extra).unwrap())
        })
        .unwrap();
    db.store
        .transaction(WAIT, |tx| {
            registry.sample(tx, &sql::compiled(tx))?;
            assert!(
                registry
                    .needs_refresh(peer(1), a.watch, Some(a.version))
                    .unwrap()
            );
            let next = registry
                .next(tx, &sql::compiled(tx), peer(1), a.watch, Some(a.version))
                .unwrap();
            assert!(matches!(next, Next::Ready(Outcome::Reset { .. })));
            a.apply(next);
            oracle(tx, &query, &a)
        })
        .unwrap();
    assert_eq!(registry.stats().reseeds, 1);
    assert!(registry.unwatch(peer(1), a.watch));
    registry.retire_peer(peer(2));
    assert_eq!(
        (registry.has_watches(), registry.stats().retained_bytes),
        (false, 0)
    );
    let fresh = Client::new(open_watch(&mut db, &mut registry, peer(3), &service, query));
    assert!(fresh.watch > b.watch);
}

#[test]
fn admission_limits_and_typed_shared_keys() {
    let project = Project::new();
    let (mut db, service, mut registry) = setup(&project);
    let another = owner(&mut db, "other");
    for (authority, value) in [
        (&service, Scalar::Boolean(true)),
        (&service, Scalar::Integer(1)),
        (&service, Scalar::Real(0.0)),
        (&service, Scalar::Real(-0.0)),
        (&another, Scalar::Boolean(true)),
    ] {
        open_watch(
            &mut db,
            &mut registry,
            peer(10),
            authority,
            statement("SELECT ? AS x", vec![value]),
        );
    }
    assert_eq!(registry.stats().seeds, 5);
    registry.retire_peer(peer(10));
    let query = statement("SELECT 1 AS x", vec![]);
    registry.watch_guard(2);
    db.store
        .transaction(WAIT, |tx| {
            for generation in 1..=2 {
                for _ in 0..2 {
                    registry
                        .watch(
                            tx,
                            &sql::compiled(tx),
                            peer(generation),
                            &service,
                            query.clone(),
                        )
                        .unwrap();
                }
                assert!(matches!(
                    registry.watch(
                        tx,
                        &sql::compiled(tx),
                        peer(generation),
                        &service,
                        query.clone()
                    ),
                    Err(WatchError::Full(2))
                ));
            }
            Ok(())
        })
        .unwrap();
    assert_eq!(registry.stats().seeds, 6);
}

#[test]
fn patch_gap_and_replacement() {
    let project = Project::new();
    let (mut db, service, mut registry) = setup(&project);
    let trace = sales::trace::small();
    batch(&mut db, &mut registry, &trace.seed.batch);
    let query = statement(sales::WORKLOADS.first().unwrap().select, vec![]);
    let mut a = Client::new(open_watch(
        &mut db,
        &mut registry,
        peer(1),
        &service,
        query.clone(),
    ));
    let mut b = Client::new(open_watch(
        &mut db,
        &mut registry,
        peer(2),
        &service,
        query.clone(),
    ));
    for (index, step) in trace.changes.iter().take(2).enumerate() {
        batch(&mut db, &mut registry, &step.batch);
        let next = pull(&mut db, &mut registry, peer(1), a.watch, Some(a.version));
        assert!(matches!(next, Next::Ready(Outcome::Patch { .. })));
        a.apply(next);
        if index == 0 {
            let repeat = pull(&mut db, &mut registry, peer(2), b.watch, Some(b.version));
            assert!(matches!(repeat, Next::Ready(Outcome::Patch { .. })));
        }
    }
    let lagged = pull(&mut db, &mut registry, peer(2), b.watch, Some(b.version));
    assert!(matches!(lagged, Next::Ready(Outcome::Reset { .. })));
    b.apply(lagged);
    let missing = pull(&mut db, &mut registry, peer(2), b.watch, None);
    assert!(matches!(missing, Next::Ready(Outcome::Reset { .. })));
    b.apply(missing);
    assert_eq!((&a.items, a.version), (&b.items, b.version));
    publish(
        &mut db,
        &mut registry,
        &[statement(
            r#"INSERT OR REPLACE INTO "sales.order" (id, customerId, amountCents, status) SELECT id,customerId,amountCents+1,status FROM "sales.order""#,
            vec![],
        )],
        true,
    );
    let next = pull(&mut db, &mut registry, peer(1), a.watch, Some(a.version));
    assert!(matches!(next, Next::Ready(Outcome::Patch { .. })));
    a.apply(next);
    db.store
        .transaction(WAIT, |tx| oracle(tx, &query, &a))
        .unwrap();
}

#[test]
fn failed_query_and_wrong_database_publish_nothing() {
    let project = Project::new();
    let (mut db, service, mut registry) = setup(&project);
    db.store
        .transaction(WAIT, |tx| {
            for query in ["SELECT * FROM koapp_database", "SELECT FROM"] {
                assert!(
                    matches!(
                        registry.watch(
                            tx,
                            &sql::compiled(tx),
                            peer(1),
                            &service,
                            statement(query, vec![])
                        ),
                        Err(WatchError::Rejected)
                    ),
                    "{query}"
                );
            }
            assert!(!registry.has_watches());
            Ok(())
        })
        .unwrap();
    let query = statement("SELECT 1 AS x", vec![]);
    let client = Client::new(open_watch(&mut db, &mut registry, peer(1), &service, query));
    assert_eq!(NonZeroU64::from(client.watch), NonZeroU64::MIN);
    let other_project = Project::new();
    let mut other = other_project.open();
    other
        .store
        .transaction(WAIT, |tx| {
            assert!(matches!(
                registry.next(
                    tx,
                    &sql::compiled(tx),
                    peer(1),
                    client.watch,
                    Some(client.version)
                ),
                Err(WatchError::Storage(_))
            ));
            Ok(())
        })
        .unwrap();
    let response = pull(
        &mut db,
        &mut registry,
        peer(1),
        client.watch,
        Some(client.version),
    );
    assert!(
        matches!(response, Next::Ready(Outcome::Reset { version, .. }) if version > client.version)
    );
}

#[test]
fn interrupted_projection_preserves_subscription() {
    let project = Project::new();
    let (mut db, service, mut registry) = setup(&project);
    batch(&mut db, &mut registry, &sales::trace::small().seed.batch);
    let query = statement(r#"SELECT id FROM "sales.customer" ORDER BY id"#, vec![]);
    let client = Client::new(open_watch(&mut db, &mut registry, peer(1), &service, query));
    db.store.connection.steps(1);
    db.store.transaction(WAIT, |tx| {
        let context = QueryContext::new(tx)?;
        let sources = sqlite::source_specs(context.definitions());
        let error = context.with_projections(sources.iter().map(Some), sql::Projection::Scan, |statements| {
            let stmt = statements.first_mut().unwrap().as_mut().unwrap();
            let stop = tx.hooks().stop_when(|| true);
            let result = stmt.raw_query().next().map(|_| ());
            drop(stop);
            result
        }).unwrap_err();
        assert!(matches!(WatchError::from(error), WatchError::Interrupted));
        registry.invalidate();
        let next = registry.next(tx, &sql::compiled(tx), peer(1), client.watch, Some(client.version)).unwrap();
        assert!(matches!(next, Next::Ready(Outcome::Reset { version, .. }) if version > client.version));
        Ok(())
    }).unwrap();
}

#[test]
fn self_join_updates_both_logical_slots() {
    for direct in [false, true] {
        check_self_join(direct);
    }
}

fn check_self_join(direct: bool) {
    let project = Project::new();
    let (mut db, service, mut registry) = setup(&project);
    batch(&mut db, &mut registry, &sales::trace::small().seed.batch);
    let query = statement(
        r#"SELECT a.id AS lhs, b.id AS rhs FROM "sales.customer" AS a JOIN "sales.customer" AS b ON a.region=b.region ORDER BY a.id,b.id"#,
        vec![],
    );
    let mut client = Client::new(open_watch(
        &mut db,
        &mut registry,
        peer(1),
        &service,
        query.clone(),
    ));
    assert_eq!(
        registry.plan(peer(1), client.watch).unwrap(),
        WatchPlan::Incremental
    );
    publish_images(
        &mut db,
        &mut registry,
        &[statement(
            r#"UPDATE "sales.customer" SET region='North' WHERE id=?"#,
            vec![scalar(&sales::trace::customer_id(1))],
        )],
        true,
        direct,
        |_| {},
    );
    let next = pull(
        &mut db,
        &mut registry,
        peer(1),
        client.watch,
        Some(client.version),
    );
    assert!(matches!(next, Next::Ready(Outcome::Patch { .. })));
    client.apply(next);
    assert_eq!(
        (registry.stats().direct_rows, registry.stats().key_probes),
        if direct { (2, 0) } else { (0, 2) }
    );
    db.store
        .transaction(WAIT, |tx| oracle(tx, &query, &client))
        .unwrap();
}

fn check_sql_extensions<const N: usize>(queries: [(Statement, WatchPlan); N], updates: &[&[&str]]) {
    let project = Project::new();
    let (mut db, service, mut registry) = setup(&project);
    batch(&mut db, &mut registry, &sales::trace::small().seed.batch);
    let mut clients = queries.each_ref().map(|(query, _)| {
        Client::new(open_watch(
            &mut db,
            &mut registry,
            peer(1),
            &service,
            query.clone(),
        ))
    });
    if queries
        .iter()
        .all(|(_, plan)| *plan == WatchPlan::Incremental)
    {
        assert_eq!(registry.stats().read_misses, 0);
    }
    for commands in std::iter::once(None).chain(updates.iter().copied().map(Some)) {
        if let Some(commands) = commands {
            let statements = commands
                .iter()
                .map(|sql| statement(sql, vec![]))
                .collect::<Vec<_>>();
            let (_, changes) = db
                .capture_write_projected(&service, &mut registry, &statements)
                .unwrap();
            registry.commit(changes);
        }
        db.store
            .transaction(WAIT, |tx| {
                for ((query, expected), client) in queries.iter().zip(&mut clients) {
                    client.apply(
                        registry
                            .next(
                                tx,
                                &sql::compiled(tx),
                                peer(1),
                                client.watch,
                                Some(client.version),
                            )
                            .unwrap(),
                    );
                    assert_eq!(
                        registry.plan(peer(1), client.watch).unwrap(),
                        *expected,
                        "{}",
                        query.sql
                    );
                    oracle(tx, query, client)?;
                }
                Ok(())
            })
            .unwrap();
    }
}

#[test]
fn names_of_scalar_spans_select_sqlite() {
    use WatchPlan::Sqlite;
    check_sql_extensions(
        [
            r#"SELECT name AS koapp_ivm FROM "sales.customer" ORDER BY id"#,
            r#"SELECT "KOAPP_IVM_x".name FROM "sales.customer" AS "KOAPP_IVM_x" ORDER BY "KOAPP_IVM_x".id"#,
        ]
        .map(|sql| (statement(sql, vec![]), Sqlite)),
        &[],
    );
}

#[test]
fn having_reentry_takes_a_fresh_key_and_survivors_keep_theirs() {
    let project = Project::new();
    let (mut db, service, mut registry) = setup(&project);
    let write = |db: &mut Database, registry: &mut Registry, sql: &str| {
        let (_, changes) = db
            .capture_write_projected(&service, registry, &[statement(sql, vec![])])
            .unwrap();
        registry.commit(changes);
    };
    write(
        &mut db,
        &mut registry,
        r#"INSERT INTO "sales.order" (id,customerId,amountCents,status) VALUES
      ('order_00000000000000000001','customer_00000000000000000009',100,'a'),
      ('order_00000000000000000002','customer_00000000000000000009',50,'b'),
      ('order_00000000000000000003','customer_00000000000000000009',40,'c'),
      ('order_00000000000000000004','customer_00000000000000000009',1,'h')"#,
    );
    // SUM takes the single-metric path, MAX takes the multi-metric one.
    let mut watches = ["sum", "max"].map(|metric| {
        let query = statement(
            &format!(
                r#"SELECT status, {metric}(amountCents) AS total FROM "sales.order" GROUP BY status HAVING {metric}(amountCents)>10 ORDER BY {metric}(amountCents) DESC, status LIMIT 2 OFFSET 1"#
            ),
            vec![],
        );
        let client = Client::new(open_watch(
            &mut db,
            &mut registry,
            peer(1),
            &service,
            query.clone(),
        ));
        (query, client)
    });
    let keys = |client: &Client| client.items.iter().map(|item| item.key).collect::<Vec<_>>();
    let first = watches.each_ref().map(|(_, client)| keys(client));
    let mut step = |sql: &str, watches: &mut [(Statement, Client); 2]| {
        write(&mut db, &mut registry, sql);
        db.store
            .transaction(WAIT, |tx| {
                for (query, client) in watches {
                    client.apply(
                        registry
                            .next(
                                tx,
                                &sql::compiled(tx),
                                peer(1),
                                client.watch,
                                Some(client.version),
                            )
                            .unwrap(),
                    );
                    assert_eq!(
                        registry.plan(peer(1), client.watch).unwrap(),
                        WatchPlan::Incremental
                    );
                    oracle(tx, query, client)?;
                }
                Ok(())
            })
            .unwrap();
    };

    step(
        r#"UPDATE "sales.order" SET amountCents=5 WHERE status='b'"#,
        &mut watches,
    );
    for ((_, client), first) in watches.iter().zip(&first) {
        assert_eq!(keys(client), first[1..]);
    }
    step(
        r#"UPDATE "sales.order" SET amountCents=50 WHERE status='b'"#,
        &mut watches,
    );
    for ((_, client), first) in watches.iter().zip(&first) {
        let now = keys(client);
        assert_eq!(now[1..], first[1..]);
        assert!(!first.contains(&now[0]), "{now:?} reuses {first:?}");
    }
    let settled = watches
        .each_ref()
        .map(|(_, client)| (client.version, keys(client)));
    step(
        r#"UPDATE "sales.order" SET amountCents=3 WHERE status='h'"#,
        &mut watches,
    );
    assert_eq!(
        watches
            .each_ref()
            .map(|(_, client)| (client.version, keys(client))),
        settled
    );
}

#[test]
fn extremes_retract_and_match_sqlite() {
    use WatchPlan::{Incremental, Sqlite};
    check_sql_extensions(
        [
            (
                statement(
                    r#"SELECT status, min(amountCents) AS low, max(amountCents) AS high, max(id) AS newest, count(*) AS n FROM "sales.order" GROUP BY status HAVING max(amountCents)>=? ORDER BY min(amountCents) DESC, status"#,
                    vec![Scalar::Integer(0)],
                ),
                Incremental,
            ),
            (
                statement(
                    r#"SELECT min(amountCents) AS low, max(status) AS high FROM "sales.order""#,
                    vec![],
                ),
                Incremental,
            ),
            (
                statement(
                    r#"SELECT c.region, min(o.status), max(o.amountCents) FROM "sales.customer" AS c LEFT JOIN "sales.order" AS o ON o.customerId=c.id GROUP BY c.region ORDER BY c.region"#,
                    vec![],
                ),
                Incremental,
            ),
            (
                statement(
                    r#"SELECT status, amountCents, max(amountCents) FROM "sales.order" GROUP BY status"#,
                    vec![],
                ),
                Sqlite,
            ),
            (
                statement(
                    r#"SELECT min(amountCents, 5) AS low FROM "sales.order" ORDER BY id"#,
                    vec![],
                ),
                Incremental,
            ),
            (
                statement(
                    r#"SELECT count(DISTINCT status), max(DISTINCT amountCents) FROM "sales.order""#,
                    vec![],
                ),
                Sqlite,
            ),
        ],
        &[
            &[r#"UPDATE "sales.order" SET amountCents=7 WHERE status='open'"#],
            &[r#"UPDATE "sales.order" SET amountCents=99,status='done' WHERE amountCents>=20"#],
            &[r#"DELETE FROM "sales.order" WHERE amountCents=99"#],
            &[r#"DELETE FROM "sales.order""#],
        ],
    );
}

#[test]
fn having_crossings_and_hidden_order_metrics_match_sqlite() {
    use WatchPlan::Incremental;
    check_sql_extensions(
        [
            (
                statement(
                    r#"SELECT status, count(*) AS n FROM "sales.order" WHERE amountCents>=? GROUP BY status HAVING (n>=? AND sum(amountCents)>?) OR status IN ('done',NULL) ORDER BY sum(amountCents) DESC,status LIMIT ? OFFSET ?"#,
                    vec![
                        Scalar::Integer(0),
                        Scalar::Integer(1),
                        Scalar::Integer(30),
                        Scalar::Integer(2),
                        Scalar::Integer(0),
                    ],
                ),
                Incremental,
            ),
            (
                statement(
                    r#"SELECT count(*) AS n FROM "sales.order" HAVING n>=? AND sum(amountCents) IS NOT NULL"#,
                    vec![Scalar::Integer(1)],
                ),
                Incremental,
            ),
            (
                statement(
                    r#"SELECT status, count(*) AS n FROM "sales.order" GROUP BY status HAVING n > '4' ORDER BY status"#,
                    vec![],
                ),
                Incremental,
            ),
            (
                statement(
                    r#"SELECT status AS label, count(*) AS status FROM "sales.order" GROUP BY "sales.order".status HAVING status = 'open' ORDER BY "sales.order".status"#,
                    vec![],
                ),
                Incremental,
            ),
        ],
        &[
            &[r#"UPDATE "sales.order" SET amountCents=7"#],
            &[r#"UPDATE "sales.order" SET amountCents=60,status='done' WHERE status='open'"#],
            &[r#"DELETE FROM "sales.order""#],
        ],
    );
}

#[test]
fn aggregate_ordering_and_windows_match_sqlite() {
    use WatchPlan::Incremental;
    check_sql_extensions(
        [
            (
                statement(
                    r#"SELECT c.region, count(*) AS n FROM "sales.customer" AS c LEFT JOIN "sales.order" AS o ON o.customerId=c.id GROUP BY c.region ORDER BY sum(o.amountCents) DESC NULLS FIRST,c.region LIMIT 1 OFFSET 1"#,
                    vec![],
                ),
                Incremental,
            ),
            (
                statement(
                    r#"SELECT status, sum(amountCents) AS total FROM "sales.order" GROUP BY status ORDER BY total DESC NULLS LAST,status LIMIT 2"#,
                    vec![],
                ),
                Incremental,
            ),
            (
                statement(
                    r#"SELECT status, count(*) AS n FROM "sales.order" GROUP BY status ORDER BY n LIMIT 1"#,
                    vec![],
                ),
                Incremental,
            ),
            (
                statement(
                    r#"SELECT status AS label, count(*) AS status FROM "sales.order" GROUP BY "sales.order".status ORDER BY status,label"#,
                    vec![],
                ),
                Incremental,
            ),
        ],
        &[
            &[r#"UPDATE "sales.order" SET amountCents=7 WHERE status='open'"#],
            &[
                r#"UPDATE "sales.order" SET status='done' WHERE amountCents>=20"#,
                r#"DELETE FROM "sales.customer" WHERE region='East'"#,
            ],
            &[r#"DELETE FROM "sales.order""#],
        ],
    );
}

#[test]
fn wildcard_windows_and_escaped_comments_match_sqlite() {
    use WatchPlan::{Incremental, Sqlite};
    check_sql_extensions(
        [
            (
                statement(
                    r#"SELECT * FROM "sales.customer" ORDER BY id LIMIT 2 OFFSET 0; -- end"#,
                    vec![],
                ),
                Incremental,
            ),
            (
                statement(
                    r#"SELECT o./*all*/*, c.region AS customer_region FROM "sales.order" AS o LEFT JOIN "sales.customer" AS c ON c.id=o.customerId WHERE o.status/*test*/='it''s--/*literal*/' ORDER BY o.id LIMIT ?,?;"#,
                    vec![Scalar::Integer(1), Scalar::Integer(2)],
                ),
                Incremental,
            ),
            (
                statement(
                    r#"SELECT * FROM "sales.order" WHERE amountCents>=? ORDER BY id LIMIT ? OFFSET ?"#,
                    vec![Scalar::Integer(10), Scalar::Integer(2), Scalar::Integer(1)],
                ),
                Incremental,
            ),
            (
                statement(
                    r#"SELECT * FROM "sales.customer" ORDER BY id LIMIT $1 OFFSET $2"#,
                    vec![Scalar::Text("2".into()), Scalar::Integer(1)],
                ),
                Sqlite,
            ),
            (
                statement(
                    r#"SELECT * FROM "sales.customer" ORDER BY id LIMIT $1 OFFSET $2"#,
                    vec![Scalar::Integer(1), Scalar::Integer(-1)],
                ),
                Sqlite,
            ),
        ],
        &[
            &[r#"UPDATE "sales.order" SET status='it''s--/*literal*/',amountCents=49"#],
            &[
                r#"DELETE FROM "sales.customer""#,
                r#"UPDATE "sales.order" SET amountCents=2 WHERE dueAt IS NULL"#,
            ],
        ],
    );
}

#[test]
fn offset_window_preserves_survivors_and_retires_skipped_keys() {
    let project = Project::new();
    let (mut db, service, mut registry) = setup(&project);
    let write = |db: &mut Database, registry: &mut Registry, sql| {
        let (_, changes) = db
            .capture_write_projected(&service, registry, &[statement(sql, vec![])])
            .unwrap();
        registry.commit(changes);
    };
    write(
        &mut db,
        &mut registry,
        r#"INSERT INTO "sales.customer" (id,name,region) VALUES
      ('customer_00000000000000000001','a','Same'),
      ('customer_00000000000000000002','b','Same'),
      ('customer_00000000000000000003','c','Same'),
      ('customer_00000000000000000004','d','Same')"#,
    );
    let query = statement(
        r#"SELECT name FROM "sales.customer" WHERE name != ? ORDER BY region,id LIMIT ? OFFSET ?"#,
        vec![
            Scalar::Text("never".into()),
            Scalar::Integer(2),
            Scalar::Integer(1),
        ],
    );
    let mut client = Client::new(open_watch(
        &mut db,
        &mut registry,
        peer(1),
        &service,
        query.clone(),
    ));
    let key = |client: &Client, name: &str| {
        client
            .items
            .iter()
            .find(|item| matches!(item.row.0.as_slice(), [Cell::Text {value}] if value == name))
            .unwrap()
            .key
    };
    let b = key(&client, "b");
    let c = key(&client, "c");
    let mut retired = BTreeSet::from([b, c]);
    for (sql, entered) in [
        (
            r#"UPDATE "sales.customer" SET region='Z' WHERE name='a'"#,
            "d",
        ),
        (
            r#"UPDATE "sales.customer" SET region='Same' WHERE name='a'"#,
            "b",
        ),
        (r#"DELETE FROM "sales.customer" WHERE name='a'"#, "d"),
    ] {
        write(&mut db, &mut registry, sql);
        db.store.transaction(WAIT, |tx| {
            let next = registry.next(tx, &sql::compiled(tx), peer(1), client.watch, Some(client.version)).unwrap();
            assert!(matches!(&next, Next::Ready(Outcome::Patch {remove, put, ..}) if remove.len() == 1 && put.len() == 1));
            client.apply(next);
            assert_eq!(registry.plan(peer(1), client.watch).unwrap(), WatchPlan::Incremental);
            oracle(tx, &query, &client)
        }).unwrap();
        assert_eq!(key(&client, "c"), c);
        assert!(retired.insert(key(&client, entered)));
    }
}

#[test]
fn typed_predicates_match_sqlite_including_left_padding() {
    use WatchPlan::Incremental;
    check_sql_extensions(
        [
            (
                statement(
                    r#"SELECT id FROM "sales.order" WHERE (status IN ('open','CLOSED',NULL) AND amountCents >= +1 AND amountCents <> 100) OR dueAt IS NOT NULL AND amountCents < 400 ORDER BY id"#,
                    vec![],
                ),
                Incremental,
            ),
            (
                statement(
                    r#"SELECT id FROM "sales.order" WHERE status != $2 OR status < $2 AND status <= $2 AND amountCents > $1 ORDER BY id"#,
                    vec![Scalar::Integer(-1), Scalar::Text("open".into())],
                ),
                Incremental,
            ),
            (
                statement(
                    r#"SELECT id FROM "sales.order" WHERE status >= $1 OR dueAt IS NULL ORDER BY id"#,
                    vec![Scalar::Null],
                ),
                Incremental,
            ),
            (
                statement(
                    r#"SELECT o.id FROM "sales.order" AS o LEFT JOIN "sales.customer" AS c ON o.customerId=c.id WHERE c.id IS NULL OR c.region = 'East' ORDER BY o.id"#,
                    vec![],
                ),
                Incremental,
            ),
            (
                statement(
                    r#"SELECT id FROM "sales.order" WHERE amountCents = '100' ORDER BY id"#,
                    vec![],
                ),
                Incremental,
            ),
        ],
        &[
            &[
                r#"UPDATE "sales.customer" SET region='Never'"#,
                r#"UPDATE "sales.order" SET amountCents=99,status='CLOSED',dueAt=NULL"#,
            ],
            &[
                r#"DELETE FROM "sales.customer""#,
                r#"UPDATE "sales.order" SET amountCents=100,status='closed'"#,
            ],
        ],
    );
}

#[test]
fn multi_aggregate_watches_match_sqlite_through_null_and_empty_groups() {
    use WatchPlan::Incremental;
    check_sql_extensions(
        [
            (
                statement(
                    r#"SELECT c.region, count(*) AS n, count(*) AS repeat, count(o.dueAt) AS planned, sum(o.amountCents) AS total, sum(o.amountCents) AS again FROM "sales.customer" AS c LEFT JOIN "sales.order" AS o ON o.customerId=c.id GROUP BY c.region ORDER BY c.region"#,
                    vec![],
                ),
                Incremental,
            ),
            (
                statement(
                    r#"SELECT count(o.id) AS orders, count(c.id) AS customers, sum(o.amountCents) AS total, sum(p.amountCents) AS other FROM "sales.order" AS o JOIN "sales.order" AS p ON p.customerId=o.customerId LEFT JOIN "sales.customer" AS c ON c.id=o.customerId"#,
                    vec![],
                ),
                Incremental,
            ),
            (
                statement(
                    r#"SELECT count(DISTINCT amountCents) AS sizes FROM "sales.order""#,
                    vec![],
                ),
                Incremental,
            ),
        ],
        &[
            &[r#"UPDATE "sales.order" SET amountCents=44,dueAt=NULL"#],
            &[r#"DELETE FROM "sales.order""#],
            &[r#"DELETE FROM "sales.customer""#],
        ],
    );
}

#[test]
fn ordered_limit_hides_tail_edits_and_assigns_new_keys_on_reentry() {
    let project = Project::new();
    let (mut db, service, mut registry) = setup(&project);
    let write = |db: &mut Database, registry: &mut Registry, sql| {
        let (_, changes) = db
            .capture_write_projected(&service, registry, &[statement(sql, vec![])])
            .unwrap();
        registry.commit(changes);
    };
    write(
        &mut db,
        &mut registry,
        r#"INSERT INTO "sales.customer" (id,name,region) VALUES
      ('customer_00000000000000000001','first','Same'),
      ('customer_00000000000000000002','second','Same'),
      ('customer_00000000000000000003','tail','Same')"#,
    );
    let query = statement(
        r#"SELECT name FROM "sales.customer" ORDER BY region,id LIMIT 1"#,
        vec![],
    );
    let zero = statement(
        r#"SELECT name FROM "sales.customer" ORDER BY id LIMIT 0"#,
        vec![],
    );
    let offset = statement(
        r#"SELECT name FROM "sales.customer" ORDER BY id LIMIT 1 OFFSET 1"#,
        vec![],
    );
    let mut client = Client::new(open_watch(
        &mut db,
        &mut registry,
        peer(1),
        &service,
        query.clone(),
    ));
    let mut empty = Client::new(open_watch(
        &mut db,
        &mut registry,
        peer(1),
        &service,
        zero.clone(),
    ));
    let mut shifted = Client::new(open_watch(
        &mut db,
        &mut registry,
        peer(1),
        &service,
        offset.clone(),
    ));
    let first = client.items.first().unwrap().key;
    let start = client.version;
    let empty_version = empty.version;
    let mut seen = BTreeSet::from([first]);
    for (sql, name) in [
        (
            r#"UPDATE "sales.customer" SET region='Z' WHERE name='tail'"#,
            "first",
        ),
        (
            r#"UPDATE "sales.customer" SET region='A' WHERE name='second'"#,
            "second",
        ),
        (
            r#"DELETE FROM "sales.customer" WHERE name='second'"#,
            "first",
        ),
        (r#"DELETE FROM "sales.customer" WHERE name='first'"#, "tail"),
    ] {
        write(&mut db, &mut registry, sql);
        db.store
            .transaction(WAIT, |tx| {
                for (query, client, plan) in [
                    (&query, &mut client, WatchPlan::Incremental),
                    (&zero, &mut empty, WatchPlan::Incremental),
                    (&offset, &mut shifted, WatchPlan::Incremental),
                ] {
                    client.apply(
                        registry
                            .next(
                                tx,
                                &sql::compiled(tx),
                                peer(1),
                                client.watch,
                                Some(client.version),
                            )
                            .unwrap(),
                    );
                    assert_eq!(registry.plan(peer(1), client.watch).unwrap(), plan);
                    oracle(tx, query, client)?;
                }
                Ok(())
            })
            .unwrap();
        let item = client.items.first().unwrap();
        assert_eq!(item.row.0, [Cell::Text { value: name.into() }]);
        if sql.contains("SET region='Z'") {
            assert_eq!((client.version, item.key), (start, first));
        } else {
            assert!(seen.insert(item.key), "the prefix reused a retired key");
        }
        assert_eq!(empty.version, empty_version);
    }
}

#[test]
fn chained_and_left_joins_match_sqlite_on_each_committed_snapshot() {
    let project = Project::new();
    let (mut db, service, mut registry) = setup(&project);
    let definition = decode(br#"{"name":"node","schema":{"type":"object","additionalProperties":false,"properties":{"id":{"type":"string","pattern":"^node_[0-9a-hjkmnp-tv-z]{20}$"},"parent":{"type":"string"}},"required":["id"]}}"#).unwrap();
    db.store
        .transaction(WAIT, |tx| sql::define(tx, &service, &definition))
        .unwrap();
    let id = |n: u32| format!("node_00000000{n:012}");
    let [a, b, c, d, n] = [1, 2, 3, 4, 5].map(id);
    let write = |db: &mut Database, registry: &mut Registry, commands: &[String]| {
        let statements = commands
            .iter()
            .map(|sql| statement(sql, vec![]))
            .collect::<Vec<_>>();
        let captured = db
            .capture_write_projected(&service, registry, &statements)
            .unwrap();
        registry.commit(captured.1);
    };
    write(
        &mut db,
        &mut registry,
        &[format!(
            r#"INSERT INTO "sales.node" (id,parent) VALUES ('{a}','{b}'),('{n}',NULL)"#
        )],
    );
    let queries = [
        r#"SELECT a.id AS lhs,b.id AS rhs FROM "sales.node" AS a LEFT OUTER JOIN "sales.node" AS b ON a.parent=b.id ORDER BY a.id"#,
        r#"SELECT a.id AS lhs,b.id AS rhs,c.id AS leaf FROM "sales.node" AS a JOIN "sales.node" AS b ON a.id=b.parent INNER JOIN "sales.node" AS c ON c.parent=b.id ORDER BY a.id,b.id,c.id"#,
        r#"SELECT a.id AS lhs,b.id AS rhs,c.id AS leaf FROM "sales.node" AS a JOIN "sales.node" AS b ON a.id=b.parent LEFT JOIN "sales.node" AS c ON c.parent=b.id ORDER BY a.id,b.id,c.id NULLS FIRST"#,
        r#"SELECT a.id, count(*) FROM "sales.node" AS a LEFT JOIN "sales.node" AS b ON a.id=b.parent GROUP BY a.id ORDER BY a.id"#,
    ].map(|query| statement(query, vec![]));
    let mut clients = queries.each_ref().map(|query| {
        Client::new(open_watch(
            &mut db,
            &mut registry,
            peer(1),
            &service,
            query.clone(),
        ))
    });
    let updates = [
        vec![format!(
            r#"INSERT INTO "sales.node" (id,parent) VALUES ('{b}','{a}'),('{c}','{b}'),('{d}','{b}')"#
        )],
        vec![format!(
            r#"UPDATE "sales.node" SET parent=CASE id WHEN '{a}' THEN '{c}' WHEN '{c}' THEN '{a}' ELSE '{c}' END WHERE id IN ('{a}','{c}','{d}')"#
        )],
        vec![
            format!(r#"DELETE FROM "sales.node" WHERE id='{c}'"#),
            format!(r#"UPDATE "sales.node" SET parent='{b}' WHERE id IN ('{a}','{d}')"#),
        ],
        vec![format!(
            r#"DELETE FROM "sales.node" WHERE id NOT IN ('{a}','{n}')"#
        )],
    ];
    for commands in std::iter::once(None).chain(updates.iter().map(Some)) {
        if let Some(commands) = commands {
            write(&mut db, &mut registry, commands);
        }
        db.store
            .transaction(WAIT, |tx| {
                for (query, client) in queries.iter().zip(&mut clients) {
                    client.apply(
                        registry
                            .next(
                                tx,
                                &sql::compiled(tx),
                                peer(1),
                                client.watch,
                                Some(client.version),
                            )
                            .unwrap(),
                    );
                    assert_eq!(
                        registry.plan(peer(1), client.watch).unwrap(),
                        WatchPlan::Incremental,
                        "{}",
                        query.sql
                    );
                    oracle(tx, query, client)?;
                }
                Ok(())
            })
            .unwrap();
    }
    assert!(registry.stats().direct_rows > 0);
    assert_eq!(registry.stats().key_probes, 0);
}

#[test]
fn chained_join_fanout_falls_back_to_sqlite_on_the_same_snapshot() {
    let project = Project::new();
    let (mut db, service, mut registry) = setup(&project);
    let insert = |table, fields| {
        statement(
            &format!(
                r#"WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<64)
        INSERT INTO "sales.{table}" SELECT {fields} FROM n"#
            ),
            vec![],
        )
    };
    let customers = insert(
        "customer",
        "'customer_00000000' || substr('000000000000' || i,-12), 'A', 'East'",
    );
    publish(&mut db, &mut registry, &[customers], true);
    let query = statement(
        r#"SELECT count(*) FROM "sales.customer" AS a JOIN "sales.customer" AS b ON b.region=a.region JOIN "sales.order" AS c ON b.region=c.status"#,
        vec![],
    );
    let mut client = Client::new(open_watch(
        &mut db,
        &mut registry,
        peer(1),
        &service,
        query.clone(),
    ));
    assert_eq!(
        registry.plan(peer(1), client.watch).unwrap(),
        WatchPlan::Incremental
    );
    let orders = insert(
        "order",
        "1, 'customer_00000000000000000001', NULL, 'order_00000000' || substr('000000000000' || i,-12), 'East'",
    );
    let (_, changes) = db
        .capture_write_projected(&service, &mut registry, &[orders])
        .unwrap();
    registry.commit(changes);
    db.store
        .transaction(WAIT, |tx| {
            let next = registry
                .next(
                    tx,
                    &sql::compiled(tx),
                    peer(1),
                    client.watch,
                    Some(client.version),
                )
                .unwrap();
            assert!(matches!(next, Next::Ready(Outcome::Reset { .. })));
            client.apply(next);
            assert_eq!(
                registry.plan(peer(1), client.watch).unwrap(),
                WatchPlan::Sqlite
            );
            oracle(tx, &query, &client)
        })
        .unwrap();
}

#[test]
fn unsupported_query_preserves_fallback_wire_types_on_refresh() {
    let project = Project::new();
    let (mut db, service, mut registry) = setup(&project);
    let definition = decode(br#"{"name":"flag","schema":{"type":"object","additionalProperties":false,"properties":{"id":{"type":"string","pattern":"^flag_[0-9a-hjkmnp-tv-z]{20}$"},"done":{"type":"boolean"}},"required":["id","done"]}}"#).unwrap();
    db.store
        .transaction(WAIT, |tx| sql::define(tx, &service, &definition))
        .unwrap();
    publish(
        &mut db,
        &mut registry,
        &[statement(
            r#"INSERT INTO "sales.flag" VALUES (1, 'flag_00000000000000000001')"#,
            vec![],
        )],
        true,
    );
    let query = statement(
        r#"SELECT done, 9223372036854775807 AS wide, -1.5 AS real, NULL AS absent FROM "sales.flag" WHERE EXISTS (SELECT 1) ORDER BY id"#,
        vec![],
    );
    let mut client = Client::new(open_watch(&mut db, &mut registry, peer(1), &service, query));
    assert_eq!(
        registry.plan(peer(1), client.watch).unwrap(),
        WatchPlan::Sqlite
    );
    let expected = |done| {
        decode::<ko_wire::protocol::tools::data::Row>(
            format!(
                r#"[
            {{"type":"bool", "value":{done}}},
            {{"type":"integer", "value":"9223372036854775807"}},
            {{"type":"real", "value":"bff8000000000000"}},
            {{"type":"null"}}
        ]"#
            )
            .as_bytes(),
        )
        .unwrap()
    };
    assert_eq!(
        js::row(&client.items.first().unwrap().row.0),
        js::row(&expected(true).0)
    );
    publish(
        &mut db,
        &mut registry,
        &[statement(r#"UPDATE "sales.flag" SET done=0"#, vec![])],
        true,
    );
    let next = pull(
        &mut db,
        &mut registry,
        peer(1),
        client.watch,
        Some(client.version),
    );
    assert!(matches!(next, Next::Ready(Outcome::Reset { .. })));
    client.apply(next);
    assert_eq!(
        js::row(&client.items.first().unwrap().row.0),
        js::row(&expected(false).0)
    );
    assert_eq!(registry.stats().sqlite_queries, 2);
}

#[test]
fn expanded_primary_keys_force_a_bounded_reset() {
    let project = Project::new();
    let (mut db, service, mut registry) = setup(&project);
    let insert = statement(
        r#"WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 10001)
        INSERT INTO "sales.customer" SELECT 'customer_00000000' || substr('000000000000' || i,-12), 'A', 'East' FROM n"#,
        vec![],
    );
    publish(&mut db, &mut registry, &[insert], true);
    let query = statement(r#"SELECT COUNT(*) AS n FROM "sales.customer""#, vec![]);
    let mut client = Client::new(open_watch(
        &mut db,
        &mut registry,
        peer(1),
        &service,
        query.clone(),
    ));
    assert_eq!(
        registry.plan(peer(1), client.watch).unwrap(),
        WatchPlan::Incremental
    );
    let move_keys = statement(
        r#"UPDATE "sales.customer" SET id='customer_00000001' || substr(id,-12) WHERE id <= 'customer_00000000000000005001'"#,
        vec![],
    );
    publish(&mut db, &mut registry, &[move_keys], true);
    let next = pull(
        &mut db,
        &mut registry,
        peer(1),
        client.watch,
        Some(client.version),
    );
    assert!(matches!(next, Next::Ready(Outcome::Reset { .. })));
    client.apply(next);
    assert_eq!(registry.stats().key_probes, 0);
    assert_eq!(registry.stats().changed_reseeds, 1);
    let prefix = statement(
        r#"SELECT id FROM "sales.customer" ORDER BY id LIMIT 1 OFFSET 2"#,
        vec![],
    );
    let bounded = Client::new(open_watch(
        &mut db,
        &mut registry,
        peer(1),
        &service,
        prefix.clone(),
    ));
    assert_eq!(
        registry.plan(peer(1), bounded.watch).unwrap(),
        WatchPlan::Incremental
    );
    db.store
        .transaction(WAIT, |tx| {
            oracle(tx, &query, &client)?;
            oracle(tx, &prefix, &bounded)
        })
        .unwrap();
}

#[test]
fn a_plan_that_misses_a_reported_column_is_not_accepted() {
    use crate::ivm_plan::{ColumnSpec, Kind, SourceSpec};
    use std::collections::{BTreeMap, BTreeSet};

    let source = |columns: &[&str]| SourceSpec {
        name: "sales.item".into(),
        columns: columns
            .iter()
            .map(|&name| ColumnSpec {
                name: name.into(),
                kind: Kind::Text,
                nullable: false,
            })
            .collect(),
        primary_key: 0,
    };
    let reported = |table: &str, columns: &[&str]| {
        let columns = columns
            .iter()
            .map(|&c| c.to_owned())
            .collect::<BTreeSet<_>>();
        BTreeMap::from([(table.into(), columns)])
    };
    let slots = [source(&["id", "Amount"]), source(&["id", "done"])];
    let covers = super::incremental::covers;
    assert!(covers(&slots, &reported("sales.item", &["amount", "done"])));
    assert!(covers(&slots, &reported("sales.item", &[])));
    assert!(!covers(&slots[..1], &reported("sales.item", &["done"])));
    assert!(!covers(&slots, &reported("sales.item", &["ROWID"])));
    assert!(!covers(&slots, &reported("sales.order", &[])));
    assert!(!covers(&[], &reported("sales.item", &[])));

    let accepts = super::incremental::accepts;
    let mut stats = super::WatchStats::default();
    assert!(accepts(
        &slots,
        Some(&reported("sales.item", &["done"])),
        &mut stats
    ));
    assert_eq!(stats.read_misses, 0);
    let missing = reported("sales.item", &["done"]);
    assert!(!accepts(&slots[..1], Some(&missing), &mut stats));
    assert_eq!(stats.read_misses, 1);
    assert!(!accepts(&slots, None, &mut stats));
    assert_eq!(stats.read_misses, 2);
}

#[test]
fn table_and_new_functions_use_the_sqlite_plan() {
    let project = Project::new();
    let (mut db, service, mut registry) = setup(&project);
    batch(&mut db, &mut registry, &sales::trace::small().seed.batch);
    for sql in [
        "SELECT value FROM json_each('[2,1]') ORDER BY value",
        r#"SELECT c.id, j.key FROM "sales.customer" c, jsonb_each(json_array(c.region)) j ORDER BY c.id"#,
        r#"SELECT id FROM "sales.customer" WHERE (SELECT count(*) FROM jsonb_each('["North"]') WHERE value = region) > 0 ORDER BY id"#,
        r#"SELECT id, ntile(2) OVER (ORDER BY id) AS r FROM "sales.customer" ORDER BY id"#,
        r#"SELECT id, random() AS r FROM "sales.customer" ORDER BY id"#,
        r#"SELECT id, datetime('now') AS r FROM "sales.customer" ORDER BY id"#,
        r#"SELECT median(length(id)) AS r FROM "sales.customer""#,
    ] {
        let query = statement(sql, vec![]);
        let client = Client::new(open_watch(&mut db, &mut registry, peer(1), &service, query));
        assert_eq!(
            registry.plan(peer(1), client.watch).unwrap(),
            WatchPlan::Sqlite,
            "{sql}"
        );
    }
}

const READING: &[u8] =
    br#"{"name":"reading","schema":{"type":"object","additionalProperties":false,
    "properties":{"id":{"type":"string","pattern":"^reading_[0-9a-hjkmnp-tv-z]{20}$"},"tag":{"type":"string"},
    "n":{"type":"integer"},"x":{"type":"number"}},"required":["id","tag"]}}"#;
const MAX: i64 = 9_007_199_254_740_991;

fn readings() -> (Project, Database, Service, Registry) {
    let project = Project::new();
    let (mut db, service, registry) = setup(&project);
    db.store
        .transaction(WAIT, |tx| {
            sql::define(tx, &service, &decode(READING).unwrap())
        })
        .unwrap();
    (project, db, service, registry)
}

fn reading(n: u32, tag: &str, value: &str, x: &str) -> String {
    format!(
        r#"INSERT INTO "sales.reading" (id,tag,n,x) VALUES ('reading_00000000{n:012}','{tag}',{value},{x})"#
    )
}

// Runs with the trigger's direct capture and with key probes.
fn check_readings(queries: &[(Statement, WatchPlan)], updates: &[Vec<String>]) {
    for direct in [true, false] {
        let (_project, mut db, service, mut registry) = readings();
        // One peer can hold 16 watches.
        let mut clients = queries
            .iter()
            .zip(0u64..)
            .map(|((query, _), index)| {
                let owner = peer(index.checked_div(16).unwrap().checked_add(1).unwrap());
                let outcome = open_watch(&mut db, &mut registry, owner, &service, query.clone());
                (owner, Client::new(outcome))
            })
            .collect::<Vec<_>>();
        for commands in std::iter::once(None).chain(updates.iter().map(Some)) {
            if let Some(commands) = commands {
                let statements = commands
                    .iter()
                    .map(|sql| statement(sql, vec![]))
                    .collect::<Vec<_>>();
                if direct {
                    let (_, changes) = db
                        .capture_write_projected(&service, &mut registry, &statements)
                        .unwrap();
                    registry.commit(changes);
                } else {
                    publish(&mut db, &mut registry, &statements, true);
                }
            }
            db.store
                .transaction(WAIT, |tx| {
                    for ((query, expected), (owner, client)) in queries.iter().zip(&mut clients) {
                        let owner = *owner;
                        client.apply(
                            registry
                                .next(
                                    tx,
                                    &sql::compiled(tx),
                                    owner,
                                    client.watch,
                                    Some(client.version),
                                )
                                .unwrap(),
                        );
                        assert_eq!(
                            registry.plan(owner, client.watch).unwrap(),
                            *expected,
                            "direct={direct} {} after {commands:?}",
                            query.sql
                        );
                        oracle(tx, query, client)?;
                    }
                    Ok(())
                })
                .unwrap();
        }
        assert_eq!(registry.stats().reseeds, 0);
    }
}

fn incremental<const N: usize>(queries: [&str; N]) -> Vec<(Statement, WatchPlan)> {
    queries
        .map(|sql| (statement(sql, vec![]), WatchPlan::Incremental))
        .into()
}

fn signed_sum_updates() -> [Vec<String>; 5] {
    [
        vec![
            reading(1, "a", "5", "NULL"),
            reading(2, "a", "-5", "NULL"),
            reading(3, "b", "-7", "NULL"),
            reading(4, "b", "-8", "NULL"),
            reading(5, "c", "NULL", "NULL"),
        ],
        vec![
            reading(6, "c", "-1", "NULL"),
            reading(7, "a", "NULL", "NULL"),
        ],
        vec![r#"UPDATE "sales.reading" SET n=-n WHERE tag='b'"#.into()],
        vec![r#"UPDATE "sales.reading" SET n=NULL WHERE tag='c'"#.into()],
        vec![r#"DELETE FROM "sales.reading" WHERE n IS NOT NULL"#.into()],
    ]
}

#[test]
fn single_sum_of_signed_integers_matches_sqlite() {
    check_readings(
        &incremental([
            r#"SELECT tag, sum(n) AS s FROM "sales.reading" GROUP BY tag ORDER BY tag"#,
            r#"SELECT sum(n) AS s FROM "sales.reading""#,
        ]),
        &signed_sum_updates(),
    );
}

#[test]
fn signed_sums_with_other_aggregates_match_sqlite() {
    check_readings(
        &incremental([
            r#"SELECT tag, sum(n) AS s, count(n) AS c FROM "sales.reading" GROUP BY tag ORDER BY tag"#,
            r#"SELECT sum(n) AS s, count(*) AS c, min(n) AS low FROM "sales.reading""#,
        ]),
        &signed_sum_updates(),
    );
}

#[test]
fn sums_above_the_safe_range_keep_their_sign() {
    check_readings(
        &incremental([
            r#"SELECT tag, sum(n) AS s, count(*) AS c FROM "sales.reading" GROUP BY tag ORDER BY tag"#,
        ]),
        &[vec![
            reading(1, "up", &MAX.to_string(), "NULL"),
            reading(2, "up", &MAX.to_string(), "NULL"),
            reading(3, "down", &(-MAX).to_string(), "NULL"),
            reading(4, "down", &(-MAX).to_string(), "NULL"),
        ]],
    );
}

#[test]
fn signed_extremes_order_having_and_filters_match_sqlite() {
    let mut queries = vec![
        (
            statement(
                r#"SELECT tag, min(n) AS low, max(n) AS high FROM "sales.reading" GROUP BY tag HAVING min(n) < ? ORDER BY max(n) DESC, tag"#,
                vec![Scalar::Integer(-1)],
            ),
            WatchPlan::Incremental,
        ),
        (
            statement(
                r#"SELECT id, n FROM "sales.reading" WHERE n >= ? AND n <= ? ORDER BY n, id"#,
                vec![Scalar::Integer(-MAX), Scalar::Integer(MAX)],
            ),
            WatchPlan::Incremental,
        ),
        (
            statement(
                r#"SELECT id FROM "sales.reading" WHERE n < ? ORDER BY n DESC, id"#,
                vec![Scalar::Integer(-1)],
            ),
            WatchPlan::Incremental,
        ),
    ];
    queries.extend(incremental([
        r#"SELECT min(n) AS low, max(n) AS high FROM "sales.reading""#,
    ]));
    check_readings(
        &queries,
        &[
            vec![
                reading(1, "a", &(-MAX).to_string(), "NULL"),
                reading(2, "a", &MAX.to_string(), "NULL"),
                reading(3, "b", "-3", "NULL"),
                reading(4, "b", "0", "NULL"),
                reading(5, "c", "4", "NULL"),
            ],
            vec![r#"UPDATE "sales.reading" SET n=-n"#.into()],
            vec![r#"DELETE FROM "sales.reading" WHERE n IN (9007199254740991, 3)"#.into()],
        ],
    );
}

#[test]
fn number_columns_stay_incremental_and_compare_by_value() {
    let mut queries = incremental([
        r#"SELECT id, x FROM "sales.reading" ORDER BY id"#,
        r#"SELECT * FROM "sales.reading" ORDER BY id"#,
        r#"SELECT tag, count(x) AS c FROM "sales.reading" GROUP BY tag ORDER BY tag"#,
        r#"SELECT count(x) AS c FROM "sales.reading""#,
        r#"SELECT a.id, b.x FROM "sales.reading" AS a LEFT JOIN "sales.reading" AS b ON a.tag=b.id ORDER BY a.id, b.id"#,
    ]);
    queries.extend(incremental([
        r#"SELECT id FROM "sales.reading" WHERE x > 1.5 ORDER BY id"#,
        r#"SELECT id FROM "sales.reading" WHERE x <= -3.25 OR x IN (1.0, 2e0) ORDER BY id"#,
        r#"SELECT id FROM "sales.reading" WHERE x = 0.0 ORDER BY id"#,
        r#"SELECT id FROM "sales.reading" WHERE x IS NULL ORDER BY id"#,
        r#"SELECT id FROM "sales.reading" WHERE x = NULL ORDER BY id"#,
        r#"SELECT x, count(*) AS c FROM "sales.reading" GROUP BY x ORDER BY x"#,
        r#"SELECT id FROM "sales.reading" ORDER BY x, id"#,
        r#"SELECT x AS v, id FROM "sales.reading" ORDER BY v DESC, id"#,
        r#"SELECT DISTINCT x FROM "sales.reading" ORDER BY x"#,
        r#"SELECT DISTINCT * FROM "sales.reading" ORDER BY id, tag, n, x"#,
        r#"SELECT min(x) AS low, max(x) AS high FROM "sales.reading""#,
        r#"SELECT tag, max(x) AS high FROM "sales.reading" GROUP BY tag HAVING max(x) > 1.0 ORDER BY tag"#,
        r#"SELECT a.id AS l, b.id AS r FROM "sales.reading" AS a JOIN "sales.reading" AS b ON a.x=b.x ORDER BY a.id, b.id"#,
    ]));
    let parameter = statement(
        r#"SELECT id FROM "sales.reading" WHERE x >= ? ORDER BY id"#,
        vec![Scalar::Real(1.5)],
    );
    queries.push((parameter, WatchPlan::Incremental));
    queries.extend(incremental([
        r#"SELECT id FROM "sales.reading" WHERE x > 0 ORDER BY id"#,
        r#"SELECT id FROM "sales.reading" WHERE x IN (1, 2) ORDER BY id"#,
        r#"SELECT id FROM "sales.reading" WHERE n > 0.5 ORDER BY id"#,
        r#"SELECT id FROM "sales.reading" WHERE x = -0.0 ORDER BY id"#,
        r#"SELECT sum(x) AS v FROM "sales.reading""#,
    ]));
    let unordered = r#"SELECT count(*) AS c FROM "sales.reading" GROUP BY x ORDER BY c"#;
    queries.push((statement(unordered, vec![]), WatchPlan::Incremental));
    for (sql, params) in [
        (
            r#"SELECT id FROM "sales.reading" WHERE tag = ? OR x = ? ORDER BY id"#,
            vec![Scalar::Text("a".into()), Scalar::Integer(1)],
        ),
        (
            r#"SELECT id FROM "sales.reading" WHERE n = ? ORDER BY id"#,
            vec![Scalar::Real(1.0)],
        ),
        (
            r#"SELECT id FROM "sales.reading" WHERE x = ? ORDER BY id"#,
            vec![Scalar::Real(-0.0)],
        ),
    ] {
        queries.push((statement(sql, params), WatchPlan::Incremental));
    }
    check_readings(
        &queries,
        &[
            vec![
                reading(1, "a", "1", "1"),
                reading(2, "a", "2", "2.0"),
                reading(3, "b", "NULL", "1.5"),
                reading(4, "b", "-1", "0.0"),
                reading(5, "c", "0", "NULL"),
            ],
            vec![r#"UPDATE "sales.reading" SET x=-3.25 WHERE tag='a'"#.into()],
            // Row 5 finds row 3, then loses it.
            vec![
                r#"UPDATE "sales.reading" SET tag='reading_00000000000000000003' WHERE tag='c'"#
                    .into(),
            ],
            vec![r#"DELETE FROM "sales.reading" WHERE id='reading_00000000000000000003'"#.into()],
            vec![
                r#"UPDATE "sales.reading" SET tag='c' WHERE id='reading_00000000000000000005'"#
                    .into(),
            ],
            vec![r#"UPDATE "sales.reading" SET x=0.0, n=NULL WHERE tag='b'"#.into()],
            vec![r#"DELETE FROM "sales.reading" WHERE tag!='c'"#.into()],
        ],
    );
}

#[test]
fn a_stored_negative_zero_ends_the_plan() {
    let (_project, mut db, service, mut registry) = readings();
    let queries = [
        r#"SELECT id, x FROM "sales.reading" ORDER BY id"#,
        r#"SELECT id FROM "sales.reading" WHERE x = 0 ORDER BY id"#,
        r#"SELECT count(*) AS c FROM "sales.reading" GROUP BY x ORDER BY c"#,
    ]
    .map(|sql| statement(sql, vec![]));
    let mut clients = queries
        .clone()
        .map(|query| Client::new(open_watch(&mut db, &mut registry, peer(1), &service, query)));
    for (commit, plan) in [
        (reading(1, "a", "1", "0.0"), WatchPlan::Incremental),
        (reading(2, "a", "2", "-0.0"), WatchPlan::Sqlite),
        (
            r#"UPDATE "sales.reading" SET x=1 WHERE n=2"#.into(),
            WatchPlan::Sqlite,
        ),
    ] {
        publish(&mut db, &mut registry, &[statement(&commit, vec![])], true);
        db.store
            .transaction(WAIT, |tx| {
                for (query, client) in queries.iter().zip(&mut clients) {
                    client.apply(
                        registry
                            .next(
                                tx,
                                &sql::compiled(tx),
                                peer(1),
                                client.watch,
                                Some(client.version),
                            )
                            .unwrap(),
                    );
                    let now = registry.plan(peer(1), client.watch).unwrap();
                    assert_eq!(now, plan, "{} after {commit}", query.sql);
                    oracle(tx, query, client)?;
                }
                Ok(())
            })
            .unwrap();
    }
}

#[test]
fn real_sums_match_sqlite_through_null_empty_and_returning_groups() {
    // Every value is a multiple of 1/8, so SQLite's sum is exact too.
    let queries = incremental([
        r#"SELECT sum(x) AS s FROM "sales.reading""#,
        r#"SELECT tag, sum(x) AS s FROM "sales.reading" GROUP BY tag ORDER BY tag"#,
        r#"SELECT sum(x) AS s, count(x) AS c, sum(n) AS i, max(x) AS high FROM "sales.reading""#,
        r#"SELECT tag, sum(x) AS s, count(*) AS c FROM "sales.reading" GROUP BY tag HAVING sum(x) > 0 ORDER BY s, tag"#,
        r#"SELECT tag, sum(x) AS s FROM "sales.reading" GROUP BY tag ORDER BY s DESC, tag"#,
    ]);
    check_readings(
        &queries,
        &[
            vec![
                reading(1, "a", "1", "2"),
                reading(2, "a", "2", "3.0"),
                reading(3, "b", "3", "5"),
                reading(4, "c", "4", "NULL"),
            ],
            vec![r#"UPDATE "sales.reading" SET x=0.125 WHERE n=1"#.into()],
            vec![r#"DELETE FROM "sales.reading" WHERE tag='b'"#.into()],
            vec![reading(5, "b", "5", "-7.5")],
            vec![r#"UPDATE "sales.reading" SET x=NULL WHERE tag='a'"#.into()],
            vec![reading(6, "a", "6", "0.25")],
            vec![r#"UPDATE "sales.reading" SET x=-x"#.into()],
            vec![r#"DELETE FROM "sales.reading""#.into()],
        ],
    );
}

#[test]
fn a_real_sum_starts_again_after_its_last_value_leaves() {
    let queries = incremental([
        r#"SELECT tag, sum(x) AS s, count(*) AS c FROM "sales.reading" GROUP BY tag ORDER BY tag"#,
    ]);
    check_readings(
        &queries,
        &[
            vec![
                reading(1, "g", "NULL", "NULL"),
                reading(2, "g", "1", "1e16"),
                reading(3, "g", "1", "0.1"),
            ],
            vec![r#"DELETE FROM "sales.reading" WHERE x IS NOT NULL"#.into()],
            vec![reading(4, "g", "1", "0.3")],
        ],
    );
}

#[test]
fn integers_and_reals_compare_exactly_near_the_safe_limit() {
    const ABOVE: i64 = 9_007_199_254_740_993;
    let mut queries = Vec::new();
    let mut ask = |filter: &str, params: Vec<Scalar>| {
        let sql = format!(r#"SELECT id FROM "sales.reading" WHERE {filter} ORDER BY id"#);
        queries.push((statement(&sql, params), WatchPlan::Incremental));
    };
    let real = |n: i64| Scalar::Real(n as f64);
    for op in ["=", "<", ">"] {
        ask(&format!("x {op} {ABOVE}"), vec![]);
        ask(&format!("x {op} ?"), vec![Scalar::Integer(ABOVE)]);
        for value in [
            real(5),
            Scalar::Real(5.5),
            real(MAX),
            real(ABOVE),
            Scalar::Integer(MAX),
        ] {
            ask(&format!("n {op} ?"), vec![value]);
        }
    }
    ask(&format!("x IN ({ABOVE})"), vec![]);
    ask(&format!("x IN ({ABOVE},1,2,3)"), vec![]);
    ask("x IN (?)", vec![Scalar::Integer(ABOVE)]);
    ask(
        "x IN (?,?,?,?)",
        [ABOVE, 1, 2, 3].map(Scalar::Integer).into(),
    );
    ask("n IN (5.0)", vec![]);
    ask("n IN (5.5)", vec![]);
    ask("n IN (?)", vec![real(ABOVE)]);
    ask(
        "n IN (?,?,?,?)",
        vec![real(5), Scalar::Real(5.5), real(ABOVE), real(1)],
    );
    check_readings(
        &queries,
        &[vec![
            reading(1, "a", "5", "9007199254740992.0"),
            reading(2, "a", &MAX.to_string(), "5"),
        ]],
    );
}

// Values this large leave a sum to SQLite, which may or may not reach infinity.
#[test]
fn a_real_sum_that_overflows_goes_to_sqlite() {
    let query = statement(r#"SELECT sum(x) AS s FROM "sales.reading""#, vec![]);
    let big = |n, x| statement(&reading(n, "a", "1", x), vec![]);
    for rows in [
        vec![big(1, "1e308"), big(2, "1e308")],
        vec![big(1, "1e308"), big(2, "1e308"), big(3, "-1e308")],
    ] {
        let (_project, mut db, service, mut registry) = readings();
        let mut client = Client::new(open_watch(
            &mut db,
            &mut registry,
            peer(1),
            &service,
            query.clone(),
        ));
        publish(&mut db, &mut registry, &rows, true);
        db.store
            .transaction(WAIT, |tx| {
                let theirs = sql::execute(tx, &query, sql::Mode::Watch);
                let ours = registry.next(
                    tx,
                    &sql::compiled(tx),
                    peer(1),
                    client.watch,
                    Some(client.version),
                );
                match theirs.map(|result| Cell::try_from(&result.rows[0][0])) {
                    Ok(Ok(_)) => {
                        client.apply(ours.unwrap());
                        oracle(tx, &query, &client)
                    }
                    _ => {
                        assert!(matches!(ours, Err(WatchError::Rejected)), "{ours:?}");
                        Ok(())
                    }
                }
            })
            .unwrap();
        let delete = r#"DELETE FROM "sales.reading" WHERE NOT id LIKE '%1'"#;
        publish(&mut db, &mut registry, &[statement(delete, vec![])], true);
        let client = Client::new(open_watch(
            &mut db,
            &mut registry,
            peer(1),
            &service,
            query.clone(),
        ));
        assert_eq!(
            registry.plan(peer(1), client.watch).unwrap(),
            WatchPlan::Sqlite
        );
        db.store
            .transaction(WAIT, |tx| oracle(tx, &query, &client))
            .unwrap();
    }
}

#[test]
fn large_values_stay_incremental_where_nothing_sums_them() {
    let queries = incremental([
        r#"SELECT x FROM "sales.reading" WHERE x > 1e0 ORDER BY id"#,
        r#"SELECT min(x) AS low, max(x) AS high FROM "sales.reading""#,
    ]);
    check_readings(
        &queries,
        &[vec![
            reading(1, "a", "1", "1e308"),
            reading(2, "a", "1", "1e308"),
            reading(3, "a", "1", "-1e308"),
        ]],
    );
}

#[test]
fn a_balanced_ledger_stays_incremental_at_its_seed() {
    let query = statement(r#"SELECT sum(x) AS s FROM "sales.reading""#, vec![]);
    let (_project, mut db, service, mut registry) = readings();
    let rows = [(1, "0.1"), (2, "0.2"), (3, "-0.3")]
        .map(|(n, x)| statement(&reading(n, "a", "1", x), vec![]));
    publish(&mut db, &mut registry, &rows, true);
    let client = Client::new(open_watch(&mut db, &mut registry, peer(1), &service, query));
    assert_eq!(
        registry.plan(peer(1), client.watch).unwrap(),
        WatchPlan::Incremental
    );
}

#[test]
fn a_real_sum_one_ulp_from_sqlite_stays_incremental() {
    let query = statement(r#"SELECT sum(x) AS s FROM "sales.reading""#, vec![]);
    let (_project, mut db, service, mut registry) = readings();
    // The exact sum rounds up. SQLite's compensated sum rounds to 1.0.
    let rows = [1.0, 2f64.powi(-53), 2f64.powi(-106)]
        .into_iter()
        .zip(1u32..)
        .map(|(x, n)| {
            let mut row = statement(&reading(n, "a", "1", "?"), vec![]);
            row.params = vec![Scalar::Real(x)];
            row
        })
        .collect::<Vec<_>>();
    publish(&mut db, &mut registry, &rows, true);
    let client = Client::new(open_watch(
        &mut db,
        &mut registry,
        peer(1),
        &service,
        query.clone(),
    ));
    assert_eq!(
        registry.plan(peer(1), client.watch).unwrap(),
        WatchPlan::Incremental
    );
    let [Cell::Real { value }] = client.items[0].row.0.as_slice() else {
        panic!("{:?}", client.items)
    };
    let ours = f64::from_bits(u64::from_str_radix(value.as_ref(), 16).unwrap());
    db.store
        .transaction(WAIT, |tx| {
            let result = sql::execute(tx, &query, sql::Mode::Watch)?;
            let [Scalar::Real(theirs)] = result.rows[0][..] else {
                panic!("{:?}", result.rows)
            };
            assert_ne!(ours.to_bits(), theirs.to_bits());
            assert!(
                (ours - theirs).abs() <= 1e-12 * theirs.abs(),
                "{ours} {theirs}"
            );
            Ok(())
        })
        .unwrap();
}

#[test]
fn averages_and_totals_match_sqlite_through_null_empty_and_returning_groups() {
    // Every REAL value is a multiple of 1/8, so SQLite's sum is exact too.
    let queries = incremental([
        r#"SELECT avg(n) AS a, total(n) AS t, avg(x) AS b, total(x) AS u, sum(n) AS s, count(*) AS c FROM "sales.reading""#,
        r#"SELECT tag, avg(n) AS a, total(n) AS t, avg(x) AS b, total(x) AS u FROM "sales.reading" GROUP BY tag ORDER BY tag"#,
        r#"SELECT tag, avg(x) AS b FROM "sales.reading" GROUP BY tag HAVING avg(x) > 0 AND total(n) <> 0 ORDER BY avg(x), tag"#,
        r#"SELECT tag, avg(n) AS a FROM "sales.reading" GROUP BY tag HAVING total(x) >= 0 ORDER BY total(x) DESC, avg(n), tag"#,
        r#"SELECT avg(n) AS a FROM "sales.reading""#,
        r#"SELECT total(x) AS u FROM "sales.reading""#,
    ]);
    check_readings(
        &queries,
        &[
            vec![
                reading(1, "a", "1", "2"),
                reading(2, "a", "2", "3.0"),
                reading(3, "b", "3", "5"),
                reading(4, "c", "NULL", "NULL"),
                reading(5, "d", &MAX.to_string(), "0.125"),
                reading(6, "d", &MAX.to_string(), "1"),
                reading(7, "d", "-3", "-1"),
            ],
            // The sums stay, the counts do not.
            vec![reading(8, "a", "0", "0")],
            vec![reading(9, "d", &format!("-{MAX}"), "7")],
            vec![r#"DELETE FROM "sales.reading" WHERE tag='b'"#.into()],
            vec![reading(10, "b", "-5", "-7.5")],
            vec![r#"UPDATE "sales.reading" SET n=NULL, x=NULL WHERE tag='a'"#.into()],
            vec![r#"UPDATE "sales.reading" SET n=-n, x=-x"#.into()],
            vec![r#"DELETE FROM "sales.reading""#.into()],
        ],
    );
}

#[test]
fn a_real_average_and_total_one_ulp_from_sqlite_stay_incremental() {
    let query = statement(
        r#"SELECT avg(x) AS a, total(x) AS t FROM "sales.reading""#,
        vec![],
    );
    let (_project, mut db, service, mut registry) = readings();
    // The exact sum rounds up. SQLite's compensated sum rounds to 1.0.
    let rows = [1.0, 2f64.powi(-53), 2f64.powi(-106), 0.0]
        .into_iter()
        .zip(1u32..)
        .map(|(x, n)| {
            let mut row = statement(&reading(n, "a", "1", "?"), vec![]);
            row.params = vec![Scalar::Real(x)];
            row
        })
        .collect::<Vec<_>>();
    publish(&mut db, &mut registry, &rows, true);
    let client = Client::new(open_watch(
        &mut db,
        &mut registry,
        peer(1),
        &service,
        query.clone(),
    ));
    assert_eq!(
        registry.plan(peer(1), client.watch).unwrap(),
        WatchPlan::Incremental
    );
    db.store
        .transaction(WAIT, |tx| {
            let result = sql::execute(tx, &query, sql::Mode::Watch)?;
            for (cell, theirs) in client.items[0].row.0.iter().zip(&result.rows[0]) {
                let (Cell::Real { value }, Scalar::Real(theirs)) = (cell, theirs) else {
                    panic!("{cell:?} {theirs:?}")
                };
                let ours = f64::from_bits(u64::from_str_radix(value.as_ref(), 16).unwrap());
                assert_ne!(ours.to_bits(), theirs.to_bits());
                assert!(
                    (ours - theirs).abs() <= 1e-12 * theirs.abs(),
                    "{ours} {theirs}"
                );
            }
            Ok(())
        })
        .unwrap();
}

fn overflow_inserts(positive: u32, negative: u32) -> Statement {
    statement(
        &format!(
            r#"WITH RECURSIVE c(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM c WHERE i<{total})
            INSERT INTO "sales.reading" (id,tag,n) SELECT 'reading_00000000' || substr('000000000000' || i,-12), 't', CASE WHEN i<={positive} THEN {MAX} ELSE -{MAX} END FROM c"#,
            total = positive.checked_add(negative).unwrap()
        ),
        vec![],
    )
}

#[test]
fn a_sum_whose_magnitude_does_not_fit_goes_to_sqlite() {
    let query = statement(
        r#"SELECT sum(n) AS s, count(*) AS c FROM "sales.reading""#,
        vec![],
    );
    let (_project, mut db, service, mut registry) = readings();
    let mut client = Client::new(open_watch(
        &mut db,
        &mut registry,
        peer(1),
        &service,
        query.clone(),
    ));
    let (_, changes) = db
        .capture_write_projected(&service, &mut registry, &[overflow_inserts(513, 513)])
        .unwrap();
    registry.commit(changes);
    db.store
        .transaction(WAIT, |tx| {
            client.apply(
                registry
                    .next(
                        tx,
                        &sql::compiled(tx),
                        peer(1),
                        client.watch,
                        Some(client.version),
                    )
                    .unwrap(),
            );
            assert_eq!(
                registry.plan(peer(1), client.watch).unwrap(),
                WatchPlan::Sqlite
            );
            oracle(tx, &query, &client)
        })
        .unwrap();

    let (_project, mut db, service, mut registry) = readings();
    let client = Client::new(open_watch(
        &mut db,
        &mut registry,
        peer(1),
        &service,
        query.clone(),
    ));
    let (_, changes) = db
        .capture_write_projected(&service, &mut registry, &[overflow_inserts(1025, 1025)])
        .unwrap();
    registry.commit(changes);
    db.store
        .transaction(WAIT, |tx| {
            let oracle = sql::execute(tx, &query, sql::Mode::Watch).unwrap_err();
            assert!(oracle.to_string().contains("integer overflow"), "{oracle}");
            let next = registry.next(
                tx,
                &sql::compiled(tx),
                peer(1),
                client.watch,
                Some(client.version),
            );
            assert!(matches!(next, Err(WatchError::Rejected)), "{next:?}");
            Ok(())
        })
        .unwrap();
}

#[test]
fn sales_workloads_stay_incremental_with_negative_amounts() {
    for direct in [false, true] {
        check_sales_workloads(
            direct,
            &[
                r#"UPDATE "sales.order" SET amountCents=-amountCents-1 WHERE status='open'"#,
                r#"INSERT INTO "sales.order" (id,customerId,amountCents,status) SELECT 'order_00000001000000000001', id, -9007199254740991, 'open' FROM "sales.customer" LIMIT 1"#,
                r#"DELETE FROM "sales.order" WHERE amountCents < -1000"#,
            ],
        );
    }
}

/// A stored zero has no sign, so SQLite can show only `0.0`. The plan is not asserted:
/// it changes when REAL keys become incremental.
#[test]
fn zeros_with_a_sign_match_sqlite_after_each_commit() {
    let (_project, mut db, service, mut registry) = readings();
    let queries = [
        r#"SELECT x, count(*) AS c FROM "sales.reading" GROUP BY x ORDER BY x"#,
        r#"SELECT DISTINCT x FROM "sales.reading" ORDER BY x"#,
        r#"SELECT a.id AS l, b.x AS x FROM "sales.reading" AS a JOIN "sales.reading" AS b ON a.x=b.x ORDER BY a.id, b.id"#,
    ]
    .map(|sql| statement(sql, vec![]));
    let mut clients = queries
        .clone()
        .map(|query| Client::new(open_watch(&mut db, &mut registry, peer(1), &service, query)));
    for commit in [
        reading(1, "a", "1", "0.0"),
        reading(2, "b", "1", "-0.0"),
        r#"UPDATE "sales.reading" SET x=0.0 WHERE tag='b'"#.into(),
        r#"UPDATE "sales.reading" SET x=-0.0 WHERE tag='b'"#.into(),
        r#"DELETE FROM "sales.reading" WHERE tag='b'"#.into(),
    ] {
        publish(&mut db, &mut registry, &[statement(&commit, vec![])], true);
        db.store
            .transaction(WAIT, |tx| {
                for (query, client) in queries.iter().zip(&mut clients) {
                    client.apply(
                        registry
                            .next(
                                tx,
                                &sql::compiled(tx),
                                peer(1),
                                client.watch,
                                Some(client.version),
                            )
                            .unwrap(),
                    );
                    // `Cell` compares a REAL by its bits.
                    oracle(tx, query, client)?;
                }
                Ok(())
            })
            .unwrap();
    }
}

/// SQLite sends no READ for the merged column, so the name scan must find the tables.
#[test]
fn a_join_with_using_refreshes_after_each_change() {
    let project = Project::new();
    let (mut db, service, mut registry) = setup(&project);
    // A second table of the same name, so that equal ids can join.
    let crm = owner(&mut db, "crm");
    db.store
        .transaction(WAIT, |tx| sql::define(tx, &crm, &decode(CUSTOMER).unwrap()))
        .unwrap();
    // The merged column is the only one that the last forms use.
    let queries = [
        r#"SELECT count(*) AS c FROM "sales.customer" AS a JOIN "sales.customer" AS b USING (id)"#,
        r#"SELECT count(*) AS c FROM "sales.customer" JOIN "crm.customer" USING (id)"#,
        r#"SELECT count(*) AS c FROM "sales.customer" NATURAL JOIN "crm.customer""#,
        r#"SELECT id FROM "sales.customer" JOIN "crm.customer" USING (id)"#,
        r#"SELECT id FROM "sales.customer" LEFT JOIN "crm.customer" USING (id) ORDER BY id"#,
        r#"SELECT id FROM "sales.customer" RIGHT JOIN "crm.customer" USING (id) ORDER BY id"#,
        r#"SELECT id FROM "sales.customer" FULL JOIN "crm.customer" USING (id) ORDER BY id"#,
    ]
    .map(|sql| statement(sql, vec![]));
    let mut clients = queries
        .clone()
        .map(|query| Client::new(open_watch(&mut db, &mut registry, peer(1), &service, query)));
    // NATURAL stays on SQLite, and so does a LEFT JOIN that SQLite leaves out
    // of its program, as no column of it is read.
    use WatchPlan::{Incremental, Sqlite};
    let plans: Vec<_> = clients
        .iter()
        .map(|client| registry.plan(peer(1), client.watch).unwrap())
        .collect();
    assert_eq!(
        plans,
        [
            Incremental,
            Incremental,
            Sqlite,
            Incremental,
            Sqlite,
            Incremental,
            Incremental
        ]
    );
    for query in &queries {
        for mode in [sql::Mode::Execute, sql::Mode::Watch] {
            let sources = db
                .store
                .transaction(WAIT, |tx| Ok(sql::execute(tx, query, mode)?.sources))
                .unwrap();
            let both = query.sql.contains("crm.customer");
            assert_eq!(
                sources.contains(&"crm.customer".into()),
                both,
                "{}",
                query.sql
            );
            assert!(sources.contains(&"sales.customer".into()), "{}", query.sql);
        }
    }
    let id = "customer_00000000000000000001";
    let insert =
        |table: &str| format!(r#"INSERT INTO "{table}" (id,region,name) VALUES ('{id}','n','a')"#);
    // Each commit after the first two changes only one of the tables.
    for (commit, joined) in [
        (insert("sales.customer"), 0),
        (insert("crm.customer"), 1),
        (r#"DELETE FROM "sales.customer""#.to_owned(), 0),
        (insert("sales.customer"), 1),
        (r#"DELETE FROM "crm.customer""#.to_owned(), 0),
    ] {
        publish(&mut db, &mut registry, &[statement(&commit, vec![])], true);
        db.store
            .transaction(WAIT, |tx| {
                for (query, client) in queries.iter().zip(&mut clients) {
                    client.apply(
                        registry
                            .next(
                                tx,
                                &sql::compiled(tx),
                                peer(1),
                                client.watch,
                                Some(client.version),
                            )
                            .unwrap(),
                    );
                    oracle(tx, query, client)?;
                }
                for query in &queries[1..4] {
                    let result = sql::execute(tx, query, sql::Mode::Watch)?;
                    let found = match result.rows.as_slice() {
                        [row] if query.sql.contains("count") => {
                            js::row(row) == js::row(&[Scalar::Integer(joined)])
                        }
                        rows => rows.len() == usize::try_from(joined).unwrap(),
                    };
                    assert!(found, "{commit}: {} {:?}", query.sql, result.rows);
                }
                Ok(())
            })
            .unwrap();
    }
}

// Tag a sums to one ulp above 1.0 here and to 1.0 in SQLite. Tag b gives 1.0 in
// both. Both tags have three rows, so their averages differ in the same way.
fn near_groups() -> (Project, Database, Service, Registry) {
    let (project, mut db, service, mut registry) = readings();
    let values = [
        ("a", 1.0),
        ("a", 2f64.powi(-53)),
        ("a", 2f64.powi(-106)),
        ("b", 1.0),
        ("b", 0.0),
        ("b", 0.0),
    ];
    let rows = values
        .into_iter()
        .zip(1u32..)
        .map(|((tag, x), n)| {
            let mut row = statement(&reading(n, tag, "1", "?"), vec![]);
            row.params = vec![Scalar::Real(x)];
            row
        })
        .collect::<Vec<_>>();
    publish(&mut db, &mut registry, &rows, true);
    (project, db, service, registry)
}

fn check_near_tie(sql: &str, params: Vec<Scalar>) {
    let query = statement(sql, params);
    let (_project, mut db, service, mut registry) = near_groups();
    let mut client = Client::new(open_watch(
        &mut db,
        &mut registry,
        peer(1),
        &service,
        query.clone(),
    ));
    let tags = |rows: &[Item]| {
        rows.iter()
            .map(|item| item.row.0[0].clone())
            .collect::<Vec<_>>()
    };
    db.store
        .transaction(WAIT, |tx| {
            let theirs = sql::execute(tx, &query, sql::Mode::Watch)?
                .rows
                .iter()
                .map(|row| Cell::try_from(&row[0]).unwrap())
                .collect::<Vec<_>>();
            assert_ne!(tags(&client.items), theirs, "{sql}");
            Ok(())
        })
        .unwrap();
    assert_eq!(
        registry.plan(peer(1), client.watch).unwrap(),
        WatchPlan::Incremental,
        "{sql}"
    );
    assert_eq!(registry.stats().near_ties, 1, "{sql}");
    let delete = statement(
        r#"DELETE FROM "sales.reading" WHERE tag='a' AND x<0.5"#,
        vec![],
    );
    publish(&mut db, &mut registry, &[delete], true);
    client.apply(pull(
        &mut db,
        &mut registry,
        peer(1),
        client.watch,
        Some(client.version),
    ));
    assert_eq!(
        registry.plan(peer(1), client.watch).unwrap(),
        WatchPlan::Incremental,
        "{sql}"
    );
    db.store
        .transaction(WAIT, |tx| oracle(tx, &query, &client))
        .unwrap();
}

#[test]
fn having_on_a_near_sum_of_reals_stays_incremental() {
    let above = Scalar::Real(1.0_f64.next_up());
    for (condition, params) in [
        ("sum(x) > 1.0", vec![]),
        ("sum(x) >= ?", vec![above]),
        ("sum(x) = 1.0", vec![]),
    ] {
        check_near_tie(
            &format!(
                r#"SELECT tag, sum(x) AS s FROM "sales.reading" GROUP BY tag HAVING {condition} ORDER BY tag"#
            ),
            params,
        );
    }
}

#[test]
fn an_order_by_a_near_sum_of_reals_stays_incremental() {
    for order in ["sum(x), tag", "sum(x) DESC, tag DESC"] {
        for window in ["", " LIMIT 1", " LIMIT 5 OFFSET 1"] {
            check_near_tie(
                &format!(
                    r#"SELECT tag, sum(x) AS s FROM "sales.reading" GROUP BY tag ORDER BY {order}{window}"#
                ),
                vec![],
            );
        }
    }
}

#[test]
fn a_near_average_or_total_stays_incremental() {
    let third = Scalar::Real(1.0 / 3.0);
    for (select, tail, params) in [
        ("avg(x)", "HAVING avg(x) > ? ORDER BY tag", vec![third]),
        ("avg(x)", "ORDER BY avg(x), tag", vec![]),
        ("avg(x)", "ORDER BY avg(x) DESC, tag DESC LIMIT 1", vec![]),
        ("total(x)", "HAVING total(x) > 1.0 ORDER BY tag", vec![]),
        ("total(x)", "ORDER BY total(x), tag", vec![]),
    ] {
        check_near_tie(
            &format!(r#"SELECT tag, {select} AS s FROM "sales.reading" GROUP BY tag {tail}"#),
            params,
        );
    }
}

// An inner join of two inputs holds its aggregate itself; the other joins give
// their tuples to an aggregate node.
#[test]
fn a_near_sum_over_a_join_stays_incremental() {
    let reading = r#""sales.reading""#;
    for join in [
        format!("{reading} AS a JOIN {reading} AS b ON a.id=b.id"),
        format!("{reading} AS a LEFT JOIN {reading} AS b ON a.id=b.id"),
        format!("{reading} AS a JOIN {reading} AS b ON a.id=b.id JOIN {reading} AS c ON b.id=c.id"),
    ] {
        for tail in [
            "HAVING sum(b.x) > 1.0 ORDER BY a.tag",
            "ORDER BY sum(b.x), a.tag",
            "ORDER BY sum(b.x) DESC, a.tag DESC LIMIT 1",
        ] {
            check_near_tie(
                &format!("SELECT a.tag, sum(b.x) AS s FROM {join} GROUP BY a.tag {tail}"),
                vec![],
            );
        }
    }
}

// Without the tag in the output, the rows in the other order differ only within
// the tolerance, so the strict comparison accepts them.
#[test]
fn a_difference_in_cells_alone_is_no_near_tie() {
    for sql in [
        r#"SELECT sum(x) AS s FROM "sales.reading""#,
        r#"SELECT sum(x) AS s FROM "sales.reading" GROUP BY tag ORDER BY sum(x), tag"#,
    ] {
        let query = statement(sql, vec![]);
        let (_project, mut db, service, mut registry) = near_groups();
        let client = Client::new(open_watch(&mut db, &mut registry, peer(1), &service, query));
        assert_eq!(
            registry.plan(peer(1), client.watch).unwrap(),
            WatchPlan::Incremental,
            "{sql}"
        );
        assert_eq!(registry.stats().near_ties, 0, "{sql}");
    }
}

#[test]
fn equal_sums_that_differ_in_sqlite_stay_incremental() {
    // Our sums are equal. SQLite loses the small values of a and gives 1.0, and
    // it gives one ulp more for b.
    let values = [
        ("a", 1.0),
        ("a", 2f64.powi(-53)),
        ("a", 2f64.powi(-106)),
        ("b", 1.0),
        ("b", f64::EPSILON),
    ];
    let rows = values
        .into_iter()
        .zip(1u32..)
        .map(|((tag, x), n)| {
            let mut row = statement(&reading(n, tag, "1", "?"), vec![]);
            row.params = vec![Scalar::Real(x)];
            row
        })
        .collect::<Vec<_>>();
    let sum = Cell::try_from(&Scalar::Real(1.0_f64.next_up())).unwrap();
    for (window, ours, theirs) in [("", "a b", "b a"), (" LIMIT 1", "a", "b")] {
        let query = statement(
            &format!(
                r#"SELECT tag, sum(x) AS s FROM "sales.reading" GROUP BY tag ORDER BY sum(x) DESC, tag{window}"#
            ),
            vec![],
        );
        let (_project, mut db, service, mut registry) = readings();
        publish(&mut db, &mut registry, &rows, true);
        let client = Client::new(open_watch(
            &mut db,
            &mut registry,
            peer(1),
            &service,
            query.clone(),
        ));
        let tags = |tags: &str| {
            tags.split(' ')
                .map(|tag| Cell::Text { value: tag.into() })
                .collect::<Vec<_>>()
        };
        let shown = client
            .items
            .iter()
            .map(|item| item.row.0[0].clone())
            .collect::<Vec<_>>();
        assert_eq!(shown, tags(ours), "{window}");
        for item in &client.items {
            assert_eq!(js::Js::from(&item.row.0[1]), js::Js::from(&sum), "{window}");
        }
        db.store
            .transaction(WAIT, |tx| {
                let result = sql::execute(tx, &query, sql::Mode::Watch)?;
                let shown = result
                    .rows
                    .iter()
                    .map(|row| Cell::try_from(&row[0]).unwrap())
                    .collect::<Vec<_>>();
                assert_eq!(shown, tags(theirs), "{window}");
                Ok(())
            })
            .unwrap();
        assert_eq!(
            registry.plan(peer(1), client.watch).unwrap(),
            WatchPlan::Incremental,
            "{window}"
        );
        assert_eq!(registry.stats().near_ties, 1, "{window}");
    }
}

fn rows_in_bulk(db: &mut Database, count: usize) {
    db.store
        .transaction(WAIT, |tx| {
            tx.execute_batch(&format!(
                r#"WITH RECURSIVE c(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM c WHERE n < {count} - 1)
                   INSERT INTO "sales.order" (id, customerId, amountCents, status)
                   SELECT 'order_' || printf('%020d', n), 'customer_00000000000000000000', n % 100, 'open' FROM c"#
            ))
        })
        .unwrap();
}

#[test]
fn a_seed_of_several_portions_matches_sqlite() {
    let project = Project::new();
    let (mut db, service, mut registry) = setup(&project);
    rows_in_bulk(&mut db, 9_000);
    let query = statement(
        r#"SELECT status, sum(amountCents), count(*) FROM "sales.order" GROUP BY status ORDER BY status"#,
        vec![],
    );
    let client = Client::new(open_watch(
        &mut db,
        &mut registry,
        peer(1),
        &service,
        query.clone(),
    ));
    assert_eq!(
        registry.plan(peer(1), client.watch).unwrap(),
        WatchPlan::Incremental
    );
    // The byte bound ends a portion before the row bound.
    assert_eq!(registry.stats().seed_portions, 4);
    db.store
        .transaction(WAIT, |tx| oracle(tx, &query, &client))
        .unwrap();
}

/// Updates the first `count` rows of [`rows_in_bulk`] and refreshes.
fn update_rows(
    db: &mut Database,
    service: &Service,
    registry: &mut Registry,
    client: &mut Client,
    count: usize,
) -> Duration {
    let update = statement(
        r#"UPDATE "sales.order" SET amountCents=amountCents+1 WHERE CAST(substr(id,-12) AS INTEGER) < ?"#,
        vec![Scalar::Integer(i64::try_from(count).unwrap())],
    );
    let (_, changes) = db
        .capture_write_projected(service, registry, &[update])
        .unwrap();
    // The write scans the table, so it is not part of the time.
    let start = std::time::Instant::now();
    registry.commit(changes);
    client.apply(pull(
        db,
        registry,
        peer(1),
        client.watch,
        Some(client.version),
    ));
    start.elapsed()
}

#[test]
fn many_changed_keys_seed_again_instead_of_a_step() {
    let query = statement(
        r#"SELECT status, sum(amountCents) FROM "sales.order" GROUP BY status ORDER BY status"#,
        vec![],
    );
    for (rows, changed, reseeds) in [
        (9_000, 4_096, 0),
        (9_000, 4_097, 1),
        (13_000, 4_097, 0),
        (13_000, 4_334, 1),
    ] {
        let project = Project::new();
        let (mut db, service, mut registry) = setup(&project);
        rows_in_bulk(&mut db, rows);
        let mut client = Client::new(open_watch(
            &mut db,
            &mut registry,
            peer(1),
            &service,
            query.clone(),
        ));
        update_rows(&mut db, &service, &mut registry, &mut client, changed);
        assert_eq!(
            registry.stats().changed_reseeds,
            reseeds,
            "{rows} {changed}"
        );
        assert_eq!(
            registry.plan(peer(1), client.watch).unwrap(),
            WatchPlan::Incremental
        );
        db.store
            .transaction(WAIT, |tx| oracle(tx, &query, &client))
            .unwrap();
    }
}

#[test]
fn more_than_ten_thousand_changed_keys_stay_a_step() {
    let query = statement(
        r#"SELECT status, sum(amountCents) FROM "sales.order" GROUP BY status ORDER BY status"#,
        vec![],
    );
    let project = Project::new();
    let (mut db, service, mut registry) = setup(&project);
    rows_in_bulk(&mut db, 40_000);
    let mut client = Client::new(open_watch(
        &mut db,
        &mut registry,
        peer(1),
        &service,
        query.clone(),
    ));
    // Two commits, because one write records at most 10,000 changes.
    for first in [0, 6_000] {
        let update = statement(
            r#"UPDATE "sales.order" SET amountCents=amountCents+1
               WHERE CAST(substr(id,-12) AS INTEGER) BETWEEN ? AND ?"#,
            vec![Scalar::Integer(first), Scalar::Integer(first + 5_999)],
        );
        let (_, changes) = db
            .capture_write_projected(&service, &mut registry, &[update])
            .unwrap();
        registry.commit(changes);
    }
    client.apply(pull(
        &mut db,
        &mut registry,
        peer(1),
        client.watch,
        Some(client.version),
    ));
    let stats = registry.stats();
    assert_eq!((stats.changed_reseeds, stats.reseeds), (0, 0));
    assert_eq!(stats.direct_rows, 12_000);
    db.store
        .transaction(WAIT, |tx| oracle(tx, &query, &client))
        .unwrap();
}

#[test]
fn images_that_do_not_fit_probe_their_keys() {
    let project = Project::new();
    let (mut db, service, _) = setup(&project);
    let mut registry = Registry::with_allowance(db.id(), Allowance::with_reserve(7 << 20, 4 << 20));
    registry.time_limit(None);
    db.store
        .transaction(WAIT, |tx| {
            tx.execute_batch(
                r#"WITH RECURSIVE c(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM c WHERE n < 19)
                   INSERT INTO "sales.customer" (id, region, name)
                   SELECT 'customer_' || printf('%020d', n), 'north', hex(zeroblob(51200)) FROM c"#,
            )
        })
        .unwrap();
    let query = statement(
        r#"SELECT count(*) FROM "sales.customer" WHERE name != 'none'"#,
        vec![],
    );
    let mut client = Client::new(open_watch(
        &mut db,
        &mut registry,
        peer(1),
        &service,
        query.clone(),
    ));
    let update = statement(
        r#"UPDATE "sales.customer" SET name = replace(name, '0', '1')"#,
        vec![],
    );
    let (_, changes) = db
        .capture_write_projected(&service, &mut registry, &[update])
        .unwrap();
    registry.commit(changes);
    client.apply(pull(
        &mut db,
        &mut registry,
        peer(1),
        client.watch,
        Some(client.version),
    ));
    let stats = registry.stats();
    assert!((1..20).contains(&stats.key_probes), "{}", stats.key_probes);
    assert_eq!((stats.reseeds, stats.changed_reseeds), (0, 0));
    assert_eq!(
        registry.plan(peer(1), client.watch).unwrap(),
        WatchPlan::Incremental
    );
    db.store
        .transaction(WAIT, |tx| oracle(tx, &query, &client))
        .unwrap();
}

fn reset(registry: &mut Registry) {
    registry.commit(Changes::Reset);
}

/// On a second connection, because this one has the triggers of a capture.
fn define_extra(db: &mut Database, service: &Service) {
    let definition = br#"{"name":"extra","schema":{"type":"object","additionalProperties":false,
        "properties":{"id":{"type":"string","pattern":"^extra_[0-9a-hjkmnp-tv-z]{20}$"}},
        "required":["id"]}}"#;
    let mut other = db
        .store
        .files
        .connect(std::fs::File::open("/dev/urandom").unwrap())
        .unwrap();
    let tx = other.transaction().unwrap();
    sql::define(&tx, service, &decode(definition).unwrap()).unwrap();
    tx.commit().unwrap();
}

#[test]
fn a_drop_of_a_view_on_sqlite_does_not_shorten_its_wait() {
    let query = statement(
        r#"SELECT sum(n) AS s, count(*) AS c FROM "sales.reading""#,
        vec![],
    );
    let (_project, mut db, service, mut registry) = readings();
    registry.cost(Duration::from_millis(10));
    let mut client = Client::new(open_watch(
        &mut db,
        &mut registry,
        peer(1),
        &service,
        query.clone(),
    ));
    let write = |db: &mut Database, registry: &mut Registry, statement: Statement| {
        let (_, changes) = db
            .capture_write_projected(&service, registry, &[statement])
            .unwrap();
        registry.commit(changes);
    };
    write(&mut db, &mut registry, overflow_inserts(513, 513));
    let mut pulled = |db: &mut Database, registry: &mut Registry| {
        client.apply(pull(
            db,
            registry,
            peer(1),
            client.watch,
            Some(client.version),
        ));
        db.store
            .transaction(WAIT, |tx| oracle(tx, &query, &client))
            .unwrap();
        registry.plan(peer(1), client.watch).unwrap()
    };
    assert_eq!(pulled(&mut db, &mut registry), WatchPlan::Sqlite);
    write(
        &mut db,
        &mut registry,
        statement(r#"DELETE FROM "sales.reading""#, vec![]),
    );
    // The same three refreshes as without a reset.
    for refresh in 1..=3 {
        reset(&mut registry);
        let plan = pulled(&mut db, &mut registry);
        assert_eq!(plan == WatchPlan::Incremental, refresh == 3, "{refresh}");
    }
    // A new schema ends the wait.
    write(&mut db, &mut registry, overflow_inserts(513, 513));
    assert_eq!(pulled(&mut db, &mut registry), WatchPlan::Sqlite);
    write(
        &mut db,
        &mut registry,
        statement(r#"DELETE FROM "sales.reading""#, vec![]),
    );
    define_extra(&mut db, &service);
    assert_eq!(pulled(&mut db, &mut registry), WatchPlan::Incremental);
}

#[test]
fn only_a_new_schema_gives_an_unsupported_statement_a_new_try() {
    let project = Project::new();
    let (mut db, service, mut registry) = setup(&project);
    let query = statement(
        r#"SELECT id FROM "sales.order" WHERE amountCents NOT IN (SELECT 1) ORDER BY id"#,
        vec![],
    );
    let mut client = Client::new(open_watch(&mut db, &mut registry, peer(1), &service, query));
    let mut refresh = |db: &mut Database, registry: &mut Registry| {
        client.apply(pull(
            db,
            registry,
            peer(1),
            client.watch,
            Some(client.version),
        ));
        registry.stats().unsupported
    };
    assert_eq!(registry.stats().unsupported, 1);
    reset(&mut registry);
    assert_eq!(refresh(&mut db, &mut registry), 1);
    define_extra(&mut db, &service);
    assert_eq!(refresh(&mut db, &mut registry), 2);
}

/// The plan returns after a value error when the values allow it.
#[test]
fn a_view_returns_from_sqlite_after_a_value_error() {
    let query = statement(
        r#"SELECT sum(n) AS s, count(*) AS c FROM "sales.reading""#,
        vec![],
    );
    let (_project, mut db, service, mut registry) = readings();
    registry.cost(Duration::from_millis(10));
    let mut client = Client::new(open_watch(
        &mut db,
        &mut registry,
        peer(1),
        &service,
        query.clone(),
    ));
    let write = |db: &mut Database, registry: &mut Registry, statement: Statement| {
        let (_, changes) = db
            .capture_write_projected(&service, registry, &[statement])
            .unwrap();
        registry.commit(changes);
    };
    write(&mut db, &mut registry, overflow_inserts(513, 513));
    client.apply(pull(
        &mut db,
        &mut registry,
        peer(1),
        client.watch,
        Some(client.version),
    ));
    assert_eq!(registry.stats().value_errors, 1);
    write(
        &mut db,
        &mut registry,
        statement(r#"DELETE FROM "sales.reading""#, vec![]),
    );
    let mut refreshes = 0;
    while registry.plan(peer(1), client.watch).unwrap() == WatchPlan::Sqlite {
        write(
            &mut db,
            &mut registry,
            statement(
                r#"INSERT INTO "sales.reading" (tag, n) VALUES ('t', 1)"#,
                vec![],
            ),
        );
        client.apply(pull(
            &mut db,
            &mut registry,
            peer(1),
            client.watch,
            Some(client.version),
        ));
        refreshes += 1;
        assert!(refreshes <= 3);
    }
    assert_eq!(refreshes, 3);
    db.store
        .transaction(WAIT, |tx| oracle(tx, &query, &client))
        .unwrap();
}

#[test]
fn a_plan_returns_after_requeries_that_cost_twice_its_seed() {
    let project = Project::new();
    let (mut db, service, mut registry) = setup(&project);
    rows_in_bulk(&mut db, 500);
    let query = statement(
        r#"SELECT id, amountCents FROM "sales.order" ORDER BY id"#,
        vec![],
    );
    registry.cost(Duration::from_millis(10));
    registry.time_limit(Some(Duration::ZERO));
    let mut client = Client::new(open_watch(
        &mut db,
        &mut registry,
        peer(1),
        &service,
        query.clone(),
    ));
    assert_eq!(registry.stats().timeouts, 1);
    registry.time_limit(None);
    let mut refreshes = 0;
    while registry.plan(peer(1), client.watch).unwrap() == WatchPlan::Sqlite {
        update_rows(&mut db, &service, &mut registry, &mut client, 1);
        refreshes += 1;
        assert!(refreshes <= 3);
    }
    // Two requeries cost twice the seed, and the next refresh seeds.
    assert_eq!(refreshes, 3);
    db.store
        .transaction(WAIT, |tx| oracle(tx, &query, &client))
        .unwrap();
    update_rows(&mut db, &service, &mut registry, &mut client, 1);
    db.store
        .transaction(WAIT, |tx| oracle(tx, &query, &client))
        .unwrap();
}

#[test]
fn a_plan_without_memory_returns_when_there_is_room() {
    let project = Project::new();
    let (mut db, service, _) = setup(&project);
    let mut registry = Registry::with_allowance(db.id(), Allowance::with_reserve(7 << 20, 4 << 20));
    registry.time_limit(None);
    rows_in_bulk(&mut db, 2_000);
    let queries = [
        r#"SELECT id, amountCents FROM "sales.order" ORDER BY id"#,
        r#"SELECT id, status FROM "sales.order" ORDER BY id"#,
        r#"SELECT id, customerId FROM "sales.order" ORDER BY id"#,
        r#"SELECT amountCents, id FROM "sales.order" ORDER BY id"#,
    ]
    .map(|sql| statement(sql, vec![]));
    let mut clients = Vec::new();
    for query in &queries {
        clients.push(Client::new(open_watch(
            &mut db,
            &mut registry,
            peer(1),
            &service,
            query.clone(),
        )));
        if registry.stats().no_memory > 0 {
            break;
        }
    }
    let mut last = clients.pop().unwrap();
    assert_eq!(
        registry.plan(peer(1), last.watch).unwrap(),
        WatchPlan::Sqlite
    );
    for client in clients {
        assert!(registry.unwatch(peer(1), client.watch));
    }
    update_rows(&mut db, &service, &mut registry, &mut last, 1);
    assert_eq!(
        registry.plan(peer(1), last.watch).unwrap(),
        WatchPlan::Incremental
    );
}

#[test]
fn a_view_at_the_limit_takes_a_small_commit() {
    // What the recording of a commit can use.
    const RESERVE: usize = 1 << 22;
    let query = statement(
        r#"SELECT id, amountCents FROM "sales.order" ORDER BY id"#,
        vec![],
    );
    let open = |db: &mut Database, registry: &mut Registry, service: &Service| {
        Client::new(open_watch(db, registry, peer(1), service, query.clone()))
    };
    let project = Project::new();
    let (mut db, service, mut registry) = setup(&project);
    rows_in_bulk(&mut db, 2_000);
    let mut client = open(&mut db, &mut registry, &service);
    update_rows(&mut db, &service, &mut registry, &mut client, 1);
    let limit = registry.stats().retained_bytes;

    let mut registry =
        Registry::with_allowance(db.id(), Allowance::with_reserve(limit + RESERVE, RESERVE));
    registry.time_limit(None);
    let mut client = open(&mut db, &mut registry, &service);
    for _ in 0..2 {
        update_rows(&mut db, &service, &mut registry, &mut client, 1);
    }
    assert_eq!(registry.stats().retained_bytes, limit);
    assert_eq!(registry.stats().reseeds, 0);
    assert_eq!(
        registry.plan(peer(1), client.watch).unwrap(),
        WatchPlan::Incremental
    );
    assert_eq!(registry.stats().resets, 1);
    db.store
        .transaction(WAIT, |tx| oracle(tx, &query, &client))
        .unwrap();

    // The keys of all rows are more than the extra for them.
    update_rows(&mut db, &service, &mut registry, &mut client, 2_000);
    assert_eq!(registry.stats().reseeds, 1);
    db.store
        .transaction(WAIT, |tx| oracle(tx, &query, &client))
        .unwrap();
}

#[test]
fn a_table_of_128_columns_is_incremental() {
    let project = Project::new();
    let (mut db, service, mut registry) = setup(&project);
    let columns: Vec<_> = (0..127).map(|n| format!("c{n}")).collect();
    let properties: Vec<_> = columns
        .iter()
        .map(|name| format!(r#""{name}":{{"type":"string"}}"#))
        .collect();
    let definition = format!(
        r#"{{"name":"wide","schema":{{"type":"object","additionalProperties":false,
            "properties":{{"id":{{"type":"string","pattern":"^wide_[0-9a-hjkmnp-tv-z]{{20}}$"}},{}}},"required":["id"]}}}}"#,
        properties.join(",")
    );
    db.store
        .transaction(WAIT, |tx| {
            sql::define(tx, &service, &decode(definition.as_bytes()).unwrap())?;
            tx.execute(
                r#"INSERT INTO "sales.wide" (id, c126) VALUES ('wide_00000000000000000001', 'x')"#,
                [],
            )
        })
        .unwrap();
    let query = statement(
        &format!(
            r#"SELECT w.id, w.{} FROM "sales.wide" AS w ORDER BY w.id"#,
            columns.join(", w.")
        ),
        vec![],
    );
    let client = Client::new(open_watch(
        &mut db,
        &mut registry,
        peer(1),
        &service,
        query.clone(),
    ));
    assert_eq!(client.columns.len(), 128);
    assert_eq!(
        registry.plan(peer(1), client.watch).unwrap(),
        WatchPlan::Incremental
    );
    db.store
        .transaction(WAIT, |tx| oracle(tx, &query, &client))
        .unwrap();
}

#[test]
fn a_seed_and_a_step_past_the_time_limit_keep_the_result_of_sqlite() {
    let project = Project::new();
    let (mut db, service, mut registry) = setup(&project);
    batch(&mut db, &mut registry, &sales::trace::small().seed.batch);
    let queries = [
        r#"SELECT id, status FROM "sales.order" ORDER BY id"#,
        r#"SELECT count(*) FROM "sales.order""#,
    ]
    .map(|sql| statement(sql, vec![]));
    let open = |db: &mut Database, registry: &mut Registry, query: &Statement| {
        Client::new(open_watch(db, registry, peer(1), &service, query.clone()))
    };
    let mut first = open(&mut db, &mut registry, &queries[0]);
    registry.time_limit(Some(Duration::ZERO));
    let queried = registry.stats().sqlite_queries;
    let second = open(&mut db, &mut registry, &queries[1]);
    assert_eq!(registry.stats().sqlite_queries, queried + 1);
    let plan = |registry: &Registry, client: &Client| registry.plan(peer(1), client.watch).unwrap();
    assert_eq!(plan(&registry, &second), WatchPlan::Sqlite);
    assert_eq!(plan(&registry, &first), WatchPlan::Incremental);
    db.store
        .transaction(WAIT, |tx| oracle(tx, &queries[1], &second))
        .unwrap();

    registry.time_limit(None);
    let third = open(&mut db, &mut registry, &queries[1].clone());
    let other = open(
        &mut db,
        &mut registry,
        &statement(r#"SELECT id FROM "sales.order" ORDER BY id"#, vec![]),
    );
    assert_eq!(plan(&registry, &other), WatchPlan::Incremental);
    registry.time_limit(Some(Duration::ZERO));
    let statements = [statement(
        r#"UPDATE "sales.order" SET status = 'late'"#,
        vec![],
    )];
    let (_, changes) = db
        .capture_write_projected(&service, &mut registry, &statements)
        .unwrap();
    registry.commit(changes);
    first.apply(pull(
        &mut db,
        &mut registry,
        peer(1),
        first.watch,
        Some(first.version),
    ));
    assert_eq!(plan(&registry, &first), WatchPlan::Sqlite);
    assert_eq!(plan(&registry, &other), WatchPlan::Incremental);
    assert_eq!(plan(&registry, &third), WatchPlan::Sqlite);
    db.store
        .transaction(WAIT, |tx| oracle(tx, &queries[0], &first))
        .unwrap();
}

#[test]
fn a_rebuild_past_the_time_of_its_refresh_keeps_the_result_of_sqlite() {
    let project = Project::new();
    let (mut db, service, mut registry) = setup(&project);
    batch(&mut db, &mut registry, &sales::trace::small().seed.batch);
    let query = statement(r#"SELECT id FROM "sales.order" ORDER BY id"#, vec![]);
    let client = Client::new(open_watch(
        &mut db,
        &mut registry,
        peer(1),
        &service,
        query.clone(),
    ));
    assert_eq!(
        registry.plan(peer(1), client.watch).unwrap(),
        WatchPlan::Incremental
    );
    let room = registry.room_for(1 << 30);
    let mut stats = WatchStats::default();
    let (state, _) = db
        .store
        .transaction(WAIT, |tx| {
            let compiled = sql::compiled(tx);
            let context = QueryContext::reading(tx, &compiled)?;
            let passed = Deadline::start(Some(Duration::ZERO));
            Ok(rebuild(
                &context,
                &query,
                None,
                History::default(),
                room,
                &passed,
                &mut stats,
            )
            .unwrap())
        })
        .unwrap();
    assert!(matches!(state, State::Sqlite { .. }));
    assert_eq!((stats.sqlite_queries, stats.timeouts), (1, 1));
}

/// A step over the wire limits is an error of the values: SQLite refuses the
/// result too, and a new seed would be of no use.
#[test]
fn a_step_past_the_result_limits_does_not_seed_again() {
    let project = Project::new();
    let (mut db, service, mut registry) = setup(&project);
    rows_in_bulk(&mut db, 10_000);
    let query = statement(r#"SELECT id FROM "sales.order" ORDER BY id"#, vec![]);
    let client = Client::new(open_watch(&mut db, &mut registry, peer(1), &service, query));
    let insert = statement(
        r#"INSERT INTO "sales.order" (customerId, amountCents, status)
           VALUES ('customer_00000000000000000000', 1, 'open')"#,
        vec![],
    );
    let (_, changes) = db
        .capture_write_projected(&service, &mut registry, &[insert])
        .unwrap();
    registry.commit(changes);
    let next = db.store.transaction(WAIT, |tx| {
        Ok(registry.next(
            tx,
            &sql::compiled(tx),
            peer(1),
            client.watch,
            Some(client.version),
        ))
    });
    assert!(next.unwrap().is_err());
    let stats = registry.stats();
    assert_eq!((stats.value_errors, stats.work_reseeds), (1, 0));
}

/// One customer with a name of `name` bytes and 2,000 orders. Each pair reads
/// the name, so a new name is a change of every row.
struct Hot {
    db: Database,
    service: Service,
    registry: Registry,
    client: Client,
    query: Statement,
    _project: Project,
}

impl Hot {
    fn new(name: usize) -> Self {
        Self::sized(
            2_000,
            name,
            r#"SELECT o.status, min(c.name) FROM "sales.order" AS o JOIN "sales.customer" AS c ON o.customerId=c.id GROUP BY o.status ORDER BY o.status"#,
        )
    }

    fn sized(rows: usize, name: usize, sql: &str) -> Self {
        let project = Project::new();
        let (mut db, service, _) = setup(&project);
        // The work of a step is not limited by the memory of these watches.
        let mut registry = Registry::with_allowance(db.id(), Allowance::new(4 << 30));
        registry.time_limit(None);
        rows_in_bulk(&mut db, rows);
        db.store
            .transaction(WAIT, |tx| {
                tx.execute(
                    r#"INSERT INTO "sales.customer" (id, region, name)
                       VALUES ('customer_00000000000000000000', 'North', ?)"#,
                    ["a".repeat(name)],
                )
            })
            .unwrap();
        let query = statement(sql, vec![]);
        let client = Client::new(open_watch(
            &mut db,
            &mut registry,
            peer(1),
            &service,
            query.clone(),
        ));
        Self {
            db,
            service,
            registry,
            client,
            query,
            _project: project,
        }
    }

    fn commit(&mut self, write: Statement) {
        let (_, changes) = self
            .db
            .capture_write_projected(&self.service, &mut self.registry, &[write])
            .unwrap();
        self.registry.commit(changes);
        self.client.apply(pull(
            &mut self.db,
            &mut self.registry,
            peer(1),
            self.client.watch,
            Some(self.client.version),
        ));
        let (query, client) = (&self.query, &self.client);
        self.db
            .store
            .transaction(WAIT, |tx| oracle(tx, query, client))
            .unwrap();
    }

    fn rename(&mut self, letter: &str, length: usize) {
        self.commit(statement(
            r#"UPDATE "sales.customer" SET name = ?"#,
            vec![Scalar::Text(letter.repeat(length))],
        ));
    }

    fn plan(&self) -> WatchPlan {
        self.registry.plan(peer(1), self.client.watch).unwrap()
    }
}

#[test]
fn a_change_of_every_row_of_a_hot_key_stays_a_step() {
    let mut hot = Hot::new(4_096);
    for letter in ["b", "c", "d", "e"] {
        hot.rename(letter, 4_096);
    }
    let stats = hot.registry.stats();
    assert_eq!((stats.work_reseeds, stats.work_errors), (0, 0));
    assert_eq!(hot.plan(), WatchPlan::Incremental);
}

#[test]
fn a_second_step_that_needs_more_work_soon_uses_sqlite() {
    let mut hot = Hot::new(1);
    hot.rename("b", 5_000);
    let stats = hot.registry.stats();
    assert_eq!((stats.work_reseeds, stats.work_errors), (1, 0));
    assert_eq!(hot.plan(), WatchPlan::Incremental);
    hot.rename("c", 50_000);
    let stats = hot.registry.stats();
    assert_eq!((stats.work_reseeds, stats.work_errors), (1, 1));
    assert_eq!(hot.plan(), WatchPlan::Sqlite);
}

/// A seed for many changed keys is no success of a step.
#[test]
fn a_seed_for_many_changes_does_not_forget_a_step_that_needed_more_work() {
    let mut hot = Hot::sized(
        6_000,
        1,
        r#"SELECT o.status, min(c.name) FROM "sales.order" AS o JOIN "sales.customer" AS c ON o.customerId=c.id JOIN "sales.customer" AS d ON o.customerId=d.id GROUP BY o.status ORDER BY o.status"#,
    );
    hot.rename("b", 5_000);
    assert_eq!(hot.registry.stats().work_reseeds, 1);
    hot.commit(statement(
        r#"UPDATE "sales.order" SET status = status || 'x'"#,
        vec![],
    ));
    assert_eq!(hot.registry.stats().changed_reseeds, 1);
    hot.rename("c", 50_000);
    let stats = hot.registry.stats();
    assert_eq!((stats.work_reseeds, stats.work_errors), (1, 1));
    assert_eq!(hot.plan(), WatchPlan::Sqlite);
}

#[test]
fn a_drop_of_a_live_plan_does_not_forget_a_step_that_needed_more_work() {
    let mut hot = Hot::sized(
        6_000,
        1,
        r#"SELECT o.status, min(c.name) FROM "sales.order" AS o JOIN "sales.customer" AS c ON o.customerId=c.id JOIN "sales.customer" AS d ON o.customerId=d.id GROUP BY o.status ORDER BY o.status"#,
    );
    hot.rename("b", 5_000);
    assert_eq!(hot.registry.stats().work_reseeds, 1);
    reset(&mut hot.registry);
    hot.client.apply(pull(
        &mut hot.db,
        &mut hot.registry,
        peer(1),
        hot.client.watch,
        Some(hot.client.version),
    ));
    assert_eq!(hot.plan(), WatchPlan::Incremental);
    hot.rename("c", 50_000);
    let stats = hot.registry.stats();
    assert_eq!((stats.work_reseeds, stats.work_errors), (1, 1));
    assert_eq!(hot.plan(), WatchPlan::Sqlite);
}

#[test]
fn a_step_that_needs_more_work_long_after_the_last_seeds_again() {
    let mut hot = Hot::new(1);
    hot.rename("b", 5_000);
    for n in 0..64 {
        hot.commit(statement(
            r#"UPDATE "sales.order" SET status = ? WHERE id = 'order_00000000000000000007'"#,
            vec![Scalar::Text(format!("s{n}"))],
        ));
    }
    hot.rename("c", 50_000);
    let stats = hot.registry.stats();
    assert_eq!((stats.work_reseeds, stats.work_errors), (2, 0));
    assert_eq!(hot.plan(), WatchPlan::Incremental);
}

#[test]
fn the_staged_keys_of_one_view_do_not_cost_another_its_plan() {
    const RESERVE: usize = 1 << 22;
    let project = Project::new();
    let (mut db, service, mut registry) = setup(&project);
    rows_in_bulk(&mut db, 2_000);
    let queries = [
        r#"SELECT id, amountCents FROM "sales.order" ORDER BY id"#,
        r#"SELECT amountCents, id FROM "sales.order" ORDER BY id"#,
    ]
    .map(|sql| statement(sql, vec![]));
    let open = |db: &mut Database, registry: &mut Registry| {
        queries
            .iter()
            .map(|query| Client::new(open_watch(db, registry, peer(1), &service, query.clone())))
            .collect::<Vec<_>>()
    };
    let round = |db: &mut Database, registry: &mut Registry, clients: &mut Vec<Client>| {
        let write = statement(
            r#"UPDATE "sales.order" SET amountCents = amountCents + 1
               WHERE id = 'order_00000000000000000007'"#,
            vec![],
        );
        let (_, changes) = db
            .capture_write_projected(&service, registry, &[write])
            .unwrap();
        registry.commit(changes);
        for client in clients {
            client.apply(pull(
                db,
                registry,
                peer(1),
                client.watch,
                Some(client.version),
            ));
        }
    };
    let mut clients = open(&mut db, &mut registry);
    round(&mut db, &mut registry, &mut clients);
    let limit = registry.stats().retained_bytes;

    let mut registry =
        Registry::with_allowance(db.id(), Allowance::with_reserve(limit + RESERVE, RESERVE));
    registry.time_limit(None);
    let mut clients = open(&mut db, &mut registry);
    for _ in 0..3 {
        round(&mut db, &mut registry, &mut clients);
    }
    for (client, query) in clients.iter().zip(&queries) {
        assert_eq!(
            registry.plan(peer(1), client.watch).unwrap(),
            WatchPlan::Incremental
        );
        db.store
            .transaction(WAIT, |tx| oracle(tx, query, client))
            .unwrap();
    }
    let stats = registry.stats();
    assert_eq!((stats.reseeds, stats.no_memory), (0, 0));
}

#[test]
fn a_row_whose_recorded_columns_did_not_change_is_not_staged() {
    let project = Project::new();
    let (mut db, service, mut registry) = setup(&project);
    rows_in_bulk(&mut db, 100);
    let query = statement(
        r#"SELECT id, amountCents FROM "sales.order" ORDER BY id"#,
        vec![],
    );
    let mut client = Client::new(open_watch(
        &mut db,
        &mut registry,
        peer(1),
        &service,
        query.clone(),
    ));
    let write = |db: &mut Database, registry: &mut Registry, set: &str| {
        let write = statement(&format!(r#"UPDATE "sales.order" SET {set}"#), vec![]);
        let (_, changes) = db
            .capture_write_projected(&service, registry, &[write])
            .unwrap();
        registry.commit(changes);
    };
    write(&mut db, &mut registry, "status = 'late'");
    assert!(
        !registry
            .needs_refresh(peer(1), client.watch, Some(client.version))
            .unwrap()
    );

    write(&mut db, &mut registry, "amountCents = amountCents + 1");
    write(&mut db, &mut registry, "status = 'later'");
    client.apply(pull(
        &mut db,
        &mut registry,
        peer(1),
        client.watch,
        Some(client.version),
    ));
    let stats = registry.stats();
    assert_eq!((stats.direct_rows, stats.key_probes), (100, 0));
    db.store
        .transaction(WAIT, |tx| oracle(tx, &query, &client))
        .unwrap();
}

/// `CUSTOMER` with a unique name, and a unique region among the rows with the name `p` or `q`.
fn indexed_customer() -> sql::Definition {
    let mut definition: sql::Definition = decode(CUSTOMER).unwrap();
    let index = |field: &str, condition: Option<&str>| Index {
        unique: true,
        on: vec![IndexColumn {
            field: field.to_owned(),
            desc: false,
        }],
        condition: condition.map(str::to_owned),
    };
    definition.indexes = vec![
        index("name", None),
        index("region", Some("name IN ('p','q')")),
    ];
    definition.indexes.sort();
    definition
}

#[test]
fn watches_follow_replaced_rows_and_index_changes() {
    for direct in [false, true] {
        check_index_watches(direct);
    }
}

fn check_index_watches(direct: bool) {
    let project = Project::new();
    let (mut db, service, mut registry) = setup(&project);
    // As the broker does it: without the triggers of a capture, then with new watch states.
    let define = |db: &mut Database, registry: &mut Registry, definition: &sql::Definition| {
        db.store
            .checked_primary_transaction(
                rusqlite::TransactionBehavior::Immediate,
                WAIT,
                |tx, capture| {
                    capture.uninstall(tx)?;
                    sql::define(tx, &service, definition)
                },
            )
            .ok()
            .unwrap();
        registry.invalidate();
    };
    define(&mut db, &mut registry, &indexed_customer());
    let other = owner(&mut db, "crm");
    let queries = [
        r#"SELECT id, region, name FROM "sales.customer" ORDER BY id"#,
        // The index on `name` covers it.
        r#"SELECT name FROM "sales.customer" ORDER BY name"#,
        r#"SELECT region, count(*) AS c FROM "sales.customer" GROUP BY region ORDER BY region"#,
        r#"SELECT (SELECT count(*) FROM "sales.customer") AS c"#,
    ]
    .map(|sql| statement(sql, vec![]));
    let mut clients = queries
        .iter()
        .zip([&service, &other, &service, &other])
        .zip(1u64..)
        .map(|((query, actor), generation)| {
            let owner = peer(generation);
            let outcome = open_watch(&mut db, &mut registry, owner, actor, query.clone());
            (owner, Client::new(outcome))
        })
        .collect::<Vec<_>>();
    for query in &queries {
        let sources = db
            .store
            .transaction(WAIT, |tx| {
                Ok(sql::execute(tx, query, sql::Mode::Watch)?.sources)
            })
            .unwrap();
        assert!(sources.contains(&"sales.customer".into()), "{}", query.sql);
    }
    let id = |n: u64| format!("customer_{n:020}");
    let row = |n: u64, region: &str, name: &str| format!("('{}','{region}','{name}')", id(n));
    let insert = r#"INTO "sales.customer" (id,region,name) VALUES"#;
    let commits = [
        vec![format!(
            "INSERT {insert} {},{},{}",
            row(1, "n", "a"),
            row(2, "s", "p"),
            row(3, "w", "b")
        )],
        // It replaces row 1 by the name.
        vec![format!("INSERT OR REPLACE {insert} {}", row(4, "n", "a"))],
        vec![format!("INSERT {insert} {}", row(5, "w", "q"))],
        // It replaces row 2 by the name and row 5 by the partial index.
        vec![format!("INSERT OR REPLACE {insert} {}", row(6, "w", "p"))],
        vec![format!("INSERT {insert} {}", row(7, "e", "q"))],
        // It replaces row 6 by the name and row 7 by the partial index.
        vec![format!(
            r#"UPDATE OR REPLACE "sales.customer" SET name='p', region='e' WHERE id='{}'"#,
            id(3)
        )],
        vec![format!(
            "INSERT {insert} {} ON CONFLICT(name) DO UPDATE SET region='u'",
            row(8, "x", "a")
        )],
        vec![format!(
            "INSERT {insert} {} ON CONFLICT(region) WHERE name IN ('p','q') DO UPDATE SET name='q'",
            row(9, "e", "p")
        )],
        vec![
            format!(r#"DELETE FROM "sales.customer" WHERE id='{}'"#, id(4)),
            format!("INSERT {insert} {}", row(10, "n", "a")),
        ],
    ];
    let mut check = |db: &mut Database, registry: &mut Registry, step: &str| {
        db.store
            .transaction(WAIT, |tx| {
                for (query, (owner, client)) in queries.iter().zip(&mut clients) {
                    let next = registry.next(
                        tx,
                        &sql::compiled(tx),
                        *owner,
                        client.watch,
                        Some(client.version),
                    );
                    client.apply(next.unwrap());
                    oracle(tx, query, client)?;
                }
                Ok(())
            })
            .expect(step);
    };
    let plain: sql::Definition = decode(CUSTOMER).unwrap();
    for (at, commit) in commits.iter().enumerate() {
        let statements = commit
            .iter()
            .map(|sql| statement(sql, vec![]))
            .collect::<Vec<_>>();
        if direct {
            let (_, changes) = db
                .capture_write_projected(&service, &mut registry, &statements)
                .unwrap();
            registry.commit(changes);
        } else {
            publish(&mut db, &mut registry, &statements, true);
        }
        check(&mut db, &mut registry, &commit.join("; "));
        // The indexes go and come again while the watches live.
        if at == 7 {
            define(&mut db, &mut registry, &plain);
            check(&mut db, &mut registry, "drop");
            define(&mut db, &mut registry, &indexed_customer());
            check(&mut db, &mut registry, "create");
        }
    }
    let count: i64 = db
        .store
        .transaction(WAIT, |tx| {
            tx.query_one(r#"SELECT count(*) FROM "sales.customer""#, [], |row| {
                row.get(0)
            })
        })
        .unwrap();
    assert_eq!(count, 2);
}

mod scale;
mod window;
